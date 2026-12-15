# 交接摘要 · RIFE 帧插值真机调优（2.1.0）

## 目标
RIFE 帧插值在真机（RX 6800 XT / AMD RDNA2）稳定生效：1080p 源真 720p（1280×720）降采样，预算吃紧时半速兜底而非假降级；画面内容正确无闪烁。

## 约束
- 本机无 node / git：门禁链（node --test / eslint / baseline --check / pack）只能在外部环境执行
- 默认 frameInterpolation='off'，48 基线零差异不可破；shader uniform 字段数（54）不动，parity/wgsl 门禁不受影响
- 枚举（scaleAlgorithm/gamutMapping/frameInterpolation）单一真源数组 + 数值索引
- prepPair/runT 公共 API 必须保留（check-rife-contract 契约依赖）
- rife-rt.js 不在 check-wgsl / check-shader-parity 覆盖内——融合类改动的 bit-exact 契约无门禁兜底，只能真机 A/B 验证

## 已确认结论（真机验证）
- **降级链修复（video.js）**：`effLimit` 恒为 2×limit——全速超标第一响应=切半速，仅 mid > 2×limit 才真降级 blend；半速 < 0.5×limit 回全速。旧代码半速分支不可达（任何超标直接跳 blend）
- **半速奇数帧不清空 mid**（video.js）：清空会使渲染回退外部原始帧 → 插值帧/原始帧交替 = 画面闪耀；奇数帧只跳过生成、沿用上一偶数帧 mid
- **use-after-destroy 修复（rife.js）**：`ensureMidTex` 尺寸变化时旧 mid 入 `_retiredMidTexs` 退役队列，`onSubmittedWorkDone` 静默后销毁（渲染 submit 仍在采样旧 mid 视图；generateMid 已等 GPU 完成，prev/curr 销毁路径安全）
- **真 720p 降采样（video.js）**：`factor = min(1280/w, 720/h)`（旧长边→720 实现与「720p」标签不符，按用户决策改真 720p；像素 3.16 倍，UV 修正 k=1）。几何诊断真机确认：mid 1280×720、UV 恒等、系数 0.6667
- **mid 内容转储诊断（video.js）**：`document.documentElement.dataset.rifeDump='1'` 把原始 mid 贴成右下角红框 `<img>`；真机确认 mid 内容完整铺满（与正常画面一致）
- **方案 E（submit 合并，保留）**：`runPair` trunk+head 一次 submit（半速每 mid submit 2→1）；dispatch 数 15（tfact 扩展路径）
- 半速摊销预算 = 2×limit（中位数探针抗毛刺）；AMD 瓶颈为 dispatch 提交开销而非 ALU（真 720p 后量级待 profileT 重测）

## 已排除方案
- **方案 A（rc0+rc1 融合 wgslRefine01）——真机证伪已回退**：融合 kernel 数值损坏 mid 内容（画面左上角小图）且更慢（unfused 21.5ms vs 融合中位 37.8ms，A/B 开关 `data-rife-no-fuse` 验证）；kernel/调度分支/绑定组/守卫/requiredLimits/rMask/convHalf 全部移除
- **方案 C（cb6+cb7 融合）终审不可行**：中间张量 240ch×18×18≈155KB 超共享上限（32KB）；PReLU 非线性阻断 ci-slab 分轮（layer0 须全通道累加完才能过 PReLU）；单次 dispatch 无跨 wg 同步——任何位级一致的单 dispatch 融合结构不存在
- **方案 B（cb0..cb5 mega-kernel）预备核算不可行**：层间中间张量 0.9–1.7MB 无法驻留共享内存；PReLU 阻断跨层 slab 分解；且 cb0..cb5 已在同一 compute pass 内，submit 开销已摊薄。dispatch 合并路线穷尽
- 教训：融合可行性第一问 = 中间张量通道数×halo 面积 vs 共享上限；第二问 = 累加序能否分轮；结构可行 ≠ 实现正确（rife-rt 无 bit-exact 门禁，融合必须真机 A/B）

## 当前状态
- 代码 = 融合前基线 + 方案 E + 四项真机修复 + Phase 1 稳定性修复（HDR 源门控、
  ensureRT 尺寸键控/失败复位、GPU 错误风暴降级、静态早退迟滞、绑定组身份、
  dump 对齐）+ Phase 2 性能（探针降频、4K 输入上限、去每帧 await、可选全图挂起）
  + Phase 3 质量门禁（check-rife-parity.js / profile-rife --check 已入 check 链）
- **缩小 bug：已关闭（无法复现）**——用户真机复测「播放无异常无法复现」，按选项 A
  处理：保留 `dataset.rifeDump='1'` 手动转储 + 几何诊断日志作为长期取证手段。
  代码侧已静态排除 sparse 调度结构问题；遗留一个次要观察点：`_externalPad()` 的
  补齐行 UV 修正未按 RIFE mid 路径门控（video.js L830-848），pad 修正会与 RIFE 的
  k 修正叠加，理论上使 mid 底部裁约 0.7%——非「整体缩小」，若日后复现缩小优先查这里
- **2.2.0 发布物已完成（本机 node 环境）**：版本号 bump（manifest/package.json）、
  CHANGELOG 条目、基线 `tools/baseline/2.2.0`（48 张，指针已指向）、pack 打包
  （`source/dist/hdr-vision-2.2.0.zip` 28 文件 / 3176 KB）、归档至
  `02-releases/`、SHA256SUMS 已追加（465BE828…F5D44，含发布后九轮流修：
  假降级 / tier 阶梯 / 降档宽高比失真 / UV 修正每帧应用 / 双图转储诊断 /
  输入拷贝走 canvas 中转（WebGPU video 直拷应用 cleanAperture 裁剪元数据）。
  发布前终验全绿：
  444/444 单测、parity 门禁 PASS（720p 全链 5.60ms / 静态 5.10ms）、
  baseline --check 0/48 超阈、契约门禁 PASS

## 下一步（外部 git 环境执行）
1. git 环境：commit + `v2.2.0` tag（本机无 git，发布物已就绪只差这一步）
2. 真机验收 V1–V9（见 rife-review-and-roadmap.md §4）：HDR 源回退帧混合、
   分辨率切换重建、24fps 源不适用半速、慢运动无闪烁、多 4K 压力

## 关键文件 / 版本
- `src/content/video.js`：RIFE 核心（`_maybeGenerateRifeMid`、探针与降级链、半速 mid 保留、真 720p 降采样、几何诊断、mid 转储）
- `src/content/rife.js`：退役队列（`_retiredMidTexs`）、mid 纹理 COPY_SRC usage、generateMid（runPair 调用）
- `src/content/rife-rt.js`：回退后基线 + 方案 E（`runPair`/`recordTrunk`/`recordHead`）
- `src/content/controller.js`：GPU 错误处理（错误风暴后停用→2s 重建→永久停用）
- `src/shared/settings-schema.js`：v20、rifeDownscale/rifeMaxFps 默认值
- `src/popup/popup.html|js|css`：帧插值区 UI、推荐弹窗 RIFE 复选项
- `tools/test/`：stage4-release（RIFE 锚点）、settings、utils-behavior
- 版本 2.1.0（发布物已打包）

## 未决问题
- ~~画面缩小 bug~~ 已关闭（无法复现，诊断开关保留；见「当前状态」的 pad×k 叠加观察点）
- 诊断面板是否暴露半速/降采样状态给用户（目前仅 console）
- 4K HDR 源硬解与 RIFE 共享 GPU 队列的排队等待未量化

## 验收标准
- 真机（6800 XT + 真 720p + 60fps 源）：RIFE 稳定运行（大概率半速兜底），画面内容完整正确、无闪耀、无假降级日志
- 无 WGSL / binding / destroyed-texture 校验错误
- 30fps 源可全速 1080p 原生（阈值 16ms）
- 48 基线 `--check` 零差异；node --test 全绿；eslint 无 no-undef
- 推荐弹窗勾选 RIFE 项后 frameInterpolation=rife 索引 + rifeDownscale=true 落盘

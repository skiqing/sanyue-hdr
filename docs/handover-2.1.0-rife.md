# HDR Vision 2.1.0 交接摘要

> 日期：2026-12-14 · 工作目录：`d:\hdr-vision-1.6.0\source` · 版本：2.1.0

## 目标
1. 完成 2.0.0/2.1.0 全面校验并修复全部 P0/P1 问题（已达成）
2. **当前主线**：让 RIFE 帧插值在真机（用户机：RX 6800 XT + bilibili 1080p 源）真跑通并验证生效

## 约束
- 门禁链必须全绿才能报完成：eslint / node --test / stage4-release / check-rife-contract / acceptance / baseline --check
- 覆盖率诚实口径：node 覆盖率只统计 require() 文件（src 经 vm 执行不计入），工具实测 lines 88.66% / branches 92.74% / funcs 88.29%
- 无 git 可执行文件：commit/tag 无法执行，属环境限制非遗漏
- 变更需中文注释说明「为什么」，不只是「是什么」

## 已确认结论
- RIFE 链路已通：真机日志确认 `RIFE 帧插值已生效（GPU X.Xms）`（首帧 45.8ms 含权重上传+编译）
- bilibili 主 frame 有 `<video>`（探针证实 videos=1）；popup 诊断只查当前活动标签
- 解码器把 1080 帧补齐到 1920×1088 → 扩展自动切 copy/snapshot 取帧路径
- 验收矩阵 12/12 通过：含 V10-rife 自动场景（node 侧 console 取证生效日志）
- 降级是设计行为：连续 4 帧均值 > 8ms 自动降级 blend，真机 1080p 均值 28ms 会降级

## 已排除方案（勿重试）
- **canvas 2D 补齐**：跨域视频 drawImage 抛 SecurityError，bilibili 必然失败
- **copyTextureToTexture 自拷贝/纹理间 copy**：在不同 Chrome/Dawn 版本校验不一致，报 uncaptured error（`Destination texture needs CopyDst and RenderAttachment usage`）——RIFE 取帧已彻底不用纹理间 copy
- **deviceType 预判算力**：Windows Chrome 忽略 powerPreference，low-power/cpu 误报；已移除预判，只留 f16 特性 + 帧时探针
- **rife-rt 内部 copy**：textureInput 模式直接绑纹理，无 buffer 回读

## 当前状态（全绿）
eslint 0 · stage4 13/13 · 全量测试通过 · RIFE 数值契约 PASS · acceptance 12/12 · CopyDst 错误 0

## 下一步（待用户决策）
RIFE 1080p 算力超标（28ms > 8ms 阈值），三选一：
1. 保持现状（1080p 自动降级 blend）
2. 放宽 RIFE 模式阈值（如 25ms），代价掉帧风险
3. `sparseRefine: false` 省 tile 开销，代价大运动场景质量略降

## 关键文件 / 锚点
| 文件 | 关键内容 |
|---|---|
| `src/content/video.js` | RIFE 全部真机修复：`_ensureRifeTextures`（16 对齐补齐）、`_copyVideoToRifeTex`（external copy sourceRect 底部拉伸，无纹理间 copy）、渲染分支（rifeActive 时选 `getCopyPipeline(canvasFormat)`，external 布局 Draw 必失败）、binding 5 两处 `\|\| toneLut.view` 兜底、`_maybeGenerateRifeMid`（busy 守卫 + 探测日志） |
| `src/content/rife.js` | `generateMid`：ensureRT null 时 warn、onSubmittedWorkDone + 墙钟探针 |
| `src/content/controller.js` | requestDevice 显式 requiredFeatures:['shader-f16']；诊断 gpu/hasVideoElement 块 |
| `src/content/rife-rt.js` | vendored framegen v7-small 运行时，勿改语义；`createRT(device,{w,h,weightsBin,weightsManifest,textureInput:true,textureOutput:true,sparseRefine:true})` |
| `tools/acceptance.js` | V10-rife 自动场景（nodeChecks 捕获 console.info 生效日志）；CdpSession 全量 console 采集 |
| `tools/check-rife-contract.js` | RIFE 数值契约（小色差纯色对 ±4、大色差凸包 ±6、渐变对 meanAbsErr≤12） |
| `tools/test/stage4-release.test.js` | 13 条源锚定回归（含 binding 兜底、copy 管线切换、16 补齐） |
| `src/popup/popup.html` + `popup.js` + locale | 诊断区：帧插值行 / GPU 行 / 诊断页面行 |
| `docs/hdr-vision-2.1-design.md` | §6 验收矩阵；§6.1 门禁链 |

## 未决问题
- ~~RIFE 算力阈值决策~~ 已解决：阈值改为「帧预算 × 0.8，上限 16ms」+ 中位数探针 + 半速兜底（video.js L1601-1650）
- 真机 bilibili 复测通过：播放无异常、缩小 bug 无法复现（已按选项 A 关闭，诊断开关保留）
- git commit + `v2.1.0` tag（本机无 git，外部环境执行）
- 人工项未跑：A6 弹窗保存、A7 HDR 显示检测、V7 曲线切换即时性、V8 弹窗折叠

## 验收标准（RIFE 真机验证）
1. 控制台出现 `RIFE 帧插值已生效（GPU X.Xms）`，无 uncaptured error / layout mismatch
2. 连续 4 帧均值 ≤ 阈值时不出现「RIFE GPU 耗时超标」降级 warn
3. 降级发生时 warn 给出明确原因（算力/分辨率），无静默失败
4. 分辨率非 16 倍数（1080p）正常补齐生效，不静默放弃
5. 跨域视频（bilibili）external 路径下 RIFE 与主管线布局匹配，Draw 不失败

# 交接摘要：HDR Vision 2.2.0（RIFE 帧插值）

> 新会话接手用。只记结论与状态，不记过程。日期 2026-12-15。

## 目标
HDR Vision（Chrome MV3 / WebGPU / RIFE v7-small 插帧扩展）完成 2.2.0：
稳定性修复 → 性能优化 → 质量门禁 → 发布；发布后按真机反馈逐轮修 bug。

## 约束
- **本机无 git**（node 在 `D:\hdr-vision-1.6.0_20261207T000258\.tools\node-v26.15.0-win-x64\node.exe`）；
  git 命令由用户在外部环境执行。
- 门禁链（全部必须绿）：`node --test tools/test/*.test.js`（444 条）、
  check-rife-contract / check-wgsl / check-shader-parity / check-dual-output /
  probe-knobs / check-coverage(50/52/24) / verify-baseline / baseline.js --check(48) /
  check-rife-parity（无头 Chrome 真 GPU）。
- 默认画质（frameInterpolation=off）路径必须零差异（baseline --check 0/48）。
- WGSL 硬约束：禁逗号连写 let；atomicMax 需 `array<atomic<u32>>`+bitcast；
  MAP_READ 仅与 COPY_DST 组合；texture→buffer bytesPerRow 256 倍数；
  requestDevice 需 shader-f16。
- 测试 harness 在同一 vm 上下文重复 eval 文件 → 状态挂函数属性，禁顶层 const。
- pack.js 只打运行时文件（manifest+popup 链），CHANGELOG/docs 不在 zip 内。

## 已确认结论
- dispatch 占比实测 40~55%（分辨率缩放法）；静态早退 -17%（share 指标 0.01 +
  连续 2 次迟滞；max 单指标不可分，已排除）。
- 2.2.0 已发布：`02-releases/hdr-vision-2.2.0.zip`（**B463E12C…EEA7C**），
  SHA256SUMS 已登记，baseline/2.2.0（48 张，指针已指向），版本号已 bump。
- 发布后九轮流修全部落地：假降级（srcFps=0 未出窗口）→ tier 自适应输入阶梯
  （720p→480p→360p，慢 GPU 保插帧）→ 降档宽高比失真（拷贝落内容区）→ UV
  双轴修正每帧应用（tier 升降不触发布局）→ 双图转储诊断 → 输入拷贝走
  canvas 中转。
- **裁剪根因（关键）**：WebGPU video→texture 直拷应用视频裁剪元数据
  （cleanAperture），2D drawImage 不应用 —— 真机绿框完整/蓝框裁剪取证确认；
  输入拷贝已改走 canvas 中转（video→2D canvas→texture），canvas 不可用时
  落回 video 直拷。
- HDR 源与 RIFE 色彩域不匹配（mid 是 SDR 内容但按 HDR 解码）→ 已门控关闭。

## 已排除方案（勿重走）
- symmetry diff 作门禁（mid(A,B) vs mid(B,A) 17/255 不对称是模型固有属性）
  → 改确定性断言；staticSkip A/B 用静态对（移动对流场精确到 1px 测不出）；
  显存数存活分配而非累计创建数。
- 静态检测用单 max 指标（0.548 vs 1.30px 不可分）→ share/count 指标。
- 半速门控 `_srcFps>=45` 之外的口径、tier 之外的「直接降级帧混合」。

## 当前状态
- 代码全部落地，门禁全绿（444/444、五门禁、baseline 0/48、parity PASS：
  720p 全链 5.60ms / 静态 5.10ms）。
- zip 终版 B463E12C…EEA7C；CHANGELOG/handover 文档同步完毕。
- **git commit + tag 未执行**（命令清单已给用户，见 handover-rife-tuning.md）。

## 下一步
1. 用户执行 git（cd source/ → add -A → commit（信息已给）→ tag v2.2.0 → push）。
2. 真机验收（见下），重点确认 canvas 中转修复后**画面无裁剪**。
3. 验收通过后收尾：无需再改代码。

## 关键文件
- `source/src/content/rife.js`（init/静态早退/tier/done 契约）、`rife-rt.js`
  （flow 探针/稀疏 refine）、`video.js`（tier 阶梯/UV 每帧/canvas 中转/降级
  判定/_gpuErrorStorm）、`utils.js`。
- `source/tools/check-rife-parity.js`（质量门禁）、`profile-rife.js --check`
  （性能 CI）、`tools/baseline/2.2.0/`。
- `source/docs/rife-review-and-roadmap.md`（三阶段路线图+完成记录）、
  `source/docs/handover-rife-tuning.md`（含 git 命令）。
- `02-releases/hdr-vision-2.2.0.zip` + `SHA256SUMS`。

## 未决问题
- canvas 中转修复后真机是否彻底无裁剪（用户机器 1440×1080 源、
  GPU 慢走 480p 档）——待真机确认。
- V1–V9 验收清单未跑（HDR 样本/分辨率切换/24fps/慢动作/多 4K 压力）。

## 验收标准
- 画面完整无裁剪；降档（480p/360p）宽高比严格正确；升回 720p 无残留变形。
- `dataset.rifeDump='1'` 三框：绿（video 直绘）=蓝（输入）完整，红（mid）完整。
- 慢 GPU：日志走「输入降至 480p」保持插帧生效，不直接降级。
- parity 门禁绿：refine A/B max≤6/255、确定性逐位、PSNR≥40dB、闪烁交替≤3、
  显存 3 往返净增 0、720p≤7.0ms / 静态≤6.0ms。
- baseline --check 0/48；444/444 单测。

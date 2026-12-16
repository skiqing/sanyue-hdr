# 交接摘要：HDR Vision 2.2.10

> 新会话接手用。只记目标、约束、结论与状态，不复述过程。日期 2026-12-16。

## 目标
HDR Vision（Chrome MV3 / WebGPU / RIFE v7-small 帧插值扩展）在 2.2.10 已完成：
- 2.2.9：整数倍率插帧（`rifeMultiplier` 2/3/4）+ 输出帧率上限（`rifeMaxFps`）、按实测呈现节奏（rAF）跳过无法上屏的相位、HDR 主管线 GPU 计时归因
- **2.2.10**：输出低于实测呈现帧率且不能整除呈现帧率时（24×2=48、25×2=50 @60Hz），自动抬到「不超过上限、有效倍率 ≤4×、能整除呈现帧率」的最小输出，消除 2× 在 B 站等 24/25fps 源上的周期性顿挫
- 已提交、打标签、推送、打包并归档。
后续：继续收集真机体感/负载反馈，按需优化并发布。

## 约束
- **环境**：仓库 `D:\hdr-vision-1.6.0\source`；Node `D:\hdr-vision-1.6.0_20261207T000258\.tools\node-v26.15.0-win-x64\node.exe`；无头 Chrome `D:/hdr-vision-1.6.0_20261207T000258/.tools/cft/chrome-win64/chrome.exe`（`CHROME_PATH`）；归档区 `D:\hdr-vision-1.6.0\02-releases`；本会话工作区 `C:\Users\74048\WorkBuddy\2026-12-16-07-38-09\`。
- **发布惯例**：`manifest.json` + `package.json` 版本同步 → CHANGELOG/README → `npm run check` 留证 → `node tools/pack.js` 出 `dist/hdr-vision-X.Y.Z.zip` → commit + tag `vX.Y.Z` → 推送 `origin release/2.2.0`（**远端 `main` 是 1.7.0 另一条产品线，勿动**）→ zip 复制到 `02-releases/` 并追加 `SHA256SUMS`（大写哈希、LF 换行、`sha256sum -c` 通过）。
- **门禁必须全绿**：`npx eslint src tools`、`npm test`（当前 495 条）、`npm run check`（wgsl / shader-parity / dual-output / probe-knobs / rife-contract / rife-parity / rife-tune / coverage / verify-baseline / baseline --check 0/48）。
- **质量红线**：默认关闭插帧路径零差异（baseline 0/48）；RIFE 多相位与单相位输出逐位等价（当前 0.0/255，阈值 ≤2/255）。
- **源码锚点**：`rife-fps-cap.test.js` 要求 `rifeEpoch` 捕获位于 `generateMid(...)` 前 400 字符内，改注释时勿拉长。
- **测试注意**：vm 跨 realm 数组用展开或 `.length` 断言；`data-range` 控件总数当前 30。
- **诊断逃逸阀**：`document.documentElement.dataset.rifePresentClamp = '0'` 同时关闭高侧钳制与低侧分频对齐（真机 A/B 用）。
- **HDR 源（`hdrMode > 0`）自动禁用 RIFE**；仅在扩展 HDR 效果 + RIFE 同时开启场景才叠加。

## 已确认结论
- **输出目标**：
  1. `out = min(源帧率 × 倍率, rifeMaxFps)`；
  2. 高侧钳制：`out > 实测呈现帧率 × 1.03 + 0.5` → 钳到呈现帧率（`clamped=true`）；
  3. **低侧对齐（2.2.10）**：`out < 呈现帧率` 且 `呈现帧率 / out` 非整数（±2% 容差）→ 取能整除呈现帧率的最小输出，要求 `≤ rifeMaxFps`、`≤ 呈现帧率`、有效倍率 `≤ 4×`；命中则 `aligned=true`。不命中保持原 `out`（上限优先/4× 上限）。
  4. `mEff = out / 源帧率`；`mEff ≤ 1.02` 不插帧；源帧率 ≥ 上限由 `_rifeFpsCapGate` 自动关闭插帧。
- **典型输出 @60Hz**：
  - 24fps × 2× 上限 60 → **60fps（mEff 2.5，48→60 对齐）**；每对 2 张 mid，槽位 2/3 交替，2 对共 5 槽
  - 25fps × 2× 上限 60 → **60fps（mEff 2.4）**；每对 2–3 张 mid
  - 30fps × 2× 上限 60 → 60fps（mEff 2，无需对齐，行为不变）
  - 24fps × 2× 上限 30 → 30fps（mEff 1.25，整除保持）
  - 24fps × 2× 上限 50 → 48fps（上限优先，不对齐）
  - 24fps × 3× 上限 60 → 60fps（mEff 2.5）；24fps × 4× 上限 120 @60Hz → 高侧钳到 60fps（mEff 2.5）
  - 30fps × 4× 上限 120 @60Hz → 高侧钳到 60fps（mEff 2，单相位）
- **实测呈现帧率**：最近 ≤15 个 rAF 间隔取中位数换算，吸附到标称刷新率 ±3%；>120ms 长间隔丢弃窗口重采避免节流误判。
- **相位规划**：每对源帧按 `1/mEff` 递推相位，整数倍率等分；小数倍率（2.5×/2.4×）按余数交错并保持平均输出帧数；槽位 FIFO + 延迟源帧在生成不可用时兜底。
- **生成与呈现**：一次 trunk + 每相位一个 head（`runPairMulti` / `runPairMultiTimed` / `generateMids`）；rAF 按 `1000/outFps` 抽槽消费；落后 >1.5 周期对齐不补画；>250ms 间隙整对作废；呈现帧率 ≤ 源帧率时 `_pauseRifeForPresent` 暂挂并退回实时源帧。
- **2.2.10 实测（本地 720p 无头 Chrome，60Hz）**：
  - 24fps 2× 上限 60：修复前 48fps（间隔 16.7×3+33.3ms 循环）；修复后稳态 60fps，间隔全部 16.4–16.9ms（p50 16.7ms），`effMul=2.5`、`aligned=true`，`gpuMs` 约 6.5–9.6ms/对
  - 25fps 2× 上限 60：修复前 50fps（周期性 33ms 顿挫）；修复后稳态 60fps（444 帧中 443 帧 16.3–16.9ms），`effMul=2.4`，`gpuMs` 约 9.4–9.8ms/对
  - 30fps 2× 上限 60：行为不变（`effMul=2`、`aligned=false`、匀速 16.7ms 交替）
  - B 站 24fps 公开视频（BV1zPUczuEFq，360p）2× 上限 60：`draw=60`、screencast 241 帧中位/均值均 16.7ms（60.0fps）、`effMul=2.5`、`aligned=true`、`gpuMs=5.2ms`、`errors=0`（页面自身 1 条 `COLS: response timeout` 异常与扩展无关）
- **诊断字段**：顶层 `mainGpuMs / mainGpuMsMax / mainGpuSamples`；`rife` 下 `mul / effMul / outFps / phases / lateSlots / presentFps / clamped / aligned / paused / gpuMs / tier / halfRate / capped` 等。
- **归档区真实路径**：`D:/hdr-vision-1.6.0/02-releases`；`SHA256SUMS` 已含 2.2.8 / 2.2.9 / 2.2.10，10/10 OK。
- **2.2.10 已发布**：commit `61b4080`，tag `v2.2.10`，`origin/release/2.2.0` 已指向该提交；`dist/hdr-vision-2.2.10.zip`（28 文件 / 3206.1 KB）；归档 SHA256 `40B6DC33ACE3D9D632EA158A0F0FC79C9C6661DB8DE96DDCE112C43168DA0048`。

## 已排除方案（勿重走）
- 移植 MVTools / SVPflow（原生插件或 WASM 不现实、块匹配画质差）；仅借鉴任意相位插值与切镜保护思路。
- 方案改为参考显示器刷新率列表/整数分频 → 已改为倍率 + 实测呈现节奏钳制/对齐，不查显示器型号/列表。
- 删除 `rifeMaxFps` 上限功能 → 必须保留，且与倍率、分频对齐同时生效（上限优先）。
- 高倍率或低倍率不匹配时白算无法上屏/会顿挫的相位 → 已在高侧钳制与低侧对齐中从源头修正。
- `_noteRifeGpuMs` 按输出周期分摊判降级 → 保持按源帧间隔整组耗时比对，避免多相位误降级。
- 旧排除项沿用：symmetry diff 不当门禁；静态检测不用单 max 指标；tier 之外直接降级帧混合不做。
- 不对 2× 做「降到更小整除值（如 48→30）」的方向：30fps 虽均匀但动态流畅度反降；统一向上取最小可分频输出（24/25 → 60fps）。

## 当前状态
- **工作树**：2.2.10 发布提交后干净；HEAD 位于本地 `main`（`main` 比 `origin/release/2.2.0` 多出 2.2.9/2.2.10 交接摘要文档提交，属本地记录，不影响发布产物）；远端 `main` 未动（`22e52b8`）。
- **门禁全绿**：495/495 单测；`npm run check` 退出 0（`check-rife-parity` 多相位等价 0.0/255、中位 5.90/5.40ms；baseline 0/48）。留证：`C:\Users\74048\WorkBuddy\2026-12-16-07-38-09\check-final-2.2.10.log`。
- **发布后状态核对**：`origin/release/2.2.0` = `61b4080`；tag `v2.2.10` = `61b4080`；`origin/main` = `22e52b8`。推送时本机代理曾间歇 502，重试已成功。
- **2.2.10 改动文件**：`src/content/video.js`（`_rifeUpdateTarget` 低侧对齐 + `_rifePresentAligned` 状态/诊断/复位）、`tools/test/rife-presentation.test.js`（新增 2.2.10 目标测试，覆盖 24/25/30fps、整除保持、上限优先、120Hz、4× 上限、逃逸阀、2.5× 相位序列）、`CHANGELOG.md`、`README.md`、`_locales/zh_CN/messages.json`、`_locales/en/messages.json`、`manifest.json`、`package.json`。
- **工作区留档**：`pace-probe.js`（临时呈现节奏探针，注入 `_paceLog` 后已从源码移除，仅留档）、`assets/p720-25.mp4`（30fps→25fps 测试素材）、`accept-210-bili.js` + `diag-bili-report.json`、`check-final-2.2.10.log`、`pace-report.json`。

## 下一步
1. 向用户收集 2.2.10 在 B 站/长视频真机上的体感反馈（重点：24/25fps 源 2× 是否已顺；30fps 源是否仍顺；1080p 下 `gpuMs`/降级/tier 是否异常）。
2. 若 1080p 24/25fps 2.5×/2.4× 出现 `gpuMs` 偏高或 tier 降级，优先看 `rife.gpuMs`、`tier/halfRate/degraded` 与 `lateSlots`，再考虑相位 head 复用或输入阶梯阈值优化。
3. 高刷屏（144Hz 等）下 60fps 上限与呈现帧率不是整数倍时仍可能有偶发不均；当前低侧对齐只在 `≤ rifeMaxFps` 内找可分频，需真机确认是否需要按呈现帧率的上限策略调整。
4. 新版本发布沿用「约束」中的发布+归档流程（下一版本号 2.2.11 或 3.0.0 依改动定）。

## 关键文件 / 版本
- **版本**：2.2.10（`manifest.json` / `package.json`）；标签 `v2.2.10`；commit `61b4080`；发布包 `dist/hdr-vision-2.2.10.zip`；归档 `D:/hdr-vision-1.6.0/02-releases/hdr-vision-2.2.10.zip`。
- `src/content/video.js`：输出目标/高侧钳制/低侧分频对齐/相位规划/抽槽呈现/呈现节奏采样/暂挂恢复/HDR 主管线 GPU 计时/诊断。
- `src/content/rife-rt.js`、`src/content/rife.js`：多相位生成与单相位回退。
- `src/shared/settings-schema.js`、`src/popup/popup.html`、`src/popup/popup.js`、`_locales/*/messages.json`：倍率与上限设置及文案。
- `tools/test/rife-presentation.test.js`、`tools/test/rife-fps-cap.test.js`、`tools/check-rife-parity.js`、`tools/pack.js`。
- `CHANGELOG.md`、`README.md`。

## 未决问题
- 2.2.10 真机长时间稳定性、发热与视觉观感尚未经用户复测确认（本地无头 + B 站 360p 自动化已过）。
- 1080p/4K 下 24/25fps 对齐后每对 2–3 张 mid（`gpuMs` 约 9–10ms/对@720p）真机是否触发 tier/半速降级待验证。
- 144Hz/120Hz 屏幕与「60fps 上限」组合下的呈现均匀性未覆盖（120Hz 逻辑有单测，144Hz 非整除场景未处理）。
- `check-rife-parity` 的 720p 静态跳过性能门禁（阈值 6.0ms）在用户 Chrome 占用 GPU 时曾抖动到 6.3–6.6ms；重跑 5.5–5.9ms 通过。属共享 GPU 环境抖动，但门禁稳定性值得留意。
- 24/25fps 源 2× 自动抬到 2.5×/2.4× 后「倍率」语义变为下限+对齐目标，是否在 UI 上更明确展示 `effMul`/`aligned` 未定。

## 验收标准
- `npm run check` 全绿：单测 495+、eslint 0 错、多相位等价 max ≤ 2/255（目标 0.0）、rife-tune 达阈值、baseline 0/48。
- 默认关闭插帧路径与基线零可见差异（0/48）。
- 60Hz 屏 2× 上限 60：24/25fps 源 → `effMul=2.5/2.4`、`aligned=true`、`outFps=60`，screencast/帧间隔稳定 16.7ms；30fps 源 → `effMul=2`、`aligned=false`、60fps；24fps 上限 30 → 30fps 不抬升；上限不足（如 50）→ 保持 48 不对齐。
- 高倍率在 60Hz 屏：`outFps ≤ presentFps`（或 `clamped=true` 时 `outFps=presentFps`）、`phases` 为对应有效相位、无大量 lateSlots。
- 源帧率 ≥ `rifeMaxFps`：自动关闭插帧且不触发首次调优、无残留 mid 冻结。
- 节流/低刷导致呈现帧率 ≤ 源帧率：RIFE 暂挂退回实时源帧，节奏恢复后自动重新启用且无重影。
- 发布完成判据：manifest/package 版本一致、zip 包内版本一致、commit + tag 已推 `origin/release/2.2.0`、zip 已入 `02-releases/` 且 `sha256sum -c SHA256SUMS` 全 OK（10/10）、工作树干净。

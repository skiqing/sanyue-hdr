# 交接摘要：HDR Vision 2.2.9

> 新会话接手用。只记目标、约束、结论与状态，不复述过程。日期 2026-12-16。

## 目标
HDR Vision（Chrome MV3 / WebGPU / RIFE v7-small 帧插值扩展）在 2.2.9 已完成：
- 整数倍率插帧（`rifeMultiplier` 2/3/4）+ 输出帧率上限（`rifeMaxFps`）
- 按实测呈现节奏（rAF 中位帧率）自动跳过无法上屏的相位
- HDR 主管线 GPU 计时诊断（归因 HDR 效果 vs RIFE）
- 已提交、打标签、推送、打包并归档。
后续：收集真机体感/负载反馈，按需继续优化并发布。

## 约束
- **环境**：仓库 `D:\hdr-vision-1.6.0\source`；Node `D:\hdr-vision-1.6.0_20261207T000258\.tools\node-v26.15.0-win-x64\node.exe`；无头 Chrome `D:/hdr-vision-1.6.0_20261207T000258/.tools/cft/chrome-win64/chrome.exe`（`CHROME_PATH`）；归档区 `D:\hdr-vision-1.6.0\02-releases`；工作区 `C:\Users\74048\WorkBuddy\2026-12-15-18-34-36\.workbuddy\`。
- **发布惯例**：`manifest.json` + `package.json` 版本同步 → CHANGELOG/README → `npm run check` 留证 → `node tools/pack.js` 出 `dist/hdr-vision-X.Y.Z.zip` → commit + tag `vX.Y.Z` → 推送 `origin release/2.2.0`（**远端 `main` 是 1.7.0 另一条产品线，勿动**）→ zip 复制到 `02-releases/` 并追加 `SHA256SUMS`（大写哈希、LF 换行、`sha256sum -c` 通过）。
- **门禁必须全绿**：`npx eslint src tools`、`npm test`（当前 494 条）、`npm run check`（wgsl / shader-parity / dual-output / probe-knobs / rife-contract / rife-parity / rife-tune / coverage / verify-baseline / baseline --check 0/48）。
- **质量红线**：默认关闭插帧路径零差异（baseline 0/48）；RIFE 多相位与单相位输出逐位等价（当前 0.0/255，阈值 ≤2/255）。
- **源码锚点**：`rife-fps-cap.test.js` 要求 `rifeEpoch` 捕获位于 `generateMid(...)` 前 400 字符内，改注释时勿拉长。
- **测试注意**：vm 跨 realm 数组用展开或 `.length` 断言；`data-range` 控件总数当前 30。
- **诊断逃逸阀**：`document.documentElement.dataset.rifePresentClamp = '0'` 可关闭实测呈现帧率钳制（真机 A/B 用）。
- **HDR 源（`hdrMode > 0`）自动禁用 RIFE**；仅在扩展 HDR 效果 + RIFE 同时开启场景才叠加。

## 已确认结论
- **输出目标**：`outFps = min(源帧率 × 倍率, rifeMaxFps)` → `mEff = outFps / 源帧率`；若 `outFps > 实测呈现帧率 × 1.03 + 0.5` 则钳到呈现帧率并重算 `mEff`（不参考显示器型号/列表）。`mEff ≤ 1.02` 不插帧；源帧率 ≥ 上限由 `_rifeFpsCapGate` 自动关闭插帧（保留原功能）。
- **实测呈现帧率**：最近 ≤15 个 rAF 间隔取中位数换算，吸附到标称刷新率 ±3%（如 59.9→60）；>120ms 长间隔丢弃窗口重采避免节流误判。
- **相位规划**：每对源帧按 `1/mEff` 递推相位，整数倍率等分（2×→[.5,S]；3×→[.33,.67,S]；4×→[.25,.5,.75,S]），小数倍率（如 2.5×）按余数交错并保持平均输出帧数。
- **生成与呈现**：一次 trunk + 每相位一个 head（`runPairMulti` / `runPairMultiTimed` / `generateMids`，无多相位路径回退 `prepPair+runT`，单相位回退 `runPair`）；rAF 按 `1000/outFps` 抽槽消费，未到槽位不提交，描述符耗尽画延迟源帧兜底，落后 >1.5 周期对齐不补画，>250ms 间隙整对作废重排；呈现帧率 ≤ 源帧率时 `_pauseRifeForPresent` 暂挂并退回实时源帧，节奏恢复自动解除。
- **实测归因（720p，60Hz 屏，AMD RDNA2）**：HDR 主管线仅 0.3–0.4ms/帧；RIFE 每对 2× ≈5–6.3ms、4× ≈12–14ms；HDR 效果 + RIFE 同时开启时 RIFE 占总 GPU 耗时 89%–94%。跳过机制使 30fps×4× 上限 120 时总 GPU 393→195 ms/s、lateSlots 203→2、输出 60.0fps。
- **典型输出**：30fps 2× 上限 60 → 60fps；24fps 2× → 48fps；24fps 3× 上限 60 → 有效 2.5×、60fps；30fps 2× 上限 30 → 自动关闭 RIFE 原帧 30fps。
- **诊断字段**：顶层 `mainGpuMs / mainGpuMsMax / mainGpuSamples`；`rife` 下 `mul / effMul / outFps / phases / lateSlots / presentFps / clamped / paused / gpuMs / tier / halfRate / capped` 等。
- **归档区真实路径**：`D:/hdr-vision-1.6.0/02-releases`（`Downloads/HDR-Vision-Archive` 不存在）。`SHA256SUMS` 已含 2.2.8（补档）与 2.2.9，9/9 OK。
- **2.2.9 已发布**：commit `4f7e999`，tag `v2.2.9`，`origin/release/2.2.0` 已指向该提交；`dist/hdr-vision-2.2.9.zip`（28 文件 / 3205.5 KB）；归档 SHA256 `3BB321F8…D974`；2.2.8 归档 SHA256 `0F9443EC…5B2F`。

## 已排除方案（勿重走）
- 移植 MVTools / SVPflow（原生插件或 WASM 不现实、块匹配画质差）；仅借鉴任意相位插值与切镜保护思路。
- 方案改为参考显示器刷新率列表/整数分频 → 已改为倍率 + 实测呈现节奏钳制。
- 删除 `rifeMaxFps` 上限功能 → 必须保留，且与倍率同时生效。
- 高倍率在白算超屏相位（靠排序丢弃）→ 已改为目标期钳制从源头不生成。
- `_noteRifeGpuMs` 按输出周期分摊判降级 → 保持按源帧间隔整组耗时比对，避免多相位误降级。
- 旧排除项沿用：symmetry diff 不当门禁；静态检测不用单 max 指标；tier 之外直接降级帧混合不做。
- 默认倍率保持 2×（未改成 3×，见未决问题）。

## 当前状态
- **工作树干净**，HEAD `4f7e999` 与 `origin/release/2.2.0`、tag `v2.2.9` 一致；远端 `main` 未动（`22e52b8`）。
- **门禁全绿**：494/494 单测；`npm run check` 退出 0（`check-rife-parity` 多相位等价 0.0/255、中位 6.10/5.10ms；baseline 0/48）；证据 `/tmp/check-229-release.txt`（临时目录，失联可重跑）。
- **真机验收**：本地 8 场景（accept-228）、B 站 24fps 4 场景 + popup（accept-228）与 5 组归因对比（accept-229）全部零报错/零异常；报告 `accept-228/diag-mul-report.json`、`accept-228/diag-bili-report.json`、`accept-229/compare-gpu-report.json`。
- 文档：`CHANGELOG.md` 已含 2.2.8/2.2.9；`README.md` 帧插值说明已更新；存在旧交接文档 `docs/handover-2.2.0-final.md`、`docs/handover-rife-tuning.md`。

## 下一步
1. 向用户收集 2.2.9 在 B 站/长视频真机上的体感与 GPU 负载（尤其 24/30fps 源、默认 2× 是否够流畅）。
2. 决定是否调整默认倍率策略（当前 24fps 默认只出 48fps；想 60fps 需手动 3×），可能方案：默认 3× 或按源帧率自动选倍率贴近 60fps。
3. 若反馈仍卡顿：读诊断确认 `tier/halfRate/degraded` 是否触发、`presentFps` 是否被节流、1080p 4× 的 `gpuMs` 是否超源帧预算；必要时再做输入阶梯/预算口径优化。
4. 新版本发布沿用本摘要「约束」中的发布+归档流程（下一版本号 2.2.10 或 3.0.0 依改动定）。

## 关键文件 / 版本
- **版本**：2.2.9（`manifest.json` / `package.json`）；标签 `v2.2.9`；commit `4f7e999`；发布包 `dist/hdr-vision-2.2.9.zip`；归档 `D:/hdr-vision-1.6.0/02-releases/hdr-vision-2.2.9.zip`。
- `src/content/video.js`：输出目标/相位规划/抽槽呈现/呈现节奏采样与钳制/暂挂恢复/HDR 主管线 GPU 计时/诊断/纹理与绑定组管理。
- `src/content/rife-rt.js`：`runPairMulti`、`runPairMultiTimed`、单/多相位 GPU 计时。
- `src/content/rife.js`：`generateMids`、GPU 探针 `generateMid`。
- `src/shared/settings-schema.js`：`rifeMultiplier`（2–4、默认 2）、`rifeMaxFps`（默认 60、30–120 步长 5）。
- `src/popup/popup.html`、`src/popup/popup.js`、`_locales/zh_CN/messages.json`、`_locales/en/messages.json`：倍率滑块与文案。
- `tools/test/rife-presentation.test.js`（10 条基础 + 2.2.9 新增 4 条）、`tools/test/rife-multivideo.test.js`、`tools/test/settings.test.js`、`tools/test/rife-fps-cap.test.js`。
- `tools/check-rife-parity.js`（多相位等价门禁）、`tools/pack.js`、`CHANGELOG.md`、`README.md`。
- 工作区：`accept-228/diag-mul.js`、`diag-bili.js`、`check-popup.js`；`accept-229/compare-gpu.js`；`commit-msg-2.2.9.txt`；daily log `.workbuddy/memory/2026-12-16.md`。

## 未决问题
- 默认倍率 2× 对 24fps 源仅 48fps，是否改为 3× 或自动贴近 60fps 未定（产品决策）。
- 2.2.9 在真实 B 站/长视频的长时间稳定性、发热与实际帧率尚未经用户复测确认（仅自动化诊断通过）。
- 1080p/4K 下 4× 多相位 `gpuMs` 约 13–14ms（720p 数据外推），高码率/高分辨率真机是否触发 tier/半速降级待验证。
- 120Hz 等高刷屏仅逻辑推理不会被钳制，未实机验证（当前环境 60Hz）。
- `check-rife-parity` 在共享 GPU 下偶发抖动（曾 7.00ms 对 7.0ms 阈值，重跑 5.90ms 通过），属环境问题但门禁稳定性可留意。
- `dataset.rifePresentClamp` 仅控制台可用，是否暴露为 UI 设置项未定。

## 验收标准
- `npm run check` 全绿：单测 494+、eslint 0 错、多相位等价 max ≤ 2/255（目标 0.0）、rife-tune 达阈值、baseline 0/48。
- 默认关闭插帧路径与基线零可见差异（0/48）。
- 真机播放 30fps 源 2× 上限 60：`draw ≈ 60`、screencast 稳定 60.0fps、`lateSlots ≈ 0`、`skips` 全 0、`errors=0`、`exceptions=0`。
- 高倍率在 60Hz 屏：`outFps ≤ presentFps`（或 `clamped=true` 时 `outFps=presentFps`）、`phases` 为对应有效相位（如 4× cap120 → 2× / phases=1）、无大量 lateSlots。
- 源帧率 ≥ `rifeMaxFps`：自动关闭插帧且不触发首次调优、无残留 mid 冻结。
- 节流/低刷导致呈现帧率 ≤ 源帧率：RIFE 暂挂退回实时源帧，节奏恢复后自动重新启用且无重影。
- popup：倍率滑块范围 2–4、默认 2、显示「N×」，关闭帧插值或非 rife 模式时禁用，控制台无错误。
- 发布完成判据：manifest/package 版本一致、zip 包内版本一致、commit + tag 已推 `origin/release/2.2.0`、zip 已入 `02-releases/` 且 `sha256sum -c SHA256SUMS` 全 OK、工作树干净。

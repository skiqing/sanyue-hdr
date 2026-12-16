# 交接摘要：HDR Vision 2.2.15

> 新会话接手用。只记目标、约束、结论与状态，不复述过程。日期 2026-12-16。

## 目标
HDR Vision（Chrome MV3 / WebGPU / RIFE v7-small 帧插值扩展）的「2× 优化」在此版处理**输出上限问题**：
- 2.2.9–2.2.14 已发布（高侧呈现钳制、2.2.10 低侧整除对齐、2.2.11 帧混合防重影、2.2.12 多相位单 submit、2.2.13 输入去 2D canvas、2.2.14 诊断补全）。
- **2.2.15（P0 + P1）**：默认跟随屏幕刷新率（不再被固定 60 压住），对齐器有效倍率上限 4× → 5× 并保证输出整除呈现帧率，修 120/144Hz 上 24/25fps 3×/4× 落在 72/75/96/100（非整除）的抖动。
- **范围约束（用户明确）**：本任务只做「在线看视频」功能；B1 WebCodecs 离线批量插帧原型已按用户要求全部撤回并删除（`src/offline/`、offline 单测、popup 入口、locale 键、E2E 脚本与产物均已清理），后续不要再加离线批处理方向的功能。

## 约束
- **环境**：仓库 `D:\hdr-vision-1.6.0\source`；Node `D:\hdr-vision-1.6.0_20261207T000258\.tools\node-v26.15.0-win-x64\node.exe`（npm 亦可用）；归档区 `D:\hdr-vision-1.6.0\02-releases`；本会话工作区 `C:\Users\74048\WorkBuddy\2026-12-16-07-38-09\`。
- **发布惯例**：`manifest.json` + `package.json` 版本同步 → CHANGELOG/README → `npm run check` 留证 → `npm run pack` 出 `dist/hdr-vision-X.Y.Z.zip` → commit + tag `vX.Y.Z` → 推送 `origin HEAD:refs/heads/release/2.2.0` 与 tag（**远端 `main` 是 1.7.0 另一条线，勿推；本地分支名为 `main`**）→ zip 复制到 `02-releases/` 并追加 `SHA256SUMS`（大写哈希、LF、`sha256sum -c` 全 OK）→ 写本交接摘要并本地提交（不推送）。
- **门禁必须全绿**：`npm run lint`、`npm test`（当前 **520** 条）、`npm run check`（含 coverage / verify / wgsl / shader-parity / dual-output / probe-knobs / rife-contract / rife-parity / rife-tune / baseline --check 0/48）。
- **质量红线**：默认关闭插帧路径零差异（baseline 0/48）；2.2.15 只改调度/上限/对齐逻辑，不改渲染与 RIFE 数值（wgsl/parity/multi 0.0/255 全过）。
- 逃逸阀沿用：`dataset.rifePresentClamp='0'` 同时关闭高侧钳制、低侧抬升与跟随模式下的回退；`dataset.rifeTune='0'`、`rifeHalfRate='0'` 等。

## 2.2.15 改动（`src/content/video.js` 为主）
- **P0 跟随屏幕刷新率**：
  - 新设置 `rifeFollowRefresh`（默认 `true`，布尔白名单）；手动 `rifeMaxFps` 范围 30–120 → **30–240**（默认仍 60，仅关闭跟随时生效），弹窗滑杆范围由 `RANGES` 自动生成。
  - 新增 `_rifeFollowRefresh()`（`settings.rifeFollowRefresh === true`；**测试桩缺省视为手动**，兼容旧单测）、`_rifeFollowPending()`、`_rifeFollowWaiting()`（等首次 rAF 呈现采样，超 1.2s 退回手动上限）、`_rifeEffectiveMaxFps()`（跟随且 `_presentFps>=24` → `min(240, _presentFps)`；否则手动值）。
  - `_rifeUpdateTarget` 与 `_rifeFpsCapGate` 都改用 `_rifeEffectiveMaxFps()`：60fps 源在 120Hz 屏不再被旧默认 60 误关；60Hz 屏行为与旧版一致（60fps 源仍关闭）。
  - 上限关闭态保留 `_rifeCapLimit`（关闭时的有效上限）与 `_rifeFollowWaitAt`。跟随模式下上限抬高（例：窗口移到 120Hz 屏，60→120）且 `_srcFps` 已 ≤ limit-5 → **立即恢复**，不等 2s 迟滞。其余恢复迟滞逻辑不变。
  - 跟随模式因上限关闭时继续跑 rAF 采样：`_rifeOnSourceTick` 非活跃分支（`_rifeFpsCapped && follow && frameInterpolation===2`）调 `_ensureRifePresenter()`；`_ensureRifePresenter` 循环 `followSampling` 同样续订；暂停仍停循环，恢复后源帧 tick 重新拉起。
  - `_maybeGenerateRifeMid` 在 `_rifeFollowWaiting()` 时只确保呈现循环在跑并 return（不启动生成/不触发首次调优），超时后按手动上限继续。
- **P1 对齐器（`_rifeUpdateTarget`）**：
  - 常量 `_RIFE_ALIGN_MAX_MUL = 5`（4 张 mid + 源帧；`_planRifePair` 的 `phases.length<4`、`_rifeOutTexs` 4 张纹理已支持，无需动 `rife-rt.js`）。
  - 低侧抬升：`cand/src ≤ 5`。120Hz 跟随下：24fps×2/×3/×4 → 60/120/120fps（2.5×/5×/5×）；25fps×2/×3/×4 → 60/120/120fps（2.4×/4.8×/4.8×）；30fps×3 → 120fps。60Hz 下 24/25fps 行为与 2.2.10 相同（12fps×2 仍抬到 30fps，非 60）。
  - **回退**：跟随模式且抬不上去（如 144Hz 上 24fps×4=96 需 6×、25fps×4=100 需 5.76×、25fps×3=75 需 5.76×）时，退回不高于原目标、能整除呈现且 >1.02×源的最大分频（→72fps）；手动模式不做回退（保持原 48/50 等设定值）。
  - 144Hz 跟随：24×2=48（整除 3）、25×2=50→72（2.88×）、30×2=60→72（2.4×）、24×4=96→72、25×4=100→72。
- **弹窗 / 文案**：`popup.html` 帧插值板块在倍率后新增 `#rife-follow-refresh` 复选框与说明，手动上限标签改「RIFE 最高帧率（手动）」；`popup.js` 新增元素引用/渲染/change 处理/禁用联动（开启跟随时滑杆禁用，读数显示「自动（跟随刷新率）」）；`_locales/zh_CN` 与 `en` 新增 `rifeFollowRefreshLabel/Desc`、`rifeFollowAutoValue` 并更新 `rifeMaxFpsLabel/Desc`；README 帧插值条目同步。
- **诊断**：未新增字段（已有 `presentFps/effMul/outFps/aligned/clamped` 可直接核对；跟随时 `presentFps` 与 `outFps/effMul` 即结果）。
- **CHANGELOG/README/manifest/package** 更新为 2.2.15。

## 测试与验证
- 新增 `tools/test/rife-presentation.test.js` 3 条（跟随刷新率 120Hz 场景、144Hz 回退/手动不变、源码锚点）；`tools/test/rife-fps-cap.test.js` 3 条（闸门随刷新率、采样等待/超时兜底、手动模式不变）并在 `methodDefs` 补新方法、base 补 `_presentFps/_rifeCapLimit/_rifeFollowWaitAt`；`tools/test/settings.test.js` 更新 max 240、clamp 500→240、默认 `rifeFollowRefresh=true` 与布尔白名单断言。
- `npm run check` 退出 0，留证工作区 `check-2.2.15.log`；单测 520/520，eslint 0，baseline 0/48。
- **未做**：120/144Hz 真机实测（本机只有 60Hz + 无头 CFT；逻辑由单测覆盖）。真机验收请用户看诊断 `presentFps/outFps/effMul/aligned/clamped`：120Hz 屏 24fps×2 应看到 `out=60 aligned`，设 3×/4× 应到 `out=120 effMul=5/4.8`；60Hz 屏行为应同 2.2.14。

## 发布状态
- commit `c662190`，tag `v2.2.15`；`origin/release/2.2.0` 与 `v2.2.15` 指向 `c662190`；`origin/main` 仍 `22e52b8` 未动。
- 归档：`D:/hdr-vision-1.6.0/02-releases/hdr-vision-2.2.15.zip`（28 文件 / 3217.5 KB），SHA256 `9E23A3FEB93ED0BB2B9C42DEE52AFF81F21C1B9F1F60FC2437299E9A18EF1280`，`SHA256SUMS` 15/15 OK。
- 交接摘要本地提交（不推送）。

## 下一步
1. 用户真机重载 2.2.15：核对弹窗「跟随屏幕刷新率」默认勾选、手动滑杆置灰；看诊断行 `presentFps/outFps/effMul/aligned`；60Hz 回归确认 2.2.14 观感不变。
2. 高刷屏若 GPU 吃力（诊断 `gpuMs` 接近源帧间隔或出现降档/半速）：P3 候选为多相位 head 并行/融合（把 4–5 相位的 head 合成更少 dispatch）与把 `_stepRifeTier` 的 16ms 硬帽按源帧间隔放宽；144Hz 若需 24×4=144（6×，5 mid）需扩 `MAXT`/输出纹理到 5 并做 parity 校验。
3. 60Hz 屏上 3×/4× 仍被钳到 60（物理上限），如需弱机省算力可加「锁定倍率不抬档」选项（`rifeAlign` 类逃逸阀）；当前已有 `dataset.rifePresentClamp='0'`。

## 关键文件
- `src/content/video.js`：`_RIFE_ALIGN_MAX_MUL`、`_rifeFollowRefresh/_rifeFollowPending/_rifeFollowWaiting/_rifeEffectiveMaxFps`、`_rifeFpsCapGate`、`_rifeUpdateTarget`、`_ensureRifePresenter`、`_rifeOnSourceTick`、`_maybeGenerateRifeMid`、`_closeRifeForFpsCap`/`_resumeRifeFromFpsCap`/`_resetRifeState`。
- `src/shared/settings-schema.js`：`RANGES.rifeMaxFps`、`DEFAULT_SETTINGS.rifeFollowRefresh`、normalize 布尔白名单。
- `src/popup/popup.html` / `popup.js` / `_locales/{zh_CN,en}/messages.json`。
- `tools/test/{rife-presentation,rife-fps-cap,settings}.test.js`。
- `CHANGELOG.md`（2.2.15 段）、`README.md`、`docs/handover-2.2.15.md`。

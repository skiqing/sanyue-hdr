# 交接摘要：HDR Vision 2.2.14

> 新会话接手用。只记目标、约束、结论与状态，不复述过程。日期 2026-12-16。

## 目标
HDR Vision（Chrome MV3 / WebGPU / RIFE v7-small 帧插值扩展）的「GPU 利用率/吞吐」清单：
- 2.2.9–2.2.12：整除对齐的倍率/上限策略、帧混合防重影、RIFE 多相位单 submit（C1）
- 2.2.13：RIFE 输入取帧去 2D canvas，改 GPU 重采样 pass（C2）
- **2.2.14**：诊断补全（C3）—— 诊断面板 `rife` 行与 `readDiagnostics().rife` 新增适配器/特性、tier/半速、占空比、输入重采样耗时、submit 计数、调优命中来源
- 已提交、打标签、推送、打包并归档。
- 后续：用户真机复测 2.2.14；清单剩余项 B1 WebCodecs 离线批处理原型、A1/A2 画质档（关 `rifeDownscale`、120Hz 设 `rifeMaxFps=120`）、A3 更大模型档；或继续根据新诊断数据做优化。

## 约束
- **环境**：仓库 `D:\hdr-vision-1.6.0\source`；Node `D:\hdr-vision-1.6.0_20261207T000258\.tools\node-v26.15.0-win-x64\node.exe`；无头 Chrome `D:/hdr-vision-1.6.0_20261207T000258/.tools/cft/chrome-win64/chrome.exe`；归档区 `D:\hdr-vision-1.6.0\02-releases`；本会话工作区 `C:\Users\74048\WorkBuddy\2026-12-16-07-38-09\`。
- **发布惯例**：`manifest.json` + `package.json` 版本同步 → CHANGELOG → `npm run check` 留证 → `npm run pack` 出 `dist/hdr-vision-X.Y.Z.zip` → commit + tag `vX.Y.Z` → 推送 `origin HEAD:refs/heads/release/2.2.0` 与 tag（**远端 `main` 是 1.7.0 另一条产品线，勿动**；本地分支名为 `main`，`src refspec release/2.2.0` 不存在）→ zip 复制到 `02-releases/` 并追加 `SHA256SUMS`（大写哈希、LF 换行、`sha256sum -c` 全 OK）→ 写 `docs/handover-X.Y.Z.md` 并本地提交（按惯例不推送）。
- **门禁必须全绿**：`npm run lint`、`npm test`（当前 **514** 条）、`npm run check`（wgsl 含 rifeExt/rifeCopy / shader-parity / dual-output / probe-knobs / rife-contract / rife-parity / rife-tune / coverage / verify-baseline / baseline --check 0/48）。
- **质量红线**：默认关闭插帧路径零差异（baseline 0/48）；RIFE 多相位单相位逐位等价（`multi max=0.0/255 · timed max=0.0/255`）；RIFE 输入新路径与旧 canvas 逐位等价（content `max=0`）；2.2.14 仅新增诊断/探针，不改变渲染输出与 RIFE 生成结果。
- **诊断逃逸阀沿用**：`dataset.rifePresentClamp='0'`、`dataset.rifeTune='0'`、`dataset.rifeTuneTimeout='<ms>'`、`dataset.rifeHalfRate='0'`、`dataset.rifePaceLog`/`rifeGpuProbe='wall'`、`dataset.rifeStaticSkip='0'/'full'`。
- **HDR 源（`hdrMode > 0`）自动禁用 RIFE**；帧混合模式（`frameInterpolation=1`）不建 RIFE 纹理、不推理。

## 已确认结论
- **2.2.14（C3）诊断字段（`video.js` `readDiagnostics().rife`）**：
  - `adapter`：适配器描述（缺失时 `vendor architecture device` 拼接，不再拼 `deviceType`，避免出现 "amd rdna-2 cpu" 这类误导值）；`features`：设备实际可用能力数组（`shader-f16` / `subgroups` / `timestamp-query`）。
  - `tier`（`_rifeTierIdx` 0/1/2）、`halfRate`（`_rifeHalfRate`）；`degraded` / `warming` 状态也带同一组补充字段。
  - `duty`：RIFE GPU 占空比（%）。`_noteRifeGpuMs` 里累计窗口：相邻 pair 完成间隔 0<dt<1000ms 才累加 `_rifeDutySpan += dt`、`_rifeDutyBusy += gpuMs`，跨度 ≥1000ms 时 `_rifeDutyPct = busy/span*100`（1 位小数）并滚动清零；>1s 空档（暂停）重新起窗。换 tier / `_resetRifeState` 调 `_resetRifeDuty()` 清零；`_rifeDutyAt` 用 `> 0` 判有效。
  - `input`（`ext`/`copy`，沿用）、`inputMs`（输入重采样 **pass** 的 GPU 耗时均值，timestamp-query 每 4 帧采样、窗口最近 8 次、2 位小数；非法/≥500ms 丢弃；设备不支持为 null）、`inputCpuMs`（主线程 `_copyVideoToRifeTex` 同步提交耗时均值，最近 16 次窗口，3 位小数）。
  - `submits`：`{ rife, pairs, phases, perPair, input, inputFrames }`。`rife-rt.js` createRT 内 `stats = { submits, pairs, phases }`：`recordMulti` 一次 `+1/+1/+ts.length`、`runPair` 一次 `+1/+1/+1`、`runPairTimed` 计时成功分支一次、`prepPair` 一次、`runT` 一次；`runPairTimed`/`runPairMultiTimed` 回退分支调用普通路径不重复计数。`perPair = round(submits/pairs, 1)`（C1 合并后应恒为 1）。`input`/`inputFrames` 来自 `_rifeInputDraw` 的 submit/帧计数（每帧 1 次 submit）。
  - `tune`：`{ status, desc, ms }`。`rife.js` 新增 `_tuneInfo` Map（key=适配器|ci×co|w16×h16）与 `noteTuneInfo`：`cache`（命中持久化缓存，ms=0）、`fresh`（首次实测并写盘，ms=耗时）、`disabled`（`rifeTune=0`）、`timeout`（调优超时）、`fail`（抛错）、`invalid`（结果未过 sanitize）。经 `HdrRife.getRuntimeInfo(device, w, h)` 暴露 `{ tune, stats }`（stats 来自 `_rt`/`_rtCache` 对应 rt 的 `stats`，兼容无 stats 的桩）。
  - **`inputMs` 语义边界**：只夹重采样 render pass，**不含** copy 路径的 `queue.copyExternalImageToTexture` 上传（该 API 只在 `GPUQueue` 上；实测 `GPUCommandEncoder.copyExternalImageToTexture` 不是函数，见排除项）。主线程取帧整体成本看 `inputCpuMs`；上传带宽量看 `v.uploadMB`。真机 E2E：ext 0.04ms、copy 0.04–0.06ms（走的是 pass 重采样）；`inputCpuMs` 本机 E2E 约 1.2ms（含 importExternalTexture/createBindGroup/submit 的主线程成本，copy 与 ext 相近）。
- **探针实现（`video.js`）**：`_ensureRifeInputProbe()` 同主管线口径（需 `timestamp-query` 特性；2 点 querySet + resolve buffer + readback buffer；失败静默停用）；`_rifeInputDraw(pipeline, bindGroup, view)` 每 4 帧用 render pass `timestampWrites` begin=0/end=1 夹住重采样 pass，同 encoder `resolveQuerySet` + `copyBufferToBuffer` 后单次 submit，再后台 `_readRifeInputGpuTime()`（`_rifeInPending` 防重入）；探测编码失败退回无探针编码；destroy 释放 `_rifeInTq/_rifeInResolve/_rifeInBuf`（放在 C2 清理块之后，避免影响 2.2.13 测试的 600 字符切片锚点）。
- **面板（`popup.js` + `_locales`）**：`rife` 生效行追加 `{effMul}× → {outFps}fps`、`呈现 {presentFps}fps`、`占空 {pct}%`、`输入 {path} {inputMs}ms`、`提交 {perPair}/对`、`tier n/半速`（仅 tier>0 或半速时）、`调优 缓存/首次/禁用/超时/失败/无效`；新增 13 个键进 `zh_CN` 与 `en`（`diagRifeOut/PresentFps/Duty/Input/Submits/Tier/Half/TuneCache/TuneFresh/TuneDisabled/TuneTimeout/TuneFail/TuneInvalid`）。
- **本机实测（`c2-e2e.js`，真实扩展 + CFT Chrome，三场景均 active、errs=0、exc=0）**：
  - 720p 1:1 25fps 2×：`input=ext`、`duty=25.2`、`inputMs=0.04`、`inputCpuMs=1.269`、`submits={rife:119,pairs:119,phases:262,perPair:1,input:121,inputFrames:121}`、`tune={status:'fresh',desc:'v4 coc4/slab12 · wg16x8 · s2 v4 coc8/slab6',ms:5681}`、`gpuMs=8.4`、`adapter='amd rdna-2'`、`features=[shader-f16,subgroups,timestamp-query]`、`tier=0`、`halfRate=false`、`drawFps=60`。
  - 1080p→720p 降采样 25fps 2×：`input=copy`、`duty=22.7`、`inputMs=0.04`、`submits={137,137,301,perPair:1}`、`tune={status:'cache',ms:0}`、`gpuMs=9.7`、`drawFps=60`。
  - 1440×1080→1088 原分辨率 25fps 2×：`input=copy`、`duty=38.9`、`inputMs=0.06`、`submits={120,120,264,perPair:1}`、`tune={status:'fresh',desc:'v4 coc4/slab16 · s2 v4 coc8/slab6',ms:6151}`、`gpuMs=15.4`、`drawFps=60`。
  - 报告在工作区 `c2-e2e-report.json`。
- **门禁**：单测 514/514（新增 `tools/test/rife-diag.test.js` 6 条；更新 `rife-input-gpu.test.js` 的 `_rifeInputDraw` 3 参锚点）；eslint 0；`npm run check` 退出 0（留证 `check-2.2.14.log`：wgsl 全过，parity 6.00/5.00ms，multi 0.0/255，timed 0.0/255，rife-tune 通过，baseline 0/48）。首轮曾仅因 parity 性能门禁抖动（6.50ms > 6.0）失败一次，独立重跑 2 次后通过（6.00/4.90），属既有共享 GPU 环境噪声。

## 已排除方案（勿重走）
- 2.2.9–2.2.13 排除项沿用（不移植 MVTools、不按显示器型号、不改回全局阈值、不降档到更小整除值、帧混合不改回全局阈值、tier 之外直接降级不做、copy 路径不得用 staging 按 cw×ch 缩小拷贝、不把 RIFE 输入画回 canvas 等）。
- 2.2.14：**不要尝试用 `encoder.copyExternalImageToTexture` 把 copy 路径上传并入 encoder**——实测 Chrome WebGPU 该方法是 `undefined`（`copyExternalImageToTexture` 只在 `GPUQueue` 上），尝试会抛错并触发探针停用；`_rifeInputDraw` 保持 3 参（`pipeline, bindGroup, view`）与单 submit。
- 不要用 `encoder.writeTimestamp(querySet, idx)` 做输入计时——该 API 在本机 Chrome 同样不存在（`_rifeInputDraw` 首次尝试即抛错导致 `inputMs=null`）；改用 render pass `timestampWrites`。
- `adapter` 回退串不要拼 `deviceType`（Chrome 适配器信息常缺省回落 `'cpu'`，会显示 "amd rdna-2 cpu"）。
- 不把占空比当性能门禁（环境相关），只作诊断展示；不要把 `inputMs` 宣传为 copy 路径上传总耗时。

## 当前状态
- **工作树**：2.2.14 发布提交后干净；本地 `main` 之上有本交接摘要本地提交（不推送）。
- **2.2.14 已发布**：commit `9a86d61`，tag `v2.2.14`；`origin/release/2.2.0` 与 `v2.2.14` 指向 `9a86d61`；`origin/main` 仍为 `22e52b8` 未动。
- **归档**：`D:/hdr-vision-1.6.0/02-releases/hdr-vision-2.2.14.zip`（28 文件 / 3215.1 KB），SHA256 `321B87A19BC8538D6054C3ADC31A7CA6144F0A4EC523B19E88A3163161B87426`，`SHA256SUMS` 14/14 OK。
- **前版记录**：2.2.13 `89934f9`（`333878DF…`）；2.2.12 `b1326b0`（`7013333C…`）；2.2.11 `2524cd3`（`76126F05…`）；2.2.10 `61b4080`（`40B6DC33…`）。
- **工作区留档**：`check-2.2.14.log`、`c2-e2e.js` / `c2-e2e-report.json`、`rife-input-verify.js` / `rife-input-verify-report.json`、`assets/`（p720-25 / p1080-25 / p1440-25 / quad720 mp4）。

## 下一步
1. 用户真机复测 2.2.14（`chrome://extensions` 重载）：打开诊断面板看「帧插值」行是否出现 `2.4× → 60fps · 呈现 60fps · 占空 xx% · 输入 ext/copy x.xxms · 提交 1/对 · 调优 缓存/首次`；把面板复制文本或截图反馈，用于判断占空比低是节拍/预算还是输入/调优问题。
2. 新诊断读数可支撑的后续优化：若 `inputCpuMs` 偏高（当前 E2E ~1.2ms）可评估 ext 路径主线程开销（`importExternalTexture`/bindGroup 创建）；若 `duty` 低而 `gpuMs` 不高属实时节拍极限（24/25fps 每对间隔 ~40ms），只能靠 B1 离线批处理/更高源帧率解决；若 `tune.status` 常为 `timeout/fail/disabled` 检查 `dataset.rifeTune` 与缓存。
3. 可选继续项：B1 WebCodecs 离线批量插帧原型；A1 关 `rifeDownscale`、A2 120Hz+`rifeMaxFps=120`；A3 更大模型档。
4. 已知边界沿用：copy 路径下源同时含 cleanAperture 且 padded 的裁剪口径差异（2.2.0 已知罕见组合）；external 输入依赖 `_externalPad()` 实测；高刷屏非整除呈现均匀性待真机验证；`inputMs` 不含 copy 上传拷贝。

## 关键文件 / 版本
- **版本**：2.2.14（`manifest.json` / `package.json`）；标签 `v2.2.14`；commit `9a86d61`；发布包 `dist/hdr-vision-2.2.14.zip`；归档 `D:/hdr-vision-1.6.0/02-releases/hdr-vision-2.2.14.zip`。
- `src/content/video.js`：`readDiagnostics().rife` 新字段（`adapter/features/tier/halfRate/duty/inputMs/inputCpuMs/submits/tune`）、`_ensureRifeInputProbe`、`_readRifeInputGpuTime`、`_rifeInputDraw`、`_resetRifeDuty`、`_noteRifeGpuMs` 占空比累加、`_resetRifeState`/`_stepRifeTier` 重置、destroy 释放探针资源、`_copyVideoToRifeTex` 调用点计时 `inputT0`。
- `src/content/rife-rt.js`：createRT `stats` 计数与返回、各生产 submit 点计数。
- `src/content/rife.js`：`_tuneInfo`/`noteTuneInfo`、`ensureConvTune` 各状态记录、`getRuntimeInfo(device,w,h)`、`HdrRife` 导出。
- `src/popup/popup.js` 与 `_locales/zh_CN/messages.json`、`_locales/en/messages.json`：13 个新键与面板渲染。
- `tools/test/rife-diag.test.js`（新，6 条）、`tools/test/rife-input-gpu.test.js`、`tools/test/stage4-release.test.js` 锚点更新。
- `CHANGELOG.md`（2.2.14 段）；`docs/handover-2.2.13.md` … `handover-2.2.9.md`。

## 未决问题
- 2.2.14 真机观感/读数未复测（仅无头 E2E + 门禁）。
- copy 路径上传拷贝的 GPU 时间未直接计量（`inputMs` 仅重采样 pass）；如需精确归因需单独方案（例如 queue 前后时间戳/多次采样，但不要用 encoder.copyExternalImageToTexture）。
- `check-rife-parity` 性能阈值受共享 GPU 噪声影响偶发抖动。

## 验收标准
- `npm run check` 全绿：单测 514、eslint 0 错、wgsl 全通过、parity 在容差/阈值内、multi max ≤ 6/255（实测 0.0）、baseline 0/48。
- C3 验收：`diag.video.rife` 含 `adapter/features/tier/halfRate/duty/inputMs/inputCpuMs/submits/tune`；E2E 三场景 active、无 GPU 校验错误、`perPair=1`、`tune.status` 正确区分 fresh/cache；popup 行展示新字段且双 locale 键齐全；旧字段/旧内容脚本兼容。
- 发布完成判据：manifest/package 版本一致、zip 包内版本一致、commit + tag 已推 `origin/release/2.2.0`、zip 已入 `02-releases/` 且 `sha256sum -c SHA256SUMS` 全 OK（14/14）、工作树干净。

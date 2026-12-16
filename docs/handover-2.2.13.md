# 交接摘要：HDR Vision 2.2.13

> 新会话接手用。只记目标、约束、结论与状态，不复述过程。日期 2026-12-16。

## 目标
HDR Vision（Chrome MV3 / WebGPU / RIFE v7-small 帧插值扩展）在 2.2.13 已完成：
- 2.2.9–2.2.12：整除对齐的倍率/上限策略、帧混合防重影、RIFE 多相位单 submit（C1）
- **2.2.13**：RIFE 输入取帧去 2D canvas（C2）—— 改为 GPU 全屏三角重采样 pass（external 零拷贝优先 / 源尺寸 staging 兜底），移除每帧主线程 `drawImage` 光栅化与 canvas 快照上传
- 已提交、打标签、推送、打包并归档。
- 后续：继续「GPU 利用率/吞吐」清单剩余项（C3 诊断补全、B1 WebCodecs 离线批处理、A1/A2 画质档、A3 更大模型档）或用户真机反馈。

## 约束
- **环境**：仓库 `D:\hdr-vision-1.6.0\source`；Node `D:\hdr-vision-1.6.0_20261207T000258\.tools\node-v26.15.0-win-x64\node.exe`；无头 Chrome `D:/hdr-vision-1.6.0_20261207T000258/.tools/cft/chrome-win64/chrome.exe`（`CHROME_PATH`）；归档区 `D:\hdr-vision-1.6.0\02-releases`；本会话工作区 `C:\Users\74048\WorkBuddy\2026-12-16-07-38-09\`。
- **发布惯例**：`manifest.json` + `package.json` 版本同步 → CHANGELOG → `npm run check` 留证 → `npm run pack` 出 `dist/hdr-vision-X.Y.Z.zip` → commit + tag `vX.Y.Z` → 推送 `origin release/2.2.0`（**远端 `main` 是 1.7.0 另一条产品线，勿动**）→ zip 复制到 `02-releases/` 并追加 `SHA256SUMS`（大写哈希、LF 换行、`sha256sum -c` 通过）→ 写 `docs/handover-X.Y.Z.md` 并本地提交（按惯例不推送）。
- **门禁必须全绿**：`npm run lint`、`npm test`（当前 **508** 条）、`npm run check`（wgsl 含 rifeExt/rifeCopy / shader-parity / dual-output / probe-knobs / rife-contract / rife-parity / rife-tune / coverage / verify-baseline / baseline --check 0/48）。
- **质量红线**：默认关闭插帧路径零差异（baseline 0/48）；RIFE 多相位与单相位逐位等价（实测 `multi max=0.0/255 · timed max=0.0/255`，阈值 ≤6/255）；RIFE 输入新路径与旧 canvas 路径逐位等价（content `max=0`）。
- **源码锚点**：`settings.test.js` 的 `fn fragmentMain(` 计数现为 3（videoFragment + image + rifeInput 模板体），`SharedVideoResources` VM 上下文需注入 `rifeInputShaderCode/rifeInputShaderCopy` 空串；`rife-input-gpu.test.js` 锚定 `_copyVideoToRifeTex`/`_rifeInputDraw`/`_ensureRifeStage`/`_rifeInputWriteUbo`/`_ensureRifeInputUbo` 与 `input: this._rifeInputPath || null`。
- **诊断逃逸阀**：`dataset.rifePresentClamp='0'`、`dataset.rifeTune='0'`、`dataset.rifeHalfRate='0'`、`dataset.rifePaceLog`/`rifeGpuProbe='wall'`；新增 `diag.video.rife.input`（`ext`/`copy`）= 最近一次取帧实际路径。
- **HDR 源（`hdrMode > 0`）自动禁用 RIFE**；帧混合模式（`frameInterpolation=1`）不建 RIFE 纹理、不推理。

## 已确认结论
- **2.2.13（C2）输入重采样**：
  - `shaders.js`：`rifeInputShaderBody(texDecl, sampleExpr)` 生成两份 WGSL（`rifeInputShaderCode` = `texture_external` + `textureSampleBaseClampToEdge`；`rifeInputShaderCopy` = `texture_2d<f32>` + `textureSample`）。全屏三角；`uv = clamp(position.xy / content.xy, 0, 1)`，`srcUv = uv * srcScale + srcOffset`，返回 `vec4(color.rgb, 1.0)`。目标 `rgba8unorm`。补齐行/列由 uv clamp 精确拉伸末行/末列。
  - `shared-resources.js`：`rifeInputLayoutExt`（externalTexture/filtering sampler/uniform）、`rifeInputLayoutCopy`（float texture/sampler/uniform）+ 两个 pipeline layout；`getRifeInputPipeline(useExternal)` 未就绪触发 `_buildRifeInputPipeline` 异步编译（`createPipelineCheckedAsync`），单变体重试上限 2（`_rifeInputRetries`），`_disposed` 拒绝、`invalidPipelines` 校验；`destroy` 清管线/缓存/模块。
  - `video.js` `_copyVideoToRifeTex(tex, w, h)`：① `useExternalTexture` 且 ext 管线就绪且 `importExternalTexture` 成功 → 按 `_externalPad()` 的 `topUV/bottomUV` 写 `sy=1-top-bottom, oy=top` → 重采样到 `_rifeCurrTex`（`_rifeInputPath='ext'`）；② 否则 copy 路径：`copyExternalImageToTexture(video → staging[w,h] 1:1)` + copy 变体重采样（`_rifeInputPath='copy'`）。staging 按 (w,h) 复用、旧纹理 `onSubmittedWorkDone().then(destroy)`；参数 UBO（32B，6 f32：contentX/contentY/srcScaleX/srcScaleY/srcOffsetX/srcOffsetY）按值键控写；目标 view 用 WeakMap 缓存；`_rifeInputDraw` 单 encoder 单 render pass 单 submit。
  - `_resetRifeState` 清 `_rifeInUboKey`/`_rifeInputPath`；destroy 释放 `_rifeInUbo`/`_rifeStageTex`/`_rifeInputViews`。
  - 已移除 `_rifeInputCanvasFor` / `_rifeInputCanvas*`；不再有 `drawImage(video…)` 到 canvas 的路径。
- **实测（本机 RX 6800 XT / ANGLE D3D11）**：
  - 像素等价（`rife-input-verify.js`，旧 canvas 路径为 ref）：720p 1:1、1080p→720p 降采样、1440×1080→1440×1088 三例，ext 与 copy 的 content 均 `max=0 mean=0`；补齐行新路径 `padVsLastRow=0`（精确拉伸末行），旧路径 `refPadVsLastRow=217`（拷贝混叠，属旧实现小瑕疵）。
  - 耗时（同帧 60 次重复，GPU 队列完成/次）：720p 旧 0.62ms → ext 0.24ms；1080p→720p 0.63 → 0.13ms；1440×1080→1440×1088 0.88 → 0.14ms；copy 路径 0.67 / 0.62 / 0.59ms（均不慢于旧 canvas，1080p 下拷贝带宽与旧路径相当）。
  - 端到端（`c2-e2e.js`，真实扩展 + CFT Chrome）：720p 25fps 2× 走 `input=ext`（gpuMs 9.8）；1080p→720p 降采样与 1440×1080 原分辨率因 probe 检测 padded 自动切 auto 快照 → `input=copy`（gpuMs 9.4 / 14.3）；三者均 `status=active`、`effMul=2.4`、`outFps=60`、`drawFps=60`、`errs=0`。
  - 门禁：单测 508/508；eslint 0；`npm run check` 退出 0（留证 `check-2.2.13.log`：wgsl 全部通过含 rifeExt/rifeCopy，parity 中位 5.80/4.60ms，multi 0.0/255，baseline 0/48）。
- **沿用的旧结论**：输出目标 `out=min(src×mul, rifeMaxFps)` → 高侧钳制 → 低侧对齐整除 presentFps；blend 运动自适应权重 `smoothstep(0.012,0.05)`；2.2.12 单 submit + per-phase `filmBufs`；auto 模式在 `probe.padded && hdrMode===0` 时 `useExternal=false`（走 2D 快照），因此 padded 源 RIFE 输入走 copy 路径；非 padded 源走 external 路径，两者都与主管线取帧口径一致。

## 已排除方案（勿重走）
- 2.2.11/2.2.12 排除项沿用（不移植 MVTools、不按显示器型号、不改回全局阈值、不动 `filmBuf` 共享等）。
- 2.2.13：copy 路径不得用「staging 直接按 cw×ch 缩小拷贝」——本机实测 `copyExternalImageToTexture` 在 copySize < 源尺寸时是按左上裁剪而非缩放（1080p→720p 采样中心色完全不同 `[208,253,9]` vs ref `[10,20,174]`）；必须按源尺寸 1:1 staging 再用 shader 重采样。
- 不把 RIFE 输入画回 canvas（即使 OffscreenCanvas 也有快照上传成本）；staging 仅在 external 未就绪/import 失败或主路径本身非 external 时分配。

## 当前状态
- **工作树**：2.2.13 发布提交后干净；`main` 在发布提交之上有本地交接摘要文档提交（不推送）。
- **2.2.13 已发布**：commit `89934f9`，tag `v2.2.13`；`origin/release/2.2.0` 与 `v2.2.13` 指向 `89934f9`；`origin/main` 仍为 `22e52b8` 未动。
- **归档**：`D:/hdr-vision-1.6.0/02-releases/hdr-vision-2.2.13.zip`（28 文件 / 3210.7 KB），SHA256 `333878DFFB1C285D5FD5B8709469A1E151D3AC3010E746B8F46F61F90A351D25`，`SHA256SUMS` 13/13 OK。
- **前版记录**：2.2.12 `b1326b0`（`7013333C…`）；2.2.11 `2524cd3`（`76126F05…`）；2.2.10 `61b4080`（`40B6DC33…`）。
- **工作区留档**：`check-2.2.13.log`、`c2-e2e.js` / `c2-e2e-report.json`、`rife-input-verify.js` / `rife-input-verify-report.json`、`assets/p720-25.mp4`、`assets/p1080-25.mp4`、`assets/p1440-25.mp4`、`assets/quad720.mp4`。

## 下一步
1. 用户真机复测 2.2.13（`chrome://extensions` 重载）：观察 B 站/长视频 RIFE 2×/3× 下画面是否正常（尤其 1080p padded 源与 720p 源）、主线程是否更轻松；诊断看 `rife.input` 是否为 `ext`（非 padded 源）或 `copy`（padded/快照源）。
2. 可选继续项：C3 诊断补全（`adapter`/`tier`/`adapterFeatures`/convTune 命中/占空比/每帧拷贝耗时）；B1 WebCodecs 离线批量插帧原型；A1 关 `rifeDownscale`、A2 120Hz+`rifeMaxFps=120`；A3 更大模型档。
3. 已知边界：copy 路径下若源同时含 cleanAperture 且被判定 padded，`copyExternalImageToTexture` 与主管线 2D 快照的裁剪口径可能不同（2.2.0 已知问题，padded+cleanAperture 组合罕见）；external 输入同样依赖 `_externalPad()` 实测，探测未完成瞬态可能带几帧补齐行。
4. 高刷屏（120/144Hz）60fps 上限非整除场景呈现均匀性仍待真机验证；RIFE 自动降级到帧混合时 uniform 仍为 2 的语义修正待单独立项。

## 关键文件 / 版本
- **版本**：2.2.13（`manifest.json` / `package.json`）；标签 `v2.2.13`；commit `89934f9`；发布包 `dist/hdr-vision-2.2.13.zip`；归档 `D:/hdr-vision-1.6.0/02-releases/hdr-vision-2.2.13.zip`。
- `src/content/shaders.js`：`rifeInputShaderBody` / `rifeInputShaderCode` / `rifeInputShaderCopy`；帧混合分支。
- `src/content/shared-resources.js`：`rifeInputLayoutExt/Copy`、`getRifeInputLayout/Pipeline`、`_buildRifeInputPipeline`、destroy 清理。
- `src/content/video.js`：`_copyVideoToRifeTex`、`_rifeInputView`、`_ensureRifeInputUbo`、`_rifeInputWriteUbo`、`_rifeInputDraw`、`_ensureRifeStage`、`_resetRifeState`、`destroy`、`diag` 的 `rife.input`。
- `tools/test/rife-input-gpu.test.js`（新，C2 锚点/行为）、`tools/test/stage4-release.test.js`、`tools/test/settings.test.js`、`tools/test/frame-blend.test.js`、`tools/test/rife-single-submit.test.js`。
- `tools/check-wgsl.js`（rifeExt/rifeCopy 编译项）。
- `docs/handover-2.2.9.md` … `handover-2.2.13.md`；`docs/rife-perf-retest-2026-12-15.md`。

## 未决问题
- 2.2.13 真机观感/帧间连续性未复测（仅像素级等价 + 真 GPU 无头 E2E + 门禁）。
- copy 路径与 cleanAperture 的组合边界（见上）；external 路径在 `_externalPad` 未测完的瞬时窗口行为。
- `check-rife-parity` 性能阈值属共享 GPU 环境噪声，留意偶发抖动即可。
- 高吞吐仍只能走 B1 离线链路。

## 验收标准
- `npm run check` 全绿：单测 508、eslint 0 错、wgsl 全通过、parity 在容差/阈值内、multi max ≤ 6/255（实测 0.0）、baseline 0/48。
- C2 验收：RIFE 输入路径源码无 canvas 中转；新旧路径像素等价 `max=0`；补齐行拉伸 `padVsLastRow=0`；E2E 三场景 `status=active`、`drawFps=60`、无 GPU 校验错误、`input` 字段正确反映 ext/copy。
- 发布完成判据：manifest/package 版本一致、zip 包内版本一致、commit + tag 已推 `origin/release/2.2.0`、zip 已入 `02-releases/` 且 `sha256sum -c SHA256SUMS` 全 OK（13/13）、工作树干净。

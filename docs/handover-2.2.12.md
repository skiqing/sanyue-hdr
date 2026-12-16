# 交接摘要：HDR Vision 2.2.12

> 新会话接手用。只记目标、约束、结论与状态，不复述过程。日期 2026-12-16。

## 目标
HDR Vision（Chrome MV3 / WebGPU / RIFE v7-small 帧插值扩展）在 2.2.12 已完成：
- 2.2.9：整数倍率插帧（`rifeMultiplier` 2/3/4）+ 输出帧率上限（`rifeMaxFps`）、按实测呈现节奏（rAF）跳过无法上屏的相位、HDR 主管线 GPU 计时归因
- 2.2.10：输出低于实测呈现帧率且不能整除呈现帧率时抬到最小整数分频（24×2/25×2 @60Hz → 60fps / 2.5×、2.4×）
- 2.2.11：帧混合（blend）改运动自适应防重影 + 帧混合/关闭模式不再后台生成 RIFE
- **2.2.12**：RIFE 多相位生成合并单次 submit（C1）；FiLM 参数按相位隔离
- 已提交、打标签、推送、打包并归档。
后续：继续「GPU 利用率/吞吐」分析里的其余项（C2 输入拷贝、C3 诊断补全、B1 WebCodecs 离线批处理等）按用户选择推进。

## 约束
- **环境**：仓库 `D:\hdr-vision-1.6.0\source`；Node `D:\hdr-vision-1.6.0_20261207T000258\.tools\node-v26.15.0-win-x64\node.exe`；无头 Chrome `D:/hdr-vision-1.6.0_20261207T000258/.tools/cft/chrome-win64/chrome.exe`（`CHROME_PATH`）；归档区 `D:\hdr-vision-1.6.0\02-releases`；本会话工作区 `C:\Users\74048\WorkBuddy\2026-12-16-07-38-09\`。
- **发布惯例**：`manifest.json` + `package.json` 版本同步 → CHANGELOG/README → `npm run check` 留证 → `node tools/pack.js` 出 `dist/hdr-vision-X.Y.Z.zip` → commit + tag `vX.Y.Z` → 推送 `origin release/2.2.0`（**远端 `main` 是 1.7.0 另一条产品线，勿动**）→ zip 复制到 `02-releases/` 并追加 `SHA256SUMS`（大写哈希、LF 换行、`sha256sum -c` 通过）。
- **门禁必须全绿**：`npm run lint`、`npm test`（当前 503 条）、`npm run check`（wgsl / shader-parity / dual-output / probe-knobs / rife-contract / rife-parity / rife-tune / coverage / verify-baseline / baseline --check 0/48）。
- **质量红线**：默认关闭插帧路径零差异（baseline 0/48）；RIFE 多相位与单相位输出逐位等价（当前 0.0/255，阈值 ≤6/255）。
- **源码锚点**：`rife-fps-cap.test.js` 要求 `rifeEpoch` 捕获位于 `generateMid(...)` 前 400 字符内；`rife-presentation.test.js` 锚定 `generateMids(...)`、`runPairMultiTimed(prevTex, currTex, ts, outTexs)`、`function runPairMultiTimed(a, b, ts, outTexs)` 等字符串，改注释/fn 名时勿破坏。
- **诊断逃逸阀**：`dataset.rifePresentClamp='0'` 关闭高侧钳制与低侧对齐；`dataset.rifeTune='0'` 禁调优；`dataset.rifeHalfRate='0'` 禁半速；`dataset.rifePaceLog`/`rifeGpuProbe='wall'`（计时口径）。
- **HDR 源（`hdrMode > 0`）自动禁用 RIFE**；帧混合模式（`frameInterpolation=1`）不建 RIFE 纹理、不推理。

## 已确认结论
- **2.2.12（C1）多相位单 submit（`rife-rt.js`）**：
  - 新增 `recordMulti(a, b, ts, outTexs, timedSlot, tsEndTs)`：一个 encoder 内 `recordTrunk` → 对每个相位 `recordHead(ts[i], outTexs[i], enc, end, i)` → 若计时则同一 encoder 末尾 `resolveQuerySet` + `copyBufferToBuffer`，最后 `device.queue.submit([enc.finish()])`；`runPairMulti` 与 `runPairMultiTimed` 都走它（2+N+1 次 submit → 1 次）。
  - `recordHead(t, outTex, enc, tsEnd, phase = 0)`：`filmBufs[MAXT]`（每相位一份 `2*C2` FiLM 存储缓冲）+ `filmTByPhase`（按相位缓存 t）；f16 路径 cb6 绑定组 `bgB6s[phase]`（`pConvB6` 对 `filmBufs[phase]`，权重包 `cbWt` 只生成一次）；非 f16 路径 `bgFilms[phase]`（独立 film pass）。旧共享 `filmBuf` / `lastFilmT` 已移除。
  - 计时口径不变：trunk 首 pass 写 timestamp idx0，最后一个 head 的 pass 写 idx1；`gpuMs` 仍只含 RIFE 自身 GPU 执行。
  - 数值/性能门禁：多相位等价 `multi max=0.0/255 · timed max=0.0/255`；`runPairTimed` 输出与 `runPair` 一致 0/255；720p 全链/静态 5.00/5.10ms。
- **前版结论沿用**：
  - 输出目标：`out = min(srcFps×mul, rifeMaxFps)` → 高侧钳到 `presentFps×1.03+0.5` 以下 → 低侧对不能整除 presentFps 的 out 抬到最小整除（≤上限、≤present、effMul≤4）。
  - 帧混合：逐像素 `diffMax` + `smoothstep(0.012,0.05)`，运动区取当前帧（权重 1），静态区保留 50/50。
  - 实测硬件口径（RX 6800 XT / 720p）：调优后单 mid GPU 忙时 ~2.5ms，`convTune`（v4/sg 内核）自动调优并按 (adapter, 网格) 持久化。
- **性能分析结论（用户 13:00 问）**：GPU 占用率低主要是实时节拍占空比低（24fps 每 41.7ms 才一对，gpuMs 6.5–9.6ms → 16–23%）+ 60Hz 屏 60fps 上限 + v7-small 小模型低并行；不是提交开销主导（≤5–8%）。优化选项：C1 单 submit（已做）、C2 输入拷贝去 2D canvas 主线程、C3 诊断补全（adapter/tier/占空比/tune 状态）、A1 关 `rifeDownscale`/A2 120Hz+120fps/A3 更大模型档、B1 WebCodecs 离线批处理（实时 `<video>` 路径做不到跨对批处理）。

## 已排除方案（勿重走）
- 2.2.11 及以前排除项沿用（不移植 MVTools、不按显示器型号、不降档到更小整除值、帧混合不改回全局阈值、tier 之外直接降级不做等）。
- 2.2.12：不把多相位的各 head 拆成多次 submit（已合并且实测等价）；不为省 submit 把 `filmBuf` 继续做成共享单缓冲（单 submit 内相位会互相覆盖）；`cbPack4/cbW` 不可对同一权重重复调用（会消费 `wbuf[name]`）。

## 当前状态
- **工作树**：2.2.12 发布提交后干净；本地 `main` 在发布提交之上另有 2.2.9–2.2.12 交接摘要文档提交（本地记录，不影响发布产物）；远端 `main` 未动（`22e52b8`）。
- **门禁**：503/503 单测通过；`npm run check` 退出 0（留证 `check-2.2.12-final.log`：multi 0.0/255、rife-tune 通过、baseline 0/48、720p 5.00/5.10ms）。注：`check-rife-parity` 静态跳过性能门禁（阈值 6.0ms）在用户 Chrome/共享 GPU 下有抖动（出现过 6.10–7.30ms），独立重跑 3/3 通过（5.0–5.5ms），属环境噪声。
- **2.2.12 已发布**：commit `b1326b0`，tag `v2.2.12`；`origin/release/2.2.0` 与 `v2.2.12` 指向 `b1326b0`；`dist/hdr-vision-2.2.12.zip`（28 文件 / 3207.9 KB）；归档 SHA256 `7013333CAD262ECE69D874BBA5E51606C1C5C62020AA283F6CF86F51709166A0`；`SHA256SUMS` 12/12 OK。
- **前版记录**：2.2.11 `2524cd3`（SHA256 `76126F05…`）；2.2.10 `61b4080`（`40B6DC33…`）。
- **推送注意**：本机代理对 github 间歇失败；分支与标签分开重试即可（本次一次成功）。

## 下一步
1. 用户真机复测 2.2.12：换扩展后 2×/3×/4× 多相位是否正常（无相位串帧、无 t 参数错位导致的闪烁），诊断 `rife.gpuMs`/`phases`/`effMul` 是否正常。
2. 备选未做项（用户可能继续点）：C2 输入拷贝去 2D canvas（OffscreenCanvas / 保留裁剪语义的 external 直拷）；C3 诊断补全（`tier`/adapter/占空比/调优命中）；B1 WebCodecs 离线批处理原型；A3 模型档位；C1 后续可看是否把 `runMulti`（buffer harness）也合并（非生产路径）。
3. 高刷屏（120/144Hz）60fps 上限非整除场景呈现均匀性仍待验证。
4. RIFE 自动降级到帧混合时 uniform 仍为 2、未真正进入 blend 分支（语义修正待单独立项）。
5. 新版本发布沿用「约束」中的流程（下一版本号 2.2.13 或更高）。

## 关键文件 / 版本
- **版本**：2.2.12（`manifest.json` / `package.json`）；标签 `v2.2.12`；commit `b1326b0`；发布包 `dist/hdr-vision-2.2.12.zip`；归档 `D:/hdr-vision-1.6.0/02-releases/hdr-vision-2.2.12.zip`。
- `src/content/rife-rt.js`：`filmBufs/bgB6s/bgFilms`、`filmTByPhase`、`recordHead(..., phase)`、`recordMulti`、`runPairMulti/runPairMultiTimed`。
- `src/content/video.js`：`_maybeGenerateRifeMid`、`_rifeUpdateTarget`、`_planRifePair`、呈现循环、`_noteRifeGpuMs`、tier/halfRate。
- `src/content/shaders.js`：帧混合分支。
- `tools/test/rife-single-submit.test.js`（4 条 C1 锚点）、`tools/test/rife-presentation.test.js`、`tools/test/frame-blend.test.js`、`tools/test/rife-timing.test.js`。
- `docs/handover-2.2.9.md` … `handover-2.2.12.md`；`docs/rife-perf-retest-2026-12-15.md`（性能基线数据）。
- 工作区留档：`check-2.2.12-final.log`、`check-2.2.12.log` / `check-2.2.12-rerun.log`（含一次性能抖动失败）、`parity-c1.log`、`pace-probe.js`、`accept-210-bili.js`。

## 未决问题
- 2.2.12 真机未复测（仅单测 + 真 GPU 无头 parity/tune/contract 门禁）。
- `check-rife-parity` 静态性能阈值 6.0ms 在共享 GPU 下抖动（环境噪声非代码回归）。
- GPU 低占用属实时节拍固有；若要真正高吞吐需 B1 离线链路。
- 2.2.11 帧混合真机观感、144Hz/120Hz 屏表现仍未确认。

## 验收标准
- `npm run check` 全绿：单测 503+、eslint 0 错、多相位等价 max ≤ 6/255（实测 0.0）、rife-tune 数值等价/性能达标、baseline 0/48。
- C1 验收：多相位路径 `runPairMulti`/`runPairMultiTimed` 单次 submit；每相位独立 FiLM 缓冲/绑定组，`multi max=0.0/255` 且 `timed max=0.0/255`；`gpuMs` 口径不变。
- 发布完成判据：manifest/package 版本一致、zip 包内版本一致、commit + tag 已推 `origin/release/2.2.0`、zip 已入 `02-releases/` 且 `sha256sum -c SHA256SUMS` 全 OK（12/12）、工作树干净。

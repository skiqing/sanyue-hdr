# 2.2.23 交接摘要（首次自动调优顿挫优化）

## 背景
- 用户反馈：慢核显首次进入 RIFE 自动调优阶段画面/整机顿挫约 5.4 秒。
- 要求：分析顿挫原因与触发路径、定位性能瓶颈、给出并实施优化、说明预期效果，同时不影响自动调优的正确性与稳定性。

## 原因与瓶颈（真机 720p / RX 6800 XT 实测）
- 触发路径：首次播放 → `_maybeGenerateRifeMid` → `HdrRife.ensureRT` → `ensureConvTune` → `tuneConvRB`
  → 59 个 convblock 变体（base 10 / sg 10 / w4 18 / w4+v2 18 / v4 3）+ s2 7 个变体。
- **瓶颈 1（主）**：59 个变体一次性 `createComputePipelineAsync`，编译约 3.4s；按族排队越靠后越慢
  （base 中位 571ms → sg 972ms → w4 1785ms → w4v2 2843ms → v4 3216ms），期间占用 Dawn/D3D 编译线程池与 GPU 进程。
- **瓶颈 2**：基准测量按 200ms GPU 预算一次 submit（每轮 ~660ms，s2 轮 ~100ms×2），主线程/渲染线程在 await 链里持续被占。
- **瓶颈 3**：`ensureRT` 在 rVFC 的 `_maybeGenerateRifeMid` 中 `await`，整段调优期 `_rifeHasPrev=false`、无 mid，
  渲染退回实时源帧但仍占着 `_rifeBusy` 锁；调优窗口内每帧都在变（不是画面冻结），是整机主线程/GPU 被编译与提交占满。
- 修改前真机 E2E：调优 ~5.7–6.0s；rAF 最大间隔 466.7ms；`Page.captureScreenshot` 单次被卡 3090ms；
  掉帧 1→19；drawFps 降到 33–56。
- 阶段剖析（修改前，720p）：pipes-compiled 3370ms → round1 4055ms → round2 4678ms → s2-compiled 5380ms → done 5473ms。

## 改动
- **`src/content/rife-rt.js`（tuneConvRB）**
  - 新增 `yieldTask`（setTimeout 0）与 `yieldHost`（rAF 一拍；页面隐藏/无 rAF 时 40ms 兜底）。
  - `TUNE_COMPILE_BATCH = 8`：主变体分批并发编译，批间 `yieldHost()`；s2 变体每批 4 个同样让出。
  - `TUNE_GPU_CHUNK_MS = 20`：GPU 时间戳基准按实测每变体耗时动态换算每块 1–16 个变体（原 200ms/块）；
    每块后 `yieldTask()`；墙钟回退路径每个变体后也让出。
  - `shouldStop` 在编译批与测量块边界均检查；中止路径统一由 `finally releaseBuffers()` 释放（s2src 单独 destroy）。
- **`src/content/rife.js`**
  - 新增 `findReadyRT/isReady/prewarm`：未就绪时后台单飞发起 `ensureRT`（复用缓存/退避/单飞表），不阻塞调用方。
  - `CONV_TUNE_TIMEOUT_MS` 15000 → 30000：分批让出使调优墙钟约增 1.3–1.4×（本机 ~5.5s → ~7.2–7.8s），
    慢核显留出余量，避免更容易超时回退默认内核；超时兜底语义不变。
- **`src/content/video.js`**
  - 构造函数新增 `this._rifeWarming = false`；`_resetRifePresentationState` / `_closeRifeForFpsCap` /
    `_pauseRifeForPresent` / `stopRendering` 清标记。
  - `_rifePresentActive()` 增加 `&& !this._rifeWarming`：预热期呈现退回实时源帧路径（不冻旧 prev）。
  - `_maybeGenerateRifeMid()` 在 `_ensureRifeTextures` 后加预热闸：未就绪只发起 `prewarm` 并立即返回
    （不占 `_rifeBusy`、不拷贝帧、不建 prev；首次进入时递增 `_rifeEpoch` 作废在途生成并清 mid/slots/pair 状态）；
    就绪后清 `_rifeWarming`、`_rifeHasPrev=false`、清 slots/pair，从当前帧重建 prev 后再正常生成。
- **测试**
  - `tools/test/rife-autotune.test.js`：+3 条（预热单飞/`ensureRT` 复用；无 f16 不预热、调优失败回退默认内核、
    权重失败退避不重复；分批编译/分块让出/预热闸源码锚点）。
  - `tools/test/rife-presentation.test.js`：+1 条（预热期 `_rifePresentActive=false`、绘制回退实时源帧、就绪恢复），
    重置呈现状态用例补充断言 `_rifeWarming` 清除。
- **版本 / 文档**：`manifest.json`、`package.json` 2.2.22 → 2.2.23；`CHANGELOG.md` 新增 2.2.23 段；本文件。

## 验证
- 全量单测 **557/557**，ESLint 0 错误，`npm run check` 退出 0（`check4.log`）。
  - `check-rife-tune`：冷启动调优 7780ms、热启动 569ms（缓存命中）、数值等价 max=0/255 mean=0.0000、
    tuned 1.508ms vs default 4.092ms、探针 gpuMs=1.303ms（积压 17.71ms 未污染）。
  - `check-rife-parity`：6.00ms / 6.00ms 通过（本机性能门禁偶发抖动，与本次改动无关；多次重跑通过）。
- 真机 E2E（CFT Chrome + 未打包扩展 + `p720-25.mp4`，配置 2× / 60fps / 降采样；`test-freeze.js`）：
  - 调优窗口 ~7.76s，期间 drawFps 稳定 24–27（与 25fps 源一致），无异常/错误日志，掉帧 4→4；
  - 截图最大 139ms（原 3090ms），rAF 最大 200ms（原 467ms）；
  - `tune` 选中结果与改前一致：`v4 coc4/slab12 · wg16x8 · s2 v4 coc8/slab6 hoist all`；结束后进入插帧 drawFps 60。
- 批次大小权衡（E2E `shotMax`/调优总时长）：8 → ~7.7s / 139ms 最佳平衡；10/12/16/24 虽总时长略短
  （6.6–7.0s）但截图卡顿回升到 ~700–1100ms、rAF 长间隔更多，故保留 8。
- 工作区脚本：`profile-tune.js` / `profile-tune2.js` / `profile-batch.js` / `profile-current.js`（阶段剖析）、
  `test-freeze.js`（顿挫 E2E）、`freeze-report.json` 与 `freeze-shot-*.png`。

## 发布
- zip：`D:/hdr-vision-1.6.0/02-releases/hdr-vision-2.2.23.zip`（30 文件，3,675,789 B），
  SHA256 `E55AD12DB98690666CBFFF4068D2D78ED119B08B5CD8060E6D8F8C2649E8E4B1`；
  `SHA256SUMS` 追加 2.2.23 行（23/23 `sha256sum -c` OK）。
- Git：main 提交 + tag `v2.2.23` 推送 origin；GitHub Release `v2.2.23` 附 zip。
- 分支 / Release 政策沿用：远端仅 main（Pages 源 main /docs）；不补 2.2.0–2.2.17。

## 未决 / 后续
- 首次调优墙钟比改前略长（本机 ~5.5s → ~7.2–7.8s），但全程后台并行且画面按实时源帧播放；
  若后续继续加变体，需同步评估慢核显上的调优总耗时与 30s 超时余量。
- `TUNE_COMPILE_BATCH` / `TUNE_GPU_CHUNK_MS` 当前为 8 / 20ms，如遇不同 GPU 驱动可先跑
  `profile-current.js` 与 `test-freeze.js` 复核再调。
- 待用户拍板项仍挂起：LICENSE 是否收紧；是否补发历史 Release；P3-D 1080p×2。

# 2.2.24 交接摘要（首次调优 batch ≥10 卡顿复查 + 滑动窗口并发编译）

## 背景
- 2.2.23 发布后用户要求「batch 10 以上卡顿回升的问题再查查」：2.2.23 交接里把
  batch 10/12/16/24 合并写成「截图卡顿回升到 ~700–1100ms」，需要复核阈值、机制与方案。

## 复查方法与结论（12 线程 i5-12400F / RX 6800 XT / CFT Chrome）

### 1) 阈值修正
用带阶段标记的探针扩展（`ext-probe`：`rife-rt.js` 临时在 DOM 上写 `data-hdr-tune-marks`，
记录每个编译批/测量轮的 `performance.now` 与 `Date.now`）+ `probe-tune-e2e.js`
（在 `test-freeze.js` 基础上加 `os.cpus()` 整机 CPU 采样、截图起止绝对时间、阶段对照）：

| 批次 | 调优总时长 | 截图最大 | 内页 rAF 最大 | CPU 峰值 | 结论 |
|---|---|---|---|---|---|
| 8  | 7.65–7.79s | 140–152ms | 50ms | 73–76% | 平稳 |
| 10 | 7.17–7.44s | 123–174ms（3 次） | 67ms | 91–97% | **平稳**（2.2.23 误判为卡顿） |
| 12 | 7.03–7.05s | 499–502ms | 101–117ms | 87–89% | 批次边界卡顿 |
| 16 | 6.76s | 507ms | 133ms | 89% | 批次边界卡顿 |
| 24 | 6.60–6.61s | 861–1102ms | 200–817ms | 94–98% | 明显卡顿 |

- 卡顿截图全部落在主变体编译阶段（阶段边界附近）；测量两轮、s2 编译/测量阶段
  截图均 ≤116ms、rAF ≤17ms。错误/异常为空，调优选中结果一致。
- 2.2.23 的 batch 10 数据来自单次重跑噪声，实测 3/3 次均无卡顿；阈值实际在 ≥12 路。

### 2) 排除主线程同步阻塞
隔离无渲染页（仅 rAF 心跳 + tuneConvRB）插桩 `batch.map` 同步段：
- `createShaderModule + createComputePipelineAsync` 同步耗时每批仅 1–5ms；
- batch 8/10/12/16/24 全程 rAF 最大间隔 17–20ms（无任务阻塞）。
=> 卡顿不是 JS 同步编译占住主线程，而是真实扩展并行渲染时 GPU 进程 / 合成 /
截图 被并发编译挤出时间片。

### 3) 机制
- 12 线程机上 ≥12 路同时编译把整机 CPU 推到饱和（采样 87–100%）；分批栅栏在批
  边界集中补发下一批，截图恰在边界附近发出时被拖住 0.4–1.1s。
- 互证：batch12 把 `yieldHost` 换成 `setTimeout(0)` 或去掉让出，卡顿完全一致
  （排除 rAF 等待影响）；持续滑动窗口 8 路（CPU 峰值 ~85%）全程无顿挫；
  滑动窗口 12 路复现 504ms 阻塞；滑动窗口 10 路虽快但 CPU 峰值 98.5%，余量过小。

### 4) 方案与收益
滑动窗口并发编译（任意一路完成立即补位、不等整批）：
- 并发上限 `tuneCompileLimit(hw) = max(2, min(8, floor(hw × 2/3)))`：
  12 线程 → 8 路，8→5，6→4，4→2，未知回退 2；给渲染/合成/GPU 进程/解码留约 1/3 核。
- 去掉分批栅栏的 straggler 空等：8 路持续在途，编译阶段 ~5.0s → ~3.8s。
- 真机 E2E（2 次）：调优 **6164 / 6166ms**（2.2.23 为 7650–7794ms，减 ~1.5s，
  与 batch 24 的 6.6s 相当但无卡顿）；截图最大 **130 / 111ms**；CPU 峰值 84.8% / 79.9%；
  选中结果 `v4 coc4/slab12 · wg16x8 · s2 v4 coc8/slab6` 不变；errors/exceptions 空。

## 改动
- **`src/content/rife-rt.js`**
  - 新增模块级 `tuneCompileLimit(hardwareConcurrency)`（见上）。
  - 新增 `compilePipelines(items, gen)`：`Set` 维持 ≤ `TUNE_COMPILE_LIMIT` 在途，
    `Promise.race` 任意完成即写入结果并补位，每步 `await yieldTask()`；失败记
    `firstErr` 上抛；`shouldStop` 在补位前返回 null；结束校验无缺失管道。
  - 主变体（59 个）与 s2 变体（7 个）均改走 `compilePipelines`；移除
    `TUNE_COMPILE_BATCH` 与 `yieldHost`；GPU 基准仍按 `TUNE_GPU_CHUNK_MS = 20` 分块让出。
  - `s2src` 提升为闭包变量并纳入 `releaseBuffers()`，由 `finally` 统一释放（编译
    抛错也不泄漏）；移除了散落的 `s2src.destroy()`。
- **`tools/test/rife-autotune.test.js`**
  - 新增 `tuneCompileLimit` 行为测试（核数 12/16/8/6/4/2/未知/非法/0）。
  - 源码锚点升级 2.2.24：滑动窗口补位、错误上抛、中止出口、完整性校验、s2src
    纳入统一释放、旧栅栏与 `yieldHost` 已移除、预热闸锚点保持。
- **版本 / 文档**：`manifest.json`、`package.json` 2.2.23 → 2.2.24；`CHANGELOG.md`
  新增 2.2.24 段；本文件（含对 2.2.23 中 batch 10 误判的更正）。

## 验证
- `npm test` 全量 **558/558**（含新增 tuneCompileLimit 行为测试）；ESLint 0 错误。
- `npm run check` 退出 0（`check-2.2.24.log`）：`check-rife-tune` 冷启动 6419ms、
  热启动 577ms、数值等价 max=0/255 mean=0.0000、tuned 1.592ms vs default 4.05ms、
  探针 gpuMs 1.303ms；`check-rife-parity` 中位 6.90ms / 6.00ms 通过。
- 工作区探针脚本：`make-probe-ext.js` / `make-probe-pool.js` / `probe-tune-e2e.js` /
  `analyze-probe.js`、`probe-*.json`、`an-*.json`、`profile-batch-sync.js`。

## 发布
- zip：`D:/hdr-vision-1.6.0/02-releases/hdr-vision-2.2.24.zip`（30 文件，3,676,188 B），
  SHA256 `2B24AF79B848155FC27DEFB6AEEB47FC1415EBF4C5BAF5C938D86D49A977B67F`；
  `SHA256SUMS` 追加 2.2.24 行（24/24 `sha256sum -c` OK）。
- Git：main 提交 + tag `v2.2.24` 推送 origin；GitHub Release `v2.2.24` 附 zip。

## 未决 / 后续
- 2.2.23 交接文档中「batch 10/12/16/24 截图卡顿回升 700–1100ms」的 batch 10 部分
  不准确（实测 3/3 平稳），以本文件与 2.2.24 CHANGELOG 为准；2.2.23 文档不回改。
- 并发上限按 `navigator.hardwareConcurrency` 估算；若个别机型硬件并发数失真或
  后台负载很重，可先跑 `probe-tune-e2e.js` 看 CPU 峰值/截图分布再调整 `tuneCompileLimit`。

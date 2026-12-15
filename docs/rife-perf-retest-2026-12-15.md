# RIFE 2.2.1 性能复测：根因验证与优化建议

> 日期：2026-12-15 · 设备：AMD Radeon RX 6800 XT（RDNA2，driver 32.0.21045.29003）
> 环境：Chrome 无头 + 真实 GPU（与 `tools/profile-rife.js` 同款 harness），`shader-f16`
> 口径：直接加载 `src/content/rife-rt.js` 的 `createRT`，参数与 `rife.js` 生产调用完全一致
> （`textureInput/textureOutput/sparseRefine:true`，`runPair(prev,curr,0.5,out)`，1280×720）。
> 原始数据：`tools/perf-retest/result*.json`（实验脚本同目录，见文末）。

---

## 0. 结论摘要

**旧定性「AMD 瓶颈 = dispatch 提交开销，占 40~55%」不成立。** 逐 dispatch GPU 时间戳 +
空 dispatch 吞吐微基准两路证据一致：dispatch 的发射/提交开销只占整帧 ≤5~8%，而且
「不算融合」——把 20 个 dispatch 全合成 1 个最多也只省 ~0.2ms（历史上融合实验还更慢）。

**真正的瓶颈是卷积主干本身的 GPU 执行时间**：

- 720p 全链 GPU 忙时（热时钟）≈ **3.7ms**（pipelined 吞吐 3.9~4.3ms；带 `await` 的
  单次墙钟 6.0~6.5ms，差额是同步/唤醒往返，不是 GPU 工作）。
- 其中 8 个 96→96 3×3 `convblock` 各 **0.388~0.400ms**，合计 **3.12ms = 84%**；
  `conv0b` 0.306ms（8%）；`conv0a` 0.031ms（1%）；deconv 0.085ms（2%）；
  refine 链（运动态）~0.12ms（3%）；其余 ~0.06ms。
- 单层 convblock 的实测算力：597 MFLOP / 0.388ms ≈ **1.5 TFLOPS**，只有 RX 6800 XT
  FP32 峰值（~20.7 TFLOPS）的 **~7%**。瓶颈在内核实现效率（占用率、热循环
  f16→f32 转换、权重/激活访存复用），不在 launch 次数、不在融合、也不在显存带宽。
- **仓库里现成的 `tuneConvRB` 自动调优器从未被生产路径调用**（`rife.js` 不传
  `convTune`、`controller.js` 的 `requestDevice` 只申请 `shader-f16` 不申请 `subgroups`）。
  在同一张卡上跑它选出的变体（`coc4/slab12/wgx16/wgy8 + sg + w4 + v2` + `s2{coc8,w4}`）：
  单层 convblock 0.388 → **0.184ms**，720p 单 mid 吞吐
  **4.33 → 2.50ms（-42%）**，多轮复测在 **3.9~4.2 → 2.3~2.5ms（约 -41%，绝对值随 GPU 时钟
  态 ±5%）**；带 await 的墙钟 6.0 → 4.0ms；**mid 输出与默认内核逐字节一致
  （3,686,400 字节 0 差异）**。

---

## 1. 测试方法

| 手段 | 用途 | 关键点 |
|---|---|---|
| `timestamp-query` + `chromium-experimental-timestamp-query-inside-passes` | 逐 dispatch GPU 起止时间戳 | **必须**在 `requestDevice({requiredFeatures})` 里申请；`profile-rife.js` 没申请所以永远走不到 |
| 每轮前 120~300ms GPU 满载「预热」+ 7 轮取中位 | 压制 GPU 降频抖动 | 冷时钟下同配置 span 可达 3.7→12ms（3×），预热后稳定在 ±0.5% |
| 吞吐口径（连发 16 个 mid 再 `await`） | 期望每帧成本 | 剔除逐 submit `await` 的往返开销 |
| 逐 submit `await` 墙钟 | 对照 CI 门禁/日志口径 | 含 ~2~3ms 同步/唤醒往返（见 §5） |

---

## 2. 性能测试结果

### 2.1 多分辨率基线（生产默认内核，`runPair`）

| 分辨率 | 像素 | 吞吐 ms/mid（中位） | 单次墙钟 ms（含 await） | JS 编码 ms |
|---|---|---|---|---|
| 480×272 | 0.13 M | 2.26 | 3.5 | 0.1 |
| 640×368（360p 档） | 0.24 M | 2.30 | 3.9 | 0.1 |
| 864×480（480p 档） | 0.41 M | 2.61 | 4.75 | 0.0 |
| 960×544 | 0.52 M | 2.86 | 4.45 | 0.0 |
| **1280×720（720p 基准）** | **0.92 M** | **4.28** | **6.05** | **0.1** |
| 1600×896 | 1.43 M | 6.61 | 8.05 | 0.1 |
| 1920×1088 | 2.09 M | 8.70 | 10.2 | 0.1 |

吞吐口径下 1088p/720p = 2.03×（像素 2.27×）、720p/640×368 = 1.86×（像素 3.9×，
小分辨率受 16×16 tile 取整影响）；JS 侧编码仅 ~0.1ms，不是瓶颈。

### 2.2 逐 dispatch GPU 时间戳（720p，7 轮中位，热时钟）

| # | dispatch | 默认内核 ms | 调优内核 ms | 说明 |
|---|---|---|---|---|
| 1 | prepQ | 0.007 | 0.007 | |
| 2 | conv0a | 0.031 | 0.031 | 6→48 |
| 3 | **conv0b** | **0.306** | 0.306 | 48→96 stride2（s2 调优收益≈0） |
| 4–11 | **convblock ×8** | **0.388~0.400（合计 3.12）** | **0.183~0.191（合计 1.47）** | 96→96 3×3，1/16 分辨率 |
| 12 | deconv | 0.085 | 0.085 | 96→5 |
| 13 | 静态探针 | 0.001 | 0.001 | 1 个 wg 的 atomicMax |
| 14–19 | refine 链（运动态，sparse） | 0.018/0.010/0.034/0.037/0.032/0.008 | 同左 | 6 个 dispatch 合计 ~0.12 |
| 20 | flowout | 0.013 | 0.013 | |
| | **合计 / GPU span** | **3.70 / 3.71**（各轮 span 3.71~4.6 随占空波动，单 dispatch 中位稳定） | **2.06 / 2.07**（span 2.07 极稳） | 有效吞吐 1.46 → 2.6 TFLOPS |

- **dispatch 之间的 gap 中位全部为 0.000ms**，sum(durations) ≈ span（3.701 vs 3.709）：
  GPU 没有在等提交，执行是背靠背的。
- 非卷积的 12 个 dispatch（含 launch 与真实计算）合计仅 ~0.27ms（7%）。
- 静态早退武装后 dispatch 20→14、span 3.709→**3.588（-0.12ms，-3%）**：稀疏 refine 在
  运动内容上才 ~0.12ms，之前「-17%」是含降频噪声的读数。
- 消融（同轮对照）：`runPair` 1 submit 4.39 vs `prepPair+runT` 2 submit 4.42ms（submit 合并
  收益≈0）；trunk-only 3.09、head-only 1.47ms；dense refine 4.58 vs sparse 4.39ms；
  无静态探针 4.45ms。

### 2.3 dispatch / submit 开销微基准

| 测试 | 结果 |
|---|---|
| 空 dispatch ×D 一个 submit，连发 40 次取平均（吞吐口径） | D=1: 0.120ms；16: 0.140；64: 0.218；128: 0.463；256: 0.520 → **边际 ~1.6µs/dispatch** |
| 每个 submit 只含 1 个空 dispatch，连发 | 0.087~0.168 ms/submit |
| submit 后 `await onSubmittedWorkDone`（空载往返，D=1） | **3.3~3.7 ms**（与 D 无关，D=64 仍 3.5ms） |
| 20 个 RIFE dispatch 的发射开销合计 | ≤ 0.2ms（≤5% 帧时）；全融合的收益上限也就这么多 |

### 2.4 调优旋钮归因（720p 吞吐中位，`createRT({convTune})`）

| 配置 | 吞吐 ms | 相对默认 |
|---|---|---|
| 默认（`{coc:4,slab:20,wgx8,wgy8}`，legacy f16 热循环） | 4.125 | — |
| `w4`（4×4 窗口寄存器预载 + f32 权重） | 4.059 | -1.6% |
| `w4+v2`（+ vec2<f16> tile 读取） | 3.478 | -15.7% |
| `w4+v2+sg`（+ 子组广播权重，免 shared 暂存） | 2.987 | -27.6% |
| `sg` 单独 | 3.563 | -13.6% |
| **`tuneConvRB` 选中：coc4/slab12/wgx16/wgy8 + sg + w4 + v2 + s2{coc8,w4}** | **2.425** | **-41.2%** |

`tuneConvRB` 在 720p 上耗时 ~5.2s（一次性），返回隔离单层 0.183ms（默认 0.388ms）。
**数值等价**：默认内核 vs 调优内核输出的 mid 逐字节比较 `differingBytes = 0 / 3,686,400`，
`maxAbsDiff = 0`（与 w4 注释的「bit-exact f32(f16(w))、累加序不变」设计一致；接入时仍应跑
`check-rife-parity` + `check-rife-contract` 复核）。

### 2.5 队列积压对「探针墙钟」的污染（720p）

| 场景 | 探针墙钟 ms（中位） |
|---|---|
| 空载往返（只 submit 空 dispatch + await） | ~3.2 |
| 仅 RIFE（`t0` → `runPair` → `await done`） | 5.9 |
| 仅积压（GPU 13.24ms，热态吞吐标定） | 13.5 |
| 先积压 13.24ms → 再 RIFE → 探针从 RIFE 前计时 | **19.05 ≈ 13.24 + 5.9** |
| RIFE → 再积压 | 17.7 |
| 双倍积压 → RIFE | **31.85 ≈ 2×13.24 + 5.9** |

`rife.js` 的 `gpuMs = onSubmittedWorkDone() - t0` 会把 **RIFE 提交之前队列里全部未完成工作**
（同帧主管线渲染、输入 canvas 中转/上传、解码、前几帧残留）连同 ~1.5~2.5ms 同步唤醒
往返一起计入。真机日志里的 53.8ms 不能直接当 RIFE 算力时间读——必须单独隔离。

---

## 3. 旧结论为什么会错

1. **`profile-rife.js` 的 `tsOK` 永远为 false**：`device.features.has('timestamp-query')`
   检查的是「已启用特性」，而 `requestDevice` 只申请了 `shader-f16` → 永远走不到 timestamp
   分支，`profileT` 从未真正运行过。
2. **分辨率缩放法把同步往返当成了 dispatch 开销**：每个样本都是 submit 后
   `await onSubmittedWorkDone()`，空载一次往返就 3+ms（见 2.3）；640×352 时 GPU 实际
   只有 ~1~2ms，墙钟 3.1~5.6ms 里一大半是往返 + 低时钟样本（原始样本
   `12, 11.2, 11, 7.8, 5.6, … 3.9` 前几发都在降频态）。线性外推得到的截距
   「D≈2.2~3.5ms」正是这个往返，被误标成 dispatch 提交开销。
3. 真机 21.5ms vs harness 4~6ms 的差距同理：探针口径 + 真实页面队列前序工作 + 时钟态，
   不是内核变慢。

---

## 4. 后续优化建议（按 ROI 排序）

| # | 建议 | 预期收益 | 成本/风险 |
|---|---|---|---|
| 1 | **把 `tuneConvRB` 接进生产**：`controller._requestDevice` 按 `adapter.features.has('subgroups')` 追加 `subgroups`；`rife.js` 首次 `ensureRT` 前 `await tuneConvRB(device,{ci:96,co:96,w16, h16, s2ci:48})`，按 `(vendor,arch,w16×h16)` 持久化到 `chrome.storage`；`createRT({convTune})` | 720p 吞吐 3.9~4.3 → **2.3~2.5ms（-41%）**；探针墙钟 6.0→4.0ms；**bit-exact 零画质代价** | 低：代码全在 `rife-rt.js` 里；接入后跑 parity/contract 门禁；首调 ~5s 需缓存 |
| 2 | **修 `profile-rife.js`**：`requestDevice` 申请 `timestamp-query`（必要时加 inside-passes），用真实逐 pass/dispatch 时间戳替代分辨率缩放法；删掉「dispatch 提交开销主导」的判读文案；CI 阈值改用 GPU 忙时（或吞吐口径） | 消除误导，CI 反映真实 GPU 成本 | 低 |
| 3 | **修正 `gpuMs` 探针口径**：RIFE 自身的 GPU 时间用 pass 级 `timestampWrites`（tuneConvRB 已验证可用）或「空闲后连续两次 submit 的差值」测得；把同帧主管线/中转时间拆开打点 | 真机日志可信（区分 RIFE 4ms 与整帧队列 50ms） | 中：`rife-rt` 暴露测量口，`rife.js` 改记账 |
| 4 | **convblock 内核继续压**：调优后 8×0.184=1.47ms 仍占 2.07ms 的 71%，有效 3.2 TFLOPS ≈ FP32 峰值的 16%。方向：`vec2<f16>` 打包乘加（f16x2 FMA，若过精度门禁）、减 z-slice 重读（coc16 已由 tuner 试过）、LDS 占用率与 `sb` 布局调参 | 理论还有 3~5× 空间，实际保守再 -30~50% | 中高：改 WGSL 内核，必须走 parity + contract + 真机 A/B |
| 5 | **降低对 dispatch 数/融合的投入**：dispatch 总开销 ≤0.2ms，`runPair` 单 submit 与两 submit 差 ≈0，融合上限 ≤5%，不要再投入 | 省下无效工作量 | — |
| 6 | **静态早退**保留但别指望它：热时钟实测仅 3.709→3.588ms（-0.12ms）；全图挂起同理，只对静止片源有意义 | — | — |
| 7 | **真机 53.8ms 的排查**：在真实页面加一次 timestamp 探针（或临时把 `gpuMs` 改为 RIFE pass 级计时），拆分「RIFE / 输入 canvas 中转与上传 / 主管线 / 其它」各占多少；若 RIFE 本体只有 4ms 而整帧墙钟 50ms，应去查中转与解码路径而非 RIFE | — | 低（纯诊断） |

> **进展（2.2.2，2026-12-15 晚）**：第 1/2/3 条均已落地。
> ① 自动调优接入生产 —— `controller.js` 申请 `subgroups`/`timestamp-query`，
> `rife.js` 的 `ensureRT` 首次按 (适配器, 模型, 网格) 调优并持久化到
> `chrome.storage.local`（失败/超时回退默认内核）；门禁 `tools/check-rife-tune.js`
> 实测冷启动 5.8s → 热启动 0.7s（命中缓存），调优 vs 默认内核 mid 逐字节一致，
> 720p 吞吐 2.3ms vs 4.15ms（约 -44%）。
> ② `profile-rife.js` 改为申请 `timestamp-query`、输出 GPU 忙时/吞吐/墙钟三口径
> （720p：4.19 / 4.19 / 8.90ms），删掉「dispatch 提交开销主导」判读，`--check`
> 改用 GPU 忙时（4.19ms ≤ 7.0ms PASS）。
> ③ `gpuMs` 探针改为 pass 级时间戳（`runPairTimed`）：队列积压 20.43ms 时探针
> 2.105ms（旧墙钟口径为 29.2ms），`dataset.rifeGpuProbe='wall'` 可回退旧口径。
> **进展（2.2.3，2026-12-15 深夜）**：第 4 条（convblock 内核继续压）落地。
> 消融实验（工作区 `.workbuddy/conv-opt/`）：旧 tuned 内核 0.1837ms 中纯 FMA
> 仅 ~42µs，tile staging/同步 ~90µs、权重加载 ~19µs、窗口 ~10µs。
> 新 **v4 内核**（对齐 pair `vec2<f16>` 行结构化 staging + 4 路展开 +
> `array<vec4<f32>>` 权重 9-tap 外提预取，不依赖 subgroups）把单 convblock
> 降到 **0.1125ms（-39%）**，mid 输出逐字节一致；经自动调优接入生产
> （本机选中 `v4 coc4/slab12 · wg16x8`），门禁实测单 mid 吞吐
> **约 1.9ms vs 默认内核 4.3ms（-56%）**，8 层 convblock 合计省 ~0.57ms/mid。
> 未采用 vec2<f16> 打包乘加：f16 累加精度会破坏与旧内核的逐位等价与数值门禁；
> 未采用 Winograd：变换误差与寄存器压力待评估。
>
> **进展（2.2.5，2026-12-15 晚）**：conv0b（stride-2 3×3，48→96）同样做了 v4
> 改造：对齐 pair 行结构化 staging + `array<vec4<f32>>` 权重预取
> （`wgslConvRBs2V4`，不依赖 subgroups）。单 conv0b 0.317 → **0.081ms（-74%）**
> （720p 网格，逐位一致 0/345600；480p 0.277→0.066、1088p 0.657→0.162）。
> 经调优器 s2 扫描接入（本机选中 `s2 v4 coc8/slab6 · all`），单 mid 总 GPU
> 时间降到约 **1.5ms**（默认内核 4.15ms，-64%）。

---

## 5. 复现方式与局限

- 实验脚本与原始数据：`tools/perf-retest/`（`run.js` 全量六组、`run2.js` 调优+时间戳、
  `run3.js` 修正版、`run4.js` 积压、`run5.js` 旋钮归因；结果 `result*.json`）。
  入口：`node tools/perf-retest/run3.js`（约 10s）。
- 局限：合成内容（左渐变+右棋盘、帧间平移 1px，与 `profile-rife.js` 同款）；无头 Chrome，
  未复现真机有头 HDR 画布/视频解码/中转路径；GPU 频率状态用预热 + 中位压制，冷态数值会偏高。

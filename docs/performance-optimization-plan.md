# 性能优化方案（1.5.x）

> 依据：全量源码走查（src/ 12 文件 ≈ 11,700 行）+ 本机实测（`npm run perf`，2026-12-05）+
> `tools/perf-frames-report.md`（4K 画质矩阵，2026-12-05）。所有数字均标注口径；
> 估算值明确写"待测"，不与实测混排。

## 0. 结论摘要

**当前没有 P0 瓶颈。** 实测数据（4K 默认档 1.33ms / 16.7ms 预算 = 11 倍余量；
CPU uniform 组装 0.24µs/帧；submit 0.012ms/帧）说明主力机上性能不是问题 ——
所以本方案的重点不是"把 1.33ms 压到 1.2ms"，而是：

1. **消除一次性卡顿**（起播/换源的同步读回，弱机上可见）
2. **给弱机兜底**（低端 iGPU 上 4K 会掉帧，现在只有文档化手动阶梯，没有运行时自适应）
3. **清掉残余的每帧分配与不必要的唤醒**（GC 压力与 SW 唤醒，量小但确定）
4. **把"不做什么"写清楚**（防止后续为 3% 收益做画质有损的 tap 削减）

优先级：`P1 起播读回` → `P1 自适应降档` → `P2 每帧分配/resize/SW 缓存` → `P3 GPU 深水区（暂不做）`。

## 1. 整体结构与关键执行路径

### 1.1 模块边界

```
content script（classic script，共享全局）
  utils.js            采集判据（videoSrcKey / isVideoPlaying / NOISE_PROBE_TILE）
       ↓
  shaders.js          WGSL 模板（commonFunctions → video/copy/image 入口；采样预算 60~68/px）
  shared-resources.js GPU 资源生命周期（管线编译 Promise 缓存、LUT、探针纹理、sampler）
  renderers.js        渲染器（取帧求解、每帧提交、探针回读、诊断记账）
  managers.js         元素发现与并发/预算准入（IntersectionObserver + MutationObserver 防抖）
  controller.js       device 代际、设置队列、消息路由
service worker          设置读写/迁移/自动调参账本（消息串行队列）
popup                   按需拉取状态（无轮询）
```

### 1.2 热路径（每帧，60fps × 每个在渲染视频）

```
rVFC 回调 → _noteFrameMetadata（纯算术，1/s 才结算窗口）
          → _drawOnce（单次绘制闸，防事件密集重复绘制）
          → _renderFrame
              ├ _maybeRestoreExternal()       O(1) 布尔早退
              ├ _syncSourceState()            ← 每帧调用 videoSrcKey()（字符串分配，见 P2-1）
              ├ _updateUniformBuffer()         computeUniformData 0.24µs + 50 float 比较（未变跳过 writeBuffer）
              ├ _createExternalBindGroup()     规范要求每帧重建（external texture 一次性）
              ├ createCommandEncoder / getCurrentTexture().createView()   规范要求每帧新建
              ├ _passDesc 复用（1.3.27 已优化）
              └ submit([encoder.finish()])
```

每帧分配清单（逐项判定）：

| 分配 | 次数 | 判定 |
|---|---|---|
| Float32Array(UNIFORM_FLOATS) | 0（复用 `lastUniformDataArray`） | 已优化 |
| RenderPassDescriptor / colorAttachments | 0（复用 `_passDesc`） | 已优化 |
| `videoSrcKey()` 字符串（≤96 字符） | 1/帧/视频 | **可消除（P2-1）** |
| CommandEncoder / TextureView / BindGroup | 各 1 | 规范强制，不可复用 |
| `_skip(code)` 计数自增 | 跳过帧 1 次 | 属性自增，30ns 级，不动 |

### 1.3 温路径（低频但有成本）

| 路径 | 频率 | 成本 | 现状 |
|---|---|---|---|
| `_syncAutoTuneEvidence` / `_syncNoiseProbe` | 1/s（在 FPS 窗口块内） | 判据 + 字符串比较 | 便宜，不动 |
| 噪声探针（32×32 渲染 + mapAsync 回读） | 5s/视频，hidden 守卫 | 9216 px × 9 采样 ≈ 可忽略；回读 1 次 mapAsync | 已异步，不动 |
| `_detectTopGreenBand`（drawImage + **getImageData**） | **每次换源 1 次** | 同步 GPU→CPU 读回，估 0.5~5ms（待测，弱机更高） | **P1-1** |
| `NOISE_SCORE` → `getSettings()` | 5s/视频 | storage.local.get + deepMerge + normalize | P2-3 |
| `_updateCanvasSize`（2×getBoundingClientRect + getComputedStyle） | ResizeObserver，拖窗口时每帧 | 布局读 | P2-2 |
| niji overlay 轮询 | 500ms，仅增强开启时（start/stop 成对） | 一次 DOM 查询 | 可接受，不动 |

### 1.4 冷路径（一次性）

- 管线编译：主管线 `createPipelineCheckedAsync`（P4-1）、探针管线 1.5.0 已转异步 —— 不再同步编译。
  `_ensurePathSync` 仍在（NijiLucid / 切取帧方式时同步补建），属低频兜底，保留。
- HDR 标记校准：首帧后 600ms，异步探针，不阻塞渲染循环。
- 换源重判：`_onSourceChanged` → `_resolveCaptureMode`（含 P1 的 HDR 不裁切归零）。

### 1.5 实测基线（本方案对比锚点）

| 指标 | 数值 | 口径 |
|---|---|---|
| 4K 默认档 GPU 帧时 | **1.33ms**（预算 16.7ms，余量 11×） | perf-frames，submit→done 墙钟，D3D11 无头 Chrome |
| HDR 源分支 | 0.98ms | 同上 |
| `computeUniformData` | **0.24µs/帧**（历史 0.17，机器差异） | `npm run perf`（Chrome，非 Node 沙箱） |
| submit-only | 0.012ms/帧 | perf-frames |
| 采样预算 | 60/px 默认；68 带 B1；探针 32×32 | shaders.js |
| 纹理预算 | 视频 320MB / 图片 256MB；4K copy rgba16float ≈ 63MB → ~5 并发 | core.js |
| 测试/画质门禁 | 398/398，基线 48/48 零差异 | `npm run check` |

## 2. 瓶颈识别与优先级

### 2.1 已确认不是瓶颈（有数据，明确"不要动"）

| 项 | 数据 | 结论 |
|---|---|---|
| CPU uniform 组装 | 0.24µs/帧，60fps 共 0.014ms/s | 不动 |
| uniform 等值比较 50 float | ~30ns | 不动 |
| GPU 采样 tap 削减（r28 十字化 / CAS 3×3 / 去环） | 4K 余量 11×；退让表证明关整项才 20% | 不动，劣化画质 |
| LUT 3 次采样合并 | 最多省 2%，复杂度高、跨路径风险 | 不动 |
| popup 轮询 | 无轮询，按需拉取 | 不动 |
| 生命周期泄漏 | destroy 覆盖 texture/buffer/uniform/observer/listener/canvas；预算上限 + WeakSet/Map 清理 | 已完整 |

### 2.2 真实清单（按影响 × 难度排序）

| # | 问题 | 影响 | 难度 | 优先级 |
|---|---|---|---|---|
| 1 | 起播/换源绿边检测：同步 `getImageData` 读回，且 HDR 源仍会执行（命中时还会违背 P1 决策切快照） | 中（可见 hitch，弱机更明显） | 低 | **P1** |
| 2 | 弱机无运行时自适应：只有文档化手动阶梯，低端 iGPU 4K 掉帧 | 高（架构性缺失） | 中 | **P1** |
| 3 | 每帧 `videoSrcKey()` 字符串分配 | 低（GC 压力） | 低 | P2 |
| 4 | `_updateCanvasSize` 布局读未合并 | 低（拖窗口） | 低 | P2 |
| 5 | SW 每 5s 全量读设置 + normalize | 低（唤醒/JSON） | 低 | P2 |
| 6 | GPU 采样预算 | 中（仅弱机） | 高 | P3 |

## 3. 逐项方案

### P1-1 起播绿边检测：跳过 HDR + 去同步化

**证据**：`_syncSourceState`（renderers.js:2169）每换源调一次 `_detectTopGreenBand`，
后者 `drawImage` + `getImageData`（192×96）同步读回；`_detectTopGreenBand` 与
`_resolveCaptureMode` 均**没有 hdrMode 守卫**，而 P1 决策（2026-12-02）明确
「HDR 源不做顶部裁切，保住 external + 16float 10bit」。即：HDR 源白付一次读回，
且若检出绿行会强制 `_autoSnapshot = true` —— 与 P1 决策冲突（实机未触发是因为
4K/1440 不补齐，1080p HDR 补齐源才会踩到）。

**措施**：
1. `hdrMode !== 0` 时直接跳过检测与结果应用（与 `_resolveCaptureMode` 同口径）。
2. SDR 源保持检测，但移出热路径：首帧不检测，`requestIdleCallback`（无则
   `setTimeout 800ms`）后再跑；命中时走现有「切快照 + 重配画布」流程。
3. 诊断加一个 `cropProbeMs` 字段（读回耗时），让下一步决策有数。

**预期收益**：起播/换源主线程停顿 −0.5~5ms（HDR 源直接归零）；顺带修掉一个
「HDR 命中绿行即丢 10bit」的潜在行为分叉。

**权衡**：SDR 绿边检测从「首帧前」推迟到「播放后 ≤1s」，最坏情况用户看到
~1s 的绿边再被裁掉（现状是起播卡一下换掉）。可接受；若不接受，退化方案是
「仅当解码帧 padded（`probe.padded`）才检测」—— 绿边只可能来自补齐。

**验证**：A/B 起播录制（rVFC 首帧到第二帧间隔）、诊断 `cropProbeMs`；
HDR 源用例：人造 1080p HDR + 绿条，确认不再切快照（基线零差异不变）。

### P1-2 弱机自适应降档（运行时）

**证据**：`docs/tuning-presets.md` 的退让阶梯只写在文档里；`_renderMs` 窗口均值
（`_noteFrameMetadata` 已维护）已可用于判定，但没有任何消费方。

**措施**：
1. 新增 `_autoDegrade` 控制器（renderers 内，单视频粒度）：
   - 触发：`_renderMs` 连续 3 个窗口 > 预算 60%（16.7ms×0.6），且已过起播 5s
   - 退让顺序（与文档一致，逐级、每次只退一级、退完等 2s 再看）：
     `renderScale 1.0→0.85→0.75` → `关双层` → `关 deband` → `关 CAS`
   - 回升：连续 10 个窗口 < 预算 35%，一次升一级，最多回到用户原值
   - 所有退让**不写存储**（仅会话内生效），诊断显示「自动降档：renderScale 0.85」
2. 设置开关 `performance.autoDegrade`（默认开），关掉即纯用户手动。

**预期收益**：低端 iGPU（Intel UHD / Vega 8）4K 场景从掉帧/掉到 30fps 变为
稳定 60fps（按阶梯 26%/28%/22%/20% 累进，退到第 3 级已省 ~60%）。

**权衡**：画质自动退让必须**用户可见**（诊断行）且**可关**；迟滞窗口防抖
（3 窗退、10 窗升）避免来回跳。不写存储保证「这次降档」不污染用户配置。

**验证**：真机弱机（或 4K 24fps 源 + renderScale 0.5 模拟高负载）跑 10min，
统计 `_renderMs` p95 与掉帧率；`npm run check` 基线零差异（默认档不动画质）。

### P2-1 每帧 `videoSrcKey` 分配

**措施**：渲染器缓存 `_srcKeyCached`，每 30 帧（≈0.5s）刷新一次；`loadedmetadata`
/ `emptied` 事件强制刷新。`_syncSourceState` 读缓存。
**收益**：消除 60×N/秒 的 ≤96 字符分配（GC 压力，弱机上有意义）。
**权衡**：换源检测最坏延迟 0.5s（换源本就要走重建，不可见）。
**验证**：`npm test`（noise-probe 沙箱已注入 `videoSrcKey`，改为缓存后需同步）；
行为不变，基线零差异。

### P2-2 `_updateCanvasSize` 布局读合并

**措施**：ResizeObserver / DPR change 只置 `_canvasSizeDirty = true`，统一在
rAF 里执行一次（与 `_requestRepaint` 同帧合并）。
**收益**：拖窗口时每帧 2 次布局读 → 1 次；主线程更顺。
**权衡**：画布尺寸晚一帧生效（不可见）。
**验证**：拖窗口录帧对比；基线零差异。

### P2-3 SW 设置内存缓存

**措施**：SW 内 `_settingsCache`，`storage.onChanged`（已是唯一外部写入口）失效；
`NOISE_SCORE` 未变化时不读盘（现在已是"变了才写"，读仍每 5s 一次）。
**收益**：SW 每 5s 的 storage 读 + deepMerge/normalize 消除；写盘次数不变。
**权衡**：缓存一致性依赖 onChanged —— 已有该监听，风险低。
**验证**：`npm test`（SW 消息测试已有）；加一条「缓存命中不读 storage」的行为测试。

### P3 GPU 采样预算（1.6.8 定标后关闭）

**实测（`npm run perf:frames`，4K，13 组配置，每组 160 帧取中位）**：

| 配置 | 中位 | P90 | 占 4K60 预算 |
|---|---|---|---|
| 仅映射 | 0.19 ms | 0.27 | 1.1% |
| +去色带 | 0.33 ms | 0.42 | 2.0% |
| +CAS 锐化 | 0.50 ms | 0.65 | 3.0% |
| **+双层 2 层（默认档）** | **0.45 ms** | **0.57** | **2.7%** |
| 双层 4 层 | 0.47 ms | 0.66 | 2.8% |

退让阶梯（相对默认档）：关 CAS −0.05 ms（12.1%）、关 deband −0.08 ms（17.6%）、
关双层 −0.10 ms（20.9%）、renderScale 0.85 −0.11 ms（24.2%）。

**结论：采样不是瓶颈，P-5 关闭。** 默认档每帧 0.45 ms，4K60 预算 16.67 ms，
余量约 37 倍。最激进的采样削减（关 CAS，16 次采样）只省 0.05 ms = 预算的 0.3%，
代价是锐化丢失（线条糊化，画质可见）；而且任何减 tap 的改动都会改变像素，
48 张基线「零差异」这条验收口径直接作废 —— 用 0.3% 的预算换一次基线重抓
不划算。

**弱机怎么办**：走已有的自动降档，而不是改着色器。降档阶梯的第一档就是
renderScale 0.85（−24%），第二档关 CAS（−12%），两者叠加已覆盖 P-5 想省的
那部分，且只在实测超预算时才付画质代价 —— 全局削 tap 是「所有人一直付」，
降档是「超支的人临时付」，后者严格更优。

**如果将来真的出现 >60% 预算的设备**：先看 `tools/perf-frames-last.json` 的
分项占比（CAS 永远是第一大头），按 renderScale 自适应减少 CAS 远邻，
而不是全局减 tap。

## 4. 验证方法与基准对比

### 4.1 测量纪律（硬约束）

- **CPU 只用 `npm run perf`**（真实 Chrome）。禁用 Node + vm 沙箱微基准：
  `Math.min` 会被测成 0.35µs（真实 30ns），跨 context 注入失真 10×。
- **GPU 只用 `npm run perf:frames`**（submit→done 墙钟，4K 矩阵）。
- **画质只用 `npm run baseline:check`**（48 张零差异，阈值 0.00392）+ `npm run band`
  / `npm run noise`（数值不劣化）。
- **接受门槛**：同机同片源 3 次取中位，**只有 >5% 变化才算数**（低于是噪声）。
  任何"优化"没拿到这个口径的数字，不算完成。
- 测量窗只含目标缺陷（noise-ring 含硬边时 180 码值阶跃会淹没几码值振铃）。

### 4.2 三条基准线

| 基准 | 命令 | 通过标准 |
|---|---|---|
| CPU | `npm run perf` / `--samples` | computeUniformData 不高于 0.30µs |
| GPU | `npm run perf:frames` | 默认档 4K 不高于 1.5ms；各档差值曲线不劣化 |
| 画质 | `npm run baseline:check` | 48/48 零差异；band/noise 不劣化 |
| 行为 | `npm test` + `npm run check` | 全绿（check 含 lint/wgsl/parity/dual-output/knobs） |

### 4.3 长稳与泄漏

30min 4K 循环播放 + 每 10min 切一次源：
- 诊断 `_skips` 各原因不持续增长、`cbErrors` 不增长、渲染器计数稳定
- `estimateTextureBytes()` 不漂移（预算重算路径已存在，可直接读）
- DevTools Memory 快照：`GPUTexture` 计数不随换源次数增长

### 4.4 弱机模拟

- JS 侧：DevTools CPU throttle 4×/6×
- GPU 侧：无法软件模拟 —— 用 4K 24fps 源 + 缩小窗口（触发尺寸上限）+ 多视频同页，
  在真弱机上验收；或在目标机型上直接跑 `perf:frames`

## 5. 分阶段实施

### 阶段 0：测量建基线（0.5 天，不改代码）

1. 跑 `npm run perf` / `perf:frames` / `baseline:check`，记录三组数字
2. 录制一次起播（4K SDR + 1080p HDR 补齐源），标注首帧 hitch
3. 长稳 30min，记录泄漏基线
**产出**：一张"改前"数字表；后续任何改动与之对比

### 阶段 1：低风险收敛（1 天）

范围：P1-1（HDR 跳过 + idle 化）、P2-1（srcKey 缓存）、P2-2（resize 合并）、P2-3（SW 缓存）
验收：`npm run check` 全绿 + 基线零差异 + 阶段 0 的 hitch 数字下降
回滚：四个改动互相独立，可单独 revert

### 阶段 2：自适应降档（2~3 天）

范围：P1-2
验收：
- 单测：触发/退让顺序/迟滞/回升/不写存储（新增 ~8 条行为测试）
- 真机：弱机 10min 掉帧率对比（改前 vs 改后）
- 默认档画质零差异（退让只在超预算时发生）
回滚：设置开关默认开但可关；不改档位时行为与现在完全一致

### 阶段 3：GPU 深水区（按需，不在本计划内）

触发条件见 P3。启动前必须先拿到「哪台设备、哪个档位、退让阶梯为何不够」的实测证据。

## 6. 风险与不做的事

| 风险 | 缓解 |
|---|---|
| 自适应降档误触发（瞬时 GPU 抖动） | 3 窗口连续 + 起播 5s 豁免 + 只降不升的迟滞 |
| 绿边检测延迟导致用户看见绿边 | 仅推迟 ≤1s；padded 源可提前检测 |
| SW 缓存与并发写不一致 | 复用既有 `_settingsChain` 串行队列 + onChanged 失效 |
| 为 3% 收益做 tap 削减 | 明确列为"不做"，触发条件写死在 P3 |

**不做（已评估）**：CPU 再优化（0.24µs）、uniform 比较、LUT 合并、popup 轮询
（不存在）、时间域降噪/超分（架构外）、external 零拷贝切换（会引入逐帧亮点闪耀，
见取帧说明）。

## 7. 工程护栏落地清单（1.6.3 增补）

这一节的判据不是"跑得更快"，而是"§3 那些改动敢不敢落地"。历史事故几乎都在护栏缺位上，
且高度集中在**产物路径**这一块：

- 1.3.29 / 1.3.30 压根没有商店包 —— 打包脚本在仓库外，包名还硬编码成 1.2.42；
- 1.7.0 手改生成物，`build --check` 全红，跑一次 `build` 就把改动覆盖掉；
- 两套 renderers 并存（`renderers.js` 与 `renderers/video-01..05.js`），改的是没接线的那套，
  商店包毫无变化 —— 本地解压目录能跑，包也能装上，但装的不是你以为的代码。

| 护栏 | 状态 | 位置 | 抓的是什么 |
|---|---|---|---|
| 版本一致性 | 已有 | `settings.test.js` P3-8 | manifest = package = CHANGELOG 三段不许漂 |
| 商店包清单完整性 | 已有 | `pack.test.js` | manifest / popup.html 引用到的文件必须都在 `RUNTIME_FILES` 里 |
| **打包路径一致性** | **1.6.3 新增**（`6714ae1`） | `pack-paths.test.js` | 真跑一次 `pack.js` 落到临时目录 → 解包 → 条目集合 / 顺序 / 字节 / 版本 / 条目名五项对照；外加"`src/` 下无游离文件" |
| 生成物 == 拆分源 | **1.6.6 起强制**（`build.js` 落地后自动由 skip 转强制） | `pack-paths.test.js` + `build.test.js` | `build --check` 必须退出 0；`content.js` 必须恰好是 manifest 顺序的拼接；`pack.js` / `build.js` 都不许自己写死版本号 |
| 资源释放守卫 | **1.6.4 已落地**（T-3） | `resource-lifecycle.test.js` | 每个 `createTexture` / `createBuffer` 都有对应 `destroy`，按 class 分段判定（同名字段在另一个类里销毁过会造成假通过） |
| **跨 frame 准入配对** | **1.6.7 新增**（E-1） | `frame-budget.test.js` | `all_frames` 打开时必须有 `match_about_blank` / `match_origin_as_fallback` / 名额模块 / SW 准入四处同时到位；`popup` 的 `GET_STATUS` 必须指定 `frameId: 0` |
| **实机加载五项** | **1.6.9 新增**（`runtime-load.test.js`） | `runtime-load.test.js` + `tools/test/lib/` | 产物在浏览器里跑不跑得起来：popup 按 `<script src>` 顺序真跑、整份 `content.js` 真走到 `requestAdapter`、子 frame 先要名额再申请 device、诊断行文本与显隐、`GET_STATUS` 只问 `frameId: 0` |
| 行为测试下限 | 已有 | `settings.test.js` P3-13 | 绝对数 ≥ 120 且占比 ≥ 50%，挡住"加一堆静态断言把比例稀释掉" |
| 覆盖率门槛 | 1.7.0 分支已有，1.6.x 缺 | `package.json` | 线上这批按需补，不要和 1.7.0 重复造 |

两条纪律，都是写这条护栏时踩出来的：

1. **「产物 == 源」类断言，先问两边读的是不是同一棵树。** `pack-paths.test.js` 最初那条
   "包内字节 == 工作树字节" 在正常情况是恒真式 —— 实测把 `popup.css` 改坏后它仍然绿。
   它唯一的用途是证明"打包没从 `dist/` 偷文件"，因此必须配对一条静态断言
   （`readFileSync` / `createReadStream` / `readdirSync` 的参数里不得出现 `dist`）。
   真正有负向能力的是"游离文件"那条：往 `src/content/` 塞一个 `orphan.js` 立刻红。
   验证一条断言有没有牙齿，唯一办法是**故意破坏一次看它红不红**。
2. **skip 要显式报出来，不要静默变绿。** `build.js` 未引入时那两条用例走 `{ skip: ... }`，
   报告里是 `# skipped 2`；一旦 `tools/build.js` 落地就自动变成强制项，
   不依赖"有人记得回来把开关打开"。

3. **成对的功能要写成成对的断言。** E-1 里 `all_frames` 与名额准入就是一对：只开
   manifest 不接准入，问题是「10 个 iframe 各自申请 320MB」；只接准入不开 manifest，
   功能等于没上。所以守卫不是分别检查两个配置项，而是先看 `all_frames`，再要求
   其余三项到位 —— 单独一条「manifest 里有 all_frames」永远绿，什么也守不住。

4. **静态守卫只能证明「接线写了」，证明不了「值落到了节点上」。** 1.6.9 修的那个
   诊断行就是反例：`add('diagFrameSlot'` 与 `diagFrameSlotDenied` 两条守卫都绿，
   但 `popup.html` 里没有那个节点，`renderDiagnostics` 的 `if (node)` 把值默默丢了。
   这类缺陷只有「真跑一遍、断言界面上出现了什么」抓得住，所以五项实机验证被做成了
   `runtime-load.test.js`：跑产物树、跑真实脚本顺序、断言可观测结果。

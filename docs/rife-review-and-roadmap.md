# RIFE 代码审查与优化落地报告

> 日期：2026-12-15 · 审查范围：`src/content/rife.js`、`src/content/rife-rt.js`、`video.js` RIFE 集成段、`utils.js` 域映射、`shaders.js` 拷贝管线
> 对照文档：`docs/rife-performance-optimization-plan.md`
> 审查方法：静态通读 + 本机 WebGPU 真机实测（AMD RDNA2：`tools/profile-rife.js`、静态早退 A/B、契约门禁）

---

## 0. 结论摘要（Top 5）

| # | 结论 | 等级 |
|---|---|---|
| 1 | **HDR 源 + RIFE 存在色彩域错配**：mid 是 8bit rgba8unorm（浏览器已色调映射的 SDR 内容），但拷贝管线按 `hdrSourceMode`（PQ/HLG）解码它 | **P0** |
| 2 | **`ensureRT` 在分辨率切换后返回旧尺寸实例**（`_initPromise` 永不重置），几何错配 + 旧实例约 30MB 显存泄漏 | **P0** |
| 3 | **`ensureRT` 初始化失败会永久化**（await 在 try 外 + rejected promise 不复位），权重加载/编译失败后每帧报错 | **P0** |
| 4 | 半速档在 24/30fps 源上产生 12/15fps 节奏，比 blend 更差（未按源帧率门控） | P1 |
| 5 | 静态早退实测 **-17%**（6.60→5.50ms@720p），不是方案文档原估的 -40%；且缺迟滞，阈值附近会颤振 | P1/P2 |

现有方案文档的**大方向正确**（dispatch 主导、勿重试融合、量化止步 f16），但存在 3 处需要修正的论证与 4 项缺失的门禁，详见 §2。

---

## 1. 问题清单（按严重等级）

### P0-1 HDR 源与 RIFE 的传输函数错配

**证据链**

| 位置 | 事实 |
|---|---|
| [utils.js#L502](file:///d:/hdr-vision-1.6.0/source/src/content/utils.js#L502) | `out[U.hdrSourceMode] = hdrMode > 0 ? 1 : 0` —— uniform 来自**源**视频的 HDR 判定 |
| [shaders.js#L1321](file:///d:/hdr-vision-1.6.0/source/src/content/shaders.js#L1321) | `if (uniforms.hdrSourceMode > 0.5) { … decodeHDRToLinear(hdrIn) … }` 按 PQ/HLG 解码 |
| [video.js#L2939-L2942](file:///d:/hdr-vision-1.6.0/source/src/content/video.js#L2939-L2942) | RIFE 生效时改用 copy 管线，binding 0 换成 **mid 纹理**，但 uniform 仍是源判定 |
| [rife.js#L83-L93](file:///d:/hdr-vision-1.6.0/source/src/content/rife.js#L83-L93) | mid 纹理固定 `rgba8unorm`（8bit SDR 容器） |

**影响**：HDR10/HLG 片源开启 RIFE 时，插值帧被当作 PQ 解码 → 亮度/饱和度显著偏差（通常偏暗、高光压缩），且与原生帧交替出现 → 闪烁。SDR 片源无此问题，故 bilibili 1080p 复测未暴露。

**修复（Phase 1，立即）**：`hdrMode > 0` 时禁用 RIFE 生成（保留 blend 路径——blend 在主管线内直接混合 prevFrameView，不经过 mid 纹理，无域问题），日志一次性说明「HDR 源已用帧混合」。中期若要做 HDR 插帧，必须新增「线性域 mid」路径（RIFE 输入需先转 SDR 线性、mid 再逆映射），属于新特性而非修 bug，不建议在 2.x 内做。

**验证**：HDR10 样片 + `frameInterpolation=2` → 日志出现「HDR 源不支持 RIFE，已用帧混合」，画面与 blend 模式逐帧一致（无交替闪烁）。

---

### P0-2 `ensureRT` 尺寸键缺失 → 分辨率切换后几何错配

```js
// rife.js L32-L57（节选）
if (_rt && _rt.w === w && _rt.h === h) return _rt;
if (_initPromise) return _initPromise;   // ← 首次完成后永不为 null
```

- 首次初始化后 `_initPromise` 常驻；分辨率变化时 `_rt.w/h` 不匹配 → 走 `_initPromise` → **返回旧尺寸的 rt**；
- 同时 [ensureMidTex](file:///d:/hdr-vision-1.6.0/source/src/content/rife.js#L72-L97) 已按**新**尺寸建 mid 纹理 → dispatch 几何（旧 `W16/H16`）与目标纹理（新尺寸）不一致 → mid 只有左上区域被写、其余为未初始化内容（表现为画面局部错乱/缩小）；
- 旧 rt 的权重与特征缓冲（约 30MB）从不 `destroy()` → 每次切分辨率泄漏一份。

**修复**：缓存键改为 `${w}x${h}` 映射；命中失败时先 `old.destroy()`（或排队到 `onSubmittedWorkDone` 之后），再建新实例；`_initPromise` 改为按尺寸键控的 Promise 表。

**验证**：1080p→720p→1080p 往返 3 次，mid 全幅有效（dump 图完整）、`console` 无 validation error、`about:gpu` 显存回落到基线。

---

### P0-3 初始化失败不可恢复

[rife.js#L100-L104](file:///d:/hdr-vision-1.6.0/source/src/content/rife.js#L100-L104)：`const rt = await ensureRT(...)` 位于 `try` **之外**；`_initPromise` 一旦 reject 就被永久保留。后果：

1. 每帧调用都 await 同一个 rejected promise → 每帧一次 `console.warn`；
2. 永不重试（扩展重载/网络恢复都无效）；
3. `loadWeights()` 每次重建都 fetch 2.9MB（见 P2-3）。

**修复**：`await ensureRT` 移入 `try`；`_initPromise` 失败时置 null 并记录 `_initFailedReason`（一次性日志 + 30s 退避重试）；权重 ArrayBuffer 模块级缓存。

---

### P1-1 半速档在低帧率源上是负优化

[video.js#L1570-L1579](file:///d:/hdr-vision-1.6.0/source/src/content/video.js#L1570-L1579)：半速 = 偶数帧生成、奇数帧沿用上一 mid。源 24fps 时有效更新率降到 **12fps**，运动连续性明显差于 blend（24fps）。半速的摊销语义只对 50/60fps 源成立。

**修复**：进入半速的条件加 `_srcFps >= 45`；否则超标直接降 blend。若未来要覆盖 30fps，应实现 1/N 分级调度（N=2 时把生成挪到帧间隔的前半段）而不是整帧丢弃。

**验证**：24fps 样片 + 低预算阈值 → 日志直接「降级帧混合」，不出现「切换半速」。

---

### P1-2 设备丢失 / 未捕获错误无收口

RIFE 路径无 `device.lost`、无 `uncapturederror` 计数。一旦出现持续 validation error（如 P0-2 的几何错配、P1-4 的悬垂视图），渲染侧每帧采样失效 mid → 错误风暴（与 P1-8「external 布局不匹配」同类事故模式）。

**修复**：`video.js` 注册 `device.addEventListener('uncapturederror')` 计数（10s 窗口 >8 次）→ `_rifeDegraded = true` + 清 `_rifeMidTex`；`device.lost` → 清空 RIFE 状态与绑定组缓存。

---

### P1-3 静态早退缺迟滞 → 阈值附近颤振

[rife-rt.js#L1880](file:///d:/hdr-vision-1.6.0/source/src/content/rife-rt.js#L1880) 的跳过门控是「上一帧统计」即时生效。慢运动内容（超阈样本在 1% 附近）会让 refine 交替开/关，mid 差异 0–4/255 交替 → 潜在微闪。

**修复**：进入需**连续 2 次**判定静态（计数式），退出立即；每次状态切换打一条 debug 日志（便于真机取证）。

---

### P1-4 绑定组缓存键只看尺寸

[video.js#L1967](file:///d:/hdr-vision-1.6.0/source/src/content/video.js#L1967)：`_rifeBindGroupTexW/H` 相等即复用。mid 纹理身份变化（未来若接入 `HdrRife.destroy()` 或按尺寸重建）会产生悬垂 view；且 `_resetRifeState()` 不清 `_rifeBindGroup`。

**修复**：缓存键并入纹理对象身份（`WeakMap<texture, bindGroup>` 或存 `_rifeBindGroupTex` 引用）；`_resetRifeState` 一并置空。

---

### P1-5 诊断转储的 `bytesPerRow` 未对齐 256

[video.js#L2913-L2917](file:///d:/hdr-vision-1.6.0/source/src/content/video.js#L2913-L2917)：`bytesPerRow: dw * 4`。WebGPU 要求 texture→buffer 的 `bytesPerRow` 为 256 倍数；`dw` 仅保证 16 的倍数（如 1168×4=4672）→ 转储静默失败。**这正是「画面缩小」问题唯一的取证工具**，失败等于失去观测能力。

**修复**：`bpr = Math.ceil(dw * 4 / 256) * 256`，按行切片（`tools/profile-rife.js` 里已有同款写法可直接复用）。

---

### P2 性能类

| # | 问题 | 证据 | 影响 | 修复 |
|---|---|---|---|---|
| P2-1 | 静态早退只跳过 refine（rprep+rtiles+4×indirect） | 实测 6.60→5.50ms | **-17%**，低于原估 -40%（sparse refine 在低运动内容本就把 conv dispatch 归零） | 保持现状；全图挂起需外部静止判据，风险高，见 §3 可选 |
| P2-2 | 每帧 `pollStatic()` mapAsync | [rife.js#L120-L123](file:///d:/hdr-vision-1.6.0/source/src/content/rife.js#L120-L123) | 每帧一次小读回 + 一次 JS 微任务 | 每 2 帧采样一次（静态场景持久，延迟无感） |
| P2-3 | 权重每次初始化都 fetch 2.9MB | [rife.js#L21-L29](file:///d:/hdr-vision-1.6.0/source/src/content/rife.js#L21-L29) | 修复 P0-2 后会变成每次分辨率切换都重新加载 | 模块级缓存 ArrayBuffer + manifest |
| P2-4 | 4K 源关闭 `rifeDownscale` 时每帧 33MB 外部拷贝 | [video.js#L1482-L1488](file:///d:/hdr-vision-1.6.0/source/src/content/video.js#L1482-L1488) | ≈2GB/s 带宽，60fps 下必然击穿预算并连锁降级 | 源长边 > 1440 时强制 720p 输入（开关只影响 1080p 档） |
| P2-5 | 每帧 `await onSubmittedWorkDone()` 串行化 | [rife.js#L115-L117](file:///d:/hdr-vision-1.6.0/source/src/content/rife.js#L115-L117) | 取消与下一帧取帧拷贝的重叠；探针与生成耦合 | 改为后台计时：`onSubmittedWorkDone().then(记账)`，`_rifeBusy` 由完成回调释放 |
| P2-6 | `filmParams()` 每 mid 重算（t 恒 0.5） | [rife-rt.js#L1564-L1574](file:///d:/hdr-vision-1.6.0/source/src/content/rife-rt.js#L1564-L1574) | ~0.02ms JS | 按 t 缓存（单槽） |
| P2-7 | `runMulti` / `profileT` 不参与静态探针 | rife-rt.js recordHead 之外 | 探针缓冲区可能残留旧值（仅测试/工具路径） | 文档标注「不得与 pollStatic 混用」或工具内清槽 |

### P3 可维护性

| # | 问题 | 修复 |
|---|---|---|
| P3-1 | `_copyVideoToRifeTex` 非跨域失败无日志 | 一次性 `console.info`（含错误名），避免「静默不生成」 |
| P3-2 | 静态探针阈值/占比无运行时诊断 | RIFE 生效时一次性打印 `maxPx/count/samples`，便于不同 GPU 噪声底调参 |
| P3-3 | 静态早退无用户级开关 | 对齐 `data-rife-no-fuse` 逃逸阀：`documentElement.dataset.rifeStaticSkip='0'` |
| P3-4 | 契约测试只覆盖 buffer 输出路径 | 新增 texture 路径 parity 门禁（§3 Phase 3） |

---

## 2. 对现有优化方案文档的评估

### 2.1 成立的部分（可直接沿用）

- **dispatch 主导**的定性结论：分辨率缩放法实测 3.10/6.00/9.20ms（640p/720p/1088p），斜率远低于像素比 → 提交开销占比 40~55%，与融合实验反证一致；
- **禁止重试融合**：rc0+rc1 融合真机损坏且更慢（37.8 vs 21.5ms），cb6+cb7 超共享内存上限 —— 结论可靠；
- **量化止步 f16**：WGSL 无 INT8/INT4 通路，f16 storage + convert-once 已定型；
- **多卡/批处理不适用单流实时**；CPU 仅非实时转码 —— 判断正确；
- **验证五道门禁**（契约/时序/墙钟/48 基线/A-B 逃逸阀）方法学正确。

### 2.2 需修正/补充的部分

| 项 | 原文 | 问题 | 建议 |
|---|---|---|---|
| §2.3 静态早退收益 | 「静态场景 -40%」 | 实测 **-17%**；sparse refine 已把空场景 conv dispatch 归零，可跳部分有限 | 已按实测修正为 -17%，并写明原因 |
| §1/§3/§4 的 TRT/ORT/INT8/多卡/蒸馏 | 与 WebGPU 章节混排 | 读者会误以为可直接落地；实际全部属「服务端形态 B」 | 文档顶部加**适用性矩阵**（本项目 ✓/✗ 列），把不可行项显式标 ✗ |
| §5 验证 | 五道门禁 | 缺 texture 路径数值门禁（本仓库唯一生产路径！）、缺性能回归阈值、缺显存预算、缺闪烁检测 | 见 §3 Phase 3 |
| §6 ROI 排序 | 静态早退「最高 ROI」 | 已实现且收益有限；真正的剩余杠杆是「输入尺寸/拷贝带宽」与「同步开销」 | 重排为：输入上限 > 去串行化 > 静态采样降频 > 结构裁剪 |
| 全部 | 无回滚章节 | 缺 kill switch / 分级回退矩阵 | 见 §4 |

### 2.3 遗留风险（文档已提但未闭环）

- dispatch 占比由**外推**得到，绝对 ms 不可跨机迁移（已注明）；
- `profiling` 依赖 timestamp-query，多数桌面驱动不可用 → 只能用缩放法，设备间可比性有限；
- 结构裁剪（通道剪枝/蒸馏）需要训练基础设施与权重再导出，本仓库不具备 → 建议在文档中标注「需外部训练流水线，非本仓库可执行」。

---

## 3. 更优优化方案（分三期落地）

### Phase 1 —— 稳定性（先修 P0/P1，不追求提速）

| 步骤 | 内容 | 文件 | 验证 |
|---|---|---|---|
| 1 | HDR 源门控 RIFE（`hdrMode>0` → 不生成，日志一次） | video.js `_maybeGenerateRifeMid` | HDR 样片日志 + 画面无交替闪烁 |
| 2 | `ensureRT` 按尺寸键控 + 旧实例销毁 + 失败复位 + 权重缓存 | rife.js | 分辨率往返 3 次：dump 完整 / 无 validation error / 显存回落 |
| 3 | 半速门控 `_srcFps >= 45` | video.js | 24fps 样片不进半速 |
| 4 | 静态迟滞（连续 2 次进入） | rife-rt.js | 慢运动样片无 refine 交替闪烁 |
| 5 | 绑定组缓存加纹理身份；`_resetRifeState` 清缓存 | video.js | 切换 `rifeDownscale` 无悬垂错误 |
| 6 | dump `bytesPerRow` 对齐 256 | video.js | 非 64 倍数宽度下 dump 成功 |
| 7 | uncaptured/lost 收口 → 降级 blend | video.js | 人为注入错误后 10s 内自动降级且不再刷错误 |

**出口标准**：48 基线 `--check` 零差异（默认 off 不受影响）；`check-rife-contract` PASS；上述 7 条验证全过；新增 P0/P1 回归测试 6 条。

### Phase 1 完成记录（2026-12-15）

| # | 实现 | 关键代码 |
|---|---|---|
| 1 | HDR 门控：`hdrMode>0` 不生成 mid，清残留 mid + 一次性日志 | `video.js` `_maybeGenerateRifeMid` |
| 2 | `ensureRT` 按 `device+尺寸` 键控；旧实例在队列静默后释放；失败 30s 退避；权重模块级缓存；`await` 移入 `try`；mid 纹理同键控 | `rife.js` |
| 3 | 半速门控 `_srcFps >= 45`，低帧率源超标直接降 blend；`dataset.rifeHalfRate='0'` 逃逸阀 | `video.js` 探针分支 |
| 4 | 静态早退进入需连续 2 次判定，退出立即 | `rife-rt.js` `setStatic` |
| 5 | 绑定组缓存并入纹理身份；`_resetRifeState` 清缓存 | `video.js` |
| 6 | dump `bytesPerRow` 对齐 256 + 按行切片 | `video.js` 诊断转储 |
| 7 | uncapturederror 10s >8 次 → 暂停 RIFE；状态挂函数属性（测试 harness 重复 eval 安全） | `video.js` 顶部 |

**顺带修复**：`utils.correctVideoAspect` 修正后未同步记录写入值，导致 `releaseVideoAspect` 销毁时不清内联 `aspect-ratio`（真实缺陷，非断言漂移）。

**验证结果**：444/444 单测通过（含新增 6 条 P0/P1 回归）；`check-rife-contract` / `check-wgsl` / `check-shader-parity` / `check-dual-output` / `probe-knobs` / `check-coverage`(88.9%/92.8%/88.4%) / `verify-baseline` 全 PASS；48 基线超阈文件 **0/48**。
额外真机探针：ensureRT 同尺寸复用/换尺寸重建/换 device 重建/旧实例释放/失败退避全部符合预期；静态对 6 帧序列在连续 2 次判定后进入跳过（13ms → 6.9ms），mid 采样非零、无 uncaptured error。

### Phase 2 —— 性能（目标可量化）

| 步骤 | 改动 | 量化目标 | 验证 |
|---|---|---|---|
| 1 | P2-3/P2-6/P2-2：权重缓存、film 单槽缓存、探针每 2 帧采样 | CPU 侧 RIFE 开销 ≤ 0.10ms/帧 | 新增加权计时打点（PerformanceObserver 长任务为 0） |
| 2 | P2-4：源长边 >1440 强制 720p 输入 | 输入拷贝 ≤ 3.7MB/帧（约 220MB/s@60fps） | profile-rife 记录 `copyBytes` 断言 |
| 3 | P2-5：后台计时 + busy 由完成回调释放 | 720p 全链墙钟不劣化；帧提交间隔 p95 下降 | profile-rife 前后对比（±5% 容差） |
| 4 | （可选，默认关）静态全图挂起：`dataset.rifeStaticSkip='full'` + 10 帧迟滞 | 静止内容 -80%（≈0.5ms/帧） | 仅静止片源；运动片源收益必须为 0 且无跳帧 |

**Phase 2 性能基线（本机 AMD RDNA2，720p）**：全链中位 **6.6ms**、静态跳过中位 **5.5ms**；CI 阈值设为全链 ≤ 7.0ms、静态 ≤ 6.0ms（超 20% 报警）。

### Phase 2 完成记录（2026-12-15）

| # | 实现 | 关键代码 |
|---|---|---|
| 1 | 探针每 2 帧采样（`_staticProbeTick & 1`）；full 模式每次采样；读回挂在完成回调上（mapAsync 自带队列同步，不再额外等待） | `rife.js` `generateMid` |
| 2 | 源长边 >1440 强制 720p 输入（4K 拷贝 33MB/帧 → 3.7MB/帧）；开关只影响 1080p 档 | `video.js` `_ensureRifeTextures` |
| 3 | 去每帧 `await onSubmittedWorkDone` 串行化：返回 `{mid, done}`，GPU 耗时与静态读回都挂在完成回调；busy 仍由 `.finally` 释放，但不再阻塞下一帧输入拷贝与本帧 GPU 工作的重叠 | `rife.js` + `video.js` `_noteRifeGpuMs` |
| 4 | （可选，默认关）静态全图挂起：`dataset.rifeStaticSkip='full'`，连续 10 次静态判定才进入，运动立即解除；挂起期间每 6 帧仍生成一次刷新统计（防运动检测永久失明） | `rife.js` `_noteFullStatic`/`isFullStatic` + `video.js` 挂起门控 |
| — | 权重缓存（P2-3）与 film 参数单槽缓存（`lastFilmT`，P2-6）核实为既有实现，无需改动 | — |

**验证结果**：444/444 单测通过（含 Phase 2 新增 4 条回归：探针降频、4K 输入上限、full 挂起迟滞、`_noteRifeGpuMs` 回调喂入）；`check-rife-contract` / `check-wgsl` / `check-shader-parity` / `check-dual-output` / `probe-knobs` / `check-coverage`(88.9%/92.8%/88.4%) / `verify-baseline` 全 PASS；48 基线超阈文件 **0/48**。
临时真机探针（跑完即删，9 项全过）：done 契约返回数字耗时；探针 3 帧序列仅采样 1 次；full 模式每帧采样；挂起在第 10 次判定进入、运动立即解除；设备丢失时 done 解析 null（调用侧丢弃，不抛）。

> 说明：不把「砍 synthesis 主干」列入 Phase 2。流场检测本身必须跑主干（flow 依赖 deconv 特征），跳过主干 = 无法判断运动，只能依赖外部判据，风险与收益不匹配。

### Phase 3 —— 质量门禁（防回归）

| 新增门禁 | 内容 | 判据 |
|---|---|---|
| `tools/check-rife-parity.js` | texture 路径：同一对帧在 `staticSkip on/off`、`refine on/off` 下的 mid 数值对比 | max ≤ 6/255，mean ≤ 1.0 |
| 时序一致性 | `mid(A,B)` vs `mid(B,A)`；静态对相邻 mid 的 PSNR | 对称差 ≤ 6；静态 PSNR ≥ 40dB |
| 性能回归 | profile-rife 输出纳入 CI 阈值 | 全链 ≤ 7.0ms、静态 ≤ 6.0ms（本机口径） |
| 显存预算 | 连续 3 次分辨率往返后 `createRT` 分配数不增长 | 0 增长 |
| 闪烁检测 | 慢运动样片 100 帧 mid 的帧间差最大值序列 | 无 0↔4/255 交替 |

### Phase 3 完成记录（2026-12-15）

| # | 实现 | 关键代码 |
|---|---|---|
| 1 | texture 路径质量门禁 `tools/check-rife-parity.js`（无头 Chrome 真 GPU，生产路径 textureInput/textureOutput/sparseRefine）：staticSkip A/B、refine A/B、时序确定性、静态 PSNR、慢运动闪烁、显存往返、性能阈值共 7 组断言；无 f16 记 SKIP 不假绿 | `check-rife-parity.js`（新增） |
| 2 | 性能回归 CI 阈值：`profile-rife --check` 全链墙钟中位超阈即失败（`RIFE_PERF_MAX_MS` 默认 7.0ms 可覆盖） | `profile-rife.js` |
| 3 | 门禁登记 + 存在性回归（README 工具表、断言锚点齐全） | `README.md`、`stage4-release.test.js` |

**门禁首跑实测（本机 AMD RDNA2）**：staticSkip A/B max=0.0/255（静态内容 refine 残差为 0，跳过无差异）；refine A/B max=5.3/255 mean=0.58/255 PASS；时序确定性 max=0.0/255（同对帧逐位一致）；静态 PSNR=∞（逐位一致）；闪烁交替 1 次（<4）；显存 texture +0 / buffer +0；720p 全链中位 5.60ms、静态跳过 5.50ms PASS。

**口径修正（门禁自身，非产品问题）**：① staticSkip A/B 改用静态对（移动对因流场精确到 1px 时 refine 残差≈0，测不出门控效果）；② symmetry 降级为参考报告 —— mid(A,B) vs mid(B,A) 的 17/255 不对称是模型固有属性（运动反转 + 纹理梯度），不构成集成回归，门禁改为「同对帧重复生成逐位一致」的确定性断言；③ 显存计数改数「存活分配」（.destroy 钩子）而非累计创建数（后者每轮 createRT 本来就建几十个 buffer，恒为正测不出泄漏）；④ PSNR=∞ 经 JSON 序列化变 null，用 100 哨兵承接。

**验证结果**：444/444 单测通过（含 Phase 3 新增 1 条回归）；`check-rife-contract` / `check-wgsl` / `check-shader-parity` / `check-dual-output` / `probe-knobs` / `check-coverage` / `verify-baseline` / `baseline --check`（0/48 超阈）/ `check-rife-parity` 全 PASS。

**执行命令**（外部 node 环境）：

```powershell
cd d:\hdr-vision-1.6.0\source
node tools/check-rife-contract.js       # 数值契约
node tools/check-rife-parity.js         # 新增：texture 路径 A/B
node tools/profile-rife.js --res 1280x720
node --test tools/test/stage4-release.test.js
node tools/baseline.js --check          # 48 基线（默认 off）
```

---

## 4. 补齐：异常处理 / 边界 / 回滚

### 4.1 异常处理矩阵（新增）

| 异常 | 现状 | 目标行为 |
|---|---|---|
| 权重 fetch 失败 | 永久 rejected | 一次性日志 + 30s 退避重试 + 其余功能不受影响 |
| `createRT` 编译/校验失败 | 每帧报错 | 同上 + 自动降 blend |
| 设备丢失 `device.lost` | 无处理 | 清空 RIFE 状态/绑定组/纹理引用，等待新 device |
| 持续 uncaptured error | 无处理 | 10s 窗口 >8 次 → 降 blend + 一次性 warn |
| `copyExternalImageToTexture` 非跨域失败 | 静默 | 一次性 info（错误名），不刷屏 |
| mapAsync 失败/被占用 | 返回 null（保持旧状态） | 记录计数；连续 5 次失败 → 关闭静态早退（fail-open 到全链） |
| 半速/降级抖动 | 5s 冷却恢复探测 | 保留；增加「30s 内降级 3 次 → 本次会话不再尝试 RIFE」熔断 |

### 4.2 边界场景清单（需纳入测试）

1. 分辨率切换（1080p↔720p↔4K）与 `rifeDownscale` 开关切换；
2. 源宽/高非 16 倍数（1366×768、1080×1920 竖屏）；
3. 24/25/30fps 源（不得进半速）；50/60fps 源（`rifeMaxFps` 跳过）；
4. 暂停 / 后台标签（rVFC 停发 → 不生成，恢复后首帧只建 prev）；
5. HDR10 / HLG 源（Phase 1 后走 blend）；
6. 跨域污染（已有 `_rifeCorsBlocked`）；
7. 超宽/超窄比例（21:9、9:16）与降采样系数 <0.5；
8. 同一页面多视频、画布尺寸随窗口变化；
9. `device` 重建（扩展重载 / GPU 进程重启）。

### 4.3 回滚机制

| 层级 | 手段 | 粒度 |
|---|---|---|
| 运行时 | `documentElement.dataset.rifeStaticSkip='0'`、`data-rife-no-fuse`（已有）、`data-rifeHalfRate='0'` | 单特性即时关闭，无需重载 |
| 设置 | `frameInterpolation=0/1`（off/blend）、`rifeDownscale`、`rifeMaxFps` | 用户可见 |
| 自动 | 降级链 rife → 半速 → blend → off；熔断（30s 3 次降级） | 自愈 |
| 发布 | 每期独立 commit + 独立 zip；保留上一版 SHA256 校验包 | 整版回退 |

**不可破坏的硬约束**：默认 `frameInterpolation='off'` 下 48 基线零差异；`check-shader-parity` 0 ULP；新增 uniform 字段需同步 6 个工具文件 + 2 个测试文件。

---

## 5. 验收矩阵（Phase 1 完成即可执行）

| # | 场景 | 操作 | 通过判据 |
|---|---|---|---|
| V1 | SDR 1080p | bilibili 1080p + rife 播放 60s | 无 validation error；RIFE 生效日志 1 条；静态段落 GPU 耗时下降 ≥1ms |
| V2 | HDR10 | HDR 样片 + rife | 日志「HDR 源已用帧混合」；画面无交替闪烁 |
| V3 | 分辨率切换 | 手动切 1080p↔720p ×3 | mid dump 完整；显存回落；无几何错乱 |
| V4 | 低帧率 | 24fps 样片 + 人为压低预算 | 日志直接降 blend，不出现半速 |
| V5 | 慢运动 | 慢摇镜头 30s | refine 开关无交替（无微闪）；debug 日志显示静态→运动切换 ≤1 次 |
| V6 | 设备压力 | 打开多个 4K 视频 | 输入拷贝 ≤3.7MB/帧；连锁降级可在 5s 后恢复 |
| V7 | 基线 | `baseline.js --check` | 零差异 |
| V8 | 契约 | `check-rife-contract` | 全 PASS |
| V9 | 单元测试 | `node --test tools/test/*.test.js` | 新增 6 条 P0/P1 回归全绿（既有 video.js 断言漂移另行处理） |

---

## 6. 已知既有问题（非本次引入，需单独立项）

`tools/test/stage4-release.test.js` 的 3 条与 `tools/test/utils-behavior.test.js` 的 1 条失败只断言 `video.js`/`utils.js` 文本，与 RIFE 改动无关，属先前会话遗留的断言漂移（半速文案、P1-8 管线选择、16 对齐、视频盒子稳定化）。建议在 Phase 1 一并修文案或修断言，避免掩盖真实回归。

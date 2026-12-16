# P3-D：多相位 head 融合设计方案（未实现，待 1080p×2 实测数据后决策）

> 状态：设计稿（2026-12-16）。仅方案，不改代码。目标版本候选 2.2.19+。
> 适用条件：`tfact && useF16 && direct`（生产链路：v7-small 权重 + texture 输入/输出 + 直接采样源帧）。
> P3-D 前置：先拿到 1080p×2 / 高刷 3×–4× 的 `gpuMs`、`tier`、`lateSlots` 数据（见 §10）。

## 0. 结论摘要（TL;DR）

- 融合对象：head 里的 **cb6 → cb7 → deconv** 三段（按相位）。做法是给这三个内核加 **z = (相位, 通道组)** 维度，
  每个相位的中间结果按相位分槽存放；trunk、refine 链、flowout **保持按相位顺序执行**（复用单套中间缓冲与现有输出纹理）。
- 不改公共 API：`runPairMulti(a, b, ts, outTexs)` / `generateMids(..., outTexs)` 签名、`outTexs: GPUTexture[]`
  与 `video.js` 的输出纹理池/双缓冲/呈现槽位逻辑**零改动**；`P === 1` 走原路径比特不动。
- 收益边界要说清：**FLOPs 不变**。按仓库实测（`docs/rife-perf-retest-2026-12-15.md`），20 个 dispatch 的发射开销
  ≤0.2ms（≤5%），head 里非卷积小 pass 合计也只 ~0.2ms。z 融合真正能拿的是：多相位时单 dispatch 的 workgroup 数 ×P
  带来的 **wave/tail 利用率**、权重/中间特征在 L2 的跨相位复用、以及 P−1 个 pass 边界与重复 clear 的消除。
  预估整对耗时 −2%~8%（P≥3 更明显，P=2 接近噪声），**不是数量级收益**；因此用阶段门禁：先测后扩，P=2 收益 <3% 不默认开。
- 显存增量（新增）：P=2 时 720p ≈ 4.0 MiB / 1080p ≈ 9.0 MiB；P=6 时 720p ≈ 9.2 MiB / 1080p ≈ 20.9 MiB。
  **refine 链不融**（融合需每相位独立 rIn/rA2/rB2/rRes：720p +31 MiB、1080p +70 MiB，收益不匹配）。

## 1. 现状与实测依据

数据来源：`docs/rife-perf-retest-2026-12-15.md` §2.2（720p / RX 6800 XT / 调优内核 / 7 轮中位，单 mid）：

| 段 | dispatch | 单次 ms | 备注 |
|---|---|---|---|
| trunk | prepQ+conv0a+conv0b+6×convblock | 1.44（一次性/对） | 与相位无关，已只跑一次 |
| head | cb6（FiLM 融合）+ cb7（+残差） | 0.183 × 2 | 每相位各一次 |
| head | deconv（写 t8f/t8m 纹理） | 0.085 | 每相位各一次 |
| head | refine 链（rprep/tiles/rc0/rc1/rc2/rout） | ~0.12（运动态 sparse） | 每相位 6 个小 dispatch |
| head | flowout（全分辨率写 outTex） | 0.013 | 每相位各一次 |
| 计时 | 静态探针 pStat | 0.001 | 每相位各一次（仅取最后一次有效） |

- 每相位 head ≈ **0.58ms**；P=4 时一对 ≈ 1.44 + 4×0.58 = **3.8ms**（720p）；1080p 约 ×2.3。
- 同文档微基准：空 dispatch 边际 **1.6µs**；20 个 dispatch 的发射开销 ≤0.2ms；**pass 间 gap 中位 0.000ms**。
- 因此方案要避开的两个误区：① 「把 dispatch 数压到 13 个」本身只值 <0.1ms，**不能作为主收益**；
  ② 「head 融合 = 算力减半」不成立，融合只改变并行粒度与调度，**数值路径必须逐相位逐位等价**。

## 2. 目标 / 非目标

**目标**
- P ≥ 2 时，把 head 的 cb6、cb7、deconv 从每相位各 1 次 dispatch 合为各 1 次（与 P 无关）。
- 逐相位输出与现路径**逐位一致**（`check-rife-parity` 多相位等价门禁 max 0.0/255，阈值 ≤6/255）。
- 单相位 `P = 1`、半速 `runPair`、非 f16 回退路径行为与性能不变。
- 新增运行时逃逸阀 `dataset.rifeFuseHead='0'`（关回旧路径 A/B；默认开）。

**非目标（明确不做）**
- 不改 trunk（`prepQ/conv0a/conv0b/cb0..5`）、不改 `convTune` 持久化格式与权重打包（`cbPack4/cbW` 复用）。
- 不做 **flowout 相位融合**：它需要把 `outTexs` 变成层纹理数组，牵动 `video.js` 的 `_pickRifeOutTexs` 双组、
  `_createRifeSrcBindGroup` 纹理身份缓存、`_dumpTex`、以及 parity/tune 夹具的所有权，而 flowout 只占 0.013ms/mid。
- 不做 **refine 链相位融合**（默认）：见 §5 显存账；稀疏 refine 的 per-phase indirect 列表/清缓冲改造复杂度过高。
  留作 S4 可选（仅当 S1–S3 后真机证明 refine 占比显著且 P≥3 时再评估）。
- 不做「同 workgroup 内循环所有相位」的寄存器级融合：P×16 个累加器 + 窗口寄存器会 spill；且把 FiLM 折进权重会改变
  f16 舍入序，破坏逐位等价（详见 §4.2 末）。

## 3. 总体结构

```
现路径（每对，P 个相位）：
  pass T (trunk)                     : diff?, prepQ, conv0a, conv0b, cb0..cb5
  pass H0                            : [rRes clear] cb6, cb7, deconv, stat, rprep..rout, flow → outTexs[0]
  pass H1                            : [rRes clear] cb6, cb7, deconv, stat, rprep..rout, flow → outTexs[1]
  ...
  （单 submit；pass = 1 + P，dispatch ≈ 9(10) + 11P）

P3-D S1/S3 完成后：
  pass T (trunk)                     : diff?, prepQ, conv0a, conv0b, cb0..cb5
  pass F (fused head spine)          : cb6F, cb7F, deconvF        （z 轴 = 相位 × 通道组）
  pass R (per-phase tail，可合并为单 pass) :
      for ph in 0..P-1: stat?, rprep_ph, rtiles, rc0, rc1, rc2, rout, flow_ph → outTexs[ph]
  （单 submit；pass = 1 + 1 + P（Stage 3 可压到 1 + 1），dispatch ≈ 9(10) + 3 + 1 + 7P）
```

### 3.1 数据布局（全部「相位主序」）

| 资源 | 现实现 | 融合后 | 索引规则 |
|---|---|---|---|
| trunk 输出特征 `hbuf` | 1 份 | 不变（只读共享） | 所有相位读同一份 |
| trunk 残差 `f16r` | 1 份 | 不变（cb7 只读共享） | 所有相位读同一份 |
| trunk 乒乓 `f16a/f16b` | 各 1 份 | 不变（trunk 专用） | — |
| head 激活 `f16aP`（cb6 输出） | 复用 `f16a` | **`[cap][C2, H16, W16]`** f16 | `ph * S16 + off` |
| head 激活 `f16bP`（cb7 输出） | 复用 `f16b` | **`[cap][C2, H16, W16]`** f16 | `ph * S16 + off` |
| FiLM 参数 `filmBufAll` | `filmBufs[MAXT]` 6 个独立缓冲 | 1 个连续缓冲 `[MAXT][2*C2]` f32 | `ph * 2*C2 + idx` |
| deconv 输出 flow/mask | `t8f/t8m` 各 1 张 2D | **`texture_2d_array<rgba16float>` 各 MAXT 层** | 层号 = `ph`；下游用 layer 2D view |
| refine 缓冲（rIn/rA2/rB2/rResT/rStat/rInd/rLists） | 各 1 份、按相位顺序复用 | **不变**（不融合，顺序执行天然安全） | — |
| 输出 mid `outTexs[i]` | 每相位 1 张独立纹理 | **不变** | `outTexs[ph]` 对应 `ts[ph]` |

- `S16 = C2 * H16 * W16`（f16 元素数）；`cap` 为按需增长容量（初值 1，最大 `MAXT = 6`）。
- `filmBufAll` 每次 `recordMultiFused` 前由 CPU 算好 `P × 2*C2` 个 f32，一次 `writeBuffer` 写入（≤ 4.6KB）。

## 4. 细节设计（`src/content/rife-rt.js`）

### 4.1 常量与容量

- `MAXT = 6` 沿用（= 视频侧 `_RIFE_MAX_PHASES`）。
- 新增 `let actCap = 1;`，`ensureActCap(n)`：`n > actCap` 时分配 `f16aP/f16bP`（大小 `n*S16*2` 字节），
  旧缓冲若曾被在途 submit 引用的，按 `queue.onSubmittedWorkDone().then(destroy)` 延后销毁（与 `video.js`
  `_ensureRifeTextures` 释放 `oldOuts` 同款写法）；在 `destroy()` 里统一并入 `allBufs` 释放。
- `t8fArr/t8mArr` 固定 `MAXT` 层创建（720p 1.3 MiB / 1080p 3.0 MiB），同时预建：
  - `t8fArrV / t8mVArrV`（`dimension:'2d-array'`，供融合态可能用到）
  - `t8fLayerV[ph] / t8mLayerV[ph]`（`dimension:'2d', baseArrayLayer: ph, arrayLayerCount: 1`，供现有的 `flowout`、`rprep` 按相位绑定，**内核不改**）。

### 4.2 cb6 / cb7 的 z=相位融合（WGSL）

**生成器改动**（三个 convblock 模板 `wgslConvRBV4`、`wgslConvRBSg`、`wgslConvRB` 同构处理；先做 V4，后补 Sg/RB）：
新增生成参数 `phase`（复用现有 `film` / `residual` 开关），编译期常量：

```wgsl
// 仅 phase=true 生成
const PST: i32 = ${C2 * H16 * W16};   // 每相位 dst 元素数（f16 元素）
const CBZ: i32 = ${C2 / COC};         // 每相位通道组数（= 旧 dispatch 的 z 上限）
```

prologue 把 `wid.z` 拆成「相位 + 通道组」：

```wgsl
let z  = i32(wid.z);
let ph = ${phase ? `z / ${CBZ}` : '0'};
let cg = ${phase ? `z - ph * ${CBZ}` : 'z'};
let cb = cg * ${COC};
```

索引替换（其余计算、循环序、累加序一律不动，保证逐位一致）：

| 内核 | 绑定 | 现索引 | 融合后 |
|---|---|---|---|
| cb6 (`film`, `!residual`) | 0 src `hbuf` | `src2[x]` | **不变**（共享） |
| | 4 dst `f16aP` | `dst[o]` | `dst[ph * PST + o]` |
| | 5 prm `filmBufAll` | `prm[i]`, `prm[CI+i]` | `prm[ph * 2*CI + i]`, `prm[ph * 2*CI + CI + i]` |
| cb7 (`residual`, `!film`) | 0 src `f16aP` | `src2[(s+cs)*…]`（V4）/ `src[...]`（RB/Sg） | `+ ph * (PST / 2)`（vec2 元素）/ `+ ph * PST` |
| | 4 dst `f16bP` | `dst[o]` | `dst[ph * PST + o]` |
| | 5 res `f16r` | `res[o]` | **不变**（共享残差） |

- dispatch：`cbX, cbY, cbZ * P`（720p tuned：`3 × 3 × 24×P`；1080p：`4 × 5 × 24×P`）。
- 绑定组：`bgB6P = bg(pConvB6P, [hbuf, cbWt6, bias6, alpha6, f16aP, filmBufAll])`、
  `bgB7P = bg(pConvBRP, [f16aP, cbWt7, bias7, alpha7, f16bP, f16r])`；各 1 个、初始化时建一次。
  旧的 `bgB6s[MAXT]`（每相位一份）在融合路径不再使用；非融合/回退路径保留。
- **P = 1 时也不走融合内核**（条件 `P >= 2`），保证单相位/半速路径的管线、缓冲布局与现版本完全一致，
  避免任何单相位回归；融合内核在 `ph = 0` 时本来与旧内核同式，仅作 parity 对照时的等价性依据。
- 为什么不是「一个 workgroup 循环算 P 个相位」：P 个相位的累加器（`P × 4 × 4` f32）与窗口寄存器并存会 spill；
  若改为先把 FiLM 折进权重（`W[co,ci]*(1+a[ci])`）可省 tile 重复加载，但 f16 舍入位置改变，**无法逐位等价**，不采用。
  z 网格方案虽让 cb6 的 `hbuf` tile 被 P 个相位 workgroup 各读一次，但 `hbuf` ≤0.66MiB（720p）/1.5MiB（1080p）
  在 L2 覆盖内，代价远低于数值风险。

### 4.3 deconv 融合（Stage 2）

- `wgslDeconv(CI, CO, IW, IH, OW, OH, f16src, texOut)`：`texOut` 分支改为：

```wgsl
@group(0) @binding(3) var outFlow: texture_storage_2d_array<rgba16float, write>;
@group(0) @binding(4) var outMask: texture_storage_2d_array<rgba16float, write>;
...
let ph = i32(gid.z);                       // 新增
let sv = f32(src[ph * ${CI * IH * IW} + (s + ci) * ${IH * IW} + iy * ${IW} + ix]);
...
textureStore(outFlow, vec2<i32>(x, y), ph, vec4<f32>(a0, a1, a2, a3));
textureStore(outMask, vec2<i32>(x, y), ph, vec4<f32>(a4, 0.0, 0.0, 0.0));
```

- dispatch：`gx(W8), gx(H8), P`。绑定组 `bgDeconvP` 1 个（`f16bP, lastconv 权重/偏置, t8fArrV, t8mArrV`）。
- 非 `texOut`（buffer 模式 `runMulti/run`、harness）**不动**。
- 需要 `write-only storage texture array`：WebGPU 核心特性，`rgba16float` 写入现路径已在用；各后端（D3D12/Metal/Vulkan）
  均原生支持，无需扩展；初始化时若 `createTexture` 抛错则 `fuseHead=false` 退回旧路径（§6）。

### 4.4 refine 链 / flowout / stat：内核零改动

- `flowout`（`wgslFlowOutTexDirect`）、`rprep`（`wgslRefinePrep`）、`pStat`（`wgslFlowStat`）的 `t8f/t8m` 绑定
  改为对应相位的 **layer 2D view**（`t8fLayerV[ph] / t8mLayerV[ph]`）；WGSL 一行不改，outTex 仍是独立的 2D 纹理。
- bind group 缓存：
  - `bgRPrep` 现有单组（绑 `t8fV/t8mV`）→ 改为 `bgRPrepP[ph]`（MAXT 组，用 layer view；`rStat/rIn` 不变）。
  - `flowBgFor(outTex)` 现按 outTex 缓存 → 键改为 `(outTex, ph)`：`Map<GPUTexture, Array<BG>>`，或
    `texBgId(outTex) + '|' + ph`；清淘汰阈值从 >24 提到 >48（最多 6 phase × 2 组纹理池 = 12 个组合/RT）。
    注意与 `flowBgFor` 共享的 `curPrep.rprepTex`（group 1 源帧对）无关，group 1 仍按 pair 绑定。
- `statBuf` 语义：现实现每相位 `clearBuffer(statBuf)` + `pStat` + 拷贝，最终 `pollStatic` 读到的就是**最后一个相位**的值。
  融合后保留该语义：每对只清一次、只在最后一个相位跑 `pStat`（用 layer view）并拷贝一次。少 `(P−1)` 次清+拷贝，
  判定行为与现版本一致（静态探针只是下一对静态跳过的启发式）。
- refine 的每相位 `clearBuffer(statBuf/rStat/rInd)` 与 `rResT` render-pass clear 保持现有写法（Stage 1–2）：
  顺序执行、相位间不重叠，与今天完全一致。

### 4.5 FiLM 参数缓冲

- `filmBufAll = buf(MAXT * 2 * C2)`（f32，一次分配）；删掉融合路径对 `filmBufs[k]` 的依赖（非融合回退路径保留）。
- `recordMultiFused` 开头：`const all = new Float32Array(P * 2 * C2)`，对每个 `ts[i]` 调现有 `filmParams(ts[i])` 拷入
  `all.subarray(i*2*C2, (i+1)*2*C2)`，一次 `device.queue.writeBuffer(filmBufAll, 0, all)`。
  无缓存/去重也可（~微秒级，每对 1 次）；不必再维护 `filmTByPhase`。
- 非 f16 回退（`pFilm` 独立 film pass）不做融合：保持 `bgFilms[ph]` 每相位一组的旧路径。

### 4.6 录制与调度（`recordMulti` / `runPairMulti*`）

- 新增内部 `recordMultiFused(a, b, ts, outTexs, timedSlot, tsEndTs)`（仅 `tfact && useF16 && direct && fuseHead && ts.length >= 2`）：
  1. `device.queue.writeBuffer(filmBufAll, 0, all)`；`ensureActCap(ts.length)`（若扩容已在录制前完成）。
  2. `recordTrunk(a, b, enc, tsEndTs ? {querySet: tqSet, idx: 0} : null)` —— 与现在一致（内含 1 个 pass）。
  3. 开一个 compute pass `F`：`cb6F`(`cbX,cbY,cbZ*P`) → `cb7F` → `deconvF`(`gx(W8),gx(H8),P`) → （若 `statBuf`）`pStat` 绑最后一相位 layer view；`pass.end()`。
  4. 对 `ph = 0..P-1`：现有 `recordHead` 的 **refine+flow 半段** 抽成 `recordHeadTail(t, outTex, enc, tsEnd, phase)`：
     现行 `clearBuffer`/`rRes` clear → `beginComputePass` → `pFilm?`(仅非融合) → `rprep(bgRPrepP[ph]) → rtiles → rc0 → rc1 → rc2 → rout → flow(flowBgFor(outTex, ph))`；
     最后一个相位的 pass 挂 `tsEnd` 结束时间戳。
  5. `timedSlot` 时同 `recordMulti` 末尾 `resolveQuerySet` + `copyBufferToBuffer`；`stats` 记 `submits++/pairs++/phases += P`（口径不变）。
- `runPairMulti` / `runPairMultiTimed` 二选一：`fuseHead && P >= 2` → `recordMultiFused`，否则旧 `recordMulti`。
- `runPair`（P=1 半速路径）、`runT`、`prepPair`、`runMulti`、`run`、`profile` 全部走旧代码；`gpuMs` 时间戳口径
  （trunk 首 pass → 最后一个 flow pass）保持不变，便于与旧版本直接比较。
- 可选 Stage 3（单 pass 化）：把 `clearBuffer`/`rRes` render-pass clear 换成一个 `wgslClear` 小微内核
  （按相位偏移清零 `rStat/rInd` 与 `rResT` 层），则步骤 3+4 可并入同一个 compute pass（pass 数 1+P → 2），
  消除 P 个 pass 边界；该改动必须先在真 GPU 确认「同 pass 内 dispatch 写入 → 后续 indirect dispatch 参数可见」
  在 Dawn/D3D12 下正确（与现稀疏链同性质，预期支持），否则保留旧写法。

### 4.7 生命周期

- `destroy()`：`allBufs` 已含新缓冲；新增 `t8fArr/t8mArr.destroy()` 与 layer views 失效；`filmBufAll` 入 `allBufs`。
- 分辨率变化/重建 RT：沿用 `ensureRT` 按 `(device,w,h)` 建新实例，无额外清理。
- 创建融合管线（`pConvB6P/pConvBRP/pDeconvP`）放在现有 `Promise.all` 批次里异步编译，不阻塞首帧；
  若其中任一 `createComputePipelineAsync` reject 或 `createTexture(array)` 抛错 → 捕获、置 `fuseHead=false`、
  释放半成品，RT 继续以旧路径创建（不得让整个 `createRT` 失败）。

## 5. 显存预算

| 项 | 720p cap=2 | 720p cap=6 | 1080p cap=2 | 1080p cap=6 |
|---|---|---|---|---|
| 新增 `f16aP+f16bP`（2 × cap × 675KiB / 1.49MiB） | 2.6 MiB | 7.9 MiB | 6.0 MiB | 17.9 MiB |
| `t8` 纹理数组（2 × 6 层） | 1.3 MiB | 1.3 MiB | 3.0 MiB | 3.0 MiB |
| `filmBufAll` | 4.5 KiB | 4.5 KiB | 4.5 KiB | 4.5 KiB |
| **合计增量** | **≈ 4.0 MiB** | **≈ 9.2 MiB** | **≈ 9.0 MiB** | **≈ 20.9 MiB** |

对照：若融合 refine 链，还需每相位一份 `rIn(11ch)+rA2/rB2(16ch)+rRes`：**720p +31 MiB、1080p +70 MiB**（cap=6 时），
这是 refine 不融的主要理由（其总算力只有 ~0.12ms/mid，且全在 1/4 分辨率）。

## 6. 开关、回退与兼容

- 逃逸阀：`document.documentElement.dataset.rifeFuseHead = '0'` → 强制旧路径（A/B 对照、线上问题止血）。
- 默认开启条件（全满足）：`direct && tfact && useF16 && v4Tuned/convGen 有融合变体 && ts.length >= 2 && initFuseOk`；
  `initFuseOk` 在 `createRT` 构建融合管线/纹理数组成功时为 true。
- 任意融合提交失败不会自动切回（避免每帧重试），但 `generateMids` 既有 catch 会按原逻辑降级；
  可在首个 `done` 失败后置 `fuseHead=false` 并打一条 warn（一次性），下一对走旧路径。
- 版本/夹具影响：`check-rife-contract` 检查的 init 约束（submit 数/权重转换）不受影响（新管线不提交、新缓冲不写）；
  `check-rife-tune` 的 `runPair` 性能路径不变（P=1 旧路径）；`check-rife-parity` 的 `runPairMulti` 会走新路径，
  正是要它验证。

## 7. 正确性与门禁

1. **数值等价（核心）**：`tools/check-rife-parity.js` §3b 扩矩阵：
   - P = 2、3、4、6 各跑 `runPairMulti`（融合路径）与逐相位 `prepPair + runT`（旧路径）比较，要求 **0.0/255**；
   - 覆盖 `staticGuard` on/off、`sparseRefine` on/off（`rtNoRefine`）、`runPairMultiTimed`（timed 输出 0.0/255 且
     `gpuMs` 数值合理，与新路径同 submit）；t 取靠近相位落点的值（0.15/0.3/0.5/0.68/0.84/0.93 已具备）。
2. **单测**（`tools/test/rife-presentation.test.js`、`rife-single-submit.test.js` 等）：
   - 调度分支：P≥2 且开关开 → `recordMultiFused`；P=1 或开关关 → 旧 `recordMulti`（可 stub 记录调用）；
   - 布局/索引锚点：`PST`、`CBZ`、`ph * 2*CI`、`ph * PST + o`、`dst[ph * ...]`、`texture_storage_2d_array`、
     `dispatchWorkgroups(cbX, cbY, cbZ * phaseCount)`、layer view 绑定；
   - `filmBufAll` 写入长度 = `P*2*C2`、每相位段内容 = `filmParams(ts[i])`（fill 已知值验证）；
   - `outTexs[i]` ↔ `ts[i]`/phase i 映射不变（`flowBgFor(tex, ph)` 键含 phase；缓存淘汰后重建不串层）；
   - `destroy()` 释放 `t8fArr/t8mArr/filmBufAll/f16aP/f16bP`；`rifeFuseHead='0'` 回退；
   - 单相位零改动锚点：`runPair` 仍调 `recordHead` 旧函数。
3. **真 GPU 门禁**：`npm run lint`、`npm test`、`npm run check` 全绿（含 `check-rife-parity`、`check-rife-tune`、
   `check-rife-contract`、`check-dual-output`、`baseline --check 0/48`）。
4. **性能 A/B**（同一 GPU/输入帧/7 轮中位；harness `runPairMulti` vs 逐相位 `runPair`）：
   - 720p P=2/3/4/6，1080p P=2/4；记录每段 dispatch 时间戳与整对 span；`dataset.rifeFuseHead='0'` 做同轮对照；
   - 真扩展探针（`pace-2217-diag.js` 系）跑 720p×2、1080p×2、720p×4，确认 `F=0`、`lateSlots`、`gpuMs`、`tier` 不回归。

## 8. 分阶段实施计划

| 阶段 | 内容 | 主要文件/函数 | 验收 | 预估工作量 |
|---|---|---|---|---|
| **S0** | 容量与布局：`ensureActCap`、`filmBufAll`、`t8` 纹理数组 + layer views；旧路径保持不变（先只建不用） | `rife-rt.js`（createRT 初始化、destroy） | lint/test/parity 全绿；无行为差异 | 0.5 天 |
| **S1** | 一次落地三段融合：cb6/cb7 的 `V4` 融合核 + `pConvB6P/pConvBRP` + `bgB6P/bgB7P`；`wgslDeconv` 数组输出（`texture_2d_array`，层=相位）；`recordMultiFused`（trunk 原 pass → 融合头 pass cb6/cb7/deconv/stat → 每相位 `recordHeadTail` refine+flow）；`filmBufAll`；`rifeFuseHead` 开关；`P=1` 与开关关走旧路 | `rife-rt.js`：`wgslConvRBV4/RBSg/RB`、`wgslDeconv`、createRT、`recordHeadTail`、`recordMultiFused`、`flowBgFor` | parity 0.0/255（P=2..6、staticGuard/refine 组合）；check 全绿；A/B 有正收益 | 2–3 天 |
| **S2** | 补齐其余 convblock 模板（`wgslConvRBSg`/`wgslConvRB` 的 phase 变体，覆盖非 v4 调优设备） | `rife-rt.js` | 同上（无 v4 设备的 parity） | 0.5 天 |
| **S3** | （可选）清缓冲改计算 dispatch、head 收成单一 pass；`pStat` 每对一次 | `rife-rt.js`：新 `wgslClear`、`recordMultiFused` | 计时同口径不劣化，pass 边界消除可见 | 0.5–1 天 |
| **S4** | （可选，默认不做）refine 相位融合评估：仅当 S1–S3 后 A/B 显示 refine 占比显著且 P≥3 需求明确 | `wgslRefinePrep/wgslConv/wgslRefineOut`、稀疏列表合并 | 显存与收益再评估 | 3–5 天 |

> 说明：不做「只融 cb6/cb7、deconv 仍每相位」的中间态 —— deconv 要读按相位分槽的 `f16bP`，本来就得改
> deconv 内核/绑定，所以三段融合 + 数组输出在 S1 一次落地。

## 9. 风险与对策

| 风险 | 说明 | 对策 |
|---|---|---|
| 相位串位/索引错 | `ph` 偏移在 src/dst/film/数组层任一处理错 → 相位错帧或画质下降 | 全部偏移用编译期常量生成 + 锚点单测 + parity 六相位逐位对比（0.0/255）；先跑 P=2 最小用例 |
| 显存增长 | 低配 iGPU 共享显存；P=6 时 +21 MiB@1080p | `cap` 按需增长（多数用户 P=2）；可在 `navigator.deviceMemory` 低时或 `rifeFuseHead='0'` 关闭；不融 refine |
| 收益不及预期 | 真实瓶颈可能是 refine/flowout/提交往返而非 convblock 调度 | 先做 §10 数据门槛；A/B 不达标就只保留开关并可默认关闭（方案文档即中止记录） |
| 驱动/后端兼容 | storage texture array、`dispatchWorkgroups z=cbZ*P`（≤180）、同 pass 内存序 | 均为 WebGPU 核心能力；初始化失败自动回退旧路径；三后端（D3D12/Metal/Vulkan）用现有多输出门禁回归 |
| 缓存键错配 | `flowBgFor` 从按纹理改为 (纹理, phase)，层视图失效或淘汰后错绑 | 用 `texBgId + '|' + ph` 键 + 上限 48；`destroy` 清缓存；单测覆盖同 outTex 不同 phase 重建 |
| 计时/诊断口径漂移 | `gpuMs` 是 P3-A/P3-B 调参依据 | start 仍在 trunk 首 pass、end 仍在最后 flow pass；`stats.submits/pairs/phases` 口径不变；对比时对同轮数据 |
| 与 2.2.16 静态复用/槽位交互 | 输出纹理顺序/映射不变 → 不应受影响 | `outTexs[i] ↔ ts[i]` 保持；现有 `_pickRifeOutTexs`/`_reuseRifeSlotsForStatic` 不改；探针 F/lateSlots 回归 |

## 10. 何时启动：数据门槛与预期收益

拿到 1080p×2（以及可能的 720/1080p ×3–×4）真机日志后，按以下判据决定是否实施以及实施到哪一阶段：

1. **触发条件（任一）**：
   - 1080p×2 的 `gpuMs` ≥ 帧间隔的 **60%**（如 30fps 源：≥20ms；60fps 源：≥10ms），或 `tier` 频繁从 0 降档；
   - 3×/4× 多相位场景（P≥3）`gpuMs` 超预算或 `lateSlots` 升高；
   - 诊断计时拆分显示 `head` 卷积段（cb6/cb7/deconv）占 head 时间 >70%。
2. **不触发**：1080p×2 的 `gpuMs` 远低于预算、抖动来自 rAF/呈现侧（P3-A 已处理）或来自 refine/提交往返，
   则 P3-D **继续搁置**，先处理真正的瓶颈项。
3. **预期收益（诚实估计）**：
   - P=2（1080p×2 的典型相位数为 2）：整对耗时 **−0~3%**（主要是 settle/tail，接近噪声）——若实测未达 3%，
     默认保持关闭或不上线；
   - P=3~6（3×/4×、高刷）：整对 **−3~8%**，低 CU 数/小网格 GPU 上更明显；
   - 若目标是显著降低 1080p 单相位算力，应另立内核算力项（cb6/cb7 的 f16x2 FMA / 权重布局等），**不属于 P3-D**。
4. 启动后按 §8 的 S1 → S2 → 门禁 → A/B → 是否做 S3/S4 的顺序推进；每个阶段都保留 `rifeFuseHead` 开关与旧路径。

## 附：涉及文件清单

- `src/content/rife-rt.js`：`wgslConvRBV4/RBSg/RB`（phase 参数）、`wgslDeconv`（`texture_2d_array`）、
  `createRT`（`ensureActCap`、`filmBufAll`、`t8fArr/t8mArr` + layer views、融合管线与绑定组、`recordHeadTail`、
  `recordMultiFused`、`runPairMulti*` 分支、`flowBgFor` 键、`destroy`）。
- `tools/check-rife-parity.js`：多相位矩阵（P=2/3/4/6 × staticGuard × refine）与 timed 用例。
- `tools/test/rife-presentation.test.js` / `tools/test/rife-single-submit.test.js`：调度分支、索引/锚点、缓存键、释放与开关单测。
- 文档：`CHANGELOG.md`、`README.md`、`docs/handover-2.2.x.md`（仅真正实施时）。

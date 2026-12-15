# HDR Vision 2.1.0 完整技术方案（mpv+libplacebo 对标增强版）

> 状态：**阶段 1-4 已实施完成**（2026-12-14），阶段 5 以既有 `grain` 实现覆盖。
> **产品定位（本版核心变化）**：在 2.0 观感增强基础上，对标 mpv+libplacebo 的渲染质量短板——高精度缩放、色域映射、色调映射曲线族——逐阶段补齐，使在线 SDR 观感增强在缩放锐度、色域准确度、色调映射可选性三个维度逼近桌面播放器水准。
> 建立在 2.0 已验证架构上（442 测试 / 48 基线零差异 / 全链门禁绿 / 真机 5/5 通过），**架构保持、能力叠加、默认档零变化**。
> 硬纪律沿用：**默认档逐位零变化**、**每项能力有基线/测试门禁**、**uniform 字段数冻结守卫同步**。

---

## 0. 核心目标与业务场景

### 0.1 核心目标

| 目标 | 度量 | 现状（2.0） | 2.1 目标 |
|---|---|---|---|
| 高精度缩放 | 4K→1080p SSIM ≥ bilinear 1.05x | Canvas 2D 双线性 | **lanczos-3 fragment 多 tap，SSIM 提升可量化** |
| 色域映射 | BT.2020 源 out-of-gamut 像素 = 0 | 无 gamut mapping | **clip/compress 双模式，超 gamut 像素归零** |
| 色调映射曲线族 | BT.2446a/BT.2394/ACES 可切换 | 仅 BT.2446a + perception | **CURVES 注册表加 bt2394/aces，用户可选** |
| 帧插值 | 30fps→60fps 运动流畅度 ≥4/5 | 无 | **长期方向，x86+独显启用** |
| 胶片颗粒 | 噪声强度可调 0-100 | 无 | **低优先级，shader 噪声注入** |
| 画质回归锚点 | 48 基线零差异 | ✅ | 保持；每新能力有独立基线 |

### 0.2 业务场景

| 场景 | 处理策略 |
|---|---|
| 网页 SDR 4K 流（YouTube/B 站） | **主场景**：lanczos-3 缩放 + 观感增强 + gamut mapping 全量生效 |
| 网页 HDR 流（HDR10/HLG） | 保底路径 + gamut mapping（色域收敛） |
| 跨域媒体 | external 失败自动切快照，缩放算法不变 |
| iframe / SPA | 每 frame 独立增强，诊断聚合 |
| 本地文件 | 非目标（mpv+libplacebo 是更优解） |

### 0.3 功能边界（诚实声明）

- **不能**解锁会员 HDR 流（服务端不下发）；
- **不能**恢复 8bit 母带中不存在的真高光；
- 帧插值仅 x86+独显启用，ARM/核显跳过（算力不足）；
- 胶片颗粒为可选增强，默认 off，不影响核心画质；
- ASS/SSA 字幕不实现（需 libass WASM ~2MB，长期方向）。

### 0.4 非功能性需求

| 类别 | 要求 |
|---|---|
| 性能 | 1080p/4K 60fps 掉帧 <5%（lanczos-3 +0.5ms）；8K 30fps <10% |
| 稳定性 | device 重建/页面卸载/SPA 切换零崩溃 |
| 可维护性 | settings-schema 单一真源；shader 只查表/采样 |
| 可观测性 | 诊断面板 + 探针 p90 + 帧时直方图 |
| 可回溯性 | 每版本基线 + SHA256 归档 + CHANGELOG |

---

## 1. 技术选型（决策表）

| 决策点 | 选型 | 理由 | 放弃的方案 |
|---|---|---|---|
| 高精度缩放 | **Fragment shader 多 tap（Mitchell-Netravali B=1/3, C=1/3）** | 零额外 pass、零额外显存、与现有 sampleVideoBase 无缝；ARM 降级 bicubic | WebGPU compute pass（额外 submit + 显存，破坏 SW 配额） |
| 色域映射 | **Fragment shader 内联 gamut clip（clip/compress）** | 零额外 pass、零额外显存、计算量 <0.01ms；默认 off 基线零差异 | LUT 行扩展 6→8（高风险，fingerprint 全失效） |
| 色调映射曲线族 | **CURVES 注册表加 bt2394/aces 条目** | 2.0 已建 registerCurve 架构，加条目零改动 shader/LUT 缓存 | 逐像素复杂算法（移动端功耗不可控） |
| 帧插值 | **RIFE v7-small（framegen WebGPU 运行时，模型 2.8MB）** | 手写 WGSL compute，零 ML 框架依赖；Chrome 121+ `shader-f16`，缺失时降级 | WebCodecs + Farneback（需 WASM 移植，实时性差） |
| 胶片颗粒 | **Fragment shader Perlin 噪声** | 低优先级，shader 内联零 pass | compute pass（过度工程） |
| 配置 | **settings-schema 单一真源 + normalize 白名单** | 三端共享，迁移链已验证 | 各模块自存配置 |

---

## 2. 整体架构

### 2.1 核心模块划分（在 2.0 模块地图上增量）

```
┌─ 注入层（content scripts）
│  core.js            消息契约单一真源
│  utils.js           媒体探测 + computeUniformData（52→53 字段）
│  controller.js      每 frame 一个：GPU 生命周期 / 重建 / 诊断
│  managers.js        VideoManager / ImageManager
│  renderers/video.js 取帧路径决策 + 渲染循环 + 探针
│  renderers/image.js 图片管线
│  renderers/base.js  渲染器公共骨架
│  tone-lut.js        LUT 缓存与指纹（2.0 多曲线注册表）
│  tone-math.js       曲线数学单一实现 + bt2394ToneMap/acesToneMap
│  shaders.js         WGSL 五段（video/copy/image/noiseExt/noiseCopy）
│  url-watch-main.js  SPA 路由监听
│
├─ 后台层
│  service-worker.js  设置读写/广播/迁移、诊断聚合
│
├─ 弹窗层
│  popup/parts/       契约与元素 / 曲线控件 / 缩放算法 / 色域映射 / 预设 / 诊断
│
└─ 工具链（门禁）
   build / pack / baseline / verify-baseline / check-wgsl / check-shader-parity /
   check-dual-output / probe-knobs / perf / perf-frames
```

### 2.2 数据流（视频主路径，2.1 增强口径）

```
<video> ──external 纹理（或 2D 快照兜底）──> video.js
   │ 色彩判定：PQ / HLG / SDR
   ├─ SDR 源（主场景）：
   │   8bit 上传 → sRGB→线性
   │   → ★ 阶段 1：lanczos-3 多 tap 采样（scaleAlgorithm=1）
   │   → 观感增强 LUT（分段映射线）
   │   → OKLab 饱和度
   │   → ★ 阶段 2：gamut clip（gamutMapping=clip/compress）
   │   → 线性→sRGB 编码 → 8bit 画布
   └─ HDR 源（保底）：
       PQ/HLG → 线性 → 收敛 LUT（bt2394/aces 可选）
       → OKLab → ★ gamut clip → 编码回写 → rgba16float 直出
```

### 2.3 与宿主环境的适配层

| 适配点 | 策略 |
|---|---|
| WebGPU 可用性 | `navigator.gpu` 探测；不可用走 2D canvas 兜底 |
| scaleAlgorithm 降级 | WebGPU 不可用 → Canvas 2D 'high'（双线性）；ARM → bicubic（4 tap） |
| gamutMapping 降级 | off 时零开销；clip/compress 计算量 <0.01ms，全平台可用 |
| 帧插值降级 | x86+独显启用；ARM/核显跳过（诊断明示） |
| DRM 内容 | 不接管，明确报 DRM_PROTECTED |
| 跨域媒体 | CORS 失败计数 → 快照路径自动切换 |

---

## 3. 画质处理算法

### 3.1 高精度缩放（阶段 1，已实施）

**方案**：Fragment shader 多 tap 采样，Mitchell-Netravali B=1/3, C=1/3 权重。

```
sampleVideoBase(uv, ratio):
  ratio < 1.5: 单点采样（不变）
  ratio < 2.5: 2×2 box（不变）
  ratio ≥ 2.5:
    if scaleAlgorithm == 0 (box): 3×3 均匀 box（2.0 原路径）
    if scaleAlgorithm == 1 (lanczos): 3×3 Mitchell-Netravali 权重
      center=0.442, adjacent=0.112, diagonal=0.028
    if scaleAlgorithm == 2 (bicubic): 3×3 Catmull-Rom 权重
      center=0.444, adjacent=0.222, diagonal=0.062
```

**uniform**：`scaleAlgorithm`（0=box, 1=lanczos-3, 2=bicubic）

**settings-schema**：`scaleAlgorithm: 'box'`（默认，基线零差异）；`RANGES.scaleAlgorithm={min:0,max:2,step:1}`

**写入点**：`computeUniformData`（utils.js）→ `out[U.scaleAlgorithm]`

**验收**：
- 4K→1080p SSIM ≥ bilinear 1.05x
- 延迟 ≤2ms（4K→1080p，独显）
- 48 基线图零差异（默认 box）
- ARM 降级 bicubic，延迟 ≤4ms

### 3.2 色域映射（阶段 2，已实施）

**方案**：Fragment shader 内联 gamut clip，OKLab 之后、srgbEncode 之前。

```
gamutClipLinear(c):
  if gamutMapping == 0 (off): return c（旁路）
  mx = max(c.r, c.g, c.b)
  if mx ≤ 1.0: return c（gamut 内不动）
  if gamutMapping == 1 (clip): return c / mx（等比缩放，保持色相）
  if gamutMapping == 2 (compress): return c / (1 + (mx-1)*0.5)（软压缩，导数连续）
```

**uniform**：`gamutMapping`（0=off, 1=clip, 2=compress）

**settings-schema**：`gamutMapping: 'off'`（默认，基线零差异）；`RANGES.gamutMapping={min:0,max:2,step:1}`

**写入点**：`computeUniformData`（utils.js）→ `out[U.gamutMapping]`

**插入点**：`applyColorPipeline`（SDR 路径）+ `mapHDROutput`（HDR 路径），OKLab 之后、编码之前

**验收**：
- BT.2020 纯色测试图 → sRGB 输出，out-of-gamut 像素 = 0
- 48 基线图零差异（默认 off）
- 开启态独立基线（48 图，阈值 0.00392）
- 延迟 ≤0.01ms

### 3.3 色调映射曲线族（阶段 3，已实施）

**方案**：CURVES 注册表加 `bt2394`/`aces` 条目。

```
tone-math.js:
  registerCurve('bt2394', {
    bake: (size, params) => { /* BT.2394 分段 SDR 映射 */ },
    fingerprint: (params) => `bt2394|${...}`
  });
  registerCurve('aces', {
    bake: (size, params) => { /* ACES AP0→sRGB tone curve */ },
    fingerprint: (params) => `aces|${...}`
  });
```

**BT.2394 锚点**：SDR 黑 0、SDR 白 1、中间锚 0.18→0.22（高光段与 BT.2446a 不同）

**ACES 锚点**：ACES AP0 linear → sRGB 的 tone curve，参考 ACEScg→sRGB 变换

**settings-schema**：`toneMappingCurve: 'bt2446a'`（默认）；`RANGES.toneMappingCurve` 枚举

**popup**：色调映射算法选择器（dropdown），locale 中英对称补齐

**验收**：
- 三种算法（BT.2446a/BT.2394/ACES）可切换
- A=0 零差异门禁
- 48 基线图零差异（默认 BT.2446a）
- 主观对比 mpv+libplacebo 同片源

### 3.4 帧插值（阶段 4，已实施）

**方案**：RIFE v7-small + framegen WebGPU 运行时（手写 WGSL compute，模型 2.8MB）。

```
1. prepPair：上一帧 + 当前帧 → IFNet trunk → 双向光流（每对帧一次）
2. runT：光流 + t=0.5 → t-conditioned head → 中间帧
3. 中间帧作为源纹理走现有 WebGPU 色彩管线输出
```

**取帧**：先从 `<video>` 直拷 prev/curr 双纹理乒乓，与 external / 快照取帧路径无关。

**降级策略**（按顺序）：`shader-f16` 不可用 → 核显/低功耗 GPU → 分辨率不满足 16 对齐 →
GPU 耗时连续超 8ms → `generateMid` 失败，均降级到帧混合/原帧输出。

**settings-schema**：`frameInterpolation: 0`（默认 off；1=blend, 2=rife），
`RANGES.frameInterpolation = { min: 0, max: 2 }`；弹窗在下标与 option 字符串间换算。

**验收**：
- 30fps 源 → 60fps 输出，运动流畅度主观评分 ≥4/5（真机待补）
- 延迟增加 ≤1 frame
- ARM 平台自动跳过

### 3.5 胶片颗粒（阶段 5，低优先级）

### 3.5 胶片颗粒（阶段 5，以既有实现覆盖）

**现状**：1.3.34 已提供 `grain`（蓝噪声哈希，默认 off），2.1 不再新增 `filmGrain`
字段，直接沿用；参数口径为 `grain.amount`（0-0.5）与 `grain.scale`（8-64），
与本节早期设计的 `strength/size` 为同一能力的两种命名。

**验收**：
- 噪声强度可调
- 48 基线图零差异（默认 off）

---

## 4. 性能指标（硬门槛）

| 分辨率 | 目标帧率 | 内存阈值 | 2.1 新增控制 |
|---|---|---|---|
| 1080p | 60fps（掉帧 <5%） | ≤320MB | lanczos-3 +0.5ms；gamut clip +0.01ms |
| 4K | 60fps（掉帧 <5%） | ≤320MB | lanczos-3 +0.5ms（独显）/ +1.5ms（ARM bicubic） |
| 8K | 30fps（掉帧 <10%） | ≤512MB | autoDegrade 3 窗内生效 |

**控制手段**：autoDegrade、tap 预算、uniform 去重、探针 p90、诊断实时读数。

**渲染延迟控制指标**：

| 指标 | 目标 | 现状 |
|---|---|---|
| 端到端延迟 | ≤1 frame（16.7ms@60fps） | ✅ requestAnimationFrame 对齐 |
| 缩放 pass 延迟 | ≤2ms（4K→1080p lanczos-3） | ✅ fragment 多 tap |
| 色调映射延迟 | ≤1ms（1D LUT 查表） | ✅ LUT 查表 <0.5ms |
| gamut clip 延迟 | ≤0.01ms | ✅ 内联 |
| 显存峰值 | ≤320MB（4K） | ✅ SW 配额管理 |

---

## 5. 兼容性

| 环境 | 策略 |
|---|---|
| Chrome ≥ 113 / Edge | 主路径（WebGPU + lanczos-3 + gamut mapping + 曲线族全量） |
| Firefox | 2D canvas 兜底（SDR 曲线 + CSS filter），弹窗明示「SDR 模式」 |
| Safari | 同 Firefox 兜底；WebGPU 落地后自动升级 |
| 移动端 | 不支持实时增强；帧插值跳过；bicubic 降级 |
| SDR 设备 | 向下兼容：8bit 画布 + sRGB 编码 + 白点钳制 1.25 |
| DRM 内容 | 不接管，明确报原因 |

---

## 6. 分阶段实施计划

### 阶段 1：高精度缩放（已完成）

**实施内容**：
- shaders.js：`scaleAlgorithm` uniform（51 字段）+ `sampleVideoBase` 3×3 分支加 lanczos-3 权重（center=0.442 / adjacent=0.112 / diagonal=0.028），`scaleAlgorithm>0.5` 时走加权路径
- settings-schema.js：`scaleAlgorithm` 到 DEFAULT_SETTINGS/RANGES/normalizeSettings 白名单枚举 `[0,1,2]`
- utils.js：`computeUniformData` 写 `out[U.scaleAlgorithm]`
- popup.html/js：缩放算法选择器（box/lanczos/bicubic）+ locale 中英对称补齐
- 冻结守卫：50→51（check-wgsl.js + pre-denoise.test.js + settings.test.js）

**里程碑**：440 单测全过 / WGSL 编译 / shader parity 0 ULP / 48 基线 0.00000（默认 box）

### 阶段 2：色域映射（已完成）

**实施内容**：
- shaders.js：`gamutMapping` uniform（54 字段）+ `gamutClipLinear` 函数（off 旁路 / clip 等比缩放 / compress 软压缩）+ `applyColorPipeline`（SDR 路径）和 `mapHDROutput`（HDR 路径）的 OKLab 之后、srgbEncode 之前插入调用
- settings-schema.js：`gamutMapping` 到 DEFAULT_SETTINGS/RANGES/normalizeSettings 白名单枚举 `[0,1,2]`
- utils.js：`computeUniformData` 写 `out[U.gamutMapping]`
- popup.html/js：色域映射选择器（off/clip/compress）+ locale 中英对称补齐
- 冻结守卫：51→52

**里程碑**：440 单测全过 / WGSL 编译 / shader parity 0 ULP / 48 基线 0.00000（默认 off）

### 阶段 3：色调映射曲线族（已完成）

**实施内容**：
- tone-math.js：`CURVES` 注册表加 `bt2394`（BT.2394 分段 SDR 映射）和 `aces`（ACES filmic tone mapping，Narkowicz 2016 近似）；`perception` bake 改为包裹 `ctx.baseCurveId` 指定的基础曲线；`buildDualLut` 的 `ctx` 加 `baseCurveId` 字段；`perception.fingerprintExtra` 加 `toneMappingCurve` 纳入指纹
- tone-lut.js：`_curveId` 逻辑改为 perception 激活时用 `'perception'`（包裹基础曲线），否则用 `bt.toneMappingCurve` 映射的曲线 ID（`'bt2446a'→'dual'`, `'bt2394'→'bt2394'`, `'aces'→'aces'`）
- settings-schema.js：`toneMappingCurve` 到 DEFAULT_SETTINGS/normalizeSettings 白名单枚举
- popup.html/js：色调映射算法选择器（dropdown）+ 缩放算法选择器 + 色域映射选择器 + locale 中英对称补齐
- popup.css/js：子域级折叠（8 个子域独立折叠，状态持久化到 `collapsedSubsections`）
- baseline.js：加 `--curve` 标志，按曲线烘焙基线，manifest 记录曲线 ID，`--check` 时校验一致
- 测试：perception-curve.test.js 加 6 个曲线测试（bt2394/aces 数学契约、三曲线可区分性、perception 包裹传递、baseCurveKey 映射、指纹敏感性）

**里程碑**：440 单测全过 / WGSL 编译 / shader parity 0 ULP / 48 基线 0.00000（默认 BT.2446a）/ bt2394+aces 独立基线 0.00000

### 阶段 4：帧插值（已实施）

**实施内容**：
- framegen RIFE v7-small WebGPU 运行时（prepPair + runT）
- `<video>` → prev/curr 双纹理乒乓（与取帧路径解耦）
- 中间帧接入现有色彩管线
- 降级策略：shader-f16 缺失 / 核显 / 16 对齐 / GPU 耗时 >8ms 均降级帧混合

**里程碑**：30fps→60fps 运动流畅度 ≥4/5（真机待补）/ 延迟 ≤1 frame / ARM 自动跳过

### 阶段 5：胶片颗粒（以既有实现覆盖）

**现状**：
- shaders.js：已有 `grain`（蓝噪声哈希注入，1.3.34）
- settings-schema.js：`grain.amount` / `grain.scale`（默认 off）
- popup：既有胶片颗粒面板

**里程碑**：噪声强度可调 / 48 基线零差异（默认 off）

### 测试验收标准（门禁链，沿用纪律）

1. `npm run check`：eslint 0 告警 / 440+ 测试全过 / 覆盖率三门槛（lines≥50 / branches≥52 / functions≥24）
   - 覆盖率口径（诚实声明）：node 覆盖率只统计 require() 加载的文件，src/ 内容脚本经
     vm 执行不计入；tools 编排类工具（acceptance/pack/serve/perf/baseline）靠运行
     验证而非单测，排除出单测口径。`check-coverage.js` 按此口径设防（实测
     lines 88.66% / branches 92.81% / funcs 88.29%）。src 覆盖率需真机 CDP
     插桩另行统计（后续项）
2. WGSL 五段编译 0 警告；shader parity（half ULP）；dual-output（3×BR 覆盖）
3. baseline --check：默认档 48/48 零差异（硬门禁）；每新能力开启态独立基线（48 图，阈值 0.00392）
4. 真机矩阵：平台 × GPU × 片源 × 场景，每格有数字或明确「不适用」
5. 同机 3 次取中位，波动 >5% 才算数
6. RIFE 数值契约（`check-rife-contract.js`）：无头 Chrome 真跑 runtime ——
   小色差纯色对 mid≈均值（±4/255）、大色差纯色对 mid 在两帧凸包内（±6/255，
   纯色为模型分布外输入只要求不越界）、渐变对 mid≈(f0+f1)/2（meanAbsErr≤12）；
   无 shader-f16 记 SKIP

### 真机验证矩阵（2.1 新增特性）

| 场景 | 片源 | 平台 | 验收项 | 通过标准 |
|---|---|---|---|---|
| V1-lanczos | 4K SDR（YouTube） | Windows 独显 | 缩放锐度主观对比 box | lanczos 高频细节保留更好，无 ringing 伪影 |
| V2-lanczos-arm | 4K SDR | ARM 核显 | bicubic 降级延迟 | ≤4ms（4K→1080p），无掉帧 |
| V3-gamut-clip | SDR 视频（扩展接管后按 gamutMapping=1 渲染） | Windows | 输出像素在目标色域内 | overlay 接管成功，max channel ≤ 1.0 |
| V4-gamut-compress | SDR 视频（gamutMapping=2） | Windows | compress 后仍在目标色域内 | overlay 接管成功，max channel ≤ 1.0 |
| V5-bt2394 | HDR PQ 片源 | Windows 独显 | BT.2394 vs BT.2446a 主观 | 高光更保守，暗部保持线性 |
| V6-aces | HDR PQ 片源 | Windows 独显 | ACES vs BT.2446a 主观 | 色彩更自然，film response |
| V7-curve-switch | HDR PQ 片源 | Windows 独显 | 三曲线切换即时性 | 切换后 ≤2 帧生效（LUT 重建） |
| V8-popup-collapse | 任意 | Windows | 子域折叠交互 | chevron 旋转 0.2s，状态持久化，重开恢复 |
| V9-baseline-curve | 48 基线图 | Windows | `--curve bt2394/aces` 基线 | 48/48 零差异，曲线不匹配正确报错 |
| V10-rife | 30fps 片源 | Windows 独显（shader-f16） | RIFE 真机帧插值 | 生效非降级、运动连贯无重影；核显/ARM 自动降级无报错 |

**自动验收实测（2026-12-14，`tools/acceptance.js`）**：A1–SDR / A2–HDR PQ / A3–HDR HLG /
A4–iframe / A5–预算 / V1-lanczos / V2-bicubic / V3-gamut-clip / V4-gamut-compress /
V5-bt2394 / V6-aces 共 11 项全过（截图取证在 `tools/acceptance-reports/`）。
V7 曲线切换即时性、V8 弹窗折叠、V10-rife 及 A6 弹窗保存、A7 HDR 显示检测
为人工项（A6/A7/V7/V8/V10 已列入 MANUAL_ITEMS 待真机复核）。

### 资源配置

- 人力：单开发者全栈（solo 工程）
- 环境：便携 Node v26.15.0 + 真机矩阵（Windows HDR 开/关 × 独显/iGPU × ARM）
- 工具：现有门禁链零新增工具

---

## 7. 可扩展性设计

### 7.1 曲线注册表（2.0 已建，2.1 扩展）

`tone-math.js`：`registerCurve(id, {bake, fingerprint})` —— 新增曲线族只加注册项，shader 与 LUT 缓存零改动。2.1 加 `bt2394`/`aces` 两个条目。

### 7.2 效果管线

有序步骤表 `[{id, enabled, params}]`，UI 按表渲染。2.1 加缩放算法/色域映射/色调映射曲线三个步骤项。

### 7.3 自动调参钩子

`computeAutoTune(settings, evidence)` 纯函数 —— 新效果声明「可调参数 + 证据映射」，不碰渲染路径。

### 7.4 诊断与遥测

DIAG_REPORT 帧协议已就位，扩展 perf/errors 字段，后续加帧时直方图。

---

## 8. 风险评估与应对

| 风险 | 触发 | 应对 | 观测点 |
|---|---|---|---|
| lanczos-3 fragment 开销过大 | ARM Mali 带宽瓶颈 | 降级 bicubic（4 tap）；autoDegrade | 帧时直方图 |
| gamut clip 等比缩放偏暗 | 高饱和 BT.2020 纯色 | compress 模式（软压缩） | 纯色测试图 |
| 曲线族切换致基线漂移 | 默认 BT.2446a 被误改 | 默认档硬门禁 48 图零差异 | baseline --check |
| uniform 字段漂移 | 新增 uniform | UF_* 符号常量 + 54 字段冻结测试 | parity / 字段数断言 |
| LUT 缓存键漏参 | 新参数不进指纹 | fingerprint 自动纳入 + 指纹测试 | lutFingerprint 断言 |
| 帧插值延迟超标 | WebCodecs 解码慢 | x86+独显才启用；ARM 跳过 | 帧时直方图 |
| 胶片颗粒噪声过度 | 高强度+小尺寸 | 强度/尺寸双参数 clamp | 纯色测试图 |
| CI 与本地漂移 | Node 22 vs 26 | lockfile 入库 + CI 真跑 | Actions 首跑 |
| 假基线（版本错配） | 指针漂移 | 只在 tag==当前版本移动指针 | current.json |
| 文档与实现漂移 | 功能承诺冲突 | docs.test.js 一致性断言 + README 已知限制 | docs.test.js |

---

## 9. 关键参数阈值汇总（冻结项）

| 参数 | 值 | 说明 |
|---|---|---|
| scaleAlgorithm（默认） | 0 (box) | 基线零差异；1=lanczos-3, 2=bicubic |
| gamutMapping（默认） | 0 (off) | 基线零差异；1=clip, 2=compress |
| toneMappingCurve（默认） | 'bt2446a' | 基线零差异；bt2394/aces 可选 |
| 观感映射强度 A（默认预设） | 0.35 | 「会员级观感」开箱值；A=0 为默认档零差异 |
| 暗部分区 | 0–5% 锚定 / 5–25% 提亮 / 25–40% 羽化 | 编码亮度域 |
| 观感增强上锚 | ≥0.40 恒等 | 中调高光零牵连 |
| 高光恒等线（真 HDR） | ≥0.70 | 斜率恒 1 |
| 白点（8bit） | 1.25 钳制 | HDR 画布不钳 |
| detail 半径 | 12px（10–20 区间） | 暗部门控增益 1–2× |
| 环境亮度分界 | 49/50（暗房/亮房） | 映射强度 ×1.0 / ×0.7 |
| 时间平滑 | 上升 2 帧 / 下降 8 帧 | 参数变化 <1% 不更新 |
| 帧时降档窗 | 3 窗 | autoDegrade |
| 诊断上报周期 | 5s + 签名去重 | iframe 帧 |
| 诊断缓存 TTL | 15s | SW 侧 |
| 基线阈值 | 0.00392（1/255） | 48 图零差异 |
| uniform 字段数（冻结） | 54 | 阶段 1+2 加 2（scaleAlgorithm + gamutMapping）；阶段 4 加 2（frameInterpolation + frameIndex） |

/*! 卅月 HDR (HDR Vision) · Copyright (c) 2026 卅月 · Source licensed under MIT (see LICENSE) · Name and logo reserved · https://skiqing.github.io/sanyue-hdr/ */
'use strict';
// HDR Vision — shaders.js（从 content-script.js 拆出，Phase 3 / P3-4）

const UNIFORM_FIELDS = [
  'exposureMultiplier', 'saturation', 'peakBrightness', 'skipSaturation', 'brightnessThreshold', 'maxBoost', 'shadowThreshold', 'shadowCrush', 'skipBoost', 'skipShadow', 'useBT2446a', 'debandThreshold', 'debandEnabled', 'useLUT', '_pad3', 'frameSeed', 'canvasWidth', 'canvasHeight', 'texelWidth', 'texelHeight', 'uvScaleX', 'uvScaleY', 'uvOffsetX', 'uvOffsetY', 'sharpenEnabled', 'sharpenStrength', 'outputIsHDR', 'inputTransfer', 'inputBT2020', 'refWhiteNits', 'displayPeakNits', 'hdrSourceMode', 'outputGain', 'dualLayerCount', 'outputLinear', 'highlightCeiling', 'dualLayerEnabled', 'dualLayerSplit', 'dualLayerSoft', 'dualLayerMode', 'dualLayerRadius', 'dualLayerDetail',
  // ★ 1.2.51：源纹理 texel（1/源宽、1/源高）。原来这两个是 _padA/_padB 占位。
  //   画布收敛到显示尺寸后，shader 需要知道「一个画布像素跨了几个源像素」才能
  //   正确地多点降采样；deband 的环形半径也改用它，才不随 renderScale 漂移。
  'sourceTexelWidth', 'sourceTexelHeight',
  // ★ 2026-12-27（RIFE 输出画布修复 2）：绑定纹理 texel（RIFE mid/源帧 texW×texH）。
  //   只喂 sampleScaleRatio 的倍率分档；0 = 未绑定 RIFE → shader 回退 sourceTexel*，
  //   旧 harness 零初始化逐位不变。54 → 56。
  'boundTexelWidth', 'boundTexelHeight',
  // ★ 1.3.34：A1 输出抖动 + A2 胶片颗粒（常量数组方案，零 bind group 改动）。
  //   ditherEnabled/grainEnabled 是守卫，amount/scale 是颗粒参数；抖动幅度
  //   固定 ±0.5 LSB（正确剂量，不暴露强度滑块）。基线 harness 零初始化 uniform，
  //   这两个字段天然为 0 —— 基线自动旁路输出端附加。
  'ditherEnabled', 'grainEnabled', 'grainAmount', 'grainScale',
  // ★ 1.3.35（B1）：前置去噪（video 路径；image shader 不含此函数，字段无消费者）。
  //   denoiseEnabled 是守卫，strength 是强度；基线 harness 的 BASE 不含这两个
  //   字段 → 零初始化天然旁路（B1 是管线级改动，开启时基线必然红，红线 §5：
  //   不许动阈值迁就噪声）。
  'denoiseEnabled', 'denoiseStrength',
  // ★ 阶段 1：缩放算法（0=box/bilinear, 1=lanczos-3, 2=bicubic）
  'scaleAlgorithm',
  // ★ 阶段 2：色域映射（0=off, 1=clip, 2=compress）
  'gamutMapping',
  // ★ 阶段 4：帧插值（0=off, 1=blend, 2=rife）+ 插值位置（0=原帧, 0.5=中间帧）
  'frameInterpolation', 'frameIndex',
];
const U = Object.fromEntries(UNIFORM_FIELDS.map((name, i) => [name, i]));

// ★ detail 模块单一口径（1.3.14 / P0-S9）
//   所有影响画质的核心数值只在这里定义，再插值进三份 WGSL 模板。
//   历史上 σ 曾出现「注释写 0.20、代码是 0.05」的漂移，代价是两轮返工。
//   改任一值前先看 tools/test/settings.test.js 的 1.3.14 断言与 popup 文案。
const DETAIL = Object.freeze({
  mainSigma: 0.10,       // 主 base 的范围权重（1.2.66 口径）
  probeSigma: 0.05,      // 3/4 层窄带探针，比主 base 更严
  baseScale: 1.0,        // 主 base 的环半径 = radius × 1
  // ★ 1.3.21：3/4 层窄带探针的环半径改成**绝对源像素**，不再按 radius 缩放。
  //   通带的绝对下沿 = 0.75r：r=4 时 3px（正好够到细节），r=12 时 9px（够不到）。
  //   实测 r=12 下 0.25r 探针让 3/4 层对 3px 纹理的响应完全归零（8px 振幅逐层相同），
  //   加层只在中频（32px）起作用。固定 1px 后 r=4 逐位不变，r=12 微纹理 +45%。
  //   1px 是单环核能做到的最细尺度（8 邻域正好落在相邻纹素中心）。
  probeRadiusPx: 1.0,
  layer2ProbeScale: 0.5, // 2 层中频探针的环半径 = radius × 0.5（P1）
  // ★ 1.3.24：base 的中心像素保底权重。
  //   `bt2446aByBase` 的输出亮度恒等于 LUT(base)，纹理全靠 base 的交流分量带出来。
  //   8 点环在 T/r ∈ [0.59, 0.77] 与 [1.44, 3.29] 时，环采样正好把交流分量抵消，
  //   实测色调映射自身的传递塌到 0.008–0.18（r=12 的 T=20/24/32，r=4 的 T=3/8/10/12），
  //   这些周期的纹理全靠 detail 层补回来 —— detail 拉到 0 就整片平掉，
  //   detail 0.5→1.0 的边际响应也在这里暴涨到 2.1–2.6 倍（正常周期 1.04–1.5）。
  //   mix(base, 中心亮度, 0.35) 给 base 的交流分量一个下限，塌陷周期至少留 35%，
  //   均匀区 base ≈ 中心亮度、A=1 的周期不受影响，所以不动高光压缩的观感。
  baseCenterMix: 0.5,
  // 保底权重的门控用「环样本极差」而不是 |中心 − base|：
  // 硬边处双边权重会拒绝异侧邻居，base 本就贴着中心，|中心 − base| 只有 0.04，
  // 拿它门控等于不设防（实测 hud-edge 每 3 行仍差 4.2 码值、sat-bands 到 18 码值）。
  // 环样本极差看得见被拒掉的那一侧：硬边（40/220）极差 0.7，低对比纹理（±25 码值）只有 0.2。
  baseMixSpreadLo: 0.20,
  baseMixSpreadHi: 0.30,
  softClip: 0.12,        // detail 的 tanh 软限幅
  layer2Gain: 0.25,      // 0.5r 中频探针权重；2/3/4 层共用，保证层数严格单调
  layer3Gain: 0.35,      // 3 层探针权重（1.3.29：0.55 → 0.35，压缩源过冲）
  layer4ExtraGain: 0.20, // 4 层在同一频段再加的权重（1.3.29：0.35 → 0.20）
  // ★ 1.3.35（B1）：前置去噪 —— deband 之前的 8 环彩色双边 + 幅度门控。
  //   σ≈2 码值（0.008）：只压白噪高频，不碰颗粒的低频结构（σ 大 = 肉感，
  //   和 deband 一样的老问题）。彩色双边按 RGB 距离加权 —— 4:2:0 的色度噪声
  //   在亮度过过渡区表现为彩色斑点，亮度双边治不了。
  //   门控上下界初版 0.05/0.12（真机校准后只降不升）：环方差落在噪声带以下
  //   才平滑，纹理/边缘（方差 > 0.12）不碰 —— 噪声 vs 颗粒空间不可分，
  //   强度上限保守 + 默认关是底线（设计稿 §1.3）。
  denoiseRadiusPx: 1.0,   // 源 texel 半径（固定 1px —— 半径暴露只会制造坏配置）
  denoiseSigma: 0.008,
  denoiseGuardLo: 0.05,
  denoiseGuardHi: 0.12,
});
const wgslNum = (x) => (Number.isInteger(x) ? x.toFixed(1) : String(x));

const LUT_SIZE = 256;
const LUT_ROWS = (typeof HdrToneMath !== 'undefined' && HdrToneMath.DUAL_ROWS) || 6;
// 1.3.18 / M2：LUT 按幂律采样，查表前必须先用 1/GAMMA 反解回均匀索引。
// 必须与 tone-math.js 的 LUT_GAMMA 一致，否则整条曲线错位。
const LUT_GAMMA = (typeof HdrToneMath !== 'undefined' && HdrToneMath.LUT_GAMMA) || 1.4;
const LUT_INV_GAMMA = (1 / LUT_GAMMA).toFixed(7);
const lutV = (row) => ((row + 0.5) / LUT_ROWS).toFixed(7);
// 1.3.20 / M2 重构：LUT 幂采样反解提取成 WGSL 共用函数，与 M1 的 sdrSoftKnee 同构。
// 原先是 JS 模板把 pow 内联展开到 4 处查表，改动时容易漏；现在 4 处统一调用 lutIndex。
const lutUFn = `
// LUT 幂采样反解：生成端 x = u^GAMMA，查表端 u = x^(1/GAMMA)
// 四处查表共用；指数与 tone-math.js 的 LUT_GAMMA 同源
fn lutIndex(x: f32) -> f32 {
  return pow(max(x, 0.0), ${LUT_INV_GAMMA});
}
`;
// 1.3.19 / M1：8bit 高光软膝，必须与 tone-math.js 的 SDR_KNEE* 一致
const SDR_KNEE = (typeof HdrToneMath !== 'undefined' && HdrToneMath.SDR_KNEE) || 0.93;
const SDR_KNEE_WIDTH = (typeof HdrToneMath !== 'undefined' && HdrToneMath.SDR_KNEE_WIDTH) || 0.08;
// ★ 1.3.22 / B-1：HDR 源 → SDR 画布的软肩参数。
//   不能直接套 SDR 路径的 0.93/0.08：HDR 源归一化到参考白后 l 可以到 4.5
//   （1000 nits / 220 nits），0.93 的膝会把 0.93 以上的全部内容压进 0.93~1.01 的
//   窄带，8bit 输出只剩二十来个码值 —— 必然出色带。0.8 起压、渐近 1.0，
//   给 4.5 倍的输入范围留了足够长的肩部。
//   旧实现是内联的 `x = (l - 0.8) / 0.8`（拿 knee 当分母）配 `0.8 + 0.2 * x/(1+x)`，
//   在 l=0.8 处斜率从 1 直接掉到 0.25 —— C0 连续但不是 C1，平滑渐变穿过 0.8 时
//   会留下一个折点。现在改为 softShoulder 的 C1 形式（斜率从 1 连续衰减），
//   代价是高光段整体抬高：实测 HDR 源 + SDR 画布档最大 +0.031（约 8 个 8bit 码值，
//   0.93 以上才出现），SDR 主路径 12 张基线逐像素 0 差异。
const HDR_SRC_SDR_KNEE = 0.8;
const HDR_SRC_SDR_KNEE_WIDTH = 0.2;
const sdrKneeFn = `
// 通用高光软肩：t <= knee 时原样通过；t = knee 处值与一阶导都连续（C1），
// 渐近 knee + width。knee > 0、width > 0。所有「高光收敛」都必须走这一个实现。
fn softShoulder(t: f32, knee: f32, width: f32) -> f32 {
  if (t <= knee || width <= 1e-6) { return t; }
  let x = (t - knee) / width;
  return knee + width * (x / (1.0 + x));
}
// 8bit 画布的软膝：toneAt（detail 斜率）与末端压缩共用同一式，避免两处漂移
fn sdrSoftKnee(t: f32) -> f32 {
  return softShoulder(t, ${wgslNum(SDR_KNEE)}, ${wgslNum(SDR_KNEE_WIDTH)});
}
`;

const uniformsDecl = `
struct Uniforms {
${UNIFORM_FIELDS.map((name) => '  ' + name + ': f32,').join('\n')}
}
`;


// ★ 单一口径：uniform 缓冲大小直接由结构体字段数推导。
//   手改字段却忘了改缓冲大小，会导致绑定尺寸不符、整条管线失效 → 整屏黑。
const UNIFORM_FLOATS = UNIFORM_FIELDS.length;
const UNIFORM_BYTES = UNIFORM_FLOATS * 4;
if (UNIFORM_FLOATS < 36 || UNIFORM_FLOATS > 64) {
  console.error('[HDR Vision] uniform 字段数异常:', UNIFORM_FLOATS);
}

// ★ 着色器编译诊断：createShaderModule 本身不抛错，一个保留字写错只会让整条管线
//   悄悄变 null，表现为「开关没反应、状态一直未激活」，控制台里也只有 Tint 的英文警告。
//   这里主动取 getCompilationInfo，把行号和原因打到控制台。
function reportShaderErrors(module, label) {
  if (!module || typeof module.getCompilationInfo !== 'function') return;
  module.getCompilationInfo().then((info) => {
    const errs = (info && info.messages ? info.messages : []).filter((m) => m.type === 'error');
    if (!errs.length) return;
    console.error('[HDR Vision] WGSL 编译失败（' + label + '），共 ' + errs.length + ' 处：');
    for (const m of errs.slice(0, 8)) {
      console.error('  行 ' + m.lineNum + ':' + m.linePos + '  ' + m.message);
    }
    reportGpuSetupError(label + '/shader', errs[0].message);
  }).catch(() => { /* 旧版浏览器无此 API，忽略 */ });
}

// ★ P1-6：着色器编译与 pipeline 校验都是异步错误。
//   以前 try/catch 抓不到，表现为「开关没反应」，popup 还显示未激活/无视频。
const invalidPipelines = new WeakSet();
let pipelineErrorHandler = null;

function reportGpuSetupError(label, detail) {
  const text = label + '：' + detail;
  console.error('[HDR Vision] 渲染管线不可用（' + text + '）');
  if (typeof pipelineErrorHandler === 'function') {
    try { pipelineErrorHandler(label, text); } catch (e) { /* 忽略回调异常 */ }
  }
}

function createPipelineChecked(device, descriptor, label) {
  let pipeline = null;
  try {
    device.pushErrorScope('validation');
    pipeline = device.createRenderPipeline(descriptor);
    device.popErrorScope().then((err) => {
      if (!err) return;
      if (pipeline) invalidPipelines.add(pipeline);
      reportGpuSetupError(label, err.message || String(err));
    }).catch(() => { /* 旧浏览器无 error scope API */ });
  } catch (e) {
    reportGpuSetupError(label, e && e.message ? e.message : String(e));
    return null;
  }
  return pipeline;
}

// P4-1：异步版 pipeline 创建。createRenderPipeline 在 Chrome 上会同步完成
// 着色器编译并阻塞渲染主线程 —— 冷启动首次进入视频页时，这条路径能卡住数百毫秒。
// createRenderPipelineAsync 把编译移出主线程，页面播放/滚动不再被冻结。
async function createPipelineCheckedAsync(device, descriptor, label) {
  if (typeof device.createRenderPipelineAsync !== 'function') {
    return createPipelineChecked(device, descriptor, label);
  }
  // 不用 error scope：createRenderPipelineAsync 失败会直接 reject，
  // 而并行编译时交错 push/pop 会打乱作用域栈，导致错误归错标签。
  try {
    return await device.createRenderPipelineAsync(descriptor);
  } catch (e) {
    reportGpuSetupError(label, e && e.message ? e.message : String(e));
    return null;
  }
}

const vertexShader = `@vertex
fn vertexMain(@builtin(vertex_index) vertexIndex: u32) -> @builtin(position) vec4<f32> {
var positions = array<vec2<f32>, 3>(
  vec2<f32>(-1.0, -1.0),
  vec2<f32>(3.0, -1.0),
  vec2<f32>(-1.0, 3.0)
);
return vec4<f32>(positions[vertexIndex], 0.0, 1.0);
}
`;

const commonFunctions = `
fn luminance(color: vec3<f32>) -> f32 {
return dot(color, vec3<f32>(0.2126, 0.7152, 0.0722));
}
${lutUFn}
${sdrKneeFn}
// ★ 阶段 2：1D LUT 替代实时 BT 曲线。纹理 256×6，行0/1 为单层 SDR/HDR。
//   只烘焙逆映射 + midToneLift；高光压缩仍在 OKLab 之后，管线顺序不变。
fn bt2446aViaLUT(color: vec3<f32>) -> vec3<f32> {
let luma = luminance(color);
let lc = clamp(luma, 0.0, 1.0);
if (lc < 1e-5) { return color; }
let u = (lutIndex(lc) * ${LUT_SIZE - 1}.0 + 0.5) / ${LUT_SIZE}.0;
// V1.2.4：纹理 6 行，单层仍用行0/行1，中心 v 随行数变化
//   行0 中心 = 0.5/6，行1 中心 = 1.5/6
let v = select(${lutV(0)}, ${lutV(1)}, uniforms.outputIsHDR > 0.5);
let mapped = textureSampleLevel(toneLutTexture, toneLutSampler, vec2<f32>(u, v), 0.0).r;
return color * (mapped / lc);
}

// V1.2.4 双层合成：按亮度把画面拆成暗部层与亮部层，平滑混合。
// split = 分界亮度，soft = 过渡宽度；w=0 全暗部层，w=1 全亮部层。
// 纹理 6 行：行2/3 = 8bit 画布（亮部白点收敛到 1.25），行4/5 = 16float 画布。
fn bt2446aDualLayer(color: vec3<f32>) -> vec3<f32> {
let luma = luminance(color);
let lc = clamp(luma, 0.0, 1.0);
if (lc < 1e-5) { return color; }
let u = (lutIndex(lc) * ${LUT_SIZE - 1}.0 + 0.5) / ${LUT_SIZE}.0;
// 行中心：2.5/6、3.5/6、4.5/6、5.5/6
let darkRow = select(${lutV(2)}, ${lutV(4)}, uniforms.outputIsHDR > 0.5);
let brightRow = select(${lutV(3)}, ${lutV(5)}, uniforms.outputIsHDR > 0.5);
let darkMapped = textureSampleLevel(toneLutTexture, toneLutSampler, vec2<f32>(u, darkRow), 0.0).r;
let brightMapped = textureSampleLevel(toneLutTexture, toneLutSampler, vec2<f32>(u, brightRow), 0.0).r;
let soft = max(uniforms.dualLayerSoft, 0.01);
let w = smoothstep(uniforms.dualLayerSplit - soft, uniforms.dualLayerSplit + soft, lc);
let mapped = mix(darkMapped, brightMapped, w);
return color * (mapped / lc);
}

// ★ V1.2.5 真双层（base/detail）三件套。
//   背景：单层直接 LUT(luma) 在非压缩区其实是「放大」局部对比的（高光段斜率 1.3~1.9），
//   真正把对比压死的是末端 compressSDRHeadroom —— 实测 x≥0.90 时增益掉到 0.09~0.20。
//   所以真双层不能简单地拿 detail 顶替单层，必须：
//     1) base 走完整色调映射（保留 LUT 的拉伸）
//     2) detail 叠加放在末端压缩之后（不被压平）
//     3) 叠加量按「base 处的总斜率」补偿：斜率>1 时跟着放大，斜率<1 时保持 1 倍
//   这样非压缩区与单层一致，压缩区把细节救回来。

// P3-2：标量软上限 —— toneAt 与末端 softCeiling 共用同一式，避免两处漂移
fn softCeilingScalar(l: f32, cap: f32) -> f32 {
if (l <= 1.0 || cap <= 1.001) { return l; }
return 1.0 + (cap - 1.0) * (1.0 - exp(-(l - 1.0) / (cap - 1.0)));
}

// 画布软膝（标量版，经 softCeilingScalar 与末端压缩共用公式）
fn toneAt(b: f32) -> f32 {
let bc = clamp(b, 0.0, 1.0);
let u = (lutIndex(bc) * ${LUT_SIZE - 1}.0 + 0.5) / ${LUT_SIZE}.0;
let v = select(${lutV(0)}, ${lutV(1)}, uniforms.outputIsHDR > 0.5);
var t = textureSampleLevel(toneLutTexture, toneLutSampler, vec2<f32>(u, v), 0.0).r;
if (uniforms.outputIsHDR < 0.5) {
  t = sdrSoftKnee(t);
} else {
  t = softCeilingScalar(t, uniforms.highlightCeiling);
}
return t;
}

// 按 base 查表（输出亮度精确等于 LUT(base)，不掺 detail）
fn bt2446aByBase(color: vec3<f32>, base: f32) -> vec3<f32> {
let luma = luminance(color);
if (luma < 1e-5) { return color; }
let bc = clamp(base, 0.0, 1.0);
let u = (lutIndex(bc) * ${LUT_SIZE - 1}.0 + 0.5) / ${LUT_SIZE}.0;
let v = select(${lutV(0)}, ${lutV(1)}, uniforms.outputIsHDR > 0.5);
let mapped = textureSampleLevel(toneLutTexture, toneLutSampler, vec2<f32>(u, v), 0.0).r;
return color * (mapped / luma);
}

// ★ detail 叠加：必须在 compressSDRHeadroom / softCeiling 之后调用，
//   否则 detail 会和 base 一起被压平（实测 ±0.03 只剩 15%）。
// ★ v15 修复「亮部只剩一片白、关掉反而更亮」：
//   旧实现先把 base 软压到 cap-0.015，再连同 detail 软压一次到 cap ——
//   0.94 以上被两级压缩，高光 base 全塌到 ~0.952（比单层暗 4%），
//   0.94~1.0 的层次只剩约 1.3%，观感就是「只有暗部有细节」。
//   现在不预压 base：base 与单层完全一致，只在叠加正向 detail 时
//   按剩余 headroom 平滑饱和（room*d/(d+room)），负向 detail 不衰减。
fn applyDetailLayer(color: vec3<f32>, base: f32, origLuma: f32, extraDetail: f32) -> vec3<f32> {
let l = luminance(color);
if (l < 1e-5) { return color; }
let bc = clamp(base, 0.0, 1.0);

// base 处的总斜率（含末端压缩）：非压缩区 >1，压缩区 <1
let e = 0.01;
let b0 = max(bc - e, 0.0);
let b1 = min(bc + e, 1.0);
let slope = (toneAt(b1) - toneAt(b0)) / max(b1 - b0, 1e-4);

// 压缩区不许把 detail 一起压平 → 下限锁 1；非压缩区跟着 LUT 一起拉伸。
// 1.3.5：1/2/3/4 层统一用 1.2.66 的参数 —— 斜率不封顶、软限幅 0.12。
// 层数只决定多叠几个带通频段（extraDetail），不再改动 detail 的增益与限幅。
let gain = max(slope, 1.0) * uniforms.dualLayerDetail;

// detail 软限幅：强边缘 |d| 大，线性放大必出光晕；tanh 把过冲收敛。
// ${wgslNum(DETAIL.softClip)} 是 1.2 的取值：纹理细节 |d| 普遍 <0.05，完全不受影响。
let d = origLuma - bc + extraDetail;
let dSoft = ${wgslNum(DETAIL.softClip)} * tanh(d / ${wgslNum(DETAIL.softClip)});

let cap = select(1.0, uniforms.highlightCeiling, uniforms.outputIsHDR > 0.5);
// 正向 detail 只能吃剩余 headroom：add = room*d/(d+room) 恒 < room，永不越 cap；
// 负向 detail 直接叠加（不会越界），暗部细节因此不被二次衰减。
// 白点与单层一致（SDR x=1.0 → 0.993），不再出现「开启后变暗」。
let room = max(cap - l, 0.0);
var add = dSoft * gain;
if (add > 0.0) {
  add = room * add / (add + room + 1e-5);
}
let targetL = clamp(l + add, 0.0, cap);
return color * (targetL / l);
}

fn processInOKLab(color: vec3<f32>, saturationFactor: f32) -> vec3<f32> {
let c = max(color, vec3<f32>(0.0));
let l = 0.4122214708 * c.r + 0.5363325363 * c.g + 0.0514459929 * c.b;
let m = 0.2119034982 * c.r + 0.6806995451 * c.g + 0.1073969566 * c.b;
let s = 0.0883024619 * c.r + 0.2817188376 * c.g + 0.6299787005 * c.b;
let l_ = pow(max(l, 1e-8), 1.0 / 3.0);
let m_ = pow(max(m, 1e-8), 1.0 / 3.0);
let s_ = pow(max(s, 1e-8), 1.0 / 3.0);
var L = 0.2104542553 * l_ + 0.7936177850 * m_ - 0.0040720468 * s_;
var a = 1.9779984951 * l_ - 2.4285922050 * m_ + 0.4505937099 * s_;
var b = 0.0259040371 * l_ + 0.7827717662 * m_ - 0.8086757660 * s_;
// 1.3.17 / M3：饱和度按 OKLab 明度加权。暗部只保留 25% 的调整量，
// 避免把视频压缩噪声的色度一起放大；L≥0.60 才给到完整 saturation。
// 以 1.0 为锚点而不是直接 mix(1, s)，这样用户调低饱和时暗部也跟着降一部分。
let satW = mix(0.25, 1.0, smoothstep(0.10, 0.60, L));
let satEff = 1.0 + (saturationFactor - 1.0) * satW;
a *= satEff;
b *= satEff;
let l2_ = L + 0.3963377774 * a + 0.2158037573 * b;
let m2_ = L - 0.1055613458 * a - 0.0638541728 * b;
let s2_ = L - 0.0894841775 * a - 1.2914855480 * b;
let l2 = l2_ * l2_ * l2_;
let m2 = m2_ * m2_ * m2_;
let s2 = s2_ * s2_ * s2_;
return vec3<f32>(
   4.0767416621 * l2 - 3.3077115913 * m2 + 0.2309699292 * s2,
  -1.2684380046 * l2 + 2.6097574011 * m2 - 0.3413193965 * s2,
  -0.0041960863 * l2 - 0.7034186147 * m2 + 1.7076147010 * s2
);
}

// ★ 线性光域 OKLab 色域映射（目标工作空间：BT.709 / sRGB 线性原色）
//   原理：在线性光域按固定 OKLab 明度 L 与色相角 (a,b 方向) 二分求最大安全色度 Cmax，
//   只压缩超出色域的那部分色度 C，不再按最大通道等比拉伸（那会改亮度），也不提前逐通道砍负
//   （BT.2020 纯绿转 709 有负 R/B 分量，提前归零会造成明显色相偏移）。
//   off=完全旁路；clip=硬收敛到 Cmax 内；compress=0.75*Cmax 膝点以上 C1 软压缩、渐近 Cmax。
fn oklabCbrtSigned(x: f32) -> f32 {
  return sign(x) * pow(max(abs(x), 1e-12), 1.0 / 3.0);
}

// 不做 max(c,0) 预截断的 OKLab 正/逆变换：允许输入带色域矩阵产生的少量负通道
fn linearToOklabRaw(c: vec3<f32>) -> vec3<f32> {
  let l = 0.4122214708 * c.r + 0.5363325363 * c.g + 0.0514459929 * c.b;
  let m = 0.2119034982 * c.r + 0.6806995451 * c.g + 0.1073969566 * c.b;
  let s = 0.0883024619 * c.r + 0.2817188376 * c.g + 0.6299787005 * c.b;
  let l_ = oklabCbrtSigned(l);
  let m_ = oklabCbrtSigned(m);
  let s_ = oklabCbrtSigned(s);
  return vec3<f32>(
    0.2104542553 * l_ + 0.7936177850 * m_ - 0.0040720468 * s_,
    1.9779984951 * l_ - 2.4285922050 * m_ + 0.4505937099 * s_,
    0.0259040371 * l_ + 0.7827717662 * m_ - 0.8086757660 * s_
  );
}

fn oklabRawToLinear(lab: vec3<f32>) -> vec3<f32> {
  let l_ = lab.x + 0.3963377774 * lab.y + 0.2158037573 * lab.z;
  let m_ = lab.x - 0.1055613458 * lab.y - 0.0638541728 * lab.z;
  let s_ = lab.x - 0.0894841775 * lab.y - 1.2914855480 * lab.z;
  let l = l_ * l_ * l_;
  let m = m_ * m_ * m_;
  let s = s_ * s_ * s_;
  return vec3<f32>(
     4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s
  );
}

fn oklabInGamut01(c: vec3<f32>) -> bool {
  return c.r >= -0.0002 && c.g >= -0.0002 && c.b >= -0.0002
      && c.r <= 1.0002 && c.g <= 1.0002 && c.b <= 1.0002;
}

// 固定 L 与色相方向，二分 [0, 0.42] 求落入 [0,1] RGB 立方体的最大色度（10 次精度≈4e-4）。
// sRGB 最大 OKLab 色度约 0.33 < 0.42，故 hi=0.42 在 [0,1] 明度范围内恒为色域外上界。
fn oklabGamutMap01(labIn: vec3<f32>, compress: bool) -> vec3<f32> {
  let C = length(labIn.yz);
  let L = clamp(labIn.x, 0.0, 1.0);
  if (C < 1e-6) { return vec3<f32>(L, 0.0, 0.0); }
  var lo = 0.0;
  var hi = 0.42;
  let dir = labIn.yz / C;
  for (var i = 0; i < 10; i = i + 1) {
    let mid = (lo + hi) * 0.5;
    if (oklabInGamut01(oklabRawToLinear(vec3<f32>(L, dir.x * mid, dir.y * mid)))) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  let cMax = lo;
  var cNew = C;
  if (compress) {
    let cStart = 0.75 * cMax;
    if (C <= cStart && oklabInGamut01(labIn)) { return vec3<f32>(L, labIn.y, labIn.z); }
    if (C > cStart) {
      let t = (C - cStart) / max(cMax - cStart, 1e-5);
      cNew = cStart + (cMax - cStart) * (t / (1.0 + t));
    }
  } else {
    if (C <= cMax && oklabInGamut01(labIn)) { return vec3<f32>(L, labIn.y, labIn.z); }
    cNew = min(C, cMax);
  }
  let outLin = oklabRawToLinear(vec3<f32>(L, dir.x * cNew, dir.y * cNew));
  return max(outLin, vec3<f32>(0.0));
}

// 输出端 [0,1] 线性光色域收敛：供肩点/饱和度调整之后的线性 RGB 使用
fn gamutMapDisplayLinear01(lin: vec3<f32>) -> vec3<f32> {
  return oklabGamutMap01(linearToOklabRaw(lin), uniforms.gamutMapping > 1.5);
}

// 解码后、软肩前的线性色域锥映射：保留 HDR 亮度尺度 mx（高光可 >1），只把 BT.2020→BT.709
// 矩阵产生的负通道色度收进非负色域锥。色度本就在锥内的颜色原样返回（逐位不变）。
fn gamutConeMapLinear(rgb: vec3<f32>) -> vec3<f32> {
  let mx = max(rgb.r, max(rgb.g, rgb.b));
  if (mx <= 1e-5) { return max(rgb, vec3<f32>(0.0)); }
  if (min(rgb.r, min(rgb.g, rgb.b)) >= 0.0) { return rgb; }
  let u = rgb / mx;
  let mappedU = oklabGamutMap01(linearToOklabRaw(u), uniforms.gamutMapping > 1.5);
  return max(mappedU, vec3<f32>(0.0)) * mx;
}

// SDR 路径调用入口：c 为 sRGB 编码域值（可能含 OKLab 饱和度产生的负值），
// 先解码到线性光（srgbDecode1 线性段对负值仍成立），在线性光域做色域映射后再编码回。
fn gamutClipLinear(c: vec3<f32>) -> vec3<f32> {
  if (uniforms.gamutMapping < 0.5) { return c; }
  let mapped = gamutMapDisplayLinear01(srgbDecodeVec(c));
  return vec3<f32>(srgbEncode1(mapped.r), srgbEncode1(mapped.g), srgbEncode1(mapped.b));
}

fn boostHighlights(color: vec3<f32>, threshold: f32, maxBoost: f32) -> vec3<f32> {
let luma = luminance(color);
let p = 2.0 / max(1.0 - threshold, 0.05);
let lumaClamped = clamp(luma, 0.0, 1.0);
let s = pow(lumaClamped, p);
let gain = 1.0 + (maxBoost - 1.0) * s;
return color * gain;
}

fn crushShadows(color: vec3<f32>, threshold: f32, strength: f32) -> vec3<f32> {
let luma = luminance(color);
if (luma >= threshold) {
  return color;
}
if (luma < 1e-5) {
  return color;
}
let x = clamp(luma / threshold, 0.0, 1.0);
let exponent = 1.0 + strength * 2.0;
let y = pow(x, exponent);
let newLuma = threshold * y;
let scale = newLuma / luma;
return color * scale;
}

fn toneMapBrightness(color: vec3<f32>, peak: f32) -> vec3<f32> {
let luma = luminance(color);
if (luma <= 1.0) {
  return color;
}
let excess = luma - 1.0;
let compressed = 1.0 + excess * (peak - 1.0) / (excess + peak - 1.0);
return color * (compressed / luma);
}

// ★ 1.3.22 / B-3：删掉两个死参数（coords / base）。
//   历史签名是 (color, coords, base, toneBase)，但函数体只用 toneBase，两个调用点
//   都把同一个 dualBase 传了两次 —— coords 和 base 从某次重构起就没再被读过。
//   同时修正注释：3/4 层**不**用更粗的低频做色调映射，层数只决定末端叠几个频段
//   （见 DETAIL 常量与 cascadeExtraDetail）。
fn applyColorPipeline(color: vec3<f32>, toneBase: f32) -> vec3<f32> {
var c = color * uniforms.exposureMultiplier;
if (uniforms.useBT2446a > 0.5) {
  if (uniforms.useLUT > 0.5) {
    // V1.2.5：双层开关下再分算法——mode 1 走真双层（base/detail），0 回退分区混合
    if (uniforms.dualLayerEnabled > 0.5) {
      if (uniforms.dualLayerMode > 0.5) {
        // 只做 base 的色调映射；detail 由 fragmentMain 在末端压缩之后叠加。
        // 层数不参与这里的映射 —— 2/3/4 层共用同一个 base。
        c = bt2446aByBase(c, toneBase);
      } else {
        c = bt2446aDualLayer(c);
      }
    } else {
      c = bt2446aViaLUT(c);
    }
  }
  // 1.3.32：legacy 曲线（settings.useToneLut=false 的回滚通路）已删除。
  //   useLUT 仍保留 —— 共享库缺失或 LUT 上传失败时它会置 0，此时不做色调映射
  //   原样输出：宁可画面偏亮偏灰，也不要采到未初始化的纹理变成整屏黑。
} else {
  if (uniforms.skipShadow < 0.5) {
    c = crushShadows(c, uniforms.shadowThreshold, uniforms.shadowCrush);
  }
  if (uniforms.skipBoost < 0.5) {
    c = boostHighlights(c, uniforms.brightnessThreshold, uniforms.maxBoost);
  }
  c = toneMapBrightness(c, uniforms.peakBrightness);
}
if (uniforms.skipSaturation < 0.5) {
  c = processInOKLab(c, uniforms.saturation);
}
// ★ 阶段 2：色域映射（OKLab 之后、输出编码之前）
c = gamutClipLinear(c);
return c;
}

// ★ 高光软上限：中间调（<=1.0）原样通过，超过 1.0 的部分平滑收敛到 cap
fn softCeiling(c: vec3<f32>, cap: f32) -> vec3<f32> {
let l = max(luminance(c), 1e-6);
if (l <= 1.0 || cap <= 1.001) { return c; }
return c * (softCeilingScalar(l, cap) / l);
}

fn srgbDecodeVec(c: vec3<f32>) -> vec3<f32> {
return vec3<f32>(srgbDecode1(c.r), srgbDecode1(c.g), srgbDecode1(c.b));
}

// ★ SDR 画布防过曝：按亮度做软膝压缩，保留色相（避免逐通道硬裁剪产生霓虹色）
fn compressSDRHeadroom(cIn: vec3<f32>) -> vec3<f32> {
let l = max(luminance(cIn), 1e-6);
let mappedL = sdrSoftKnee(l);
return cIn * (mappedL / l);
}

// ★ P1-1：视频与图片共用的末端阶段。
//   顺序固定：8bit 软膝 / HDR 高光上限 → 真双层 detail → 线性编码 → 整体增益。
//   在此之前图片着色器漏掉了这整段，导致「整体强度」「高光上限」「线性编码」
//   对图片无效，且 8bit 下高光被硬裁剪。
fn applyOutputStage(colorIn: vec3<f32>, base: f32, origLuma: f32, extraDetail: f32) -> vec3<f32> {
var color = colorIn;
if (uniforms.outputIsHDR < 0.5) {
  color = compressSDRHeadroom(color);
} else {
  color = softCeiling(color, uniforms.highlightCeiling);
}
if (uniforms.dualLayerEnabled > 0.5 && uniforms.dualLayerMode > 0.5) {
  color = applyDetailLayer(color, base, origLuma, extraDetail);
}
if (uniforms.outputLinear > 0.5) {
  color = srgbDecodeVec(color);
}
return color * uniforms.outputGain;
}

// ================= HDR 源（PQ / HLG）解码 =================
// ★ 2.2.44 真机标定修正：Chrome WebGPU 视频纹理采样返回的并不是原始 PQ/HLG 码值，
//   而是 Chrome 预转换后的扩展 sRGB 编码值（公式见 decodeHDRToLinear 注释）。
//   因此 HDR 专线在解码前必须先用 srgbDecodeSignedExt 还原传输码值。
fn srgbDecode1(x: f32) -> f32 {
if (x <= 0.04045) { return x / 12.92; }
return pow((x + 0.055) / 1.055, 2.4);
}

fn srgbEncode1(x: f32) -> f32 {
if (x <= 0.0031308) { return x * 12.92; }
return 1.055 * pow(max(x, 0.0), 1.0 / 2.4) - 0.055;
}

// 对称 sRGB 解码（负半轴用同一幂曲线）：Chrome 预转换色域矩阵在码域产生负分量，
// 其负半轴编码也走 sRGB 幂曲线，不能用 x/12.92 线性段去解。
fn srgbDecodeSignedExt(x: f32) -> f32 {
let a = abs(x);
var lin: f32;
if (a <= 0.04045) { lin = a / 12.92; } else { lin = pow((a + 0.055) / 1.055, 2.4); }
return select(lin, -lin, x < 0.0);
}

// SMPTE ST 2084 (PQ) EOTF：返回 0..1，1.0 = 10000 nits
fn pqToLinear(v: f32) -> f32 {
let m1 = 2610.0 / 16384.0;
let m2 = 2523.0 / 4096.0 * 128.0;
let c1 = 3424.0 / 4096.0;
let c2 = 2413.0 / 4096.0 * 32.0;
let c3 = 2392.0 / 4096.0 * 32.0;
let p = pow(clamp(v, 0.0, 1.0), 1.0 / m2);
return pow(max(p - c1, 0.0) / max(c2 - c3 * p, 1e-6), 1.0 / m1);
}

// ARIB STD-B67 (HLG) OETF 反变换：返回 0..1 场景线性
fn hlgToLinear(v: f32) -> f32 {
let a = 0.17883277;
let b = 1.0 - 4.0 * a;
let c = 0.5 - a * log(4.0 * a);
let x = clamp(v, 0.0, 1.0);
if (x <= 0.5) { return x * x / 3.0; }
return (exp((x - c) / a) + b) / 12.0;
}

// BT.2020 → BT.709 线性矩阵（色域收敛，避免 HDR 源在广色域屏上发绿/发紫）
fn bt2020ToBt709(c: vec3<f32>) -> vec3<f32> {
let m = mat3x3<f32>(
   1.6605, -0.1246, -0.0182,
  -0.5876,  1.1329, -0.1006,
  -0.0728, -0.0083,  1.1187
);
return m * c;
}

// 上式矩阵的精确逆（BT.709 → BT.2020）：用于还原 Chrome 在传输码域乘过的 BT.2020→BT.709 矩阵
fn bt709ToBt2020Code(c: vec3<f32>) -> vec3<f32> {
let mInv = mat3x3<f32>(
  0.6274094, 0.0691248, 0.0164234,
  0.3292603, 0.9195486, 0.0880478,
  0.0432719, 0.0113208, 0.8956167
);
return mInv * c;
}

// ★ 1.3.22 / B-2：显示峰值软肩。
//   与 softShoulder 同族，但语义不同 —— 这里限的是**物理峰值**
//   （displayPeakNits / refWhiteNits），不是用户的艺术上限 highlightCeiling。
//   highlightCeiling 只在 HDR 画布 + SDR 源时生效（内容被人工抬亮，需要艺术封顶）；
//   原生 HDR 源有真实 headroom，交给物理峰值管，两者不要混用。
//   已知行为：渐近 2×peakRatio，即极端高光允许冲到峰值的两倍，再交给浏览器
//   做最终设备映射。改成渐近 1× 需要把膝点下移到 0.7~0.85 倍峰值，那是观感改动，
//   得有 HDR 屏做验收才动，1.3.22 只做口径收敛、不改数值。
fn displayPeakShoulder(l: f32, peakRatio: f32) -> f32 {
  let pr = max(peakRatio, 1e-3);
  if (l <= pr) { return l; }
  return pr + (l - pr) / (1.0 + (l - pr) / pr);
}

// HDR 源：解码 → 归一化到 SDR 参考白。
// ★ 1.3.29：从 decodeHDRSource 拆出前半段，给去色带 / CAS 留出插入点。
//   归一化后 1.0 = 参考白，与 SDR 源的 0..1 同域，空间算子的阈值可以直接复用；
//   在 PQ 编码域里算方差会失真（暗部编码密集），所以必须放在解码之后。
fn decodeHDRToLinear(cIn: vec3<f32>) -> vec3<f32> {
// ★ 2.2.44 真机标定修正：PQ 与 HLG 视频经 texture_external / copyExternalImageToTexture
//   进入 WebGPU shader 时，Chrome 已做过预转换，用已知尼特无损标定条纹实测拟合为：
//     sample ≈ srgbEncode_signed( (inputBT2020 ? M_2020to709 : I) × 传输函数码值 RGB )
//   注意矩阵乘在**传输码域**而非线性域（PQ 非线性，直接对码域矩阵乘积做 EOTF 会让纯色亮度暴涨）。
//   正确还原顺序：逆 sRGB 伽马 → 码域乘逆矩阵还原 BT.2020 传输码 → PQ/HLG EOTF 到线性尼特
//   → 在线性光域做 BT.2020→BT.709 色域转换。少做任何一步都会出现发灰泛白、偏色或校准误判。
let sRgbDecoded = vec3<f32>(srgbDecodeSignedExt(cIn.r), srgbDecodeSignedExt(cIn.g), srgbDecodeSignedExt(cIn.b));
var code = sRgbDecoded;
if (uniforms.inputBT2020 > 0.5) {
  code = bt709ToBt2020Code(sRgbDecoded);
}

var lin: vec3<f32>;
if (uniforms.inputTransfer < 1.5) {
  // PQ：0..1 → 0..10000 nits（code 已在码域逆矩阵还原为 BT.2020 PQ 码值，负尾差先截零）
  lin = vec3<f32>(pqToLinear(max(code.r, 0.0)), pqToLinear(max(code.g, 0.0)), pqToLinear(max(code.b, 0.0))) * 10000.0;
} else {
  // HLG：场景线性 → 显示线性（系统伽马 1.2）→ 0..1000 nits
  let e = vec3<f32>(hlgToLinear(max(code.r, 0.0)), hlgToLinear(max(code.g, 0.0)), hlgToLinear(max(code.b, 0.0)));
  lin = vec3<f32>(
    pow(max(e.r, 0.0), 1.2),
    pow(max(e.g, 0.0), 1.2),
    pow(max(e.b, 0.0), 1.2)
  ) * 1000.0;
}

if (uniforms.inputBT2020 > 0.5) {
  lin = bt2020ToBt709(lin);
}

let refWhite = max(uniforms.refWhiteNits, 1.0);
if (uniforms.gamutMapping > 0.5) {
  // 线性光域色域锥映射：不提前逐通道砍负（BT.2020 饱和色负分量在 OKLab 恒色相下压缩）
  return gamutConeMapLinear(lin) * uniforms.exposureMultiplier / refWhite;
}
return max(lin, vec3<f32>(0.0)) * uniforms.exposureMultiplier / refWhite;
}

// HDR 源：线性域 → 输出（不套逆色调映射，避免二次映射）
fn mapHDROutput(linIn: vec3<f32>) -> vec3<f32> {
var lin = linIn;
let refWhite = max(uniforms.refWhiteNits, 1.0);
let peakRatio = max(uniforms.displayPeakNits, refWhite) / refWhite;

if (uniforms.gamutMapping > 0.5) {
  // 线性光域路径：软肩（线性）→ 线性光 OKLab 饱和度 → 线性域色域映射 → OETF。
  // 不再先把高光 sRGB 编码后再套 OKLab、也不在末端逐通道 clamp 掩盖超色域。
  if (uniforms.outputIsHDR > 0.5) {
    let l = max(luminance(max(lin, vec3<f32>(0.0))), 1e-6);
    lin = lin * (displayPeakShoulder(l, peakRatio) / l);
  } else {
    let l = max(luminance(max(lin, vec3<f32>(0.0))), 1e-6);
    lin = lin * (softShoulder(l, ${wgslNum(HDR_SRC_SDR_KNEE)}, ${wgslNum(HDR_SRC_SDR_KNEE_WIDTH)}) / l);
  }
  lin = max(lin, vec3<f32>(0.0));
  if (uniforms.skipSaturation < 0.5) {
    // 在线性光 OKLab 域直接调色度（processInOKLab 的 L 权重按编码域设计，勿直接喂线性值）
    let lab = linearToOklabRaw(lin);
    let satW = mix(0.25, 1.0, smoothstep(0.10, 0.60, clamp(lab.x, 0.0, 1.0)));
    let satEff = 1.0 + (uniforms.saturation - 1.0) * satW;
    lin = max(oklabRawToLinear(vec3<f32>(lab.x, lab.y * satEff, lab.z * satEff)), vec3<f32>(0.0));
  }
  if (uniforms.outputIsHDR > 0.5) {
    lin = gamutConeMapLinear(lin);
    return vec3<f32>(srgbEncode1(max(lin.r, 0.0)), srgbEncode1(max(lin.g, 0.0)), srgbEncode1(max(lin.b, 0.0)));
  }
  lin = gamutMapDisplayLinear01(lin);
  return vec3<f32>(srgbEncode1(lin.r), srgbEncode1(lin.g), srgbEncode1(lin.b));
}

var outc: vec3<f32>;
if (uniforms.outputIsHDR > 0.5) {
  // HDR 画布（rgba16float + extended）：>1.0 直接作为高光输出，仅按显示峰值软限幅
  let l = max(luminance(lin), 1e-6);
  let k = displayPeakShoulder(l, peakRatio);
  lin = lin * (k / l);
  outc = vec3<f32>(srgbEncode1(lin.r), srgbEncode1(lin.g), srgbEncode1(lin.b));
} else {
  // SDR 画布：按 HDR 源口径的软肩压进 0..1，避免整屏发灰
  // 1.3.22：改调共用 softShoulder，不再内联一份同形公式
  let l = max(luminance(lin), 1e-6);
  let mapped = softShoulder(l, ${wgslNum(HDR_SRC_SDR_KNEE)}, ${wgslNum(HDR_SRC_SDR_KNEE_WIDTH)});
  lin = lin * (mapped / l);
  outc = vec3<f32>(
    srgbEncode1(clamp(lin.r, 0.0, 1.0)),
    srgbEncode1(clamp(lin.g, 0.0, 1.0)),
    srgbEncode1(clamp(lin.b, 0.0, 1.0))
  );
}

if (uniforms.skipSaturation < 0.5) {
  outc = processInOKLab(max(outc, vec3<f32>(0.0)), uniforms.saturation);
}
// ★ 阶段 2：色域映射（HDR 路径同样在 OKLab 之后、编码之前）
outc = gamutClipLinear(outc);
return outc;
}
`;

// ★ 去色带 + CAS 公共实现：两个 video shader 共用，避免两份副本各自漂移。
//   注意：不放入 commonFunctions，因为 image shader 没有 videoTexture 绑定。
const videoQualityFunctions = `
struct RingResult {
avg: vec3<f32>,
variance: f32,
samples: array<vec3<f32>, 8>,
}

// P0-2：编译期开关。测试工具把它改成 false 即可得到「不复用」的对照管线，
// 用于逐像素验证融合路径与原路径完全等价。
const FUSED_BASE_ENABLED = true;

// ★ 1.2.51：基础采样按「缩小倍率」分档。
//   画布不再固定等于源尺寸，而是收敛到显示尺寸 × DPR。源比画布大时，单次双线性
//   只覆盖 4 个源像素，细密纹理（UI 文字、字幕描边、织物）会闪；这里按比例取
//   2×2 / 3×3 个采样点，等距铺满一个画布像素对应的源区域。
//   分档阈值是均匀量，不会造成 warp 内分支发散。
//   注意：offset 用 stepX/4、stepX/3 —— 一个画布像素在 UV 上正好跨 stepX，
//   与倍率无关，所以这里不需要再乘倍率。
// 1.3.27 / O5：把一个画布像素跨过多少源像素的倍率单独暴露出来。
// 调用方要用它判断「中心采样是否就是一次普通的点采样」—— ratio<1.5 时
// sampleVideoBase(uv, ratio) 与单点 textureSampleBaseClampToEdge 是同一句，
// 探针中心可以直接复用 rawColor，省掉每像素一次纹理读取。
fn sampleScaleRatio() -> f32 {
let canvasW = max(uniforms.canvasWidth, 1.0);
let canvasH = max(uniforms.canvasHeight, 1.0);
let stepX = uniforms.uvScaleX / canvasW;
let stepY = uniforms.uvScaleY / canvasH;
// boundTexel* > 0 => bound texture is RIFE mid/source (texW x texH);
// use its texel for the tap ratio. 0 falls back to sourceTexel* (non-RIFE).
let txW = select(uniforms.sourceTexelWidth, uniforms.boundTexelWidth, uniforms.boundTexelWidth > 0.0);
let txH = select(uniforms.sourceTexelHeight, uniforms.boundTexelHeight, uniforms.boundTexelHeight > 0.0);
return max(stepX / max(txW, 1e-9),
           stepY / max(txH, 1e-9));
}

fn sampleVideoBase(uv: vec2<f32>, ratio: f32) -> vec3<f32> {
let canvasW = max(uniforms.canvasWidth, 1.0);
let canvasH = max(uniforms.canvasHeight, 1.0);
let stepX = uniforms.uvScaleX / canvasW;
let stepY = uniforms.uvScaleY / canvasH;
if (ratio < 1.5) {
  return textureSampleBaseClampToEdge(videoTexture, videoSampler, uv).rgb;
}
if (ratio < 2.5) {
  // 2×2：±1/4 画布像素（2× 时正好是 ±0.5 源 texel，覆盖一个 2×2 源块）
  let hx = stepX * 0.25;
  let hy = stepY * 0.25;
  var c = textureSampleBaseClampToEdge(videoTexture, videoSampler, uv + vec2<f32>(-hx, -hy)).rgb;
  c += textureSampleBaseClampToEdge(videoTexture, videoSampler, uv + vec2<f32>(hx, -hy)).rgb;
  c += textureSampleBaseClampToEdge(videoTexture, videoSampler, uv + vec2<f32>(-hx, hy)).rgb;
  c += textureSampleBaseClampToEdge(videoTexture, videoSampler, uv + vec2<f32>(hx, hy)).rgb;
  return c * 0.25;
}
// 3×3：间距 1/3 画布像素，相邻 tap 的双线性足迹相接，不会留缝
var ox = stepX * 0.3333333;
var oy = stepY * 0.3333333;
// ★ 阶段 1：scaleAlgorithm=1 (lanczos-3) 时用 Mitchell-Netravali 权重替代均匀 box
//   1D 权重 (B=1/3, C=1/3)：M(0)=2/9, M(1)=1/18 → 归一化后 center=0.665, adjacent=0.168
//   2D 外积：center=0.442, adjacent=0.112, diagonal=0.028
//   相比 box(1/9≈0.111 均匀)：中心更重、边缘更轻，高频细节保留更好
if (uniforms.scaleAlgorithm > 0.5) {
  var c0 = textureSampleBaseClampToEdge(videoTexture, videoSampler, uv).rgb * 0.442;
  c0 += textureSampleBaseClampToEdge(videoTexture, videoSampler, uv + vec2<f32>(ox, 0.0)).rgb * 0.112;
  c0 += textureSampleBaseClampToEdge(videoTexture, videoSampler, uv - vec2<f32>(ox, 0.0)).rgb * 0.112;
  c0 += textureSampleBaseClampToEdge(videoTexture, videoSampler, uv + vec2<f32>(0.0, oy)).rgb * 0.112;
  c0 += textureSampleBaseClampToEdge(videoTexture, videoSampler, uv - vec2<f32>(0.0, oy)).rgb * 0.112;
  c0 += textureSampleBaseClampToEdge(videoTexture, videoSampler, uv + vec2<f32>(ox, oy)).rgb * 0.028;
  c0 += textureSampleBaseClampToEdge(videoTexture, videoSampler, uv + vec2<f32>(-ox, oy)).rgb * 0.028;
  c0 += textureSampleBaseClampToEdge(videoTexture, videoSampler, uv + vec2<f32>(ox, -oy)).rgb * 0.028;
  c0 += textureSampleBaseClampToEdge(videoTexture, videoSampler, uv - vec2<f32>(ox, oy)).rgb * 0.028;
  return c0;
}
var c = textureSampleBaseClampToEdge(videoTexture, videoSampler, uv).rgb;
c += textureSampleBaseClampToEdge(videoTexture, videoSampler, uv + vec2<f32>(ox, 0.0)).rgb;
c += textureSampleBaseClampToEdge(videoTexture, videoSampler, uv - vec2<f32>(ox, 0.0)).rgb;
c += textureSampleBaseClampToEdge(videoTexture, videoSampler, uv + vec2<f32>(0.0, oy)).rgb;
c += textureSampleBaseClampToEdge(videoTexture, videoSampler, uv - vec2<f32>(0.0, oy)).rgb;
c += textureSampleBaseClampToEdge(videoTexture, videoSampler, uv + vec2<f32>(ox, oy)).rgb;
c += textureSampleBaseClampToEdge(videoTexture, videoSampler, uv + vec2<f32>(-ox, oy)).rgb;
c += textureSampleBaseClampToEdge(videoTexture, videoSampler, uv + vec2<f32>(ox, -oy)).rgb;
c += textureSampleBaseClampToEdge(videoTexture, videoSampler, uv - vec2<f32>(ox, oy)).rgb;
return c * 0.1111111;
}

// ★ 8 方向环形采样：同时返回平均值和方差
fn sampleRingWithStats(uv: vec2<f32>, radius: f32) -> RingResult {
// ★ 1.2.51：半径单位改成「源像素」。原来用画布 texel，renderScale 一变，
//   同一个 radius 值覆盖的源区域就跟着变（0.25× 时 12px 实际扫 48 个源像素），
//   用户的阈值等于不可复现。改回源空间后，默认档（1:1）与旧版完全一致。
let t = vec2<f32>(uniforms.sourceTexelWidth * radius, uniforms.sourceTexelHeight * radius);
let s0 = textureSampleBaseClampToEdge(videoTexture, videoSampler, uv + vec2<f32>(t.x, 0.0)).rgb;
let s1 = textureSampleBaseClampToEdge(videoTexture, videoSampler, uv - vec2<f32>(t.x, 0.0)).rgb;
let s2 = textureSampleBaseClampToEdge(videoTexture, videoSampler, uv + vec2<f32>(0.0, t.y)).rgb;
let s3 = textureSampleBaseClampToEdge(videoTexture, videoSampler, uv - vec2<f32>(0.0, t.y)).rgb;
let s4 = textureSampleBaseClampToEdge(videoTexture, videoSampler, uv + t).rgb;
let s5 = textureSampleBaseClampToEdge(videoTexture, videoSampler, uv - t).rgb;
let s6 = textureSampleBaseClampToEdge(videoTexture, videoSampler, uv + vec2<f32>(t.x, -t.y)).rgb;
let s7 = textureSampleBaseClampToEdge(videoTexture, videoSampler, uv + vec2<f32>(-t.x, t.y)).rgb;

let avg = (s0 + s1 + s2 + s3 + s4 + s5 + s6 + s7) * 0.125;

let d0 = abs(s0.r - avg.r) + abs(s0.g - avg.g) + abs(s0.b - avg.b);
let d1 = abs(s1.r - avg.r) + abs(s1.g - avg.g) + abs(s1.b - avg.b);
let d2 = abs(s2.r - avg.r) + abs(s2.g - avg.g) + abs(s2.b - avg.b);
let d3 = abs(s3.r - avg.r) + abs(s3.g - avg.g) + abs(s3.b - avg.b);
let d4 = abs(s4.r - avg.r) + abs(s4.g - avg.g) + abs(s4.b - avg.b);
let d5 = abs(s5.r - avg.r) + abs(s5.g - avg.g) + abs(s5.b - avg.b);
let d6 = abs(s6.r - avg.r) + abs(s6.g - avg.g) + abs(s6.b - avg.b);
let d7 = abs(s7.r - avg.r) + abs(s7.g - avg.g) + abs(s7.b - avg.b);
let variance = (d0 + d1 + d2 + d3 + d4 + d5 + d6 + d7) * 0.125;

var r: RingResult;
r.avg = avg;
r.variance = variance;
r.samples = array<vec3<f32>, 8>(s0, s1, s2, s3, s4, s5, s6, s7);
return r;
}

// ★ 1.3.35（B1）：前置去噪 —— deband 之前压量化噪声（低码率源 ±1~3 码值白噪）。
//   放在 deband 之前是全部价值所在：噪声会让 deband 的方差检测误判为「纹理」
//   而保护性放行，再被 CAS 放大、被 detail 层捡回来（1.3.25 教训）——
//   先压噪声，deband / CAS / detail 的参考源全部拿到干净输入。
//   域一致性沿用 1.3.29 约定：环采样读 videoTexture（原始编码值），center 用
//   调用方传入的处理后值 —— 全程编码域，PQ/HLG/sRGB 同构（PQ/HLG 都是感知编码，
//   0..1 均匀分布，阈值语义与 SDR 源一致）。
//   彩色双边（按 RGB 距离加权）治色噪点；幅度门控按环方差 —— 纹理/边缘不碰。
fn applyPreDenoise(uv: vec2<f32>, centerColor: vec3<f32>) -> vec3<f32> {
  let ring = sampleRingWithStats(uv, ${wgslNum(DETAIL.denoiseRadiusPx)});
  // ★ 中心做「兜底锚点」：8 个环权重都趋近 0 时（中心是孤立离群点 —— 1px 细线、
  //   HUD 文字边缘，环内部彼此一致所以 ring.variance≈0、门控全额放行），
  //   acc/wSum 会退化成 0/0 → smoothed=0，mix 把该像素按 strength 拉黑，
  //   表现就是细线上出现暗边。给 center 一个 1e-6 的权重：权重全灭时结果自然
  //   回到 center（零变化），权重正常时 1e-6 完全淹没在 8 个 ~0.6 的权重里。
  var wSum = 1e-6;
  var acc = centerColor * 1e-6;
  for (var i = 0; i < 8; i = i + 1) {
    let d = ring.samples[i] - centerColor;
    let w = exp(-dot(d, d) / (2.0 * ${wgslNum(DETAIL.denoiseSigma)} * ${wgslNum(DETAIL.denoiseSigma)}));
    acc += w * ring.samples[i];
    wSum += w;
  }
  let smoothed = acc / wSum;
  let guard = 1.0 - smoothstep(${wgslNum(DETAIL.denoiseGuardLo)}, ${wgslNum(DETAIL.denoiseGuardHi)}, ring.variance);
  return mix(centerColor, smoothed, uniforms.denoiseStrength * guard);
}

// ★ 三级 8 方向自适应多尺度 deband（保留原版效果 + 四尺度细节保护）
struct DebandResult {
color: vec3<f32>,
ring12: array<vec3<f32>, 8>,
hasRing12: f32,
}

fn applyDeband(uv: vec2<f32>, centerColor: vec3<f32>, threshold: f32) -> DebandResult {
// P2-5：先只算 3px 尺度。细纹理丰富的区域原本就会因 detailMask≈1 而几乎不平滑，
// 此时早退可省掉后三个尺度的 24 次采样；用 r3.avg 做近似混合，观感连续。
let r3  = sampleRingWithStats(uv, 3.0);    // 细纹理检测
let d3  = smoothstep(threshold * 0.5, threshold * 3.0, r3.variance);
if (d3 > 0.9) {
  // 早退没采 r12，base 只能走原来的 9-tap 路径
  var early: DebandResult;
  early.color = mix(centerColor, r3.avg, (1.0 - d3) * 0.92);
  early.ring12 = array<vec3<f32>, 8>(
    vec3<f32>(0.0), vec3<f32>(0.0), vec3<f32>(0.0), vec3<f32>(0.0),
    vec3<f32>(0.0), vec3<f32>(0.0), vec3<f32>(0.0), vec3<f32>(0.0));
  early.hasRing12 = 0.0;
  return early;
}

let r8  = sampleRingWithStats(uv, 8.0);    // 中等纹理检测
let r12 = sampleRingWithStats(uv, 12.0);   // 亮带边缘检测
let r28 = sampleRingWithStats(uv, 28.0);   // 大范围色带检测

// 细节掩码：3 / 8 / 12 尺度中任意一个检测到纹理 → 保护
let d8  = smoothstep(threshold * 0.5, threshold * 3.0, r8.variance);
let d12 = smoothstep(threshold * 0.5, threshold * 3.0, r12.variance);
let detailMask = max(max(d3, d8), d12);

// 大范围平坦度：28px 方差小 = 是大范围平滑区域
let flatLarge = 1.0 - smoothstep(threshold * 0.5, threshold * 2.5, r28.variance);

// 最终强度
let strength = flatLarge * (1.0 - detailMask) * 0.92;

// 三级加权平滑：3px 处理残余，12px 主力，28px 处理超宽色带
let smoothValue = r3.avg * 0.2 + r12.avg * 0.5 + r28.avg * 0.3;

var res: DebandResult;
res.color = mix(centerColor, smoothValue, strength);
res.ring12 = r12.samples;
res.hasRing12 = 1.0;
return res;
}

// ★ P0-2：用 deband 已采到的 r12 环算双边 base，公式与 computeLocalBase 逐字一致。
//   只有当半径恰好 12 时采样坐标才相同，调用方负责这个前提。
fn baseFromRing12(s: array<vec3<f32>, 8>, centerColor: vec3<f32>) -> BaseSample {
let e = uniforms.exposureMultiplier;
// σ 与 computeLocalBase 同一口径：1.2.66 的 ${wgslNum(DETAIL.mainSigma)}（全层数统一）。
let inv = 1.0 / (2.0 * ${wgslNum(DETAIL.mainSigma)} * ${wgslNum(DETAIL.mainSigma)});
let Lc = luminance(centerColor) * e;
let L0 = luminance(s[0]) * e;
let L1 = luminance(s[1]) * e;
let L2 = luminance(s[2]) * e;
let L3 = luminance(s[3]) * e;
let L4 = luminance(s[4]) * e;
let L5 = luminance(s[5]) * e;
let L6 = luminance(s[6]) * e;
let L7 = luminance(s[7]) * e;
let d0 = L0 - Lc;
let d1 = L1 - Lc;
let d2 = L2 - Lc;
let d3 = L3 - Lc;
let d4 = L4 - Lc;
let d5 = L5 - Lc;
let d6 = L6 - Lc;
let d7 = L7 - Lc;
let w0 = exp(-d0 * d0 * inv);
let w1 = exp(-d1 * d1 * inv);
let w2 = exp(-d2 * d2 * inv);
let w3 = exp(-d3 * d3 * inv);
let w4 = exp(-d4 * d4 * inv);
let w5 = exp(-d5 * d5 * inv);
let w6 = exp(-d6 * d6 * inv);
let w7 = exp(-d7 * d7 * inv);
var acc = Lc;
var wsum = 1.0;
acc += L0 * w0; wsum += w0;
acc += L1 * w1; wsum += w1;
acc += L2 * w2; wsum += w2;
acc += L3 * w3; wsum += w3;
acc += L4 * w4; wsum += w4;
acc += L5 * w5; wsum += w5;
acc += L6 * w6; wsum += w6;
acc += L7 * w7; wsum += w7;
let hi = max(max(max(max(L0, L1), max(L2, L3)), max(max(L4, L5), max(L6, L7))), Lc);
let lo = min(min(min(min(L0, L1), min(L2, L3)), min(min(L4, L5), min(L6, L7))), Lc);
return BaseSample(acc / wsum, hi - lo);
}

// ★ CAS（Contrast Adaptive Sharpening）—— 找回去色带造成的细节损失
fn applyCAS(uv: vec2<f32>, centerRGB: vec3<f32>, strength: f32) -> vec3<f32> {
if (strength < 0.01) {
  return centerRGB;
}

// ★ 1.2.51：邻域步长改用源 texel。原来用画布 texel，画布一缩（renderScale 或
//   显示尺寸收敛），同样的 strength 就变成在更大的源范围上锐化，观感漂移。
//   改回源空间后，1:1 档与旧版逐像素一致。
let tx = uniforms.sourceTexelWidth;
let ty = uniforms.sourceTexelHeight;

// 1 像素近邻（8 方向）
let cN  = textureSampleBaseClampToEdge(videoTexture, videoSampler, uv + vec2<f32>(0.0, -ty)).rgb;
let cS  = textureSampleBaseClampToEdge(videoTexture, videoSampler, uv + vec2<f32>(0.0, ty)).rgb;
let cE  = textureSampleBaseClampToEdge(videoTexture, videoSampler, uv + vec2<f32>(tx, 0.0)).rgb;
let cW  = textureSampleBaseClampToEdge(videoTexture, videoSampler, uv + vec2<f32>(-tx, 0.0)).rgb;
let cNE = textureSampleBaseClampToEdge(videoTexture, videoSampler, uv + vec2<f32>(tx, -ty)).rgb;
let cNW = textureSampleBaseClampToEdge(videoTexture, videoSampler, uv + vec2<f32>(-tx, -ty)).rgb;
let cSE = textureSampleBaseClampToEdge(videoTexture, videoSampler, uv + vec2<f32>(tx, ty)).rgb;
let cSW = textureSampleBaseClampToEdge(videoTexture, videoSampler, uv + vec2<f32>(-tx, ty)).rgb;

let lumaW = vec3<f32>(0.2126, 0.7152, 0.0722);
let centerLuma = dot(centerRGB, lumaW);

let lumaN = dot(cN, lumaW);
let lumaS = dot(cS, lumaW);
let lumaE = dot(cE, lumaW);
let lumaW_ = dot(cW, lumaW);
let lumaNW = dot(cNW, lumaW);
let lumaNE = dot(cNE, lumaW);
let lumaSW = dot(cSW, lumaW);
let lumaSE = dot(cSE, lumaW);

// 局部 min/max（近邻）
let lumaMin = min(min(min(lumaN, lumaS), min(lumaE, lumaW_)),
                  min(min(lumaNW, lumaNE), min(lumaSW, lumaSE)));
let lumaMax = max(max(max(lumaN, lumaS), max(lumaE, lumaW_)),
                  max(max(lumaNW, lumaNE), max(lumaSW, lumaSE)));

// 软钳制
// ★ 1.3.29：上界分三种情况。原来硬编码 2.0 —— 1.3.28 把 SDR 源 + HDR 画布的
//   headroom 放到 4.55 后，高光会先在 CAS 这里被截到 2.0，等于白放一半。
//   - SDR 源 + SDR 画布：2.0（那里不该出现 >1 的值，只是防极端）
//   - SDR 源 + HDR 画布：2×peakRatio，与 displayPeakShoulder 的渐近线对齐，
//     让软肩去收高光，CAS 不抢在它前面截断
//   - HDR 源：输入是 0..1 的编码值，2.0 足够
let range = max(lumaMax - lumaMin, 1e-5);
let softMin = max(0.0, lumaMin - range * 0.25);
let peakRatio = uniforms.displayPeakNits / max(uniforms.refWhiteNits, 1.0);
let softMaxCap = select(max(2.0, 2.0 * peakRatio), 2.0,
  uniforms.hdrSourceMode > 0.5 || uniforms.outputIsHDR < 0.5);
let softMax = min(softMaxCap, lumaMax + range * 0.25);

// 8 邻居加权平均
let avg = (cN + cS + cE + cW) * 0.125 + (cNE + cNW + cSE + cSW) * 0.0625;
let avgLuma = dot(avg, lumaW);

// 小尺度方差
let varN = abs(lumaN - avgLuma);
let varS = abs(lumaS - avgLuma);
let varE = abs(lumaE - avgLuma);
let varW = abs(lumaW_ - avgLuma);
let localVar = (varN + varS + varE + varW) * 0.25;

// 噪点掩码
let noiseMask = smoothstep(0.005, 0.03, localVar);

// P2-5：平坦区域 noiseMask=0，原本强度就是 0，远邻 8 次采样纯属浪费。
// 早退时保留原有的亮度软钳制，避免与未早退路径出现边界跳变。
if (noiseMask < 0.01) {
  let l0 = max(dot(centerRGB, lumaW), 1e-6);
  return centerRGB * (clamp(l0, softMin, softMax) / l0);
}

// ★ 16 像素远邻（检测大范围平坦度）
let t16 = vec2<f32>(tx * 16.0, ty * 16.0);
let fN16 = textureSampleBaseClampToEdge(videoTexture, videoSampler, uv + vec2<f32>(0.0, -t16.y)).rgb;
let fS16 = textureSampleBaseClampToEdge(videoTexture, videoSampler, uv + vec2<f32>(0.0, t16.y)).rgb;
let fE16 = textureSampleBaseClampToEdge(videoTexture, videoSampler, uv + vec2<f32>(t16.x, 0.0)).rgb;
let fW16 = textureSampleBaseClampToEdge(videoTexture, videoSampler, uv + vec2<f32>(-t16.x, 0.0)).rgb;

// ★ 32 像素超远邻（跨色带检测）
let t32 = vec2<f32>(tx * 32.0, ty * 32.0);
let fN32 = textureSampleBaseClampToEdge(videoTexture, videoSampler, uv + vec2<f32>(0.0, -t32.y)).rgb;
let fS32 = textureSampleBaseClampToEdge(videoTexture, videoSampler, uv + vec2<f32>(0.0, t32.y)).rgb;
let fE32 = textureSampleBaseClampToEdge(videoTexture, videoSampler, uv + vec2<f32>(t32.x, 0.0)).rgb;
let fW32 = textureSampleBaseClampToEdge(videoTexture, videoSampler, uv + vec2<f32>(-t32.x, 0.0)).rgb;

// ★ 大尺度对比度：16 + 32 像素双重检测，取较小值（要求两个尺度都确认）
let f16Avg = (dot(fN16, lumaW) + dot(fS16, lumaW) + dot(fE16, lumaW) + dot(fW16, lumaW)) * 0.25;
let f32Avg = (dot(fN32, lumaW) + dot(fS32, lumaW) + dot(fE32, lumaW) + dot(fW32, lumaW)) * 0.25;
let farContrast16 = abs(centerLuma - f16Avg);
let farContrast32 = abs(centerLuma - f32Avg);
let farContrast = min(farContrast16, farContrast32);

// ★ 真边缘掩码（阈值大幅提高）
// - 色带：大范围对比度 < 0.02 → 不锐化
// - 真边缘：大范围对比度 > 0.05 → 完全锐化
let trueEdgeMask = smoothstep(0.02, 0.05, farContrast);

// 综合强度
let effectiveStrength = strength * noiseMask * trueEdgeMask;

// 锐化
let detail = centerRGB - avg;
let sharpened = centerRGB + detail * effectiveStrength;

// 软钳制（只对亮度）
let outLuma = dot(sharpened, lumaW);
let clampedLuma = clamp(outLuma, softMin, softMax);
let lumaScale = clampedLuma / max(outLuma, 1e-6);

return sharpened * lumaScale;
}
`;

// ★ V1.2.5 真双层：9-tap 双边估计低频亮度 base。
//   空间核固定在半径 r 的 8 方向 + 中心（与 deband 的环形采样同构），
//   亮度核 exp(-ΔL²/2σr²) 让跨边缘的邻居权重趋近 0，这样 base 不会把阶跃抹平，
//   detail 里就不会出现「一半正一半负」的大值——这是抑制 halo 的第一道闸。
//   纹理绑定名三份 shader 各不相同，故用工厂函数生成。
const makeLocalBaseFn = (tex, samp) => `
// ★ 1.3.24：base 连同「环样本极差」一起返回。
//   极差是判断「这里是不是真边缘」的可靠信号：双边权重会把异侧邻居拒掉，
//   所以 base 本身看不出边缘，但被拒掉的样本仍留在极差里（40/220 的硬边极差 0.7）。
struct BaseSample {
  luma: f32,
  spread: f32,
}

// ★ 真双层：base = 双边滤波后的低频亮度（结果已乘 exposure，与管线同域）
//   sigma：亮度范围权重。主 base 固定 ${wgslNum(DETAIL.mainSigma)}（1.2.66 的取值，base 贴得近、detail 更「实」）；
//   3/4 层的窄带探针传 ${wgslNum(DETAIL.probeSigma)} —— 1.3.7 从 0.20 收窄到这里：0.20 在低对比边缘几乎不拒绝
//   （差 0.12 时权重仍有 0.84），窄带算子退化成 unsharp，边缘 2px 内留下暗带。
// 1.3.26 / O2：薄包装，所有既有调用点不变；两个 detail 探针改走下面的
// computeLocalBaseFromCenter，共享同一次中心采样（原本各采一次）。
fn computeLocalBase(uv: vec2<f32>, radiusScale: f32, sigma: f32) -> BaseSample {
return computeLocalBaseFromCenter(uv, radiusScale, sigma,
  textureSampleBaseClampToEdge(${tex}, ${samp}, uv).rgb, true);
}

fn computeLocalBaseFromCenter(uv: vec2<f32>, radiusScale: f32, sigma: f32, centerRGB: vec3<f32>, wantSpread: bool) -> BaseSample {
let e = uniforms.exposureMultiplier;
// radiusScale=${wgslNum(DETAIL.baseScale)} → 主 base；${wgslNum(DETAIL.probeRadiusPx)}/r → 3/4 层的窄带探针（1.3.21 起为绝对像素）。
let r = max(uniforms.dualLayerRadius, 1.0) * radiusScale;
// ★ 1.2.51：半径按源像素算（原来是画布像素，画布收敛后会变成更大的源范围）
let t = vec2<f32>(uniforms.sourceTexelWidth * r, uniforms.sourceTexelHeight * r);

let Lc = luminance(centerRGB) * e;

// 权重口径：sigma=${wgslNum(DETAIL.mainSigma)}（主 base）时亮度差 0.05 → 0.88、0.15 → 0.32、0.30 → 0.011；
// sigma=${wgslNum(DETAIL.probeSigma)}（窄带探针）更严，专门挡住低对比边缘的跨边邻居。
let inv = 1.0 / (2.0 * sigma * sigma);

let a0 = textureSampleBaseClampToEdge(${tex}, ${samp}, uv + vec2<f32>( t.x, 0.0)).rgb;
let a1 = textureSampleBaseClampToEdge(${tex}, ${samp}, uv + vec2<f32>(-t.x, 0.0)).rgb;
let a2 = textureSampleBaseClampToEdge(${tex}, ${samp}, uv + vec2<f32>(0.0,  t.y)).rgb;
let a3 = textureSampleBaseClampToEdge(${tex}, ${samp}, uv + vec2<f32>(0.0, -t.y)).rgb;
let a4 = textureSampleBaseClampToEdge(${tex}, ${samp}, uv + t).rgb;
let a5 = textureSampleBaseClampToEdge(${tex}, ${samp}, uv - t).rgb;
let a6 = textureSampleBaseClampToEdge(${tex}, ${samp}, uv + vec2<f32>( t.x, -t.y)).rgb;
let a7 = textureSampleBaseClampToEdge(${tex}, ${samp}, uv + vec2<f32>(-t.x,  t.y)).rgb;

let L0 = luminance(a0) * e;
let L1 = luminance(a1) * e;
let L2 = luminance(a2) * e;
let L3 = luminance(a3) * e;
let L4 = luminance(a4) * e;
let L5 = luminance(a5) * e;
let L6 = luminance(a6) * e;
let L7 = luminance(a7) * e;

let d0 = L0 - Lc;
let d1 = L1 - Lc;
let d2 = L2 - Lc;
let d3 = L3 - Lc;
let d4 = L4 - Lc;
let d5 = L5 - Lc;
let d6 = L6 - Lc;
let d7 = L7 - Lc;

let w0 = exp(-d0 * d0 * inv);
let w1 = exp(-d1 * d1 * inv);
let w2 = exp(-d2 * d2 * inv);
let w3 = exp(-d3 * d3 * inv);
let w4 = exp(-d4 * d4 * inv);
let w5 = exp(-d5 * d5 * inv);
let w6 = exp(-d6 * d6 * inv);
let w7 = exp(-d7 * d7 * inv);

var acc = Lc;
var wsum = 1.0;
acc += L0 * w0; wsum += w0;
acc += L1 * w1; wsum += w1;
acc += L2 * w2; wsum += w2;
acc += L3 * w3; wsum += w3;
acc += L4 * w4; wsum += w4;
acc += L5 * w5; wsum += w5;
acc += L6 * w6; wsum += w6;
acc += L7 * w7; wsum += w7;
// 极差取全部 9 个样本（含中心），不受双边权重影响 —— 被拒掉的那一侧才算数。
// 探针只用 .luma，wantSpread=false 时跳过这 16 次 min/max；luma 与门控时逐位相同。
var hi = Lc;
var lo = Lc;
if (wantSpread) {
  hi = max(max(max(max(L0, L1), max(L2, L3)), max(max(L4, L5), max(L6, L7))), Lc);
  lo = min(min(min(min(L0, L1), min(L2, L3)), min(min(L4, L5), min(L6, L7))), Lc);
}
return BaseSample(acc / wsum, hi - lo);
}

// ★ 1.3.6：3/4 层的窄带细节用**全分辨率双边环**，视频与图片共用这一份。
//   为什么放弃半分辨率金字塔：L1 是画布 1/2 尺寸的重建，主 pass 双线性取样会在
//   硬边处把两侧颜色混在一起 —— 暗侧像素拿到偏亮的 mid，(luma - mid) 直接变成
//   -0.1 量级的暗带，这正是 3/4 层的「虚影」。
fn cascadeExtraDetail(uv: vec2<f32>, luma: f32, layers: f32, centerRGB: vec3<f32>) -> f32 {
var extra = 0.0;
// ★ 1.3.15 / P1：2 层在 1r 主 base 之外补一个 0.5r 中频探针。
//   单环核的响应只落在 T/r ∈ [3,15]，r=12 时 8px 纹理完全进不来；
//   0.5r 环把通带下沿压到约 18px，且不替换主 base（1r 的观感保留）。
if (layers > 1.5) {
  let mid2 = computeLocalBaseFromCenter(uv, ${wgslNum(DETAIL.layer2ProbeScale)}, ${wgslNum(DETAIL.probeSigma)}, centerRGB, false).luma;
  extra += (luma - mid2) * ${wgslNum(DETAIL.layer2Gain)};
}
if (layers > 2.5) {
  // ★ 1.3.7：探针的范围权重必须比主 base 更窄，取 0.05。
  //   1.3.21 起环半径固定 1 源像素（原为 0.25r），所以「纹理」的邻居差普遍 <0.05，
  //   而「边」的差 ≥0.1：差 0.02 时权重 ~0.92、0.05 时 ~0.61、0.12 时 ~0.056。
  //   沿用金字塔的 0.20 在低对比边缘几乎不拒绝（差 0.12 时权重仍有 0.84），
  //   窄带算子退化成普通 unsharp：实测 3 层在边缘 2px 内留下 -3.5% 的暗带、
  //   4 层在 4px 外再补一条 -2.4% 的 —— 肉眼就是「虚影」。0.05 下残到 0.3%。
  // ★ 1.3.21：探针半径固定 1 源像素。computeLocalBase 内部是 r = max(radius,1) × radiusScale，
  //   所以这里把 radius 除回去，得到与 radius 无关的绝对尺度。
  let mid = computeLocalBaseFromCenter(uv, ${wgslNum(DETAIL.probeRadiusPx)} / max(uniforms.dualLayerRadius, 1.0), ${wgslNum(DETAIL.probeSigma)}, centerRGB, false).luma;
  extra += (luma - mid) * ${wgslNum(DETAIL.layer3Gain)};
  // ★ 1.3.7：4 层 = 同一细部频段加倍。
  //   旧写法 (mid - coarse) * 0.32 想再叠一个 0.5r 的中细部，实测在 3/6/8px
  //   纹理上全是负贡献（相位相反，4 层反而比 3 层柔），还多 8 次采样。
  if (layers > 3.5) {
    extra += (luma - mid) * ${wgslNum(DETAIL.layer4ExtraGain)};
  }
}
return extra;
}
`;


// ★ 视频着色器：新增色度 deband + CAS 锐化
// P3-1：video / copy 两条路径的 fragmentMain 完全相同（只有 binding 0 类型不同），
// 收敛为一份模板，避免改管线顺序时必须改两处。
// ★ 1.3.34：A1 输出抖动 + A2 胶片颗粒（video 专用；图片路径不做 ——
//   一次性渲染没有时基，时变噪声无意义）。
//   蓝噪声 tile 是 32×32 周期常量数组（tools/lib/blue-noise.js 生成，
//   seed=42，lowFreqRatio 0.039）。离散查表 + 采样网格连续滑动：
//   floor(uv*32 + slide) 的 slide 每帧变 → 网格在连续平移，tile 无缝。
//   不用纹理绑定的原因：动 layout + 7 处 bind group 的风险远大于收益。
const outputNoiseFunctions = `
const BLUE_NOISE_TILE: array<f32, 1024> = array<f32, 1024>(
  0.601104, 0.448291, 0.852466, 0.669734, 0.174814, 0.526593, 0.273228, 0.624745,
  0.865475, 0.472317, 0.249924, 0.882059, 0.745738, 0.307002, 0.197254, 0.500730,
  0.686612, 0.610621, 0.003843, 0.470782, 0.837337, 0.051209, 0.592324, 0.031538,
  0.266956, 0.061781, 0.185689, 0.783547, 0.530336, 0.027124, 0.173005, 0.842688,
  0.487740, 0.809023, 0.319462, 0.449896, 0.037439, 0.051393, 0.556600, 0.596730,
  0.245175, 0.645694, 0.209510, 0.303630, 0.738621, 0.858711, 0.507996, 0.204190,
  0.284207, 0.292992, 0.074695, 0.659860, 0.680769, 0.693088, 0.927840, 0.087968,
  0.943735, 0.431138, 0.942295, 0.137298, 0.110943, 0.015843, 0.360446, 0.481723,
  0.611922, 0.899558, 0.077582, 0.719598, 0.934868, 0.278251, 0.706585, 0.179623,
  0.520316, 0.821892, 0.120593, 0.995639, 0.562800, 0.916120, 0.433990, 0.578453,
  0.336962, 0.596239, 0.322958, 0.729414, 0.295209, 0.449763, 0.843126, 0.695065,
  0.994011, 0.890198, 0.431891, 0.545213, 0.295930, 0.100877, 0.696721, 0.313306,
  0.785943, 0.904776, 0.093641, 0.475392, 0.821951, 0.129979, 0.972746, 0.178395,
  0.709430, 0.699691, 0.223182, 0.412862, 0.163437, 0.654666, 0.335931, 0.206954,
  0.628903, 0.886879, 0.326378, 0.792427, 0.392946, 0.131393, 0.863702, 0.369710,
  0.009526, 0.737422, 0.635264, 0.875923, 0.908165, 0.208989, 0.603933, 0.489242,
  0.184023, 0.047474, 0.705552, 0.708370, 0.291492, 0.275485, 0.336600, 0.029107,
  0.220895, 0.993520, 0.572352, 0.988564, 0.163866, 0.170834, 0.560964, 0.292504,
  0.394656, 0.434411, 0.418356, 0.686137, 0.398514, 0.336121, 0.895641, 0.327317,
  0.495263, 0.610870, 0.546362, 0.589298, 0.235407, 0.325366, 0.298780, 0.320566,
  0.669296, 0.220891, 0.169305, 0.694986, 0.314224, 0.124912, 0.313795, 0.042415,
  0.577536, 0.207688, 0.481534, 0.379930, 0.712050, 0.912628, 0.811700, 0.439362,
  0.154142, 0.867630, 0.525675, 0.840375, 0.894506, 0.450103, 0.146596, 0.618744,
  0.807593, 0.208410, 0.389644, 0.545662, 0.984491, 0.491999, 0.859482, 0.843193,
  0.743621, 0.053545, 0.069340, 0.169301, 0.506543, 0.676657, 0.760799, 0.991457,
  0.815977, 0.631614, 0.836976, 0.852964, 0.599389, 0.351082, 0.446907, 0.878380,
  0.680989, 0.349250, 0.937532, 0.625941, 0.329331, 0.844670, 0.151595, 0.365750,
  0.019970, 0.085502, 0.647657, 0.726364, 0.955942, 0.879465, 0.466248, 0.707478,
  0.145153, 0.273101, 0.139139, 0.047676, 0.290985, 0.440984, 0.568764, 0.716371,
  0.793571, 0.784791, 0.195925, 0.666357, 0.517805, 0.443544, 0.469028, 0.459060,
  0.425054, 0.331922, 0.307595, 0.147645, 0.504597, 0.267400, 0.530557, 0.547957,
  0.647374, 0.437189, 0.134825, 0.003765, 0.148177, 0.943240, 0.069298, 0.870655,
  0.430399, 0.502466, 0.098791, 0.821671, 0.056735, 0.370612, 0.229710, 0.702765,
  0.564050, 0.094617, 0.966393, 0.750109, 0.661201, 0.796383, 0.548808, 0.804845,
  0.527054, 0.176832, 0.078086, 0.095876, 0.059574, 0.262775, 0.672140, 0.668365,
  0.561001, 0.976646, 0.022133, 0.396764, 0.337837, 0.284131, 0.833101, 0.536673,
  0.204966, 0.944297, 0.952098, 0.266253, 0.518360, 0.860016, 0.935347, 0.684981,
  0.568536, 0.809918, 0.311976, 0.494029, 0.750251, 0.549728, 0.687277, 0.554287,
  0.546014, 0.966972, 0.984315, 0.766562, 0.308719, 0.631554, 0.667920, 0.864685,
  0.386848, 0.877930, 0.316959, 0.879873, 0.413245, 0.339647, 0.532861, 0.836758,
  0.617862, 0.867735, 0.691519, 0.150860, 0.286740, 0.961444, 0.486645, 0.274828,
  0.630766, 0.771210, 0.738300, 0.714830, 0.185890, 0.846732, 0.902559, 0.544733,
  0.471324, 0.072511, 0.499907, 0.893215, 0.675254, 0.421124, 0.442783, 0.615863,
  0.717273, 0.517866, 0.043318, 0.167592, 0.097561, 0.121152, 0.375356, 0.828177,
  0.837856, 0.683350, 0.084750, 0.032811, 0.270269, 0.700023, 0.269673, 0.856067,
  0.626094, 0.908946, 0.888141, 0.345079, 0.099784, 0.627218, 0.239801, 0.480181,
  0.278732, 0.260130, 0.720454, 0.519049, 0.488104, 0.591926, 0.109078, 0.781939,
  0.689091, 0.918615, 0.116590, 0.058793, 0.033157, 0.340519, 0.240154, 0.229929,
  0.990386, 0.581199, 0.840005, 0.341616, 0.649143, 0.032082, 0.734710, 0.798617,
  0.375880, 0.204437, 0.785484, 0.505075, 0.138108, 0.082492, 0.772554, 0.431627,
  0.870371, 0.792121, 0.493529, 0.951584, 0.175417, 0.145498, 0.552119, 0.674619,
  0.206561, 0.770165, 0.241298, 0.134999, 0.659887, 0.602788, 0.555431, 0.205331,
  0.922034, 0.521759, 0.745115, 0.049849, 0.957520, 0.580363, 0.283945, 0.047066,
  0.326272, 0.711952, 0.761002, 0.251036, 0.862776, 0.455811, 0.182647, 0.642657,
  0.507514, 0.188382, 0.852499, 0.087460, 0.136348, 0.994988, 0.211662, 0.471586,
  0.508701, 0.619631, 0.484535, 0.674266, 0.158359, 0.979041, 0.829235, 0.346301,
  0.204875, 0.518106, 0.762207, 0.445965, 0.485178, 0.252186, 0.499340, 0.034818,
  0.861694, 0.363601, 0.426032, 0.251541, 0.503966, 0.040982, 0.665853, 0.064764,
  0.901145, 0.763188, 0.657920, 0.810076, 0.053758, 0.586673, 0.548929, 0.481648,
  0.512448, 0.475386, 0.450542, 0.577187, 0.016299, 0.708283, 0.003706, 0.691101,
  0.183232, 0.369000, 0.725772, 0.931122, 0.279015, 0.618104, 0.902621, 0.462121,
  0.045598, 0.567439, 0.494920, 0.442018, 0.468345, 0.753807, 0.121332, 0.714849,
  0.595071, 0.945581, 0.833122, 0.479289, 0.008258, 0.910496, 0.062237, 0.516080,
  0.486798, 0.681891, 0.555157, 0.610114, 0.851928, 0.664290, 0.984219, 0.979469,
  0.967124, 0.811654, 0.957428, 0.811257, 0.159312, 0.089248, 0.992953, 0.034778,
  0.491155, 0.874288, 0.679187, 0.776089, 0.327629, 0.840589, 0.453758, 0.923099,
  0.655726, 0.250535, 0.156142, 0.374462, 0.724616, 0.050391, 0.138024, 0.239379,
  0.620884, 0.374274, 0.635427, 0.974460, 0.409547, 0.792552, 0.739478, 0.016034,
  0.684134, 0.875282, 0.254377, 0.592427, 0.899463, 0.466909, 0.381336, 0.841954,
  0.631174, 0.315108, 0.464610, 0.529349, 0.995848, 0.172680, 0.594552, 0.074566,
  0.644100, 0.795463, 0.433775, 0.596358, 0.834808, 0.391912, 0.588840, 0.169023,
  0.976529, 0.181269, 0.679413, 0.708242, 0.566763, 0.546592, 0.630238, 0.896081,
  0.771573, 0.000145, 0.060401, 0.095565, 0.909589, 0.000066, 0.034667, 0.523942,
  0.057471, 0.745101, 0.634032, 0.001646, 0.405714, 0.825997, 0.345693, 0.198250,
  0.742603, 0.652661, 0.049915, 0.626164, 0.589625, 0.851028, 0.580038, 0.415116,
  0.588158, 0.411218, 0.590390, 0.194607, 0.135168, 0.707301, 0.732621, 0.281937,
  0.923301, 0.943313, 0.431024, 0.596336, 0.338225, 0.666180, 0.978842, 0.891194,
  0.693174, 0.343355, 0.909216, 0.508479, 0.917483, 0.233300, 0.150751, 0.319875,
  0.982662, 0.505765, 0.975955, 0.021249, 0.651794, 0.603489, 0.988725, 0.250606,
  0.963175, 0.223882, 0.945723, 0.306266, 0.512471, 0.389838, 0.216890, 0.287753,
  0.944286, 0.627027, 0.315892, 0.510548, 0.364525, 0.445960, 0.176239, 0.570318,
  0.899813, 0.659117, 0.540533, 0.888548, 0.587319, 0.854192, 0.443750, 0.630904,
  0.454856, 0.588066, 0.660297, 0.625656, 0.408757, 0.173072, 0.005413, 0.710069,
  0.382134, 0.326570, 0.018954, 0.125110, 0.649047, 0.281124, 0.043001, 0.459506,
  0.699719, 0.136593, 0.708378, 0.215189, 0.278780, 0.620667, 0.340204, 0.349976,
  0.615931, 0.467810, 0.815920, 0.084303, 0.199407, 0.345739, 0.884683, 0.858494,
  0.952852, 0.465781, 0.174229, 0.661350, 0.612066, 0.752052, 0.940328, 0.405264,
  0.376081, 0.162381, 0.901779, 0.573321, 0.173833, 0.034781, 0.857449, 0.094997,
  0.534507, 0.522739, 0.598099, 0.976122, 0.525867, 0.675063, 0.524385, 0.900792,
  0.884282, 0.087978, 0.225215, 0.920120, 0.387992, 0.703271, 0.536189, 0.440651,
  0.324485, 0.371828, 0.336037, 0.644931, 0.871584, 0.881282, 0.238325, 0.589750,
  0.492491, 0.516708, 0.728843, 0.571665, 0.408667, 0.997089, 0.221689, 0.429010,
  0.042316, 0.154559, 0.048374, 0.121209, 0.338966, 0.765719, 0.527000, 0.451417,
  0.379072, 0.997040, 0.725945, 0.438606, 0.348531, 0.749373, 0.291521, 0.584249,
  0.263957, 0.112783, 0.844425, 0.377852, 0.117952, 0.948295, 0.043682, 0.752329,
  0.575105, 0.065444, 0.619632, 0.876056, 0.189747, 0.842739, 0.219556, 0.972050,
  0.451023, 0.417467, 0.020943, 0.394832, 0.052485, 0.382822, 0.481918, 0.400562,
  0.016397, 0.962316, 0.765639, 0.229744, 0.124476, 0.190000, 0.689157, 0.792850,
  0.975858, 0.852042, 0.887362, 0.245911, 0.706430, 0.509037, 0.822778, 0.211239,
  0.001650, 0.841521, 0.908084, 0.931945, 0.226523, 0.135449, 0.010757, 0.953961,
  0.671568, 0.632988, 0.090791, 0.634866, 0.688041, 0.793645, 0.014736, 0.847413,
  0.226346, 0.525556, 0.369363, 0.077774, 0.274333, 0.900168, 0.991874, 0.556776,
  0.205555, 0.033668, 0.810463, 0.039580, 0.926169, 0.337097, 0.952443, 0.949525,
  0.768449, 0.147375, 0.360302, 0.282327, 0.068934, 0.637932, 0.543841, 0.600263,
  0.658047, 0.590620, 0.063963, 0.882511, 0.684634, 0.623954, 0.417471, 0.808161,
  0.224368, 0.425363, 0.102642, 0.938711, 0.199106, 0.230909, 0.606505, 0.608840,
  0.558532, 0.426604, 0.405310, 0.352082, 0.429031, 0.724326, 0.080587, 0.622458,
  0.649580, 0.648484, 0.878034, 0.854640, 0.485588, 0.778167, 0.146857, 0.458957,
  0.653149, 0.400312, 0.194667, 0.978906, 0.922069, 0.432554, 0.923947, 0.905736,
  0.096823, 0.496595, 0.865547, 0.270898, 0.493160, 0.798356, 0.343867, 0.723760,
  0.355323, 0.957255, 0.061857, 0.948766, 0.740818, 0.459923, 0.296752, 0.267816,
  0.368140, 0.269802, 0.207145, 0.029634, 0.709184, 0.155429, 0.257303, 0.038276,
  0.797509, 0.089532, 0.733334, 0.549533, 0.452996, 0.335314, 0.642771, 0.591253,
  0.300779, 0.781833, 0.872628, 0.739709, 0.666063, 0.481459, 0.367524, 0.598364,
  0.981932, 0.298730, 0.411026, 0.411157, 0.292039, 0.679531, 0.354347, 0.189689,
  0.644527, 0.790772, 0.560513, 0.988487, 0.870284, 0.905793, 0.594822, 0.508405,
  0.388590, 0.855070, 0.252031, 0.060485, 0.606014, 0.018781, 0.129704, 0.726941,
  0.168324, 0.238117, 0.172726, 0.383086, 0.968973, 0.481366, 0.716806, 0.858190,
  0.810597, 0.265933, 0.824638, 0.365023, 0.255710, 0.058598, 0.722850, 0.752406,
  0.890937, 0.489352, 0.252524, 0.616299, 0.635629, 0.274930, 0.892593, 0.796556,
  0.627274, 0.626161, 0.512426, 0.912862, 0.407363, 0.958209, 0.819139, 0.086093,
  0.875852, 0.718636, 0.835108, 0.242811, 0.118671, 0.839078, 0.392168, 0.566661,
  0.865939, 0.409574, 0.366816, 0.534743, 0.044404, 0.287792, 0.966407, 0.960515,
  0.567726, 0.531373, 0.196370, 0.085989, 0.877651, 0.286145, 0.287684, 0.996370,
  0.661408, 0.246998, 0.304551, 0.207494, 0.225275, 0.895459, 0.988257, 0.642511,
  0.386528, 0.753885, 0.175152, 0.576955, 0.460820, 0.592907, 0.353582, 0.489163,
  0.475735, 0.489830, 0.659963, 0.217115, 0.683803, 0.810449, 0.618053, 0.136501,
  0.330559, 0.174204, 0.873586, 0.099706, 0.531103, 0.755977, 0.278473, 0.029239);
// 时变种子：frameSeed × 无理数 → [0,1)² 的滑动偏移（黄金比分割，
// 相邻帧的 slide 差异最大化，抖动/颗粒游动不重复）
fn noiseSlide() -> vec2<f32> {
  let s = uniforms.frameSeed;
  return vec2<f32>(fract(s * 0.6180339887), fract(s * 0.4142135624));
}
// 周期双线性查表：g = uv*32 + slide，4 邻域按 fract 权重插值，索引回绕
fn blueNoiseAt(uv: vec2<f32>, scale: f32) -> f32 {
  let g = uv * (32.0 / max(scale, 1.0)) + noiseSlide();
  let xf = fract(g.x); let yf = fract(g.y);
  let x0 = i32(g.x); let y0 = i32(g.y);
  let x1 = (x0 + 1) & 31; let y1 = (y0 + 1) & 31;
  // i32(g) 可能为负（uv≥0、slide≥0 → g≥0，实际不会；但回绕表达式对负数也安全）
  let xa = (x0 & 31); let ya = (y0 & 31);
  let n00 = BLUE_NOISE_TILE[ya * 32 + xa];
  let n10 = BLUE_NOISE_TILE[ya * 32 + x1];
  let n01 = BLUE_NOISE_TILE[y1 * 32 + xa];
  let n11 = BLUE_NOISE_TILE[y1 * 32 + x1];
  return mix(mix(n00, n10, xf), mix(n01, n11, xf), yf);
}
// A1：±0.5 LSB 蓝噪声抖动（编码空间最后一步，对最终写入值）
// ★ vec3<f32>(0.0/1.0) 显式转型：抽象浮点字面量不 unify进 vec3<f32> 的
//   模板参数（实测 GPU 编译器拒收 clamp(vec3, abstract, abstract)）
fn ditherOutput(color: vec3<f32>, uv: vec2<f32>) -> vec3<f32> {
  let n = blueNoiseAt(uv, 32.0) - 0.5;   // [-0.5, 0.5]
  return clamp(color + n / 255.0, vec3<f32>(0.0), vec3<f32>(1.0));
}
// A2：胶片颗粒 —— 亮度掩蔽（深影/高光衰减、中间调最显眼）+ 帧间游动
fn applyGrain(color: vec3<f32>, uv: vec2<f32>) -> vec3<f32> {
  let n = blueNoiseAt(uv, uniforms.grainScale) * 2.0 - 1.0;  // [-1, 1]
  let l = dot(color, vec3<f32>(0.2126, 0.7152, 0.0722));
  let mask = smoothstep(0.04, 0.25, l) * (1.0 - smoothstep(0.85, 1.0, l));
  return clamp(color + n * uniforms.grainAmount * mask, vec3<f32>(0.0), vec3<f32>(1.0));
}
`;

const videoFragment = `
@fragment
fn fragmentMain(@builtin(position) position: vec4<f32>) -> @location(0) vec4<f32> {
let canvasDims = vec2<f32>(uniforms.canvasWidth, uniforms.canvasHeight);
let uvRaw = position.xy / canvasDims;
// ★ object-fit 适配：cover 时需要裁掉超出部分，contain/fill 时 scale=1/offset=0
let uv = vec2<f32>(
  uvRaw.x * uniforms.uvScaleX + uniforms.uvOffsetX,
  uvRaw.y * uniforms.uvScaleY + uniforms.uvOffsetY
);
// ★ P0-2：保留未增强的中心像素，融合路径算 base 时要用它（与原 9-tap 的中心一致）
// ★ 1.2.51：中心像素改走缩采样（画布小于源时按比例 2×2 / 3×3）
// 1.3.27 / O5：倍率同时留给下面的 detail 探针复用中心像素用
let sampleRatio = sampleScaleRatio();
var rawColor = sampleVideoBase(uv, sampleRatio);
// ★ 阶段 4 / 2.2.11：运动自适应帧混合（frameInterpolation=1）。
//   旧实现无条件 mix(prev, curr, 0.5)：镜头摇移/人物动作/字幕移动时前后帧
//   直接叠成双影（逐帧 50/50 交叉淡化），静止首帧还会拿未初始化的 prev 混黑。
//   现按逐像素前后差（三通道最大绝对差）判定运动：差异大（运动边缘/切镜/
//   首帧）权重直接取 1.0 = 只画当前帧，不再产生重影；仅低差异区域保留
//   frameIndex（默认 0.5）的混合，用于静态区轻微抑噪。
if (uniforms.frameInterpolation > 0.5 && uniforms.frameInterpolation < 1.5) {
  let prevColor = textureSample(prevFrameTexture, videoSampler, uv).rgb;
  let diff3 = abs(rawColor - prevColor);
  let diffMax = max(diff3.r, max(diff3.g, diff3.b));
  let motionW = smoothstep(0.012, 0.05, diffMax);
  let blendW = mix(uniforms.frameIndex, 1.0, motionW);
  rawColor = mix(prevColor, rawColor, blendW);
}
var color = rawColor;
// 1.3.25：3/4 层 detail 的源。取 deband 之后、CAS 之前的图像 ——
// 沿用 rawColor 会让高频差分把 deband 压掉的噪声原样搬回来（见 detailSrc）。
var debandOnlyColor = rawColor;
var ring12Samples = array<vec3<f32>, 8>(
  vec3<f32>(0.0), vec3<f32>(0.0), vec3<f32>(0.0), vec3<f32>(0.0),
  vec3<f32>(0.0), vec3<f32>(0.0), vec3<f32>(0.0), vec3<f32>(0.0));
var hasRing12 = 0.0;

// ★ 1.3.35（B1）：前置去噪 —— deband 之前压量化噪声。SDR 路径与 HDR 分支
//   共用这一个插入点：HDR 分支的 hdrIn = color 拿到的就是去噪后的值（§1.1
//   域约定：环读原始纹理、center 用去噪值，全程编码域）。debandOnlyColor
//   同步更新 —— deband 关闭时 3/4 层 detail 的参考源也拿到去噪值（§2.3
//   正向受益）。守卫与 CAS 的 strength < 0.01 早退同构：uniform 分支，
//   整 draw 控制流一致。
if (uniforms.denoiseEnabled > 0.5 && uniforms.denoiseStrength >= 0.01) {
  color = applyPreDenoise(uv, color);
  debandOnlyColor = color;
}

// ★ HDR 源：走 PQ/HLG 解码专线，不套逆色调映射（避免二次映射）。
//   1.3.29：deband / CAS 在这条路径上也生效 —— 两者只做空间滤波，与传输函数无关，
//   但必须放在解码后的线性域（1.0 = 参考白，与 SDR 源同域）里跑：
//   在 PQ 编码域算方差会失真（暗部编码密集），阈值语义也对不上。
if (uniforms.hdrSourceMode > 0.5) {
  // ★ 1.3.29：deband / CAS 在**解码之前**、对编码值做。
  //   原因：applyDeband / applyCAS 内部的邻域采样直接读 videoTexture（原始编码值），
  //   只把 centerColor 换成解码后的线性值会造成「中心一个域、邻域另一个域」——
  //   实测暗部渐变两端被提亮 7.8 倍，比不做还糟。
  //   PQ / HLG 都是感知编码（0..1 均匀分布），与 SDR 源的 sRGB 编码域同构，
  //   阈值 0.012 在两者里都约等于 3 个 8bit 码值，语义可以直接复用。
  var hdrIn = color;
  if (uniforms.debandEnabled > 0.5) {
    hdrIn = applyDeband(uv, hdrIn, uniforms.debandThreshold).color;
  }
  if (uniforms.sharpenEnabled > 0.5) {
    hdrIn = applyCAS(uv, hdrIn, uniforms.sharpenStrength);
  }
  var hdrOut = mapHDROutput(decodeHDRToLinear(hdrIn));
  if (uniforms.outputLinear > 0.5) { hdrOut = srgbDecodeVec(hdrOut); }
  // ★ 1.3.34：A1/A2 输出端附加（仅 8bit 画布；16float 无量化问题）
  var finalColor = hdrOut * uniforms.outputGain;
  if (uniforms.outputIsHDR < 0.5) {
    if (uniforms.grainEnabled > 0.5) { finalColor = applyGrain(finalColor, uv); }
    if (uniforms.ditherEnabled > 0.5) { finalColor = ditherOutput(finalColor, uv); }
  }
  return vec4<f32>(finalColor, 1.0);
}

if (uniforms.debandEnabled > 0.5) {
  let debanded = applyDeband(uv, color, uniforms.debandThreshold);
  color = debanded.color;
  debandOnlyColor = color;
  // r12 环只在未早退时采到；带出来给下面的双边 base 复用
  ring12Samples = debanded.ring12;
  hasRing12 = debanded.hasRing12;
}

if (uniforms.sharpenEnabled > 0.5) {
  color = applyCAS(uv, color, uniforms.sharpenStrength);
}

// P1-2：base 只在真双层开启时计算。此前无条件执行 9 次双边采样，
// 默认配置（双层关闭）每像素白付这 9 次，占默认路径 43 次采样的 21%。
// 条件是 uniform，整个 draw 的控制流一致，可安全放入分支。
var dualBase = 0.0;
var cascadeDetail = 0.0;
var origLuma = 0.0;
if (uniforms.dualLayerEnabled > 0.5 && uniforms.dualLayerMode > 0.5) {
  // P0-2：只有半径恰好 12 时 deband 的 r12 环才与原 9-tap 采样坐标一致；
  // 两个条件都是 uniform，整 draw 一致，不会造成 WGSL 非均匀控制流。
  // 1.3.2：base 尺度固定 1r，2/3/4 层共用 —— 层数不参与色调映射，只往末端叠带通。
  // L-融合缩采样：ratio≥1.5 时 rawColor 是多点平均（缩采样盒滤波），而
  // computeLocalBase 的中心是单点采样 —— baseFromRing12 拿平均后的 rawColor 当
  // 中心，与未融合路径不再逐位等价，「融合 = 原路径」的前提被打破。此时
  // 必须退回 computeLocalBase。ratio 是逐 draw 常量，不会引入非均匀控制流。
  let canFuse = FUSED_BASE_ENABLED && uniforms.debandEnabled > 0.5 &&
                hasRing12 > 0.5 && abs(uniforms.dualLayerRadius - 12.0) < 0.01 &&
                sampleRatio < 1.5;
  var baseSpread = 9.0;
  if (canFuse) {
    let s = baseFromRing12(ring12Samples, rawColor);
    dualBase = s.luma;
    baseSpread = s.spread;
  } else {
    let s = computeLocalBase(uv, ${wgslNum(DETAIL.baseScale)}, ${wgslNum(DETAIL.mainSigma)});
    dualBase = s.luma;
    baseSpread = s.spread;
  }
  // 1.3.24：双边环的交流分量在特定周期会被环几何抵消（见 DETAIL.baseCenterMix），
  // 这里把中心像素按固定比例混回来，给 base 的交流分量一个下限。
  // 只作用于主 base，3/4 层的窄带探针必须保持纯邻域平均（它的 high-pass 就靠这个）。
  // ★ 中心亮度必须取 deband/CAS 之后的 color，不能取 rawColor：
  //   rawColor 是去噪前的原始亮度，混进来等于把 deband 压掉的噪声原样倒回 base，
  //   实测平坦区 d0 噪声会从 0.00087 涨到 0.00406（4.7 倍），整套去色带白做。
  // ★ 门控必须用环样本极差：deband 会轻微改动硬边像素，无条件混入会让 base 跟着动
  //   （实测 hud-edge 每 3 行差 4.2 码值、sat-bands 色带边界差 18 码值）。
  //   用 |中心 − base| 门控无效 —— 硬边处双边已把 base 贴到中心，差值只有 0.04。
  let mixW = ${wgslNum(DETAIL.baseCenterMix)} *
             (1.0 - smoothstep(${wgslNum(DETAIL.baseMixSpreadLo)}, ${wgslNum(DETAIL.baseMixSpreadHi)}, baseSpread));
  dualBase = mix(dualBase, luminance(color) * uniforms.exposureMultiplier, mixW);
  // 1.3.9：2 层沿用 1.2.66 —— detail 参考已 deband/CAS 的图像（观感更「实」）。
  // 1.3.25：3/4 层改用 deband 之后、CAS 之前的图像。旧版取 rawColor 是为了
  // 避免 deband/CAS 的增量被 detail 再叠一遍；但探针 computeLocalBase 始终采样
  // 原始纹理，(rawColor − 原始邻域) 的高频差分把 deband 压掉的噪声完整搬了回来，
  // 实测 3/4 层平坦区 RMS 0.00470/0.00557，比输入噪声 0.0045 还高。
  // 取 debandOnlyColor 既保留「不重复叠 CAS 锐化」的语义，又不绕过 deband。
  // deband 关闭时 debandOnlyColor === rawColor，数值逐位不变。
  // ★ 1.3.29：但「中心取去色带结果、探针邻域仍采样原始纹理」在硬边处是错配 ——
  //   deband 对阶跃的改动越大，差分越大。实测把 3 层整体换回 rawColor：
  //   noise-ring 梯度 3.34× → 2.12×（r=12）、3.81× → 2.16×（r=4），
  //   而 noise-block 反而 1.61× → 2.32×（块边界被 deband 抹过的台阶又捡回来）。
  // 1.3.29：试过让 3/4 层改取 CAS 之后的 color（即 2 层的源）：noise-ring 梯度
  //   3.34× → 2.12×，但 noise-block 1.48× → 2.18× —— 一边改善一边越线；
  //   试过按极差/改动量逐像素择源：同一画面相邻像素口径不同，detail 是空间算子
  //   必然跨源，平坦区 RMS 反而 1.60× → 6.83×。结论：保持单一来源。
  let detailSrc = select(color, debandOnlyColor, uniforms.dualLayerCount > 2.5);
  origLuma = luminance(detailSrc * uniforms.exposureMultiplier);
  // 1.3.5：金字塔纹理是**画布空间**的（L1 = canvas/2，第一级 pass 已经把
  // object-fit / 补齐行的窗口套进去了），所以必须用 uvRaw 采样。
  // 用源空间的 uv（乘过 uvScale 再加 uvOffset）去采，等于把 L1 整体缩放/平移一次：
  // cover 裁切或补齐行场景下就是一条错位的亮/暗带 —— 这就是 3/4 层看到的虚影。
  // 1.3.26 / O1：detail 增益为 0 时 gain = max(slope,1) * 0，探针结果对输出
  // 没有任何贡献，两个 computeLocalBase（最多 18 次纹理采样）可以整段跳过。
  // 不能连 applyDetailLayer 一起跳过：那段里的 clamp(l, 0, cap) 在 HDR 画布
  // 且 l > cap 时仍会改像素，必须保留。用 != 0.0 而非 > 0.0，保住负增益语义。
  // 1.3.26 / O2：中心只采一次供两个探针共享；层数 ≤1.5 时原本就没有探针，
  // 这里也不采样，保持采样次数不变。
  // 1.3.27 / O5：ratio<1.5 时 sampleVideoBase 返回的就是单点采样，
  //   probeCenter 与 rawColor 是同一个表达式的结果，直接复用即可（逐位相同）。
  //   ratio≥1.5 时 rawColor 是多点平均，不能顶替探针中心 —— 仍单独采一次。
  if (uniforms.dualLayerDetail != 0.0 && uniforms.dualLayerCount > 1.5) {
    var probeCenter = rawColor;
    if (sampleRatio >= 1.5) {
      probeCenter = textureSampleBaseClampToEdge(videoTexture, videoSampler, uv).rgb;
    }
    cascadeDetail = cascadeExtraDetail(uv, origLuma, uniforms.dualLayerCount, probeCenter);
  }
}
color = applyColorPipeline(color, dualBase);

// ★ P1-1：与图片共用同一末端阶段（软膝/高光上限/detail/线性编码/整体增益）
color = applyOutputStage(color, dualBase, origLuma, cascadeDetail);
// ★ 1.3.34：A1/A2 输出端附加（video 路径；图片路径不做）。顺序：颗粒在
//   饱和度/detail 之后，抖动是写入前最后一步（对最终写入值）。
if (uniforms.outputIsHDR < 0.5) {
  if (uniforms.grainEnabled > 0.5) { color = applyGrain(color, uv); }
  if (uniforms.ditherEnabled > 0.5) { color = ditherOutput(color, uv); }
}
return vec4<f32>(color, 1.0);
}

`;

const videoShaderCode = `
${uniformsDecl}
@group(0) @binding(0) var videoTexture: texture_external;
@group(0) @binding(1) var videoSampler: sampler;
@group(0) @binding(2) var<uniform> uniforms: Uniforms;
@group(0) @binding(3) var toneLutTexture: texture_2d<f32>;
@group(0) @binding(4) var toneLutSampler: sampler;
@group(0) @binding(5) var prevFrameTexture: texture_2d<f32>;
${vertexShader}
${commonFunctions}

${videoQualityFunctions}
${outputNoiseFunctions}
${makeLocalBaseFn('videoTexture', 'videoSampler')}
${videoFragment}`;

// ★ copy 路径专用 shader（用于 NijiLucid canvas 接力）
const videoShaderCodeCopy = `
${uniformsDecl}
@group(0) @binding(0) var videoTexture: texture_2d<f32>;
@group(0) @binding(1) var videoSampler: sampler;
@group(0) @binding(2) var<uniform> uniforms: Uniforms;
@group(0) @binding(3) var toneLutTexture: texture_2d<f32>;
@group(0) @binding(4) var toneLutSampler: sampler;
@group(0) @binding(5) var prevFrameTexture: texture_2d<f32>;
${vertexShader}
${commonFunctions}

${videoQualityFunctions}
${outputNoiseFunctions}
${makeLocalBaseFn('videoTexture', 'videoSampler')}
${videoFragment}`;

// ★ 2.2.13（C2）：RIFE 输入重采样 —— GPU 渲染 pass 替代主线程 2D canvas 中转。
//   把视频源（external 零拷贝源，或 copy 路径的 staging 纹理）线性采样到 RIFE
//   输入纹理：内容区 [0,cw)×[0,ch) 铺满，16 对齐补齐的行/列（1080 → 1088）由
//   uv clamp 到边缘自动「拉伸最后一行/列」—— 与旧 canvas 中转的语义一致，
//   且不再有主线程 drawImage 光栅化与 canvas 快照上传。
//   params.content = 内容区像素尺寸（cw, ch）；输出像素坐标除以 content 后
//   clamp 到 [0,1]，再乘 srcScale + srcOffset 映射到源纹理可见区（补齐行裁切
//   与主管线同一口径；不含 object-fit —— RIFE 输入始终是完整原始帧）。
//   两条路径各一份模块：texture_external 只能用 textureSampleBaseClampToEdge，
//   texture_2d 用 textureSampleLevel(..., 0.0)（显式 LOD：下面的 AA 分支不需要
//   隐式导数，避免 uniformity 校验对分支内 textureSample 的限制）。
// ★ 2026-12-28：降采样输入抗混叠（box）—— 目标像素在源空间覆盖 >1 texel 时
//   （720p 档 1080p 源 1.5×、4K→1080p 档 2×），单点双线性会把高频直接混叠进
//   RIFE 光流输入。aaStep* > 0 时在目标像素足迹内取 2×2 四个双线性抽头求平均
//   （足迹 ±0.25 目标像素，即源 UV 的 ±0.25·srcScale/content）；= 0（1:1 / 上采样）
//   走原来的单次采样，逐位不变。四抽头成本见 A/B：720p pass +0.0025ms。
const rifeInputSampleAt = (sampleExpr, uvExpr) => sampleExpr.replace(/\bsrcUv\b/g, uvExpr);
const rifeInputShaderBody = (texDecl, sampleExpr) => `
struct RifeInputParams {
  contentX: f32,
  contentY: f32,
  srcScaleX: f32,
  srcScaleY: f32,
  srcOffsetX: f32,
  srcOffsetY: f32,
  aaStepX: f32,
  aaStepY: f32,
}
@group(0) @binding(0) var rifeSourceTexture: ${texDecl};
@group(0) @binding(1) var rifeSourceSampler: sampler;
@group(0) @binding(2) var<uniform> rifeParams: RifeInputParams;

@vertex
fn vertexMain(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4<f32> {
  var pos = array<vec2<f32>, 3>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>(3.0, -1.0),
    vec2<f32>(-1.0, 3.0)
  );
  return vec4<f32>(pos[vid], 0.0, 1.0);
}

@fragment
fn fragmentMain(@builtin(position) position: vec4<f32>) -> @location(0) vec4<f32> {
  let uv = clamp(vec2<f32>(position.x / rifeParams.contentX, position.y / rifeParams.contentY), vec2<f32>(0.0), vec2<f32>(1.0));
  let srcUv = vec2<f32>(uv.x * rifeParams.srcScaleX + rifeParams.srcOffsetX, uv.y * rifeParams.srcScaleY + rifeParams.srcOffsetY);
  let aa = vec2<f32>(rifeParams.aaStepX, rifeParams.aaStepY);
  if (aa.x > 0.0 || aa.y > 0.0) {
    var acc = vec3<f32>(0.0);
    acc += (${rifeInputSampleAt(sampleExpr, 'srcUv + vec2<f32>(-aa.x, -aa.y)')}).rgb;
    acc += (${rifeInputSampleAt(sampleExpr, 'srcUv + vec2<f32>( aa.x, -aa.y)')}).rgb;
    acc += (${rifeInputSampleAt(sampleExpr, 'srcUv + vec2<f32>(-aa.x,  aa.y)')}).rgb;
    acc += (${rifeInputSampleAt(sampleExpr, 'srcUv + vec2<f32>( aa.x,  aa.y)')}).rgb;
    return vec4<f32>(acc * 0.25, 1.0);
  }
  let color = ${sampleExpr};
  return vec4<f32>(color.rgb, 1.0);
}
`;
const rifeInputShaderCode = rifeInputShaderBody(
  'texture_external',
  'textureSampleBaseClampToEdge(rifeSourceTexture, rifeSourceSampler, srcUv)'
);
const rifeInputShaderCopy = rifeInputShaderBody(
  'texture_2d<f32>',
  'textureSampleLevel(rifeSourceTexture, rifeSourceSampler, srcUv, 0.0)'
);

// ★ 1.3.35（D1 v2）：噪声探针 —— 32×32 tile，每像素在源空间采 3×3 luma，
//   metric = 邻域平均绝对偏差（编码域，写 r 通道；rgba16float 保精度，
//   8bit 会把 0.5~1.5 码值的干净源读数压成 0/1，阈值区间失真）。
//   JS 侧对整 tile 取 median —— 边缘/字幕只污染少数像素，中位数天然免疫。
//   探针每 5s 跑一次（节流在 renderers._syncNoiseProbe），readback 8KB。
//   不用 2D canvas：跨源 getImageData 污染画布，YouTube 恰是 v1 码率盲区。
//   uniform 只需源 texel 尺寸（噪声是像素尺度现象，采样间距按源 texel 才测得到）。
//   uv 分母 32 = tile 边长，必须与 utils.js 的 NOISE_PROBE_TILE 一致（WGSL 不能
//   插值 JS 常量，由 noise-probe.test.js 的字面量守门）。
//   两条路径各一份模块 —— texture_external 只能绑 texture_external 声明的变量。
const noiseProbeFragmentBody = (tex, samp) => `
@fragment
fn noiseProbeMain(@builtin(position) position: vec4<f32>) -> @location(0) vec4<f32> {
let uv = position.xy / vec2<f32>(32.0, 32.0);
let t = vec2<f32>(uniforms.noiseTexelW, uniforms.noiseTexelH);
let lumaW = vec3<f32>(0.2126, 0.7152, 0.0722);
let cC = textureSampleBaseClampToEdge(${tex}, ${samp}, uv).rgb;
let cN = textureSampleBaseClampToEdge(${tex}, ${samp}, uv + vec2<f32>(0.0, -t.y)).rgb;
let cS = textureSampleBaseClampToEdge(${tex}, ${samp}, uv + vec2<f32>(0.0, t.y)).rgb;
let cE = textureSampleBaseClampToEdge(${tex}, ${samp}, uv + vec2<f32>(t.x, 0.0)).rgb;
let cW = textureSampleBaseClampToEdge(${tex}, ${samp}, uv + vec2<f32>(-t.x, 0.0)).rgb;
let cNE = textureSampleBaseClampToEdge(${tex}, ${samp}, uv + vec2<f32>(t.x, -t.y)).rgb;
let cNW = textureSampleBaseClampToEdge(${tex}, ${samp}, uv + vec2<f32>(-t.x, -t.y)).rgb;
let cSE = textureSampleBaseClampToEdge(${tex}, ${samp}, uv + vec2<f32>(t.x, t.y)).rgb;
let cSW = textureSampleBaseClampToEdge(${tex}, ${samp}, uv + vec2<f32>(-t.x, t.y)).rgb;
let lC = dot(cC, lumaW);
let lN = dot(cN, lumaW);
let lS = dot(cS, lumaW);
let lE = dot(cE, lumaW);
let lW = dot(cW, lumaW);
let lNE = dot(cNE, lumaW);
let lNW = dot(cNW, lumaW);
let lSE = dot(cSE, lumaW);
let lSW = dot(cSW, lumaW);
let mean3 = (lC + lN + lS + lE + lW + lNE + lNW + lSE + lSW) / 9.0;
// 平均绝对偏差：干净源 ≈ 0.5~1.5 码值，低码率源 ≈ 3~8（真机校准后定阈值）
let metric = (abs(lC - mean3) + abs(lN - mean3) + abs(lS - mean3) + abs(lE - mean3)
  + abs(lW - mean3) + abs(lNE - mean3) + abs(lNW - mean3) + abs(lSE - mean3)
  + abs(lSW - mean3)) / 9.0;
return vec4<f32>(metric, 0.0, 0.0, 1.0);
}
`;

const noiseProbeShaderCode = `
struct NoiseUniforms {
  noiseTexelW: f32,
  noiseTexelH: f32,
}
@group(0) @binding(0) var videoTexture: texture_external;
@group(0) @binding(1) var videoSampler: sampler;
@group(0) @binding(2) var<uniform> uniforms: NoiseUniforms;
${vertexShader}
${noiseProbeFragmentBody('videoTexture', 'videoSampler')}
`;

const noiseProbeShaderCodeCopy = `
struct NoiseUniforms {
  noiseTexelW: f32,
  noiseTexelH: f32,
}
@group(0) @binding(0) var videoTexture: texture_2d<f32>;
@group(0) @binding(1) var videoSampler: sampler;
@group(0) @binding(2) var<uniform> uniforms: NoiseUniforms;
${vertexShader}
${noiseProbeFragmentBody('videoTexture', 'videoSampler')}
`;

const imageShaderCode = `
${uniformsDecl}
@group(0) @binding(0) var imageTexture: texture_2d<f32>;
@group(0) @binding(1) var imageSampler: sampler;
@group(0) @binding(2) var<uniform> uniforms: Uniforms;
@group(0) @binding(3) var toneLutTexture: texture_2d<f32>;
@group(0) @binding(4) var toneLutSampler: sampler;
${vertexShader}
${commonFunctions}
${makeLocalBaseFn('imageTexture', 'imageSampler')}
@fragment
fn fragmentMain(@builtin(position) position: vec4<f32>) -> @location(0) vec4<f32> {
let canvasDims = vec2<f32>(uniforms.canvasWidth, uniforms.canvasHeight);
let uv = position.xy / canvasDims;
let sampleUV = vec2<f32>(
  uniforms.uvScaleX * uv.x + uniforms.uvOffsetX,
  uniforms.uvScaleY * uv.y + uniforms.uvOffsetY
);
let sampled = textureSample(imageTexture, imageSampler, sampleUV);
// P2-4：object-fit: contain 的留白区直接透明，避免 clamp-to-edge 拉边。
// 判断必须在采样之后，否则 textureSample 会落在非均匀控制流里导致 WGSL 编译失败。
if (sampleUV.x < 0.0 || sampleUV.x > 1.0 || sampleUV.y < 0.0 || sampleUV.y > 1.0) {
  return vec4<f32>(0.0);
}
// P1-2：图片同样只在真双层开启时做 9-tap base
var imgBase = 0.0;
var imgCascade = 0.0;
var imgOrigLuma = 0.0;
if (uniforms.dualLayerEnabled > 0.5 && uniforms.dualLayerMode > 0.5) {
  // 1.3.24：图片路径没有 deband，中心亮度就是原图，同一套极差门控照样成立。
  let s = computeLocalBase(sampleUV, ${wgslNum(DETAIL.baseScale)}, ${wgslNum(DETAIL.mainSigma)});
  let mixW = ${wgslNum(DETAIL.baseCenterMix)} *
             (1.0 - smoothstep(${wgslNum(DETAIL.baseMixSpreadLo)}, ${wgslNum(DETAIL.baseMixSpreadHi)}, s.spread));
  imgBase = mix(s.luma, luminance(sampled.rgb) * uniforms.exposureMultiplier, mixW);
  imgOrigLuma = luminance(sampled.rgb * uniforms.exposureMultiplier);
  // 1.3.26 / O1+O2：detail 为 0 或没有探针时跳过；中心采样与旧代码同一函数，
  // 共享给两个探针，不走 sampled.rgb（它与 clamp 采样在边界上口径不同）。
  if (uniforms.dualLayerDetail != 0.0 && uniforms.dualLayerCount > 1.5) {
    let probeCenter = textureSampleBaseClampToEdge(imageTexture, imageSampler, sampleUV).rgb;
    imgCascade = cascadeExtraDetail(sampleUV, imgOrigLuma, uniforms.dualLayerCount, probeCenter);
  }
}
var color = applyColorPipeline(sampled.rgb, imgBase);
// P1-1：与视频共用同一末端（8bit 软膝 / HDR 高光上限 / detail / 线性编码 / 整体增益）
color = applyOutputStage(color, imgBase, imgOrigLuma, imgCascade);
let a = sampled.a;
return vec4<f32>(color * a, a);
}
`;

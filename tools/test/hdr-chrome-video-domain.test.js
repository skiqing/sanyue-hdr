'use strict';
// HDR Chrome 视频采样预转换与校准探针防回归测试（2.2.44 真机标定结论）。
//
// 背景：在 HKC 27M2U-D 真 HDR 屏上用「已知尼特无损 HEVC Main10 标定条纹片」实测，
// Chrome 的 texture_external 与 copyExternalImageToTexture 对 PQ/HLG 视频返回的是：
//   sample = srgbEncode_signed( (inputBT2020 ? M_2020to709 : I) × 传输函数码值 RGB )
// 扩展若直接当原始 PQ/HLG 码做 EOTF，会把中灰解成数百 nit（发灰泛白）并让 auto 校准误降 SDR。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function loadRuntime() {
  const noop = () => {};
  class FakeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() { return []; }
  }
  const ctx = {
    console: { log: noop, info: noop, warn: noop, error: noop },
    Promise, Map, Set, WeakSet, WeakMap, Math, Object, Array, JSON,
    String, Number, Boolean, Error, TypeError, Float32Array, Uint16Array, Uint8Array, Date,
    setTimeout, clearTimeout, setInterval, clearInterval,
    document: {
      createElement: () => ({ style: {}, getContext: () => null }),
      querySelectorAll: () => [], querySelector: () => null,
      addEventListener: noop, body: null, documentElement: null,
    },
    window: {}, navigator: { platform: 'Win32', gpu: null },
    MutationObserver: FakeObserver, IntersectionObserver: FakeObserver,
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
    GPUBufferUsage: { UNIFORM: 1, COPY_DST: 2 }, GPUShaderStage: {}, GPUMapMode: { READ: 1 },
    VideoFrame: class { close() {} },
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  const bundle = [
    '../shared/settings-schema.js', 'core.js', 'shaders.js', 'utils.js', 'tone-lut.js',
    'shared-resources.js', 'base.js', 'video.js', 'image.js', 'managers.js',
  ].map((name) => read('src/content/' + name)).join('\n');
  vm.runInContext(
    bundle + '\nthis.__R = { VideoRenderer, U, UNIFORM_FLOATS, UNIFORM_BYTES };',
    ctx
  );
  return { R: ctx.__R, ctx };
}

function parseMat3Fn(src, fnName) {
  const start = src.indexOf('fn ' + fnName + '(');
  assert.ok(start >= 0, '找不到 WGSL 函数 ' + fnName);
  const m = src.slice(start, start + 700).match(/mat3x3<f32>\(([\s\S]*?)\)/);
  assert.ok(m, '函数 ' + fnName + ' 内未找到 mat3x3 定义');
  const nums = m[1].split(',').map((s) => Number(s.trim()));
  assert.equal(nums.length, 9, fnName + ' 矩阵元素数必须为 9');
  // WGSL 按列优先给参，转成「行优先」数组 r[row][col]
  return [
    [nums[0], nums[3], nums[6]],
    [nums[1], nums[4], nums[7]],
    [nums[2], nums[5], nums[8]],
  ];
}

const mulMat = (m, v) => m.map((r) => r[0] * v[0] + r[1] * v[1] + r[2] * v[2]);
const srgbDecSigned = (x) => {
  const a = Math.abs(x);
  const lin = a <= 0.04045 ? a / 12.92 : Math.pow((a + 0.055) / 1.055, 2.4);
  return x < 0 ? -lin : lin;
};
const pqEotf = (v) => {
  const m1 = 2610 / 16384, m2 = (2523 / 4096) * 128, c1 = 3424 / 4096, c2 = (2413 / 4096) * 32, c3 = (2392 / 4096) * 32;
  const p = Math.pow(Math.min(Math.max(v, 0), 1), 1 / m2);
  return Math.pow(Math.max(p - c1, 0) / Math.max(c2 - c3 * p, 1e-6), 1 / m1);
};
const hlgEotfScene = (v) => {
  const a = 0.17883277, b = 1 - 4 * a, c = 0.5 - a * Math.log(4 * a);
  const x = Math.min(Math.max(v, 0), 1);
  return x <= 0.5 ? (x * x) / 3 : (Math.exp((x - c) / a) + b) / 12;
};
const luma709 = (lin) => 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];

// 按 shaders.js decodeHDRToLinear 的同一步骤还原（矩阵常数直接取自真实 WGSL 源码）
function decodeLikeShader(sampleRgb, { inputBT2020, inputTransfer }, mats) {
  const sRgbDecoded = sampleRgb.map(srgbDecSigned);
  const code = inputBT2020 ? mulMat(mats.mInv, sRgbDecoded) : sRgbDecoded;
  let lin;
  if (inputTransfer < 1.5) {
    lin = code.map((c) => pqEotf(Math.max(c, 0)) * 10000);
  } else {
    lin = code.map((c) => { const e = hlgEotfScene(Math.max(c, 0)); return Math.pow(Math.max(e, 0), 1.2) * 1000; });
  }
  return inputBT2020 ? mulMat(mats.m, lin) : lin;
}

test('HDR 采样域：BT.2020→BT.709 与码域逆矩阵在真实 WGSL 中精确互逆', () => {
  const src = read('src/content/shaders.js');
  const m = parseMat3Fn(src, 'bt2020ToBt709');
  const mInv = parseMat3Fn(src, 'bt709ToBt2020Code');
  for (const basis of [[1, 0, 0], [0, 1, 0], [0, 0, 1], [0.3, 0.6, 0.2]]) {
    const back = mulMat(m, mulMat(mInv, basis));
    for (let i = 0; i < 3; i++) {
      assert.ok(Math.abs(back[i] - basis[i]) < 1e-5, `往返矩阵乘误差超限: ${back[i]} vs ${basis[i]}`);
    }
  }
  // decodeHDRToLinear 必须在 EOTF 之前逆 sRGB 与码域矩阵、在 EOTF 之后才做线性色域矩阵
  const s = src.indexOf('fn decodeHDRToLinear(');
  const e = src.indexOf('fn mapHDROutput(', s);
  const body = src.slice(s, e);
  const iSrgb = body.indexOf('srgbDecodeSignedExt(');
  const iInv = body.indexOf('bt709ToBt2020Code(');
  const iEotf = body.indexOf('pqToLinear(');
  const iLinMat = body.indexOf('bt2020ToBt709(');
  assert.ok(iSrgb >= 0 && iSrgb < iEotf, 'srgbDecodeSignedExt 必须先于 pqToLinear');
  assert.ok(iInv >= 0 && iInv < iEotf, 'bt709ToBt2020Code 必须先于 pqToLinear');
  assert.ok(iLinMat > iEotf, '线性域 bt2020ToBt709 必须在 PQ EOTF 之后');
});

test('HDR 采样域：真机实测标定条纹采样值（PQ 与 HLG）经解码还原真实尼特，旧直读法会严重失真', () => {
  const src = read('src/content/shaders.js');
  const mats = { m: parseMat3Fn(src, 'bt2020ToBt709'), mInv: parseMat3Fn(src, 'bt709ToBt2020Code') };

  // 来自 Chrome copyExternalImageToTexture 的真实回读均值（对应 10/50/100/203/500/1000 nit 标定灰阶）
  const pqMeasured = [
    [10, [0.5854, 0.5854, 0.5815]],
    [50, [0.6919, 0.6968, 0.6934]],
    [100, [0.7417, 0.7417, 0.7417]],
    [203, [0.7842, 0.7886, 0.7856]],
    [500, [0.8423, 0.8423, 0.8423]],
    [1000, [0.8823, 0.8823, 0.8823]],
  ];
  for (const [nits, sample] of pqMeasured) {
    const lin = decodeLikeShader(sample, { inputBT2020: true, inputTransfer: 1 }, mats);
    const gotLuma = luma709(lin);
    const relErr = Math.abs(gotLuma - nits) / nits;
    assert.ok(relErr < 0.03, `PQ ${nits}nit 实测还原亮度=${gotLuma.toFixed(2)}，相对误差 ${(relErr * 100).toFixed(2)}% 应 <3%`);
    // 反证：旧版把 sample 直接当 PQ 码值解码必然产生远大于真实值的亮度（>3 倍），测试具备抓虫能力
    const legacyNits = luma709(sample.map((v) => pqEotf(v) * 10000));
    assert.ok(legacyNits > nits * 3, `旧直读法应对 PQ ${nits}nit 高估 >3 倍，实测 legacy=${legacyNits.toFixed(0)}`);
  }

  // HLG 真机实测回读均值（对应 10/50/100/203/500/800/1000 nit）
  const hlgMeasured = [
    [10, [0.5415, 0.5415, 0.5415]],
    [50, [0.7339, 0.7339, 0.7339]],
    [100, [0.8159, 0.8159, 0.8159]],
    [203, [0.8789, 0.8823, 0.8799]],
    [500, [0.9507, 0.9536, 0.9517]],
    [800, [0.9858, 0.9858, 0.9858]],
  ];
  for (const [nits, sample] of hlgMeasured) {
    const lin = decodeLikeShader(sample, { inputBT2020: true, inputTransfer: 2 }, mats);
    const gotLuma = luma709(lin);
    const relErr = Math.abs(gotLuma - nits) / nits;
    assert.ok(relErr < 0.03, `HLG ${nits}nit 实测还原亮度=${gotLuma.toFixed(2)}，相对误差 ${(relErr * 100).toFixed(2)}% 应 <3%`);
  }

  // 纯色条纹（BT.2020 纯红 203nit，实测采样含负 G/B）：码域矩阵还原后原 BT.2020 线性通道不应暴涨
  const redSample = [0.9839, -0.2979, -0.1032];
  const redCode = mulMat(mats.mInv, redSample.map(srgbDecSigned));
  assert.ok(Math.abs(redCode[0] - 0.5807) < 0.02 && Math.abs(redCode[1]) < 0.02 && Math.abs(redCode[2]) < 0.02,
    `纯红码值应还原为 ≈[0.5807,0,0]，实际 ${redCode.map((x) => x.toFixed(4))}`);
});

test('校准探针 _probeFrameStatsLocked：用 UF_* 命名索引写 outputGain（不写错 dualLayerEnabled=36）并输出线性光', async () => {
  const { R } = loadRuntime();
  const { U } = R;
  // 锁死历史冲突事实：outputGain=32、dualLayerEnabled=36，两者绝不能混淆
  assert.equal(U.outputGain, 32, 'outputGain 应在索引 32');
  assert.equal(U.dualLayerEnabled, 36, 'dualLayerEnabled 应在索引 36');

  let capturedUniform = null;
  const probeTargetTex = { createView: () => ({}) };
  const fakeBuffer = {
    mapAsync: async () => {},
    getMappedRange: () => new ArrayBuffer(32 * 32 * 8), // 全零 → above=0
    unmap() {},
  };
  const device = {
    createBuffer: () => ({ destroy() {} }),
    createBindGroup: () => ({}),
    importExternalTexture: () => ({}),
    createCommandEncoder: () => ({
      beginRenderPass: () => ({ setPipeline() {}, setBindGroup() {}, draw() {}, end() {} }),
      copyTextureToBuffer() {},
      finish: () => ({}),
    }),
    queue: {
      writeBuffer: (_buf, _off, data) => { capturedUniform = Float32Array.from(data); },
      submit() {},
    },
  };
  const shared = {
    getProbePipeline: async () => ({}),
    getProbeTargets: () => ({ texture: probeTargetTex, buffer: fakeBuffer }),
    sampler: {},
    toneLut: { view: {}, sampler: {}, update: () => true },
    getExternalLayout: () => ({}),
    getCopyLayout: () => ({}),
  };
  const renderer = Object.create(R.VideoRenderer.prototype);
  Object.assign(renderer, {
    device, shared,
    settings: {
      mappingMode: 'power', powerCurve: { saturation: 1.4, exposure: 1.5 }, bt2446a: {},
      gamutMapping: 2, saturation: 1.4, outputGain: 0.7,
      deband: { enabled: true }, sharpen: { enabled: true },
      frameInterpolation: 1, dualLayer: { enabled: true, layers: 2 },
    },
    hdrMode: 1, useExternalTexture: true,
    probe: { bt2020: true },
    _probeUniform: null,
    _prevFrameView: () => null,
    destroyed: false, failed: false,
  });

  const stat = await renderer._probeFrameStatsLocked();
  assert.ok(stat && typeof stat.above === 'number' && stat.above >= 0, '应返回有效统计');
  assert.ok(capturedUniform, '必须向探针 uniform 缓冲写入数据');
  const u = capturedUniform;
  assert.equal(u[U.outputGain], 1, 'outputGain(32) 必须被设为 1');
  assert.equal(u[U.exposureMultiplier], 1, '纯测量曝光倍率必须重置为 1');
  assert.equal(u[U.gamutMapping], 0, '纯测量应关闭 gamutMapping（即使设置里为 2）');
  assert.equal(u[U.debandEnabled], 0, '纯测量应关闭 deband');
  assert.equal(u[U.sharpenEnabled], 0, '纯测量应关闭 sharpen');
  assert.equal(u[U.frameInterpolation], 0, '纯测量应关闭 frameInterpolation');
  assert.equal(u[U.outputLinear], 1, '探针应请求 outputLinear=1 线性光输出，使 l>1.6 为真线性亮度');
  assert.equal(u[U.dualLayerEnabled], 1, '纯测量不应篡改索引 36（dualLayerEnabled 保持 computeUniformData 原值）');
});

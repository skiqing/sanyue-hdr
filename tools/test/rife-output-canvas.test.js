'use strict';
// 2026-12-27: RIFE output-canvas fixes (regression tests).
// Fix 1: RIFE display UV must use _uvParamsFit (no external-pad window).
// Fix 2: sampleScaleRatio must use boundTexel* when a RIFE texture is bound.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const test = require('node:test');
const assert = require('node:assert/strict');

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
      querySelectorAll: () => [],
      querySelector: () => null,
      addEventListener: noop,
      removeEventListener: noop,
      body: null,
      documentElement: { dataset: {} },
    },
    window: {},
    navigator: { platform: 'Win32', gpu: null },
    performance: { now: () => Date.now() },
    getComputedStyle: () => ({ objectFit: 'contain' }),
    MutationObserver: FakeObserver,
    IntersectionObserver: FakeObserver,
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
    GPUBufferUsage: {}, GPUShaderStage: {}, GPUMapMode: {},
    GPUTextureUsage: { TEXTURE_BINDING: 1, COPY_DST: 2, STORAGE_BINDING: 4, RENDER_ATTACHMENT: 8, COPY_SRC: 16 },
    VideoFrame: class { close() {} },
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  const bundle = [
    '../shared/settings-schema.js', 'core.js', 'shaders.js', 'utils.js', 'tone-lut.js',
    'shared-resources.js', 'base.js', 'video.js',
  ].map((name) => read('src/content/' + name)).join('\n');
  vm.runInContext(
    bundle + '\nthis.__R = { VideoRenderer, HDRSettings, computeUniformData, U, UNIFORM_FLOATS };',
    ctx
  );
  return ctx.__R;
}

const near = (a, b, label) =>
  assert.ok(Math.abs(a - b) < 1e-6, label + ' expected ' + b + ', got ' + a);

function makeFake(R, overrides) {
  const writes = [];
  const settings = R.HDRSettings.deepClone(R.HDRSettings.DEFAULT_SETTINGS);
  settings.frameInterpolation = 2;
  const fake = Object.create(R.VideoRenderer.prototype);
  Object.assign(fake, {
    device: { queue: { writeBuffer: (buf, off, data) => writes.push(Array.from(data)) } },
    uniformBuffer: {},
    canvas: { width: 1920, height: 1080 },
    settings,
    video: { videoWidth: 1920, videoHeight: 1080 },
    probe: { padded: false, isHDR: false, bt2020: false },
    shared: null,
    hdrMode: 0,
    sourceIsHDR: false,
    canvasFormat: 'bgra8unorm',
    _srcW: 1920,
    _srcH: 1080,
    _texUsesTarget: false,
    _frameSeed: 0,
    _rifeDegraded: false,
    _rifeTexActive: false,
    _rifeTexW: 0,
    _rifeTexH: 0,
    _rifeContentW: 0,
    _rifeContentH: 0,
    lastUniformDataArray: new Float32Array(R.UNIFORM_FLOATS),
    lastUniformData: null,
    _uvParams: null,
    _uvParamsFit: null,
    _rifeUvOut: null,
  }, overrides || {});
  fake._writes = writes;
  return fake;
}

function update(fake) {
  fake.lastUniformData = null;
  fake._updateUniformBuffer(true);
  return fake.lastUniformDataArray;
}

const PAD_1080 = { scaleX: 1, scaleY: 1080 / 1088, offsetX: 0, offsetY: 8 / 1088 };
const FIT_PLAIN = { scaleX: 1, scaleY: 1, offsetX: 0, offsetY: 0 };

test('fix1: RIFE display UV drops pad window (1080p external source)', () => {
  const R = loadRuntime();
  const fake = makeFake(R, {
    _uvParams: PAD_1080,
    _uvParamsFit: FIT_PLAIN,
    _rifeTexActive: true,
    _rifeTexW: 1920,
    _rifeTexH: 1088,
    _rifeContentW: 1920,
    _rifeContentH: 1080,
    canvas: { width: 1920, height: 1080 },
  });
  const out = update(fake);
  near(out[R.U.uvScaleY], 1080 / 1088, 'RIFE scaleY must be ky only');
  near(out[R.U.uvOffsetY], 0, 'RIFE offsetY must not re-apply topUV');
  near(out[R.U.uvScaleX], 1, 'scaleX unchanged');
});

test('fix1: 1080p to 720p tier has ky=1 and no residual pad crop', () => {
  const R = loadRuntime();
  const fake = makeFake(R, {
    _uvParams: PAD_1080,
    _uvParamsFit: FIT_PLAIN,
    _rifeTexActive: true,
    _rifeTexW: 1280,
    _rifeTexH: 720,
    _rifeContentW: 1280,
    _rifeContentH: 720,
    canvas: { width: 1280, height: 720 },
  });
  const out = update(fake);
  near(out[R.U.uvScaleY], 1, '720p mid has no pad rows');
  near(out[R.U.uvOffsetY], 0, 'no topUV offset');
  const nonRife = makeFake(R, {
    _uvParams: PAD_1080,
    _rifeTexActive: false,
    canvas: { width: 1280, height: 720 },
  });
  const out2 = update(nonRife);
  near(out2[R.U.uvScaleY], 1080 / 1088, 'non-RIFE keeps pad window');
  near(out2[R.U.uvOffsetY], 8 / 1088, 'non-RIFE keeps topUV offset');
});

test('fix1: object-fit params survive while pad window is dropped', () => {
  const R = loadRuntime();
  const fake = makeFake(R, {
    _uvParams: { scaleX: 0.8, scaleY: 1080 / 1088, offsetX: 0.1, offsetY: 8 / 1088 },
    _uvParamsFit: { scaleX: 0.8, scaleY: 1, offsetX: 0.1, offsetY: 0 },
    _rifeTexActive: true,
    _rifeTexW: 1920,
    _rifeTexH: 1088,
    _rifeContentW: 1920,
    _rifeContentH: 1080,
  });
  const out = update(fake);
  near(out[R.U.uvScaleX], 0.8, 'cover scaleX kept');
  near(out[R.U.uvOffsetX], 0.1, 'cover offsetX kept');
  near(out[R.U.uvScaleY], 1080 / 1088, 'scaleY = fit(1) * ky');
  near(out[R.U.uvOffsetY], 0, 'no topUV offset');
});
test('fix2: 4K to 1080p tier at 1920x1080 canvas has ratio 1.0', () => {
  const R = loadRuntime();
  const fake = makeFake(R, {
    _srcW: 3840,
    _srcH: 2160,
    video: { videoWidth: 3840, videoHeight: 2160 },
    canvas: { width: 1920, height: 1080 },
    _uvParams: FIT_PLAIN,
    _uvParamsFit: FIT_PLAIN,
    _rifeTexActive: true,
    _rifeTexW: 1920,
    _rifeTexH: 1088,
    _rifeContentW: 1920,
    _rifeContentH: 1080,
  });
  const out = update(fake);
  near(out[R.U.sourceTexelWidth], 1 / 3840, 'sourceTexel kept');
  near(out[R.U.boundTexelWidth], 1 / 1920, 'boundTexelWidth');
  near(out[R.U.boundTexelHeight], 1 / 1088, 'boundTexelHeight');
  const rx = (out[R.U.uvScaleX] / 1920) / out[R.U.boundTexelWidth];
  const ry = (out[R.U.uvScaleY] / 1080) / out[R.U.boundTexelHeight];
  near(rx, 1, 'X ratio 1.0');
  near(ry, 1, 'Y ratio 1.0');
  const oldRx = (out[R.U.uvScaleX] / 1920) / out[R.U.sourceTexelWidth];
  near(oldRx, 2, 'old formula would give 2.0');
});
test('fix2: 1080p to 720p tier at 1280x720 canvas has ratio 1.0', () => {
  const R = loadRuntime();
  const fake = makeFake(R, {
    canvas: { width: 1280, height: 720 },
    _uvParams: PAD_1080,
    _uvParamsFit: FIT_PLAIN,
    _rifeTexActive: true,
    _rifeTexW: 1280,
    _rifeTexH: 720,
    _rifeContentW: 1280,
    _rifeContentH: 720,
  });
  const out = update(fake);
  near(out[R.U.boundTexelWidth], 1 / 1280, 'boundTexelWidth');
  near(out[R.U.boundTexelHeight], 1 / 720, 'boundTexelHeight');
  const rx = (out[R.U.uvScaleX] / 1280) / out[R.U.boundTexelWidth];
  const ry = (out[R.U.uvScaleY] / 720) / out[R.U.boundTexelHeight];
  near(rx, 1, 'X ratio 1.0');
  near(ry, 1, 'Y ratio 1.0');
  const oldRx = (out[R.U.uvScaleX] / 1280) / out[R.U.sourceTexelWidth];
  near(oldRx, 1.5, 'old formula would give 1.5');
});
test('fix2: inactive/degraded leave boundTexel 0 and keep pad uv', () => {
  const R = loadRuntime();
  const off = makeFake(R, { _rifeTexActive: false, _uvParams: PAD_1080 });
  const out = update(off);
  near(out[R.U.boundTexelWidth], 0, 'inactive boundTexelWidth');
  near(out[R.U.boundTexelHeight], 0, 'inactive boundTexelHeight');
  near(out[R.U.sourceTexelWidth], 1 / 1920, 'sourceTexel still source');
  near(out[R.U.uvScaleY], 1080 / 1088, 'pad window kept when inactive');
  const deg = makeFake(R, {
    _rifeDegraded: true, _rifeTexActive: true,
    _rifeTexW: 1920, _rifeTexH: 1088, _rifeContentW: 1920, _rifeContentH: 1080,
    _uvParams: PAD_1080, _uvParamsFit: FIT_PLAIN,
  });
  const out2 = update(deg);
  near(out2[R.U.boundTexelWidth], 0, 'degraded boundTexelWidth');
  near(out2[R.U.uvScaleY], 1080 / 1088, 'degraded back to pad uv');
});
test('utils: computeUniformData writes boundTexel fields, 0 default', () => {
  const R = loadRuntime();
  const settings = R.HDRSettings.deepClone(R.HDRSettings.DEFAULT_SETTINGS);
  const out = new Float32Array(R.UNIFORM_FLOATS);
  R.computeUniformData(settings, 1280, 720, 1 / 1280, 1 / 720, 0, null, out, {});
  near(out[R.U.boundTexelWidth], 0, 'default X 0');
  near(out[R.U.boundTexelHeight], 0, 'default Y 0');
  R.computeUniformData(settings, 1280, 720, 1 / 1280, 1 / 720, 0, null, out, {
    boundTexelWidth: 1 / 1280, boundTexelHeight: 1 / 720,
  });
  near(out[R.U.boundTexelWidth], 1 / 1280, 'explicit X');
  near(out[R.U.boundTexelHeight], 1 / 720, 'explicit Y');
});
test('contract: shader uses boundTexel with 0 fallback', () => {
  const shaders = read('src/content/shaders.js');
  const fs0 = shaders.indexOf('const UNIFORM_FIELDS = [');
  const fs1 = shaders.indexOf('const U = Object.fromEntries');
  assert.match(shaders.slice(fs0, fs1), /'boundTexelWidth', 'boundTexelHeight'/);
  const a = shaders.indexOf('fn sampleScaleRatio() -> f32 {');
  const b = shaders.indexOf('fn sampleVideoBase(uv: vec2<f32>, ratio: f32)');
  const fn = shaders.slice(a, b);
  assert.match(fn, /select\(uniforms\.sourceTexelWidth, uniforms\.boundTexelWidth, uniforms\.boundTexelWidth > 0\.0\)/);
  assert.match(fn, /select\(uniforms\.sourceTexelHeight, uniforms\.boundTexelHeight, uniforms\.boundTexelHeight > 0\.0\)/);
});
test('contract: video.js fit params saved before pad and used under RIFE', () => {
  const src = read('src/content/video.js');
  const a = src.indexOf('this._uvParamsFit = {');
  const b = src.indexOf('const pad = this._externalPad();');
  assert.ok(a > 0 && b > a, 'fit saved before pad is applied');
  assert.match(src, /const fit = this\._uvParamsFit \|\| uv;/);
  assert.match(src, /x\.boundTexelWidth = rifeBound \? 1 \/ this\._rifeTexW : 0;/);
});

// 2026-12-28: T1 real-machine supplement. `_updateCanvasSize` computes `_uvParams` /
// `_uvParamsFit` from `_externalPad()`; the earlier tests injected those by hand.
// These drive the real layout -> uniform chain for the two pad-probe outcomes:
//   0 rows   (Chrome 159 / T1: uv scaleY = 1, old & new identical)
//   8 rows   (coded 1088: uv scaleY = visScale, old code double-cropped)

function layoutFake(R, overrides) {
  const fake = makeFake(R, Object.assign({
    useExternalTexture: true,
    canvas: { style: {}, width: 1920, height: 1080 },
    container: { getBoundingClientRect: () => ({ left: 0, top: 0, width: 1920, height: 1080 }) },
    video: {
      videoWidth: 1920, videoHeight: 1080,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 1920, height: 1080 }),
      clientLeft: 0, clientTop: 0, clientWidth: 1920, clientHeight: 1080,
    },
    pipeline: null,
    _padUV: null,
    _padProbeState: 'done',
    _extPad: null,
    _rifeTexActive: true,
    _rifeTexW: 1920,
    _rifeTexH: 1088,
    _rifeContentW: 1920,
    _rifeContentH: 1080,
  }, overrides || {}));
  fake._maybeProbePad = () => {};
  fake._getTargetSize = () => ({ width: 1920, height: 1080 });
  fake._configureCanvas = () => {};
  fake._requestRepaint = () => {};
  return fake;
}

test('fix1/T1: pad probe reports 0 rows (old uv scaleY=1) -> RIFE UV equals old formula', () => {
  const R = loadRuntime();
  const fake = layoutFake(R, { _padUV: null, _padProbeState: 'done' });
  fake._updateCanvasSize();

  // Reproduce the T1 state: external 1080p source, probe measured 0 padding rows.
  const pad = fake._externalPad();
  assert.equal(pad.measured, true);
  assert.equal(pad.top, 0);
  assert.equal(pad.bottom, 0);
  near(fake._uvParams.scaleY, 1, 'T1 precondition: _uvParams.scaleY = 1');
  near(fake._uvParams.offsetY, 0, 'T1 precondition: _uvParams.offsetY = 0');
  near(fake._uvParamsFit.scaleY, 1, '_uvParamsFit.scaleY = 1');
  near(fake._uvParamsFit.offsetY, 0, '_uvParamsFit.offsetY = 0');

  const out = update(fake);
  near(out[R.U.uvScaleX], 1, 'RIFE scaleX');
  near(out[R.U.uvScaleY], 1080 / 1088, 'RIFE scaleY = fit(1) * ky');
  near(out[R.U.uvOffsetY], 0, 'RIFE offsetY = 0');

  // With no pad detected the legacy formula (uv * k) is identical -> old/new match,
  // which is exactly why T1 showed no difference on Chrome 159.
  const ky = fake._rifeContentH / fake._rifeTexH;
  near(fake._uvParams.scaleY * ky, out[R.U.uvScaleY], 'legacy formula identical when pad = 0');
});

test('fix1/T1: pad probe detects 8 bottom rows -> fit saved first, RIFE UV stays ky (no double crop)', () => {
  const R = loadRuntime();
  const fake = layoutFake(R, {
    _padUV: { top: 0, bottom: 8 / 1088 },
    _padProbeState: 'done',
  });
  fake._updateCanvasSize();

  const pad = fake._externalPad();
  assert.equal(pad.measured, true);
  assert.equal(pad.texH, 1088);
  assert.equal(pad.bottom, 8);
  // non-RIFE path applies the pad window (visible rows only)
  near(fake._uvParams.scaleY, 1080 / 1088, 'pad window: scaleY = visScale');
  near(fake._uvParams.offsetY, 0, 'pad window: offsetY = topUV (0)');
  // fit snapshot taken before the pad window is applied
  near(fake._uvParamsFit.scaleY, 1, '_uvParamsFit saved before pad');
  near(fake._uvParamsFit.offsetY, 0, '_uvParamsFit offsetY');

  const out = update(fake);
  near(out[R.U.uvScaleY], 1080 / 1088, 'RIFE scaleY = ky only, not visScale * ky');
  near(out[R.U.uvOffsetY], 0, 'RIFE offsetY = 0');

  // Legacy behaviour would have multiplied visScale * ky = (1080/1088)^2.
  const ky = fake._rifeContentH / fake._rifeTexH;
  const legacy = fake._uvParams.scaleY * ky;
  near(legacy, (1080 / 1088) * (1080 / 1088), 'legacy double crop');
  assert.ok(legacy < out[R.U.uvScaleY] - 1e-4, 'new scaleY is strictly larger than legacy');

  // RIFE off: pad window is still the right UV for the external texture.
  fake._rifeTexActive = false;
  const outOff = update(fake);
  near(outOff[R.U.uvScaleY], 1080 / 1088, 'non-RIFE keeps pad window');
  near(outOff[R.U.uvOffsetY], 0, 'non-RIFE keeps topUV offset');
  near(outOff[R.U.boundTexelWidth], 0, 'non-RIFE boundTexelWidth = 0');
});

test('fix1/T1: top pad rows are not re-applied to RIFE offset', () => {
  const R = loadRuntime();
  const fake = layoutFake(R, {
    _padUV: { top: 8 / 1088, bottom: 0 },
    _padProbeState: 'done',
  });
  fake._updateCanvasSize();

  near(fake._uvParams.scaleY, 1080 / 1088, 'pad window scaleY');
  near(fake._uvParams.offsetY, 8 / 1088, 'pad window offsetY = topUV');
  near(fake._uvParamsFit.offsetY, 0, 'fit offsetY stays 0');

  const out = update(fake);
  near(out[R.U.uvScaleY], 1080 / 1088, 'RIFE scaleY = ky');
  near(out[R.U.uvOffsetY], 0, 'RIFE offsetY does not re-apply topUV');
});

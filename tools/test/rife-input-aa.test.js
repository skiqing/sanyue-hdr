'use strict';
// 2026-12-28: RIFE input downscale anti-aliasing (2x2 box in rifeInputShader).
// Covers: shader box branch + linear fallback, JS gate (downscale only),
// UBO packing/keying of aaStepX/aaStepY, and both input paths passing the step.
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
      documentElement: { dataset: {}, getAttribute: () => null },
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
    bundle + '\nthis.__R = { VideoRenderer, HDRSettings, computeUniformData, U, UNIFORM_FLOATS,'
      + ' rifeInputShaderCode, rifeInputShaderCopy };',
    ctx
  );
  return ctx.__R;
}

const near = (a, b, label) =>
  assert.ok(Math.abs(a - b) < 1e-9, label + ' expected ' + b + ', got ' + a);

test('AA 行为：仅降采样给 ±0.25 目标像素的 box 步长，1:1/上采样为 0', () => {
  const R = loadRuntime();
  const aa = R.VideoRenderer.prototype._rifeInputAa;

  // 1080p → 720p 档（cw×ch = 1280×720）：源空间 ±0.375 texel，四抽头覆盖 1.5 texel 足迹
  let step = aa.call({ _rifeDownscaleFactor: 2 / 3 }, 1280, 720, 1, 1);
  near(step[0], 0.25 / 1280, 'aa.x');
  near(step[1], 0.25 / 720, 'aa.y');
  near(step[0] * 1920, 0.375, 'x tap offset in source texels');
  near(step[1] * 1080, 0.375, 'y tap offset in source texels');

  // 4K → 1080p 档（1920×1080）：±0.5 源 texel → 抽头落在 2×2 源像素中心（精确整像素平均）
  step = aa.call({ _rifeDownscaleFactor: 0.5 }, 1920, 1080, 1, 1);
  near(step[0] * 3840, 0.5, '4K x tap on pixel centers');
  near(step[1] * 2160, 0.5, '4K y tap on pixel centers');

  // 纵向 pad 的 sy 一并缩放
  step = aa.call({ _rifeDownscaleFactor: 0.5 }, 1280, 720, 1, 0.9);
  near(step[1], 0.25 * 0.9 / 720, 'sy included');

  // 1:1 / 非法尺寸 → 0（走原单次采样，逐位不变）
  for (const f of [1, 1.5, 0]) {
    const z = aa.call({ _rifeDownscaleFactor: f }, 1920, 1080, 1, 1);
    assert.ok(z[0] === 0 && z[1] === 0, 'factor ' + f + ' must stay linear');
  }
  const z0 = aa.call({ _rifeDownscaleFactor: 0.5 }, 0, 1080, 1, 1);
  assert.ok(z0[0] === 0 && z0[1] === 0, 'cw=0 guard');
});

test('AA 行为：UBO 写入 data[6..7]、键控含 aa、缺省 0', () => {
  const R = loadRuntime();
  const write = R.VideoRenderer.prototype._rifeInputWriteUbo;
  const writes = [];
  const stub = {
    _rifeInUboKey: '',
    _rifeInUboData: null,
    device: { queue: { writeBuffer: (buf, off, data) => writes.push(Array.from(data)) } },
  };

  // 1:1 路径缺省 aa = 0
  write.call(stub, {}, 1920, 1080, 1, 1, 0, 0);
  assert.equal(writes.length, 1, 'first write');
  assert.equal(writes[0].length, 8, '8 f32 slots');
  assert.equal(writes[0][6], 0, 'default aaX 0');
  assert.equal(writes[0][7], 0, 'default aaY 0');

  // 同参数再写 → 键命中跳过
  write.call(stub, {}, 1920, 1080, 1, 1, 0, 0);
  assert.equal(writes.length, 1, 'unchanged params skip write');

  // 降采样步长写入 data[6..7]
  write.call(stub, {}, 1280, 720, 1, 1, 0, 0, 0.25 / 1280, 0.25 / 720);
  assert.equal(writes.length, 2, 'aa changed => rewrite');
  near(writes[1][6], 0.25 / 1280, 'data[6] = aaX');
  near(writes[1][7], 0.25 / 720, 'data[7] = aaY');
  assert.equal(writes[1][0], 1280, 'data[0] = cw');
  assert.equal(writes[1][1], 720, 'data[1] = ch');

  // 同 content/scale、仅 aa 从 0 变非 0 → 键不同必须重写（档位切换时不能漏写）
  stub._rifeInUboKey = '';
  write.call(stub, {}, 1280, 720, 1, 1, 0, 0, 0, 0);
  write.call(stub, {}, 1280, 720, 1, 1, 0, 0, 0.25 / 1280, 0.25 / 720);
  assert.equal(writes.length, 4, 'aa part of key');
});

test('AA 源码：shader 四抽头 box + 单次回退，两种源纹理变体各自合法', () => {
  const R = loadRuntime();
  for (const [name, code] of [['external', R.rifeInputShaderCode], ['copy', R.rifeInputShaderCopy]]) {
    assert.ok(code.includes('aaStepX: f32,') && code.includes('aaStepY: f32,'), name + ' struct aa fields');
    assert.ok(code.includes('if (aa.x > 0.0 || aa.y > 0.0) {'), name + ' uniform branch on aa step');
    for (const uv of [
      'srcUv + vec2<f32>(-aa.x, -aa.y)',
      'srcUv + vec2<f32>( aa.x, -aa.y)',
      'srcUv + vec2<f32>(-aa.x,  aa.y)',
      'srcUv + vec2<f32>( aa.x,  aa.y)',
    ]) {
      assert.ok(code.includes(uv), name + ' tap ' + uv);
    }
    assert.ok(code.includes('acc * 0.25'), name + ' 4-tap average');
    // 回退分支保留原单次采样（1:1 逐位不变）
    assert.match(code, /let color = [^;]+;\n {2}return vec4<f32>\(color\.rgb, 1\.0\);/);
  }
  const ext = R.rifeInputShaderCode;
  const copy = R.rifeInputShaderCopy;
  assert.equal((ext.match(/textureSampleBaseClampToEdge\(/g) || []).length, 5,
    'external: 4 box taps + 1 linear fallback');
  assert.equal((ext.match(/textureSample\(/g) || []).length, 0, 'external must not use textureSample');
  assert.equal((copy.match(/textureSampleLevel\(/g) || []).length, 5,
    'copy: 4 box taps + 1 fallback, explicit LOD');
  assert.equal((copy.match(/[^L]textureSample\(/g) || []).length, 0,
    'copy fallback uses textureSampleLevel (LOD 0) so the braced branch stays valid');
});

test('AA 源码：external/copy 两条输入路径都把 _rifeInputAa 传给 UBO', () => {
  const src = read('src/content/video.js');
  const at = src.indexOf('_copyVideoToRifeTex(tex, w, h) {');
  const body = src.slice(at, src.indexOf('\n  }', at));
  assert.ok(body.includes('this._rifeInputWriteUbo(ubo, cw, ch, 1, sy, 0, oy, ...this._rifeInputAa(cw, ch, 1, sy))'),
    'external 路径带 sy 的 box 步长');
  assert.ok(body.includes('this._rifeInputWriteUbo(ubo, cw, ch, 1, 1, 0, 0, ...this._rifeInputAa(cw, ch, 1, 1))'),
    'copy 路径 box 步长');
});

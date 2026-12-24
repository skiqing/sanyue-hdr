'use strict';
/**
 * 2026-12-22：切镜保护（_rifeSceneCutCheck）误判修复 —— 赛车/漂移/闪光场景高速运动被
 *   误判为「硬切镜」→ 跳过本对插值并 cutHold 重复上一帧 → 大幅运动时规律性顿卡/抖动。
 *
 * 旧判据 MAD>20 且变化占比>35% 对高速运动/霓虹闪光大面积误报（实测素材 194 次）。
 * 新判据：MAD>30 且变化占比>50% 且 亮度结构相关<0.55；极强硬切 MAD>55/60%/corr<0.7；
 *   并按 mediaTime 增量守卫丢帧（跨帧缩略图不能当硬切）。
 *
 * 运行：node --test tools/test/rife-cut-guard.test.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const test = require('node:test');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const videoSrc = read('src/content/video.js');

const W = 64, H = 36, N = W * H;

function loadRuntime() {
  const logs = [];
  const noop = () => {};
  class FakeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() { return []; }
  }
  const ctx = {
    console: {
      info: (...a) => logs.push(['info', a.map(String).join(' ')]),
      warn: (...a) => logs.push(['warn', a.map(String).join(' ')]),
      error: (...a) => logs.push(['error', a.map(String).join(' ')]),
      log: noop,
    },
    Promise, Map, Set, WeakSet, WeakMap, Math, Object, Array, JSON,
    String, Number, Boolean, Error, TypeError, Float32Array, Uint16Array, Uint8Array, Uint8ClampedArray, Date,
    setTimeout, clearTimeout, setInterval, clearInterval,
    performance: { now: () => 0 },
    document: {
      documentElement: { dataset: {} },
      createElement: (tag) => {
        if (tag !== 'canvas') return { style: {}, getContext: () => null };
        return {
          width: 0, height: 0,
          getContext: () => ({
            drawImage() {
              const st = ctx.__cutState;
              if (st.taint) throw new Error('SecurityError: tainted canvas');
              st.draws++;
            },
            getImageData() {
              const st = ctx.__cutState;
              if (st.taint) throw new Error('SecurityError: tainted canvas');
              return { data: st.frame };
            },
          }),
        };
      },
      querySelectorAll: () => [],
      querySelector: () => null,
      addEventListener: noop,
      body: null,
    },
    window: {},
    navigator: { platform: 'Win32', gpu: null },
    MutationObserver: FakeObserver,
    IntersectionObserver: FakeObserver,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: noop,
    GPUBufferUsage: {}, GPUShaderStage: {}, GPUMapMode: {},
    GPUTextureUsage: { TEXTURE_BINDING: 1, COPY_DST: 2, STORAGE_BINDING: 4, RENDER_ATTACHMENT: 8, COPY_SRC: 16 },
    VideoFrame: class { close() {} },
    __cutState: { frame: null, taint: false, draws: 0 },
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  const bundle = [
    '../shared/settings-schema.js', 'core.js', 'shaders.js', 'utils.js', 'tone-lut.js',
    'shared-resources.js', 'base.js', 'video.js',
  ].map((name) => read('src/content/' + name)).join('\n');
  vm.runInContext(bundle + '\nthis.__R = { VideoRenderer };', ctx);
  ctx.__R.ctx = ctx;
  ctx.__R.logs = logs;
  return ctx.__R;
}

function makeStub(R, overrides) {
  const stub = Object.create(R.VideoRenderer.prototype);
  Object.assign(stub, {
    video: { videoWidth: 1920, videoHeight: 1080, readyState: 4, paused: false },
    _rifeCutBlocked: false,
    _rifeCutTaintLogged: false,
    _rifeCutCanvas: null,
    _rifeCutCtx: null,
    _rifeCutPrev: null,
    _rifeCutPrevMt: -1,
    _rifeSrcMt: -1,
    _mediaDtMin: 1 / 30,
  }, overrides || {});
  return stub;
}

// 构造 64×36 RGBA 帧（三种可区分图案）
function mkFrame(kind) {
  const a = new Uint8ClampedArray(N * 4);
  let seed = kind === 'B' ? 99991 : (kind === 'C' ? 424242 : 12345);
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      let r, g, b;
      if (kind === 'A') {
        r = (Math.sin(x * 0.2) + 1) * 100;
        g = (Math.cos(y * 0.3) + 1) * 100;
        b = (Math.sin((x + y) * 0.15) + 1) * 100;
      } else if (kind === 'flashA') {
        r = (Math.sin(x * 0.2) + 1) * 100 + 40;
        g = (Math.cos(y * 0.3) + 1) * 100 + 40;
        b = (Math.sin((x + y) * 0.15) + 1) * 100 + 40;
      } else if (kind === 'brightNoise') {
        r = Math.floor(rnd() * 255);
        g = Math.floor(rnd() * 255);
        b = Math.floor(rnd() * 255);
      } else if (kind === 'invert') {
        r = 255 - (Math.sin(x * 0.2 + 1.2) + 1) * 100;
        g = 255 - (Math.cos(y * 0.3 + 0.8) + 1) * 100;
        b = 255 - (Math.sin((x - y) * 0.25) + 1) * 100;
      } else {
        r = Math.floor(rnd() * 255);
        g = Math.floor(rnd() * 255);
        b = Math.floor(rnd() * 255);
      }
      a[i] = r; a[i + 1] = g; a[i + 2] = b; a[i + 3] = 255;
    }
  }
  return a;
}

function setup(R, frames, opts = {}) {
  const st = R.ctx.__cutState;
  st.frame = frames[0]; st.taint = !!opts.taint; st.draws = 0;
  const stub = makeStub(R, opts.overrides || {});
  if (opts.mediaTimes) stub._rifeSrcMt = opts.mediaTimes[0];
  return stub;
}

test('硬切行为：无关图案（高差异+低相关）判硬切；首帧不判', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  const A = mkFrame('A'), B = mkFrame('B');
  const stub = setup(R, [A, B]);

  // 首帧建立缩略图基准 → 不判
  assert.equal(proto._rifeSceneCutCheck.call(stub), false, '首帧只建立基准');
  assert.equal(stub._rifeCutPrev, A, '基准存档');
  // 第二帧完全无关 → 硬切
  R.ctx.__cutState.frame = B;
  stub._rifeSrcMt = 1 / 30;
  assert.equal(proto._rifeSceneCutCheck.call(stub), true, '无关图案（MAD/占比高且相关低）→ 硬切');
  // 反转图案同样硬切
  R.ctx.__cutState.frame = mkFrame('invert');
  stub._rifeSrcMt = 2 / 30;
  assert.equal(proto._rifeSceneCutCheck.call(stub), true, '反转/巨变画面 → 硬切');
});

test('防误判：整体提亮/霓虹闪光（结构相关高）不判硬切（旧判据会误报）', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  const A = mkFrame('A'), F = mkFrame('flashA');
  const stub = setup(R, [A, F]);
  proto._rifeSceneCutCheck.call(stub);            // 基准 A
  R.ctx.__cutState.frame = F;                    // A + 40 整体提亮：MAD 40 / 变化占比 1.0，但 corr=1
  stub._rifeSrcMt = 1 / 30;
  assert.equal(proto._rifeSceneCutCheck.call(stub), false,
    '闪光/整体提亮只抬亮度均值、结构相关 1.0 → 不判切镜（旧判据 MAD>20 且变化>35% 会误判）');
  // 连续多次闪光也不误判
  R.ctx.__cutState.frame = A;
  stub._rifeSrcMt = 2 / 30;
  assert.equal(proto._rifeSceneCutCheck.call(stub), false, '闪光恢复同样不误判');
});

test('防误判：局部变化/中等差异（变化占比或 MAD 不足）不判硬切', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  const A = mkFrame('A');
  // 局部变化：只改右侧 ~37%（X>=40 涂暗；MAD ~30 但占比 0.34 < 0.5，结构相关仍高）
  const partial = new Uint8ClampedArray(A);
  for (let y = 0; y < H; y++) for (let x = 40; x < W; x++) {
    const i = (y * W + x) * 4;
    partial[i] = 10; partial[i + 1] = 10; partial[i + 2] = 10;
  }
  const stub = setup(R, [A, partial]);
  proto._rifeSceneCutCheck.call(stub);
  R.ctx.__cutState.frame = partial;
  stub._rifeSrcMt = 1 / 30;
  assert.equal(proto._rifeSceneCutCheck.call(stub), false, '局部变化（占比不足 50%）不判硬切');
});

test('丢帧守卫：源帧 mediaTime 跨帧（rVFC 漏一帧）时不做硬切判定，只更新基准', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  const A = mkFrame('A'), B = mkFrame('B'), C = mkFrame('C');
  const state = R.ctx.__cutState;
  const stub = makeStub(R, { _rifeCutPrev: null, _rifeCutPrevMt: -1 });

  state.frame = A; stub._rifeSrcMt = 57.0;
  assert.equal(proto._rifeSceneCutCheck.call(stub), false);
  assert.equal(stub._rifeCutPrevMt, 57.0, '记录首帧 mediaTime');

  // 下一帧 mediaTime 跳到 57.1（跨了 3 个 30fps 帧间隔）：即使画面巨变也不判切镜
  state.frame = B; stub._rifeSrcMt = 57.1;
  assert.equal(proto._rifeSceneCutCheck.call(stub), false, '跨帧缩略图不得当硬切');
  assert.equal(stub._rifeCutPrev, B, '基准仍更新到当前帧（下拍按相邻帧判）');
  assert.equal(stub._rifeCutPrevMt, 57.1);

  // 之后相邻帧（+1/30）真硬切：仍能识别
  state.frame = C; stub._rifeSrcMt = 57.1 + 1 / 30;
  assert.equal(proto._rifeSceneCutCheck.call(stub), true, '相邻帧（无丢帧）真硬切照常识别');
});

test('逃逸阀与降级：rifeCutGuard=0 停用；画面无效/未就绪返回 false；跨域污染永久停用', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  const A = mkFrame('A'), B = mkFrame('B');

  // 逃逸阀
  R.ctx.document.documentElement.dataset.rifeCutGuard = '0';
  let stub = setup(R, [A, B]);
  proto._rifeSceneCutCheck.call(stub);
  R.ctx.__cutState.frame = B;
  stub._rifeSrcMt = 1 / 30;
  assert.equal(proto._rifeSceneCutCheck.call(stub), false, 'rifeCutGuard=0 直接停用');
  delete R.ctx.document.documentElement.dataset.rifeCutGuard;

  // 未就绪/无尺寸
  stub = makeStub(R, { video: { videoWidth: 0, videoHeight: 1080, readyState: 4 } });
  assert.equal(proto._rifeSceneCutCheck.call(stub), false, '无尺寸不判');
  stub = makeStub(R, { video: { videoWidth: 1920, videoHeight: 1080, readyState: 1 } });
  assert.equal(proto._rifeSceneCutCheck.call(stub), false, '未就绪不判');

  // 跨域污染 → 永久停用并提示一次
  stub = setup(R, [A, B], { taint: true });
  stub._rifeCutCanvas = null; stub._rifeCutCtx = null;
  const r1 = proto._rifeSceneCutCheck.call(stub);
  assert.equal(r1, false);
  assert.equal(stub._rifeCutBlocked, true, '污染后永久停用切镜检测');
  assert.ok(R.logs.some(([, m]) => /切镜缩略图回读失败/.test(m)), '一次性日志');
  const before = R.ctx.__cutState.draws;
  stub._rifeCutBlocked = true;
  R.ctx.__cutState.taint = false;
  assert.equal(proto._rifeSceneCutCheck.call(stub), false);
  assert.equal(R.ctx.__cutState.draws, before, '停用后不再画/读缩略图');
});

test('源码锚点：新判据阈值、相关性与丢帧守卫接线完整', () => {
  assert.ok(/_rifeCutPrevMt = -1/.test(videoSrc), '构造/复位初始化 _rifeCutPrevMt');
  assert.ok(/_rifeSrcMt = -1/.test(videoSrc), '构造/复位初始化 _rifeSrcMt');
  assert.ok(/this\._rifeSrcMt = \(typeof this\._lastMediaTime === 'number'\) \? this\._lastMediaTime : -1;/.test(videoSrc),
    '源帧 tick 记录当前 mediaTime');
  const at = videoSrc.indexOf('  _rifeSceneCutCheck() {');
  const body = videoSrc.slice(at, videoSrc.indexOf('\n  // 降级公共路径', at));
  assert.ok(/if \(dt > expect\) return false;/.test(body), '丢帧守卫存在');
  assert.ok(/const corr = \(va > 0 && vb > 0\)/.test(body), '计算亮度相关系数');
  assert.ok(/return mad > 30 && ratio > 0\.5 && corr < 0\.55;/.test(body), '基础硬切阈值');
  assert.ok(/if \(mad > 55 && ratio > 0\.6 && corr < 0\.7\) return true;/.test(body), '极强硬切阈值');
  assert.ok(!/return sum \/ n > 20 && changed \/ n > 0\.35;/.test(body), '旧易误报判据已移除');
});

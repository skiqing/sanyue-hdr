'use strict';
/**
 * 2.2.36（P0-A）：观测重建护栏。
 *
 * 背景：2.2.34/35 的降档/恢复决策实际吃的是 rAF 停顿（lateSlots）与 rAF 刷新率
 *   （presentFps），不是真正的「mid 缺席」；兜底绘制分支静默零计数。
 * P0-A 只做观测：给每次绘制写 trace（t/k/f/miss）、按缺席形态计 missMid/missSrc、
 *   维护近 60 次绘制窗口算 drawFps/midShare，并随状态输出（trace 需 dataset.rifeTrace='1'）。
 *
 * 运行：node --test tools/test/rife-draw-trace.test.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const test = require('node:test');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const videoSrc = read('src/content/video.js');

function loadRuntime() {
  const noop = () => {};
  class FakeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() { return []; }
  }
  const perf = { now: () => 0 };
  const ctx = {
    console: { log: noop, info: noop, warn: noop, error: noop },
    Promise, Map, Set, WeakSet, WeakMap, Math, Object, Array, JSON,
    String, Number, Boolean, Error, TypeError, Float32Array, Uint16Array, Uint8Array, Date,
    setTimeout, clearTimeout, setInterval, clearInterval,
    performance: perf,
    document: {
      createElement: () => ({ style: {}, getContext: () => null }),
      querySelectorAll: () => [],
      querySelector: () => null,
      addEventListener: noop,
      body: null,
      documentElement: null,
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
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  const bundle = [
    '../shared/settings-schema.js', 'core.js', 'shaders.js', 'utils.js', 'tone-lut.js',
    'shared-resources.js', 'base.js', 'video.js',
  ].map((name) => read('src/content/' + name)).join('\n');
  vm.runInContext(bundle + '\nthis.__R = { VideoRenderer };', ctx);
  ctx.__R.ctx = ctx;
  ctx.__R.performance = perf;
  return ctx.__R;
}

function makeStub(R, overrides) {
  const stub = Object.create(R.VideoRenderer.prototype);
  Object.assign(stub, {
    destroyed: false,
    isRendering: true,
    settings: { frameInterpolation: 2, rifeMultiplier: 2, rifeMaxFps: 60 },
    _rifeDegraded: false,
    _rifeFpsCapped: false,
    hdrMode: 0,
    _rifeCorsBlocked: false,
    device: {},
    video: { paused: false },
    _rifeMidTex: null,
    _rifeMidTexs: [],
    _rifePrevTex: null,
    _rifeHasPrev: false,
    _rifeDrawKind: '',
    _rifeDrawTex: null,
    _rifeTexActive: false,
    _rifeSrcTickAt: 0,
    _rifeSrcTickSeq: 0,
    _rifeMidPending: false,
    _rifeMidShown: false,
    _rifeEpoch: 0,
    _rifeRafId: 0,
    _rifeSrcBindGroup: null,
    _rifeOutFps: 0,
    _rifeOutPeriod: 0,
    _rifeEffMul: 1,
    _rifeOutCarry: 0,
    _rifeSlots: [],
    _rifeSlotIdx: 0,
    _rifePairReady: false,
    _rifePairTexB: null,
    _rifeNextSlotAt: 0,
    _rifeLateSlots: 0,
    _rifeBgCache: [],
    _srcFps: 0,
    _mediaDtMin: 0,
    draws: [],
    _drawOnce(v) { this.draws.push({ kind: this._rifeDrawKind, tex: this._rifeDrawTex, v }); },
    _ensureRifePresenter() { this.ensured = (this.ensured || 0) + 1; },
  }, overrides || {});
  return stub;
}

test('2.2.36（P0-A）行为：兜底分支区分 mid 缺席与 source 缺席，trace 标 k/f/miss', () => {
  const R = loadRuntime();
  const present = R.VideoRenderer.prototype._rifePresentTick;
  const mid = { id: 'mid0' }, src = { id: 'srcB' }, prev = { id: 'prev' };
  const stub = makeStub(R, {
    _presentFps: 60,
    _rifeOutPeriod: 1000 / 60,
    _rifePrevTex: prev,
    _rifeHasPrev: true,
    _rifeSlots: [
      { kind: 'mid', tex: mid },           // 正常 mid 命中
      { kind: 'mid', tex: null },          // mid 占位未回填（缺席）
      { kind: 'source', tex: src },        // 正常 source 命中
      { kind: 'source', tex: null },       // 异常：source 槽却无纹理
    ],
    _rifeSlotIdx: 0,
  });

  present.call(stub, 100);   // slot0 mid 命中
  assert.equal(stub._rifeMissMid || 0, 0);
  present.call(stub, 117);   // slot1 mid 占位缺席 → 2.2.36（P0-B）hold 上一已显示帧
  assert.equal(stub._rifeMissMid, 1, 'mid 占位未回填计 missMid');
  assert.equal(stub._rifeMissSrc, undefined, '不混入 missSrc');
  assert.equal(stub.draws[1].kind, 'source', 'P0-B hold 走 source 通道（drawTex 显式指定）');
  assert.equal(stub.draws[1].tex, mid, 'hold 上一已显示帧（slot0 的 mid），不再画 prevTex（未来帧 B）');
  present.call(stub, 134);   // slot2 source 命中
  assert.equal(stub._rifeMissMid, 1);
  assert.equal(stub._rifeLastShownTex, src, '记录上一已显示的槽位纹理（P0-B hold 基准）');
  present.call(stub, 151);   // slot3 source 无纹理（异常）→ hold 上一已显示帧
  assert.equal(stub._rifeMissSrc, 1, 'source 槽缺席单独计 missSrc');
  assert.equal(stub._rifeMissMid, 1, 'source 缺席不计入 missMid');
  assert.equal(stub.draws[3].tex, src, 'source 缺席同样 hold 上一已显示帧');
  present.call(stub, 168);   // 队列空 → desc==null → mid 缺席
  assert.equal(stub._rifeMissMid, 2, '队列空计 missMid');
  assert.equal(stub._rifeMissSrc, 1);

  const tr = stub._rifeDrawTrace;
  assert.equal(tr.length, 5);
  // 跨 vm realm 对象需转成宿主数组再做严格深度比较
  const got = Array.from(tr, (e) => [e.k, e.f, e.miss]);
  assert.deepEqual(got, [
    [1, 1, 0],   // mid 命中
    [1, 0, 1],   // mid 缺席（hold）
    [0, 1, 0],   // source 命中
    [0, 0, 1],   // source 缺席
    [1, 0, 1],   // 队列空（本该是 mid）
  ]);
  for (const e of tr) assert.ok(Number.isFinite(e.t), 'trace 条目带毫秒时间戳');
});

test('2.2.36（P0-A）行为：drawFps / midShare 由最近 60 次绘制窗口计算，stat/trace 可排除', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  const stub = makeStub(R);
  const perf = R.performance;
  const origNow = perf.now;
  let fakeNow = 1000;
  perf.now = () => fakeNow;

  // 10 次交替绘制（mid 真纹理 / source），间隔 10ms → 100fps、midShare 50%
  for (let i = 0; i < 10; i++) {
    fakeNow = 1000 + i * 10;
    if (i % 2 === 0) proto._rifeDrawSlot.call(stub, { kind: 'mid', tex: { id: 'm' + i } });
    else proto._rifeDrawSlot.call(stub, { kind: 'source', tex: { id: 's' + i } });
  }
  assert.deepEqual({ ...proto._rifeDrawStats.call(stub) }, { drawFps: 100, midShare: 50 });

  // 一次 mid 缺席（hold）拉低 midShare 并保持 drawFps
  fakeNow = 1000 + 10 * 10;
  proto._rifeDrawSlot.call(stub, { kind: 'source', tex: { id: 'prev' }, miss: 1, slotKind: 'mid' });
  let ds = proto._rifeDrawStats.call(stub);
  assert.equal(ds.drawFps, 100);
  assert.equal(ds.midShare, Math.round((5 / 11) * 1000) / 10, 'mid 缺席不计入真 mid 占比');

  // stat:false（如「目标未就绪」兜底）只进 trace、不进节奏窗口
  const beforeTimes = stub._rifeDrawTimes.length;
  fakeNow = 5000;
  proto._rifeDrawSlot.call(stub, { kind: 'source', tex: null, stat: false });
  assert.equal(stub._rifeDrawTimes.length, beforeTimes, 'stat:false 不扰动 drawFps 窗口');
  assert.equal(stub._rifeDrawTrace[stub._rifeDrawTrace.length - 1].t, 5000, '但仍写入 trace');

  // trace:false（暂停定格重绘）两者都不进
  const beforeTrace = stub._rifeDrawTrace.length;
  proto._rifeDrawSlot.call(stub, { kind: 'mid', tex: { id: 'm' }, trace: false });
  assert.equal(stub._rifeDrawTrace.length, beforeTrace, 'trace:false 不写 trace');
  assert.equal(stub._rifeDrawTimes.length, beforeTimes, 'trace:false 不进节奏窗口');

  perf.now = origNow;
});

test('2.2.36（P0-A）行为：trace 环形缓冲上限 600，快照按时间顺序展开', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  const stub = makeStub(R);
  const perf = R.performance;
  const origNow = perf.now;
  let fakeNow = 0;
  perf.now = () => fakeNow;

  for (let i = 0; i < 650; i++) {
    fakeNow = i;
    proto._rifeDrawSlot.call(stub, { kind: 'source', tex: { id: i } });
  }
  assert.equal(stub._rifeDrawTrace.length, 600, '环形缓冲封顶 600 条');
  const snap = proto._rifeTraceSnapshot.call(stub);
  assert.equal(snap.length, 600);
  assert.equal(snap[0].t, 50, '保留最近 600 条（覆盖最旧 50 条）');
  assert.equal(snap[599].t, 649);
  for (let i = 1; i < snap.length; i++) assert.ok(snap[i].t >= snap[i - 1].t, '快照按时间顺序');
  perf.now = origNow;
});

test('2.2.36（P0-A）状态输出：miss/missSrc/drawFps/midShare/starved/latched + trace 开关', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  // 源码锚点：状态对象与字段
  assert.ok(videoSrc.includes('const _RIFE_DRAW_TRACE_MAX = 600;'), 'trace 上限常量 600');
  assert.ok(/miss: this\._rifeMissMid \|\| 0,/.test(videoSrc), '状态输出 miss');
  assert.ok(/missSrc: this\._rifeMissSrc \|\| 0,/.test(videoSrc), '状态输出 missSrc');
  assert.ok(/drawFps: ds\.drawFps,/.test(videoSrc), '状态输出 drawFps');
  assert.ok(/midShare: ds\.midShare,/.test(videoSrc), '状态输出 midShare');
  assert.ok(/starved: !!this\._rifeSlotStarved,/.test(videoSrc), '状态输出 starved');
  assert.ok(/latched: !!this\._rifeTierLatchedByMiss,/.test(videoSrc), '状态输出 latched');
  assert.ok(/dataset\?\.rifeTrace === '1'/.test(videoSrc), 'trace 仅在 dataset.rifeTrace=1 时输出');

  // trace 开关行为
  const stub = makeStub(R);
  const doc = R.ctx.document;
  doc.documentElement = { dataset: {} };
  assert.equal(proto._rifeTraceEnabled.call(stub), false);
  doc.documentElement = { dataset: { rifeTrace: '1' } };
  assert.equal(proto._rifeTraceEnabled.call(stub), true);
  doc.documentElement = null;
  assert.equal(proto._rifeTraceEnabled.call(stub), false);
});

test('2.2.37：连续缺席合并为 1 个事件段；命中/切镜 hold 隔开才算新段', () => {
  const R = loadRuntime();
  const present = R.VideoRenderer.prototype._rifePresentTick;
  const src = { id: 'src' };
  const stub = makeStub(R, {
    _presentFps: 60, _rifeOutPeriod: 1000 / 60,
    _rifeSlots: [], _rifeSlotIdx: 0,
  });
  // 连续 3 拍空队列 → 3 次 missMid，但只有 1 段
  present.call(stub, 100);
  present.call(stub, 117);
  present.call(stub, 134);
  assert.equal(stub._rifeMissMid, 3, '逐帧缺席计数仍如实累加');
  assert.equal(stub._rifeMissBurstCount, 1, '连续缺席合并为 1 段（单次卡顿突发）');

  // 命中绘制隔开后到下一次缺席 → 开新段
  stub._rifeSlots = [{ kind: 'source', tex: src }, { kind: 'source', tex: src }];
  stub._rifeSlotIdx = 0;
  present.call(stub, 151);
  present.call(stub, 168);
  assert.equal(stub._rifeMissBurstCount, 1, '命中不增加段数');
  stub._rifeSlots = [];
  stub._rifeSlotIdx = 0;
  present.call(stub, 185);
  assert.equal(stub._rifeMissBurstCount, 2, '命中后再次缺席 → 新段');

  // 切镜 hold（cut）是预期节拍：不计 missMid、不延续缺席段，随后的命中复位
  stub._rifeSlots = [
    { kind: 'mid', tex: null, cut: true },
    { kind: 'source', tex: src },
  ];
  stub._rifeSlotIdx = 0;
  present.call(stub, 202);
  present.call(stub, 219);
  assert.equal(stub._rifeMissCut, 1, '切镜 hold 单独计数');
  assert.equal(stub._rifeMissMid, 4, '切镜 hold 不计容量缺席（此前 3+1）');
  stub._rifeSlots = [];
  stub._rifeSlotIdx = 0;
  present.call(stub, 236);
  assert.equal(stub._rifeMissBurstCount, 3, '切镜 hold 后再次缺席 → 新段');

  // 源码锚点：健康窗口按事件段计数（≥3 段 / 3s）
  assert.ok(/count >= 3 && !this\._rifeMissActed/.test(videoSrc), '3s 内 ≥3 段才动作');
  assert.ok(/_rifeMissBurstCount = \(this\._rifeMissBurstCount \|\| 0\) \+ 1;/.test(videoSrc),
    '缺席段计数在呈现侧合并连续缺席');
});

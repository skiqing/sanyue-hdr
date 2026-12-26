'use strict';
/**
 * 2026-12-24: time-base slot planning (source-frame arrival interval based).
 * Run: node --test tools/test/rife-time-plan.test.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const test = require('node:test');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function loadRuntime() {
  const logs = [];
  const noop = () => {};
  class FakeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() { return []; }
  }
  const clock = { t: 1000 };
  const raf = { calls: 0, canceled: 0 };
  const ctx = {
    console: {
      log: noop,
      info: (...a) => logs.push(a.join(' ')),
      warn: (...a) => logs.push(['warn', a.join(' ')]),
      error: noop,
    },
    Promise, Map, Set, WeakSet, WeakMap, Math, Object, Array, JSON,
    String, Number, Boolean, Error, TypeError, Float32Array, Uint16Array, Uint8Array, Date,
    setTimeout, clearTimeout, setInterval, clearInterval,
    performance: { now: () => clock.t },
    document: {
      hidden: false,
      visibilityState: 'visible',
      createElement: () => ({ style: {}, getContext: () => null }),
      querySelectorAll: () => [],
      querySelector: () => null,
      addEventListener: noop,
      body: null,
      documentElement: { dataset: {} },
    },
    window: {},
    navigator: { platform: 'Win32', gpu: null },
    MutationObserver: FakeObserver,
    IntersectionObserver: FakeObserver,
    requestAnimationFrame: () => { raf.calls++; return raf.calls; },
    cancelAnimationFrame: () => { raf.canceled++; },
    GPUBufferUsage: {}, GPUShaderStage: {}, GPUMapMode: {},
    GPUTextureUsage: { TEXTURE_BINDING: 1, COPY_DST: 2, STORAGE_BINDING: 4, RENDER_ATTACHMENT: 8, COPY_SRC: 16 },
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
  ctx.__R.clock = clock;
  ctx.__R.raf = raf;
  return ctx.__R;
}

function makeStub(R, overrides) {
  const stub = Object.create(R.VideoRenderer.prototype);
  Object.assign(stub, {
    destroyed: false,
    isRendering: true,
    hdrMode: 0,
    device: {},
    settings: { frameInterpolation: 2, rifeMultiplier: 2, rifeMaxFps: 60, rifeQualityMode: '1080p' },
    video: {
      videoWidth: 1920, videoHeight: 1080, paused: false, ended: false, readyState: 4,
      playbackRate: 1.25, currentTime: 0,
    },
    _srcFps: 30,
    _cbFps: 27.6,
    _mediaDtMin: 1 / 30,
    _presentFps: 60,
    _presentDts: [],
    _presentTickAt: 0,
    _rifeDegraded: false,
    _rifeFpsCapped: false,
    _rifePresentPaused: false,
    _rifePresentClamped: false,
    _rifePresentAligned: false,
    _rifeWarming: false,
    _rifeSlotStarved: false,
    _rifeTierIdx: 0,
    _rifeTierAdaptive: true,
    _rifeTierFloorIdx: 0,
    _rifeOutFps: 0,
    _rifeOutPeriod: 16.667,
    _rifeEffMul: 1,
    _rifeOutCarry: 0,
    _rifeOutAnchorMt: 0,
    _rifePrevMt: -1,
    _rifeTimePlanActive: false,
    _rifeTimeLeadPending: true,
    _rifeLeadUntil: 0,
    _rifeLeadCount: 0,
    _rifeGenPairId: 0,
    _rifeGenPairWallMs: 0,
    _rifeMissLate: 0,
    _rifeLatePairId: 0,
    _rifeLateCount: 0,
    _rifeLateSlots: 0,
    _rifeSlots: [],
    _rifeSlotIdx: 0,
    _rifePairReady: false,
    _rifePairTexB: null,
    _rifeMidTexs: [],
    _rifeMidTex: null,
    _rifeLastShownTex: null,
    _rifeHasPrev: false,
    _rifeNextSlotAt: 0,
    _rifeSnapLastAt: 0,
    _rifeGenPending: false,
    _rifeMidPending: false,
    _rifeMidShown: false,
    _rifeEpoch: 0,
    _rifeBusy: false,
    _rifeDrawKind: '',
    _rifeDrawTex: null,
    _rifePrevTex: { id: 'prev' },
    _rifeCurrTex: { id: 'curr' },
    _rifeGpuTimes: [],
    _rifeDutyAt: 0,
    _rifeDutyBusy: 0,
    _rifeDutySpan: 0,
    _rifeDutyPct: null,
    _rifeHalfRate: false,
    _rifeActiveLogged: false,
    _rifeMissMid: 0,
    _rifeMissSrc: 0,
    _rifeMissCut: 0,
    _rifeMissBurstCount: 0,
    _rifeMissWinTimes: [],
    _rifeMissAtHealth: 0,
    _rifeMissActed: false,
    _rifeDrawWasMiss: false,
    _rifeDrawTimes: [],
    _rifeDrawMids: [],
    _rifePairSeen: true,
    _rifeSteadySince: 1000,
    _rifeDrawTrace: [],
    _rifeDrawTraceIdx: 0,
    _rifeSrcMt: 0,
    _rifeCutCount: 0,
    _rifeCutLate: 0,
    _drawTimes: [],
    _drawFpsNow: 0,
    draws: [],
    _drawOnce(record) {
      this.draws.push({ kind: this._rifeDrawKind, tex: this._rifeDrawTex, record: !!record });
      return true;
    },
  }, overrides || {});
  return stub;
}

function approx(a, b, eps = 1e-6) { return Math.abs(a - b) <= eps; }

function timeSeq(R, stub, out, rate, spans) {
  const proto = R.VideoRenderer.prototype;
  stub._rifeOutAnchorMt = 0;
  let t = 0;
  const res = [];
  for (const span of spans) {
    const p = proto._planRifePairByTime.call(stub, t, t + span, out, rate);
    res.push(Object.assign({ tA: t, tB: t + span }, p));
    stub._rifeOutAnchorMt = p.nextAnchor;
    t += span;
  }
  return res;
}

function fixedSeq(R, stub, mEff, n) {
  const proto = R.VideoRenderer.prototype;
  stub._rifeOutCarry = 0;
  const res = [];
  for (let i = 0; i < n; i++) {
    const p = proto._planRifePair.call(stub, mEff);
    res.push(p);
    stub._rifeOutCarry = p.carry;
  }
  return res;
}

// Reconstruct absolute media-time of every slot from a time-plan sequence.
function slotTimes(seq) {
  const out = [];
  for (const p of seq) {
    for (const e of p.entries) {
      if (e.type === 'source') out.push(p.tB);
      else out.push(p.tA + e.phase * (p.tB - p.tA));
    }
  }
  return out;
}

function withDataset(R, obj, fn) {
  const ds = R.ctx.document.documentElement.dataset;
  const keys = [];
  for (const k of Object.keys(obj)) {
    ds[k] = obj[k];
    keys.push(k);
  }
  try { return fn(); } finally {
    for (const k of keys) delete ds[k];
  }
}

// ---------------------------------------------------------------- pure planner

test('1.25x constant dm=1/30: 5 pairs slots 1,2,1,2,2 and phases match _planRifePair(1.6)', () => {
  const R = loadRuntime();
  const spans = Array(5).fill(1 / 30);
  const seq = timeSeq(R, makeStub(R), 60, 1.25, spans);
  assert.deepEqual(seq.map((p) => p.entries.length), [1, 2, 1, 2, 2]);
  assert.deepEqual(seq.map((p) => Array.from(p.entries).map((e) => e.type).join(',')),
    ['mid', 'mid,mid', 'mid', 'mid,mid', 'mid,source']);
  const fixed = fixedSeq(R, makeStub(R), 1.6, 5);
  for (let i = 0; i < 5; i++) {
    assert.equal(seq[i].phases.length, fixed[i].phases.length);
    for (let k = 0; k < seq[i].phases.length; k++) {
      assert.ok(approx(seq[i].phases[k], fixed[i].phases[k], 1e-6), 'pair ' + i + ' phase ' + k);
    }
    assert.equal(Array.from(seq[i].entries).map((e) => e.type).join(','),
      Array.from(fixed[i].entries).map((e) => e.type).join(','));
  }
  // 8 slots over 5 pairs (6.667, 6.4 -> 6.667, 8.333 -> 8)
  assert.equal(slotTimes(seq).length, 8);
});

test('1.25x skipped pair dm=2/30 -> 3 mid slots at .3125/.625/.9375; anchor carries', () => {
  const R = loadRuntime();
  const stub = makeStub(R);
  const p = R.VideoRenderer.prototype._planRifePairByTime.call(stub, 0, 2 / 30, 60, 1.25);
  assert.deepEqual(Array.from(p.entries).map((e) => e.type), ['mid', 'mid', 'mid']);
  for (let i = 0; i < 3; i++) assert.ok(approx(p.phases[i], 0.3125 * (i + 1), 1e-6));
  assert.ok(p.nextAnchor > 2 / 30, 'anchor advances past tB');
  // next pair 1 frame (2/30 -> 3/30): one grid point at phase .5
  stub._rifeOutAnchorMt = p.nextAnchor;
  const p2 = R.VideoRenderer.prototype._planRifePairByTime.call(stub, 2 / 30, 3 / 30, 60, 1.25);
  assert.equal(p2.entries.length, 1);
  assert.ok(approx(p2.phases[0], 0.5, 1e-6));
});

test('grid invariant: variable dm sequence -> slot times strictly uniform (Pm=rate/out) and conserved', () => {
  const R = loadRuntime();
  const out = 60, rate = 1.25, pm = rate / out;
  // deterministic mixed pattern: 1 frame, 2 frames, 1 frame, 1 frame, 2 frames...
  const spans = [];
  const pattern = [1, 2, 1, 1, 2, 1, 2, 1, 1, 2, 2, 1, 1, 1, 2];
  for (let i = 0; i < 60; i++) spans.push(pattern[i % pattern.length] / 30);
  const seq = timeSeq(R, makeStub(R), out, rate, spans);
  const times = slotTimes(seq);
  let maxDev = 0;
  for (let i = 1; i < times.length; i++) {
    maxDev = Math.max(maxDev, Math.abs((times[i] - times[i - 1]) - pm));
  }
  assert.ok(maxDev <= 1e-5, 'adjacent slot spacing == Pm (max dev ' + maxDev + ')');
  const total = spans.reduce((a, b) => a + b, 0);
  const expect = Math.ceil(total / pm - 1e-6);
  assert.ok(Math.abs(times.length - expect) <= 1, 'slot count conserved: ' + times.length + ' vs ' + expect);
  // every pair has 1..6 entries (max phases cap)
  for (const p of seq) assert.ok(p.entries.length >= 1 && p.entries.length <= 6);
});

test('non-integer source fps (B站 29.984 / 29.97 / 23.976 -> 60): boundary grid point is never dropped', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  for (const span of [1 / 29.984, 1 / 29.97, 1 / 23.976]) {
    const out = 60, rate = 1, pm = rate / out;
    const tol = Math.max(1e-4, pm * 0.02);
    const stub = makeStub(R);
    stub._rifeOutAnchorMt = 0;
    const seq = [];
    let t = 0;
    const n = 400;
    for (let i = 0; i < n; i++) {
      const p = proto._planRifePairByTime.call(stub, t, t + span, out, rate);
      seq.push(Object.assign({ tA: t, tB: t + span }, p));
      stub._rifeOutAnchorMt = p.nextAnchor;
      t += span;
    }
    // 旧实现：网格点落在 (tB - eps, tB - tol) 夹缝时既不进 mid 也不进 source 被静默吞掉；
    // 29.984fps 在第 18 对后每对只剩 1 个 mid → 呈现侧每 2 拍缺席 1 拍（60→30fps）。
    assert.equal(seq[18].entries.length >= 2, true,
      '29.984 第 18 对不得退化到单槽：' + JSON.stringify(seq[18].entries));
    const minPer = Math.min(...seq.map((p) => p.entries.length));
    assert.ok(minPer >= Math.floor(span / pm), 'no pair loses a slot, min=' + minPer);
    const total = seq.reduce((a, p) => a + p.entries.length, 0);
    const expectSlots = t / pm;
    assert.ok(Math.abs(total - expectSlots) <= 2,
      'slot rate conserved: ' + total + ' vs ' + expectSlots.toFixed(2));
    // 相邻槽位仍均匀：偏差不超过边界吸附容差 tol
    const times = slotTimes(seq);
    let maxDev = 0;
    for (let i = 1; i < times.length; i++) {
      maxDev = Math.max(maxDev, Math.abs(times[i] - times[i - 1] - pm));
    }
    assert.ok(maxDev <= tol + 1e-6, 'adjacent slot spacing within Pm+tol, got ' + maxDev);
  }
});

test('equivalence: constant dm -> _planRifePairByTime matches _planRifePair for 1.6, 1.5, 4/3, 2, 2.667', () => {
  const R = loadRuntime();
  const cases = [
    [60, 1.25, 1.6],
    [45, 1, 1.5],
    [60, 1.5, 4 / 3],
    [60, 1, 2],
    [60, 0.75, 60 / 22.5],
  ];
  for (const [out, rate, mEff] of cases) {
    const seq = timeSeq(R, makeStub(R), out, rate, Array(8).fill(1 / 30));
    const fixed = fixedSeq(R, makeStub(R), mEff, 8);
    for (let i = 0; i < 8; i++) {
      assert.equal(Array.from(seq[i].entries).map((e) => e.type).join(','),
        Array.from(fixed[i].entries).map((e) => e.type).join(','),
        'entries differ out=' + out + ' rate=' + rate + ' pair=' + i);
      assert.equal(seq[i].phases.length, fixed[i].phases.length);
      for (let k = 0; k < seq[i].phases.length; k++) {
        assert.ok(approx(seq[i].phases[k], fixed[i].phases[k], 1e-5),
          'phase differ out=' + out + ' rate=' + rate + ' pair=' + i + ' k=' + k);
      }
    }
  }
});

test('guard: non-positive span / span > MAX_SPAN / out=0 return null; <=6 phases cap', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  const stub = makeStub(R);
  assert.equal(proto._planRifePairByTime.call(stub, 1, 1, 60, 1), null);
  assert.equal(proto._planRifePairByTime.call(stub, 1, 0.5, 60, 1), null);
  assert.equal(proto._planRifePairByTime.call(stub, 0, 0.6, 60, 1), null, 'span > 0.5s -> null');
  assert.equal(proto._planRifePairByTime.call(stub, 0, 0.1, 0, 1), null);
  assert.equal(proto._planRifePairByTime.call(stub, 0, 0.1, 60, 0), null);
  // 7+ frame span with out/rate=60 -> grid every 1/60, span=0.2 -> 12 points -> phases capped at 6
  const p = proto._planRifePairByTime.call(stub, 0, 0.2, 60, 1);
  assert.equal(p.phases.length, 6, 'capped at _RIFE_MAX_PHASES');
  // 6 mids + possibly the source slot anchored at tB
  assert.ok(p.entries.length >= 6 && p.entries.length <= 7, 'entries 6..7, got ' + p.entries.length);
  assert.ok(p.nextAnchor > 0.2);
});

test('extreme low output rate: pair with no grid point returns empty entries and advances anchor', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  const stub = makeStub(R);
  const p = proto._planRifePairByTime.call(stub, 0, 1 / 30, 5, 1); // pm=0.2s >> span
  assert.equal(p.entries.length, 0);
  assert.equal(p.phases.length, 0);
  assert.ok(p.nextAnchor > 1 / 30);
});

// ---------------------------------------------------------------- target / mode

test('target: time mode on (_rifeSrcMt>=0) ignores _cbFps drop -> 1.25x out=60 mEff=1.6; no slot clear on cbFps change', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  R.clock.t = 1000;
  const s = makeStub(R, { _rifeSrcMt: 0, _cbFps: 27.6, _rifeEffMul: 1.6, video: { videoWidth: 1920, videoHeight: 1080, paused: false, ended: false, readyState: 4, playbackRate: 1.25, requestVideoFrameCallback() {} } });
  s._rifeSlots = [{ kind: 'source', tex: { id: 'keep' } }];
  s._rifeSlotIdx = 0;
  const t = proto._rifeUpdateTarget.call(s);
  assert.equal(t.src, 37.5, 'wall theo src');
  assert.equal(t.out, 60, 'full 60fps, not 53.5');
  assert.ok(approx(t.mEff, 1.6, 1e-3));
  assert.equal(t.presentClamped, false);
  assert.equal(t.presentAligned, false);
  assert.ok(R.logs.some((l) => l.includes('RIFE 倍速 1.25×：源 38fps → 输出 60fps（有效倍率 1.60×）')));
  // cbFps fluctuation must not clear slots / change target
  const n = R.logs.filter((l) => l.includes('RIFE 倍速')).length;
  s._cbFps = 21;
  const t2 = proto._rifeUpdateTarget.call(s);
  assert.equal(t2.out, 60);
  assert.equal(s._rifeSlots.length, 1, 'slots preserved across cbFps window');
  assert.equal(R.logs.filter((l) => l.includes('RIFE 倍速')).length, n);
});

test('escape hatch rifeTimePlan=0: falls back to old adaptive (0.97) with cb drop; timePlanAvailable false', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  R.clock.t = 1000;
  withDataset(R, { rifeTimePlan: '0' }, () => {
    const s = makeStub(R, { _rifeSrcMt: 0, _cbFps: 27, video: { videoWidth: 1920, videoHeight: 1080, paused: false, ended: false, readyState: 4, playbackRate: 1.25, requestVideoFrameCallback() {} } });
    assert.equal(proto._rifeTimePlanEnabled.call(s), false);
    assert.equal(proto._rifeTimePlanAvailable.call(s), false);
    const t = proto._rifeUpdateTarget.call(s);
    assert.ok(approx(t.out, 27 * 2 * 0.97, 1e-3));
    assert.equal(t.src, 27);
    assert.equal(t.mEff, 2);
  });
  const s2 = makeStub(R, { _rifeSrcMt: -1 });
  assert.equal(proto._rifeTimePlanAvailable.call(s2), false, 'negative mediaTime unavailable');
  assert.equal(proto._rifeTimePlanAvailable.call(makeStub(R, { _rifeSrcMt: 0 })), true);
});

test('_rifeOnSourceTick: mediaTime fallback to video.currentTime; _lastMediaTime preferred when >=0', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  R.clock.t = 1000;
  const s = makeStub(R, {
    _lastMediaTime: -1,
    _srcFps: 30,
    _srcMtRestored: 0,
    video: { videoWidth: 1920, videoHeight: 1080, paused: false, ended: false, readyState: 4, playbackRate: 1.25, currentTime: 3.25 },
    _rifeWarming: true,
    _rifeSteadySince: 0,
    _rifePairSeen: false,
    _rifePresentActive: () => true,
    _rifeUpdateTarget() {},
    _ensureRifePresenter() {},
    _rifePresentStalled() { return false; },
  });
  proto._rifeOnSourceTick.call(s, 1000);
  assert.equal(s._rifeSrcMt, 3.25, 'currentTime fallback');
  const s2 = makeStub(R, {
    _lastMediaTime: 7.5,
    _srcFps: 30,
    _rifeWarming: true,
    _rifeSteadySince: 0,
    _rifePairSeen: false,
    _rifePresentActive: () => true,
    _rifeUpdateTarget() {},
    _ensureRifePresenter() {},
    _rifePresentStalled() { return false; },
  });
  proto._rifeOnSourceTick.call(s2, 1000);
  assert.equal(s2._rifeSrcMt, 7.5, 'rVFC mediaTime preferred');
});

// ---------------------------------------------------------------- queue / lead / late

test('publish: time plan qMax=6 and first publish arms 2-slot lead; fallback keeps old qMax', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  R.clock.t = 5000;
  const plan = { entries: [{ type: 'mid', idx: 0, phase: 0.5 }, { type: 'source' }], phases: [0.5], carry: 0, nextAnchor: 0.04, timeBase: true };
  const s = makeStub(R, { _rifeOutPeriod: 16.667, _rifeSlots: [], _rifeHasPrev: true });
  proto._publishRifePairSlots.call(s, plan, { id: 'B' });
  assert.equal(s._rifeTimePlanActive, true);
  assert.equal(s._rifeOutAnchorMt, 0.04, 'anchor committed on publish');
  assert.ok(approx(s._rifeLeadUntil, 5000 + 2 * 16.667, 0.01), '2-slot lead');
  assert.equal(s._rifeLeadCount, 1);
  assert.equal(s._rifeTimeLeadPending, false);
  // second publish does not re-arm lead
  s._rifeLeadUntil = 0;
  proto._publishRifePairSlots.call(s, plan, { id: 'C' });
  assert.equal(s._rifeLeadUntil, 0);
  assert.equal(s._rifeLeadCount, 1);
  // queue cap: push a 4-slot burst + leftover -> total <= 6
  s._rifeSlots = [];
  s._rifeSlotIdx = 0;
  const big = {
    entries: [0, 1, 2, 3].map((i) => ({ type: 'mid', idx: i, phase: 0.2 + i * 0.2 })),
    phases: [0.2, 0.4, 0.6, 0.8], carry: 0, nextAnchor: 0.1, timeBase: true,
  };
  proto._publishRifePairSlots.call(s, big, { id: 'D' });
  s._rifeOutCarry = 0;
  s._rifeSlots.push({ kind: 'source', tex: { id: 'old' } }, { kind: 'source', tex: { id: 'old2' } }, { kind: 'source', tex: { id: 'old3' } });
  // next publish trims carry to qMax - descs.length = 2
  const small = { entries: [{ type: 'mid', idx: 0, phase: 0.5 }], phases: [0.5], carry: 0, nextAnchor: 0.2, timeBase: true };
  proto._publishRifePairSlots.call(s, small, { id: 'E' });
  assert.ok(s._rifeSlots.length <= 6, 'queue capped at 6, got ' + s._rifeSlots.length);
  // fallback plan clears time flag
  const fixed = { entries: [{ type: 'mid', idx: 0, phase: 0.5 }, { type: 'source' }], phases: [0.5], carry: 0.1 };
  proto._publishRifePairSlots.call(s, fixed, { id: 'F' });
  assert.equal(s._rifeTimePlanActive, false);
  // escape hatch rifeTimeLead=0: no lead armed
  withDataset(R, { rifeTimeLead: '0' }, () => {
    const s2 = makeStub(R, { _rifeOutPeriod: 16.667, _rifeSlots: [], _rifeHasPrev: true });
    proto._publishRifePairSlots.call(s2, plan, { id: 'L' });
    assert.equal(s2._rifeLeadUntil, 0);
    assert.equal(s2._rifeLeadCount, 0);
    assert.equal(s2._rifeTimeLeadPending, false);
  });
});

test('present: lead period draws source (lead:1) without consuming slots; expires then consumes normally', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  R.clock.t = 5000;
  const s = makeStub(R, {
    _rifeLeadUntil: 5033,
    _rifeTimePlanActive: true,
    _rifeOutPeriod: 16.667,
    _rifeOutFps: 60,
    _rifeSlots: [{ kind: 'source', tex: { id: 'slot' } }, { kind: 'source', tex: { id: 'slot2' } }],
    _rifeSlotIdx: 0,
    _rifeSnapLastAt: 0,
    _rifeLastShownTex: null,
    _rifeDrawTrace: [],
  });
  proto._rifePresentTick.call(s, 5005);
  assert.equal(s._rifeSlotIdx, 0, 'lead does not consume slots');
  assert.equal(s._rifeDrawTrace.length, 1);
  assert.equal(s._rifeDrawTrace[0].lead, 1);
  // after lead: normal snap consumption
  proto._rifePresentTick.call(s, 5040);
  assert.equal(s._rifeSlotIdx, 1, 'slot consumed after lead');
  assert.equal(s.draws.length, 2);
  assert.equal(s._rifeLeadUntil, 0, 'lead cleared');
});

test('missLate: isolated unfilled mid of in-flight pair -> missLate only (no burst, no missMid); next filled slot normal', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  R.clock.t = 10000;
  const s = makeStub(R, {
    _rifeTimePlanActive: true,
    _rifeBusy: true,
    _rifeGenPairId: 7,
    _rifeOutPeriod: 16.667,
    _rifeOutFps: 60,
    _presentFps: 60,
    _rifeOutFpsPeriod: 0,
    _rifeSnapLastAt: 0,
    _rifeNextSlotAt: 0,
    _rifeLastShownTex: { id: 'shown' },
    _rifeSlots: [
      { kind: 'mid', tex: null, pairId: 7, idx: 0, phase: 0.5 },
      { kind: 'source', tex: { id: 'B' }, pairId: 7 },
    ],
    _rifeSlotIdx: 0,
  });
  R.clock.t = 10000;
  proto._rifePresentTick.call(s, 10000);
  assert.equal(s._rifeMissLate, 1, 'late counted separately');
  assert.equal(s._rifeMissMid, 0, 'not capacity miss');
  assert.equal(s._rifeMissBurstCount, 0, 'no burst');
  assert.equal(s._rifeDrawWasMiss, false);
  const last = s._rifeDrawTrace[s._rifeDrawTrace.length - 1];
  assert.equal(last.late, 1);
  assert.equal(last.miss, 0);
  // next rAF consumes filled source B normally
  proto._rifePresentTick.call(s, 10016.7);
  assert.equal(s._rifeSlots.length, 2);
  assert.equal(s._rifeSlotIdx, 2);
  assert.equal(s._rifeMissBurstCount, 0);
});

test('missLate: consecutive unfilled slots of same pair (>=2) -> capacity miss burst; empty queue -> capacity miss', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  R.clock.t = 20000;
  const s = makeStub(R, {
    _rifeTimePlanActive: true,
    _rifeBusy: true,
    _rifeGenPairId: 9,
    _rifeOutPeriod: 16.667,
    _rifeOutFps: 60,
    _presentFps: 60,
    _rifeSnapLastAt: 0,
    _rifeLastShownTex: { id: 'shown' },
    _rifeSlots: [
      { kind: 'mid', tex: null, pairId: 9, idx: 0, phase: 0.3 },
      { kind: 'mid', tex: null, pairId: 9, idx: 1, phase: 0.7 },
    ],
    _rifeSlotIdx: 0,
  });
  proto._rifePresentTick.call(s, 20000);
  assert.equal(s._rifeMissLate, 1);
  assert.equal(s._rifeMissBurstCount, 0);
  proto._rifePresentTick.call(s, 20016.7);
  assert.equal(s._rifeMissBurstCount, 1, 'second consecutive late = capacity miss burst');
  assert.equal(s._rifeMissMid, 1);
  assert.equal(s._rifeMissLate, 1);
  // empty queue
  s._rifeSlots = [];
  s._rifeSlotIdx = 0;
  s._rifeDrawWasMiss = false;
  proto._rifePresentTick.call(s, 20033.4);
  assert.equal(s._rifeMissBurstCount, 2, 'empty queue is capacity miss');
});

test('missLate not triggered in fallback mode or when generation not in flight', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  const mk = (over) => makeStub(R, Object.assign({
    _rifeTimePlanActive: false,
    _rifeBusy: true,
    _rifeGenPairId: 5,
    _rifeOutPeriod: 16.667,
    _presentFps: 60,
    _rifeLastShownTex: { id: 'shown' },
    _rifeSlots: [{ kind: 'mid', tex: null, pairId: 5, idx: 0, phase: 0.5 }],
    _rifeSlotIdx: 0,
  }, over || {}));
  const s1 = mk();
  R.clock.t = 30000;
  proto._rifePresentTick.call(s1, 30000);
  assert.equal(s1._rifeMissLate, 0, 'fallback mode -> capacity miss');
  assert.equal(s1._rifeMissMid, 1);
  const s2 = mk({ _rifeTimePlanActive: true, _rifeBusy: false });
  proto._rifePresentTick.call(s2, 30000);
  assert.equal(s2._rifeMissLate, 0, 'generation not in flight -> capacity miss');
  assert.equal(s2._rifeMissMid, 1);
});

test('GPU budget: pairWallMs widens per-pair budget for skipped pairs (30ms passes with 53ms span, fails nominal)', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  R.clock.t = 40000;
  const mk = () => makeStub(R, {
    _cbFps: 30,
    _rifeGpuTimes: [30, 30, 30],
    _rifeDutyAt: 0,
    _stepRifeTierGuarded() { this._guarded = (this._guarded || 0) + 1; },
    _stepRifeTier() { this._tierDown = (this._tierDown || 0) + 1; },
  });
  const s1 = mk();
  proto._noteRifeGpuMs.call(s1, 30, 53.3);
  assert.equal(s1._guarded || 0, 0, '30ms within 53.3*0.8=42.6ms span budget');
  R.clock.t = 42000;
  const s2 = mk();
  proto._noteRifeGpuMs.call(s2, 30);
  assert.equal(s2._guarded || 0, 1, 'nominal wall 37.5 -> limit 21.3ms exceeded -> guarded');
});

test('_resetRifePairContinuity resets time plan state (anchor/prevMt/lead warehouses/late streak)', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  const s = makeStub(R, {
    _rifeOutAnchorMt: 0.123,
    _rifePrevMt: 0.5,
    _rifeTimeLeadPending: false,
    _rifeLeadUntil: 9999,
    _rifeLeadCount: 3,
    _rifeGenPairId: 4,
    _rifeGenPairWallMs: 33,
    _rifeLatePairId: 4,
    _rifeLateCount: 2,
    _rifeTimePlanActive: true,
    _rifeSlots: [{ kind: 'source' }],
    _rifeSlotIdx: 1,
  });
  proto._resetRifePairContinuity.call(s);
  assert.equal(s._rifeOutAnchorMt, 0);
  assert.equal(s._rifePrevMt, -1);
  assert.equal(s._rifeTimeLeadPending, true);
  assert.equal(s._rifeLeadUntil, 0);
  assert.equal(s._rifeGenPairId, 0);
  assert.equal(s._rifeGenPairWallMs, 0);
  assert.equal(s._rifeLatePairId, 0);
  assert.equal(s._rifeLateCount, 0);
  assert.equal(s._rifeLeadCount, 3, 'diagnostic counter preserved across continuity reset');
  assert.equal(s._rifeSlots.length, 0);
});

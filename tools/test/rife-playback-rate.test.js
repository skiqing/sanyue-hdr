'use strict';
/**
 * 2026-12-23（P0-A）：倍率播放 —— 统一「壁钟源帧率」口径。
 *
 * 问题：RIFE 的目标输出、帧率上限闸门、呈现压力、GPU 预算、倍率相位规划此前
 * 全部按媒体源帧率（mediaTime 推算）计算，未计入 video.playbackRate：
 *   - 0.5×：仍按 60fps 消费但每对只有 1 mid+源帧 → 30 槽/s 对 60 消费 → miss 54%
 *     误降档；60fps 源 @0.5× 还会被上限闸门误关；
 *   - 1.5×：仍按 2× 规划（90 槽/s 对 60 消费）→ 积压/跳源帧；
 *   - 2×：本应「源帧已达上限自动关闭」，实际仍生成 mid 丢掉一半真实源帧。
 *
 * 方案：壁钟源帧率 = 媒体帧率 × playbackRate（_rifeWallSrcFps），目标/闸门/
 * 压力/预算/断链阈值统一用它；2×@60Hz 走上限关闭；非 1× 禁用半速；ratechange
 * 清锁存/窗口/对连续性（保留 tier/latched）。
 *
 * 运行：node --test tools/test/rife-playback-rate.test.js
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
  const logs = [];
  const noop = () => {};
  class FakeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() { return []; }
  }
  const clock = { t: 0 };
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
    video: { videoWidth: 1920, videoHeight: 1080, paused: false, ended: false, readyState: 4, playbackRate: 1 },
    _srcFps: 30,
    _cbFps: 30,
    _mediaDtMin: 1 / 30,
    _presentFps: 60,
    _presentDts: [],
    _presentTickAt: 0,
    _rifeDegraded: false,
    _rifeDegradeAt: 0,
    _rifeDegradeReason: '',
    _rifeFpsCapped: false,
    _rifeFpsCappedLogged: false,
    _rifeCapFps: 0,
    _rifeCapLowSince: 0,
    _rifeCapLimit: 0,
    _rifeCapSticky: false,
    _rifeCapStickyLogged: false,
    _rifeCapCycles: 0,
    _rifeCapStableMs: 2000,
    _rifeCapStableSince: 0,
    _rifeResumeAt: 0,
    _rifeFollowWaitAt: 0,
    _rifePresentPaused: false,
    _rifePresentClamped: false,
    _rifePresentAligned: false,
    _rifeWarming: false,
    _rifeWarmingAt: 0,
    _rifeSlotStarved: false,
    _rifeTierLatchedByMiss: false,
    _rifeTierUpTried: false,
    _rifeTierUpBan: false,
    _rifeTierIdx: 0,
    _rifeTierAdaptive: true,
    _rifeTierFloorIdx: 0,
    _rifeTierDownStreak: 0,
    _rifeTierUpStreak: 0,
    _rifeTierCooldownUntil: 0,
    _rifeTierDownWhy: '',
    _rifePrewarmTierIdx: -1,
    _rifeOutFps: 0,
    _rifeOutPeriod: 0,
    _rifeEffMul: 1,
    _rifeOutCarry: 0,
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
    _rifePrevTex: null,
    _rifeCurrTex: null,
    _rifeOutTex: {},
    _rifeOutTexs: [],
    _rifeOutTexs2: [],
    _rifeGpuTimes: [],
    _rifeDutyAt: 0,
    _rifeDutyBusy: 0,
    _rifeDutySpan: 0,
    _rifeDutyPct: null,
    _rifeHalfRate: false,
    _rifeActiveLogged: false,
    _rifePresPressSince: 0,
    _rifeMissWinTimes: [],
    _rifeMissAtHealth: 0,
    _rifeMissBurstCount: 0,
    _rifeMissActed: false,
    _rifeDrawWasMiss: false,
    _rifeMissMid: 0,
    _rifeMissSrc: 0,
    _rifeMissCut: 0,
    _rifeCleanAt: 0,
    _rifeDrawTimes: [],
    _rifeDrawMids: [],
    _drawTimes: [],
    _drawFpsNow: 0,
    _rifePairSeen: false,
    _rifeSteadySince: 0,
    _rifePairSeq: 0,
    _rifeResumePending: false,
    _rifeSrcTickAt: 0,
    _rifeSrcTickSeq: 0,
    _rifeLoopTickAt: 0,
    _rifeHiddenAt: 0,
    _rifeStallAt: 0,
    _rifeResumeGraceUntil: 0,
    _rifeRateTargetKey: '',
    _rifeRateChangeHandler: null,
    _rifeVisibilityHandler: null,
    _rifeRafId: 0,
    _rifeLoopRunning: false,
    _rifePausedTimer: 0,
    _rifePausedDrawAt: 0,
    _rifePausedDraws: 0,
    _rifeCutCount: 0,
    _rifeCutGpuSubmits: 0,
    _rifeCutLate: 0,
    _rifeCutPrev: null,
    _rifeCutPrevMt: -1,
    _rifeSrcMt: -1,
    _rifeProbeLogged: false,
    _rifeContentW: 0,
    _rifeContentH: 0,
    draws: [],
    _drawOnce(record) {
      this.draws.push({ kind: this._rifeDrawKind, tex: this._rifeDrawTex, record: !!record });
      return true;
    },
  }, overrides || {});
  return stub;
}

function withRate(R, rate, extraVideo, overrides) {
  const video = Object.assign({
    videoWidth: 1920, videoHeight: 1080, paused: false, ended: false, readyState: 4, playbackRate: rate,
  }, extraVideo || {});
  return makeStub(R, Object.assign({ _cbFps: 30 * rate, video }, overrides || {}));
}

// 相位规划序列：连续 n 对（手动推进 _rifeOutCarry），返回每对的 phases 与 entries 类型
function planSeq(stub, mEff, n) {
  const out = [];
  stub._rifeOutCarry = 0;
  for (let i = 0; i < n; i++) {
    const p = stub._planRifePair(mEff);
    out.push({ phases: p.phases, entries: p.entries.map((e) => e.type), carry: p.carry });
    stub._rifeOutCarry = p.carry;
  }
  return out;
}

function approx(a, b, eps = 1e-3) {
  return Math.abs(a - b) <= eps;
}

// ---------------------------------------------------------------- 口径函数

test('行为：_rifePlaybackRate 合法值/夹紧/非法回退 1×；_rifeWallSrcFps = 媒体帧率 × 倍率', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  const rateOf = (pr) => proto._rifePlaybackRate.call(makeStub(R, { video: { playbackRate: pr } }));
  assert.equal(rateOf(1), 1);
  assert.equal(rateOf(1.5), 1.5);
  assert.equal(rateOf(2), 2);
  assert.equal(rateOf(0.5), 0.5);
  assert.equal(rateOf(0), 1, '0 → 1（0 由 idle 处理）');
  assert.equal(rateOf(NaN), 1);
  assert.equal(rateOf(undefined), 1);
  assert.equal(rateOf(100), 16, '上限 16×');
  assert.equal(rateOf(0.01), 0.05, '下限 0.05×');

  const s = withRate(R, 1.5, null, { _srcFps: 30, _mediaDtMin: 1 / 30 });
  assert.equal(proto._rifeWallSrcFps.call(s), 45, '30fps × 1.5 = 45');
  const sNaked = makeStub(R, { _srcFps: 0, _mediaDtMin: 0, video: { playbackRate: 1 } });
  assert.equal(proto._rifeWallSrcFps.call(sNaked), 0, '无帧率数据 → 0');
});

test('行为：0.5× —— 壁钟 15fps → 目标 30fps / mEff 2 / 每对 [mid .5, source] / 日志带倍速', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  R.clock.t = 1000;
  const s = withRate(R, 0.5);
  const t = proto._rifeUpdateTarget.call(s);
  assert.ok(t, '应规划目标');
  assert.equal(t.src, 15, '壁钟源帧率 = 30 × 0.5');
  assert.equal(t.out, 30, '输出 30fps（30 整除 60 不抬升）');
  assert.ok(approx(t.mEff, 2));
  assert.equal(t.presentClamped, false);
  assert.equal(t.presentAligned, false);
  assert.ok(approx(s._rifeOutPeriod, 1000 / 30, 1e-6));
  const plan = proto._planRifePair.call(s, t.mEff);
  assert.deepEqual(Array.from(plan.entries.map((e) => e.type)), ['mid', 'source']);
  assert.ok(approx(plan.phases[0], 0.5));
  assert.ok(R.logs.some((l) => l.includes('RIFE 倍速 0.5×：源 15fps → 输出 30fps（有效倍率 2.00×）')),
    '目标日志含倍速/源/输出');
  // 同一目标重复规划不刷日志
  const n = R.logs.filter((l) => l.includes('RIFE 倍速')).length;
  proto._rifeUpdateTarget.call(s);
  assert.equal(R.logs.filter((l) => l.includes('RIFE 倍速')).length, n, '目标不变不重复打日志');
});

test('行为：0.75× —— 壁钟 22.5fps → 对齐抬升到 60fps（mEff 2.667），相位不超 6 张上限', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  R.clock.t = 1000;
  const s = withRate(R, 0.75);
  const t = proto._rifeUpdateTarget.call(s);
  assert.equal(t.src, 22.5);
  assert.equal(t.out, 60, '45fps 不能整除 60Hz → 抬到 60fps');
  assert.equal(t.presentAligned, true);
  assert.equal(t.presentClamped, false);
  assert.ok(approx(t.mEff, 60 / 22.5, 1e-3));
  assert.ok(t.out / t.src <= 6 + 1e-6, '对齐系数不超 _RIFE_ALIGN_MAX_MUL');
  const seq = planSeq(s, t.mEff, 4);
  for (const p of seq) {
    assert.ok(p.phases.length <= 6, '单对 mid 不超过 6（_RIFE_MAX_PHASES）');
    assert.ok(p.entries.length >= 1, '每对至少 1 槽');
  }
  assert.ok(seq.some((p) => p.entries.includes('source')), '跨对会出现源帧槽');
});

test('行为：1.25× —— 90→呈现钳制 60fps，mEff 1.6，跨 5 对输出位置 0.625 源帧等距', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  R.clock.t = 1000;
  const s = withRate(R, 1.25);
  const t = proto._rifeUpdateTarget.call(s);
  assert.equal(t.src, 37.5, '30 × 1.25');
  assert.equal(t.out, 60, '被上限 60 钳制（同时不低于 60Hz 呈现）');
  assert.equal(t.presentClamped, false, '先被 rifeMaxFps 闸到 60，未触发呈现钳制分支');
  assert.equal(t.presentAligned, false);
  assert.ok(approx(t.mEff, 60 / 37.5, 1e-3));
  // 从相位序列还原输出落点（源帧单位）：mid 槽 = 对序号 + phase；source 槽 = 对序号 + 1
  const seq = planSeq(s, t.mEff, 5);
  const pos = [];
  seq.forEach((p, i) => {
    p.entries.forEach((typ, j) => {
      if (typ === 'source') pos.push(i + 1);
      else pos.push(i + p.phases[seq[i].entries.slice(0, j).filter((x) => x === 'mid').length]);
    });
  });
  assert.ok(pos.length >= 6, '5 对至少输出 6 槽');
  for (let k = 1; k < pos.length; k++) {
    assert.ok(approx(pos[k] - pos[k - 1], 1 / t.mEff, 5e-3),
      '输出间距应恒为 1/mEff（0.625 源帧），实际 ' + (pos[k] - pos[k - 1]));
  }
});

test('行为：1.5× —— 60fps/mEff 1.333，3 对相位 [.75]/[.5]/[.25,source] 循环', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  R.clock.t = 1000;
  const s = withRate(R, 1.5);
  const t = proto._rifeUpdateTarget.call(s);
  assert.equal(t.src, 45);
  assert.equal(t.out, 60);
  assert.ok(approx(t.mEff, 4 / 3, 1e-3));
  const seq = planSeq(s, t.mEff, 6);
  assert.deepEqual(Array.from(seq[0].entries), ['mid']);
  assert.ok(approx(seq[0].phases[0], 0.75));
  assert.deepEqual(Array.from(seq[1].entries), ['mid']);
  assert.ok(approx(seq[1].phases[0], 0.5));
  assert.deepEqual(Array.from(seq[2].entries), ['mid', 'source']);
  assert.ok(approx(seq[2].phases[0], 0.25));
  assert.ok(seq[0].phases.length + seq[1].phases.length + seq[2].phases.length === 3, '3 对 3 张 mid + 1 源帧');
  // 第二轮重复第一轮（3 对周期）
  assert.deepEqual(Array.from(seq[3].entries), Array.from(seq[0].entries));
  assert.ok(approx(seq[3].phases[0], seq[0].phases[0]));
  assert.deepEqual(Array.from(seq[5].entries), Array.from(seq[2].entries));
});

// ---------------------------------------------------------------- 帧率上限闸门

test('行为：2×@60Hz —— 壁钟 60fps 达上限 → 自动关闭（日志带倍速），不生成 mid', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  R.clock.t = 1000;
  const s = withRate(R, 2, null, { _rifeMidTex: 'old-mid', _rifeBindGroup: { bg: 1 } });
  assert.equal(proto._rifeFpsCapGate.call(s), true, '60fps ≥ 上限 60 → 禁止插帧');
  assert.equal(s._rifeFpsCapped, true);
  assert.equal(s._rifeCapFps, 60, '记录壁钟源帧率 60');
  assert.equal(s._rifeMidTex, null, '关闭清 mid');
  assert.equal(s._rifeEpoch, 1, '作废在途生成');
  const capLogs = R.logs.filter((l) => l.includes('RIFE 已自动关闭'));
  assert.equal(capLogs.length, 1);
  assert.match(capLogs[0], /源帧率 60fps（30fps × 2×）≥ 上限 60fps/);
  // 保持关闭分支不重复打日志/不重复清状态
  assert.equal(proto._rifeFpsCapGate.call(s), true);
  assert.equal(R.logs.filter((l) => l.includes('RIFE 已自动关闭')).length, 1);
});

test('行为：2×@120Hz（上限 120）—— 不关闭，目标 120fps / mEff 2 正常插帧', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  R.clock.t = 1000;
  const s = withRate(R, 2, null, {
    settings: { frameInterpolation: 2, rifeMultiplier: 2, rifeMaxFps: 120, rifeQualityMode: '1080p' },
    _presentFps: 120,
  });
  assert.equal(proto._rifeFpsCapGate.call(s), false, '壁钟 60 < 上限 120');
  assert.equal(s._rifeFpsCapped, false);
  const t = proto._rifeUpdateTarget.call(s);
  assert.equal(t.out, 120);
  assert.ok(approx(t.mEff, 2));
  assert.equal(t.presentClamped, false);
});

test('行为：60fps 源 @0.5× —— 不再被误关（壁钟 30 < 60），目标 60fps / mEff 2', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  R.clock.t = 1000;
  const s = withRate(R, 0.5, null, { _srcFps: 60, _mediaDtMin: 1 / 60, _cbFps: 30 });
  assert.equal(proto._rifeFpsCapGate.call(s), false, '60fps × 0.5 = 30 < 60，不应关');
  assert.equal(s._rifeFpsCapped, false);
  const t = proto._rifeUpdateTarget.call(s);
  assert.equal(t.src, 30);
  assert.equal(t.out, 60);
  assert.ok(approx(t.mEff, 2));
});

test('行为：2× 关闭后切回 1.5× —— _onRateChange 解除上限锁存并立即恢复', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  R.clock.t = 1000;
  const s = withRate(R, 2, null, { _rifeTierIdx: 1 });
  assert.equal(proto._rifeFpsCapGate.call(s), true);
  s._rifeCapSticky = true;   // 即使处于振荡锁死也应被倍率切换解除
  s.video.playbackRate = 1.5;
  proto._onRateChange.call(s);
  assert.equal(s._rifeFpsCapped, false, '解除上限关闭');
  assert.equal(s._rifeCapSticky, false, '解除振荡锁死');
  assert.equal(s._rifeCapLimit, 0);
  assert.equal(s._rifeFpsCappedLogged, false);
  assert.equal(s._rifeTierIdx, 1, '性能档位保留，由新负载决定');
  assert.equal(proto._rifeFpsCapGate.call(s), false, '新壁钟 45 < 60 → 不关闭');
  const t = proto._rifeUpdateTarget.call(s);
  assert.equal(t.out, 60);
  assert.ok(approx(t.mEff, 4 / 3, 1e-3));
  assert.ok(R.logs.some((l) => l.includes('RIFE 倍速 1.5×：源 45fps → 输出 60fps（有效倍率 1.33×）')));
});

// ---------------------------------------------------------------- 呈现压力 / GPU 预算

test('行为：_notePresentPressure 改壁钟输出目标 —— 0.5× 的 30fps 实测不误判压力；1.5× 目标 60 达标不动作', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  let now = 100000;
  R.clock.t = now;
  let stepCalls = 0;
  const make = (rate, outFps, drawFps) => withRate(R, rate, null, {
    _rifeOutFps: outFps,
    _drawFpsNow: drawFps,
    _rifeGpuTimes: [8, 8, 8, 8],
    _stepRifeTier() { stepCalls++; },
  });
  // 0.5×：目标 30，实测 30 → 不判压力（旧口径目标 60 会误判降档）
  const s05 = make(0.5, 30, 30);
  for (let i = 0; i < 6; i++) {
    proto._notePresentPressure.call(s05);
    now += 600;
    R.clock.t = now;
  }
  assert.equal(stepCalls, 0, '0.5× 30fps 输出不误判压力');
  assert.equal(s05._rifePresPressSince, 0);

  // 1.5×：目标 60，绘制 45（<54）且 gpu>4 持续 2s → 触发降档（fps=45 壁钟口径）
  now = 100000; R.clock.t = now;
  const s15 = make(1.5, 60, 45);
  let seenFps = 0, seenBudget = 0;
  s15._stepRifeTier = (fps, budget) => { stepCalls++; seenFps = fps; seenBudget = budget; };
  proto._notePresentPressure.call(s15);
  now += 500; R.clock.t = now;
  proto._notePresentPressure.call(s15);
  assert.equal(stepCalls, 0, '不足 2s 不动作');
  now += 1700; R.clock.t = now;
  proto._notePresentPressure.call(s15);
  assert.equal(stepCalls, 1, '持续 2s+ 触发降档');
  assert.equal(seenFps, 45, '降档预算按壁钟源帧率');
  assert.ok(approx(seenBudget, 1000 / 45, 0.05));
});

test('行为：_noteRifeGpuMs 按壁钟源帧率算预算 —— 0.5× 67ms 预算不误降；1.5× 22ms 预算走回滞且禁半速', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  let now = 500000;
  R.clock.t = now;

  // 0.5×：壁钟 15fps → budget 66.7ms / limit 53.3ms；60ms 在帧间隔内 → 不降档不升半速
  let guarded = 0, tierDown = 0;
  const s05 = withRate(R, 0.5, null, {
    _rifeGpuTimes: [60, 60, 60],
    _stepRifeTierGuarded() { guarded++; },
    _stepRifeTier() { tierDown++; },
  });
  proto._noteRifeGpuMs.call(s05, 60);
  assert.equal(guarded, 0, '0.5× 60ms 装得进 66.7ms 壁钟间隔，不降档');
  assert.equal(tierDown, 0);
  assert.equal(s05._rifeHalfRate, false, '低壁钟帧率不切半速');
  assert.equal(s05._rifeGpuTimes.length, 4);

  // 1.5×：壁钟 45fps → budget 22.2ms / limit 17.8ms；24ms 超帧间隔 → 回滞降档；不得切半速
  guarded = 0; tierDown = 0;
  let seen = null;
  const s15 = withRate(R, 1.5, null, {
    _rifeGpuTimes: [24, 24, 24],
    _stepRifeTierGuarded(fps, budget, mid, why) { guarded++; seen = { fps, budget, mid, why }; },
    _stepRifeTier() { tierDown++; },
  });
  proto._noteRifeGpuMs.call(s15, 24);
  assert.equal(s15._rifeHalfRate, false, '非 1× 禁用半速（避免跳对破坏相位规划）');
  assert.equal(tierDown, 0, '不走半速档直接降级');
  assert.equal(guarded, 1, '超帧间隔走 2 窗口回滞降档');
  assert.equal(seen.fps, 45, '预算按壁钟源帧率');
  assert.ok(approx(seen.budget, 1000 / 45, 0.05));
  assert.match(seen.why, /22\.2ms/);
  assert.ok(!R.logs.some((l) => /切换半速/.test(l)), '无半速切换日志');

  // 1× 60fps 源（壁钟 60 ≥ 45）仍允许半速（回归保护）：20ms > limit 13.3 但 ≤ 2×limit
  const s1 = withRate(R, 1, { videoWidth: 1920, videoHeight: 1080 }, {
    _srcFps: 60, _mediaDtMin: 1 / 60,
    _rifeGpuTimes: [20, 20, 20],
  });
  proto._noteRifeGpuMs.call(s1, 20);
  assert.equal(s1._rifeHalfRate, true, '1× 高帧率源仍走半速第一响应');
});

// ---------------------------------------------------------------- 断链阈值 / ratechange

test('行为：源帧断链阈值随倍率缩放 —— 0.25× 133ms 间隔不误清；1× 300ms 仍判不连续', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  R.clock.t = 1000;
  const base = {
    _rifeSrcTickAt: 1000,
    _rifeResumePending: false,
    _rifeHasPrev: true,
    _rifePrevTex: { id: 'p' },
    _rifeCurrTex: { id: 'c' },
    _rifeEpoch: 5,
    _rifeSlots: [{ kind: 'source', tex: { id: 's' } }],
    _rifeSlotIdx: 0,
    _rifePairSeen: true,
    _rifeSteadySince: 900,
    _rifeEffMul: 2,
    _rifeOutFps: 60,
  };
  // 0.25×：壁钟 7.5fps，源帧间隔 133ms，阈值 max(250, 1000) = 1000ms
  const s25 = withRate(R, 0.25, null, Object.assign({}, base));
  proto._rifeOnSourceTick.call(s25, 1133);
  assert.equal(s25._rifeResumePending, false);
  assert.equal(s25._rifeHasPrev, true, '0.25× 源帧间隔 133ms 不应判不连续');
  assert.equal(s25._rifeEpoch, 5, '不清对连续性/不递增 epoch');
  assert.equal(s25._rifeSlots.length, 1, '槽位保留');
  assert.equal(s25._rifeSrcTickAt, 1133, '时间基准照常推进');

  // 1×：300ms > 250ms → 断链重置（回归）
  const s1 = withRate(R, 1, null, Object.assign({}, base, { _rifeEpoch: 5 }));
  proto._rifeOnSourceTick.call(s1, 1300);
  assert.equal(s1._rifeHasPrev, false, '1× 300ms 断链清 prev');
  assert.equal(s1._rifeSlots.length, 0);
  assert.equal(s1._rifeEpoch, 6, '断链递增 epoch 作废在途结果');
  assert.equal(s1._rifeSrcTickAt, 1300);
});

test('行为：_onRateChange 清窗口/槽位/carry/上限锁存并保留 tier/latched；请求重启呈现循环', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  R.clock.t = 2000;
  const s = withRate(R, 1.5, null, {
    _rifeFpsCapped: true,
    _rifeFpsCappedLogged: true,
    _rifeCapFps: 60,
    _rifeCapCycles: 3,
    _rifeCapStableSince: 123,
    _rifeCapStableMs: 8000,
    _rifeCapLimit: 60,
    _rifeCapSticky: true,
    _rifeCapStickyLogged: true,
    _rifeTierIdx: 1,
    _rifeTierLatchedByMiss: true,
    _rifeHalfRate: true,
    _rifeSlots: [{ kind: 'source', tex: {} }],
    _rifeSlotIdx: 1,
    _rifeOutCarry: 0.5,
    _rifeLastShownTex: { id: 'old' },
    _rifeHasPrev: true,
    _rifeEpoch: 7,
    _rifeMissWinTimes: [1000],
    _rifePresPressSince: 555,
    _rifeDrawTimes: [1, 2],
    _drawTimes: [1, 2],
    _drawFpsNow: 50,
    _rifePairSeen: true,
    _rifeSteadySince: 1000,
    _rifeRateTargetKey: 'old',
  });
  proto._onRateChange.call(s);
  assert.equal(s._rifeFpsCapped, false);
  assert.equal(s._rifeFpsCappedLogged, false);
  assert.equal(s._rifeCapFps, 0);
  assert.equal(s._rifeCapCycles, 0);
  assert.equal(s._rifeCapStableSince, 0);
  assert.equal(s._rifeCapStableMs, 2000);
  assert.equal(s._rifeCapLimit, 0);
  assert.equal(s._rifeCapSticky, false);
  assert.equal(s._rifeCapStickyLogged, false);
  assert.equal(s._rifeHalfRate, false, '半速清除（新负载重判）');
  assert.equal(s._rifeResumePending, true);
  assert.equal(s._rifeSlots.length, 0);
  assert.equal(s._rifeSlotIdx, 0);
  assert.equal(s._rifeOutCarry, 0);
  assert.equal(s._rifeLastShownTex, null);
  assert.equal(s._rifeHasPrev, false);
  assert.equal(s._rifeMidTex, null);
  assert.equal(s._rifeEpoch, 8, 'epoch 递增作废在途 mid/切镜判定');
  assert.equal(s._rifePairSeen, false);
  assert.equal(s._rifeSteadySince, 0);
  assert.equal(s._rifeMissWinTimes.length, 0);
  assert.equal(s._rifePresPressSince, 0);
  assert.equal(s._drawTimes.length, 0);
  assert.equal(s._drawFpsNow, 0);
  assert.equal(s._rifeRateTargetKey, '');
  assert.equal(s._rifeTierIdx, 1, '性能档位保留');
  assert.equal(s._rifeTierLatchedByMiss, true, '锁存保留（由新负载 miss/gpu 决定）');
  assert.ok(R.raf.calls >= 1, '解除上限后重新请求呈现循环');
});

test('行为：逃逸阀 rifeRateAware=0 —— 退回旧媒体帧率口径且 ratechange 不重置', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  R.clock.t = 1000;
  R.ctx.document.documentElement.dataset.rifeRateAware = '0';
  const s = withRate(R, 0.5, null, { _rifeEpoch: 3, _rifeResumePending: false });
  try {
    assert.equal(proto._rifePlaybackRate.call(s), 1, '逃逸阀下按 1×');
    assert.equal(proto._rifeWallSrcFps.call(s), 30, '退回媒体 30fps');
    const t = proto._rifeUpdateTarget.call(s);
    assert.equal(t.src, 30);
    assert.equal(t.out, 60);
    assert.ok(approx(t.mEff, 2));
    proto._onRateChange.call(s);
    assert.equal(s._rifeEpoch, 3, '逃逸阀下 ratechange 不重置状态');
    assert.equal(s._rifeResumePending, false);
  } finally {
    delete R.ctx.document.documentElement.dataset.rifeRateAware;
  }
});

test('行为：浏览器丢帧（rVFC 回调率低于壁钟理论值）→ 按实际到达率规划：整数倍率、输出随实际源率', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  R.clock.t = 1000;
  const s = withRate(R, 1.5, { requestVideoFrameCallback() {} }, { _cbFps: 27 });
  // 理论 30×1.5=45fps；实测回调 27fps（< 45×0.95）→ 采用 27fps 作为到达率
  const t = proto._rifeUpdateTarget.call(s);
  assert.ok(Math.abs(t.out - 27 * 2 * 0.97) < 1e-3, '输出目标 = 实际到达 27 × 倍率 2 × 0.97（3% 余量）≈52.4fps');
  assert.ok(Math.abs(t.src - 27) < 1e-6, '每对实际到达率采用 27fps');
  assert.ok(Math.abs(t.mEff - 2) < 1e-3, 'mEff 保持整数倍率 2（每对 1 mid + 1 source，GPU 负载规整）');
  assert.equal(t.presentClamped, false);
  assert.equal(t.presentAligned, false, '丢帧自适应时不做呈现分频对齐抬升');
  assert.ok(R.logs.some((l) => l.includes('RIFE 倍速 1.5×：源 27fps（实测；理论 45fps） → 输出 52fps（有效倍率 2.00×）')),
    '日志标出实测/理论源帧率与实际输出');
  // 每对 1 张 mid（相位 .5）
  const seq = planSeq(s, t.mEff, 3);
  for (const p of seq) {
    assert.equal(p.phases.length, 1);
    assert.deepEqual(Array.from(p.entries), ['mid', 'source']);
  }
  // 回升确认：单次 27.5（+1.85%）沿用已采用值；一次跳高不足 3 窗口不抬
  s._cbFps = 27.5;
  assert.equal(proto._rifeUpdateTarget.call(s).src, 27, '小幅波动沿用已采用值');
  s._cbFps = 33;
  assert.equal(proto._rifeUpdateTarget.call(s).src, 27, '回升第 1 窗口不确认');
  s._cbFps = 33;
  assert.equal(proto._rifeUpdateTarget.call(s).src, 27, '回升第 2 窗口不确认');
  s._cbFps = 33;
  assert.equal(proto._rifeUpdateTarget.call(s).src, 33, '连续 3 窗口确认后跟随');
  // 恢复理论：回调率 ≥ 理论×0.95（45×0.95=42.75）→ 回到理论口径（out60 / mEff 4/3）
  s._cbFps = 43;
  const t3 = proto._rifeUpdateTarget.call(s);
  assert.equal(t3.src, 45);
  assert.equal(t3.out, 60);
  assert.ok(Math.abs(t3.mEff - 4 / 3) < 1e-3);
  assert.equal(s._rifeActualSrcHeld, 0);

  // 无 rVFC（rAF 回退路径）或暂停恢复后的过低污染窗口（cb<theo×0.25）不采用
  const noRvfc = withRate(R, 1.5, {}, { _cbFps: 27 });
  assert.equal(proto._rifeUpdateTarget.call(noRvfc).src, 45, '无 rVFC 接口退回理论值');
  const polluted = withRate(R, 1.5, { requestVideoFrameCallback() {} }, { _cbFps: 5 });
  assert.equal(proto._rifeUpdateTarget.call(polluted).src, 45, '过低污染窗口（<25% 理论）忽略');
});

test('行为：丢帧自适应下源帧率窗口估计防抖 —— 最小 media 差值翻倍（丢帧）不把 30fps 误判成 15fps', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  // _estimateSrcFps：稳定值 30，当前窗口最小差值 2/30（15fps）→ 判为丢帧沿用 30
  const s = makeStub(R, { _srcFps: 30, _mediaDtMin: 1 / 15 });
  assert.equal(proto._estimateSrcFps.call(s), 30, '2× 帧间隔判为丢帧，不误判 15fps');
  const s3 = makeStub(R, { _srcFps: 30, _mediaDtMin: 0.1 });
  assert.equal(proto._estimateSrcFps.call(s3), 30, '3× 帧间隔同样判为丢帧');
  const sNonInt = makeStub(R, { _srcFps: 30, _mediaDtMin: 1 / 24 });
  assert.equal(proto._estimateSrcFps.call(sNonInt), 24, '非整数倍（真实帧率变化）立即采用');
  // 窗口结束更新 _srcFps 的连续 3 窗口确认（源码锚点）
  assert.ok(/this\._srcRateGuardCount = \(this\._srcRateGuardCount \|\| 0\) \+ 1;/.test(videoSrc),
    '窗口更新带丢帧保护计数');
  assert.ok(/if \(this\._srcRateGuardCount < 3\) srcFps = this\._srcFps;/.test(videoSrc),
    '连续 3 窗口确认才改写源帧率');
});

test('源码锚点：壁钟口径接入目标/闸门/压力/预算/断链；ratechange 监听对称；状态字段', () => {
  const targetAt = videoSrc.indexOf('_rifeUpdateTarget() {');
  const targetBody = videoSrc.slice(targetAt, videoSrc.indexOf('\n  // ★ 2.2.9：实测呈现节奏', targetAt));
  assert.ok(/const wallTheo = this\._rifeWallSrcFps\(\);/.test(targetBody), '目标源帧率用壁钟口径');
  assert.ok(/const timeMode = \(typeof this\._rifeTimePlanAvailable === 'function' && this\._rifeTimePlanAvailable\(\)\);/.test(targetBody), '时基可用判定');
  assert.ok(/const src = timeMode \? wallTheo : this\._rifeActualSrcFps\(wallTheo\);/.test(targetBody), '时基模式用理论壁钟率，回退模式按实测到达率');
  assert.ok(/RIFE 倍速 ' \+ rate/.test(targetBody), '倍速目标日志');

  const gateAt = videoSrc.indexOf('_rifeFpsCapGate() {');
  const gateBody = videoSrc.slice(gateAt, videoSrc.indexOf('\n  // ★ 2.2.7：RIFE 呈现是否处于可工作状态', gateAt));
  assert.ok(/const mediaSrc = this\._estimateSrcFps\(\) \|\| 0;/.test(gateBody));
  assert.ok(/const est = mediaSrc > 0 \? mediaSrc \* rate : 0;/.test(gateBody));
  assert.ok(/const stable = \(this\._srcFps \|\| 0\) \*/.test(gateBody), '恢复判定同用壁钟口径');
  assert.ok(/fps × ' \+ rate \+ '×/.test(gateBody), '上限关闭日志带倍率');

  const pressureAt = videoSrc.indexOf('_notePresentPressure() {');
  const pressureBody = videoSrc.slice(pressureAt, videoSrc.indexOf('\n  // ★ 2.2.9：呈现帧率不足以插帧时暂挂', pressureAt));
  assert.ok(/const target = this\._rifeOutFps \|\| 0;/.test(pressureBody), '压力目标用壁钟输出目标');
  assert.ok(!/const target = src \* mul/.test(pressureBody), '旧媒体×倍率目标已移除');

  assert.ok(/const canHalfRate = fps >= 45 && Math\.abs\(rate - 1\) <= 0\.01 && !halfOff;/.test(videoSrc),
    '非 1× 禁用半速');
  assert.ok(/const fps = Math\.max\(1, this\._rifeWallSrcFps\(\) \|\| this\._cbFps \|\| 0\);/.test(videoSrc),
    'GPU 预算用壁钟源帧率');
  const tickAt = videoSrc.indexOf('_rifeOnSourceTick(now) {');
  const tickBody = videoSrc.slice(tickAt, videoSrc.indexOf('\n  _ensureRifePresenter() {', tickAt));
  assert.ok(/const breakMs = Math\.max\(250, 250 \/ rate\);/.test(tickBody), '断链阈值随倍率缩放');
  assert.ok(/if \(this\._rifeDisplayHidden\(\)\) return;/.test(tickBody), '隐藏守卫');

  // ratechange 监听在 startRendering 注册、stopRendering 对称移除
  const startAt = videoSrc.indexOf('  startRendering() {');
  const startBody = videoSrc.slice(startAt, videoSrc.indexOf('\n  _renderWithVideoFrameCallback', startAt));
  assert.ok(/addEventListener\('ratechange', this\._rifeRateChangeHandler\)/.test(startBody), '注册 ratechange');
  const stopAt = videoSrc.indexOf('  stopRendering() {');
  const stopBody = videoSrc.slice(stopAt, videoSrc.indexOf('\n  destroy() {', stopAt));
  assert.ok(/removeEventListener\('ratechange', this\._rifeRateChangeHandler\)/.test(stopBody), '移除 ratechange');
  assert.ok(/this\._rifeRateChangeHandler = null;/.test(stopBody));
  assert.ok(/this\._rifeLoopTickAt = 0;/.test(stopBody), '停渲染复位停摆基准');

  // 状态输出字段（P1 可观测）
  assert.ok(/rate: \(typeof this\._rifePlaybackRate === 'function'\)/.test(videoSrc));
  assert.ok(/wallSrcFps: \(typeof this\._rifeWallSrcFps === 'function'\)/.test(videoSrc));
  assert.ok(/hidden: \(typeof this\._rifeDisplayHidden === 'function'\)/.test(videoSrc));
  assert.ok(/stalled: \(typeof this\._rifePresentStalled === 'function'/.test(videoSrc));
  assert.ok(/hiddenAt: this\._rifeHiddenAt \|\| 0/.test(videoSrc));
  assert.ok(/const _RIFE_PRESENT_STALL_MS = 500;/.test(videoSrc));
  assert.ok(/const _RIFE_RESUME_GRACE_MS = 300;/.test(videoSrc));
});

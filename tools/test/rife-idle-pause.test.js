'use strict';
/**
 * 2026-12-21（P0-A / P0-B / P0-C）：暂停/不播放态 GPU 高占用修复。
 *
 * 根因：暂停 5fps 定格重绘被 `_noteDrawCadence` 计入真实绘制节拍 → 被
 * `_notePresentPressure` 误判「绘制撑不住」→ 暂停期间降档 + 后台调优风暴；
 * 同时暂停期 60Hz rAF 呈现循环空转、预热计时跨暂停误超时。
 *
 * 覆盖：
 *   - P0-A `_rifeMediaIdle` 判定 + 各决策入口门禁（压力/健康/miss/预 warm/生成/节拍）
 *   - P0-B 暂停定格改 200ms 定时器看护（不续订 rAF、不计节拍/帧数/槽位）
 *   - P0-C 跨暂停 warming 计时刷新、reset 不清定时器
 *   - 源码锚点（ended 监听对称、rAF 续订不含 paused、各入口含空闲门禁）
 *
 * 运行：node --test tools/test/rife-idle-pause.test.js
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
  const timers = new Map();
  let timerSeq = 0;
  const ctx = {
    console: {
      log: noop,
      info: (...a) => logs.push(a.join(' ')),
      warn: (...a) => logs.push(a.join(' ')),
      error: noop,
    },
    Promise, Map, Set, WeakSet, WeakMap, Math, Object, Array, JSON,
    String, Number, Boolean, Error, TypeError, Float32Array, Uint16Array, Uint8Array, Date,
    setTimeout, clearTimeout,
    setInterval: (fn, ms) => { const id = ++timerSeq; timers.set(id, { fn, ms }); return id; },
    clearInterval: (id) => { timers.delete(id); },
    performance: { now: () => clock.t },
    document: {
      hidden: false,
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
  ctx.__R.logs = logs;
  ctx.__R.timers = timers;
  ctx.__R.clock = clock;
  return ctx.__R;
}

const NOW = 100000;

function makeStub(R, overrides) {
  const stub = Object.create(R.VideoRenderer.prototype);
  Object.assign(stub, {
    destroyed: false,
    isRendering: true,
    settings: {
      frameInterpolation: 2, rifeMultiplier: 2, rifeMaxFps: 60, rifeQualityMode: '1080p',
    },
    video: {
      videoWidth: 1920, videoHeight: 1080, paused: false, ended: false,
      readyState: 4, playbackRate: 1,
    },
    _rifeDegraded: false,
    _rifeFpsCapped: false,
    _rifePresentPaused: false,
    _rifeWarming: false,
    _rifeWarmingAt: 0,
    _rifeSlotStarved: false,
    hdrMode: 0,
    _rifeCorsBlocked: false,
    device: {},
    _rifeMidTex: null,
    _rifePrevTex: null,
    _rifeHasPrev: false,
    _rifeDrawKind: '',
    _rifeDrawTex: null,
    _rifeOutFps: 0,
    _rifeOutPeriod: 0,
    _rifeEffMul: 1,
    _rifeOutCarry: 0,
    _rifeSlots: [],
    _rifeSlotIdx: 0,
    _rifePairReady: false,
    _rifePairTexB: null,
    _rifeNextSlotAt: 0,
    _rifeBgCache: [],
    _rifePairSeen: true,
    _rifeSteadySince: NOW - 6000,
    _rifeCleanAt: NOW - 6000,
    _rifeTierIdx: 0,
    _rifeTierAdaptive: true,
    _rifePrewarmTierIdx: -1,
    _rifeTierLatchedByMiss: false,
    _rifeTierUpTried: false,
    _rifeTierUpBan: false,
    _rifeTierDownWhy: '',
    _rifeTierFloorIdx: 0,
    _rifeTierDownStreak: 0,
    _rifeTierUpStreak: 0,
    _rifeTierCooldownUntil: 0,
    _srcFps: 30,
    _cbFps: 30,
    _mediaDtMin: 1 / 30,
    _rifeGpuTimes: [],
    _rifeMissWinTimes: [],
    _rifeMissAtHealth: 0,
    _rifeMissBurstCount: 0,
    _rifeMissActed: false,
    _rifeDrawWasMiss: false,
    _rifeDrawMidCount: 0,
    _rifeDrawSrcCount: 0,
    _rifeMissMid: 0,
    _rifeMissSrc: 0,
    _rifeMissCut: 0,
    _rifeDrawTimes: [],
    _rifeDrawMids: [],
    _drawTimes: [],
    _drawFpsNow: 0,
    _rifePausedTimer: 0,
    _rifePausedDrawAt: 0,
    _rifePausedDraws: 0,
    _rifePresPressSince: 0,
    _rifeRafId: 0,
    _rifeLoopRunning: false,
    _rifeContentW: 0,
    _rifeContentH: 0,
    _rifeEpoch: 0,
    _rifeGenPending: false,
    _rifeBusy: false,
    _rifeTexW: 1920,
    _rifeTexH: 1088,
    _rifeDutyAt: 0, _rifeDutyBusy: 0, _rifeDutySpan: 0, _rifeDutyPct: null,
    draws: [],
    _drawOnce(record) {
      this.draws.push({ kind: this._rifeDrawKind, tex: this._rifeDrawTex, record: !!record });
      return true;
    },
  }, overrides || {});
  return stub;
}

function pausedVideo(extra) {
  return Object.assign({
    videoWidth: 1920, videoHeight: 1080, paused: true, ended: false,
    readyState: 4, playbackRate: 1,
  }, extra || {});
}

function withHdrRife(R, impl) {
  R.ctx.HdrRife = Object.assign({
    isReady() { return false; },
    prewarm() { this.prewarmCalls.push([...arguments]); return false; },
    prewarmCalls: [],
  }, impl || {});
  return R.ctx.HdrRife;
}

// ---------------------------------------------------------------- P0-A

test('P0-A 行为：_rifeMediaIdle 判定四种空闲态与正常播放', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  const idle = (video) => proto._rifeMediaIdle.call(makeStub(R, { video }));

  assert.equal(idle(null), true, '无 video → 空闲');
  assert.equal(idle({ paused: true, readyState: 4, playbackRate: 1 }), true, '暂停 → 空闲');
  assert.equal(idle({ paused: false, ended: true, readyState: 4, playbackRate: 1 }), true, '结束 → 空闲');
  assert.equal(idle({ paused: false, ended: false, readyState: 1, playbackRate: 1 }), true, '未就绪(readyState<2) → 空闲');
  assert.equal(idle({ paused: false, ended: false, readyState: 4, playbackRate: 0 }), true, '停帧速率 0 → 空闲');
  assert.equal(idle({ paused: false, ended: false, readyState: 2, playbackRate: 1 }), false, '正常播放（readyState=2）→ 非空闲');
  assert.equal(idle({ paused: false }), false, '缺少 readyState/playbackRate 字段不误判空闲');
});

test('P0-A 行为：暂停时 _notePresentPressure 不降档；正常播放同条件仍触发（回归保护）', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  let now = NOW;
  R.clock.t = now;
  delete R.ctx.HdrRife;

  const common = {
    _srcFps: 30, _cbFps: 30,
    _rifeOutFps: 60,       // ★ 2026-12-23（P0-A）：压力目标改壁钟输出目标
    _rifeGpuTimes: [16, 16, 16, 16],
    _drawFpsNow: 5,       // 暂停定格 5fps
    _rifePairSeen: true,
    _rifeSteadySince: NOW - 6000,
  };

  // 暂停：持续 3s 的 5fps 重绘 + gpu 16ms 不得动作
  const paused = makeStub(R, Object.assign({}, common, { video: pausedVideo() }));
  for (let i = 0; i < 6; i++) {
    proto._notePresentPressure.call(paused);
    assert.equal(paused._rifePresPressSince, 0, '暂停拍不累计压力计时');
    now += 600;
    R.clock.t = now;
  }
  assert.equal(paused._rifeTierIdx, 0, '暂停不降档');
  assert.equal(paused._rifeTierLatchedByMiss, false, '暂停不锁存');
  assert.ok(!R.logs.some((l) => /RIFE 输入降至/.test(l)), '暂停无降档日志');

  // 对照：正常播放同条件 → 持续 2s 后触发降一档
  now = NOW;
  R.clock.t = now;
  const playing = makeStub(R, common);
  proto._notePresentPressure.call(playing);
  assert.equal(playing._rifeTierIdx, 0);
  now += 500; R.clock.t = now;
  proto._notePresentPressure.call(playing);
  assert.equal(playing._rifeTierIdx, 0, '不足 2s 不动作');
  now += 1600; R.clock.t = now;
  proto._notePresentPressure.call(playing);
  assert.equal(playing._rifeTierIdx, 1, '正常播放同条件仍触发降档（未因门禁退化）');
  assert.equal(playing._rifeTierLatchedByMiss, true);
});

test('P0-A 行为：暂停时 _rifeNoteSlotHealth 累计 miss 不动作，只同步快照', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  let now = NOW;
  R.clock.t = now;
  const stub = makeStub(R, {
    video: pausedVideo(), _rifeGpuTimes: [12, 12, 12, 12],
    _rifeMissBurstCount: 5,
  });

  const h = proto._rifeNoteSlotHealth.call(stub);
  assert.equal(h.count, 0);
  assert.equal(h.delta, 0);
  assert.equal(h.clean, false);
  assert.equal(stub._rifeMissAtHealth, 5, '快照同步，恢复后不会把暂停期计数当新 miss');
  assert.equal(stub._rifeMissWinTimes.length, 0, '不写入 miss 窗口');
  assert.equal(stub._rifeTierIdx, 0, '不降档');
  assert.equal(stub._rifeSlotStarved, false);
  assert.equal(stub._rifeMissActed, false, '不置动作锁');

  // 对照：正常播放 3 段 → 降档
  const playing = makeStub(R, { _rifeGpuTimes: [12, 12, 12, 12], _rifeMissBurstCount: 3 });
  proto._rifeNoteSlotHealth.call(playing);
  assert.equal(playing._rifeTierIdx, 1, '正常播放 3 段仍触发降档');
});

test('P0-A 行为：暂停时 _rifeMissAction 对原画档不置 starved、不关闭插帧', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  R.clock.t = NOW;
  let closeCalls = 0;
  const stub = makeStub(R, {
    video: pausedVideo(), _rifeTierAdaptive: false,
    _closeRifeForFpsCap() { closeCalls++; },
  });

  proto._rifeMissAction.call(stub, '槽位缺席事件 3 段（3s 内）');
  assert.equal(stub._rifeSlotStarved, false, '原画档暂停不置 starved');
  assert.equal(closeCalls, 0, '不调用 _closeRifeForFpsCap');
  assert.ok(!R.logs.some((l) => /原画档停止插帧保持源帧节奏/.test(l)), '无停止插帧日志');

  // 对照：正常播放原画档命中 → starved
  const playing = makeStub(R, {
    _rifeTierAdaptive: false,
    _closeRifeForFpsCap() { closeCalls++; },
  });
  proto._rifeMissAction.call(playing, '槽位缺席事件 3 段（3s 内）');
  assert.equal(playing._rifeSlotStarved, true, '正常播放原画档仍走 starved 出口');
  assert.equal(closeCalls, 1);
});

test('P0-A 行为：暂停/结束时 _maybePrewarmNextRifeTier 不发起后台调优', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  R.clock.t = NOW;
  let h = withHdrRife(R);

  proto._maybePrewarmNextRifeTier.call(makeStub(R, { video: pausedVideo() }));
  assert.equal(h.prewarmCalls.length, 0, '暂停不预 warm');
  assert.ok(!R.logs.some((l) => /预 warm 下一档网格/.test(l)), '暂停无预 warm 日志');

  proto._maybePrewarmNextRifeTier.call(makeStub(R, {
    video: pausedVideo({ paused: false, ended: true }),
  }));
  assert.equal(h.prewarmCalls.length, 0, '结束态不预 warm');

  // 对照：正常播放稳态 5s → 仍发起一次
  const ok = makeStub(R);
  proto._maybePrewarmNextRifeTier.call(ok);
  assert.equal(h.prewarmCalls.length, 1, '正常稳态仍预 warm');
  assert.equal(ok._rifePrewarmTierIdx, 1);
  delete R.ctx.HdrRife;
});

test('P0-A 行为：暂停时 _rifeOnTierChange 不发起新档预热（仍正常清理状态）', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  R.clock.t = NOW;
  const h = withHdrRife(R);

  const paused = makeStub(R, { video: pausedVideo(), _rifeTierIdx: 1 });
  proto._rifeOnTierChange.call(paused, 'down');
  assert.equal(h.prewarmCalls.length, 0, '暂停换档不 prewarm');
  assert.equal(paused._rifeWarming, false, '状态照常清理');
  assert.equal(paused._rifeSlots.length, 0);
  assert.ok(R.logs.some((l) => /RIFE 输入/.test(l)), '换档日志照常输出');

  const playing = makeStub(R, { _rifeTierIdx: 1 });
  proto._rifeOnTierChange.call(playing, 'down');
  assert.equal(h.prewarmCalls.length, 1, '正常播放换档仍 prewarm 新网格');
  delete R.ctx.HdrRife;
});

test('P0-A 行为：暂停时生成入口不发起生成、_flushRifeGenPending 清挂起标记', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  R.clock.t = NOW;
  let gen = 0;
  R.ctx.HdrRife = {
    generateMids() { gen++; return Promise.resolve({ mids: [] }); },
    isReady() { return true; },
    prewarm() {},
  };

  const paused = makeStub(R, { video: pausedVideo(), _rifeProbeLogged: false });
  proto._maybeGenerateRifeMid.call(paused);
  assert.equal(gen, 0, '暂停不生成 mid');
  assert.equal(paused._rifeProbeLogged, false, '空闲门禁在探测日志/忙碌检查之前就返回');

  // _flushRifeGenPending：暂停时清标记且不生成
  const p2 = makeStub(R, { _rifeGenPending: true, video: pausedVideo() });
  p2._maybeGenerateRifeMid = () => { gen++; };
  proto._flushRifeGenPending.call(p2);
  assert.equal(p2._rifeGenPending, false, '挂起生成标记被清掉');
  assert.equal(gen, 0, '暂停不触发生成');

  // 对照：正常播放且 active → 触发生成
  const p3 = makeStub(R, { _rifeGenPending: true });
  p3._maybeGenerateRifeMid = () => { gen++; };
  proto._flushRifeGenPending.call(p3);
  assert.equal(p3._rifeGenPending, false);
  assert.equal(gen, 1, '正常播放仍触发生成');

  // 暂停时 rVFC 偶发回调（如暂停中 seek）走 _rifeOnSourceTick 不推进状态
  const p4 = makeStub(R, { video: pausedVideo(), _rifeSrcTickSeq: 7, _rifeSrcTickAt: 123 });
  proto._rifeOnSourceTick.call(p4, 99999);
  assert.equal(p4._rifeSrcTickSeq, 7, '暂停不推进源帧序号');
  assert.equal(p4._rifeSrcTickAt, 123, '暂停不更新源帧时刻');

  delete R.ctx.HdrRife;
});

test('P0-A 行为：暂停时 _noteDrawCadence 不污染 _drawFpsNow 与 _drawTimes', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  R.clock.t = NOW;
  const stub = makeStub(R, { video: pausedVideo() });

  proto._noteDrawCadence.call(stub);
  R.clock.t += 16;
  proto._noteDrawCadence.call(stub);
  assert.equal(stub._drawTimes.length, 0, '暂停绘制不进节拍窗口');
  assert.equal(stub._drawFpsNow, 0, '不计算/覆盖 _drawFpsNow');

  // 对照：正常播放计入并算出节拍
  const playing = makeStub(R, { _drawTimes: [], _drawFpsNow: 0 });
  proto._noteDrawCadence.call(playing);
  R.clock.t += 20;
  proto._noteDrawCadence.call(playing);
  assert.equal(playing._drawTimes.length, 2);
  assert.ok(Math.abs(playing._drawFpsNow - 50) < 0.01, '正常播放按实际间隔计节拍（50fps）');
});

test('P0-A 行为：_resetRifeDecisionWindows 清空跨暂停窗口并刷新预热计时起点', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  R.clock.t = 50000;
  const stub = makeStub(R, {
    _rifeWarming: true,
    _rifeWarmingAt: 1000,          // 暂停前很久开始预热
    _rifePresPressSince: 123,
    _rifeMissWinTimes: [1, 2, 3],
    _rifeMissBurstCount: 9,
    _rifeMissActed: true,
    _rifeDrawWasMiss: true,
    _rifeDrawTimes: [1, 2],
    _rifeDrawMids: [1],
    _rifeCleanAt: 777,
    _drawTimes: [5, 6],
    _drawFpsNow: 5,
    _presentTickAt: 888,
    _presentDts: [10, 20],
  });

  proto._resetRifeDecisionWindows.call(stub);
  assert.equal(stub._rifePresPressSince, 0);
  assert.equal(stub._rifeMissWinTimes.length, 0);
  assert.equal(stub._rifeMissAtHealth, 9, '快照跟上当前累计段数');
  assert.equal(stub._rifeMissActed, false);
  assert.equal(stub._rifeDrawWasMiss, false);
  assert.equal(stub._rifeDrawTimes.length, 0);
  assert.equal(stub._rifeDrawMids.length, 0);
  assert.equal(stub._rifeCleanAt, 0);
  assert.equal(stub._drawTimes.length, 0);
  assert.equal(stub._drawFpsNow, 0);
  assert.equal(stub._presentTickAt, 0);
  assert.equal(stub._presentDts.length, 0);
  assert.equal(stub._rifeWarmingAt, 50000, '预热计时从恢复时刻重新起算');

  // 未预热时不擅改 _rifeWarmingAt
  stub._rifeWarming = false;
  R.clock.t = 90000;
  proto._resetRifeDecisionWindows.call(stub);
  assert.equal(stub._rifeWarmingAt, 50000);
});

test('P0-C 行为：暂停跨过 12s 预热超时不误降级（恢复刷新计时后再判）', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  R.clock.t = NOW;
  R.ctx.HdrRife = {
    generateMids() { return Promise.resolve({ mids: [] }); },
    isReady() { return false; },
    prewarm() {},
  };
  const stub = makeStub(R, {
    video: pausedVideo(),
    _rifeWarming: true,
    _rifeWarmingAt: NOW,
    _rifeTexW: 1920, _rifeTexH: 1088,
  });

  // 暂停持续 30s：暂停期间首拍/后续拍都不应判超时
  R.clock.t = NOW + 30000;
  proto._maybeGenerateRifeMid.call(stub);
  assert.equal(stub._rifeDegraded, false, '暂停期间不因预热超时降级');
  assert.equal(stub._rifeWarming, true, '预热态保留');
  assert.ok(!R.logs.some((l) => /调优超时/.test(l)), '无超时日志');

  // 恢复播放首拍前先刷新计时（_onPlay 内 _resetRifeDecisionWindows）
  proto._resetRifeDecisionWindows.call(stub);
  assert.equal(stub._rifeWarmingAt, NOW + 30000, '恢复时刷新 _rifeWarmingAt');
  stub.video = { videoWidth: 1920, videoHeight: 1080, paused: false, ended: false, readyState: 4, playbackRate: 1 };
  // 隔离后续纹理/目标计算，让流程走到预 warm 就绪判定分支
  Object.assign(stub, {
    _mediaSamples: 3,
    _rifeUpdateTarget() { return { mEff: 2 }; },
    _planRifePair() { return { phases: [0.5], entries: [] }; },
    _ensureRifeTextures() {},
    _rifeFpsCapGate() { return false; },
  });
  // 恢复首拍不会因跨暂停 30s 立即判超时（未就绪分支因计时刷新不触发 degrade）
  proto._maybeGenerateRifeMid.call(stub);
  assert.equal(stub._rifeDegraded, false, '恢复首拍不误降级');
  assert.ok(!R.logs.some((l) => /调优超时/.test(l)), '仍无超时日志');
  delete R.ctx.HdrRife;
});

// ---------------------------------------------------------------- P0-B

test('P0-B 行为：暂停定格改 200ms 定时器看护 —— 只画冻结帧、不计节拍/帧数/槽位', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  R.clock.t = NOW;
  const midTex = { id: 'mid' };
  const stub = makeStub(R, {
    video: pausedVideo(),
    _rifeMidTex: midTex,
    _rifePrevTex: { id: 'prev' }, _rifeHasPrev: true,
  });

  // 未暂停不启动
  const notPaused = makeStub(R, { video: { paused: false, ended: false, readyState: 4, playbackRate: 1 } });
  proto._startRifePausedKeepalive.call(notPaused);
  assert.equal(R.timers.size, 0, '播放态不启动定格定时器');

  proto._startRifePausedKeepalive.call(stub);
  assert.equal(R.timers.size, 1, '暂停启动 200ms 定时器');
  const timer = [...R.timers.values()][0];
  assert.equal(timer.ms, 200, '周期 200ms（~5fps）');
  proto._startRifePausedKeepalive.call(stub);
  assert.equal(R.timers.size, 1, '重复调用不叠多个定时器');

  // tick：画一次冻结帧（paused:true → _drawOnce(false)），不写 trace/统计/计数
  timer.fn();
  assert.equal(stub.draws.length, 1, 'tick 画一帧定格');
  assert.equal(stub.draws[0].kind, 'mid');
  assert.equal(stub.draws[0].tex, midTex, '优先冻结在最后 mid');
  assert.equal(stub.draws[0].record, false, '暂停重绘不计帧数/耗时（record=false）');
  assert.equal(stub._rifePausedDraws, 1, '定格重绘计数 +1');
  assert.equal(stub._rifePausedDrawAt, NOW, '记录定格时刻');
  assert.equal(stub._rifeDrawTimes.length, 0, '不进 RIFE 绘制节奏窗口');
  assert.equal(stub._drawTimes.length, 0, '不进真实绘制节拍窗口');
  assert.equal(stub._rifeDrawMidCount, 0, '不计入 mid 上屏计数');
  assert.equal(stub._rifeMissMid, 0, '不推进槽位、不计 miss');
  assert.equal(stub._rifeSlotIdx, 0, '不消耗槽位');

  // 无 mid 退回 prev 源帧
  stub._rifeMidTex = null;
  timer.fn();
  assert.equal(stub.draws.length, 2);
  assert.equal(stub.draws[1].tex.id, 'prev', '无 mid 时退回 prev 源帧定格');

  // 两者皆无 → 不画
  stub._rifeHasPrev = false;
  stub._rifePrevTex = null;
  timer.fn();
  assert.equal(stub.draws.length, 2, '无冻结纹理不画');

  // 页面隐藏 → 跳过
  stub._rifeMidTex = midTex;
  R.ctx.document.hidden = true;
  timer.fn();
  assert.equal(stub.draws.length, 2, 'document.hidden 时跳过定格重绘');
  R.ctx.document.hidden = false;

  // 非 active（降级/原画档 starved 等）→ 跳过
  stub._rifeDegraded = true;
  timer.fn();
  assert.equal(stub.draws.length, 2, '非 active 态不画');
  stub._rifeDegraded = false;

  // 已恢复播放 → tick 不画
  stub.video = { videoWidth: 1920, videoHeight: 1080, paused: false, ended: false, readyState: 4, playbackRate: 1 };
  timer.fn();
  assert.equal(stub.draws.length, 2, '恢复播放后定时器 tick 不画');

  // 停止：清定时器并复位节流时刻
  proto._stopRifePausedKeepalive.call(stub);
  assert.equal(stub._rifePausedTimer, 0);
  assert.equal(R.timers.size, 0, 'clearInterval 已调用');
  assert.equal(stub._rifePausedDrawAt, 0, '停定时器复位定格时刻');
});

test('P0-B 行为：结束态同走定格看护；_resetRifePresentationState 只清时刻不停定时器', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  R.clock.t = NOW;
  const stub = makeStub(R, {
    video: pausedVideo({ paused: false, ended: true }),
    _rifeMidTex: { id: 'm' },
  });

  proto._startRifePausedKeepalive.call(stub);
  assert.equal(R.timers.size, 1, 'ended 态同样启动定格定时器');
  const timer = [...R.timers.values()][0];
  timer.fn();
  assert.equal(stub.draws.length, 1, 'ended 态 tick 画冻结帧');

  // 暂停中改设置/换档会走 _resetRifePresentationState：时刻复位但定时器保持存活
  stub._rifePausedTimer = 42;
  proto._resetRifePresentationState.call(stub);
  assert.equal(stub._rifePausedDrawAt, 0, '呈现状态重置清定格时刻');
  assert.equal(stub._rifePausedTimer, 42, '不销毁定时器（生命周期只跟渲染与播放态走）');

  proto._stopRifePausedKeepalive.call(stub);
  R.ctx.document.hidden = false;
});

test('P0-B 源码锚点：rAF 续订不再含 paused；暂停/恢复/结束事件接线完整对称', () => {
  const ensAt = videoSrc.indexOf('  _ensureRifePresenter() {');
  assert.ok(ensAt > 0);
  const ensBody = videoSrc.slice(ensAt, videoSrc.indexOf('\n  _stopRifePresenter() {', ensAt));
  assert.ok(/!this\._rifeMediaIdle\(\)/.test(ensBody), 'rAF 续订前必须检查空闲门禁');
  assert.ok(!/this\.video\.paused\)/.test(ensBody.replace(/this\.video\.ended/g, '')), '续订条件不得再含 video.paused');
  assert.ok(/this\._rifePresentActive\(\) \|\| this\._rifePresentPaused \|\| followSampling/.test(ensBody),
    '续订仅由呈现需求驱动');

  const playAt = videoSrc.indexOf('this._onPlay = () => {');
  const pauseAt = videoSrc.indexOf('this._onPause = () => {');
  assert.ok(playAt > 0 && pauseAt > 0);
  const play = videoSrc.slice(playAt, videoSrc.indexOf('};', playAt) + 2);
  const pause = videoSrc.slice(pauseAt, videoSrc.indexOf('};', pauseAt) + 2);
  assert.ok(/this\._stopRifePausedKeepalive\(\)/.test(play), '_onPlay 停定格定时器');
  assert.ok(/this\._resetRifeDecisionWindows\(\)/.test(play), '_onPlay 清决策窗口/刷新预热计时');
  assert.ok(/this\._requestRepaint\(\)/.test(play), '_onPlay 仍走 _requestRepaint 绘制闸');
  assert.ok(/this\._startRifePausedKeepalive\(\)/.test(pause), '_onPause 启动定格定时器');
  assert.ok(/this\._stopRifePresenter\(\)/.test(pause), '_onPause 停 RIFE rAF 呈现循环');
  assert.ok(/this\._resetRifeDecisionWindows\(\)/.test(pause), '_onPause 清决策窗口');
  assert.ok(/this\._onEnded = \(\) => \{ this\._onPause\(\); \};/.test(videoSrc), 'ended 复用暂停处理');
  assert.ok(/addEventListener\('ended', this\._onEnded\)/.test(videoSrc), '注册 ended 监听');
  assert.ok(/removeEventListener\('ended', this\._onEnded\)/.test(videoSrc), '移除 ended 监听（对称）');
  assert.ok(/this\._stopRifePausedKeepalive\(\)/.test(videoSrc.slice(
    videoSrc.indexOf('  stopRendering() {'), videoSrc.indexOf('  stopRendering() {') + 600)),
  'stopRendering 清理定时器');
});

test('P0-A 源码锚点：全部决策/生成入口带空闲门禁，rVFC/rAF 路径空闲不生成', () => {
  const bodyOf = (sig) => {
    const a = videoSrc.indexOf(sig);
    assert.ok(a > 0, '找不到 ' + sig);
    const rest = videoSrc.slice(a + sig.length);
    const m = /\n {2}(?:async )?[A-Za-z_$][\w$]*\([^)\n]*\) \{\n/.exec(rest);
    assert.ok(m, '找不到 ' + sig + ' 的终点');
    return videoSrc.slice(a, a + sig.length + m.index);
  };
  for (const sig of [
    '  _rifeNoteSlotHealth() {',
    '  _rifeMissAction(why) {',
    '  _notePresentPressure() {',
    '  _maybePrewarmNextRifeTier() {',
    '  _maybeGenerateRifeMid() {',
    '  _flushRifeGenPending() {',
    '  _noteDrawCadence() {',
    '  _rifeOnSourceTick(now) {',
    '  _rifeOnTierChange(why) {',
  ]) {
    assert.ok(/_rifeMediaIdle\(\)/.test(bodyOf(sig)), sig + ' 必须带空闲门禁');
  }

  // rVFC 回调：空闲不推进/不生成
  const rvfcAt = videoSrc.indexOf('  _renderWithVideoFrameCallback() {');
  const rvfc = videoSrc.slice(rvfcAt, videoSrc.indexOf('  // 回调里的异常只记账', rvfcAt));
  const idleGuardAt = rvfc.indexOf('if (!this._rifeMediaIdle()) {');
  assert.ok(idleGuardAt > 0, 'rVFC 回调带空闲门禁');
  const genAt = rvfc.indexOf('this._maybeGenerateRifeMid()');
  assert.ok(genAt > idleGuardAt, 'rVFC 生成路径位于空闲门禁之后');
  assert.ok(/this\._rifeOnSourceTick\(now\);\s*\/\//.test(rvfc), '_rifeOnSourceTick 仍为 rVFC 首步');

  // rAF 回退路径：空闲走 200ms 低频定格重绘、不生成
  const rafAt = videoSrc.indexOf('  _renderWithAnimationFrame() {');
  const raf = videoSrc.slice(rafAt, videoSrc.indexOf('  _ensureVideoTexture(w, h', rafAt));
  assert.ok(/if \(!this\._rifeMediaIdle\(\)\) \{/.test(raf), '回退路径空闲分支');
  assert.ok(/now - this\._rifePausedDrawAt >= 200/.test(raf), '回退路径空闲 5fps 节流');
  assert.ok(/this\._drawOnce\(false\);/.test(raf), '回退路径空闲重绘不计帧数/节拍');

  // 状态诊断字段
  assert.ok(/idle: \(typeof this\._rifeMediaIdle === 'function'\) \? this\._rifeMediaIdle\(\) : null/.test(videoSrc),
    '状态输出带 idle 字段');
  assert.ok(/pausedDraws: this\._rifePausedDraws \|\| 0/.test(videoSrc), '状态输出带 pausedDraws 计数');
});

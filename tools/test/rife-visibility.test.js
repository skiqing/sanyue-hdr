'use strict';
/**
 * 2026-12-23（P0-B）：可见性/遮挡 —— 显式挂起与恢复重建。
 *
 * 背景：最小化/切到其他程序时 Chrome 会停 rAF/rVFC，副作用上确实暂停了插帧，
 * 但代码没有显式状态机：依赖浏览器行为、恢复首帧连续 miss 污染健康窗口、
 * 隐藏期跨过 12s 预热超时会误降级、无 rAF 停摆兜底。
 *
 * 方案：
 *   - visibilitychange → hidden：_rifeSuspendForHidden 清连续性/决策窗口/停呈现循环，
 *     不暂停视频、不改 tier/latched/halfRate/starved，刷新预热计时；
 *   - visible：_rifeResumeFromHidden 重建 + 300ms 恢复宽限（空槽只画实时源帧、
 *     不计 miss 事件，trace 标 resume:1）；
 *   - rAF 停摆 >500ms 视作一次隐藏式挂起并恢复（覆盖 hidden 未触发场景）；
 *   - 生成/决策入口统一隐藏/停摆守卫（冻结 profile 决策）。
 *
 * 运行：node --test tools/test/rife-visibility.test.js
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
  const raf = { calls: 0, canceled: 0, last: null };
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
      removeEventListener: noop,
      body: null,
      documentElement: { dataset: {} },
    },
    window: {},
    navigator: { platform: 'Win32', gpu: null },
    MutationObserver: FakeObserver,
    IntersectionObserver: FakeObserver,
    requestAnimationFrame: (fn) => { raf.calls++; raf.last = fn; return raf.calls; },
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
    _rifeTexW: 1920,
    _rifeTexH: 1088,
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
    _rifeDrawTrace: [],
    _rifeDrawTraceIdx: 0,
    _rifeDrawMidCount: 0,
    _rifeDrawSrcCount: 0,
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
    _rifeCorsBlocked: false,
    _rifeInputCpuTimes: [],
    _rifeInputFrames: 0,
    _rifeInputSubmits: 0,
    _rifeLateSlots: 0,
    _rifeFrameIdx: 0,
    draws: [],
    _drawOnce(record) {
      this.draws.push({ kind: this._rifeDrawKind, tex: this._rifeDrawTex, record: !!record });
      return true;
    },
    _swapRifeTextures() {
      const t = this._rifePrevTex;
      this._rifePrevTex = this._rifeCurrTex;
      this._rifeCurrTex = t;
      this._rifeHasPrev = true;
    },
  }, overrides || {});
  return stub;
}

function setHidden(R, hidden) {
  R.ctx.document.hidden = hidden;
  R.ctx.document.visibilityState = hidden ? 'hidden' : 'visible';
}

// ---------------------------------------------------------------- 判定函数

test('行为：_rifeDisplayHidden 识别 hidden/visibilityState 并兼容缺失 document 与逃逸阀', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  const s = makeStub(R);
  const hidden = () => proto._rifeDisplayHidden.call(s);

  setHidden(R, false);
  assert.equal(hidden(), false, '可见态 → false');
  R.ctx.document.hidden = true;
  assert.equal(hidden(), true, 'document.hidden=true → true');
  R.ctx.document.hidden = false;
  R.ctx.document.visibilityState = 'hidden';
  assert.equal(hidden(), true, 'visibilityState=hidden → true');
  setHidden(R, false);

  R.ctx.document = undefined;
  assert.equal(hidden(), false, '无 document 环境兼容返回 false');
  R.ctx.document = {
    hidden: true, visibilityState: 'hidden', addEventListener() {}, removeEventListener() {},
    documentElement: { dataset: {} },
  };
  assert.equal(hidden(), true);
  R.ctx.document.documentElement.dataset.rifeVisSuspend = '0';
  assert.equal(hidden(), false, '逃逸阀 rifeVisSuspend=0 → 不按隐藏挂起');
  delete R.ctx.document.documentElement.dataset.rifeVisSuspend;
});

test('行为：_rifePresentStalled —— 播放中 >500ms 无呈现拍才算；暂停/空闲/隐藏/非 RIFE 活动均不算', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  const s = makeStub(R, { _rifeLoopTickAt: 1000 });
  const stalled = (now) => proto._rifePresentStalled.call(s, now);

  assert.equal(stalled(1100), false, '间隔 100ms 正常');
  assert.equal(stalled(1500), false, '恰好 500ms 不算');
  assert.equal(stalled(1501), true, '>500ms 判定停摆');

  s.video.paused = true;
  assert.equal(stalled(5000), false, '暂停/空闲不算停摆');
  s.video.paused = false;

  setHidden(R, true);
  assert.equal(stalled(5000), false, '隐藏态由显式挂起处理，不算停摆');
  setHidden(R, false);

  s._rifeLoopTickAt = 0;
  assert.equal(stalled(5000), false, '尚无呈现拍基准不算停摆');
  s._rifeLoopTickAt = 1000;

  s._rifeDegraded = true;
  assert.equal(stalled(5000), false, 'RIFE 已降级（循环本来不跑）不算停摆');
  s._rifeDegraded = false;

  s.settings.rifeFollowRefresh = true;
  s._rifeFpsCapped = true;
  s._presentFps = 60;
  assert.equal(stalled(5000), true, '跟随刷新率模式因上限关闭时仍保持采样循环，停摆同样适用');
  s._rifeFpsCapped = false;
  s.settings.rifeFollowRefresh = false;

  R.ctx.document.documentElement.dataset.rifeVisSuspend = '0';
  assert.equal(stalled(5000), false, '逃逸阀关闭停摆恢复');
  delete R.ctx.document.documentElement.dataset.rifeVisSuspend;
});

// ---------------------------------------------------------------- 隐藏挂起 / 恢复

test('行为：hidden 挂起 —— 清连续性/窗口/停 rAF，不暂停播放、不改 tier/latched/halfRate，预热计时刷新', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  R.clock.t = 50000;
  let stopCalls = 0;
  const s = makeStub(R, {
    _rifeHasPrev: true,
    _rifePrevTex: { id: 'prev' },
    _rifeMidTex: { id: 'mid' },
    _rifeMidTexs: [{ id: 'mid' }],
    _rifeSlots: [{ kind: 'source', tex: {} }],
    _rifeSlotIdx: 1,
    _rifePairReady: true,
    _rifePairTexB: { id: 'b' },
    _rifeMidPending: true,
    _rifeMidShown: true,
    _rifeOutCarry: 0.4,
    _rifeNextSlotAt: 100,
    _rifeSnapLastAt: 200,
    _rifeGenPending: true,
    _rifeEpoch: 5,
    _rifeLastShownTex: { id: 'shown' },
    _rifeMissWinTimes: [49000, 49100],
    _rifeMissBurstCount: 7,
    _rifeMissAtHealth: 2,
    _rifeMissActed: true,
    _rifeDrawWasMiss: true,
    _rifeDrawTimes: [1, 2],
    _rifeDrawMids: [1],
    _rifeCleanAt: 48000,
    _drawTimes: [3, 4],
    _drawFpsNow: 59,
    _presentTickAt: 49500,
    _presentDts: [16, 17],
    _rifePairSeen: true,
    _rifeSteadySince: 40000,
    _rifePresPressSince: 123,
    _rifeWarming: true,
    _rifeWarmingAt: 1000,
    _rifeTierIdx: 1,
    _rifeTierLatchedByMiss: true,
    _rifeHalfRate: true,
    _rifePresentPaused: false,
    _rifeSlotStarved: false,
    _stopRifePresenter() { stopCalls++; this._rifeRafId = 0; },
  });
  setHidden(R, true);
  proto._onVisibilityChange.call(s);

  assert.equal(s._rifeHiddenAt, 50000, '记录隐藏挂起时刻');
  assert.equal(s._rifeResumePending, true, '下一源帧按不连续重建');
  assert.equal(s._rifeHasPrev, false);
  assert.equal(s._rifeLastShownTex, null);
  assert.equal(s._rifeMidTex, null);
  assert.equal(s._rifeMidTexs.length, 0);
  assert.equal(s._rifeSlots.length, 0);
  assert.equal(s._rifeSlotIdx, 0);
  assert.equal(s._rifePairReady, false);
  assert.equal(s._rifePairTexB, null);
  assert.equal(s._rifeMidPending, false);
  assert.equal(s._rifeMidShown, false);
  assert.equal(s._rifeOutCarry, 0);
  assert.equal(s._rifeNextSlotAt, 0);
  assert.equal(s._rifeSnapLastAt, 0);
  assert.equal(s._rifeGenPending, false);
  assert.equal(s._rifeEpoch, 6, 'epoch++ 作废在途生成/切镜/预热回调');
  assert.equal(s._rifeMissWinTimes.length, 0, 'miss 窗口清空');
  assert.equal(s._rifeMissAtHealth, 7, '快照同步累计段数');
  assert.equal(s._rifeMissActed, false);
  assert.equal(s._rifeDrawWasMiss, false);
  assert.equal(s._rifeDrawTimes.length, 0);
  assert.equal(s._drawTimes.length, 0);
  assert.equal(s._drawFpsNow, 0);
  assert.equal(s._presentTickAt, 0);
  assert.equal(s._presentDts.length, 0);
  assert.equal(s._rifeCleanAt, 0);
  assert.equal(s._rifePairSeen, false);
  assert.equal(s._rifeSteadySince, 0);
  assert.equal(s._rifePresPressSince, 0);
  assert.equal(stopCalls, 1, '显式停 rAF 呈现循环');
  assert.equal(s._rifeWarming, true, '预热态保留');
  assert.equal(s._rifeWarmingAt, 50000, '预热计时在挂起时刻刷新（隐藏期不计入 12s）');
  assert.equal(s._rifeTierIdx, 1, '档位保留');
  assert.equal(s._rifeTierLatchedByMiss, true, '锁存保留');
  assert.equal(s._rifeHalfRate, true, '半速能力保留');
  assert.equal(s._rifePresentPaused, false, '不置暂挂（与呈现节奏不足区分）');
  assert.equal(s._rifeSlotStarved, false, '不置 starved');
  assert.equal(s.video.paused, false, '不暂停视频');
  assert.ok(R.logs.some((l) => /页面隐藏：挂起 RIFE/.test(l)), '隐藏挂起打一次 info');
  setHidden(R, false);
});

test('行为：visible 恢复 —— 重建标志 + 300ms 宽限 + 预热计时刷新 + 重启呈现循环；不累加隐藏期缺席', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  R.clock.t = 70000;
  let ensureCalls = 0, repaintCalls = 0;
  const s = makeStub(R, {
    _rifeHiddenAt: 50000,
    _rifeWarming: true,
    _rifeWarmingAt: 50000,
    _rifeMissWinTimes: [69000],
    _rifeMissBurstCount: 2,
    _rifePresPressSince: 99,
    _rifePairSeen: true,
    _rifeSteadySince: 60000,
    _ensureRifePresenter() { ensureCalls++; },
    _requestRepaint() { repaintCalls++; },
  });
  setHidden(R, false);
  proto._onVisibilityChange.call(s);
  assert.equal(s._rifeHiddenAt, 0, '清除隐藏时刻');
  assert.equal(s._rifeResumePending, true);
  assert.equal(s._rifeResumeGraceUntil, 70300, '恢复宽限 300ms');
  assert.equal(s._rifeLoopTickAt, 70000, '恢复首拍不被判停摆');
  assert.equal(s._rifePairSeen, false);
  assert.equal(s._rifeSteadySince, 0);
  assert.equal(s._rifeMissWinTimes.length, 0, '清空隐藏前窗口');
  assert.equal(s._rifePresPressSince, 0);
  assert.equal(s._rifeMissBurstCount, 2, '不累加隐藏期缺席（累计段数不变）');
  assert.equal(s._rifeWarming, true);
  assert.equal(s._rifeWarmingAt, 70000, '跨 20s 隐藏后预热计时从恢复时刻重新获得完整 12s');
  assert.equal(ensureCalls, 0, '预热态不重启 rAF（rVFC 分支继续推进预热）');
  assert.equal(repaintCalls, 0);
  assert.ok(R.logs.some((l) => /切回前台：重建 RIFE/.test(l)));

  // 正常活动态：恢复时重启呈现循环 + 请求一次重绘
  R.logs.length = 0;
  ensureCalls = 0; repaintCalls = 0;
  const s2 = makeStub(R, {
    _rifeHiddenAt: 50000,
    _ensureRifePresenter() { ensureCalls++; },
    _requestRepaint() { repaintCalls++; },
  });
  R.clock.t = 80000;
  proto._rifeResumeFromHidden.call(s2);
  assert.equal(ensureCalls, 1, '恢复后确保呈现循环在跑');
  assert.equal(repaintCalls, 1, '请求重绘实时源帧兜底');
  assert.equal(s2._rifeResumeGraceUntil, 80300);
});

test('行为：隐藏期间在途生成结果按 epoch 丢弃，_rifeBusy 仍正常释放', async () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  let resolveGen;
  const genPromise = new Promise((res) => { resolveGen = res; });
  const midTex = { id: 'mid-result' };
  R.ctx.HdrRife = {
    isReady: () => true,
    prewarm() {},
    generateMids() { return genPromise; },
  };
  const s = makeStub(R, {
    _rifeProbeLogged: true,
    _mediaSamples: 3,
    _rifeHasPrev: true,
    _rifePrevTex: { id: 'prev' },
    _rifeCurrTex: { id: 'curr' },
    _rifeOutTexs: [{ id: 'out' }],
    _rifeOutTexs2: [],
    _rifeUpdateTarget: () => ({ mEff: 2, src: 30, out: 60 }),
    _rifeFpsCapGate: () => false,
    _ensureRifeTextures() {},
    _copyVideoToRifeTex() { return true; },
    _rifeCutSubmitGpu: () => null,
    _rifeSceneCutCheck: () => false,
    _pickRifeOutTexs: () => [{ id: 'out' }],
  });
  proto._maybeGenerateRifeMid.call(s);
  assert.equal(s._rifeBusy, true, '生成在途');
  assert.equal(s._rifeSlots.length, 2, '本对槽位已发布（mid 占位 + source）');

  // 隐藏 → epoch++、槽位/连续性清空
  setHidden(R, true);
  proto._onVisibilityChange.call(s);
  assert.equal(s._rifeSlots.length, 0);
  const epochAfterHide = s._rifeEpoch;
  assert.ok(epochAfterHide >= 1, '隐藏作废在途生成');

  // 在途结果此刻才到 → 必须被 epoch 守卫丢弃
  resolveGen({ mids: [midTex] });
  await new Promise((res) => setTimeout(res, 0));
  assert.equal(s._rifeMidTex, null, '隐藏后到达的 mid 不得写回');
  assert.equal(s._rifeMidTexs.length, 0);
  assert.equal(s._rifeSlots.length, 0, '不得回填已作废槽位');
  assert.equal(s._rifeBusy, false, '_rifeBusy 仍由 finally 正常释放');
  assert.equal(s._rifeEpoch, epochAfterHide, '结果到达不改变 epoch');
  setHidden(R, false);
});

// ---------------------------------------------------------------- 隐藏/停摆守卫

test('行为：隐藏/停摆冻结全部生成与决策入口（不生成/不降档/不计窗口/不抽槽）', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  let now = 100000;
  R.clock.t = now;
  setHidden(R, true);

  // 1) _maybeGenerateRifeMid：在探测日志/忙碌检查之前返回
  let genCalls = 0;
  R.ctx.HdrRife = { isReady: () => true, prewarm() {}, generateMids() { genCalls++; return Promise.resolve({ mids: [] }); } };
  const s1 = makeStub(R, { _rifeProbeLogged: false, _mediaSamples: 3 });
  proto._maybeGenerateRifeMid.call(s1);
  assert.equal(s1._rifeProbeLogged, false, '隐藏守卫在探测日志之前');
  assert.equal(genCalls, 0, '隐藏不生成 mid');

  // 2) _flushRifeGenPending：清挂起标记不生成
  let flushGen = 0;
  const s2 = makeStub(R, { _rifeGenPending: true, _maybeGenerateRifeMid() { flushGen++; } });
  proto._flushRifeGenPending.call(s2);
  assert.equal(s2._rifeGenPending, false);
  assert.equal(flushGen, 0);

  // 3) _maybePrewarmNextRifeTier：不发起后台预热
  let prewarmCalls = 0;
  R.ctx.HdrRife = { isReady: () => false, prewarm() { prewarmCalls++; } };
  const s3 = makeStub(R, {
    _rifePairSeen: true, _rifeCleanAt: now - 6000, _rifeSteadySince: now - 6000, _rifeTierIdx: 0,
  });
  proto._maybePrewarmNextRifeTier.call(s3);
  assert.equal(prewarmCalls, 0, '隐藏不发起新预热');

  // 4) _rifeMissAction：自适应档不降档、原画档不 starved
  let tierCalls = 0, closeCalls = 0;
  const s4 = makeStub(R, {
    _rifeTierIdx: 0,
    _stepRifeTier() { tierCalls++; },
  });
  proto._rifeMissAction.call(s4, '槽位缺席事件 3 段（3s 内）');
  assert.equal(tierCalls, 0);
  assert.equal(s4._rifeTierLatchedByMiss, false);
  const s4b = makeStub(R, {
    _rifeTierAdaptive: false,
    _closeRifeForFpsCap() { closeCalls++; },
  });
  proto._rifeMissAction.call(s4b, '槽位缺席事件 3 段（3s 内）');
  assert.equal(s4b._rifeSlotStarved, false, '隐藏不置 starved');
  assert.equal(closeCalls, 0, '隐藏不关闭插帧');

  // 5) _notePresentPressure：冻结压力计时
  let tierCalls2 = 0;
  const s5 = makeStub(R, {
    _rifeOutFps: 60, _drawFpsNow: 30, _rifeGpuTimes: [8, 8, 8, 8],
    _stepRifeTier() { tierCalls2++; },
  });
  for (let i = 0; i < 5; i++) {
    proto._notePresentPressure.call(s5);
    now += 600; R.clock.t = now;
  }
  assert.equal(tierCalls2, 0);
  assert.equal(s5._rifePresPressSince, 0);

  // 6) _rifeNoteSlotHealth：不累计、只同步快照
  const s6 = makeStub(R, {
    _rifePairSeen: true, _rifeSteadySince: now - 6000, _rifeMissBurstCount: 5,
  });
  const h = proto._rifeNoteSlotHealth.call(s6);
  assert.equal(h.count, 0);
  assert.equal(h.delta, 0);
  assert.equal(h.clean, false);
  assert.equal(s6._rifeMissAtHealth, 5);
  assert.equal(s6._rifeMissWinTimes.length, 0);

  // 7) _noteDrawCadence：不污染绘制节拍窗口
  const s7 = makeStub(R, { _drawTimes: [], _drawFpsNow: 0 });
  proto._noteDrawCadence.call(s7);
  R.clock.t += 20;
  proto._noteDrawCadence.call(s7);
  assert.equal(s7._drawTimes.length, 0);
  assert.equal(s7._drawFpsNow, 0);

  // 8) _noteRifeGpuMs：不改档、不计占空比
  const s8 = makeStub(R, { _rifeGpuTimes: [], _rifeDutyAt: 0 });
  proto._noteRifeGpuMs.call(s8, 12);
  assert.equal(s8._rifeGpuTimes.length, 0);
  assert.equal(s8._rifeDutyAt, 0);

  // 9) _rifePresentTick：不消费槽位/不绘制/不计 miss
  const s9 = makeStub(R, {
    _rifeOutPeriod: 16.7,
    _rifeSlots: [{ kind: 'source', tex: { id: 's' } }],
    _rifeSlotIdx: 0,
  });
  proto._rifePresentTick.call(s9, 1000);
  assert.equal(s9._rifeSlotIdx, 0, '不消耗槽位');
  assert.equal(s9.draws.length, 0, '不提交绘制');
  assert.equal(s9._rifeMissMid, 0);
  assert.equal(s9._rifeMissBurstCount, 0);

  setHidden(R, false);
});

// ---------------------------------------------------------------- 恢复宽限 / 停摆恢复

test('行为：恢复宽限 300ms 内空槽只画实时源帧（trace 标 resume:1、不计 miss）；宽限后恢复计数', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  R.clock.t = 1000;
  const s = makeStub(R, {
    _rifeOutPeriod: 33,
    _presentFps: 0,           // 不启用 snap，走周期抽槽
    _rifeResumeGraceUntil: 1300,
    _rifeSlots: [],
    _rifeSlotIdx: 0,
    _rifeHasPrev: false,
    _rifePrevTex: null,
  });
  proto._rifePresentTick.call(s, 1000);
  assert.equal(s.draws.length, 1, '宽限空槽仍画实时源帧兜底');
  assert.equal(s.draws[0].record, true);
  assert.equal(s._rifeMissMid, 0, '宽限内不计 mid 缺席');
  assert.equal(s._rifeMissSrc, 0);
  assert.equal(s._rifeMissBurstCount, 0, '不产生缺席事件段');
  assert.equal(s._rifeDrawWasMiss, false);
  assert.equal(s._rifeLateSlots, 0, '不计迟到槽');
  assert.equal(s._rifeDrawTrace.length, 1);
  assert.equal(s._rifeDrawTrace[0].resume, 1, 'trace 标 resume 诊断');
  assert.equal(s._rifeDrawTrace[0].miss, 0);
  assert.equal(s._rifeDrawTrace[0].f, 0, '实时源帧兜底非 RIFE 纹理');

  // 宽限结束后空槽恢复正常缺席计数
  R.clock.t = 1340;
  proto._rifePresentTick.call(s, 1340);
  assert.equal(s._rifeMissMid, 1, '宽限后空槽计 mid 缺席');
  assert.equal(s._rifeMissBurstCount, 1, '进入缺席事件段');
  assert.equal(s._rifeDrawWasMiss, true);
  assert.equal(s._rifeDrawTrace.length, 2);
  assert.equal(s._rifeDrawTrace[1].miss, 1);
  assert.ok(!('resume' in s._rifeDrawTrace[1]), '正常缺席不标 resume');
});

test('行为：rAF 停摆 >500ms 经 _notePresentTick 触发隐藏式挂起清理并进入宽限', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  R.clock.t = 1600;
  let stopCalls = 0;
  const s = makeStub(R, {
    _rifeLoopTickAt: 1000,
    _rifeHasPrev: true,
    _rifePrevTex: { id: 'prev' },
    _rifeSlots: [{ kind: 'source', tex: {} }],
    _rifeEpoch: 4,
    _rifeWarming: false,
    _rifeMissWinTimes: [1500],
    _rifePresPressSince: 9,
    _rifePairSeen: true,
    _rifeSteadySince: 900,
    _stopRifePresenter() { stopCalls++; },
  });
  proto._notePresentTick.call(s, 1600, 1000);
  assert.equal(s._rifeStallAt, 1600, '记录停摆恢复时刻');
  assert.equal(s._rifeHiddenAt, 0, '不置 hidden 标记');
  assert.equal(s._rifeResumePending, true);
  assert.equal(s._rifeResumeGraceUntil, 1900, '进入 300ms 恢复宽限');
  assert.equal(s._rifeLoopTickAt, 1600);
  assert.equal(s._rifeHasPrev, false);
  assert.equal(s._rifeSlots.length, 0);
  assert.equal(s._rifeEpoch, 5);
  assert.equal(s._rifeMissWinTimes.length, 0);
  assert.equal(s._rifePresPressSince, 0);
  assert.equal(s._rifePairSeen, false);
  assert.equal(s._rifeSteadySince, 0);
  assert.equal(stopCalls, 1);
  assert.equal(s._presentTickAt, 1600, '恢复正常采样基准');
  assert.ok(R.logs.some((l) => /RIFE 呈现停摆（>500ms 无呈现拍）/.test(l)));
});

test('行为：预热/暂停/关闭等被动停链后的首拍不误判停摆（不刷日志/不清状态）', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  R.clock.t = 8000;
  // 预热期间 RIFE 呈现循环本来就不跑（active=false），首拍间隔再长也不是停摆
  const s = makeStub(R, {
    _rifeWarming: true,
    _rifeLoopTickAt: 1000,
    _rifeHasPrev: true,
    _rifeSlots: [{ kind: 'source', tex: {} }],
    _rifeEpoch: 3,
    _rifeMissWinTimes: [7000],
  });
  proto._notePresentTick.call(s, 8000, 1000);
  assert.equal(s._rifeStallAt, 0, '预热后首拍不算停摆');
  assert.equal(s._rifeHasPrev, true, '不清连续性');
  assert.equal(s._rifeSlots.length, 1);
  assert.equal(s._rifeEpoch, 3);
  assert.equal(s._rifeMissWinTimes.length, 1);
  assert.ok(!R.logs.some((l) => /呈现停摆/.test(l)), '无停摆日志');

  // 显式停链（_stopRifePresenter）清停摆基准，下次起链首拍无旧基准
  const s2 = makeStub(R, { _rifeLoopTickAt: 5000, _rifeRafId: 9 });
  proto._stopRifePresenter.call(s2);
  assert.equal(s2._rifeLoopTickAt, 0, '停链清基准');
  assert.equal(s2._rifeRafId, 0);
  // 正在运行的循环若被浏览器停掉（未调 _stopRifePresenter）基准仍在 → 恢复时判停摆
  const s3 = makeStub(R, { _rifeLoopTickAt: 1000 });
  assert.equal(proto._rifePresentStalled.call(s3, 1600), true);
});

test('行为：源帧 tick 发现 rAF 停摆 → 触发恢复清理并按不连续重建（不无限停摆）', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  R.clock.t = 1600;
  const s = makeStub(R, {
    _rifeLoopTickAt: 1000,
    _rifeSrcTickAt: 1000,
    _rifeResumePending: false,
    _rifeHasPrev: true,
    _rifePrevTex: { id: 'prev' },
    _rifeCurrTex: { id: 'curr' },
    _rifeSlots: [{ kind: 'source', tex: {} }],
    _rifeEpoch: 4,
    _rifeEffMul: 2,
    _rifeOutFps: 60,
    _rifeSrcTickSeq: 2,
  });
  proto._rifeOnSourceTick.call(s, 1600);
  assert.equal(s._rifeStallAt, 1600, '记录停摆');
  assert.equal(s._rifeResumeGraceUntil, 1900, '进入恢复宽限');
  assert.equal(s._rifeLoopTickAt, 1600, '停摆基准已刷新，避免下一拍重复触发');
  assert.equal(s._rifeSrcTickAt, 1600, '源帧 tick 正常推进');
  assert.equal(s._rifeSrcTickSeq, 3);
  assert.equal(s._rifeHasPrev, false, '连续性重建');
  assert.equal(s._rifeSlots.length, 0);
  assert.ok(s._rifeEpoch >= 6, 'epoch 递增作废在途结果');
  assert.ok(R.raf.calls >= 1, '重新拉起呈现循环');
  assert.ok(R.logs.some((l) => /RIFE 呈现停摆/.test(l)));
});

test('行为：_ensureRifePresenter 循环记录呈现拍并在隐藏时不续订 rAF', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  const s = makeStub(R, { _rifeLoopTickAt: 0 });
  setHidden(R, false);
  proto._ensureRifePresenter.call(s);
  assert.equal(R.raf.calls, 1, '首拍请求 rAF');
  const cb = R.raf.last;
  assert.equal(typeof cb, 'function');

  // 隐藏后回调拍：不采样/不绘制/不续订，并清停摆基准（避免恢复首拍误判停摆）
  setHidden(R, true);
  cb(1000);
  assert.equal(R.raf.calls, 1, '隐藏时不续订 rAF');
  assert.equal(s._rifeLoopTickAt, 0, '停链即清停摆基准');
  assert.equal(s._rifeRafId, 0);
  assert.equal(s.draws.length, 0);

  // 可见后重新起链可再次请求
  setHidden(R, false);
  proto._ensureRifePresenter.call(s);
  assert.equal(R.raf.calls, 2);
});

// ---------------------------------------------------------------- 源码锚点

test('源码锚点：visibilitychange/ratechange 监听注册与移除对称；隐藏/停摆守卫覆盖关键入口', () => {
  const startAt = videoSrc.indexOf('  startRendering() {');
  const startBody = videoSrc.slice(startAt, videoSrc.indexOf('\n  _renderWithVideoFrameCallback', startAt));
  assert.ok(/addEventListener\('visibilitychange', this\._rifeVisibilityHandler\)/.test(startBody),
    'startRendering 注册 visibilitychange');
  assert.ok(/addEventListener\('ratechange', this\._rifeRateChangeHandler\)/.test(startBody));

  const stopAt = videoSrc.indexOf('  stopRendering() {');
  const stopBody = videoSrc.slice(stopAt, videoSrc.indexOf('\n  destroy() {', stopAt));
  assert.ok(/removeEventListener\('visibilitychange', this\._rifeVisibilityHandler\)/.test(stopBody),
    'stopRendering 对称移除 visibilitychange');
  assert.ok(/this\._rifeVisibilityHandler = null;/.test(stopBody));
  assert.ok(/this\._rifeHiddenAt = 0;/.test(stopBody));
  assert.ok(/this\._rifeResumeGraceUntil = 0;/.test(stopBody));

  const visAt = videoSrc.indexOf('  _onVisibilityChange() {');
  const visBody = videoSrc.slice(visAt, videoSrc.indexOf('\n  }', visAt) + 4);
  assert.ok(/document|_rifeDisplayHidden/.test(visBody));
  assert.ok(/this\._rifeSuspendForHidden\(\)/.test(visBody), 'hidden → 挂起');
  assert.ok(/this\._rifeResumeFromHidden\(\)/.test(visBody), 'visible → 恢复');

  const bodyOf = (sig, endSig) => {
    const a = videoSrc.indexOf(sig);
    assert.ok(a > 0, '找不到 ' + sig);
    const b = endSig ? videoSrc.indexOf(endSig, a) : -1;
    assert.ok(b > a, '找不到 ' + sig + ' 的终点');
    return videoSrc.slice(a, b);
  };
  const guards = [
    ['  _maybeGenerateRifeMid() {', '  _noteRifeGpuMs(gpuMs, pairWallMs) {'],
    ['  _flushRifeGenPending() {', '  // ★ 2.2.8：呈现调度与绑定组一起作废'],
    ['  _rifeOnSourceTick(now) {', '  _ensureRifePresenter() {'],
    ['  _maybePrewarmNextRifeTier() {', '  // ★ 2.2.26：当前档位的内容尺寸标签'],
    ['  _rifeMissAction(why) {', '  // ★ 2.2.36（P0-C）：呈现压力降档'],
    ['  _notePresentPressure() {', '  // ★ 2.2.9：呈现帧率不足以插帧时暂挂'],
    ['  _rifeNoteSlotHealth() {', '  // ★ 2.2.36（P0-C）：统一降档动作'],
    ['  _noteDrawCadence() {', '  // ★ 1.2.51：DPR 变化'],
    ['  _noteRifeGpuMs(gpuMs, pairWallMs) {', '  // ★ 2.2.26：档位变更公共路径'],
    ['  _rifePresentTick(ts) {', '    // ★ 2.2.32：暂停期间'],
  ];
  for (const [sig, end] of guards) {
    const body = bodyOf(sig, end);
    assert.ok(/_rifeDisplayHidden\(\)/.test(body), sig + ' 必须带隐藏守卫');
    if (sig.includes('_maybeGenerateRifeMid') || sig.includes('_flushRifeGenPending')
      || sig.includes('_rifeOnSourceTick') || sig.includes('_maybePrewarmNextRifeTier')
      || sig.includes('_noteRifeGpuMs')) {
      assert.ok(/_rifePresentStalled\(/.test(body), sig + ' 必须带停摆守卫');
    }
  }
  // 隐藏 reschedule 条件
  const ensAt = videoSrc.indexOf('  _ensureRifePresenter() {');
  const ensBody = videoSrc.slice(ensAt, videoSrc.indexOf('\n  _stopRifePresenter() {', ensAt));
  assert.ok(/!this\._rifeDisplayHidden\(\)/.test(ensBody), '隐藏时不续订 rAF');
  assert.ok(/this\._rifeLoopTickAt = now;/.test(ensBody), '每拍记录呈现拍时刻');
  assert.ok(/const prevLoopAt = this\._rifeLoopTickAt \|\| 0;/.test(ensBody), '把上一拍传给停摆检测');

  // _notePresentTick 停摆检测
  const tickAt = videoSrc.indexOf('  _notePresentTick(now, prevLoopAt) {');
  assert.ok(tickAt > 0);
  const tickBody = videoSrc.slice(tickAt, videoSrc.indexOf('\n  // ★ 2026-12-21（P0-A）：媒体空闲判定', tickAt));
  assert.ok(/now - prevLoop > _RIFE_PRESENT_STALL_MS/.test(tickBody), '按 500ms 检测停摆');
  assert.ok(/this\._rifeHandleStall\(now\);/.test(tickBody));

  // _resetRifeState 复位新字段
  const resetAt = videoSrc.indexOf('  _resetRifeState() {');
  const resetBody = videoSrc.slice(resetAt, videoSrc.indexOf('\n  // ★ 阶段 2：重置降档', resetAt));
  assert.ok(/this\._rifeResumeGraceUntil = 0;/.test(resetBody));
  assert.ok(/this\._rifeHiddenAt = 0;/.test(resetBody));
  assert.ok(/this\._rifeLoopTickAt = 0;/.test(resetBody));
  assert.ok(/this\._rifeRateTargetKey = '';/.test(resetBody));
});

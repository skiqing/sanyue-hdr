'use strict';
/**
 * 2026-12-25：腾讯视频四类异常修复 —— 行为 + 源码锚点。
 *
 *   问题 1（下一集卡末帧）：换源判定改用完整 currentSrc（不截断 96）+ emptied/loadstart 事件
 *     轻量重置（清旧源失败退避/连续性/决策窗口 + 短宽限），_srcEventChange 驱动 readyState≥2
 *     后的全量换源重判；换源探测挪到 _renderFrame 退避/notready 早退之前。
 *   问题 2（拖动进度条抖动）：_onSeeked 补 _resetRifeDecisionWindows + seek 专用短宽限。
 *   问题 3（起播抖动）：预热 warm→active 手接给 300ms 宽限；宽限内不判呈现压力并清陈旧计时。
 *   问题 4（后台 + 双任务抖动）：停摆重建冷却 2s，窗内再次停摆 → 停摆挂起态（冻结生成/呈现/
 *     窗口判定，不再反复清空重建）；呈现拍连续稳定 500ms 后 _rifeResumeFromStall 重建一次。
 *
 * 运行：node --test tools/test/tencent-video-fixes.test.js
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

function baseStub() {
  return {
    destroyed: false,
    isRendering: true,
    failed: false,
    hdrMode: 0,
    sourceIsHDR: false,
    device: {},
    settings: {
      frameInterpolation: 2, rifeMultiplier: 2, rifeMaxFps: 60,
      rifeQualityMode: '1080p', capturePath: 'auto', cropTopPx: 0, hdrSourceMode: 'auto',
    },
    probe: { padded: false, isHDR: false, bt2020: false },
    video: {
      videoWidth: 1920, videoHeight: 1080, paused: false, ended: false,
      readyState: 4, playbackRate: 1, currentSrc: 'https://v.qq.com/a', src: '',
      style: {},
    },
    _srcFps: 30,
    _cbFps: 30,
    _mediaDtMin: 1 / 30,
    _mediaDtRef: 0,
    _dtSmallRejects: 0,
    _mediaSamples: 0,
    _lastMediaTime: -1,
    _rvfcBaseline: -1,
    _rvfcPresented: 0,
    _procSum: 0,
    _procCount: 0,
    _procWinSum: 0,
    _procWinCount: 0,
    _procWinMax: 0,
    _procMs: 0,
    _procMsMaxWin: 0,
    _cbTotal: 0,
    _fpsWindowStart: 0,
    _fpsWindowCount: 0,
    _winDrawn0: 0,
    _winPresented0: 0,
    _framesDrawn: 0,
    _drawFps: 0,
    _paceWindowStart: 0,
    _paceCb0: 0,
    _paceDrawn0: 0,
    _pacePresented0: 0,
    _paceDrift: 0,
    _paceLast: null,
    _renderMs: 0,
    _renderMsSum: 0,
    _renderMsCount: 0,
    _renderMsMax: 0,
    _renderMsMaxWin: 0,
    _srcRateGuardCount: 0,
    _rifeSeeking: false,
    _rifeSeekingAt: 0,
    _rifeSeekingDrawAt: 0,
    _rifeLeadUntil: 0,
    _rifeTimeLeadPending: true,
    _rifeTimePlanActive: false,
    _rifePrevMt: -1,
    _rifeOutAnchorMt: 0,
    _rifeGenPairId: 0,
    _rifeGenPairWallMs: 0,
    _rifeLatePairId: 0,
    _rifeLateCount: 0,
    _rifeCutPrev: null,
    _rifeCutPrevMt: -1,
    _presentFps: 60,
    _presentDts: [],
    _presentTickAt: 0,
    _drawTimes: [],
    _drawFpsNow: 0,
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
    _rifePairSeen: false,
    _rifeSteadySince: 0,
    _rifePairSeq: 0,
    _rifeResumePending: false,
    _rifeSrcTickAt: 0,
    _rifeSrcTickSeq: 0,
    _rifeLoopTickAt: 0,
    _rifeHiddenAt: 0,
    _rifeStallAt: 0,
    _rifeStallSuspended: false,
    _rifeStallHealthySince: 0,
    _rifeStallSkips: 0,
    _rifeResumeGraceUntil: 0,
    _rifeRateTargetKey: '',
    _rifeRafId: 0,
    _rifeLoopRunning: false,
    _rifeCutCount: 0,
    _rifeCutGpuSubmits: 0,
    _rifeCutLate: 0,
    _rifeSrcMt: -1,
    _rifeProbeLogged: true,
    _rifeCorsBlocked: false,
    _rifeInputCpuTimes: [],
    _rifeInputFrames: 0,
    _rifeInputSubmits: 0,
    _rifeLateSlots: 0,
    _rifeFrameIdx: 0,
    asks: [],
    repaints: 0,
    _requestRepaint() { this.repaints++; },
  };
}

function makeStub(R, overrides) {
  const stub = Object.create(R.VideoRenderer.prototype);
  Object.assign(stub, baseStub(), overrides || {});
  return stub;
}

// 读取构造函数里的事件处理器箭头函数体并在桩上执行（覆盖真实代码路径）
// 在 runtime 沙箱内编译：处理器体引用模块级常量（_RIFE_*_GRACE_MS 等）
function handlerFn(R, name) {
  const re = new RegExp('this\\.' + name + ' = \\(\\) => \\{([\\s\\S]*?)\\n    \\};');
  const m = videoSrc.match(re);
  assert.ok(m, '找不到事件处理器 ' + name);
  return vm.runInContext('(function () {' + m[1] + '})', R.ctx);
}

// ---------------------------------------------------------------- 问题 1：换源检测

test('问题1 行为：长 URL 仅第 96 字符之后不同 → 完整 currentSrc 比对仍识别换源并全量重判', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  R.clock.t = 5000;
  const prefix = 'https://v.qq.com/x/cover/abcdefghijklmnopqrstuvwxyz/play?vid='
    + '0123456789abcdefghijklmnopqrstuvwxyz&from=tencent_video_section_';
  assert.ok(prefix.length > 96, '前缀本身超过 96 字符（截断口径必然相同）');
  const urlA = prefix + 'episodeAAAA';
  const urlB = prefix + 'episodeBBBB';
  assert.equal(urlA.slice(0, 96), urlB.slice(0, 96), '前 96 字符相同');
  let changed = 0;
  const s = makeStub(R, {
    video: { currentSrc: urlB, src: '', readyState: 4, videoWidth: 1920, videoHeight: 1080, style: {} },
    _cropSrcKey: urlA,
    _cropDetected: true,
    _srcKeyRaw: urlA,
    _srcKeyCache: urlA.slice(0, 96),
    _onSourceChanged() { changed++; this._cropSrcKey = null; this._cropDetected = false; },
  });
  assert.equal(proto._syncSourceState.call(s), true);
  assert.equal(changed, 1, '完整 URL 变化触发 _onSourceChanged（旧截断 96 口径会漏判）');
  assert.equal(s._cropSrcKey, urlB, '后续比较键记录完整新 URL');
  // 同源后续帧不重复触发
  proto._syncSourceState.call(s);
  assert.equal(changed, 1, '同源帧不重复重判');
});

test('问题1 行为：_srcEventChange（emptied/loadstart）驱动 _syncSourceState 全量重判，同 URL 重载也生效', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  let changed = 0;
  const s = makeStub(R, {
    video: { currentSrc: 'https://v.qq.com/a', src: '', readyState: 4, videoWidth: 1920, videoHeight: 1080, style: {} },
    _cropSrcKey: 'https://v.qq.com/a',
    _cropDetected: true,
    _srcKeyRaw: 'https://v.qq.com/a',
    _srcKeyCache: 'https://v.qq.com/a',
    _srcEventChange: true,
    _onSourceChanged() { changed++; this._srcEventChange = false; this._cropSrcKey = null; this._cropDetected = false; },
  });
  proto._syncSourceState.call(s);
  assert.equal(changed, 1, '事件标记为真 → 即使 currentSrc 字符串不变也重判');
  assert.equal(s._srcEventChange, false, '标记由 _onSourceChanged 消费');
  proto._syncSourceState.call(s);
  assert.equal(changed, 1, '标记消费后不重复重判');
});

test('问题1 行为：_noteSourceSwitch 轻量重置 —— 清旧源失败退避 + 作废连续性/决策窗口 + 300ms 宽限', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  R.clock.t = 8000;
  const s = makeStub(R, {
    _consecutiveFailures: 80,
    _failureSince: 1,
    _backoffUntil: 999999,
    _backoffCount: 3,
    renderError: 'old error',
    _rifeHasPrev: true,
    _rifeMidTex: { id: 'mid' },
    _rifeSlots: [{ kind: 'source', tex: {} }],
    _rifeSlotIdx: 1,
    _rifeMissWinTimes: [7000, 7500],
    _rifePresPressSince: 123,
    _rifeEpoch: 4,
    _srcEventChange: false,
    _cropSrcKey: 'https://v.qq.com/a',
    video: { currentSrc: 'https://v.qq.com/b', src: '', readyState: 4, videoWidth: 1920, videoHeight: 1080, style: {} },
  });
  assert.equal(proto._maybeNoteSourceSwitch.call(s), true, '完整 currentSrc 变化被探测');
  assert.equal(s._srcEventChange, true, '标记待全量重判');
  assert.equal(s._consecutiveFailures, 0, '旧源失败计数清零');
  assert.equal(s._backoffUntil, 0, '旧源退避解除');
  assert.equal(s._backoffCount, 0);
  assert.equal(s.renderError, '', '旧源错误文案清除');
  assert.equal(s._rifeResumePending, true);
  assert.equal(s._rifeHasPrev, false, '连续性作废');
  assert.equal(s._rifeMidTex, null);
  assert.equal(s._rifeSlots.length, 0);
  assert.equal(s._rifeMissWinTimes.length, 0, '决策窗口清空');
  assert.equal(s._rifePresPressSince, 0);
  assert.equal(s._rifeResumeGraceUntil, 8300, '换源手接宽限 300ms');
  assert.ok(s._rifeEpoch > 4, 'epoch 递增作废在途生成');
  // 重复探测（同一事件序列 emptied+loadstart / 每帧比对）不重复重置
  const grace = s._rifeResumeGraceUntil;
  R.clock.t = 8100;
  assert.equal(proto._maybeNoteSourceSwitch.call(s), false);
  proto._noteSourceSwitch.call(s);
  assert.equal(s._rifeResumeGraceUntil, grace, '标记未消费前不重复重置');
});

test('问题1 行为：_renderFrame 在 backoff/notready 早退之前做换源探测 —— 旧源退避不挡新源', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  const s = makeStub(R, {
    _consecutiveFailures: 80,
    _backoffUntil: Date.now() + 60000,
    _backoffCount: 2,
    _cropSrcKey: 'https://v.qq.com/ep1',
    _srcEventChange: false,
    _skips: { dead: 0, backoff: 0, nodev: 0, nosize: 0, notready: 0, source: 0, fail: 0, error: 0 },
    // 让流程走到早退分支即可：nodev（device 为空）不是关键，关键是 backoff 已被清
    device: null,
    video: { currentSrc: 'https://v.qq.com/ep2', src: '', readyState: 1, videoWidth: 0, videoHeight: 0, style: {} },
  });
  const r = proto._renderFrame.call(s);
  assert.equal(r, false);
  assert.equal(s._backoffUntil, 0, '换源即时清掉旧源退避窗口');
  assert.equal(s._srcEventChange, true, '标记待 readyState≥2 后全量重判');
  assert.equal(s._skips.backoff, 0, '不被旧源退避拦下');
  assert.equal(s._skips.nodev, 1, '进入下一道早退判定');
});

test('问题1 行为：真实 _onSourceChanged 清标记 + 重建连续性 + 300ms 宽限', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  R.clock.t = 9000;
  const s = makeStub(R, {
    destroyed: false,
    _srcEventChange: true,
    _consecutiveFailures: 80,
    _failureSince: 1,
    _backoffUntil: 99999,
    _backoffCount: 3,
    renderError: 'old',
    _cropSrcKey: 'https://v.qq.com/ep1',
    _calibrated: true,
    _calibrationFallback: true,
    _calibrationAttempts: 2,
    _calibrationTimer: null,
    _cropDetected: true,
    _cropTopPx: 8,
    _autoSnapshot: true,
    useExternalTexture: false,
    _calibrationRetryMs: 1,
    _greenDetectTimer: null,
    shared: { getExternalLayout: () => 'ext', getCopyLayout: () => 'copy' },
    _configureCanvas() {},
    _updateCanvasSize() {},
    _updateUniformBuffer() {},
    _detectTopGreenBand: () => 0,
    video: { currentSrc: 'https://v.qq.com/ep2', src: '', readyState: 4, videoWidth: 1920, videoHeight: 1080, style: {} },
  });
  proto._onSourceChanged.call(s);
  assert.equal(s.destroyed, false, 'SDR 新源不销毁');
  assert.equal(s._srcEventChange, false, '换源事件标记已消费');
  assert.equal(s._consecutiveFailures, 0, '失败计数清零');
  assert.equal(s._backoffUntil, 0, '退避清零');
  assert.equal(s._rifeResumePending, true, '下一源帧按不连续重建');
  assert.equal(s._rifeResumeGraceUntil, 9300, '换源后 300ms 宽限');
  assert.equal(s._cropSrcKey, null, '比较键清零，下一帧按完整 URL 记回');
});

test('问题1 源码锚点：emptied/loadstart 监听注册与移除对称；换源事件走 _noteSourceSwitch', () => {
  const startAt = videoSrc.indexOf('  startRendering() {');
  const startBody = videoSrc.slice(startAt, videoSrc.indexOf('\n  _renderWithVideoFrameCallback', startAt));
  assert.ok(/addEventListener\('emptied', this\._onSourceLoad\)/.test(startBody), '注册 emptied');
  assert.ok(/addEventListener\('loadstart', this\._onSourceLoad\)/.test(startBody), '注册 loadstart');
  const stopAt = videoSrc.indexOf('  stopRendering() {');
  const stopBody = videoSrc.slice(stopAt, videoSrc.indexOf('\n  destroy() {', stopAt));
  assert.ok(/removeEventListener\('emptied', this\._onSourceLoad\)/.test(stopBody), '对称移除 emptied');
  assert.ok(/removeEventListener\('loadstart', this\._onSourceLoad\)/.test(stopBody), '对称移除 loadstart');
  assert.match(videoSrc, /this\._onSourceLoad = \(\) => \{ this\._noteSourceSwitch\(\); \};/);
  // 截断比较键不再用于换源判定
  const syncAt = videoSrc.indexOf('  _syncSourceState() {');
  const syncBody = videoSrc.slice(syncAt, videoSrc.indexOf('\n  // P2-6：连续失败不再只按', syncAt));
  assert.ok(/const srcKey = _raw;/.test(syncBody), '换源比较键为完整 currentSrc');
  assert.ok(!/const srcKey = this\._srcKeyCache;/.test(syncBody), '不再用截断 96 字符键做换源判定');
  assert.ok(/_srcEventChange/.test(syncBody), '接受换源事件标记');
  // _renderFrame 顶部探测在 backoff / notready 早退之前
  const rfAt = videoSrc.indexOf('  _renderFrame() {');
  const rfBody = videoSrc.slice(rfAt, videoSrc.indexOf('  stopRendering() {', rfAt));
  assert.ok(rfBody.indexOf('this._maybeNoteSourceSwitch();') > 0);
  assert.ok(rfBody.indexOf('this._maybeNoteSourceSwitch();') < rfBody.indexOf("this._skip('backoff')"),
    '换源探测先于退避早退');
  assert.ok(rfBody.indexOf('this._maybeNoteSourceSwitch();') < rfBody.indexOf("this._skip('notready')"),
    '换源探测先于 notready 早退');
});

// ---------------------------------------------------------------- 问题 2：seek 抖动

test('问题2 行为：_onSeeked 清决策窗口 + seek 专用短宽限 + 仍经 _requestRepaint 绘制闸', () => {
  const R = loadRuntime();
  R.clock.t = 12000;
  const onSeeked = handlerFn(R, '_onSeeked');
  const s = makeStub(R, {
    _rifeResumePending: false,
    _rifeResumeGraceUntil: 0,
    _rifeMissWinTimes: [11000, 11200],
    _rifeMissAtHealth: 2,
    _rifeMissBurstCount: 5,
    _rifeMissActed: true,
    _rifeDrawWasMiss: true,
    _rifePresPressSince: 777,
    _drawTimes: [1, 2],
    _drawFpsNow: 55,
    _presentTickAt: 11900,
    _presentDts: [16, 17],
    _rifeWarming: true,
    _rifeWarmingAt: 200,
  });
  onSeeked.call(s);
  assert.equal(s._rifeResumePending, true, 'seek 仍标记不连续重建');
  assert.equal(s._rifeMissWinTimes.length, 0, '3s miss 健康窗清空（seek 空档不算性能压力）');
  assert.equal(s._rifeMissAtHealth, 5, '快照同步当前累计');
  assert.equal(s._rifeMissActed, false);
  assert.equal(s._rifeDrawWasMiss, false);
  assert.equal(s._rifePresPressSince, 0, '压力计时清零');
  assert.equal(s._drawFpsNow, 0);
  assert.equal(s._rifeResumeGraceUntil, 12300, 'seek 后 300ms 宽限');
  assert.equal(s._rifeWarmingAt, 12000, '预热计时起点刷新（跨 seek 不计入 12s）');
  assert.equal(s.repaints, 1, '经 _requestRepaint 绘制闸');
});

// ---------------------------------------------------------------- 问题 3：起播抖动

test('问题3 行为：warm→active 手接给 300ms 宽限并清陈旧压力计时', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  let now = 200000;
  R.clock.t = now;
  let ready = false;
  const h = {
    prewarm() {}, isReady() { return ready; }, isFullStatic() { return false; },
  };
  R.ctx.HdrRife = h;
  const s = makeStub(R, {
    _rifeWarming: true,
    _rifeWarmingAt: 190000,
    _rifePresPressSince: 150000,   // 预热前遗留的陈旧压力起点
    _drawTimes: [1, 2, 3],         // 预热期 30fps 绘制节拍窗口（不得带进 active 后的压力判据）
    _drawFpsNow: 30,
    _copyVideoToRifeTex() { return false; },
    _ensureRifeTextures() {},
    _rifeUpdateTarget() { return { src: 30, out: 60, mEff: 2, period: 1000 / 60 }; },
    _rifeFollowWaiting() { return false; },
    _rifeFpsCapGate() { return false; },
    _rifeSceneCutCheck() { return false; },
    _pickRifeOutTexs(n) { return [{ id: 'out0' }].slice(0, n); },
  });
  proto._maybeGenerateRifeMid.call(s);
  assert.equal(s._rifeWarming, true, '未就绪仍预热');
  ready = true;
  now = 206000;
  R.clock.t = now;
  proto._maybeGenerateRifeMid.call(s);
  assert.equal(s._rifeWarming, false, '就绪 → 退出预热');
  assert.equal(s._rifeResumeGraceUntil, 206300, 'warm→active 手接宽限 300ms');
  assert.equal(s._rifePresPressSince, 0, '陈旧压力计时清零');
  assert.equal(s._drawTimes.length, 0, '预热期 30fps 绘制节拍窗口清空');
  assert.equal(s._drawFpsNow, 0, '绘制节拍读数清零（active 后从纯 60fps 样本重新起算）');
  delete R.ctx.HdrRife;
});

test('问题3 行为：宽限内不判呈现压力且清压力计时；宽限外同条件仍触发降档（回归保护）', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  let now = 300000;
  R.clock.t = now;
  let steps = 0;
  const s = makeStub(R, {
    _rifeOutFps: 60,
    _drawFpsNow: 30,
    _rifeGpuTimes: [8, 8, 8, 8],
    _rifePresPressSince: 100000,   // 陈旧起点：旧逻辑会立刻动作
    _rifeResumeGraceUntil: 300300,
    _stepRifeTier() { steps++; },
  });
  for (let i = 0; i < 3; i++) {
    proto._notePresentPressure.call(s);
    assert.equal(s._rifePresPressSince, 0, '宽限内不累计压力');
    now += 100; R.clock.t = now;
  }
  assert.equal(steps, 0, '宽限内不降档');

  // 宽限外同条件：持续 2s 触发降档
  now = 300400; R.clock.t = now;
  proto._notePresentPressure.call(s);          // 起点
  now += 500; R.clock.t = now;
  proto._notePresentPressure.call(s);
  assert.equal(steps, 0, '不足 2s 不动作');
  now += 1600; R.clock.t = now;
  proto._notePresentPressure.call(s);
  assert.equal(steps, 1, '宽限外持续 2s+ 仍触发降档');
});

// ---------------------------------------------------------------- 问题 4：停摆去抖 / 挂起

test('问题4 行为：首次停摆正常重建；冷却窗内再次停摆 → 进入停摆挂起态，不重复清空/重建', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  R.clock.t = 1000;
  const s = makeStub(R, {
    _rifeStallAt: 0,
    _rifeHasPrev: true,
    _rifeSlots: [{ kind: 'source', tex: {} }],
    _rifeEpoch: 4,
    _rifeMissWinTimes: [900],
    _rifePresPressSince: 9,
    _rifePairSeen: true,
    _rifeSteadySince: 500,
  });
  // 首次停摆：正常重建
  proto._rifeHandleStall.call(s, 1000);
  assert.equal(s._rifeStallAt, 1000, '记录停摆重建时刻');
  assert.equal(s._rifeStallSuspended, false, '首次停摆不挂起');
  assert.equal(s._rifeResumeGraceUntil, 1300, '300ms 恢复宽限');
  assert.equal(s._rifeLoopTickAt, 1000);
  assert.equal(s._rifeHasPrev, false);
  assert.equal(s._rifeSlots.length, 0);
  const epochAfterFirst = s._rifeEpoch;
  assert.ok(epochAfterFirst > 4);
  assert.ok(R.logs.some((l) => /RIFE 呈现停摆（>500ms 无呈现拍）/.test(l)));

  // 冷却窗内再次停摆（600ms 后，>500ms 节流）：不重建，进入挂起态
  s._rifeHasPrev = true;
  s._rifeSlots = [{ kind: 'source', tex: {} }];
  // 模拟首次停摆后已重新建流
  proto._rifeHandleStall.call(s, 1600);
  assert.equal(s._rifeStallSuspended, true, '窗内再次停摆 → 停摆挂起');
  assert.equal(s._rifeStallAt, 1000, '挂起不刷新重建时刻（避免每拍重置冷却）');
  assert.equal(s._rifeEpoch, epochAfterFirst, '不重复 epoch++/清空');
  assert.equal(s._rifeHasPrev, true, '不再清空连续性');
  assert.equal(s._rifeSlots.length, 1, '不再清空槽位');
  assert.equal(s._rifeStallSkips, 1);
  assert.equal(R.logs.filter((l) => /进入停摆挂起/.test(l)).length, 1, '挂起日志只打一次');

  // 挂起态下后续停摆调用：早退，不再计数重建
  proto._rifeHandleStall.call(s, 2200);
  proto._rifeHandleStall.call(s, 2800);
  assert.equal(s._rifeStallSkips, 3);
  assert.equal(R.logs.filter((l) => /呈现停摆（>500ms/.test(l)).length, 1, '停摆重建日志不刷屏');
  assert.equal(s._rifeEpoch, epochAfterFirst);
  // 挂起态视为停摆：冻结生成/呈现/窗口判定
  assert.equal(proto._rifePresentStalled.call(s, 2800), true, '挂起态 _rifePresentStalled 恒真');
  // 逃逸阀关闭时连挂起判定也失效
  R.ctx.document.documentElement.dataset.rifeVisSuspend = '0';
  assert.equal(proto._rifePresentStalled.call(s, 2800), false, 'rifeVisSuspend=0 关闭停摆判定');
  delete R.ctx.document.documentElement.dataset.rifeVisSuspend;
});

test('问题4 行为：挂起态下节流仍持续（每拍 >500ms）不恢复；连续稳定呈现拍 500ms 后重建一次', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  R.clock.t = 5000;
  const s = makeStub(R, {
    _rifeStallSuspended: true,
    _rifeStallAt: 1000,
    _rifeLoopTickAt: 1000,
    _rifeEpoch: 7,
    _rifeHasPrev: true,
    _rifeSlots: [{ kind: 'source', tex: {} }],
    _rifeMissWinTimes: [4900],
    _rifePresPressSince: 3,
  });
  // 节流拍（600ms 间隔）：仍挂起，不重建，healthySince 归零
  proto._notePresentTick.call(s, 5000, 4400);
  assert.equal(s._rifeStallSuspended, true, '节流持续 → 保持挂起');
  assert.equal(s._rifeEpoch, 7, '不重建');
  assert.equal(s._rifeHasPrev, true);
  assert.equal(s._rifeStallHealthySince, 0);

  // 恢复稳定拍：16.7ms 间隔连续累计，未满 500ms 不重建
  proto._notePresentTick.call(s, 5016, 5000);
  assert.equal(s._rifeStallSuspended, true);
  assert.equal(s._rifeStallHealthySince, 5016, '稳定拍起点');
  proto._notePresentTick.call(s, 5200, 5184);
  assert.equal(s._rifeStallSuspended, true, '累计 184ms 未满 500ms 不重建');
  assert.equal(s._rifeEpoch, 7);
  // 累计满 500ms → _rifeResumeFromStall 重建一次
  proto._notePresentTick.call(s, 5516, 5500);
  assert.equal(s._rifeStallSuspended, false, '连续稳定 500ms → 退出挂起');
  assert.equal(s._rifeResumePending, true, '按不连续重建');
  assert.equal(s._rifeResumeGraceUntil, 5816, '恢复给 300ms 宽限');
  assert.equal(s._rifeStallAt, 0, '清停摆冷却基准（下次单次停摆可正常重建）');
  assert.equal(s._rifeHasPrev, false, '连续性清空一次');
  assert.equal(s._rifeSlots.length, 0);
  assert.equal(s._rifeMissWinTimes.length, 0, '决策窗口清空');
  assert.equal(s._rifePresPressSince, 0);
  assert.ok(s._rifeEpoch > 7, 'epoch 递增作废在途生成');
  assert.equal(R.logs.filter((l) => /呈现恢复稳定/.test(l)).length, 1, '恢复日志一次');
  // 恢复后单次停摆（>2s 冷却）可正常重建，不再挂起
  s._rifeHasPrev = true;
  proto._rifeHandleStall.call(s, 9000);
  assert.equal(s._rifeStallSuspended, false, '恢复后的孤立停摆正常处理');
  assert.equal(s._rifeStallAt, 9000);
});

test('问题4 行为：隐藏挂起 / 可见恢复 / 状态重置 / 停渲染均清停摆挂起态', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  R.clock.t = 2000;
  let s = makeStub(R, { _rifeStallSuspended: true, _rifeStallHealthySince: 1500 });
  proto._rifeSuspendForHidden.call(s, { stall: true, now: 2000 });
  assert.equal(s._rifeStallSuspended, false, '隐藏/停摆挂起基线清挂起态');
  assert.equal(s._rifeStallHealthySince, 0);

  s = makeStub(R, { _rifeStallSuspended: true, _rifeStallHealthySince: 1500 });
  proto._rifeResumeFromHidden.call(s);
  assert.equal(s._rifeStallSuspended, false, '可见恢复退出停摆挂起');
  assert.equal(s._rifeStallHealthySince, 0);

  s = makeStub(R, { _rifeStallSuspended: true, _rifeStallHealthySince: 1500, _rifeStallSkips: 9 });
  proto._resetRifeState.call(s);
  assert.equal(s._rifeStallSuspended, false, '_resetRifeState 清挂起态');
  assert.equal(s._rifeStallHealthySince, 0);
  assert.equal(s._rifeStallSkips, 0);
  assert.equal(s._rifeStallAt, 0);
});

test('问题4 源码锚点：常量/诊断字段/恢复路径存在', () => {
  assert.ok(/const _RIFE_SEEK_GRACE_MS = 300;/.test(videoSrc));
  assert.ok(/const _RIFE_SWITCH_GRACE_MS = 300;/.test(videoSrc));
  assert.ok(/const _RIFE_STALL_COOLDOWN_MS = 2000;/.test(videoSrc));
  assert.ok(/const _RIFE_STALL_RECOVER_MS = 500;/.test(videoSrc));
  assert.ok(/stallSuspended: !!this\._rifeStallSuspended/.test(videoSrc), '诊断输出 stallSuspended');
  assert.ok(/this\._rifeResumeFromStall\(now\);/.test(videoSrc), '呈现拍稳定后调用恢复');
  assert.ok(/if \(this\._rifeStallSuspended\) return true;/.test(videoSrc), '挂起态视为停摆');
  // 预热就绪分支带宽限
  const warmAt = videoSrc.indexOf('this._rifeWarming = false;\n        this._rifeWarmingAt = 0;');
  assert.ok(warmAt > 0, '找到 warm→active 分支');
  const warmBody = videoSrc.slice(warmAt, warmAt + 900);
  assert.ok(/this\._rifeResumeGraceUntil = this\._rifeNowMs\(\) \+ _RIFE_RESUME_GRACE_MS;/.test(warmBody),
    'warm→active 手接宽限');
});

// ================================================================
// 2026-12-25 第二轮：拖动进度条 / 起播 稳定性
// ================================================================

// ---------------------------------------------------------------- seek：seeking 冻结 / seeked 立即重置

test('seek 行为：_onSeeking 置 seek 冻结 + 清决策窗口；_rifePresentTick 期间冻结画面不消费槽位/不计 miss', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  R.clock.t = 1000;
  const onSeeking = handlerFn(R, '_onSeeking');
  const draws = [];
  const s = makeStub(R, {
    _rifeSeeking: false,
    _rifeSeekingAt: 0,
    _rifeSeekingDrawAt: 77,
    _rifeSeekingTex: null,
    _rifeEpoch: 0,
    _rifeGenPending: true,
    _rifeMissWinTimes: [900, 950],
    _rifePresPressSince: 5,
    _rifeMissBurstCount: 2,
    _rifeMissActed: true,
    _drawTimes: [1, 2],
    _drawFpsNow: 55,
    _presentTickAt: 990,
    _presentDts: [16.7],
    _rifeResumePending: false,
    _rifeOutPeriod: 16.7,
    _presentFps: 60,
    _rifeMidTex: { id: 'mid' },
    _rifeLastShownTex: { id: 'shown' },
    _rifeHasPrev: true,
    _rifePrevTex: { id: 'prev' },
    _rifeSlots: [{ kind: 'source', tex: { id: 'old-slot' } }, { kind: 'mid', tex: { id: 'old-mid' } }],
    _rifeSlotIdx: 0,
    _rifeDrawTrace: [],
    _drawOnce(record) {
      draws.push({ record, kind: this._rifeDrawKind, tex: this._rifeDrawTex });
      return true;
    },
  });
  const shown = s._rifeLastShownTex;
  onSeeking.call(s);
  assert.equal(s._rifeSeeking, true, '进入 seek 冻结');
  assert.equal(s._rifeSeekingAt, 1000);
  assert.equal(s._rifeSeekingDrawAt, 0, '冻结首拍允许立即重绘');
  assert.equal(s._rifeSeekingTex, shown, '钉住已上屏帧（不是未上屏的 _rifeMidTex）');
  assert.equal(s._rifeEpoch, 1, '在途生成作废（epoch 递增）');
  assert.equal(s._rifeGenPending, false);
  assert.equal(s._rifeResumePending, true);
  assert.equal(s._rifeMissWinTimes.length, 0, '决策窗口清空');
  assert.equal(s._rifeMissActed, false);
  assert.equal(s._rifePresPressSince, 0);
  assert.equal(s._drawFpsNow, 0);
  assert.equal(s.repaints, 0, '不触发自由重绘（避免 _drawOnce 取 _rifeMidTex 前跳）');

  // seeking 期间呈现拍：冻结在钉住的已上屏帧（200ms 节流、record=false），不消费槽位/不计 miss/不写 trace
  proto._rifePresentTick.call(s, 1000);
  assert.equal(s._rifeSlotIdx, 0, '不消费槽位');
  assert.equal(draws.length, 1);
  assert.equal(draws[0].record, false, '冻结重绘不计帧数/节拍');
  assert.equal(draws[0].kind, 'mid');
  assert.equal(draws[0].tex, shown, '冻结在已上屏帧（不是 mid）');
  assert.equal(s._rifeMissMid, 0);
  assert.equal(s._rifeMissSrc, 0);
  assert.equal(s._rifeMissBurstCount, 2, '冻结期间不新增缺席事件段（保持原值）');
  assert.equal(s._rifeDrawWasMiss, false);
  assert.equal(s._rifeDrawTrace.length, 0, '冻结重绘不写 trace');
  // 在途生成迟到落地/改写 _rifeMidTex 也不影响冻结帧
  s._rifeMidTex = { id: 'late-mid' };
  proto._rifePresentTick.call(s, 1100);
  assert.equal(draws.length, 1, '200ms 内不重复重绘');
  proto._rifePresentTick.call(s, 1205);
  assert.equal(draws.length, 2, '满 200ms 低频重绘防交换链回收');
  assert.equal(draws[1].tex, shown, '重绘仍用钉住帧（不被后来的 _rifeMidTex 替换）');
  assert.equal(s._rifeSlotIdx, 0, '仍不消费槽位');
  assert.equal(s._rifeOutFps, 0, '不推进目标/槽位节拍');
});

test('seek 行为：连续 seeking 事件只刷新超时基准，不换钉帧/不重复清窗口/不重复递增 epoch', () => {
  const R = loadRuntime();
  const onSeeking = handlerFn(R, '_onSeeking');
  R.clock.t = 2000;
  const s = makeStub(R, {
    _rifeSeeking: false,
    _rifeSeekingAt: 0,
    _rifeSeekingDrawAt: 5,
    _rifeSeekingTex: null,
    _rifeEpoch: 2,
    _rifeGenPending: false,
    _rifeLastShownTex: { id: 'shown' },
    _rifeMidTex: { id: 'mid' },
    _rifeMidTexs: [{ id: 'mid' }],
    _rifeHasPrev: false,
    _rifePrevTex: { id: 'prev' },
    _rifeMissWinTimes: [1900],
    _rifeMissBurstCount: 2,
    _rifePresPressSince: 3,
    _rifeResumePending: false,
    video: { paused: false, ended: false, readyState: 4, playbackRate: 1 },
  });
  onSeeking.call(s);
  assert.equal(s._rifeSeekingTex, s._rifeLastShownTex);
  assert.equal(s._rifeEpoch, 3);
  const pinned = s._rifeSeekingTex;
  // 第二次 seeking（拖动中）：时间推进、画面/槽位状态变化
  R.clock.t = 2300;
  s._rifeLastShownTex = { id: 'newer' };
  s._rifeSeekingDrawAt = 2220;
  s._rifeMissWinTimes = [1];
  onSeeking.call(s);
  assert.equal(s._rifeSeekingAt, 2300, '刷新超时基准（持续拖动不触发 1.5s 兜底）');
  assert.equal(s._rifeSeekingTex, pinned, '不换钉帧');
  assert.equal(s._rifeEpoch, 3, '不重复递增 epoch');
  assert.equal(s._rifeSeekingDrawAt, 2220, '不重置 200ms 节流');
  assert.equal(s._rifeMissWinTimes.length, 1, '不重复清决策窗口');
});

test('seek 行为：暂停中起拖钉住暂停定格帧（与画布当前一致，不跳帧）', () => {
  const R = loadRuntime();
  const onSeeking = handlerFn(R, '_onSeeking');
  R.clock.t = 2100;
  const mid = { id: 'pause-mid' };
  const s = makeStub(R, {
    _rifeSeeking: false,
    _rifeSeekingAt: 0,
    _rifeSeekingDrawAt: 0,
    _rifeSeekingTex: null,
    _rifeEpoch: 1,
    _rifeGenPending: false,
    _rifeLastShownTex: { id: 'slot-shown' },
    _rifeMidTex: mid,
    _rifePrevTex: { id: 'prev' },
    _rifeHasPrev: true,
    _rifeMissWinTimes: [],
    _rifeResumePending: false,
    video: { paused: true, ended: false, readyState: 2, playbackRate: 1 },
  });
  onSeeking.call(s);
  assert.equal(s._rifeSeekingTex, mid, '暂停中画布显示的是暂停定格 mid → 钉它');
  assert.equal(s._rifeEpoch, 2);
  assert.equal(s.repaints, 0);
});

test('seek 行为：_onSeeked（播放中）同步作废旧位置槽位/prev/在途生成 + 清媒体采样 + 300ms 宽限', () => {
  const R = loadRuntime();
  const onSeeked = handlerFn(R, '_onSeeked');
  R.clock.t = 3000;
  const s = makeStub(R, {
    _rifeSeeking: true,
    _rifeSeekingAt: 2500,
    _rifeSeekingDrawAt: 2600,
    _rifeSeekingTex: { id: 'pinned' },
    _rifeResumePending: false,
    _rifeResumeGraceUntil: 0,
    _rifeHasPrev: true,
    _rifePrevTex: { id: 'prev' },
    _rifeMidTex: { id: 'mid' },
    _rifeMidTexs: [{ id: 'mid' }],
    _rifeSlots: [{ kind: 'source', tex: {} }],
    _rifeSlotIdx: 1,
    _rifePairReady: true,
    _rifeEpoch: 4,
    _rifeCutPrev: { gray: true },
    _rifeCutPrevMt: 1.2,
    _rifeMissWinTimes: [2900],
    _rifeMissBurstCount: 3,
    _rifePresPressSince: 3,
    _lastMediaTime: 12.3,
    _mediaDtMin: 0.012,
    _mediaDtRef: 0.033,
    _dtSmallRejects: 1,
    _mediaSamples: 5,
    _rifeLeadUntil: 3500,
    _rifeNextSlotAt: 3100,
    _rifeSnapLastAt: 2990,
    _rifeTimeLeadPending: false,
    video: { paused: false, ended: false, readyState: 4, playbackRate: 1 },
  });
  onSeeked.call(s);
  assert.equal(s._rifeSeeking, false, '解除 seek 冻结');
  assert.equal(s._rifeSeekingAt, 0);
  assert.equal(s._rifeSeekingTex, null, '解除钉帧');
  assert.equal(s._rifeResumePending, true, '首帧按不连续重建');
  assert.equal(s._rifeResumeGraceUntil, 3300, 'seek 后 300ms 宽限');
  // 旧位置槽位/prev/在途生成立即作废（不等下一源帧 tick）
  assert.equal(s._rifeHasPrev, false);
  assert.equal(s._rifeMidTex, null);
  assert.equal(s._rifeSlots.length, 0, '旧位置槽位清空（空窗期不再回跳旧位置画面）');
  assert.equal(s._rifeSlotIdx, 0);
  assert.equal(s._rifePairReady, false);
  assert.ok(s._rifeEpoch > 4, 'epoch 递增作废在途生成/切镜判定');
  assert.equal(s._rifeCutPrev, null, '切镜缩略图基准作废');
  assert.equal(s._rifeCutPrevMt, -1);
  assert.equal(s._rifeLeadUntil, 0);
  assert.equal(s._rifeNextSlotAt, 0);
  assert.equal(s._rifeSnapLastAt, 0);
  assert.equal(s._rifeTimeLeadPending, true, '重建后首对重新给启动 lead');
  // 媒体时间采样复位：seek 落点差值不得污染源帧率估计
  assert.equal(s._lastMediaTime, -1, '下一帧只作基线');
  assert.equal(s._mediaDtMin, 0, '当前窗口最小差值清空');
  assert.equal(s._mediaDtRef, 0, '帧间隔参考清空');
  assert.equal(s._dtSmallRejects, 0);
  assert.equal(s._mediaSamples, 5, '累计样本数保留（seek 后不因 <3 再等 3 帧）');
  // 决策窗口清空
  assert.equal(s._rifeMissWinTimes.length, 0);
  assert.equal(s._rifePresPressSince, 0);
  assert.equal(s._missActed === undefined || s._rifeMissActed === false, true);
  assert.equal(s.repaints, 1);
});

test('seek 行为：_onSeeked（暂停中）保留定格纹理（暂停看护不黑屏），仍复位采样/窗口/宽限', () => {
  const R = loadRuntime();
  const onSeeked = handlerFn(R, '_onSeeked');
  R.clock.t = 4000;
  const mid = { id: 'mid' };
  const s = makeStub(R, {
    _rifeSeeking: true,
    _rifeSeekingAt: 3900,
    _rifeResumePending: false,
    _rifeHasPrev: true,
    _rifePrevTex: { id: 'prev' },
    _rifeMidTex: mid,
    _rifeSlots: [{ kind: 'source', tex: {} }],
    _rifeSlotIdx: 1,
    _rifeEpoch: 4,
    _lastMediaTime: 5,
    _mediaDtMin: 0.02,
    _mediaDtRef: 0.04,
    _dtSmallRejects: 2,
    _mediaSamples: 4,
    _rifeTimeLeadPending: false,
    _rifeResumeGraceUntil: 0,
    video: { paused: true, ended: false, readyState: 2, playbackRate: 1 },
  });
  onSeeked.call(s);
  assert.equal(s._rifeSeeking, false);
  assert.equal(s._rifeResumePending, true);
  assert.equal(s._rifeResumeGraceUntil, 4300);
  assert.equal(s._rifeHasPrev, true, '暂停中不立即清连续性（保留暂停定格帧）');
  assert.equal(s._rifeMidTex, mid, '定格纹理保留，暂停看护可持续重绘不黑屏');
  assert.equal(s._rifeSlots.length, 1, '暂停中槽位保留（不推进，不消费）');
  assert.equal(s._rifeEpoch, 4, '暂停中不递增 epoch');
  assert.equal(s._lastMediaTime, -1, '采样仍复位');
  assert.equal(s._mediaDtMin, 0);
  assert.equal(s._mediaDtRef, 0);
  assert.equal(s.repaints, 1);
});

test('seek 行为：_rifeSeekBlocked 冻结判定与超时兜底解除（seeking 无 seeked 不永久冻结）', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  const s = makeStub(R, { _rifeSeeking: true, _rifeSeekingAt: 1000, _rifeSeekingDrawAt: 1100, _rifeResumePending: false, _rifeResumeGraceUntil: 0 });
  assert.equal(proto._rifeSeekBlocked.call(s, 1200), true, 'seeking 中冻结');
  assert.equal(proto._rifeSeekBlocked.call(s, 2500), true, '恰好 1500ms 仍冻结');
  assert.equal(proto._rifeSeekBlocked.call(s, 2501), false, '超过 1500ms 兜底解除');
  assert.equal(s._rifeSeeking, false);
  assert.equal(s._rifeSeekingAt, 0);
  assert.equal(s._rifeSeekingDrawAt, 0);
  assert.equal(s._rifeResumePending, true, '解除后按不连续重建');
  assert.equal(s._rifeResumeGraceUntil, 2801, '解除时给 300ms 宽限');
  // 非 seeking 状态直接放行
  const s2 = makeStub(R, { _rifeSeeking: false });
  assert.equal(proto._rifeSeekBlocked.call(s2, 100), false);
});

test('seek 行为：_rifeOnSourceTick 在 seeking 冻结期间不推进源帧/不重排目标；超时后恢复推进', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  R.clock.t = 1200;
  let targetCalls = 0, ensureCalls = 0;
  const s = makeStub(R, {
    _rifeSeeking: true,
    _rifeSeekingAt: 1000,
    _rifeSeekingDrawAt: 1000,
    _rifeResumePending: false,
    _rifeResumeGraceUntil: 0,
    _rifeSrcTickSeq: 2,
    _rifeSrcTickAt: 990,
    _rifeNextSlotAt: 0,
    _rifePresentActive: () => true,
    _rifeUpdateTarget() { targetCalls++; return { src: 30, out: 60, mEff: 2 }; },
    _ensureRifePresenter() { ensureCalls++; },
    _rifePresentStalled: () => false,
  });
  proto._rifeOnSourceTick.call(s, 1200);
  assert.equal(s._rifeSrcTickSeq, 2, '冻结期间不推进源帧序号');
  assert.equal(targetCalls, 0, '冻结期间不重排目标');
  assert.equal(ensureCalls, 0);
  // 超过 1500ms 未见 seeked：兜底解除并继续本次 tick 处理
  proto._rifeOnSourceTick.call(s, 2505);
  assert.equal(s._rifeSeeking, false, '超时解除冻结');
  assert.equal(s._rifeResumePending, false, '本拍已消费不连续重建标记');
  assert.equal(s._rifeSrcTickSeq, 3, '恢复推进');
  assert.equal(targetCalls, 1, '恢复目标重排');
  assert.ok(s._rifeEpoch >= 1, '恢复时作废旧连续性');
  assert.ok(s._rifeResumeGraceUntil >= 2505 + 300 - 1, '宽限从恢复新帧起算');
});

test('seek 行为：_maybeGenerateRifeMid 在 seeking 冻结期间直接返回（不拷贝/不生成/不预热）', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  let copied = 0, prewarm = 0;
  R.ctx.HdrRife = { isReady: () => false, prewarm() { prewarm++; }, isFullStatic: () => false };
  const s = makeStub(R, {
    _rifeSeeking: true,
    _rifeProbeLogged: false,
    _mediaSamples: 3,
    _copyVideoToRifeTex() { copied++; return true; },
    _ensureRifeTextures() {},
    _rifeUpdateTarget() { return { mEff: 2, src: 30, out: 60 }; },
    _rifeFollowWaiting() { return false; },
    _rifeFpsCapGate() { return false; },
    _rifeSceneCutCheck() { return false; },
    _rifeCutSubmitGpu: () => null,
    _pickRifeOutTexs: (n) => [{ id: 'out0' }].slice(0, n),
  });
  proto._maybeGenerateRifeMid.call(s);
  assert.equal(copied, 0, 'seeking 中不拷贝帧');
  assert.equal(prewarm, 0, 'seeking 中不发起预热');
  assert.equal(s._rifeProbeLogged, false, 'seeking 守卫在探测日志之前');
  delete R.ctx.HdrRife;
});

test('seek 行为：_maybeGenerateRifeMid 时基不连续兜底 —— 前后跳变不跨不连续生成 mid，当前帧直接成为新 prev', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  const build = (srcMt) => {
    const A = { id: 'A' }, B = { id: 'B' };
    return makeStub(R, {
      _rifeProbeLogged: true,
      _mediaSamples: 3,
      _rifeHasPrev: true,
      _rifePrevTex: A,
      _rifeCurrTex: B,
      _rifePrevMt: 10,
      _rifeSrcMt: srcMt,
      _rifeMidTex: { id: 'oldmid' },
      _rifeSlots: [{ kind: 'source', tex: {} }],
      _rifeSlotIdx: 1,
      _rifeEpoch: 4,
      _rifeOutTexs: [{ id: 'out0' }],
      _copyVideoToRifeTex() { return true; },
      _ensureRifeTextures() {},
      _rifeUpdateTarget() { return { mEff: 2, src: 30, out: 60, period: 16.67 }; },
      _rifeFollowWaiting() { return false; },
      _rifeFpsCapGate() { return false; },
      _rifeSceneCutCheck() { return false; },
      _rifeCutSubmitGpu: () => null,
      _pickRifeOutTexs: (n) => [{ id: 'out0' }].slice(0, n),
      _rifeNowMs: () => R.clock.t,
    });
  };
  // 前跳 2s（seek 后 rVFC 先于 seeked 到达）
  R.clock.t = 7000;
  R.ctx.HdrRife = { isReady: () => true, prewarm() {}, isFullStatic: () => false };
  let s = build(12);
  proto._maybeGenerateRifeMid.call(s);
  assert.equal(s._rifeSlots.length, 0, '不发布跨不连续的槽位');
  assert.equal(s._rifeMidTex, null, '旧 mid 作废');
  assert.equal(s._rifePrevMt, 12, '新锚点 = 当前帧媒体时间');
  assert.equal(s._rifePrevTex.id, 'B', '当前帧成为新 prev');
  assert.equal(s._rifeCurrTex.id, 'A', '旧 prev 退为下帧写入缓冲');
  assert.equal(s._rifeHasPrev, true);
  assert.ok(s._rifeEpoch > 4, 'epoch 递增作废在途生成');
  assert.equal(s._rifeResumeGraceUntil, 7300, '重建给 300ms 宽限');
  assert.equal(s._rifeTimeLeadPending, true, '重建后首对重新给 lead');
  // 回退（向后 seek）
  R.clock.t = 8000;
  s = build(9);
  proto._maybeGenerateRifeMid.call(s);
  assert.equal(s._rifeSlots.length, 0, '回退也不跨不连续生成');
  assert.equal(s._rifePrevMt, 9);
  assert.equal(s._rifePrevTex.id, 'B');
  assert.ok(s._rifeEpoch > 4);
  delete R.ctx.HdrRife;
});

// ---------------------------------------------------------------- 媒体时间采样稳健性

test('采样行为：噪声差值（远小于已知帧间隔）被剔除，不污染 _mediaDtMin/_mediaSamples', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  const note = proto._noteFrameMetadata;
  let t = 1000;
  const s = makeStub(R, {
    _syncPlaybackQuality() {}, _syncAutoTuneEvidence() {}, _syncNoiseProbe() {}, _checkAutoDegrade() {},
    _mediaSamples: 0, _mediaDtMin: 0, _mediaDtRef: 0, _dtSmallRejects: 0, _lastMediaTime: -1, _srcFps: 0,
    _presentDts: [], _presentTickAt: 0,
  });
  const frame = (mt, adv) => { t += adv; R.clock.t = t; note.call(s, { presentedFrames: (s._cbTotal || 0) + 1, mediaTime: mt }, t); };
  frame(10.0, 0);          // 首帧只作基线
  assert.equal(s._mediaSamples, 0);
  frame(10.0333, 33.3);    // 正常 30fps 帧间隔
  assert.equal(s._mediaSamples, 1);
  assert.ok(Math.abs(s._mediaDtMin - 0.0333) < 1e-4);
  // 噪声：0.004s 正差值（seek 落点误差/时间戳抖动）
  frame(10.0373, 16.7);
  assert.equal(s._mediaSamples, 1, '噪声帧不计入样本');
  assert.ok(Math.abs(s._mediaDtMin - 0.0333) < 1e-4, '_mediaDtMin 不被噪声拉小（否则源帧率虚高数倍）');
  assert.equal(s._estimateSrcFps(), 30, '估计帧率仍为 30（不会误触 60fps 上限关闭）');
  assert.equal(s._dtSmallRejects, 1);
  // 下一正常帧：拒绝计数清零
  frame(10.0706, 33.3);
  assert.equal(s._mediaSamples, 2);
  assert.equal(s._dtSmallRejects, 0);
  // 连续 3 帧都更小 → 视为真实提帧并接受
  frame(10.0746, 4);   // 第 1 个过小差值
  frame(10.0786, 4);   // 第 2 个
  assert.equal(s._dtSmallRejects, 2);
  assert.equal(s._mediaSamples, 2, '前 2 个仍按噪声剔除');
  frame(10.0826, 4);   // 第 3 个：确认为真实更快的帧节奏
  assert.equal(s._mediaSamples, 3, '持续出现则接受');
  assert.ok(s._mediaDtMin <= 0.0041, '_mediaDtMin 更新为更快节奏');
});

test('采样行为：窗口轮转保留帧间隔参考（首样本噪声也不误判）；无样本窗口不清零 _srcFps', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  const note = proto._noteFrameMetadata;
  let t = 1000;
  const s = makeStub(R, {
    _syncPlaybackQuality() {}, _syncAutoTuneEvidence() {}, _syncNoiseProbe() {}, _checkAutoDegrade() {},
    _mediaSamples: 0, _mediaDtMin: 0, _mediaDtRef: 0, _dtSmallRejects: 0, _lastMediaTime: -1, _srcFps: 0,
    _presentDts: [], _presentTickAt: 0,
  });
  const frame = (mt, adv) => { t += adv; R.clock.t = t; note.call(s, { presentedFrames: (s._cbTotal || 0) + 1, mediaTime: mt }, t); };
  frame(0, 0);
  let mt = 0;
  for (let i = 1; i <= 40; i++) {
    mt += 1 / 30; frame(mt, 33.4);
    if (s._fpsWindowStart > 1000) break;   // 刚完成一次 1s 窗口结算即停
  }
  assert.ok(Math.abs(s._srcFps - 30) <= 1, '窗口结算 _srcFps≈30，实际 ' + s._srcFps);
  assert.ok(s._mediaDtRef > 0, '窗口结算写入帧间隔参考');
  assert.equal(s._mediaDtMin, 0, '新窗口 _mediaDtMin 清零');
  // 新窗口第一个样本若为噪声（0.003）→ 参考仍在，仍被剔除
  mt += 0.003;
  frame(mt, 16.7);
  assert.equal(s._mediaDtMin, 0, '噪声未被写入空窗口');
  mt += 1 / 30;
  frame(mt, 33.4);
  assert.ok(Math.abs(s._mediaDtMin - 1 / 30) < 1e-3, '正常帧间隔写入新窗口');
  // 复位 helper
  s._lastMediaTime = 123; s._mediaDtMin = 0.01; s._mediaDtRef = 0.02; s._dtSmallRejects = 2;
  proto._resetMediaFpsSampling.call(s);
  assert.equal(s._lastMediaTime, -1);
  assert.equal(s._mediaDtMin, 0);
  assert.equal(s._mediaDtRef, 0);
  assert.equal(s._dtSmallRejects, 0);
});

// ---------------------------------------------------------------- 起播：_onPlay / 目标重排 / 预热采样

test('起播行为：_onPlay 给 300ms 宽限、复位媒体采样、清决策窗口、仍经 _requestRepaint', () => {
  const R = loadRuntime();
  R.clock.t = 5000;
  let keepalive = 0;
  const s = makeStub(R, {
    _rifeResumePending: false,
    _rifeResumeGraceUntil: 0,
    _lastMediaTime: 7.5,
    _mediaDtMin: 0.01,
    _mediaDtRef: 0.033,
    _dtSmallRejects: 2,
    _rifeMissWinTimes: [4900],
    _rifePresPressSince: 88,
    _rifeMissBurstCount: 4,
    _stopRifePausedKeepalive() { keepalive++; },
  });
  handlerFn(R, '_onPlay').call(s);
  assert.equal(s._rifeResumePending, true);
  assert.equal(s._rifeResumeGraceUntil, 5300, '恢复/起播播放入口 300ms 宽限');
  assert.equal(s._lastMediaTime, -1, '跨暂停边界样本作废');
  assert.equal(s._mediaDtMin, 0);
  assert.equal(s._mediaDtRef, 0);
  assert.equal(s._dtSmallRejects, 0);
  assert.equal(s._rifeMissWinTimes.length, 0);
  assert.equal(s._rifePresPressSince, 0);
  assert.equal(keepalive, 1);
  assert.equal(s.repaints, 1);
});

test('起播行为：_rifeUpdateTarget 因 mEff 变化重排时只给宽限，不重新发放启动 lead', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  R.clock.t = 8000;
  const s = makeStub(R, {
    _srcFps: 30, _mediaDtMin: 1 / 30, _cbFps: 30,
    _presentFps: 60,
    _rifeEffMul: 3,
    _rifeOutCarry: 0.4,
    _rifeSlots: [{ kind: 'source', tex: {} }],
    _rifeSlotIdx: 1,
    _rifePairReady: true,
    _rifeLastShownTex: { id: 'shown' },
    _rifeTimeLeadPending: false,
    _rifeResumeGraceUntil: 9000,
  });
  const t = proto._rifeUpdateTarget.call(s);
  assert.ok(t && Math.abs(t.mEff - 2) < 1e-6, '目标重排到 mEff=2');
  assert.equal(s._rifeOutCarry, 0);
  assert.equal(s._rifeSlots.length, 0);
  assert.equal(s._rifeLastShownTex, null);
  assert.equal(s._rifeResumeGraceUntil, 8300, '重排空窗给 300ms 宽限（不把重排空槽计成 miss）');
  assert.equal(s._rifeTimeLeadPending, false, '重排不再重置启动 lead（仅连续性重建/seek 发放）');
});

test('起播行为：_presentFps 在预热期采样 —— 预热中源帧 tick 拉起呈现循环，循环在预热中保持采样', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  // 1) 预热中源帧 tick 走 !presentActive 早退分支 → 仍调用 _ensureRifePresenter 采样
  let ensureCalls = 0;
  const s1 = makeStub(R, {
    _rifeWarming: true,
    _rifeUpdateTarget() { throw new Error('预热早退不应重排目标'); },
    _ensureRifePresenter() { ensureCalls++; },
  });
  assert.equal(proto._rifePresentActive.call(s1), false, '预热期 presentActive=false');
  proto._rifeOnSourceTick.call(s1, 1000);
  assert.equal(ensureCalls, 1, '预热期源帧 tick 拉起呈现采样循环');
  // 2) 呈现循环：预热中首拍后继续续订 rAF，且只采样不抽槽/不生成
  const before = R.raf.calls;
  let presentTick = 0, flush = 0, note = 0;
  const s2 = makeStub(R, {
    _rifeWarming: true,
    _rifeRafId: 0,
    _rifeLoopRunning: false,
    _rifeLoopTickAt: 0,
    _notePresentTick() { note++; },
    _rifePresentTick() { presentTick++; },
    _flushRifeGenPending() { flush++; },
    _rifeMediaIdle: () => false,
    _rifeDisplayHidden: () => false,
    _rifePresentActive: () => false,
    _rifePresentPaused: false,
    _rifeFpsCapped: false,
  });
  proto._ensureRifePresenter.call(s2);
  assert.equal(R.raf.calls, before + 1, '预热起链');
  const cb = R.raf.last;
  cb(1000);
  assert.equal(note, 1, '采样呈现节拍');
  assert.equal(presentTick, 1, '进 presentTick（其内部见 !presentActive 立即返回）');
  assert.equal(R.raf.calls, before + 2, '预热期循环继续续订 rAF 采样');
  assert.equal(s2._rifeLoopTickAt, 1000, '采样基准持续刷新（warm→active 首拍不误判停摆）');
  assert.equal(flush, 1, '循环照常走 flush（预热不发起生成由生成入口守卫）');
});

test('起播行为：_rifeOnSourceTick 消费 resumePending 后把宽限从首个新帧起算满 300ms（不因等待耗光）', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  R.clock.t = 10000;
  const s = makeStub(R, {
    _rifeResumePending: true,
    _rifeResumeGraceUntil: 10200,   // seeked 时刻设的宽限已只剩 200ms
    _rifeSrcTickAt: 0,
    _rifeSrcTickSeq: 0,
    _rifeNextSlotAt: 0,
    _rifePresentActive: () => true,
    _rifeUpdateTarget() { return { src: 30, out: 60, mEff: 2 }; },
    _ensureRifePresenter() {},
    _rifePresentStalled: () => false,
    _rifeSeeking: false,
  });
  proto._rifeOnSourceTick.call(s, 10000);
  assert.equal(s._rifeResumePending, false);
  assert.equal(s._rifeResumeGraceUntil, 10300, '从首个新源帧起满 300ms 宽限');
  // 已有更晚的宽限不被缩短
  const s2 = makeStub(R, {
    _rifeResumePending: true,
    _rifeResumeGraceUntil: 11200,
    _rifeSrcTickAt: 0,
    _rifeSrcTickSeq: 0,
    _rifeNextSlotAt: 0,
    _rifePresentActive: () => true,
    _rifeUpdateTarget() { return { src: 30, out: 60, mEff: 2 }; },
    _ensureRifePresenter() {},
    _rifePresentStalled: () => false,
    _rifeSeeking: false,
  });
  proto._rifeOnSourceTick.call(s2, 10000);
  assert.equal(s2._rifeResumeGraceUntil, 11200, '不缩短已有更晚宽限');
});

// ---------------------------------------------------------------- 第二轮 源码锚点

test('第二轮 源码锚点：seeking 监听/冻结块/采样稳健/预热采样/诊断字段', () => {
  const startAt = videoSrc.indexOf('  startRendering() {');
  const startBody = videoSrc.slice(startAt, videoSrc.indexOf('\n  _renderWithVideoFrameCallback', startAt));
  assert.ok(/addEventListener\('seeking', this\._onSeeking\)/.test(startBody), '注册 seeking');
  const stopAt = videoSrc.indexOf('  stopRendering() {');
  const stopBody = videoSrc.slice(stopAt, videoSrc.indexOf('\n  destroy() {', stopAt));
  assert.ok(/removeEventListener\('seeking', this\._onSeeking\)/.test(stopBody), '对称移除 seeking');
  assert.ok(/const _RIFE_SEEK_STUCK_MS = 1500;/.test(videoSrc));
  const tickAt = videoSrc.indexOf('_rifePresentTick(ts) {');
  const tickBody = videoSrc.slice(tickAt, tickAt + 1200);
  assert.ok(/if \(this\._rifeSeeking\) \{/.test(tickBody), '呈现拍 seek 冻结块');
  assert.ok(/if \(this\._rifeSeekBlocked\(now\)\) return;/.test(videoSrc), '源帧 tick seek 冻结守卫');
  assert.ok(/this\._resetMediaFpsSampling\(\);/.test(videoSrc), '媒体采样复位 helper 被调用');
  assert.ok(/_mediaDtRef/.test(videoSrc), '帧间隔参考字段');
  assert.ok(/this\._mediaDtRef = this\._srcFps > 0 \? 1 \/ this\._srcFps/.test(videoSrc), '窗口结算更新帧间隔参考');
  assert.ok(/seeking: !!this\._rifeSeeking/.test(videoSrc), '诊断输出 seeking');
  const ensAt = videoSrc.indexOf('_ensureRifePresenter() {');
  const ensBody = videoSrc.slice(ensAt, videoSrc.indexOf('\n  _stopRifePresenter()', ensAt));
  assert.ok(/warmSampling/.test(ensBody), '预热期呈现循环续订采样');
  const genAt = videoSrc.indexOf('_maybeGenerateRifeMid() {');
  const genBody = videoSrc.slice(genAt, genAt + 2600);
  assert.ok(/if \(this\._rifeSeeking\) return;/.test(genBody), '生成入口 seek 冻结守卫');
});

// ================================================================
// 2026-12-26 第三轮：刚开始时抖动更严重（起播采样 / 起拖冻结基准）
// ================================================================

test('呈现采样行为：起播卡顿样本（3/5 被拉长到 30ms+）不再把 _presentFps 误判成 30fps', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  const note = proto._notePresentTick;
  let t = 1000;
  const s = makeStub(R, {
    _presentFps: 0,
    _rifeWarming: true,
    _rifeWarn: false,
    _rifePresentActive: () => false,
    _rifePresentPaused: false,
    _rifeDisplayHidden: () => false,
    _rifeMediaIdle: () => false,
    _rifePresentStalled: () => false,
    _rifeStallSuspended: false,
    _rifeNoteSlotHealth() {},
    _notePresentPressure() {},
    _maybePrewarmNextRifeTier() {},
    _presentDts: [],
    _presentTickAt: 0,
  });
  note.call(s, t);
  // 起播页忙：前 5 个间隔里 3 个被拉长（旧中位口径 → 33.4ms → 误判 30fps）
  for (const d of [33.4, 50.1, 41.7, 16.6, 16.7]) { t += d; note.call(s, t); }
  assert.equal(s._presentFps, 0, '启动卡顿窗口不发布低呈现帧率（宁可不判定也不误判 30fps）');
  // 继续攒够 10 个样本（后面都是干净 60Hz 拍）→ 按低分位+去拉长口径恢复 60fps
  for (const d of [16.7, 16.6, 16.7, 16.6, 16.7]) { t += d; note.call(s, t); }
  assert.equal(s._presentFps, 60, '攒够样本后吸附到标称 60fps（不被历史卡顿样本拉低）');
});

test('呈现采样行为：真实 30Hz 节流（间隔稳定 ~33ms）仍正确判定 30fps；偶发掉拍不拉低 60fps', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  const note = proto._notePresentTick;
  const mk = () => makeStub(R, {
    _presentFps: 0,
    _rifePresentActive: () => false,
    _rifePresentPaused: false,
    _rifeDisplayHidden: () => false,
    _rifeMediaIdle: () => false,
    _rifePresentStalled: () => false,
    _rifeStallSuspended: false,
    _rifeNoteSlotHealth() {},
    _notePresentPressure() {},
    _maybePrewarmNextRifeTier() {},
    _presentDts: [],
    _presentTickAt: 0,
  });
  // 稳定 30Hz：全部 ~33.3ms
  let t = 1000;
  let s = mk();
  note.call(s, t);
  for (const d of [33.3, 33.4, 33.3, 33.3, 33.4, 33.3]) { t += d; note.call(s, t); }
  assert.equal(s._presentFps, 30, '真实 30Hz 节流仍判 30fps');
  // 60Hz + 偶发掉拍（1/6 样本 33ms）：低分位+去拉长仍判 60fps
  t = 1000;
  s = mk();
  note.call(s, t);
  for (const d of [33.3, 16.7, 16.6, 16.7, 16.6, 16.7, 16.6, 16.7, 16.6, 16.7]) { t += d; note.call(s, t); }
  assert.equal(s._presentFps, 60, '偶发掉拍不把 60Hz 判成 30fps');
});

test('呈现采样行为：源码锚点 —— 下四分位 + 去拉长样本 + 早窗口跨度守卫', () => {
  assert.ok(/const q1 = sorted\[Math\.floor\(\(sorted\.length - 1\) \* 0\.25\)\]/.test(videoSrc), '下四分位基准');
  assert.ok(/sorted\[sorted\.length - 1\] > q1 \* 1\.8/.test(videoSrc), '早窗口卡顿跨度守卫');
  assert.ok(/if \(x > q1 \* 1\.5\) break;/.test(videoSrc), '丢弃被拉长样本');
  assert.ok(/this\._rifeSeekingTex = pausedS/.test(videoSrc), '_onSeeking 钉冻结帧');
  assert.ok(!/this\._rifeTimeLeadPending = true;\n\s+\}\n\s+this\._rifeOutFps = out;/.test(videoSrc), '目标重排不再发放启动 lead');
});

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
    _rifeCutPrev: null,
    _rifeCutPrevMt: -1,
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

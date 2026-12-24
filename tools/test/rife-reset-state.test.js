'use strict';
/**
 * 2.2.39（P1-E）：RIFE 状态卫生统一 —— _resetRifeState 全字段审计。
 *
 * 覆盖：
 *   - reset 后全部「决策 / 呈现 / 窗口 / 诊断」状态归零（含 2.2.33–2.38 新增字段：
 *     _rifeDegradeAt / _rifeTierDownWhy / _rifeCutCount / _rifeInDrawCount /
 *     _rifePausedDrawAt / _rifeMidW/H 等旧 reset 漏项）
 *   - 刻意保留项：资源引用、在途生成标志 _rifeBusy、单调 pair 键 _rifePairSeq、
 *     每元素一次性标记 —— 并 epoch++ 作废在途结果
 *   - reset 解除 degraded/starved 旧结论：新基线首拍即可重新进入预热（不被 5s 冷却挡）
 *   - _onSourceChanged 走全量 _resetRifeState（原只清 prev/呈现层）
 *   - updateSettings 在画质档/上限/跟随刷新/倍率/插帧开关变化时触发 reset
 *
 * 运行：node --test tools/test/rife-reset-state.test.js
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
  const ctx = {
    console: {
      log: noop,
      info: (...a) => logs.push(a.join(' ')),
      warn: (...a) => logs.push(a.join(' ')),
      error: noop,
    },
    Promise, Map, Set, WeakSet, WeakMap, Math, Object, Array, JSON,
    String, Number, Boolean, Error, TypeError, Float32Array, Uint16Array, Uint8Array, Date,
    setTimeout, clearTimeout, setInterval, clearInterval,
    performance: { now: () => 0 },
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
  ctx.__R.logs = logs;
  return ctx.__R;
}

function makeStub(R, overrides) {
  const stub = Object.create(R.VideoRenderer.prototype);
  Object.assign(stub, {
    destroyed: false,
    isRendering: true,
    settings: { frameInterpolation: 2, rifeMultiplier: 2, rifeMaxFps: 60, rifeQualityMode: '1080p' },
    _srcFps: 30,
    _cbFps: 30,
    _mediaSamples: 3,
    _mediaDtMin: 1 / 30,
    _presentFps: 60,
    device: {},
    hdrMode: 0,
    _rifeDegraded: false,
    _rifeDegradeReason: '',
    _rifeDegradeAt: 0,
    _rifeCorsBlocked: false,
    _rifeSlotStarved: false,
    _rifeProbeLogged: true,
    _rifeBusy: false,
    _rifeWarming: false,
    _rifeWarmingAt: 0,
    _rifeHasPrev: true,
    _rifePrevTex: { id: 'texA' },
    _rifeCurrTex: { id: 'texB' },
    _rifeLastShownTex: { id: 'shown' },
    _rifeTexW: 1920,
    _rifeTexH: 1088,
    _rifeMidTex: null,
    _rifeMidTexs: [],
    _rifeSlots: [],
    _rifeSlotIdx: 0,
    _rifePairReady: false,
    _rifePairTexB: null,
    _rifeOutCarry: 0,
    _rifeGenPending: false,
    _rifePairSeen: true,
    _rifeSteadySince: 1,
    _rifeEpoch: 0,
    _rifeFrameIdx: 0,
    _rifeHalfRate: false,
    _rifeActiveLogged: false,
    _rifeGpuTimes: [],
    _rifeInputCpuTimes: [],
    _rifeTierIdx: 0,
    _rifeTierAdaptive: true,
    _rifeTierFloorIdx: 0,
    _rifeTierUpStreak: 0,
    _rifeTierDownStreak: 0,
    _rifeTierCooldownUntil: 0,
    _rifeTierLatchedByMiss: false,
    _rifeOutPeriod: 1000 / 60,
    video: { videoWidth: 1920, videoHeight: 1080, paused: false },
    _rifeUpdateTarget() { return { src: 30, out: 60, mEff: 2, period: 1000 / 60 }; },
    _ensureRifeTextures() {},
    _copyVideoToRifeTex() { return this._copyOk === true; },
    _rifeSceneCutCheck() { return false; },
    _pickRifeOutTexs(n) { return [{ id: 'out0' }].slice(0, n); },
    _rifeFollowWaiting() { return false; },
    _rifeFpsCapGate() { return false; },
  }, overrides || {});
  return stub;
}

test('2.2.39（P1-E）：_resetRifeState 清全部决策/呈现/窗口/诊断状态', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  const stub = makeStub(R, {
    _rifeDegraded: true, _rifeDegradeReason: 'GPU 耗时超标', _rifeDegradeAt: 123456,
    _rifeGpuTimes: [20, 21], _rifeActiveLogged: true,
    _rifeFpsCapped: true, _rifeFpsCappedLogged: true, _rifeCapFps: 30,
    _rifeCapLowSince: 5, _rifeCapLimit: 30, _rifeFollowWaitAt: 7,
    _rifeCapSticky: true, _rifeCapStickyLogged: true, _rifeCapCycles: 3,
    _rifeCapStableMs: 8000, _rifeCapStableSince: 9, _rifeResumeAt: 8,
    _rifePresPressSince: 11, _rifeWarming: true, _rifeWarmingAt: 13,
    _rifeMissWinTimes: [1, 2], _rifeMissAtHealth: 5, _rifeMissActed: true,
    _rifeCleanAt: 300, _rifeMissMid: 4, _rifeMissSrc: 1, _rifeMissCut: 2,
    _rifeMissBurstCount: 3, _rifeDrawWasMiss: true,
    _rifeSlotStarved: true, _rifeTierLatchedByMiss: true,
    _rifeTierUpTried: true, _rifeTierUpBan: true,
    _rifeLateSlots: 12, _rifeDrawTimes: [1, 2], _rifeDrawMids: [1, 0],
    _rifeDrawTrace: [{ t: 1, k: 0, f: 1, miss: 0 }], _rifeDrawTraceIdx: 5,
    _drawTimes: [1, 2], _drawFpsNow: 45,
    _rifeTierUpStreak: 2, _rifeTierDownStreak: 1, _rifeTierCooldownUntil: 999,
    _rifeTierDownWhy: '绘制节拍 30fps 低于目标 60fps', _rifeTierFloorIdx: -1,
    _rifeCutPrev: { px: 1 }, _rifeCutLogged: true, _rifeCutCount: 7,
    _rifeResumePending: true, _rifeEpoch: 5, _rifeHalfRate: true,
    _rifeTierIdx: 3, _rifeFrameIdx: 4,
    _rifePairSeen: true, _rifeSteadySince: 123, _rifeFullStaticTick: 5,
    _rifeMidTex: { id: 'm' }, _rifeMidW: 128, _rifeMidH: 128,
    _rifeBindGroup: { bg: 1 }, _rifeBindGroupTex: { tex: 1 }, _rifeBindGroupTexW: 1, _rifeBindGroupTexH: 1,
    _rifeHasPrev: true,
    _rifeInUboKey: 'k', _rifeInputPath: 'copy', _rifeInTimes: [1],
    _rifeInputFrames: 9, _rifeInputSubmits: 8, _rifeInputCpuTimes: [1], _rifeInDrawCount: 4,
    _rifeDutyAt: 1, _rifeDutyBusy: 2, _rifeDutySpan: 3, _rifeDutyPct: 50,
    // 呈现层状态（经 _resetRifePresentationState 清）
    _rifeDrawKind: 'mid', _rifeTexActive: true, _rifeMidPending: true, _rifeMidShown: true,
    _rifeSrcTickAt: 99, _rifeSrcTickSeq: 12,
    _rifeSrcBindGroup: { a: 1 }, _rifeSrcBindGroupTex: { b: 1 }, _rifeSrcBindGroupW: 1, _rifeSrcBindGroupH: 1,
    _rifeMidTexs: [{ id: 'm' }], _rifeSlots: [{ kind: 'source', tex: {} }], _rifeSlotIdx: 2,
    _rifePairReady: true, _rifePairTexB: { id: 'B' }, _rifeDrawTex: { id: 'D' },
    _rifeOutCarry: 0.5, _rifeNextSlotAt: 77, _rifeSnapLastAt: 66,
    _rifeGenPending: true, _rifeOutFps: 55, _rifeOutPeriod: 18, _rifeEffMul: 1.85,
    _rifePresentClamped: true, _rifePresentAligned: true, _rifePresentPaused: true,
    _rifeBgCache: [{ bg: 1 }], _rifeDrawMidCount: 33, _rifeDrawSrcCount: 22,
    _rifeRafId: 42, _rifePausedDrawAt: 888, _rifeLastShownTex: { id: 'shown' },
  });

  proto._resetRifeState.call(stub);

  // 降级 / 预热 / 锁死
  assert.equal(stub._rifeDegraded, false);
  assert.equal(stub._rifeDegradeReason, '');
  assert.equal(stub._rifeDegradeAt, 0, '降级时刻随 reset 归零（P1-E 漏项）');
  assert.deepEqual([...stub._rifeGpuTimes], []);
  assert.equal(stub._rifeActiveLogged, false);
  assert.equal(stub._rifeWarming, false);
  assert.equal(stub._rifeWarmingAt, 0);
  assert.equal(stub._rifeCapSticky, false);
  assert.equal(stub._rifeCapStickyLogged, false);
  assert.equal(stub._rifeCapCycles, 0);
  assert.equal(stub._rifeCapStableMs, 2000);
  assert.equal(stub._rifeCapStableSince, 0);
  assert.equal(stub._rifeResumeAt, 0);
  assert.equal(stub._rifeFpsCapped, false);
  assert.equal(stub._rifeFpsCappedLogged, false);
  assert.equal(stub._rifeCapFps, 0);
  assert.equal(stub._rifeCapLowSince, 0);
  assert.equal(stub._rifeCapLimit, 0);
  assert.equal(stub._rifeFollowWaitAt, 0);
  assert.equal(stub._rifePresPressSince, 0);

  // miss 窗口 / 锁存 / starved
  assert.deepEqual([...stub._rifeMissWinTimes], []);
  assert.equal(stub._rifeMissAtHealth, 0);
  assert.equal(stub._rifeMissActed, false);
  assert.equal(stub._rifeCleanAt, 0);
  assert.equal(stub._rifeMissMid, 0);
  assert.equal(stub._rifeMissSrc, 0);
  assert.equal(stub._rifeMissCut, 0);
  assert.equal(stub._rifeMissBurstCount, 0);
  assert.equal(stub._rifeDrawWasMiss, false);
  assert.equal(stub._rifeSlotStarved, false);
  assert.equal(stub._rifeTierLatchedByMiss, false);
  assert.equal(stub._rifeTierUpTried, false);
  assert.equal(stub._rifeTierUpBan, false);

  // 档位 / 切镜 / 诊断
  assert.equal(stub._rifeTierIdx, 0);
  assert.equal(stub._rifeTierAdaptive, true, '自适应档按当前设置重算');
  assert.equal(stub._rifeTierFloorIdx, 0, '档位下限归零（P1-E 漏项）');
  assert.equal(stub._rifeTierUpStreak, 0);
  assert.equal(stub._rifeTierDownStreak, 0);
  assert.equal(stub._rifeTierCooldownUntil, 0);
  assert.equal(stub._rifeTierDownWhy, '', '降档原因随 reset 清（P1-E 漏项）');
  assert.equal(stub._rifeCutPrev, null);
  assert.equal(stub._rifeCutLogged, false);
  assert.equal(stub._rifeCutCount, 0, '切镜诊断计数与状态同基线');
  assert.equal(stub._rifeHalfRate, false);
  assert.equal(stub._rifeFrameIdx, 0);
  assert.equal(stub._rifeFullStaticTick, 0);
  assert.equal(stub._rifeResumePending, false);
  assert.equal(stub._rifeLateSlots, 0);
  assert.equal(stub._rifeInDrawCount, 0, '输入探针采样计数随状态归零');
  assert.equal(stub._rifeInputFrames, 0);
  assert.equal(stub._rifeInputSubmits, 0);
  assert.deepEqual([...stub._rifeInputCpuTimes], []);
  assert.equal(stub._rifeInUboKey, '');
  assert.equal(stub._rifeInputPath, '');
  assert.equal(stub._rifeDutyAt, 0);
  assert.equal(stub._rifeDutyBusy, 0);
  assert.equal(stub._rifeDutySpan, 0);
  assert.equal(stub._rifeDutyPct, null);

  // 绘制节拍 / trace
  assert.deepEqual([...stub._drawTimes], []);
  assert.equal(stub._drawFpsNow, 0);
  assert.deepEqual([...stub._rifeDrawTimes], []);
  assert.deepEqual([...stub._rifeDrawMids], []);
  assert.deepEqual([...stub._rifeDrawTrace], []);
  assert.equal(stub._rifeDrawTraceIdx, 0);

  // 呈现层
  assert.equal(stub._rifeLastShownTex, null);
  assert.equal(stub._rifeDrawKind, '');
  assert.equal(stub._rifeTexActive, false);
  assert.equal(stub._rifeMidPending, false);
  assert.equal(stub._rifeMidShown, false);
  assert.equal(stub._rifeSrcTickAt, 0);
  assert.equal(stub._rifeSrcTickSeq, 13, '源帧序号单调推进（在途结果作废）');
  assert.equal(stub._rifeSrcBindGroup, null);
  assert.equal(stub._rifeSrcBindGroupTex, null);
  assert.equal(stub._rifeSrcBindGroupW, 0);
  assert.equal(stub._rifeSrcBindGroupH, 0);
  assert.equal(stub._rifeMidTexs.length, 0);
  assert.equal(stub._rifeSlots.length, 0);
  assert.equal(stub._rifeSlotIdx, 0);
  assert.equal(stub._rifePairReady, false);
  assert.equal(stub._rifePairTexB, null);
  assert.equal(stub._rifeDrawTex, null);
  assert.equal(stub._rifeOutCarry, 0);
  assert.equal(stub._rifeNextSlotAt, 0);
  assert.equal(stub._rifeSnapLastAt, 0);
  assert.equal(stub._rifeGenPending, false);
  assert.equal(stub._rifeOutFps, 0);
  assert.equal(stub._rifeOutPeriod, 0);
  assert.equal(stub._rifeEffMul, 1);
  assert.equal(stub._rifePresentClamped, false);
  assert.equal(stub._rifePresentAligned, false);
  assert.equal(stub._rifePresentPaused, false);
  assert.equal(stub._rifePausedDrawAt, 0, '暂停定格节流时刻随呈现状态作废');
  assert.equal(stub._rifeBgCache.length, 0);
  assert.equal(stub._rifeDrawMidCount, 0);
  assert.equal(stub._rifeDrawSrcCount, 0);
  assert.equal(stub._rifeRafId, 0);
  assert.equal(stub._rifePairSeen, false);
  assert.equal(stub._rifeSteadySince, 0);
  assert.equal(stub._rifeHasPrev, false);
  assert.equal(stub._rifeMidTex, null);
  assert.equal(stub._rifeMidW, 0);
  assert.equal(stub._rifeMidH, 0);
  assert.equal(stub._rifeBindGroup, null);
  assert.equal(stub._rifeBindGroupTex, null);
  assert.equal(stub._rifeBindGroupTexW, 0);
  assert.equal(stub._rifeBindGroupTexH, 0);
  assert.equal(stub._rifeEpoch, 6, 'epoch 递增作废在途生成');
});

test('2.2.39（P1-E）：reset 刻意保留资源/在途标志/单调键，不误清', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  const prev = { id: 'prev' };
  const curr = { id: 'curr' };
  const ubo = { id: 'ubo' };
  const stub = makeStub(R, {
    _rifePrevTex: prev, _rifeCurrTex: curr, _rifeOutTex: { id: 'out' },
    _rifeOutTexs: [{ id: 'out' }], _rifeTexW: 3840, _rifeTexH: 2160,
    _rifeInUbo: ubo, _rifeInProbeTried: true, _rifeInProbeOn: true, _rifeInPending: true,
    _rifeBusy: true, _rifePairSeq: 5, _rifeLoopRunning: true,
    _rifeCorsBlocked: true, _rifeGpuChecked: true, _rifeHdrLogged: true,
    _rifeProbeLogged: true, _rifeCutBlocked: true, _rifeCutTaintLogged: true,
    _rifeCutCanvas: { c: 1 }, _rifeCutCtx: { x: 1 },
  });
  proto._resetRifeState.call(stub);
  assert.equal(stub._rifePrevTex, prev, '纹理资源复用不重建');
  assert.equal(stub._rifeCurrTex, curr);
  assert.equal(stub._rifeTexW, 3840, '纹理尺寸缓存保留（避免每设置变更重建纹理）');
  assert.equal(stub._rifeTexH, 2160);
  assert.equal(stub._rifeInUbo, ubo);
  assert.equal(stub._rifeInProbeTried, true, '一次性输入探针能力标记保留');
  assert.equal(stub._rifeInPending, true, '在途 mapAsync 标志保留（不制造并发冲突）');
  assert.equal(stub._rifeBusy, true, '在途生成标志由 promise finally 复位；epoch 已作废结果');
  assert.equal(stub._rifePairSeq, 5, 'pair 序号单调不复用');
  assert.equal(stub._rifeLoopRunning, true, '循环回调作用域标志不由 reset 抢改');
  assert.equal(stub._rifeCorsBlocked, true, '跨域永久标记保留');
  assert.equal(stub._rifeGpuChecked, true, 'GPU 算力一次性检测保留');
  assert.equal(stub._rifeHdrLogged, true);
  assert.equal(stub._rifeProbeLogged, true);
  assert.equal(stub._rifeCutBlocked, true, '切镜跨域永久停用保留');
  assert.equal(stub._rifeCutTaintLogged, true);
  assert.equal(stub._rifeCutCanvas, stub._rifeCutCanvas, '缩略图 canvas 缓存保留');
});

test('2.2.39（P1-E）行为：reset 解除旧源 degraded/starved → 新基线首拍即重新尝试（不被 5s 冷却挡）', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  let now = 500000;
  R.ctx.performance.now = () => now;
  let prewarmCalls = 0;
  R.ctx.HdrRife = {
    prewarm() { prewarmCalls++; return false; },
    isReady() { return false; },
    isFullStatic() { return false; },
  };
  const stub = makeStub(R, {
    _rifeDegraded: true,
    _rifeDegradeReason: 'GPU 耗时超标（中位 28.0ms）',
    _rifeDegradeAt: now - 1000,     // 降级 1s 前：原逻辑要等 5s 冷却后才重试
    _rifeSlotStarved: true,         // 上一源原画档 starved
    _rifeTierIdx: 3,
    _rifeTierLatchedByMiss: true,
    _rifeMissBurstCount: 4,
    _rifeTierDownWhy: '上一源原因',
    _copyOk: false,
  });

  proto._resetRifeState.call(stub);
  assert.equal(stub._rifeDegraded, false);
  assert.equal(stub._rifeDegradeAt, 0);
  assert.equal(stub._rifeSlotStarved, false);
  assert.equal(stub._rifeTierIdx, 0);
  assert.equal(stub._rifeTierLatchedByMiss, false);
  assert.equal(stub._rifeMissBurstCount, 0);
  assert.equal(stub._rifeTierDownWhy, '');

  // 首拍：立即进入预热（而非被「降级 5s 冷却」或 starved 档住）
  proto._maybeGenerateRifeMid.call(stub);
  assert.equal(stub._rifeWarming, true, 'reset 后首拍进入正常预热');
  assert.equal(stub._rifeWarmingAt, now);
  assert.equal(prewarmCalls, 1, '发起预热（旧状态未挡住）');
  delete R.ctx.HdrRife;
  R.ctx.performance.now = () => 0;
});

test('2.2.39（P1-E）源码锚点：换源走全量 reset；改上限/倍率/插帧/跟随刷新也触发 reset；无死字段', () => {
  // _onSourceChanged 内调用 _resetRifeState（不再只清 prev/呈现层）
  const srcAt = videoSrc.indexOf('_onSourceChanged() {');
  assert.ok(srcAt > 0);
  const srcBody = videoSrc.slice(srcAt, videoSrc.indexOf('\n  }', srcAt) + 4);
  assert.ok(/this\._resetRifeState\(\);/.test(srcBody), '_onSourceChanged 调全量 reset');
  assert.ok(!/this\._rifeHasPrev = false;\s*\n\s*this\._rifeCutPrev = null;/.test(srcBody),
    '旧的手工部分清理已合并进 reset');

  // updateSettings：RIFE 基线各键变化都触发 reset
  const upAt = videoSrc.indexOf('updateSettings(settings) {');
  const upBody = videoSrc.slice(upAt, videoSrc.indexOf('_uniformExtra() {', upAt));
  for (const key of ['rifeQualityMode', 'rifeMaxFps', 'rifeFollowRefresh', 'rifeMultiplier', 'frameInterpolation']) {
    assert.ok(upBody.includes('prev.' + key + ' !== settings.' + key), 'updateSettings 比较 ' + key);
  }
  assert.ok(/_resetRifeState\(\);/.test(upBody), '基线变化触发 _resetRifeState');

  // 死字段清理：_rifePublishedSeq 只写不读，已删除
  assert.ok(!videoSrc.includes('_rifePublishedSeq'), '删除只写不读的旧字段');

  // reset 里包含本轮补全字段
  const resetAt = videoSrc.indexOf('_resetRifeState() {');
  const resetBody = videoSrc.slice(resetAt, videoSrc.indexOf('\n  }', resetAt) + 4);
  for (const f of ['_rifeDegradeAt', '_rifeTierDownWhy', '_rifeTierFloorIdx', '_rifeCutCount',
    '_rifeInDrawCount', '_rifeMidW', '_rifeMidH']) {
    assert.ok(new RegExp('this\\.' + f + ' = ').test(resetBody), 'reset 清 ' + f);
  }
  const presAt = videoSrc.indexOf('_resetRifePresentationState() {');
  const presBody = videoSrc.slice(presAt, videoSrc.indexOf('\n  }', presAt) + 4);
  assert.ok(/this\._rifePausedDrawAt = 0;/.test(presBody), '呈现复位清暂停节流时刻');
});

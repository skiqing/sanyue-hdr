'use strict';
/**
 * 2.2.38（P1-D）：预热状态机重写 —— 预热超时 → 直接降级帧混合（明确结论，不循环重试）。
 *
 * 覆盖：
 *   - ready 永假 12s（_RIFE_WARM_TIMEOUT_MS）→ _rifeDegraded=true、reason 含「调优超时」、
 *     warming 清、只打一次 warn 且日志为「预热未就绪」口径（不误报 GPU 耗时超标）；
 *     超时当拍不再调用 prewarm（不再循环），5s 降级恢复探测前不重复动作
 *   - ready 正常到达 → 清 warming + 计时归零，继续从当前帧重建 prev
 *   - _rifeOnTierChange / _resetRifePresentationState / _resetRifeState 统一清 warming + 计时
 *
 * 运行：node --test tools/test/rife-warm-timeout.test.js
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
    settings: { frameInterpolation: 2, rifeMultiplier: 2, rifeMaxFps: 60 },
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
    _rifeActiveLogged: true,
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

test('2.2.38（P1-D）：ready 永假 12s → 直接降级帧混合（一次 warn、不再循环 prewarm）', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  let now = 100000;
  R.ctx.performance.now = () => now;
  const h = {
    prewarmCalls: 0,
    prewarm() { this.prewarmCalls++; return false; },
    isReady() { return false; },
    isFullStatic() { return false; },
  };
  R.ctx.HdrRife = h;
  const stub = makeStub(R);

  // 首次：进入预热、记录计时起点、发起 prewarm
  proto._maybeGenerateRifeMid.call(stub);
  assert.equal(stub._rifeWarming, true, '进入预热');
  assert.equal(stub._rifeWarmingAt, 100000, '记录预热计时起点');
  assert.equal(h.prewarmCalls, 1, '发起后台预热');
  assert.equal(stub._rifeDegraded, false);

  // 未到 12s：保持预热、继续等待（prewarm 单飞，可重复调用）
  now = 100000 + 11999;
  proto._maybeGenerateRifeMid.call(stub);
  assert.equal(stub._rifeWarming, true, '11.999s 仍在预热窗口内');
  assert.equal(stub._rifeDegraded, false, '未超时不降级');
  assert.equal(h.prewarmCalls, 2);

  // 超过 12s：降级帧混合，给出「调优超时」结论；当拍不再调用 prewarm
  now = 100000 + 12001;
  const preBefore = h.prewarmCalls;
  proto._maybeGenerateRifeMid.call(stub);
  assert.equal(stub._rifeDegraded, true, '预热超时 → 降级');
  assert.match(stub._rifeDegradeReason, /调优超时/, '降级原因写明调优超时');
  assert.equal(stub._rifeWarming, false, '降级同时清 warming');
  assert.equal(stub._rifeWarmingAt, 0, '降级同时清计时');
  assert.equal(h.prewarmCalls, preBefore, '超时当拍不再 prewarm（不循环重试）');
  const warns = R.logs.filter((l) => /预热未就绪/.test(l));
  assert.equal(warns.length, 1, '只打一次 warn');
  assert.ok(!R.logs.some((l) => /GPU 耗时超标/.test(l)), '不误报 GPU 耗时超标（中位 0.0ms）');
  assert.ok(/调优超时/.test(warns[0]), '日志含超时原因');

  // 降级后 5s 恢复探测前：直接短路，不重复动作
  now += 1000;
  proto._maybeGenerateRifeMid.call(stub);
  assert.equal(stub._rifeDegraded, true, '恢复探测冷却期内保持降级');
  assert.equal(R.logs.filter((l) => /预热未就绪/.test(l)).length, 1, '冷却期内不重复 warn');
  delete R.ctx.HdrRife;
  R.ctx.performance.now = () => 0;
});

test('2.2.38（P1-D）：ready 正常到达 → 清 warming 与计时，继续从当前帧重建 prev', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  let now = 200000;
  R.ctx.performance.now = () => now;
  let ready = false;
  const h = { prewarmCalls: 0, prewarm() { this.prewarmCalls++; return ready; }, isReady() { return ready; }, isFullStatic() { return false; } };
  R.ctx.HdrRife = h;
  const stub = makeStub(R, { _copyOk: false });   // 拷贝失败停住，只验证预热收尾

  proto._maybeGenerateRifeMid.call(stub);
  assert.equal(stub._rifeWarming, true);
  assert.equal(stub._rifeWarmingAt, 200000);

  ready = true;
  now += 3000;
  proto._maybeGenerateRifeMid.call(stub);
  assert.equal(stub._rifeWarming, false, '就绪即清 warming');
  assert.equal(stub._rifeWarmingAt, 0, '计时归零');
  assert.equal(stub._rifeHasPrev, false, '预热期画面推进 → 重建 prev');
  assert.equal(stub._rifeLastShownTex, null, '不留跨预热 hold 基准');
  assert.equal(stub._rifeSlots.length, 0);
  assert.equal(stub._rifeDegraded, false);
  delete R.ctx.HdrRife;
  R.ctx.performance.now = () => 0;
});

test('2.2.38（P1-D）：_rifeOnTierChange / _resetRifePresentationState / _resetRifeState 统一清 warming + 计时', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  // 换档
  let stub = makeStub(R, { _rifeWarming: true, _rifeWarmingAt: 999 });
  delete R.ctx.HdrRife;
  proto._rifeOnTierChange.call(stub, 'down');
  assert.equal(stub._rifeWarming, false, '换档清 warming');
  assert.equal(stub._rifeWarmingAt, 0, '换档重置计时');
  // 呈现状态复位
  stub = makeStub(R, { _rifeWarming: true, _rifeWarmingAt: 999 });
  proto._resetRifePresentationState.call(stub);
  assert.equal(stub._rifeWarming, false);
  assert.equal(stub._rifeWarmingAt, 0);
  // 全量状态复位（换设置/换源）
  stub = makeStub(R, { _rifeWarming: true, _rifeWarmingAt: 999 });
  proto._resetRifeState.call(stub);
  assert.equal(stub._rifeWarming, false);
  assert.equal(stub._rifeWarmingAt, 0);
});

test('2.2.38（P1-D）源码锚点：12s 常量、无冷却重试残留、超时走 _rifeDegrade', () => {
  assert.ok(videoSrc.includes('const _RIFE_WARM_TIMEOUT_MS = 12000;'), '预热超时常量 12s');
  assert.ok(!videoSrc.includes('_rifeWarmingBrokenUntil'), '删除旧冷却重试字段');
  assert.ok(!/预热超时（>8s 未就绪），解除并冷却重试/.test(videoSrc), '删除旧 8s 无效看门狗');
  assert.ok(/nowW - \(this\._rifeWarmingAt \|\| 0\) > _RIFE_WARM_TIMEOUT_MS/.test(videoSrc), '超时判定用常量');
  assert.ok(/this\._rifeDegrade\(fpsW, budgetW, 0, '调优超时（>'/.test(videoSrc), '超时直接降级并带原因');
  assert.ok(/RIFE 预热未就绪（/.test(videoSrc), '降级日志按预热未就绪口径输出');
});

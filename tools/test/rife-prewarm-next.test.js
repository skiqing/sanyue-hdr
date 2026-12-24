'use strict';
/**
 * 2.2.40（P2-F）：稳态后台预 warm 下一档网格 —— 降档切换免调优空窗。
 *
 * 覆盖：
 *   - _rifeFactorFor(w, h, idxOverride) 纯计算指定档位，不写回实例派生字段
 *   - _maybePrewarmNextRifeTier 触发条件：稳态 5s 无 miss、自适应档、未降级/暂挂/预热/
 *     上限关闭/starved、非最后一级、下一档与当前不同尺寸
 *   - 每档只发起一次（_rifePrewarmTierIdx）；已就绪直接标记不 prewarm
 *   - 下一档尺寸按 TIER_MULT 计算（1080p 源 tier0→1: 1280×720；tier1→2: 960×544）
 *   - 换档 / reset 清预 warm 标记
 *   - 源码锚点：_notePresentTick 调用、构造/复位字段、日志
 *
 * 运行：node --test tools/test/rife-prewarm-next.test.js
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

const NOW = 100000;

function makeStub(R, overrides) {
  const stub = Object.create(R.VideoRenderer.prototype);
  Object.assign(stub, {
    destroyed: false,
    settings: {
      frameInterpolation: 2, rifeMultiplier: 2, rifeMaxFps: 60, rifeQualityMode: '1080p',
    },
    video: { videoWidth: 1920, videoHeight: 1080, paused: false },
    device: { id: 'dev' },
    _rifeTierIdx: 0,
    _rifeTierAdaptive: true,
    _rifePairSeen: true,
    _rifeSteadySince: NOW - 6000,
    _rifeCleanAt: NOW - 6000,
    _rifeDegraded: false,
    _rifePresentPaused: false,
    _rifeWarming: false,
    _rifeFpsCapped: false,
    _rifeSlotStarved: false,
    _rifePrewarmTierIdx: -1,
  }, overrides || {});
  return stub;
}

function withHdrRife(R, impl) {
  R.ctx.HdrRife = Object.assign({
    isReady() { return false; },
    prewarm() { this.prewarmCalls.push([...arguments]); return false; },
    prewarmCalls: [],
  }, impl || {});
  return R.ctx.HdrRife;
}

test('2.2.40（P2-F）：_rifeFactorFor 支持指定档位纯计算，不污染实例派生字段', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  const stub = makeStub(R, { _rifeTierIdx: 0, _rifeTierFloorIdx: 99, _rifeTierAdaptive: false });

  const next = proto._rifeFactorFor.call(stub, 1920, 1080, 1);
  assert.equal(next.texW, 1280, '1080p 源 tier1 → 1280 宽');
  assert.equal(next.texH, 720, '1080p 源 tier1 → 720 高');
  assert.equal(stub._rifeTierFloorIdx, 99, 'override 调用不写回 floorIdx');
  assert.equal(stub._rifeTierAdaptive, false, 'override 调用不写回 adaptive');
  assert.equal(stub._rifeTierIdx, 0, '档位索引不变');

  const cur = proto._rifeFactorFor.call(stub, 1920, 1080);
  assert.equal(cur.texW, 1920);
  assert.equal(cur.texH, 1088, '1080 补齐 16 的倍数 → 1088');
  assert.equal(stub._rifeTierFloorIdx, 0, '缺省调用照旧刷新 floorIdx');
  assert.equal(stub._rifeTierAdaptive, true, '缺省调用照旧刷新 adaptive');

  const next2 = proto._rifeFactorFor.call(stub, 1920, 1080, 2);
  assert.equal(next2.texW, 960, 'tier2 → 960 宽');
  assert.equal(next2.texH, 544, 'tier2 → 540 补 16 → 544');
});

test('2.2.40（P2-F）行为：稳态 5s 无 miss → 预 warm 下一档（1280×720），每档只发起一次', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  let now = NOW;
  R.ctx.performance.now = () => now;
  const h = withHdrRife(R);
  const stub = makeStub(R);

  proto._maybePrewarmNextRifeTier.call(stub);
  assert.equal(h.prewarmCalls.length, 1, '稳态 5s → 发起 prewarm');
  assert.deepEqual(h.prewarmCalls[0], [stub.device, 1280, 720], '预热下一档 1280×720');
  assert.equal(stub._rifePrewarmTierIdx, 1, '记录已尝试的下一档索引');
  assert.ok(R.logs.some((l) => /预 warm 下一档网格（1280x720/.test(l)), '一次性提示日志');

  // 重复拍不再发起（单飞，不重复调优）
  now += 100;
  proto._maybePrewarmNextRifeTier.call(stub);
  proto._maybePrewarmNextRifeTier.call(stub);
  assert.equal(h.prewarmCalls.length, 1, '同档只发起一次');
  assert.equal(R.logs.filter((l) => /预 warm 下一档网格/.test(l)).length, 1, '日志只打一次');
  delete R.ctx.HdrRife;
  R.ctx.performance.now = () => 0;
});

test('2.2.40（P2-F）行为：不满足触发条件时不预热', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  let now = NOW;
  R.ctx.performance.now = () => now;

  const check = (name, overrides, impl) => {
    const h = withHdrRife(R, impl);
    const stub = makeStub(R, overrides);
    proto._maybePrewarmNextRifeTier.call(stub);
    assert.equal(h.prewarmCalls.length, 0, name + ' → 不 prewarm');
    assert.equal(stub._rifePrewarmTierIdx, -1, name + ' → 不标记');
    delete R.ctx.HdrRife;
  };

  check('稳态不足 5s（clean 4.99s）', { _rifeCleanAt: now - 4999 });
  check('稳态不足 5s（steadySince 4.99s）', { _rifeSteadySince: now - 4999 });
  check('cleanAt 未建立', { _rifeCleanAt: 0 });
  check('未进入过稳态（未发布槽位）', { _rifePairSeen: false });
  check('降级中', { _rifeDegraded: true });
  check('呈现暂挂', { _rifePresentPaused: true });
  check('预热中（首轮未就绪）', { _rifeWarming: true });
  check('帧率上限关闭', { _rifeFpsCapped: true });
  check('原画档 starved', { _rifeSlotStarved: true });
  check('原画档（不自适应）', { _rifeTierAdaptive: false });
  check('原画档（设置）', { settings: { rifeQualityMode: 'original' } });
  check('已是最后一级（再降是 degrade）', { _rifeTierIdx: 3 });
  check('小源下一档同尺寸', { video: { videoWidth: 16, videoHeight: 16, paused: false } });
  delete R.ctx.HdrRife;
  const noHdr = makeStub(R);
  proto._maybePrewarmNextRifeTier.call(noHdr);
  assert.equal(noHdr._rifePrewarmTierIdx, -1, '无 HdrRife → 不标记不预热');
  R.ctx.performance.now = () => 0;
});

test('2.2.40（P2-F）行为：下一档已就绪直接标记不 prewarm；tier1→tier2 目标尺寸正确；换档/reset 清标记', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  let now = NOW;
  R.ctx.performance.now = () => now;

  // 已就绪：不重复 prewarm，但标记该档
  let h = withHdrRife(R, { isReady() { return true; } });
  let stub = makeStub(R);
  proto._maybePrewarmNextRifeTier.call(stub);
  assert.equal(h.prewarmCalls.length, 0, '已就绪不调用 prewarm');
  assert.equal(stub._rifePrewarmTierIdx, 1, '仍标记该档（避免每拍重复探测）');

  // tier1 → 下一档 tier2 = 960×544
  h = withHdrRife(R);
  stub = makeStub(R, { _rifeTierIdx: 1 });
  proto._maybePrewarmNextRifeTier.call(stub);
  assert.equal(h.prewarmCalls.length, 1);
  assert.deepEqual(h.prewarmCalls[0], [stub.device, 960, 544], 'tier1→2 预热 960×544');

  // 换档清标记（无 HdrRife 避免立即 prewarm 干扰）
  delete R.ctx.HdrRife;
  stub._rifePrewarmTierIdx = 2;
  proto._rifeOnTierChange.call(stub, 'down');
  assert.equal(stub._rifePrewarmTierIdx, -1, '换档清下一档预 warm 标记');

  // reset 清标记
  stub = makeStub(R, { _rifePrewarmTierIdx: 1 });
  // 补齐 _resetRifeState 依赖
  Object.assign(stub, {
    _rifeEpoch: 0, _rifeInUboKey: '', _rifeInputPath: '', _rifeInTimes: [],
    _rifeInputFrames: 0, _rifeInputSubmits: 0, _rifeInputCpuTimes: [],
    _rifeDutyAt: 0, _rifeDutyBusy: 0, _rifeDutySpan: 0, _rifeDutyPct: null,
    _drawTimes: [], _drawFpsNow: 0,
  });
  proto._resetRifeState.call(stub);
  assert.equal(stub._rifePrewarmTierIdx, -1, 'reset 清下一档预 warm 标记');

  delete R.ctx.HdrRife;
  R.ctx.performance.now = () => 0;
});

test('2.2.40（P2-F）源码锚点：稳态预 warm 接线与字段复位', () => {
  const at = videoSrc.indexOf('_maybePrewarmNextRifeTier() {');
  assert.ok(at > 0, '存在 _maybePrewarmNextRifeTier');
  const body = videoSrc.slice(at, videoSrc.indexOf('\n  }', at) + 4);
  assert.ok(/now - this\._rifeCleanAt < 5000/.test(body), '5s 无 miss 稳态门槛');
  assert.ok(/this\._rifePrewarmTierIdx === next/.test(body), '每档只尝试一次');
  assert.ok(/this\._rifeFactorFor\(v\.videoWidth, v\.videoHeight, next\)/.test(body), '按下一档计算网格');
  assert.ok(/R\.prewarm\(this\.device, nf\.texW, nf\.texH\)/.test(body), '后台预 warm 下一档网格');

  const tickAt = videoSrc.indexOf('_notePresentTick(now, prevLoopAt) {');
  const tickBody = videoSrc.slice(tickAt, videoSrc.indexOf('\n  }', tickAt) + 4);
  assert.ok(/this\._maybePrewarmNextRifeTier\(\);/.test(tickBody), '_notePresentTick 调用稳态预 warm');

  assert.ok(videoSrc.includes('this._rifePrewarmTierIdx = -1;'), '构造函数/reset 初始化预 warm 标记');
  const resetAt = videoSrc.indexOf('_resetRifeState() {');
  const resetBody = videoSrc.slice(resetAt, videoSrc.indexOf('\n  }', resetAt) + 4);
  assert.ok(/this\._rifePrewarmTierIdx = -1;/.test(resetBody), '_resetRifeState 清预 warm 标记');
  const onTierAt = videoSrc.indexOf('_rifeOnTierChange(why) {');
  const onTierHead = videoSrc.slice(onTierAt, onTierAt + 400);
  assert.ok(/this\._rifePrewarmTierIdx = -1;/.test(onTierHead), '_rifeOnTierChange 清预 warm 标记');
});

test('2.2.40（P2-F）行为：下一档已预 warm 就绪 → 降档切换不重 warm、下一拍直接生成（无 6s 兜底空窗）', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  let now = NOW;
  R.ctx.performance.now = () => now;
  const calls = { prewarm: [], generate: 0 };
  R.ctx.HdrRife = {
    isReady(device, w, h) { return w === 1280 && h === 720; },   // 下一档网格已由后台预热就绪
    prewarm(...a) { calls.prewarm.push(a); return false; },
    generateMids() { calls.generate++; return new Promise(() => {}); },
    isFullStatic() { return false; },
  };
  const stub = makeStub(R, {
    _rifeTierIdx: 0,
    _rifeTierAdaptive: true,
    _rifePrewarmTierIdx: 1,     // 稳态期已发起下一档（tier1）预 warm
    _rifeWarming: false,
    _rifeWarmingAt: 0,
    _rifeDegraded: false,
    _rifeSlotStarved: false,
    _rifeProbeLogged: true,
    _rifeBusy: false,
    _rifeEpoch: 0,
    _rifeHalfRate: false,
    _rifeFrameIdx: 0,
    _rifeSrcTickSeq: 0,
    _rifeMediaSamples: 3,
    _mediaSamples: 3,
    _srcFps: 30,
    _cbFps: 30,
    _mediaDtMin: 1 / 30,
    _presentFps: 60,
    _rifePrevTex: { id: 'p' },
    _rifeCurrTex: { id: 'c' },
    _rifeHasPrev: true,
    _rifeMidTex: null,
    _rifeMidTexs: [],
    _rifeSlots: [],
    _rifeSlotIdx: 0,
    _rifePairReady: false,
    _rifePairTexB: null,
    _rifeOutCarry: 0,
    _rifeMidPending: false,
    _rifeMidShown: false,
    _rifeGenPending: false,
    _rifeActiveLogged: true,
    _rifeGpuTimes: [],
    _rifePairSeq: 0,
    _rifePairSeen: true,
    _rifeSteadySince: 1,
    _rifeCleanAt: NOW - 6000,
    _rifeCutCount: 0,
    _rifeCutLogged: true,
    _rifeTierUpStreak: 0,
    _rifeTierDownStreak: 0,
    _rifeTierCooldownUntil: 0,
    _rifeTierLatchedByMiss: false,
    _rifeFullStaticTick: 0,
    _rifeInUboKey: '',
    _rifeInputPath: '',
    _rifeInTimes: [],
    _rifeInputFrames: 0,
    _rifeInputSubmits: 0,
    _rifeInputCpuTimes: [],
    _rifeDutyAt: 0, _rifeDutyBusy: 0, _rifeDutySpan: 0, _rifeDutyPct: null,
    _drawTimes: [], _drawFpsNow: 0,
    canvas: { width: 1920, height: 1080 },
    _ensureRifeTextures(w, h) {
      const f = this._rifeFactorFor(w, h);
      this._rifeTexW = f.texW;
      this._rifeTexH = f.texH;
    },
    _copyVideoToRifeTex() { return true; },
    _rifeSceneCutCheck() { return false; },
    _pickRifeOutTexs(n) { return [{ id: 'out0' }].slice(0, n); },
    _rifeFollowWaiting() { return false; },
    _rifeFpsCapGate() { return false; },
    _rifeUpdateTarget() { return { src: 30, out: 60, mEff: 2, period: 1000 / 60 }; },
  });

  // 模拟健康窗口命中降档：tier0 → tier1
  proto._stepRifeTier.call(stub, 30, 33.3, 20, '测试降档');
  assert.equal(stub._rifeTierIdx, 1, '降到 tier1');
  assert.equal(calls.prewarm.length, 0, '预 warm 已就绪：换档不再重复 prewarm');
  assert.equal(stub._rifeWarming, false, '换档不进入预热等待');
  assert.equal(stub._rifePrewarmTierIdx, -1, '换档清标记（为下下档预 warm 准备）');

  // 下一拍直接生成（不再走 30fps 源帧兜底的 warming 分支）
  proto._maybeGenerateRifeMid.call(stub);
  assert.equal(calls.generate, 1, '直接发起 generateMids');
  assert.equal(stub._rifeWarming, false, '未进入预热/无兜底空窗');
  assert.equal(stub._rifeWarmingAt, 0);
  assert.equal(calls.prewarm.length, 0, '生成路径不再 prewarm 新档');
  assert.equal(stub._rifeTexW, 1280);
  assert.equal(stub._rifeTexH, 720);
  assert.equal(stub._rifeBusy, true, '生成在途');

  delete R.ctx.HdrRife;
  R.ctx.performance.now = () => 0;
});

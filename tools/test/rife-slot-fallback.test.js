'use strict';
/**
 * 2.2.36（P0-B）：槽位模型 —— 源槽独立发布 + mid 占位（late fill）+ hold 兜底。
 *
 * 语义：
 *   - 拷贝完新源帧 B 后、发起 GPU 生成之前，本对槽位立即入队：
 *       source 条目 → { kind:'source', tex: currTex }（B 按时上屏，不等 mid）
 *       mid 条目    → { kind:'mid', tex:null, pairId, idx, phase } 占位
 *   - 生成完成按 pairId 回填仍在队列的占位（已被消费的不回填）
 *   - 呈现遇缺席（占位未回填 / 队列空）→ hold 上一已显示帧（A,A,B 二拍），
 *     不再画 prevTex（swap 后它就是 B = 提前显示未来帧）
 *   - 切镜 → 照常发源槽 B、mid 占位永不回填；结果过期（epoch 变）不 swap 不回填
 *
 * 运行：node --test tools/test/rife-slot-fallback.test.js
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
  const ctx = {
    console: { log: noop, info: noop, warn: noop, error: noop },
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
  return ctx.__R;
}

const flush = () => new Promise((r) => setImmediate(r));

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
    video: { videoWidth: 1920, videoHeight: 1080, paused: false },
    _rifeMidTex: null,
    _rifeMidTexs: [],
    _rifePrevTex: null,
    _rifeCurrTex: null,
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

// 生成入口的测试桩：只走「copy → 发布槽位 → 发起生成」主链，外部依赖全 stub
function makeGenStub(R, overrides) {
  return makeStub(R, Object.assign({
    _srcFps: 30,
    _mediaSamples: 3,
    _mediaDtMin: 1 / 30,
    _presentFps: 60,
    _rifeTexW: 1920,
    _rifeTexH: 1088,
    _rifePrevTex: { id: 'texA' },
    _rifeCurrTex: { id: 'texB' },
    _rifeHasPrev: true,
    _rifeActiveLogged: true,
    _rifeInputCpuTimes: [],
    _rifeOutPeriod: 1000 / 60,
    _rifeUpdateTarget() { return { src: 30, out: 60, mEff: 2, period: 1000 / 60 }; },
    _ensureRifeTextures() {},
    _copyVideoToRifeTex(tex) { this._copiedTex = tex; return this._copyOk !== false; },
    _rifeSceneCutCheck() { return !!this._cut; },
    _pickRifeOutTexs(n) { return (this._outPool || [{ id: 'out0' }]).slice(0, n); },
    _rifeFollowWaiting() { return false; },
    _rifeFpsCapGate() { return false; },
  }, overrides || {}));
}

function installGenMock(R) {
  const state = { calls: [], resolvers: [] };
  R.ctx.HdrRife = {
    generateMids(device, prevTex, currTex, w, h, phases, outTexs) {
      state.calls.push({ prevTex, currTex, phases, outTexs });
      return new Promise((resolve) => state.resolvers.push(resolve));
    },
  };
  return state;
}

test('2.2.36（P0-B）：源槽与 mid 占位在发起生成前已入队；完成后按 pairId 回填', async () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  const gen = installGenMock(R);
  const stub = makeGenStub(R);

  proto._maybeGenerateRifeMid.call(stub);

  assert.equal(gen.calls.length, 1, '已发起生成');
  assert.equal(gen.calls[0].prevTex.id, 'texA');
  assert.equal(gen.calls[0].currTex.id, 'texB');
  assert.equal(stub._rifeBusy, true, '生成在途');
  assert.equal(stub._rifeSlots.length, 2, '本对槽位已入队（先于生成完成）');
  assert.equal(stub._rifeSlots[0].kind, 'mid');
  assert.equal(stub._rifeSlots[0].tex, null, 'mid 先占位（tex 为空）');
  assert.equal(typeof stub._rifeSlots[0].pairId, 'number');
  assert.equal(stub._rifeSlots[1].kind, 'source');
  assert.equal(stub._rifeSlots[1].tex.id, 'texB', 'source 槽立即带 B 纹理（独立于 mid）');
  assert.equal(stub._rifeSlots[0].pairId, stub._rifeSlots[1].pairId, '同对槽位共享 pairId');
  assert.equal(stub._rifePairReady, false, 'mid 未回填前 pairReady=false');

  // 生成完成 → 迟到回填 + 采用后 swap
  gen.resolvers[0]({ mids: [{ id: 'mid1' }] });
  await flush();
  assert.equal(stub._rifeSlots[0].tex.id, 'mid1', '占位回填生成结果');
  assert.equal(stub._rifePrevTex.id, 'texB', '采用结果后 swap：prev=B');
  assert.equal(stub._rifeCurrTex.id, 'texA', 'A 回到下一帧拷贝槽');
  assert.equal(stub._rifePairReady, true);
  assert.equal(stub._rifeBusy, false, 'finally 释放 busy');
});

test('2.2.36（P0-B）：mid 迟到（占位已消费）→ hold 上一已显示帧 + miss；源槽 B 仍按时上屏', async () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  const gen = installGenMock(R);
  const stub = makeGenStub(R, { _rifeLastShownTex: { id: 'shownA' } });

  proto._maybeGenerateRifeMid.call(stub);

  // 第 1 拍（mid 槽）：占位未回填 → hold 上一已显示帧，不是 B
  proto._rifePresentTick.call(stub, 1000);
  assert.equal(stub.draws.length, 1);
  assert.equal(stub.draws[0].tex.id, 'shownA', 'mid 缺席 hold 上一已显示帧（不提前画 B）');
  assert.equal(stub._rifeMissMid, 1);
  assert.equal(stub._rifeMissSrc || 0, 0);
  const tr = stub._rifeDrawTrace[stub._rifeDrawTrace.length - 1];
  assert.deepEqual([tr.k, tr.f, tr.miss], [1, 0, 1], 'trace：mid 槽 hold + miss');

  // 第 2 拍（source 槽）：B 独立就绪，按时上屏
  proto._rifePresentTick.call(stub, 1017);
  assert.equal(stub.draws.length, 2);
  assert.equal(stub.draws[1].tex.id, 'texB', '源槽 B 不等 mid，按节奏上屏');
  assert.equal(stub._rifeLastShownTex.id, 'texB');

  // mid 生成晚到：占位已消费 → 不回填（miss 自然成立），但 swap 仍推进 prev
  gen.resolvers[0]({ mids: [{ id: 'midLate' }] });
  await flush();
  assert.equal(stub._rifeSlots[0].tex, null, '已消费的占位不回填');
  assert.equal(stub._rifeSlots[1].tex.id, 'texB', '源槽不受影响');
  assert.equal(stub._rifePrevTex.id, 'texB', '结果仍被采用（prev 推进正确）');
  assert.equal(stub._rifeCurrTex.id, 'texA');
  assert.equal(stub._rifeMidTex.id, 'midLate');
});

test('2.2.36（P0-B）：mid 及时回填 → 两槽依次命中，零 miss', async () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  const gen = installGenMock(R);
  const stub = makeGenStub(R, { _rifeLastShownTex: { id: 'shownA' } });

  proto._maybeGenerateRifeMid.call(stub);
  gen.resolvers[0]({ mids: [{ id: 'mid1' }] });
  await flush();

  proto._rifePresentTick.call(stub, 1000);
  proto._rifePresentTick.call(stub, 1017);
  assert.equal(stub.draws[0].tex.id, 'mid1', 'mid 槽画真 mid');
  assert.equal(stub.draws[1].tex.id, 'texB');
  assert.equal(stub._rifeMissMid || 0, 0, '无缺席');
  const trs = Array.from(stub._rifeDrawTrace, (e) => [e.k, e.f, e.miss]);
  assert.deepEqual(trs, [[1, 1, 0], [0, 1, 0]]);
});

test('2.2.36（P0-B）：切镜 → 照常发源槽 B、mid 占位永不回填（hold A → B）', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  const gen = installGenMock(R);
  const stub = makeGenStub(R, { _cut: true, _rifeLastShownTex: { id: 'shownA' } });

  proto._maybeGenerateRifeMid.call(stub);

  assert.equal(gen.calls.length, 0, '切镜不发起生成');
  assert.equal(stub._rifeSlots.length, 2);
  assert.equal(stub._rifeSlots[0].kind, 'mid');
  assert.equal(stub._rifeSlots[0].tex, null, 'mid 占位永无回填');
  assert.equal(stub._rifeSlots[0].cut, true, '切镜占位标 cut（有意 hold，不是容量缺席）');
  assert.equal(stub._rifeSlots[1].kind, 'source');
  assert.equal(stub._rifeSlots[1].tex.id, 'texB', '切镜仍发源槽 B');
  assert.equal(stub._rifePrevTex.id, 'texB', 'B 成为新场景 prev');
  assert.equal(stub._rifeCurrTex.id, 'texA');
  assert.equal(stub._rifeCutCount, 1);

  proto._rifePresentTick.call(stub, 1000);
  proto._rifePresentTick.call(stub, 1017);
  assert.equal(stub.draws[0].tex.id, 'shownA', '切镜 mid 槽 hold 上一帧（不跨切镜插值）');
  assert.equal(stub.draws[1].tex.id, 'texB', '下一槽播新场景首帧');
  assert.equal(stub._rifeMissMid || 0, 0, '切镜 hold 不计容量缺席（不触发降档/starved）');
  assert.equal(stub._rifeMissCut, 1, '单独计入切镜 hold 诊断');
  const tr = stub._rifeDrawTrace[0];
  assert.deepEqual([tr.k, tr.f, tr.miss, tr.cut], [1, 0, 0, 1], 'trace：切镜 hold 标 cut、miss=0');
});

test('2.2.36（P0-B）：过期结果（epoch 变）不回填、不 swap', async () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  const gen = installGenMock(R);
  const stub = makeGenStub(R);

  proto._maybeGenerateRifeMid.call(stub);
  stub._rifeEpoch = (stub._rifeEpoch || 0) + 1;   // 关闭/重置作废在途生成
  gen.resolvers[0]({ mids: [{ id: 'midStale' }] });
  await flush();

  assert.equal(stub._rifeSlots[0].tex, null, '过期结果不回填');
  assert.equal(stub._rifePrevTex.id, 'texA', '过期结果不 swap（prev 不被未上屏结果推进）');
  assert.equal(stub._rifeCurrTex.id, 'texB');
  assert.equal(stub._rifeMidTex, null, '过期 mid 不落到 _rifeMidTex');
});

test('2.2.36（P0-B）：首帧只建 prev 不发槽；拷贝失败不发槽', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  const gen = installGenMock(R);
  const first = makeGenStub(R, { _rifeHasPrev: false, _rifePrevTex: null });
  proto._maybeGenerateRifeMid.call(first);
  assert.equal(first._rifeSlots.length, 0, '首帧不发布槽位');
  assert.equal(first._rifePrevTex.id, 'texB', '首帧 curr 成为 prev');
  assert.equal(gen.calls.length, 0, '首帧不生成');

  const bad = makeGenStub(R, { _copyOk: false });
  proto._maybeGenerateRifeMid.call(bad);
  assert.equal(bad._rifeSlots.length, 0, '拷贝失败不发布槽位');
  assert.equal(gen.calls.length, 0);
});

test('2.2.36（P0-B）：carry 保留未消费占位与槽位（含未回填），上限 12 条', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  const stub = makeGenStub(R, { _rifePairSeq: 1 });   // 上一对已用 pairId=1
  stub._rifeSlots = [
    { kind: 'mid', tex: { id: 'oldM' }, pairId: 1 },
    { kind: 'mid', tex: null, pairId: 1, idx: 0, phase: 0.5 },   // 未消费占位
    { kind: 'source', tex: { id: 'oldB' }, pairId: 1 },
  ];
  stub._rifeSlotIdx = 1;   // 第一条已消费
  const plan = {
    entries: [{ type: 'mid', idx: 0, phase: 0.5 }, { type: 'source' }],
    phases: [0.5],
    carry: 0.5,
  };
  const pid = proto._publishRifePairSlots.call(stub, plan, { id: 'newB' });
  assert.equal(pid, 2, '新对 pairId 递增');
  assert.equal(stub._rifeSlots.length, 4, '未消费占位/槽保留在前 + 新对 2 槽');
  assert.equal(stub._rifeSlots[0].tex, null, '未回填占位随 carry 保留');
  assert.equal(stub._rifeSlots[1].tex.id, 'oldB');
  assert.equal(stub._rifeSlots[2].pairId, 2, '新对 pairId 递增');
  assert.equal(stub._rifeSlots[2].tex, null, '新对 mid 占位');
  assert.equal(stub._rifeSlots[3].tex.id, 'newB', '新对 source 带新 B');
  assert.equal(stub._rifePairTexB.id, 'newB');
  assert.equal(stub._rifeOutCarry, 0.5);

  // 积压保护：旧队列 > 上限时仅保留尾部，总长 ≤ 12
  stub._rifeSlots = Array.from({ length: 20 }, (_, i) => ({ kind: 'source', tex: { id: 's' + i }, pairId: 1 }));
  stub._rifeSlotIdx = 0;
  proto._publishRifePairSlots.call(stub, plan, { id: 'newC' });
  assert.equal(stub._rifeSlots.length, 12, '队列总长封顶 _RIFE_SLOT_QUEUE_MAX');
  assert.equal(stub._rifeSlots[10].kind, 'mid');
  assert.equal(stub._rifeSlots[10].tex, null, '新对 mid 占位在尾部倒数第 2 位');
  assert.equal(stub._rifeSlots[11].tex.id, 'newC', '新对 source 槽位于尾部');
});

test('2.2.36（P0-B）：_fillRifePairMids 只填本对未消费占位，不碰已消费/别的对', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  const stub = makeGenStub(R);
  stub._rifeSlots = [
    { kind: 'mid', tex: null, pairId: 1, idx: 0 },
    { kind: 'mid', tex: null, pairId: 1, idx: 1 },
    { kind: 'source', tex: { id: 'B' }, pairId: 1 },
    { kind: 'mid', tex: null, pairId: 2, idx: 0 },
  ];
  stub._rifeSlotIdx = 1;   // 第一条已消费
  const n = proto._fillRifePairMids.call(stub, 1, [{ id: 'M0' }, { id: 'M1' }]);
  assert.equal(n, 1, '只回填 1 个未消费占位');
  assert.equal(stub._rifeSlots[0].tex, null, '已消费占位不回填');
  assert.equal(stub._rifeSlots[1].tex.id, 'M1', '相位 idx=1 填 mids[1]');
  assert.equal(stub._rifeSlots[2].tex.id, 'B', 'source 槽不动');
  assert.equal(stub._rifeSlots[3].tex, null, '别的 pair 不被污染');
  assert.equal(stub._rifePairReady, true);
});

test('2.2.36（P0-B）源码锚点：发布/回填/hold 路径', () => {
  assert.ok(videoSrc.includes('_publishRifePairSlots(plan, currTex)'), '生成前发布槽位');
  assert.ok(videoSrc.includes('this._fillRifePairMids(pairId, mids);'), '完成后按 pairId 回填');
  assert.ok(videoSrc.includes('const t = mids[d.idx];'), '按相位 idx 取纹理');
  assert.ok(videoSrc.includes('d.pairId !== pairId || d.tex'), '只填本对未回填占位');
  assert.ok(videoSrc.includes('tex: this._rifeLastShownTex || null'), '缺席 hold 上一已显示帧');
  assert.ok(!videoSrc.includes('const fb = (this._rifeHasPrev && this._rifePrevTex) ? this._rifePrevTex : null;'),
    '旧 prevTex 兜底已删除');
  // 测试钩子：dataset.rifeGenDelay 人为延迟生成结果（默认关闭，零值时不影响）
  assert.ok(/dataset\?\.rifeGenDelay/.test(videoSrc), 'rifeGenDelay 测试钩子（验证迟到 hold）');
  // 切镜分支也发布槽位（在 swap 之前）
  const cutAt = videoSrc.indexOf('if (this._rifeSceneCutCheck()) {');
  const cutSeg = videoSrc.slice(cutAt, cutAt + 900);
  assert.ok(cutSeg.includes('this._publishRifePairSlots(plan, this._rifeCurrTex, { cut: true });'), '切镜发源槽且标 cut');
  assert.ok(cutSeg.indexOf('_publishRifePairSlots') < cutSeg.indexOf('_swapRifeTextures'),
    '切镜先发槽（引用 B）再 swap');
});

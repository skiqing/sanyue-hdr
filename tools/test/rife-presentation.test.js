'use strict';
/**
 * 2.2.8：倍率插帧 + 输出帧率上限的呈现调度回归。
 *
 * 语义：有效输出 outFps = min(源帧率 × rifeMultiplier, rifeMaxFps)，
 *   mEff = outFps / 源帧率（被上限钳制后可为小数）。每对源帧按相位余数规划
 *   输出槽位：相位 ∈ (0,1) 各生成一张 mid，落在 1 的边界是源帧 B。
 *   呈现循环按输出周期抽槽，未到槽位的 rAF 拍不提交。
 *
 * 运行：node --test tools/test/*.test.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const test = require('node:test');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const videoSrc = read('src/content/video.js');
const rifeSrc = read('src/content/rife.js');
const rifeRtSrc = read('src/content/rife-rt.js');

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
    video: { paused: false },
    _rifeMidTex: null,
    _rifeMidTexs: [],
    _rifePrevTex: null,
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

test('2.2.8 行为：源帧 tick 刷新目标、重置待呈现状态并拉起 rAF 呈现循环', () => {
  const R = loadRuntime();
  const stub = makeStub(R, { _mediaDtMin: 1 / 30 });
  stub._rifeMidPending = true;
  stub._rifeMidShown = true;
  R.VideoRenderer.prototype._rifeOnSourceTick.call(stub, 1000);
  assert.equal(stub._rifeSrcTickAt, 1000);
  assert.equal(stub._rifeSrcTickSeq, 1, '每个源帧推进序号（在途结果以它判过期）');
  assert.equal(stub._rifeMidPending, false, '上一轮 mid 不得在本轮源帧画面上出现');
  assert.equal(stub._rifeMidShown, false);
  assert.equal(stub.ensured, 1, '源帧 tick 必须确保 rAF 呈现循环在跑');
  assert.equal(stub._rifeOutFps, 60, '30fps × 2× = 60fps');
  assert.ok(Math.abs(stub._rifeOutPeriod - 1000 / 60) < 1e-6);
  assert.equal(stub._rifeNextSlotAt, 1000, '首个输出槽锚定源帧 tick 时刻');
});

test('2.2.8 行为：正常源帧间隔保留 prev；>250ms 的暂停/seek 间隙整对作废', () => {
  const R = loadRuntime();
  const tick = R.VideoRenderer.prototype._rifeOnSourceTick;
  const stub = makeStub(R, {
    _rifePrevTex: { id: 'prev' }, _rifeMidTex: { id: 'mid' }, _rifeHasPrev: true,
    _rifeSlots: [{ kind: 'source', tex: { id: 's' } }],
  });
  tick.call(stub, 1000);
  tick.call(stub, 1033);
  assert.equal(stub._rifeHasPrev, true, '正常源帧间隔不重置 prev');
  assert.notEqual(stub._rifeMidTex, null, '正常源帧间隔不清 mid');

  tick.call(stub, 1400); // gap 367ms
  assert.equal(stub._rifeHasPrev, false, '跨暂停的旧 prev 不能用作插值')
  assert.equal(stub._rifeMidTex, null);
  assert.equal(stub._rifeMidPending, false);
  assert.equal(stub._rifeMidShown, false);
  assert.equal(stub._rifeSlots.length, 0, '旧槽位队列整对作废');
  assert.equal(stub._rifeOutCarry, 0);
  assert.equal(stub._rifeNextSlotAt, 1400, '恢复后首槽重新锚定当前源帧 tick');
  assert.equal(stub._rifeEpoch, 1, '在途生成作废');
});

test('2.2.8 目标：有效输出 = min(源×倍率, 最高帧率)，上限钳制后有效倍率可为小数', () => {
  const R = loadRuntime();
  const upd = R.VideoRenderer.prototype._rifeUpdateTarget;
  const cases = [
    // [秒/帧, mul, limit, out, effMul]
    [1 / 30, 2, 60, 60, 2],
    [1 / 24, 2, 60, 48, 2],
    [1 / 24, 3, 60, 60, 2.5],
    [1 / 24, 4, 60, 60, 2.5],
    [1 / 30, 3, 60, 60, 2],
    [1 / 30, 4, 60, 60, 2],
    [1 / 30, 2, 40, 40, 40 / 30],
    [1 / 30, 2, 120, 60, 2],
    [1 / 60, 2, 120, 120, 2],
    [1 / 24, 2, 30, 30, 1.25],
  ];
  for (const [dt, mul, limit, out, eff] of cases) {
    const stub = makeStub(R, { _mediaDtMin: dt, settings: { frameInterpolation: 2, rifeMultiplier: mul, rifeMaxFps: limit } });
    const t = upd.call(stub);
    assert.ok(t, `src=${Math.round(1 / dt)} mul=${mul} limit=${limit} 应有目标`);
    assert.ok(Math.abs(stub._rifeOutFps - out) < 1e-6, `outFps ${out}`);
    assert.ok(Math.abs(stub._rifeEffMul - eff) < 1e-6, `effMul ${eff}`);
    assert.ok(Math.abs(stub._rifeOutPeriod - 1000 / out) < 1e-6);
  }
  // 源帧率达到上限（60fps 源 + 上限 60）→ 无目标（由 _rifeFpsCapGate 关闭）
  const cappedSrc = makeStub(R, { _mediaDtMin: 1 / 60, settings: { frameInterpolation: 2, rifeMultiplier: 2, rifeMaxFps: 60 } });
  assert.equal(upd.call(cappedSrc), null);
  assert.equal(cappedSrc._rifeOutFps, 0);
  // 上限无效/缺失 → 只用倍率
  const noLimit = makeStub(R, { _mediaDtMin: 1 / 30, settings: { frameInterpolation: 2, rifeMultiplier: 3 } });
  assert.equal(upd.call(noLimit).out, 90);
  // 非法倍率回落 2×
  const badMul = makeStub(R, { _mediaDtMin: 1 / 30, settings: { frameInterpolation: 2, rifeMultiplier: 'x', rifeMaxFps: 120 } });
  assert.equal(upd.call(badMul).out, 60);
  // mEff 变化时清空相位余数与旧槽位
  const chg = makeStub(R, { _mediaDtMin: 1 / 30, _rifeEffMul: 3, _rifeOutCarry: 0.4, _rifeSlots: [{ kind: 'source' }], _rifeSlotIdx: 1 });
  upd.call(chg);
  assert.equal(chg._rifeOutCarry, 0, '有效倍率变化后相位重排');
  assert.equal(chg._rifeSlots.length, 0);
  assert.equal(chg._rifeSlotIdx, 0);
});

test('2.2.8 相位规划：整数倍率等分；小数倍率按余数交替并保持平均帧数', () => {
  const R = loadRuntime();
  const plan = R.VideoRenderer.prototype._planRifePair;

  // 2×：每对 [mid 0.5, source]
  const s2 = makeStub(R);
  const p2a = plan.call(s2, 2);
  assert.deepEqual([...p2a.entries.map((e) => e.type)], ['mid', 'source']);
  assert.deepEqual([...p2a.phases], [0.5]);
  s2._rifeOutCarry = p2a.carry;
  const p2b = plan.call(s2, 2);
  assert.deepEqual([...p2b.phases], [0.5], '2× 每对相位稳定不变');

  // 3×：每对 [mid 1/3, mid 2/3, source]
  const s3 = makeStub(R);
  const p3 = plan.call(s3, 3);
  assert.deepEqual([...p3.entries.map((e) => e.type)], ['mid', 'mid', 'source']);
  assert.ok(Math.abs(p3.phases[0] - 1 / 3) < 1e-9 && Math.abs(p3.phases[1] - 2 / 3) < 1e-9);

  // 4×：每对 3 张 mid + source
  const s4 = makeStub(R);
  const p4 = plan.call(s4, 4);
  assert.deepEqual([...p4.phases.map((v) => Math.round(v * 100) / 100)], [0.25, 0.5, 0.75]);
  assert.equal(p4.entries.length, 4);
  assert.equal(p4.entries[3].type, 'source');

  // 2.5×（24×3 被上限 60 钳制）：交替 2 槽 / 3 槽，2 对共 5 槽
  const s25 = makeStub(R);
  const seq = [];
  for (let i = 0; i < 4; i++) {
    const p = plan.call(s25, 2.5);
    seq.push([...p.entries.map((e) => (e.type === 'source' ? 'S' : Math.round(e.phase * 10) / 10))]);
    s25._rifeOutCarry = p.carry;
  }
  assert.deepEqual(seq[0], [0.4, 0.8]);
  assert.deepEqual(seq[1], [0.2, 0.6, 'S']);
  assert.deepEqual(seq[2], [0.4, 0.8], '2 对（5 槽）后回到同一相位');
  assert.deepEqual(seq[3], [0.2, 0.6, 'S']);

  // 1.333×（30×2 被上限 40 钳制）：4 槽 / 3 对
  const s13 = makeStub(R);
  const seq13 = [];
  for (let i = 0; i < 3; i++) {
    const p = plan.call(s13, 40 / 30);
    seq13.push([...p.entries.map((e) => (e.type === 'source' ? 'S' : Math.round(e.phase * 100) / 100))]);
    s13._rifeOutCarry = p.carry;
  }
  assert.deepEqual(seq13[0], [0.75]);
  assert.deepEqual(seq13[1], [0.5]);
  assert.deepEqual(seq13[2], [0.25, 'S'], '3 对共 4 槽 => 平均 4/3 输出');
});

test('2.2.8 行为：按输出周期抽槽——未到槽位不提交，描述符消费完回退延迟源帧', () => {
  const R = loadRuntime();
  const present = R.VideoRenderer.prototype._rifePresentTick;
  const mid = { id: 'mid0' };
  const srcB = { id: 'srcB' };
  const prev = { id: 'prev' };
  const stub = makeStub(R, {
    _rifeOutPeriod: 1000 / 60,
    _rifePrevTex: prev,
    _rifeHasPrev: true,
    _rifeSlots: [{ kind: 'mid', tex: mid }, { kind: 'source', tex: srcB }],
    _rifeSlotIdx: 0,
  });

  present.call(stub, 100);
  assert.equal(stub.draws.length, 1);
  assert.equal(stub.draws[0].kind, 'mid');
  assert.equal(stub.draws[0].tex, mid);
  assert.ok(Math.abs(stub._rifeNextSlotAt - (100 + 1000 / 60)) < 1e-6);

  present.call(stub, 105); // 未到下一个槽位（+16.67ms）→ 不提交
  assert.equal(stub.draws.length, 1, '未到输出槽位的 rAF 拍必须跳过提交');

  present.call(stub, 118);
  assert.equal(stub.draws.length, 2);
  assert.equal(stub.draws[1].kind, 'source');
  assert.equal(stub.draws[1].tex, srcB);

  present.call(stub, 135); // 描述符已消费完 → 2.2.36（P0-B）hold 上一已显示帧（不再画 prevTex）
  assert.equal(stub.draws.length, 3);
  assert.equal(stub.draws[2].kind, 'source');
  assert.equal(stub.draws[2].tex, srcB, '队列空 hold 上一已显示帧（srcB），不是 prevTex（可能是未来帧）');

  // 落后超过 1.5 个周期：对齐当前槽，计 lateSlots，不补画
  const late = makeStub(R, {
    _rifeOutPeriod: 10, _rifeNextSlotAt: 100, _rifePrevTex: prev, _rifeHasPrev: true,
  });
  present.call(late, 200);
  assert.equal(late.draws.length, 1);
  assert.equal(late._rifeLateSlots, 1);
  assert.ok(late._rifeNextSlotAt > 200 && late._rifeNextSlotAt <= 211);
});

test('2.2.8→2.2.32 行为：暂停时低频定格重绘，未启用/上限关闭时呈现拍不画', () => {
  const R = loadRuntime();
  const present = R.VideoRenderer.prototype._rifePresentTick;
  const paused = makeStub(R, { video: { paused: true }, _rifeMidTex: { id: 'mid' }, _rifeOutPeriod: 16 });
  present.call(paused, 100);
  assert.equal(paused.draws.length, 1, '2.2.32：暂停首拍画定格 mid（阻止 WebGPU 交换链黑屏）');
  assert.equal(paused.draws[0].kind, 'mid');
  present.call(paused, 150);
  assert.equal(paused.draws.length, 1, '暂停定格帧 200ms 节流');

  const blend = makeStub(R, { settings: { frameInterpolation: 1 }, _rifeMidTex: { id: 'mid' }, _rifeOutPeriod: 16 });
  present.call(blend, 100);
  assert.equal(blend.draws.length, 0, '非 RIFE 模式不跑呈现循环');

  const capped = makeStub(R, { _rifeFpsCapped: true, _rifeMidTex: { id: 'mid' }, _rifeOutPeriod: 16 });
  present.call(capped, 100);
  assert.equal(capped.draws.length, 0, '帧率上限关闭后不跑呈现循环');
});

test('2.2.8 行为：绘制纹理选择——槽位指定纹理 / 延迟源帧 / 无 prev 回退实时帧', () => {
  const R = loadRuntime();
  const pick = R.VideoRenderer.prototype._rifeFrameTexForDraw;
  const mid = { id: 'mid' };
  const mid2 = { id: 'mid2' };
  const prev = { id: 'prev' };
  const stub = makeStub(R, { _rifeMidTex: mid, _rifePrevTex: prev, _rifeHasPrev: true });

  stub._rifeDrawKind = 'mid';
  assert.equal(pick.call(stub), mid, '无 drawTex 时退回 legacy _rifeMidTex');
  stub._rifeDrawTex = mid2;
  assert.equal(pick.call(stub), mid2, '槽位指定的多相位 mid 优先');
  stub._rifeDrawKind = 'source';
  stub._rifeDrawTex = null;
  assert.equal(pick.call(stub), prev, 'source 拍画延迟一帧的源帧');
  stub._rifeDrawTex = { id: 'srcB' };
  assert.equal(pick.call(stub).id, 'srcB', '槽位指定源帧 B 优先于 prev');
  stub._rifeDrawTex = null;
  stub._rifeHasPrev = false;
  assert.equal(pick.call(stub), null, '首帧/生成失败后没有 prev，回退实时取帧');
  stub._rifeHasPrev = true;
  stub._rifeDrawKind = '';
  assert.equal(pick.call(stub), mid, '非 tick 重绘（设置变更等）沿用旧口径');
  stub.video = { paused: true };
  assert.equal(pick.call(stub), mid, '2.2.32：暂停重绘冻结在最后 mid（暂停瞬间画面），不走实时路径画黑帧');
  stub._rifeMidTex = null;
  assert.equal(pick.call(stub), prev, '2.2.32：无 mid 时退回 prev 源帧定格，仍不走实时路径');
  stub.video = { paused: false };
  stub._rifeDegraded = true;
  assert.equal(pick.call(stub), null, '降级后不再绑定 RIFE 纹理');
});

test('2.2.8 行为：rAF 呈现循环逐拍续订、暂停即停、可显式取消（P0-B：暂停改定时器看护）', () => {
  const R = loadRuntime();
  const ctx = R.ctx;
  const queue = [];
  let seq = 0;
  const cancelled = [];
  ctx.requestAnimationFrame = (fn) => { queue.push(fn); return ++seq; };
  ctx.cancelAnimationFrame = (id) => { cancelled.push(id); };

  const stub = makeStub(R, { _rifePrevTex: { id: 'prev' }, _rifeHasPrev: true, _rifeOutPeriod: 0 });
  const ens = R.VideoRenderer.prototype._ensureRifePresenter;
  const stop = R.VideoRenderer.prototype._stopRifePresenter;
  ens.call(stub);
  assert.equal(queue.length, 1);
  assert.equal(stub._rifeRafId, 1);
  ens.call(stub);
  assert.equal(queue.length, 1, '已在跑时不重复起循环');
  assert.equal(stub.ensured, undefined, '桩把 _ensureRifePresenter 覆盖了');

  const step = queue.shift();
  stub._rifeRafId = 0;
  step(100);
  assert.equal(stub.draws.length, 1);
  assert.equal(queue.length, 1, '活跃且未暂停：续订下一拍');
  assert.equal(stub._rifeRafId, 2);

  // 2.2.32 + P0-B 暂停：rAF 链停在这里不续订（定格改由 200ms 定时器看护）；
  //   在途那一拍仍画一次定格帧（不黑屏）。
  stub.video = { paused: true };
  const step2 = queue.shift();
  stub._rifeRafId = 0;
  step2(116);
  assert.equal(stub.draws.length, 2, '暂停拍画定格帧（首拍立即画）');
  assert.equal(queue.length, 0, 'P0-B：暂停后不得再续订 rAF（停 60Hz 空转）');
  assert.equal(stub._rifeRafId, 0, '暂停拍不排下一拍');

  // 恢复：rAF 链已停，由下一源帧 tick（或 _onPlay）重新拉起
  stub.video = { paused: false };
  ens.call(stub);
  assert.equal(queue.length, 1, '恢复后由源帧 tick 重新起链');
  const step3 = queue.shift();
  stub._rifeRafId = 0;
  step3(200);
  assert.equal(stub.draws.length, 3, '恢复后正常画源帧');
  assert.equal(queue.length, 1, '恢复后恢复逐拍续订');

  // 显式停止：取消在途 rAF
  stub._rifeRafId = 7;
  stop.call(stub);
  assert.deepEqual(cancelled, [7]);
  assert.equal(stub._rifeRafId, 0);
});

test('2.2.8 行为：重置呈现状态清空调度字段并停止 rAF、作废旧结果序号', () => {
  const R = loadRuntime();
  const stub = makeStub(R, {
    _rifeDrawKind: 'mid', _rifeDrawTex: { id: 'm' }, _rifeTexActive: true,
    _rifeMidPending: true, _rifeMidShown: true, _rifeSrcTickAt: 1234, _rifeSrcTickSeq: 5,
    _rifeSrcBindGroup: {}, _rifeSrcBindGroupTex: {},
    _rifeSrcBindGroupW: 640, _rifeSrcBindGroupH: 360,
    _rifeSlots: [{ kind: 'source' }], _rifeSlotIdx: 1, _rifePairReady: true,
    _rifePairTexB: {}, _rifeMidTexs: [{}], _rifeOutCarry: 0.3, _rifeNextSlotAt: 777,
    _rifeSnapLastAt: 99, _rifeGenPending: true,
    _rifeOutFps: 60, _rifeOutPeriod: 16.7, _rifeEffMul: 2, _rifeBgCache: [{}],
    _rifeWarming: true,
  });
  let stopped = 0;
  stub._stopRifePresenter = () => { stopped++; };
  R.VideoRenderer.prototype._resetRifePresentationState.call(stub);
  assert.equal(stub._rifeDrawKind, '');
  assert.equal(stub._rifeDrawTex, null);
  assert.equal(stub._rifeTexActive, false);
  assert.equal(stub._rifeMidPending, false);
  assert.equal(stub._rifeMidShown, false);
  assert.equal(stub._rifeSrcTickAt, 0);
  assert.equal(stub._rifeSrcTickSeq, 6, '序号递增使在途生成结果作废');
  assert.equal(stub._rifeSrcBindGroup, null, '绑定组缓存一并作废');
  assert.equal(stub._rifeSrcBindGroupW, 0);
  assert.equal(stub._rifeSlots.length, 0);
  assert.equal(stub._rifeSlotIdx, 0);
  assert.equal(stub._rifePairReady, false);
  assert.equal(stub._rifePairTexB, null);
  assert.equal(stub._rifeMidTexs.length, 0);
  assert.equal(stub._rifeOutCarry, 0);
  assert.equal(stub._rifeNextSlotAt, 0);
  assert.equal(stub._rifeSnapLastAt, 0, '2.2.17：整数拍上次呈现时刻一并清零');
  assert.equal(stub._rifeGenPending, false, '2.2.17：延后生成请求一并作废');
  assert.equal(stub._rifeOutPeriod, 0);
  assert.equal(stub._rifeEffMul, 1);
  assert.equal(stub._rifeBgCache.length, 0);
  assert.equal(stub._rifeWarming, false, '2.2.23：预热标记一并清除');
  assert.equal(stopped, 1, '必须取消 rAF 循环');
});

test('2.2.23 行为：预热期呈现态关闭，绘制回退实时源帧；就绪后恢复', () => {
  const R = loadRuntime();
  const active = R.VideoRenderer.prototype._rifePresentActive;
  const pick = R.VideoRenderer.prototype._rifeFrameTexForDraw;
  const mid = { id: 'mid' };
  const prev = { id: 'prev' };
  const stub = makeStub(R, { _rifeMidTex: mid, _rifePrevTex: prev, _rifeHasPrev: true, _rifeDrawKind: 'mid' });
  assert.equal(active.call(stub), true, '未预热时呈现可用');
  assert.equal(pick.call(stub), mid);
  stub._rifeWarming = true;
  assert.equal(active.call(stub), false, '预热期（首次调优/建管在后台）不得走 RIFE 纹理路径');
  assert.equal(pick.call(stub), null, '预热期绘制须回退实时源帧，避免冻在旧 prev');
  stub._rifeWarming = false;
  assert.equal(active.call(stub), true, '预热就绪后恢复呈现');
  assert.equal(pick.call(stub), mid);
});

test('2.2.8 源码锚点：rVFC 取帧+生成，呈现走按输出周期抽槽的 _rifePresentTick', () => {
  // rVFC 回调：源帧 tick + 触发 mid 生成（非 RIFE 才直接 _drawOnce）
  const rvfcAt = videoSrc.indexOf('_renderWithVideoFrameCallback() {');
  assert.ok(rvfcAt >= 0);
  const rvfcEnd = videoSrc.indexOf('\n  _stopVideoFrameCallback', rvfcAt);
  const rvfcBody = videoSrc.slice(rvfcAt, rvfcEnd > 0 ? rvfcEnd : rvfcAt + 4000);
  assert.ok(rvfcBody.includes('this._rifeOnSourceTick('), 'rVFC 必须调用源帧 tick');
  assert.ok(rvfcBody.includes('this._maybeGenerateRifeMid()'), 'rVFC 必须触发 mid 生成');
  const oldPathAt = rvfcBody.indexOf('this._maybeGenerateRifeMid()');
  assert.ok(rvfcBody.indexOf('this._drawOnce(true)') > oldPathAt,
    'rVFC 的 _drawOnce 只应存在于非 RIFE 呈现的旧路径分支');

  // rAF 回退回调也触发 mid 生成
  const rafAt = videoSrc.indexOf('_renderWithAnimationFrame() {');
  assert.ok(rafAt >= 0);
  const rafBody = videoSrc.slice(rafAt, videoSrc.indexOf('\n  }', rafAt) + 3);
  assert.ok(rafBody.includes('this._maybeGenerateRifeMid()'), 'rAF 回退路径也必须生成 mid');

  // _renderFrame：统一 copy 布局绑定组（按纹理），uniform 在绑定确定后更新
  const frameAt = videoSrc.indexOf('const rifeTex = this._rifeFrameTexForDraw();');
  assert.ok(frameAt >= 0);
  const frameHead = videoSrc.slice(frameAt, frameAt + 1800);
  assert.ok(frameHead.indexOf('this._updateUniformBuffer()') > frameHead.indexOf('this._rifeTexActive = true'),
    'UV 修正依赖 _rifeTexActive，uniform 必须在绑定确定后更新');
  assert.ok(frameHead.includes('this._createRifeSrcBindGroup(rifeTex)'),
    '源帧与多相位 mid 复用同一 copy 布局绑定组（按纹理缓存）');
  assert.ok(/const rifeActive = this\.settings\?\.frameInterpolation >= 2 && this\._rifeTexActive && !this\._rifeDegraded;/.test(videoSrc),
    'copy 管线选择必须看本帧实际绑定的纹理 _rifeTexActive');

  // 呈现抽槽：输出周期 + 下一槽位时刻
  const presentAt = videoSrc.indexOf('  _rifePresentTick(ts) {');
  assert.ok(presentAt > 0);
  const presentBody = videoSrc.slice(presentAt, videoSrc.indexOf('\n  _rifeDrawSlot(', presentAt));
  assert.ok(presentBody.includes('const period = this._rifeOutPeriod;'), '按输出周期抽槽');
  assert.ok(presentBody.includes('const snap = snapOn && presentPeriod > 0'), '2.2.17：同频整数拍推进');
  assert.ok(presentBody.includes('const tol = snapOn ? Math.max(0.5, period * 0.12) : 0.5;'),
    '2.2.17 / 2026-12-23：异频提前容差 0.12 周期（防窄带输出被提前消费欠产）');
  assert.ok(presentBody.includes('this._rifeNextSlotAt += period;'), '异频仍按输出周期格点推进');

  // 生成：多相位 generating + epoch/seq 过期丢弃 + 槽位发布
  assert.ok(videoSrc.includes('const rifeEpoch = this._rifeEpoch || 0;'));
  assert.ok(/if \(\(this\._rifeEpoch \|\| 0\) !== rifeEpoch\) return;/.test(videoSrc));
  assert.ok(videoSrc.includes('this._planRifePair(target.mEff)'), '按有效倍率规划相位');
  assert.ok(videoSrc.includes('globalThis.HdrRife.generateMids('), '多相位生成走 generateMids');
  assert.ok(videoSrc.includes('generateMid(this.device, prevTex, currTex, this._rifeTexW, this._rifeTexH, outTexs[0] || null)'),
    '无 generateMids 时保留单相位 generateMid 回退（用本批借出的 outTexs[0]）');
  assert.ok(videoSrc.includes('const pairId = this._publishRifePairSlots(plan, currTex);'),
    '2.2.36（P0-B）：生成前先发布本对槽位（source 带 B / mid 占位）');
  assert.ok(videoSrc.includes('this._fillRifePairMids(pairId, mids);'),
    '2.2.36（P0-B）：生成完成按 pairId 迟到回填 mid 占位');
  assert.ok(!videoSrc.includes('const fb = (this._rifeHasPrev && this._rifePrevTex) ? this._rifePrevTex : null;'),
    '2.2.36（P0-B）：删除 prevTex 旧兜底（缺席 hold 上一已显示帧）');

  // 关闭 RIFE / 停止渲染时都要停呈现循环并清槽位
  assert.ok(/_closeRifeForFpsCap\(\) \{[\s\S]*?this\._stopRifePresenter\(\);/.test(videoSrc), '帧率上限关闭时停 rAF');
  assert.ok(/stopRendering\(\) \{[\s\S]{0,1400}_stopRifePresenter\(\)/.test(videoSrc), 'stopRendering 时停 rAF');

  // rife.js / rife-rt.js：多相位生成接口
  assert.ok(rifeSrc.includes('async function generateMids(device, prevTex, currTex, w, h, ts, outTexs)'));
  assert.ok(rifeSrc.includes('runPairMultiTimed(prevTex, currTex, ts, outTexs)'));
  assert.ok(rifeSrc.includes('generateMids, destroy'));
  assert.ok(rifeRtSrc.includes('function runPairMultiTimed(a, b, ts, outTexs)'));
  assert.ok(rifeRtSrc.includes('runPairMulti, runPairMultiTimed'));
});

test('2.2.9 行为：输出高于实测呈现帧率时钳到呈现帧率（60Hz 屏 → 60fps），只规划能上屏的相位', () => {
  const R = loadRuntime();
  const upd = R.VideoRenderer.prototype._rifeUpdateTarget;
  const plan = R.VideoRenderer.prototype._planRifePair;

  // 30fps × 4× 上限 120，60Hz 屏：120 > 60 → 钳到 60 → mEff=2 → 只 1 相位
  const s4 = makeStub(R, {
    _mediaDtMin: 1 / 30, _presentFps: 60,
    settings: { frameInterpolation: 2, rifeMultiplier: 4, rifeMaxFps: 120 },
  });
  const t4 = upd.call(s4);
  assert.ok(t4);
  assert.equal(t4.out, 60);
  assert.equal(t4.mEff, 2);
  assert.equal(s4._rifeOutFps, 60);
  assert.equal(s4._rifeEffMul, 2);
  assert.equal(s4._rifePresentClamped, true);
  const pl4 = plan.call(s4, t4.mEff);
  assert.deepEqual([...pl4.phases], [0.5], '4× 在 60Hz 屏只生成 1 张 mid（与 2× 等价）');
  assert.equal(pl4.entries.length, 2);

  // 24fps × 4× 上限 120，60Hz 屏：钳到 60 → mEff=2.5 → 交替 2/3 槽
  const s24 = makeStub(R, {
    _mediaDtMin: 1 / 24, _presentFps: 60,
    settings: { frameInterpolation: 2, rifeMultiplier: 4, rifeMaxFps: 120 },
  });
  const t24 = upd.call(s24);
  assert.equal(t24.out, 60);
  assert.ok(Math.abs(t24.mEff - 2.5) < 1e-9);
  assert.equal(s24._rifePresentClamped, true);

  // 120Hz 屏：4×120 = 120 ≤ 120 → 不钳制，保留 3 相位
  const s120 = makeStub(R, {
    _mediaDtMin: 1 / 30, _presentFps: 120,
    settings: { frameInterpolation: 2, rifeMultiplier: 4, rifeMaxFps: 120 },
  });
  const t120 = upd.call(s120);
  assert.equal(t120.out, 120);
  assert.equal(t120.mEff, 4);
  assert.equal(s120._rifePresentClamped, false);
  assert.equal(plan.call(s120, 4).phases.length, 3);

  // 目标本来就是 60fps（2×）：与呈现帧率齐平，测量抖动不算钳制
  const s2 = makeStub(R, {
    _mediaDtMin: 1 / 30, _presentFps: 59.7,
    settings: { frameInterpolation: 2, rifeMultiplier: 2, rifeMaxFps: 60 },
  });
  const t2 = upd.call(s2);
  assert.equal(t2.out, 60);
  assert.equal(s2._rifePresentClamped, false, '呈现帧率测量抖动不得把 60fps 目标钳掉');

  // 逃逸阀：dataset.rifePresentClamp='0' 关闭钳制（真机 A/B 对照）
  const ctx = R.ctx;
  ctx.document.documentElement = { dataset: { rifePresentClamp: '0' } };
  try {
    const sOff = makeStub(R, {
      _mediaDtMin: 1 / 30, _presentFps: 60,
      settings: { frameInterpolation: 2, rifeMultiplier: 4, rifeMaxFps: 120 },
    });
    const tOff = upd.call(sOff);
    assert.equal(tOff.out, 120);
    assert.equal(sOff._rifePresentClamped, false);
  } finally {
    ctx.document.documentElement = null;
  }
});

test('2.2.10 目标：低于呈现帧率且不能整除时抬到最小分频（消除 24/25fps 2× 在 60Hz 上的抖动）', () => {
  const R = loadRuntime();
  const upd = R.VideoRenderer.prototype._rifeUpdateTarget;
  const plan = R.VideoRenderer.prototype._planRifePair;

  // 24fps × 2 × 上限 60，60Hz：48 不能整除 60 → 抬到 60（mEff=2.5）
  const s24 = makeStub(R, {
    _mediaDtMin: 1 / 24, _presentFps: 60,
    settings: { frameInterpolation: 2, rifeMultiplier: 2, rifeMaxFps: 60 },
  });
  const t24 = upd.call(s24);
  assert.ok(t24);
  assert.equal(t24.out, 60);
  assert.ok(Math.abs(t24.mEff - 2.5) < 1e-9);
  assert.equal(t24.presentAligned, true);
  assert.equal(s24._rifePresentAligned, true);
  assert.equal(s24._rifePresentClamped, false, '抬升不是高侧钳制');
  // 2.5× 仍是每对 2 张 mid，交替 2/3 槽，2 对共 5 槽 = 60fps
  const seq = [];
  const s25 = makeStub(R, {});
  for (let i = 0; i < 2; i++) {
    const p = plan.call(s25, 2.5);
    seq.push([...p.entries.map((e) => (e.type === 'source' ? 'S' : Math.round(e.phase * 10) / 10))]);
    s25._rifeOutCarry = p.carry;
  }
  assert.deepEqual(seq[0], [0.4, 0.8]);
  assert.deepEqual(seq[1], [0.2, 0.6, 'S']);

  // 25fps × 2 × 上限 60，60Hz：50 → 60（mEff=2.4）
  const s25f = makeStub(R, {
    _mediaDtMin: 1 / 25, _presentFps: 60,
    settings: { frameInterpolation: 2, rifeMultiplier: 2, rifeMaxFps: 60 },
  });
  const t25 = upd.call(s25f);
  assert.equal(t25.out, 60);
  assert.ok(Math.abs(t25.mEff - 2.4) < 1e-9);
  assert.equal(t25.presentAligned, true);

  // 已经能整除呈现帧率：30fps×2=60、24fps×2 上限 30 → 不抬
  const s30 = makeStub(R, {
    _mediaDtMin: 1 / 30, _presentFps: 60,
    settings: { frameInterpolation: 2, rifeMultiplier: 2, rifeMaxFps: 60 },
  });
  const t30 = upd.call(s30);
  assert.equal(t30.out, 60);
  assert.equal(t30.presentAligned, false);
  const s24cap30 = makeStub(R, {
    _mediaDtMin: 1 / 24, _presentFps: 60,
    settings: { frameInterpolation: 2, rifeMultiplier: 2, rifeMaxFps: 30 },
  });
  const tc30 = upd.call(s24cap30);
  assert.equal(tc30.out, 30);
  assert.ok(Math.abs(tc30.mEff - 1.25) < 1e-9);
  assert.equal(tc30.presentAligned, false);

  // 上限卡在 48 以下/附近：60 超过上限 → 保持 48（由上限优先）
  const s24cap50 = makeStub(R, {
    _mediaDtMin: 1 / 24, _presentFps: 60,
    settings: { frameInterpolation: 2, rifeMultiplier: 2, rifeMaxFps: 50 },
  });
  const t50 = upd.call(s24cap50);
  assert.equal(t50.out, 48);
  assert.equal(t50.presentAligned, false);

  // 120Hz 屏：24fps×2 上限 60 → 最小分频 60（120/2，mEff 2.5）；30fps×2=60 本身整除
  const s120a = makeStub(R, {
    _mediaDtMin: 1 / 24, _presentFps: 120,
    settings: { frameInterpolation: 2, rifeMultiplier: 2, rifeMaxFps: 60 },
  });
  const t120a = upd.call(s120a);
  assert.equal(t120a.out, 60);
  assert.equal(t120a.presentAligned, true);
  const s120b = makeStub(R, {
    _mediaDtMin: 1 / 30, _presentFps: 120,
    settings: { frameInterpolation: 2, rifeMultiplier: 2, rifeMaxFps: 60 },
  });
  const t120b = upd.call(s120b);
  assert.equal(t120b.out, 60);
  assert.equal(t120b.presentAligned, false, '120/60=2 已均匀');

  // 抬升受 4× 上限约束：12fps×2=24 不能抬到 60（5×），只能抬到 30（2.5×）
  const s12 = makeStub(R, {
    _mediaDtMin: 1 / 12, _presentFps: 60,
    settings: { frameInterpolation: 2, rifeMultiplier: 2, rifeMaxFps: 60 },
  });
  const t12 = upd.call(s12);
  assert.equal(t12.out, 30);
  assert.ok(Math.abs(t12.mEff - 2.5) < 1e-9);
  assert.equal(t12.presentAligned, true);

  // 逃逸阀 dataset.rifePresentClamp='0'：关闭抬升（真机 A/B 对照保持原 48fps）
  const ctx = R.ctx;
  ctx.document.documentElement = { dataset: { rifePresentClamp: '0' } };
  try {
    const sOff = makeStub(R, {
      _mediaDtMin: 1 / 24, _presentFps: 60,
      settings: { frameInterpolation: 2, rifeMultiplier: 2, rifeMaxFps: 60 },
    });
    const tOff = upd.call(sOff);
    assert.equal(tOff.out, 48);
    assert.equal(tOff.presentAligned, false);
  } finally {
    ctx.document.documentElement = null;
  }
});

test('2.2.9 行为：呈现帧率不高于源帧率时暂挂 RIFE 呈现，节奏恢复后自动解除', () => {
  const R = loadRuntime();
  const upd = R.VideoRenderer.prototype._rifeUpdateTarget;
  const active = R.VideoRenderer.prototype._rifePresentActive;
  const stub = makeStub(R, {
    _mediaDtMin: 1 / 30, _presentFps: 30,   // 节流到 30fps，与源帧率相同
    settings: { frameInterpolation: 2, rifeMultiplier: 4, rifeMaxFps: 120 },
    _rifeMidTex: { id: 'mid' }, _rifeHasPrev: true,
    _rifeSlots: [{ kind: 'source' }], _rifeSlotIdx: 1, _rifeOutCarry: 0.4,
    _rifeNextSlotAt: 500, _rifeSrcTickAt: 400, _rifeEpoch: 2,
  });
  assert.equal(active.call(stub), true, '暂挂前呈现活跃');
  const t = upd.call(stub);
  assert.equal(t, null, '钳到与源帧率相同 → 无插帧目标');
  assert.equal(stub._rifePresentPaused, true);
  assert.equal(stub._rifePresentClamped, true);
  assert.equal(active.call(stub), false, '暂挂后渲染退回实时源帧');
  assert.equal(stub._rifeMidTex, null);
  assert.equal(stub._rifeMidTexs.length, 0);
  assert.equal(stub._rifeSlots.length, 0);
  assert.equal(stub._rifeHasPrev, false, '恢复后重新建立 prev，避免重影');
  assert.equal(stub._rifeOutCarry, 0);
  assert.equal(stub._rifeNextSlotAt, 0);
  assert.equal(stub._rifeSrcTickAt, 0);
  assert.equal(stub._rifeEpoch, 3, '在途生成作废');

  // 呈现节奏恢复（回到 60Hz）→ 下一轮自动解除并恢复目标
  stub._presentFps = 60;
  const t2 = upd.call(stub);
  assert.ok(t2);
  assert.equal(t2.out, 60);
  assert.equal(stub._rifePresentPaused, false);
  assert.equal(stub._rifePresentClamped, true, '仍被呈现帧率钳制到 60fps');
  assert.equal(active.call(stub), true);
});

test('2.2.9 行为：rAF 间隔中位数换算实测呈现帧率，长间隔丢弃窗口重采', () => {
  const R = loadRuntime();
  const note = R.VideoRenderer.prototype._notePresentTick;
  const stub = makeStub(R, {});
  let t = 1000;
  note.call(stub, t);
  for (const d of [16.67, 16.6, 16.7, 16.65, 16.68, 16.66]) { t += d; note.call(stub, t); }
  assert.equal(stub._presentFps, 60, '60Hz rAF 吸附到标称 60fps（不落 59.9 边缘倍率）');
  // 长间隔（后台节流/暂停恢复 >120ms）→ 丢弃窗口，不把空档当低刷
  const before = stub._presentFps;
  t += 500; note.call(stub, t);
  assert.equal(stub._presentDts.length, 0);
  assert.equal(stub._presentFps, before, '长间隔不更新呈现帧率');
  // 重新攒够 5 个采样后按新节奏更新（120Hz）
  for (let i = 0; i < 6; i++) { t += 8.33; note.call(stub, t); }
  assert.equal(stub._presentFps, 120, '120Hz 吸附到标称 120fps');
  // 重复/倒退时间戳安全忽略
  note.call(stub, t);
  note.call(stub, t - 1);
  assert.equal(stub._presentFps, 120);
});

test('2.2.9 源码锚点：呈现循环采样节奏、目标按呈现帧率钳制、主管线 GPU 计时探针', () => {
  const ensAt = videoSrc.indexOf('_ensureRifePresenter() {');
  assert.ok(ensAt > 0);
  const ensBody = videoSrc.slice(ensAt, videoSrc.indexOf('\n  _stopRifePresenter()', ensAt));
  assert.ok(ensBody.includes('this._notePresentTick(now, prevLoopAt)'), '呈现循环每拍采样 rAF 间隔');
  assert.ok(ensBody.includes('this._rifePresentActive() || this._rifePresentPaused'), '暂挂期间继续采样');

  assert.ok(videoSrc.includes('dataset?.rifePresentClamp'), "dataset.rifePresentClamp='0' 逃逸阀");
  assert.ok(videoSrc.includes('if (presentClamped) this._pauseRifeForPresent();'));
  assert.ok(videoSrc.includes('presentFps: this._presentFps'));
  assert.ok(videoSrc.includes('clamped: !!this._rifePresentClamped'));

  // 主管线 GPU 计时：timestampWrites 夹住 render pass，resolve+copy 后读回
  const frameAt = videoSrc.indexOf('  _renderFrame() {');
  const frameBody = videoSrc.slice(frameAt, videoSrc.indexOf('\n  stopRendering() {', frameAt));
  assert.ok(frameBody.includes('passDesc.timestampWrites = mainGpuProbe ? {'));
  assert.ok(frameBody.includes('commandEncoder.resolveQuerySet(this._mainGpuTq, 0, 2, this._mainGpuResolve, 0);'));
  assert.ok(frameBody.includes('if (mainGpuEncoded) this._readMainGpuTime();'));
  assert.ok(videoSrc.includes('mainGpuMs: (this._mainGpuTimes && this._mainGpuTimes.length)'));
  assert.ok(/try \{ this\._mainGpuTq\?\.destroy\(\); \} catch \{\}/.test(videoSrc));
});

test('2.2.15（P0）跟随刷新率：上限取实测呈现帧率，120Hz 解锁 120fps，手动模式不受影响', () => {
  const R = loadRuntime();
  const upd = R.VideoRenderer.prototype._rifeUpdateTarget;
  const plan = R.VideoRenderer.prototype._planRifePair;
  const follow = (dt, mul, present, extra) => makeStub(R, Object.assign({
    _mediaDtMin: dt,
    _presentFps: present,
    settings: { frameInterpolation: 2, rifeMultiplier: mul, rifeFollowRefresh: true },
  }, extra || {}));

  // 60fps 源 + 120Hz 屏：跟随刷新率不再被旧默认上限 60 关掉，2× → 120fps
  const s60 = follow(1 / 60, 2, 120);
  const t60 = upd.call(s60);
  assert.equal(t60.out, 120);
  assert.equal(t60.mEff, 2);
  assert.equal(t60.presentClamped, false);
  assert.equal(t60.presentAligned, false);

  // 24fps×2 在 120Hz：48 → 最小整数分频 60fps（2.5×）
  const s24 = follow(1 / 24, 2, 120);
  const t24 = upd.call(s24);
  assert.equal(t24.out, 60);
  assert.ok(Math.abs(t24.mEff - 2.5) < 1e-9);
  assert.equal(t24.presentAligned, true);

  // 24fps×3 / ×4 在 120Hz：72/96 不能整除 120 → 抬到 120（有效 5×，4 张 mid；6× 上限下仍取 120）
  for (const mul of [3, 4]) {
    const s = follow(1 / 24, mul, 120);
    const t = upd.call(s);
    assert.equal(t.out, 120, `24fps×${mul} 在 120Hz 应到 120`);
    assert.ok(Math.abs(t.mEff - 5) < 1e-9);
    assert.equal(t.presentAligned, true);
    const p = plan.call(makeStub(R, {}), 5);
    assert.equal(p.phases.length, 4, '5× 需 4 张 mid（未超 _rifeOutTexs 5 张）');
    assert.deepEqual([...p.entries.map((e) => e.type)], ['mid', 'mid', 'mid', 'mid', 'source']);
  }

  // 25fps×2 / ×3 / ×4 在 120Hz：50/75/100 → 60 / 120 / 120（4.8×）
  const n25a = upd.call(follow(1 / 25, 2, 120));
  assert.equal(n25a.out, 60);
  assert.ok(Math.abs(n25a.mEff - 2.4) < 1e-9);
  const n25b = upd.call(follow(1 / 25, 3, 120));
  assert.equal(n25b.out, 120);
  assert.ok(Math.abs(n25b.mEff - 4.8) < 1e-9);
  const n25c = upd.call(follow(1 / 25, 4, 120));
  assert.equal(n25c.out, 120);
  assert.ok(Math.abs(n25c.mEff - 4.8) < 1e-9);

  // 60Hz 屏跟随：24fps×2 → 60（2.5×），与手动 60 一致
  const s60hz = follow(1 / 24, 2, 60);
  const t60hz = upd.call(s60hz);
  assert.equal(t60hz.out, 60);
  assert.equal(t60hz.presentAligned, true);

  // 跟随采样未就绪（呈现 0）→ 退回手动上限兜底（24×3 被 60 上限压到 60）
  const pending = follow(1 / 24, 3, 0, { settings: { frameInterpolation: 2, rifeMultiplier: 3, rifeMaxFps: 60, rifeFollowRefresh: true } });
  const tp = upd.call(pending);
  assert.equal(tp.out, 60, '呈现帧率未知时用手动上限兜底');

  // 手动模式（跟随关闭）保持旧语义：120Hz 屏 + 手动 60 → 仍 60
  const manual = makeStub(R, {
    _mediaDtMin: 1 / 24, _presentFps: 120,
    settings: { frameInterpolation: 2, rifeMultiplier: 3, rifeMaxFps: 60, rifeFollowRefresh: false },
  });
  const tm = upd.call(manual);
  assert.equal(tm.out, 60);
  assert.equal(tm.presentClamped, false);
});

test('2.2.15（P1）144Hz 对齐：能整除的保持/抬分频，抬不上去的退回低分频不抖动', () => {
  const R = loadRuntime();
  const upd = R.VideoRenderer.prototype._rifeUpdateTarget;
  const plan = R.VideoRenderer.prototype._planRifePair;
  const follow = (dt, mul, present) => makeStub(R, {
    _mediaDtMin: dt, _presentFps: present,
    settings: { frameInterpolation: 2, rifeMultiplier: mul, rifeFollowRefresh: true },
  });

  // 24×2=48 本就整除 144（3 槽）→ 不抬
  const t48 = upd.call(follow(1 / 24, 2, 144));
  assert.equal(t48.out, 48);
  assert.equal(t48.presentAligned, false);
  // 25×2=50 → 72（2.88×，144/2）；分配对 72 非整数倍但 72 整除 144 即每 2 刷新 1 槽
  const t50 = upd.call(follow(1 / 25, 2, 144));
  assert.equal(t50.out, 72);
  assert.equal(t50.presentAligned, true);
  // 30×2=60 → 72（2.4×）
  const t60 = upd.call(follow(1 / 30, 2, 144));
  assert.equal(t60.out, 72);
  // ★ 2.2.18（P3-E）：6× 对齐解锁 —— 24×4=96 需 144（6×）不再退回 72（3×）
  const t96 = upd.call(follow(1 / 24, 4, 144));
  assert.equal(t96.out, 144, '144Hz 屏 24fps×4 对齐到 144（6×）');
  assert.ok(Math.abs(t96.mEff - 6) < 1e-9);
  assert.equal(t96.presentAligned, true);
  // 25×4=100 需 144（5.76×）也在 6× 内
  const t100 = upd.call(follow(1 / 25, 4, 144));
  assert.equal(t100.out, 144);
  assert.ok(Math.abs(t100.mEff - 5.76) < 1e-9);
  assert.equal(t100.presentAligned, true);
  // 6× 的相位规划：5 张 mid + source（MAXT=6）
  const p6 = plan.call(makeStub(R, {}), 6);
  assert.equal(p6.phases.length, 5, '6× 整数倍率每对 5 张 mid + 源帧（6 槽）');
  assert.deepEqual([...p6.entries.map((e) => e.type)], ['mid', 'mid', 'mid', 'mid', 'mid', 'source']);
  assert.equal(plan.call(makeStub(R, {}), 5.76).phases.length, 5, '5.76× 亦为 5 相位');
  // 手动模式不做回退（原先手动上限 50 下 24×2 保持 48 的行为不变）
  const manual = makeStub(R, {
    _mediaDtMin: 1 / 24, _presentFps: 60,
    settings: { frameInterpolation: 2, rifeMultiplier: 2, rifeMaxFps: 50 },
  });
  assert.equal(upd.call(manual).out, 48);
});

test('2.2.15（P0）源码锚点：跟随刷新率辅助、呈现采样循环在上限关闭时保持', () => {
  const m = videoSrc.indexOf('_rifeEffectiveMaxFps() {');
  assert.ok(m > 0, '有效上限辅助存在');
  assert.ok(videoSrc.includes('if (this._rifeFollowWaiting()) {'), '采样未就绪时等待/退回手动');
  assert.ok(videoSrc.includes('if (this._rifeCapLimit > 0 && limit > this._rifeCapLimit'), '上限抬高立即恢复');
  const tickAt = videoSrc.indexOf('_rifeOnSourceTick(now) {');
  const tickHead = videoSrc.slice(tickAt, tickAt + 1100);
  assert.ok(tickHead.includes('this._rifeFpsCapped && this._rifeFollowRefresh()'), '上限关闭时仍拉起呈现采样');
  const presAt = videoSrc.indexOf('_ensureRifePresenter() {');
  const presBody = videoSrc.slice(presAt, videoSrc.indexOf('\n  _stopRifePresenter()', presAt));
  assert.ok(presBody.includes('followSampling'), 'rAF 循环在上限关闭+跟随时继续采样');
  assert.ok(videoSrc.includes('const _RIFE_ALIGN_MAX_MUL = 6;'), '对齐倍率上限 6×');
  assert.ok(videoSrc.includes('const _RIFE_MAX_PHASES = 6;'), '每对最多 6 相位（= MAXT）');
});

test('统一租约池行为：待播 mid / hold 引用的纹理不被下一对借出覆盖，预算满背压不清队列', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  const PoolCtor = R.ctx.LeaseTexturePool;
  const makeDev = () => {
    let seq = 0;
    const created = [];
    return {
      created,
      queue: { onSubmittedWorkDone: () => Promise.resolve() },
      createTexture: (d) => {
        const t = { id: 'm' + (++seq), format: d.format, size: d.size, destroy() {} };
        created.push(t);
        return t;
      },
    };
  };

  const device = makeDev();
  const pool = new PoolCtor({ device, maxCount: 20 });
  const stub = makeStub(R, { device, _rifeTexPool: pool, _rifeTexW: 1280, _rifeTexH: 720 });

  // 第 1 批借 2 张 → 落入待播 mid 槽位与 hold 引用 → 归还批次租约（转 externalRefs 保护）
  const b1 = proto._pickRifeOutTexs.call(stub, 2);
  assert.equal(b1.length, 2);
  assert.notEqual(b1[0], b1[1], '同批两张不同实例');
  stub._rifeSlots = [{ kind: 'mid', tex: b1[0] }, { kind: 'source', tex: { id: 's' } }];
  stub._rifeLastShownTex = b1[1]; // 模拟 hold 正在显示 b1[1]
  proto._releaseRifeGenOutLeases.call(stub);

  const b2 = proto._pickRifeOutTexs.call(stub, 2);
  assert.equal(b2.length, 2);
  assert.ok(b2.every((t) => t !== b1[0] && t !== b1[1]), '待播槽位与 hold 引用的纹理不被借出覆盖');
  proto._releaseRifeGenOutLeases.call(stub);

  // 未消费保护解除后可复用池内纹理，不无限新建
  const countAfterB2 = device.created.length;
  stub._rifeSlots = [];
  stub._rifeLastShownTex = null;
  pool.setExternalRefs(new Set());
  const b3 = proto._pickRifeOutTexs.call(stub, 2);
  assert.equal(b3.length, 2);
  assert.equal(device.created.length, countAfterB2, '释放引用后复用池内空闲项不新建');
  proto._releaseRifeGenOutLeases.call(stub);

  // 硬预算耗尽（maxCount=2，全部仍被待播槽引用）：返回 [] 且不清空待播槽位
  const dev2 = makeDev();
  const smallPool = new PoolCtor({ device: dev2, maxCount: 2 });
  const busy = proto._pickRifeOutTexs.call(makeStub(R, { device: dev2, _rifeTexPool: smallPool, _rifeTexW: 1280, _rifeTexH: 720 }), 2);
  void busy;
  const sStub = makeStub(R, { device: dev2, _rifeTexPool: smallPool, _rifeTexW: 1280, _rifeTexH: 720 });
  sStub._rifeGenOutTexs = busy;
  const sSlots = [{ kind: 'mid', tex: busy[0] }, { kind: 'mid', tex: busy[1] }];
  sStub._rifeSlots = sSlots;
  sStub._rifeSlotIdx = 0;
  proto._releaseRifeGenOutLeases.call(sStub); // refs 归零但 externalRefs/槽位仍引用两张

  const noOut = proto._pickRifeOutTexs.call(sStub, 1);
  assert.equal(Array.isArray(noOut) && noOut.length, 0, '池预算满且无空闲可用时返回空数组');
  assert.equal(sStub._rifeSlots.length, 2, '预算背压跳过：保留待播队列，不清空强写');
});

test('2.2.16 行为：full 静态挂起复用槽位 —— 不生成也按相位补发，避免回退重复源帧', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  const src = { id: 'src' };
  const mids = [{ id: 'm0' }, { id: 'm1' }];
  const stub = makeStub(R, {
    _rifeHasPrev: true, _rifePrevTex: src, _rifeEffMul: 2.5, _rifeMidTex: mids[0],
    _rifeMidTexs: mids, _rifeOutCarry: 0.2,
    _rifeSlots: [{ kind: 'mid', tex: { id: 'pending' } }, { kind: 'source', tex: src }],
    _rifeSlotIdx: 0,
  });
  const ok = proto._reuseRifeSlotsForStatic.call(stub);
  assert.equal(ok, true);
  const descs = stub._rifeSlots.filter((d) => d.kind === 'mid' && d.phase != null);
  assert.ok(descs.length >= 1, '按相位规划补发新的 mid 槽位');
  assert.ok(descs.every((d) => mids.includes(d.tex)), '复用上一对 mid 纹理');
  assert.ok(stub._rifeMidPending && stub._rifePairReady);
  assert.ok(stub._rifeSlots.some((d) => d.kind === 'source' && d.tex === src));

  // 无上一对 mid（首次生成前）→ 返回 false，走正常生成
  const empty = makeStub(R, {
    _rifeHasPrev: true, _rifePrevTex: src, _rifeEffMul: 2.5, _rifeMidTexs: [], _rifeMidTex: null,
  });
  assert.equal(proto._reuseRifeSlotsForStatic.call(empty), false);
});

test('2.2.16 源码锚点：静态挂起仅 full 显式开启；发布保留队列与备用输出组', () => {
  assert.equal((rifeSrc.match(/_noteFullStatic\(skip && _fullStaticMode\(\)\)/g) || []).length, 1,
    '默认不武装全图挂起（仅 dataset.rifeStaticSkip=full 显式开启；单相位/多相位共用探针 helper）');
  assert.ok(/function noteStaticProbe\(rt\)/.test(rifeSrc) && /function finishGpuDone\(rt, wall, timed\)/.test(rifeSrc),
    '生成完成回调抽公共 helper');
  assert.equal((rifeSrc.match(/finishGpuDone\(rt, wallClockDone\(device, t0\), timed\)/g) || []).length, 2,
    'generateMid / generateMids 均走公共完成回调');
  assert.ok(videoSrc.includes('const _RIFE_SLOT_QUEUE_MAX = 12;'), '弹性槽位队列上限常量（容两对 6 相位）');
  assert.ok(videoSrc.includes('const outTexs = this._pickRifeOutTexs(plan.phases.length);'),
    '生成前按待播槽位引用选择输出纹理组');
  assert.ok(videoSrc.includes('if (this._rifeFullStaticTick % 6 !== 0 && this._reuseRifeSlotsForStatic()) return;'),
    'full 静态挂起跳过帧仍补发复用槽位');
  assert.ok(videoSrc.includes('this._rifeTexPool.destroy()'), '销毁时统一纹理池释放全部 RIFE 纹理');
});

test('2.2.17（P3-A）：呈现节拍吸附 —— 同频整数拍不因 rAF 抖动丢拍，异频保留容差', () => {
  const R = loadRuntime();
  const present = R.VideoRenderer.prototype._rifePresentTick;
  const mid = { id: 'm0' }, src = { id: 's0' };
  const stub = makeStub(R, {
    _rifeOutPeriod: 1000 / 60, _presentFps: 60,
    _rifeSlots: [{ kind: 'mid', tex: mid }, { kind: 'source', tex: src }], _rifeSlotIdx: 0,
  });
  present.call(stub, 100);
  present.call(stub, 114.2); // 提前 2.5ms 到达：旧 0.5ms 判定会整拍跳过
  assert.equal(stub.draws.length, 2, '同频模式每个 rAF 拍消费一个槽位');
  assert.equal(stub.draws[1].kind, 'source');
  assert.equal(stub._rifeLateSlots, 0);

  // 逃逸阀：dataset.rifeTickSnap='0' 回退旧 0.5ms 判定
  const ctx = R.ctx;
  ctx.document.documentElement = { dataset: { rifeTickSnap: '0' } };
  const off = makeStub(R, {
    _rifeOutPeriod: 1000 / 60, _presentFps: 60,
    _rifeSlots: [{ kind: 'mid', tex: mid }, { kind: 'source', tex: src }], _rifeSlotIdx: 0,
  });
  present.call(off, 100);
  present.call(off, 114.2);
  assert.equal(off.draws.length, 1, '逃逸阀下提前拍仍跳过（2.2.16 旧行为）');
  present.call(off, 117);
  assert.equal(off.draws.length, 2);
  ctx.document.documentElement = null;

  // 异频：60fps 输出跑 120Hz rAF —— 容差 0.45 周期仍保证隔拍抽 1 个槽，不双画
  const hi = makeStub(R, {
    _rifeOutPeriod: 1000 / 60, _presentFps: 120,
    _rifeSlots: [{ kind: 'mid', tex: { id: 'a' } }, { kind: 'source', tex: { id: 'b' } }, { kind: 'mid', tex: { id: 'c' } }],
    _rifeSlotIdx: 0,
  });
  present.call(hi, 100);
  present.call(hi, 108.33);
  present.call(hi, 116.67);
  assert.equal(hi.draws.length, 2, '120Hz 呈现上 60fps 输出隔拍画一帧');
  present.call(hi, 125);
  present.call(hi, 133.33);
  assert.equal(hi.draws.length, 3);

  // 同频长间隔（后台节流）：记迟到，仍只消费一个槽
  const late = makeStub(R, {
    _rifeOutPeriod: 1000 / 60, _presentFps: 60,
    _rifePrevTex: { id: 'prev' }, _rifeHasPrev: true,
    _rifeSlots: [{ kind: 'mid', tex: mid }, { kind: 'source', tex: src }],
  });
  present.call(late, 100);
  present.call(late, 300);
  assert.equal(late.draws.length, 2, '长间隔恢复后只画一帧（不补画积压）');
  assert.equal(late._rifeLateSlots, 1);
});

test('2.2.17（P3-B）：延后生成请求在呈现拍之后提交，busy 保留重试/非活跃丢弃', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  let gen = 0;
  const stub = makeStub(R, {
    _rifeGenPending: true,
    _maybeGenerateRifeMid() { gen++; },
  });
  proto._flushRifeGenPending.call(stub);
  assert.equal(gen, 1);
  assert.equal(stub._rifeGenPending, false, '请求消费后清标志');
  proto._flushRifeGenPending.call(stub);
  assert.equal(gen, 1, '无请求时不重复生成');

  // 生成在途（_rifeBusy）：保留请求，下一拍 GPU 释放后立即重试（★ 2026-12-24 时基：不丢源帧）
  const busy = makeStub(R, { _rifeGenPending: true, _rifeBusy: true, _maybeGenerateRifeMid() { gen++; } });
  proto._flushRifeGenPending.call(busy);
  assert.equal(busy._rifeGenPending, true, 'busy 时保留请求（下一拍重试）');
  assert.equal(gen, 1, 'busy 时不再提交新生成');
  busy._rifeBusy = false;
  proto._flushRifeGenPending.call(busy);
  assert.equal(busy._rifeGenPending, false, 'GPU 释放后同拍重试并消费请求');
  assert.equal(gen, 2);

  // 非 RIFE 呈现状态（降级）：丢弃
  const degraded = makeStub(R, { _rifeGenPending: true, _rifeDegraded: true, _maybeGenerateRifeMid() { gen++; } });
  proto._flushRifeGenPending.call(degraded);
  assert.equal(degraded._rifeGenPending, false);
  assert.equal(gen, 2, '非活跃态丢弃请求且不调用生成');

  // 逃逸阀 helper
  const ctx = R.ctx;
  ctx.document.documentElement = { dataset: { rifeGenDefer: '0', rifeTickSnap: '0' } };
  assert.equal(proto._rifeGenDeferEnabled.call(stub), false);
  assert.equal(proto._rifeTickSnapEnabled.call(stub), false);
  ctx.document.documentElement = null;
  assert.equal(proto._rifeGenDeferEnabled.call(stub), true);
  assert.equal(proto._rifeTickSnapEnabled.call(stub), true);
});

test('2.2.17（P3-B）行为：rAF 循环先提交呈现绘制，再消费延后生成请求', () => {
  const R = loadRuntime();
  const ctx = R.ctx;
  const queue = [];
  ctx.requestAnimationFrame = (fn) => { queue.push(fn); return 1; };
  const stub = makeStub(R, {
    order: [],
    _rifeOutPeriod: 0,
    _rifeGenPending: true,
    _drawOnce() { this.order.push('draw'); },
    _maybeGenerateRifeMid() { this.order.push('gen'); },
  });
  R.VideoRenderer.prototype._ensureRifePresenter.call(stub);
  const step = queue.shift();
  stub._rifeRafId = 0;
  step(100);
  assert.deepEqual(stub.order, ['draw', 'gen'], '呈现 blit 先入队，生成提交在其后');
  assert.equal(stub._rifeGenPending, false);
});

test('2.2.17（P3-B）行为：回调执行期间重入 _ensureRifePresenter 不得重复起链', () => {
  const R = loadRuntime();
  const ctx = R.ctx;
  const queue = [];
  ctx.requestAnimationFrame = (fn) => { queue.push(fn); return 1; };
  const proto = R.VideoRenderer.prototype;
  let nested = 0;
  const stub = makeStub(R, {
    _rifePresentTick() {
      nested++;
      proto._ensureRifePresenter.call(this); // 模拟 _maybeGenerateRifeMid 跟随等待分支
    },
  });
  proto._ensureRifePresenter.call(stub);
  assert.equal(queue.length, 1);
  const step = queue.shift();
  stub._rifeRafId = 0;
  step(100);
  assert.equal(nested, 1);
  assert.equal(queue.length, 1, '循环内重入不新增 rAF 链（否则每帧多拍抽槽）');
  assert.ok(!stub._rifeLoopRunning, '回调结束复位重入标志');
});

test('2.2.17 源码锚点：P3-A 节拍吸附与 P3-B 延后生成', () => {
  const presAt = videoSrc.indexOf('_rifePresentTick(ts) {');
  const presBody = videoSrc.slice(presAt, videoSrc.indexOf('\n  _rifeDrawSlot(', presAt));
  assert.ok(presBody.includes('const snap = snapOn && presentPeriod > 0'), '同频整数拍判定');
  assert.ok(presBody.includes('Math.abs(period - presentPeriod) <= Math.max(0.05, presentPeriod * 0.01)'));
  assert.ok(presBody.includes('const tol = snapOn ? Math.max(0.5, period * 0.12) : 0.5;'), '异频提前容差');
  assert.ok(presBody.includes('this._rifeSnapLastAt = now;'));
  assert.ok(videoSrc.includes('this._rifeGenPending = true;'), 'rVFC 记延后生成请求');
  assert.ok(videoSrc.includes('this._flushRifeGenPending();'), 'rAF 循环消费请求');
  const presLoopAt = videoSrc.indexOf('_ensureRifePresenter() {');
  const loopSlice = videoSrc.slice(presLoopAt, presLoopAt + 1600);
  assert.ok(loopSlice.indexOf('this._flushRifeGenPending();') > loopSlice.indexOf('this._rifePresentTick(now);'),
    '延后生成必须排在呈现绘制之后');
  assert.ok(videoSrc.includes('dataset?.rifeTickSnap'), '节拍吸附逃逸阀');
  assert.ok(videoSrc.includes('dataset?.rifeGenDefer'), '延后生成逃逸阀');
  assert.ok(videoSrc.includes('if (this._rifeRafId || this._rifeLoopRunning || typeof requestAnimationFrame'),
    '呈现循环回调执行期间禁止重入起链');
});

test('2.2.26（P3-C）：tier 预算不封顶 16ms —— 低帧率源按真实帧间隔升回，60fps 口径不变', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  // ★ 2.2.36（P0-C）：解锁升档条件 = 连续 60s 无 miss（_rifeCleanAt）+ gpuMs < limit×0.35；
  //   用假时钟满足 60s 干净期（vm 的 performance.now 恒 0）
  R.ctx.performance.now = () => 100000;
  const note = (fps, midMs, extra, windows) => {
    const stub = makeStub(R, Object.assign({
      _rifeGpuTimes: [], _rifeDutyAt: 0, _rifeDutyBusy: 0, _rifeDutySpan: 0, _rifeDutyPct: null,
      _srcFps: fps, _cbFps: fps, _rifeHalfRate: false, _rifeTierIdx: 0,
      _rifeActiveLogged: false,
      _rifeCleanAt: 1,   // 早已干净（99999ms ≥ 60s）
    }, extra || {}));
    for (let w = 0; w < (windows || 3); w++) for (let i = 0; i < 4; i++) note_fn.call(stub, midMs);
    return stub;
  };
  const note_fn = proto._noteRifeGpuMs;

  // 30fps 源（budget 33.3 → limit 26.7）：余量充足且 < limit×0.35（9.33ms）→ 8ms 升回
  const r30 = note(30, 8, { _rifeTierIdx: 1 });
  assert.equal(r30._rifeTierIdx, 0, '30fps 源 8ms 余量充足升回原尺寸');
  assert.equal(r30._rifeTierUpTried, true, '升档留下「已尝试解锁」标记');
  assert.equal(r30._rifeTierLatchedByMiss, false, '升档解锁清锁存');

  // 24fps 源（budget 41.7 → limit 33.3，×0.35=11.7）：10ms 也应升回
  const r24 = note(24, 10, { _rifeTierIdx: 1 });
  assert.equal(r24._rifeTierIdx, 0, '24fps 源 10ms 升回（旧阈值 8ms 挡死）');

  // 24fps 源 30ms 装得进 41.7ms 帧间隔 → 不降档
  const r24b = note(24, 30);
  assert.equal(r24b._rifeTierIdx, 0, '24fps 源 30ms 在帧间隔内不降档');
  assert.equal(r24b._rifeHalfRate, false, '低帧率源不切半速');

  // 中间态（非余量充足）不升档：30fps 20ms 在 limit*0.5(13.3) 与 limit(26.7) 之间
  const rHys = note(30, 20, { _rifeTierIdx: 1 }, 2);
  assert.equal(rHys._rifeTierIdx, 1, '中间态不升档');
  // 余量充足但干净期未满 60s → 不升档（旧 3 窗口 streak 已删除）
  const rUnclean = note(30, 8, { _rifeTierIdx: 1, _rifeCleanAt: 99900 }, 6);
  assert.equal(rUnclean._rifeTierIdx, 1, '干净期未满 60s 不升档');
  // 禁升标记（升后再次 miss）→ 永不自动升档
  const rBan = note(30, 8, { _rifeTierIdx: 1, _rifeTierUpBan: true }, 6);
  assert.equal(rBan._rifeTierIdx, 1, '本会话禁升后不自动升档');

  // 60fps 源（budget 16.7 → limit 13.3）口径不变：15ms 仍切半速
  const r60 = note(60, 15, {}, 1);
  assert.equal(r60._rifeHalfRate, true, '60fps 源 15ms 仍切半速');
  // 60fps 源 6ms 余量充足 → 退出半速
  const r60b = note(60, 6, { _rifeHalfRate: true }, 1);
  assert.equal(r60b._rifeHalfRate, false, '60fps 源 6ms 恢复全速');

  assert.ok(videoSrc.includes('const limit = budget * 0.8;'), '预算按帧间隔 80% 计算');
  assert.ok(!videoSrc.includes('Math.min(16, budget * 0.8)'), '不再封顶 16ms');
  R.ctx.performance.now = () => 0;
});

test('2.2.36（P0-C）：稀疏滑期窗口退场 —— 决策改 miss 窗口 + 锁存（源码锚点）', () => {
  const src = videoSrc;
  assert.ok(!src.includes('_rifeLateWinCount'), '2.2.35 滑期窗口逻辑已删除');
  assert.ok(!src.includes('lateDelta'), '2.2.34/35 的 lateSlots 增量口径已删除');
  assert.ok(/const lateWinStart|_rifeLateWin/.test(src) === false, '旧 lateWin 字段已清理');
  assert.ok(src.includes('_rifeNoteSlotHealth()'), 'miss 窗口健康检查（3s ≥2 次）');
  assert.ok(src.includes('this._rifeTierLatchedByMiss = true;'), 'miss 降档锁存');
  assert.ok(/cleanFor >= 60000 && mid < limit \* 0\.35/.test(src),
    '解锁条件：连续 60s 无 miss 且 gpuMs 中位 < limit×0.35');
  assert.ok(src.includes('this._rifeSlotStarved = true;'), '原画档 starved 停插帧出口');
  assert.ok(/dataset\?\.rifeGenDelay/.test(src), 'P0-B 测试钩子仍在');
});

test('2.2.18（P3-E）源码锚点与 6× 相位上限：统一池按需足额提供 6 相位输出', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  const plan = proto._planRifePair;
  const device = {
    queue: { onSubmittedWorkDone: () => Promise.resolve() },
    createTexture: (d) => ({ format: d.format, size: d.size, destroy() {} }),
  };
  const stub = makeStub(R, { device, _rifeTexW: 1280, _rifeTexH: 720, _rifeSlotIdx: 0, _rifeSlots: [] });
  stub._rifeSlots = [{ kind: 'source', tex: { id: 's' } }];
  const picked = proto._pickRifeOutTexs.call(stub, 6);
  assert.equal(picked.length, 6, '统一池一次足额借出 6 相位 mid（服务 6×/5.76× 一对）');
  assert.ok(picked.every((t) => t.format === 'rgba16float' && t.size[0] === 1280), '借出均为 rgba16float 输入同尺寸纹理');
  proto._releaseRifeGenOutLeases.call(stub);

  // 5.76×（144Hz 25×4）：每对最多 5 相位，carry 跨对保证平均 5.76 槽
  const sp = makeStub(R, {});
  let total = 0, maxMids = 0, sawSource = false;
  for (let i = 0; i < 25; i++) {
    const q = plan.call(sp, 5.76);
    total += q.entries.length;
    maxMids = Math.max(maxMids, q.phases.length);
    if (q.entries.some((e) => e.type === 'source')) sawSource = true;
    sp._rifeOutCarry = q.carry;
  }
  assert.equal(maxMids, 6, '5.76× 每对最多 6 张 mid（≤ MAXT=6）');
  assert.equal(total, 144, '25 对共 144 槽（25fps→144Hz）');
  assert.ok(sawSource, '5.76× 对齐下边界源帧槽位仍会按相位落点出现');
  // 6× 连续两对：每对都稳定 6 槽（5 mid + source），carry 相位等价于 0
  const s = makeStub(R, { _rifeOutCarry: 0 });
  for (let i = 0; i < 2; i++) {
    const q = plan.call(s, 6);
    assert.equal(q.entries.length, 6, '6× 每对 6 槽');
    assert.equal(q.phases.length, 5, '整数 6× 每对恰好 5 张 mid');
    assert.equal(q.entries[5].type, 'source');
    s._rifeOutCarry = q.carry;
  }

  assert.ok(videoSrc.includes('const _RIFE_ALIGN_MAX_MUL = 6;'), '对齐倍率 6×');
  assert.ok(videoSrc.includes('const _RIFE_MAX_PHASES = 6;'), '相位上限常量（= MAXT 6）');
  assert.ok(rifeRtSrc.includes('const MAXT = 6;'), 'rife-rt 相位上限 6');
  assert.ok(videoSrc.includes('} else if (phases.length < _RIFE_MAX_PHASES) {'), '相位规划放开到 5');
  assert.ok(videoSrc.includes('_rifeMidDesc()'), 'mid 统一走 _rifeMidDesc 描述符向池借出');
  assert.ok(videoSrc.includes("pool.acquire(desc, { tag: 'rife-mid', protect })"), 'mid 经统一池 acquire 借出租约');
});

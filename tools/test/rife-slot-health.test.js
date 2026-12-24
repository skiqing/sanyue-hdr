'use strict';
/**
 * 2.2.36（P0-C）：决策收敛 —— miss 窗口驱动 + 一次性锁存 + 原画档 starved 出口。
 *
 * 覆盖：
 *   - _rifeNoteSlotHealth：3s 槽位缺席事件段窗口（≥3 段命中、3s 过期干净、_rifeCleanAt）
 *   - 自适应档命中 → 降一档 + _rifeTierLatchedByMiss 锁存；锁存期禁止自动升档
 *   - 解锁：连续 60s 无 miss + gpuMs 中位 < limit×0.35 → 允许升一档；升后再次 miss → 本会话禁升
 *   - 原画档命中 → _rifeSlotStarved（停插帧保源帧节奏，tier 不动）；_maybeGenerateRifeMid 不再生成
 *   - _notePresentPressure 改用真实绘制节拍 _drawFpsNow（低 1s + gpu>4ms → 同一降档动作）
 *   - _resetRifeState 清 P0-C 状态
 *
 * 运行：node --test tools/test/rife-slot-health.test.js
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
    _srcFps: 30,
    _cbFps: 30,
    _mediaDtMin: 1 / 30,
    _rifeTierAdaptive: true,
    _rifeTierIdx: 0,
    _rifeTierFloorIdx: 0,
    _rifeHalfRate: false,
    _rifeGpuTimes: [],
    _rifeDutyAt: 0, _rifeDutyBusy: 0, _rifeDutySpan: 0, _rifeDutyPct: null,
    _rifeActiveLogged: true,
    _rifeEpoch: 0,
    _rifeWarming: false,
    _rifePresentPaused: false,
    _rifePresPressSince: 0,
    _rifeTierUpStreak: 0,
    _rifeTierDownStreak: 0,
    _rifeTierCooldownUntil: 0,
    _rifeSlotStarved: false,
    _rifeTierLatchedByMiss: false,
    _rifeMissWinTimes: [],
    _rifeMissActed: false,
    _rifeMissAtHealth: 0,
    _rifeMissMid: 0,
    _rifeMissSrc: 0,
    _rifeMissBurstCount: 0,
    _rifeDrawWasMiss: false,
    _rifeCleanAt: 0,
    _rifeTierUpTried: false,
    _rifeTierUpBan: false,
    _rifePairSeen: true,   // 默认处于稳态（已发布槽位）；重置用例另行断言
    _rifeSteadySince: 1,   // 宽限期已过（now=100000+）
    _drawTimes: [],
    _drawFpsNow: 0,
    _rifeContentW: 0,
    _rifeContentH: 0,
    draws: [],
    _drawOnce() { this.draws.push(1); },
  }, overrides || {});
  return stub;
}

test('2.2.36（P0-C）行为：3s miss 事件段 ≥3 → 降一档并锁存；同一窗口只动作一次', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  let now = 100000;
  R.ctx.performance.now = () => now;
  const stub = makeStub(R, { _rifeGpuTimes: [12, 12, 12, 12] });

  // 基线干净：count=0，记录 _rifeCleanAt
  let h = proto._rifeNoteSlotHealth.call(stub);
  assert.equal(h.count, 0);
  assert.equal(stub._rifeCleanAt, 100000, '干净基线记录 _rifeCleanAt');

  // 第 1 段缺席：不动作
  stub._rifeMissBurstCount = 1;
  now += 500;
  h = proto._rifeNoteSlotHealth.call(stub);
  assert.equal(h.count, 1);
  assert.equal(stub._rifeTierIdx, 0, '单段缺席不降档');
  assert.equal(stub._rifeCleanAt, 0, '有 miss → 干净起点作废');

  // 第 2 段缺席（3s 内）：仍不动作（单次卡顿突发 2 段也可能是瞬态）
  stub._rifeMissBurstCount = 2;
  now += 500;
  h = proto._rifeNoteSlotHealth.call(stub);
  assert.equal(h.count, 2);
  assert.equal(stub._rifeTierIdx, 0, '2 段缺席仍不降档');

  // 第 3 段缺席（3s 内）：命中 → 降一档 + 锁存
  stub._rifeMissBurstCount = 3;
  now += 500;
  h = proto._rifeNoteSlotHealth.call(stub);
  assert.equal(stub._rifeTierIdx, 1, '3s 内 ≥3 段缺席 → 降一档');
  assert.equal(stub._rifeTierLatchedByMiss, true, '降档即锁存（禁止自动升档）');
  assert.equal(stub._rifeMissWinTimes.length, 0, '换档清空 miss 窗口');
  assert.equal(stub._rifeMissAtHealth, 3, '换档同步计数快照（不产生假增量）');
  assert.ok(R.logs.some((l) => /RIFE 输入降至/.test(l)), '换档日志');
  assert.equal(R.logs.filter((l) => /RIFE 输入降至/.test(l)).length, 1, '同窗口不重复降档');

  // 3s 窗口过期：miss 记录清空 → 重新干净（换档后需先有新一对发布才进稳态）
  now += 3500;
  stub._rifePairSeen = true;
  stub._rifeSteadySince = now - 2000;
  stub._rifeMissBurstCount = 3;   // 无新增
  h = proto._rifeNoteSlotHealth.call(stub);
  assert.equal(h.count, 0, '超过 3s 的 miss 记录自动过期');
  assert.equal(stub._rifeCleanAt, now, '窗口干净后记录新的 _rifeCleanAt');
});

test('2.2.36（P0-C）行为：锁存期禁止自动升档；60s 干净 + gpuMs<limit×0.35 解锁升一档；升后再 miss 永久禁升', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  let now = 100000;
  R.ctx.performance.now = () => now;
  const stub = makeStub(R, { _rifeGpuTimes: [12, 12, 12, 12], _rifeTierIdx: 1 });
  const note = (ms) => { for (let i = 0; i < 4; i++) proto._noteRifeGpuMs.call(stub, ms); };

  // 造一次 miss 命中（3 段）：从 tier1 降到 tier2 并锁存
  stub._rifeMissBurstCount = 3;
  now += 100;
  proto._rifeNoteSlotHealth.call(stub);
  assert.equal(stub._rifeTierIdx, 2, 'miss 命中降一档');
  assert.equal(stub._rifeTierLatchedByMiss, true);
  assert.ok(R.logs.some((l) => /RIFE 输入降至/.test(l)));

  // 换档后新一对发布 → 首个干净拍：开始 60s 计时
  now += 100;
  stub._rifePairSeen = true;
  stub._rifeSteadySince = now - 2000;
  proto._rifeNoteSlotHealth.call(stub);
  const cleanBase = stub._rifeCleanAt;
  assert.ok(cleanBase > 0, '换档后重新开始干净计时');

  // 锁存期仅干净 59s（gpu 8ms < limit×0.35=9.33ms，且 < limit×0.5）→ 不升档
  now = cleanBase + 59000;
  stub._rifeGpuTimes = [8, 8, 8, 8];
  note(8);
  assert.equal(stub._rifeTierIdx, 2, '未满 60s 干净期不升档（锁存期禁止自动升档）');

  // 满 60s → 解锁升一档，清锁存、记 upTried
  now = cleanBase + 60001;
  stub._rifeGpuTimes = [8, 8, 8, 8];
  note(8);
  assert.equal(stub._rifeTierIdx, 1, '60s 无 miss + gpu 低余量 → 升一档');
  assert.equal(stub._rifeTierLatchedByMiss, false, '解锁清锁存');
  assert.equal(stub._rifeTierUpTried, true, '记录已尝试解锁升档');
  assert.ok(R.logs.some((l) => /RIFE 输入升回/.test(l)));

  // 升后新一对发布，再次 miss（3 段）→ 永久禁升（本会话）+ 降档锁存
  now += 500;
  stub._rifePairSeen = true;
  stub._rifeSteadySince = now - 2000;
  stub._rifeMissBurstCount = 6;
  proto._rifeNoteSlotHealth.call(stub);
  assert.equal(stub._rifeTierIdx, 2, '升后再次 miss → 再次降档');
  assert.equal(stub._rifeTierUpBan, true, '升后再次 miss → 本会话永久禁升');
  assert.equal(stub._rifeTierLatchedByMiss, true);

  // 之后即使 60s 干净 + gpu 极低也不再自动升档
  now += 100;
  stub._rifePairSeen = true;
  stub._rifeSteadySince = now - 2000;
  proto._rifeNoteSlotHealth.call(stub);
  const clean2 = stub._rifeCleanAt;
  now = clean2 + 120000;
  stub._rifeGpuTimes = [4, 4, 4, 4];
  note(4);
  assert.equal(stub._rifeTierIdx, 2, '禁升标记生效：条件全满足也不升档');
  R.ctx.performance.now = () => 0;
});

test('2.2.36（P0-C）行为：原画档 miss 命中 → starved 停插帧保源帧节奏，tier 不脏，reset 解除', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  let now = 200000;
  R.ctx.performance.now = () => now;
  const stub = makeStub(R, { _rifeTierAdaptive: false, _rifeTierIdx: 0, _srcFps: 30 });

  stub._rifeMissBurstCount = 3;
  now += 100;
  proto._rifeNoteSlotHealth.call(stub);
  assert.equal(stub._rifeSlotStarved, true, '原画档命中 → starved');
  assert.equal(stub._rifeTierIdx, 0, '原画档不改 tier（不产生脏索引）');
  assert.equal(stub._rifeTierLatchedByMiss, false, '原画档不走降档锁存');
  assert.ok(R.logs.some((l) => /原画档停止插帧保持源帧节奏/.test(l)), '日志说明出口与解除方式');

  // starved 后呈现不活跃、生成入口直接短路
  assert.equal(proto._rifePresentActive.call(stub), false, 'starved 后 _rifePresentActive=false');
  let genCalls = 0;
  R.ctx.HdrRife = { generateMids() { genCalls++; return Promise.resolve({ mids: [] }); } };
  proto._maybeGenerateRifeMid.call(stub);
  assert.equal(genCalls, 0, 'starved 后不再发起生成');
  assert.equal(stub._rifeHasPrev, false, '关闭时清 prev/mid 状态');

  // 原画档 _stepRifeTier 入口直接 no-op
  proto._stepRifeTier.call(stub, 30, 33.3, 20, '原画档尝试降档');
  assert.equal(stub._rifeTierIdx, 0, '_stepRifeTier 对原画档 no-op');
  delete R.ctx.HdrRife;

  // reset（切画质档/改设置）解除 starved 与全部 P0-C 状态
  stub._rifeTierUpTried = true;
  stub._rifeTierUpBan = true;
  stub._rifeTierLatchedByMiss = true;
  stub._rifeMissWinTimes = [now];
  stub._rifeCleanAt = now - 1000;
  stub._rifeMissMid = 9;
  stub._rifeMissBurstCount = 9;
  stub._rifeDrawWasMiss = true;
  proto._resetRifeState.call(stub);
  assert.equal(stub._rifeSlotStarved, false, 'reset 解除 starved');
  assert.equal(stub._rifePairSeen, false, 'reset 后重新等待首对发布');
  assert.equal(stub._rifeTierLatchedByMiss, false);
  assert.equal(stub._rifeTierUpTried, false);
  assert.equal(stub._rifeTierUpBan, false);
  assert.equal(stub._rifeMissWinTimes.length, 0);
  assert.equal(stub._rifeCleanAt, 0);
  assert.equal(stub._rifeMissMid, 0);
  assert.equal(stub._rifeMissBurstCount, 0, 'reset 清缺席事件段计数');
  assert.equal(stub._rifeDrawWasMiss, false);
  assert.equal(stub._rifeMissAtHealth, 0);
  assert.equal(stub._drawFpsNow, 0);
  assert.equal(stub._rifeTierIdx, 0);
  R.ctx.performance.now = () => 0;
});

test('2.2.36（P0-C）行为：_notePresentPressure 改用真实绘制节拍 _drawFpsNow，低持续 2s + gpu>4ms → 降档', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  let now = 300000;
  R.ctx.performance.now = () => now;

  const make = (over) => makeStub(R, Object.assign({
    settings: { frameInterpolation: 2, rifeMultiplier: 2 },
    _srcFps: 30, _cbFps: 30,
    _rifeOutFps: 60,   // ★ 2026-12-23（P0-A）：压力目标改壁钟输出目标（_rifeOutFps）
    _rifeGpuTimes: [8, 8, 8, 8],
    _drawFpsNow: 30,
  }, over || {}));

  // ① 绘制节拍 30 < 目标 60×0.9：持续 2s 才动作（单次卡顿让 1s 滑窗偏低不误触发）
  const s1 = make();
  proto._notePresentPressure.call(s1);
  now += 500;
  proto._notePresentPressure.call(s1);
  assert.equal(s1._rifeTierIdx, 0, '不足 2s 不降档');
  now += 600;
  proto._notePresentPressure.call(s1);
  assert.equal(s1._rifeTierIdx, 0, '1.1s 仍不降档（单次瞬态卡顿滑窗偏低）');
  now += 600;
  proto._notePresentPressure.call(s1);
  assert.equal(s1._rifeTierIdx, 0, '1.7s 不降档');
  now += 500;
  proto._notePresentPressure.call(s1);
  assert.equal(s1._rifeTierIdx, 1, '绘制节拍持续低 2s+ → 降一档');
  assert.equal(s1._rifeTierLatchedByMiss, true, '走同一降档动作（锁存）');
  assert.equal(s1._rifePresPressSince, 0, '动作后压力计时清零');
  assert.ok(R.logs.some((l) => /RIFE 输入降至/.test(l)), '换档日志');

  // ② 绘制节拍达标（≥54）→ 清零计时不动作
  const s2 = make({ _drawFpsNow: 58 });
  proto._notePresentPressure.call(s2);
  now += 2000;
  proto._notePresentPressure.call(s2);
  assert.equal(s2._rifeTierIdx, 0, '绘制节拍达标不降档');
  assert.equal(s2._rifePresPressSince, 0);

  // ③ gpu 中位 ≤4ms（主管线瓶颈，不是 RIFE）→ 不动作
  const s3 = make({ _rifeGpuTimes: [2, 2, 2, 2] });
  proto._notePresentPressure.call(s3);
  now += 2000;
  proto._notePresentPressure.call(s3);
  assert.equal(s3._rifeTierIdx, 0, 'GPU 开销低时不因绘制节拍降档');

  // ④ 启动期绘制节拍未测出（0）→ 不误判
  const s4 = make({ _drawFpsNow: 0 });
  proto._notePresentPressure.call(s4);
  now += 2000;
  proto._notePresentPressure.call(s4);
  assert.equal(s4._rifeTierIdx, 0, '绘制节拍未知不误降档');

  // ⑤ 原画档不走压力降档（出口只有 miss 窗口 starved）
  const s5 = make({ _rifeTierAdaptive: false });
  proto._notePresentPressure.call(s5);
  now += 2000;
  proto._notePresentPressure.call(s5);
  assert.equal(s5._rifeTierIdx, 0);
  assert.equal(s5._rifeSlotStarved, false);
  R.ctx.performance.now = () => 0;
});

test('2.2.36（P0-C）源码锚点与状态字段', () => {
  assert.ok(videoSrc.includes('_rifeNoteSlotHealth()'), 'miss 窗口健康检查入口');
  assert.ok(videoSrc.includes('this._rifeTierLatchedByMiss = true;'), '降档锁存');
  assert.ok(videoSrc.includes('this._rifeSlotStarved = true;'), '原画档 starved 出口');
  assert.ok(/cleanFor >= 60000 && mid < limit \* 0\.35/.test(videoSrc), '解锁条件 60s + gpu<limit×0.35');
  assert.ok(/this\._rifeTierUpBan = true;/.test(videoSrc), '升后再 miss 永久禁升');
  assert.ok(/if \(!this\._rifeAdaptiveMode\(\)\) return;/.test(videoSrc), '_stepRifeTier 原画档 no-op');
  assert.ok(/_rifeAdaptiveMode\(\) \{[\s\S]{0,200}rifeQualityMode/.test(videoSrc),
    '自适应判断双保险（_rifeTierAdaptive 未初始化时按画质档设置）');
  assert.ok(/!this\._rifePairSeen \|\| this\._rifeWarming/.test(videoSrc),
    '稳态门控：首次建流/预热空队列不算 miss');
  assert.ok(/if \(this\._rifeSlotStarved\) return;/.test(videoSrc), 'starved 后生成入口短路');
  assert.ok(/_rifePresentActive\(\) \{[\s\S]{0,600}!this\._rifeSlotStarved/.test(videoSrc),
    '_rifePresentActive 检查 starved');
  assert.ok(/const drawFps = this\._drawFpsNow \|\| 0;/.test(videoSrc), '压力判定用真实绘制节拍');
  assert.ok(/const missWin = \(this\._rifeMissWinTimes \|\| \[\]\)\.length;/.test(videoSrc),
    '门禁恢复检查 miss 窗口为空');
  assert.ok(/this\._drawFpsNow >= limit - 5|drawFps >= limit - 5/.test(videoSrc),
    '门禁恢复用绘制节拍而非 rAF 口径');
  assert.ok(videoSrc.includes('missWin: (this._rifeMissWinTimes || []).length'), '状态输出 missWin');
  assert.ok(!videoSrc.includes('_rifeLateWinCount'), '旧 2.2.35 滑期窗口已删除');
});

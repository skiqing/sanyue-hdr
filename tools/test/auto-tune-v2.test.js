'use strict';
/**
 * D1 v2 第三步（噪声分驱动的 denoise.strength 决策）测试：
 *   - noiseStrengthForScore 纯函数映射（3~8 → 0.4~0.8，clamp [0.3,0.9]）
 *   - 迟滞：单次读数不动、连续 2 次才动、死区清零
 *   - 只收紧方向写（源变干净不回写）
 *   - 释放：连续 2 次 < lo → 写回默认并移除 applied
 *   - MSE 盲区：nominal 分型 + 噪声读数照样决策（v2 核心增量）
 *   - 所有权：userTouched 免疫；denoise.enabled 用户关闭 → strength 免疫
 *   - 幂等：同 srcKey 同 score 二次调用 changed:false
 *   - 迟滞状态落盘：streak 变化即使字段未变也要写盘（changed:true）
 *   - 账本 v2：normalizeAutoTune 兼容读 v1（只增 noise 字段）
 *   - v1 回归：deband.threshold / hdrPeakNits 路径零改动
 *
 * 注意：computeAutoTune 是纯函数 —— 连击状态靠返回的 next.autoTune 传递，
 * 模拟连续读数必须把上一次的 next 串回下一次输入（chain 辅助）。
 *
 * 运行：node --test tools/test/*.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '../..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function loadShared() {
  const ctx = { console };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(read('src/shared/tone-math.js'), ctx);
  vm.runInContext(read('src/shared/settings-schema.js'), ctx);
  return ctx;
}

const ctx = loadShared();
const S = ctx.HDRSettings;

const swSrc = read('src/background/service-worker.js');

// 造一份带账本的 settings（autoTune 可指定；denoiseEnabled 默认 true —— 与
// 存量测试口径一致，自动开/关的用例显式传 false）
function makeSettings(autoTune, denoiseEnabled) {
  return {
    _version: 19,
    denoise: { enabled: denoiseEnabled !== false, strength: 0.6 },
    deband: { enabled: true, threshold: 0.012 },
    hdrPeakNits: 1000,
    autoTune: autoTune || S.emptyAutoTune(),
  };
}

// 连续读数链：上次的 next 串回下次输入（纯函数的状态传递口径）
function chain(autoTune, denoiseEnabled) {
  let current = makeSettings(autoTune, denoiseEnabled);
  return {
    step(noise, evidence) {
      const r = S.computeAutoTune(current, evidence || {}, noise);
      if (r.next) current = r.next;
      return r;
    },
    get state() { return current; },
  };
}

// 跨 realm 结构比较（vm 上下文对象原型不同，deepEqual 会误报）
function sameMap(actual, expected, label) {
  const aKeys = Object.keys(actual || {}).sort();
  const eKeys = Object.keys(expected || {}).sort();
  assert.deepEqual(aKeys, eKeys, label + ' 键集');
  for (const k of eKeys) {
    assert.deepEqual(actual[k], expected[k], label + '[' + k + ']');
  }
}

// ============ 纯函数映射 ============
test('行为：noiseStrengthForScore 线性内插 + clamp（3→0.4，8→0.8，域外夹紧）', () => {
  const near = (a, b) => Math.abs(a - b) < 1e-9;
  assert.ok(near(S.noiseStrengthForScore(3), 0.4), '下界 3 → 0.4');
  assert.ok(near(S.noiseStrengthForScore(8), 0.8), '上界 8 → 0.8');
  assert.ok(near(S.noiseStrengthForScore(5.5), 0.6), '中点 5.5 → 0.6');
  assert.ok(near(S.noiseStrengthForScore(0), 0.4), '低于下界夹紧到 0.4');
  assert.ok(near(S.noiseStrengthForScore(100), 0.8), '高于上界夹紧到 0.8');
  assert.ok(near(S.noiseStrengthForScore(-5), 0.4), '负分夹紧');
  assert.ok(S.noiseStrengthForScore(4) > 0.4 && S.noiseStrengthForScore(4) < 0.8, '单调递增');
});

// ============ 迟滞 ============
test('行为：迟滞 —— 单次高读数只落盘连击状态不动参数，连续 2 次才写 strength', () => {
  const c = chain();
  const r1 = c.step({ srcKey: 'a.mp4', score: 4 });
  assert.equal(r1.changed, true, '连击 0→1 是状态变化，要落盘（否则第二次永远从 0 开始）');
  assert.equal(r1.applied['denoise.strength'], undefined, '连击 1 不动参数');
  assert.equal(c.state.denoise.strength, 0.6, '现值未变');
  assert.equal(c.state.autoTune.noise.hiStreak, 1, '连击记到 1');
  const r2 = c.step({ srcKey: 'a.mp4', score: 4 });
  assert.equal(r2.changed, true, '连击 2 → 写盘');
  assert.ok(Math.abs(r2.applied['denoise.strength'].value - 0.48) < 1e-9, 'score 4 → strength 0.48');
  assert.equal(r2.previous['denoise.strength'], 0.6, 'previous 记录旧值（撤销用）');
  assert.ok(Math.abs(c.state.denoise.strength - 0.48) < 1e-9, '链上状态更新');
});

test('行为：死区（lo ≤ score ≤ hi）连击清零，不动参数', () => {
  const c = chain();
  c.step({ srcKey: 'a.mp4', score: 4 });   // hiStreak 1
  const r = c.step({ srcKey: 'a.mp4', score: 2 });  // 死区：清零
  assert.equal(r.changed, true, '连击状态变化要落盘');
  assert.equal(r.applied['denoise.strength'], undefined, '死区不动参数');
  assert.equal(c.state.autoTune.noise.hiStreak, 0, 'hiStreak 清零');
  // 死区之后重新累计：又要 2 次才动
  c.step({ srcKey: 'a.mp4', score: 4 });
  const r2 = c.step({ srcKey: 'a.mp4', score: 4 });
  assert.ok(Math.abs(r2.applied['denoise.strength'].value - 0.48) < 1e-9, '死区清零后重新累计 2 次 → 写');
});

test('行为：换源清零连击 —— 新 srcKey 的「连续」从头数', () => {
  const c = chain();
  c.step({ srcKey: 'a.mp4', score: 4 });   // a 源连击 1
  const r = c.step({ srcKey: 'b.mp4', score: 4 });  // 换源：清零再 +1
  assert.equal(r.changed, true, '换源连击清零 = 状态变化，要落盘');
  assert.equal(c.state.autoTune.noise.hiStreak, 1, '新源连击从 1 重新数');
  assert.equal(r.applied['denoise.strength'], undefined, '新源首读不动参数');
});

// ============ 只收紧方向 ============
test('行为：源变干净（target < 现值）不回写 —— 反向误伤防护', () => {
  const c = chain();
  c.step({ srcKey: 'a.mp4', score: 8 });
  const r1 = c.step({ srcKey: 'a.mp4', score: 8 });
  assert.ok(Math.abs(r1.applied['denoise.strength'].value - 0.8) < 1e-9, '收紧到 0.8');
  // 源变干净但仍在 hi 之上：target 0.4 < 现值 0.8 → 不回写
  const r2 = c.step({ srcKey: 'a.mp4', score: 3.5 });
  assert.equal(r2.applied['denoise.strength'], undefined, '不得回写');
  assert.equal(c.state.denoise.strength, 0.8, '现值保持 0.8');
  assert.ok(r2.skipped.some((x) => x.includes('源变干净')), '跳过原因记录');
});

// ============ 释放 ============
test('行为：连续 2 次 < lo → strength 写回默认并移除 applied', () => {
  const c = chain();
  c.step({ srcKey: 'a.mp4', score: 8 });
  c.step({ srcKey: 'a.mp4', score: 8 });   // 收紧到 0.8
  const r1 = c.step({ srcKey: 'a.mp4', score: 0.8 });  // lo 之下连击 1
  assert.equal(r1.changed, true, '连击 1 落盘');
  const r2 = c.step({ srcKey: 'a.mp4', score: 0.8 });  // 连击 2 → 释放
  assert.equal(r2.applied['denoise.strength'], undefined, 'applied 不再持有该字段');
  assert.equal(c.state.denoise.strength, 0.6, '写回 schema 默认 0.6');
  assert.equal(c.state.autoTune.applied['denoise.strength'], undefined,
    '账本 applied 也移除（字段回到「从未写过」状态）');
  assert.equal(r2.previous['denoise.strength'], 0.8, 'previous 留撤销线索');
});

// ============ MSE 盲区（v2 核心增量） ============
test('行为：nominal 分型 + 噪声读数照样决策 —— MSE/跨源盲区修复', () => {
  const c = chain();
  // evidence 传空 = 码率不可知（MSE/YouTube），classifySource → nominal
  const r1 = c.step({ srcKey: 'youtube', score: 5 }, {});
  assert.equal(r1.classification.id, 'nominal', '码率证据不可得 → nominal');
  assert.equal(r1.applied['denoise.strength'], undefined, '首读连击 1 不动参数');
  const r2 = c.step({ srcKey: 'youtube', score: 5 }, {});
  assert.ok(Math.abs(r2.applied['denoise.strength'].value - 0.56) < 1e-9, 'score 5 → 0.56；nominal 不挡噪声决策（v2 核心增量）');
});

test('行为：noise 缺省 / 非法读数 → 零动作（正向证据原则延伸）', () => {
  for (const noise of [null, undefined, {}, { srcKey: 'a' }, { srcKey: 'a', score: NaN },
    { srcKey: 'a', score: '4' }, { srcKey: 'a', score: Infinity }]) {
    const c = chain();
    const r = c.step(noise);
    assert.equal(r.changed, false, JSON.stringify(noise) + ' → 不动');
    assert.equal(r.next, null, '不产出 next');
  }
});

// ============ 总开关（自动开 / 自动关） ============
// 背景：只写 strength 不写 enabled 时参数没有消费者 —— 账本记「已调参」而画面
// 毫无变化，诊断面板还会显示「源噪声 → 去噪」，与 popup 的开关状态互相打架。
test('行为：默认关 + 连续高噪声 → 自动开启前置去噪，并在同一事务里收紧强度', () => {
  const c = chain(null, false);
  const r1 = c.step({ srcKey: 'a.mp4', score: 5 });
  assert.equal(r1.changed, true, '连击 1 落盘');
  assert.equal(c.state.denoise.enabled, false, '单次读数不动开关（迟滞同样适用于开关）');
  const r2 = c.step({ srcKey: 'a.mp4', score: 5 });
  assert.equal(c.state.denoise.enabled, true, '连击 2 → 自动开');
  const own = r2.applied['denoise.enabled'];
  assert.equal(own && own.value, true, '账本记录开关是我们开的（撤销/释放的依据）');
  assert.equal(own && own.srcKey, 'a.mp4', '账本带源键（换源后可追溯）');
  assert.ok(Math.abs(c.state.denoise.strength - 0.56) < 1e-9, '同一次写盘里 strength 一起到位');
  assert.ok(r2.warnings.some((w) => w.includes('自动开启')), '告警留痕');
});

test('行为：用户碰过总开关 → 永不自动开；未开启时 strength 跳过（无消费者）', () => {
  const c = chain({ ...S.emptyAutoTune(), userTouched: { 'denoise.enabled': true } }, false);
  c.step({ srcKey: 'a.mp4', score: 8 });
  const r = c.step({ srcKey: 'a.mp4', score: 8 });
  assert.equal(c.state.denoise.enabled, false, '开关不动');
  assert.equal(r.applied['denoise.strength'], undefined, '未开启不写强度');
  assert.ok(r.skipped.some((x) => x.includes('前置去噪未开启')), '跳过原因可解释');
});

test('行为：源变干净 → 自动开的开关一并收起，强度回默认', () => {
  const c = chain(null, false);
  c.step({ srcKey: 'a.mp4', score: 8 });
  c.step({ srcKey: 'a.mp4', score: 8 });   // 开 + 0.8
  assert.equal(c.state.denoise.enabled, true, '前置条件：已自动开');
  c.step({ srcKey: 'a.mp4', score: 0.8 });
  const r = c.step({ srcKey: 'a.mp4', score: 0.8 });
  assert.equal(c.state.denoise.enabled, false, '自动开的关回去（干净源零变化）');
  assert.equal(c.state.denoise.strength, 0.6, '强度回 schema 默认');
  assert.equal(c.state.autoTune.applied['denoise.enabled'], undefined, '账本清开关记录');
  assert.equal(c.state.autoTune.applied['denoise.strength'], undefined, '账本清强度记录');
  assert.equal(r.previous['denoise.enabled'], true, 'previous 留撤销线索');
  assert.ok(r.warnings.some((w) => w.includes('关闭')), '告警留痕');
});

test('行为：用户自己开的开关不会被自动关（只收我们开的那一个）', () => {
  const c = chain(null, true);   // 用户手动开：账本里没有 applied['denoise.enabled']
  c.step({ srcKey: 'a.mp4', score: 8 });
  c.step({ srcKey: 'a.mp4', score: 8 });
  assert.equal(c.state.denoise.enabled, true, '收紧强度不动开关');
  c.step({ srcKey: 'a.mp4', score: 0.8 });
  const r2 = c.step({ srcKey: 'a.mp4', score: 0.8 });
  assert.equal(c.state.denoise.enabled, true, '释放时也不动用户自己的开关');
  assert.ok(!r2.warnings.some((w) => w.includes('关闭')), '不产生关闭告警');
  assert.equal(r2.previous['denoise.strength'], 0.8, '强度仍按释放口径留痕');
});

// ============ 所有权 ============
test('行为：userTouched denoise.strength → 永久免疫（用户手调）', () => {
  const c = chain({ ...S.emptyAutoTune(), userTouched: { 'denoise.strength': true } });
  c.step({ srcKey: 'a.mp4', score: 8 });
  const r = c.step({ srcKey: 'a.mp4', score: 8 });
  assert.equal(r.applied['denoise.strength'], undefined, '免疫不写');
  assert.ok(r.skipped.some((x) => x.includes('用户已手调')), '跳过原因记录');
  assert.equal(c.state.denoise.strength, 0.6, '现值不动');
});

test('行为：denoise.enabled 用户关闭 → strength 免疫（SW applyUserDiff 接线）', () => {
  // SW 侧：用户把 denoise.enabled false 传上来 → userTouched['denoise.strength']
  const swBody = swSrc.slice(
    swSrc.indexOf('async function applyUserDiff'),
    swSrc.indexOf('// 写盘 + badge + 广播的共用尾部'));
  assert.match(swBody, /denoiseBefore === true && denoiseAfter === false/,
    '开关 true→false 跳变检测');
  assert.match(swBody, /ledger\.userTouched\['denoise\.strength'\] = true;/,
    '跳变 → strength 免疫');
  // computeAutoTune 侧：userTouched 命中即免疫（autoTuneOwns 已覆盖）
  const c = chain({ ...S.emptyAutoTune(), userTouched: { 'denoise.strength': true } });
  c.step({ srcKey: 'a.mp4', score: 8 });
  const r = c.step({ srcKey: 'a.mp4', score: 8 });
  assert.equal(r.applied['denoise.strength'], undefined, '免疫生效');
});

test('行为：用户动总开关（任一方向）→ D1 不再自动开/关它', () => {
  const swBody = swSrc.slice(
    swSrc.indexOf('async function applyUserDiff'),
    swSrc.indexOf('// 写盘 + badge + 广播的共用尾部'));
  assert.match(swBody, /denoiseBefore !== denoiseAfter/, '任一方向跳变都记所有权');
  assert.match(swBody, /ledger\.userTouched\['denoise\.enabled'\] = true;/,
    '开关所有权落到账本（开的方向也要记，否则干净源上会被自动关掉）');
  // 决策侧：账本里有 userTouched['denoise.enabled'] → 高噪声也不自动开
  const c = chain({ ...S.emptyAutoTune(), userTouched: { 'denoise.enabled': true } }, false);
  c.step({ srcKey: 'a.mp4', score: 8 });
  const r = c.step({ srcKey: 'a.mp4', score: 8 });
  assert.equal(c.state.denoise.enabled, false, '用户开过的开关不被自动改');
  assert.equal(r.applied['denoise.enabled'], undefined, '无开关写入');
});

test('行为：改回默认值归还所有权（与 v1 deband 同口径）', () => {
  // SW applyUserDiff 口径：用户改回默认时 userTouched 与 applied 一起清，
  // 账本就回到「从未写过」状态 → autoTuneOwns 重新放行
  const c = chain({ ...S.emptyAutoTune(), userTouched: { 'denoise.strength': true } });
  c.state.denoise.strength = 0.6; // 用户改回默认（applyUserDiff 会清记录）
  c.state.autoTune.userTouched = {}; // 模拟清记录后的账本
  c.step({ srcKey: 'a.mp4', score: 4 });
  const r = c.step({ srcKey: 'a.mp4', score: 4 });
  assert.ok(Math.abs(r.applied['denoise.strength'].value - 0.48) < 1e-9, '所有权归还后可重新自动写');
});

// ============ 幂等 ============
test('行为：幂等 —— 同 srcKey 同 score 状态稳定后 changed:false', () => {
  const c = chain();
  c.step({ srcKey: 'a.mp4', score: 4 });
  const r1 = c.step({ srcKey: 'a.mp4', score: 4 });
  assert.ok(Math.abs(r1.applied['denoise.strength'].value - 0.48) < 1e-9, '首次写');
  // 状态已稳定（streak 封顶不再变化）+ 已是目标值 → 幂等
  const r2 = c.step({ srcKey: 'a.mp4', score: 4 });
  assert.equal(r2.changed, false, '同状态同读数 → 幂等（已是目标值）');
  assert.equal(r2.applied['denoise.strength'], undefined, '不重复写 applied');
});

// ============ 账本 v2 ============
test('行为：账本 v2 —— normalizeAutoTune 兼容读 v1（只增 noise 字段不重排）', () => {
  const v1 = { version: 1, enabled: true, applied: {}, previous: {}, userTouched: {} };
  const n1 = S.normalizeAutoTune(v1);
  assert.equal(n1.version, 2, 'v1 读入后升 v2');
  sameMap(n1.applied, {}, 'v1 的 applied 保留');
  sameMap(n1.userTouched, {}, 'v1 的 userTouched 保留');
  assert.equal(n1.noise.hiStreak, 0, 'v1 无 noise → 从零开始');
  // v2 往返
  const v2 = { version: 2, enabled: false, applied: {}, previous: {}, userTouched: {},
    noise: { srcKey: 'a.mp4', hiStreak: 2, loStreak: 0 } };
  const n2 = S.normalizeAutoTune(v2);
  assert.equal(n2.enabled, false, 'enabled 保留');
  assert.equal(n2.noise.hiStreak, 2, 'noise 状态保留');
  assert.equal(n2.noise.srcKey, 'a.mp4', 'srcKey 保留');
  // 脏数据防护
  const dirty = S.normalizeAutoTune({ version: 2, noise: { srcKey: 'x'.repeat(200), hiStreak: -3, loStreak: 1e9 } });
  assert.equal(dirty.noise.srcKey.length, 96, 'srcKey 截断');
  assert.equal(dirty.noise.hiStreak, 0, '负 streak 归零');
  assert.equal(dirty.noise.loStreak, 99, 'streak 封顶 99');
  assert.equal(S.normalizeAutoTune({ version: 99 }).version, 2, '未知版本 → 从头来');
});

// ============ v1 回归 ============
test('行为：v1 回归 —— deband.threshold / hdrPeakNits 路径零改动', () => {
  // lowBitrate → deband 收紧
  const c1 = chain();
  const r1 = c1.step(null, {
    srcKey: 'a.mp4', bitrate: { kbps: 2000, tier: '1080p', lineKbps: 4000, low: true },
  });
  assert.equal(r1.changed, true, 'v1 低码率路径仍工作');
  assert.equal(r1.applied['deband.threshold'].value, 0.008, '2000/4000 → 0.008');
  // 噪声读数与 v1 同时到达：两条路径互不干扰（噪声需两次读数，先验证 v1 写入不受影响）
  const c2 = chain();
  const r2 = c2.step({ srcKey: 'a.mp4', score: 4 }, {
    srcKey: 'a.mp4', bitrate: { kbps: 2000, tier: '1080p', lineKbps: 4000, low: true },
  });
  assert.equal(r2.applied['deband.threshold'].value, 0.008, 'v1 写入不受噪声分支影响');
  const r2b = c2.step({ srcKey: 'a.mp4', score: 4 }, {
    srcKey: 'a.mp4', bitrate: { kbps: 2000, tier: '1080p', lineKbps: 4000, low: true },
  });
  assert.ok(Math.abs(r2b.applied['denoise.strength'].value - 0.48) < 1e-9, '噪声写入不受 v1 影响');
  // hdrScreenMissingPeak
  const c3 = chain();
  c3.state.hdrPeakNits = NaN;
  const r3 = c3.step(null, { hdrDisplay: true, peakMissing: true });
  assert.equal(r3.applied.hdrPeakNits.value, 1000, 'v1 HDR 修复路径仍工作');
});

test('行为：自动调参总开关关闭 → 噪声分支也不动', () => {
  const c = chain({ ...S.emptyAutoTune(), enabled: false });
  const r = c.step({ srcKey: 'a.mp4', score: 8 });
  assert.equal(r.changed, false, '总开关一票否决');
  assert.equal(r.reason, '自动调参已关闭');
});

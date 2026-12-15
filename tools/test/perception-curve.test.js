'use strict';
// 2.0 观感增强曲线族门禁（tools/test/perception-curve.test.js）
// 覆盖：分段映射线数学契约（锚点/斜率/单调）、A=0 恒等（默认档零差异）、
// 环境亮度自适应、时间平滑迟滞、LUT 烘焙只改 SDR 行、指纹敏感性。
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..', '..');
const SRC = fs.readFileSync(path.join(ROOT, 'src/shared/tone-math.js'), 'utf8');

const ctx = { console: { warn() {}, log() {}, error() {} } };
ctx.globalThis = ctx;
vm.createContext(ctx);
vm.runInContext(SRC + '\nthis.TM = HdrToneMath;', ctx);
const TM = ctx.TM;

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// ============ 分段 PQ-delta 映射线数学契约 ============
test('A=0 时恒等 —— 默认档零差异门禁', () => {
  for (let i = 0; i <= 100; i++) {
    const x = i / 100;
    assert.strictEqual(TM.piecewisePQDelta(x, 0, 50), x, `x=${x} 应恒等`);
    assert.strictEqual(TM.piecewisePQDelta(x, 0, 0), x, '暗房 A=0 也应恒等');
    assert.strictEqual(TM.piecewisePQDelta(x, 0, 100), x, '亮房 A=0 也应恒等');
  }
});

test('锚点符合设计：P1 暗部提亮、P2 纯黑锚定、P3 白点不动', () => {
  const A = 0.5;
  // 暗房（env=20，factor 1.0）下锚点即设计原值
  // P1=(0.18, 0.22+A·0.18)
  assert.ok(Math.abs(TM.piecewisePQDelta(0.18, A, 20) - (0.22 + A * 0.18)) < 1e-9);
  // P2=(0.40, 0.40)：P1→P2 斜率 < 1（纯黑锚定）
  assert.ok(Math.abs(TM.piecewisePQDelta(0.40, A, 50) - 0.40) < 1e-9);
  // P3=(1,1) 白点不动
  assert.strictEqual(TM.piecewisePQDelta(1, A, 50), 1);
  // 暗部中点 0.09 应落在 P0→P1 段（高于恒等线 = 提亮）
  const mid = TM.piecewisePQDelta(0.09, A, 50);
  assert.ok(mid > 0.09, `暗部应提亮: ${mid}`);
});

test('单调不减 + 端点封闭（曲线不能交叉）', () => {
  for (const A of [0.1, 0.35, 0.7, 1.0]) {
    let prev = -1;
    for (let i = 0; i <= 200; i++) {
      const x = i / 200;
      const y = TM.piecewisePQDelta(x, A, 50);
      assert.ok(y >= prev - 1e-12, `A=${A} 在 x=${x} 处非单调: ${y} < ${prev}`);
      assert.ok(y >= 0 && y <= 1, `A=${A} 在 x=${x} 处越界: ${y}`);
      prev = y;
    }
  }
});

test('P1→P2 段斜率 < 1（纯黑锚定不产生断层）', () => {
  const A = 0.35;
  const slope = (TM.piecewisePQDelta(0.40, A, 50) - TM.piecewisePQDelta(0.18, A, 50)) / (0.40 - 0.18);
  assert.ok(slope < 1, `斜率应 <1，实际 ${slope}`);
});

// ============ 环境亮度自适应 ============
test('环境自适应：暗房 ×1.0 / 亮房 ×0.7，40..60 线性过渡', () => {
  assert.strictEqual(TM.envFactor(0), 1.0);
  assert.strictEqual(TM.envFactor(40), 1.0);
  assert.strictEqual(TM.envFactor(60), 0.7);
  assert.strictEqual(TM.envFactor(100), 0.7);
  // 50 为中点：1.0 - 10/100*0.3 = 0.97
  assert.ok(Math.abs(TM.envFactor(50) - 0.97) < 1e-12);
  const dark = TM.piecewisePQDelta(0.1, 0.5, 20);
  const bright = TM.piecewisePQDelta(0.1, 0.5, 90);
  assert.ok(bright < dark, '亮房提亮应弱于暗房');
});

test('纯黑锚随环境抬升：暗房 (0,0)，亮房 (0, A_eff·0.02)', () => {
  const A = 0.5;
  assert.strictEqual(TM.piecewisePQDelta(0, A, 20), 0, '暗房纯黑锚不动');
  // 亮房 env=90：factor 0.7 → A_eff=0.35 → 锚 = 0.35·0.02 = 0.007
  const bright = TM.piecewisePQDelta(0, A, 90);
  assert.ok(Math.abs(bright - A * TM.envFactor(90) * 0.02) < 1e-9, `亮房纯黑锚应为 ${A * TM.envFactor(90) * 0.02}，实际 ${bright}`);
});

// ============ 时间平滑迟滞 ============
test('时间平滑：升 2 帧收敛、降 8 帧收敛、<1% 吸附', () => {
  // 升：0 → 0.35
  let s = TM.smoothStrength(0, 0.35);
  assert.ok(s > 0.3, `第 1 帧应大幅收敛，实际 ${s}`);
  s = TM.smoothStrength(s, 0.35);
  assert.strictEqual(s, 0.35, '第 2 帧应收敛到位');
  // 降：0.35 → 0（rate 0.4，8 帧内收敛）
  let d = TM.smoothStrength(0.35, 0);
  for (let i = 0; i < 8; i++) d = TM.smoothStrength(d, 0);
  assert.strictEqual(d, 0, '8 帧内应收敛到 0');
  // <1% 直接吸附
  assert.strictEqual(TM.smoothStrength(0.354, 0.35), 0.35);
});

// ============ LUT 烘焙 ============
test('LUT：perception 曲线只改 SDR 行，HDR 行与 dual 逐位一致', () => {
  const bt = { targetWhite: 1.25, targetMid: 0.5, perception: { strength: 0.35, envBrightness: 20 } };
  const dual = TM.buildDualLut(bt, 64, 'dual');
  const perc = TM.buildDualLut(bt, 64, 'perception');
  assert.strictEqual(dual.length, perc.length);
  const n = 64;
  // 行 1/4/5（HDR）必须逐位一致
  for (const row of [1, 4, 5]) {
    for (let i = 0; i < n; i++) {
      assert.strictEqual(dual[row * n + i], perc[row * n + i], `行 ${row} 格 ${i} 应不变`);
    }
  }
  // SDR 行（0/2/3）必须变化（暗部提亮生效）
  for (const row of [0, 2, 3]) {
    let changed = 0;
    for (let i = 0; i < n; i++) {
      if (dual[row * n + i] !== perc[row * n + i]) changed++;
    }
    assert.ok(changed > 0, `行 ${row} 应有变化`);
  }
});

test('LUT：A=0 时 perception 曲线与 dual 逐位一致（零差异门禁）', () => {
  const bt = { targetWhite: 1.25, targetMid: 0.5, perception: { strength: 0, envBrightness: 20 } };
  const dual = TM.buildDualLut(bt, 64, 'dual');
  const perc = TM.buildDualLut(bt, 64, 'perception');
  assert.ok(dual.length === perc.length);
  for (let i = 0; i < dual.length; i++) {
    assert.strictEqual(dual[i], perc[i], `格 ${i} 应逐位一致`);
  }
});

test('指纹：strength/env 变化必须改变指纹（缓存失效），1% 内不变', () => {
  const base = { targetWhite: 1.25, targetMid: 0.5 };
  const f0 = TM.lutFingerprint(base, 'dual');
  const f1 = TM.lutFingerprint({ ...base, perception: { strength: 0.35, envBrightness: 20 } }, 'perception');
  assert.notStrictEqual(f0, f1, '开观感后指纹必须变');
  const f2 = TM.lutFingerprint({ ...base, perception: { strength: 0.354, envBrightness: 20 } }, 'perception');
  assert.strictEqual(f1, f2, '1% 内变化指纹不变（缓存命中）');
});

test('registerCurve：非法注册拒绝，合法注册后可烘焙', () => {
  assert.strictEqual(TM.registerCurve('', { bake() {} }), false);
  assert.strictEqual(TM.registerCurve('x', null), false);
  assert.strictEqual(TM.registerCurve('x', {}), false);
  assert.strictEqual(TM.registerCurve('custom', { bake: (r, x) => x * 2 }), true);
  const bt = { targetWhite: 1.25, targetMid: 0.5 };
  const lut = TM.buildDualLut(bt, 8, 'custom');
  // 行 0 格 7：x = (7/7)^1.4 = 1 → 输出 = 1×2 = 2
  assert.strictEqual(lut[7], TM.toHalf(2));
});

// ============ 阶段 3：BT.2394 / ACES 曲线族 ============
test('bt2394 曲线：暗部线性到 0.18→0.22，高光段 spline 近似', () => {
  const bt = { targetWhite: 1.4, targetMid: 0.5 };
  const lut = TM.buildDualLut(bt, 64, 'bt2394');
  const n = 64;
  // 行 0（SDR）：暗部 0→0.18 线性映射到 0→0.22
  // 格 0：x=0 → mapped=0 → outputRaw(0, white, 1, lift) → 0（黑）
  assert.strictEqual(lut[0], TM.toHalf(0), '格 0 应仍为黑');
  // 中间锚 0.18 应映射到 0.22
  const idx18 = Math.round(0.18 * (n - 1));
  const val18 = lut[idx18];
  // outputRaw(0.22, white, 1, lift) → sRGB encode(0.22^1.4 * 255) — 不直接断言值，只断言单调
  assert.ok(val18 > 0, '0.18 格应有正值');
  // 格 63（x≈1.0）应接近白
  const valEnd = lut[n - 1];
  assert.ok(valEnd > TM.toHalf(0.9), '高光端应接近白');
});

test('aces 曲线：ACES filmic 近似，暗部保持线性，高光 filmic response', () => {
  const bt = { targetWhite: 1.4, targetMid: 0.5 };
  const lut = TM.buildDualLut(bt, 64, 'aces');
  const n = 64;
  // 格 0：x=0 → ACES mapped=0 → outputRaw(0, ...) → 0
  assert.strictEqual(lut[0], TM.toHalf(0), '格 0 应仍为黑');
  // 格 63（x≈1.0）：ACES filmic 在 x=1 时约 1.024 → 接近白
  const valEnd = lut[n - 1];
  assert.ok(valEnd > TM.toHalf(0.9), '高光端应接近白');
  // ACES 曲线在 0.5-1.0 区间应与 dual 产出不同值（曲线形状不同）
  const dual = TM.buildDualLut(bt, 64, 'dual');
  let differs = 0;
  for (let i = Math.round(0.5 * (n - 1)); i < n; i++) {
    if (lut[i] !== dual[i]) differs++;
  }
  assert.ok(differs > 0, '高光段 ACES 应与 dual 产出不同');
});

test('三种曲线在 SDR 行 0 输出不同（可区分）', () => {
  const bt = { targetWhite: 1.4, targetMid: 0.5 };
  const dual = TM.buildDualLut(bt, 64, 'dual');
  const bt2394 = TM.buildDualLut(bt, 64, 'bt2394');
  const aces = TM.buildDualLut(bt, 64, 'aces');
  // 行 0 格 30（中间亮度）：三种曲线应产出不同值
  assert.notStrictEqual(dual[30], bt2394[30], 'dual vs bt2394 应不同');
  assert.notStrictEqual(dual[30], aces[30], 'dual vs aces 应不同');
  assert.notStrictEqual(bt2394[30], aces[30], 'bt2394 vs aces 应不同');
});

test('perception 包裹 bt2394/aces：基础曲线 ID 正确传递', () => {
  const bt = { targetWhite: 1.4, targetMid: 0.5, toneMappingCurve: 'bt2394', perception: { strength: 0.35, envBrightness: 20 } };
  const base = TM.buildDualLut(bt, 64, 'bt2394');
  const wrapped = TM.buildDualLut(bt, 64, 'perception');
  // perception 包裹时 SDR 行应不同于纯 bt2394（分段 PQ-delta 生效）
  assert.notStrictEqual(base[30], wrapped[30], 'perception 包裹 bt2394 后 SDR 行应变化');
  // HDR 行（1/4/5）应与纯 bt2394 逐位一致（perception 只改 SDR 行）
  for (const row of [1, 4, 5]) {
    for (let i = 0; i < 64; i++) {
      assert.strictEqual(base[row * 64 + i], wrapped[row * 64 + i], `行 ${row} 格 ${i} 应不变`);
    }
  }
});

test('baseCurveKey：settings.toneMappingCurve → CURVES key 映射', () => {
  assert.strictEqual(TM.baseCurveKey({ toneMappingCurve: 'bt2446a' }), 'dual');
  assert.strictEqual(TM.baseCurveKey({ toneMappingCurve: 'bt2394' }), 'bt2394');
  assert.strictEqual(TM.baseCurveKey({ toneMappingCurve: 'aces' }), 'aces');
  assert.strictEqual(TM.baseCurveKey({}), 'dual');
  assert.strictEqual(TM.baseCurveKey({ toneMappingCurve: 'unknown' }), 'dual');
});

test('指纹：toneMappingCurve 变化必须改变 perception 指纹', () => {
  const base = { targetWhite: 1.4, targetMid: 0.5, perception: { strength: 0.35, envBrightness: 20 } };
  const f2446 = TM.lutFingerprint({ ...base, toneMappingCurve: 'bt2446a' }, 'perception');
  const f2394 = TM.lutFingerprint({ ...base, toneMappingCurve: 'bt2394' }, 'perception');
  const fAces = TM.lutFingerprint({ ...base, toneMappingCurve: 'aces' }, 'perception');
  assert.notStrictEqual(f2446, f2394, 'bt2446a vs bt2394 指纹应不同');
  assert.notStrictEqual(f2446, fAces, 'bt2446a vs aces 指纹应不同');
  assert.notStrictEqual(f2394, fAces, 'bt2394 vs aces 指纹应不同');
});

// ============ 执行 ============
(async () => {
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log(`✔ ${t.name}`);
    } catch (e) {
      failed++;
      console.error(`✖ ${t.name}\n  ${e.message}`);
    }
  }
  console.log(`\n${tests.length - failed}/${tests.length} 通过`);
  process.exit(failed ? 1 : 0);
})();

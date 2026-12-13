'use strict';
/**
 * 1.7.0 暗部细节：区间提亮 + 黑点回压（纯 Node，不需要 GPU）。
 *
 * 这套断言的形状是「锚」，不是「像不像」：区间处理的失败方式很具体 ——
 * 提亮越界把纯黑抬灰、或把中高调一起拉动。所以每条锚都写成可数值判定的式子，
 * 并且用同一条曲线同时验证「关掉 = 逐位等价现状」，保证默认档可回退。
 *
 * 曲线（见 docs/shadow-detail-optimization-plan.md §1.2）：
 *   b(x) = 1 - smoothstep(0.03, 0.09, x)
 *   w(x) = smoothstep(0.05, 0.10, x) * (1 - smoothstep(0.14, 0.34, x))
 *   f(x) = max( (base(x) - (base(x) - x) * b(x)) * (1 + amount * w(x)), 0 )
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const { HdrToneMath, HDRSettings } = (() => {
  const ctx = { console };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(read('src/shared/tone-math.js'), ctx);
  vm.runInContext(read('src/shared/settings-schema.js'), ctx);
  return { HdrToneMath: ctx.HdrToneMath, HDRSettings: ctx.HDRSettings };
})();

// 默认档：bt2446a、白点 1.4、中调 0.50；8bit 画布解析后 white 会被收敛到 1.25
const TG = HdrToneMath.resolveTargets({ targetWhite: 1.4, targetMid: 0.5 }, false);
const AMOUNT = HDRSettings.DEFAULT_SETTINGS.shadowDetail.liftAmount;
const ON = { enabled: true, liftAmount: AMOUNT };

const base = (x) => HdrToneMath.outputRaw(x, TG.white, 1.0, TG.lift);
const withSd = (x, opts = ON) => HdrToneMath.outputRaw(x, TG.white, 1.0, TG.lift, opts);
// 编码域 0..1 ↔ 8bit 码值
const codes = (v) => v * 255;

test('暗部 等价：enabled=false 与 1.6.x 逐位相同（256 点无一处偏移）', () => {
  for (let i = 0; i <= 255; i++) {
    const x = i / 255;
    assert.equal(withSd(x, { enabled: false, liftAmount: AMOUNT }), base(x),
      'x=' + x + ' 处关掉开关仍改变了画面 —— 默认档就不能回退了');
  }
  // amount=0 也必须是恒等（防止 UI 把滑块拉到 0 却仍生效）
  assert.equal(withSd(0.12, { enabled: true, liftAmount: 0 }), base(0.12));
});

test('暗部 黑点锚：0~3% 输出等于输入（±2 码），5% 处 ≤3 码', () => {
  for (const x of [0, 0.005, 0.01, 0.02, 0.03]) {
    assert.ok(Math.abs(codes(withSd(x)) - codes(x)) <= 2,
      'x=' + x + ' 输出 ' + codes(withSd(x)).toFixed(1) + ' 码，输入 ' + codes(x).toFixed(1) + ' 码');
  }
  assert.ok(Math.abs(codes(withSd(0.05)) - codes(0.05)) <= 3,
    '5% 处回压不足：' + codes(withSd(0.05)).toFixed(1) + ' vs ' + codes(0.05).toFixed(1));
  // 对照：现状曲线在这个区间是明显发灰的（否则这条锚没有意义）
  assert.ok(codes(base(0.05)) - codes(0.05) > 5,
    '现状 0.05 处偏差只有 ' + (codes(base(0.05)) - codes(0.05)).toFixed(1) + ' 码，锚失去意义');
});

test('暗部 上锚：x ≥ 0.34 与现状逐位相同（含 0.40 / 0.50 / 0.70 / 1.0）', () => {
  for (const x of [0.34, 0.4, 0.5, 0.7, 0.85, 1.0]) {
    assert.equal(withSd(x), base(x), 'x=' + x + ' 被暗部处理牵引了（中高调必须零影响）');
  }
});

test('暗部 斜率锚：x ≥ 0.34 相对斜率 = 1（±1e-3）；0.10~0.18 必须 > 1', () => {
  const h = 1e-4;
  const slopeRatio = (x) => {
    const dNew = (withSd(x + h) - withSd(x - h)) / (2 * h);
    const dBase = (base(x + h) - base(x - h)) / (2 * h);
    return dNew / dBase;
  };
  for (const x of [0.34, 0.45, 0.6, 0.8]) {
    assert.ok(Math.abs(slopeRatio(x) - 1) <= 1e-3,
      'x=' + x + ' 斜率比 ' + slopeRatio(x).toFixed(4) + '（应为 1）');
  }
  // 提亮区必须「增对比」，不是「整体平移」——这是它与加性方案的分水岭
  const boost = slopeRatio(0.13);
  assert.ok(boost >= 1 + 0.5 * AMOUNT,
    '暗部斜率只放大 ' + boost.toFixed(2) + ' 倍，低于 1+0.5·amount=' + (1 + 0.5 * AMOUNT).toFixed(2));
});

test('暗部 单调：全区间严格递增（窗参数配错会在这里先红）', () => {
  let prev = withSd(0);
  for (let i = 1; i <= 255; i++) {
    const v = withSd(i / 255);
    assert.ok(v > prev, 'x=' + (i / 255) + ' 处不再单调（' + prev + ' → ' + v + '）');
    prev = v;
  }
});

test('暗部 强度边界：amount 取上限 0.6 时锚点仍成立（不能只测默认值）', () => {
  const max = { enabled: true, liftAmount: 0.6 };
  assert.ok(Math.abs(codes(withSd(0.02, max)) - codes(0.02)) <= 2, '上限档黑点被抬起');
  assert.equal(withSd(0.5, max), base(0.5), '上限档中调被牵引');
  // 峰值提亮不该夸张：默认档在 0.17 附近约 +14 码，上限档 ≤ +30 码
  let peak = 0;
  for (let i = 0; i <= 255; i++) {
    const x = i / 255;
    peak = Math.max(peak, codes(withSd(x, max)) - codes(base(x)));
  }
  assert.ok(peak <= 30, '上限档峰值 +' + peak.toFixed(1) + ' 码，超出预期（>30 会明显破坏层次）');
});

test('暗部 LUT：六行都走新口径，指纹随 amount 变化', () => {
  const n = 64;
  const off = HdrToneMath.buildDualLut({ targetWhite: 1.4, targetMid: 0.5 }, n, { enabled: false, liftAmount: 0 });
  const on = HdrToneMath.buildDualLut({ targetWhite: 1.4, targetMid: 0.5 }, n, ON);
  assert.equal(off.length, n * 6, 'LUT 必须是 6 行');
  assert.equal(on.length, n * 6);

  // 六行都必须与「关掉」不同（漏掉某一行 = 8bit 与 16float 口径分叉）
  for (let row = 0; row < 6; row++) {
    const seg = (buf) => Array.from(buf.slice(row * n, (row + 1) * n));
    assert.notEqual(JSON.stringify(seg(on)), JSON.stringify(seg(off)),
      '第 ' + row + ' 行没有应用暗部处理（两套画布/双层会分叉）');
  }

  const fpOff = HdrToneMath.lutFingerprint({ targetWhite: 1.4, targetMid: 0.5 }, { enabled: false });
  const fpOn = HdrToneMath.lutFingerprint({ targetWhite: 1.4, targetMid: 0.5 }, ON);
  const fpOn2 = HdrToneMath.lutFingerprint({ targetWhite: 1.4, targetMid: 0.5 }, { enabled: true, liftAmount: 0.5 });
  assert.notEqual(fpOff, fpOn, '指纹没纳入 enabled —— 改了开关会复用旧 LUT');
  assert.notEqual(fpOn, fpOn2, '指纹没纳入 amount —— 拖滑块不会重建 LUT');
  assert.equal(HdrToneMath.lutFingerprint({ targetWhite: 1.4, targetMid: 0.5 }, null),
    fpOff, 'shadowDetail 缺失时必须等价于关闭（旧存储/旧快照）');
});

test('暗部 设置：默认开、false 能存能读、脏值与越界值被夹紧', () => {
  const D = HDRSettings.DEFAULT_SETTINGS.shadowDetail;
  assert.equal(D.enabled, true, '默认必须是开（方案 C）');
  assert.equal(D.liftAmount, 0.3);
  assert.equal(HDRSettings.normalizeSettings({}).shadowDetail.enabled, true);
  assert.equal(HDRSettings.normalizeSettings({ shadowDetail: { enabled: false } }).shadowDetail.enabled,
    false, 'false 被丢弃 = 开关关不掉（F9 的老毛病）');
  assert.equal(HDRSettings.normalizeSettings({ shadowDetail: { enabled: 'no' } }).shadowDetail.enabled, true,
    '脏值不该把开关关掉');
  assert.equal(HDRSettings.normalizeSettings({ shadowDetail: { liftAmount: 9 } }).shadowDetail.liftAmount, 0.6);
  assert.equal(HDRSettings.normalizeSettings({ shadowDetail: { liftAmount: -1 } }).shadowDetail.liftAmount, 0);
  // 幂等
  const once = HDRSettings.normalizeSettings({ shadowDetail: { enabled: false, liftAmount: 0.2 } });
  assert.equal(HDRSettings.normalizeSettings(once).shadowDetail.liftAmount, 0.2);
});

'use strict';
/**
 * 色调曲线族 golden 数值与单调性不变量（tone-math.js 真实烘焙 + f16 解码）。
 *
 * 说明：bt2394 / aces 当前在仓库内是自定义近似公式（非标准 ITU-R BT.2390 / ACES ODT
 * 实现），本测试冻结的是「当前行为基线」，防止重构或误改时悄悄改变已保存预设的画面；
 * 后续若决定改为标准公式，应新增曲线 ID 并连同 golden 一起评审更新，而不是静默改值。
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const test = require('node:test');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '..', '..');

function loadToneMath() {
  const ctx = { console };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'src/shared/tone-math.js'), 'utf8'), ctx);
  return ctx.HdrToneMath;
}

function halfToFloat(h) {
  const s = (h & 0x8000) ? -1 : 1, e = (h >> 10) & 31, m = h & 1023;
  if (e === 0) return s * Math.pow(2, -14) * (m / 1024);
  return s * Math.pow(2, e - 15) * (1 + m / 1024);
}

const BT = { targetWhite: 1.4, targetMid: 0.5, saturation: 1.1 };
const IDX = [0, 32, 64, 128, 192, 255];
const GOLDEN = {
  dual: {
    0: [0, 0.0856, 0.1735, 0.3857, 0.6841, 1.25],
    1: [0, 0.0698, 0.1533, 0.374, 0.7104, 1.4004],
    4: [0, 0.0779, 0.1588, 0.3547, 0.6294, 1.1504],
    5: [0, 0.0549, 0.1304, 0.3484, 0.708, 1.5],
  },
  bt2394: {
    0: [0, 0.0987, 0.2025, 0.4124, 0.6733, 0.9624],
    1: [0, 0.0818, 0.1821, 0.4031, 0.6982, 1.043],
    4: [0, 0.09, 0.1855, 0.3792, 0.6196, 0.8857],
    5: [0, 0.0653, 0.1576, 0.3782, 0.6943, 1.082],
  },
  aces: {
    0: [0, 0.1469, 0.2864, 0.5635, 0.8481, 1.25],
    1: [0, 0.1273, 0.2681, 0.5718, 0.9048, 1.4004],
    4: [0, 0.1343, 0.2629, 0.5186, 0.7808, 1.1504],
    5: [0, 0.1063, 0.2413, 0.5566, 0.9248, 1.5],
  },
};

test('golden：dual / bt2394 / aces 三族曲线在代表性白点/中调下的 LUT 数值冻结', () => {
  const T = loadToneMath();
  for (const [cid, rows] of Object.entries(GOLDEN)) {
    const lut = T.buildDualLut(BT, 256, cid);
    for (const [rowStr, expected] of Object.entries(rows)) {
      const row = Number(rowStr);
      for (let k = 0; k < IDX.length; k++) {
        const v = halfToFloat(lut[row * 256 + IDX[k]]);
        assert.ok(Math.abs(v - expected[k]) <= 0.002,
          `${cid} row=${row} idx=${IDX[k]} 实际=${v.toFixed(5)} 金标=${expected[k]}`);
      }
    }
  }
});

test('不变量：三族曲线 6 行全部单调不减、黑点为 0、有限不溢出', () => {
  const T = loadToneMath();
  for (const cid of ['dual', 'bt2394', 'aces']) {
    const lut = T.buildDualLut(BT, 256, cid);
    for (let r = 0; r < 6; r++) {
      let prev = -1;
      for (let i = 0; i < 256; i++) {
        const v = halfToFloat(lut[r * 256 + i]);
        assert.ok(Number.isFinite(v), `${cid} row=${r} 非有限值`);
        assert.ok(v >= prev - 0.0015, `${cid} row=${r} 在格点 ${i} 非单调（${prev.toFixed(4)} → ${v.toFixed(4)}）`);
        prev = v;
      }
      assert.ok(halfToFloat(lut[r * 256]) < 1e-3, `${cid} row=${r} 纯黑应保持近黑`);
    }
  }
});

test('toHalf 指数进位回归：尾数舍入溢出时正确进位到指数，不产生 2 倍亮度下陷尖刺', () => {
  const T = loadToneMath();
  // 在 [0.24, 1.02] 密集扫描 20 万个点（覆盖多个指数边界），任何点的相对误差都必须 < 0.05%
  for (let i = 0; i <= 200000; i++) {
    const x = 0.24 + (1.02 - 0.24) * (i / 200000);
    const h = halfToFloat(T.toHalf(x));
    assert.ok(Math.abs(h - x) / x < 0.0006, `x=${x} 编码后=${h}（疑似指数进位丢失）`);
  }
  // 精确边界值恒等
  for (const v of [0.25, 0.5, 1.0, 0.125, 0.0625]) {
    assert.ok(Math.abs(halfToFloat(T.toHalf(v)) - v) < 1e-6, `${v} 应精确表示为 half`);
  }
});

test('曲线选择与指纹：toneMappingCurve 映射到正确曲线 ID，指纹互不串缓存', () => {
  const T = loadToneMath();
  assert.equal(T.baseCurveKey({ toneMappingCurve: 'bt2446a' }), 'dual');
  assert.equal(T.baseCurveKey({ toneMappingCurve: 'bt2394' }), 'bt2394');
  assert.equal(T.baseCurveKey({ toneMappingCurve: 'aces' }), 'aces');
  assert.equal(T.baseCurveKey({ toneMappingCurve: 'unknown' }), 'dual', '未知曲线名回退默认 dual');
  assert.equal(T.baseCurveKey({}), 'dual', '缺省曲线名回退默认 dual');

  const bt = Object.assign({ toneMappingCurve: 'bt2394' }, BT);
  const fpDual = T.lutFingerprint(bt, 'dual');
  const fp2394 = T.lutFingerprint(bt, 'bt2394');
  const fpAces = T.lutFingerprint(bt, 'aces');
  assert.notEqual(fpDual, fp2394);
  assert.notEqual(fp2394, fpAces);
  assert.ok(fp2394.includes('|bt2394') && fpAces.includes('|aces'), '指纹包含曲线族标识后缀');
});

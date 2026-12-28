'use strict';
/**
 * 画质基准门禁纯函数单测（tools/quality/check.js evaluateGate）：
 * 阈值分级（PASS/WARN/FAIL）、分类别护栏、最差对、时序误差与套件不一致。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { evaluateGate } = require(path.resolve(__dirname, '..', 'quality', 'check.js'));

function mk(over) {
  const o = {
    psnrY: 30.0, ssimY: 0.95, hfPsnr: 25.0, temporal: 1.0, p99Abs: 4.0,
    nearest: { psnrY: 24.0, hfPsnr: 18.0 }, blend: { psnrY: 27.0, hfPsnr: 21.0 },
  };
  return { ...o, ...(over || {}) };
}
function fixture() {
  return {
    suite: 'smoke', variant: 'clean',
    overall: mk(),
    byCategory: { slow: mk(), text: mk() },
    worstPairs: [{ clip: 'a', pairIdx: 1, psnrY: 26.0 }],
  };
}
function baselineFrom(r) {
  return {
    suite: r.suite, variant: r.variant, overall: r.overall, byCategory: r.byCategory,
    worstPair: { clip: 'a', pairIdx: 1, psnrY: 26.0 },
  };
}
function levelOf(g, prefix) {
  const c = g.checks.find((x) => x.name.startsWith(prefix));
  return c ? c.level : 'MISSING';
}

test('check：与基线一致 → 全部 PASS', () => {
  const r = fixture();
  const g = evaluateGate(r, baselineFrom(r));
  assert.equal(g.ok, true);
  assert.ok(g.checks.every((c) => c.level === 'PASS'));
  assert.ok(g.checks.some((c) => c.name === '类别 text PSNR-Y'));
});

test('check：总体 PSNR 降 0.06 → WARN 仍通过；降 0.12 → FAIL', () => {
  const r = fixture();
  const b = baselineFrom(r);
  r.overall = mk({ psnrY: 29.94 });
  assert.equal(evaluateGate(r, b).ok, true);
  assert.equal(levelOf(evaluateGate(r, b), '总体 PSNR-Y'), 'WARN');
  r.overall = mk({ psnrY: 29.88 });
  assert.equal(evaluateGate(r, b).ok, false);
  assert.equal(levelOf(evaluateGate(r, b), '总体 PSNR-Y'), 'FAIL');
});

test('check：SSIM / HF-PSNR 阈值', () => {
  const r = fixture();
  const b = baselineFrom(r);
  r.overall = mk({ ssimY: 0.947 });
  assert.equal(levelOf(evaluateGate(r, b), '总体 SSIM-Y'), 'FAIL');
  r.overall = mk({ ssimY: 0.9485 });
  assert.equal(levelOf(evaluateGate(r, b), '总体 SSIM-Y'), 'PASS');
  r.overall = mk({ hfPsnr: 24.9 });
  assert.equal(levelOf(evaluateGate(r, b), '总体 HF-PSNR'), 'WARN');
  r.overall = mk({ hfPsnr: 24.8 });
  assert.equal(levelOf(evaluateGate(r, b), '总体 HF-PSNR'), 'FAIL');
});

test('check：时序误差上升 6% → FAIL，3% → PASS', () => {
  const r = fixture();
  const b = baselineFrom(r);
  r.overall = mk({ temporal: 1.06 });
  assert.equal(levelOf(evaluateGate(r, b), '时序误差'), 'FAIL');
  r.overall = mk({ temporal: 1.03 });
  assert.equal(levelOf(evaluateGate(r, b), '时序误差'), 'PASS');
});

test('check：最差对 PSNR 降 0.6 → FAIL，降 0.4 → PASS', () => {
  const r = fixture();
  const b = baselineFrom(r);
  r.worstPairs = [{ clip: 'a', pairIdx: 1, psnrY: 25.4 }];
  assert.equal(levelOf(evaluateGate(r, b), '最差对 PSNR'), 'FAIL');
  r.worstPairs = [{ clip: 'a', pairIdx: 1, psnrY: 25.6 }];
  assert.equal(levelOf(evaluateGate(r, b), '最差对 PSNR'), 'PASS');
});

test('check：单类别大幅回归即使总体不降也 FAIL', () => {
  const r = fixture();
  const b = baselineFrom(r);
  r.byCategory = { slow: mk(), text: mk({ psnrY: 29.5 }) };
  const g = evaluateGate(r, b);
  assert.equal(g.ok, false);
  assert.equal(levelOf(g, '类别 text PSNR-Y'), 'FAIL');
  assert.equal(levelOf(g, '类别 slow PSNR-Y'), 'PASS');
});

test('check：结果缺类别或套件不一致 → FAIL', () => {
  const r = fixture();
  const b = baselineFrom(r);
  r.byCategory = { slow: mk() };
  assert.equal(levelOf(evaluateGate(r, b), '类别 text PSNR-Y'), 'FAIL');
  const r2 = fixture();
  r2.variant = 'cbr2000';
  const g2 = evaluateGate(r2, b);
  assert.equal(g2.ok, false);
  assert.equal(levelOf(g2, '套件/变体一致'), 'FAIL');
});

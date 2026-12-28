'use strict';
/**
 * 画质基准指标库单测（tools/quality/metrics.js）。
 * 重点：SSIM 与暴力二维参考实现逐点一致（防止可分离卷积/边界/常数写错），
 * PSNR/HF-PSNR 的上限与量纲、p99 直方图分位、时序误差定义。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const M = require(path.resolve(__dirname, '..', 'quality', 'metrics.js'));

function pseudo(seed, n, scale = 255) {
  let s = seed >>> 0;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    out[i] = (s / 0xffffffff) * scale;
  }
  return out;
}

function ssimNaive(a, b, w, h) {
  const k = M.GAUSS_KERNEL;
  const r = M.GAUSS_RADIUS;
  const C1 = (0.01 * 255) ** 2;
  const C2 = (0.03 * 255) ** 2;
  let sum = 0;
  let cnt = 0;
  for (let y = r; y < h - r; y++) {
    for (let x = r; x < w - r; x++) {
      let m1 = 0, m2 = 0, v1 = 0, v2 = 0, c = 0;
      for (let dy = -r; dy <= r; dy++) {
        for (let dx = -r; dx <= r; dx++) {
          const wt = k[dy + r] * k[dx + r];
          const i = (y + dy) * w + (x + dx);
          const va = a[i];
          const vb = b[i];
          m1 += wt * va;
          m2 += wt * vb;
          v1 += wt * va * va;
          v2 += wt * vb * vb;
          c += wt * va * vb;
        }
      }
      const s1 = v1 - m1 * m1;
      const s2 = v2 - m2 * m2;
      const s12 = c - m1 * m2;
      sum += ((2 * m1 * m2 + C1) * (2 * s12 + C2)) / ((m1 * m1 + m2 * m2 + C1) * (s1 + s2 + C2));
      cnt++;
    }
  }
  return sum / cnt;
}

test('metrics：rgbToY 按 BT.709 系数计算亮度', () => {
  const w = 4, h = 1;
  const px = new Uint8Array(w * h * 4);
  const set = (i, r, g, b) => { px[i * 4] = r; px[i * 4 + 1] = g; px[i * 4 + 2] = b; px[i * 4 + 3] = 255; };
  set(0, 255, 255, 255);
  set(1, 0, 0, 0);
  set(2, 255, 0, 0);
  set(3, 0, 255, 0);
  const y = M.rgbToY(px, w, h);
  assert.ok(Math.abs(y[0] - 255) < 1e-3);
  assert.equal(y[1], 0);
  assert.ok(Math.abs(y[2] - 0.2126 * 255) < 1e-3);
  assert.ok(Math.abs(y[3] - 0.7152 * 255) < 1e-3);
});

test('metrics：psnr 相同为 99，常数差 1 为 20log10(255)，否则按 MSE', () => {
  assert.equal(M.psnr(new Float32Array(16), new Float32Array(16)), M.PSNR_CAP);
  const a = new Float32Array(100);
  const b = new Float32Array(100).fill(1);
  const want = 20 * Math.log10(255);
  assert.ok(Math.abs(M.psnr(a, b) - want) < 1e-4, '差值 1 → ' + M.psnr(a, b));
  const c = new Float32Array(100);
  c[0] = 10; // MSE = 1 → 48.13
  assert.ok(Math.abs(M.psnr(a, c) - 20 * Math.log10(255)) < 1e-4);
});

test('metrics：ssimY 与暴力二维实现一致，且同图返回 1', () => {
  const w = 24, h = 20;
  const a = pseudo(7, w * h);
  const b = pseudo(9, w * h);
  const got = M.ssimY(a, b, w, h);
  const want = ssimNaive(a, b, w, h);
  assert.ok(Math.abs(got - want) < 2e-4, `ssim=${got} naive=${want}`);
  const same = M.ssimY(a, a, w, h);
  assert.ok(Math.abs(same - 1) < 1e-5, 'same=' + same);
  // ssimWithMeans 与 ssimY 等价（均值预计算不改变结果）
  const got2 = M.ssimWithMeans(a, b, M.gaussBlurY(a, w, h), M.gaussBlurY(b, w, h), w, h);
  assert.ok(Math.abs(got2 - want) < 2e-4);
});

test('metrics：HF-PSNR 同图为 99；低通后高频误差显著', () => {
  const w = 40, h = 30;
  const gt = pseudo(11, w * h);
  assert.equal(M.hfPsnr(gt, gt, w, h), M.PSNR_CAP);
  const blur = M.gaussBlurY(gt, w, h);
  const v = M.hfPsnr(blur, gt, w, h);
  assert.ok(v < 30 && v > 5, '低通图 HF-PSNR 应在低位: ' + v);
  const flat = new Float32Array(w * h).fill(123);
  assert.equal(M.hfPsnr(flat, flat, w, h), M.PSNR_CAP);
});

test('metrics：时序误差零与非零、逐像素定义', () => {
  const mp = new Float32Array([10, 20, 30]);
  const gp = new Float32Array([12, 22, 32]);
  const mc = new Float32Array([16, 26, 36]);
  const gc = new Float32Array([18, 28, 38]); // 完全同步的一步 → 误差 0
  assert.equal(M.temporalError(mp, gp, mc, gc), 0);
  const gc2 = new Float32Array([18, 28, 40]); // 仅第 3 像素 GT 多跳 2 → 误差 2/3
  assert.ok(Math.abs(M.temporalError(mp, gp, mc, gc2) - 2 / 3) < 1e-6);
});

test('metrics：p99 直方图分位与 maxAbsDiff', () => {
  const n = 1000;
  const a = new Float32Array(n);
  const b = new Float32Array(n);
  for (let i = 0; i < 15; i++) b[i] = 1; // 985 个 0 + 15 个 1 → p99 = 1
  assert.equal(M.p99AbsDiff(a, b), 1);
  assert.equal(M.maxAbsDiff(a, b), 1);
  assert.equal(M.p99AbsDiff(a, a), 0);
  const c = new Float32Array(n).fill(2.6);
  assert.ok(Math.abs(M.p99AbsDiff(a, c) - 2.5) <= 0.25);
});

test('metrics：mean 边界', () => {
  assert.equal(M.mean([]), 0);
  assert.equal(M.mean([1, 2, 3, 4]), 2.5);
});

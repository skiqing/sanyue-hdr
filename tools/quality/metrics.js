'use strict';
/**
 * 画质基准的纯函数指标库（Node 单测与无头页面内共用）。
 *
 * 口径（与 docs/quality-bench-design-2026-12-28.md 一致）：
 *   - 像素输入为 RGBA8（Uint8Array/Uint8ClampedArray）；Y 为 BT.709 亮度
 *     Y' = 0.2126R + 0.7152G + 0.0722B（在 8bit 编码值域上，范围 0..255）。
 *   - PSNR：10·log10(255²/MSE)，MSE=0 或结果超过上限时记 99（JSON 可序列化）。
 *   - SSIM：标准 11×11 高斯窗（σ=1.5），C1=(0.01·255)²、C2=(0.03·255)²，
 *     在去掉边界半径的有效区取均值；卷积边缘按 clamp 复制。
 *   - HF-PSNR：高频图 = Y − GaussianBlur(Y, σ=1.5)，对高频图用同一 PSNR 公式。
 *   - 时序误差：mean(|(M_curr−M_prev) − (G_curr−G_prev)|)，仅同段相邻对。
 *   - p99 绝对误差：|M−G| 直方图（0.25 步长）取 99 分位。
 */
(function (root) {
  const PSNR_CAP = 99;
  const GAUSS_RADIUS = 5;
  const GAUSS_SIGMA = 1.5;
  const GAUSS_KERNEL = (() => {
    const k = new Float32Array(GAUSS_RADIUS * 2 + 1);
    let sum = 0;
    for (let d = -GAUSS_RADIUS; d <= GAUSS_RADIUS; d++) {
      const v = Math.exp(-(d * d) / (2 * GAUSS_SIGMA * GAUSS_SIGMA));
      k[d + GAUSS_RADIUS] = v;
      sum += v;
    }
    for (let i = 0; i < k.length; i++) k[i] /= sum;
    return k;
  })();
  const SSIM_C1 = (0.01 * 255) * (0.01 * 255);
  const SSIM_C2 = (0.03 * 255) * (0.03 * 255);

  /** RGBA8 → BT.709 亮度（Float32Array，长度 w*h）。 */
  function rgbToY(rgba, w, h) {
    const n = w * h;
    const out = new Float32Array(n);
    for (let i = 0, j = 0; j < n; i += 4, j++) {
      out[j] = 0.2126 * rgba[i] + 0.7152 * rgba[i + 1] + 0.0722 * rgba[i + 2];
    }
    return out;
  }

  /** 可分离高斯模糊（半径 5、σ=1.5、clamp 边界）。输入/输出均为 w*h 平面。 */
  function gaussBlurY(src, w, h) {
    const k = GAUSS_KERNEL;
    const r = GAUSS_RADIUS;
    const tmp = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      const row = y * w;
      for (let x = 0; x < w; x++) {
        let s = 0;
        for (let d = -r; d <= r; d++) {
          const xx = x + d;
          const cx = xx < 0 ? 0 : (xx >= w ? w - 1 : xx);
          s += k[d + r] * src[row + cx];
        }
        tmp[row + x] = s;
      }
    }
    const out = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let s = 0;
        for (let d = -r; d <= r; d++) {
          const yy = y + d;
          const cy = yy < 0 ? 0 : (yy >= h ? h - 1 : yy);
          s += k[d + r] * tmp[cy * w + x];
        }
        out[y * w + x] = s;
      }
    }
    return out;
  }

  /** 高频图：Y − GaussianBlur(Y)。 */
  function highpassY(y, w, h) {
    const mu = gaussBlurY(y, w, h);
    const out = new Float32Array(w * h);
    for (let i = 0; i < out.length; i++) out[i] = y[i] - mu[i];
    return out;
  }

  /** PSNR（输入通常为亮度平面，范围 0..255；MSE 为 0 或结果超 99 时封顶）。 */
  function psnr(a, b) {
    const n = Math.min(a.length, b.length);
    if (!n) return PSNR_CAP;
    let s = 0;
    for (let i = 0; i < n; i++) {
      const d = a[i] - b[i];
      s += d * d;
    }
    const mse = s / n;
    if (mse <= 0) return PSNR_CAP;
    const v = 10 * Math.log10((255 * 255) / mse);
    return v > PSNR_CAP ? PSNR_CAP : v;
  }

  /**
   * SSIM（已知两图均值平面时复用，bench 页面用它省掉两次模糊）。
   * 有效区：[r, h−r) × [r, w−r)，r=5。
   */
  function ssimWithMeans(a, b, muA, muB, w, h) {
    const n = w * h;
    const aa = new Float32Array(n);
    const bb = new Float32Array(n);
    const ab = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const x = a[i];
      const y = b[i];
      aa[i] = x * x;
      bb[i] = y * y;
      ab[i] = x * y;
    }
    const baa = gaussBlurY(aa, w, h);
    const bbb = gaussBlurY(bb, w, h);
    const bab = gaussBlurY(ab, w, h);
    const r = GAUSS_RADIUS;
    let sum = 0;
    let cnt = 0;
    for (let y = r; y < h - r; y++) {
      const row = y * w;
      for (let x = r; x < w - r; x++) {
        const i = row + x;
        const m1 = muA[i];
        const m2 = muB[i];
        const m1sq = m1 * m1;
        const m2sq = m2 * m2;
        const s1 = baa[i] - m1sq;
        const s2 = bbb[i] - m2sq;
        const s12 = bab[i] - m1 * m2;
        const num = (2 * m1 * m2 + SSIM_C1) * (2 * s12 + SSIM_C2);
        const den = (m1sq + m2sq + SSIM_C1) * (s1 + s2 + SSIM_C2);
        sum += num / den;
        cnt++;
      }
    }
    return cnt ? sum / cnt : 1;
  }

  /** SSIM（自包含；自算两图均值）。 */
  function ssimY(a, b, w, h) {
    return ssimWithMeans(a, b, gaussBlurY(a, w, h), gaussBlurY(b, w, h), w, h);
  }

  /** HF-PSNR（自包含；高频 = Y − GaussianBlur(Y, σ=1.5)）。 */
  function hfPsnr(midY, gtY, w, h) {
    return psnr(highpassY(midY, w, h), highpassY(gtY, w, h));
  }

  /** 逐对 p99 绝对误差（[0,999] 档 0.25 步长直方图；返回 0..255）。 */
  function p99AbsDiff(a, b) {
    const n = Math.min(a.length, b.length);
    if (!n) return 0;
    const hist = new Uint32Array(1024);
    for (let i = 0; i < n; i++) {
      let d = Math.abs(a[i] - b[i]);
      let idx = Math.round(d * 4);
      if (idx > 1023) idx = 1023;
      hist[idx]++;
    }
    const target = Math.ceil(n * 0.99);
    let acc = 0;
    for (let i = 0; i < 1024; i++) {
      acc += hist[i];
      if (acc >= target) return i / 4;
    }
    return 1023 / 4;
  }

  /** 逐对最大绝对误差（Y）。 */
  function maxAbsDiff(a, b) {
    const n = Math.min(a.length, b.length);
    let m = 0;
    for (let i = 0; i < n; i++) {
      const d = Math.abs(a[i] - b[i]);
      if (d > m) m = d;
    }
    return m;
  }

  /** 时序误差：mean(|(M_curr−M_prev) − (G_curr−G_prev)|)（同段相邻对）。 */
  function temporalError(midPrev, gtPrev, midCurr, gtCurr) {
    const n = Math.min(midPrev.length, gtPrev.length, midCurr.length, gtCurr.length);
    if (!n) return 0;
    let s = 0;
    for (let i = 0; i < n; i++) {
      s += Math.abs((midCurr[i] - midPrev[i]) - (gtCurr[i] - gtPrev[i]));
    }
    return s / n;
  }

  /** 均值。 */
  function mean(arr) {
    if (!arr || !arr.length) return 0;
    let s = 0;
    for (let i = 0; i < arr.length; i++) s += arr[i];
    return s / arr.length;
  }

  const api = {
    PSNR_CAP,
    GAUSS_RADIUS,
    GAUSS_SIGMA,
    GAUSS_KERNEL,
    rgbToY,
    gaussBlurY,
    highpassY,
    psnr,
    ssimY,
    ssimWithMeans,
    hfPsnr,
    p99AbsDiff,
    maxAbsDiff,
    temporalError,
    mean,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.QualityMetrics = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);

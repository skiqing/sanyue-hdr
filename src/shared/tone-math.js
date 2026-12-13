/**
 * 色调数学：由「目标白点 / 目标中调」反解曲线参数。
 *
 * 1.3.32：shader 侧的 bt2446aInverseWithLift 已删除，这里成为唯一实现。
 * 历史约定是与 shader 的 bt2446aInverseWithLift + midToneLift +
 * compressSDRHeadroom 完全一致，否则"设定的目标"和"看到的画面"会脱节。
 * 内容脚本与弹窗共用本文件（manifest 的 content_scripts 顺序保证先加载）。
 */
(function (global) {
  'use strict';

  // BT.2446a 逆映射在给定峰值下的输出亮度（输入为 sRGB 编码值 0..1）
  // 注：曾尝试缓存 pHDR（只依赖 peak*boost），实测在 V8 上缓存查找开销已接近甚至
  //     超过重算 pow/log（双峰值场景反而慢约 11%），故不做缓存，保持实现最简。
  function lumaAt(encoded, peak, boost) {
    const l = Math.min(Math.max(encoded, 0), 1);
    if (l < 1e-5) return 0;

    let yp;
    if (l <= 0.7969) {
      yp = l / 1.0770;
    } else if (l >= 0.99545) {
      yp = 2.0 * l - 1.0;
    } else {
      const a = 1.1510;
      const b = -2.7811;
      const c = 0.6302 + l;
      yp = (-b - Math.sqrt(Math.max(b * b - 4 * a * c, 0))) / (2 * a);
    }

    const maxL = Math.max(peak * boost, 1.0) * 100.0;
    const pHDR = 1.0 + 32.0 * Math.pow(maxL / 10000.0, 1.0 / 2.4);
    const y = (Math.exp(yp * Math.log(pHDR)) - 1.0) / (pHDR - 1.0);
    return y * peak * boost;
  }

  // 1.3.19 / M1：8bit 高光软膝。knee 从 0.95 提前到 0.93、宽度从 0.05 放到 0.08，
  //   末端斜率 0.020 → 0.040（高光层次翻倍），白点 0.99286 → 0.99398 几乎不变。
  //   三个消费点必须共用这一组常量：JS 的 liftAndCompress（预测/solveLift）、
  //   shader 的 toneAt（算 detail 斜率）、shader 的 compressSDRHeadroom（末端压缩）。
  const SDR_KNEE = 0.93;
  const SDR_KNEE_WIDTH = 0.08;

  // 中调补偿 + 8bit 画布的高光软压缩
  function liftAndCompress(luma, peak, boost, lift, hdrCanvas) {
    let out = luma;

    if (lift > 0.001 && out > 1e-5) {
      const effectivePeak = Math.min(peak * boost, 5.0);
      const norm = Math.min(Math.max(out / effectivePeak, 0), 1);
      const gamma = 1.0 / (1.0 + lift * 0.7);
      const lifted = Math.pow(norm, gamma) * effectivePeak;
      out = Math.max(lifted, out);   // shader: lumaScale = max(newLuma / outputLuma, 1)
    }

    if (!hdrCanvas) {
      if (out > SDR_KNEE) {
        const x = (out - SDR_KNEE) / SDR_KNEE_WIDTH;
        out = SDR_KNEE + SDR_KNEE_WIDTH * (x / (1.0 + x));
      }
    }
    return out;
  }

  function outputAt(encoded, peak, boost, lift, hdrCanvas, shadowDetail) {
    return applyShadowDetail(encoded,
      liftAndCompress(lumaAt(encoded, peak, boost), peak, boost, lift, hdrCanvas), shadowDetail);
  }

  // 单调递增 → 二分求解：让输入 0.5 的输出等于目标中调
  function solveLift(peak, targetMid, hdrCanvas) {
    // 输入恒为 0.5，逆映射结果与 lift 无关，提到循环外只算一次（原为 30 次）
    const baseLuma = lumaAt(0.5, peak, 1.0);
    let lo = 0.0;
    let hi = 2.0;
    for (let i = 0; i < 30; i++) {
      const mid = (lo + hi) / 2;
      if (liftAndCompress(baseLuma, peak, 1.0, mid, hdrCanvas) < targetMid) lo = mid;
      else hi = mid;
    }
    return (lo + hi) / 2;
  }

  const cache = new Map();

  /**
   * 解析出本轮渲染要用的 { white, mid, lift }。
   * 兼容旧参数（peakBrightness / boost / midToneLift）：按旧观感折算成等价目标，
   * 这样升级后画面不会突然跳变。
   */
  function resolveTargets(bt, hdrCanvas) {
    const legacyPeak = Number(bt && bt.peakBrightness);
    const legacyBoost = Number(bt && bt.boost);
    const legacyLift = Number(bt && bt.midToneLift);
    const legacyWhite =
      (isFinite(legacyPeak) ? legacyPeak : 1.0) * (isFinite(legacyBoost) ? legacyBoost : 1.0);

    let white = bt && typeof bt.targetWhite === 'number' && isFinite(bt.targetWhite)
      ? bt.targetWhite
      : legacyWhite;
    white = Math.min(Math.max(white, 1.0), 2.0);
    if (!hdrCanvas) white = Math.min(white, 1.25);   // 8bit 画布没有超过 SDR 白的余量

    let mid;
    if (bt && typeof bt.targetMid === 'number' && isFinite(bt.targetMid)) {
      mid = bt.targetMid;
    } else {
      // 旧实现里 8bit 会把 lift 抬到 0.85，这里按同样规则折算
      const oldLift = isFinite(legacyLift) ? legacyLift : 0.35;
      const effectiveOldLift = hdrCanvas ? oldLift : Math.max(oldLift, 0.85);
      // ★ 必须用收敛后的 white：8bit 画布上旧白点可能是 1.955，直接拿它算会把中调顶到上限
      mid = outputAt(0.5, white, 1.0, effectiveOldLift, hdrCanvas);
    }
    mid = Math.min(Math.max(mid, 0.30), 0.70);

    const key = white.toFixed(3) + '|' + mid.toFixed(3) + '|' + (hdrCanvas ? 1 : 0);
    const hit = cache.get(key);
    if (hit) return hit;

    const result = { white: white, mid: mid, lift: solveLift(white, mid, hdrCanvas) };
    if (cache.size > 64) cache.clear();
    cache.set(key, result);
    return result;
  }

  // ============ 1D LUT 生成（阶段 2）============
  // 只烘焙「BT.2446a 逆映射 + midToneLift」，不烘焙 8bit 高光压缩。
  // 压缩仍留在 shader 的 OKLab 之后做，保持原有管线顺序、避免两级压缩。
  function outputRaw(encoded, peak, boost, lift, shadowDetail) {
    let out = lumaAt(encoded, peak, boost);
    if (lift > 0.001 && out > 1e-5) {
      const effectivePeak = Math.min(peak * boost, 5.0);
      const norm = Math.min(Math.max(out / effectivePeak, 0), 1);
      const gamma = 1.0 / (1.0 + lift * 0.7);
      out = Math.max(Math.pow(norm, gamma) * effectivePeak, out);
    }
    return applyShadowDetail(encoded, out, shadowDetail);
  }

  const _f32 = new Float32Array(1);
  const _u32 = new Uint32Array(_f32.buffer);
  function toHalf(val) {
    if (!isFinite(val)) return val > 0 ? 0x7c00 : 0xfc00;
    _f32[0] = val;
    const x = _u32[0];
    const sign = (x >>> 16) & 0x8000;
    const exp = ((x >>> 23) & 0xff) - 127 + 15;
    const mant = x & 0x7fffff;
    if (exp <= 0) {
      if (exp < -10) return sign;
      return sign | ((mant | 0x800000) >>> (14 - exp));
    }
    if (exp >= 31) return sign | 0x7c00;
    // 四舍五入到最近偶数，降低半精度量化误差
    return sign | (exp << 10) | ((mant + 0x1000 + ((mant >>> 13) & 1)) >>> 13);
  }

  // V1.2.4 双层合成 LUT：256×6
  //   行0/1 = 原单层 SDR/HDR（与单层 LUT 前两行一致，向后兼容）
  //   行2/3 = 8bit 画布的暗部层 / 亮部层
  //   行4/5 = 16float 画布的暗部层 / 亮部层
  // 为什么必须按画布拆两套：8bit 画布白点被 resolveTargets 收敛到 ≤1.25，
  // 且渲染末端还有 compressSDRHeadroom 把 >0.95 的部分压回 1.0；
  // 若 8bit 也走 HDR 那套（白点 1.5），亮部层全部落在压缩区里，收益被抹平。
  // ============ 1.7.0 暗部细节（区间提亮 + 黑点回压）============
  // 现状的问题不在「提亮太多」，而在 lift 是全局幂律：为了把中调锚到 targetMid，
  // 它把 0~0.34 整段一起抬了（实测 0.05 处 +7.7 码），于是纯黑发灰、暗部与纯黑混在一起。
  // 这里只做两件事，且都由 shadowDetail.enabled 控制（关 = 逐位等价现状）：
  //   ① 黑点回压：把 base 相对输入的「超出量」在 0~9% 内按窗抵消 → 0~3% 输出等于输入；
  //   ② 区间提亮：只在 9~25% 做**乘性**提亮，斜率与亮度同向上升。
  // 加性提亮（v1 方案）会让 Δ 随亮度递减 → 斜率 <1 → 亮度上去、对比反而被压平，
  // 那正是「拉亮发灰」的数学形式，所以这里必须是乘性。
  const SHADOW_B_LO = 0.03;      // 黑点回压窗：0.03 起衰减
  const SHADOW_B_HI = 0.09;      //            0.09 归零
  const SHADOW_W_LO = 0.05;      // 提亮窗左肩：0.05→0.10 起量
  const SHADOW_W_HI = 0.10;
  const SHADOW_FADE_LO = 0.14;   // 右肩：0.14→0.34 衰减
  const SHADOW_FADE_HI = 0.34;
  const SHADOW_AMOUNT_MAX = 0.60;
  const SHADOW_DEFAULT = Object.freeze({ enabled: true, liftAmount: 0.30 });

  function smoothstep(lo, hi, x) {
    const t = Math.min(Math.max((x - lo) / (hi - lo), 0), 1);
    return t * t * (3 - 2 * t);
  }

  /**
   * 输入编码 x、现状曲线输出 out，返回暗部处理后的输出（同一域）。
   * enabled=false 或 amount=0 时原样返回 out —— 这是「48 张基线零差异」的唯一开关。
   */
  function applyShadowDetail(encoded, out, opts) {
    if (!opts || opts.enabled !== true) return out;
    const amount = Math.min(Math.max(Number(opts.liftAmount) || 0, 0), SHADOW_AMOUNT_MAX);
    if (amount <= 0) return out;
    const x = Math.min(Math.max(encoded, 0), 1);
    const reclaim = 1 - smoothstep(SHADOW_B_LO, SHADOW_B_HI, x);
    const weight = smoothstep(SHADOW_W_LO, SHADOW_W_HI, x)
      * (1 - smoothstep(SHADOW_FADE_LO, SHADOW_FADE_HI, x));
    const reclaimed = out - (out - x) * reclaim;
    return Math.max(reclaimed * (1 + amount * weight), 0);
  }

  const DUAL_DARK = { targetWhite: 1.15, targetMid: 0.46 };
  const DUAL_BRIGHT = { targetWhite: 1.5, targetMid: 0.48 };
  const DUAL_ROWS = 6;

  // 1.3.18 / M2：LUT 采样点按幂律分布，暗部密、亮部疏，总格数不变。
  //   x_i = (i/(n-1))^GAMMA；shader 查表时用 u = x^(1/GAMMA) 反解。
  //   γ=1.4 是实测最优点：暗部 0~0.1 从 26 格增到 49 格，插值误差 7.17e-5 → 7.69e-7；
  //   γ 更大时暗部收益不再增加，高光代价却持续上升（γ1.8 高光误差 3.3 倍）。
  const LUT_GAMMA = 1.4;
  function buildDualLut(bt, size, shadowDetail) {
    const n = Math.max(2, Math.min(1024, Math.round(size || 256)));
    const sdr = resolveTargets(bt, false);
    const hdr = resolveTargets(bt, true);
    // 8bit：暗部层 1.15 本就低于 1.25 上限，只有亮部层会被收敛到 1.25
    const darkSdr = resolveTargets(DUAL_DARK, false);
    const brightSdr = resolveTargets(DUAL_BRIGHT, false);
    const darkHdr = resolveTargets(DUAL_DARK, true);
    const brightHdr = resolveTargets(DUAL_BRIGHT, true);
    const out = new Uint16Array(n * DUAL_ROWS);
    for (let i = 0; i < n; i++) {
      // 线性 x = i/(n-1) → 幂律 x = (i/(n-1))^GAMMA（暗部加密）
      const x = Math.pow(i / (n - 1), LUT_GAMMA);
      out[i] = toHalf(outputRaw(x, sdr.white, 1.0, sdr.lift, shadowDetail));
      out[n + i] = toHalf(outputRaw(x, hdr.white, 1.0, hdr.lift, shadowDetail));
      out[2 * n + i] = toHalf(outputRaw(x, darkSdr.white, 1.0, darkSdr.lift, shadowDetail));
      out[3 * n + i] = toHalf(outputRaw(x, brightSdr.white, 1.0, brightSdr.lift, shadowDetail));
      out[4 * n + i] = toHalf(outputRaw(x, darkHdr.white, 1.0, darkHdr.lift, shadowDetail));
      out[5 * n + i] = toHalf(outputRaw(x, brightHdr.white, 1.0, brightHdr.lift, shadowDetail));
    }
    return out;
  }

  // LUT 指纹：P3-2 起把 DUAL_* 常量的实际值也纳入指纹，
  // 改双层曲线参数时不再需要手动升级 'L6|' 前缀。
  function lutFingerprint(bt, shadowDetail) {
    const sdr = resolveTargets(bt, false);
    const hdr = resolveTargets(bt, true);
    // 暗部参数必须进指纹：否则改了 amount 会复用旧 LUT，画面不刷新
    const sd = shadowDetail && shadowDetail.enabled === true
      ? 's' + Math.min(Math.max(Number(shadowDetail.liftAmount) || 0, 0), SHADOW_AMOUNT_MAX).toFixed(3)
      : 'soff';
    return 'L' + DUAL_ROWS + '|g' + LUT_GAMMA + '|'
      + DUAL_DARK.targetWhite + '|' + DUAL_DARK.targetMid + '|'
      + DUAL_BRIGHT.targetWhite + '|' + DUAL_BRIGHT.targetMid + '|'
      + sdr.white.toFixed(4) + '|' + sdr.lift.toFixed(4) + '|'
      + hdr.white.toFixed(4) + '|' + hdr.lift.toFixed(4) + '|' + sd;
  }

  global.HdrToneMath = {
    lumaAt: lumaAt,
    outputAt: outputAt,
    outputRaw: outputRaw,
    toHalf: toHalf,
    buildDualLut: buildDualLut,
    applyShadowDetail: applyShadowDetail,
    SHADOW_DEFAULT: SHADOW_DEFAULT,
    DUAL_ROWS: DUAL_ROWS,
    LUT_GAMMA: LUT_GAMMA,
    SDR_KNEE: SDR_KNEE,
    SDR_KNEE_WIDTH: SDR_KNEE_WIDTH,
    lutFingerprint: lutFingerprint,
    solveLift: solveLift,
    resolveTargets: resolveTargets,
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);

/*! 卅月 HDR (HDR Vision) · Copyright (c) 2026 卅月 · Source licensed under MIT (see LICENSE) · Name and logo reserved · https://skiqing.github.io/sanyue-hdr/ */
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

  function outputAt(encoded, peak, boost, lift, hdrCanvas) {
    return liftAndCompress(lumaAt(encoded, peak, boost), peak, boost, lift, hdrCanvas);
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
  function outputRaw(encoded, peak, boost, lift) {
    let out = lumaAt(encoded, peak, boost);
    if (lift > 0.001 && out > 1e-5) {
      const effectivePeak = Math.min(peak * boost, 5.0);
      const norm = Math.min(Math.max(out / effectivePeak, 0), 1);
      const gamma = 1.0 / (1.0 + lift * 0.7);
      out = Math.max(Math.pow(norm, gamma) * effectivePeak, out);
    }
    return out;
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
    // 四舍五入到最近偶数，降低半精度量化误差。
    // 指数与进位后的尾数必须用「加法」合成而非按位或「|」：尾数舍入溢出成 0x400
    // 时需向指数位进 1，若 exp 最低位已是 1（奇数指数），OR 不进位会把 ~0.5 错写成 0.25！
    return sign | ((exp << 10) + ((mant + 0x1000 + ((mant >>> 13) & 1)) >>> 13));
  }

  // V1.2.4 双层合成 LUT：256×6
  //   行0/1 = 原单层 SDR/HDR（与单层 LUT 前两行一致，向后兼容）
  //   行2/3 = 8bit 画布的暗部层 / 亮部层
  //   行4/5 = 16float 画布的暗部层 / 亮部层
  // 为什么必须按画布拆两套：8bit 画布白点被 resolveTargets 收敛到 ≤1.25，
  // 且渲染末端还有 compressSDRHeadroom 把 >0.95 的部分压回 1.0；
  // 若 8bit 也走 HDR 那套（白点 1.5），亮部层全部落在压缩区里，收益被抹平。
  const DUAL_DARK = { targetWhite: 1.15, targetMid: 0.46 };
  const DUAL_BRIGHT = { targetWhite: 1.5, targetMid: 0.48 };
  const DUAL_ROWS = 6;

  // 1.3.18 / M2：LUT 采样点按幂律分布，暗部密、亮部疏，总格数不变。
  //   x_i = (i/(n-1))^GAMMA；shader 查表时用 u = x^(1/GAMMA) 反解。
  //   γ=1.4 是实测最优点：暗部 0~0.1 从 26 格增到 49 格，插值误差 7.17e-5 → 7.69e-7；
  //   γ 更大时暗部收益不再增加，高光代价却持续上升（γ1.8 高光误差 3.3 倍）。
  const LUT_GAMMA = 1.4;

  // ============ 观感增强曲线族（2.0 主打功能）============
  // 分段 PQ-delta 映射线：SDR 源在 PQ 增量空间做 3 段线性映射。
  //   锚点：P0=(0,0) 纯黑；P1=(0.18, 0.22+A·0.18) 暗部提亮；
  //         P2=(0.40, 0.40) 纯黑锚定（P1→P2 斜率<1）；P3=(1,1) 白点。
  // A=0 时所有锚点落回恒等线 → 逐位零变化（默认档门禁）。
  // 坐标即设计文档给定的 PQ-delta 锚点值，输入为编码亮度 x∈[0,1]。

  // 环境亮度自适应：暗房 ×1.0 / 亮房 ×0.7（40..60 线性过渡）；
  // 纯黑锚随环境抬升：暗房 (0,0) → 亮房 (0, A·0.02)。
  function envFactor(envBrightness) {
    const env = Math.min(Math.max(envBrightness == null ? 50 : envBrightness, 0), 100);
    if (env <= 40) return 1.0;
    if (env >= 60) return 0.7;
    return 1.0 - (env - 40) / 100 * 0.3;
  }

  function blackLiftFor(Aeff, envBrightness) {
    const env = Math.min(Math.max(envBrightness == null ? 50 : envBrightness, 0), 100);
    // 40 以下纯黑锚不动，40→60 线性抬到 A·0.02
    return Aeff * 0.02 * Math.min(Math.max((env - 40) / 20, 0), 1);
  }

  function piecewisePQDelta(x, strength, envBrightness) {
    const A = Math.min(Math.max(Number(strength) || 0, 0), 1);
    if (A <= 0) return x;   // 默认档恒等：零差异门禁
    const Aeff = A * envFactor(envBrightness);
    const p0y = blackLiftFor(Aeff, envBrightness);
    const p1x = 0.18, p1y = 0.22 + Aeff * 0.18;
    const p2x = 0.40, p2y = 0.40;
    const p3x = 1.0, p3y = 1.0;
    const xx = Math.min(Math.max(x, 0), 1);
    // 3 段线性插值；锚点单调（P1y ≤ P2y 当 Aeff ≤ 0.22/0.18≈1.22 恒成立）
    if (xx <= p1x) {
      const t = xx / p1x;
      return p0y + (p1y - p0y) * t;
    }
    if (xx <= p2x) {
      const t = (xx - p1x) / (p2x - p1x);
      return p1y + (p2y - p1y) * t;
    }
    const t = (xx - p2x) / (p3x - p2x);
    return p2y + (p3y - p2y) * t;
  }

  // 时间平滑迟滞：升 2 帧收敛（rate 0.9）、降 8 帧收敛（rate 0.4）。
  // 调用方逐帧调用；收敛后与目标差 <1% 直接吸附。
  function smoothStrength(prev, target) {
    const t = Math.min(Math.max(Number(target) || 0, 0), 1);
    if (!isFinite(prev)) return t;
    if (Math.abs(prev - t) < 0.01) return t;
    const rate = t > prev ? 0.9 : 0.4;
    const next = prev + (t - prev) * rate;
    return Math.abs(next - t) < 0.01 ? t : next;
  }

  // 曲线族注册表：新增曲线族只加注册项，shader 与 LUT 缓存零改动。
  // bake(row, x, bt, ctx) → 该格输出；row 为 LUT 行号（0..5）。
  // 行 → 曲线源映射：0=sdr 1=hdr 2=darkSdr 3=brightSdr 4=darkHdr 5=brightHdr
  const SRC_BY_ROW = [0, 1, 2, 3, 4, 5];
  function srcForRow(row, ctx) {
    return [ctx.sdr, ctx.hdr, ctx.darkSdr, ctx.brightSdr, ctx.darkHdr, ctx.brightHdr][SRC_BY_ROW[row]];
  }
  // 阶段 3：settings.toneMappingCurve → CURVES key 映射
  const CURVE_KEY_MAP = { bt2446a: 'dual', bt2394: 'bt2394', aces: 'aces' };
  function baseCurveKey(bt) {
    return CURVE_KEY_MAP[(bt && bt.toneMappingCurve) || 'bt2446a'] || 'dual';
  }
  const CURVES = {
    dual: {
      bake: function (row, x, bt, ctx) {
        const src = srcForRow(row, ctx);
        return outputRaw(x, src.white, 1.0, src.lift);
      },
      fingerprintExtra: '',
    },
    // ★ 阶段 3：BT.2394 分段 SDR 映射
    bt2394: {
      bake: function (row, x, bt, ctx) {
        const src = srcForRow(row, ctx);
        const xx = Math.min(Math.max(x, 0), 1);
        let mapped;
        if (xx <= 0.18) {
          mapped = xx * (0.22 / 0.18);
        } else {
          const t = (xx - 0.18) / (1.0 - 0.18);
          mapped = 0.22 + t * (1.0 - 0.22) * (1.0 - 0.15 * t * t);
        }
        return outputRaw(mapped, src.white, 1.0, src.lift);
      },
      fingerprintExtra: '|bt2394',
    },
    // ★ 阶段 3：ACES tone mapping
    aces: {
      bake: function (row, x, bt, ctx) {
        const src = srcForRow(row, ctx);
        const xx = Math.min(Math.max(x, 0), 1);
        const a = 2.51, b = 0.03, c = 2.43, d = 0.59, e = 0.14;
        const denom = xx * (a - b * xx) + c * (1 - xx) * (d - e * (1 - xx));
        const mapped = (xx * (a + b * xx)) / Math.max(denom, 1e-6);
        return outputRaw(mapped, src.white, 1.0, src.lift);
      },
      fingerprintExtra: '|aces',
    },
    perception: {
      bake: function (row, x, bt, ctx) {
        const isSdrRow = row === 0 || row === 2 || row === 3;
        const px = isSdrRow
          ? piecewisePQDelta(x, ctx.perception.strength, ctx.perception.envBrightness)
          : x;
        const baseBake = CURVES[ctx.baseCurveId || 'dual'].bake;
        return baseBake(row, px, bt, ctx);
      },
      fingerprintExtra: function (bt) {
        const p = (bt && bt.perception) || {};
        const env = Number(p.envBrightness);
        return '|p' + (Number(p.strength) || 0).toFixed(2)
          + '|' + (isFinite(env) ? env : 50)
          + '|tc' + ((bt && bt.toneMappingCurve) || 'bt2446a');
      },
    },
  };

  function registerCurve(id, def) {
    if (!id || typeof def !== 'object' || !def || typeof def.bake !== 'function') return false;
    CURVES[id] = def;
    return true;
  }

  function buildDualLut(bt, size, curveId) {
    const n = Math.max(2, Math.min(1024, Math.round(size || 256)));
    const sdr = resolveTargets(bt, false);
    const hdr = resolveTargets(bt, true);
    // 8bit：暗部层 1.15 本就低于 1.25 上限，只有亮部层会被收敛到 1.25
    const darkSdr = resolveTargets(DUAL_DARK, false);
    const brightSdr = resolveTargets(DUAL_BRIGHT, false);
    const darkHdr = resolveTargets(DUAL_DARK, true);
    const brightHdr = resolveTargets(DUAL_BRIGHT, true);
    const out = new Uint16Array(n * DUAL_ROWS);
    const curve = CURVES[curveId || 'dual'];
    const perception = (bt && bt.perception) || {};
    const ctx = {
      sdr: sdr, hdr: hdr, darkSdr: darkSdr, brightSdr: brightSdr,
      darkHdr: darkHdr, brightHdr: brightHdr,
      // ★ 阶段 3：基础曲线 ID（perception 包裹它时用）
      baseCurveId: curveId === 'perception' ? baseCurveKey(bt) : (curveId || 'dual'),
      perception: {
        strength: Math.min(Math.max(Number(perception.strength) || 0, 0), 1),
        envBrightness: Math.min(Math.max(perception.envBrightness == null ? 50 : perception.envBrightness, 0), 100),
      },
    };
    for (let i = 0; i < n; i++) {
      // 线性 x = i/(n-1) → 幂律 x = (i/(n-1))^GAMMA（暗部加密）
      const x = Math.pow(i / (n - 1), LUT_GAMMA);
      for (let row = 0; row < DUAL_ROWS; row++) {
        out[row * n + i] = toHalf(curve.bake(row, x, bt, ctx));
      }
    }
    return out;
  }

  // LUT 指纹：P3-2 起把 DUAL_* 常量的实际值也纳入指纹，
  // 改双层曲线参数时不再需要手动升级 'L6|' 前缀。
  function lutFingerprint(bt, curveId) {
    const sdr = resolveTargets(bt, false);
    const hdr = resolveTargets(bt, true);
    const curve = CURVES[curveId || 'dual'];
    const extra = typeof curve.fingerprintExtra === 'function'
      ? curve.fingerprintExtra(bt) : (curve.fingerprintExtra || '');
    return 'L' + DUAL_ROWS + '|g' + LUT_GAMMA + '|'
      + DUAL_DARK.targetWhite + '|' + DUAL_DARK.targetMid + '|'
      + DUAL_BRIGHT.targetWhite + '|' + DUAL_BRIGHT.targetMid + '|'
      + sdr.white.toFixed(4) + '|' + sdr.lift.toFixed(4) + '|'
      + hdr.white.toFixed(4) + '|' + hdr.lift.toFixed(4)
      + extra;
  }

  global.HdrToneMath = {
    lumaAt: lumaAt,
    outputAt: outputAt,
    outputRaw: outputRaw,
    toHalf: toHalf,
    buildDualLut: buildDualLut,
    DUAL_ROWS: DUAL_ROWS,
    LUT_GAMMA: LUT_GAMMA,
    SDR_KNEE: SDR_KNEE,
    SDR_KNEE_WIDTH: SDR_KNEE_WIDTH,
    lutFingerprint: lutFingerprint,
    solveLift: solveLift,
    resolveTargets: resolveTargets,
    // 观感增强曲线族（2.0）
    piecewisePQDelta: piecewisePQDelta,
    envFactor: envFactor,
    smoothStrength: smoothStrength,
    registerCurve: registerCurve,
    baseCurveKey: baseCurveKey,
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);

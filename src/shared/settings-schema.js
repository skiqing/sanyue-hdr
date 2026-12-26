/*! 卅月 HDR (HDR Vision) · Copyright (c) 2026 卅月 · Source licensed under MIT (see LICENSE) · Name and logo reserved · https://skiqing.github.io/sanyue-hdr/ */
/**
 * 设置单一来源（Phase 0 / P0-2）
 *
 * 在此之前 DEFAULT_SETTINGS、PRESETS、CURRENT_SETTINGS_VERSION 分别存在于
 * popup.js 与 service-worker.js，且迁移里硬编码了预设目标值，导致出现过
 * 「预设是高动态、实际白点却是 1.20 / 1.25」的不一致。
 *
 * 本文件由 content script / popup / service worker 三端共同加载：
 *   - manifest.content_scripts：排在 tone-math.js 之前
 *   - popup.html：排在 popup.js 之前
 *   - service-worker.js：importScripts('../shared/settings-schema.js')
 *
 * 关键约定：storage 中保存的是「用户意图」，不保存按画布能力收敛后的值。
 * 8bit 画布的白点收敛由 tone-math.resolveTargets() 在渲染端完成。
 */
(function (global) {
  'use strict';

  const CURRENT_SETTINGS_VERSION = 23;

  // ==================== 预设 ====================
  const POWER_PRESETS = {
    standard: {
      label: 'presetStandard',
      labelDesc: 'presetStandardDesc',
      settings: {
        brightnessThreshold: 0.75,
        maxBoost: 1.4,
        exposure: 0.2,
        saturation: 1.2,
        peakBrightness: 10.0,
        shadowThreshold: 0.15,
        shadowCrush: 0.0,
      },
    },
    vivid: {
      label: 'presetVivid',
      labelDesc: 'presetVividDesc',
      settings: {
        brightnessThreshold: 0.55,
        maxBoost: 1.8,
        exposure: 0.1,
        saturation: 1.2,
        peakBrightness: 30.0,
        shadowThreshold: 0.15,
        shadowCrush: 0.15,
      },
    },
    softNatural: {
      label: 'presetSoftNatural',
      labelDesc: 'presetSoftNaturalDesc',
      settings: {
        brightnessThreshold: 0.7,
        maxBoost: 1.4,
        exposure: 0.2,
        saturation: 1.1,
        peakBrightness: 10.0,
        shadowThreshold: 0.15,
        shadowCrush: 0.0,
      },
    },
  };

  const BT2446A_PRESETS = {
    faithful: {
      label: 'presetFaithful',
      labelDesc: 'presetFaithfulDesc',
      settings: { exposure: 0.0, saturation: 1.0, targetWhite: 1.25, targetMid: 0.50 },
    },
    clarity: {
      label: 'presetClarity',
      labelDesc: 'presetClarityDesc',
      settings: { exposure: 0.0, saturation: 1.05, targetWhite: 1.25, targetMid: 0.52 },
    },
    cinema: {
      label: 'presetCinema',
      labelDesc: 'presetCinemaDesc',
      settings: { exposure: 0.0, saturation: 1.0, targetWhite: 1.15, targetMid: 0.46 },
    },
    highDynamic: {
      label: 'presetHighDynamic',
      labelDesc: 'presetHighDynamicDesc',
      hdrOnly: true,
      settings: { exposure: 0.0, saturation: 1.10, targetWhite: 1.4, targetMid: 0.50 },
    },
    // 2.0 主打预设「会员级观感」：A=0.35 / 暗房 / detail 见 GLOBAL_RECOMMENDED 注释
    memberLook: {
      label: 'presetMemberLook',
      labelDesc: 'presetMemberLookDesc',
      settings: {
        exposure: 0.0, saturation: 1.05, targetWhite: 1.25, targetMid: 0.50,
        perception: { strength: 0.35, envBrightness: 20 },
      },
    },
    // v14：删除 twoLayer（早期「伪双层」曲线预设）。
    // 它只改 4 个曲线标量，不会打开 dualLayer 开关，名字与实现长期不符；
    // 其观感（1.45 / 0.48 / 1.12）由 v14 迁移原样保留为用户自定义值。
  };

  // 1.2.31：全局推荐设置（一键应用）。覆盖映射方案 / 预设 / 接管 / 双层 / deband / CAS / 增益。
  //   1.2.32：高光上限仍属于用户选择，只在超过物理余量时下调，不强制回推荐基线。
  //   仍不写 hdrPeakNits / sdrSliderPercent —— 显示器物理峰值与系统同步参考白是
  //   用户事实，只能由「应用推荐」弹层里的显式输入提供。
  //   saturation 属于参数组，由调用方写 activeGroup()。
  const GLOBAL_RECOMMENDED = {
    mappingMode: 'bt2446a',
    presetByMode: { power: 'vivid', bt2446a: 'highDynamic' },
    hdrSourceMode: 'auto',
    canvasMode: 'auto',
    capturePath: 'auto',
    outputGain: 1.05,
    dualLayer: { enabled: true, layers: 2, mode: 'local', radius: 12, detail: 1.10, split: 0.5, soft: 0.15 },
    deband: { enabled: true, threshold: 0.012 },
    sharpen: { enabled: false, strength: 0.5 },
  };
  const GLOBAL_RECOMMENDED_SATURATION = 1.10;

  const HD = BT2446A_PRESETS.highDynamic.settings;
  const FAITHFUL = BT2446A_PRESETS.faithful.settings;

  // ==================== 数值范围（P2-5 单一来源） ====================
  // 以前同一条范围写在三处且互不一致：popup.html 的 min/max、normalizeSettings
  // 里的字面量、utils.computeUniformData 里的夹紧。典型症状是 radius=40 时
  // 滑块停在 32（HTML 上限）而渲染实际用 40；峰值 2500 时读数按 4000 算余量。
  //
  // 这里存的是「storage 里的值」的域。displayScale 表示该字段在 UI 上按百分比
  // 展示（0.75 ↔ 75%），popup 用 min/max × displayScale 设置控件。
  // ★ 2.1：三个枚举型画质选项的唯一口径。存储/渲染端一律用下标数字，
  //   popup 的 select 只负责在「下标 ↔ option value 字符串」之间换算。
  //   顺序即下标，新增项只能追加到末尾（否则已存配置会错位）。
  const SCALE_ALGORITHMS = ['box', 'lanczos', 'bicubic'];
  const GAMUT_MAPPINGS = ['off', 'clip', 'compress'];
  const FRAME_INTERPOLATION_MODES = ['off', 'blend', 'rife'];

  const RANGES = {
    // 输出 / 画面
    sdrSliderPercent: { min: 0, max: 100, step: 1 },
    hdrPeakNits: { min: 400, max: 2000, step: 50 },
    // 上限 = 物理可达的最大余量 = 峰值上限 ÷ 参考白下限 = 2000 ÷ (80 + 0×4) = 25。
    // 这只是 storage 域：真正写进 uniform 的值仍由 computeUniformData 按当前
    // headroom 夹紧（min(设定, 余量)），所以调高上限不会让画面冲出面板能力。
    // 1.3.28：旧值 2.0 与物理无关，1000 nits 屏在 35% 白点下余量 4.55× 会被腰斩。
    highlightCeiling: { min: 1.0, max: 25, step: 0.01 },
    outputGain: { min: 0.4, max: 1.6, step: 0.01 },
    renderScale: { min: 0.25, max: 1.0, step: 0.05 },
    // 阶段 3：8K 内存预算上浮（MB），默认 320，显式开启后可到 512
    memoryBudgetMB: { min: 256, max: 512, step: 16 },
    cropTopPx: { min: 0, max: 64, step: 1 },
    // 色调曲线
    exposure: { min: -2.0, max: 2.0, step: 0.01 },
    saturation: { min: 0.0, max: 2.0, step: 0.01 },
    peakBrightness: { min: 1.0, max: 30.0, step: 0.01 },
    targetWhite: { min: 1.0, max: 2.0, step: 0.01 },
    targetMid: { min: 0.30, max: 0.70, step: 0.01 },
    // 2.0 观感增强：映射强度 A（0=默认档零差异）与环境亮度（0..100，50=中性）
    perceptionStrength: { min: 0.0, max: 1.0, step: 0.01 },
    perceptionEnv: { min: 0, max: 100, step: 1 },
    brightnessThreshold: { min: 0.30, max: 1.00, step: 0.01, displayScale: 100 },
    maxBoost: { min: 1.0, max: 3.0, step: 0.01 },
    shadowThreshold: { min: 0.05, max: 0.30, step: 0.01, displayScale: 100 },
    shadowCrush: { min: 0.0, max: 1.0, step: 0.01 },
    // 分层合成：1 = 单层（关闭），2 = 现有 base/detail，3~4 = 多尺度级联
    dualLayers: { min: 1, max: 4, step: 1 },
    dualRadius: { min: 4, max: 32, step: 1 },
    dualDetail: { min: 0.4, max: 2.0, step: 0.05 },
    dualSplit: { min: 0.1, max: 0.9, step: 0.01 },
    dualSoft: { min: 0.02, max: 0.4, step: 0.01 },
    // 画质增强
    debandThreshold: { min: 0.002, max: 0.03, step: 0.001 },
    sharpenStrength: { min: 0.0, max: 1.0, step: 0.01 },
    // 1.3.34：A2 颗粒（amount 编码空间幅度 / scale 颗粒粗细 texel:px）
    grainAmount: { min: 0, max: 0.5, step: 0.01 },
    grainScale: { min: 8, max: 64, step: 1 },
    // 1.3.35：B1 前置去噪强度（0~1；σ/门控常量固定在 shader 的 DETAIL 区）
    denoiseStrength: { min: 0, max: 1, step: 0.01 },
    // ★ 阶段 1：缩放算法（box/bilinear → lanczos-3 → bicubic）
    scaleAlgorithm: { min: 0, max: SCALE_ALGORITHMS.length - 1, step: 1 },
    // ★ 阶段 2：色域映射（off → clip → compress）
    gamutMapping: { min: 0, max: GAMUT_MAPPINGS.length - 1, step: 1 },
    // ★ 阶段 4：帧插值（off → blend → rife）
    frameInterpolation: { min: 0, max: FRAME_INTERPOLATION_MODES.length - 1, step: 1 },
    // ★ 2.2.15（P0）：手动上限扩到 240（覆盖 144/165/240Hz 屏；跟随刷新率开启时不读）
    rifeMaxFps: { min: 30, max: 240, step: 5 },
    // ★ 2.2.8：RIFE 整数插帧倍率（2×/3×/4×）；有效输出 = min(源×倍率, 最高帧率)
    rifeMultiplier: { min: 2, max: 4, step: 1 },
  };

  // Windows SDR 亮度滑块 → nits（popup 读数与渲染端 headroom 必须同一口径）
  function sliderToNits(percent) {
    return 80 + percent * 4;
  }

  // 按范围夹紧；非数值 / NaN / Infinity 一律退回 fallback。
  // 之所以不接受字符串数字：导入的快照可能是手工编辑的，"0.8" 这类值
  // 在后续 Math.pow / 比较里行为不一致，宁可退回默认。
  // 未知 name 说明调用方写错了字段名：以前原样返回 value，等于「静默不夹紧」，
  // 比退回 fallback 更难排查。现在一律回退（已验证现有调用点的 key 全在 RANGES）。
  function clampField(name, value, fallback) {
    const range = RANGES[name];
    if (!range) return fallback;
    if (typeof value !== 'number' || !isFinite(value)) return fallback;
    return Math.min(Math.max(value, range.min), range.max);
  }

  // ==================== 数值校验（唯一实现） ====================
  // 「峰值 / SDR 亮度」这套规则曾被写三遍：recommendedTargets 内联一份、
  // resolveRecommendation 的 isValid* 一份、popup 的 readRecommendedInputs 一份。
  // 三份都要跟着 RANGES 改，上一轮就漏同步过一处。这里收敛成两层：
  //   parseIntInput          只判「文本格式」（表单输入）
  //   validatePeakNits 等    只判「数值合法性」（类型 / 范围 / 步长）
  // 两层分开是因为调用方拿到的形态不同：storage 里已是 number，表单里是字符串。
  // 合成一层就只能放宽类型判断，让 '1000' 这类字符串混过 storage 校验。
  //
  // 判定顺序即错误优先级：类型 → 范围 → 步长。返回的 code 供 UI 映射本地化文案，
  // reason 是同一句话的中文形态，供日志与无 i18n 的场景兜底。

  // 「是不是有限数」在本文件里出现过近十次（校准、迁移、推荐都在判），
  // 单独写一遍比每处都重复 `typeof x === 'number' && isFinite(x)` 更不容易漏。
  // 注意它只管类型与有限性，不管范围 —— 范围判定走 inRange / validate*。
  function isFiniteNumber(value) {
    return typeof value === 'number' && isFinite(value);
  }

  // 只判「有限数且落在区间内」，不要求整数 —— 取整是调用方策略
  // （snapshot 里的 35.7 要四舍五入，表单里的 35.7 要报错）。
  function inRange(value, range) {
    return isFiniteNumber(value) && value >= range.min && value <= range.max;
  }

  // 只接受可选符号 + 十进制数字。Number() 会放过 '1e3' / '0x3E8' / '1000.0'，
  // 它们在滑杆上都是无效表达：读数和实际取值看起来一样，精度却已经变了。
  // 超过 2^53 的整数会静默丢精度，同样视为非法（RANGES 上界远小于它，
  // 这里拦在前面只是为了让「格式错误」和「范围错误」不互相冒充）。
  const INTEGER_TEXT = /^[+-]?\d+$/;

  function parseIntInput(value) {
    if (typeof value === 'number') return Number.isSafeInteger(value) ? value : null;
    if (typeof value !== 'string') return null;
    const text = value.trim();
    if (!INTEGER_TEXT.test(text)) return null;
    const n = Number(text);
    return Number.isSafeInteger(n) ? n : null;
  }

  function validatePeakNits(value) {
    if (!isFiniteNumber(value) || !Number.isInteger(value)) {
      return { ok: false, code: 'type', field: 'peakNits', reason: '显示器峰值必须是整数' };
    }
    const range = RANGES.hdrPeakNits;
    if (!inRange(value, range)) {
      return {
        ok: false, code: 'range', field: 'peakNits',
        reason: '显示器峰值需在 ' + range.min + '–' + range.max + ' nits 之间',
      };
    }
    // 高级设置里的峰值滑杆 step=50；非 50 倍数的值会被 range 控件吸附，
    // 导致读数 401、滑块停 400。直接拒绝，避免显示与生效不一致。
    if (value % range.step !== 0) {
      return {
        ok: false, code: 'step', field: 'peakNits',
        reason: '显示器峰值需按 ' + range.step + ' nits 递增',
      };
    }
    return { ok: true, code: 'ok', field: null, reason: '', value };
  }

  function validateSdrPercent(value) {
    if (!isFiniteNumber(value) || !Number.isInteger(value)) {
      return { ok: false, code: 'type', field: 'sdrPercent', reason: '系统 SDR 亮度必须是整数' };
    }
    const range = RANGES.sdrSliderPercent;
    if (!inRange(value, range)) {
      return {
        ok: false, code: 'range', field: 'sdrPercent',
        reason: '系统 SDR 亮度需在 ' + range.min + '–' + range.max + ' 之间',
      };
    }
    return { ok: true, code: 'ok', field: null, reason: '', value };
  }

  // ==================== 系统 SDR 亮度同步（1.2.26） ====================
  // 浏览器扩展读不到 Windows 的「SDR 内容亮度」滑块，只能由用户明确告知。
  // 这里只定义规则，不含 UI / storage：popup 负责在保存失败时整体回退。
  const CALIBRATION_VERSION = 1;
  // 只认这些字段可被校准派生；其余（白点、曲线、开关、峰值等）属于用户意图
  // 或显示器物理事实，同步系统亮度时一律不动。
  const CALIBRATABLE_FIELDS = ['sdrSliderPercent', 'highlightCeiling'];

  function emptyCalibration() {
    return {
      version: CALIBRATION_VERSION,
      sdrPercent: null,
      nits: null,
      appliedAt: 0,
      source: 'manual',
      derived: {},
      previous: {},
    };
  }

  // 导入快照里的 calibration 可能缺字段 / 带任意 key，逐字段重建。
  function normalizeCalibration(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyCalibration();
    if (raw.version !== CALIBRATION_VERSION) return emptyCalibration();
    // 范围判定复用 inRange，取整留在这里：快照里的 35.7 表示「四舍五入后的
    // 35.7」，而表单里的 35.7 必须报错 —— 两个场景的取整策略不同，不能合并。
    const pct = inRange(raw.sdrPercent, RANGES.sdrSliderPercent)
      ? Math.round(raw.sdrPercent) : null;
    const nits = (isFiniteNumber(raw.nits) && raw.nits > 0) ? raw.nits : null;
    const cleanMap = (obj) => {
      const out = {};
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
      for (const key of CALIBRATABLE_FIELDS) {
        if (!isFiniteNumber(obj[key])) continue;
        out[key] = clampField(key, obj[key], DEFAULT_SETTINGS[key]);
      }
      return out;
    };
    return {
      version: CALIBRATION_VERSION,
      sdrPercent: pct,
      nits: nits,
      appliedAt: (isFiniteNumber(raw.appliedAt) && raw.appliedAt > 0) ? raw.appliedAt : 0,
      source: raw.source === 'import' ? 'import' : 'manual',
      derived: cleanMap(raw.derived),
      previous: cleanMap(raw.previous),
    };
  }

  /**
   * 由用户告知的系统 SDR 亮度百分比推导需要变化的参数。
   * 纯函数：不改入参、不写 storage、不读时间以外的外部状态。
   *
   * 返回 {
   *   ok, changed, reason, next, derived, skipped, warnings, nits, headroom
   * }
   *
   * 映射规则（明确边界）：
   *   sdrSliderPercent —— 同步目标本身，总是写成用户告知的百分比。
   *   highlightCeiling —— 仅当该字段仍属于「上次校准写入的值 / 从未校准时的
   *                       schema 默认值」时才按物理余量重算；用户手动改过就跳过。
   *   其余字段 —— 一律保留（白点 / 中调 / 曝光 / 增益 / 峰值 / 开关 / 路径…）。
   *
   * 重复与无效调整：
   *   - 百分比相同且没有派生字段需要变化 → changed:false，调用方不应写盘。
   *   - 用户改过的派生字段记录到 skipped，不覆盖。
   *
   * 边界：
   *   percent 必须是 0–100 的有限数（不接受字符串 / NaN / Infinity）。
   *   nits = 80 + pct*4 ∈ [80, 480]；headroom = hdrPeakNits / nits。
   *   推荐上限 = clamp(min(默认 1.2, headroom), 1.0, RANGES.highlightCeiling.max)。
   *   默认值仍是保守的 1.2，不随余量自动放大 —— 同步只负责「不越界」，不负责「吃满」。
   *   headroom < 1 表示显示器峰值低于系统参考白 →  warnings 提示，不拒绝同步。
   */
  function computeCalibration(settings, percent) {
    const fail = (reason) => ({
      ok: false, changed: false, reason, next: null,
      derived: {}, skipped: [], warnings: [], nits: null, headroom: null,
    });
    const sdrRange = RANGES.sdrSliderPercent;
    const span = sdrRange.min + '–' + sdrRange.max;
    if (!isFiniteNumber(percent)) {
      return fail('系统亮度必须是 ' + span + ' 的数字');
    }
    // 与沿用同一区间的 validateSdrPercent 共用 inRange：范围定义只留 RANGES 一处，
    // 改区间时两条路径（同步 / 推荐）不会各自漂移。
    if (!inRange(percent, sdrRange)) {
      return fail('系统亮度必须在 ' + span + ' 之间');
    }

    const pct = Math.round(percent);
    const base = settings && typeof settings === 'object' ? settings : DEFAULT_SETTINGS;
    const cal = normalizeCalibration(base.calibration);
    const nits = sliderToNits(pct);
    const peak = clampField('hdrPeakNits', base.hdrPeakNits, DEFAULT_SETTINGS.hdrPeakNits);
    const headroom = peak / Math.max(nits, 1);

    // 字段所有权：首次同步时只有 schema 默认值算「我们拥有的」；
    // 之后只有仍等于上次 derived 值的字段才算。
    const owns = (field) => {
      const current = base[field];
      if (cal.sdrPercent === null) return current === DEFAULT_SETTINGS[field];
      const last = cal.derived[field];
      if (last !== undefined) return current === last;
      // 上次因用户改过而 skipped：改回 schema 默认值即重新获得所有权
      return current === DEFAULT_SETTINGS[field];
    };

    const next = deepClone(base);
    const derived = {};
    const previous = {};
    const skipped = [];

    // sdrSliderPercent 是同步目标本身，总是写入（它不是「其他用户设置」）。
    if (next.sdrSliderPercent !== pct) previous.sdrSliderPercent = next.sdrSliderPercent;
    next.sdrSliderPercent = pct;
    derived.sdrSliderPercent = pct;

    // highlightCeiling 受物理余量约束，但只在未被用户改动时派生。
    const recommended = Math.min(
      Math.max(Math.min(DEFAULT_SETTINGS.highlightCeiling, headroom), RANGES.highlightCeiling.min),
      RANGES.highlightCeiling.max
    );
    if (owns('highlightCeiling')) {
      if (next.highlightCeiling !== recommended) previous.highlightCeiling = next.highlightCeiling;
      next.highlightCeiling = recommended;
      derived.highlightCeiling = recommended;
    } else if (cal.sdrPercent !== null || base.highlightCeiling !== DEFAULT_SETTINGS.highlightCeiling) {
      skipped.push('highlightCeiling');
    }

    const ceilingUnchanged = base.highlightCeiling === next.highlightCeiling;
    const percentUnchanged = base.sdrSliderPercent === pct;
    const derivedUnchanged = CALIBRATABLE_FIELDS.every((k) => cal.derived[k] === derived[k]);
    if (percentUnchanged && ceilingUnchanged && derivedUnchanged && cal.sdrPercent === pct) {
      return {
        ok: true, changed: false, reason: '系统亮度未变化，无需调整', next: base,
        derived, skipped, warnings: [], nits, headroom,
      };
    }

    next.calibration = {
      version: CALIBRATION_VERSION,
      sdrPercent: pct,
      nits,
      appliedAt: Date.now(),
      source: 'manual',
      derived,
      previous,
    };

    const warnings = [];
    if (headroom < 1) {
      warnings.push('显示器峰值 ' + peak + ' nits 低于系统参考白 ' + nits +
        ' nits，高光会被面板裁切；请调低系统 SDR 亮度或提高显示器峰值设置');
    }
    return {
      ok: true, changed: true, reason: '', next, derived, skipped, warnings, nits, headroom,
    };
  }

  // ==================== 自动调参：片源分型（纯函数，三端共用） ====================
  // 设计见工作区《HDR Vision 自动调参设计》§1/§2。采集在 content 侧（utils.js），
  // 分型在这里：popup / service worker / 测试都直接调，不各自抄一份规则。
  //
  // 证据形态（collectAutoTuneEvidence 产出）：
  //   { srcKey, resolutionTier, transfer, hdrDisplay,
  //     bitrate: { kbps, tier, lineKbps, low } | null, peakMissing, stableForSec }
  //
  // 正向证据原则：bitrate 为 null（未知）时绝不判 lowBitrate ——
  // MSE / 跨源拿不到码率是常态，猜错的代价（糊化正常画质）高于漏判。

  // 低码率线（kbps）：按分辨率档对照。4K 直播 8~15Mbps、1080p 低码 2~4Mbps，
  // 初版阈值偏保守，真机校准后只降不升。
  const BITRATE_LOW_LINE = {
    '720p': 1200,
    '1080p': 4000,
    '1440p': 8000,
    '4k': 15000,
    '8k': 30000,
  };

  // 分辨率档（按像素数分档，480p 与 720p 同档 —— 低码率线没有区分它们的必要）
  function resolutionTier(width, height) {
    const pixels = (width > 0 ? width : 0) * (height > 0 ? height : 0);
    if (pixels <= 921600) return '720p';      // ≤1280×720（含 480p/576p）
    if (pixels <= 2073600) return '1080p';    // ≤1920×1080
    if (pixels <= 3686400) return '1440p';    // ≤2560×1440
    if (pixels <= 8294400) return '4k';       // ≤3840×2160
    return '8k';
  }

  // 片源分型。纯函数：不读 storage、不读时间、不改入参。
  // 返回 { id, reasons, bitrateKnown }：
  //   id       —— 'lowBitrate' | 'hdrScreenMissingPeak' | 'nominal'
  //   reasons  —— 每条证据链，诊断面板直接展示
  //   bitrateKnown —— 码率是否已知（未知必须透出，不冒充高码率）
  function classifySource(evidence) {
    const fail = () => ({ id: 'nominal', reasons: ['证据不足'], bitrateKnown: false });
    if (!evidence || typeof evidence !== 'object') return fail();
    const reasons = [];
    let id = 'nominal';
    let bitrateKnown = false;

    // 码率证据：只有实测到「低于该档低码率线」才收紧。正证据原则。
    const bitrate = evidence.bitrate;
    if (bitrate && typeof bitrate === 'object' && bitrate.low === true) {
      bitrateKnown = true;
      id = 'lowBitrate';
      reasons.push('实测码率 ' + Math.round(bitrate.kbps) + ' kbps < 低码线 '
        + bitrate.lineKbps + ' kbps（' + bitrate.tier + ' 档）');
    } else if (bitrate && typeof bitrate === 'object') {
      bitrateKnown = true;
      reasons.push('实测码率 ' + Math.round(bitrate.kbps) + ' kbps ≥ 低码线 '
        + bitrate.lineKbps + ' kbps（' + bitrate.tier + ' 档），保持默认档');
    }

    // HDR 屏 + 峰值缺失/非法：物理事实缺失时按 schema 默认修复（不是猜值）。
    if (evidence.hdrDisplay === true && evidence.peakMissing === true) {
      if (id === 'nominal') id = 'hdrScreenMissingPeak';
      reasons.push('HDR 显示器已连接但 hdrPeakNits 缺失/非法，按 schema 默认修复');
    }

    if (id === 'nominal') reasons.length = 0;
    return { id, reasons, bitrateKnown };
  }

  // ==================== 自动调参：所有权账本与写映射（§3/§4） ====================
  // 账本形态：
  //   autoTune: { version, enabled,
  //              applied:   { field: { value, at, srcKey } },  // 我们写过什么
  //              previous:  { field: value },                   // 撤销用
  //              userTouched: { field: true } }                  // 用户改过 → 免疫
  //
  // 所有权判定（一个字段可被自动写的充要条件）：
  //   userTouched 没有它，且（applied 里上次是我们写的且现值未变，
  //   或 applied 里没有且现值仍等于 schema 默认）。
  // 用户手调过的字段永久免疫，直到自己改回默认值（沿用 computeCalibration 先例）。

  const AUTO_TUNE_VERSION = 2;

  // 自动调参可写字段白名单。新增字段必须同时补所有权判定与测试 ——
  // 「自动改善」与「自动覆盖」只隔一条白名单。
  // D1 v2：+ 'denoise.strength'（噪声分驱动，账本按字段隔离，v1 两字段路径零改动）
  // 注意：denoise.enabled 是布尔开关，不进这张表（valid/set 口径是数值）；
  //   它的所有权在 computeAutoTune 里单独判定（userTouched['denoise.enabled']）。
  const AUTO_TUNE_WRITABLE = ['deband.threshold', 'hdrPeakNits', 'denoise.strength'];

  // 账本持久化的键集 = 数值白名单 + 布尔开关。denoise.enabled 不进 AUTO_TUNE_WRITABLE
  // （那里的 get/set/valid 是数值口径），但它的所有权记录必须同等持久化 ——
  // 被归一化丢掉的话，下一次读数又会「自动开」一遍，而释放时也找不到
  // 「是我们开的」证据，永远关不回去。
  const AUTO_TUNE_LEDGER_KEYS = AUTO_TUNE_WRITABLE.concat(['denoise.enabled']);

  // D1 v2 噪声决策常量（score 域 = 编码域 luma 3×3 MAD ×255 ≈ 码值：
  // 干净 remux 0.5~1.5，低码率源 3~8。真机校准后只降不升）。
  const NOISE_HI = 2.5;   // 连续 NOISE_STREAK 次 > hi → 收紧 strength
  const NOISE_LO = 1.2;   // 连续 NOISE_STREAK 次 < lo → 释放回 schema 默认
  const NOISE_STREAK = 2; // 迟滞：单次读数不动，防参数在阈值附近震荡

  // score → strength 映射：3~8 线性内插到 0.4~0.8，clamp [0.3, 0.9]。
  // 上限保守（§1.3：误伤颗粒的代价高于压不净噪声）。纯函数。
  function noiseStrengthForScore(score) {
    const t = Math.max(0, Math.min(1, (score - 3) / 5));
    return Math.max(0.3, Math.min(0.9, 0.4 + t * 0.4));
  }

  // 字段访问器：账本键是点分路径，settings 是嵌套结构，集中一处避免
  // get/set 散落两处后漂移。valid 判「用户意图」：缺失/NaN/越界都属可修复态。
  const AUTO_TUNE_ACCESSORS = {
    'deband.threshold': {
      get: (s) => (s && s.deband) ? s.deband.threshold : undefined,
      set: (s, v) => { if (s && s.deband) s.deband.threshold = v; },
      def: () => DEFAULT_SETTINGS.deband.threshold,
      valid: (v) => isFiniteNumber(v) && v >= RANGES.debandThreshold.min && v <= RANGES.debandThreshold.max,
    },
    hdrPeakNits: {
      get: (s) => s ? s.hdrPeakNits : undefined,
      set: (s, v) => { if (s) s.hdrPeakNits = v; },
      def: () => DEFAULT_SETTINGS.hdrPeakNits,
      valid: (v) => isFiniteNumber(v) && v >= RANGES.hdrPeakNits.min && v <= RANGES.hdrPeakNits.max,
    },
    // D1 v2：噪声分驱动的去噪强度。valid 判「用户意图」：缺失/NaN/越界属可修复态。
    // 注意 enabled 用户关闭时 strength 无消费者 —— 免疫判定在 computeAutoTune 里
    // 额外查 denoise.enabled（accessor 只管 strength 本身）。
    'denoise.strength': {
      get: (s) => (s && s.denoise) ? s.denoise.strength : undefined,
      set: (s, v) => { if (s && s.denoise) s.denoise.strength = v; },
      def: () => DEFAULT_SETTINGS.denoise.strength,
      valid: (v) => isFiniteNumber(v) && v >= RANGES.denoiseStrength.min && v <= RANGES.denoiseStrength.max,
    },
  };

  function emptyAutoTune() {
    return {
      version: AUTO_TUNE_VERSION, enabled: true, applied: {}, previous: {}, userTouched: {},
      // D1 v2 迟滞状态：换源 / 死区读数时清零；落盘是「连续 N 次」的前提
      noise: { srcKey: null, hiStreak: 0, loStreak: 0 },
    };
  }

  // 导入快照 / storage 里的账本逐字段重建，不整包接收（与 normalizeCalibration 同款）。
  // v1 账本（version 1）兼容读：只增 noise 字段，不重排 —— 升级用户不丢 applied 记录。
  function normalizeAutoTune(raw) {
    const clean = emptyAutoTune();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return clean;
    if (raw.version !== AUTO_TUNE_VERSION && raw.version !== 1) return clean; // 账本不可信 → 从头来
    if (typeof raw.enabled === 'boolean') clean.enabled = raw.enabled;
    const isLedgerValue = (key, v) => (key === 'denoise.enabled'
      ? typeof v === 'boolean'
      : isFiniteNumber(v));
    const cleanMap = (obj, pick) => {
      const out = {};
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
      for (const key of AUTO_TUNE_LEDGER_KEYS) {
        const v = obj[key];
        if (pick === 'applied') {
          if (v && typeof v === 'object' && isLedgerValue(key, v.value)
            && isFiniteNumber(v.at) && typeof v.srcKey === 'string') {
            out[key] = { value: v.value, at: v.at, srcKey: String(v.srcKey).slice(0, 96) };
          }
        } else if (pick === 'previous') {
          if (isLedgerValue(key, v)) out[key] = v;
        } else if (v === true) {
          out[key] = true;
        }
      }
      return out;
    };
    clean.applied = cleanMap(raw.applied, 'applied');
    clean.previous = cleanMap(raw.previous, 'previous');
    clean.userTouched = cleanMap(raw.userTouched, 'userTouched');
    // noise 迟滞状态：srcKey 截断，streak 非负整数且封顶（防脏数据放大）
    if (raw.noise && typeof raw.noise === 'object' && !Array.isArray(raw.noise)) {
      const n = raw.noise;
      clean.noise.srcKey = typeof n.srcKey === 'string' ? n.srcKey.slice(0, 96) : null;
      const parseStreak = (v) => (isFiniteNumber(v) && v >= 0 ? Math.min(99, Math.floor(v)) : 0);
      clean.noise.hiStreak = parseStreak(n.hiStreak);
      clean.noise.loStreak = parseStreak(n.loStreak);
    }
    return clean;
  }

  // 所有权判定。settings 为现值，ledger 为账本（已 normalize）。
  // 从未写过时的判据：现值属于「用户意图」（合法且非默认）才免疫 ——
  // 缺失 / NaN / 越界都是可修复态（修复不是猜值，是把物理事实补回 schema 默认）。
  function autoTuneOwns(settings, ledger, key) {
    if (ledger.userTouched[key]) return false;
    const acc = AUTO_TUNE_ACCESSORS[key];
    if (!acc) return false;
    const cur = acc.get(settings);
    const last = ledger.applied[key];
    if (last) return cur === last.value;
    return !acc.valid(cur) || cur === acc.def();
  }

  /**
   * 自动调参的唯一写映射。纯函数：不改入参、不写 storage、不读时间以外的外部状态。
   *
   * 返回 { ok, changed, reason, next, applied, previous, skipped, warnings, classification }
   *   - changed:false 表示无需写盘（已关闭 / 无动作 / 与现状一致）
   *   - skipped: 所有权外的字段（用户已手调 / 功能已关），只记录不覆盖
   *
   * 映射规则（§3）：
   *   lowBitrate            → deband.threshold 按实测码率在 0.008~0.012 内插收紧
   *                          （deband 已关闭则跳过 —— 调一个不起作用的参数无意义）
   *   hdrScreenMissingPeak  → hdrPeakNits 修复为 schema 默认（物理事实缺失，不是猜值）
   *   noise.score（D1 v2）   → denoise.enabled（用户从未碰过才自动开）
   *                          + denoise.strength 迟滞调参，独立于片源分型
   *                          （MSE/跨源码率不可见 = v1 盲区，像素实测对所有片源有效）
   *   其余字段一律不动。
   *
   * @param settings 现值（storage 读出，已 normalize）
   * @param evidence v1 片源证据（可空 —— noise 分支不依赖它）
   * @param noise    { srcKey, score, p90 } | null（D1 v2 噪声读数，可空）
   */
  function computeAutoTune(settings, evidence, noise) {
    const base = settings && typeof settings === 'object' ? settings : DEFAULT_SETTINGS;
    const ledger = normalizeAutoTune(base.autoTune);
    const cls = classifySource(evidence || {});
    const noop = (reason) => ({
      ok: true, changed: false, reason, next: null,
      applied: {}, previous: {}, skipped: [], warnings: [], classification: cls,
    });

    if (!ledger.enabled) return noop('自动调参已关闭');

    const next = deepClone(base);
    next.autoTune = ledger;
    const applied = {};
    const previous = {};
    const skipped = [];
    const warnings = [];
    const at = Date.now();
    // 迟滞状态变化（streak 增减 / 换源清零）也要落盘 —— 否则「连续 2 次」
    // 跨消息永远凑不满，迟滞形同虚设。字段值未变但状态变了 = 一次真实写盘。
    let noiseDirty = false;

    // ★ D1 v2：噪声分驱动的 denoise.strength。必须在 nominal 早退之前 ——
    //   MSE/跨源片源 cls.id === 'nominal'（码率证据不可得），恰是 v2 的核心增量。
    //   noiseRan：读数有效且进了分支。nominal 早退只挡「噪声没读数」的情况，
    //   否则本分支的 skipped（免疫/已是目标值/源变干净）会被 noop 的空数组吞掉。
    let noiseRan = false;
    if (noise && typeof noise === 'object' && isFiniteNumber(noise.score)) {
      noiseRan = true;
      const srcKey = typeof noise.srcKey === 'string' ? noise.srcKey.slice(0, 96) : null;
      const n = ledger.noise;
      if (n.srcKey !== srcKey) {
        n.srcKey = srcKey;
        n.hiStreak = 0;
        n.loStreak = 0;
        noiseDirty = true; // 换源：连击清零（新源的「连续」从头数）
      }
      const score = noise.score;
      if (score > NOISE_HI) {
        if (n.loStreak > 0) { n.loStreak = 0; noiseDirty = true; }
        if (n.hiStreak < NOISE_STREAK) { n.hiStreak += 1; noiseDirty = true; }
        if (n.hiStreak >= NOISE_STREAK && next.denoise) {
          // ★ 总开关：只调 strength 不动 enabled 的话，写入没有消费者 —— 账本记
          //   了「已调参」而画面上什么都没发生（popup 与诊断会互相打架）。
          //   三条守卫：当前没开、用户从未碰过开关、账本里也没有我们开过的记录。
          if (next.denoise.enabled !== true
            && !ledger.userTouched['denoise.enabled']
            && !ledger.applied['denoise.enabled']) {
            previous['denoise.enabled'] = false;
            next.denoise.enabled = true;
            applied['denoise.enabled'] = { value: true, at, srcKey: srcKey || '' };
            warnings.push('源噪声 ' + score + ' → 自动开启前置去噪');
          }
          if (next.denoise.enabled !== true) {
            // 用户明确关掉（userTouched）或开关状态存疑时不动强度 —— 无消费者
            skipped.push('denoise.strength（前置去噪未开启）');
          } else if (!autoTuneOwns(next, ledger, 'denoise.strength')) {
            skipped.push('denoise.strength（用户已手调，自动调参免疫）');
          } else {
            const acc = AUTO_TUNE_ACCESSORS['denoise.strength'];
            const target = noiseStrengthForScore(score);
            const cur = acc.get(next);
            if (cur === undefined) {
              skipped.push('denoise.strength（配置缺 denoise 段，跳过）');
            } else if (Math.abs(cur - target) < 1e-9) {
              skipped.push('denoise.strength（已是目标值）');
            } else {
              // 变好不追：对比的是「上次自动写的值」，不是当前字段值 ——
              // 首写（从未自动写过）允许任何方向（初始检测，f(score) 是实测
              // 校准值，低于默认也照写）；写过之后再变干净（target 低于上次
              // 自动值）不回写，避免把参数来回拉扯。
              const lastAuto = ledger.applied['denoise.strength'];
              if (lastAuto && target < lastAuto.value) {
                skipped.push('denoise.strength（源变干净，不回写）');
              } else {
                previous['denoise.strength'] = cur;
                applied['denoise.strength'] = { value: target, at, srcKey: srcKey || '' };
                acc.set(next, target);
                warnings.push('源噪声 ' + score + ' → 去噪强度 ' + cur + ' → ' + target);
              }
            }
          }
        }
      } else if (score < NOISE_LO) {
        if (n.hiStreak > 0) { n.hiStreak = 0; noiseDirty = true; }
        if (n.loStreak < NOISE_STREAK) { n.loStreak += 1; noiseDirty = true; }
        if (n.loStreak >= NOISE_STREAK && next.denoise) {
          // 顺序：先释放强度，再撤总开关 —— 反过来的话开关已关，strength 的
          // 「无消费者」守卫会把释放吞掉，默认值永远回不去。
          if (!autoTuneOwns(next, ledger, 'denoise.strength')) {
            skipped.push('denoise.strength（用户已手调，自动调参免疫）');
          } else {
            const acc = AUTO_TUNE_ACCESSORS['denoise.strength'];
            const cur = acc.get(next);
            if (cur === undefined) {
              skipped.push('denoise.strength（配置缺 denoise 段，跳过）');
            } else if (cur === acc.def()) {
              skipped.push('denoise.strength（已是默认值）');
            } else {
              // 释放：写回 schema 默认并移除 applied（字段回到「从未写过」状态，
              // 下次收紧重新累计所有权）
              previous['denoise.strength'] = cur;
              acc.set(next, acc.def());
              delete ledger.applied['denoise.strength'];
              warnings.push('源噪声 ' + score + ' → 去噪强度释放回默认 ' + acc.def());
            }
          }
          // 自动开的开关一并收起：只收「账本记着我们开的」且用户没碰过的那一个，
          // 用户自己开的永远不关（干净源零变化只针对我们自动引入的改动）。
          if (ledger.applied['denoise.enabled']
            && !ledger.userTouched['denoise.enabled']
            && next.denoise.enabled === true) {
            previous['denoise.enabled'] = true;
            next.denoise.enabled = false;
            delete ledger.applied['denoise.enabled'];
            warnings.push('源变干净 → 关闭自动开启的前置去噪');
          }
        }
      } else {
        // 死区（lo ≤ score ≤ hi）：两边连击清零 —— 迟滞的核心，
        // 阈值附近的单次读数不推动参数
        if (n.hiStreak > 0 || n.loStreak > 0) {
          n.hiStreak = 0;
          n.loStreak = 0;
          noiseDirty = true;
        }
      }
    }

    if (cls.id === 'nominal' && !noiseRan && !noiseDirty) return noop('片源无需调参');

    if (cls.id === 'lowBitrate') {
      const b = evidence && evidence.bitrate;
      if (!b || typeof b !== 'object' || !isFiniteNumber(b.kbps)) {
        return noop('码率证据缺失');
      }
      // 按实测码率内插：恰好压线 = 默认 0.012，越低越收紧，下限 0.008
      //（docs/tuning-presets.md 的免费调参区间；RANGES 下界 0.002 更宽，不采用）
      const ratio = Math.max(0, Math.min(1, b.kbps / Math.max(b.lineKbps, 1)));
      const target = Math.max(0.008, Math.min(0.012, 0.012 * ratio));
      if (next.deband.enabled === false) {
        skipped.push('deband.threshold（deband 已关闭，阈值不起作用）');
      } else if (!autoTuneOwns(next, ledger, 'deband.threshold')) {
        skipped.push('deband.threshold（用户已手调，自动调参免疫）');
      } else if (Math.abs(next.deband.threshold - target) < 1e-9) {
        skipped.push('deband.threshold（已是目标值）');
      } else {
        previous['deband.threshold'] = next.deband.threshold;
        applied['deband.threshold'] = { value: target, at, srcKey: String(evidence.srcKey || '').slice(0, 96) };
        AUTO_TUNE_ACCESSORS['deband.threshold'].set(next, target);
        warnings.push('低码率源（' + Math.round(b.kbps) + ' kbps < ' + b.lineKbps +
          '），deband 阈值 ' + previous['deband.threshold'] + ' → ' + target);
      }
    }

    if (cls.id === 'hdrScreenMissingPeak') {
      if (!autoTuneOwns(next, ledger, 'hdrPeakNits')) {
        skipped.push('hdrPeakNits（用户已手调，自动调参免疫）');
      } else if (next.hdrPeakNits === DEFAULT_SETTINGS.hdrPeakNits) {
        skipped.push('hdrPeakNits（已是默认值）');
      } else {
        previous.hdrPeakNits = next.hdrPeakNits;
        applied.hdrPeakNits = { value: DEFAULT_SETTINGS.hdrPeakNits, at, srcKey: String(evidence.srcKey || '').slice(0, 96) };
        next.hdrPeakNits = DEFAULT_SETTINGS.hdrPeakNits;
        warnings.push('HDR 显示器已连接但峰值缺失，已按 schema 默认修复为 '
          + DEFAULT_SETTINGS.hdrPeakNits + ' nits（原值 ' + previous.hdrPeakNits + '）');
      }
    }

    // 账本合并：本次写入并入 next.autoTune —— 后续所有权判定要能看到
    // 「上次是我们写的」（否则换源重写时会把自己的写入误判为用户改动）。
    // noise 迟滞状态直接写在 ledger 上（next.autoTune === ledger），无需合并。
    next.autoTune.applied = { ...ledger.applied, ...applied };
    next.autoTune.previous = { ...ledger.previous, ...previous };

    // changed = 字段写入 或 迟滞状态变化（状态变化也要落盘，否则「连续 2 次」
    // 跨消息永远凑不满）
    const changed = Object.keys(applied).length > 0 || noiseDirty;
    if (!changed) {
      return {
        ok: true, changed: false, reason: cls.reasons[0] || '无需调参', next: null,
        applied: {}, previous: {}, skipped, warnings, classification: cls,
      };
    }
    return {
      ok: true, changed: true, reason: '', next,
      applied, previous, skipped, warnings, classification: cls,
    };
  }

  // ==================== 手工兼容字段白名单（1.2.37） ====================
  // 这些值是用户在真机上为规避兼容性问题亲手设置的「逃生口」，
  // 不是观感偏好。全局推荐只能改观感参数，无权把它们改回去：
  //   capturePath='snapshot' —— 顶部绿条（AV1/HEVC 补齐帧）唯一可靠的规避手段
  //   canvasMode='sdr'       —— 个别 AMD 驱动在 16float 画布上出彩色条带/方块
  //   cropTopPx > 0          —— 快照仍带边时手工裁掉的像素行数
  // 判据写成谓词而不是值表：只有明确识别到「手工兼容态」才保留，
  // 其余值（如 capturePath='copy'）仍按推荐收敛，避免白名单无限膨胀。
  const MANUAL_COMPAT_FIELDS = [
    { field: 'capturePath', isManual: (v) => v === 'snapshot' },
    { field: 'canvasMode', isManual: (v) => v === 'sdr' },
    { field: 'cropTopPx', isManual: (v) => typeof v === 'number' && isFinite(v) && v > 0 },
  ];

  function manualCompatOverrides(settings) {
    const base = settings && typeof settings === 'object' ? settings : {};
    const kept = {};
    for (const guard of MANUAL_COMPAT_FIELDS) {
      if (guard.isManual(base[guard.field])) kept[guard.field] = base[guard.field];
    }
    return kept;
  }

  // ==================== 推荐设置的物理收敛（1.2.32） ====================
  /**
   * 把用户告知的两个物理事实换算成一组「做得到」的精细参数。
   * 纯函数：不改入参、不读 storage，popup 的实时预览与最终应用共用同一套公式。
   *
   * 为什么要收敛：
   *   峰值与系统 SDR 白决定了真实余量 headroom = 峰值 ÷ 参考白。
   *   白点 / 高光上限如果申请超过 headroom，渲染端仍会夹紧，但 UI 会显示
   *   一个永远达不到的目标，用户会误以为「调了没反应」。
   *
   * 规则（相对当前值只降不升）：
   *   targetWhite       —— min(高动态预设 1.40, available)
   *   highlightCeiling  —— min(当前值, available)，保留用户低于余量的选择
   *   outputGain        —— 余量 ≥ 1.05 才加推荐的 1.05，否则 1.00，避免末端再裁一次
   *   available         —— clamp(headroom, RANGES.highlightCeiling.min/max)，即真实余量，无 2× 天花板
   *
   * 边界：峰值 400–2000 的整数且为 step（50）的倍数；SDR 0–100 的整数。
   * headroom < 1 仍允许应用，但返回警告（物理上高光必然被面板裁切，
   * 通常是两个值填反了）。
   */
  function recommendedTargets(peakNits, sdrPercent, currentCeiling) {
    const fail = (reason, field) => ({
      ok: false, reason, field,
      peak: null, sdrPercent: null, nits: null, headroom: null, available: null,
      targetWhite: null, highlightCeiling: null, outputGain: null,
      tuned: { targetWhite: false, highlightCeiling: false, outputGain: false },
      warnings: [],
    });
    // 严格层：任一不合法即整体拒绝（弹窗表单要的就是这个语义）。
    // 规则与文案都来自 validate*，与 popup 的表单校验、SDR 同步共用同一份。
    const peakCheck = validatePeakNits(peakNits);
    if (!peakCheck.ok) return fail(peakCheck.reason, peakCheck.field);
    const pctCheck = validateSdrPercent(sdrPercent);
    if (!pctCheck.ok) return fail(pctCheck.reason, pctCheck.field);

    const peak = peakNits;
    const pct = sdrPercent;
    const nits = sliderToNits(pct);
    const headroom = peak / Math.max(nits, 1);
    const available = Math.min(
      RANGES.highlightCeiling.max,
      Math.max(RANGES.highlightCeiling.min, headroom)
    );
    const preset = BT2446A_PRESETS[GLOBAL_RECOMMENDED.presetByMode.bt2446a];
    const presetWhite = preset ? preset.settings.targetWhite : 1.4;
    const round2 = (v) => Math.round(v * 100) / 100;

    const targetWhite = round2(Math.min(presetWhite, available));
    const ceilingBase = clampField('highlightCeiling', currentCeiling,
      DEFAULT_SETTINGS.highlightCeiling);
    const highlightCeiling = round2(Math.min(ceilingBase, available));
    const outputGain = headroom >= GLOBAL_RECOMMENDED.outputGain
      ? GLOBAL_RECOMMENDED.outputGain
      : 1.0;

    const warnings = [];
    if (headroom < 1) {
      warnings.push('显示器峰值 ' + peak + ' nits 低于系统参考白 ' + nits +
        ' nits，高光会被面板裁切；请调低系统 SDR 亮度或核对峰值');
    }

    return {
      ok: true, reason: '', field: null,
      peak, sdrPercent: pct, nits, headroom, available,
      targetWhite, highlightCeiling, outputGain,
      tuned: {
        targetWhite: targetWhite < presetWhite - 0.001,
        highlightCeiling: highlightCeiling < ceilingBase - 0.001,
        outputGain: outputGain < GLOBAL_RECOMMENDED.outputGain - 1e-9,
      },
      warnings,
    };
  }

  // ==================== 推荐输入的回退与余量档位 ====================
  // 亮度（sdrSliderPercent）与峰值（hdrPeakNits）是推荐的两项物理输入。
  // recommendedTargets 是「校验表单输入」的严格层：任一不合法就整体拒绝 ——
  // 这是弹窗要的语义。但「用已保存的设置重新推荐」是另一条路径：字段可能来自
  // 旧版本迁移或手工编辑的 storage，缺一个字段不该让整份推荐消失。
  //
  // 亮度信息的使用范围（这条边界要守住，别扩）：
  //   只经 nits = 80 + 4·pct 参与 headroom = 峰值 ÷ nits，进而影响三项渲染量
  //   targetWhite / highlightCeiling / outputGain。
  //   不参与 detail / deband / radius / split / soft / capturePath —— 它们在源域
  //   工作，与屏幕上的绝对亮度没有物理关系。「屏幕调暗就多锐化」这类直觉在本
  //   项目里没有实测依据，不要据此加映射。
  const MARGIN_BANDS = [
    { id: 'tight', upTo: 1.05 },   // 与 outputGain 的降档阈值同源
    { id: 'limited', upTo: 1.4 },  // 与 highDynamic 预设白点同源
    { id: 'ample', upTo: Infinity },
  ];

  // 用「物理余量」而不是亮度百分比分档：余量才是推荐公式真正读取的量，
  // 三个阈值直接取公式里既有的断点，不另立一套口径。
  function marginBandOf(headroom) {
    const h = isFiniteNumber(headroom) ? headroom : 0;
    for (const band of MARGIN_BANDS) {
      if (h < band.upTo) return band.id;
    }
    return 'ample';
  }

  // 输入来源优先级：显式传入 > 已保存设置 > schema 默认。
  // 返回 source 取「最不可信的那一侧」，让 UI 能如实说明这次推荐是基于什么算的。
  const PHYSICAL_SOURCE_RANK = { explicit: 0, settings: 1, default: 2 };

  /**
   * 用「当前设置」推导推荐方案，缺失或异常的字段回退而不是拒绝。
   * 与 recommendedTargets 的分工：那个是严格校验层，这个是不拒绝的派生层。
   * 三者（显式值 / 设置 / 默认）都不可用时才会 fail，实际不可达，仅作兜底。
   */
  function resolveRecommendation(settings, peakNits, sdrPercent) {
    const base = settings && typeof settings === 'object' ? settings : {};
    const peakOk = validatePeakNits(peakNits).ok;
    const pctOk = validateSdrPercent(sdrPercent).ok;
    const peakInBase = validatePeakNits(base.hdrPeakNits).ok;
    const pctInBase = validateSdrPercent(base.sdrSliderPercent).ok;

    const peak = peakOk ? peakNits
      : (peakInBase ? base.hdrPeakNits : DEFAULT_SETTINGS.hdrPeakNits);
    const pct = pctOk ? sdrPercent
      : (pctInBase ? base.sdrSliderPercent : DEFAULT_SETTINGS.sdrSliderPercent);

    const peakSource = peakOk ? 'explicit' : (peakInBase ? 'settings' : 'default');
    const pctSource = pctOk ? 'explicit' : (pctInBase ? 'settings' : 'default');
    const source = PHYSICAL_SOURCE_RANK[peakSource] >= PHYSICAL_SOURCE_RANK[pctSource]
      ? peakSource
      : pctSource;

    const plan = recommendedTargets(peak, pct, base.highlightCeiling);
    if (!plan.ok) return { ...plan, luminance: null };

    return {
      ...plan,
      luminance: {
        pct,
        nits: plan.nits,
        source,
        fallbackFields: [
          ...(peakOk ? [] : ['peakNits']),
          ...(pctOk ? [] : ['sdrPercent']),
        ],
        band: marginBandOf(plan.headroom),
      },
    };
  }

  /**
   * 推荐设置 = 全局推荐组合 + 两个物理事实 + 按余量收敛。
   * 返回 { ...recommendedTargets, next, previous }；next 已 normalize，可直接写盘。
   *
   * 物理输入走 resolveRecommendation：显式给的峰值/亮度不合法时，退回当前设置里
   * 的值，再不行才用默认值 —— 而不是像 1.2.32 那样整份推荐直接失败。
   * 表单路径不受影响：弹窗自己有严格校验（validateRecommendedInputs），
   * 走到这里时两个值已经是合法的。
   */
  function computeRecommended(settings, peakNits, sdrPercent) {
    const base = settings && typeof settings === 'object' ? settings : DEFAULT_SETTINGS;
    const plan = resolveRecommendation(base, peakNits, sdrPercent);
    if (!plan.ok) return { ...plan, next: null, previous: {} };

    const next = deepClone(base);
    const rec = GLOBAL_RECOMMENDED;
    next.mappingMode = rec.mappingMode;
    next.presetByMode = deepClone(rec.presetByMode);
    next.hdrSourceMode = rec.hdrSourceMode;
    next.canvasMode = rec.canvasMode;
    next.capturePath = rec.capturePath;
    // 手工兼容字段白名单（1.2.37）：真机逃生口优先于推荐默认值。
    // 放在 rec 写入之后，确保 snapshot / sdr 画布 / 手工裁切不被覆盖。
    Object.assign(next, manualCompatOverrides(base));
    next.dualLayer = deepClone(rec.dualLayer);
    next.deband = deepClone(rec.deband);
    next.sharpen = deepClone(rec.sharpen);
    next.outputGain = plan.outputGain;

    // 预设值与指针必须对齐：高亮 highDynamic 时曲线也必须是 highDynamic。
    const preset = BT2446A_PRESETS[rec.presetByMode.bt2446a];
    const group = { ...(next.bt2446a || {}) };
    if (preset) Object.assign(group, preset.settings);
    group.saturation = GLOBAL_RECOMMENDED_SATURATION;
    group.targetWhite = plan.targetWhite;
    next.bt2446a = group;

    // presetByMode.power 也指向 vivid；曲线必须同步，否则切回幂函数模式时
    // 会「高亮鲜艳、实际还是旧参数」。1.2.32 一并修正。
    next.powerCurve = { ...(next.powerCurve || {}) };
    const powerPreset = POWER_PRESETS[rec.presetByMode.power];
    if (powerPreset) Object.assign(next.powerCurve, powerPreset.settings);

    next.hdrPeakNits = plan.peak;
    next.sdrSliderPercent = plan.sdrPercent;
    next.highlightCeiling = plan.highlightCeiling;

    // calibration 只记录「可校准字段」，与系统亮度同步共用同一份状态展示。
    // 高光上限没被下调时不写入 derived：状态行不应把「保留原值」说成「已调整」，
    // 也让后续同步继续把它视为用户自己的值。
    const previous = {};
    if (base.sdrSliderPercent !== plan.sdrPercent) previous.sdrSliderPercent = base.sdrSliderPercent;
    if (base.highlightCeiling !== plan.highlightCeiling) previous.highlightCeiling = base.highlightCeiling;
    const derived = { sdrSliderPercent: plan.sdrPercent };
    if (base.highlightCeiling !== plan.highlightCeiling) {
      derived.highlightCeiling = plan.highlightCeiling;
    }
    next.calibration = {
      version: CALIBRATION_VERSION,
      sdrPercent: plan.sdrPercent,
      nits: plan.nits,
      appliedAt: Date.now(),
      source: 'manual',
      derived,
      previous,
    };

    return { ...plan, next: normalizeSettings(next), previous };
  }

  // ==================== 默认设置 ====================
  // P0-2：默认值直接从预设派生，杜绝 1.20 / 1.25 / 1.4 三个白点各自硬编码。
  const DEFAULT_SETTINGS = {
    _version: CURRENT_SETTINGS_VERSION,
    enabled: true,
    mappingMode: 'bt2446a',
    enhanceImages: false,
    renderScale: 1.0,
    sdrSliderPercent: 35,
    hdrSourceMode: 'off',
    hdrPeakNits: 1000,
    // V1.2.6：默认自动，SDR 屏 / configure 失败会自动回退 8bit
    canvasMode: 'auto',
    canvasEncoding: 'srgb',
    highlightCeiling: 1.2,
    // P1-4：默认 auto —— AVC/非补齐帧走 importExternalTexture 零拷贝，
    // 只有解码帧带补齐（AV1/HEVC 1080→1088）时才自动切 2D 快照。
    // 原来的 snapshot 默认会让每一帧都做一次全帧 drawImage + 纹理上传，
    // 是「打开视频页 CPU 明显上升」的主因；需要「最兼容」的用户仍可在 UI 里手选。
    capturePath: 'auto',
    cropTopPx: 0,
    outputGain: 1.0,
    presetByMode: { power: 'standard', bt2446a: 'highDynamic' },
    powerCurve: { ...POWER_PRESETS.standard.settings },
    bt2446a: { ...HD },
    dualLayer: { enabled: false, layers: 1, mode: 'local', radius: 12, detail: 1.10, split: 0.5, soft: 0.15 },
    deband: { enabled: true, threshold: 0.012 },
    sharpen: { enabled: false, strength: 0.5 },
    // ★ 1.3.34：A1 输出抖动（默认开，8bit 画布自动生效）+ A2 胶片颗粒
    //   （默认关 —— 干净源不该被加噪，用户显式开）。
    dither: { enabled: true },
    grain: { enabled: false, amount: 0.15, scale: 32 },
    // ★ 1.3.35：B1 前置去噪。默认关 —— 噪声 vs 胶片颗粒在单帧空间统计上
    //   不可分（设计稿 §1.3），干净源零变化是底线；低码率源由 D1 v2 像素
    //   实测（噪声分高于颗粒基线）驱动开启，或用户手动开。
    denoise: { enabled: false, strength: 0.6 },
    // 系统 SDR 亮度同步记录：null 表示从未同步（旧配置 / 新装默认）
    calibration: null,
    // 自动调参所有权账本（§4）：applied/previous/userTouched 由 computeAutoTune
    // 维护，SW 写盘时更新；popup 只读不写（storage.onChanged 感知外部改动）。
    autoTune: emptyAutoTune(),
    // ★ 阶段 2：弱机自适应降档。renderMs 连续超预算时逐级退让（renderScale →
    //   双层 → deband → CAS），不写存储、诊断可见、可关。
    // ★ 阶段 3：8K 内存预算上浮（默认 320MB，显式开关后可到 512MB）+ 8K 降档开关。
    performance: { autoDegrade: true, memoryBudgetMB: 320, force8kDownscale: false },
    // ★ 阶段 1：缩放算法（box/bilinear → lanczos-3 → bicubic）
    scaleAlgorithm: 0,
    // ★ 阶段 2：色域映射（off → clip → compress）
    gamutMapping: 0,
    // ★ 阶段 3：色调映射曲线族（bt2446a → bt2394 → aces）
    toneMappingCurve: 'bt2446a',
    // ★ 阶段 4：帧插值（off → blend → rife）
    frameInterpolation: 0,
    // ★ 2.1→2.2.27→2.2.28：RIFE 输入画质档（rifeQualityMode 枚举替换 rifeDownscale 布尔）。
    //   'original'（原画）：RIFE 输入 = 源分辨率，不做降采样也不做自适应降档
    //     （半速应急保留）；4K 源直喂会击穿带宽预算，属用户显式选择的取舍。
    //   '1080p'（默认）：长边>1080 基准降到 1080p，之后按 GPU 余量在
    //     1080p/720p/480p/360p 间自适应升降（双向回滞），预算击穿自动降档、
    //     余量充足自动升回（上限原生）—— 画质与算力的平衡点，开箱即用。
    //   '720p'：长边>720 源基准即 720p 且只降不升（GPU 再强也不回基准
    //     以上），预算击穿立刻降 —— 帧率绝对优先，画质让路。
    //   只降 RIFE 输入纹理，主管线仍按源 UV 采样，代价是 RIFE 生效时
    //   画面细节略软（降采样纹理上采样到画布）。
    rifeQualityMode: '1080p',
    // ★ 2.2.29（#2-B）：线性光 flow 估计。默认关 —— flow 估计在 sRGB 值上做时，
    //   gamma 曲线把渐变区（天空/阴影）的运动「掰弯」，flow 精度受损；开启后
    //   prep shader 在写 trunk 特征前把 RGB 解码到线性光（flow 估计物理正确），
    //   refine/flowout 仍采样 sRGB 源纹理、mid 保持 sRGB 编码（主管线契约不动）。
    //   代价：trunk 输入分布改变（调优缓存按 flag 分叉）+ 少量 ALU；渐变素材
    //   受益最大，噪声主导素材增益≈0。A/B 确认后再考虑默认开。
    // ★ 2026-12-19 重评备注：保留实现、继续默认关，不作为通用画质项。
    //   渐变+噪声 A/B（17 组场景，CfT Chrome，已知 ground-truth mid）显示：
    //   仅暗部带噪渐变有小幅收益（rawMAE -4%~-12%、flow 偏差最多改善 0.4px），
    //   亮部/云纹/边缘持平或变差（rawMAE +2%~+7%）。未重新验证前不要默认开。
    rifeLinearFlow: false,
    // ★ 2.2.15（P0）：跟随屏幕刷新率。默认开启，有效上限取实测呈现帧率
    //   （60Hz 屏仍为 60fps；120/144Hz 屏不再被固定 60 压死）；关闭后用手动
    //   rifeMaxFps 上限（30–240）。
    rifeFollowRefresh: true,
    // ★ 2.1：RIFE 最高帧率（手动上限，仅 rifeFollowRefresh=false 时生效）。
    //   源帧率达到该值后不再插帧 —— 60fps 源插成 120fps 无意义还白烧算力。
    // ★ 2.2.8：同时作为插帧输出帧率上限：输出 = min(源帧率×倍率, 该值)
    rifeMaxFps: 60,
    // ★ 2.2.8：RIFE 插帧倍率（整数 2×/3×/4×）。每对源帧生成 (倍率-1) 张
    //   中间帧；超过最高帧率的部分被上限钳掉（等效倍率可为小数）
    rifeMultiplier: 2,
  };

  function deepClone(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  function deepMerge(target, source) {
    if (!source || typeof source !== 'object') return target;
    const result = Array.isArray(target) ? [...target] : { ...target };
    for (const key of Object.keys(source)) {
      const sv = source[key];
      const tv = result[key];
      if (sv && typeof sv === 'object' && !Array.isArray(sv) &&
          tv && typeof tv === 'object' && !Array.isArray(tv)) {
        result[key] = deepMerge(tv, sv);
      } else if (sv !== undefined) {
        result[key] = sv;
      }
    }
    return result;
  }

  // ==================== 迁移 ====================
  // 保留原有 v4→v13 迁移链；只把与预设重复的目标值改成引用 PRESETS。
  function migrateSettings(stored) {
    const s = { ...stored };
    // L6：_version 缺失 = 远古数据，从头迁移；存在但损坏（'16abc'、{} 等）
    // 说明数据本身是新的 —— 从头重跑会把 bt2446a 等字段无条件重置，宁可
    // 按当前版本处理（少迁不毁数据）。能解析的字符串数字（'16'）照常迁移。
    const rawVersion = s._version;
    const parsed = typeof rawVersion === 'number' ? rawVersion : Number(rawVersion);
    const from = rawVersion == null ? 0 : (isFinite(parsed) ? parsed : CURRENT_SETTINGS_VERSION);

    if (from < 4) {
      s.hdrSourceMode = 'off';
      s.canvasMode = 'auto';
      s.canvasEncoding = s.canvasEncoding || 'srgb';
    }
    if (from < 5) {
      s.bt2446a = {
        exposure: 0,
        saturation: 1,
        peakBrightness: 1.7,
        boost: 1,
        midToneLift: 0.35,
      };
      s.presetByMode = { ...(s.presetByMode || {}), bt2446a: 'faithful' };
      s.outputGain = 1;
    }
    if (from < 6) {
      // v6 当时的历史行为；v13 会再改回 auto
      s.canvasMode = 'sdr';
    }
    if (from < 7) {
      s.capturePath = 'snapshot';
      s.cropTopPx = Number(s.cropTopPx) || 0;
    }
    if (from < 9) {
      const cur = s.bt2446a || {};
      s.bt2446a = {
        exposure: Number(cur.exposure) || 0,
        saturation: Number(cur.saturation) || 1,
        peakBrightness: 1.25,
        boost: Number(cur.boost) || 1,
        midToneLift: 0.85,
      };
      s.presetByMode = { ...(s.presetByMode || {}), bt2446a: 'faithful' };
      s.outputGain = 1;
    }
    if (from < 10) {
      const cur = s.bt2446a || {};
      // P3-1：旧版把这里的三个字段另存到 legacyBt2446a，但 normalizeSettings
      // 从不读取它，写入即丢弃。cur 本身就够用，不再复制一份死数据。
      s.bt2446a = {
        exposure: Number(cur.exposure) || 0,
        saturation: Number(cur.saturation) || 1,
        targetWhite: 1.20,
        targetMid: 0.50,
      };
      if (s.presetByMode && s.presetByMode.bt2446a === 'standard') {
        s.presetByMode.bt2446a = 'clarity';
      }
    }
    if (from < 11) {
      const isHighDynamic = s.presetByMode && s.presetByMode.bt2446a === 'highDynamic';
      const cur = s.bt2446a || {};
      if (isHighDynamic && Math.abs(Number(cur.targetWhite) - 2.0) < 0.001) {
        s.bt2446a = {
          ...cur,
          targetWhite: HD.targetWhite,
          saturation: Math.abs(Number(cur.saturation) - 1.15) < 0.001
            ? HD.saturation
            : cur.saturation,
        };
      }
    }
    if (from < 12) {
      const isFaithful = !s.presetByMode || s.presetByMode.bt2446a === 'faithful'
        || s.presetByMode.bt2446a === undefined;
      const cur = s.bt2446a || {};
      const isStd = Math.abs(Number(cur.targetWhite) - FAITHFUL.targetWhite) < 0.001
        && Math.abs(Number(cur.targetMid) - FAITHFUL.targetMid) < 0.001
        && Math.abs(Number(cur.saturation) - FAITHFUL.saturation) < 0.001;
      if (isFaithful && isStd) {
        s.presetByMode = {
          ...(s.presetByMode || {}),
          power: s.presetByMode?.power || 'standard',
          bt2446a: 'highDynamic',
        };
        s.bt2446a = { ...cur, ...HD };
      }
    }
    if (from < 13) {
      if (!s.canvasMode || s.canvasMode === 'sdr') s.canvasMode = 'auto';
      const isHighDynamic13 = s.presetByMode && s.presetByMode.bt2446a === 'highDynamic';
      const cur13 = s.bt2446a || {};
      // 只修「预设仍是 highDynamic 且白点正好是被 8bit 夹过的 1.25」的用户
      if (isHighDynamic13 && Math.abs(Number(cur13.targetWhite) - FAITHFUL.targetWhite) < 0.001) {
        s.bt2446a = { ...cur13, targetWhite: HD.targetWhite };
      }
    }

    if (from < 14) {
      // v14：twoLayer 预设下线。bt2446a 里已存的 1.45 / 0.48 / 1.12 是用户
      // 当前真实观感，原样保留（不回灌 highDynamic 的 1.4 / 0.50 / 1.10）；
      // 只把 presetByMode 指针落到 highDynamic，避免引用已删除的 key。
      const p14 = s.presetByMode || {};
      if (p14.bt2446a === 'twoLayer') {
        s.presetByMode = { ...p14, bt2446a: 'highDynamic' };
      }
    }

    if (from < 15) {
      // v15：取帧方式默认从 snapshot 改为 auto（P1-4）。
      // v7~v14 的 snapshot 是「默认值」而不是用户选择 —— 那个版本没有性能更优的
      // 默认可选，绝大多数配置里的 snapshot 都是被迁移/默认写进去的。
      // 这里统一抬到 auto：非补齐帧零拷贝，补齐帧仍会自动走 2D 快照（行为等价）。
      // 想强制「最兼容」的用户在 UI 里重新选一次 snapshot 即可。
      if (!s.capturePath || s.capturePath === 'snapshot') s.capturePath = 'auto';
    }

    if (from < 16) {
      // v16：2 层回到 1.2.66 的手感，细节增益推荐值同步回 1.10。
      // 1.3.2 / 1.3.3 的默认值（1.40 / 1.15）多半是默认写进来的，不是用户手调；
      // 统一归到 1.10，其它值（真自定义）原样保留。
      const d = s.dualLayer && Number(s.dualLayer.detail);
      if (s.dualLayer && (Math.abs(d - 1.15) < 0.001 || Math.abs(d - 1.40) < 0.001)) {
        s.dualLayer = { ...s.dualLayer, detail: 1.10 };
      }
    }

    if (from < 17) {
      // v17：自动调参所有权账本上线。只初始化账本，不写任何参数 ——
      // 旧配置的 deband 阈值 / 峰值原样保留，首次证据到达时再按所有权判定。
      s.autoTune = emptyAutoTune();
    }
    if (from < 18) {
      // v18：A1 输出抖动 + A2 胶片颗粒上线。只补缺省，不动任何参数 ——
      // dither 默认开（8bit 画布治输出端台阶）、grain 默认关（干净源不加噪），
      // 旧配置显式存过的值原样保留。
      if (!s.dither || typeof s.dither !== 'object') s.dither = { enabled: true };
      if (!s.grain || typeof s.grain !== 'object') s.grain = { enabled: false, amount: 0.15, scale: 32 };
    }
    if (from < 19) {
      // v19：B1 前置去噪上线。只补缺省，不动任何参数 —— denoise 默认关
      // （噪声 vs 颗粒不可分，干净源零变化是底线），strength 缺省 0.6。
      if (!s.denoise || typeof s.denoise !== 'object') {
        s.denoise = { enabled: false, strength: 0.6 };
      } else {
        if (typeof s.denoise.enabled !== 'boolean') s.denoise.enabled = false;
        // 域 clamp 而不是只补缺省：脏值（手改 storage / 半旧快照）原样留在
        // storage 里，渲染端虽会 clamp，但滑块的 min/max 显示会失真。
        s.denoise.strength = (typeof s.denoise.strength === 'number' && isFinite(s.denoise.strength))
          ? clampField('denoiseStrength', s.denoise.strength, 0.6)
          : 0.6;
      }
    }

    delete s.compareSplit;
    delete s.debugOutline;
    if (from < 20) {
      // ★ 2.1：rifeDownscale 默认翻转（false → true）。旧默认下 1080p RIFE
      //   实测 22–29ms 超旧阈值，rife 模式真机必降级；显式存过 false 的
      //   （仅可能来自本会话未发布构建）一并纠正。
      s.rifeDownscale = true;
    }
    if (from < 21) {
      // ★ 2.2.27：rifeDownscale 布尔 → rifeQualityMode 三档枚举。
      //   true（固定 720p 省算力）→ 'smooth'（语义最接近：基准即 720p 且只降不升）；
      //   false（原分辨率）→ 'original'。缺省（新装/未存过）落默认 'auto'。
      //   旧键删除，避免 normalize 之后又把它写回 storage。
      if (s.rifeQualityMode !== 'original' && s.rifeQualityMode !== 'auto' && s.rifeQualityMode !== 'smooth') {
        s.rifeQualityMode = s.rifeDownscale === true ? 'smooth' : 'original';
      }
      delete s.rifeDownscale;
    }
    if (from < 22) {
      // ★ 2.2.28：画质档更名 —— 'auto'→'1080p'（基准同步改为 1080p）、
      //   'smooth'→'720p'（语义不变：锁 720p 基准只降不升）。旧值原样映射，
      //   用户已选档位不丢；rifeDownscale 兜底沿用 v21 结果（true→'720p'、
      //   false→'original'）。
      if (s.rifeQualityMode === 'auto') s.rifeQualityMode = '1080p';
      else if (s.rifeQualityMode === 'smooth') s.rifeQualityMode = '720p';
    }
    if (from < 23) {
      // ★ 2.2.29：线性光 flow 估计开关上线。纯新增布尔，缺省（旧配置/新装）
      //   一律落默认 false —— 行为与原版逐像素一致，A/B 由用户显式开启。
      if (typeof s.rifeLinearFlow !== 'boolean') s.rifeLinearFlow = false;
    }
    s._version = CURRENT_SETTINGS_VERSION;
    return s;
  }

  // ==================== 归一化 / 校验 ====================
  // storage 与配置快照共用这一条路径。
  // P0-1：白点/中调只按「用户可输入的合法域」夹紧（1.0~2.0 / 0.30~0.70），
  //       绝不按当前画布能力夹紧——那是渲染端 resolveTargets 的职责。
  function normalizeSettings(raw) {
    const merged = deepClone(DEFAULT_SETTINGS);
    if (raw && typeof raw === 'object') {
      if (typeof raw.enabled === 'boolean') merged.enabled = raw.enabled;
      // 与其他枚举字段一样做白名单：否则 storage 里的脏值会让整条管线静默换曲线。
      if (typeof raw.mappingMode === 'string' &&
          ['power', 'bt2446a'].includes(raw.mappingMode)) merged.mappingMode = raw.mappingMode;
      if (typeof raw.useBT2446a === 'boolean') {
        merged.mappingMode = raw.useBT2446a ? 'bt2446a' : 'power';
      }
      if (typeof raw.enhanceImages === 'boolean') merged.enhanceImages = raw.enhanceImages;
      // P2-4：renderScale 以前只判类型，导入 1e9 会让目标画布尺寸溢出
      if (raw.renderScale !== undefined) {
        merged.renderScale = clampField('renderScale', raw.renderScale, merged.renderScale);
      }
      if (typeof raw.hdrSourceMode === 'string' &&
          ['auto', 'pq', 'hlg', 'sdr', 'off'].includes(raw.hdrSourceMode)) {
        merged.hdrSourceMode = raw.hdrSourceMode;
      }
      if (['auto', 'import', 'copy', 'snapshot'].includes(raw.capturePath)) {
        merged.capturePath = raw.capturePath;
      }
      if (raw.cropTopPx !== undefined) {
        merged.cropTopPx = Math.round(clampField('cropTopPx', raw.cropTopPx, merged.cropTopPx));
      }
      if (raw.canvasEncoding === 'srgb' || raw.canvasEncoding === 'linear') {
        merged.canvasEncoding = raw.canvasEncoding;
      }
      if (raw.canvasMode === 'auto' || raw.canvasMode === 'sdr') {
        merged.canvasMode = raw.canvasMode;
      }
      if (raw.highlightCeiling !== undefined) {
        merged.highlightCeiling = clampField('highlightCeiling', raw.highlightCeiling, merged.highlightCeiling);
      }
      if (raw.outputGain !== undefined) {
        merged.outputGain = clampField('outputGain', raw.outputGain, merged.outputGain);
      }
      if (raw.hdrPeakNits !== undefined) {
        merged.hdrPeakNits = Math.round(clampField('hdrPeakNits', raw.hdrPeakNits, merged.hdrPeakNits));
      }
      if (raw.sdrSliderPercent !== undefined) {
        merged.sdrSliderPercent = Math.round(
          clampField('sdrSliderPercent', raw.sdrSliderPercent, merged.sdrSliderPercent));
      }
      if (raw.presetByMode) {
        // L-白名单：preset 键必须是预设表成员。脏值（手工编辑/导入）原样透传时，
        // activePresetKey() 指向不存在的预设，整个预设列表无高亮，且脏值会
        // 长期留在配置里。非法值直接丢弃，保留默认。
        if (typeof raw.presetByMode.power === 'string' &&
            POWER_PRESETS[raw.presetByMode.power]) {
          merged.presetByMode.power = raw.presetByMode.power;
        }
        if (typeof raw.presetByMode.bt2446a === 'string') {
          // 'twoLayer' 已在 v14 删除；配置快照/导入可能仍带旧值，这里兜底，
          // 避免 activePresetKey() 指向不存在的预设、导致整个列表无高亮。
          // 'standard' 是 power 侧的键，历史快照误放进 bt2446a 槽，映射到 clarity。
          const bKey = raw.presetByMode.bt2446a === 'twoLayer' ? 'highDynamic'
            : (raw.presetByMode.bt2446a === 'standard' ? 'clarity'
              : raw.presetByMode.bt2446a);
          if (BT2446A_PRESETS[bKey]) {
            merged.presetByMode.bt2446a = bKey;
          }
        }
      }
      // P2-4：以前是 Object.assign，导入快照里的 exposure:1e9 / maxBoost:99
      // 会原样进渲染（Math.pow(2, 1e9) = Infinity → 整屏白）。逐字段按 RANGES 夹紧。
      if (raw.powerCurve && typeof raw.powerCurve === 'object') {
        const pc = raw.powerCurve;
        merged.powerCurve.exposure = clampField('exposure', pc.exposure, merged.powerCurve.exposure);
        merged.powerCurve.saturation = clampField('saturation', pc.saturation, merged.powerCurve.saturation);
        merged.powerCurve.peakBrightness = clampField('peakBrightness', pc.peakBrightness, merged.powerCurve.peakBrightness);
        merged.powerCurve.brightnessThreshold = clampField(
          'brightnessThreshold', pc.brightnessThreshold, merged.powerCurve.brightnessThreshold);
        merged.powerCurve.maxBoost = clampField('maxBoost', pc.maxBoost, merged.powerCurve.maxBoost);
        merged.powerCurve.shadowThreshold = clampField(
          'shadowThreshold', pc.shadowThreshold, merged.powerCurve.shadowThreshold);
        merged.powerCurve.shadowCrush = clampField('shadowCrush', pc.shadowCrush, merged.powerCurve.shadowCrush);
      }
      if (raw.bt2446a && typeof raw.bt2446a === 'object') {
        const b = raw.bt2446a;
        if (b.exposure !== undefined) {
          merged.bt2446a.exposure = clampField('exposure', b.exposure, merged.bt2446a.exposure);
        }
        if (b.saturation !== undefined) {
          merged.bt2446a.saturation = clampField('saturation', b.saturation, merged.bt2446a.saturation);
        }

        const hasTargets = isFiniteNumber(b.targetWhite) && isFiniteNumber(b.targetMid);
        if (hasTargets) {
          merged.bt2446a.targetWhite = clampField('targetWhite', b.targetWhite, merged.bt2446a.targetWhite);
          merged.bt2446a.targetMid = clampField('targetMid', b.targetMid, merged.bt2446a.targetMid);
        } else if (b.peakBrightness !== undefined || b.boost !== undefined || b.midToneLift !== undefined) {
          const legacy = {
            peakBrightness: b.peakBrightness ?? 1.25,
            boost: b.boost ?? 1,
            midToneLift: b.midToneLift ?? 0,
          };
          const TM = (typeof global !== 'undefined' && global.HdrToneMath)
            ? global.HdrToneMath
            : null;
          const tone = (TM && typeof TM.resolveTargets === 'function')
            ? TM.resolveTargets(legacy, false)
            : { white: Math.min((legacy.peakBrightness * legacy.boost) || 1.25, 1.25), mid: 0.475 };
          merged.bt2446a.targetWhite = tone.white;
          merged.bt2446a.targetMid = tone.mid;
        }
        delete merged.bt2446a.peakBrightness;
        delete merged.bt2446a.boost;
        delete merged.bt2446a.midToneLift;
      }
      // 2.0 观感增强：perception 组缺省补默认（strength 默认 0 = 默认档零差异门禁），
      // 已有值按 RANGES 夹紧 —— 导入快照里的 strength:1e9 不能让画面炸白。
      if (raw.bt2446a && raw.bt2446a.perception && typeof raw.bt2446a.perception === 'object') {
        merged.bt2446a.perception = { ...raw.bt2446a.perception };
      }
      if (!merged.bt2446a.perception || typeof merged.bt2446a.perception !== 'object') {
        merged.bt2446a.perception = { strength: 0, envBrightness: 50 };
      } else {
        merged.bt2446a.perception.strength = clampField(
          'perceptionStrength', merged.bt2446a.perception.strength, 0);
        merged.bt2446a.perception.envBrightness = clampField(
          'perceptionEnv', merged.bt2446a.perception.envBrightness, 50);
      }
      if (raw.dualLayer && typeof raw.dualLayer === 'object') {
        // 老配置只有 enabled（开 = 2 层、关 = 1 层）；新配置以 layers 为准。
        // 顺序即优先级：enabled === false 表示「关」，要压过同一条里的 layers。
        // 以前写成「三元 + 追加一条覆盖」，那条覆盖让 `: 1` 成了永不到达的分支，
        // 也让 enabled === false 时的 clampField 计算白做一次。
        if (raw.dualLayer.enabled === false) {
          merged.dualLayer.layers = 1;
        } else if (raw.dualLayer.layers !== undefined) {
          merged.dualLayer.layers = Math.round(clampField('dualLayers', raw.dualLayer.layers, merged.dualLayer.layers));
        } else if (raw.dualLayer.enabled === true) {
          merged.dualLayer.layers = 2;
        }
        if (raw.dualLayer.mode === 'zone' || raw.dualLayer.mode === 'local') {
          merged.dualLayer.mode = raw.dualLayer.mode;
        }
        if (raw.dualLayer.radius !== undefined) {
          merged.dualLayer.radius = Math.round(clampField('dualRadius', raw.dualLayer.radius, merged.dualLayer.radius));
        }
        if (raw.dualLayer.detail !== undefined) {
          merged.dualLayer.detail = clampField('dualDetail', raw.dualLayer.detail, merged.dualLayer.detail);
        }
        if (raw.dualLayer.split !== undefined) {
          merged.dualLayer.split = clampField('dualSplit', raw.dualLayer.split, merged.dualLayer.split);
        }
        if (raw.dualLayer.soft !== undefined) {
          merged.dualLayer.soft = clampField('dualSoft', raw.dualLayer.soft, merged.dualLayer.soft);
        }
      }
      // zone（旧分区混合）只有暗/亮两层；多尺度级联只在 local 模式下有意义。
      if (merged.dualLayer.mode === 'zone' && merged.dualLayer.layers > 2) {
        merged.dualLayer.layers = 2;
      }
      merged.dualLayer.enabled = merged.dualLayer.layers > 1;
      if (raw.deband && typeof raw.deband === 'object') {
        if (typeof raw.deband.enabled === 'boolean') merged.deband.enabled = raw.deband.enabled;
        if (raw.deband.threshold !== undefined) {
          merged.deband.threshold = clampField('debandThreshold', raw.deband.threshold, merged.deband.threshold);
        }
      }
      if (raw.sharpen && typeof raw.sharpen === 'object') {
        if (typeof raw.sharpen.enabled === 'boolean') merged.sharpen.enabled = raw.sharpen.enabled;
        if (raw.sharpen.strength !== undefined) {
          merged.sharpen.strength = clampField('sharpenStrength', raw.sharpen.strength, merged.sharpen.strength);
        }
      }
      // 1.3.34：A1 抖动（仅开关）+ A2 颗粒（开关/幅度/粗细）。deepMerge 已带默认值，
      // 这里只对显式提供的值做域 clamp。
      if (raw.dither && typeof raw.dither === 'object') {
        if (typeof raw.dither.enabled === 'boolean') merged.dither.enabled = raw.dither.enabled;
      }
      if (raw.grain && typeof raw.grain === 'object') {
        if (typeof raw.grain.enabled === 'boolean') merged.grain.enabled = raw.grain.enabled;
        if (raw.grain.amount !== undefined) {
          merged.grain.amount = clampField('grainAmount', raw.grain.amount, merged.grain.amount);
        }
        if (raw.grain.scale !== undefined) {
          merged.grain.scale = Math.round(clampField('grainScale', raw.grain.scale, merged.grain.scale));
        }
      }
      // 1.3.35：B1 前置去噪（开关 + 强度）。deepClone 已带默认值，这里只对显式
      // 提供的值做域 clamp（与 deband/sharpen 同款口径）。
      if (raw.denoise && typeof raw.denoise === 'object') {
        if (typeof raw.denoise.enabled === 'boolean') merged.denoise.enabled = raw.denoise.enabled;
        if (raw.denoise.strength !== undefined) {
          merged.denoise.strength = clampField('denoiseStrength', raw.denoise.strength, merged.denoise.strength);
        }
      }
      // 1.2.26：校准记录来自导入快照时必须逐字段校验，不能整包接收
      merged.calibration = normalizeCalibration(raw.calibration);
      // 自动调参账本：storage / 快照里的账本逐字段重建（缺省保留 DEFAULT 的全新账本）
      if (raw.autoTune !== undefined) {
        merged.autoTune = normalizeAutoTune(raw.autoTune);
      }
      // 阶段 3：performance 组（autoDegrade / memoryBudgetMB / force8kDownscale）
      if (raw.performance && typeof raw.performance === 'object') {
        if (typeof raw.performance.autoDegrade === 'boolean') {
          merged.performance.autoDegrade = raw.performance.autoDegrade;
        }
        if (raw.performance.memoryBudgetMB !== undefined) {
          merged.performance.memoryBudgetMB = Math.round(
            clampField('memoryBudgetMB', raw.performance.memoryBudgetMB, merged.performance.memoryBudgetMB));
        }
        if (typeof raw.performance.force8kDownscale === 'boolean') {
          merged.performance.force8kDownscale = raw.performance.force8kDownscale;
        }
      }
      // ★ 阶段 1：缩放算法（0=box, 1=lanczos-3, 2=bicubic）—— 白名单枚举
      if (typeof raw.scaleAlgorithm === 'number'
        && Number.isInteger(raw.scaleAlgorithm)
        && raw.scaleAlgorithm >= 0 && raw.scaleAlgorithm < SCALE_ALGORITHMS.length) {
        merged.scaleAlgorithm = raw.scaleAlgorithm;
      }
      // ★ 阶段 2：色域映射（0=off, 1=clip, 2=compress）—— 白名单枚举
      if (typeof raw.gamutMapping === 'number'
        && Number.isInteger(raw.gamutMapping)
        && raw.gamutMapping >= 0 && raw.gamutMapping < GAMUT_MAPPINGS.length) {
        merged.gamutMapping = raw.gamutMapping;
      }
      // ★ 阶段 3：色调映射曲线族（bt2446a/bt2394/aces）—— 白名单枚举
      if (typeof raw.toneMappingCurve === 'string' && ['bt2446a', 'bt2394', 'aces'].includes(raw.toneMappingCurve)) {
        merged.toneMappingCurve = raw.toneMappingCurve;
      }
      // ★ 阶段 4：帧插值（0=off, 1=blend, 2=rife）—— 白名单枚举
      if (typeof raw.frameInterpolation === 'number'
        && Number.isInteger(raw.frameInterpolation)
        && raw.frameInterpolation >= 0 && raw.frameInterpolation < FRAME_INTERPOLATION_MODES.length) {
        merged.frameInterpolation = raw.frameInterpolation;
      }
      // ★ 2.2.27→2.2.28：RIFE 画质档（original/1080p/720p）—— 白名单枚举（与
      //   toneMappingCurve 同口径）。旧布尔 rifeDownscale 兜底迁移：
      //   新值优先；只有旧键时 true→720p / false→original。脏值一律丢回默认。
      if (typeof raw.rifeQualityMode === 'string'
        && ['original', '1080p', '720p'].includes(raw.rifeQualityMode)) {
        merged.rifeQualityMode = raw.rifeQualityMode;
      } else if (typeof raw.rifeDownscale === 'boolean') {
        merged.rifeQualityMode = raw.rifeDownscale ? '720p' : 'original';
      }
    // ★ 2.2.15（P0）：跟随屏幕刷新率（布尔白名单）
    if (typeof raw.rifeFollowRefresh === 'boolean') merged.rifeFollowRefresh = raw.rifeFollowRefresh;
    // ★ 2.2.29：线性光 flow 估计（布尔白名单，脏值丢回默认 false）
    if (typeof raw.rifeLinearFlow === 'boolean') merged.rifeLinearFlow = raw.rifeLinearFlow;
    // ★ 2.1：RIFE 最高帧率 —— 整数夹紧（步长 5 由 popup 滑杆保证，storage
    //   侧只保证落在 RANGES 内，避免导入快照的任意值穿透到渲染判定）
    if (raw.rifeMaxFps !== undefined) {
      merged.rifeMaxFps = Math.round(clampField('rifeMaxFps', raw.rifeMaxFps, merged.rifeMaxFps));
    }
      // ★ 2.2.8：RIFE 插帧倍率 —— 整数 2/3/4 夹紧
      if (raw.rifeMultiplier !== undefined) {
        merged.rifeMultiplier = Math.round(clampField('rifeMultiplier', raw.rifeMultiplier, merged.rifeMultiplier));
      }
      // ★ 子域折叠状态（字符串数组，白名单枚举）
      if (Array.isArray(raw.collapsedSubsections)) {
        const validKeys = ['systemReference', 'hdrSource', 'output', 'basic', 'perception', 'toneCurve', 'quality', 'performance'];
        merged.collapsedSubsections = raw.collapsedSubsections.filter(k => validKeys.includes(k));
      }
      // P2-10：两者互斥是硬约束。旧配置/导入快照可能同时为 true，
      // 此时 popup 会把两个开关都 disabled，用户无法关闭任何一个。
      if (merged.deband.enabled && merged.sharpen.enabled) {
        merged.sharpen.enabled = false;
      }
    }
    return merged;
  }

  global.HDRSettings = {
    CURRENT_SETTINGS_VERSION,
    DEFAULT_SETTINGS,
    POWER_PRESETS,
    BT2446A_PRESETS,
    GLOBAL_RECOMMENDED,
    GLOBAL_RECOMMENDED_SATURATION,
    RANGES,
    SCALE_ALGORITHMS,
    GAMUT_MAPPINGS,
    FRAME_INTERPOLATION_MODES,
    clampField,
    parseIntInput,
    validatePeakNits,
    validateSdrPercent,
    sliderToNits,
    computeCalibration,
    recommendedTargets,
    resolveRecommendation,
    marginBandOf,
    MARGIN_BANDS,
    computeRecommended,
    MANUAL_COMPAT_FIELDS,
    manualCompatOverrides,
    normalizeCalibration,
    emptyCalibration,
    CALIBRATABLE_FIELDS,
    deepClone,
    deepMerge,
    migrateSettings,
    normalizeSettings,
    // 自动调参：片源分型（采集在 content 侧 utils.js，分型规则单一来源在此）
    BITRATE_LOW_LINE,
    resolutionTier,
    classifySource,
    // 自动调参第二步：所有权账本 + 唯一写映射（纯函数，SW 调用）
    AUTO_TUNE_VERSION,
    AUTO_TUNE_WRITABLE,
    AUTO_TUNE_ACCESSORS,
    emptyAutoTune,
    normalizeAutoTune,
    autoTuneOwns,
    computeAutoTune,
    // D1 v2：噪声分 → strength 映射（纯函数，诊断展示与测试共用）
    noiseStrengthForScore,
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);

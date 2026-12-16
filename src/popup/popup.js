/*! 卅月 HDR (HDR Vision) · Copyright (c) 2026 卅月 · All Rights Reserved · MIT License · https://skiqing.github.io/sanyue-hdr/ */
(function () {
  'use strict';

  // ★ sRGB 标准解码函数
  function srgbDecode(x) {
    if (x <= 0.04045) return x / 12.92;
    return Math.pow((x + 0.055) / 1.055, 2.4);
  }

  // Phase 0 / P0-2：预设与默认值来自共享 schema，popup 不再持有一份副本。
  const HDRSettings = globalThis.HDRSettings;
  const POWER_PRESETS = HDRSettings.POWER_PRESETS;
  const BT2446A_PRESETS = HDRSettings.BT2446A_PRESETS;
  const DEFAULT_SETTINGS = HDRSettings.DEFAULT_SETTINGS;

  const MESSAGE_TYPES = {
    GET_SETTINGS: 'GET_SETTINGS',
    SET_SETTINGS: 'SET_SETTINGS',
    GET_STATUS: 'GET_STATUS',
  };

  // P2-9：内容脚本主线程繁忙时 sendMessage 可能一直不回包，
  // 状态区会停在默认文案。超过 2s 按「无接收方」处理并清掉定时器。
  const STATUS_TIMEOUT_MS = 2000;
  const STATUS_SENTINEL_TIMEOUT = '__status_timeout__';

  // 1.2.39：popup 自己的版本，用来和内容脚本回报的版本比对。
  //   扩展重载但页面没刷新时，页面里的脚本仍是旧版：它能回消息，但字段会缺，
  //   诊断块必须把这种情况显式说出来，而不是显示一排「—」。
  const EXT_VERSION = (() => {
    try {
      return chrome.runtime.getManifest().version || '';
    } catch {
      return '';
    }
  })();

  const el = {
    statusIndicator: document.getElementById('status-indicator'),
    statusText: document.getElementById('status-text'),
    diagToggle: document.getElementById('diag-toggle'),
    diagBody: document.getElementById('diag-body'),
    diagPath: document.getElementById('diag-path'),
    diagSize: document.getElementById('diag-size'),
    diagPace: document.getElementById('diag-pace'),
    diagSkip: document.getElementById('diag-skip'),
    diagPadded: document.getElementById('diag-padded'),
    diagGreen: document.getElementById('diag-green'),
    diagLayers: document.getElementById('diag-layers'),
    diagHdr: document.getElementById('diag-hdr'),
    diagCurve: document.getElementById('diag-curve'),
    diagSource: document.getElementById('diag-source'),
    diagGpu: document.getElementById('diag-gpu'),
    diagUiVersion: document.getElementById('diag-ui-version'),
    diagTab: document.getElementById('diag-tab'),
    diagCounts: document.getElementById('diag-counts'),
    diagError: document.getElementById('diag-error'),
    diagErrorRow: document.getElementById('diag-error-row'),
    diagCopy: document.getElementById('diag-copy'),
    diagSave: document.getElementById('diag-save'),
    autoTuneToggle: document.getElementById('auto-tune-toggle'),
    diagAutoTune: document.getElementById('diag-auto-tune'),
    diagAutoTuneUndo: document.getElementById('diag-auto-tune-undo'),
    diagRife: document.getElementById('diag-rife'),
    hdrToggle: document.getElementById('hdr-toggle'),
    modeCards: document.querySelectorAll('.mode-card'),
    presetList: document.getElementById('preset-list'),
    presetsSection: document.getElementById('presets-section'),
    advancedToggle: document.getElementById('advanced-toggle'),
    advancedPanel: document.getElementById('advanced-panel'),
    advancedSave: document.getElementById('advanced-save'),
    advancedSaveBar: document.getElementById('advanced-save-bar'),
    advancedSaveHint: document.getElementById('advanced-save-hint'),

    sdrSlider: document.getElementById('sdr-slider'),
    sdrSliderValue: document.getElementById('sdr-slider-value'),
    sdrNits: document.getElementById('sdr-nits'),
    sdrItem: document.getElementById('sdr-item'),
    sdrHint: document.getElementById('sdr-hint'),
    calibrationStatus: document.getElementById('calibration-status'),
    applyRecommendedBtn: document.getElementById('apply-recommended-btn'),
    applyRecommendedStatus: document.getElementById('apply-recommended-status'),

    // 1.2.32：应用推荐前的物理参数输入步骤
    recommendedModal: document.getElementById('recommended-modal'),
    recommendedPeak: document.getElementById('recommended-peak'),
    recommendedSdr: document.getElementById('recommended-sdr'),
    recommendedRife: document.getElementById('recommended-rife'),
    recommendedRifeDownscale: document.getElementById('recommended-rife-downscale'),
    recommendedPeakField: document.getElementById('recommended-peak-field'),
    recommendedSdrField: document.getElementById('recommended-sdr-field'),
    recommendedPeakError: document.getElementById('recommended-peak-error'),
    recommendedSdrError: document.getElementById('recommended-sdr-error'),
    recommendedPreview: document.getElementById('recommended-preview'),
    recommendedCaptureNote: document.getElementById('recommended-capture-note'),
    recommendedWarning: document.getElementById('recommended-warning'),
    recommendedError: document.getElementById('recommended-error'),
    recommendedConfirm: document.getElementById('recommended-confirm'),
    recommendedCancel: document.getElementById('recommended-cancel'),
    recommendedClose: document.getElementById('recommended-close'),

    // ★ 2.2.19：插件页赞助入口
    sponsorOpen: document.getElementById('sponsor-open'),
    sponsorModal: document.getElementById('sponsor-modal'),
    sponsorClose: document.getElementById('sponsor-close'),
    sponsorDone: document.getElementById('sponsor-done'),
    sponsorQr: document.querySelector('.sponsor-qr'),

    // ★ 2.2.20：页脚版本号（版权/许可声明行）
    footerVersion: document.getElementById('footer-version'),

    exposure: document.getElementById('exposure'),
    exposureValue: document.getElementById('exposure-value'),
    saturation: document.getElementById('saturation'),
    saturationValue: document.getElementById('saturation-value'),
    peakBrightness: document.getElementById('peak-brightness'),
    peakBrightnessValue: document.getElementById('peak-brightness-value'),
    peakBrightnessDesc: document.getElementById('peak-brightness-desc'),
    peakBrightnessActual: document.getElementById('peak-brightness-actual'),
    peakBrightnessItem: document.getElementById('peak-brightness-item'),

    bt2446aSettings: document.getElementById('bt2446a-settings'),
    powerSettings: document.getElementById('power-settings'),

    targetWhite: document.getElementById('target-white'),
    targetWhiteValue: document.getElementById('target-white-value'),
    targetMid: document.getElementById('target-mid'),
    targetMidValue: document.getElementById('target-mid-value'),
    toneTargetsActual: document.getElementById('tone-targets-actual'),

    // 2.0 观感增强：观感强度 / 环境亮度（perception 组，BT.2446a 域内）
    perceptionStrength: document.getElementById('perception-strength'),
    perceptionStrengthValue: document.getElementById('perception-strength-value'),
    perceptionEnv: document.getElementById('perception-env'),
    perceptionEnvValue: document.getElementById('perception-env-value'),
    perceptionSettings: document.getElementById('perception-settings'),

    brightnessThreshold: document.getElementById('brightness-threshold'),
    brightnessThresholdValue: document.getElementById('brightness-threshold-value'),
    maxBoost: document.getElementById('max-boost'),
    maxBoostValue: document.getElementById('max-boost-value'),
    shadowThreshold: document.getElementById('shadow-threshold'),
    shadowThresholdValue: document.getElementById('shadow-threshold-value'),
    shadowCrush: document.getElementById('shadow-crush'),
    shadowCrushValue: document.getElementById('shadow-crush-value'),

    // V1.2.5 真双层
    dualLayerCount: document.getElementById('dual-layer-count'),
    dualLayerCountValue: document.getElementById('dual-layer-count-value'),
    dualLayerCountItem: document.getElementById('dual-layer-count-item'),
    dualRadius: document.getElementById('dual-radius'),
    dualRadiusValue: document.getElementById('dual-radius-value'),
    dualRadiusBand: document.getElementById('dual-radius-band'),
    dualRadiusItem: document.getElementById('dual-radius-item'),
    dualDetail: document.getElementById('dual-detail'),
    dualDetailValue: document.getElementById('dual-detail-value'),
    dualDetailItem: document.getElementById('dual-detail-item'),

    debandToggle: document.getElementById('deband-toggle'),
    debandHdrHint: document.getElementById('deband-hdr-hint'),
    debandStrength: document.getElementById('deband-strength'),
    debandStrengthValue: document.getElementById('deband-strength-value'),
    debandStrengthItem: document.getElementById('deband-strength-item'),
    debandToggleItem: document.getElementById('deband-toggle-item'),

    sharpenToggle: document.getElementById('sharpen-toggle'),
    sharpenHdrHint: document.getElementById('sharpen-hdr-hint'),
    sharpenStrength: document.getElementById('sharpen-strength'),
    sharpenStrengthValue: document.getElementById('sharpen-strength-value'),
    sharpenStrengthItem: document.getElementById('sharpen-strength-item'),
    sharpenToggleItem: document.getElementById('sharpen-toggle-item'),

    // 1.3.36：B1 前置去噪（开关 + 强度，强度项仅开启时展开）
    denoiseToggle: document.getElementById('denoise-toggle'),
    denoiseToggleItem: document.getElementById('denoise-toggle-item'),
    denoiseStrength: document.getElementById('denoise-strength'),
    denoiseStrengthValue: document.getElementById('denoise-strength-value'),
    denoiseStrengthItem: document.getElementById('denoise-strength-item'),

    // 1.3.34：A1 输出抖动 + A2 胶片颗粒
    ditherToggle: document.getElementById('dither-toggle'),
    ditherToggleItem: document.getElementById('dither-toggle-item'),
    grainToggle: document.getElementById('grain-toggle'),
    grainToggleItem: document.getElementById('grain-toggle-item'),
    grainAmount: document.getElementById('grain-amount'),
    grainAmountValue: document.getElementById('grain-amount-value'),
    grainAmountItem: document.getElementById('grain-amount-item'),
    grainScale: document.getElementById('grain-scale'),
    grainScaleValue: document.getElementById('grain-scale-value'),
    grainScaleItem: document.getElementById('grain-scale-item'),

    // ★ 阶段 4：帧插值
    frameInterpolation: document.getElementById('frame-interpolation'),
    frameInterpStatus: document.getElementById('frame-interp-status'),
    rifeDownscale: document.getElementById('rife-downscale'),
    rifeMultiplier: document.getElementById('rife-multiplier'),
    rifeMultiplierValue: document.getElementById('rife-multiplier-value'),
    rifeFollowRefresh: document.getElementById('rife-follow-refresh'),
    rifeMaxFps: document.getElementById('rife-max-fps'),
    rifeMaxFpsValue: document.getElementById('rife-max-fps-value'),

    renderScale: document.getElementById('render-scale'),
    renderScaleValue: document.getElementById('render-scale-value'),

    // 阶段 3：显存预算 / 8K 降档
    memoryBudget: document.getElementById('memory-budget'),
    memoryBudgetValue: document.getElementById('memory-budget-value'),
    force8kDownscale: document.getElementById('force-8k-downscale'),
    enhanceImages: document.getElementById('enhance-images'),

    hdrSourceMode: document.getElementById('hdr-source-mode'),
    toneMappingCurve: document.getElementById('tone-mapping-curve'),
    gamutMapping: document.getElementById('gamut-mapping'),
    scaleAlgorithm: document.getElementById('scale-algorithm'),
    canvasMode: document.getElementById('canvas-mode'),
    canvasEncoding: document.getElementById('canvas-encoding'),
    highlightCeiling: document.getElementById('highlight-ceiling'),
    highlightCeilingValue: document.getElementById('highlight-ceiling-value'),
    highlightCeilingHint: document.getElementById('highlight-ceiling-hint'),
    outputGain: document.getElementById('output-gain'),
    outputGainValue: document.getElementById('output-gain-value'),
    hdrPeak: document.getElementById('hdr-peak'),
    hdrPeakValue: document.getElementById('hdr-peak-value'),
    resetBtn: document.getElementById('reset-btn'),
    exportBtn: document.getElementById('export-btn'),
    importBtn: document.getElementById('import-btn'),
    importFile: document.getElementById('import-file'),
    importStatus: document.getElementById('import-status'),
    capturePathList: document.getElementById('capture-path-list'),
    captureStatus: document.getElementById('capture-status'),
    cropTopPx: document.getElementById('crop-top'),
  };

  let settings = HDRSettings.deepClone(DEFAULT_SETTINGS);
  let advancedDirty = false;  // 高级设置是否有未保存改动
  // 1.2.38：诊断快照。lastDiag 来自内容脚本，lastSave 来自 popup 本地保存状态机。
  let lastDiag = null;
  // 诊断对象标签页：popup 只诊断 currentWindow 的活动标签，视频在别的窗口/
  // 别的标签时，「本页无视频」其实是「诊断错了页」。把 URL/标题摆出来自证。
  let lastTabInfo = null;
  // 1.2.39：state = idle | ok | timeout | no_receiver | unsupported
  let lastConn = { state: 'idle', version: '' };
  let lastSave = { state: 'idle', text: '' };
  // 自动调参：最近一次写入的账本（撤销按钮的数据源，随 GET_STATUS 刷新）
  let lastAutoTuneApplied = null;
  // P0-4：读取失败时禁止写盘，避免覆盖用户配置。
  // 1.3.12：初值改为 true —— 监听器现在先于 loadSettings 绑定，
  //   「加载尚未完成」这段窗口里同样不能写盘，否则会用默认值盖掉真实配置。
  let settingsLoadFailed = true;

  function t(key, fallback) {
    return chrome.i18n.getMessage(key) || fallback;
  }

  // P3-5：带 {name} 占位符的本地化文案
  function tf(key, fallback, vars) {
    const raw = String(chrome.i18n.getMessage(key) || fallback);
    return raw.replace(/\{(\w+)\}/g, (m, k) => (vars && vars[k] !== undefined ? vars[k] : m));
  }

  // MM-DD HH:mm 短时间戳：校准记录与保存状态共用（原属配置快照，功能移除后保留）
  function fmtTime(ts) {
    const d = new Date(ts || Date.now());
    const p = (n) => String(n).padStart(2, '0');
    return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  // 语言文件里用 ** 包住关键数值/结论（如 **1.20×**）来保留 HTML 里的强调。
  // 不用 innerHTML：locale 是数据，不该被当 HTML 解析；这里只按分隔符切成
  // 文本节点与 <b>，节点数由 ** 的对数决定。** 必须成对，奇数个会让尾段变粗体。
  function setI18nContent(node, msg) {
    node.textContent = '';
    const parts = msg.split('**');
    for (let i = 0; i < parts.length; i++) {
      if (!parts[i]) continue;
      if (i % 2 === 1) {
        const b = document.createElement('b');
        b.textContent = parts[i];
        node.appendChild(b);
      } else {
        node.appendChild(document.createTextNode(parts[i]));
      }
    }
  }

  function applyI18n() {
    document.querySelectorAll('[data-i18n]').forEach((e) => {
      const key = e.getAttribute('data-i18n');
      const msg = chrome.i18n.getMessage(key);
      if (msg) setI18nContent(e, msg);
    });
    if (el.recommendedClose) {
      el.recommendedClose.setAttribute('aria-label', t('recommendedCloseLabel', '关闭'));
    }
    // ★ 2.2.19：赞助弹层的无障碍文案 / 二维码 alt 随语言切换
    if (el.sponsorClose) {
      el.sponsorClose.setAttribute('aria-label', t('sponsorCloseLabel', '关闭'));
    }
    if (el.sponsorQr) {
      el.sponsorQr.alt = t('sponsorQrAlt', '支付宝赞赏码');
    }
    // ★ 2.2.20：页脚版本号从 manifest 注入，避免 HTML 里写死版本漂移
    if (el.footerVersion) {
      el.footerVersion.textContent = EXT_VERSION ? 'v' + EXT_VERSION : '';
    }
  }

  // Phase 0 / P0-2：normalize 与 service worker 共用同一份实现。
  const normalize = HDRSettings.normalizeSettings;

  // ★ 2.1：枚举型 select 的「下标 ↔ 字符串」换算。
  //   存储与渲染端统一用下标数字（0/1/2），select 只展示 option 字符串，
  //   两端口径不一致会让用户的选择被 normalize 丢弃（P0-2）。
  function enumValue(list, index) {
    return list[index] || list[0];
  }
  function enumIndex(list, value) {
    const i = list.indexOf(value);
    return i < 0 ? 0 : i;
  }

  function activeGroup() {
    return settings.mappingMode === 'bt2446a' ? settings.bt2446a : settings.powerCurve;
  }

  // P2-5：滑杆的 min/max/step 全部从 RANGES 生成，HTML 里不再写死数字。
  //   popup.html 只保留 data-range="键名"，这样「滑块能拖到的范围」与
  //   normalizeSettings / 渲染端夹紧的范围永远是同一份，不会出现
  //   「滑块停在 32、实际按 40 渲染」这类显示与生效不符的问题。
  function applyRanges() {
    const RANGES = HDRSettings.RANGES;
    const fmt = (v) => String(Number(v.toFixed(6)));   // 0.3*100 = 30.000000000000004
    for (const node of document.querySelectorAll('[data-range]')) {
      const key = node.dataset.range;
      const range = RANGES[key];
      if (!range) {
        console.warn('[HDR Vision] 未知的 data-range:', key);
        continue;
      }
      const scale = range.displayScale || 1;
      node.min = fmt(range.min * scale);
      node.max = fmt(range.max * scale);
      node.step = fmt(range.step * scale);
    }
  }

  // 读数用的同源夹紧（避免读数按 100..4000 算余量、滑块只能到 2000）。
  // 注意这里用 Number() 而不是 HDRSettings.clampField 的严格 typeof：
  // 调用方有两类来源 —— settings（已是 number）和滑块的 input.value（字符串）。
  // 后者的 '35' 必须能用，所以这里不能换成拒绝字符串的 clampField，
  // 两个函数看着像，语义不同，别合并。
  function clampByRange(key, value, fallback) {
    const range = HDRSettings.RANGES[key];
    const n = Number(value);
    if (!isFinite(n)) return fallback;
    return range ? Math.min(Math.max(n, range.min), range.max) : fallback;
  }

  function activePresets() {
    return settings.mappingMode === 'bt2446a' ? BT2446A_PRESETS : POWER_PRESETS;
  }

  function activePresetKey() {
    const presets = activePresets();
    const key = settings.presetByMode[settings.mappingMode];
    // 预设可能被删除（如 v14 的 twoLayer）；不校验会让按钮全部失去高亮。
    if (key && presets[key]) return key;
    return presets.standard ? 'standard' : '';
  }

  async function loadSettings() {
    // 1.3.12：记下进入时的改动代次。body.booting 拦住了鼠标，但键盘/Tab
    //   仍可能在加载窗口内改值；那种情况下绝不能用磁盘值把输入盖掉。
    const dirtyAtStart = _dirtyVersion;
    try {
      // 1.3.12：必须带超时。MV3 的 service worker 可能处于启动/挂起边界，
      //   sendMessage 若一直不 settle，旧代码的 await 会永久挂起 ——
      //   init 卡死在这一行，后面的 setupListeners 永不执行，
      //   表现就是「打开 popup 后所有控件完全没反应」。
      const response = await Promise.race([
        chrome.runtime.sendMessage({ type: MESSAGE_TYPES.GET_SETTINGS }),
        new Promise((_, reject) => setTimeout(
          () => reject(new Error('读取设置超时（service worker 未响应）')), 1500)),
      ]);
      if (!response || !response.settings) throw new Error('空设置响应');
      settings = normalize(response.settings);
      settingsLoadFailed = false;
      if (el.autoTuneToggle) el.autoTuneToggle.checked = !!settings.autoTune.enabled;
    } catch (e) {
      // P0-4：加载失败时只展示默认值用于阅读，禁止任何写盘路径，
      // 否则一次瞬时故障就会把 storage 里的真实配置覆盖成默认值。
      console.error('Failed to load settings:', e);
      settingsLoadFailed = true;
      settings = HDRSettings.deepClone(DEFAULT_SETTINGS);
      if (el.autoTuneToggle) el.autoTuneToggle.checked = true;
    }
    if (_dirtyVersion !== dirtyAtStart) {
      // 加载期间用户已经改过参数：保留界面上的值，不去覆盖，也不谎报「已保存」。
      setSaveState('dirty');
      return;
    }
    render();
    if (settingsLoadFailed) {
      setSaveState('error', '无法读取设置，请重新打开扩展（不会覆盖已存配置）');
    }
  }

  // ★ 当前显示是否具备 HDR 输出能力（16float 扩展画布才有意义）
  function hdrDisplayActive() {
    try {
      return window.matchMedia('(dynamic-range: high)').matches === true;
    } catch {
      return false;
    }
  }

  // ★ 这个滑块在哪些配置下真的参与渲染
  //   1.3.32：判据与分层控件同一处（resolveHdrSource）—— auto + SDR 片源时
  //   并没有「接管 HDR 源」，用设置判会给出错误的理由（结论碰巧对）。
  function sdrSliderRelevant() {
    if (resolveHdrSource(lastDiag, settings)) return true;      // 接管 HDR 源：折算 SDR 白
    return settings.canvasMode === 'auto' && hdrDisplayActive(); // 16float 画布：决定高光余量
  }

  // ★ 校准状态：显示上次同步值、哪些字段被派生、哪些因为用户改过而跳过
  function updateCalibrationStatus() {
    if (!el.calibrationStatus) return;
    const cal = settings.calibration;
    if (!cal || cal.sdrPercent === null) {
      el.calibrationStatus.textContent = t('calibrationNever', '尚未同步系统亮度 · 当前按默认 35% 校准');
      return;
    }
    const derived = Object.keys(cal.derived || {}).map((key) => {
      if (key === 'sdrSliderPercent') return t('calibrationReferenceWhite', '系统参考白');
      if (key === 'highlightCeiling') return t('calibrationCeiling', '高光上限');
      return key;
    });
    const skipped = [];
    // skipped 不持久化，实时按「当前值是否仍等于上次派生值」判断，便于用户改回后自动恢复所有权
    if (cal.derived && cal.derived.highlightCeiling !== undefined &&
        settings.highlightCeiling !== cal.derived.highlightCeiling) {
      skipped.push(t('calibrationCeiling', '高光上限'));
    }
    const when = cal.appliedAt ? fmtTime(cal.appliedAt) : '';
    let text = t('calibrationApplied', '已同步 {pct}%（{nits} nits）{when}').
      replace('{pct}', String(cal.sdrPercent)).
      replace('{nits}', String(Math.round(cal.nits || HDRSettings.sliderToNits(cal.sdrPercent)))).
      replace('{when}', when ? ' · ' + when : '');
    if (derived.length) text += ' · ' + t('calibrationDerived', '已调整：{fields}').replace('{fields}', derived.join(' / '));
    if (skipped.length) text += ' · ' + t('calibrationSkipped', '保留你的设置：{fields}').replace('{fields}', skipped.join(' / '));
    el.calibrationStatus.textContent = text;
  }

  // ★ 全局推荐设置：先让用户确认两个物理事实，再一键配置所有可调参数。
  //   hdrPeakNits / sdrSliderPercent 只有用户知道；它们与真实余量一起决定
  //   白点 / 高光上限 / 整体强度该收敛到多少。保存失败整体回退。
  async function applyRecommended(peakNits, sdrPercent, opts) {
    const result = HDRSettings.computeRecommended(settings, peakNits, sdrPercent);
    if (!result.ok) {
      if (el.recommendedError) {
        el.recommendedError.textContent = result.reason;
        el.recommendedError.hidden = false;
      }
      return false;
    }

    const snapshot = HDRSettings.deepClone(settings);
    settings = result.next;

    // ★ 2.1+：推荐设置附加项 —— 是否直接开启 RIFE / 是否 720p 限制。
    //   与推荐值正交（在 computeRecommended 结果之上叠加），未勾选则
    //   保持用户当前帧插值设置不变（不误关用户已开的模式）。
    const wantRife = !!(opts && opts.rife);
    const wantDownscale = !!(opts && opts.rifeDownscale);
    if (wantRife) {
      const rifeIdx = HDRSettings.FRAME_INTERPOLATION_MODES.indexOf('rife');
      if (rifeIdx >= 0) settings.frameInterpolation = rifeIdx;
    }
    if (wantDownscale) settings.rifeDownscale = true;

    render();

    const ok = await save();
    if (!ok) {
      settings = snapshot;
      render();
      if (el.recommendedError) {
        el.recommendedError.textContent = t('applyRecommendedRollback', '保存失败，已恢复原设置');
        el.recommendedError.hidden = false;
      }
      if (el.applyRecommendedStatus) {
        el.applyRecommendedStatus.textContent = t('applyRecommendedRollback', '保存失败，已恢复原设置');
      }
      return false;
    }

    if (el.recommendedError) {
      el.recommendedError.textContent = '';
      el.recommendedError.hidden = true;
    }
    if (el.applyRecommendedStatus) {
      let text = tf('applyRecommendedDone',
        '已应用全局推荐：峰值 {peak} nits · 参考白 {nits} nits（{pct}%）· 白点 {white}× · 高光上限 {ceiling}×', {
          peak: result.peak,
          nits: result.nits,
          pct: result.sdrPercent,
          white: result.targetWhite.toFixed(2),
          ceiling: result.highlightCeiling.toFixed(2),
        });
      if (result.tuned.targetWhite || result.tuned.highlightCeiling || result.tuned.outputGain) {
        text += ' · ' + tf('applyRecommendedTuned', '已按物理余量 {headroom}× 收敛', {
          headroom: result.headroom.toFixed(2),
        });
      }
      if (result.next.capturePath === 'auto') {
        text += ' · ' + t('applyRecommendedGreenBandHint', '若出现逐帧闪烁或顶部绿边：取帧改 2D 快照');
      }
      // ★ 2.1+：RIFE 附加项生效提示
      if (wantRife) {
        text += ' · ' + t('applyRecommendedRifeOn', '已开启 RIFE 帧插值');
        if (wantDownscale) text += '（720p）';
      }
      el.applyRecommendedStatus.textContent = text;
    }
    return true;
  }

  // ★ 输入步骤：校验 → 实时预览 → 确认后写盘。
  //   取消 / Esc / 点遮罩都只关闭弹层，不碰 settings。
  let recommendedSaving = false;

  function clearRecommendedErrors() {
    if (el.recommendedError) {
      el.recommendedError.textContent = '';
      el.recommendedError.hidden = true;
    }
    for (const [field, input, error] of [
      [el.recommendedPeakField, el.recommendedPeak, el.recommendedPeakError],
      [el.recommendedSdrField, el.recommendedSdr, el.recommendedSdrError],
    ]) {
      if (field) field.classList.remove('invalid');
      if (error) {
        error.textContent = '';
        error.hidden = true;
      }
      if (input) input.removeAttribute('aria-invalid');
    }
  }

  function readRecommendedInputs() {
    const errors = {};
    let peak = null;
    let pct = null;
    const peakRange = HDRSettings.RANGES.hdrPeakNits;
    const sdrRange = HDRSettings.RANGES.sdrSliderPercent;

    // 校验规则只有一份（HDRSettings.parseIntInput + validate*），与渲染端和
    // SDR 同步共用；这里只负责把结果的 code 翻成界面文案。
    // 以前这里内联了「整数 / 范围 / 步长」三条判断，和 schema 那份各改各的，
    // 而且用 Number() 解析会放过 '1e3' / '0x3E8' / '1000.0' —— 滑杆上它们
    // 和 1000 看起来一样，精度却已经变了。
    const readField = (node, validate, messages) => {
      const raw = String(node ? node.value : '').trim();
      if (!raw) return { error: messages.required };
      const result = validate(HDRSettings.parseIntInput(raw));
      if (result.ok) return { value: result.value };
      return { error: messages[result.code] || messages.type };
    };

    const peakResult = readField(el.recommendedPeak, HDRSettings.validatePeakNits, {
      required: t('recommendedErrPeakRequired', '请输入显示器峰值亮度'),
      type: t('recommendedErrInteger', '请输入整数'),
      range: tf('recommendedErrPeakRange', '峰值需在 {min}–{max} nits 之间', {
        min: peakRange.min,
        max: peakRange.max,
      }),
      step: tf('recommendedErrPeakStep', '峰值需按 {step} nits 递增', {
        step: peakRange.step,
      }),
    });
    if (peakResult.error) errors.peak = peakResult.error;
    else peak = peakResult.value;

    const sdrResult = readField(el.recommendedSdr, HDRSettings.validateSdrPercent, {
      required: t('recommendedErrSdrRequired', '请输入系统 SDR 亮度'),
      type: t('recommendedErrInteger', '请输入整数'),
      range: tf('recommendedErrSdrRange', '系统 SDR 亮度需在 {min}–{max} 之间', {
        min: sdrRange.min,
        max: sdrRange.max,
      }),
    });
    if (sdrResult.error) errors.sdr = sdrResult.error;
    else pct = sdrResult.value;

    return { ok: Object.keys(errors).length === 0, peak, pct, errors };
  }

  function showRecommendedErrors(errors) {
    const bind = (field, input, error, message) => {
      if (input && error) {
        error.textContent = message || '';
        error.hidden = !message;
        if (message) input.setAttribute('aria-invalid', 'true');
        else input.removeAttribute('aria-invalid');
      }
      if (field) field.classList.toggle('invalid', !!message);
    };
    bind(el.recommendedPeakField, el.recommendedPeak, el.recommendedPeakError, errors.peak);
    bind(el.recommendedSdrField, el.recommendedSdr, el.recommendedSdrError, errors.sdr);
    const first = errors.peak ? el.recommendedPeak : (errors.sdr ? el.recommendedSdr : null);
    if (first) first.focus();
  }

  function updateRecommendedPreview() {
    if (!el.recommendedPreview) return;
    const peakRaw = String(el.recommendedPeak ? el.recommendedPeak.value : '').trim();
    const sdrRaw = String(el.recommendedSdr ? el.recommendedSdr.value : '').trim();
    const emptyText = t('recommendedPreviewEmpty', '填入两个数值后，这里会显示将写入的精细参数');

    // 预览清空只有一种样子，抽出来避免三处各写一遍再慢慢走样。
    const clearPreview = () => {
      el.recommendedPreview.textContent = emptyText;
      if (el.recommendedWarning) {
        el.recommendedWarning.textContent = '';
        el.recommendedWarning.hidden = true;
      }
    };

    // 峰值必须填：没有它连余量都算不出来。
    // 亮度可以留空预览 —— 留空 = 沿用当前设置里的值，与「不填就不改」的直觉一致；
    // 非数字同样回退，但会在警告里点明用的是哪个值，静默替换会让人以为填的生效了。
    // 这里只放宽「预览」，应用仍走 readRecommendedInputs 的必填校验。
    if (!peakRaw) {
      clearPreview();
      return;
    }

    // 解析口径与 readRecommendedInputs 一致：预览说能算的，应用时必须也能过。
    // 用 Number() 的话 '1e3' 会在这里算出一套值、点应用却报「请输入整数」。
    const peakNumber = HDRSettings.parseIntInput(peakRaw);
    if (peakNumber === null) {
      clearPreview();
      return;
    }

    const pctInSettings = clampByRange('sdrSliderPercent', settings.sdrSliderPercent ?? 35, 35);
    const sdrNumber = HDRSettings.parseIntInput(sdrRaw);
    const sdrUsable = sdrNumber !== null;
    const sdrValue = sdrUsable ? sdrNumber : pctInSettings;

    const plan = HDRSettings.recommendedTargets(peakNumber, sdrValue,
      settings.highlightCeiling);
    if (!plan.ok) {
      clearPreview();
      return;
    }

    // 余量档位由 plan.headroom 决定（阈值与推荐公式里的断点同源），
    // 让「亮度变了 → 推荐被怎么约束」这件事在界面上可读，而不只是三个数字在跳。
    const bandText = {
      tight: t('recommendedBandTight', '余量紧张：高光几乎无处可放'),
      limited: t('recommendedBandLimited', '余量受限：白点与上限已按物理上限收敛'),
      ample: t('recommendedBandAmple', '余量充足：三项都保持推荐值'),
    }[HDRSettings.marginBandOf(plan.headroom)];

    el.recommendedPreview.textContent = tf('recommendedPreview',
      '参考白 {nits} nits · 余量 {headroom}× · 白点 {white}× · 高光上限 {ceiling}× · 强度 {gain}×', {
        nits: plan.nits,
        headroom: plan.headroom.toFixed(2),
        white: plan.targetWhite.toFixed(2),
        ceiling: plan.highlightCeiling.toFixed(2),
        gain: plan.outputGain.toFixed(2),
      }) + ' · ' + bandText;

    const warnings = [];
    if (!sdrUsable) {
      warnings.push(tf('recommendedSdrFallback',
        '亮度未填或无效，按当前设置的 {pct}% 预览；应用前仍需填写', { pct: sdrValue }));
    }
    if (plan.headroom < 1) {
      warnings.push(tf('recommendedWarnLowPeak',
        '峰值低于参考白 {nits} nits，高光会被面板裁切；请调低系统亮度或核对峰值', {
          nits: plan.nits,
        }));
    } else if (plan.tuned.targetWhite || plan.tuned.highlightCeiling || plan.tuned.outputGain) {
      warnings.push(t('recommendedWarnTuned', '余量不足，白点 / 高光上限已按物理上限收敛'));
    }
    if (!hdrDisplayActive()) {
      warnings.push(t('recommendedWarnNoHdr',
        '当前显示器未报告 HDR 输出，白点会按 8bit 画布收敛到 1.25×'));
    }
    if (el.recommendedWarning) {
      el.recommendedWarning.textContent = warnings.join(' ');
      el.recommendedWarning.hidden = warnings.length === 0;
    }
  }

  function openRecommendedDialog() {
    if (!el.recommendedModal) return;
    if (el.recommendedPeak) el.recommendedPeak.value = String(settings.hdrPeakNits ?? 1000);
    if (el.recommendedSdr) el.recommendedSdr.value = String(settings.sdrSliderPercent ?? 35);
    // ★ 2.1+：RIFE 附加项初始态 = 「应用后会是什么」—— 当前已是 rife 则
    //   勾上（幂等），720p 限制跟当前 rifeDownscale 走（默认开）。
    if (el.recommendedRife) {
      el.recommendedRife.checked = settings.frameInterpolation
        === HDRSettings.FRAME_INTERPOLATION_MODES.indexOf('rife');
    }
    if (el.recommendedRifeDownscale) {
      el.recommendedRifeDownscale.checked = settings.rifeDownscale !== false;
    }
    clearRecommendedErrors();
    updateRecommendedPreview();
    if (el.recommendedCaptureNote) {
      el.recommendedCaptureNote.textContent = settings.capturePath === 'snapshot'
        ? t('recommendedKeepSnapshot',
          '当前取帧是「2D 快照」，应用推荐后会保留；这是逐帧闪烁与顶部绿边的兼容设置。')
        : t('recommendedAutoGreenBand',
          '推荐会把取帧设为「自动」；若出现逐帧亮点闪烁或顶部绿边（AV1/HEVC 源常见），请手动改回「2D 快照」。');
    }
    el.recommendedModal.hidden = false;
    document.body.classList.add('modal-open');
    const appRoot = document.querySelector('.app');
    if (appRoot) appRoot.inert = true;
    if (el.applyRecommendedBtn) el.applyRecommendedBtn.setAttribute('aria-expanded', 'true');
    requestAnimationFrame(() => {
      if (el.recommendedModal.hidden) return;
      if (el.recommendedPeak) {
        el.recommendedPeak.focus();
        el.recommendedPeak.select();
      }
    });
  }

  function closeRecommendedDialog() {
    if (!el.recommendedModal || recommendedSaving) return;
    el.recommendedModal.hidden = true;
    document.body.classList.remove('modal-open');
    const appRoot = document.querySelector('.app');
    if (appRoot) appRoot.inert = false;
    if (el.applyRecommendedBtn) {
      el.applyRecommendedBtn.setAttribute('aria-expanded', 'false');
      el.applyRecommendedBtn.focus();
    }
  }

  // ★ 2.2.19：赞赏支持弹层开合（与推荐弹层相同的模态语义：锁定底层 + 焦点归还）
  function openSponsorDialog() {
    if (!el.sponsorModal) return;
    el.sponsorModal.hidden = false;
    document.body.classList.add('modal-open');
    const appRoot = document.querySelector('.app');
    if (appRoot) appRoot.inert = true;
    if (el.sponsorOpen) el.sponsorOpen.setAttribute('aria-expanded', 'true');
    requestAnimationFrame(() => {
      if (el.sponsorModal.hidden) return;
      if (el.sponsorClose) el.sponsorClose.focus();
    });
  }

  function closeSponsorDialog() {
    if (!el.sponsorModal || el.sponsorModal.hidden) return;
    el.sponsorModal.hidden = true;
    document.body.classList.remove('modal-open');
    const appRoot = document.querySelector('.app');
    if (appRoot) appRoot.inert = false;
    if (el.sponsorOpen) {
      el.sponsorOpen.setAttribute('aria-expanded', 'false');
      el.sponsorOpen.focus();
    }
  }

  function setRecommendedBusy(busy) {
    recommendedSaving = busy;
    for (const node of [el.recommendedConfirm, el.recommendedCancel, el.recommendedClose]) {
      if (node) node.disabled = busy;
    }
    for (const node of [el.recommendedPeak, el.recommendedSdr]) {
      if (node) node.disabled = busy;
    }
    for (const node of [el.recommendedRife, el.recommendedRifeDownscale]) {
      if (node) node.disabled = busy;
    }
    if (el.recommendedConfirm) {
      el.recommendedConfirm.textContent = busy
        ? t('recommendedApplying', '正在应用…')
        : t('recommendedConfirm', '确认并应用');
    }
  }

  async function submitRecommended() {
    if (recommendedSaving) return;
    const parsed = readRecommendedInputs();
    if (!parsed.ok) {
      showRecommendedErrors(parsed.errors);
      return;
    }
    clearRecommendedErrors();
    setRecommendedBusy(true);
    let ok = false;
    try {
      ok = await applyRecommended(parsed.peak, parsed.pct, {
        rife: !!(el.recommendedRife && el.recommendedRife.checked),
        rifeDownscale: !!(el.recommendedRifeDownscale && el.recommendedRifeDownscale.checked),
      });
    } catch (e) {
      console.error('[HDR Vision] 应用推荐设置失败:', e);
      if (el.recommendedError) {
        el.recommendedError.textContent = t('applyRecommendedRollback', '保存失败，已恢复原设置');
        el.recommendedError.hidden = false;
      }
    } finally {
      setRecommendedBusy(false);
    }
    if (ok) closeRecommendedDialog();
  }

  // ★ 刷新 SDR 滑块的读数、可用状态与作用说明
  function updateSdrReadout() {
    const pct = clampByRange('sdrSliderPercent', settings.sdrSliderPercent ?? 35, 35);
    const nits = Math.round(HDRSettings.sliderToNits(pct));
    const peak = clampByRange('hdrPeakNits', settings.hdrPeakNits ?? 1000, 1000);
    const headroom = peak / Math.max(nits, 1);
    const relevant = sdrSliderRelevant();

    el.sdrSlider.value = pct;
    if (el.sdrSliderValue) el.sdrSliderValue.textContent = pct + '%';
    if (el.sdrNits) el.sdrNits.textContent = nits + ' nits';
    el.sdrSlider.disabled = !relevant;
    if (el.sdrItem) el.sdrItem.classList.toggle('disabled', !relevant);
    updateCeilingReadout();
    updateCalibrationStatus();
    if (!el.sdrHint) return;

    if (resolveHdrSource(lastDiag, settings)) {
      el.sdrHint.textContent =
        `接管 HDR 源：${nits} nits 是本扩展的 SDR 白，值越大 HDR 画面越暗`;
    } else if (settings.canvasMode === 'auto' && hdrDisplayActive()) {
      // 这里只回答「1.0× 值多少 nits」；额度（余量）与花费（上限）统一放到
      // 高光上限那一行，避免同一句话读起来像第二个高光上限。
      let text = `16float 画布：1.0× = ${nits} nits（参考白）`;
      if (headroom < 2) {
        // 本分支内 headroom < 2，max(1, headroom) 与旧的 min(2, headroom) 逐位等价，
        // 改成同一式只是为了不留下第二份「2.0 天花板」的痕迹。
        const available = Math.max(1.0, headroom);
        text += `；物理余量只有 ${headroom.toFixed(2)}×（峰值 ${peak} ÷ ${nits}），会把高光上限压到 ${available.toFixed(2)}×`;
      }
      el.sdrHint.textContent = text;
    } else {
      el.sdrHint.textContent =
        '当前配置不读取此值：8bit 画布没有超过 SDR 白的余量，且 HDR 源为跳过';
    }
  }

  // ★ 滑块行程按物理余量收窄。
  //   RANGES.highlightCeiling.max = 25 是 storage 域（峰值上限 2000 ÷ 参考白下限 80），
  //   直接拿它当滑块上限，推荐值 1.20 会落在最左 0.8%，2400 个档位里鼠标拖不准。
  //   这里收到 max(2, 余量)：常用区间占满行程，余量不足 2× 时也不把滑块压得太短。
  //   注意上限值本身没变 —— 渲染端仍按 min(设定, 余量) 夹紧，这里只决定 UI 行程。
  function ceilingSliderMax(headroom, storageMax) {
    const h = Number(headroom);
    if (!isFinite(h) || h <= 0) return storageMax;
    return Math.min(storageMax, Math.max(2, Math.ceil(h * 100) / 100));
  }

  function syncCeilingSliderRange(headroom) {
    if (!el.highlightCeiling) return;
    const next = String(ceilingSliderMax(headroom, HDRSettings.RANGES.highlightCeiling.max));
    if (el.highlightCeiling.max !== next) el.highlightCeiling.max = next;
  }

  // ★ 高光上限的「花费 / 额度」读数：你设的值 vs 物理允许的最大值
  //   额度 = 峰值 ÷ SDR 白，夹紧公式必须与渲染端 utils.js 完全一致：
  //   min(max(用户值, 1.0), max(1.0, 余量))
  //   1.3.28：额度不再有 2.0× 的天花板，显示器余量有多少就报多少。
  function updateCeilingReadout() {
    if (!el.highlightCeilingHint) return;
    const pct = clampByRange('sdrSliderPercent', settings.sdrSliderPercent ?? 35, 35);
    const nits = Math.round(HDRSettings.sliderToNits(pct));
    const peak = clampByRange('hdrPeakNits', settings.hdrPeakNits ?? 1000, 1000);
    const requested = clampByRange('highlightCeiling', settings.highlightCeiling ?? 1.2, 1.2);
    const headroom = peak / Math.max(nits, 1);

    // 三条分支都要同步行程：否则从 8bit 切到 16float 时滑块还停在旧范围上
    syncCeilingSliderRange(headroom);

    if (resolveHdrSource(lastDiag, settings)) {
      el.highlightCeilingHint.textContent =
        `HDR 源接管时不读取此值：解码后按「HDR 源输出峰值」${peak} nits 限幅`;
      return;
    }
    if (!(settings.canvasMode === 'auto' && hdrDisplayActive())) {
      el.highlightCeilingHint.textContent =
        `8bit 画布：实际白点固定 ${nits} nits，超过 1.00× 的部分会被裁成纯白`;
      return;
    }

    const available = Math.max(1.0, headroom);
    const effective = Math.min(requested, available);
    const whiteNits = Math.round(nits * effective);
    const maxNits = Math.round(nits * available);

    let text = `实际白点 ${effective.toFixed(2)}× ≈ ${whiteNits} nits`
      + `（${nits} × ${effective.toFixed(2)}）`
      + `；物理可用上限 ${available.toFixed(2)}× ≈ ${maxNits} nits`;
    if (requested > available + 1e-6) {
      text += `，当前 ${requested.toFixed(2)}× 会被夹到 ${available.toFixed(2)}×`;
    }
    el.highlightCeilingHint.textContent = text;
  }

  // ★ 与渲染端同一份求解器（tone-math.js 由 popup.html 先于本模块加载）
  function resolveTone(bt, hdrCanvas) {
    const TM = (typeof globalThis !== 'undefined') ? globalThis.HdrToneMath : null;
    if (TM && typeof TM.resolveTargets === 'function') return TM.resolveTargets(bt, hdrCanvas);
    return { white: 1.2, mid: 0.5, lift: 0.78 };  // 极端兜底，与 content 侧一致
  }

  // ★ 更新目标参数的实际落点 / 幂函数模式的白点显示
  function updateActualWhitePoint() {
    const isBT = settings.mappingMode === 'bt2446a';
    const sdrPercent = settings.sdrSliderPercent ?? 35;
    const sdrNits = Math.round(HDRSettings.sliderToNits(sdrPercent));

    if (isBT) {
      if (!el.toneTargetsActual) return;
      const hdrCanvas = settings.canvasMode === 'auto' && hdrDisplayActive();
      const bt = settings.bt2446a;
      const tone = resolveTone(bt, hdrCanvas);
      const whiteNits = Math.round(sdrNits * tone.white);
      const cap = hdrCanvas ? 2.0 : 1.25;
      el.toneTargetsActual.textContent =
        `实际落点 · 白点 ${tone.white.toFixed(2)}×（≈${whiteNits} nits）`
        + ` · 中调 ${tone.mid.toFixed(2)} · 反解强度 ${tone.lift.toFixed(2)}`
        + ((bt.targetWhite ?? 1.2) > cap ? '（已按画布能力收敛）' : '');
      if (el.peakBrightnessActual) el.peakBrightnessActual.textContent = '';
      return;
    }

    if (!el.peakBrightnessActual) return;
    const peak = settings.powerCurve.peakBrightness ?? 10.0;
    const displayMultiplier = srgbDecode(peak);
    const hdrNits = Math.round(sdrNits * displayMultiplier);
    el.peakBrightnessActual.textContent =
      `SDR 白点 ${sdrNits} nits × ${displayMultiplier.toFixed(2)} = HDR 白点 ≈ ${hdrNits} nits`;
  }

  // ★ 更新 deband / sharpen 的互斥状态
  function updateMutexState() {
    const debandOn = settings.deband.enabled;
    const sharpenOn = settings.sharpen.enabled;

    // 一个开启时，另一个的 toggle 禁用
    el.debandToggle.disabled = sharpenOn;
    el.sharpenToggle.disabled = debandOn;

    // 视觉上的灰色锁定
    el.debandToggleItem.classList.toggle('mutex-locked', sharpenOn);
    el.sharpenToggleItem.classList.toggle('mutex-locked', debandOn);

    // 强度滑块禁用：自身关闭，或另一个功能开启时禁用
    el.debandStrengthItem.classList.toggle('disabled', !debandOn || sharpenOn);
    el.sharpenStrengthItem.classList.toggle('disabled', !sharpenOn || debandOn);

    // 强度滑块本身也设置 disabled 属性（防止键盘操作）
    el.debandStrength.disabled = !debandOn || sharpenOn;
    el.sharpenStrength.disabled = !sharpenOn || debandOn;
  }

  // ★ 层数滑块是唯一入口：1 层时半径/细节没有作用对象，置灰避免「拧了没反应」
  //   1.3.29：HDR 源接管时同样没作用 —— 那条路径只做解码 + 去色带/CAS + 软肩，
  //   不执行分层合成（见 shaders.js 的早退块）。不置灰的话，用户会一直拧一个死滑块。
  //   1.3.32：auto 按实测 hdrMode 判（auto + SDR 片源时分层照常执行，不能置灰）；
  //   显式 off/sdr/pq/hlg 直接按设置判，避免旧诊断在弹窗内覆盖刚改的处理方式。
  function resolveHdrSource(diag, cfg) {
    const mode = (cfg && cfg.hdrSourceMode) || 'auto';
    // 显式设置优先：弹窗里改了处理方式后 lastDiag 不会立刻刷新（只在弹窗
    // 初始化时拉一次），让旧 hdrMode 压过新设置会让面板停留在上一档口径。
    // 这与渲染端的 resolveHDRMode() 一致：off/sdr 强制 0，pq/hlg 强制非 0。
    if (mode === 'off' || mode === 'sdr') return false;
    if (mode === 'pq' || mode === 'hlg') return true;
    const h = diag && diag.video && diag.video.hdrMode;
    // auto 才按实测判；没有诊断时沿用原来的保守口径（先按接管处理）。
    return typeof h === 'number' ? h > 0 : true;
  }

  function updateDualState() {
    const hdrSrc = resolveHdrSource(lastDiag, settings);
    const on = (settings.dualLayer?.layers || 1) > 1 && !hdrSrc;
    el.dualLayerCountItem?.classList.toggle('disabled', hdrSrc);
    if (el.dualLayerCount) el.dualLayerCount.disabled = hdrSrc;
    el.dualRadiusItem.classList.toggle('disabled', !on);
    el.dualDetailItem.classList.toggle('disabled', !on);
    el.dualRadius.disabled = !on;
    el.dualDetail.disabled = !on;
  }

  // 1.3.22：把 radius 翻译成用户能判断的通带尺度。
  // 1.3.14 写的「T/r ∈ [3,15]、峰值 8r」是拿核的理论频率响应推的，与实测不符；
  // 1.3.23 扫频（npm run band）实测：2 层净增强集中在 0.8r–1.3r
  // （r=12 → 10–16px，r=4 → 3–5px），峰值在 T ≈ r；1.7r 以上转为轻微抑制
  // （0.92–0.99），再调半径也放大不了更粗的结构。
  // 3/4 层探针是绝对 1 源像素，贡献固定在 3–6px，r=12 与 r=4 实测逐位相同。
  function bandHint(radius, layers) {
    if (layers <= 1) return t('dualBandOff', '分层合成关闭 · 无细节通带');
    const r = Math.round(radius);
    const lo = Math.round(r * 0.8);
    const hi = Math.round(r * 1.3);
    if (layers >= 3) {
      return tf('dualBandLayers3', '主要增强 {lo}–{hi}px，3/4 层再补 3–6px 细节（不随半径变化）', { lo, hi });
    }
    return tf('dualBandLayers2', '主要增强 {lo}–{hi}px · 切到 3 层可再补 3–6px 细节', { lo, hi });
  }

  function render() {
    const isBT = settings.mappingMode === 'bt2446a';
    el.hdrToggle.checked = settings.enabled;

    el.modeCards.forEach((card) => {
      if (card.dataset.mode === settings.mappingMode) card.classList.add('active');
      else card.classList.remove('active');
    });

    renderPresets();
    renderCapturePath();

    // SDR 滑块
    el.sdrSlider.value = settings.sdrSliderPercent ?? 35;

    const group = activeGroup();
    el.exposure.value = group.exposure ?? 0;
    const sign = (group.exposure ?? 0) >= 0 ? '+' : '';
    el.exposureValue.textContent = `${sign}${(group.exposure ?? 0).toFixed(2)}`;
    el.saturation.value = group.saturation ?? 1.0;
    el.saturationValue.textContent = (group.saturation ?? 1.0).toFixed(2);
    // 峰值亮度滑块只服务幂函数模式；BT 模式改用「目标白点 / 目标中调」
    if (el.peakBrightnessItem) el.peakBrightnessItem.classList.toggle('hidden', isBT);
    const peakVal = settings.powerCurve.peakBrightness ?? 10.0;
    el.peakBrightness.value = peakVal;
    el.peakBrightnessValue.textContent = peakVal.toFixed(2);
    el.peakBrightnessDesc.textContent =
      // L4：与 popup.html 的 data-i18n 统一用 peakBrightnessDescText 键，
      // 不再另立 peakBrightnessDesc —— 双键并存时英文以 JS 键为准，两处文案
      // 分叉后没人说得清哪个是权威版本。
      t('peakBrightnessDescText', '自定义幂函数模式下的亮度上限倍数。推荐 10.00；只有幂函数模式读取，BT.2446a 改用「目标白点 / 目标中调」');

    if (isBT) {
      el.bt2446aSettings.classList.add('active');
      el.powerSettings.classList.remove('active');
    } else {
      el.bt2446aSettings.classList.remove('active');
      el.powerSettings.classList.add('active');
    }

    // 2.0 观感增强：perception 组挂在 bt2446a 域内，幂函数模式下整组隐藏
    el.perceptionSettings.classList.toggle('active', isBT);
    const perception = (settings.bt2446a && settings.bt2446a.perception)
      || { strength: 0, envBrightness: 50 };
    el.perceptionStrength.value = perception.strength;
    el.perceptionStrengthValue.textContent = perception.strength.toFixed(2);
    el.perceptionEnv.value = perception.envBrightness;
    el.perceptionEnvValue.textContent = String(Math.round(perception.envBrightness));

    // P0-1：只计算「显示用的有效值」，绝不写回 settings。
    // 渲染端 resolveTargets() 已按画布能力收敛白点；storage 保存的是用户意图。
    // 这样在 SDR 屏打开 popup、或把画布切成 8bit，都不会把 1.4 永久改成 1.25。
    const hdrCanvas = settings.canvasMode === 'auto' && hdrDisplayActive();
    const whiteMax = hdrCanvas ? 2.0 : 1.25;
    const desiredWhite = clampByRange('targetWhite', settings.bt2446a.targetWhite ?? 1.20, 1.20);
    const desiredMid = clampByRange('targetMid', settings.bt2446a.targetMid ?? 0.50, 0.50);
    const shownWhite = Math.min(desiredWhite, whiteMax);
    el.targetWhite.value = shownWhite;
    el.targetWhite.max = String(whiteMax);
    el.targetWhiteValue.textContent =
      shownWhite.toFixed(2) + (shownWhite < desiredWhite - 0.001 ? t('targetWhiteClamped', '（已收敛）') : '');
    el.targetMid.value = desiredMid;
    el.targetMidValue.textContent = desiredMid.toFixed(2);

    el.brightnessThreshold.value = settings.powerCurve.brightnessThreshold * 100;
    el.brightnessThresholdValue.textContent = Math.round(settings.powerCurve.brightnessThreshold * 100) + '%';
    el.maxBoost.value = settings.powerCurve.maxBoost;
    el.maxBoostValue.textContent = settings.powerCurve.maxBoost.toFixed(2) + 'x';
    el.shadowThreshold.value = settings.powerCurve.shadowThreshold * 100;
    el.shadowThresholdValue.textContent = Math.round(settings.powerCurve.shadowThreshold * 100) + '%';
    el.shadowCrush.value = settings.powerCurve.shadowCrush;
    el.shadowCrushValue.textContent = settings.powerCurve.shadowCrush.toFixed(2);

    // 分层合成回显：层数滑块即唯一开关
    if (el.dualLayerCount && settings.dualLayer) {
      el.dualLayerCount.value = settings.dualLayer.layers;
      el.dualLayerCountValue.textContent = String(settings.dualLayer.layers);
      el.dualRadius.value = settings.dualLayer.radius;
      el.dualRadiusValue.textContent = String(Math.round(settings.dualLayer.radius));
      if (el.dualRadiusBand) {
        // 与控件置灰同一判据：HDR 源真接管时才说「不执行分层」，否则照常报通带。
        // 原来这里读设置，auto + SDR 片源会一边解禁控件、一边写「不执行」。
        el.dualRadiusBand.textContent = resolveHdrSource(lastDiag, settings)
          ? t('hdrSrcDualHint', 'HDR 源接管时不执行分层合成（只做解码 + 去色带/锐化 + 软肩）')
          : bandHint(settings.dualLayer.radius, settings.dualLayer.layers);
      }
      el.dualDetail.value = settings.dualLayer.detail;
      el.dualDetailValue.textContent = Number(settings.dualLayer.detail).toFixed(2);
    }

    el.debandToggle.checked = settings.deband.enabled;
    el.debandStrength.value = settings.deband.threshold;
    el.debandStrengthValue.textContent = settings.deband.threshold.toFixed(3);

    el.sharpenToggle.checked = settings.sharpen.enabled;
    el.sharpenStrength.value = settings.sharpen.strength;
    el.sharpenStrengthValue.textContent = settings.sharpen.strength.toFixed(2);

    // 1.3.36：B1 前置去噪（强度项仅开启时展开，与颗粒同款）
    el.denoiseToggle.checked = settings.denoise?.enabled === true;
    el.denoiseStrength.value = settings.denoise?.strength ?? 0.6;
    el.denoiseStrengthValue.textContent = (settings.denoise?.strength ?? 0.6).toFixed(2);
    el.denoiseStrengthItem.classList.toggle('hidden', settings.denoise?.enabled !== true);

    // 1.3.34：A1 抖动 + A2 颗粒（输出端附加，与 deband/sharpen 互斥无关）
    el.ditherToggle.checked = settings.dither.enabled;
    el.grainToggle.checked = settings.grain.enabled;
    el.grainAmount.value = settings.grain.amount;
    el.grainAmountValue.textContent = settings.grain.amount.toFixed(2);
    el.grainScale.value = settings.grain.scale;
    el.grainScaleValue.textContent = String(settings.grain.scale);
    // 颗粒参数项仅颗粒开启时展开（避免两个死滑块常驻）
    el.grainAmountItem.classList.toggle('hidden', !settings.grain.enabled);
    el.grainScaleItem.classList.toggle('hidden', !settings.grain.enabled);

    // ★ 阶段 4：帧插值
    el.frameInterpolation.value = enumValue(HDRSettings.FRAME_INTERPOLATION_MODES, settings.frameInterpolation);
    el.frameInterpStatus.textContent = '';
    el.frameInterpStatus.hidden = true;
    // ★ 2.1：RIFE 降采样开关（仅 rife 模式有意义，blend/off 下置灰不隐藏）
    el.rifeDownscale.checked = settings.rifeDownscale === true;
    el.rifeDownscale.disabled = settings.frameInterpolation < 2;
    // ★ 2.2.8：RIFE 插帧倍率（仅 rife 模式有意义）
    el.rifeMultiplier.value = settings.rifeMultiplier;
    el.rifeMultiplierValue.textContent = settings.rifeMultiplier + '×';
    el.rifeMultiplier.disabled = settings.frameInterpolation < 2;
    // ★ 2.2.15：跟随屏幕刷新率（默认开；关闭后用手动上限 rifeMaxFps）
    const followRife = settings.rifeFollowRefresh === true;
    el.rifeFollowRefresh.checked = followRife;
    el.rifeFollowRefresh.disabled = settings.frameInterpolation < 2;
    // ★ 2.1：RIFE 最高帧率（rifeMaxFps）—— 同样仅 rife 模式有意义
    el.rifeMaxFps.value = settings.rifeMaxFps;
    el.rifeMaxFpsValue.textContent = followRife
      ? t('rifeFollowAutoValue', '自动（跟随刷新率）')
      : settings.rifeMaxFps + ' fps';
    el.rifeMaxFps.disabled = settings.frameInterpolation < 2 || followRife;

    // 1.3.29：HDR 源路径的说明。1.3.28 及之前这两个开关在 HDR 源上完全不执行，
    // 界面也不说 —— 用户会以为「开了没用是 bug」。现在生效了，但作用在解码前的
    // 编码值上，与 SDR 路径的位置不同，需要写明。
    // 1.3.32：同样改按实测判，否则 SDR 片源上会挂一句不适用的说明。
    const hdrSrcActive = resolveHdrSource(lastDiag, settings);
    const hdrQualityHint = hdrSrcActive
      ? t('hdrSrcQualityHint', 'HDR 源接管时作用于解码前的编码值，阈值与 SDR 路径一致')
      : '';
    for (const hint of [el.debandHdrHint, el.sharpenHdrHint]) {
      if (!hint) continue;
      hint.textContent = hdrQualityHint;
      hint.hidden = !hdrSrcActive;
    }

    el.renderScale.value = settings.renderScale;
    el.renderScaleValue.textContent = Math.round(settings.renderScale * 100) + '%';

    // 阶段 3：显存预算 + 8K 降档
    const perf = settings.performance || {};
    el.memoryBudget.value = perf.memoryBudgetMB ?? 320;
    el.memoryBudgetValue.textContent = (perf.memoryBudgetMB ?? 320) + ' MB';
    el.force8kDownscale.checked = perf.force8kDownscale === true;
    el.enhanceImages.checked = settings.enhanceImages;

    el.hdrSourceMode.value = settings.hdrSourceMode;
    el.toneMappingCurve.value = settings.toneMappingCurve || 'bt2446a';
    el.gamutMapping.value = enumValue(HDRSettings.GAMUT_MAPPINGS, settings.gamutMapping);
    el.scaleAlgorithm.value = enumValue(HDRSettings.SCALE_ALGORITHMS, settings.scaleAlgorithm);
    el.hdrPeak.value = settings.hdrPeakNits;
    el.hdrPeakValue.textContent = String(settings.hdrPeakNits);
    updateSdrReadout();

    el.cropTopPx.value = settings.cropTopPx;
    el.canvasMode.value = settings.canvasMode;
    el.canvasEncoding.value = settings.canvasEncoding;
    el.highlightCeiling.value = settings.highlightCeiling;
    el.highlightCeilingValue.textContent = settings.highlightCeiling.toFixed(2);
    el.outputGain.value = settings.outputGain;
    el.outputGainValue.textContent = settings.outputGain.toFixed(2);

    // ★ 更新互斥状态（替代原有的独立 disabled 切换）
    updateMutexState();
    updateDualState();

    updateActualWhitePoint();
  }

  function renderPresets() {
    const presets = activePresets();
    const activeKey = activePresetKey();
    const hdrAvailable = settings.canvasMode === 'auto' && hdrDisplayActive();
    el.presetList.innerHTML = '';
    for (const [key, preset] of Object.entries(presets)) {
      const unavailable = preset.hdrOnly && !hdrAvailable;
      const btn = document.createElement('button');
      btn.className = 'preset-item'
        + (key === activeKey ? ' active' : '')
        + (unavailable ? ' preset-unavailable' : '');
      btn.dataset.preset = key;
      btn.disabled = unavailable;
      const name = t(preset.label, key) + (unavailable ? t('needs16floatCanvas', '（需 16float 画布）') : '');
      const desc = t(preset.labelDesc, '');
      btn.innerHTML = `<span class="preset-name"></span><span class="preset-desc"></span>`;
      btn.querySelector('.preset-name').textContent = name;
      btn.querySelector('.preset-desc').textContent = desc;
      if (!unavailable) btn.addEventListener('click', () => applyPreset(key));
      el.presetList.appendChild(btn);
    }
  }

  // 取帧方式卡片：与预设共用 .preset-item 样式，选中态一致。
  const CAPTURE_MODES = [
    {
      key: 'auto',
      nameKey: 'captureAutoName', nameFallback: '自动（零拷贝优先）',
      descKey: 'captureAutoDesc',
      descFallback: '常规源走 external 零拷贝；AV1/HEVC 补齐帧自动切 2D 快照',
    },
    {
      key: 'snapshot',
      nameKey: 'captureSnapshotName', nameFallback: '2D 快照（最兼容）',
      descKey: 'captureSnapshotDesc',
      descFallback: '每帧做一次全画面拷贝，规避顶部绿边；应用推荐不会覆盖',
    },
    {
      key: 'copy',
      nameKey: 'captureCopyName', nameFallback: '直拷纹理',
      descKey: 'captureCopyDesc',
      descFallback: '直接复制解码纹理到 GPU，不做 2D 快照',
    },
    {
      key: 'import',
      nameKey: 'captureImportName', nameFallback: '仅 external（零拷贝）',
      descKey: 'captureImportDesc',
      descFallback: '始终用 external 纹理；补齐帧可能带顶部绿边',
    },
  ];

  function setCaptureStatus(text) {
    if (el.captureStatus) el.captureStatus.textContent = text || '';
  }

  function renderCapturePath() {
    if (!el.capturePathList) return;
    el.capturePathList.innerHTML = '';
    const active = settings.capturePath || 'auto';
    for (const mode of CAPTURE_MODES) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'preset-item' + (mode.key === active ? ' active' : '');
      btn.dataset.capture = mode.key;
      btn.innerHTML = '<span class="preset-name"></span><span class="preset-desc"></span>';
      btn.querySelector('.preset-name').textContent = t(mode.nameKey, mode.nameFallback);
      btn.querySelector('.preset-desc').textContent = t(mode.descKey, mode.descFallback);
      // 1.2.41：点当前已选中的卡片原来是静默 return，和「点击没反应/保存失败」
      //   在界面上完全一样。三种结果必须各自给出可见反馈。
      btn.addEventListener('click', () => {
        const label = t(mode.nameKey, mode.nameFallback);
        if ((settings.capturePath || 'auto') === mode.key) {
          setCaptureStatus(tf('captureSame', '已是当前选择：{name}', { name: label }));
          return;
        }
        settings.capturePath = mode.key;
        render();
        setCaptureStatus(tf('captureSaving', '正在保存：{name}…', { name: label }));
        const task = save();
        if (task && typeof task.then === 'function') {
          task.then((ok) => {
            setCaptureStatus(ok
              ? tf('captureSaved', '已保存：{name}', { name: label })
              : tf('captureSaveFailed', '保存失败：{name}（改动仍在，点「保存设置」重试）', { name: label }));
          }, () => {
            setCaptureStatus(tf('captureSaveFailed', '保存失败：{name}（改动仍在，点「保存设置」重试）', { name: label }));
          });
        }
      });
      el.capturePathList.appendChild(btn);
    }
  }

  function applyPreset(key) {
    const presets = activePresets();
    const preset = presets[key];
    if (!preset) return;
    if (preset.hdrOnly && !(settings.canvasMode === 'auto' && hdrDisplayActive())) return;
    settings.presetByMode[settings.mappingMode] = key;
    if (settings.mappingMode === 'bt2446a') {
      Object.assign(settings.bt2446a, preset.settings);
    } else {
      Object.assign(settings.powerCurve, preset.settings);
    }
    render();
    save();
  }

  // 1.3.13：滚轮调参已移除。
  // 1.3.8 曾给所有滑块加 wheel 监听（preventDefault + 改值），本意是精细调节，
  // 实际在高级设置这种长列表里极易误触：用户只是想滚动页面，鼠标划过某个
  // 滑块就把参数改了，还会触发「松手即保存」直接落盘。
  // 现在不挂 wheel、也不 preventDefault —— 滚轮只负责滚动页面。

  // 自动调参撤销（§4.6）：previous 写回 + applied 移除。
  // 走用户保存路径（SET_SETTINGS → applyUserDiff），所有权按 diff 语义
  // 重判 —— 改回默认值归还所有权，非默认值记为用户手调，语义自洽。
  // previous 为 undefined 的字段（如峰值原本缺失→修复为 1000）写回后
  // normalize 仍会落回默认值，效果等同清除记录，但 applied 已被移除。
  async function undoAutoTune() {
    const applied = lastAutoTuneApplied && lastAutoTuneApplied.applied;
    if (!applied || !Object.keys(applied).length) return;
    const prev = (lastAutoTuneApplied.previous || {});
    for (const field of Object.keys(applied)) {
      const target = prev[field];
      if (target === undefined) continue;
      // 布尔开关单独一条：AUTO_TUNE_ACCESSORS 的 get/set/valid 是数值口径
      if (field === 'denoise.enabled') {
        if (settings.denoise) settings.denoise.enabled = target === true;
        continue;
      }
      // 数值字段统一走 accessor —— 原先硬编码 deband.threshold / hdrPeakNits
      // 两个字段名，denoise.strength 上线后撤销按钮会「清账本但不回滚」。
      const acc = HDRSettings.AUTO_TUNE_ACCESSORS[field];
      if (acc) acc.set(settings, target);
    }
    settings.autoTune = { ...(settings.autoTune || {}), applied: {} };
    lastAutoTuneApplied = null;
    await save();
    renderDiagnostics();
  }

  function setupListeners() {
    // 自动调参（§4.3）：service worker 直写 storage 绕过 popup。popup 打开期间
    // 若内存副本陈旧，用户一点保存就会把自动调参静默回滚 —— 监听外部写盘：
    //   - 用户正在编辑（advancedDirty）→ 不覆盖内存，仅提示（保存前需确认）
    //   - 否则 → 重载设置，界面与磁盘对齐
    // 键名与 service-worker.js 的 STORAGE_KEY 一致；chrome.storage.onChanged 的
    // changes 以「被改的键」为索引，直接取第一个即可，不必再硬编码比对整包。
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      const key = Object.keys(changes)[0];
      if (key !== 'hdr_vision_global') return;
      if (advancedDirty) {
        setSaveState('dirty', '参数已由自动调参更新，保存前请确认');
        return;
      }
      loadSettings();
    });

    if (el.diagToggle && el.diagBody) {
      el.diagToggle.addEventListener('click', () => {
        const open = el.diagBody.classList.toggle('hidden');
        el.diagToggle.setAttribute('aria-expanded', open ? 'false' : 'true');
        if (!open) renderDiagnostics();
      });
    }

    // 复制诊断只读不写盘，不属于「设置入口」，不会与护栏②的单入口规则冲突
    if (el.diagCopy) {
      el.diagCopy.addEventListener('click', () => { copyDiagnostics(); });
    }

    // 自动调参撤销（§4.6）：previous 写回 + applied 移除。走用户保存路径
    // （SET_SETTINGS → applyUserDiff），所有权按 diff 语义重判：改回默认
    // 值归还所有权，非默认值记为用户手调 —— 与用户手动改值的后果一致。
    if (el.diagAutoTuneUndo) {
      el.diagAutoTuneUndo.addEventListener('click', () => { undoAutoTune(); });
    }

    // 自动调参总开关：以 storage 现值为准（popup 内存副本可能陈旧），
    // 只翻 enabled，其余字段原样回传，走用户保存路径。
    if (el.autoTuneToggle) {
      el.autoTuneToggle.addEventListener('change', async () => {
        const want = el.autoTuneToggle.checked;
        try {
          const stored = await chrome.storage.local.get('hdr_vision_global');
          const fresh = HDRSettings.normalizeSettings(stored.hdr_vision_global || {});
          fresh.autoTune = { ...fresh.autoTune, enabled: want };
          settings = fresh;
          await save();
        } catch (e) {
          console.error('自动调参开关切换失败:', e);
          el.autoTuneToggle.checked = !want; // UI 回滚，不留假状态
        }
      });
    }

    el.hdrToggle.addEventListener('change', async () => {
      settings.enabled = el.hdrToggle.checked;
      await save();
      // 内容脚本按队列异步应用设置，立刻查状态可能还是旧值 → 短暂重试几次，
      // 避免开关明明生效、文字却停在「未激活」造成误判。
      const delays = [0, 150, 300, 600];
      for (let i = 0; i < delays.length; i++) {
        if (delays[i]) await new Promise((r) => setTimeout(r, delays[i]));
        const status = await fetchStatus();
        if (!settings.enabled) return;                 // 关闭：等不到 active 也无所谓
        if (status === 'no_receiver' || status === 'unavailable') return; // 重试无意义
        if (status === 'active' || status === 'source_hdr') return;
      }
    });

    el.modeCards.forEach((card) => {
      card.addEventListener('click', () => {
        settings.mappingMode = card.dataset.mode;
        render();
        save();
      });
    });

    el.advancedToggle.addEventListener('click', () => {
      el.advancedPanel.classList.toggle('hidden');
      el.advancedToggle.classList.toggle('open');
    });

    // ★ 子域折叠：点击标题切换内容显隐，状态持久化
    el.advancedPanel.querySelectorAll('.ss-toggle').forEach(title => {
      const ssKey = title.dataset.ss;
      title.addEventListener('click', () => {
        const isCollapsed = title.classList.toggle('collapsed');
        if (isCollapsed) {
          if (!Array.isArray(settings.collapsedSubsections)) {
            settings.collapsedSubsections = [];
          }
          if (!settings.collapsedSubsections.includes(ssKey)) {
            settings.collapsedSubsections.push(ssKey);
          }
        } else {
          if (Array.isArray(settings.collapsedSubsections)) {
            settings.collapsedSubsections = settings.collapsedSubsections.filter(k => k !== ssKey);
          }
        }
        save();
      });
    });

    // 恢复折叠状态
    const collapsed = Array.isArray(settings.collapsedSubsections) ? settings.collapsedSubsections : [];
    el.advancedPanel.querySelectorAll('.ss-toggle').forEach(title => {
      if (collapsed.includes(title.dataset.ss)) {
        title.classList.add('collapsed');
      }
    });

    // ★ SDR 滑块：拖动即时生效
    el.sdrSlider.addEventListener('input', () => {
      const v = parseInt(el.sdrSlider.value, 10);
      if (isNaN(v)) return;
      settings.sdrSliderPercent = clampByRange('sdrSliderPercent', v, 35);
      updateSdrReadout();
      updateActualWhitePoint();
      markDirty();
    });

    if (el.applyRecommendedBtn) {
      el.applyRecommendedBtn.addEventListener('click', openRecommendedDialog);
    }
    if (el.recommendedConfirm) {
      el.recommendedConfirm.addEventListener('click', submitRecommended);
    }
    if (el.recommendedCancel) {
      el.recommendedCancel.addEventListener('click', closeRecommendedDialog);
    }
    if (el.recommendedClose) {
      el.recommendedClose.addEventListener('click', closeRecommendedDialog);
    }
    if (el.recommendedModal) {
      el.recommendedModal.addEventListener('click', (e) => {
        if (e.target === el.recommendedModal) closeRecommendedDialog();
      });
      // 监听放在 document：点过弹层里的非焦点区域后，焦点可能落回 body，
      // 此时 Esc / Tab 不会经过弹层节点，挂在弹层上会漏掉。
      document.addEventListener('keydown', (e) => {
        if (!el.recommendedModal || el.recommendedModal.hidden) return;
        if (e.key === 'Escape') {
          e.preventDefault();
          closeRecommendedDialog();
          return;
        }
        if (e.key !== 'Tab') return;
        const focusable = [...el.recommendedModal.querySelectorAll(
          'button:not([disabled]), input:not([disabled])')];
        if (!focusable.length) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (!el.recommendedModal.contains(document.activeElement)) {
          e.preventDefault();
          first.focus();
        } else if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      });
    }
    // ★ 2.2.19：赞助入口（点击徽章开弹层；遮罩 / Esc / 关闭按钮退出；Tab 圈在弹层内）
    if (el.sponsorModal) {
      if (el.sponsorOpen) el.sponsorOpen.addEventListener('click', openSponsorDialog);
      if (el.sponsorClose) el.sponsorClose.addEventListener('click', closeSponsorDialog);
      if (el.sponsorDone) el.sponsorDone.addEventListener('click', closeSponsorDialog);
      el.sponsorModal.addEventListener('click', (e) => {
        if (e.target === el.sponsorModal) closeSponsorDialog();
      });
      document.addEventListener('keydown', (e) => {
        if (el.sponsorModal.hidden) return;
        if (e.key === 'Escape') {
          e.preventDefault();
          closeSponsorDialog();
          return;
        }
        if (e.key !== 'Tab') return;
        const focusable = [...el.sponsorModal.querySelectorAll('button:not([disabled])')];
        if (!focusable.length) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (!el.sponsorModal.contains(document.activeElement)) {
          e.preventDefault();
          first.focus();
        } else if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      });
    }
    for (const [input, field, error] of [
      [el.recommendedPeak, el.recommendedPeakField, el.recommendedPeakError],
      [el.recommendedSdr, el.recommendedSdrField, el.recommendedSdrError],
    ]) {
      if (!input) continue;
      input.addEventListener('input', () => {
        if (error) {
          error.textContent = '';
          error.hidden = true;
        }
        if (field) field.classList.remove('invalid');
        input.removeAttribute('aria-invalid');
        if (el.recommendedError) {
          el.recommendedError.textContent = '';
          el.recommendedError.hidden = true;
        }
        updateRecommendedPreview();
      });
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          submitRecommended();
        }
      });
    }

    el.exposure.addEventListener('input', () => {
      const v = parseFloat(el.exposure.value);
      activeGroup().exposure = v;
      const sign = v >= 0 ? '+' : '';
      el.exposureValue.textContent = `${sign}${v.toFixed(2)}`;
      markDirty();
    });

    el.saturation.addEventListener('input', () => {
      const v = parseFloat(el.saturation.value);
      activeGroup().saturation = v;
      el.saturationValue.textContent = v.toFixed(2);
      markDirty();
    });

    el.peakBrightness.addEventListener('input', () => {
      const v = parseFloat(el.peakBrightness.value);
      settings.powerCurve.peakBrightness = v;
      el.peakBrightnessValue.textContent = v.toFixed(2);
      updateActualWhitePoint();
      markDirty();
    });

    // 2.0 观感增强：perception 组（normalize 保证组存在，这里仍做防御）
    const perceptionGroup = () => {
      if (!settings.bt2446a.perception) settings.bt2446a.perception = { strength: 0, envBrightness: 50 };
      return settings.bt2446a.perception;
    };
    el.perceptionStrength.addEventListener('input', () => {
      const v = parseFloat(el.perceptionStrength.value);
      perceptionGroup().strength = v;
      el.perceptionStrengthValue.textContent = v.toFixed(2);
      markDirty();
    });

    el.perceptionEnv.addEventListener('input', () => {
      const v = Math.round(parseFloat(el.perceptionEnv.value));
      perceptionGroup().envBrightness = v;
      el.perceptionEnvValue.textContent = String(v);
      markDirty();
    });

    el.targetWhite.addEventListener('input', () => {
      // M1：写回按 storage 域（1.0~2.0）夹紧，不按显示上限（SDR 屏 1.25）。
      // 后者会把用户原本的 1.40 触碰一次就永久改成 1.25；渲染端 resolveTargets
      // 本来就会按画布能力收敛，storage 保存的是用户意图。
      const v = clampByRange('targetWhite', parseFloat(el.targetWhite.value), 1.20);
      settings.bt2446a.targetWhite = v;
      el.targetWhite.value = v;
      el.targetWhiteValue.textContent = v.toFixed(2);
      updateActualWhitePoint();
      markDirty();
    });

    el.targetMid.addEventListener('input', () => {
      // P0-1 / P2-5：范围与 schema / tone-math 统一，唯一来源是 RANGES
      const v = clampByRange('targetMid', parseFloat(el.targetMid.value), 0.5);
      settings.bt2446a.targetMid = v;
      el.targetMid.value = v;
      el.targetMidValue.textContent = v.toFixed(2);
      updateActualWhitePoint();
      markDirty();
    });

    el.brightnessThreshold.addEventListener('input', () => {
      const v = parseFloat(el.brightnessThreshold.value) / 100;
      settings.powerCurve.brightnessThreshold = v;
      el.brightnessThresholdValue.textContent = Math.round(v * 100) + '%';
      markDirty();
    });

    el.maxBoost.addEventListener('input', () => {
      const v = parseFloat(el.maxBoost.value);
      settings.powerCurve.maxBoost = v;
      el.maxBoostValue.textContent = v.toFixed(2) + 'x';
      updateActualWhitePoint();
      markDirty();
    });

    el.shadowThreshold.addEventListener('input', () => {
      const v = parseFloat(el.shadowThreshold.value) / 100;
      settings.powerCurve.shadowThreshold = v;
      el.shadowThresholdValue.textContent = Math.round(v * 100) + '%';
      markDirty();
    });

    el.shadowCrush.addEventListener('input', () => {
      const v = parseFloat(el.shadowCrush.value);
      settings.powerCurve.shadowCrush = v;
      el.shadowCrushValue.textContent = v.toFixed(2);
      markDirty();
    });

    // 分层合成：层数滑块是唯一入口，enabled 由层数派生（1 层即关闭）
    if (el.dualLayerCount) {
      el.dualLayerCount.addEventListener('input', () => {
        settings.dualLayer.layers = parseInt(el.dualLayerCount.value, 10);
        settings.dualLayer.enabled = settings.dualLayer.layers > 1;
        el.dualLayerCountValue.textContent = String(settings.dualLayer.layers);
        if (el.dualRadiusBand) {
          el.dualRadiusBand.textContent = bandHint(settings.dualLayer.radius, settings.dualLayer.layers);
        }
        updateDualState();
        markDirty();
      });
      el.dualRadius.addEventListener('input', () => {
        settings.dualLayer.radius = parseInt(el.dualRadius.value, 10);
        el.dualRadiusValue.textContent = String(Math.round(settings.dualLayer.radius));
        if (el.dualRadiusBand) {
          el.dualRadiusBand.textContent = bandHint(settings.dualLayer.radius, settings.dualLayer.layers);
        }
        markDirty();
      });
      el.dualDetail.addEventListener('input', () => {
        settings.dualLayer.detail = parseFloat(el.dualDetail.value);
        el.dualDetailValue.textContent = settings.dualLayer.detail.toFixed(2);
        markDirty();
      });
    }

    el.debandToggle.addEventListener('change', () => {
      settings.deband.enabled = el.debandToggle.checked;
      updateMutexState();
      markDirty();
    });

    el.debandStrength.addEventListener('input', () => {
      const v = parseFloat(el.debandStrength.value);
      settings.deband.threshold = v;
      el.debandStrengthValue.textContent = v.toFixed(3);
      markDirty();
    });

    el.sharpenToggle.addEventListener('change', () => {
      settings.sharpen.enabled = el.sharpenToggle.checked;
      updateMutexState();
      markDirty();
    });

    // 1.3.36：B1 前置去噪 —— 用户动 enabled/strength 都算手调（SET_SETTINGS
    //   经 applyUserDiff 标 userTouched，D1 自动调参对 strength 免疫）
    el.denoiseToggle.addEventListener('change', () => {
      settings.denoise.enabled = el.denoiseToggle.checked;
      el.denoiseStrengthItem.classList.toggle('hidden', !settings.denoise.enabled);
      markDirty();
    });

    el.denoiseStrength.addEventListener('input', () => {
      const v = parseFloat(el.denoiseStrength.value);
      settings.denoise.strength = v;
      el.denoiseStrengthValue.textContent = v.toFixed(2);
      markDirty();
    });

    // 1.3.34：A1/A2 —— 输出端附加，不参与 deband/sharpen 互斥
    el.ditherToggle.addEventListener('change', () => {
      settings.dither.enabled = el.ditherToggle.checked;
      markDirty();
    });

    el.grainToggle.addEventListener('change', () => {
      settings.grain.enabled = el.grainToggle.checked;
      el.grainAmountItem.classList.toggle('hidden', !settings.grain.enabled);
      el.grainScaleItem.classList.toggle('hidden', !settings.grain.enabled);
      markDirty();
    });

    el.grainAmount.addEventListener('input', () => {
      const v = parseFloat(el.grainAmount.value);
      settings.grain.amount = v;
      el.grainAmountValue.textContent = v.toFixed(2);
      markDirty();
    });

    el.grainScale.addEventListener('input', () => {
      const v = parseInt(el.grainScale.value, 10);
      settings.grain.scale = v;
      el.grainScaleValue.textContent = String(v);
      markDirty();
    });

    // ★ 阶段 4：帧插值
    el.frameInterpolation.addEventListener('change', () => {
      settings.frameInterpolation = enumIndex(HDRSettings.FRAME_INTERPOLATION_MODES, el.frameInterpolation.value);
      el.rifeDownscale.disabled = settings.frameInterpolation < 2;
      el.rifeMultiplier.disabled = settings.frameInterpolation < 2;
      el.rifeFollowRefresh.disabled = settings.frameInterpolation < 2;
      el.rifeMaxFps.disabled = settings.frameInterpolation < 2 || settings.rifeFollowRefresh === true;
      markDirty();
    });

    // ★ 2.2.8：RIFE 插帧倍率（整数 2/3/4）
    el.rifeMultiplier.addEventListener('input', () => {
      settings.rifeMultiplier = Math.round(parseFloat(el.rifeMultiplier.value));
      el.rifeMultiplierValue.textContent = settings.rifeMultiplier + '×';
      markDirty();
    });

    // ★ 2.2.15：跟随屏幕刷新率开关（开启时手动上限禁用）
    el.rifeFollowRefresh.addEventListener('change', () => {
      settings.rifeFollowRefresh = el.rifeFollowRefresh.checked;
      el.rifeMaxFps.disabled = settings.frameInterpolation < 2 || settings.rifeFollowRefresh === true;
      el.rifeMaxFpsValue.textContent = settings.rifeFollowRefresh === true
        ? t('rifeFollowAutoValue', '自动（跟随刷新率）')
        : settings.rifeMaxFps + ' fps';
      markDirty();
    });

    // ★ 2.1：RIFE 最高帧率（步长 5 由 RANGES 保证，storage 侧只夹范围）
    el.rifeMaxFps.addEventListener('input', () => {
      settings.rifeMaxFps = Math.round(parseFloat(el.rifeMaxFps.value));
      el.rifeMaxFpsValue.textContent = settings.rifeMaxFps + ' fps';
      markDirty();
    });

    // ★ 2.1：RIFE 降采样开关
    el.rifeDownscale.addEventListener('change', () => {
      settings.rifeDownscale = el.rifeDownscale.checked;
      markDirty();
    });

    el.sharpenStrength.addEventListener('input', () => {
      const v = parseFloat(el.sharpenStrength.value);
      settings.sharpen.strength = v;
      el.sharpenStrengthValue.textContent = v.toFixed(2);
      markDirty();
    });

    el.renderScale.addEventListener('input', () => {
      const v = parseFloat(el.renderScale.value);
      settings.renderScale = v;
      el.renderScaleValue.textContent = Math.round(v * 100) + '%';
      markDirty();
    });

    // 阶段 3：显存预算 + 8K 降档
    el.memoryBudget.addEventListener('input', () => {
      const v = Math.round(parseFloat(el.memoryBudget.value));
      if (!settings.performance) settings.performance = {};
      settings.performance.memoryBudgetMB = v;
      el.memoryBudgetValue.textContent = v + ' MB';
      markDirty();
    });

    el.force8kDownscale.addEventListener('change', () => {
      if (!settings.performance) settings.performance = {};
      settings.performance.force8kDownscale = el.force8kDownscale.checked;
      markDirty();
    });

    el.enhanceImages.addEventListener('change', () => {
      settings.enhanceImages = el.enhanceImages.checked;
      markDirty();
    });

    el.hdrSourceMode.addEventListener('change', () => {
      settings.hdrSourceMode = el.hdrSourceMode.value;
      // 只刷新受影响的读数：整页 render 会把下拉框按设置回写，容易掩盖即时选择
      updateSdrReadout();
      // 显式模式改变后，分层控件的置灰状态要立刻跟着变；不能等下一次诊断或整页重绘。
      updateDualState();
      save();
    });

    el.toneMappingCurve.addEventListener('change', () => {
      settings.toneMappingCurve = el.toneMappingCurve.value;
      save();
    });

    el.gamutMapping.addEventListener('change', () => {
      settings.gamutMapping = enumIndex(HDRSettings.GAMUT_MAPPINGS, el.gamutMapping.value);
      save();
    });

    el.scaleAlgorithm.addEventListener('change', () => {
      settings.scaleAlgorithm = enumIndex(HDRSettings.SCALE_ALGORITHMS, el.scaleAlgorithm.value);
      save();
    });

    // input 只置脏：保存按钮立刻可点，关窗兜底也能写盘；否则输入后直接去点保存，
    // change 还没触发（输入框未失焦），按钮仍是 disabled，点击会被吞掉。
    el.cropTopPx.addEventListener('input', () => {
      const v = parseInt(el.cropTopPx.value, 10);
      if (isNaN(v)) return;                 // 清空/输入中途不落脏值
      settings.cropTopPx = Math.round(clampByRange('cropTopPx', v, 0));
      markDirty();
    });
    el.cropTopPx.addEventListener('change', () => {
      const v = parseInt(el.cropTopPx.value, 10);
      settings.cropTopPx = isNaN(v) ? 0 : Math.round(clampByRange('cropTopPx', v, 0));
      el.cropTopPx.value = settings.cropTopPx;
      render();
      save();
    });
    el.cropTopPx.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        el.cropTopPx.blur();                 // 走 change：夹紧 + 写盘
      }
    });

    el.resetBtn.addEventListener('click', () => {
      const keepEnabled = settings.enabled;
      settings = HDRSettings.deepClone(DEFAULT_SETTINGS);
      settings.enabled = keepEnabled;
      settings.deband = { enabled: false, threshold: 0.012 };
      settings.sharpen = { enabled: false, strength: 0.5 };
      render();
      save();
    });

    // 阶段 4：导出设置 —— 下载当前配置为 JSON 文件
    el.exportBtn.addEventListener('click', () => {
      try {
        const json = JSON.stringify(settings, null, 2);
        const blob = new Blob([json], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'hdr-vision-settings.json';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
        if (el.importStatus) {
          el.importStatus.textContent = t('exportDone', '已导出当前设置为 JSON 文件');
        }
      } catch (e) {
        if (el.importStatus) {
          el.importStatus.textContent = t('exportFail', '导出失败：' + e.message);
        }
      }
    });

    // 阶段 4：导入设置 —— 读取 JSON 文件 → normalizeSettings → render + save
    el.importBtn.addEventListener('click', () => {
      el.importFile.click();
    });

    el.importFile.addEventListener('change', async () => {
      const file = el.importFile.files[0];
      el.importFile.value = ''; // 允许重复导入同一文件
      if (!file) return;
      try {
        const text = await file.text();
        const raw = JSON.parse(text);
        // normalizeSettings 保证脏值被夹紧 / 回退默认，与 storage 写入路径一致
        const normalized = HDRSettings.normalizeSettings(raw);
        settings = normalized;
        render();
        await save();
        if (el.importStatus) {
          el.importStatus.textContent = t('importDone', '导入成功，设置已生效');
        }
      } catch (e) {
        if (el.importStatus) {
          el.importStatus.textContent = t('importFail', '导入失败：' + e.message);
        }
      }
    });

    el.canvasEncoding.addEventListener('change', () => {
      settings.canvasEncoding = el.canvasEncoding.value;
      save();
    });

    el.canvasMode.addEventListener('change', () => {
      settings.canvasMode = el.canvasMode.value;
      // 画布切换会改变白点上限与高动态预设可用性，统一走 render 刷新
      render();
      save();
    });

    el.highlightCeiling.addEventListener('input', () => {
      const raw = parseFloat(el.highlightCeiling.value);
      if (!isFinite(raw)) return;
      // M2：写回按 storage 域（1.0~25）夹紧，不按收窄后的滑块上限 ——
      // 后者会把超界设定（如余量不足时的 1.5）触碰一次就永久改成收敛值。
      // 渲染端 computeUniformData 仍按 min(设定, 余量) 夹紧，storage 保存用户意图。
      const v = clampByRange('highlightCeiling', raw, 1.2);
      settings.highlightCeiling = v;
      el.highlightCeiling.value = v;
      el.highlightCeilingValue.textContent = v.toFixed(2);
      updateCeilingReadout();
      markDirty();
    });

    el.outputGain.addEventListener('input', () => {
      const v = parseFloat(el.outputGain.value);
      if (isNaN(v)) return;
      settings.outputGain = v;
      el.outputGainValue.textContent = v.toFixed(2);
      markDirty();
    });

    el.hdrPeak.addEventListener('input', () => {
      const v = parseInt(el.hdrPeak.value, 10);
      if (isNaN(v)) return;
      settings.hdrPeakNits = v;
      el.hdrPeakValue.textContent = String(v);
      updateSdrReadout();
      updateActualWhitePoint();
      markDirty();
    });

    // ★ 高级设置显式保存：点按钮立即写盘
    if (el.advancedSave) {
      el.advancedSave.addEventListener('click', () => { flushSave(); });
    }

    // ★ 关闭 popup 时兜底：有未保存改动就写盘。
    //   1.3.8 起滑块已经在 change（松手）时直接写盘，这里只剩键盘输入等
    //   少数路径；popup 销毁时异步 sendMessage 不保证送达，不能依赖它。
    window.addEventListener('pagehide', () => { if (advancedDirty) flushSave(); });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden' && advancedDirty) flushSave();
    });

    // ★ 所有滑块：松手即写盘
    //   1.3.8：以前滑块只 markDirty，写盘依赖「保存设置」或关闭 popup 的
    //   pagehide 兜底。popup 一旦销毁，pagehide 里的异步 sendMessage 很可能
    //   发不出去 —— 用户拖完层数直接关窗，重开就回到旧值（3/4 层 → 2 层）。
    //   change（松手 / 键盘一次调整）立即 flushSave：拖动过程中
    //   仍然不写盘，误触不会产生半途配置。
    //   1.3.13：只保留 change，不再挂 wheel —— 滚轮归页面滚动。
    document.querySelectorAll('input[type="range"]').forEach((node) => {
      node.addEventListener('change', () => { if (advancedDirty) flushSave(); });
    });
  }

  // ===== 保存状态机（P0-4）=====
  // 滑块拖动只标记「待保存」；真正写盘只在点「保存设置」或关闭 popup 兜底时发生。
  // 关键：只有收到 service worker 的 { success: true } 才算成功，超时/异常都保留脏标记。
  function setSaveState(state, message) {
    if (!el.advancedSaveBar || !el.advancedSaveHint || !el.advancedSave) return;
    const tr = (key, fallback) => (typeof t === 'function' ? t(key, fallback) : fallback);
    el.advancedSaveBar.classList.remove('dirty', 'saved', 'error');
    let diagText = '';
    if (state === 'saved') {
      el.advancedSaveBar.classList.add('saved');
      el.advancedSaveHint.textContent = '已保存';
      el.advancedSave.disabled = true;
      const time = typeof fmtTime === 'function' ? fmtTime(Date.now()) : '';
      diagText = tr('diagSaveOk', '成功 · {time}').replace('{time}', time);
    } else if (state === 'error') {
      el.advancedSaveBar.classList.add('error');
      el.advancedSaveHint.textContent = message || '保存失败';
      el.advancedSave.disabled = false;
      diagText = tr('diagSaveFail', '失败 · {reason}').replace('{reason}', message || '保存失败');
    } else {
      el.advancedSaveBar.classList.add('dirty');
      el.advancedSaveHint.textContent = '有未保存的改动 · 点「保存设置」生效';
      el.advancedSave.disabled = false;
      diagText = tr('diagSaveDirty', '有未保存改动');
    }
    if (typeof setDiagSave === 'function') setDiagSave(state, diagText);
  }

  // P2-8：所有写盘入口（保存按钮 / pagehide / visibilitychange）共用一条队列。
  // 旧实现里三个入口各自 sendMessage，两次 storage.set 乱序时旧值会后到覆盖新值，
  // 用户表现就是「刚改的最后一项丢了」。这里排队执行，且执行时才读 settings，
  // 所以后触发的写一定带着最新值。
  let _saveChain = Promise.resolve();
  let _dirtyVersion = 0;

  function markDirty() {
    advancedDirty = true;
    _dirtyVersion++;
    setSaveState('dirty');
  }

  // ★ 原「按此值同步系统亮度」按钮的实质工作合并到这里。
  //   它不写盘，只把滑块值确认为系统亮度并派生高光上限 / 校准记录；
  //   真正的写盘统一由下面的 flushSave() 完成，避免两个保存入口。
  function applySdrCalibration() {
    if (!sdrSliderRelevant()) return { ok: true, changed: false, result: null };
    const pct = clampByRange('sdrSliderPercent', settings.sdrSliderPercent ?? 35, 35);
    const result = HDRSettings.computeCalibration(settings, pct);
    if (!result.ok || !result.changed) {
      return { ok: result.ok, changed: false, result };
    }
    settings = result.next;
    return { ok: true, changed: true, result };
  }

  function describeCalibration(result) {
    if (!result) return '';
    let text = t('calibrationDone', '已按 {pct}% 同步：参考白 {nits} nits').
      replace('{pct}', String(settings.sdrSliderPercent)).
      replace('{nits}', String(Math.round(result.nits)));
    if (result.skipped && result.skipped.length) {
      text += ' · ' + t('calibrationSkipped', '保留你的设置：{fields}').
        replace('{fields}', result.skipped.join(' / '));
    }
    for (const w of (result.warnings || [])) text += ' · ' + w;
    return text;
  }

  async function flushSave() {
    if (!advancedDirty) return true;
    const snapshot = HDRSettings.deepClone(settings);
    const cal = applySdrCalibration();
    if (cal.changed) render();

    const ok = await save();
    if (!ok) {
      settings = snapshot;
      render();
      if (cal.changed && el.calibrationStatus) {
        el.calibrationStatus.textContent = t('calibrationRollback', '保存失败，已恢复同步前的设置');
      }
      return false;
    }
    if (cal.changed && el.calibrationStatus) {
      el.calibrationStatus.textContent = describeCalibration(cal.result);
    }
    return ok;
  }

  function save() {
    const task = _saveChain.then(() => saveNow());
    // 一次失败不阻断后续重试
    _saveChain = task.then(() => {}, () => {});
    return task;
  }

  async function saveNow() {
    // 读取失败时禁止写盘，否则会用默认值覆盖 storage 中用户的真实配置。
    if (settingsLoadFailed) {
      setSaveState('error', '无法读取设置，请重新打开扩展（不会覆盖已存配置）');
      return false;
    }
    // ★ 不能在这里按 advancedDirty 跳过：HDR 开关等即时生效路径直接改
    //   settings.enabled 后调 save()，并不经过 markDirty()。跳过会让开关
    //   看起来能点、实际永远不写盘。dirty 只用于「关闭兜底」的 flushSave。
    const versionAtSend = _dirtyVersion;
    try {
      const response = await Promise.race([
        chrome.runtime.sendMessage({
          type: MESSAGE_TYPES.SET_SETTINGS,
          data: { settings },
        }),
        new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), 2000)),
      ]);
      if (response && response.success === true) {
        if (_dirtyVersion === versionAtSend) {
          advancedDirty = false;
          setSaveState('saved');
        } else {
          // 写盘期间用户又改了参数：不能把新改动误判为已保存。
          // 保持脏标记，由后续按钮 / 关闭兜底事件再写一次。
          setSaveState('dirty');
        }
        return true;
      }
      const reason = response && response.error
        ? response.error
        : (response && response.timeout ? '保存超时' : '保存失败');
      setSaveState('error', '保存失败：' + reason + '（改动仍在，点「保存设置」重试）');
      return false;
    } catch (e) {
      console.error('Failed to save settings:', e);
      setSaveState('error',
        '保存失败：' + (e && e.message ? e.message : e) + '（改动仍在，点「保存设置」重试）');
      return false;
    }
  }

  // ★ 1.2.38：诊断块。每行都是真机问题出现时可直接截图给出的字段。
  //   lastDiag 为 null 表示内容脚本未回诊断（旧版脚本 / 无视频 / 未激活）。
  // 1.2.39：诊断块的取值集中到一处，渲染与复制共用，避免以后加字段
  //   出现「界面有、复制没有」。第一行「连接状态」专门解释「其余行为什么是空的」，
  //   这是 1.2.38 最大的缺口：孤儿脚本和「页面没视频」在界面上长得一模一样。
  function diagFill(text, vars) {
    return String(text).replace(/\{(\w+)\}/g,
      (m, k) => (vars && vars[k] !== undefined ? String(vars[k]) : m));
  }

  function buildDiagRows() {
    const tr = (key, fallback) => (typeof t === 'function' ? t(key, fallback) : fallback);
    const unknown = tr('diagUnknown', '—');
    const diag = lastDiag || null;
    const v = diag && diag.video;
    const rows = [];
    const add = (id, label, value, opts) => {
      rows.push({
        id,
        label,
        value: value || '',
        hideIfEmpty: !!(opts && opts.hideIfEmpty),
        rowId: (opts && opts.rowId) || '',
      });
    };

    // ① 连接状态
    // P4-2：依赖缺失优先显示。content 端 assertContentDependencies 的结果
    // 现在会随 GET_STATUS 回来，缺文件/改 manifest 顺序时直接点名，
    // 不必等首帧黑屏再去翻控制台。正常时 diag.depsMissing 为 null，走原分支。
    let source = unknown;
    if (diag && Array.isArray(diag.depsMissing) && diag.depsMissing.length) {
      source = diagFill(tr('diagSourceDepsMissing', '依赖缺失 · {list}（检查 manifest 顺序）'),
        { list: diag.depsMissing.join('、') });
    } else if (lastConn.state === 'unsupported') {
      source = tr('diagSourceUnsupported', '当前页面不支持增强（chrome:// 等）');
    } else if (lastConn.state === 'ok') {
      if (!lastConn.version) {
        source = tr('diagSourceLegacy', '已连接 · 脚本版本未知（可能是旧版，刷新页面）');
      } else if (EXT_VERSION && lastConn.version !== EXT_VERSION) {
        source = diagFill(tr('diagSourceStale', '脚本 {v} · 扩展 {cur} · 请刷新页面'),
          { v: lastConn.version, cur: EXT_VERSION });
      } else if (!v) {
        // ★ GPU 未就绪时点名真实原因：「本页无有效视频」与「GPU 初始化失败」
        //   此前同形，用户只能盲猜。管线错误/设备丢失优先报，其余仍按无视频报。
        const g = diag && diag.gpu;
        // 有视频元素却 GPU 未就绪才是故障；本页没媒体时懒加载未申请 GPU 属正常，
        // 不追加「GPU 未就绪」以免把正常状态误报成错误。
        const gpuWhy = g && g.hasVideoElement
          ? (g.pipelineError || (g.lost ? 'device lost' : !g.initialized ? '未初始化' : ''))
          : '';
        source = gpuWhy
          ? diagFill(tr('diagSourceNoVideoGpu', '脚本 {v} · 本页无有效视频（GPU 未就绪：{why}）'),
            { v: lastConn.version, why: gpuWhy })
          : diagFill(tr('diagSourceNoVideo', '脚本 {v} · 本页无有效视频'),
            { v: lastConn.version });
      } else {
        source = diagFill(tr('diagSourceOk', '脚本 {v}'), { v: lastConn.version });
      }
    } else if (lastConn.state === 'timeout' || lastConn.state === 'no_receiver') {
      source = tr('diagSourceNoReceiver', '内容脚本未响应 · 刷新页面后重试');
    }
    add('diagSource', tr('diagSource', '连接状态'), source);

    // ①-a GPU 就绪明细：adapter 描述 + 初始化状态。「接管失败但诊断说没视频」
    //   的问题靠这一行自证 —— adapter 为空说明 requestAdapter 就没拿到东西。
    const g = diag && diag.gpu;
    add('diagGpu', tr('diagGpu', 'GPU'),
      g ? diagFill(tr('diagGpuValue', '{adapter} · {state}'), {
        adapter: g.adapter || tr('diagGpuUnknown', '未知 adapter'),
        state: g.pipelineError ? tr('diagGpuPipelineErr', '管线错误')
          : g.initialized ? tr('diagGpuReady', '已初始化')
          : (g.hasVideoElement ? tr('diagGpuNotReady', '未初始化') : tr('diagGpuIdle', '未申请（本页无媒体）')),
      }) : '', { hideIfEmpty: false });

    // ①-b 界面版本（1.3.12）
    // 「连接状态」里的版本号来自内容脚本，只能证明页面里的脚本；用户重载扩展后
    // 如果 popup 仍是旧版，那一行会照旧显示旧号，看不出差别。这里直接把 popup
    // 自身的 manifest 版本摆出来：它和刚重载的版本不一致，就说明界面没换新。
    add('diagUiVersion', tr('diagUiVersion', '界面版本'),
      EXT_VERSION ? diagFill(tr('diagUiVersionValue', '{v}（popup 自身）'), { v: EXT_VERSION }) : '');

    // ①-d 诊断对象：popup 只诊断活动标签，视频在别的标签/窗口时，
    //   「本页无视频」其实是「诊断错了页」。标题 + URL 自证诊断的是哪一页。
    //   typeof 守卫：诊断块被测试沙箱单独抽取执行时外层变量不存在。
    const tab = (typeof lastTabInfo !== 'undefined' && lastTabInfo) || null;
    add('diagTab', tr('diagTab', '诊断页面'),
      tab ? (tab.title || '(untitled)') + (tab.url ? ' · ' + tab.url : '') : '',
      { hideIfEmpty: false });

    // ①-c 实际生效的渲染环节（1.3.29）
    //   设置面板里有 5 个开关，但 HDR 源接管时分层的整段不执行 —— 只报「双层已开」
    //   会误导用户去调一个没作用的滑块。这里按真实路径列出，越往后越难看出来。
    //   cfg 兜底：buildDiagRows 在测试沙箱里被单独调用，闭包外的 settings 不存在。
    const cfg = typeof settings === 'undefined' ? null : settings;
    // ★ 面板口径：与控件置灰共用同一个判据（auto 看实测 hdrMode，显式模式看设置）。
    //   hdrSourceMode='auto' 恒不等于 'off'，但 auto 可能把片源判成 SDR（hdrMode 0）——
    //   那时跑的是逆色调映射、分层合成照常执行。用设置判断会让这一行与下面的
    //   「HDR 路径」「分层合成」互相否定。
    const hdrActive = resolveHdrSource(diag, cfg);
    // L-空态推断：没有视频诊断时「生效环节」无从谈起 —— 原先按默认 auto
    // 推断出「解码（PQ/HLG）· 分层合成未执行」，与上一行「本页无有效视频」
    // /「未响应」自相矛盾。没有 v 就明说没有正在增强的画面，不猜渲染路径。
    if (!v) {
      add('diagChain', tr('diagChain', '生效环节'),
        tr('diagChainNoVideo', '无 —— 本页没有正在增强的视频'));
    } else {
      const chain = [hdrActive ? '解码（PQ/HLG）' : '逆色调映射'];
      if (cfg && cfg.deband?.enabled) chain.push('去色带');
      if (cfg && cfg.sharpen?.enabled) chain.push('锐化');
      if (!hdrActive && cfg && (cfg.dualLayer?.layers || 1) > 1) {
        chain.push('分层合成 ' + cfg.dualLayer.layers + ' 层');
      }
      chain.push(hdrActive ? '峰值软肩' : '画布软膝');
      add('diagChain', tr('diagChain', '生效环节'), chain.join(' → ') + (hdrActive ? '（分层合成未执行）' : ''));
    }

    // ② 取帧路径（多视频页面标明是第几个，避免截图指向别的渲染器）
    let pathText = '';
    if (v && v.path) {
      pathText = diagFill(tr('diagPathValue', '{path} · {reason}'),
        { path: v.path, reason: v.reason || '' });
      if (diag.videoTotal > 1) {
        pathText += ' ' + diagFill(tr('diagVideoIndex', '（第 {i}/{n} 个视频）'),
          { i: diag.videoIndex || 1, n: diag.videoTotal });
      }
      // ★ 1.2.59：路径名看不出成本，这个数可以。4K 下 copy 传源尺寸（66MB/帧），
      //   snapshot 传画布尺寸（24MB/帧），external 传 0 —— 选哪条一目了然。
      if (v.uploadMB > 0) {
        pathText += ' ' + diagFill(tr('diagPathUpload', '· 上传 {mb}MB/帧'), { mb: v.uploadMB });
      }
      // ★ 1.2.53：降级不是永久状态了，把回切倒计时报出来（否则会被当成一直坏了）
      if (v.retryInSec > 0) {
        pathText += ' ' + diagFill(tr('diagExternalRetry', '· 降级中，{sec}s 后重试零拷贝'),
          { sec: v.retryInSec });
      }
    }
    add('diagPath', tr('diagPath', '取帧路径'), pathText);

    // ③ 画布尺寸：1.2.51 画布会收敛到「显示尺寸 × DPR」。只报一个 canvasSize
    //   看不出是「没生效」还是「本来就没有可省的」——所以这里直接给结论。
    let sizeText = '';
    if (v && v.canvasSize) {
      const dpr = v.dpr || 1;
      const pct = typeof v.sizeCap === 'number' ? Math.round(v.sizeCap * 100) : 100;
      const capText = !v.displaySize
        ? tr('diagSizeNoMeasure', '显示尺寸未测')
        : (pct < 100
          ? diagFill(tr('diagSizeCapped', '已收敛 {pct}%'), { pct: pct })
          : tr('diagSizeNoCap', '无需收敛'));
      sizeText = diagFill(tr('diagSizeValue', '{canvas} · 源 {src} · 显示 {display}@{dpr}x · {cap}'),
        { canvas: v.canvasSize, src: v.srcSize || '?', display: v.displaySize || '?', dpr: dpr, cap: capText });
    }
    add('diagSize', tr('diagSize', '画布尺寸'), sizeText);

    // ④ 帧时序（1.2.53）：drawn 与 presented 的差才是「我们少画了几帧」。
    //   只看 fps 分不清是解码没给帧，还是我们没画 —— 这两个数放一起才能分清。
    let paceText = '';
    if (v) {
      const drawn = v.framesDrawn || 0;
      // ★ 1.2.55：回调率（机会）与实画率（结果）分开报。
      //   只报一个 fps 时，看不出「源只给 15 帧」和「给了 30 帧我们只画了 15 帧」。
      const cbFps = v.cbFps || v.drawFps || 0;
      const drawFps = v.cbFps ? (v.drawFps || 0) : 0;
      if (v.paused) {
        paceText = diagFill(tr('diagPacePaused', '暂停 · 已画 {drawn} 帧'), { drawn: drawn });
      } else if (!drawn && !(v.cbFrames || 0)) {
        // ★ 1.2.58：「未出帧」三个字什么都没说清 —— 零回调时先回答两个问题：
        //   解码器还在出帧吗（liveDecoded），视频准备到哪一步了（readyState）。
        //   - 解码在涨、回调零 → 帧解出来了没上屏（合成器/GPU 堵塞）
        //   - 解码不涨、就绪 <2 → 解码器还没出首帧（片源太大 / 编码不支持硬解）
        //   - 就绪 4、当前时间在走、解码在涨、回调仍零 → rVFC 链断了（1.2.58 已修）
        paceText = tr('diagPaceIdle', '等首帧');
        if (v.isRendering === false) paceText += ' ' + tr('diagPaceIdleStopped', '· 未启动');
        if (v.readyState > 0) {
          paceText += ' ' + diagFill(tr('diagPaceIdleState', '· 就绪 {n}/4'), { n: v.readyState });
        }
        if (v.currentTime > 0) {
          paceText += ' ' + diagFill(tr('diagPaceIdleTime', '· 已播 {sec}s'),
            { sec: v.currentTime.toFixed(1) });
        }
        paceText += ' ' + diagFill(tr('diagPaceIdleDecoded', '· 解码 {n} 帧'),
          { n: v.liveDecoded || 0 });
      } else if (!drawn) {
        // 回调来了但一帧没画出来：原因一定在「跳帧原因」那一行，这里只报事实
        paceText = diagFill(tr('diagPaceZeroDrawn', '回调 {cb} · 已画 0'), { cb: v.cbFrames || 0 });
        if (v.cbErrors > 0) {
          paceText += ' ' + diagFill(tr('diagPaceCbErrors', '· 回调异常 {n}'), { n: v.cbErrors });
        }
      } else {
        // ★ 1.2.56：倍速先报。45fps 在 1.5× 下正好是 30fps 源，不报倍速就会被当成掉帧。
        const rate = v.playbackRate || 1;
        if (rate >= 1.05 || rate <= 0.95) {
          paceText += diagFill(tr('diagPaceSpeed', '{rate}×'), { rate: rate }) + ' · ';
        }
        paceText += Math.abs(cbFps - drawFps) < 0.6
          ? diagFill(tr('diagPaceRate', '{fps} fps'), { fps: cbFps.toFixed(1) })
          : diagFill(tr('diagPaceRates', '回调 {cb} · 实画 {draw}'),
            { cb: cbFps.toFixed(1), draw: drawFps.toFixed(1) });
        // 源帧率：有了它，「应到帧率」= 源 × 倍速，可直接看出回调是否已丢
        if (v.srcFps > 0) {
          paceText += diagFill(tr('diagPaceSrcFps', '（源 {src}）'), { src: v.srcFps });
        }
        paceText += ' ' + diagFill(tr('diagPaceDrawn', '· 已画 {drawn}'), { drawn: drawn });
        // ★ 1.2.57：浏览器侧丢帧。rVFC 只对上了屏的帧回调，被丢的帧不进回调，
        //   所以「少掉的那部分」必须由浏览器自己的计数器解释，不能算进跳帧原因。
        if (v.dropFps >= 1) {
          paceText += ' ' + diagFill(tr('diagPaceDrop', '· 浏览器丢 {n} 帧/秒'),
            { n: v.dropFps.toFixed(1) });
        } else if (v.decodedFps > 0 && v.srcFps > 0 && (v.playbackRate || 1) > 1.05 &&
          v.decodedFps < v.srcFps * (v.playbackRate || 1) * 0.85) {
          // dropFps 为 0 但解码产出不足：解码器在倍速下自己跳帧（省 CPU），
          // 这里只报事实，不下「不足」的结论 —— 源可能是变帧率的。
          paceText += ' ' + diagFill(tr('diagPaceDecode', '· 解码 {n} 帧/秒'),
            { n: v.decodedFps.toFixed(1) });
        }
        // presented 只作对照：它可能包含同一帧的重复上屏，和回调数不必相等
        if (v.presentedFrames > 0 && Math.abs(v.presentedFrames - drawn) > 2) {
          paceText += ' ' + diagFill(tr('diagPacePresented', '· 呈现 {n}'), { n: v.presentedFrames });
        }
        // ★ 1.2.54：先看「还在不在掉队」，再看累计漏画多少。
        const drift = v.paceDrift || 0;
        const gap = Math.max(0, v.paceGap || 0);
        if (drift >= 0.5) {
          paceText += ' ' + diagFill(tr('diagPaceDrift', '· 掉队 {n} 帧/秒'),
            { n: drift.toFixed(1) });
        } else if (gap > 2) {
          paceText += ' ' + diagFill(tr('diagPaceGap', '· 漏画 {n} 帧（已跟上）'), { n: gap });
        }
      }
      // ★ 1.2.56：单帧提交耗时 ÷ 帧间隔 = 余量。这是唯一能回答「再快还行不行」的数：
      //   管线 48ms 只说明有 2 帧在途，单帧 9.8/22.2ms 才说明我们只用了 44%。
      if (!v.paused && v.renderMs > 0 && v.frameBudgetMs > 0) {
        paceText += ' ' + diagFill(tr('diagPaceRender', '· 单帧 {ms}/{budget}ms'),
          { ms: v.renderMs, budget: v.frameBudgetMs });
        if (v.renderMs >= v.frameBudgetMs * 0.9) {
          paceText += ' ' + tr('diagPaceRenderHot', '· 到顶');
        }
      }
      // 管线放在最后：它是媒体侧延迟，不是我们的开销，先看自己的数再看它
      if (!v.paused && v.procMs > 0) {
        paceText += ' ' + diagFill(tr('diagPaceProc', '· 管线 {ms}ms（媒体侧）'), { ms: v.procMs });
        // ★ 1.2.61：窗口峰值远高于均值 = 这段时间里发生过一次长等待（起播、
        //   卡顿、seek）。没有这个数，均值被单点拉高时看不出是哪一类。
        if (v.procMsMax >= 50 && v.procMsMax >= v.procMs * 8) {
          paceText += ' ' + diagFill(tr('diagPaceProcMax', '· 峰值 {ms}ms'), { ms: v.procMsMax });
        }
      }
    }
    add('diagPace', tr('diagPace', '帧时序'), paceText);

    // ④ 跳帧原因（1.2.55）：全零说明每个回调都画出来了，问题在别处。
    let skipText = '';
    if (v) {
      const sk = v.skips || {};
      const other = (sk.nodev || 0) + (sk.nosize || 0) + (sk.source || 0) + (sk.dead || 0);
      const parts = [];
      // ★ 面板口径：渲染抛异常原来一帧都不计数 —— 面板只剩「退避 N」，原因被吞掉。
      //   失败次数与退避分开报：失败是「抛了几次」，退避是「回调被挡了几次」。
      if (sk.fail) parts.push(diagFill(tr('diagSkipFail', '失败 {n}'), { n: sk.fail }));
      if (sk.notready) parts.push(diagFill(tr('diagSkipNotReady', '未就绪 {n}'), { n: sk.notready }));
      if (sk.backoff) parts.push(diagFill(tr('diagSkipBackoff', '退避 {n}'), { n: sk.backoff }));
      if (sk.error) parts.push(diagFill(tr('diagSkipError', '出错 {n}'), { n: sk.error }));
      if (other) parts.push(diagFill(tr('diagSkipOther', '其他 {n}'), { n: other }));
      skipText = parts.length ? parts.join(' · ') : tr('diagSkipNone', '无（每个回调都画了）');
      if (v.backoffInSec > 0) {
        skipText += ' ' + diagFill(tr('diagSkipBackoffCountdown', '· {sec}s 后恢复'), { sec: v.backoffInSec });
      }
    }
    add('diagSkip', tr('diagSkip', '跳帧原因'), skipText);

    // ③ 解码补齐
    //   v.padded 是 VideoFrame 的 coded vs visibleRect（B 站 MSE 源常报「否」）；
    //   extPadTop/Bottom 是 external 纹理实际被裁掉的行数（GPU 实测），才是画面上的真相。
    let paddedText = '';
    if (v) {
      if (v.extPadTop > 0) {
        paddedText = diagFill(tr('diagPaddedModel', '是 · 顶部裁 {n} 行（GPU 实测）'),
          { n: v.extPadTop });
      } else if (v.extPadBottom > 0) {
        paddedText = diagFill(tr('diagPaddedModelBottom', '是 · 底部裁 {n} 行（GPU 实测）'),
          { n: v.extPadBottom });
      } else if (v.padProbe === 'running') {
        // 测量还没回来时不能报「否」——那会被读成「已确认没有补齐」，
        // 而实际上此时一个像素都没裁。
        paddedText = tr('diagPaddedProbing', '测量中…');
      } else if (v.padProbe === 'failed') {
        paddedText = tr('diagPaddedProbeFail', '未测到 · 未裁（保留原样）');
      } else if (v.padded && v.padProbe === 'done') {
        // 只有探针真的跑完才敢说「实测无需裁」；idle / skip 并没有测量过。
        paddedText = diagFill(tr('diagPaddedNoCrop', '是 · {coded} → {visible} · 实测无需裁'),
          { coded: v.coded || '?', visible: v.visible || '?' });
      } else if (v.padded) {
        // ★ 面板口径：补齐是真的，但探针没跑 —— 快照路径下 _maybeProbePad() 在
        //   !useExternalTexture 时直接 return，状态停在 idle/skip。
        //   原来这里落到最后的「否」，等于把「有补齐、只是当前路径不裁」说成
        //   「没有补齐」，正好和「取帧路径 · padded」互相打脸。
        paddedText = diagFill(tr('diagPaddedNoCropPath', '是 · {coded} → {visible} · 当前路径不做裁切'),
          { coded: v.coded || '?', visible: v.visible || '?' });
      } else {
        paddedText = tr('diagPaddedNo', '否');
      }
    }
    add('diagPadded', tr('diagPadded', '解码补齐'), paddedText);

    // ④ 绿边检测
    //   1.2.40：这一行原来只说「未检出」，会被读成「查过、没问题」。实际上检测靠
    //   drawImage 采样 video 元素的可见区，而 B 站 AV1/HEVC 的绿条躺在 external
    //   纹理的 coded 填充行里（1088 vs 1080），**它根本看不见**。所以必须区分：
    //   路径不含 external → 不适用；含 external 且 0 行 → 未检出但仅限可见区。
    let greenText = '';
    if (v) {
      if (v.manualCrop > 0) {
        greenText = diagFill(tr('diagGreenManual', '手工裁切 {n}px'), { n: v.manualCrop });
      } else if (v.greenRows > 0) {
        // 检出后会自动切快照，path 此时不再是 external —— 不能因此说「不适用」。
        greenText = diagFill(tr('diagGreenFound', '检出 {n}px'), { n: v.greenRows });
      } else if (v.path !== 'external') {
        greenText = tr('diagGreenMoot', '不适用 · 当前路径无填充行');
      } else if (v.extPadTop > 0) {
        // 采样范围已收进 visibleRect，这条绿边不会再出现在画面上
        greenText = diagFill(tr('diagGreenTrimmed', '已裁顶部 {n} 行 · 补齐'), { n: v.extPadTop });
      } else if (v.greenRows === null) {
        greenText = tr('diagGreenPending', '未检测');
      } else {
        greenText = tr('diagGreenVisibleOnly', '未检出 · 仅可见区');
      }
    }
    add('diagGreen', tr('diagGreen', '绿边检测'), greenText);

    // ④b 分层合成：层数滑块到底有没有生效。
    //   1.3.6 起 3/4 层走全分辨率双边环，不再有「金字塔不可用 → 压回 2 层」的降级，
    //   生效层数恒等于配置层数；仍分开展示，方便确认旧内容脚本上报的值。
    let layersText = '';
    if (v) {
      // 内容脚本可能是旧版（还没上报 layers），退回本地设置，至少不显示「1 层」
      const localLayers = typeof settings !== 'undefined' && settings.dualLayer
        ? settings.dualLayer.layers : 0;
      const want = v.layers || localLayers || 1;
      const got = v.layersActive || want;
      // ★ 面板口径：HDR 源接管时着色器在解码后直接 return，分层整段不执行 ——
      //   这一行必须与「生效环节」同一口径，否则用户会去调一个没作用的滑块。
      const layerSkipped = hdrActive && got > 1;
      if (layerSkipped) {
        layersText = diagFill(tr('diagLayersSkipped', '{n} 层 · 未执行（HDR 源接管）'), { n: got });
      } else if (got > 2) {
        layersText = diagFill(tr('diagLayersNarrow', '{n} 层 · 窄带细节（全分辨率）'), { n: got });
      } else if (want === 2) {
        layersText = tr('diagLayersBase', '2 层 · base/detail');
      } else {
        layersText = tr('diagLayersOff', '1 层（关闭）');
      }
    }
    add('diagLayers', tr('diagLayers', '分层合成'), layersText);

    // ⑤ HDR 路径
    let hdrText = '';
    if (v) {
      hdrText = diagFill(tr('diagHdrValue', '{mode} · {canvas}'),
        { mode: v.hdrMode || 0, canvas: v.canvas || '—' });
    }
    add('diagHdr', tr('diagHdr', 'HDR 路径'), hdrText);

    // ⑤b 映射曲线（1.3.17 / M7）：显示实际收敛后的参数，而不是用户设定的目标值。
    // 8bit 画布会把白点钳到 1.25，用户常误以为「调了没生效」。
    // 画布类型优先用内容脚本上报的 v.canvas，比 popup 端猜测更准。
    let curveText = '';
    const cur = (typeof settings !== 'undefined' && settings) ? settings : null;
    if (cur && cur.mappingMode !== 'bt2446a') {
      curveText = tr('diagCurvePower', '幂函数（无 LUT 曲线）');
    } else if (cur && typeof HdrToneMath !== 'undefined' && HdrToneMath) {
      const hdrCanvas = v ? /rgba16float/i.test(v.canvas || '') : false;
      const tgt = HdrToneMath.resolveTargets(cur.bt2446a || {}, hdrCanvas);
      curveText = diagFill(tr('diagCurveValue', '白 {white} · 中 {mid} · lift {lift}'), {
        white: tgt.white.toFixed(2),
        mid: tgt.mid.toFixed(2),
        lift: tgt.lift.toFixed(2),
      });
    }
    add('diagCurve', tr('diagCurve', '映射曲线'), curveText);

    // ⑥ 页面计数（1.2.38 已采集，但一直没展示）
    let countsText = '';
    if (diag && diag.counts) {
      const c = diag.counts;
      countsText = diagFill(
        tr('diagCountsValue', '视频 {videos} · HDR {hdr} · 跨域 {cross} · DRM {drm} · 解码失败 {fail}'),
        { videos: c.videos || 0, hdr: c.hdr || 0, cross: c.crossOrigin || 0,
          drm: c.drm || 0, fail: c.codecFailed || 0 });
    }
    add('diagCounts', tr('diagCounts', '页面计数'), countsText);

    // ⑦ 管线错误：非空才占位。
    //   ★ 面板口径：渲染循环里的异常（catch 里救回来的那种）原来只 warn 到控制台，
    //   面板一律显示空。现在把它抬到这里 —— 首帧反复失败时这是唯一的线索。
    add('diagError', tr('diagPipeline', '管线错误'),
      (diag && (diag.pipelineError || diag.renderError)) || '', { hideIfEmpty: true, rowId: 'diagErrorRow' });

    // ⑧ 自动调参（§4.6）：账本来自内容脚本侧 settings.autoTune（随 GET_STATUS
    //   的 diag 回来）。静默的参数改动不可接受 —— 这一行让每次自动写入可见：
    //   写了什么、从什么改成什么。关闭态也要显示，否则用户不知道它存在。
    //   lastAutoTuneApplied 供「撤销」按钮使用（previous 写回 + applied 移除）。
    const at = diag && diag.autoTune;
    let autoText = '';
    if (at) {
      if (at.enabled === false) {
        autoText = tr('diagAutoTuneOff', '已关闭');
      } else if (!at.applied || Object.keys(at.applied).length === 0) {
        autoText = tr('diagAutoTuneIdle', '开启 · 暂无写入记录');
      } else {
        const parts = Object.keys(at.applied).map((field) => {
          // D1 v2：denoise.strength 带噪声读数时用人话格式（「源噪声 4.2 → 去噪 0.6」），
          // 没读数（旧脚本/探针未跑）退回通用 field: from→to 格式
          if (field === 'denoise.strength' && at.noise
            && typeof at.noise.score === 'number' && isFinite(at.noise.score)) {
            const to = at.applied[field];
            // 1.5.0：p90 有读数时一起显示 —— median 与 p90 的差距是「整帧均匀
            //   噪声」与「字幕/台标局部污染」的唯一区分手段，渲染器算好、controller
            //   整体转发到这里，没有理由再藏起来。无 p90（旧脚本/读数未带）回退
            //   旧模板，{p90} 不会被 tf 插值成字面量。
            const hasP90 = typeof at.noise.p90 === 'number' && isFinite(at.noise.p90);
            const vars = { score: at.noise.score, strength: Number(to).toFixed(2) };
            if (hasP90) vars.p90 = at.noise.p90;
            return typeof tf === 'function'
              ? tf(hasP90 ? 'denoiseAutoAppliedP90' : 'denoiseAutoApplied',
                  hasP90 ? '源噪声 {score}（p90 {p90}）→ 去噪 {strength}'
                         : '源噪声 {score} → 去噪 {strength}',
                  vars)
              : (hasP90
                ? '源噪声 ' + at.noise.score + '（p90 ' + at.noise.p90 + '）→ 去噪 ' + Number(to).toFixed(2)
                : '源噪声 ' + at.noise.score + ' → 去噪 ' + Number(to).toFixed(2));
          }
          const from = at.previous[field];
          const to = at.applied[field];
          return field + ': ' + (from === undefined ? '缺失' : from) + '→' + to;
        });
        autoText = parts.join(' · ');
      }
    }
    lastAutoTuneApplied = at && at.applied && Object.keys(at.applied).length ? at : null;
    add('diagAutoTune', tr('diagAutoTune', '最近写入'), autoText, { hideIfEmpty: false });

    // ⑧b RIFE 帧插值状态：mode=off/blend 时简短显示，rife 生效时给 GPU 耗时，
    //   降级时显示原因 —— 用户据此确认「RIFE 到底有没有真跑起来」。
    const rf = v && v.rife;
    let rifeText = '';
    if (rf) {
      if (rf.mode === 'off') {
        rifeText = tr('diagRifeOff', '关闭');
      } else if (rf.mode === 'blend') {
        rifeText = tr('diagRifeBlend', '帧混合');
      } else if (rf.status === 'degraded') {
        rifeText = diagFill(tr('diagRifeDegraded', '已降级：{reason}'),
          { reason: rf.reason || '未知' });
      } else if (rf.status === 'active') {
        rifeText = diagFill(tr('diagRifeActive', '生效 · GPU {ms}ms（峰值 {max}ms）'),
          { ms: rf.gpuMs, max: rf.gpuMsMax });
      } else {
        rifeText = tr('diagRifeWarming', '启动中…');
      }
      // ★ 2.1：帧率上限生效（源帧率 ≥ 上限，跳过插帧）与降采样标注
      if (rf.capped) {
        rifeText = diagFill(tr('diagRifeCapped', '跳过：源 {fps}fps ≥ 上限'), { fps: rf.capped });
      }
      // ★ 2.2.14（C3）：诊断补全 —— 倍率/输出/呈现、占空比、输入路径与耗时、
      //   submit/对、tier/半速、调优命中（rife 模式各状态共用）
      if (rifeText && rf.mode === 'rife') {
        if (rf.effMul && rf.outFps) {
          rifeText += ' · ' + diagFill(tr('diagRifeOut', '{mul}× → {fps}fps'),
            { mul: rf.effMul, fps: rf.outFps });
        }
        if (rf.presentFps) {
          rifeText += ' · ' + diagFill(tr('diagRifePresentFps', '呈现 {fps}fps'),
            { fps: rf.presentFps });
        }
        if (rf.duty !== null && rf.duty !== undefined) {
          rifeText += ' · ' + diagFill(tr('diagRifeDuty', '占空 {pct}%'), { pct: rf.duty });
        }
        if (rf.input) {
          const ims = (typeof rf.inputMs === 'number') ? ' ' + rf.inputMs + 'ms' : '';
          rifeText += ' · ' + diagFill(tr('diagRifeInput', '输入 {path}{ms}'),
            { path: rf.input, ms: ims });
        }
        const sb = rf.submits;
        if (sb && sb.perPair !== null && sb.perPair !== undefined) {
          rifeText += ' · ' + diagFill(tr('diagRifeSubmits', '提交 {n}/对'), { n: sb.perPair });
        }
        if (rf.tier > 0 || rf.halfRate) {
          rifeText += ' · ' + diagFill(tr('diagRifeTier', 'tier {n}'), { n: rf.tier || 0 })
            + (rf.halfRate ? ' ' + tr('diagRifeHalf', '半速') : '');
        }
        const ts = rf.tune && rf.tune.status;
        if (ts === 'cache') rifeText += ' · ' + tr('diagRifeTuneCache', '调优 缓存');
        else if (ts === 'fresh') rifeText += ' · ' + tr('diagRifeTuneFresh', '调优 首次');
        else if (ts === 'disabled') rifeText += ' · ' + tr('diagRifeTuneDisabled', '调优 禁用');
        else if (ts === 'timeout') rifeText += ' · ' + tr('diagRifeTuneTimeout', '调优 超时');
        else if (ts === 'fail') rifeText += ' · ' + tr('diagRifeTuneFail', '调优 失败');
        else if (ts === 'invalid') rifeText += ' · ' + tr('diagRifeTuneInvalid', '调优 无效');
      }
      if (rf.downscale && rifeText) rifeText += ' · ' + rf.downscale;
    }
    add('diagRife', tr('diagRife', '帧插值'), rifeText, { hideIfEmpty: false });

    // ⑨ 最近保存：本地状态，不依赖内容脚本
    add('diagSave', tr('diagSave', '最近保存'),
      lastSave.text || tr('diagSaveNone', '本次未保存'));

    return rows;
  }

  function renderDiagnostics() {
    if (!el.diagPath) return;
    const unknown = typeof t === 'function' ? t('diagUnknown', '—') : '—';
    for (const row of buildDiagRows()) {
      const node = el[row.id];
      if (node) node.textContent = row.value || unknown;
      if (row.rowId && el[row.rowId]) {
        el[row.rowId].classList.toggle('hidden', !row.value);
      }
    }
    // 撤销按钮只在「有写入记录」时出现（记录来自内容脚本账本，
    // buildDiagRows 已暂存到 lastAutoTuneApplied）
    if (el.diagAutoTuneUndo) {
      el.diagAutoTuneUndo.classList.toggle('hidden', !lastAutoTuneApplied);
    }
  }

  // 一键复制：把当前这 8 行原样导出成纯文本，用户直接粘贴即可，
  // 不需要再截图（截图会丢字、也没法复制字段值）。
  async function copyDiagnostics() {
    const rows = buildDiagRows().filter((r) => r.value);
    const head = typeof tf === 'function'
      ? tf('diagCopyHead', 'HDR Vision {v} 诊断', { v: EXT_VERSION || '?' })
      : 'HDR Vision diagnostics';
    const text = [head].concat(rows.map((r) => r.label + ': ' + r.value)).join('\n');

    let ok = false;
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        ok = document.execCommand('copy');
        ta.remove();
      } catch {
        ok = false;
      }
    }
    if (!el.diagCopy) return;
    el.diagCopy.textContent = ok
      ? (typeof t === 'function' ? t('diagCopied', '已复制到剪贴板') : 'Copied')
      : (typeof t === 'function' ? t('diagCopyFailed', '复制失败，请截图') : 'Copy failed');
    setTimeout(() => {
      if (el.diagCopy) {
        el.diagCopy.textContent = typeof t === 'function' ? t('diagCopy', '复制诊断') : 'Copy';
      }
    }, 1500);
  }

  function setDiagSave(state, text) {
    lastSave = { state, text };
    renderDiagnostics();
  }

  async function fetchStatus() {
    let timer = null;
    // M3：请求代次。init 与轮询循环可能重叠发起 fetchStatus，晚到的旧响应
    // 会覆盖新状态（超时分支已有 timedOut 守卫，一般乱序没有）。代次旧于
    // 当前值的响应/超时一律丢弃 —— 更新的请求自己会画。
    const seq = (fetchStatus._seq = (fetchStatus._seq || 0) + 1);
    // 沙箱判空在入口做一次：这些函数在测试沙箱里可能不存在，直接引用会在
    // 异步回调里抛 ReferenceError。回调里不再各自重复 typeof 检查。
    const drawDiag = typeof renderDiagnostics === 'function' ? renderDiagnostics : null;
    const diagReadouts = typeof settings !== 'undefined' && settings && {
      dual: typeof updateDualState === 'function' ? updateDualState : null,
      sdr: typeof updateSdrReadout === 'function' ? updateSdrReadout : null,
      white: typeof updateActualWhitePoint === 'function' ? updateActualWhitePoint : null,
    };
    try {
      // 查询标签页 + 发消息整体纳入超时：页面主线程卡死时两处都可能不回。
      const request = (async () => {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        lastTabInfo = tab ? { url: tab.url || '', title: tab.title || '' } : null;
        if (!tab?.id) {
          lastConn = { state: 'unsupported', version: '' };
          return 'unavailable';
        }
        const response = await chrome.tabs.sendMessage(tab.id, { type: MESSAGE_TYPES.GET_STATUS });
        lastDiag = response?.diag || null;
        // 内容脚本回报的版本：缺失说明是 1.2.38 之前注入的旧脚本
        lastConn = { state: 'ok', version: response?.v || '' };
        return response?.status || 'inactive';
      })();
      // 超时判定后请求仍可能晚到：晚到时补一次重绘，避免诊断块停在「未响应」；
      // 晚失败则吞掉，否则 Promise.race 已结束的 rejection 会变成 unhandled。
      let timedOut = false;
      request.then(
        (status) => {
          // 代次守卫放最前：晚到的旧响应连诊断都不该重绘，否则刚画好的
          // 新内容会被旧 lastDiag 覆盖回去。
          if (seq < fetchStatus._seq) return;
          // 超时后主状态已被改成 no_receiver；晚到的成功响应要把它纠正回来。
          if (timedOut) updateStatus(status);
          if (drawDiag) drawDiag();
          // 诊断到了才知道实际走哪条路径（SDR 源 + auto 不该禁用分层）。
          // 首次打开时 lastDiag 为 null，控件先按设置判；这里补一次重判，
          // 否则会一直灰到下次整页重绘 —— 看起来像「改了没生效」。
          // M-诊断迟到：SDR 滑块可用性、高光上限提示、白点落点同样依赖
          // lastDiag（实测 hdrMode）。首次打开时它们按保守口径渲染，这里
          // 不刷新就会一直停在「接管 HDR 源」的错误说明上。
          if (diagReadouts && diagReadouts.dual) {
            diagReadouts.dual();
            diagReadouts.sdr?.();
            diagReadouts.white?.();
          }
        },
        () => {},
      );
      const status = await Promise.race([
        request,
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(STATUS_SENTINEL_TIMEOUT), STATUS_TIMEOUT_MS);
        }),
      ]);
      if (status === STATUS_SENTINEL_TIMEOUT) {
        // 代次守卫：已有更新的请求在飞时，旧请求的超时不作数 —— 否则会把
        // 新请求正在等待的页面硬改成 no_receiver。
        if (seq < fetchStatus._seq) return 'superseded';
        // 1.2.39：超时也要重绘诊断，否则整块停在「—」，看不出是没回包
        timedOut = true;
        lastDiag = null;
        lastConn = { state: 'timeout', version: '' };
        updateStatus('no_receiver');
        if (drawDiag) drawDiag();
        return 'no_receiver';
      }
      updateStatus(status);
      if (drawDiag) drawDiag();
      // M-诊断迟到：主路径同样要刷新依赖 lastDiag 的读数（首次 render 时
      // lastDiag 还是 null，读数按保守口径画过一遍了）。
      if (diagReadouts) {
        diagReadouts.sdr?.();
        diagReadouts.white?.();
      }
      return status;
    } catch {
      // 收不到回应：多数是扩展刚重载，页面里的内容脚本已成孤儿（context invalidated）
      lastDiag = null;
      lastConn = { state: 'no_receiver', version: '' };
      updateStatus('no_receiver');
      if (drawDiag) drawDiag();
      return 'no_receiver';
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function updateStatus(status) {
    el.statusIndicator.classList.remove('active', 'error', 'warning', 'info');
    switch (status) {
      case 'active':
        el.statusIndicator.classList.add('active');
        el.statusText.textContent = t('hdrActive', 'HDR 已激活');
        break;
      case 'source_hdr':
        el.statusIndicator.classList.add('info');
        el.statusText.textContent = t('sourceHdr', 'HDR 源已跳过（原样播放）');
        break;
      case 'no_webgpu':
        el.statusIndicator.classList.add('error');
        el.statusText.textContent = t('webgpuNotSupported', '此浏览器不支持 WebGPU');
        break;
      case 'fallback_2d':
        // 阶段 3：Firefox / Safari 降级明示
        el.statusIndicator.classList.add('warning');
        el.statusText.textContent = t('fallback2d', 'SDR 模式（此浏览器不支持 WebGPU，已降级为 2D canvas）');
        break;
      case 'shader_error':
        // P1-6：WGSL 编译 / pipeline 校验失败，页面里已有控制台详细行号
        el.statusIndicator.classList.add('error');
        el.statusText.textContent = t('shaderInitFailed', '着色器/管线初始化失败（详见扩展控制台）');
        break;
      case 'no_video':
        el.statusIndicator.classList.add('warning');
        el.statusText.textContent = t('noVideoFound', '此页面未找到视频');
        break;
      case 'cross_origin':
        el.statusIndicator.classList.add('info');
        el.statusText.textContent = t('crossOriginBlocked', '此站点禁止读帧（跨域），不做增强');
        break;
      case 'drm_protected':
        // P1-5：EME 受保护媒体读帧只能拿到黑帧，接管会整块黑屏
        el.statusIndicator.classList.add('info');
        el.statusText.textContent = t('drmProtected', '受保护内容（DRM），已跳过增强');
        break;
      case 'codec_failed':
        el.statusIndicator.classList.add('warning');
        el.statusText.textContent = t('codecRenderFailed', '此编码渲染失败（已回退原画）');
        break;
      case 'unavailable':
        el.statusIndicator.classList.add('warning');
        el.statusText.textContent = t('pageUnavailable', '此页面不可用');
        break;
      case 'no_receiver':
        // 扩展重载后，页面中的旧内容脚本已失效（收不到消息），必须刷新页面
        el.statusIndicator.classList.add('warning');
        el.statusText.textContent = t('staleContentScript', '请刷新页面后重试（扩展已更新，页面脚本仍是旧版）');
        break;
      default:
        el.statusText.textContent = t('hdrInactive', 'HDR 未激活');
    }
  }

  async function init() {
    applyRanges();
    applyI18n();
    // 1.3.12：顺序是「先绑监听器，再拉数据」。
    // 旧顺序 await loadSettings() 在前，只要 storage / service worker 这一环
    // 不 settle（超时、SW 休眠、消息丢），setupListeners 就永远不执行，
    // 整页控件一起变死 —— 用户看到的就是「拖分层合成完全没反应」。
    // 现在监听器无条件先绑上；数据失败只影响显示值，且 settingsLoadFailed
    // 初值为 true，加载完成前任何写盘都会被拦住。
    setupListeners();

    // 1.3.12：读取设置期间锁住交互。没有这层保护，用户在加载完成前拖的值
    // 会被随后的 render() 用磁盘值覆盖 —— 表现就是「拖了一下又自己弹回去」。
    // 加载通常只有几十毫秒，最长 1.5s（超时），不会让界面变卡。
    document.body.classList.add('booting');

    // 1.3.10：设置是全局的，与当前标签页是否支持增强无关。
    // 旧逻辑在 chrome:// / edge:// 页提前 return，既不 loadSettings 也不
    // setupListeners —— 所有控件都是死的，面板还停在 DEFAULT_SETTINGS（2 层），
    // 用户看到的就是「分层合成没反应」和「重开又回到 2 层」。
    try {
      await loadSettings();
    } catch (e) {
      // loadSettings 自身已兜底，这里是最后一道：绝不让异常冒到 init 外面
      console.error('[HDR Vision] loadSettings 未预期失败:', e);
    } finally {
      // 无论成功、失败还是超时，都必须解锁，否则界面会永久不可点
      document.body.classList.remove('booting');
    }

    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab?.url || tab.url.startsWith('chrome://') || tab.url.startsWith('edge://')) {
        lastConn = { state: 'unsupported', version: '' };
        updateStatus('unavailable');
        if (typeof renderDiagnostics === 'function') renderDiagnostics();
        return;
      }
      await fetchStatus();
    } catch (e) {
      console.error('[HDR Vision] 读取页面状态失败:', e);
      lastConn = { state: 'no_receiver', version: '' };
      updateStatus('unavailable');
      if (typeof renderDiagnostics === 'function') renderDiagnostics();
    }
  }

  // ★ 模块脚本可能晚于 DOMContentLoaded 执行，此时不要再等一次事件
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
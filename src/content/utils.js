/*! 卅月 HDR (HDR Vision) · Copyright (c) 2026 卅月 · Source licensed under MIT (see LICENSE) · Name and logo reserved · https://skiqing.github.io/sanyue-hdr/ */
'use strict';
// HDR Vision — utils.js（从 content-script.js 拆出，Phase 3 / P3-4）

// 1.3.16 / P5：computeUniformData 每帧读 dualLayer，旧配置缺这个字段时
// 原先写 `|| {}` 会每帧分配两个空对象。共用一份冻结常量，语义不变。
const EMPTY_DUAL_LAYER = Object.freeze({});

// Windows 上 Chrome 会忽略 requestAdapter 的 powerPreference，并向控制台输出
// "The powerPreference option is currently ignored…"（crbug.com/369219127）。
// 只在真正生效的平台传这个提示，避免每个视频页都往扩展错误面板刷一条 warning。
const ADAPTER_OPTIONS = (() => {
  try {
    const platform = navigator.userAgentData?.platform || navigator.platform || '';
    if (/^win/i.test(platform)) return undefined;
    return { powerPreference: 'high-performance' };
  } catch {
    return undefined;
  }
})();

// 阶段 3：Firefox / Safari 兜底检测。
// Chrome ≥ 113 / Edge 走 WebGPU 主路径；Firefox / Safari 无 WebGPU 时
// 降级为 2D canvas + CSS filter（SDR 曲线），弹窗明示「SDR 模式」。
function detectBrowserFallback() {
  const ua = navigator.userAgent;
  // Firefox： UA 含 "Firefox" 或 "Gecko"（排除 SeaMonkey 等古董）
  if (/Firefox\/|Gecko\/|rv:/i.test(ua) && !/Seamonkey/i.test(ua)) {
    return { browser: 'firefox', fallback: true };
  }
  // Safari：UA 含 "Safari" 但非 Chrome（Chrome 的 UA 也含 Safari）
  if (/Safari/i.test(ua) && !/Chrome/i.test(ua) && !/Chromium/i.test(ua)) {
    return { browser: 'safari', fallback: true };
  }
  return { browser: 'chrome', fallback: false };
}

function isSameOriginUrl(url) {
  try {
    const parsed = new URL(url, location.href);
    if (parsed.protocol === 'data:' || parsed.protocol === 'blob:') return true;
    return parsed.origin === location.origin;
  } catch {
    return false;
  }
}

// ============ 源探测（HDR 判定 / 传输函数 / 色域）============  // 结果缓存到 video 元素上：new VideoFrame() 在 10bit 硬件解码帧上是真实拷贝，
// 每帧调用会明显掉帧，所以只在元数据变化时重新探测。
const HDR_TRANSFER = { pq: 1, smpte2084: 1, hlg: 2, 'arib-std-b67': 2 };

function probeSource(video) {
  const empty = {
    ok: false, transfer: 0, isHDR: false, bt2020: false,
    format: '', primaries: '', transferName: '', fullRange: false, error: null,
    codedWidth: 0, codedHeight: 0, visibleWidth: 0, visibleHeight: 0, visibleTop: 0, padded: false,
  };
  if (!video) return empty;
  if (!video.videoWidth || !video.videoHeight || video.readyState < 2) return empty;

  const srcKey = `${video.currentSrc || video.src || ''}|${video.videoWidth}x${video.videoHeight}`;
  const cached = video.__hdrVisionProbe;
  if (cached && cached.srcKey === srcKey) return cached;

  const info = { ...empty, srcKey };
  try {
    const frame = new VideoFrame(video);
    const cs = frame.colorSpace;
    info.format = frame.format || '';
    // ★ AV1/HEVC 的解码帧常常补齐到 16 的倍数（1080 → 1088），visibleRect 才是真正画面。
    //   external 纹理在这类帧上会把补齐的填充条也读进来（表现为顶部一条绿边）。
    try {
      const vr = frame.visibleRect;
      info.codedWidth = frame.codedWidth || 0;
      info.codedHeight = frame.codedHeight || 0;
      info.visibleWidth = vr ? Math.round(vr.width) : info.codedWidth;
      info.visibleHeight = vr ? Math.round(vr.height) : info.codedHeight;
      info.visibleTop = vr ? Math.round(vr.top || 0) : 0;
      info.padded = !!(info.codedWidth && info.codedHeight &&
        (info.codedHeight > info.visibleHeight || info.codedWidth > info.visibleWidth));
    } catch (e) {
      info.padded = false;
    }
    if (cs) {
      info.primaries = cs.primaries || '';
      info.transferName = cs.transfer || '';
      info.fullRange = cs.fullRange === true;
      const key = String(cs.transfer || '').toLowerCase();
      info.transfer = HDR_TRANSFER[key] || 0;
      info.bt2020 = /2020/.test(String(cs.primaries || ''));
    }
    frame.close();
    info.ok = true;
    info.isHDR = info.transfer > 0;
  } catch (e) {
    info.error = String(e && e.message ? e.message : e);
  }
  // H1：探测失败不缓存。失败结果（ok:false）被 srcKey 锁住后，瞬时故障
  // （解码器抖动、readyState 边界）会让该源被永久按 SDR 处理，直到换源才恢复。
  // 成功才写缓存，失败留到下次探测重试。
  if (info.ok) video.__hdrVisionProbe = info;
  return info;
}

// 设置 + 探测结果 → 实际传输函数（0 = 不走 HDR 专线）
function resolveHDRMode(settings, probe) {
  const mode = settings?.hdrSourceMode || 'auto';
  if (mode === 'off') return 0;
  if (mode === 'sdr') return 0;   // 强制按 SDR 处理：不信任色彩标记，但仍渲染
  if (mode === 'pq') return 1;
  if (mode === 'hlg') return 2;
  return probe?.transfer || 0;
}

// 实际送进 shader 的帧插值模式（0=off, 1=blend, 2=rife）。
// HDR 源不生成 RIFE（mid 为 SDR 域，按 PQ/HLG 解码会错色/闪烁），用户选 RIFE 时
// 主管线有效回退到 blend(1)。旧实现只停了生成，uniform 仍是 2，不满足 shader
// (0.5, 1.5) 混合条件，画面静默退成原帧率直通。
function resolveFrameInterpolationMode(settings, hdrMode) {
  const fi = (settings && typeof settings.frameInterpolation === 'number') ? settings.frameInterpolation : 0;
  return (hdrMode > 0 && fi === 2) ? 1 : fi;
}

// 色调求解由 src/shared/tone-math.js 提供（与弹窗共用同一份实现）
// 每帧都会调用，缓存「同一 bt 对象 + 目标值 + 画布能力」的结果，避免重复的字符串指纹与查表
const toneCache = { bt: null, w: NaN, m: NaN, hdr: null, result: null };
function resolveToneTargets(bt, hdrCanvas) {
  const w = bt && bt.targetWhite;
  const m = bt && bt.targetMid;
  if (toneCache.result && toneCache.bt === bt && toneCache.w === w &&
      toneCache.m === m && toneCache.hdr === hdrCanvas) {
    return toneCache.result;
  }
  const result = typeof HdrToneMath !== 'undefined'
    ? HdrToneMath.resolveTargets(bt, hdrCanvas)
    : { white: 1.2, mid: 0.5, lift: 0.78 };  // 共享文件未加载时的兜底
  toneCache.bt = bt;
  toneCache.w = w;
  toneCache.m = m;
  toneCache.hdr = hdrCanvas;
  toneCache.result = result;
  return result;
}

// ============ 自动调参：片源探测信号采集（§5 第一步） ============
// 设计见工作区《HDR Vision 自动调参设计》。本文件只负责「采什么」，
// 「怎么判」在 settings-schema.js 的 classifySource（三端共用单一来源）。
//
// 采集时机由渲染器控制：换源后稳定播放 AUTO_TUNE_STABLE_MS 才采一次，
// 同一 srcKey 只发一次消息（见 renderers._syncAutoTuneEvidence）。

// 换源后需稳定播放多久才采集：10s。覆盖 seek / readyState 边界 / 起播缓冲，
// 又不至于让用户等太久。
const AUTO_TUNE_STABLE_MS = 10_000;

// ★ 1.3.35（D1 v2）：噪声探针间隔。探针本身只要一次 32×32 渲染 + 8KB readback
// （毫秒级），但太密没意义 —— 噪声分随场景内容缓变，5s 足够跟上换场。
const NOISE_PROBE_INTERVAL_MS = 5_000;

// ★ 1.3.35（D1 v2）：探针 tile 尺寸。三处消费者必须一致：shaders.js 的
// `vec2<f32>(32.0, 32.0)`（WGSL 里没法插值，由测试守着）、这里的回读尺寸、
// shared-resources 的探针纹理。改一处不改另一处 = 回读错行、读数全废。
const NOISE_PROBE_TILE = 32;

// 码率证据（Resource Timing）：仅同源直链有效。
//   - blob:/data:（MSE 常见载体）没有资源条目 → null
//   - 跨源无 TAO → transferSize 为 0 → null
//   - MSE 的 SourceBuffer 属于页面 JS 上下文，content script 根本看不见
// 拿不到就是「未知」，绝不冒充高码率（正向证据原则）。
function readBitrateEvidence(video) {
  try {
    const raw = video.currentSrc || video.src || '';
    if (!raw || raw.startsWith('blob:') || raw.startsWith('data:')) return null;
    const abs = new URL(raw, location.href);
    if (abs.origin !== location.origin) return null;
    const entries = performance.getEntriesByName(abs.href);
    const entry = entries && entries[entries.length - 1];
    if (!entry || typeof entry.transferSize !== 'number' || !(entry.transferSize > 0)) {
      return null;
    }
    // 平均码率 = 传输字节 ÷ 加载至今时长（entry.startTime 到现在）。
    // 直播/长视频会摊低瞬时码率，但低码率源的差距是数量级的，方向不会错。
    const elapsedSec = Math.max((performance.now() - entry.startTime) / 1000, 1);
    const kbps = (entry.transferSize * 8) / elapsedSec / 1000;
    const tier = HDRSettings.resolutionTier(video.videoWidth, video.videoHeight);
    const line = HDRSettings.BITRATE_LOW_LINE[tier] || 15000;
    return { kbps, tier, lineKbps: line, low: kbps < line };
  } catch {
    return null;
  }
}

// 组装证据包（纯采集：只读 video / probe / settings，不改任何状态）。
// peakMissing 由 settings 侧判：缺失 / NaN / 越界都算「物理事实缺失」——
// 越界值（如 999999）不能静默夹紧后冒充已填，那等于替用户猜了一个数。
function collectAutoTuneEvidence(video, probe, settings) {
  const range = HDRSettings.RANGES.hdrPeakNits;
  const rawPeak = settings?.hdrPeakNits;
  const peakMissing = !(typeof rawPeak === 'number' && isFinite(rawPeak)
    && rawPeak >= range.min && rawPeak <= range.max);
  const w = probe?.visibleWidth || video.videoWidth || 0;
  const h = probe?.visibleHeight || video.videoHeight || 0;
  return {
    srcKey: videoSrcKey(video),
    resolutionTier: HDRSettings.resolutionTier(w, h),
    transfer: probe?.transfer || 0,
    hdrDisplay: typeof HDR_DISPLAY_AVAILABLE !== 'undefined'
      ? HDR_DISPLAY_AVAILABLE : false,
    bitrate: readBitrateEvidence(video),
    peakMissing,
    stableForSec: AUTO_TUNE_STABLE_MS / 1000,
  };
}

// 只有「不处理（原画直通）」才跳过 HDR 源
function shouldSkipHDRSource(settings) {
  return (settings?.hdrSourceMode || 'auto') === 'off';
}

// ★ 片源标识（自动调参的幂等键 / 迟滞状态键）。三端口径统一：
//   currentSrc 优先、src 兜底、截断 96 字符（chrome.storage 与消息载荷都有限额，
//   长 CDN 查询串不能把键撑爆）。调用点散在 renderers（v1 证据 / 噪声探针 /
//   换源检测）与本文件 collectAutoTuneEvidence —— 收敛到一处，避免某天只改了两处。
function videoSrcKey(video) {
  return (video?.currentSrc || video?.src || '').slice(0, 96);
}

// ★ 视频是否处于「可采集」的播放状态：未暂停 / 未 seek / 未结束 / 已出帧 / 已起播。
//   v1 证据采集与 D1 v2 噪声探针共用同一判据（两处独立演化必然漂移 ——
//   一边加了 video.ended 判定、另一边没加，暂停行为就分叉了）。
function isVideoPlaying(video) {
  return !!(video && !video.paused && !video.seeking && !video.ended
    && video.readyState >= 2 && video.currentTime > 0);
}

// ★ 跨域污染检测：某些站点（如斗鱼）用无 CORS 头的直链播放，
//   <video> 会被标记为 tainted，WebGPU 完全读不到像素（importExternalTexture /
//   copyExternalImageToTexture 全部拒绝）。这种情况只能识别并安静跳过。
function isVideoPixelReadable(video) {
  if (!video || !video.videoWidth || video.readyState < 2) return true; // 还没法判断，先放行
  // L2：键用完整 src，不截断 —— 两个不同 CDN 地址前 96 字符相同时
  // （长查询串很常见）会共用彼此的污染结论，错误跳过或错误接管。
  const srcKey = video.currentSrc || video.src || '';
  if (typeof video.__hdrVisionReadable === 'boolean' && video.__hdrVisionReadableSrc === srcKey) {
    return video.__hdrVisionReadable;
  }
  let readable = true;
  try {
    const c = document.createElement('canvas');
    c.width = 1;
    c.height = 1;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(video, 0, 0, 1, 1);
    ctx.getImageData(0, 0, 1, 1);   // 被污染时抛 SecurityError
  } catch (e) {
    readable = false;
  }
  video.__hdrVisionReadable = readable;
  video.__hdrVisionReadableSrc = srcKey;
  return readable;
}

function isTaintError(e) {
  const msg = String((e && (e.message || e)) || '');
  return /tainted|cross-origin|cross origin/i.test(msg);
}

// P1-5：EME 受保护媒体（Widevine / PlayReady）。Chrome 对这类媒体 drawImage
// 通常不抛 SecurityError，而是画成黑帧 —— isVideoPixelReadable 会误判为「可读」，
// 于是扩展接管后把黑帧盖在原视频上，表现为整块黑屏。
// mediaKeys 非空说明该元素已挂 DRM（Chrome 用 mediaKeys，旧 WebKit 用 webkitKeys）。
function isDRMProtected(video) {
  try {
    return !!(video && (video.mediaKeys || video.webkitKeys));
  } catch (e) {
    return false;
  }
}

// float16 解码（校准探测回读用）
function halfToFloat(h) {
  const s = (h & 0x8000) ? -1 : 1;
  const e = (h >> 10) & 0x1f;
  const m = h & 0x3ff;
  if (e === 0) return s * Math.pow(2, -14) * (m / 1024);
  if (e === 31) return m ? NaN : s * Infinity;
  return s * Math.pow(2, e - 15) * (1 + m / 1024);
}

// P2-8：第三方 overlay 选择器集中配置，避免散落在通用渲染器里。
const nijiConfig = {
  selectors: [
    '[data-nijilucid-overlay-canvas-host] canvas',
    '[data-nijilucid-overlay-slot^="nijilucid-"] canvas',
  ],
};

function findNijiLucidCanvas() {
  for (const selector of nijiConfig.selectors) {
    try {
      const canvas = document.querySelector(selector);
      if (canvas && canvas.width > 0 && canvas.height > 0) return canvas;
    } catch { /* 选择器非法时跳过 */ }
  }
  return null;
}

// P2-8：每 500ms 只做一次全文档查询，结果广播给所有订阅的视频渲染器。
// 旧实现是每个 renderer 在 _updateCanvasSize 里各自查，N 个视频就是 N 次查询。
const nijiSubscribers = new Set();
let nijiCanvas = null;
let nijiLastCheck = 0;
let nijiTimer = null;

function pollNijiLucid(force = false) {
  const now = performance.now();
  if (!force && now - nijiLastCheck < 500) return nijiCanvas;
  nijiLastCheck = now;
  const found = findNijiLucidCanvas();
  if (found !== nijiCanvas) {
    nijiCanvas = found;
    if (found) {
      console.info('[HDR Vision] 检测到第三方 overlay canvas，切换到 copy 路径');
    }
    for (const cb of nijiSubscribers) {
      try { cb(found); } catch (e) { console.warn('[HDR Vision] niji notify error:', e); }
    }
  }
  return nijiCanvas;
}

function startNijiPolling() {
  if (nijiTimer) return;
  pollNijiLucid(true);
  nijiTimer = setInterval(() => pollNijiLucid(), 500);
}

function stopNijiPolling() {
  if (nijiTimer) {
    clearInterval(nijiTimer);
    nijiTimer = null;
  }
}

// P2-6：容器 position 的引用计数，多个视频共享容器时不会提前还原
const containerPositionRefs = new WeakMap();
function acquireRelativeContainer(container) {
  if (!container || window.getComputedStyle(container).position !== 'static') return false;
  let ref = containerPositionRefs.get(container);
  if (!ref) {
    ref = { count: 0, original: container.style.position };
    containerPositionRefs.set(container, ref);
  }
  if (ref.count === 0) container.style.position = 'relative';
  ref.count++;
  return true;
}
function releaseRelativeContainer(container) {
  if (!container) return;
  const ref = containerPositionRefs.get(container);
  if (!ref) return;
  ref.count--;
  if (ref.count <= 0) {
    container.style.position = ref.original;
    containerPositionRefs.delete(container);
  }
}

// ★ 2.1：视频盒子稳定化 —— 元数据到达前占位 16:9，到达后锁真实比例。
//   根因：没写 width/height 属性、CSS 又没给固定高度的 <video>，元数据到达前
//   按默认 300×150 渲染（height:auto 时高度 = 宽 × 150/300），loadedmetadata
//   后按真实宽高比重排 → 下方内容整体下跳（CLS，表现为「页面向下跳动」）。
//   扩展在接管前把比例锁进内联 aspect-ratio：16:9 占位（网络视频绝对多数），
//   元数据到达后修正为真实比例；有 width/height 属性或站点已固定高度的元素
//   原生已稳定，一律跳过 —— 内联样式零侵入，release 时原样移除。
const aspectStabilized = new WeakMap();
function stabilizeVideoAspect(video, ratio) {
  if (!video || aspectStabilized.has(video)) return false;
  // 有 width/height 属性：浏览器原生按属性比例占位，无需干预
  if (video.hasAttribute('width') || video.hasAttribute('height')) return false;
  if (video.style.aspectRatio) return false;   // 站点已有内联比例
  let h = 'auto';
  try { h = getComputedStyle(video).height; } catch {}
  if (h !== 'auto') return false;              // 站点给了固定高度，aspect-ratio 不参与排版
  const value = String(ratio);
  video.style.aspectRatio = value;
  aspectStabilized.set(video, value);   // 记住写入值，release 时只清「还是我们写的」那份
  return true;
}
// 元数据到达：用真实比例覆盖占位（16:9 猜错也不留误差）
function correctVideoAspect(video) {
  if (!video || !aspectStabilized.has(video)) return false;
  if (!video.videoWidth || !video.videoHeight) return false;
  const value = (video.videoWidth / video.videoHeight).toFixed(6);
  video.style.aspectRatio = value;
  // ★ 2.2 修复：修正后的值也要记进 map —— 否则 release 时比对的是占位值，
  //   「还是我们写的」判定失败，销毁后内联 aspect-ratio 残留在页面上。
  aspectStabilized.set(video, value);
  return true;
}
// 渲染器销毁：移除我们写入的内联比例，页面回到原生行为。
//   站点若在我们之后又写过自己的比例（值已变），不删 —— 那是它的资产。
function releaseVideoAspect(video) {
  if (!video) return false;
  const value = aspectStabilized.get(video);
  if (!value) return false;
  if (video.style.aspectRatio === value) video.style.aspectRatio = '';
  aspectStabilized.delete(video);
  return true;
}

// P2-5：合成 uniform 时的兜底范围来自 settings-schema 的 RANGES（与 popup、
// normalizeSettings 同一张表）。这里的夹紧是最后一道防线 —— storage 可能被
// 旧版本迁移、导入快照或手工编辑写入越界值，而 Math.pow(2, 1e9) = Infinity
// 会直接把整屏刷白。
function clampUnit(name, value, fallback) {
  const n = Number(value);
  if (!isFinite(n)) return fallback;
  const range = (typeof HDRSettings !== 'undefined' && HDRSettings && HDRSettings.RANGES)
    ? HDRSettings.RANGES[name]
    : null;
  return range ? Math.min(Math.max(n, range.min), range.max) : fallback;
}

// ★ 输出长度由 UNIFORM_FIELDS 决定（见 shaders.js / UNIFORM_FLOATS），此处不写死数量
function computeUniformData(
  settings,
  canvasWidth,
  canvasHeight,
  texelW,
  texelH,
  frameSeed,
  uvParams,
  out,
  extra
) {
  const isBT = settings.mappingMode === 'bt2446a';
  const pc = settings.powerCurve;
  const bt = settings.bt2446a;
  const group = isBT ? bt : pc;

  const exposure = clampUnit('exposure', group.exposure ?? 0, 0);
  const saturation = clampUnit('saturation', group.saturation ?? 1.0, 1.0);
  const exposureMultiplier = Math.pow(2, exposure);
  const skipSaturation = Math.abs(saturation - 1.0) < 0.001 ? 1.0 : 0.0;

  const skipBoost = !isBT && (pc.maxBoost ?? 1.4) <= 1.001 ? 1.0 : 0.0;
  const skipShadow = !isBT && (pc.shadowCrush ?? 0) < 0.001 ? 1.0 : 0.0;
  const useBT2446aFlag = isBT ? 1.0 : 0.0;

  // ★ 目标驱动：输入「目标白点 / 目标中调」，曲线参数（peak / lift）由求解器反解。
  //   - 白点会先按画布能力收敛（8bit 没有超过 SDR 白的余量），避免"抬上去再压回来"
  //   - 中调由反解保证，不再需要用户手动补偿 boost / midToneLift
  // 1.3.32：legacy 曲线删除后，boost / midToneLift / pHDR / logPHDR 不再有消费者
  const hdrCanvas = extra?.outputIsHDR === true;
  let peakBrightness;
  if (isBT) {
    peakBrightness = resolveToneTargets(bt, hdrCanvas).white;
  } else {
    peakBrightness = clampUnit('peakBrightness', pc.peakBrightness ?? 10.0, 10.0);
  }

  out[U.exposureMultiplier] = exposureMultiplier;
  out[U.saturation] = saturation;
  out[U.peakBrightness] = peakBrightness;
  out[U.skipSaturation] = skipSaturation;
  out[U.brightnessThreshold] = clampUnit('brightnessThreshold', pc.brightnessThreshold ?? 0.75, 0.75);
  out[U.maxBoost] = clampUnit('maxBoost', pc.maxBoost ?? 1.4, 1.4);
  out[U.shadowThreshold] = clampUnit('shadowThreshold', pc.shadowThreshold ?? 0.15, 0.15);
  out[U.shadowCrush] = clampUnit('shadowCrush', pc.shadowCrush ?? 0.0, 0.0);
  out[U.skipBoost] = skipBoost;
  out[U.skipShadow] = skipShadow;
  out[U.useBT2446a] = useBT2446aFlag;
  out[U.debandThreshold] = settings.deband.enabled
    ? clampUnit('debandThreshold', settings.deband.threshold ?? 0.012, 0.012)
    : 0.0;
  out[U.debandEnabled] = settings.deband.enabled ? 1.0 : 0.0;
  // useLUT：共享库缺失或 LUT 上传失败时置 0，跳过 BT.2446a 映射（不做色调映射），
  // 宁可画面偏亮偏灰，也不要采样未初始化的纹理变成整屏黑。
  out[U.useLUT] = (extra?.lutReady === false ||
    typeof HdrToneMath === 'undefined') ? 0.0 : 1.0;
  out[U._pad3] = 0.0;  // _pad3（原 ditherStrength）
  out[U.frameSeed] = frameSeed;
  out[U.canvasWidth] = canvasWidth;
  out[U.canvasHeight] = canvasHeight;
  out[U.texelWidth] = texelW;
  out[U.texelHeight] = texelH;
  // ★ 1.2.51：源 texel 供 shader 判断缩小倍率（画布收敛到显示尺寸后必须知道
  //   一个画布像素跨了几个源像素）。没传就退回画布 texel —— 倍率 1，行为与旧版一致，
  //   图片管线 / 校准探测都因此不需要改。
  const srcTexelW = extra?.sourceTexelWidth;
  const srcTexelH = extra?.sourceTexelHeight;
  out[U.sourceTexelWidth] = srcTexelW > 0 ? srcTexelW : texelW;
  out[U.sourceTexelHeight] = srcTexelH > 0 ? srcTexelH : texelH;
  // 2026-12-27: bound texture texel (RIFE mid/source texW x texH); 0 = not bound
  const boundTexelW = extra?.boundTexelWidth;
  const boundTexelH = extra?.boundTexelHeight;
  out[U.boundTexelWidth] = boundTexelW > 0 ? boundTexelW : 0.0;
  out[U.boundTexelHeight] = boundTexelH > 0 ? boundTexelH : 0.0;
  out[U.uvScaleX] = uvParams?.scaleX ?? 1.0;
  out[U.uvScaleY] = uvParams?.scaleY ?? 1.0;
  out[U.uvOffsetX] = uvParams?.offsetX ?? 0.0;
  out[U.uvOffsetY] = uvParams?.offsetY ?? 0.0;
  out[U.sharpenEnabled] = settings.sharpen?.enabled ? 1.0 : 0.0;
  out[U.sharpenStrength] = clampUnit('sharpenStrength', settings.sharpen?.strength ?? 0.5, 0.5);

  // ---- HDR 源（AV1 / HEVC 10bit）----
  // hdrMode: 0 = 不处理（旧的「源已是 HDR」跳过行为），1 = PQ，2 = HLG
  const hdrMode = extra?.hdrMode ?? 0;
  const sliderPct = clampUnit('sdrSliderPercent', settings.sdrSliderPercent ?? 35, 35);
  const sliderNits = (typeof HDRSettings !== 'undefined' && HDRSettings && HDRSettings.sliderToNits)
    ? HDRSettings.sliderToNits(sliderPct) : 80 + sliderPct * 4;
  const refWhiteNits = extra?.refWhiteNits ?? Math.max(80, sliderNits);
  const displayPeak = clampUnit('hdrPeakNits', settings.hdrPeakNits ?? 1000, 1000);

  out[U.outputIsHDR] = extra?.outputIsHDR ? 1.0 : 0.0;
  out[U.inputTransfer] = hdrMode;
  out[U.inputBT2020] = extra?.inputBT2020 ? 1.0 : 0.0;
  out[U.refWhiteNits] = refWhiteNits;
  out[U.displayPeakNits] = displayPeak;
  out[U.hdrSourceMode] = hdrMode > 0 ? 1.0 : 0.0;

  // 末端整体强度
  out[U.outputGain] = clampUnit('outputGain', extra?.outputGain ?? settings.outputGain ?? 1.0, 1.0);
  // 1.3.1：复用原占位槽（索引不变，不移动下游 uniform）。
  // 1 = 单层；2 = base/detail；3~4 = 多尺度级联。关闭时即使配置里存着 2 也按 1 渲染。
  const layerSetting = settings.dualLayer || EMPTY_DUAL_LAYER;
  // 未归一化的旧配置可能只有 enabled：开 → 2 层、关 → 1 层，与 1.2.66 行为一致。
  const rawLayers = layerSetting.layers === undefined
    ? (layerSetting.enabled ? 2 : 1)
    : (Number(layerSetting.layers) || 1);
  const layers = layerSetting.enabled === false ? 1
    : Math.max(1, Math.min(4, Math.round(rawLayers)));
  out[U.dualLayerCount] = layers;
  // 画布编码：1 = 输出线性值（Chrome 把 extended 画布按 scRGB 线性解释时用）
  out[U.outputLinear] = extra?.outputLinear ? 1.0 : 0.0;
  // 高光软上限（相对 SDR 白），只压高光、不动中间调。
  // ★ 唯一的硬约束是显示器的真实余量：余量 = 峰值 ÷ SDR 白（后者由系统滑块决定）。
  //   申请一个做不到的亮度只会被显示器硬裁，反而丢失高光层次。
  //   1.3.28：去掉曾经外加的 2.0× 天花板。那条限制与物理无关 —— 1000 nits 屏配
  //   35% 白点时余量是 4.55×，却被硬压到 2.0×，等于白丢一半可用亮度。
  //   现在上限完全由 headroom 决定，用户设定值只在低于余量时才生效。
  const headroom = displayPeak / Math.max(refWhiteNits, 1);
  out[U.highlightCeiling] = Math.min(
    clampUnit('highlightCeiling', settings.highlightCeiling ?? 1.2, 1.2),
    Math.max(1.0, headroom)
  );
  // V1.2.3 双层合成：40=开关 41=分界亮度 42=过渡宽度
  const dual = layerSetting;
  out[U.dualLayerEnabled] = layers > 1 ? 1.0 : 0.0;
  out[U.dualLayerSplit] = clampUnit('dualSplit', dual.split ?? 0.5, 0.5);
  out[U.dualLayerSoft] = clampUnit('dualSoft', dual.soft ?? 0.15, 0.15);
  // V1.2.5 真双层：43=算法(1=base/detail 局部) 44=邻域半径(显示像素) 45=细节增益
  // 老配置没有 mode 字段 → 默认走真双层（模式为 'zone' 时才回退旧算法）
  out[U.dualLayerMode] = dual.mode === 'zone' ? 0.0 : 1.0;
  out[U.dualLayerRadius] = clampUnit('dualRadius', dual.radius ?? 12, 12);
  out[U.dualLayerDetail] = clampUnit('dualDetail', dual.detail ?? 1.0, 1.0);
  // ★ 1.3.34：A1/A2 输出端附加（video 路径；图片路径 uniform 同为 0 ——
  //   image shader 不含 outputNoiseFunctions，这些字段在那里无消费者）。
  //   RANGES 提供域（grainAmount 0~0.5 / grainScale 8~64），缺失走 fallback。
  out[U.ditherEnabled] = settings.dither?.enabled ? 1.0 : 0.0;
  out[U.grainEnabled] = settings.grain?.enabled ? 1.0 : 0.0;
  out[U.grainAmount] = clampUnit('grainAmount', settings.grain?.amount ?? 0.15, 0.15);
  out[U.grainScale] = clampUnit('grainScale', settings.grain?.scale ?? 32, 32);
  // ★ 1.3.35（B1）：前置去噪（video 路径；image shader 不含 applyPreDenoise，
  //   这两个字段在那里无消费者）。基线 harness 的 BASE 不含新字段 → 零初始化
  //   天然旁路（管线级改动的红线：B1 开启时基线必然红，不许动阈值迁就）。
  out[U.denoiseEnabled] = settings.denoise?.enabled ? 1.0 : 0.0;
  out[U.denoiseStrength] = clampUnit('denoiseStrength', settings.denoise?.strength ?? 0.6, 0.6);
  // ★ 阶段 1：缩放算法（0=box, 1=lanczos-3, 2=bicubic）
  out[U.scaleAlgorithm] = typeof settings.scaleAlgorithm === 'number' ? settings.scaleAlgorithm : 0;
  // ★ 阶段 2：色域映射（0=off, 1=clip, 2=compress）
  out[U.gamutMapping] = typeof settings.gamutMapping === 'number' ? settings.gamutMapping : 0;
  // ★ 阶段 4：帧插值（0=off, 1=blend, 2=rife）+ 插值位置（0=原帧, 0.5=中间帧）
  // HDR 源选 RIFE 时有效回退 blend=1（与 resolveFrameInterpolationMode 同式；
  // 此处内联保持 computeUniformData 独立可抽取单测）。
  const fiRaw = typeof settings.frameInterpolation === 'number' ? settings.frameInterpolation : 0;
  out[U.frameInterpolation] = (hdrMode > 0 && fiRaw === 2) ? 1 : fiRaw;
  out[U.frameIndex] = extra?.frameIndex ?? 0.0;
}
// ============ 1D 色调 LUT（阶段 2）============
// r16float 纹理，6 行：0/1 单层 SDR/HDR，2/3 8bit 双层，4/5 16float 双层。
// 指纹不变时不写 GPU；上传失败时返回 false，调用方置 useLUT=0 跳过映射避免黑屏。

// ============ 统一带租约 GPU 纹理池（RIFE 输入 / mid 共用） ============
// 设计契约：
//   1. acquire(desc, opts) 借出一张 GPUTexture，同时持有 1 次引用（refs=1）。
//      refs>0 的条目绝不借给后续 acquire；opts.protect（Set<GPUTexture>）声明
//      「被外部字段直接引用但未走租约」的纹理集合，同样不借出；opts.tag 作分组标签。
//      无空闲匹配项且未超预算（maxCount / maxBytes）时新建；达到硬预算返回 null
//      （由调用方背压跳过，绝不抢占正在使用的纹理覆盖画面）。
//   2. release(tex) 归还 1 次引用；retain(tex) 多持 1 次引用。幂等下限 refs>=0，
//      且只管理本池创建的纹理（外部传入未登记的纹理 release 直接忽略）。
//   3. retire(tex) / retireWhere(fn) 标记退役：不再借出，且不立即 destroy ——
//      必须同时满足 refs===0 且 device.queue.onSubmittedWorkDone() 完成后才销毁，
//      防止在途 submit 仍采样该纹理时报「Destroyed texture used in a submit」。
//   4. 空闲（refs===0 未退役）缓存超过 maxIdleCount 时按 LRU 退役最久未用项。
//   5. destroy() 终止本池：清空所有引用计数并退役全部条目，统一等队列静默销毁。
class LeaseTexturePool {
  constructor(options = {}) {
    this.device = options.device || null;
    this.maxCount = Number.isFinite(options.maxCount) && options.maxCount > 0
      ? Math.floor(options.maxCount) : 40;
    this.maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes > 0
      ? options.maxBytes : 512 * 1024 * 1024;
    this.maxIdleCount = Number.isFinite(options.maxIdleCount) && options.maxIdleCount > 0
      ? Math.floor(options.maxIdleCount) : 12;
    this._entries = new Map(); // GPUTexture -> entry
    this._externalRefs = new Set(); // 外部字段/槽位直接引用的纹理集合（计入生命周期保护）
    this._seq = 0;
    this._destroyed = false;
  }

  static _bytesPerPixel(format) {
    switch (format) {
      case 'rgba16float': case 'bgra16float': case 'rg32float': return 8;
      case 'rgba8unorm': case 'bgra8unorm': case 'rgba8unorm-srgb':
      case 'bgra8unorm-srgb': case 'rg16float': case 'r32float': case 'r32uint': return 4;
      case 'r16float': case 'r8unorm': return 2;
      default: return 8; // 未知格式按保守上界估算，防预算超配
    }
  }

  static _descInfo(desc) {
    if (!desc || !Array.isArray(desc.size) || !desc.format) return null;
    const w = Number(desc.size[0]) || 0, h = Number(desc.size[1]) || 1, d = Number(desc.size[2]) || 1;
    if (!(w > 0 && h > 0)) return null;
    const usage = desc.usage || 0;
    const mip = desc.mipLevelCount || 1;
    const bpp = LeaseTexturePool._bytesPerPixel(desc.format);
    const pixels = w * h * d * (mip > 1 ? 1.34 : 1);
    const norm = {
      size: [w, h, d],
      format: desc.format,
      usage,
      ...(desc.label ? { label: desc.label } : {}),
    };
    return {
      key: `${w}x${h}x${d}:${desc.format}:${usage}:${mip}`,
      bytes: Math.ceil(pixels * bpp),
      desc: norm,
    };
  }

  // 同步外部直接引用的纹理集合（如渲染器未消费槽位 d.tex、hold/seek 钉帧字段）。
  // 外部引用既阻止借出，也阻止 destroy；从外部引用集中移除后自动重试待销毁项。
  setExternalRefs(iterable) {
    const next = new Set();
    if (iterable && typeof iterable[Symbol.iterator] === 'function') {
      for (const t of iterable) if (t) next.add(t);
    }
    this._externalRefs = next;
    for (const entry of this._entries.values()) {
      if (entry.retired || entry.wantDestroy) this._tryDestroy(entry);
    }
  }

  // 借出一张纹理（显式租约计数 refs +1 归调用方持有）。失败/预算满返回 null。
  acquire(desc, opts = {}) {
    if (this._destroyed || !this.device || typeof this.device.createTexture !== 'function') return null;
    const info = LeaseTexturePool._descInfo(desc);
    if (!info) return null;
    const protect = opts.protect instanceof Set ? opts.protect : null;
    const tag = typeof opts.tag === 'string' ? opts.tag : '';

    // 1) 先找完全匹配 key 的空闲未退役、无外部引用的条目，按 LRU（最小 lastUsed）挑选
    let best = null;
    for (const entry of this._entries.values()) {
      if (entry.destroyed || entry.destroying || entry.retired) continue;
      if (entry.refs !== 0 || entry.key !== info.key) continue;
      if (this._externalRefs.has(entry.texture)) continue;
      if (protect && protect.has(entry.texture)) continue;
      if (!best || entry.lastUsed < best.lastUsed) best = entry;
    }

    // 2) 无空闲则受预算约束新建（预算计入所有未销毁条目，防退役销毁未完成时超配）
    let entry = best;
    if (!entry) {
      let count = 0, bytes = 0;
      for (const e of this._entries.values()) {
        if (e.destroyed) continue;
        count++;
        bytes += e.bytes;
      }
      if (count >= this.maxCount || bytes + info.bytes > this.maxBytes) return null;
      let texture = null;
      try { texture = this.device.createTexture(info.desc); } catch { return null; }
      if (!texture) return null;
      entry = {
        texture,
        desc: info.desc,
        key: info.key,
        bytes: info.bytes,
        tag,
        refs: 0,
        retired: false,
        wantDestroy: false,
        destroyQueued: false,
        destroyed: false,
        lastUsed: 0,
      };
      this._entries.set(texture, entry);
    }

    entry.refs++; // 借出后由调用方持有 refs 中的一份（新借/复用均 refs>=1）
    entry.lastUsed = ++this._seq;
    return entry.texture;
  }

  retain(texture) {
    const entry = this._entries.get(texture);
    if (!entry || entry.destroyed) return texture;
    entry.refs++;
    return texture;
  }

  release(texture) {
    const entry = this._entries.get(texture);
    if (!entry || entry.destroyed) return false;
    if (entry.refs > 0) entry.refs--;
    if (entry.refs === 0) {
      entry.lastUsed = ++this._seq;
      if (entry.retired || entry.wantDestroy) this._tryDestroy(entry);
      else this._trimIdle();
    }
    return true;
  }

  refCount(texture) {
    const entry = this._entries.get(texture);
    return entry ? entry.refs : 0;
  }

  // 标记退役（不借出），安全延迟销毁
  retire(texture) {
    const entry = this._entries.get(texture);
    if (!entry || entry.retired) return;
    entry.retired = true;
    this._tryDestroy(entry);
  }

  retireWhere(predicate) {
    if (typeof predicate !== 'function') return 0;
    let n = 0;
    for (const entry of [...this._entries.values()]) {
      if (entry.destroyed || entry.retired) continue;
      if (predicate(entry)) {
        entry.retired = true;
        this._tryDestroy(entry);
        n++;
      }
    }
    return n;
  }

  _canDestroyNow(entry) {
    if (entry.destroyed || this._externalRefs.has(entry.texture)) return false;
    return (entry.retired || entry.wantDestroy || this._destroyed) && entry.refs === 0;
  }

  _tryDestroy(entry) {
    if (entry.destroyed || entry.destroyQueued) return;
    if (!this._canDestroyNow(entry)) { entry.wantDestroy = true; return; }
    entry.destroyQueued = true;
    const run = () => {
      entry.destroyQueued = false;
      if (entry.destroyed) return;
      // 队列等待期间外部引用可能变化，回调触发时再复查一次
      if (!this._canDestroyNow(entry)) return;
      entry.destroyed = true;
      this._entries.delete(entry.texture);
      try { entry.texture.destroy(); } catch {}
    };
    const q = this.device && this.device.queue;
    if (q && typeof q.onSubmittedWorkDone === 'function') {
      try { q.onSubmittedWorkDone().then(run, run); } catch { run(); }
    } else {
      run();
    }
  }

  _trimIdle() {
    if (!this.maxIdleCount) return;
    const idle = [];
    for (const entry of this._entries.values()) {
      if (entry.refs === 0 && !entry.retired && !entry.destroyQueued
          && !entry.destroyed && !this._externalRefs.has(entry.texture)) idle.push(entry);
    }
    if (idle.length <= this.maxIdleCount) return;
    idle.sort((a, b) => a.lastUsed - b.lastUsed);
    const excess = idle.length - this.maxIdleCount;
    for (let i = 0; i < excess; i++) this.retire(idle[i].texture);
  }

  stats() {
    let leased = 0, idle = 0, retired = 0, externalHeld = 0, bytes = 0, count = 0;
    for (const e of this._entries.values()) {
      if (e.destroyed) continue;
      count++;
      bytes += e.bytes;
      if (this._externalRefs.has(e.texture)) externalHeld++;
      if (e.refs > 0) leased++;
      else if (e.retired) retired++;
      else idle++;
    }
    return { count, leased, idle, retired, externalHeld, bytes, maxCount: this.maxCount, maxBytes: this.maxBytes };
  }

  // 只读列出池内纹理（诊断用），不转移租约所有权
  list({ tag, includeRetired = false } = {}) {
    const out = [];
    for (const e of this._entries.values()) {
      if (e.destroyed) continue;
      if (!includeRetired && e.retired) continue;
      if (tag !== undefined && e.tag !== tag) continue;
      out.push(e.texture);
    }
    return out;
  }

  destroy() {
    this._destroyed = true;
    this._externalRefs = new Set();
    for (const entry of this._entries.values()) {
      entry.retired = true;
      entry.refs = 0; // 池销毁后调用方不再 release，统一按队列静默释放
      entry.wantDestroy = false;
      this._tryDestroy(entry);
    }
  }
}

if (typeof globalThis !== 'undefined') {
  globalThis.LeaseTexturePool = LeaseTexturePool;
}

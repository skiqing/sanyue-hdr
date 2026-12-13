'use strict';
// HDR Vision — core.js（从 content-script.js 拆出，Phase 3 / P3-4）

// 设置统一由 service-worker 下发（GET_SETTINGS），本文件不再保留一份默认副本，
// 避免两处默认值漂移。保留消息类型与状态常量供消息处理/状态上报使用。
const MESSAGE_TYPES = {
  GET_SETTINGS: 'GET_SETTINGS',
  SETTINGS_UPDATED: 'SETTINGS_UPDATED',
  GET_STATUS: 'GET_STATUS',
  // 自动调参：content → service worker 的片源证据（换源 + 10s 稳定后一次性发送）
  AUTO_TUNE_EVIDENCE: 'AUTO_TUNE_EVIDENCE',
  // D1 v2：content → service worker 的噪声探针读数（稳定 10s 后每 5s 一次）
  NOISE_SCORE: 'NOISE_SCORE',
  // E-1：同页 iframe 的显存名额申请（重复申请 = 续约，故不单独设 RENEW 类型）
  FRAME_SLOT_REQUEST: 'FRAME_SLOT_REQUEST',
  FRAME_SLOT_RELEASE: 'FRAME_SLOT_RELEASE',
};

const STATUS = {
  ACTIVE: 'active',
  INACTIVE: 'inactive',
  NO_VIDEO: 'no_video',
  NO_WEBGPU: 'no_webgpu',
  SOURCE_HDR: 'source_hdr',
  CODEC_FAILED: 'codec_failed',
  CROSS_ORIGIN: 'cross_origin',
  // P1-5：EME 受保护媒体不接管（drawImage 返回黑帧），单独上报而不是伪装成「未激活」
  DRM_PROTECTED: 'drm_protected',
  // P1-6：WGSL 编译或 pipeline 校验失败时不再伪装成「未激活/无视频」
  SHADER_ERROR: 'shader_error',
};

// ★ 1.6.4（M-2）：静默 catch 的可观测出口。
//
// 全仓几十处 `catch {}` 都是为了「旧浏览器无此 API」「降级失败不该炸主流程」而留的，
// 一个都不留痕本身是对的 —— 但真缺陷会穿着降级的外衣溜过去：F1/F12 就是这样
// 从 1.5.1 潜伏到 1.6.1 的（噪声探针每 5s 抛一次 TypeError，全被 `.catch(() => {})`
// 吞掉，表现为「永不成功且不报错」）。
//
// 这里刻意不做成 `safe(fn)` 包装：那会给人人都在跑的路径每次调用加一个闭包分配。
// 只加一次布尔判断 —— 关着的时候等于什么都没发生，打开时把 (标签, 错误) 打出来。
// 打开方式（二选一，都是现场调试用，不进设置界面）：
//   DevTools 里 `window.__hdrVisionDebug = true`
//   或在页面 localStorage 里 `localStorage.hdrVisionDebug = '1'`
let DEBUG_ON = null;   // null = 还未探测；之后只读

function detectDebugEnabled() {
  try {
    if (typeof window !== 'undefined' && window.__hdrVisionDebug) return true;
  } catch {}
  try {
    if (typeof localStorage !== 'undefined' && localStorage.getItem('hdrVisionDebug') === '1') return true;
  } catch {}
  return false;
}

function debugWarn(tag, err) {
  if (DEBUG_ON === null) DEBUG_ON = detectDebugEnabled();
  if (!DEBUG_ON) return;
  try {
    console.warn('[HDR Vision] ' + tag + ':', err && err.message ? err.message : err);
  } catch {}
}

/**
 * ★ 1.6.5（M-3）：视频 / 图片两个渲染器共用的 uniform 缓冲生命周期。
 *
 * 抽这一对函数不是为了少写几行，是因为这段代码**漂移过一次**：两个类各写一份
 * `this.uniformBuffer = device.createBuffer(...)`，两个 destroy() 各写一份
 * `uniformBuffer = null`，于是「建了不销毁」在两边同时存在了整个 1.6.x
 * （T-3 的静态守卫就是在两边同样地报的）。一份实现一处修，是这类 bug 的根治法。
 *
 * 刻意只抽到这里：bindGroup / pipeline / 画布配置两个渲染器的参数确实不同
 * （external 与 texture_2d 的布局、图片的尺寸来源），硬套一个 BaseRenderer
 * 只会把差异藏进 if 分支里，可读性反而下降。
 */
function createUniformBuffer(device) {
  return device.createBuffer({
    size: UNIFORM_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
}

function releaseUniformBuffer(owner, tag) {
  const buf = owner && owner.uniformBuffer;
  if (!buf) return;
  try { buf.destroy(); } catch (e) { debugWarn(tag, e); }
  owner.uniformBuffer = null;
}

const IMAGE_MIN_PIXELS = 50_000;
const IMAGE_CONCURRENCY_TIERS = [
  { maxPixels: 1_000_000, max: 60 },
  { maxPixels: 4_000_000, max: 24 },
  { maxPixels: Infinity, max: 10 },
];
const IMAGE_BATCH_PER_FRAME = 16;
// P2-3：图片纹理总显存预算（RGBA8）。单张 8K ≈132MB，原来的 tier 允许 10 张 → 1.3GB。
const IMAGE_TEXTURE_BUDGET_BYTES = 256 * 1024 * 1024;
const IMAGE_PENDING_BACKOFF_MS = 250;

const VIDEO_CONCURRENCY_TIERS = [
  { maxPixels: 1_000_000, max: 12 },
  { maxPixels: 4_000_000, max: 6 },
  { maxPixels: Infinity, max: 3 },
];

// P2-11：视频纹理总预算（只统计自己分配的纹理，external 路径为 0）。
// 8K HDR 单张 rgba16float = 7680×4320×8 ≈ 265MB；tier 允许 3 张 → 795MB。
// 这个上限保证「至少接一个，但不会把整页显存吃穿」。
const VIDEO_TEXTURE_BUDGET_BYTES = 320 * 1024 * 1024;
const VIDEO_BUDGET_RETRY_MS = 3000;

const MAX_CONSECUTIVE_FAILURES = 90;
// P2-6：90 帧在 60fps 下只有 1.5s，切分辨率 / seek / 解码器重建很容易误杀。
// 已成功渲染过的视频要「连续失败 + 持续 >3s」才停；还没出过首帧的走指数退避，
// 给解码器初始化留窗口，最多退避 6 次（约 23s）再放弃。
const FAILURE_WINDOW_MS = 3000;
const STARTUP_BACKOFF_BASE_MS = 500;
const STARTUP_BACKOFF_MAX_MS = 8000;
const MAX_STARTUP_BACKOFFS = 6;
const SCAN_DEBOUNCE_MS = 200;
// P1-3：HDR 标记校准拿不到探测结论时的最大重试次数（退避 1×、2×、3×… 基准间隔）
const CALIBRATION_MAX_RETRIES = 4;
// P2-7：device 级 GPU 校验错误预算。20 次/10s 视为「管线真的坏了」，
// 先整体停用再延迟重建一次；错误计数按时间窗衰减，避免偶发抖动累积成永久停用。
const GPU_ERROR_LIMIT = 20;
const GPU_ERROR_WINDOW_MS = 10000;
const GPU_ERROR_RECOVERY_DELAY_MS = 2000;

// VideoManager / ImageManager 共用的分级与扫描调度，避免两份实现各自漂移
function pickTier(tiers, pixelCount) {
  for (const tier of tiers) {
    if (pixelCount < tier.maxPixels) return tier;
  }
  return tiers[tiers.length - 1];
}

function countRenderersInTier(renderers, tier) {
  let count = 0;
  for (const renderer of renderers.values()) {
    if (renderer.tier === tier) count++;
  }
  return count;
}

function debouncedScan(owner) {
  if (!owner.isEnabled) return;
  if (owner._scanDebounce) clearTimeout(owner._scanDebounce);
  owner._scanDebounce = setTimeout(() => owner.scan(), SCAN_DEBOUNCE_MS);
}

const hdrDisplayQuery = (() => {
  try {
    return typeof window.matchMedia === 'function'
      ? window.matchMedia('(dynamic-range: high)')
      : null;
  } catch { return null; }
})();

function detectHDRDisplay() {
  try {
    return hdrDisplayQuery ? hdrDisplayQuery.matches === true : false;
  } catch {
    return false;
  }
}

let HDR_DISPLAY_AVAILABLE = detectHDRDisplay();
console.log('[HDR Vision] HDR display available:', HDR_DISPLAY_AVAILABLE);


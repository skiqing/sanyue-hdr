/*! 卅月 HDR (HDR Vision) · Copyright (c) 2026 卅月 · Source licensed under MIT (see LICENSE) · Name and logo reserved · https://skiqing.github.io/sanyue-hdr/ */
// ★ 阶段 4：RIFE v7-small 帧插值集成（framegen runtime）
//   依赖：rife-rt.js（已去掉 export，作为普通脚本加载）
//   权重：weights/rt_v7s.bin + weights/rt_v7s.json（打包进扩展）

let _rt = null;
let _rtKey = '';            // `${w}x${h}` —— 分辨率切换必须重建（几何写死在管线里）
let _rtDevice = null;       // device 身份 —— 设备丢失/重建后旧实例的缓冲已失效
let _midTex = null;
let _midTexDevice = null;
let _midTexW = 0;
let _midTexH = 0;
let _f16Supported = false;
// 按「device + 缓存键」隔离的失败退避：预热水位/某个尺寸初始化失败不得把主尺寸
// 或其他视频的运行时一起停 30s。值结构 { at, device }。
const _initBackoff = new Map();
let _ctxInvalidated = false;         // ★ 2026-12-22：扩展上下文已失效 → 永久停试
let _ctxInvalidatedLogged = false;
// 初始化失败后的退避重试间隔（权重 fetch/编译失败不应变成每帧重试）
const INIT_RETRY_MS = 30000;

// 初始化失败后的退避窗口（prewarm / ensureRT 共用同一口径，按 key 隔离）
function initBackedOff(key, device) {
  // ★ 2026-12-22：扩展重载/更新后旧页面上下文永久失效 —— 不再周期重试
  if (_ctxInvalidated) return true;
  if (!key) return false;
  const rec = _initBackoff.get(key);
  if (!rec) return false;
  if (device && rec.device !== device) return false;
  if (performance.now() - rec.at >= INIT_RETRY_MS) {
    _initBackoff.delete(key);
    return false;
  }
  return true;
}

// ★ 2026-12-22：扩展上下文是否已失效（chrome.runtime 不可用 / runtime.id 变空）。
//   真实 Chrome content script 的 runtime 一定有 id；扩展重载后旧页面里该
//   上下文永久失效（抛 "Extension context invalidated."），只有刷新页面才恢复。
//   单测桩只提供 getURL、不带 id 字段 —— 保持兼容按「仍有效」处理。
function extensionContextGone() {
  try {
    if (typeof chrome === 'undefined') return false;
    if (!chrome.runtime) return true;
    if (!('id' in chrome.runtime)) return false;
    return !chrome.runtime.id;
  } catch { return true; }
}

function isContextInvalidatedError(e) {
  const msg = e && (e.message != null ? e.message : e);
  return /extension context invalidated/i.test(String(msg));
}

// 权重缓存：2.9MB 每次重建都 fetch 是纯浪费（分辨率切换会触发重建）
const _weightCache = { bin: null, manifest: null };

// 检测 shader-f16 扩展（Chrome 121+）
function detectF16(device) {
  try {
    const caps = device.features;
    return caps.has('shader-f16');
  } catch { return false; }
}

// dataset 逃逸阀统一读取：受限环境/无 document 时一律视为未设置。
function datasetFlag(name) {
  try { return globalThis.document?.documentElement?.dataset?.[name] || ''; }
  catch { return ''; }
}

// 在途权重加载 Promise：预热水位与主尺寸并发初始化时共享同一次 2.9MB fetch，
// 失败清空允许退避后重试；成功后直接命中 _weightCache。
let _weightFlight = null;

// 加载权重（Chrome 扩展内 fetch；成功后缓存，失败留给退避逻辑重试）
async function loadWeights() {
  if (_weightCache.bin && _weightCache.manifest) return _weightCache;
  if (_weightFlight) return _weightFlight;
  const p = (async () => {
    const binUrl = chrome.runtime.getURL('src/content/weights/rt_v7s.bin');
    const jsonUrl = chrome.runtime.getURL('src/content/weights/rt_v7s.json');
    const [binRes, jsonRes] = await Promise.all([fetch(binUrl), fetch(jsonUrl)]);
    if (!binRes.ok || !jsonRes.ok) throw new Error('权重加载失败');
    _weightCache.bin = await binRes.arrayBuffer();
    _weightCache.manifest = await jsonRes.json();
    return _weightCache;
  })();
  _weightFlight = p;
  const clear = () => { if (_weightFlight === p) _weightFlight = null; };
  p.then(clear, clear);
  return p;
}

// ---------------------------------------------------------------------------
// ★ 2.2.2：卷积内核自动调优（convTune）接入
//   rife-rt.js 里的 tuneConvRB 实测各 convblock 内核变体（w4 / v2 / sg / 宽
//   workgroup / coc / slab），选出最快的一个交给 createRT。实测 720p 单 mid
//   吞吐 4.3 → 2.5ms（约 -41%），输出与默认内核逐字节一致
//   （见 docs/rife-perf-retest-2026-12-15.md）。
//   调优按 (适配器, 模型通道, 输入网格) 键控：每个键只实测一次（~5s 量级），
//   结果写入 chrome.storage.local，后续会话直接命中缓存；失败/超时回退默认
//   内核，绝不让 RIFE 因调优变慢或不可用。
//   诊断逃逸阀：document.documentElement.dataset.rifeTune='0' 禁用调优；
//   dataset.rifeTuneTimeout='<ms>' 覆盖单次调优等待上限（默认 30s）。
// ---------------------------------------------------------------------------
const CONV_TUNE_STORAGE_KEY = 'hdr_vision_rife_conv_tune';
const CONV_TUNE_VERSION = 3;          // 调优器/变体表版本：递增使旧缓存整体失效（v2: +v4 convblock；v3: +conv0b v4）
// ★ 2.2.23：默认上限 15s → 30s —— 协作式分批让出使调优墙钟约增 1.3~1.4×（本机
//   720p ~5.5s → ~7.2s），慢核显上留足余量，避免优化后反而更容易超时回退默认内核；
//   超时仍只是坏驱动/异常设备的兜底。
const CONV_TUNE_TIMEOUT_MS = 30000;   // 单次调优等待上限（超时中止，本会话用默认内核）
const CONV_TUNE_MIN_TIMEOUT_MS = 10;
const CONV_TUNE_MAX_ENTRIES = 8;      // 持久化条目上限（超出按时间淘汰最旧）

let _tuneStore = null;                // { entries: { [key]: { tune, at, ms } } }
let _tuneStoreLoading = null;
const _tuneMem = new Map();           // key → convTune（null = 本会话已放弃/失败）
// ★ 2.2.14（C3）：调优来源/参数记录（诊断面板展示：缓存命中/首次/禁用/超时/失败）
const _tuneInfo = new Map();          // key → { status, desc, ms }
let _tuneDisabledLogged = false;

function noteTuneInfo(key, status, desc, ms) {
  _tuneInfo.set(key, {
    status,
    desc: desc || '',
    ms: ms == null ? null : Math.round(ms),
  });
}

function convTuneDatasetFlag() {
  return datasetFlag('rifeTune');
}

function convTuneTimeoutMs() {
  try {
    const v = Number(globalThis.document?.documentElement?.dataset?.rifeTuneTimeout);
    if (Number.isFinite(v) && v > 0) {
      return Math.max(CONV_TUNE_MIN_TIMEOUT_MS, Math.min(60000, Math.round(v)));
    }
  } catch { /* ignore */ }
  return CONV_TUNE_TIMEOUT_MS;
}

// 适配器身份：controller._requestDevice 在 device 上挂 __hdrAdapterInfo；
// 标准实现有 device.adapterInfo，两者都取不到时归到 'gpu'（同配置单 GPU 无碍）。
function adapterTuneKey(device) {
  try {
    const info = device.__hdrAdapterInfo || device.adapterInfo || {};
    const vendor = info.vendor || (info.vendorID ? 'vid' + info.vendorID : 'gpu');
    const arch = info.architecture || (info.deviceID ? 'did' + info.deviceID : '');
    const dev = info.device || '';
    return [vendor, arch, dev].filter(Boolean).join(':') || 'gpu';
  } catch { return 'gpu'; }
}

// 调优结果校验：字段越界或 shared 内存超 16KB 的条目一律判无效并重调 ——
// 坏条目会让 createRT 的 shader 校验失败，整条 RIFE 链路被迫降级。
// 与 tuneConvRB / wgslConvRB 的约束保持一致（变体表见 rife-rt.js）。
function sanitizeConvBase(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const wgx = raw.wgx == null ? 8 : Number(raw.wgx);
  const wgy = raw.wgy == null ? 8 : Number(raw.wgy);
  // ★ 2026-12-22：v4 内核族含 16×4（大网格/高分辨率下 tile 更小、并行度更高，
  //   实测 1080p 120×68 网格可能胜出），wgy 白名单须包含 4；其余族仍只允许 8/16。
  const wgyOk = wgy === 8 || wgy === 16 || (!!raw.v4 && wgy === 4);
  if ((wgx !== 8 && wgx !== 16) || !wgyOk) return null;
  const slab = Number(raw.slab);
  if (!Number.isInteger(slab) || slab < 1 || slab > 32) return null;
  return { wgx, wgy, slab };
}

function sanitizeV4Base(raw, base, co) {
  // ★ 第 4 条：v4 内核（对齐 pair staging + vec4 权重）固定 coc=4，不依赖
  //   subgroups；shared = slab * TH * SP * 4（SP 取加列填充后的最小可行值，
  //   这里按无填充的保守下界校验；生成器只会用更大的 SP，排布失败会 throw，
  //   所以另外要求 co%4==0 且 W16 为偶数由 createRT 侧把关）。
  const { wgx, wgy, slab } = base;
  if (Number(raw.coc) !== 4 || co % 4 !== 0) return null;
  const th = wgy * 2 + 2;
  const baseSp = Math.ceil((wgx * 2 + 3) / 2);
  if (slab * th * baseSp * 4 > 16384) return null;
  const tune = { v4: true, coc: 4, slab };
  if (wgx !== 8) tune.wgx = wgx;
  if (wgy !== 8) tune.wgy = wgy;
  return tune;
}

function sanitizeLegacyBase(raw, base, co, hasSubgroups) {
  const { wgx, wgy, slab } = base;
  const coc = Number(raw.coc);
  if (coc !== 4 && coc !== 8 && coc !== 16) return null;
  if (co % coc !== 0) return null;
  // 设备不支持 subgroups 时 sg 变体不可用：降级成同参数的普通变体，但必须
  // 重新验算 shared 内存（sg 省掉权重暂存，非 sg 版本可能装不下 16KB）。
  const sg = !!raw.sg && hasSubgroups;
  const w4 = !!raw.w4;
  const v2 = w4 && !!raw.v2;
  const ts = (wgx * 2 + 2) * (wgy * 2 + 2);
  const shared = slab * ts * 2 + (sg ? 0 : coc * slab * 9 * (w4 ? 4 : 2));
  if (shared > 16384) return null;
  const tune = { coc, slab, sg, w4, v2 };
  if (wgx !== 8) tune.wgx = wgx;
  if (wgy !== 8) tune.wgy = wgy;
  return tune;
}

function sanitizeS2V4(s2r, co) {
  const s2coc = Number(s2r.coc);
  const s2slab = Number(s2r.slab);
  const sx = s2r.wgx == null ? 8 : Number(s2r.wgx);
  const sy = s2r.wgy == null ? 8 : Number(s2r.wgy);
  const hoist = s2r.hoist == null ? 'all' : String(s2r.hoist);
  if (!((s2coc === 4 || s2coc === 8 || s2coc === 16) && co % s2coc === 0
    && Number.isInteger(s2slab) && s2slab >= 1 && s2slab <= 32
    && (sx === 4 || sx === 8 || sx === 16) && (sy === 4 || sy === 8 || sy === 16)
    && sx * sy <= 256
    && (hoist === 'all' || hoist === 'ky' || hoist === 'tap'))) return null;
  // ★ 2.2.5：conv0b v4 内核（对齐 pair staging + vec4 权重）。shared 上限
  //   复算与 rife-rt.js s2V4Shared 同一套排布搜索（本文件不依赖 runtime 加载）。
  const th = sy * 4 + 1, baseSp = sx * 2 + 1, nt = sx * sy;
  let act = -1;
  for (let pad = 0; pad <= 4; pad++) {
    const sp = baseSp + pad;
    const groups = Math.floor(nt / sp);
    if (groups < 1) continue;
    if (s2slab * th * sp * 4 > 16384) continue;
    if (groups * sp > act) act = groups * sp;
  }
  if (!(act > 0)) return null;
  const tune = { v4: true, coc: s2coc, slab: s2slab, hoist };
  if (sx !== 8) tune.wgx = sx;
  if (sy !== 8) tune.wgy = sy;
  return tune;
}

function sanitizeS2Tune(s2r, co) {
  if (!s2r || typeof s2r !== 'object') return null;
  if (s2r.v4) return sanitizeS2V4(s2r, co);
  const s2coc = Number(s2r.coc);
  if ((s2coc === 8 || s2coc === 16) && co % s2coc === 0) {
    return { coc: s2coc, w4: !!s2r.w4 };
  }
  return null;
}

function sanitizeConvTune(raw, co, hasSubgroups) {
  const base = sanitizeConvBase(raw);
  if (!base) return null;
  const tune = raw.v4
    ? sanitizeV4Base(raw, base, co)
    : sanitizeLegacyBase(raw, base, co, hasSubgroups);
  if (!tune) return null;
  const s2 = sanitizeS2Tune(raw.s2, co);
  if (s2) tune.s2 = s2;
  return tune;
}

// conv 内核描述里的 workgroup 后缀（两处共用，避免口径漂移）
function describeConvWg(t) {
  return t.wgx ? ' · wg' + t.wgx + 'x' + (t.wgy || 8) : '';
}

function describeS2Tune(s2) {
  if (!s2) return '';
  if (s2.v4) {
    return 's2 v4 coc' + s2.coc + '/slab' + s2.slab
      + (s2.wgx || s2.wgy ? ' · wg' + (s2.wgx || 8) + 'x' + (s2.wgy || 8) : '')
      + (s2.hoist && s2.hoist !== 'all' ? ' · ' + s2.hoist : '');
  }
  return 's2 coc' + s2.coc + (s2.w4 ? '/w4' : '');
}

function describeConvTune(t) {
  if (t.v4) {
    return 'v4 coc' + t.coc + '/slab' + t.slab
      + describeConvWg(t)
      + (t.s2 ? ' · ' + describeS2Tune(t.s2) : '');
  }
  return 'coc' + t.coc + '/slab' + t.slab
    + describeConvWg(t)
    + (t.sg ? ' · sg' : '') + (t.w4 ? ' · w4' : '') + (t.v2 ? '/v2' : '')
    + (t.s2 ? ' · ' + describeS2Tune(t.s2) : '');
}

function tuneStorage() {
  try {
    return (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) || null;
  } catch { return null; }
}

async function loadTuneStore() {
  if (_tuneStore) return _tuneStore;
  if (_tuneStoreLoading) return _tuneStoreLoading;
  _tuneStoreLoading = (async () => {
    const entries = {};
    const st = tuneStorage();
    if (st) {
      try {
        const got = await st.get(CONV_TUNE_STORAGE_KEY);
        const raw = got && got[CONV_TUNE_STORAGE_KEY];
        if (raw && raw.v === CONV_TUNE_VERSION && raw.entries && typeof raw.entries === 'object') {
          Object.assign(entries, raw.entries);
        }
      } catch { /* 存储不可用（受限环境/上下文失效）：本会话现调，不持久化 */ }
    }
    _tuneStore = { entries };
    _tuneStoreLoading = null;
    return _tuneStore;
  })();
  return _tuneStoreLoading;
}

async function saveTuneEntry(key, tune, elapsedMs) {
  const store = await loadTuneStore();
  store.entries[key] = { tune, at: Date.now(), ms: Math.round(elapsedMs) };
  const keys = Object.keys(store.entries);
  if (keys.length > CONV_TUNE_MAX_ENTRIES) {
    keys.sort((a, b) => (store.entries[a].at || 0) - (store.entries[b].at || 0));
    for (let i = 0; i < keys.length - CONV_TUNE_MAX_ENTRIES; i++) delete store.entries[keys[i]];
  }
  const st = tuneStorage();
  if (!st) return;
  try {
    await st.set({ [CONV_TUNE_STORAGE_KEY]: { v: CONV_TUNE_VERSION, entries: store.entries } });
  } catch { /* 写入失败不影响本轮：内存缓存仍生效，下次会话重调 */ }
}

// 取（或首次现调）当前输入网格的卷积内核参数；任何失败都返回 null（= 默认内核）
async function ensureConvTune(device, w, h, manifest, lin = false) {
  if (typeof tuneConvRB !== 'function') return null;   // 运行库未带调优器
  const cbw = manifest && manifest['block0.convblock.0.0.weight'];
  const c0 = manifest && manifest['block0.conv0.0.0.weight'];
  if (!cbw || !c0 || !cbw.shape || !c0.shape) return null;
  const ci = cbw.shape[1], co = cbw.shape[0];
  const w16 = w / 16, h16 = h / 16;
  if (!Number.isInteger(w16) || !Number.isInteger(h16)) return null;
  const key = adapterTuneKey(device) + '|' + ci + 'x' + co + '|' + w16 + 'x' + h16 + (lin ? '|lin' : '');
  if (_tuneMem.has(key)) return _tuneMem.get(key);
  const hasSg = !!(device.features && device.features.has && device.features.has('subgroups'));
  if (convTuneDatasetFlag() === '0') {
    if (!_tuneDisabledLogged) {
      _tuneDisabledLogged = true;
      console.info('[HDR Vision] RIFE 卷积内核调优已禁用（dataset.rifeTune=0），使用默认内核');
    }
    noteTuneInfo(key, 'disabled', '', 0);
    _tuneMem.set(key, null);
    return null;
  }
  // 1) 持久化缓存（写完 storage.local；命中即零等待）
  const store = await loadTuneStore();
  const hit = store.entries[key];
  if (hit) {
    const cached = sanitizeConvTune(hit.tune, co, hasSg);
    if (cached) {
      _tuneMem.set(key, cached);
      noteTuneInfo(key, 'cache', describeConvTune(cached), 0);
      console.info('[HDR Vision] RIFE 卷积内核命中缓存（' + w16 + '×' + h16 + ' 网格）：'
        + describeConvTune(cached));
      return cached;
    }
    delete store.entries[key];   // 损坏/过期的条目：清掉重调
  }
  // 2) 首次（或缓存失效）：实测各变体选最快的一个，一次性 ~5s 量级
  const timeoutMs = convTuneTimeoutMs();
  console.info('[HDR Vision] RIFE 卷积内核首次调优（' + w16 + '×' + h16 + ' 网格 · '
    + (hasSg ? 'subgroups 可用' : '无 subgroups') + ' · 约数秒，仅首次）…');
  const t0 = performance.now();
  let timedOut = false;
  let tuneFailed = false;
  let timer = 0;
  let best = null;
  try {
    const tuning = tuneConvRB(device, {
      ci, co, w16, h16, s2ci: c0.shape[0],
      shouldStop: () => timedOut,
    });
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => { timedOut = true; resolve(null); }, timeoutMs);
    });
    best = await Promise.race([tuning, timeout]);
    clearTimeout(timer);
    if (timedOut && best === null) {
      // 超时放弃：调优器在下个 chunk 边界收到 shouldStop 自行返回 null，晚到
      // 的结果不再需要（.catch 防未处理拒绝），本会话用默认内核。
      tuning.catch(() => {});
      console.warn('[HDR Vision] RIFE 卷积内核调优超时（>' + Math.round(timeoutMs / 1000)
        + 's），使用默认内核（本会话不再重试）');
    }
  } catch (e) {
    clearTimeout(timer);
    tuneFailed = true;
    best = null;
    console.warn('[HDR Vision] RIFE 卷积内核调优失败，使用默认内核:',
      e && e.message ? e.message : String(e));
  }
  const tune = sanitizeConvTune(best, co, hasSg);
  if (!tune) {
    // ★ 2026-12-22：无效结果不再静默 —— 记下候选/校验参数，便于定位选中了
    //   哪个变体、为何被拒（旧实现只记 status=invalid 无日志，问题被藏住）。
    if (!timedOut && !tuneFailed) {
      const rb = best && typeof best === 'object' ? best : {};
      console.warn('[HDR Vision] RIFE 卷积内核调优结果未通过校验（已回退默认内核）: '
        + JSON.stringify({ coc: rb.coc, slab: rb.slab, wgx: rb.wgx, wgy: rb.wgy,
          v4: !!rb.v4, sg: !!rb.sg, w4: !!rb.w4, v2: !!rb.v2, ms: rb.ms })
        + ' · co=' + co + ' subgroups=' + !!hasSg);
    }
    noteTuneInfo(key, timedOut ? 'timeout' : (tuneFailed ? 'fail' : 'invalid'), '', null);
    _tuneMem.set(key, null);
    return null;
  }
  const elapsed = performance.now() - t0;
  _tuneMem.set(key, tune);
  noteTuneInfo(key, 'fresh', describeConvTune(tune), elapsed);
  console.info('[HDR Vision] RIFE 卷积内核已调优（' + Math.round(elapsed) + 'ms）：'
    + describeConvTune(tune) + '，已缓存');
  saveTuneEntry(key, tune, elapsed).catch(() => {});
  return tune;
}

// 初始化 RT（懒加载；按「device + 尺寸」键控 —— 两者任一变化都必须重建：
// 管线几何在 createRT 时写死，旧实例对不上新纹理会只写左上角/报校验错）
// ★ 2.2.6：真实站点常有多个 <video>（主视频 + 预览/小窗，尺寸各异）同时走
//   RIFE。旧实现只保留全局唯一 rt：不同尺寸互相替换，且单飞 promise 也被覆盖；
//   现按 (device, 尺寸) 缓存最多 RT_CACHE_MAX 个，同键单飞按 flight 表跟踪。
// 容量 4：覆盖「主视频 + 第二路小窗 + 1 个预热水位」及档位切换余量，避免
// 两个前台尺寸 + 一个预热尺寸就把主运行时挤出去重建。另加缓冲显存预算护栏。
const RT_CACHE_MAX = 4;
const RT_CACHE_BYTES_MAX = 384 * 1024 * 1024;
let _rtCache = [];            // [{ device, key, rt, bg }] 多尺寸并存（真 LRU，bg=仅预热未用于生成）
const _initFlights = [];      // [{ device, key, bg, promise }] 同键单飞（不同尺寸可并行）

// ★ 2.2.31 修复：RT 缓存 key 统一入口 —— 与 ensureRT 的写入 key 同口径
//   （线性光 flow 开启时带 ':lin' 后缀）。旧实现 findReadyRT / getRuntimeInfo
//   仍用无后缀 key，导致 isReady 找不到 ':lin' RT → 渲染侧永远停在 warming 不生成
//   （退回实时源帧 = 规律性抖动），且调优/统计缓存键对不上。
// ★ 2026-12-19 重评备注：':lin' 分叉保留、默认关；线性光只在暗部带噪渐变
//   有小幅收益，亮部/云纹/边缘持平或变差，未重新验证前不要默认开。
function rtCacheKey(w, h) {
  const lin = (globalThis.document?.documentElement?.dataset?.rifeLinearFlow || '') === '1';
  return w + 'x' + h + (lin ? ':lin' : '');
}

// 估算 RT 中间激活缓冲占用（真实实例带 bufferBytes；测试桩缺省时按像素近似）
function rtBufferBytes(e) {
  if (e && e.rt && Number.isFinite(e.rt.bufferBytes) && e.rt.bufferBytes > 0) return e.rt.bufferBytes;
  const m = /^(\d+)x(\d+)/.exec((e && e.key) || '');
  return m ? Number(m[1]) * Number(m[2]) * 64 : 16 * 1024 * 1024;
}

// 内部查找：touch=true 命中后移到末尾（最近使用），实现真 LRU 而非插入序 FIFO。
function findCacheEntry(device, key, touch = true) {
  for (let i = 0; i < _rtCache.length; i++) {
    const e = _rtCache[i];
    if (e.device === device && e.key === key) {
      if (touch && i !== _rtCache.length - 1) {
        _rtCache.splice(i, 1);
        _rtCache.push(e);
      }
      _rt = e.rt; _rtKey = key; _rtDevice = device;
      return e;
    }
  }
  return null;
}

function findCachedRT(device, key, touch = true) {
  const e = findCacheEntry(device, key, touch);
  return e ? e.rt : null;
}

function markCacheForeground(device, key) {
  const e = findCacheEntry(device, key, false);
  if (e) e.bg = false;
}

// ★ 2.2.23：初始化/首次调优与播放解耦 —— 供渲染器非阻塞预热。
//   isReady：该 (device, 尺寸) 是否已有可用运行时（缓存命中/已完成调优与建管）。
//   prewarm：未就绪时在后台发起 ensureRT（单飞、失败退避沿用 ensureRT），
//   不阻塞调用方；渲染器在预热期间继续实时源帧渲染，就绪后再从当前帧起插。
function findReadyRT(device, w, h) {
  const key = rtCacheKey(w, h);
  return findCachedRT(device, key, false);
}

function isReady(device, w, h) {
  return !!findReadyRT(device, w, h);
}

function prewarm(device, w, h) {
  if (!device || !(w > 0) || !(h > 0)) return false;
  if (findReadyRT(device, w, h)) return true;
  if (!detectF16(device)) return false;   // 无 shader-f16：不预热也不刷日志
  if (initBackedOff(rtCacheKey(w, h), device)) return false;
  const p = ensureRT(device, w, h, { background: true });
  if (p && typeof p.catch === 'function') p.catch(() => {});
  return false;
}

// 新 RT 入缓存：剔除同键旧项、换 device 的失效项；超出条数或字节预算时优先
// 淘汰最久未使用的「仅预热、从未用于生成」项（bg=true），其次才淘汰最久未用项。
// 旧实例在新实例建成后、队列静默后释放（destroy 掉的纹理可能仍被在途
// submit 引用，Dawn 会报 Destroyed texture used in a submit）。
function cacheRT(device, key, rt, bg = false) {
  const dropped = [];
  _rtCache = _rtCache.filter((e) => {
    if (e.device === device && e.key === key) { dropped.push(e); return false; }
    if (e.device !== device) { dropped.push(e); return false; }
    return true;
  });
  _rtCache.push({ device, key, rt, bg: !!bg });
  _initBackoff.delete(key);
  const totalBytes = () => _rtCache.reduce((s, e) => s + rtBufferBytes(e), 0);
  while (_rtCache.length > 1 && (_rtCache.length > RT_CACHE_MAX || totalBytes() > RT_CACHE_BYTES_MAX)) {
    let victimIdx = _rtCache.findIndex((e) => e.bg && e.rt !== rt);
    if (victimIdx < 0) victimIdx = _rtCache.findIndex((e) => e.rt !== rt);
    if (victimIdx < 0) break;
    dropped.push(_rtCache.splice(victimIdx, 1)[0]);
  }
  _rt = rt;
  _rtKey = key;
  _rtDevice = device;
  for (const old of dropped) {
    if (!old || !old.rt || old.rt === rt) continue;
    const oldRt = old.rt;
    const release = () => { try { oldRt.destroy(); } catch {} };
    if (old.device === device && device.queue.onSubmittedWorkDone) {
      device.queue.onSubmittedWorkDone().then(release).catch(release);
    } else release();
  }
  return rt;
}

async function ensureRT(device, w, h, opts) {
  // ★ 2.2.29：线性光 flow 估计开关（dataset 标志由 video.js 按设置同步）——
  //   线性化改变 trunk 输入分布，RT 管线与调优缓存都按它分叉
  const lin = (globalThis.document?.documentElement?.dataset?.rifeLinearFlow || '') === '1';
  const key = rtCacheKey(w, h);
  const isBg = !!(opts && opts.background);
  const cached = findCachedRT(device, key, true);
  if (cached) {
    if (!isBg) markCacheForeground(device, key);
    return cached;
  }
  // _initFlights 是同键单飞的唯一事实源（不同尺寸可并行）；命中直接复用
  for (const f of _initFlights) {
    if (f.device === device && f.key === key) {
      return isBg ? f.promise : f.promise.then((rt) => {
        if (rt) markCacheForeground(device, key);
        return rt;
      });
    }
  }
  // 失败退避：按尺寸键隔离，预热水位失败不影响主尺寸或其他视频
  if (initBackedOff(key, device)) return null;

  const flight = { device, key, bg: isBg, promise: null };
  const promise = (async () => {
    try {
      _f16Supported = detectF16(device);
      if (!_f16Supported) {
        console.warn('[HDR Vision] shader-f16 不可用，RIFE 降级到帧混合');
        return null;
      }
      const { bin, manifest } = await loadWeights();
      // ★ 2.2.2：卷积内核自动调优（命中缓存零等待；首次 ~5s，失败/超时回退默认）
      const convTune = await ensureConvTune(device, w, h, manifest, lin);
      const rt = await createRT(device, {
        w, h,
        weightsBin: bin,
        weightsManifest: manifest,
        textureInput: true,
        textureOutput: true,
        sparseRefine: true,
        convTune: convTune || undefined,
        linearFlow: lin,
      });
      return cacheRT(device, key, rt, isBg);
    } catch (e) {
      if (_rtKey === key && _rtDevice === device) { _rt = null; _rtKey = ''; _rtDevice = null; }
      // ★ 2026-12-22：扩展已更新/重载 —— 旧页面扩展上下文失效不是 RIFE 故障。
      //   旧实现按「RIFE 初始化失败，30s 后重试」处理：退避计时到点又重试、
      //   每次都抛同一个 Extension context invalidated，页面长期停在帧混合且
      //   误导排查方向。这里识别后一次性停试，仅提示刷新页面。
      if (isContextInvalidatedError(e) || extensionContextGone()) {
        _ctxInvalidated = true;
        _initBackoff.clear();
        if (!_ctxInvalidatedLogged) {
          _ctxInvalidatedLogged = true;
          console.info('[HDR Vision] 扩展已更新或重载，旧页面停止初始化 RIFE'
            + '（保持当前渲染，刷新页面后恢复）');
        }
        return null;
      }
      const now = performance.now();
      const prev = _initBackoff.get(key);
      _initBackoff.set(key, { at: now, device });
      if (!prev || prev.device !== device || now - prev.at >= INIT_RETRY_MS) {
        console.warn('[HDR Vision] RIFE 初始化失败（' + w + 'x' + h + '），'
          + Math.round(INIT_RETRY_MS / 1000) + 's 后重试该尺寸:', e && e.message ? e.message : String(e));
      }
      return null;
    }
  })();
  flight.promise = promise;
  _initFlights.push(flight);
  const finish = () => {
    const i = _initFlights.indexOf(flight);
    if (i >= 0) _initFlights.splice(i, 1);
  };
  promise.then(finish, finish);
  return promise;
}

// 中间帧纹理退役队列：尺寸变化时旧 mid 不能立即销毁 —— 渲染管线每帧的
// submit 还在采样它的视图（新 mid 要等下一轮生成才产出），立即销毁会触发
// Dawn「Destroyed texture used in a submit」。等队列静默（onSubmittedWorkDone）
// 再销毁，此时所有引用它的 submit 都已完成。
const _retiredMidTexs = [];
let _retiredFlushPending = false;
function _flushRetiredMidTexs() {
  _retiredFlushPending = false;
  const list = _retiredMidTexs.splice(0);
  for (const t of list) { try { t.destroy(); } catch {} }
}

// 确保中间帧纹理存在（同样按 device + 尺寸键控：设备重建后旧纹理不可用）
function ensureMidTex(device, w, h) {
  if (_midTex && _midTexDevice === device && _midTexW === w && _midTexH === h) return _midTex;
  if (_midTex) {
    _retiredMidTexs.push(_midTex);
    if (!_retiredFlushPending) {
      _retiredFlushPending = true;
      device.queue.onSubmittedWorkDone()
        .then(_flushRetiredMidTexs)
        .catch(() => { _retiredFlushPending = false; });
    }
  }
  _midTex = device.createTexture({
    size: [w, h, 1],
    // ★ 2.2.26：mid 输出改 rgba16float（与 video.js 自持 outTex 同口径）——
    //   8bit 舍入的渐变色带不可逆；f16 与画布同精度，采样零转换。
    format: 'rgba16float',
    // ★ 2.1 修复：补 RENDER_ATTACHMENT —— 部分 Chrome/Dawn 版本在纹理同时被
    //   copy 目标与 attachment 引用时要求两个 usage 齐备，缺一即报
    //   uncaptured error「Destination texture needs to have CopyDst and
    //   RenderAttachment usage」。多一个 usage 位零成本。
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST |
      GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT |
      GPUTextureUsage.COPY_SRC, // 诊断转储（copyTextureToBuffer）需要
  });
  _midTexW = w;
  _midTexH = h;
  _midTexDevice = device;
  return _midTex;
}

// 静态早退的运行时逃逸阀（对齐 data-rife-no-fuse 的取证开关）
function staticSkipDisabled() {
  return datasetFlag('rifeStaticSkip') === '0';
}

// 静态探针采样节奏：静态场景持续存在，决策迟一帧无感；读回 + 微任务开销减半。
// full 模式（dataset.rifeStaticSkip='full'）下改为每次生成都采样 —— 挂起期间
// 运动检测只能靠周期性生成的探针，退出要尽量快。
let _staticProbeTick = 0;

// ★ Phase 2 可选：静态全图挂起（dataset.rifeStaticSkip='full'，默认关）。
//   判据比 refine 跳过更保守：连续 10 次静态判定才进入（静止片源头几帧的
//   flow 噪声会被误判成可挂起），运动判定立即退出。挂起期间 video.js 每 6
//   帧仍生成一次以刷新统计 —— 探针只随生成跑，完全不生成会让运动检测失明。
let _fullStaticStreak = 0;
let _fullStaticArmed = false;
const FULL_STATIC_VERDICTS = 10;

function _fullStaticMode() {
  return datasetFlag('rifeStaticSkip') === 'full';
}

function _noteFullStatic(staticNow) {
  if (!staticNow) { _fullStaticStreak = 0; _fullStaticArmed = false; return; }
  _fullStaticStreak++;
  if (_fullStaticStreak >= FULL_STATIC_VERDICTS) _fullStaticArmed = true;
}

// ★ 2.2.2：GPU 计时探针逃逸阀 —— dataset.rifeGpuProbe='wall' 回到旧的墙钟口径
//   （含队列前序/同步往返；现场对比「探针污染」或驱动时间戳异常时兜底用）。
function gpuProbeWallMode() {
  return datasetFlag('rifeGpuProbe') === 'wall';
}

// 墙钟兜底 + pass 级时间戳优先：两路生成共用同一解析口径。
function resolveGpuMs(wall, timed) {
  return Promise.all([wall, timed ? timed.gpuMs : null])
    .then(([wallMs, tsMs]) => (typeof tsMs === 'number' && Number.isFinite(tsMs) ? tsMs : wallMs))
    .catch(() => null);
}

// 静态判定的 skip 值（受 dataset 逃逸阀约束），两路生成共用。
function staticSkipFrom(st) {
  return st && !staticSkipDisabled();
}

// 墙钟兜底（无时间戳能力/读回失败时用）：从提交到队列完成经过的墙钟时间。
function wallClockDone(device, t0) {
  return (device.queue.onSubmittedWorkDone
    ? device.queue.onSubmittedWorkDone()
    : Promise.resolve()).then(() => performance.now() - t0).catch(() => null);
}

// 静态场景探针：读取上一 mid 的 flow 统计并武装下一 mid 的 refine 跳过判定。
// 默认每 2 帧采样一次（静态持久、延迟无感）；full 模式每次采样便于快速退出。
function noteStaticProbe(rt) {
  if (!rt.pollStatic) return;
  const sample = _fullStaticMode() || (_staticProbeTick++ & 1) === 0;
  if (!sample) return;
  rt.pollStatic().then((st) => {
    if (st === null) return;
    const skip = staticSkipFrom(st);
    rt.setStatic(skip);
    // ★ 2.2.16：全图挂起只允许 dataset.rifeStaticSkip='full' 显式开启。
    //   旧实现无条件按 skip 武装 _fullStaticArmed，默认设置下也会在
    //   静态/静态占比高的画面触发「每 6 帧才生成一次」，而呈现侧仍按
    //   输出节拍抽槽 —— 槽位耗尽后回退重复源帧，真机表现为周期性顿挫。
    _noteFullStatic(skip && _fullStaticMode());
  }).catch(() => {});
}

// generateMid / generateMids 共用完成回调：解析 pass 级 GPU 时间（不可用回退墙钟）
// 并在回调里挂静态探针读回（mapAsync 自带队列同步语义，不额外 await）。
function finishGpuDone(rt, wall, timed) {
  return resolveGpuMs(wall, timed).then((gpuMs) => {
    noteStaticProbe(rt);
    return gpuMs;
  });
}

// prepPair + runT（每对帧调用一次 trunk + 一次 head）
// ★ 2.2.6：outTex 由调用方（每个 VideoRenderer）持有并传入 —— 多视频并存时
//   各自写自己的 mid 输出纹理，不再共用全局 _midTex 导致互相销毁/覆盖。
//   未传时保持旧行为（ensureMidTex 全局复用，兼容单视频调用方与单测）。
async function generateMid(device, prevTex, currTex, w, h, outTex) {
  const mid = outTex || ensureMidTex(device, w, h);
  try {
    const rt = await ensureRT(device, w, h);   // ★ 必须在 try 内：初始化失败要能降级
    if (!rt) return null;
    const t0 = performance.now();
    // ★ 2.2.2：优先走 pass 级 GPU 计时（runPairTimed：时间戳只夹 RIFE 自己的
    //   compute pass）。旧墙钟口径 onSubmittedWorkDone - t0 会把同帧主管线、
    //   输入中转、队列积压与同步唤醒往返都算进来（真机 53.8ms 即此；实测积压
    //   13.24ms 时探针 19.05ms ≈ 13.24 + 5.9），会把正常 RIFE 假判成超预算。
    const timed = (rt.runPairTimed && !gpuProbeWallMode())
      ? rt.runPairTimed(prevTex, currTex, 0.5, mid)
      : null;
    if (!timed) {
      if (rt.runPair) { // extension path: ONE submit for trunk + head (half-speed t=0.5)
        rt.runPair(prevTex, currTex, 0.5, mid);
      } else {
        rt.prepPair(prevTex, currTex);
        rt.runT(0.5, mid);
      }
    }
    // ★ P2-5：不再每帧 await onSubmittedWorkDone —— await 会把 busy 串行化到
    //   GPU 完成，取消下一帧输入拷贝与本帧 GPU 工作的重叠。改为后台记账：
    //   探针读回同样挂在完成回调上（mapAsync 自带队列同步语义，无需额外等待）。
    //   设备丢失等异常吞掉 —— gpuMs 传 null，由调用侧探针丢弃。
    return {
      mid,
      done: finishGpuDone(rt, wallClockDone(device, t0), timed),
    };
  } catch (e) {
    console.warn('[HDR Vision] RIFE 生成失败，降级帧混合:', e.message);
    return null;
  }
}

// ★ 2.2.8：一次 trunk + 多相位 head 生成一组中间帧（整数倍率，以及被
//   「最高帧率」钳制后的小数相位都走这里）。outTexs 与 ts 一一对应，
//   由调用方（每个 VideoRenderer）持有并传入，多视频并存互不覆盖。
async function generateMids(device, prevTex, currTex, w, h, ts, outTexs) {
  if (!Array.isArray(ts) || !ts.length || !Array.isArray(outTexs) || outTexs.length < ts.length) {
    return null;
  }
  try {
    const rt = await ensureRT(device, w, h);
    if (!rt) return null;
    const t0 = performance.now();
    let timed = null;
    if (rt.runPairMultiTimed && !gpuProbeWallMode()) {
      timed = rt.runPairMultiTimed(prevTex, currTex, ts, outTexs);
    } else if (rt.prepPair && rt.runT) {
      rt.prepPair(prevTex, currTex);
      for (let i = 0; i < ts.length; i++) rt.runT(ts[i], outTexs[i]);
    } else if (ts.length === 1 && rt.runPair) {
      rt.runPair(prevTex, currTex, ts[0], outTexs[0]);
    } else {
      throw new Error('rt has no multi-timestep path');
    }
    return {
      mids: outTexs.slice(0, ts.length),
      done: finishGpuDone(rt, wallClockDone(device, t0), timed),
    };
  } catch (e) {
    console.warn('[HDR Vision] RIFE 多相位生成失败，降级帧混合:', e.message);
    return null;
  }
}

function destroy() {
  const seen = new Set();
  const drop = (rt) => {
    if (!rt || seen.has(rt)) return;
    seen.add(rt);
    try { rt.destroy(); } catch {}
  };
  if (_rt) { drop(_rt); _rt = null; }
  for (const e of _rtCache) drop(e.rt);
  _rtCache = [];
  _initFlights.length = 0;
  if (_midTex) { try { _midTex.destroy(); } catch {} _midTex = null; }
  _rtKey = '';
  _rtDevice = null;
  _initBackoff.clear();
  _ctxInvalidated = false;          // ★ 2026-12-22：模块销毁/测试复位清失效标记
  _ctxInvalidatedLogged = false;
  _midTexDevice = null;
  _midTexW = 0;
  _midTexH = 0;
  _f16Supported = false;
  _retiredMidTexs.length = 0;
  _retiredFlushPending = false;
  _staticProbeTick = 0;
  _fullStaticStreak = 0;
  _fullStaticArmed = false;
}

function isF16Supported() { return _f16Supported; }
function isFullStatic() { return _fullStaticArmed; }

// ★ 2.2.14（C3）：诊断用运行时信息（调优来源/参数 + submit 计数）。
//   tune 按 (适配器, 网格) 在 _tuneInfo 里找最近记录；stats 来自当前 (device, w×h)
//   的 RT 实例（rt.stats）。任何缺失/异常都返回 null 字段，不影响诊断其余部分。
function getRuntimeInfo(device, w, h) {
  try {
    let tune = null;
    const w16 = w / 16, h16 = h / 16;
    if (device && Number.isInteger(w16) && Number.isInteger(h16)) {
      const prefix = adapterTuneKey(device) + '|';
      const suffix = '|' + w16 + 'x' + h16;
      for (const [k, ti] of _tuneInfo) {
        if (k.startsWith(prefix) && k.endsWith(suffix)) {
          tune = { status: ti.status, desc: ti.desc, ms: ti.ms };
          break;
        }
      }
    }
    const key = rtCacheKey(w, h);
    const rt = findCachedRT(device, key);
    const st = rt && rt.stats;
    const stats = st
      ? { submits: st.submits || 0, pairs: st.pairs || 0, phases: st.phases || 0 }
      : null;
    return { tune, stats };
  } catch { return { tune: null, stats: null }; }
}

// 暴露到全局（content script 非模块环境）
if (typeof globalThis !== 'undefined') {
  globalThis.HdrRife = { ensureRT, generateMid, generateMids, destroy, prewarm, isReady, isF16Supported, ensureMidTex, isFullStatic, getRuntimeInfo };
}

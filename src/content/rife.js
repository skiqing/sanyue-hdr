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
let _initPromise = null;
let _initKey = '';
let _initDevice = null;
let _initFailedAt = 0;
let _initFailLogged = false;
// 初始化失败后的退避重试间隔（权重 fetch/编译失败不应变成每帧重试）
const INIT_RETRY_MS = 30000;

// 权重缓存：2.9MB 每次重建都 fetch 是纯浪费（分辨率切换会触发重建）
const _weightCache = { bin: null, manifest: null };

// 检测 shader-f16 扩展（Chrome 121+）
function detectF16(device) {
  try {
    const caps = device.features;
    return caps.has('shader-f16');
  } catch { return false; }
}

// 加载权重（Chrome 扩展内 fetch；成功后缓存，失败留给退避逻辑重试）
async function loadWeights() {
  if (_weightCache.bin && _weightCache.manifest) return _weightCache;
  const binUrl = chrome.runtime.getURL('src/content/weights/rt_v7s.bin');
  const jsonUrl = chrome.runtime.getURL('src/content/weights/rt_v7s.json');
  const [binRes, jsonRes] = await Promise.all([fetch(binUrl), fetch(jsonUrl)]);
  if (!binRes.ok || !jsonRes.ok) throw new Error('权重加载失败');
  _weightCache.bin = await binRes.arrayBuffer();
  _weightCache.manifest = await jsonRes.json();
  return _weightCache;
}

// 初始化 RT（懒加载；按「device + 尺寸」键控 —— 两者任一变化都必须重建：
// 管线几何在 createRT 时写死，旧实例对不上新纹理会只写左上角/报校验错）
async function ensureRT(device, w, h) {
  const key = w + 'x' + h;
  if (_rt && _rtDevice === device && _rtKey === key) return _rt;
  if (_initPromise && _initDevice === device && _initKey === key) return _initPromise;
  // 失败退避：权重/编译错误不应每帧重试刷屏
  if (_initFailedAt && performance.now() - _initFailedAt < INIT_RETRY_MS) return null;

  _initKey = key;
  _initDevice = device;
  _initPromise = (async () => {
    const prev = _rt, prevDevice = _rtDevice;
    try {
      _f16Supported = detectF16(device);
      if (!_f16Supported) {
        console.warn('[HDR Vision] shader-f16 不可用，RIFE 降级到帧混合');
        return null;
      }
      const { bin, manifest } = await loadWeights();
      const rt = await createRT(device, {
        w, h,
        weightsBin: bin,
        weightsManifest: manifest,
        textureInput: true,
        textureOutput: true,
        sparseRefine: true,
      });
      _rt = rt;
      _rtKey = key;
      _rtDevice = device;
      _initFailedAt = 0;
      _initFailLogged = false;
      // 旧实例在新实例建成后才释放：新构建失败时仍可回用旧实例。
      // 销毁排队到队列静默之后 —— 在途 submit 可能还在采样它的缓冲。
      if (prev && prev !== rt) {
        const release = () => { try { prev.destroy(); } catch {} };
        if (device.queue.onSubmittedWorkDone) {
          device.queue.onSubmittedWorkDone().then(release).catch(release);
        } else release();
      }
      return rt;
    } catch (e) {
      _rt = null; _rtKey = ''; _rtDevice = null;
      _initFailedAt = performance.now();
      if (!_initFailLogged) {
        _initFailLogged = true;
        console.warn('[HDR Vision] RIFE 初始化失败，' + Math.round(INIT_RETRY_MS / 1000)
          + 's 后重试（本窗口内用帧混合）:', e && e.message ? e.message : String(e));
      }
      return null;
    } finally {
      _initPromise = null;
    }
  })();
  return _initPromise;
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
    format: 'rgba8unorm',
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
  try {
    return (globalThis.document?.documentElement?.dataset?.rifeStaticSkip || '') === '0';
  } catch { return false; }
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
  try {
    return (globalThis.document?.documentElement?.dataset?.rifeStaticSkip || '') === 'full';
  } catch { return false; }
}

function _noteFullStatic(staticNow) {
  if (!staticNow) { _fullStaticStreak = 0; _fullStaticArmed = false; return; }
  _fullStaticStreak++;
  if (_fullStaticStreak >= FULL_STATIC_VERDICTS) _fullStaticArmed = true;
}

// prepPair + runT（每对帧调用一次 trunk + 一次 head）
async function generateMid(device, prevTex, currTex, w, h) {
  const mid = ensureMidTex(device, w, h);
  try {
    const rt = await ensureRT(device, w, h);   // ★ 必须在 try 内：初始化失败要能降级
    if (!rt) return null;
    const t0 = performance.now();
    if (rt.runPair) { // extension path: ONE submit for trunk + head (half-speed t=0.5)
      rt.runPair(prevTex, currTex, 0.5, mid);
    } else {
      rt.prepPair(prevTex, currTex);
      rt.runT(0.5, mid);
    }
    // ★ P2-5：不再每帧 await onSubmittedWorkDone —— await 会把 busy 串行化到
    //   GPU 完成，取消下一帧输入拷贝与本帧 GPU 工作的重叠。改为后台记账：
    //   「提交→完成」墙钟在完成回调里取（探针口径不变），探针读回同样挂在
    //   回调上（mapAsync 自带队列同步语义，不需要额外等待）。设备丢失等
    //   异常吞掉 —— gpuMs 传 null，由调用侧探针丢弃。
    const done = (device.queue.onSubmittedWorkDone
      ? device.queue.onSubmittedWorkDone()
      : Promise.resolve()).then(() => performance.now() - t0).catch(() => null);
    return {
      mid,
      done: done.then((gpuMs) => {
        // 静态场景早退：本 mid 的 flow 统计武装下一 mid 的 refine 链跳过
        // （静态场景持续存在，决策延迟是稳定的；移动场景 stat≠0 自动走全链路）
        if (rt.pollStatic) {
          const sample = _fullStaticMode() || (_staticProbeTick++ & 1) === 0;
          if (sample) {
            rt.pollStatic().then((st) => {
              if (st !== null) {
                const skip = st && !staticSkipDisabled();
                rt.setStatic(skip);
                _noteFullStatic(skip);
              }
            }).catch(() => {});
          }
        }
        return gpuMs;
      }),
    };
  } catch (e) {
    console.warn('[HDR Vision] RIFE 生成失败，降级帧混合:', e.message);
    return null;
  }
}

function destroy() {
  if (_rt) { try { _rt.destroy(); } catch {} _rt = null; }
  if (_midTex) { try { _midTex.destroy(); } catch {} _midTex = null; }
  _rtKey = '';
  _rtDevice = null;
  _initPromise = null;
  _initKey = '';
  _initDevice = null;
  _initFailedAt = 0;
  _initFailLogged = false;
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

// 暴露到全局（content script 非模块环境）
if (typeof globalThis !== 'undefined') {
  globalThis.HdrRife = { ensureRT, generateMid, destroy, isF16Supported, ensureMidTex, isFullStatic };
}

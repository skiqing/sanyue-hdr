/*! 卅月 HDR (HDR Vision) · Copyright (c) 2026 卅月 · Source licensed under MIT (see LICENSE) · Name and logo reserved · https://skiqing.github.io/sanyue-hdr/ */
'use strict';
// HDR Vision — controller.js（从 content-script.js 拆出，Phase 3 / P3-4）

// P3-9：10 个 classic script 靠 manifest 顺序隐式共享全局。最后加载的
// controller.js 在这里做一次总检查：缺文件 / 改顺序会在控制台直接报名字，
// 而不是等到首帧才表现为黑屏或「开关没反应」。
// 同时给出命名空间 HDRV，新代码统一从这里取，不再新增散落全局。
function assertContentDependencies() {
  const checks = {
    HDRSettings: typeof HDRSettings !== 'undefined',
    HdrToneMath: typeof HdrToneMath !== 'undefined',
    UNIFORM_FIELDS: typeof UNIFORM_FIELDS !== 'undefined',
    U: typeof U !== 'undefined',
    UNIFORM_BYTES: typeof UNIFORM_BYTES !== 'undefined',
    HDR_DISPLAY_AVAILABLE: typeof HDR_DISPLAY_AVAILABLE !== 'undefined',
    nijiSubscribers: typeof nijiSubscribers !== 'undefined',
    clampUnit: typeof clampUnit !== 'undefined',
    computeUniformData: typeof computeUniformData !== 'undefined',
    probeSource: typeof probeSource !== 'undefined',
    isDRMProtected: typeof isDRMProtected !== 'undefined',
    VideoRenderer: typeof VideoRenderer !== 'undefined',
    ImageRenderer: typeof ImageRenderer !== 'undefined',
    VideoManager: typeof VideoManager !== 'undefined',
    ImageManager: typeof ImageManager !== 'undefined',
    SharedVideoResources: typeof SharedVideoResources !== 'undefined',
    SharedImageResources: typeof SharedImageResources !== 'undefined',
    // P4-2：补齐首版遗漏的跨文件依赖。原表只覆盖 17/87，删掉 tone-lut.js
    // 时断言照样通过，直到 new SharedVideoResources() 才 ReferenceError，
    // 且被 _ensureManagers 的 catch 吞成泛化错误。这里覆盖所有被实际引用的符号。
    STATUS: typeof STATUS !== 'undefined',
    MESSAGE_TYPES: typeof MESSAGE_TYPES !== 'undefined',
    hdrDisplayQuery: typeof hdrDisplayQuery !== 'undefined',
    GPU_ERROR_LIMIT: typeof GPU_ERROR_LIMIT !== 'undefined',
    GPU_ERROR_WINDOW_MS: typeof GPU_ERROR_WINDOW_MS !== 'undefined',
    GPU_ERROR_RECOVERY_DELAY_MS: typeof GPU_ERROR_RECOVERY_DELAY_MS !== 'undefined',
    // 注意：这里**不能**放 ADAPTER_OPTIONS。它在 Windows 上合法地取值为
    // undefined（utils.js 用它抑制 powerPreference 告警），而 typeof 对
    // 「声明为 undefined」和「根本没有声明」返回同一个值，会把正常平台
    // 误报成依赖缺失。存在性探针只适用于「一定有值」的符号；utils.js 的
    // 覆盖由 isSameOriginUrl / probeSource / isDRMProtected 保证。
    isSameOriginUrl: typeof isSameOriginUrl !== 'undefined',
    UNIFORM_FLOATS: typeof UNIFORM_FLOATS !== 'undefined',
    LUT_SIZE: typeof LUT_SIZE !== 'undefined',
    ToneLutManager: typeof ToneLutManager !== 'undefined',
    videoShaderCode: typeof videoShaderCode !== 'undefined',
    videoShaderCodeCopy: typeof videoShaderCodeCopy !== 'undefined',
    imageShaderCode: typeof imageShaderCode !== 'undefined',
    reportShaderErrors: typeof reportShaderErrors !== 'undefined',
    createPipelineChecked: typeof createPipelineChecked !== 'undefined',
    createPipelineCheckedAsync: typeof createPipelineCheckedAsync !== 'undefined',
    invalidPipelines: typeof invalidPipelines !== 'undefined',
    pickTier: typeof pickTier !== 'undefined',
    countRenderersInTier: typeof countRenderersInTier !== 'undefined',
    debouncedScan: typeof debouncedScan !== 'undefined',
    startNijiPolling: typeof startNijiPolling !== 'undefined',
    stopNijiPolling: typeof stopNijiPolling !== 'undefined',
    VIDEO_CONCURRENCY_TIERS: typeof VIDEO_CONCURRENCY_TIERS !== 'undefined',
    IMAGE_CONCURRENCY_TIERS: typeof IMAGE_CONCURRENCY_TIERS !== 'undefined',
  };
  const missing = Object.keys(checks).filter((name) => !checks[name]);
  if (missing.length) {
    console.error('[HDR Vision] 内容脚本依赖缺失（检查 manifest 加载顺序）:', missing.join(', '));
  }
  return missing;
}

const CONTENT_DEPS_MISSING = assertContentDependencies();

if (CONTENT_DEPS_MISSING.length === 0) {
  // 只读快照：现有消费者仍用原全局，避免一次性改 10 个文件带来的回归风险。
  globalThis.HDRV = Object.freeze({
    HDRSettings,
    HdrToneMath,
    U,
    UNIFORM_FIELDS,
    UNIFORM_BYTES,
    clampUnit,
    computeUniformData,
    VideoRenderer,
    ImageRenderer,
    VideoManager,
    ImageManager,
  });
}

class HDRController {
  constructor() {
    this.device = null;
    this.videoManager = null;
    this.imageManager = null;
    this.settings = null;
    this.isInitialized = false;
    this.initPromise = null;
    this._settingsQueue = Promise.resolve();
    // M-迟到覆盖：设置代次，SETTINGS_UPDATED 每次到达 +1；loadSettings 据此
    // 丢弃往返期间变旧的响应。
    this._settingsGeneration = 0;
    // P0-1：device lost 恢复状态，防止并发恢复与重复注册 lost 回调
    this._deviceLost = false;
    this._recovering = false;
    this._destroyed = false;
    // P0-2：保存在 _init() 中注册的监听/补丁引用，供 destroy() 精确还原
    this._cleanupFns = [];
    // bfcache 恢复监听：跨 destroy 存活，不放进 _cleanupFns
    this._onPageShow = null;
    // P1-6：异步 shader / pipeline 错误通过此字段上报到 popup
    this._pipelineError = null;
    // P2-7：device 级 GPU 错误预算与一次性自愈
    this._gpuErrorCount = 0;
    this._gpuErrorWindowStart = 0;
    this._gpuErrorRecoveryUsed = false;
    this._gpuErrorRecoveryTimer = null;
    pipelineErrorHandler = (label, text) => { this._pipelineError = text; };
    // P1-4：device 代际，防止过期 lost 回调替换新 device
    this._deviceGeneration = 0;
    // P2-7 / P1-3：URL 变化时的延时 kick  timers 集中管理
    this._kickTimers = [];
    // P4-2：页面出现媒体（可播 video / 开启图片增强时的 img）后才启动 GPU
    this._gpuStarting = false;
    this._gpuStartPromise = null;
    this._videoWatch = null;
    // ★ 2026-12-26：媒体就绪监视的附加状态（媒体事件监听 + 让出后启动的延时器）
    this._mediaWatchEvents = null;
    this._mediaWatchHandler = null;
    this._mediaWatchTimer = null;
  }

  async init() {
    if (this.initPromise) return this.initPromise;
    // bfcache 恢复后重新 init：解除 destroy 标记，允许 lost 回调再次生效
    this._destroyed = false;
    // destroy() 会清空错误回调，bfcache 恢复后需要重新挂上；上一轮的错误不带到新一轮。
    pipelineErrorHandler = (label, text) => { this._pipelineError = text; };
    this._pipelineError = null;
    this.initPromise = this._init().catch((e) => {
      // P1-6：init 失败不能留下永久 rejected 的 promise，否则本页再也无法重试
      console.error('[HDR Vision] init failed:', e);
      this.initPromise = null;
      this.isInitialized = false;
      this._pipelineError = 'init：' + (e && e.message ? e.message : String(e));
    });
    return this.initPromise;
  }

  async _init() {
    if (!document.body || !document.documentElement) {
      console.log('[HDR Vision] Not an HTML document, skipping init');
      return;
    }
    if (document.contentType && document.contentType !== 'text/html') {
      console.log('[HDR Vision] Content type is not HTML:', document.contentType);
      return;
    }

    // P1-3：先注册消息与页面监听，再决定是否申请 GPU。
    // 即使扩展关闭 / 无 WebGPU，popup 也能拿到明确状态而不是 no_receiver。
    if (hdrDisplayQuery) {
      const onHdrDisplayChange = (e) => {
        HDR_DISPLAY_AVAILABLE = e.matches === true;
        console.log('[HDR Vision] HDR display changed:', HDR_DISPLAY_AVAILABLE);
        this._rebuildRenderers();
      };
      if (hdrDisplayQuery.addEventListener) {
        hdrDisplayQuery.addEventListener('change', onHdrDisplayChange);
        this._cleanupFns.push(() => hdrDisplayQuery.removeEventListener?.('change', onHdrDisplayChange));
      } else if (hdrDisplayQuery.addListener) {
        hdrDisplayQuery.addListener(onHdrDisplayChange);
        this._cleanupFns.push(() => hdrDisplayQuery.removeListener?.(onHdrDisplayChange));
      }
    }

    const onMessage = (message, sender, sendResponse) => {
      try {
        // ★ 2.2.22：handleMessage 返回 false 表示「本条消息本 frame 不应答」
        //   （见 GET_STATUS 的 iframe 抢答修复）。此时必须返回 false 让消息通道
        //   立即关闭，否则返回 true 会一直占着通道等一个永远不会来的回复。
        return this.handleMessage(message, sender, sendResponse) !== false;
      } catch (e) {
        console.warn('[HDR Vision] message handler error:', e);
        sendResponse({ error: String(e) });
        return false;
      }
    };
    chrome.runtime.onMessage.addListener(onMessage);
    this._cleanupFns.push(() => chrome.runtime.onMessage.removeListener(onMessage));

    let lastUrl = window.location.href;
    const handleUrlChange = () => {
      const newUrl = window.location.href;
      if (newUrl === lastUrl) return;
      lastUrl = newUrl;
      if (!this.settings?.enabled) return;
      const kick = () => {
        if (!this.settings?.enabled) return;
        this.videoManager?.scheduleScan();
        this.imageManager?.scheduleScan();
      };
      kick();
      this._kickTimers.forEach(clearTimeout);
      this._kickTimers = [
        setTimeout(kick, 500),
        setTimeout(kick, 1500),
        setTimeout(kick, 3000),
      ];
    };
    const originalPushState = history.pushState;
    const originalReplaceState = history.replaceState;
    history.pushState = function (...args) {
      originalPushState.apply(this, args);
      handleUrlChange();
    };
    history.replaceState = function (...args) {
      originalReplaceState.apply(this, args);
      handleUrlChange();
    };
    this._cleanupFns.push(() => {
      history.pushState = originalPushState;
      history.replaceState = originalReplaceState;
      this._kickTimers.forEach(clearTimeout);
      this._kickTimers = [];
    });
    window.addEventListener('popstate', handleUrlChange);
    window.addEventListener('hashchange', handleUrlChange);
    this._cleanupFns.push(() => {
      window.removeEventListener('popstate', handleUrlChange);
      window.removeEventListener('hashchange', handleUrlChange);
    });
    const onScroll = () => {
      this.videoManager?.scheduleScan();
      this.imageManager?.scheduleScan();
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    this._cleanupFns.push(() => window.removeEventListener('scroll', onScroll));

    const onPageHide = () => this.destroy();
    window.addEventListener('pagehide', onPageHide);
    this._cleanupFns.push(() => window.removeEventListener('pagehide', onPageHide));

    if (this._onPageShow) window.removeEventListener('pageshow', this._onPageShow);
    this._onPageShow = (e) => { if (e && e.persisted === true) this.init(); };
    window.addEventListener('pageshow', this._onPageShow);

    await this.loadSettings();
    this.isInitialized = true;

    // P1-3：扩展关闭时不申请 device，也不编译任何 shader / pipeline。
    if (!this.settings?.enabled) {
      console.log('[HDR Vision] 扩展处于关闭状态，跳过 GPU 初始化');
      return;
    }
    if (!navigator.gpu) {
      console.warn('[HDR Vision] WebGPU not available');
      return;
    }
    await this._startGpu();
  }

  // P4-2：页面上没有视频（也没开图片增强）时先不申请 device、不编译管线。
  // 大多数页面（首页 / 图文 / 列表）根本用不到，冷启动时这笔开销很明显。
  // ★ 2026-12-26（B 站“播放遇到问题”）：只认「已经可播」的 video（readyState≥2
  //   且有画面尺寸）。<video> 刚插入 DOM 时播放器还在取流 / 建 MSE / 起解码，
  //   此时若立刻 requestDevice 并编译主管线（HDR 屏一次编 SDR + rgba16float，
  //   auto 还会预取另一条取帧路径），会与播放器抢 GPU 进程与 CPU，把首次
  //   canplay 拖过站点自己的加载超时阈值（B 站 ~15s → 弹“播放遇到问题”）。
  //   等首帧可播后再启动，播放器的加载判定已经完成，不再受扩展影响。
  _pageNeedsGpu() {
    try {
      const videos = document.querySelectorAll ? document.querySelectorAll('video') : [];
      for (const v of videos) {
        if (v && v.readyState >= 2 && v.videoWidth > 0 && v.videoHeight > 0) return true;
      }
    } catch { /* 非 DOM 环境（单测沙箱）继续看图片分支 */ }
    return !!(this.settings?.enhanceImages && document.querySelector('img'));
  }

  // 等待页面媒体可播：DOM 变化 + 媒体就绪事件（不冒泡，需捕获阶段）双路探测。
  _watchForMedia() {
    if (this._videoWatch || this._destroyed) return;
    const root = document.documentElement || document.body;
    if (!root) return;
    const check = () => {
      this._mediaWatchTimer = null;
      if (this._destroyed || !this._videoWatch) return;
      if (!this._pageNeedsGpu()) return;
      this._stopMediaWatch();
      this._startGpu();
    };
    const schedule = () => {
      if (this._mediaWatchTimer !== null) return;
      // 让出当前任务：等播放器自己本轮的首帧/事件处理收尾后再启动 GPU
      this._mediaWatchTimer = setTimeout(check, 0);
    };
    const events = ['loadeddata', 'canplay', 'playing', 'resize'];
    this._videoWatch = new MutationObserver(schedule);
    this._videoWatch.observe(root, { childList: true, subtree: true });
    this._mediaWatchEvents = events;
    this._mediaWatchHandler = schedule;
    for (const ev of events) {
      try { document.addEventListener(ev, schedule, true); } catch { /* ignore */ }
    }
    this._cleanupFns.push(() => this._stopMediaWatch());
  }

  // 幂等清掉媒体就绪监视（启动成功 / destroy / cleanup 共用）
  _stopMediaWatch() {
    if (this._videoWatch) {
      try { this._videoWatch.disconnect(); } catch { /* ignore */ }
      this._videoWatch = null;
    }
    if (this._mediaWatchHandler && this._mediaWatchEvents) {
      for (const ev of this._mediaWatchEvents) {
        try { document.removeEventListener(ev, this._mediaWatchHandler, true); } catch { /* ignore */ }
      }
    }
    this._mediaWatchEvents = null;
    this._mediaWatchHandler = null;
    if (this._mediaWatchTimer !== null) {
      clearTimeout(this._mediaWatchTimer);
      this._mediaWatchTimer = null;
    }
  }

  // P0-1：拆掉绑在当前 device 上的渲染器，不碰 device 本身。
  // manager.destroy() 会停掉观察器、渲染循环与 shared GPU 资源。
  _dropManagers() {
    if (this.videoManager) {
      try { this.videoManager.destroy(); } catch (e) {
        console.warn('[HDR Vision] videoManager destroy failed:', e);
      }
      this.videoManager = null;
    }
    if (this.imageManager) {
      try { this.imageManager.destroy(); } catch (e) {
        console.warn('[HDR Vision] imageManager destroy failed:', e);
      }
      this.imageManager = null;
    }
  }

  // P0-1：device 与其上的渲染器一起作废。
  // 主动 destroy 触发的 lost 回调 reason 为 'destroyed'，_watchDevice 会直接忽略，
  // 因此不会把「换 device」误判成「device 丢了」。
  _dropDevice() {
    this._dropManagers();
    const old = this.device;
    this.device = null;
    if (old) { try { old.destroy(); } catch {} }
  }

  // 幂等启动：设备 + manager + pipeline 编译都在这里，重复调用不会叠加。
  // P0-1：并发调用共享同一次启动（返回 _gpuStartPromise），避免两次 requestDevice
  // 相互覆盖 —— 后一次会把前一次刚拿到的 device destroy 掉。
  async _startGpu() {
    if (this._destroyed || this._recovering) return;
    if (this._gpuStarting) return this._gpuStartPromise;
    // destroy() → bfcache 重入 init() 时，上一轮启动可能还在 await requestDevice。
    // 等它收尾再开始，否则两次申请会互相覆盖（后一次 destroy 掉前一次的 device）。
    if (this._gpuStartPromise) {
      try { await this._gpuStartPromise; } catch {}
      if (this._destroyed) return;
    }
    if (!this.settings?.enabled || !navigator.gpu) return;
    if (!this._pageNeedsGpu()) {
      this._watchForMedia();
      return;
    }
    this._gpuStarting = true;
    this._gpuStartPromise = (async () => {
      try {
        if (!this.device || this._deviceLost) {
          // ★ P0-1 核心：旧 device 已失效，绑在它上面的 manager 必须一起拆掉。
          //   否则 _ensureManagers() 认为 manager「已存在」而跳过创建，
          //   新 device 申请成功、_deviceLost 复位，绘制却仍发往失效 device。
          this._dropDevice();
          if (!await this._requestDevice()) return;
          // await 期间可能 pagehide → destroy()：把刚拿到的 device 放掉，不要复活
          if (this._destroyed) { this._dropDevice(); return; }
        }
        if (!this._ensureManagers()) return;
        this.videoManager.setEnabled(true);
        if (this.settings.enhanceImages) this.imageManager?.setEnabled(true);
      } catch (e) {
        console.warn('[HDR Vision] GPU 初始化失败:', e);
      }
    })();
    try {
      await this._gpuStartPromise;
    } finally {
      this._gpuStarting = false;
      this._gpuStartPromise = null;
    }
  }

  // P1-3 / P2-2：只在确实需要增强时才申请 device，优先高性能适配器。
  // ADAPTER_OPTIONS 在 Windows 上是 undefined —— 该平台会忽略 powerPreference 并告警。
  async _requestDevice() {
    try {
      let adapter = await navigator.gpu.requestAdapter(ADAPTER_OPTIONS);
      // 指定高性能却拿不到适配器时，退回默认策略再试一次
      if (!adapter && ADAPTER_OPTIONS) adapter = await navigator.gpu.requestAdapter();
      if (!adapter) {
        console.warn('[HDR Vision] No GPU adapter');
        this._deviceLost = true;
        return null;
      }
      // ★ 2.1 阶段 4：RIFE 的 FP16 compute 需要 shader-f16 特性。
      //   device.features 只反映「已启用」的特性，必须在请求时显式声明；
      //   否则设备支持也用不上，帧插值会永久降级到帧混合。
      // ★ 2.2.2：RIFE 卷积内核自动调优（rife.js ensureConvTune → tuneConvRB）：
      //   - subgroups：候选变体里的 subgroup 广播版本（权重不入 shared）通常最快，
      //     不声明则 device.features 里没有它，调优器会静默跳过整组 sg 变体；
      //   - timestamp-query：调优器用它给每个变体计时（比墙钟轮询少一个数量级
      //     的同步；缺失时 tuneConvRB 自动退回墙钟路径，不影响功能）。
      const requiredFeatures = [];
      try {
        if (adapter.features.has('shader-f16')) requiredFeatures.push('shader-f16');
        if (adapter.features.has('subgroups')) requiredFeatures.push('subgroups');
        if (adapter.features.has('timestamp-query')) requiredFeatures.push('timestamp-query');
      } catch { /* 旧实现没有 features 集合，按不支持处理 */ }
      const desc = {};
      if (requiredFeatures.length) desc.requiredFeatures = requiredFeatures;
      const nextDevice = await adapter.requestDevice(desc);
      // ★ 步骤 3e：捕获 adapter 信息（GPU 算力检测用）
      try {
        const info = adapter.info || {};
        this._adapterInfo = {
          vendorID: info.vendorID || 0,
          deviceID: info.deviceID || 0,
          vendor: info.vendor || '',
          architecture: info.architecture || '',
          device: info.device || '',
          deviceType: info.deviceType || 'cpu',
          description: info.description || '',
        };
      } catch { this._adapterInfo = null; }
      // ★ 2.2.2：把适配器身份挂到 device 上 —— rife.js 的调优缓存以
      //   (vendor, architecture, 输入网格) 为键，只有 device 传进 ensureRT。
      if (this._adapterInfo) {
        try { nextDevice.__hdrAdapterInfo = this._adapterInfo; } catch { /* 只读实现 */ }
      }
      // P0-1：替换引用前释放旧 device（lost 回调 reason='destroyed' 会被忽略）。
      // 放在 await 之后：申请失败时不会把还能用的旧 device 提前弄没。
      const previous = this.device;
      this.device = nextDevice;
      if (previous && previous !== nextDevice) { try { previous.destroy(); } catch {} }
      this._deviceGeneration++;
      this._watchDevice(this.device, this._deviceGeneration);
      this._deviceLost = false;
      return this.device;
    } catch (e) {
      console.error('[HDR Vision] Failed to init WebGPU:', e);
      this._deviceLost = true;
      return null;
    }
  }

  // P1-3：manager 懒创建 —— 图片增强关闭时完全不编译 image shader / pipeline。
  _ensureManagers() {
    if (!this.device || this._deviceLost) return false;
    try {
      // P0-1 兜底：manager 必须与当前 device 同代。任何调用路径漏了拆解时
      // 在这里重建，避免「新 device + 旧渲染器」这种只在真机上出现的组合。
      const stale = (this.videoManager && this.videoManager.device !== this.device)
        || (this.imageManager && this.imageManager.device !== this.device);
      if (stale) this._dropManagers();
      if (!this.videoManager) {
        this.videoManager = new VideoManager(this.device, this._adapterInfo);
        this.videoManager.updateSettings(this.settings);
      }
      if (this.settings?.enhanceImages && !this.imageManager) {
        this.imageManager = new ImageManager(this.device);
        this.imageManager.updateSettings(this.settings);
      }
      return true;
    } catch (e) {
      this._pipelineError = 'resources：' + (e && e.message ? e.message : String(e));
      console.error('[HDR Vision] 渲染资源初始化失败:', e);
      return false;
    }
  }

  // P0-1：为一个 device 注册错误与 lost 监听。首次初始化与 lost 恢复共用，
  // 避免两处逻辑漂移；lost 回调不再只打日志，而是触发恢复流程。
  _watchDevice(device, generation) {
    // P1-8：device 级错误不再由每个 renderer 各自计数（那会让一个坏视频
    // 拖垮同页所有实例）；这里统一记录，超过预算才整体降级。
    // P2-7：计数按时间窗衰减 —— 偶发的驱动抖动不该累积成永久停用。
    const nowMs = () => (typeof performance !== 'undefined' && performance.now
      ? performance.now() : Date.now());
    this._gpuErrorCount = 0;
    this._gpuErrorWindowStart = nowMs();
    // P2-7：每个 device 代际允许一次「延迟重建」自愈
    this._gpuErrorRecoveryUsed = false;
    if (this._gpuErrorRecoveryTimer) {
      clearTimeout(this._gpuErrorRecoveryTimer);
      this._gpuErrorRecoveryTimer = null;
    }
    device.addEventListener?.('uncapturederror', (e) => {
      const msg = e.error?.message || String(e.error);
      // ★ 2.1 诊断：uncaptured error 是异步校验，脱离触发命令 —— 附上当前
      //   渲染状态（RIFE 是否生效 / canvasMode），真机定位用
      let ctxInfo = '';
      try {
        const vm = this.videoManager;
        if (vm && vm.renderers) {
          const v = vm.renderers.values().next().value;
          if (v) {
            ctxInfo = ' rife=' + (v._rifeMidTex ? 'on' : 'off')
              + ' canvasMode=' + (v.settings?.canvasMode || '?')
              + ' src=' + (v.video?.videoWidth || 0) + 'x' + (v.video?.videoHeight || 0);
          }
        }
      } catch {}
      console.warn('[HDR Vision] GPU uncaptured error:', msg, ctxInfo);
      if (generation !== this._deviceGeneration || this._destroyed) return;
      const now = (typeof performance !== 'undefined' ? performance.now() : Date.now());
      if (now - this._gpuErrorWindowStart > GPU_ERROR_WINDOW_MS) {
        this._gpuErrorWindowStart = now;
        this._gpuErrorCount = 0;
      }
      this._gpuErrorCount++;
      if (this._gpuErrorCount >= GPU_ERROR_LIMIT) {
        this._gpuErrorCount = 0;
        this._gpuErrorWindowStart = 0;
        this._onGpuErrorBudgetExceeded(generation);
      }
    });
    device.lost?.then((info) => {
      // 主动 destroy（页面卸载）不需要恢复
      if (info.reason === 'destroyed') return;
      // P1-4：旧 device 的迟到 lost 不能替换当前 device
      if (generation !== this._deviceGeneration || this._destroyed) return;
      this._handleDeviceLost(info);
    });
  }

  // P2-7：错误预算超限后的收敛点。先整体停用（不再向坏管线继续提交绘制），
  // 写 _pipelineError 让 popup 显示 shader_error，再延迟 2s 重建一次管线。
  // 同一 device 代际只自愈一次；再次超限才真正停用到刷新为止。
  _onGpuErrorBudgetExceeded(generation) {
    if (this._destroyed || generation !== this._deviceGeneration) return;
    this._pipelineError = 'runtime：GPU 校验错误过多';
    this.videoManager?.setEnabled(false);
    this.imageManager?.setEnabled(false);
    if (this._gpuErrorRecoveryUsed) {
      console.warn('[HDR Vision] GPU 校验错误再次超限，本次会话不再尝试恢复');
      return;
    }
    this._gpuErrorRecoveryUsed = true;
    console.warn(
      '[HDR Vision] GPU 校验错误超限，已停用增强，' +
      (GPU_ERROR_RECOVERY_DELAY_MS / 1000) + 's 后重建一次管线'
    );
    this._gpuErrorRecoveryTimer = setTimeout(() => {
      this._gpuErrorRecoveryTimer = null;
      // 期间若发生 device lost / 页面卸载，各自路径会接管，这里不再重复恢复
      if (this._destroyed || generation !== this._deviceGeneration || this._deviceLost) return;
      this._gpuErrorCount = 0;
      this._gpuErrorWindowStart = 0;
      this._rebuildRenderers();
    }, GPU_ERROR_RECOVERY_DELAY_MS);
  }

  // P0-1：device lost 后重新申请 device 并重建全部渲染器。
  // 用 _recovering 防止并发恢复；失败时保持 _deviceLost=true，状态上报不再谎报 ACTIVE。
  async _handleDeviceLost(info) {
    if (this._destroyed) return;
    if (this._recovering) {
      console.warn('[HDR Vision] GPU device lost again during recovery:', info.reason, info.message);
      return;
    }
    this._recovering = true;
    console.warn('[HDR Vision] GPU device lost:', info.reason, info.message, '- recovering');
    try {
      // P0-1：启动流程可能正在申请 device，先等它结束再判定 —— 否则两个
      // requestDevice 会相互覆盖，后一次把前一次刚拿到的 device destroy 掉。
      if (this._gpuStartPromise) {
        try { await this._gpuStartPromise; } catch {}
        if (this._destroyed) return;
        // 启动流程已经拿到可用 device 并建好 manager：这次 lost 属于旧 device，
        // 恢复已完成，不必再申请一次。
        if (this.device && !this._deviceLost && this.videoManager?.device === this.device) {
          console.info('[HDR Vision] GPU device already recovered by start path');
          return;
        }
      }
      // 到这里才是真正需要恢复：期间一律视为不可用，getStatus 不再谎报 ACTIVE
      this._deviceLost = true;
      // P0-1：先停掉旧渲染器，避免恢复期间它们继续向失效 device 提交绘制
      this._dropManagers();
      // P1-4 / P2-2：恢复也走统一入口（高性能优先 + 代际标记）
      const newDevice = await this._requestDevice();
      // 阶段一#2：await 期间可能发生 pagehide → destroy()，恢复线程醒来后
      // 必须重新确认状态，否则会复活已销毁的 controller（新建 canvas + GPU 资源泄漏）
      if (this._destroyed) {
        if (newDevice) { try { newDevice.destroy(); } catch {} }
        return;
      }
      if (!newDevice) throw new Error('No GPU device during recovery');
      // 用新 device 重建渲染器（video + image 的 shared 资源与 pipeline 全部重建）
      this._rebuildRenderers();
      console.info('[HDR Vision] GPU device recovered');
    } catch (e) {
      console.error('[HDR Vision] GPU device recovery failed:', e);
      // _deviceLost 保持 true：getStatus 会返回 NO_WEBGPU，不再谎报 ACTIVE
    } finally {
      this._recovering = false;
    }
  }

  // ★ 重建渲染器（HDR 显示状态变化 / 需要重建 pipeline 时）
  _rebuildRenderers() {
    // 第三轮#1：device 处于 lost 态时 device 引用仍非空，但已失效；
    // 此时重建只会产生注定失败的新渲染器与误导日志。P0-1 恢复路径会先把
    // _deviceLost 置 false 再调用本函数，因此不会被此守卫误伤。
    if (!this.device || this._deviceLost) return;
    // P1-3：旧实现只把 destroy 包在 try 里，new/setEnabled 抛错会冒泡但留下半初始化状态。
    // 统一保护：失败时标记 _deviceLost，让 getStatus 不再谎报 ACTIVE，并保留可诊断日志。
    try {
      // P1-6：重建时清空上一轮错误；若新 shader/pipeline 仍失败，异步回调会再次写回。
      this._pipelineError = null;
      // P0-1：统一走 _dropManagers()，避免两处重复的 destroy + 置空逻辑漂移
      this._dropManagers();
      this.videoManager = new VideoManager(this.device);
      // P1-3：图片增强关闭时连 ImageManager 都不建，避免白编译图片管线
      this.imageManager = this.settings?.enhanceImages ? new ImageManager(this.device) : null;
      this.videoManager.updateSettings(this.settings);
      this.imageManager?.updateSettings(this.settings);
      if (this.settings?.enabled) {
        this.videoManager.setEnabled(true);
        if (this.settings.enhanceImages) this.imageManager.setEnabled(true);
      }
    } catch (e) {
      console.warn('[HDR Vision] Renderer rebuild failed:', e);
      // M-状态误报：只置 _deviceLost 会让 getStatus 返回 NO_WEBGPU，把
      // 「shader/pipeline 创建失败」（device 明明可用）误报成「无 WebGPU」，
      // 且 _pipelineError 分支永远到不了。把真实原因写进 _pipelineError，
      // 让 getStatus 优先报 shader_error。
      this._pipelineError = 'rebuild：' + (e && e.message ? e.message : String(e));
      this._deviceLost = true;
    }
  }

  async loadSettings() {
    try {
      // M-迟到覆盖：记录进入时的设置代次。GET_SETTINGS 往返期间若收到
      // SETTINGS_UPDATED（MV3 service worker 冷启动时往返可能很慢，而 popup
      // 保存设置的广播会先到），响应里的值就是旧的，不能再覆盖 this.settings。
      const gen = this._settingsGeneration;
      const response = await chrome.runtime.sendMessage({
        type: MESSAGE_TYPES.GET_SETTINGS,
      });
      if (response?.settings) {
        if (this._settingsGeneration !== gen) {
          // 期间已有更新到达（可能还在 _settingsQueue 里排队）。不覆盖；
          // 等队列排空，保证 _init 继续时 this.settings 已是最新值。
          await this._settingsQueue;
          return;
        }
        this.settings = response.settings;
        this.videoManager?.updateSettings(this.settings);
        this.imageManager?.updateSettings(this.settings);
      }
    } catch (e) {
      console.error('[HDR Vision] Failed to load settings:', e);
    }
  }

  // ★ 2.2.22：本控制器是否运行在顶层文档。旧版只靠 window.top 判定，跨域 iframe
  //   访问 window.top 本身不抛（只有读其属性才抛），但为稳妥仍包 try；测试沙箱
  //   没有 window，按顶层处理以保持原行为。
  _isTopFrame() {
    try {
      if (typeof window === 'undefined') return true;
      return window.top === window;
    } catch {
      return false;
    }
  }

  // ★ 2.2.22：本 frame 是否真的接管了视频（与 getDiagnostics 的 active 同口径：
  //   videoManager.renderers 里存在未销毁且未失败的渲染器）。广告 / 弹层等
  //   iframe 里没有渲染器 —— 它们此前会抢先回一份空诊断。
  _frameOwnsVideo() {
    const vm = this.videoManager;
    const renderers = vm && vm.renderers;
    if (!renderers || typeof renderers.values !== 'function') return false;
    for (const r of renderers.values()) {
      if (r && !r.destroyed && !r.failed) return true;
    }
    return false;
  }

  handleMessage(message, sender, sendResponse) {
    const { type, data } = message;
    switch (type) {
      case MESSAGE_TYPES.SETTINGS_UPDATED:
        this.onSettingsUpdated(data.settings);
        sendResponse({ success: true });
        break;
      case MESSAGE_TYPES.GET_STATUS: {
        // 1.2.39：v 是内容脚本自己所属的扩展版本。扩展重载后页面里的脚本会变成
        //   孤儿，此时 v 与 popup 读到的版本不一致——诊断块靠它区分「脚本旧版」
        //   与「页面真没视频」。
        // ★ 2.2.22：诊断只认「接管了视频的 frame」。内容脚本 all_frames 注入，
        //   popup 的 tabs.sendMessage 不带 frameId 是向同页所有 frame 广播，谁先
        //   sendResponse 谁赢 —— 页面上后加载出来的广告 / 弹层 iframe 没有视频，
        //   却抢先回一份「本页无有效视频」，popup 于是只显示一排「—」。
        //   分级应答：
        //     · 顶层有视频        → 立即回（0ms，最快）
        //     · 子 frame 有视频   → 延后 30ms（顶层也有视频时让顶层先赢）
        //     · 顶层无视频        → 延后 80ms（给接管视频的子 frame 抢答窗口）
        //     · 子 frame 无视频   → 不应答（return false，不占通道）
        //   无视频页面仍由顶层在 80ms 后给出「本页无有效视频」，远小于 popup 的 2s 超时。
        const reply = () => sendResponse({
          status: this.getStatus(),
          diag: this.getDiagnostics(),
          v: this.getScriptVersion(),
        });
        const hasVideo = this._frameOwnsVideo();
        const isTop = this._isTopFrame();
        if (isTop && hasVideo) {
          reply();
          break;
        }
        if (!isTop && !hasVideo) return false;
        setTimeout(() => {
          try { reply(); } catch { /* 弹窗已关 / 页面卸载，忽略 */ }
        }, hasVideo ? 30 : 80);
        break;
      }
      default:
        sendResponse({ error: 'Unknown message type' });
    }
  }

  onSettingsUpdated(settings) {
    // ★ 串行化处理，避免快速连续 toggle 导致并发调用 setEnabled
    // M-迟到覆盖：同步递增代次（在消息到达处，不等队列），loadSettings 的
    // 响应回来时据此判断期间是否已有新设置，避免旧响应覆盖新值。
    this._settingsGeneration++;
    this._settingsQueue = this._settingsQueue.then(() => {
      try {
        this._doUpdateSettings(settings);
      } catch (e) {
        console.warn('[HDR Vision] Settings update error:', e);
      }
    });
  }

  _doUpdateSettings(settings) {
    const wasEnabled = this.settings?.enabled;
    const wasEnhanceImages = this.settings?.enhanceImages;
    this.settings = settings;

    // P1-3：从关闭切到开启时可能还没有 device（初始化阶段刻意不建）。
    if (settings.enabled && (!this.device || this._deviceLost)) {
      if (!navigator.gpu) return;
      this._pipelineError = null;
      // P0-1：_startGpu() 是异步的（申请 device + 异步编译管线）。这里不能只发不等：
      // 恢复完成后必须把当前设置补应用一遍，否则「改设置触发的恢复」会停在
      // _ensureManagers 创建时的那一次 updateSettings 上（并发启动时甚至完全没有）。
      this._startGpu().then(() => this._applySettings()).catch(() => {});
      return;
    }
    if (settings.enabled && !this.videoManager) {
      if (!this._ensureManagers()) return;
    }
    if (settings.enhanceImages && !this.imageManager) this._ensureManagers();

    this.videoManager?.updateSettings(settings);
    this.imageManager?.updateSettings(settings);

    if (settings.enabled && !wasEnabled) {
      this.videoManager?.setEnabled(true);
      if (settings.enhanceImages) this.imageManager?.setEnabled(true);
    } else if (!settings.enabled && wasEnabled) {
      this.videoManager?.setEnabled(false);
      this.imageManager?.setEnabled(false);
    }

    if (settings.enhanceImages && !wasEnhanceImages) {
      this.imageManager?.setEnabled(true);
    } else if (!settings.enhanceImages && wasEnhanceImages) {
      this.imageManager?.setEnabled(false);
    }
  }

  // P0-1：把当前设置补应用到现有 manager（恢复/启动完成后的收敛点）。
  // 幂等：manager 不存在或已销毁时都是空操作。
  _applySettings() {
    if (this._destroyed || !this.settings) return;
    this.videoManager?.updateSettings(this.settings);
    this.imageManager?.updateSettings(this.settings);
    if (!this.settings.enabled) return;
    this.videoManager?.setEnabled(true);
    if (this.settings.enhanceImages) this.imageManager?.setEnabled(true);
  }

  // ★ 1.2.38：GET_STATUS 的只读诊断明细。只汇总已有字段，不触发任何状态变更。
  //   与 getStatus() 分开：前者给「为什么是这个状态」，后者只给状态枚举。
  getScriptVersion() {
    try {
      return chrome?.runtime?.getManifest?.()?.version || '';
    } catch {
      return '';
    }
  }

  getDiagnostics() {
    const vm = this.videoManager;
    const im = this.imageManager;
    const videos = vm && typeof vm.renderers?.values === 'function'
      ? [...vm.renderers.values()] : [];
    const active = videos.find((r) => r && !r.destroyed && !r.failed) || videos[0] || null;
    return {
      // 1.2.39：多视频页面（首页推荐、带预览的播放页）里必须标明这条诊断属于哪个
      //   视频，否则截图回来可能指向另一个渲染器。
      videoIndex: active ? videos.indexOf(active) + 1 : 0,
      videoTotal: videos.length,
      status: this.getStatus(),
      pipelineError: this._pipelineError || '',
      // ★ 面板口径：渲染循环里被 catch 救下的异常。管线错误（建不起来）与渲染错误
      //   是两类：前者一行都画不出来，后者是画到一半抛了。面板分两处显示同一行。
      renderError: (active && active.renderError) || '',
      counts: {
        videos: vm?.detectedVideoCount || 0,
        hdr: vm?.detectedHDRCount || 0,
        crossOrigin: vm?.crossOriginCount || 0,
        drm: vm?.drmProtectedCount || 0,
        codecFailed: vm?.failedCodecCount || 0,
      },
      video: active && typeof active.readDiagnostics === 'function'
        ? active.readDiagnostics()
        : null,
      images: im?.isEnabled ? (im.renderers?.size || 0) : 0,
      // 自动调参账本（§4.6）：applied 展平成 { field: value } 供诊断面板直接展示；
      // previous 保留原值用于「从什么改成什么」。账本缺失（旧脚本 + 新配置边界）报 null。
      autoTune: (() => {
        const at = this.settings?.autoTune;
        if (!at || typeof at !== 'object') return null;
        const applied = {};
        for (const [k, v] of Object.entries(at.applied || {})) {
          applied[k] = (v && typeof v === 'object') ? v.value : v;
        }
        return {
          enabled: at.enabled === true,
          applied,
          previous: at.previous || {},
          // D1 v2：最近一次噪声探针读数（只读展示「源噪声 x → 去噪 y」）。
          //   账本侧没有这个数 —— 决策只用 SW 收到的消息，这里只是留档展示。
          //   整体转发而不是按字段白名单挑：白名单就是字段「静默死亡」的入口
          //   （p90 一度算出来、传进消息、存在渲染器上，最后在这被丢掉）。
          //   p90 之所以要留着：median 与它的差距是「整帧均匀噪声」与「局部污染
          //   （字幕/台标压住小半屏）」的唯一区分手段。
          noise: (active && active._lastNoiseReadout)
            ? { ...active._lastNoiseReadout }
            : null,
        };
      })(),
      // P4-2：依赖断言结果进入诊断，缺文件/改顺序时 popup 能直接看到名字，
      // 不必去翻控制台。正常时为 null，不改变既有消费方行为。
      depsMissing: CONTENT_DEPS_MISSING.length ? CONTENT_DEPS_MISSING.slice() : null,
      // ★ GPU 就绪明细：此前「本页无有效视频」掩盖了 GPU 初始化失败 ——
      //   两种情况在 popup 上完全同形，用户无从分辨。这里把 device 状态、
      //   pipeline 错误与 adapter 描述带出来，popup 据此改文案。
      gpu: {
        initialized: !!this.device && !this._deviceLost,
        lost: !!this._deviceLost,
        pipelineError: this._pipelineError || '',
        adapter: (this._adapterInfo && this._adapterInfo.description) || '',
        // 页面上是否存在 <video> 元素：区分「本页没媒体（懒加载未申请 GPU，
        // 正常）」与「有视频却没初始化 GPU（真故障）」—— 两者此前同显示「未初始化」。
        hasVideoElement: !!document.querySelector('video'),
      },
    };
  }

  getStatus() {
    // HDR 总开关关闭时优先返回 INACTIVE（P1-3 后关闭状态根本没有 device）
    if (this.settings && this.settings.enabled === false) return STATUS.INACTIVE;
    // P0-1：device 已丢失且未恢复成功时，不再谎报 ACTIVE。
    // 无视频页面走 P4-2 按需启动，device 根本没申请过，这不是「不支持 WebGPU」。
    if (!navigator.gpu) return detectBrowserFallback().fallback ? STATUS.FALLBACK_2D : STATUS.NO_WEBGPU;
    // P1-6：shader / pipeline 失败优先于「未激活」，让用户看到真实原因。
    // M-状态误报：也要优先于 _deviceLost —— rebuild 失败同时置了两者，
    // 真实原因是 pipeline 错误，不是「无 WebGPU」（真无 WebGPU 在上面已拦截）。
    if (this._pipelineError) return STATUS.SHADER_ERROR;
    if (this._deviceLost) return STATUS.NO_WEBGPU;

    const vm = this.videoManager;
    const im = this.imageManager;

    // P1-5：按「有效」渲染器计数，自毁/失败的条目不再谎报 ACTIVE
    const hasVideo = vm && [...vm.renderers.values()]
      .some((r) => r && !r.destroyed && !r.failed && r.isRendering);
    const hasImage = im?.isEnabled && [...im.renderers.values()]
      .some((r) => r && !r.destroyed && !r.failed);
    if (hasVideo || hasImage) return STATUS.ACTIVE;
    if (vm && vm.detectedHDRCount > 0 && vm.detectedVideoCount > 0) return STATUS.SOURCE_HDR;
    // P1-5：DRM 受保护内容优先于「跨域」，给用户一个准确的原因
    if (vm && (vm.drmProtectedCount || 0) > 0) return STATUS.DRM_PROTECTED;
    if (vm && (vm.crossOriginCount || 0) > 0) return STATUS.CROSS_ORIGIN;
    if (vm && (vm.failedCodecCount || 0) > 0) return STATUS.CODEC_FAILED;
    if (vm && vm.detectedVideoCount > 0) return STATUS.INACTIVE;
    return STATUS.NO_VIDEO;
  }

  destroy() {
    // P0-1：标记已销毁，lost 回调不再触发恢复
    this._destroyed = true;
    this._gpuStarting = false;
    this._stopMediaWatch();
    // P0-2：逐一移除 _init() 注册的监听并还原 history 补丁
    for (const fn of this._cleanupFns) {
      try { fn(); } catch (e) { console.warn('[HDR Vision] cleanup error:', e); }
    }
    this._cleanupFns = [];
    this._dropManagers();
    // P1-4：释放 device 本身（lost 回调收到 reason='destroyed' 会被忽略）
    try { this.device?.destroy(); } catch {}
    this.device = null;
    // 注意：不清 _gpuStartPromise —— 若启动流程仍在 await，下一轮 _startGpu
    // 会先等它收尾，避免两次 requestDevice 互相覆盖。它自己的 finally 会清空。
    this._kickTimers.forEach(clearTimeout);
    this._kickTimers = [];
    // P2-7：撤销待触发的 GPU 错误自愈，避免销毁后重建渲染器
    if (this._gpuErrorRecoveryTimer) {
      clearTimeout(this._gpuErrorRecoveryTimer);
      this._gpuErrorRecoveryTimer = null;
    }
    pipelineErrorHandler = null;
    // bfcache 恢复时允许重新 init；_destroyed 保持 true 直到 init() 被调用，
    // 确保 destroy 后异步到达的 lost 回调不会误触发恢复
    this.initPromise = null;
    this.isInitialized = false;
  }
}

const controller = new HDRController();

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => controller.init());
} else {
  controller.init();
}

// pagehide 监听已在 controller._init() 内注册并纳入 _cleanupFns，此处不再重复注册

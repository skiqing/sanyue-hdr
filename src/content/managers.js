/*! 卅月 HDR (HDR Vision) · Copyright (c) 2026 卅月 · Source licensed under MIT (see LICENSE) · Name and logo reserved · https://skiqing.github.io/sanyue-hdr/ */
'use strict';
// HDR Vision — managers.js（从 content-script.js 拆出，Phase 3 / P3-4）

class VideoManager {
  constructor(device, adapterInfo) {
    this.device = device;
    this._adapterInfo = adapterInfo || null;
    // P4-1：shared 延迟到知道取帧方式后再建 —— 只预编译真正会用到的那条管线
    this.shared = null;
    this.ready = null;
    this.shaderReady = false;
    this._destroyed = false;
    this.renderers = new Map();
    this.observed = new WeakSet();
    // P2-11：视频纹理预算（快照/直拷路径才分配，external 记 0）
    this._textureBytes = 0;
    this._loggedBudget = false;
    this._budgetRetryTimer = null;
    // iframe 接管（全局显存预算）：已获 SW 全局配额但尚未归还的渲染器 → 字节数。
    // onDestroyed 时归还；clearAll/destroy 兜底清扫。
    this._grantedBytes = new Map();
    this.settings = null;
    this.minArea = 15000;
    this.isEnabled = false;
    this._scanDebounce = null;
    this.intersectionObserver = null;
    this.detectedVideoCount = 0;
    this.detectedHDRCount = 0;
    this.failedCodecCount = 0;
    this.crossOriginCount = 0;
    this.drmProtectedCount = 0;
    // L-计数去重：DRM/跨域视频没有 renderer，_deactivate 对它们是空操作也不
    // unobserve，每次滚入视口都会再走一遍 _activate。不按元素去重的话，
    // 反复滚动一次页面，诊断计数就虚高一次（状态枚举只看 >0 不受影响，
    // 但「N 个跨域视频」的数字会与真实视频数不符）。
    this._countedDRM = new WeakSet();
    this._countedCrossOrigin = new WeakSet();
    this._loggedCodecFail = false;
    this._loggedCrossOrigin = false;
    this._loggedDRM = false;

    this.mutationObserver = new MutationObserver(() => this.scheduleScan());
  }

  // P4-1：只编译当前取帧方式需要的管线；另一条路径等真正用到再补建
  _prepareShared() {
    if (this.shared || !this.device || this._destroyed) return;
    const capturePath = this.settings?.capturePath || 'auto';
    const preferred = (capturePath === 'snapshot' || capturePath === 'copy') ? 'copy' : 'external';
    this.shared = new SharedVideoResources(this.device, preferred);
    this.shared.adapterInfo = this._adapterInfo;
    // P1-4：auto 的两条路径都可能用到（补齐帧 / import 失败降级都会走 copy）。
    // copy 管线提前异步编译，避免第一次遇到 AV1/HEVC 补齐帧时在主线程同步编译造成卡顿。
    const extra = (capturePath === 'auto' && preferred === 'external')
      ? this.shared.preparePath('copy')
      : null;
    this.ready = Promise.all([this.shared.ready, extra]).then(() => {
      if (this._destroyed) return;
      this.shaderReady = true;
      // 编译期间被挡下的视频此时统一纳入扫描
      if (this.isEnabled) this.scan();
    });
  }

  _createIntersectionObserver() {
    if (this.intersectionObserver) {
      this.intersectionObserver.disconnect();
      this.intersectionObserver = null;
    }
    this.intersectionObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const video = entry.target;
          if (entry.isIntersecting) this._activate(video);
          else this._deactivate(video);
        }
      },
      { rootMargin: '200px' }
    );
  }

  _getTier(pixelCount) {
    return pickTier(VIDEO_CONCURRENCY_TIERS, pixelCount);
  }

  // P2-11：按渲染器自报的纹理占用重算总量（不维护增量，避免尺寸变化后漂移）
  _recountTextureBytes() {
    let total = 0;
    for (const r of this.renderers.values()) {
      if (r && typeof r.estimateTextureBytes === 'function') total += r.estimateTextureBytes();
    }
    this._textureBytes = total;
    return total;
  }

  // 预算准入：当前占用 + 新渲染器 ≤ 上限，或页面里还没有任何占用时允许这一个
  // （避免单个 8K 视频因为自身就超预算而永远不被接管）。
  _admitRenderer(renderer) {
    const bytes = typeof renderer.estimateTextureBytes === 'function'
      ? renderer.estimateTextureBytes() : 0;
    if (bytes <= 0) return true;
    const used = this._recountTextureBytes();
    if (used > 0 && used + bytes > getVideoBudgetBytes(this.settings)) return false;
    return true;
  }

  _scheduleBudgetRetry() {
    if (this._budgetRetryTimer) return;
    this._budgetRetryTimer = setTimeout(() => {
      this._budgetRetryTimer = null;
      if (this.isEnabled) this.scheduleScan();
    }, VIDEO_BUDGET_RETRY_MS);
  }

  // iframe 接管（全局显存预算）：向 SW 申请跨 frame 配额。external 路径
  // （estimateTextureBytes = 0）不占配额直接放行；SW 中继故障时回退本地预算
  // 兜底，不因协调器不可用拒绝接管（本地 320MB 仍在起作用）。
  async _requestGlobalBudget(renderer) {
    const bytes = typeof renderer.estimateTextureBytes === 'function'
      ? renderer.estimateTextureBytes() : 0;
    if (bytes <= 0) return true;
    if (!chrome?.runtime?.sendMessage) return true;
    try {
      const res = await chrome.runtime.sendMessage({
        type: MESSAGE_TYPES.VIDEO_BUDGET_REQUEST,
        data: { bytes },
      });
      return !!(res && res.ok);
    } catch (e) {
      console.warn('[HDR Vision] 全局预算中继不可用，回退本地预算:', e);
      return true;
    }
  }

  // 归还全局配额。幂等：Map 里没有该渲染器即空操作（拒绝路径未获配额、
  // 已归还过都不会重复扣减）。
  _releaseGlobalBudget(renderer) {
    if (!this._grantedBytes) this._grantedBytes = new Map();
    const bytes = this._grantedBytes.get(renderer);
    if (bytes == null) return;
    this._grantedBytes.delete(renderer);
    if (!chrome?.runtime?.sendMessage) return;
    chrome.runtime.sendMessage({
      type: MESSAGE_TYPES.VIDEO_BUDGET_RELEASE,
      data: { bytes },
    }).catch(() => {});
  }

  // 预算拒绝：撤掉刚建的渲染器、退回观察队列并留退避时间，3s 后重扫。
  // 单独成方法是为了让「拒绝后不残留观察状态」可被单测直接驱动。
  _rejectForBudget(video, renderer) {
    try { renderer.destroy(); } catch {}
    this.observed.delete(video);
    try { this.intersectionObserver?.unobserve(video); } catch {}
    video.__hdrBudgetUntil = Date.now() + VIDEO_BUDGET_RETRY_MS;
    if (!this._loggedBudget) {
      console.info('[HDR Vision] 视频纹理预算已满，暂不接管该视频');
      this._loggedBudget = true;
    }
    this._scheduleBudgetRetry();
  }

  _countInTier(tier) {
    return countRenderersInTier(this.renderers, tier);
  }

  setEnabled(enabled) {
    if (this.isEnabled === enabled) return;
    this.isEnabled = enabled;

    if (enabled) {
      this._prepareShared();
      // P2-8：全局只启动一个 overlay 检测器
      startNijiPolling();
      this._createIntersectionObserver();
      this.observed = new WeakSet();
      this.renderers.clear();
      this.detectedVideoCount = 0;
      this.detectedHDRCount = 0;
      this.failedCodecCount = 0;
      this.crossOriginCount = 0;
      this.drmProtectedCount = 0;
      this._loggedCodecFail = false;
      this._loggedCrossOrigin = false;
      this._loggedDRM = false;
      // ★ 保护：document.body 可能为空
      const root = document.body || document.documentElement;
      if (root) {
        this.mutationObserver.observe(root, { childList: true, subtree: true });
      }
      this.scan();
    } else {
      this.mutationObserver.disconnect();
      this.clearAll();
      stopNijiPolling();
    }
  }

  updateSettings(settings) {
    const prevMode = this.settings?.hdrSourceMode;
    this.settings = settings;
    this._prepareShared();
    for (const renderer of this.renderers.values()) {
      renderer.updateSettings(settings);
    }
    // ★ HDR 源处理模式变化：之前被跳过的 HDR 视频需要重新纳入扫描
    if (prevMode !== settings.hdrSourceMode) {
      this.observed = new WeakSet();
      this.detectedVideoCount = 0;
      this.detectedHDRCount = 0;
      this.scheduleScan();
    }
  }

  scheduleScan() {
    debouncedScan(this);
  }

  scan() {
    if (!this.isEnabled) return;
    // P4-1：pipeline 还在异步编译时不建渲染器，编译完成后由 ready 回调重新扫描
    if (!this.shaderReady) return;
    // P1-5：SPA 移除 <video> 后 renderer 不会自己消失，定期清扫，避免条目/gpu 资源单调增长
    for (const [el, renderer] of [...this.renderers]) {
      if (!el.isConnected) {
        renderer.destroy();
        this.renderers.delete(el);
        this.observed.delete(el);
      }
    }
    const videos = document.querySelectorAll('video');
    for (const video of videos) {
      if (this.observed.has(video)) continue;
      if (this.renderers.has(video)) continue;
      this._maybeObserve(video);
    }
  }

  _maybeObserve(video) {
    if (!this.isEnabled) return;
    if (this.observed.has(video)) return;
    if (this.renderers.has(video)) return;
    // P2-11：纹理预算退避期内不重复建/拆渲染器
    if (video.__hdrBudgetUntil && Date.now() < video.__hdrBudgetUntil) return;

    if (!video.videoWidth || !video.videoHeight || video.readyState < 2) {
      // ★ 2.1：元数据未到就先锁占位比例（16:9），消除 loadedmetadata 到达时
      //   下方内容整体下跳（详见 stabilizeVideoAspect 注释）。幂等：已锁过不重复。
      stabilizeVideoAspect(video, 16 / 9);
      if (!video.__hdrRetryState) {
        video.__hdrRetryState = { attempts: 0 };
        const retry = () => {
          if (!video.__hdrRetryState) return;
          if (!this.isEnabled) {
            delete video.__hdrRetryState;
            return;
          }
          if (this.observed.has(video) || this.renderers.has(video)) {
            delete video.__hdrRetryState;
            return;
          }
          video.__hdrRetryState.attempts++;
          if (video.__hdrRetryState.attempts > 30) {
            delete video.__hdrRetryState;
            return;
          }
          if (video.videoWidth && video.videoHeight && video.readyState >= 2) {
            delete video.__hdrRetryState;
            // ★ 2.1：元数据已到，用真实比例覆盖占位（16:9 猜错不留误差）
            correctVideoAspect(video);
            this._maybeObserve(video);
          } else {
            setTimeout(retry, 300);
          }
        };
        video.addEventListener('loadedmetadata', retry, { once: true });
        video.addEventListener('loadeddata', retry, { once: true });
        video.addEventListener('canplay', retry, { once: true });
        setTimeout(retry, 300);
      }
      return;
    }

    this.detectedVideoCount++;

    const probe = probeSource(video);
    if (probe.isHDR) this.detectedHDRCount++;

    this.observed.add(video);
    // 源是 HDR 且用户选择「不处理」→ 与旧版行为一致：直接跳过
    if (probe.isHDR && resolveHDRMode(this.settings, probe) === 0 &&
        shouldSkipHDRSource(this.settings)) return;
    if (this.intersectionObserver) {
      this.intersectionObserver.observe(video);
    }
  }

  // iframe 接管后准入含异步全局配额申请 → 本方法整体异步；调用方（观察器回调）
  // 无需 await，内部异常已被 catch 兜底，不会产生未处理拒绝。
  async _activate(video) {
    if (!this.isEnabled) return;
    if (!this.shaderReady) return;
    if (this.renderers.has(video)) return;
    if (!video.videoWidth || !video.videoHeight) return;

    // ★ P1-5：EME 受保护媒体读帧只能拿到黑帧（且不抛错），接管等于整块黑屏。
    if (isDRMProtected(video)) {
      // L-计数去重：同一元素只计一次，滚动重入不重复累加
      if (!this._countedDRM.has(video)) {
        this._countedDRM.add(video);
        this.drmProtectedCount = (this.drmProtectedCount || 0) + 1;
      }
      this.observed.add(video);
      if (!this._loggedDRM) {
        console.info('[HDR Vision] 该视频受 DRM 保护（EME），浏览器不允许读帧，已跳过增强（含 RIFE 帧插值）');
        this._loggedDRM = true;
      }
      return;
    }

    // ★ 跨域视频读不到像素，直接跳过（不建画布、不报错）
    if (!isVideoPixelReadable(video)) {
      // L-计数去重：同一元素只计一次，滚动重入不重复累加
      if (!this._countedCrossOrigin.has(video)) {
        this._countedCrossOrigin.add(video);
        this.crossOriginCount = (this.crossOriginCount || 0) + 1;
      }
      this.observed.add(video);
      if (!this._loggedCrossOrigin) {
        // RIFE 与主管线共享同一条像素读取通道（external copy / 2D 快照 /
        // WebCodecs 读回全部受同一跨域检查约束）—— 跨域视频上帧插值同样
        // 无法生效，这是浏览器安全边界，没有绕过路径。
        console.info('[HDR Vision] 该视频受跨域限制，浏览器禁止读取画面像素，已跳过增强（含 RIFE 帧插值）');
        this._loggedCrossOrigin = true;
      }
      return;
    }

    const probe = probeSource(video);
    if (probe.isHDR && resolveHDRMode(this.settings, probe) === 0 &&
        shouldSkipHDRSource(this.settings)) {
      this.observed.add(video);
      return;
    }

    const pixelCount = video.videoWidth * video.videoHeight;
    if (pixelCount < this.minArea) return;

    const tier = this._getTier(pixelCount);
    if (this._countInTier(tier) >= tier.max) return;

    // iframe 接管：全局配额申请是异步的（SW 中转），同一 video 在等待期间
    // 可能被再次激活 —— 用标记挡住重复建渲染器，_admitAndStart 收尾时清掉。
    if (video.__hdrAdmitting) return;
    video.__hdrAdmitting = true;
    try {
      const renderer = new VideoRenderer(this.shared, video, this.settings);
      if (renderer.failed) {
        // HDR 源被跳过是正常行为；非 HDR 失败才算"这个编码渲染不了"
        if (!renderer.sourceIsHDR) {
          this.failedCodecCount = (this.failedCodecCount || 0) + 1;
          if (!this._loggedCodecFail) {
            console.warn('[HDR Vision] 该视频编码无法建立渲染器（不是 HDR 源）');
            this._loggedCodecFail = true;
          }
        }
        renderer.destroy();
        return;
      }
      renderer.tier = tier;
      renderer.onDestroyed = () => {
        // P1-5：renderer 自毁（GPU 错误/跨域/连续失败）后立刻从管理器移除
        if (this.renderers.get(video) === renderer) this.renderers.delete(video);
        // 播放中途才检测到 EME（encrypted 事件）时，状态也要能报 drm_protected。
        // L-计数去重：记入集合，避免同一元素之后重建 renderer 时再计一次。
        if (renderer.drmProtected && !this._countedDRM.has(video)) {
          this._countedDRM.add(video);
          this.drmProtectedCount = (this.drmProtectedCount || 0) + 1;
        }
        try { this.intersectionObserver?.unobserve(video); } catch {}
        // P2-11：归还后重新统计，等预算的视频可以在下一轮扫描进来
        this._recountTextureBytes();
        // iframe 接管：归还 SW 全局配额（幂等，未获配额时为空操作）
        this._releaseGlobalBudget(renderer);
      };
      // P2-11：纹理预算准入。超限时不接管这个视频（外部纹理路径不受影响），
      // 3s 后重扫；期间若其他视频滚出视口释放了纹理，就能补上。
      if (!this._admitRenderer(renderer)) {
        this._rejectForBudget(video, renderer);
        return;
      }
      // 本地准入通过 → 异步申请全局配额，通过后才真正启用渲染器
      await this._admitAndStart(video, renderer);
    } catch (e) {
      console.warn('[HDR Vision] Failed to activate video renderer:', e);
      delete video.__hdrAdmitting;
    }
  }

  // 全局配额申请通过后启用渲染器；拒绝走与本地预算相同的退避路径
  // （3s 后重扫，期间其他视频滚出视口释放配额即可补上）。
  async _admitAndStart(video, renderer) {
    try {
      if (!await this._requestGlobalBudget(renderer)) {
        this._rejectForBudget(video, renderer);
        return;
      }
      if (typeof renderer.estimateTextureBytes === 'function') {
        const bytes = renderer.estimateTextureBytes();
        if (bytes > 0) this._grantedBytes.set(renderer, bytes);
      }
      this.renderers.set(video, renderer);
      this._recountTextureBytes();
      renderer.startRendering();
    } finally {
      delete video.__hdrAdmitting;
    }
  }

  _deactivate(video) {
    const renderer = this.renderers.get(video);
    if (!renderer) return;
    renderer.destroy();
    this.renderers.delete(video);
  }

  clearAll() {
    for (const renderer of this.renderers.values()) renderer.destroy();
    this.renderers.clear();
    this.observed = new WeakSet();
    this._textureBytes = 0;
    // iframe 接管：渲染器 destroy 会经 onDestroyed 归还配额；这里兜底清扫
    // 任何未走销毁回调的残留（例如构造后、准入完成前被外部清空）。
    if (this._grantedBytes && this._grantedBytes.size) {
      for (const renderer of [...this._grantedBytes.keys()]) {
        this._releaseGlobalBudget(renderer);
      }
    }
    if (this._budgetRetryTimer) {
      clearTimeout(this._budgetRetryTimer);
      this._budgetRetryTimer = null;
    }
    if (this.intersectionObserver) this.intersectionObserver.disconnect();
    if (this._scanDebounce) {
      clearTimeout(this._scanDebounce);
      this._scanDebounce = null;
    }
  }

  destroy() {
    this._destroyed = true;
    this.clearAll();
    if (this.intersectionObserver) {
      this.intersectionObserver.disconnect();
      this.intersectionObserver = null;
    }
    this.mutationObserver.disconnect();
    stopNijiPolling();
    // P1-4：shared GPU 资源不再随 manager 引用丢弃而泄漏
    try { this.shared?.destroy(); } catch {}
  }
}

// ============ 图片渲染器 ============
class ImageManager {
  constructor(device) {
    this.device = device;
    this.shared = new SharedImageResources(device);
    this.renderers = new Map();
    this.pending = new Set();
    this.observed = new WeakSet();
    this.settings = null;
    this.isEnabled = false;
    this._scanDebounce = null;
    this._flushScheduled = false;
    this._pendingBackoff = null;
    this._textureBytes = 0;
    this.intersectionObserver = null;
    this.shaderReady = false;
    this._destroyed = false;

    this.mutationObserver = new MutationObserver(() => this.scheduleScan());

    // P4-1：图片管线异步编译，就绪后再开始扫描/出队
    this.ready = this.shared.ready.then(() => {
      if (this._destroyed) return;
      this.shaderReady = true;
      if (this.isEnabled) {
        this.scan();
        if (this.pending.size) this._scheduleFlush();
      }
    });
  }

  _createIntersectionObserver() {
    if (this.intersectionObserver) {
      this.intersectionObserver.disconnect();
      this.intersectionObserver = null;
    }
    this.intersectionObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const img = entry.target;
          if (entry.isIntersecting) this._queueActivate(img);
          else this._deactivate(img);
        }
      },
      { rootMargin: '400px' }
    );
  }

  _getTier(pixelCount) {
    return pickTier(IMAGE_CONCURRENCY_TIERS, pixelCount);
  }

  _countInTier(tier) {
    return countRenderersInTier(this.renderers, tier);
  }

  _countPendingInTier(tier) {
    let count = 0;
    for (const img of this.pending) {
      if (img.__hdrTier === tier) count++;
    }
    return count;
  }

  setEnabled(enabled) {
    if (this.isEnabled === enabled) return;
    this.isEnabled = enabled;

    if (enabled) {
      this._createIntersectionObserver();
      this.observed = new WeakSet();
      this.renderers.clear();
      this.pending.clear();
      this._flushScheduled = false;
      // ★ 保护：document.body 可能为空
      const root = document.body || document.documentElement;
      if (root) {
        this.mutationObserver.observe(root, { childList: true, subtree: true });
      }
      this.scan();
    } else {
      this.mutationObserver.disconnect();
      this.clearAll();
    }
  }

  updateSettings(settings) {
    this.settings = settings;
    for (const renderer of this.renderers.values()) {
      renderer.updateSettings(settings);
    }
  }

  scheduleScan() {
    debouncedScan(this);
  }

  scan() {
    if (!this.isEnabled) return;
    // P4-1：管线未就绪时先不建渲染器，ready 回调会重新扫描
    if (!this.shaderReady) return;
    // P1-5：清扫已从 DOM 移除的图片渲染器
    for (const [el, renderer] of [...this.renderers]) {
      if (!el.isConnected) {
        renderer.destroy();
        this.renderers.delete(el);
        this.pending.delete(el);
        this.observed.delete(el);
      }
    }
    const images = document.querySelectorAll('img');
    for (const img of images) {
      if (this.observed.has(img)) continue;
      if (!img.complete) {
        // P2-10：未加载完的图片每次 scan 都挂一个 load 监听 → 图片站高频 DOM 变更时
        // 同一张图会堆积几十个回调（且 onerror 时永不释放）。改成一次性挂钩。
        if (!img.__hdrLoadHooked) {
          img.__hdrLoadHooked = true;
          img.addEventListener('load', () => {
            // 加载失败时允许后续 scan 重新挂钩（例如站点替换了 src）
            img.__hdrLoadHooked = false;
            if (this.isEnabled) this._maybeObserve(img);
          }, { once: true });
          img.addEventListener('error', () => {
            img.__hdrLoadHooked = false;
          }, { once: true });
        }
        continue;
      }
      // 已 complete 但没有尺寸 = 坏图/空 src，无需挂钩
      if (!img.naturalWidth) continue;
      this._maybeObserve(img);
    }
  }

  _maybeObserve(img) {
    if (!this.isEnabled) return;
    if (this.observed.has(img)) return;
    if (!img.naturalWidth || !img.naturalHeight) return;

    const pixelCount = img.naturalWidth * img.naturalHeight;
    if (pixelCount < IMAGE_MIN_PIXELS) return;

    const src = img.currentSrc || img.src || '';
    if (src.startsWith('data:image/svg')) return;

    this.observed.add(img);
    if (this.intersectionObserver) this.intersectionObserver.observe(img);
  }

  _queueActivate(img) {
    if (!this.isEnabled) return;
    if (this.renderers.has(img)) return;
    if (this.pending.has(img)) return;

    const pixelCount = img.naturalWidth * img.naturalHeight;
    const tier = this._getTier(pixelCount);

    if (this._countInTier(tier) + this._countPendingInTier(tier) >= tier.max) return;

    img.__hdrTier = tier;
    this.pending.add(img);
    this._scheduleFlush();
  }

  _scheduleFlush() {
    if (this._flushScheduled) return;
    this._flushScheduled = true;
    requestAnimationFrame(() => {
      this._flushScheduled = false;
      this._flushPending();
    });
  }

  _flushPending() {
    // P4-1：管线未就绪时不建渲染器；pending 保留，ready 回调会重新出队
    if (!this.shaderReady) return;
    const before = this.pending.size;
    let processed = 0;
    for (const img of this.pending) {
      if (processed >= IMAGE_BATCH_PER_FRAME) break;
      if (!this.isEnabled) {
        this.pending.clear();
        return;
      }
      if (!img.isConnected || this.renderers.has(img)) {
        this.pending.delete(img);
        continue;
      }
      const pixelCount = img.naturalWidth * img.naturalHeight;
      const tier = this._getTier(pixelCount);
      if (this._countInTier(tier) >= tier.max) continue;

      // P2-3：总显存预算，避免 >4MP tier 允许多张 8K 图吃掉 1GB+
      const scale = Math.min(Math.max(this.settings?.renderScale ?? 1, 0.25), 1);
      const bytes = Math.round(pixelCount * scale * scale * 4);
      if (this._textureBytes > 0 && this._textureBytes + bytes > getImageBudgetBytes(this.settings)) {
        continue;
      }

      try {
        const renderer = new ImageRenderer(this.shared, img, this.settings);
        if (renderer.failed) {
          renderer.destroy();
          this.pending.delete(img);
          continue;
        }
        renderer.tier = tier;
        renderer._budgetBytes = bytes;
        renderer.onDestroyed = () => {
          // P1-5 + P2-3：自毁时清条目并归还显存预算
          if (this.renderers.get(img) === renderer) this.renderers.delete(img);
          this._textureBytes = Math.max(0, this._textureBytes - (renderer._budgetBytes || 0));
          try { this.intersectionObserver?.unobserve(img); } catch {}
        };
        this._textureBytes += bytes;
        this.renderers.set(img, renderer);
        renderer._render();
        this.pending.delete(img);
        processed++;
      } catch (e) {
        this.pending.delete(img);
      }
    }
    if (this.pending.size === 0 || !this.isEnabled) return;
    // P2-1：tier/预算全部阻塞时退避，避免 requestAnimationFrame 60Hz 空转
    if (processed > 0 || this.pending.size !== before) {
      this._scheduleFlush();
    } else {
      if (this._pendingBackoff) clearTimeout(this._pendingBackoff);
      this._pendingBackoff = setTimeout(() => {
        this._pendingBackoff = null;
        if (this.isEnabled) this._scheduleFlush();
      }, IMAGE_PENDING_BACKOFF_MS);
    }
  }

  _deactivate(img) {
    const renderer = this.renderers.get(img);
    if (!renderer) {
      this.pending.delete(img);
      return;
    }
    renderer.destroy();
    this.renderers.delete(img);
  }

  clearAll() {
    for (const renderer of this.renderers.values()) renderer.destroy();
    this.renderers.clear();
    this.pending.clear();
    this.observed = new WeakSet();
    this._flushScheduled = false;
    this._textureBytes = 0;
    if (this._pendingBackoff) {
      clearTimeout(this._pendingBackoff);
      this._pendingBackoff = null;
    }
    if (this.intersectionObserver) this.intersectionObserver.disconnect();
    if (this._scanDebounce) {
      clearTimeout(this._scanDebounce);
      this._scanDebounce = null;
    }
  }

  destroy() {
    this._destroyed = true;
    this.clearAll();
    if (this.intersectionObserver) {
      this.intersectionObserver.disconnect();
      this.intersectionObserver = null;
    }
    this.mutationObserver.disconnect();
    // P1-4：图片 shared 资源随 manager 一起释放
    try { this.shared?.destroy(); } catch {}
  }
}

// ============ 主控制器 ============

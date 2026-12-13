'use strict';
// HDR Vision — renderers-image.js（M-1 / 1.6.8：从 renderers.js 按 class 拆出）
//
// 为什么按 class 拆、不按方法拆：这个仓库有近 20 处测试按「缩进 2 空格 + 方法名」
// 定位方法体（extractClassMethod / methodOf）。把方法搬进 `Object.assign(proto, {...})`
// 会让这批断言一起失效 —— 1.3.29 抽 buildDiagRows 曾因此连锁 20 项失败。
// class 边界是天然的、测试已经在用的分割线：拆它不改任何一条断言。
//
// 依赖 manifest 顺序：本文件在 renderers.js 之后加载，复用那边的模块级常量
// （UF_* 下标别名、PACE_*、EXTERNAL_RETRY_*）与 scaleForSize()。
// classic script 共享 global lexical scope，所以这些 `const` 直接可见。

class ImageRenderer {
  constructor(shared, image, settings) {
    this.shared = shared;
    this.device = shared.device;
    this.image = image;
    this.settings = settings;
    this.canvas = null;
    this.context = null;
    this.uniformBuffer = null;
    this.texture = null;
    this.canvasFormat = null;
    this.pipeline = null;
    this.container = null;
    this.resizeObserver = null;
    this.failed = false;
    this.destroyed = false;
    this.isFetching = false;
    // M-图片竞态：isFetching 期间到来的渲染请求（换 src / resize）会被挡掉，
    // 记一个待渲染标记，fetch 结束后补一次渲染，否则新图会一直停在隐藏态。
    this._pendingRender = false;
    this.tier = null;
    this.lastRenderedSrc = null;
    this._drawUniformData = null;
    this._drawBindGroup = null;
    this._drawBindGroupTexture = null;
    // P1-7：画布被站点移除时恢复原图片
    this._canvasWatchTimer = null;
    this._canvasMissingCount = 0;
    // P2-12：同视频端 —— 恢复时写回站点原本的 opacity，而不是硬编码 '1'
    this._originalOpacity = null;
    this._opacitySaved = false;
    this._positionAcquired = false;

    this._onImageLoad = () => {
      if (this.destroyed || this.failed) return;
      const newSrc = this.image.currentSrc || this.image.src;
      if (newSrc === this.lastRenderedSrc) return;
      this._updateCanvasSize();
      this._render();
    };

    this._setup();
  }

  _setup() {
    const image = this.image;
    const container = image.parentElement || document.body;
    this.container = container;

    this.canvas = document.createElement('canvas');
    this.canvas.className = '__extension_hdrimagecanvas';
    Object.assign(this.canvas.style, {
      position: 'absolute',
      pointerEvents: 'none',
      // ★ 必须与同级弹幕/字幕层处于同一层级（0），靠 DOM 顺序压在原视频之上；
      //   若设成 1 会盖住播放器后插入的弹幕层（斗鱼/B站都会中招）
      zIndex: '0',
    });

    this._positionAcquired = acquireRelativeContainer(container);

    image.insertAdjacentElement('afterend', this.canvas);
    this.context = this.canvas.getContext('webgpu');
    if (!this.context) {
      this.failed = true;
      this._cleanupCanvas();
      return;
    }

    this._configureCanvas();
    if (!this.pipeline) {
      this.failed = true;
      this._cleanupCanvas();
      return;
    }

    this._createUniformBuffer();
    this._updateCanvasSize();

    this.resizeObserver = new ResizeObserver(() => {
      this._updateCanvasSize();
      this._render();
    });
    this.resizeObserver.observe(image);

    image.addEventListener('load', this._onImageLoad);
    this._startCanvasWatch();
  }

  // ★ P1-7 + 1.2.26：与视频端同构。元素被站点替换时直接 _fail 让 manager 清理，
  //   画布单独被删时先恢复原图可见，插回后再隐藏，避免中间的空窗黑图。
  _startCanvasWatch() {
    if (this._canvasWatchTimer) return;
    this._canvasWatchTimer = setInterval(() => {
      if (this.destroyed || this.failed || !this.canvas || !this.image) return;

      if (!this.image.isConnected) {
        console.info('[HDR Vision] 图片元素已被站点替换，等待重新扫描');
        this._fail();
        return;
      }

      if (this.canvas.isConnected) {
        this._canvasMissingCount = 0;
        if (this._canvasWasMissing && this._opacitySaved) this.image.style.opacity = '0';
        this._canvasWasMissing = false;
        return;
      }

      if (!this._canvasWasMissing && this._opacitySaved) {
        this.image.style.opacity = this._originalOpacity;
      }
      this._canvasWasMissing = true;
      this._canvasMissingCount++;
      if (this._canvasMissingCount <= 2) {
        this.image.insertAdjacentElement('afterend', this.canvas);
        this._updateCanvasSize();
        this._draw();
        if (this.canvas.isConnected) {
          this._canvasMissingCount = 0;
          if (this._opacitySaved) this.image.style.opacity = '0';
          this._canvasWasMissing = false;
        }
      } else {
        console.warn('[HDR Vision] 图片增强画布被反复移除，恢复原图片');
        this._fail();
      }
    }, 1000);
  }

  _stopCanvasWatch() {
    if (this._canvasWatchTimer) {
      clearInterval(this._canvasWatchTimer);
      this._canvasWatchTimer = null;
    }
  }

  _cleanupCanvas() {
    if (this.canvas && this.canvas.parentElement) {
      this.canvas.parentElement.removeChild(this.canvas);
    }
    this.canvas = null;
    if (this._positionAcquired) {
      releaseRelativeContainer(this.container);
      this._positionAcquired = false;
    }
  }

  _configureCanvas() {
    // P1-1：与视频一致尊重「输出画布」设置，不能只看显示器能力
    const wantHDR = HDR_DISPLAY_AVAILABLE && this.settings?.canvasMode !== 'sdr';
    if (wantHDR) {
      try {
        this.context.configure({
          device: this.device,
          format: 'rgba16float',
          toneMapping: { mode: 'extended' },
          alphaMode: 'premultiplied',
        });
        this.canvasFormat = 'rgba16float';
        this.pipeline = this.shared.getPipeline(this.canvasFormat);
        if (this.pipeline) return;
      } catch (e) {
        console.warn('[HDR Vision] Image HDR configure failed:', e);
      }
    }

    try {
      const format = navigator.gpu.getPreferredCanvasFormat();
      this.context.configure({
        device: this.device,
        format: format,
        alphaMode: 'premultiplied',
      });
      this.canvasFormat = format;
      this.pipeline = this.shared.getPipeline(this.canvasFormat);
    } catch (e) {
      console.error('[HDR Vision] Image canvas configure failed:', e);
      this.canvasFormat = null;
      this.pipeline = null;
    }
  }

  _createUniformBuffer() {
    this.uniformBuffer = createUniformBuffer(this.device);
  }

  _computeUV() {
    const img = this.image;
    const rect = img.getBoundingClientRect();
    const lw = rect.width;
    const lh = rect.height;
    const nw = img.naturalWidth;
    const nh = img.naturalHeight;
    if (!lw || !lh || !nw || !nh) {
      return { scaleX: 1, scaleY: 1, offsetX: 0, offsetY: 0 };
    }
    let objectFit = 'fill';
    try {
      objectFit = window.getComputedStyle(img).objectFit || 'fill';
    } catch (e) { debugWarn('renderers/_computeUV', e); }

    if (objectFit === 'cover') {
      const s = Math.max(lw / nw, lh / nh);
      const scaledW = nw * s;
      const scaledH = nh * s;
      const offX = Math.max(0, (scaledW - lw) / 2);
      const offY = Math.max(0, (scaledH - lh) / 2);
      return {
        scaleX: lw / scaledW,
        scaleY: lh / scaledH,
        offsetX: offX / scaledW,
        offsetY: offY / scaledH,
      };
    }
    if (objectFit === 'none') {
      const offX = Math.max(0, (nw - lw) / 2);
      const offY = Math.max(0, (nh - lh) / 2);
      return {
        scaleX: Math.min(nw, lw) / nw,
        scaleY: Math.min(nh, lh) / nh,
        offsetX: offX / nw,
        offsetY: offY / nh,
      };
    }
    if (objectFit === 'contain') {
      // P2-4：contain 的留白区必须透明，UV 范围为负偏移 + 放大
      const s = Math.min(lw / nw, lh / nh);
      const scaledW = nw * s;
      const scaledH = nh * s;
      const offX = Math.max(0, (lw - scaledW) / 2);
      const offY = Math.max(0, (lh - scaledH) / 2);
      return {
        scaleX: lw / scaledW,
        scaleY: lh / scaledH,
        offsetX: -offX / scaledW,
        offsetY: -offY / scaledH,
      };
    }
    return { scaleX: 1, scaleY: 1, offsetX: 0, offsetY: 0 };
  }

  _getTextureSize() {
    const image = this.image;
    const nw = image.naturalWidth;
    const nh = image.naturalHeight;
    if (!nw || !nh) return { width: 0, height: 0 };
    const scale = scaleForSize(this.settings, nw, nh);

    if (scale >= 1.0) return { width: nw, height: nh };
    return {
      width: Math.max(1, Math.round(nw * scale)),
      height: Math.max(1, Math.round(nh * scale)),
    };
  }

  _getCanvasBackingSize() {
    const image = this.image;
    const nw = image.naturalWidth;
    const nh = image.naturalHeight;
    if (!nw || !nh) return { width: 0, height: 0 };
    // P2-4：canvas 覆盖的是元素盒，backing size 应按元素尺寸计算，
    // 否则 contain 时会出现「用小纹理拉伸到元素盒」的模糊。
    const rect = image.getBoundingClientRect();
    const visW = rect.width || nw;
    const visH = rect.height || nh;
    const scale = scaleForSize(this.settings, visW, visH);

    if (scale >= 1.0) {
      return {
        width: Math.max(1, Math.round(visW)),
        height: Math.max(1, Math.round(visH)),
      };
    }
    return {
      width: Math.max(1, Math.round(visW * scale)),
      height: Math.max(1, Math.round(visH * scale)),
    };
  }

  _updateCanvasSize() {
    const image = this.image;
    if (!image.naturalWidth || !image.naturalHeight) return;
    if (!this.canvas || !this.container) return;

    const imgRect = image.getBoundingClientRect();
    const containerRect = this.container.getBoundingClientRect();

    const displayWidth = imgRect.width;
    const displayHeight = imgRect.height;
    const left = imgRect.left - containerRect.left;
    const top = imgRect.top - containerRect.top;

    this.canvas.style.left = `${Math.round(left)}px`;
    this.canvas.style.top = `${Math.round(top)}px`;
    this.canvas.style.width = `${Math.round(displayWidth)}px`;
    this.canvas.style.height = `${Math.round(displayHeight)}px`;

    const { width, height } = this._getCanvasBackingSize();
    if (width > 0 && height > 0 &&
        (this.canvas.width !== width || this.canvas.height !== height)) {
      this.canvas.width = width;
      this.canvas.height = height;
      this._configureCanvas();
    }
  }

  updateSettings(settings) {
    // P0-3 / P1-1：canvasMode 变化必须重新 configure；renderScale 变化已在
    // _updateCanvasSize() 中按新值重算画布尺寸。
    const prevCanvasMode = this.settings?.canvasMode;
    this.settings = settings;
    if (prevCanvasMode !== settings.canvasMode) this._configureCanvas();
    this._updateCanvasSize();
    this._render();
  }

  _createTexture(width, height) {
    if (this.texture && this.texture.width === width && this.texture.height === height) return;
    if (this.texture) {
      try { this.texture.destroy(); } catch (e) { debugWarn('renderers/_createTexture', e); }
    }
    this.texture = this.device.createTexture({
      size: [width, height, 1],
      format: 'rgba8unorm',
      usage:
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_DST |
        GPUTextureUsage.RENDER_ATTACHMENT,
    });
  }

  async _render() {
    if (this.failed || this.destroyed) return;
    if (!this.device || !this.pipeline || !this.canvas || !this.context) return;
    if (this.isFetching) {
      this._pendingRender = true;
      return;
    }

    const image = this.image;
    if (!image.naturalWidth || !image.naturalHeight) return;

    const src = image.currentSrc || image.src;
    if (!src) return;

    const naturalW = image.naturalWidth;
    const naturalH = image.naturalHeight;
    const { width, height } = this._getTextureSize();
    if (!width || !height) return;
    const needsResize = width !== naturalW || height !== naturalH;

    const isSameOrigin = isSameOriginUrl(src);
    const hasCrossOrigin =
      image.crossOrigin === 'anonymous' || image.crossOrigin === 'use-credentials';
    const canUploadDirectly = isSameOrigin || hasCrossOrigin;

    if (canUploadDirectly && !needsResize) {
      this._createTexture(width, height);
      try {
        this.device.queue.copyExternalImageToTexture(
          { source: image, flipY: false, premultipliedAlpha: false },
          { texture: this.texture, premultipliedAlpha: false },
          [width, height]
        );
        this._draw();
        this.lastRenderedSrc = src;
        return;
      } catch (e) { debugWarn('renderers/_render', e); }  // 拿不到外部纹理就走下面的快照路径
    }

    this._renderViaBitmap(width, height, canUploadDirectly);
  }

  async _renderViaBitmap(targetW, targetH, canUploadDirectly) {
    if (this.isFetching || this.failed || this.destroyed) return;
    this.isFetching = true;

    const image = this.image;
    const src = image.currentSrc || image.src;
    const naturalW = image.naturalWidth;
    const naturalH = image.naturalHeight;
    const needsResize = targetW !== naturalW || targetH !== naturalH;

    try {
      let bitmap = null;
      if (canUploadDirectly) {
        try {
          const opts = { premultiplyAlpha: 'none', colorSpaceConversion: 'none' };
          if (needsResize) {
            opts.resizeWidth = targetW;
            opts.resizeHeight = targetH;
            opts.resizeQuality = 'high';
          }
          bitmap = await createImageBitmap(image, opts);
        } catch { bitmap = null; }
      }

      if (!bitmap) {
        const response = await fetch(src, { mode: 'cors', credentials: 'omit' });
        if (!response.ok) throw new Error('fetch ' + response.status);
        const blob = await response.blob();
        const opts = { premultiplyAlpha: 'none', colorSpaceConversion: 'none' };
        if (needsResize) {
          opts.resizeWidth = targetW;
          opts.resizeHeight = targetH;
          opts.resizeQuality = 'high';
        }
        bitmap = await createImageBitmap(blob, opts);
      }

      if (this.failed || this.destroyed || this.image !== image) {
        bitmap.close();
        return;
      }
      const currentSrc = image.currentSrc || image.src;
      if (currentSrc !== src) {
        bitmap.close();
        return;
      }
      // P1-4：await 期间窗口 resize 会改变目标尺寸，而新渲染被 isFetching 挡住，
      // 旧任务醒来后若仍用旧尺寸写纹理会导致拉伸/错位。尺寸不一致则丢弃本次结果。
      const nowSize = this._getTextureSize();
      if (nowSize.width !== targetW || nowSize.height !== targetH) {
        bitmap.close();
        return;
      }

      this._createTexture(targetW, targetH);
      this.device.queue.copyExternalImageToTexture(
        { source: bitmap, flipY: false, premultipliedAlpha: false },
        { texture: this.texture, premultipliedAlpha: false },
        [targetW, targetH]
      );
      bitmap.close();
      this._draw();
      this.lastRenderedSrc = src;
    } catch (e) {
      this._fail();
    } finally {
      this.isFetching = false;
      // M-图片竞态：fetch 期间到来的渲染请求（换图 / resize / 设置变更）刚才被
      // isFetching 挡掉。三个丢弃分支（元素更换 / src 变化 / 目标尺寸变化）以及
      // 请求被挡两种情况都统一在这里补渲染；补渲染自身是异步的，若期间又有新
      // 请求会再次置位 _pendingRender，不会丢。
      if (this._pendingRender) {
        this._pendingRender = false;
        if (!this.failed && !this.destroyed) {
          Promise.resolve(this._render()).catch(() => {});
        }
      }
    }
  }

  _draw() {
    if (this.failed || this.destroyed) return;
    try {
      const { width: canvasW, height: canvasH } = this._getCanvasBackingSize();
      if (!canvasW || !canvasH) return;
      const uv = this._computeUV();
      // 复用 uniform 数组与绑定组：图片静态渲染，纹理/uniform buffer 在生命周期内不变
      if (!this._drawUniformData) this._drawUniformData = new Float32Array(UNIFORM_FLOATS);
      const data = this._drawUniformData;
      const texelW = 1.0 / canvasW;
      const texelH = 1.0 / canvasH;
      const lutReady = this.shared.toneLut.update(this.settings.bt2446a, this.settings.shadowDetail);
      computeUniformData(
        this.settings, canvasW, canvasH, texelW, texelH, 0, uv, data,
        {
          outputIsHDR: this.canvasFormat === 'rgba16float',
          outputLinear: this.canvasFormat === 'rgba16float' &&
            this.settings?.canvasEncoding === 'linear',
          lutReady,
        }
      );
      this.device.queue.writeBuffer(this.uniformBuffer, 0, data);

      if (!this._drawBindGroup || this._drawBindGroupTexture !== this.texture) {
        this._drawBindGroup = this.device.createBindGroup({
          layout: this.shared.bindGroupLayout,
          entries: [
            { binding: 0, resource: this.texture.createView() },
            { binding: 1, resource: this.shared.sampler },
            { binding: 2, resource: { buffer: this.uniformBuffer } },
            { binding: 3, resource: this.shared.toneLut.view },
            { binding: 4, resource: this.shared.toneLut.sampler },
          ],
        });
        this._drawBindGroupTexture = this.texture;
      }
      const bindGroup = this._drawBindGroup;

      const commandEncoder = this.device.createCommandEncoder();
      const textureView = this.context.getCurrentTexture().createView();
      const renderPass = commandEncoder.beginRenderPass({
        colorAttachments: [
          {
            view: textureView,
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
          },
        ],
      });
      renderPass.setPipeline(this.pipeline);
      renderPass.setBindGroup(0, bindGroup);
      renderPass.draw(3);
      renderPass.end();
      this.device.queue.submit([commandEncoder.finish()]);

      // P2-12：首次隐藏前记录站点原值（每帧都会走到这里，只记一次）
      if (!this._opacitySaved) {
        this._originalOpacity = this.image.style.opacity;
        this._opacitySaved = true;
      }
      this.image.style.opacity = '0';
    } catch (e) {
      this._fail();
    }
  }

  _fail() {
    if (this.destroyed) return;
    this.failed = true;
    // P1-2：失败必须走完整销毁。只有 destroy() 会回调 onDestroyed，
    //   而 manager 靠它归还 _textureBytes 与 tier 名额、并把条目移出 renderers。
    //   旧实现只置 failed + 恢复 opacity，renderer 会永久占着预算 → 预算耗尽后整页不再增强。
    this.destroy();
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this._stopCanvasWatch();
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
    if (this.image) {
      this.image.removeEventListener('load', this._onImageLoad);
      // P2-12：只还原我们改过的 opacity
      if (this._opacitySaved) {
        this.image.style.opacity = this._originalOpacity;
        this._opacitySaved = false;
        this._originalOpacity = null;
      }
    }
    if (this.texture) {
      try { this.texture.destroy(); } catch (e) { debugWarn('renderers/destroy', e); }
      this.texture = null;
    }
    this._drawBindGroup = null;
    this._drawBindGroupTexture = null;
    this._drawUniformData = null;
    if (this.canvas && this.canvas.parentElement) {
      this.canvas.parentElement.removeChild(this.canvas);
    }
    this.canvas = null;
    this.context = null;
    // 1.6.4（T-3）：与 VideoRenderer 同口径 —— GPUBuffer 必须显式 destroy
    releaseUniformBuffer(this, 'renderers/destroy');
    if (this._positionAcquired) {
      releaseRelativeContainer(this.container);
      this._positionAcquired = false;
    }
    this.image = null;
    this.container = null;
    // P1-5：通知 manager 清条目（含 _fail() 之后的失效渲染器）
    const cb = this.onDestroyed;
    this.onDestroyed = null;
    if (typeof cb === 'function') {
      try { cb(this); } catch (e) { console.warn('[HDR Vision] image onDestroyed error:', e); }
    }
  }
}


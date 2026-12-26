/*! 卅月 HDR (HDR Vision) · Copyright (c) 2026 卅月 · Source licensed under MIT (see LICENSE) · Name and logo reserved · https://skiqing.github.io/sanyue-hdr/ */
'use strict';
// HDR Vision — tone-lut.js（从 content-script.js 拆出，Phase 3 / P3-4）

class ToneLutManager {
  constructor(device, size) {
    this.device = device;
    this.size = size || LUT_SIZE;
    // V1.2.4：纹理 6 行（与 HdrToneMath.DUAL_ROWS 一致）
    this.rows = (typeof HdrToneMath !== 'undefined' && HdrToneMath.DUAL_ROWS) || 6;
    this.fingerprint = null;
    this.texture = device.createTexture({
      size: [this.size, this.rows, 1],
      format: 'r16float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    this.sampler = device.createSampler({
      magFilter: 'linear',
      minFilter: 'linear',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
    });
    // 纹理整个生命周期不变，view 只需建一次；external 路径每帧都要新建 bindGroup，
    // 复用 view 可避免每帧一次 GPU 对象分配。
    this.view = this.texture.createView();
    // 缓存上次指纹的输入：对象引用 + 目标值，参数未变时连字符串拼接都省掉
    this._lastBt = null;
    this._lastW = NaN;
    this._lastM = NaN;
    // 观感增强（2.0）：平滑后的映射强度与上次烘焙值；strength≈0 时走默认 dual 曲线
    this._smoothedStrength = 0;
    this._curveId = 'dual';
  }

  update(bt) {
    if (typeof HdrToneMath === 'undefined') return false;
    const w = bt && bt.targetWhite;
    const m = bt && bt.targetMid;
    // 每帧热路径：settings 对象与两个目标值都没变，直接命中（external 路径每帧调用）
    if (this.fingerprint !== null && bt === this._lastBt &&
        w === this._lastW && m === this._lastM) return true;
    // 观感增强：时间平滑迟滞（升 2 帧 / 降 8 帧收敛），<1% 视为不变
    const perception = (bt && bt.perception) || {};
    const targetStrength = Math.min(Math.max(Number(perception.strength) || 0, 0), 1);
    this._smoothedStrength = HdrToneMath.smoothStrength(this._smoothedStrength, targetStrength);
    // 有效强度四舍五入到 1% 粒度参与指纹：变化小于阈值时指纹不变、LUT 缓存命中
    const effectiveBt = (targetStrength > 0 || this._smoothedStrength > 0)
      ? Object.assign({}, bt, {
        perception: {
          strength: this._smoothedStrength,
          envBrightness: Math.min(Math.max(perception.envBrightness == null ? 50 : perception.envBrightness, 0), 100),
        },
      })
      : bt;
    // ★ 阶段 3：基础曲线选择（bt2446a→dual, bt2394→bt2394, aces→aces）
    this._curveId = this._smoothedStrength >= 0.005 ? 'perception' : HdrToneMath.baseCurveKey(bt);
    const fp = HdrToneMath.lutFingerprint(effectiveBt, this._curveId);
    if (fp === this.fingerprint) {
      this._lastBt = bt;
      this._lastW = w;
      this._lastM = m;
      return true;
    }
    const data = HdrToneMath.buildDualLut(effectiveBt, this.size, this._curveId);
    try {
      this.device.queue.writeTexture(
        { texture: this.texture },
        data,
        { bytesPerRow: this.size * 2, rowsPerImage: this.rows },
        { width: this.size, height: this.rows }
      );
      this.fingerprint = fp;
      this._lastBt = bt;
      this._lastW = w;
      this._lastM = m;
      return true;
    } catch (e) {
      console.warn('[HDR Vision] LUT 上传失败，本次跳过色调映射:', e);
      this.fingerprint = null;
      this._lastBt = null;
      this._lastW = NaN;
      this._lastM = NaN;
      this._smoothedStrength = 0;
      this._curveId = 'dual';
      return false;
    }
  }

  // P1-4：shared 资源随重建/bfcache 一起释放，避免 device 仍存活时累积纹理。
  destroy() {
    try { this.texture?.destroy(); } catch {}
    this.texture = null;
    this.view = null;
    this.sampler = null;
    this.fingerprint = null;
    this._lastBt = null;
    this._smoothedStrength = 0;
    this._curveId = 'dual';
  }
}

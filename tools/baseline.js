#!/usr/bin/env node
/**
 * 画质基线：把一组固定场景渲染成图 + 数值指纹，作为后续任何改动的比对面。
 *
 * 为什么需要它：画质链路上叠了四层（deband / CAS / 主 base / 1px 探针），
 * 频段互相咬，改一个常数经常悄悄碰坏另一个。没有基线时只能靠肉眼「感觉」，
 * 而肉眼分不出 2% 的差异 —— 于是一个改动是「变好了」还是「碰坏了别处」永远说不清。
 *
 * 两种用法：
 *   node tools/baseline.js --tag 1.3.22          抓一份基线（出图 + 指纹 + 指针）
 *   node tools/baseline.js --check               与 current.json 指向的基线比对
 *   node tools/baseline.js --check --tag 1.3.21  指定要比的基线
 *   node tools/baseline.js --list                列出场景与档位
 *
 * 产物：
 *   tools/baseline/<tag>/<档位>__<场景>.png     8bit，用来看
 *   tools/baseline/<tag>/<档位>__<场景>.raw16   16bit 定点（×4096），用来比
 *   tools/baseline/<tag>/manifest.json          版本 + 着色器指纹 + 每图统计
 *
 * 为什么另存 raw16 而不是从 PNG 反解：PNG 只有 8bit，HDR 画布档位里 >1.0 的
 * 过冲会被截平，正好是我们要量的那一段。定点 1/4096 比 8bit 细 16 倍，
 * 又比 f32 省一半体积。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { ROOT, extractShader, runInChrome } = require('./lib/gpu-harness');

const OUT_ROOT = path.join(__dirname, 'baseline');
const PORT = 9421;
const Q = 4096;

// ---------------- PNG 编码（无依赖） ----------------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}

/** rgb: Buffer(w*h*3)，一律用 filter 0（解码端只需支持这一种） */
function encodePNG(w, h, rgb) {
  const stride = w * 3;
  const raw = Buffer.alloc((stride + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (stride + 1)] = 0;
    rgb.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;   // bit depth
  ihdr[9] = 2;   // color type: truecolor
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------------- 页面 ----------------
function buildPage(spec) {
  return `<!DOCTYPE html><html><body><pre id="out">pending</pre><script type="module">
const shader = ${JSON.stringify(spec.shader)};
const FIELDS = ${JSON.stringify(spec.fields)};
const LUT = new Uint16Array(${JSON.stringify(Array.from(spec.lut))});
const U = Object.fromEntries(FIELDS.map((n, i) => [n, i]));
const W = 48, H = 48;

function clamp8(v) { v = Math.round(v); return v < 0 ? 0 : (v > 255 ? 255 : v); }
function g(v) { return [v, v, v]; }
function make(fn) {
  const a = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const c = fn(x, y);
      const i = (y * W + x) * 4;
      a[i] = clamp8(c[0]); a[i + 1] = clamp8(c[1]); a[i + 2] = clamp8(c[2]); a[i + 3] = 255;
    }
  }
  return a;
}

// 六个场景各打一个点：
//   gray-steps   16 级灰阶 —— LUT/软膝/单调性，越界一眼看出
//   shadow-ramp  0..48 暗部渐变 —— M2 幂采样 LUT 的量化误差全在这里
//   micro-3px    3px 正弦 —— 1.3.21 固定 1px 探针的作用面
//   mid-8px      8px 正弦 —— 2 层 0.5r 中频探针的作用面
//   hud-edge     40/220 硬边 —— detail 的暗带/虚影，最容易被看出「不干净」
//   sat-bands    六档饱和色 —— OKLab 饱和度与端点钳位
const SCENES = [
  { id: 'gray-steps', build: function () { return make(function (x) { return g(Math.round(Math.floor(x / (W / 16)) * 255 / 15)); }); } },
  { id: 'shadow-ramp', build: function () { return make(function (x) { return g(48 * x / (W - 1)); }); } },
  { id: 'micro-3px', build: function () { return make(function (x) { return g(128 + 12 * Math.sin(2 * Math.PI * x / 3)); }); } },
  { id: 'mid-8px', build: function () { return make(function (x) { return g(150 + 25 * Math.sin(2 * Math.PI * x / 8)); }); } },
  { id: 'hud-edge', build: function () { return make(function (x) { return g(x < W / 2 ? 40 : 220); }); } },
  { id: 'sat-bands', build: function () {
    const C = [[255, 0, 0], [255, 128, 0], [255, 255, 0], [0, 255, 0], [0, 128, 255], [255, 0, 255]];
    return make(function (x) { return C[Math.min(5, Math.floor(x / (W / 6)))]; });
  } },
];

const BASE = {
  exposureMultiplier: 1, saturation: 1, peakBrightness: 1.4,
  bt2446aBoost: 1, pHDR: 2.0, logPHDR: Math.log(2.0),
  useBT2446a: 1, useLUT: 1,
  debandEnabled: 1, sharpenEnabled: 1, debandThreshold: 0.02, sharpenStrength: 0.6,
  outputIsHDR: 0, outputGain: 1, outputLinear: 0, highlightCeiling: 1.2,
  canvasWidth: W, canvasHeight: H, texelWidth: 1 / W, texelHeight: 1 / H,
  sourceTexelWidth: 1 / W, sourceTexelHeight: 1 / H,
  uvScaleX: 1, uvScaleY: 1, uvOffsetX: 0, uvOffsetY: 0,
  dualLayerMode: 1, dualLayerRadius: 12, dualLayerDetail: 1.0,
  dualLayerSplit: 0.5, dualLayerSoft: 0.15, dualLayerCount: 2, dualLayerEnabled: 1,
  hdrSourceMode: 0, inputTransfer: 0, inputBT2020: 0,
  refWhiteNits: 220, displayPeakNits: 1000, frameSeed: 0,
};

// 四个档位覆盖 B 组改动的全部作用面：
//   sdr-2l / sdr-4l       SDR 源主路径，1.3.21 的探针与 M1/M2 全在这
//   hdrsrc-sdr            HDR 源 + SDR 画布 —— B-1 改的就是这里的软肩
//   hdrsrc-hdr            HDR 源 + HDR 画布 —— B-2 的峰值限幅，唯一有 >1.0 的档
const PROFILES = [
  { id: 'sdr-2l', u: {} },
  { id: 'sdr-4l', u: { dualLayerCount: 4 } },
  { id: 'hdrsrc-sdr', u: { hdrSourceMode: 1, inputTransfer: 1, dualLayerEnabled: 0, debandEnabled: 0, sharpenEnabled: 0 } },
  { id: 'hdrsrc-hdr', u: { hdrSourceMode: 1, inputTransfer: 1, outputIsHDR: 1, dualLayerEnabled: 0, debandEnabled: 0, sharpenEnabled: 0 } },
];

function b64f32(arr) {
  const u8 = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
  let s = '';
  const CH = 0x8000;
  for (let i = 0; i < u8.length; i += CH) {
    s += String.fromCharCode.apply(null, u8.subarray(i, Math.min(i + CH, u8.length)));
  }
  return btoa(s);
}

window.__render = async function () {
  try {
    if (!navigator.gpu) throw new Error('navigator.gpu 不存在');
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) throw new Error('requestAdapter 返回 null');
    const device = await adapter.requestDevice();
    const gpuErrors = [];
    device.addEventListener('uncapturederror', (e) => gpuErrors.push(e.error.message));

    const bgl = device.createBindGroupLayout({ entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 4, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
    ] });
    const layout = device.createPipelineLayout({ bindGroupLayouts: [bgl] });

    device.pushErrorScope('validation');
    const mod = device.createShaderModule({ code: shader, label: 'baseline' });
    const pipe = device.createRenderPipeline({
      layout,
      vertex: { module: mod, entryPoint: 'vertexMain' },
      fragment: { module: mod, entryPoint: 'fragmentMain', targets: [{ format: 'rgba16float' }] },
      primitive: { topology: 'triangle-list' },
    });
    const perr = await device.popErrorScope();
    if (perr) throw new Error('pipeline 创建失败: ' + perr.message);

    const srcTex = device.createTexture({
      size: [W, H, 1], format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    const lutTex = device.createTexture({
      size: [256, 6, 1], format: 'r16float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    device.queue.writeTexture({ texture: lutTex }, LUT,
      { bytesPerRow: 256 * 2, rowsPerImage: 6 }, { width: 256, height: 6 });

    const sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
    const ub = device.createBuffer({ size: 48 * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const u = new Float32Array(48);

    const bg = device.createBindGroup({ layout: bgl, entries: [
      { binding: 0, resource: srcTex.createView() },
      { binding: 1, resource: sampler },
      { binding: 2, resource: { buffer: ub } },
      { binding: 3, resource: lutTex.createView() },
      { binding: 4, resource: sampler },
    ] });

    const outTex = device.createTexture({
      size: [W, H, 1], format: 'rgba16float',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
    const ROW_BYTES = 512;
    const readBuf = device.createBuffer({ size: ROW_BYTES * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });

    function half(h) {
      const s = (h & 0x8000) ? -1 : 1, e = (h >> 10) & 0x1f, m = h & 0x3ff;
      if (e === 0) return s * Math.pow(2, -14) * (m / 1024);
      if (e === 31) return m ? NaN : s * Infinity;
      return s * Math.pow(2, e - 15) * (1 + m / 1024);
    }

    async function render(over, pixels) {
      const cfg = Object.assign({}, BASE, over);
      for (const k of Object.keys(cfg)) {
        if (U[k] !== undefined) u[U[k]] = cfg[k];
      }
      device.queue.writeTexture({ texture: srcTex }, pixels,
        { bytesPerRow: W * 4, rowsPerImage: H }, { width: W, height: H });
      device.queue.writeBuffer(ub, 0, u);

      const enc = device.createCommandEncoder();
      const pass = enc.beginRenderPass({ colorAttachments: [{
        view: outTex.createView(), loadOp: 'clear', storeOp: 'store',
        clearValue: { r: 0, g: 0, b: 0, a: 0 },
      }] });
      pass.setPipeline(pipe);
      pass.setBindGroup(0, bg);
      pass.draw(3);
      pass.end();
      enc.copyTextureToBuffer({ texture: outTex }, { buffer: readBuf, bytesPerRow: ROW_BYTES },
        { width: W, height: H, depthOrArrayLayers: 1 });
      device.queue.submit([enc.finish()]);
      await readBuf.mapAsync(GPUMapMode.READ);
      const u16 = new Uint16Array(readBuf.getMappedRange().slice(0, ROW_BYTES * H));
      readBuf.unmap();
      const stride = ROW_BYTES / 2;
      const rgb = new Float32Array(W * H * 3);
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const j = y * stride + x * 4;
          const k = (y * W + x) * 3;
          rgb[k] = half(u16[j]); rgb[k + 1] = half(u16[j + 1]); rgb[k + 2] = half(u16[j + 2]);
        }
      }
      return rgb;
    }

    const out = [];
    for (const p of PROFILES) {
      for (const s of SCENES) {
        const rgb = await render(p.u, s.build());
        out.push({ name: p.id + '__' + s.id, w: W, h: H, data: b64f32(rgb) });
      }
    }
    if (gpuErrors.length) throw new Error('GPU 报错: ' + gpuErrors[0]);
    return { files: out, scenes: SCENES.map((s) => s.id), profiles: PROFILES.map((p) => p.id) };
  } catch (e) {
    return { error: e && e.stack ? e.stack : String(e) };
  }
};
</script></body></html>`;
}

// ---------------- 定点 / PNG 转换 ----------------
function decodeF32(b64) {
  const buf = Buffer.from(b64, 'base64');
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const n = buf.byteLength / 4;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = dv.getFloat32(i * 4, true);
  return out;
}

/**
 * f32 → 16bit 定点。返回 Uint16Array（按元素访问）；
 * 落盘时再套 Buffer.from(x.buffer)。
 * 注意：这里绝不能直接返回 Buffer —— 用 Buffer 下标取到的是字节，
 * 拿 0..255 去比 0..65535 会让「零差异」也报成满屏差异。
 */
function toRaw16(f32) {
  const out = new Uint16Array(f32.length);
  for (let i = 0; i < f32.length; i++) {
    const v = Math.max(0, Math.min(15.999, f32[i]));
    out[i] = Math.round(v * Q);
  }
  return out;
}

function toPNG(w, h, f32) {
  const rgb = Buffer.alloc(w * h * 3);
  for (let i = 0; i < w * h * 3; i++) {
    const v = Math.max(0, Math.min(1, f32[i]));
    rgb[i] = Math.round(v * 255);
  }
  return encodePNG(w, h, rgb);
}

function stats(f32) {
  let mx = -Infinity, sum = 0;
  for (let i = 0; i < f32.length; i++) {
    if (f32[i] > mx) mx = f32[i];
    sum += f32[i];
  }
  return { max: +mx.toFixed(6), mean: +(sum / f32.length).toFixed(6) };
}

// ---------------- 主流程 ----------------
function parseArgs(argv) {
  const a = { check: false, list: false, tag: '', heatmap: false, threshold: 1 / 255 };
  for (let i = 0; i < argv.length; i++) {
    const s = argv[i];
    if (s === '--check') a.check = true;
    else if (s === '--list') a.list = true;
    else if (s === '--heatmap') a.heatmap = true;
    else if (s === '--tag') a.tag = argv[++i] || '';
    else if (s === '--threshold') a.threshold = parseFloat(argv[++i]);
  }
  return a;
}

function shaderHash(spec) {
  return crypto.createHash('sha256').update(spec.shader).digest('hex').slice(0, 16);
}

async function render(spec) {
  const res = await runInChrome(buildPage(spec), 'window.__render()', { port: PORT, warmupMs: 2000, timeoutMs: 180000 });
  if (!res) throw new Error('页面没有返回值');
  if (res.error) throw new Error('渲染失败: ' + res.error);
  return res;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const spec = extractShader();

  if (args.list) {
    console.log('版本: ' + pkg.version);
    console.log('档位: sdr-2l / sdr-4l / hdrsrc-sdr / hdrsrc-hdr');
    console.log('场景: gray-steps / shadow-ramp / micro-3px / mid-8px / hud-edge / sat-bands');
    return;
  }

  const tag = args.tag || (args.check ? '' : pkg.version);
  let dir;
  if (args.check) {
    // 不指定 --tag 时跟随 current.json 指针：这样升版本号不用改脚本，
    // 每次重抓基线会自动把指针指过去。
    let useTag = tag;
    if (!useTag) {
      const cur = path.join(OUT_ROOT, 'current.json');
      if (!fs.existsSync(cur)) throw new Error('没有基线指针：先用 --tag <名字> 抓一份');
      useTag = JSON.parse(fs.readFileSync(cur, 'utf8')).tag;
    }
    dir = path.join(OUT_ROOT, useTag);
  } else {
    dir = path.join(OUT_ROOT, tag);
  }
  const activeTag = path.basename(dir);
  if (args.check && !fs.existsSync(path.join(dir, 'manifest.json'))) {
    throw new Error('基线不存在: ' + dir + '（先用 --tag <名字> 抓一份）');
  }

  const res = await render(spec);
  const hash = shaderHash(spec);

  if (!args.check) {
    fs.mkdirSync(dir, { recursive: true });
    const manifest = {
      version: pkg.version, tag, shaderHash: hash,
      createdAt: new Date().toISOString(),
      width: res.files[0].w, height: res.files[0].h,
      scenes: res.scenes, profiles: res.profiles, files: {},
    };
    for (const f of res.files) {
      const f32 = decodeF32(f.data);
      fs.writeFileSync(path.join(dir, f.name + '.png'), toPNG(f.w, f.h, f32));
      fs.writeFileSync(path.join(dir, f.name + '.raw16'), Buffer.from(toRaw16(f32).buffer));
      manifest.files[f.name] = stats(f32);
    }
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    fs.writeFileSync(path.join(OUT_ROOT, 'current.json'),
      JSON.stringify({ tag: activeTag, version: pkg.version, capturedAt: manifest.createdAt }, null, 2) + '\n', 'utf8');
    console.log('已写入基线 ' + activeTag + '（' + res.files.length + ' 张）→ ' + path.relative(ROOT, dir));
    console.log('着色器指纹: ' + hash + '  版本: ' + pkg.version);
    return;
  }

  // ---- check ----
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  const heatDir = path.join(OUT_ROOT, '_diff');
  if (args.heatmap) fs.mkdirSync(heatDir, { recursive: true });

  const rows = [];
  let worst = 0, failed = 0;
  for (const f of res.files) {
    const rawPath = path.join(dir, f.name + '.raw16');
    if (!fs.existsSync(rawPath)) { rows.push([f.name, 'MISSING', '-', '-']); failed++; continue; }
    const buf = fs.readFileSync(rawPath);
    const base = new Uint16Array(buf.buffer, buf.byteOffset, buf.byteLength / 2);
    const cur = toRaw16(decodeF32(f.data));
    let maxD = 0, maxIdx = -1, over = 0;
    for (let i = 0; i < cur.length; i++) {
      const d = Math.abs(cur[i] - base[i]) / Q;
      if (d > maxD) { maxD = d; maxIdx = i; }
      if (d > args.threshold) over++;
    }
    const px = maxIdx >= 0 ? Math.floor(maxIdx / 3) : -1;
    const pos = px >= 0 ? '(' + (px % f.w) + ',' + Math.floor(px / f.w) + ')' : '-';
    rows.push([f.name, maxD.toFixed(5), pos, String(over)]);
    if (maxD > worst) worst = maxD;
    if (maxD > args.threshold) failed++;

    if (args.heatmap && maxD > args.threshold) {
      const curF = decodeF32(f.data);
      const baseF = new Float32Array(base.length);
      for (let i = 0; i < base.length; i++) baseF[i] = base[i] / Q;
      const heat = new Float32Array(base.length);
      for (let i = 0; i < heat.length; i++) {
        const d = Math.abs(curF[i] - baseF[i]);
        heat[i] = Math.min(1, d / Math.max(args.threshold * 4, 1e-6));
      }
      fs.writeFileSync(path.join(heatDir, activeTag + '__' + f.name + '.diff.png'), toPNG(f.w, f.h, heat));
    }
  }

  const w0 = Math.max(...rows.map((r) => r[0].length)) + 2;
  console.log('基线 ' + activeTag + '（' + (manifest.version || '?') + '）  vs  当前 ' + pkg.version);
  console.log('着色器指纹: ' + manifest.shaderHash + ' → ' + hash +
    (manifest.shaderHash === hash ? '（源码未变）' : '（源码已变）'));
  console.log('');
  console.log('文件'.padEnd(w0) + '最大差异'.padEnd(12) + '位置'.padEnd(12) + '超阈像素');
  for (const r of rows) {
    console.log(r[0].padEnd(w0) + r[1].padEnd(12) + r[2].padEnd(12) + r[3]);
  }
  console.log('');
  console.log('最大差异 ' + worst.toFixed(5) + '  阈值 ' + args.threshold.toFixed(5) +
    '  超阈文件 ' + failed + '/' + rows.length);
  if (failed > 0) {
    console.log('结论: 有可见差异 —— 逐条确认是「改对了」还是「碰坏了别处」。');
    process.exit(1);
  }
  console.log('结论: 全部在阈值内 —— 改动没有产生可见偏移。');
}

main().catch((e) => { console.error(e.message); process.exit(1); });

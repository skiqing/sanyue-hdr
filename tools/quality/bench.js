#!/usr/bin/env node
/**
 * 画质基准运行器（v1，docs/quality-bench-design-2026-12-28.md）。
 *
 * 读 bench/quality/corpus.json → 起本地 HTTP（托管 PNG 与页面）→ 无头 Chrome/WebGPU
 * 页面内跑生产 RIFE runtime（rt_v7s，f16，sparseRefine，t=0.5 单 mid）→ 回读 f16 输出
 * 算指标 → 聚合 JSON。nearest/blend 两个基线参照同对一起算。
 *
 * 用法：
 *   node tools/quality/bench.js --suite smoke|full [--variant clean|cbr2000|...]
 *        [--corpus bench/quality/corpus.json] [--out-dir bench/quality/results]
 *        [--record-baseline] [--baseline tools/quality-baseline.json] [--worst 4]
 *        [--include-holdout] [--timeout 1200000]
 *
 * 退出码：正常 0（含 SKIP：缺语料/无 WebGPU）；运行失败 1。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { runInChrome, ROOT } = require('../lib/gpu-harness');
const { DEFAULT_THRESHOLDS } = require('./check');

const DEFAULT_CORPUS = path.join(ROOT, 'bench', 'quality', 'corpus.json');
const DEFAULT_OUT_DIR = path.join(ROOT, 'bench', 'quality', 'results');
const DEFAULT_BASELINE = path.join(ROOT, 'tools', 'quality-baseline.json');
const WEIGHTS_FILE = path.join(ROOT, 'src', 'content', 'weights', 'rt_v7s.bin');
const WEIGHTS_MANIFEST = path.join(ROOT, 'src', 'content', 'weights', 'rt_v7s.json');
const MIME = {
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
};

function parseArgs(argv) {
  const a = {
    suite: 'smoke', variant: 'clean', corpus: DEFAULT_CORPUS, outDir: DEFAULT_OUT_DIR,
    recordBaseline: false, baseline: DEFAULT_BASELINE, worst: 0, includeHoldout: false,
    timeout: 1200000, tag: '',
  };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    const next = () => argv[++i];
    if (k === '--suite') a.suite = next();
    else if (k === '--variant') a.variant = next();
    else if (k === '--corpus') a.corpus = next();
    else if (k === '--out-dir') a.outDir = next();
    else if (k === '--record-baseline') a.recordBaseline = true;
    else if (k === '--baseline') a.baseline = next();
    else if (k === '--worst') a.worst = +next();
    else if (k === '--include-holdout') a.includeHoldout = true;
    else if (k === '--timeout') a.timeout = +next();
    else if (k === '--tag') a.tag = next();
    else if (k === '--help' || k === '-h') { console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0]); process.exit(0); }
    else throw new Error('未知参数: ' + k);
  }
  if (!['smoke', 'full'].includes(a.suite)) throw new Error('--suite 必须是 smoke|full');
  return a;
}

function sha256File(file) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.alloc(4 * 1024 * 1024);
  try {
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  } finally { fs.closeSync(fd); }
  return h.digest('hex');
}

function round(v, d) {
  if (typeof v !== 'number' || !isFinite(v)) return v;
  const p = Math.pow(10, d);
  return Math.round(v * p) / p;
}

/** 把 corpus 转成 job 对列表（过滤 suite/holdout/variant），缺帧文件直接报错。 */
function buildJob(corpus, corpusDir, opt) {
  const pairs = [];
  let clipsUsed = 0;
  for (const clip of corpus.clips || []) {
    if (clip.holdout && !opt.includeHoldout) continue;
    let used = false;
    for (const p of clip.pairs || []) {
      if (opt.suite === 'smoke' && !p.smoke) continue;
      let a = p.a, b = p.b, gt = p.gt;
      if (opt.variant !== 'clean') {
        const v = p.variants && p.variants[opt.variant];
        if (!v) continue;
        a = v.a; b = v.b;
      }
      for (const rel of [a, b, gt]) {
        if (!fs.existsSync(path.join(corpusDir, rel))) {
          throw new Error(`语料缺帧: ${rel}（clip ${clip.id}）——请重跑 prepare`);
        }
      }
      pairs.push({
        clip: clip.id, category: clip.category, run: p.run, seq: p.seq, pairIdx: p.idx,
        motionBucket: p.motionBucket, motion: p.motion,
        size: `${clip.width}x${clip.height}`,
        w: clip.width, h: clip.height, tw: clip.texWidth, th: clip.texHeight,
        a, b, gt,
      });
      used = true;
    }
    if (used) clipsUsed++;
  }
  return { pairs, clipsUsed };
}

/** 页面脚本：解码 PNG → 上传纹理 → runPair → 回读 f16 → 算指标（含基线/最差对出图）。 */
function buildPage(job) {
  const rtSrc = fs.readFileSync(path.join(ROOT, 'src', 'content', 'rife-rt.js'), 'utf8');
  const metricsSrc = fs.readFileSync(path.join(__dirname, 'metrics.js'), 'utf8');
  const binB64 = fs.readFileSync(WEIGHTS_FILE).toString('base64');
  const weightsManifest = JSON.parse(fs.readFileSync(WEIGHTS_MANIFEST, 'utf8'));
  const TILE_W = 480;

  return `<!doctype html><meta charset="utf-8"><title>RIFE quality bench</title>
<script>${rtSrc}</script>
<script>${metricsSrc}</script>
<script>
'use strict';
const JOB = ${JSON.stringify(job)};
const WEIGHTS_MANIFEST = ${JSON.stringify(weightsManifest)};
const BIN_B64 = ${JSON.stringify(binB64)};
const TILE_W = ${TILE_W};
window.__run = async () => {
  const M = globalThis.QualityMetrics;
  const r3 = (v) => Math.round(v * 1000) / 1000;
  const r5 = (v) => Math.round(v * 100000) / 100000;
  if (!navigator.gpu) return { skipped: '浏览器无 WebGPU' };
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) return { skipped: '没有 WebGPU adapter' };
  if (!adapter.features.has('shader-f16')) return { skipped: '设备不支持 shader-f16' };
  const device = await adapter.requestDevice({ requiredFeatures: ['shader-f16'] });
  const ai = adapter.info || {};
  const gpu = { vendor: ai.vendor || '', architecture: ai.architecture || '', device: ai.device || '', description: ai.description || '' };
  const bin = Uint8Array.from(atob(BIN_B64), (c) => c.charCodeAt(0)).buffer;

  const halfLut = new Uint8Array(65536);
  for (let h = 0; h < 65536; h++) {
    const s = (h & 0x8000) !== 0, e = (h >> 10) & 0x1f, f = h & 0x3ff;
    let v;
    if (e === 0) v = (f / 1024) * Math.pow(2, -14);
    else if (e === 31) v = f ? NaN : Infinity;
    else v = (1 + f / 1024) * Math.pow(2, e - 15);
    if (s) v = -v;
    const b = Math.max(0, Math.min(255, Math.round(v * 255)));
    halfLut[h] = isFinite(v) ? b : 0;
  }

  const rtCache = new Map();
  async function ensureRt(tw, th) {
    const key = tw + 'x' + th;
    if (rtCache.has(key)) return rtCache.get(key);
    const rt = await createRT(device, {
      w: tw, h: th, weightsBin: bin, weightsManifest: WEIGHTS_MANIFEST,
      textureInput: true, textureOutput: true, sparseRefine: true,
    });
    const outTex = device.createTexture({
      size: [tw, th, 1], format: 'rgba16float',
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
    });
    const e = { rt, outTex, tw, th };
    rtCache.set(key, e);
    return e;
  }

  const imgCache = new Map();
  const MAX_CACHE = 5;
  function cachePut(rel, entry) {
    while (imgCache.size >= MAX_CACHE) {
      const k = imgCache.keys().next().value;
      const old = imgCache.get(k);
      try { old.tex.destroy(); } catch (e) {}
      imgCache.delete(k);
    }
    imgCache.set(rel, entry);
  }
  async function getFrame(rel, p) {
    if (imgCache.has(rel)) {
      const e = imgCache.get(rel);
      imgCache.delete(rel); imgCache.set(rel, e);
      return e;
    }
    const resp = await fetch('/' + rel);
    if (!resp.ok) throw new Error('fetch ' + rel + ' -> ' + resp.status);
    const blob = await resp.blob();
    const bmp = await createImageBitmap(blob, { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
    if (bmp.width !== p.w || bmp.height !== p.h) {
      throw new Error('帧尺寸不符 ' + rel + ': ' + bmp.width + 'x' + bmp.height + ' 期望 ' + p.w + 'x' + p.h);
    }
    const oc = new OffscreenCanvas(p.w, p.h);
    const ctx = oc.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bmp, 0, 0);
    bmp.close();
    const imgData = ctx.getImageData(0, 0, p.w, p.h);
    const rgba = imgData.data;
    const y = M.rgbToY(rgba, p.w, p.h);
    const padded = new Uint8Array(p.tw * p.th * 4);
    const row = p.w * 4;
    for (let r = 0; r < p.h; r++) padded.set(rgba.subarray(r * row, (r + 1) * row), r * p.tw * 4);
    for (let r = p.h; r < p.th; r++) padded.copyWithin(r * p.tw * 4, (p.h - 1) * p.tw * 4, p.h * p.tw * 4);
    const tex = device.createTexture({
      size: [p.tw, p.th, 1], format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    device.queue.writeTexture({ texture: tex }, padded, { bytesPerRow: p.tw * 4, rowsPerImage: p.th }, [p.tw, p.th, 1]);
    const entry = { tex, y, rgba };
    cachePut(rel, entry);
    return entry;
  }

  async function readOut(outTex, p) {
    const bpr = p.tw * 8;
    const buf = device.createBuffer({ size: bpr * p.th, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const enc = device.createCommandEncoder();
    enc.copyTextureToBuffer({ texture: outTex }, { buffer: buf, bytesPerRow: bpr, rowsPerImage: p.th }, [p.tw, p.th, 1]);
    device.queue.submit([enc.finish()]);
    await buf.mapAsync(GPUMapMode.READ);
    const src = new Uint8Array(buf.getMappedRange());
    const rgba = new Uint8Array(p.w * p.h * 4);
    for (let y = 0; y < p.h; y++) {
      let b = y * bpr;
      let o = y * p.w * 4;
      for (let x = 0; x < p.w; x++, b += 8, o += 4) {
        rgba[o] = halfLut[src[b] | (src[b + 1] << 8)];
        rgba[o + 1] = halfLut[src[b + 2] | (src[b + 3] << 8)];
        rgba[o + 2] = halfLut[src[b + 4] | (src[b + 5] << 8)];
        rgba[o + 3] = 255;
      }
    }
    buf.unmap();
    buf.destroy();
    return rgba;
  }

  const results = [];
  let prev = null;
  for (let i = 0; i < JOB.pairs.length; i++) {
    const p = JOB.pairs[i];
    const A = await getFrame(p.a, p);
    const B = await getFrame(p.b, p);
    const G = await getFrame(p.gt, p);
    const rtE = await ensureRt(p.tw, p.th);
    const t0 = performance.now();
    rtE.rt.runPair(A.tex, B.tex, 0.5, rtE.outTex);
    const midRgba = await readOut(rtE.outTex, p);
    const ms = performance.now() - t0;
    const yM = M.rgbToY(midRgba, p.w, p.h);
    const yG = G.y;
    const n = p.w * p.h;
    const muG = M.gaussBlurY(yG, p.w, p.h);
    const hpG = new Float32Array(n);
    for (let k = 0; k < n; k++) hpG[k] = yG[k] - muG[k];
    const muM = M.gaussBlurY(yM, p.w, p.h);
    const hpM = new Float32Array(n);
    for (let k = 0; k < n; k++) hpM[k] = yM[k] - muM[k];
    const psnrY = M.psnr(yM, yG);
    const ssimY = M.ssimWithMeans(yM, yG, muM, muG, p.w, p.h);
    const hfPsnr = M.psnr(hpM, hpG);
    const p99Abs = M.p99AbsDiff(yM, yG);
    const maxAbs = M.maxAbsDiff(yM, yG);
    const yBlend = new Float32Array(n);
    for (let k = 0; k < n; k++) yBlend[k] = 0.5 * (A.y[k] + B.y[k]);
    const muBl = M.gaussBlurY(yBlend, p.w, p.h);
    const hpBl = new Float32Array(n);
    for (let k = 0; k < n; k++) hpBl[k] = yBlend[k] - muBl[k];
    const muA = M.gaussBlurY(A.y, p.w, p.h);
    const hpA = new Float32Array(n);
    for (let k = 0; k < n; k++) hpA[k] = A.y[k] - muA[k];
    let temporal = null;
    if (prev && prev.clip === p.clip && prev.run === p.run && prev.seq + 1 === p.seq) {
      temporal = M.temporalError(prev.yM, prev.yG, yM, yG);
    }
    prev = { clip: p.clip, run: p.run, seq: p.seq, yM, yG };
    results.push({
      i,
      psnrY: r3(psnrY), ssimY: r5(ssimY), hfPsnr: r3(hfPsnr),
      p99Abs: Math.round(p99Abs * 100) / 100, maxAbs: Math.round(maxAbs * 100) / 100,
      temporal: temporal === null ? null : r3(temporal),
      blend: { psnrY: r3(M.psnr(yBlend, yG)), hfPsnr: r3(M.psnr(hpBl, hpG)) },
      nearest: { psnrY: r3(M.psnr(A.y, yG)), hfPsnr: r3(Math.min(M.PSNR_CAP, M.psnr(hpA, hpG))) },
      ms: Math.round(ms * 10) / 10,
    });
  }

  // 最差对对比图：GT | A | B | MID | ERR×8（重新跑这几对，避免主循环常驻大数组）
  const worst = [];
  if (JOB.worstN > 0 && results.length) {
    const order = results.slice().sort((x, y) => x.psnrY - y.psnrY).slice(0, JOB.worstN);
    for (const r of order) {
      const p = JOB.pairs[r.i];
      const A = await getFrame(p.a, p);
      const B = await getFrame(p.b, p);
      const G = await getFrame(p.gt, p);
      const rtE = await ensureRt(p.tw, p.th);
      rtE.rt.runPair(A.tex, B.tex, 0.5, rtE.outTex);
      const midRgba = await readOut(rtE.outTex, p);
      const yM = M.rgbToY(midRgba, p.w, p.h);
      const errRgba = new Uint8ClampedArray(p.w * p.h * 4);
      for (let k = 0; k < p.w * p.h; k++) {
        const e = Math.min(255, Math.round(Math.abs(yM[k] - G.y[k]) * 8));
        errRgba[k * 4] = errRgba[k * 4 + 1] = errRgba[k * 4 + 2] = e;
        errRgba[k * 4 + 3] = 255;
      }
      const tiles = [
        { label: 'GT f' + (p.pairIdx * 2 + 1), rgba: G.rgba },
        { label: 'A f' + (p.pairIdx * 2), rgba: A.rgba },
        { label: 'B f' + (p.pairIdx * 2 + 2), rgba: B.rgba },
        { label: 'RIFE mid  PSNR ' + r3(r.psnrY), rgba: midRgba },
        { label: 'ERR x8', rgba: errRgba },
      ];
      const th = Math.max(1, Math.round(TILE_W * p.h / p.w));
      const cv = new OffscreenCanvas(TILE_W * tiles.length, th);
      const c2 = cv.getContext('2d');
      tiles.forEach((t, ti) => {
        const tc = new OffscreenCanvas(p.w, p.h);
        const tctx = tc.getContext('2d');
        const clamped = t.rgba instanceof Uint8ClampedArray
          ? t.rgba : new Uint8ClampedArray(t.rgba.buffer, t.rgba.byteOffset, t.rgba.byteLength);
        tctx.putImageData(new ImageData(clamped, p.w, p.h), 0, 0);
        c2.drawImage(tc, 0, 0, p.w, p.h, ti * TILE_W, 0, TILE_W, th);
        c2.fillStyle = 'rgba(0,0,0,0.65)';
        c2.fillRect(ti * TILE_W, 0, TILE_W, 22);
        c2.fillStyle = '#fff';
        c2.font = '14px sans-serif';
        c2.fillText(t.label, ti * TILE_W + 6, 16);
      });
      const blob = await cv.convertToBlob({ type: 'image/png' });
      const dataUrl = await new Promise((resolve, reject) => {
        const fr = new FileReader();
        fr.onload = () => resolve(fr.result);
        fr.onerror = () => reject(fr.error);
        fr.readAsDataURL(blob);
      });
      worst.push({ i: r.i, clip: p.clip, pairIdx: p.pairIdx, psnrY: r.psnrY, dataUrl });
    }
  }
  return { skipped: null, gpu, pairs: results, worst };
};
window.__ready = true;
</script>`;
}

function startServer(pageHtml, corpusDir) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      try {
        const u = new URL(req.url, 'http://127.0.0.1');
        if (u.pathname === '/page.html') {
          res.writeHead(200, { 'Content-Type': MIME['.html'] });
          res.end(pageHtml);
          return;
        }
        const rel = decodeURIComponent(u.pathname.replace(/^\/+/, ''));
        const abs = path.resolve(corpusDir, rel);
        if (!abs.startsWith(corpusDir + path.sep)) { res.writeHead(403); res.end('forbidden'); return; }
        if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) { res.writeHead(404); res.end('not found'); return; }
        res.writeHead(200, { 'Content-Type': MIME[path.extname(abs)] || 'application/octet-stream' });
        fs.createReadStream(abs).pipe(res);
      } catch (e) {
        res.writeHead(500); res.end(String(e && e.message));
      }
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

const FLAT_KEYS = ['psnrY', 'ssimY', 'hfPsnr', 'p99Abs', 'temporal', 'blend.psnrY', 'blend.hfPsnr', 'nearest.psnrY', 'nearest.hfPsnr'];

function getPath(obj, key) {
  if (!key.includes('.')) return obj[key];
  const [a, b] = key.split('.');
  return obj[a] ? obj[a][b] : undefined;
}
function setPath(obj, key, val) {
  if (!key.includes('.')) { obj[key] = val; return; }
  const [a, b] = key.split('.');
  if (!obj[a]) obj[a] = {};
  obj[a][b] = val;
}

function avgFlat(list) {
  const out = { nPairs: list.length, nTemporal: 0 };
  for (const key of FLAT_KEYS) {
    const vals = [];
    for (const p of list) {
      const v = getPath(p, key);
      if (typeof v === 'number' && isFinite(v)) vals.push(v);
    }
    if (key === 'temporal') out.nTemporal = vals.length;
    setPath(out, key, vals.length ? round(vals.reduce((a, b) => a + b, 0) / vals.length, 4) : null);
  }
  return out;
}

function avgSummaries(list) {
  if (!list.length) return null;
  const out = { nClips: list.length };
  for (const key of FLAT_KEYS) {
    const vals = list.map((s) => getPath(s, key)).filter((v) => typeof v === 'number' && isFinite(v));
    setPath(out, key, vals.length ? round(vals.reduce((a, b) => a + b, 0) / vals.length, 4) : null);
  }
  return out;
}

/** 聚合：对→片段→类别→总体（宏平均）；另给按运动分档。 */
function aggregate(pairs) {
  const clips = new Map();
  for (const p of pairs) {
    if (!clips.has(p.clip)) clips.set(p.clip, { clip: p.clip, category: p.category, pairs: [] });
    clips.get(p.clip).pairs.push(p);
  }
  const clipArr = [...clips.values()].map((c) => {
    const s = avgFlat(c.pairs);
    return { clip: c.clip, category: c.category, ...s };
  });
  const cats = new Map();
  for (const c of clipArr) {
    if (!cats.has(c.category)) cats.set(c.category, []);
    cats.get(c.category).push(c);
  }
  const byCategory = {};
  const catSummaries = [];
  for (const [cat, list] of [...cats.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const s = avgSummaries(list);
    s.nPairs = list.reduce((a, c) => a + c.nPairs, 0);
    byCategory[cat] = s;
    catSummaries.push(s);
  }
  const overall = avgSummaries(catSummaries);
  overall.nPairs = pairs.length;
  overall.nCategories = catSummaries.length;
  const motions = { low: [], med: [], high: [] };
  for (const p of pairs) {
    if (motions[p.motionBucket]) motions[p.motionBucket].push(p);
  }
  const byMotion = {};
  for (const k of Object.keys(motions)) {
    if (motions[k].length) byMotion[k] = avgFlat(motions[k]);
  }
  return { overall, byCategory, byMotion, byClip: clipArr };
}

async function main() {
  const a = parseArgs(process.argv);
  const corpusPath = path.resolve(a.corpus);
  if (!fs.existsSync(corpusPath)) {
    console.log('SKIP: 缺少语料 manifest（' + path.relative(ROOT, corpusPath) + '）。先按 docs/quality-bench-design-2026-12-28.md 用 quality:prepare 准备语料。');
    return 0;
  }
  const corpusDir = path.dirname(corpusPath);
  const corpus = JSON.parse(fs.readFileSync(corpusPath, 'utf8'));
  const jobPairs = buildJob(corpus, corpusDir, a);
  if (!jobPairs.pairs.length) {
    console.log(`SKIP: 套件 ${a.suite} / 变体 ${a.variant} 没有可跑的帧对（语料未覆盖或未标 smoke）。`);
    return 0;
  }
  const job = {
    pairs: jobPairs.pairs,
    worstN: Math.max(0, Math.floor(a.worst || 0)),
  };
  const weightsSha = sha256File(WEIGHTS_FILE);
  console.log(`画质基准：套件 ${a.suite} / 变体 ${a.variant}；${jobPairs.clipsUsed} 片段 ${job.pairs.length} 对；rt_v7s f16 sparseRefine 不变`);
  const pageHtml = buildPage(job);
  const server = await startServer(pageHtml, corpusDir);
  let res;
  try {
    const port = server.address().port;
    const expr = `(async () => { while (!window.__ready) await new Promise((r) => setTimeout(r, 100)); return await window.__run(); })()`;
    res = await runInChrome('', expr, {
      pageUrl: `http://127.0.0.1:${port}/page.html`,
      warmupMs: 1500,
      timeoutMs: a.timeout,
    });
  } finally {
    await new Promise((r) => server.close(r));
  }
  if (!res) throw new Error('页面没有返回结果');
  if (res.skipped) {
    console.log('SKIP: ' + res.skipped + '（画质基准需要支持 shader-f16 的 WebGPU 设备）');
    return 0;
  }
  // 合并元数据
  const pairs = res.pairs.map((r) => {
    const jp = job.pairs[r.i];
    return {
      ...r,
      clip: jp.clip, category: jp.category, motionBucket: jp.motionBucket, motion: jp.motion,
      run: jp.run, seq: jp.seq, pairIdx: jp.pairIdx,
    };
  });
  const agg = aggregate(pairs);
  const worstPairs = pairs.slice().sort((x, y) => x.psnrY - y.psnrY).slice(0, 10).map((p) => ({
    clip: p.clip, pairIdx: p.pairIdx, category: p.category, motionBucket: p.motionBucket,
    psnrY: p.psnrY, ssimY: p.ssimY, hfPsnr: p.hfPsnr,
  }));
  const result = {
    schema: 1,
    createdAt: new Date().toISOString(),
    scope: 'model',
    note: '模型层离线基准（rt_v7s + t=0.5 单 mid）；不含调度/切镜/外部纹理/画布合成',
    suite: a.suite, variant: a.variant,
    corpus: {
      path: path.relative(ROOT, corpusPath).split(path.sep).join('/'),
      clips: jobPairs.clipsUsed, pairs: pairs.length,
      ffmpeg: corpus.meta && corpus.meta.ffmpeg || '',
    },
    weights: { file: path.relative(ROOT, WEIGHTS_FILE).split(path.sep).join('/'), sha256: weightsSha },
    env: { node: process.version, gpu: res.gpu },
    thresholds: { ...DEFAULT_THRESHOLDS },
    overall: agg.overall,
    byCategory: agg.byCategory,
    byMotion: agg.byMotion,
    byClip: agg.byClip,
    worstPairs,
    pairs,
  };
  fs.mkdirSync(a.outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const tag = a.tag ? '-' + a.tag.replace(/[^a-zA-Z0-9_-]/g, '') : '';
  const outFile = path.join(a.outDir, `${stamp}-${a.suite}-${a.variant}${tag}.json`);
  fs.writeFileSync(outFile, JSON.stringify(result, null, 2) + '\n', 'utf8');
  // 最差对对比图
  const worstFiles = [];
  for (let i = 0; i < (res.worst || []).length; i++) {
    const w = res.worst[i];
    const m = /^data:image\/png;base64,(.+)$/.exec(w.dataUrl || '');
    if (!m) continue;
    const f = path.join(a.outDir, `${stamp}-${a.suite}-${a.variant}${tag}-worst-${i + 1}.png`);
    fs.writeFileSync(f, Buffer.from(m[1], 'base64'));
    worstFiles.push({ file: f, clip: w.clip, pairIdx: w.pairIdx, psnrY: w.psnrY });
  }
  console.log(`整体：PSNR-Y ${result.overall.psnrY} dB | SSIM-Y ${result.overall.ssimY} | HF-PSNR ${result.overall.hfPsnr} dB | 时序误差 ${result.overall.temporal ?? '-'} | p99Abs ${result.overall.p99Abs}`);
  console.log(`参照：blend PSNR ${result.overall.blend?.psnrY} / HF ${result.overall.blend?.hfPsnr}；nearest PSNR ${result.overall.nearest?.psnrY}`);
  console.log(`结果：${path.relative(ROOT, outFile)}（${pairs.length} 对）`);
  for (const w of worstFiles) console.log(`  最差对图 #${worstFiles.indexOf(w) + 1}: ${path.relative(ROOT, w.file)}（${w.clip} k=${w.pairIdx} PSNR ${w.psnrY}）`);

  if (a.recordBaseline) {
    const baseline = {
      schema: 1,
      createdAt: result.createdAt,
      suite: result.suite,
      variant: result.variant,
      weightsSha256: weightsSha,
      env: result.env,
      corpus: result.corpus,
      thresholds: result.thresholds,
      overall: result.overall,
      byCategory: result.byCategory,
      worstPair: worstPairs[0] || null,
      sourceResult: path.relative(ROOT, outFile).split(path.sep).join('/'),
    };
    fs.mkdirSync(path.dirname(path.resolve(a.baseline)), { recursive: true });
    fs.writeFileSync(path.resolve(a.baseline), JSON.stringify(baseline, null, 2) + '\n', 'utf8');
    console.log(`基线：已写入 ${path.relative(ROOT, path.resolve(a.baseline))}（suite=${a.suite} variant=${a.variant}）`);
  }
  return 0;
}

if (require.main === module) {
  main().then((code) => process.exit(code || 0)).catch((e) => {
    console.error('画质基准运行失败: ' + (e && e.stack || e));
    process.exit(1);
  });
}

module.exports = { buildJob, aggregate, avgFlat, avgSummaries, parseArgs };

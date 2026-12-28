#!/usr/bin/env node
/**
 * 画质基准语料准备（v1，见 docs/quality-bench-design-2026-12-28.md）。
 *
 * 把一段 60fps CFR 源片按「连续对」采样：A=f[2k]、G=f[2k+1]（真值）、B=f[2k+2]，
 * 只抽取用到的帧（PNG 无损），生成/更新 bench/quality/corpus.json。
 * 可选 --compressed 2000,4000：把偶数帧按 30fps 重编码为 CBR H.264 再解回 PNG，
 * 作为同一对的压缩输入变体（A/B 用压缩帧，GT 仍用原始 60fps 奇数帧）。
 *
 * 用法：
 *   node tools/quality/prepare.js --id slow-road-01 --category slow --src src.mp4 \
 *        [--runs 5] [--run-len 4] [--smoke] [--holdout] [--compressed 2000,4000] [--out bench/quality]
 *
 * 约定：
 *   - 源必须 ~60fps CFR、BT.709 SDR、1920×1080 或 1280×720；
 *   - 切镜/闪白（低分辨率灰度 MAD ≥ 22）与重复对（连续 MAD < 0.3）不入选；
 *   - 每段连续对内部时间相邻，供时序误差指标使用；
 *   - 抽帧配方固定并写进 manifest 的 meta（换配方须重跑全部语料）。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_OUT = path.join(ROOT, 'bench', 'quality');
const CATEGORIES = ['slow', 'fast', 'people', 'anim', 'text', 'night', 'texture', 'stream'];
const LOW_RES_W = 64;
const LOW_RES_H = 36;
const CUT_MAD = 22;
const DUP_MAD = 0.3;
const MARGIN_SEC = 0.5;
const MOTION_THRESHOLDS = { low: 1.5, med: 6 };
const FRAME_FILTER =
  'scale=in_color_matrix=bt709:in_range=limited:out_color_matrix=bt709:out_range=full,format=rgb24';
const VALID_SIZES = [[1920, 1080], [1280, 720]];

function align16(v) {
  return Math.ceil(v / 16) * 16;
}

function parseRational(s) {
  const m = /^(\d+)\/(\d+)$/.exec(String(s || ''));
  if (!m || +m[2] === 0) return NaN;
  return +m[1] / +m[2];
}

/** 一组源帧号 → ffmpeg select 表达式（逗号按滤镜语法转义）。 */
function buildSelectExpr(indices) {
  return indices.map((i) => `eq(n\\,${i})`).join('+');
}

/** 低分辨率灰度扫描结果 → 每帧与前一帧的 MAD（第 0 帧为 0）。 */
function computeMads(buf, frameBytes) {
  const frames = Math.floor(buf.length / frameBytes);
  const mads = new Float64Array(frames);
  for (let f = 1; f < frames; f++) {
    let s = 0;
    const o = f * frameBytes;
    const p = o - frameBytes;
    for (let i = 0; i < frameBytes; i++) s += Math.abs(buf[o + i] - buf[p + i]);
    mads[f] = s / frameBytes;
  }
  return mads;
}

function motionBucket(motion) {
  if (motion < MOTION_THRESHOLDS.low) return 'low';
  if (motion < MOTION_THRESHOLDS.med) return 'med';
  return 'high';
}

/**
 * 选连续对段。
 * @param {number} frameCount 源总帧数
 * @param {Float64Array} mads mads[f] = |f−1 → f| 的低分辨率 MAD
 * @param {{runs:number, runLen:number, fps:number, marginSec?:number,
 *          cutMad?:number, dupMad?:number}} o
 * @returns {{runs:Array<{startPair:number, pairs:number}>, pairs:Array<object>}|null}
 */
function pickRuns(frameCount, mads, o) {
  const fps = o.fps;
  const margin = Math.round((o.marginSec === undefined ? MARGIN_SEC : o.marginSec) * fps);
  const runLen = o.runLen;
  const cutMad = o.cutMad === undefined ? CUT_MAD : o.cutMad;
  const dupMad = o.dupMad === undefined ? DUP_MAD : o.dupMad;
  const maxPair = Math.floor((frameCount - 3) / 2); // 最大合法 pair k：2k+2 ≤ frameCount−1
  const validStarts = [];
  for (let k = 0; k <= maxPair; k++) {
    const first = 2 * k;
    const last = 2 * (k + runLen - 1) + 2; // 该段最后一个 B 帧
    if (first < margin || last > frameCount - 1 - margin) continue;
    let ok = true;
    for (let j = 0; j < runLen && ok; j++) {
      const a = 2 * (k + j);
      const mAg = mads[a + 1];
      const mGb = mads[a + 2];
      if (!(mAg < cutMad) || !(mGb < cutMad)) ok = false; // 切镜/闪白
      else if (mAg < dupMad && mGb < dupMad) ok = false; // 重复/静止对
    }
    if (ok) validStarts.push(k);
  }
  if (validStarts.length < o.runs) return null;
  const chosen = [];
  if (o.runs === 1) {
    chosen.push(validStarts[Math.floor(validStarts.length / 2)]);
  } else {
    for (let i = 0; i < o.runs; i++) {
      const idx = Math.round(i * (validStarts.length - 1) / (o.runs - 1));
      let k = validStarts[idx];
      // 极少数情况下等距索引选中相邻/重叠段：向后找不重叠的合法起点
      let guard = 0;
      while (chosen.some((c) => Math.abs(c - k) < runLen) && guard++ < validStarts.length) {
        const next = validStarts[Math.min(validStarts.length - 1, idx + guard)];
        if (!chosen.some((c) => Math.abs(c - next) < runLen)) { k = next; break; }
        if (guard >= validStarts.length) return null;
      }
      if (chosen.some((c) => Math.abs(c - k) < runLen)) return null;
      chosen.push(k);
    }
    chosen.sort((a, b) => a - b);
  }
  const runs = [];
  const pairs = [];
  chosen.forEach((startPair, ri) => {
    runs.push({ startPair, pairs: runLen });
    for (let j = 0; j < runLen; j++) {
      const k = startPair + j;
      const a = 2 * k;
      const motion = (mads[a + 1] + mads[a + 2]) / 2;
      pairs.push({
        idx: k, run: ri, seq: j, aFrame: a, gtFrame: a + 1, bFrame: a + 2,
        motion: Math.round(motion * 1000) / 1000,
        motionBucket: motionBucket(motion),
      });
    }
  });
  return { runs, pairs };
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: opts.binary ? 'buffer' : 'utf8', maxBuffer: opts.maxBuffer || 256 * 1024 * 1024 });
  if (r.error) throw r.error;
  if (r.status !== 0) {
    const err = r.stderr ? r.stderr.toString().slice(0, 600) : '';
    throw new Error(`${cmd} 失败（${r.status}）：${err}`);
  }
  return r.stdout;
}

function probe(src) {
  const out = run('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', src]);
  const j = JSON.parse(out);
  const v = (j.streams || []).find((s) => s.codec_type === 'video');
  if (!v) throw new Error('源里没有视频流');
  const fpsAvg = parseRational(v.avg_frame_rate);
  const fpsR = parseRational(v.r_frame_rate);
  if (!(fpsAvg > 59.8 && fpsAvg < 60.1)) {
    throw new Error(`需要 ~60fps CFR 源，实测 avg_frame_rate=${v.avg_frame_rate}（${fpsAvg.toFixed(3)}）`);
  }
  if (!(Math.abs(fpsAvg - fpsR) < 0.05)) {
    throw new Error(`源帧率不稳定（r=${v.r_frame_rate} avg=${v.avg_frame_rate}），请先转 CFR 60fps`);
  }
  const w = +v.width, h = +v.height;
  if (!VALID_SIZES.some(([x, y]) => x === w && y === h)) {
    throw new Error(`仅支持 ${VALID_SIZES.map((s) => s.join('×')).join(' / ')}，实测 ${w}×${h}`);
  }
  const cs = (v.color_space || '').toLowerCase();
  if (cs && cs !== 'bt709' && cs !== 'unknown' && cs !== 'reserved') {
    throw new Error(`仅支持 BT.709 源，实测 color_space=${v.color_space}`);
  }
  return { w, h, fpsAvg, fpsStr: v.avg_frame_rate, duration: +j.format.duration || 0, codec: v.codec_name };
}

function scanLowRes(src) {
  const buf = run('ffmpeg', ['-v', 'error', '-i', src, '-vf', `scale=${LOW_RES_W}:${LOW_RES_H}:flags=area,format=gray`, '-f', 'rawvideo', '-'], { binary: true });
  const frameBytes = LOW_RES_W * LOW_RES_H;
  const mads = computeMads(buf, frameBytes);
  return { frames: mads.length, mads };
}

function sha256File(file) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.alloc(4 * 1024 * 1024);
  try {
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return h.digest('hex');
}

/**
 * 抽取指定源帧号为 PNG；返回 源帧号 → 绝对路径。
 * @param {string} src
 * @param {number[]} indices 升序、去重
 * @param {string} destDir
 * @param {string} prefix 输出文件名前缀（f_ / c_）
 */
function extractFrames(src, indices, destDir, prefix) {
  fs.mkdirSync(destDir, { recursive: true });
  const tmp = path.join(destDir, '_tmp');
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });
  const vf = `select='${buildSelectExpr(indices)}',${FRAME_FILTER}`;
  run('ffmpeg', ['-v', 'error', '-y', '-i', src, '-vf', vf, '-fps_mode', 'passthrough', '-start_number', '0', path.join(tmp, 'o_%05d.png')]);
  const files = fs.readdirSync(tmp).filter((f) => f.endsWith('.png')).sort();
  if (files.length !== indices.length) {
    throw new Error(`抽帧数量不符：期望 ${indices.length} 实得 ${files.length}（select 表达式或源解码异常）`);
  }
  const map = new Map();
  indices.forEach((idx, i) => {
    const name = `${prefix}${String(idx).padStart(5, '0')}.png`;
    const dst = path.join(destDir, name);
    fs.rmSync(dst, { force: true });
    fs.renameSync(path.join(tmp, files[i]), dst);
    map.set(idx, dst);
  });
  fs.rmSync(tmp, { recursive: true, force: true });
  return map;
}

function encodeCompressedVariant(src, bitrateKbps, destMp4) {
  fs.rmSync(destMp4, { force: true });
  run('ffmpeg', [
    '-v', 'error', '-y', '-i', src,
    '-vf', "select='not(mod(n\\,2))',setpts=N/30/TB,format=yuv420p",
    '-r', '30', '-c:v', 'libx264', '-preset', 'medium', '-pix_fmt', 'yuv420p',
    '-b:v', `${bitrateKbps}k`, '-maxrate', `${bitrateKbps}k`, '-bufsize', `${bitrateKbps * 2}k`,
    '-g', '60', '-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709',
    '-an', destMp4,
  ]);
}

function parseArgs(argv) {
  const a = {
    id: '', category: '', src: '', runs: 5, runLen: 4, smoke: false, holdout: false,
    compressed: '', out: DEFAULT_OUT, marginSec: MARGIN_SEC,
  };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    const next = () => argv[++i];
    if (k === '--id') a.id = next();
    else if (k === '--category') a.category = next();
    else if (k === '--src') a.src = next();
    else if (k === '--runs') a.runs = +next();
    else if (k === '--run-len') a.runLen = +next();
    else if (k === '--smoke') a.smoke = true;
    else if (k === '--holdout') a.holdout = true;
    else if (k === '--compressed') a.compressed = next();
    else if (k === '--out') a.out = next();
    else if (k === '--margin') a.marginSec = +next();
    else if (k === '--help' || k === '-h') { console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0]); process.exit(0); }
    else throw new Error('未知参数: ' + k);
  }
  return a;
}

function main() {
  const a = parseArgs(process.argv);
  if (!a.id || !a.category || !a.src) throw new Error('缺 --id / --category / --src');
  if (!/^[a-z0-9][a-z0-9-]*$/.test(a.id)) throw new Error('--id 仅允许小写字母/数字/连字符');
  if (!CATEGORIES.includes(a.category)) throw new Error(`--category 必须是 ${CATEGORIES.join('/')}`);
  if (!(a.runs >= 1 && a.runLen >= 1)) throw new Error('--runs / --run-len 需 ≥1');
  const src = path.resolve(a.src);
  if (!fs.existsSync(src)) throw new Error('源不存在: ' + src);
  const outDir = path.resolve(a.out);
  const ffmpegVersion = run('ffmpeg', ['-version']).split('\n')[0].trim();

  const info = probe(src);
  const { frames, mads } = scanLowRes(src);
  const picked = pickRuns(frames, mads, {
    runs: a.runs, runLen: a.runLen, fps: info.fpsAvg, marginSec: a.marginSec,
  });
  if (!picked) {
    throw new Error(`找不到 ${a.runs} 段合法连续对（每段 ${a.runLen} 对）；源帧数 ${frames}，可能有切镜/静止/时长不足`);
  }

  // 清理旧片段目录（仅本次 id 专属），重新抽取
  const clipRel = `frames/${a.id}`;
  const clipAbs = path.join(outDir, clipRel);
  fs.rmSync(clipAbs, { recursive: true, force: true });

  // 1) 干净帧：所需源帧号 = 每段从 A0 到 Blast 的全部连续帧
  const needed = new Set();
  for (const r of picked.runs) {
    const start = 2 * r.startPair;
    const end = start + 2 * r.pairs; // 含最后 B 帧
    for (let f = start; f <= end; f++) needed.add(f);
  }
  const idxList = [...needed].sort((x, y) => x - y);
  const cleanMap = extractFrames(src, idxList, path.join(clipAbs, 'clean'), 'f_');
  const rel = (abs) => path.relative(outDir, abs).split(path.sep).join('/');

  // 2) 压缩变体（可选）
  const variants = {};
  const bitrates = a.compressed ? a.compressed.split(',').map((x) => parseInt(x, 10)).filter((x) => x > 0) : [];
  for (const kbps of bitrates) {
    const vname = `cbr${kbps}`;
    const tmpMp4 = path.join(clipAbs, `_enc_${vname}.mp4`);
    encodeCompressedVariant(src, kbps, tmpMp4);
    // 30fps 压缩视频第 j 帧 ↔ 源偶帧 2j；pair idx=k 的 A 是 j=k，B 是 j=k+1
    const compSet = new Set();
    for (const p of picked.pairs) { compSet.add(p.idx); compSet.add(p.idx + 1); }
    const compIdx = [...compSet].sort((x, y) => x - y);
    const cmap = extractFrames(tmpMp4, compIdx, path.join(clipAbs, vname), 'c_');
    fs.rmSync(tmpMp4, { force: true });
    variants[vname] = cmap;
  }

  // 3) 组装 pairs
  const pairs = picked.pairs.map((p) => {
    const entry = {
      idx: p.idx, run: p.run, seq: p.seq,
      a: rel(cleanMap.get(p.aFrame)),
      gt: rel(cleanMap.get(p.gtFrame)),
      b: rel(cleanMap.get(p.bFrame)),
      motion: p.motion, motionBucket: p.motionBucket,
      smoke: !!(a.smoke && p.run === 0),
    };
    if (bitrates.length) {
      entry.variants = {};
      for (const kbps of bitrates) {
        const cmap = variants[`cbr${kbps}`];
        entry.variants[`cbr${kbps}`] = { a: rel(cmap.get(p.idx)), b: rel(cmap.get(p.idx + 1)) };
      }
    }
    return entry;
  });

  const clip = {
    id: a.id,
    category: a.category,
    holdout: a.holdout,
    smoke: a.smoke,
    width: info.w, height: info.h,
    texWidth: align16(info.w), texHeight: align16(info.h),
    fps: info.fpsStr,
    source: { name: path.basename(src), sha256: sha256File(src), frames, duration: info.duration, codec: info.codec },
    runs: picked.runs,
    pairs,
  };

  // 4) 合并写 corpus.json
  fs.mkdirSync(outDir, { recursive: true });
  const corpusPath = path.join(outDir, 'corpus.json');
  let corpus = { schema: 1, createdAt: new Date().toISOString(), meta: {}, clips: [] };
  if (fs.existsSync(corpusPath)) {
    try { corpus = JSON.parse(fs.readFileSync(corpusPath, 'utf8')); } catch { /* 损坏则重写 */ }
    if (!Array.isArray(corpus.clips)) corpus.clips = [];
  }
  corpus.schema = 1;
  corpus.meta = {
    ffmpeg: ffmpegVersion,
    frameFilter: FRAME_FILTER,
    lowRes: [LOW_RES_W, LOW_RES_H],
    cutMad: CUT_MAD, dupMad: DUP_MAD, marginSec: a.marginSec,
    motionThresholds: MOTION_THRESHOLDS,
    note: 'register pairs: A=f[2k], GT=f[2k+1], B=f[2k+2]; 30fps inputs are f[2k], f[2k+2]',
  };
  const existing = corpus.clips.findIndex((c) => c.id === a.id);
  if (existing >= 0) corpus.clips[existing] = clip; else corpus.clips.push(clip);
  corpus.clips.sort((x, y) => x.id.localeCompare(y.id));
  fs.writeFileSync(corpusPath, JSON.stringify(corpus, null, 2) + '\n', 'utf8');

  const motionCount = { low: 0, med: 0, high: 0 };
  for (const p of pairs) motionCount[p.motionBucket]++;
  console.log(`clip ${a.id} [${a.category}] ${info.w}×${info.h}@${info.fpsAvg.toFixed(2)} 源帧 ${frames}`);
  console.log(`  段 ${picked.runs.length} × ${a.runLen} 对 = ${pairs.length} 对；运动 low/med/high = ${motionCount.low}/${motionCount.med}/${motionCount.high}；smoke=${a.smoke} holdout=${a.holdout}`);
  if (bitrates.length) console.log(`  压缩变体: ${bitrates.map((b) => 'cbr' + b).join(', ')}`);
  console.log(`  manifest: ${corpusPath}`);
}

if (require.main === module) {
  try { main(); } catch (e) { console.error('prepare 失败: ' + e.message); process.exit(1); }
}

module.exports = {
  CATEGORIES, LOW_RES_W, LOW_RES_H, CUT_MAD, DUP_MAD, MARGIN_SEC, MOTION_THRESHOLDS, FRAME_FILTER,
  align16, parseRational, buildSelectExpr, computeMads, motionBucket, pickRuns,
};

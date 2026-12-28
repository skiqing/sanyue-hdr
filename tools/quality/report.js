#!/usr/bin/env node
/**
 * 画质基准报表：结果 JSON → Markdown（总体 / 分类别 / 按运动档 / 最差对）。
 *
 * 用法：
 *   node tools/quality/report.js [--result <json>] [--out <md>]
 * 无 --result 取 bench/quality/results/ 最新结果；无 --out 写到同目录 report-<stamp>.md。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { ROOT } = require('../lib/gpu-harness');

const DEFAULT_RESULTS = path.join(ROOT, 'bench', 'quality', 'results');

function f(v, d = 3) {
  return typeof v === 'number' && isFinite(v) ? v.toFixed(d) : '—';
}

function renderReport(result) {
  const r = result;
  const L = [];
  L.push(`# RIFE 画质基准报告（${r.suite} / ${r.variant}）`);
  L.push('');
  L.push(`- 生成时间：${r.createdAt}`);
  L.push(`- 范围：${r.scope}（${r.note || ''}）`);
  L.push(`- 语料：${r.corpus.clips} 片段 / ${r.corpus.pairs} 对（${r.corpus.path}；${r.corpus.ffmpeg}）`);
  if (r.weights) L.push(`- 权重：${r.weights.file} sha256=${String(r.weights.sha256).slice(0, 16)}…`);
  const gpu = r.env && r.env.gpu;
  if (gpu) L.push(`- GPU：${[gpu.vendor, gpu.architecture, gpu.device].filter(Boolean).join(' ') || gpu.description || '未知'}`);
  L.push('');
  L.push('## 总体');
  L.push('');
  L.push('| 指标 | RIFE | nearest（A） | blend（(A+B)/2） |');
  L.push('|---|---|---|---|');
  const ov = r.overall;
  L.push(`| PSNR-Y (dB) | ${f(ov.psnrY)} | ${f(ov.nearest && ov.nearest.psnrY)} | ${f(ov.blend && ov.blend.psnrY)} |`);
  L.push(`| SSIM-Y | ${f(ov.ssimY, 5)} | — | — |`);
  L.push(`| HF-PSNR (dB) | ${f(ov.hfPsnr)} | ${f(ov.nearest && ov.nearest.hfPsnr)} | ${f(ov.blend && ov.blend.hfPsnr)} |`);
  L.push(`| 时序误差 | ${f(ov.temporal, 4)} | — | — |`);
  L.push(`| p99 绝对误差 | ${f(ov.p99Abs, 2)} | — | — |`);
  L.push('');
  L.push('## 分类别');
  L.push('');
  L.push('| 类别 | 对 | PSNR-Y | SSIM-Y | HF-PSNR | 时序误差 | blend PSNR | nearest PSNR |');
  L.push('|---|---|---|---|---|---|---|---|');
  for (const [cat, s] of Object.entries(r.byCategory || {})) {
    L.push(`| ${cat} | ${s.nPairs} | ${f(s.psnrY)} | ${f(s.ssimY, 5)} | ${f(s.hfPsnr)} | ${f(s.temporal, 4)} | ${f(s.blend && s.blend.psnrY)} | ${f(s.nearest && s.nearest.psnrY)} |`);
  }
  L.push('');
  L.push('## 按运动档');
  L.push('');
  L.push('| 运动档 | 对 | PSNR-Y | SSIM-Y | HF-PSNR | 时序误差 | blend PSNR | nearest PSNR |');
  L.push('|---|---|---|---|---|---|---|---|');
  for (const [k, s] of Object.entries(r.byMotion || {})) {
    L.push(`| ${k} | ${s.nPairs} | ${f(s.psnrY)} | ${f(s.ssimY, 5)} | ${f(s.hfPsnr)} | ${f(s.temporal, 4)} | ${f(s.blend && s.blend.psnrY)} | ${f(s.nearest && s.nearest.psnrY)} |`);
  }
  L.push('');
  L.push('## 最差 10 对');
  L.push('');
  L.push('| # | 片段 | 对 k | 类别 | 运动 | PSNR-Y | SSIM-Y | HF-PSNR |');
  L.push('|---|---|---|---|---|---|---|---|');
  (r.worstPairs || []).forEach((w, i) => {
    L.push(`| ${i + 1} | ${w.clip} | ${w.pairIdx} | ${w.category} | ${w.motionBucket} | ${f(w.psnrY)} | ${f(w.ssimY, 5)} | ${f(w.hfPsnr)} |`);
  });
  L.push('');
  L.push('## 说明');
  L.push('');
  L.push('- 指标定义见 `docs/quality-bench-design-2026-12-28.md`；逐对数据在结果 JSON 的 `pairs` 中。');
  L.push('- 本基准为**模型层**离线评估，不含调度（静态早退/切镜/seek）、外部纹理拷贝与画布合成。');
  L.push('');
  return L.join('\n');
}

function parseArgs(argv) {
  const a = { result: '', out: '' };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--result') a.result = argv[++i];
    else if (k === '--out') a.out = argv[++i];
    else if (k === '--help' || k === '-h') { console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0]); process.exit(0); }
    else throw new Error('未知参数: ' + k);
  }
  return a;
}

function latestResult() {
  if (!fs.existsSync(DEFAULT_RESULTS)) return '';
  const files = fs.readdirSync(DEFAULT_RESULTS)
    .filter((x) => x.endsWith('.json'))
    .map((x) => ({ x, t: fs.statSync(path.join(DEFAULT_RESULTS, x)).mtimeMs }))
    .sort((p, q) => q.t - p.t);
  return files.length ? path.join(DEFAULT_RESULTS, files[0].x) : '';
}

function main() {
  const a = parseArgs(process.argv);
  const resPath = a.result ? path.resolve(a.result) : latestResult();
  if (!resPath || !fs.existsSync(resPath)) {
    console.error('报表失败：找不到结果 JSON（先跑 quality:smoke 或 quality）');
    return 1;
  }
  const result = JSON.parse(fs.readFileSync(resPath, 'utf8'));
  const md = renderReport(result);
  let out = a.out;
  if (!out) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    out = path.join(path.dirname(resPath), `report-${stamp}-${result.suite}-${result.variant}.md`);
  }
  fs.writeFileSync(out, md, 'utf8');
  console.log('报表：' + path.relative(ROOT, path.resolve(out)).split(path.sep).join('/'));
  return 0;
}

if (require.main === module) {
  try { process.exit(main()); } catch (e) {
    console.error('报表失败: ' + (e && e.stack || e));
    process.exit(1);
  }
}

module.exports = { renderReport };

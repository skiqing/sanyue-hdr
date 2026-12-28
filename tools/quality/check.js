#!/usr/bin/env node
/**
 * 画质基准门禁：把一次 bench 结果与 tools/quality-baseline.json 比较。
 *
 * 用法：
 *   node tools/quality/check.js [--result <json>] [--baseline <json>]
 * 无 --result 时取 bench/quality/results/ 下最新的一份结果 JSON。
 *
 * 退出码：PASS/WARN 0；FAIL 1；缺基线/结果 → 缺基线 SKIP 0，缺结果报错 1。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { ROOT } = require('../lib/gpu-harness');

const DEFAULT_RESULTS = path.join(ROOT, 'bench', 'quality', 'results');
const DEFAULT_BASELINE = path.join(ROOT, 'tools', 'quality-baseline.json');

const DEFAULT_THRESHOLDS = {
  psnrDropFail: 0.10,
  psnrDropWarn: 0.05,
  ssimDropFail: 0.002,
  hfDropFail: 0.15,
  hfDropWarn: 0.07,
  temporalRiseFailPct: 5,
  worstDropFail: 0.5,
  categoryPsnrDropFail: 0.20,
  categoryPsnrDropWarn: 0.10,
};

function fmt(v, d = 3) {
  return typeof v === 'number' && isFinite(v) ? v.toFixed(d) : String(v);
}

/**
 * 纯函数：结果 vs 基线 → 检查项列表。
 * @returns {{ok:boolean, checks:Array<{name:string, level:'PASS'|'WARN'|'FAIL', detail:string}>}}
 */
function evaluateGate(result, baseline, override) {
  const th = { ...DEFAULT_THRESHOLDS, ...(baseline.thresholds || {}), ...(override || {}) };
  const checks = [];
  const add = (name, level, detail) => checks.push({ name, level, detail });

  if (result.suite !== baseline.suite || result.variant !== baseline.variant) {
    add('套件/变体一致', 'FAIL',
      `结果 ${result.suite}/${result.variant} 与基线 ${baseline.suite}/${baseline.variant} 不一致，不可比`);
    return { ok: false, checks };
  }
  const cur = result.overall || {};
  const base = baseline.overall || {};

  // 1) 总体 PSNR-Y
  if (typeof base.psnrY !== 'number' || typeof cur.psnrY !== 'number') {
    add('总体 PSNR-Y', 'FAIL', '缺 overall.psnrY');
  } else {
    const drop = base.psnrY - cur.psnrY;
    const level = drop > th.psnrDropFail ? 'FAIL' : (drop > th.psnrDropWarn ? 'WARN' : 'PASS');
    add('总体 PSNR-Y', level, `${fmt(cur.psnrY)} dB（基线 ${fmt(base.psnrY)}，Δ ${fmt(cur.psnrY - base.psnrY, 3)}，降幅阈值 ${th.psnrDropFail}/${th.psnrDropWarn} dB）`);
  }

  // 2) 总体 SSIM-Y
  if (typeof base.ssimY !== 'number' || typeof cur.ssimY !== 'number') {
    add('总体 SSIM-Y', 'FAIL', '缺 overall.ssimY');
  } else {
    const drop = base.ssimY - cur.ssimY;
    const level = drop > th.ssimDropFail ? 'FAIL' : 'PASS';
    add('总体 SSIM-Y', level, `${fmt(cur.ssimY, 5)}（基线 ${fmt(base.ssimY, 5)}，Δ ${fmt(cur.ssimY - base.ssimY, 5)}，降幅阈值 ${th.ssimDropFail}）`);
  }

  // 3) 总体 HF-PSNR
  if (typeof base.hfPsnr !== 'number' || typeof cur.hfPsnr !== 'number') {
    add('总体 HF-PSNR', 'FAIL', '缺 overall.hfPsnr');
  } else {
    const drop = base.hfPsnr - cur.hfPsnr;
    const level = drop > th.hfDropFail ? 'FAIL' : (drop > th.hfDropWarn ? 'WARN' : 'PASS');
    add('总体 HF-PSNR', level, `${fmt(cur.hfPsnr)} dB（基线 ${fmt(base.hfPsnr)}，Δ ${fmt(cur.hfPsnr - base.hfPsnr, 3)}，降幅阈值 ${th.hfDropFail}/${th.hfDropWarn} dB）`);
  }

  // 4) 时序误差
  const bt = base.temporal;
  const ct = cur.temporal;
  if (typeof bt !== 'number' || typeof ct !== 'number') {
    add('时序误差', 'PASS', '无时序样本（或基线未记录），跳过');
  } else if (bt <= 0) {
    add('时序误差', ct > 0 ? 'FAIL' : 'PASS', `基线 ${fmt(bt)} → ${fmt(ct)}`);
  } else {
    const risePct = ((ct - bt) / bt) * 100;
    const level = risePct > th.temporalRiseFailPct ? 'FAIL' : 'PASS';
    add('时序误差', level, `${fmt(ct, 4)}（基线 ${fmt(bt, 4)}，Δ ${fmt(risePct, 2)}%，阈值 +${th.temporalRiseFailPct}%）`);
  }

  // 5) 最差对 PSNR
  const bw = baseline.worstPair && baseline.worstPair.psnrY;
  const cw = (result.worstPairs && result.worstPairs[0] && result.worstPairs[0].psnrY);
  if (typeof bw !== 'number' || typeof cw !== 'number') {
    add('最差对 PSNR', 'FAIL', '缺最差对 PSNR');
  } else {
    const drop = bw - cw;
    const level = drop > th.worstDropFail ? 'FAIL' : 'PASS';
    const cInfo = result.worstPairs[0];
    add('最差对 PSNR', level, `${fmt(cw)} dB（基线 ${fmt(bw)}，Δ ${fmt(cw - bw, 3)}；当前最差 ${cInfo.clip} k=${cInfo.pairIdx}，阈值 -${th.worstDropFail} dB）`);
  }

  // 6) 分类别 PSNR（防止均值掩盖某一类回归）
  const baseCat = baseline.byCategory || {};
  const curCat = result.byCategory || {};
  for (const cat of Object.keys(baseCat).sort()) {
    const bv = baseCat[cat] && baseCat[cat].psnrY;
    const cv = curCat[cat] && curCat[cat].psnrY;
    if (typeof bv !== 'number') continue;
    if (typeof cv !== 'number') {
      add(`类别 ${cat} PSNR-Y`, 'FAIL', '结果里缺少该类别');
      continue;
    }
    const drop = bv - cv;
    const level = drop > th.categoryPsnrDropFail ? 'FAIL' : (drop > th.categoryPsnrDropWarn ? 'WARN' : 'PASS');
    add(`类别 ${cat} PSNR-Y`, level, `${fmt(cv)} dB（基线 ${fmt(bv)}，Δ ${fmt(cv - bv, 3)}，降幅阈值 ${th.categoryPsnrDropFail}/${th.categoryPsnrDropWarn} dB）`);
  }
  const ok = checks.every((c) => c.level !== 'FAIL');
  return { ok, checks };
}

function parseArgs(argv) {
  const a = { result: '', baseline: DEFAULT_BASELINE };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--result') a.result = argv[++i];
    else if (k === '--baseline') a.baseline = argv[++i];
    else if (k === '--help' || k === '-h') { console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0]); process.exit(0); }
    else throw new Error('未知参数: ' + k);
  }
  return a;
}

function latestResult() {
  if (!fs.existsSync(DEFAULT_RESULTS)) return '';
  const files = fs.readdirSync(DEFAULT_RESULTS)
    .filter((f) => f.endsWith('.json'))
    .map((f) => ({ f, t: fs.statSync(path.join(DEFAULT_RESULTS, f)).mtimeMs }))
    .sort((x, y) => y.t - x.t);
  return files.length ? path.join(DEFAULT_RESULTS, files[0].f) : '';
}

function main() {
  const a = parseArgs(process.argv);
  const basePath = path.resolve(a.baseline);
  if (!fs.existsSync(basePath)) {
    console.log('SKIP: 尚无画质基线（' + path.relative(ROOT, basePath) + '）。先跑 quality:smoke --record-baseline 并提交基线。');
    return 0;
  }
  const resPath = a.result ? path.resolve(a.result) : latestResult();
  if (!resPath || !fs.existsSync(resPath)) {
    console.error('画质基准门禁：找不到结果 JSON（先跑 quality:smoke 或 quality；或用 --result 指定）');
    return 1;
  }
  const baseline = JSON.parse(fs.readFileSync(basePath, 'utf8'));
  const result = JSON.parse(fs.readFileSync(resPath, 'utf8'));
  console.log(`== 画质基准门禁（suite=${result.suite} variant=${result.variant}）==`);
  console.log(`结果: ${path.relative(ROOT, resPath).split(path.sep).join('/')}`);
  const { ok, checks } = evaluateGate(result, baseline);
  let pass = 0, warn = 0, fail = 0;
  for (const c of checks) {
    if (c.level === 'PASS') pass++; else if (c.level === 'WARN') warn++; else fail++;
    console.log(`${c.level.padEnd(4)} ${c.name}：${c.detail}`);
  }
  console.log(`结论：画质基准 ${ok ? 'PASS' : 'FAIL'}（${pass} PASS / ${warn} WARN / ${fail} FAIL）`);
  return ok ? 0 : 1;
}

if (require.main === module) {
  try { process.exit(main()); } catch (e) {
    console.error('画质基准门禁失败: ' + (e && e.stack || e));
    process.exit(1);
  }
}

module.exports = { DEFAULT_THRESHOLDS, evaluateGate };

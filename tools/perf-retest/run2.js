#!/usr/bin/env node
'use strict';
/* RIFE 重测 · 第二轮 runner */
const fs = require('fs');
const path = require('path');
const { runInChrome } = require(require('path').join(__dirname, '..', 'lib', 'gpu-harness.js'));

const SRC = require('path').resolve(__dirname, '..', '..');
const HERE = __dirname;
const OUT = path.join(HERE, 'result2.json');

(async () => {
  const rt = fs.readFileSync(path.join(SRC, 'src/content/rife-rt.js'), 'utf8');
  const page = fs.readFileSync(path.join(HERE, 'page2.js'), 'utf8');
  const binB64 = fs.readFileSync(path.join(SRC, 'src/content/weights/rt_v7s.bin')).toString('base64');
  const manifest = JSON.parse(fs.readFileSync(path.join(SRC, 'src/content/weights/rt_v7s.json'), 'utf8'));
  const html = `<!doctype html><meta charset="utf-8"><script>window.__BIN_B64=${JSON.stringify(binB64)};window.__MANIFEST=${JSON.stringify(manifest)};</script><script>${rt}
;${page}</script>`;
  const t0 = Date.now();
  const run = await runInChrome(html, 'window.__run2()', { warmupMs: 1500, timeoutMs: 420000 });
  fs.writeFileSync(OUT, JSON.stringify(run, null, 2), 'utf8');
  console.log('elapsed ' + ((Date.now() - t0) / 1000).toFixed(1) + 's');
  console.log(summary(run));
})().catch((e) => { console.error('FAIL: ' + (e && e.stack || e)); process.exit(1); });

function summary(run) {
  const L = []; const p = (s) => L.push(s);
  if (!run) return 'no result';
  if (run.skipped) return 'SKIP ' + run.skipped;
  if (run.errors && run.errors.length) p('errors: ' + run.errors.join(' | '));
  p('adapter ' + JSON.stringify(run.adapter) + ' features ' + JSON.stringify(run.features));
  const ex = run.ex || {};
  if (ex.tune) p('tuneConvRB: took ' + ex.tune.tookMs + 'ms best=' + JSON.stringify(ex.tune.best));
  if (ex.baseline) p('baseline throughput: ' + JSON.stringify(ex.baseline.throughput) + '\n         latency: ' + JSON.stringify(ex.baseline.latency));
  if (ex.tuned) p('tuned    throughput: ' + JSON.stringify(ex.tuned.throughput) + '\n         latency: ' + JSON.stringify(ex.tuned.latency));
  for (const k of ['tsDefault', 'tsTuned', 'tsStaticArmed']) {
    const t = ex[k];
    if (!t) continue;
    p('\n== ' + k + ' == dispatches=' + t.dispatches + ' passes=' + t.passes + ' spanMed=' + t.spanMed + ' spans=' + JSON.stringify(t.spans));
    p('  durMed: ' + JSON.stringify(t.durMed) + '\n  sumDurMed=' + t.sumDurMed);
  }
  if (ex.backlog2) p('\n== backlog2 ==\n' + JSON.stringify(ex.backlog2, null, 1));
  if (ex.dispatchThroughput) p('\n== dispatchThroughput (per submit ms) ==\n' + JSON.stringify(ex.dispatchThroughput));
  return L.join('\n');
}

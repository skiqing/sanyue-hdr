#!/usr/bin/env node
'use strict';
/* RIFE 重测 · 第三轮 runner */
const fs = require('fs');
const path = require('path');
const { runInChrome } = require(require('path').join(__dirname, '..', 'lib', 'gpu-harness.js'));
const SRC = require('path').resolve(__dirname, '..', '..');
const HERE = __dirname;
const OUT = path.join(HERE, 'result3.json');

(async () => {
  const rt = fs.readFileSync(path.join(SRC, 'src/content/rife-rt.js'), 'utf8');
  const page = fs.readFileSync(path.join(HERE, 'page3.js'), 'utf8');
  const binB64 = fs.readFileSync(path.join(SRC, 'src/content/weights/rt_v7s.bin')).toString('base64');
  const manifest = JSON.parse(fs.readFileSync(path.join(SRC, 'src/content/weights/rt_v7s.json'), 'utf8'));
  const html = `<!doctype html><meta charset="utf-8"><script>window.__BIN_B64=${JSON.stringify(binB64)};window.__MANIFEST=${JSON.stringify(manifest)};</script><script>${rt}
;${page}</script>`;
  const t0 = Date.now();
  const run = await runInChrome(html, 'window.__run3()', { warmupMs: 1500, timeoutMs: 420000 });
  fs.writeFileSync(OUT, JSON.stringify(run, null, 2), 'utf8');
  console.log('elapsed ' + ((Date.now() - t0) / 1000).toFixed(1) + 's');
  const ex = run.ex || {};
  if (run.errors && run.errors.length) console.log('errors: ' + run.errors.join(' | '));
  console.log('tpDefault ' + JSON.stringify(ex.tpDefault));
  console.log('tpTuned   ' + JSON.stringify(ex.tpTuned));
  console.log('tp864_def ' + JSON.stringify(ex.tp864_default));
  console.log('equiv     ' + JSON.stringify(ex.equiv));
  for (const k of ['tsDefault', 'tsTuned', 'tsStaticArmed']) {
    const t = ex[k]; if (!t) continue;
    console.log('\n== ' + k + ' == dispatches=' + t.dispatches + ' spanMed=' + t.spanMed + ' spans=' + JSON.stringify(t.spans));
    console.log('  durMed: ' + JSON.stringify(t.durMed));
    console.log('  sumDurMed=' + t.sumDurMed);
  }
  console.log('\n== backlog3 ==');
  for (const [k, v] of Object.entries(ex.backlog3 || {})) console.log(' ', k.padEnd(26), JSON.stringify(v));
})().catch((e) => { console.error('FAIL: ' + (e && e.stack || e)); process.exit(1); });

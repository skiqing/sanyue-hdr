#!/usr/bin/env node
'use strict';
/* RIFE 重测 · 第四轮 runner */
const fs = require('fs');
const path = require('path');
const { runInChrome } = require(require('path').join(__dirname, '..', 'lib', 'gpu-harness.js'));
const SRC = require('path').resolve(__dirname, '..', '..');
const HERE = __dirname;
(async () => {
  const rt = fs.readFileSync(path.join(SRC, 'src/content/rife-rt.js'), 'utf8');
  const page = fs.readFileSync(path.join(HERE, 'page4.js'), 'utf8');
  const binB64 = fs.readFileSync(path.join(SRC, 'src/content/weights/rt_v7s.bin')).toString('base64');
  const manifest = JSON.parse(fs.readFileSync(path.join(SRC, 'src/content/weights/rt_v7s.json'), 'utf8'));
  const html = `<!doctype html><meta charset="utf-8"><script>window.__BIN_B64=${JSON.stringify(binB64)};window.__MANIFEST=${JSON.stringify(manifest)};</script><script>${rt}
;${page}</script>`;
  const run = await runInChrome(html, 'window.__run4()', { warmupMs: 1500, timeoutMs: 300000 });
  fs.writeFileSync(path.join(HERE, 'result4.json'), JSON.stringify(run, null, 2), 'utf8');
  if (run.errors && run.errors.length) console.log('errors: ' + run.errors.join(' | '));
  for (const [k, v] of Object.entries(run.ex || {})) console.log(k.padEnd(26), JSON.stringify(v));
})().catch((e) => { console.error('FAIL: ' + (e && e.stack || e)); process.exit(1); });

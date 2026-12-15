#!/usr/bin/env node
'use strict';
/* RIFE 2.2.x 性能重测 · runner：拼页面 → 无头 Chrome 真 GPU 跑 page.js → 存原始 JSON */
const fs = require('fs');
const path = require('path');
const { runInChrome } = require(require('path').join(__dirname, '..', 'lib', 'gpu-harness.js'));

const SRC = require('path').resolve(__dirname, '..', '..');
const HERE = __dirname;
const OUT = path.join(HERE, 'result.json');

(async () => {
  const rt = fs.readFileSync(path.join(SRC, 'src/content/rife-rt.js'), 'utf8');
  const page = fs.readFileSync(path.join(HERE, 'page.js'), 'utf8');
  const binB64 = fs.readFileSync(path.join(SRC, 'src/content/weights/rt_v7s.bin')).toString('base64');
  const manifest = JSON.parse(fs.readFileSync(path.join(SRC, 'src/content/weights/rt_v7s.json'), 'utf8'));
  for (const [name, s] of [['rife-rt.js', rt], ['page.js', page]]) {
    if (/<\/script/i.test(s)) throw new Error(name + ' 含 </script>，不能直接内联');
  }
  const html = `<!doctype html><meta charset="utf-8"><script>window.__BIN_B64=${JSON.stringify(binB64)};window.__MANIFEST=${JSON.stringify(manifest)};</script><script>${rt}</script><script>${page}</script>`;
  const t0 = Date.now();
  const run = await runInChrome(html, 'window.__run()', { warmupMs: 1500, timeoutMs: 420000 });
  fs.writeFileSync(OUT, JSON.stringify(run, null, 2), 'utf8');
  console.log('elapsed ' + ((Date.now() - t0) / 1000).toFixed(1) + 's, result bytes ' + fs.statSync(OUT).size);
  console.log(summary(run));
})().catch((e) => { console.error('FAIL: ' + (e && e.stack || e)); process.exit(1); });

function summary(run) {
  const L = [];
  const p = (s) => L.push(s);
  if (!run) return 'no result';
  if (run.skipped) return 'SKIP: ' + run.skipped;
  if (run.fatal) return 'FATAL: ' + run.fatal;
  if (run.errors && run.errors.length) p('errors: ' + run.errors.join(' | '));
  p('adapter: ' + JSON.stringify(run.adapter) + ' features=' + JSON.stringify(run.features));
  const ex = run.ex || {};
  if (ex.resolution) {
    p('\n== Exp1 多分辨率（runPair 生产口径，单位 ms）==');
    p('res        px        lat_med lat_min lat_p75  thru_med thru_min js_med');
    for (const r of ex.resolution) {
      p(`${r.res.padEnd(10)} ${String(r.px).padEnd(9)} ${String(r.latency.med).padEnd(8)} ${String(r.latency.min).padEnd(8)} ${String(r.latency.p75).padEnd(8)} ${String(r.throughput.med).padEnd(9)} ${String(r.throughput.min).padEnd(9)} ${r.jsEncode.med}`);
    }
  }
  if (ex.micro) {
    p('\n== Exp2 dispatch 微基准（submit→done 中位 ms）==');
    const t = ex.micro.tiny;
    const Ds = Object.keys(t.samePass);
    p('D:          ' + Ds.join('    '));
    for (const mode of ['samePass', 'multiPass', 'multiSubmit']) {
      p(mode.padEnd(12) + Ds.map((d) => String(t[mode][d].med).padEnd(6)).join(' '));
    }
    p('heavy samePass: ' + Object.keys(ex.micro.heavy.samePass).map((d) => 'D=' + d + ' ' + ex.micro.heavy.samePass[d].med + 'ms').join(' | '));
    p('throughput per submit (40 连发): ' + JSON.stringify(ex.micro.throughputPerSubmit));
  }
  if (ex.ablation720) {
    p('\n== Exp3 720p 消融（ms）==');
    p('cfg                      lat_med  lat_min  thru_med  js_med');
    for (const [k, v] of Object.entries(ex.ablation720)) {
      p(k.padEnd(24) + String(v.latency.med).padEnd(9) + String(v.latency.min).padEnd(9) + String(v.throughput.med).padEnd(10) + String(v.jsEncode.med));
    }
  }
  if (ex.pollStatic) {
    p('\n== Exp4 pollStatic 读回 ==');
    p('pollOnly: ' + JSON.stringify(ex.pollStatic.pollCallOnly) + '\nfullCycle(with poll): ' + JSON.stringify(ex.pollStatic.fullCycle));
  }
  if (ex.backlog) {
    p('\n== Exp5 队列积压污染 ==');
    for (const [k, v] of Object.entries(ex.backlog)) {
      if (k === 'backlogCal') { p('backlogCal: ' + JSON.stringify(v)); continue; }
      p(k.padEnd(28) + 'med=' + String(v.med).padEnd(7) + ' min=' + String(v.min).padEnd(7) + ' max=' + v.max);
    }
  }
  if (ex.timestamps) {
    p('\n== Exp6 GPU 时间戳 ==');
    p('-- pass 级 --');
    for (const r of ex.timestamps.passLevel) p(JSON.stringify(r));
    p('-- 逐 dispatch 级 --');
    for (const r of ex.timestamps.perDispatch.runs) {
      p(`wall=${r.wall} span=${r.gpuSpan} dispatches=${r.dispatches} passes=${r.passes} sumDur=${r.sumDispatchMs} medDur=${r.dispatchMed} sumGap=${r.sumGapMs} medGap=${r.gapMed}`);
      p('  dur: ' + JSON.stringify(r.dispatchDurations));
      p('  gap: ' + JSON.stringify(r.dispatchGaps));
    }
  }
  return L.join('\n');
}

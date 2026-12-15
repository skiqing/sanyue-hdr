'use strict';
/* RIFE 重测 · 第二轮：autotune 收益上限 / 准确的时间戳分解 / 队列积压 / dispatch 边际开销 */
window.__run2 = async () => {
  const now = () => performance.now();
  const sorted = (a) => [...a].sort((x, y) => x - y);
  const med = (a) => { const s = sorted(a); return s.length ? s[Math.floor(s.length / 2)] : null; };
  const qt = (s, p) => { const pos = (s.length - 1) * p; const lo = Math.floor(pos), hi = Math.ceil(pos); return lo === hi ? s[lo] : s[lo] + (s[hi] - s[lo]) * (pos - lo); };
  const st = (a) => { if (!a || !a.length) return null; const s = sorted(a); const sum = s.reduce((x, y) => x + y, 0); return { n: s.length, min: +s[0].toFixed(3), p25: +qt(s, 0.25).toFixed(3), med: +qt(s, 0.5).toFixed(3), mean: +(sum / s.length).toFixed(3), p75: +qt(s, 0.75).toFixed(3), max: +s[s.length - 1].toFixed(3) }; };
  const out = { ex: {}, errors: [] };
  try {
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) return { skipped: 'no adapter' };
    let info = {}; try { info = adapter.info || {}; } catch (e) {}
    const req = ['shader-f16'];
    if (adapter.features.has('timestamp-query')) req.push('timestamp-query');
    if (adapter.features.has('chromium-experimental-timestamp-query-inside-passes')) req.push('chromium-experimental-timestamp-query-inside-passes');
    if (adapter.features.has('subgroups')) req.push('subgroups');
    const device = await adapter.requestDevice({ requiredFeatures: req });
    out.adapter = { vendor: info.vendor || '', architecture: info.architecture || '' };
    out.features = { ts: device.features.has('timestamp-query'), inside: device.features.has('chromium-experimental-timestamp-query-inside-passes'), subgroups: device.features.has('subgroups') };

    const BIN = Uint8Array.from(atob(window.__BIN_B64), (c) => c.charCodeAt(0)).buffer;
    const MAN = window.__MANIFEST;
    const mkTex = (W, H, shift) => {
      const px = new Uint8Array(W * H * 4);
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const sx = (x + shift) % W;
        const v = sx < W * 0.5 ? Math.round((sx / (W * 0.5)) * 255) : (Math.floor(sx / 8) % 2 === Math.floor(y / 8) % 2 ? 220 : 35);
        const i = (y * W + x) * 4; px[i] = px[i + 1] = px[i + 2] = v; px[i + 3] = 255;
      }
      const t = device.createTexture({ size: [W, H, 1], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC });
      device.queue.writeTexture({ texture: t }, px, { bytesPerRow: W * 4 }, [W, H]);
      return t;
    };
    const mkOut = (W, H) => device.createTexture({ size: [W, H, 1], format: 'rgba8unorm', usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC });
    const mkRT = (W, H, extra) => createRT(device, Object.assign({ w: W, h: H, weightsBin: BIN, weightsManifest: MAN, textureInput: true, textureOutput: true, sparseRefine: true }, extra || {}));

    // heater
    const heater = (() => {
      const code = `
@group(0) @binding(0) var<storage, read_write> b: array<f32>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) g: vec3<u32>) {
  var x = b[g.x & 1023u];
  for (var k = 0u; k < 3000u; k++) { x = x * 1.00001 + 0.00001; }
  b[g.x & 1023u] = x;
}`;
      const pipe = device.createComputePipeline({ layout: 'auto', compute: { module: device.createShaderModule({ code }), entryPoint: 'main' } });
      const buf = device.createBuffer({ size: 1024 * 4, usage: GPUBufferUsage.STORAGE });
      const bg = device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: buf } }] });
      const one = () => { const e = device.createCommandEncoder(); const p = e.beginComputePass(); p.setPipeline(pipe); p.setBindGroup(0, bg); p.dispatchWorkgroups(1024); p.end(); device.queue.submit([e.finish()]); };
      return { heat: async (ms) => { const t0 = now(); while (now() - t0 < ms) { one(); await device.queue.onSubmittedWorkDone(); } }, one };
    })();

    // ---------- A. autotune ----------
    let best = null;
    try {
      const t0 = now();
      best = await tuneConvRB(device, { ci: 96, co: 96, w16: 80, h16: 45, s2ci: 48 });
      out.ex.tune = { tookMs: Math.round(now() - t0), best: JSON.parse(JSON.stringify(best)) };
    } catch (e) { out.errors.push('tune: ' + String(e && e.stack || e)); }

    const W = 1280, H = 720;
    const texA = mkTex(W, H, 0), texB = mkTex(W, H, 1), outT = mkOut(W, H);

    // ---------- B. default vs tuned ----------
    async function measureRT(extra, label) {
      const rt = await mkRT(W, H, extra);
      await heater.heat(250);
      for (let i = 0; i < 20; i++) rt.runPair(texA, texB, 0.5, outT);
      await device.queue.onSubmittedWorkDone();
      const tp = [];
      for (let r = 0; r < 6; r++) { const t0 = now(); for (let k = 0; k < 16; k++) rt.runPair(texA, texB, 0.5, outT); await device.queue.onSubmittedWorkDone(); tp.push((now() - t0) / 16); }
      const lat = [];
      for (let i = 0; i < 25; i++) { const t0 = now(); rt.runPair(texA, texB, 0.5, outT); await device.queue.onSubmittedWorkDone(); lat.push(now() - t0); }
      return { rt, throughput: st(tp), latency: st(lat) };
    }
    const def = await measureRT({}, 'default');
    out.ex.baseline = { throughput: def.throughput, latency: def.latency };
    let tun = null;
    if (best) {
      try { tun = await measureRT({ convTune: best }, 'tuned'); out.ex.tuned = { throughput: tun.throughput, latency: tun.latency }; }
      catch (e) { out.errors.push('tuned rt: ' + String(e && e.stack || e)); }
    }

    // ---------- C. 逐 dispatch 时间戳（多轮取中位，压制时钟抖动） ----------
    const QN = 512;
    const qs = device.createQuerySet({ type: 'timestamp', count: QN });
    const resBuf = device.createBuffer({ size: QN * 8, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
    const readBuf = device.createBuffer({ size: QN * 8, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const origCreate = device.createCommandEncoder.bind(device);
    const origSubmit = device.queue.submit.bind(device.queue);
    const hook = { on: false, idx: 0, events: [], dispatches: 0, passes: 0 };
    const wrapPass = (real, kind) => new Proxy(real, {
      get(tgt, p) {
        if (p === 'dispatchWorkgroups' || p === 'dispatchWorkgroupsIndirect') {
          return (...args) => {
            if (hook.on) { real.writeTimestamp(qs, hook.idx); hook.events.push({ k: 'ds', kind }); hook.idx++; }
            const r = tgt[p](...args);
            if (hook.on) { real.writeTimestamp(qs, hook.idx); hook.events.push({ k: 'de', kind }); hook.idx++; }
            hook.dispatches++;
            return r;
          };
        }
        if (p === 'end') {
          return () => {
            if (hook.on) { real.writeTimestamp(qs, hook.idx); hook.events.push({ k: 'pe', kind }); hook.idx++; }
            return tgt.end();
          };
        }
        const v = tgt[p]; return typeof v === 'function' ? v.bind(tgt) : v;
      },
    });
    device.createCommandEncoder = function () {
      const enc = origCreate();
      return new Proxy(enc, {
        get(tgt, p) {
          if (p === 'beginComputePass') return (...a) => { if (hook.on) { hook.passes++; tgt.writeTimestamp(qs, hook.idx); hook.events.push({ k: 'ps', kind: 'c' }); hook.idx++; } return wrapPass(tgt.beginComputePass(...a), 'c'); };
          if (p === 'beginRenderPass') return (...a) => { if (hook.on) { hook.passes++; tgt.writeTimestamp(qs, hook.idx); hook.events.push({ k: 'ps', kind: 'r' }); hook.idx++; } return wrapPass(tgt.beginRenderPass(...a), 'r'); };
          const v = tgt[p]; return typeof v === 'function' ? v.bind(tgt) : v;
        },
      });
    };
    const timedRun = async (rt, repeats) => {
      const runs = [];
      for (let rep = 0; rep < repeats; rep++) {
        await heater.heat(120);
        for (let i = 0; i < 8; i++) rt.runPair(texA, texB, 0.5, outT); // 预热时钟 + 不 await
        hook.idx = 0; hook.events = []; hook.dispatches = 0; hook.passes = 0; hook.on = true;
        rt.runPair(texA, texB, 0.5, outT);
        hook.on = false;
        await origSubmit && device.queue.onSubmittedWorkDone();
        const used = hook.idx;
        const enc2 = origCreate();
        enc2.resolveQuerySet(qs, 0, used, resBuf, 0);
        enc2.copyBufferToBuffer(resBuf, 0, readBuf, 0, used * 8);
        origSubmit([enc2.finish()]);
        await readBuf.mapAsync(GPUMapMode.READ);
        const raw = new BigInt64Array(readBuf.getMappedRange().slice(0));
        readBuf.unmap();
        const v = []; for (let i = 0; i < used; i++) v.push(Number(raw[i] - raw[0]) / 1e6);
        const ev = hook.events.map((e) => Object.assign({}, e));
        const dur = [], gaps = [];
        let lastEnd = null;
        for (let i = 0; i < ev.length; i++) {
          const e = ev[i];
          if (e.k === 'ds') { const de = ev[i + 1]; if (de && de.k === 'de') { dur.push(+(v[de.i] - v[e.i]).toFixed(3)); if (lastEnd !== null) gaps.push(+(v[e.i] - v[lastEnd]).toFixed(3)); } }
          if (e.k === 'de') lastEnd = e.i;
          if (e.k === 'pe') lastEnd = null;
        }
        runs.push({ span: +(v[used - 1]).toFixed(3), dispatches: hook.dispatches, passes: hook.passes, dur, gaps, sumDur: +dur.reduce((x, y) => x + y, 0).toFixed(3) });
      }
      // per-index median
      const n = Math.min(...runs.map((r) => r.dur.length));
      const durMed = []; for (let i = 0; i < n; i++) durMed.push(+med(runs.map((r) => r.dur[i])).toFixed(3));
      return { spans: runs.map((r) => r.span), spanMed: +med(runs.map((r) => r.span)).toFixed(3), dispatches: runs[0].dispatches, passes: runs[0].passes, durMed, sumDurMed: +durMed.reduce((x, y) => x + y, 0).toFixed(3), raw: runs };
    };
    try {
      out.ex.tsDefault = await timedRun(def.rt, 7);
      if (tun) out.ex.tsTuned = await timedRun(tun.rt, 7);
      // 静态早退武装（跳过 refine 链）
      def.rt.setStatic(true); def.rt.setStatic(true);
      out.ex.tsStaticArmed = await timedRun(def.rt, 5);
      def.rt.setStatic(false); def.rt.setStatic(false);
    } catch (e) { out.errors.push('ts: ' + String(e && e.stack || e)); }
    // 还原
    device.createCommandEncoder = origCreate;
    device.queue.submit = origSubmit;
    qs.destroy(); resBuf.destroy(); readBuf.destroy();

    // ---------- D. 队列积压污染（积压量用时间戳标定） ----------
    {
      const rt = def.rt;
      // 积压 dispatch 自带 timestampWrites 的版本：用于标定单个积压 dispatch 的 GPU 耗时
      const mkTimedBacklog = (loops) => {
        const q2 = device.createQuerySet({ type: 'timestamp', count: 2 });
        const rb = device.createBuffer({ size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
        const rdb = device.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        const code = `
@group(0) @binding(0) var<storage, read_write> b: array<vec4<f32>>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) g: vec3<u32>) {
  let i = g.x; var x = b[i];
  for (var k = 0u; k < ${loops}u; k++) { x = x * 1.0001 + vec4<f32>(0.0001); }
  b[i] = x;
}`;
        const pipe = device.createComputePipeline({ layout: 'auto', compute: { module: device.createShaderModule({ code }), entryPoint: 'main' } });
        const n = Math.ceil(1440 * 1080 / 4);
        const buf = device.createBuffer({ size: n * 16, usage: GPUBufferUsage.STORAGE });
        const bg = device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: buf } }] });
        const submitTimed = () => {
          const e = device.createCommandEncoder();
          const p = e.beginComputePass({ timestampWrites: { querySet: q2, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 } });
          p.setPipeline(pipe); p.setBindGroup(0, bg); p.dispatchWorkgroups(Math.ceil(n / 64)); p.end();
          e.resolveQuerySet(q2, 0, 2, rb, 0);
          e.copyBufferToBuffer(rb, 0, rdb, 0, 16);
          device.queue.submit([e.finish()]);
        };
        return { submitTimed, read: async () => { await rdb.mapAsync(GPUMapMode.READ); const t = new BigUint64Array(rdb.getMappedRange().slice(0)); rdb.unmap(); return Number(t[1] - t[0]) / 1e6; }, q2, rb, rdb };
      };
      let chosen = null;
      for (const loops of [16, 32, 64, 128, 256]) {
        const b = mkTimedBacklog(loops);
        b.submitTimed(); await b.read();
        b.submitTimed(); const m2 = await b.read();
        if (m2 >= 4 && m2 <= 10) { chosen = { loops, ms: m2, b }; break; }
      }
      if (!chosen) { const b = mkTimedBacklog(64); b.submitTimed(); chosen = { loops: 64, ms: await b.read(), b }; }
      // 无 timestampWrites 的纯 submit 版本（测量时不引入时间戳干扰）
      const mkPlainBacklog = (loops) => {
        const code = `
@group(0) @binding(0) var<storage, read_write> b: array<vec4<f32>>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) g: vec3<u32>) {
  let i = g.x; var x = b[i];
  for (var k = 0u; k < ${loops}u; k++) { x = x * 1.0001 + vec4<f32>(0.0001); }
  b[i] = x;
}`;
        const pipe = device.createComputePipeline({ layout: 'auto', compute: { module: device.createShaderModule({ code }), entryPoint: 'main' } });
        const n = Math.ceil(1440 * 1080 / 4);
        const buf = device.createBuffer({ size: n * 16, usage: GPUBufferUsage.STORAGE });
        const bg = device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: buf } }] });
        return () => { const e = device.createCommandEncoder(); const p = e.beginComputePass(); p.setPipeline(pipe); p.setBindGroup(0, bg); p.dispatchWorkgroups(Math.ceil(n / 64)); p.end(); device.queue.submit([e.finish()]); };
      };
      const PB = mkPlainBacklog(chosen.loops);
      const res = { backlog: { loops: chosen.loops, gpuMs: +chosen.ms.toFixed(2) } };
      const probe = async (fn, n) => { const a = []; for (let i = 0; i < 3; i++) await fn(); for (let i = 0; i < n; i++) a.push(await fn()); return st(a); };
      res.rifeOnly_probe = await probe(() => new Promise(async (resolve) => { const t0 = now(); rt.runPair(texA, texB, 0.5, outT); resolve(await device.queue.onSubmittedWorkDone().then(() => now() - t0)); }), 12);
      res.backlogOnly_probe = await probe(async () => { const t0 = now(); PB(); await device.queue.onSubmittedWorkDone(); return now() - t0; }, 12);
      res.backlogThenRife_probe = await probe(() => new Promise(async (resolve) => { PB(); const t0 = now(); rt.runPair(texA, texB, 0.5, outT); resolve(await device.queue.onSubmittedWorkDone().then(() => now() - t0)); }), 12);
      res.rifeThenBacklog_probe = await probe(() => new Promise(async (resolve) => { const t0 = now(); rt.runPair(texA, texB, 0.5, outT); PB(); resolve(await device.queue.onSubmittedWorkDone().then(() => now() - t0)); }), 12);
      res.frameTotal_probe = await probe(async () => { const t0 = now(); PB(); rt.runPair(texA, texB, 0.5, outT); await device.queue.onSubmittedWorkDone(); return now() - t0; }, 12);
      out.ex.backlog2 = res;
    }

    // ---------- E. dispatch 边际开销（吞吐口径，无逐 submit 同步） ----------
    {
      const tiny = `
@group(0) @binding(0) var<storage, read_write> out: array<u32>;
@compute @workgroup_size(1) fn main() { out[0] = out[0] + 1u; }`;
      const pipe = device.createComputePipeline({ layout: 'auto', compute: { module: device.createShaderModule({ code: tiny }), entryPoint: 'main' } });
      const buf = device.createBuffer({ size: 64, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      const bg = device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: buf } }] });
      const submitD = (D) => {
        const e = device.createCommandEncoder(); const p = e.beginComputePass();
        for (let d = 0; d < D; d++) { p.setPipeline(pipe); p.setBindGroup(0, bg); p.dispatchWorkgroups(1, 1, 1); }
        p.end(); device.queue.submit([e.finish()]);
      };
      const res = {};
      for (const D of [1, 2, 4, 8, 16, 32, 64, 128, 256]) {
        for (let i = 0; i < 3; i++) { submitD(D); await device.queue.onSubmittedWorkDone(); }
        const t0 = now(); const R = 40;
        for (let r = 0; r < R; r++) submitD(D);
        await device.queue.onSubmittedWorkDone();
        const per = (now() - t0) / R;
        res[D] = +per.toFixed(4);
      }
      // 多 submit 形式（每个 submit 1 个 dispatch）：吞吐口径
      const sub1 = () => { const e = device.createCommandEncoder(); const p = e.beginComputePass(); p.setPipeline(pipe); p.setBindGroup(0, bg); p.dispatchWorkgroups(1, 1, 1); p.end(); device.queue.submit([e.finish()]); };
      for (let i = 0; i < 3; i++) { sub1(); await device.queue.onSubmittedWorkDone(); }
      { const t0 = now(); const R = 110; for (let r = 0; r < R; r++) sub1(); await device.queue.onSubmittedWorkDone(); res.submit1 = +((now() - t0) / R).toFixed(4); }
      out.ex.dispatchThroughput = res;
    }

    // 收尾
    try { def.rt.destroy(); } catch (e) {}
    try { if (tun) tun.rt.destroy(); } catch (e) {}
    texA.destroy(); texB.destroy(); outT.destroy();
    device.destroy();
    return out;
  } catch (e) {
    out.errors.push('fatal: ' + String(e && e.stack || e));
    return out;
  }
};

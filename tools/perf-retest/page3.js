'use strict';
/* RIFE 重测 · 第三轮：修正后的逐 dispatch 中位数 / 数值等价 / 重标定积压污染 / 480p 档 */
window.__run3 = async () => {
  const now = () => performance.now();
  const sorted = (a) => [...a].sort((x, y) => x - y);
  const med = (a) => { const s = sorted(a); return s.length ? s[Math.floor(s.length / 2)] : null; };
  const qt = (s, p) => { const pos = (s.length - 1) * p; const lo = Math.floor(pos), hi = Math.ceil(pos); return lo === hi ? s[lo] : s[lo] + (s[hi] - s[lo]) * (pos - lo); };
  const st = (a) => { if (!a || !a.length) return null; const s = sorted(a); const sum = s.reduce((x, y) => x + y, 0); return { n: s.length, min: +s[0].toFixed(3), p25: +qt(s, 0.25).toFixed(3), med: +qt(s, 0.5).toFixed(3), mean: +(sum / s.length).toFixed(3), p75: +qt(s, 0.75).toFixed(3), max: +s[s.length - 1].toFixed(3) }; };
  const out = { ex: {}, errors: [] };
  try {
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) return { skipped: 'no adapter' };
    const req = ['shader-f16'];
    if (adapter.features.has('timestamp-query')) req.push('timestamp-query');
    if (adapter.features.has('chromium-experimental-timestamp-query-inside-passes')) req.push('chromium-experimental-timestamp-query-inside-passes');
    if (adapter.features.has('subgroups')) req.push('subgroups');
    const device = await adapter.requestDevice({ requiredFeatures: req });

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
      return { heat: async (ms) => { const t0 = now(); while (now() - t0 < ms) { one(); await device.queue.onSubmittedWorkDone(); } } };
    })();

    const TUNE = { coc: 4, slab: 12, wgx: 16, wgy: 8, sg: true, w4: true, v2: true, s2: { coc: 8, w4: true } };
    const W = 1280, H = 720;
    const texA = mkTex(W, H, 0), texB = mkTex(W, H, 1), outT = mkOut(W, H), outT2 = mkOut(W, H);
    const rtDef = await mkRT(W, H, {});
    const rtTun = await mkRT(W, H, { convTune: TUNE });
    await heater.heat(250);
    for (let i = 0; i < 20; i++) { rtDef.runPair(texA, texB, 0.5, outT); rtTun.runPair(texA, texB, 0.5, outT2); }
    await device.queue.onSubmittedWorkDone();

    // ---- 1) 吞吐复测（def vs tuned） ----
    async function tp(rt, outTex) {
      const a = [];
      for (let r = 0; r < 8; r++) { const t0 = now(); for (let k = 0; k < 16; k++) rt.runPair(texA, texB, 0.5, outTex); await device.queue.onSubmittedWorkDone(); a.push((now() - t0) / 16); }
      return st(a);
    }
    out.ex.tpDefault = await tp(rtDef, outT);
    out.ex.tpTuned = await tp(rtTun, outT2);

    // ---- 2) 数值等价：default vs tuned 的 mid 逐字节对比 ----
    try {
      const bpr = Math.ceil(W * 4 / 256) * 256;
      const mkRead = () => device.createBuffer({ size: bpr * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      const read = async (tex, buf) => {
        const e = device.createCommandEncoder();
        e.copyTextureToBuffer({ texture: tex }, { buffer: buf, bytesPerRow: bpr, rowsPerImage: H }, [W, H, 1]);
        device.queue.submit([e.finish()]);
        await buf.mapAsync(GPUMapMode.READ);
        const src = new Uint8Array(buf.getMappedRange().slice(0)); buf.unmap();
        const o = new Uint8Array(W * H * 4);
        for (let y = 0; y < H; y++) o.set(src.subarray(y * bpr, y * bpr + W * 4), y * W * 4);
        return o;
      };
      const r1 = mkRead(), r2 = mkRead();
      rtDef.runPair(texA, texB, 0.5, outT); await device.queue.onSubmittedWorkDone();
      rtTun.runPair(texA, texB, 0.5, outT2); await device.queue.onSubmittedWorkDone();
      const a1 = await read(outT, r1), a2 = await read(outT2, r2);
      let maxd = 0, diff = 0;
      for (let i = 0; i < a1.length; i++) { const d = Math.abs(a1[i] - a2[i]); if (d) { diff++; if (d > maxd) maxd = d; } }
      out.ex.equiv = { bytes: a1.length, differingBytes: diff, maxAbsDiff: maxd };
      r1.destroy(); r2.destroy();
    } catch (e) { out.errors.push('equiv: ' + String(e && e.message || e)); }

    // ---- 3) 时间戳（修正 i 字段） ----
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
            if (hook.on) { real.writeTimestamp(qs, hook.idx); hook.events.push({ k: 'ds', kind, i: hook.idx, name: p === 'dispatchWorkgroups' ? 'w' : 'ind' }); hook.idx++; }
            const r = tgt[p](...args);
            if (hook.on) { real.writeTimestamp(qs, hook.idx); hook.events.push({ k: 'de', kind, i: hook.idx }); hook.idx++; }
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
        await heater.heat(150);
        for (let i = 0; i < 8; i++) rt.runPair(texA, texB, 0.5, outT);
        hook.idx = 0; hook.events = []; hook.dispatches = 0; hook.passes = 0; hook.on = true;
        rt.runPair(texA, texB, 0.5, outT);
        hook.on = false;
        await device.queue.onSubmittedWorkDone();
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
        runs.push({ span: +v[used - 1].toFixed(3), dispatches: hook.dispatches, passes: hook.passes, dur, gaps });
      }
      const n = Math.min(...runs.map((r) => r.dur.length));
      const durMed = [], gapMed = [];
      for (let i = 0; i < n; i++) { durMed.push(+med(runs.map((r) => r.dur[i])).toFixed(3)); gapMed.push(+med(runs.map((r) => r.gaps[i] !== undefined ? r.gaps[i] : 0)).toFixed(3)); }
      return { spans: runs.map((r) => r.span), spanMed: +med(runs.map((r) => r.span)).toFixed(3), dispatches: runs[0].dispatches, passes: runs[0].passes, durMed, gapMed, sumDurMed: +durMed.reduce((x, y) => x + y, 0).toFixed(3) };
    };
    try {
      out.ex.tsDefault = await timedRun(rtDef, 7);
      out.ex.tsTuned = await timedRun(rtTun, 7);
      rtDef.setStatic(true); rtDef.setStatic(true);
      out.ex.tsStaticArmed = await timedRun(rtDef, 5);
      rtDef.setStatic(false); rtDef.setStatic(false);
    } catch (e) { out.errors.push('ts: ' + String(e && e.stack || e)); }
    device.createCommandEncoder = origCreate;
    qs.destroy(); resBuf.destroy(); readBuf.destroy();

    // ---- 4) 重标定积压污染 ----
    {
      const n = Math.ceil(1440 * 1080 / 4);
      const mkBacklog = async (loops) => {
        const code = `
@group(0) @binding(0) var<storage, read_write> b: array<vec4<f32>>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) g: vec3<u32>) {
  let i = g.x; var x = b[i];
  for (var k = 0u; k < ${loops}u; k++) { x = x * 1.0001 + vec4<f32>(0.0001); }
  b[i] = x;
}`;
        const pipe = device.createComputePipeline({ layout: 'auto', compute: { module: device.createShaderModule({ code }), entryPoint: 'main' } });
        const buf = device.createBuffer({ size: n * 16, usage: GPUBufferUsage.STORAGE });
        const bg = device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: buf } }] });
        const q2 = device.createQuerySet({ type: 'timestamp', count: 2 });
        const rb = device.createBuffer({ size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
        const rdb = device.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        const plain = () => { const e = device.createCommandEncoder(); const p = e.beginComputePass(); p.setPipeline(pipe); p.setBindGroup(0, bg); p.dispatchWorkgroups(Math.ceil(n / 64)); p.end(); device.queue.submit([e.finish()]); };
        const timed = async () => {
          const e = device.createCommandEncoder();
          const p = e.beginComputePass({ timestampWrites: { querySet: q2, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 } });
          p.setPipeline(pipe); p.setBindGroup(0, bg); p.dispatchWorkgroups(Math.ceil(n / 64)); p.end();
          e.resolveQuerySet(q2, 0, 2, rb, 0); e.copyBufferToBuffer(rb, 0, rdb, 0, 16);
          device.queue.submit([e.finish()]);
          await rdb.mapAsync(GPUMapMode.READ); const t = new BigUint64Array(rdb.getMappedRange().slice(0)); rdb.unmap();
          return Number(t[1] - t[0]) / 1e6;
        };
        return { plain, timed };
      };
      let chosen = null;
      for (const loops of [1024, 2048, 4096, 8192, 16384]) {
        const b = await mkBacklog(loops);
        await b.timed(); const ms = await b.timed();
        if (ms >= 4 && ms <= 12) { chosen = { loops, ms, plain: b.plain }; break; }
        if (loops === 16384) chosen = { loops, ms, plain: b.plain };
      }
      const PB = chosen.plain;
      const res = { backlog: { loops: chosen.loops, gpuMs: +chosen.ms.toFixed(2) } };
      const probe = async (fn, n2) => { const a = []; for (let i = 0; i < 3; i++) await fn(); for (let i = 0; i < n2; i++) a.push(await fn()); return st(a); };
      res.rifeOnly_probe = await probe(() => new Promise(async (resolve) => { const t0 = now(); rtDef.runPair(texA, texB, 0.5, outT); resolve(await device.queue.onSubmittedWorkDone().then(() => now() - t0)); }), 12);
      res.backlogOnly_probe = await probe(async () => { const t0 = now(); PB(); await device.queue.onSubmittedWorkDone(); return now() - t0; }, 12);
      res.backlogThenRife_probe = await probe(() => new Promise(async (resolve) => { PB(); const t0 = now(); rtDef.runPair(texA, texB, 0.5, outT); resolve(await device.queue.onSubmittedWorkDone().then(() => now() - t0)); }), 12);
      res.rifeThenBacklog_probe = await probe(() => new Promise(async (resolve) => { const t0 = now(); rtDef.runPair(texA, texB, 0.5, outT); PB(); resolve(await device.queue.onSubmittedWorkDone().then(() => now() - t0)); }), 12);
      res.frameTotal_probe = await probe(async () => { const t0 = now(); PB(); rtDef.runPair(texA, texB, 0.5, outT); await device.queue.onSubmittedWorkDone(); return now() - t0; }, 12);
      res.rifeProbe_clean_prevDone = await probe(() => new Promise(async (resolve) => { await device.queue.onSubmittedWorkDone(); const t0 = now(); rtDef.runPair(texA, texB, 0.5, outT); resolve(await device.queue.onSubmittedWorkDone().then(() => now() - t0)); }), 12);
      out.ex.backlog3 = res;
    }

    // ---- 5) 480p 档（864x480）tuned 也需要自己的 tune 参数：直接测 s2/cb 尺寸不同，先只测 default vs 同参数复用的效果，标注局限 ----
    try {
      const W2 = 864, H2 = 480;
      const tA = mkTex(W2, H2, 0), tB = mkTex(W2, H2, 1), oT = mkOut(W2, H2);
      const rD = await mkRT(W2, H2, {});
      await heater.heat(150);
      for (let i = 0; i < 20; i++) rD.runPair(tA, tB, 0.5, oT);
      await device.queue.onSubmittedWorkDone();
      const a = [];
      for (let r = 0; r < 8; r++) { const t0 = now(); for (let k = 0; k < 16; k++) rD.runPair(tA, tB, 0.5, oT); await device.queue.onSubmittedWorkDone(); a.push((now() - t0) / 16); }
      out.ex.tp864_default = st(a);
      rD.destroy(); tA.destroy(); tB.destroy(); oT.destroy();
    } catch (e) { out.errors.push('864: ' + String(e && e.message || e)); }

    rtDef.destroy(); rtTun.destroy(); texA.destroy(); texB.destroy(); outT.destroy(); outT2.destroy();
    device.destroy();
    return out;
  } catch (e) { out.errors.push('fatal: ' + String(e && e.stack || e)); return out; }
};

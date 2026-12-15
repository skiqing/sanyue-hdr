'use strict';
/* RIFE 2.2.x 性能重测 · 页面内实验脚本（由 run.js 注入，前面已内联 rife-rt.js） */
window.__run = async () => {
  const now = () => performance.now();
  const sorted = (a) => [...a].sort((x, y) => x - y);
  const qt = (s, p) => {
    const pos = (s.length - 1) * p;
    const lo = Math.floor(pos), hi = Math.ceil(pos);
    return lo === hi ? s[lo] : s[lo] + (s[hi] - s[lo]) * (pos - lo);
  };
  const st = (a) => {
    if (!a || !a.length) return null;
    const s = sorted(a);
    const sum = s.reduce((x, y) => x + y, 0);
    return {
      n: s.length, min: +s[0].toFixed(3), p25: +qt(s, 0.25).toFixed(3),
      med: +qt(s, 0.5).toFixed(3), mean: +(sum / s.length).toFixed(3),
      p75: +qt(s, 0.75).toFixed(3), max: +s[s.length - 1].toFixed(3),
    };
  };
  const out = { ex: {}, errors: [] };
  try {
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) return { skipped: 'no adapter' };
    let info = {};
    try { info = adapter.info || {}; } catch (e) {}
    const req = ['shader-f16'];
    if (adapter.features.has('timestamp-query')) req.push('timestamp-query');
    const insideTS = adapter.features.has('chromium-experimental-timestamp-query-inside-passes');
    if (insideTS) req.push('chromium-experimental-timestamp-query-inside-passes');
    const device = await adapter.requestDevice({ requiredFeatures: req });
    const hasTS = device.features.has('timestamp-query');
    out.adapter = {
      vendor: info.vendor || '', architecture: info.architecture || '',
      device: info.device || '', description: info.description || '',
    };
    out.features = { hasTS, insideTS, f16: device.features.has('shader-f16') };
    out.maxLimits = {
      maxComputeWorkgroupStorageSize: device.limits.maxComputeWorkgroupStorageSize,
      maxComputeInvocationsPerWorkgroup: device.limits.maxComputeInvocationsPerWorkgroup,
      maxStorageBufferBindingSize: device.limits.maxStorageBufferBindingSize,
    };

    const BIN = Uint8Array.from(atob(window.__BIN_B64), (c) => c.charCodeAt(0)).buffer;
    const MAN = window.__MANIFEST;

    // 类真实内容：左半水平渐变 + 右半棋盘高频，帧间整体右移 1px（与 profile-rife 同款）
    const mkTex = (W, H, shift) => {
      const px = new Uint8Array(W * H * 4);
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const sx = (x + shift) % W;
          const v = sx < W * 0.5
            ? Math.round((sx / (W * 0.5)) * 255)
            : (Math.floor(sx / 8) % 2 === Math.floor(y / 8) % 2 ? 220 : 35);
          const i = (y * W + x) * 4;
          px[i] = px[i + 1] = px[i + 2] = v; px[i + 3] = 255;
        }
      }
      const t = device.createTexture({
        size: [W, H, 1], format: 'rgba8unorm',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC,
      });
      device.queue.writeTexture({ texture: t }, px, { bytesPerRow: W * 4 }, [W, H]);
      return t;
    };
    const mkOut = (W, H) => device.createTexture({
      size: [W, H, 1], format: 'rgba8unorm',
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
    });
    const mkRT = (W, H, extra) => createRT(device, Object.assign({
      w: W, h: H, weightsBin: BIN, weightsManifest: MAN,
      textureInput: true, textureOutput: true, sparseRefine: true,
    }, extra || {}));

    // ---- 时钟加热器：持续满载把 GPU 拉到 boost 频率，避免降频污染小分辨率样本 ----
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
      const one = () => {
        const e = device.createCommandEncoder();
        const p = e.beginComputePass(); p.setPipeline(pipe); p.setBindGroup(0, bg); p.dispatchWorkgroups(1024); p.end();
        device.queue.submit([e.finish()]);
      };
      return {
        heat: async (ms) => {
          const t0 = now();
          while (now() - t0 < ms) { one(); await device.queue.onSubmittedWorkDone(); }
        },
        one,
      };
    })();

    // ================= Exp1: 多分辨率基线（延迟 + 连续吞吐） =================
    {
      const RES = [[480, 272], [640, 368], [864, 480], [960, 544], [1280, 720], [1600, 896], [1920, 1088]];
      const rows = [];
      for (const [W, H] of RES) {
        await heater.heat(250);
        const texA = mkTex(W, H, 0), texB = mkTex(W, H, 1), outT = mkOut(W, H);
        const rt = await mkRT(W, H);
        for (let i = 0; i < 20; i++) rt.runPair(texA, texB, 0.5, outT);
        await device.queue.onSubmittedWorkDone();
        const wall = [], enc = [];
        for (let i = 0; i < 40; i++) {
          const t0 = now(); rt.runPair(texA, texB, 0.5, outT); const t1 = now();
          await device.queue.onSubmittedWorkDone();
          wall.push(now() - t0); enc.push(t1 - t0);
        }
        const tp = [], sub = [];
        for (let r = 0; r < 6; r++) {
          const t0 = now(); for (let k = 0; k < 16; k++) rt.runPair(texA, texB, 0.5, outT); const t1 = now();
          await device.queue.onSubmittedWorkDone();
          tp.push((now() - t0) / 16); sub.push((t1 - t0) / 16);
        }
        rows.push({ res: W + 'x' + H, px: W * H, latency: st(wall), jsEncode: st(enc), throughput: st(tp), submitPerMid: st(sub) });
        rt.destroy(); texA.destroy(); texB.destroy(); outT.destroy();
      }
      out.ex.resolution = rows;
    }

    // ================= Exp2: dispatch / submit 微基准 =================
    {
      const tiny = `
@group(0) @binding(0) var<storage, read_write> out: array<u32>;
@compute @workgroup_size(1) fn main() { out[0] = out[0] + 1u; }`;
      // heavy 变体：每次 dispatch 带一点实际计算（约 0.3ms 量级），用于分离「固定开销 vs 计算」
      const heavy = `
@group(0) @binding(0) var<storage, read_write> out: array<u32>;
@compute @workgroup_size(256) fn main(@builtin(global_invocation_id) g: vec3<u32>) {
  var acc = f32(g.x);
  for (var k = 0u; k < 6000u; k++) { acc = acc * 1.00001 + 0.00001; }
  if (acc > 1e9) { out[0] = u32(acc); }
}`;
      const mkPipe = (code, wgs) => {
        const pipe = device.createComputePipeline({ layout: 'auto', compute: { module: device.createShaderModule({ code }), entryPoint: 'main' } });
        const buf = device.createBuffer({ size: 64, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
        const bg = device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: buf } }] });
        return { pipe, bg, wgs };
      };
      const P1 = mkPipe(tiny, 1), P2 = mkPipe(heavy, 64);
      const doOnce = (mode, D, P) => {
        if (mode === 'multiSubmit') {
          for (let d = 0; d < D; d++) {
            const e = device.createCommandEncoder();
            const p = e.beginComputePass(); p.setPipeline(P.pipe); p.setBindGroup(0, P.bg); p.dispatchWorkgroups(P.wgs); p.end();
            device.queue.submit([e.finish()]);
          }
          return;
        }
        const e = device.createCommandEncoder();
        if (mode === 'samePass') {
          const p = e.beginComputePass();
          for (let d = 0; d < D; d++) { p.setPipeline(P.pipe); p.setBindGroup(0, P.bg); p.dispatchWorkgroups(P.wgs); }
          p.end();
        } else {
          for (let d = 0; d < D; d++) {
            const p = e.beginComputePass(); p.setPipeline(P.pipe); p.setBindGroup(0, P.bg); p.dispatchWorkgroups(P.wgs); p.end();
          }
        }
        device.queue.submit([e.finish()]);
      };
      const runOne = async (mode, D, P, n) => {
        for (let i = 0; i < 3; i++) { doOnce(mode, D, P); await device.queue.onSubmittedWorkDone(); }
        const a = [];
        for (let i = 0; i < n; i++) { const t0 = now(); doOnce(mode, D, P); await device.queue.onSubmittedWorkDone(); a.push(now() - t0); }
        return st(a);
      };
      const tinyRes = { samePass: {}, multiPass: {}, multiSubmit: {} };
      for (const mode of ['samePass', 'multiPass', 'multiSubmit']) {
        for (const D of [1, 2, 4, 8, 16, 32, 64]) tinyRes[mode][D] = await runOne(mode, D, P1, 15);
      }
      const heavyRes = { samePass: {} };
      for (const D of [1, 4, 16]) heavyRes.samePass[D] = await runOne('samePass', D, P2, 9);
      // 连续吞吐（不 await 每 submit）：D 个 dispatch 一个 submit，连发 20 次后统一等
      const tpRes = {};
      for (const D of [1, 16]) {
        doOnce('samePass', D, P1); await device.queue.onSubmittedWorkDone();
        const t0 = now();
        for (let r = 0; r < 40; r++) doOnce('samePass', D, P1);
        await device.queue.onSubmittedWorkDone();
        tpRes[D] = +((now() - t0) / 40).toFixed(4);
      }
      out.ex.micro = { tiny: tinyRes, heavy: heavyRes, throughputPerSubmit: tpRes };
    }

    // ================= Exp3: 1280x720 运行时消融 =================
    {
      await heater.heat(250);
      const W = 1280, H = 720;
      const texA = mkTex(W, H, 0), texB = mkTex(W, H, 1), outT = mkOut(W, H);
      const bench = async (runFn, warm, n) => {
        for (let i = 0; i < warm; i++) runFn();
        await device.queue.onSubmittedWorkDone();
        const wall = [], enc = [];
        for (let i = 0; i < n; i++) {
          const t0 = now(); runFn(); const t1 = now();
          await device.queue.onSubmittedWorkDone();
          wall.push(now() - t0); enc.push(t1 - t0);
        }
        const tp = [];
        for (let r = 0; r < 5; r++) {
          const t0 = now(); for (let k = 0; k < 12; k++) runFn(); await device.queue.onSubmittedWorkDone();
          tp.push((now() - t0) / 12);
        }
        return { latency: st(wall), jsEncode: st(enc), throughput: st(tp) };
      };
      const abl = {};
      const rt = await mkRT(W, H);
      abl.prod_runPair = await bench(() => rt.runPair(texA, texB, 0.5, outT), 15, 30);
      abl.prod_twoSubmit = await bench(() => { rt.prepPair(texA, texB); rt.runT(0.5, outT); }, 15, 30);
      abl.prod_trunkOnly = await bench(() => rt.prepPair(texA, texB), 15, 30);
      rt.prepPair(texA, texB); await device.queue.onSubmittedWorkDone();
      abl.prod_headOnly = await bench(() => rt.runT(0.5, outT), 10, 30);
      // 静态早退已武装（连续两次静态判定）→ refine 链跳过
      rt.setStatic(true); rt.setStatic(true);
      abl.staticArmed_runPair = await bench(() => rt.runPair(texA, texB, 0.5, outT), 15, 30);
      rt.setStatic(false); rt.setStatic(false);
      rt.destroy();
      const rtDense = await mkRT(W, H, { sparseRefine: false });
      abl.denseRefine = await bench(() => rtDense.runPair(texA, texB, 0.5, outT), 15, 30);
      rtDense.destroy();
      const rtNoStat = await mkRT(W, H, { staticSkip: false });
      abl.noStaticProbe = await bench(() => rtNoStat.runPair(texA, texB, 0.5, outT), 15, 30);
      rtNoStat.destroy();
      out.ex.ablation720 = abl;
      // 保留 texA/texB/outT 给 Exp4/5/6 复用 → 不销毁
      window.__keep = { texA, texB, outT };
    }

    // ================= Exp4: 静态探针读回开销 =================
    {
      const { texA, texB, outT } = window.__keep;
      const rt = await mkRT(1280, 720);
      for (let i = 0; i < 10; i++) { rt.runPair(texA, texB, 0.5, outT); await device.queue.onSubmittedWorkDone(); }
      const pollOnly = [], cycle = [];
      for (let i = 0; i < 20; i++) {
        rt.runPair(texA, texB, 0.5, outT); await device.queue.onSubmittedWorkDone();
        const t0 = now(); await rt.pollStatic(); pollOnly.push(now() - t0);
      }
      for (let i = 0; i < 20; i++) {
        const t0 = now(); rt.runPair(texA, texB, 0.5, outT); await device.queue.onSubmittedWorkDone();
        await rt.pollStatic(); cycle.push(now() - t0);
      }
      out.ex.pollStatic = { pollCallOnly: st(pollOnly), fullCycle: st(cycle) };
      rt.destroy();
    }

    // ================= Exp5: 队列积压对「探针墙钟」的污染 =================
    {
      const { texA, texB, outT } = window.__keep;
      const rt = await mkRT(1280, 720);
      for (let i = 0; i < 15; i++) { rt.runPair(texA, texB, 0.5, outT); await device.queue.onSubmittedWorkDone(); }
      // 模拟主管线：1440x1080 级像素量的计算负载（用循环次数校准到目标 ms）
      const mkBacklog = (loops) => {
        const code = `
@group(0) @binding(0) var<storage, read_write> b: array<vec4<f32>>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) g: vec3<u32>) {
  let i = g.x;
  var x = b[i];
  for (var k = 0u; k < ${loops}u; k++) { x = x * 1.0001 + vec4<f32>(0.0001); }
  b[i] = x;
}`;
        const pipe = device.createComputePipeline({ layout: 'auto', compute: { module: device.createShaderModule({ code }), entryPoint: 'main' } });
        const n = Math.ceil(1440 * 1080 / 4);
        const buf = device.createBuffer({ size: n * 16, usage: GPUBufferUsage.STORAGE });
        const bg = device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: buf } }] });
        return () => {
          const e = device.createCommandEncoder(); const p = e.beginComputePass();
          p.setPipeline(pipe); p.setBindGroup(0, bg); p.dispatchWorkgroups(Math.ceil(n / 64)); p.end();
          device.queue.submit([e.finish()]);
        };
      };
      const timeIt = async (fn) => { const t0 = now(); fn(); await device.queue.onSubmittedWorkDone(); return now() - t0; };
      // 校准
      let chosen = null;
      for (const loops of [4, 8, 16, 32, 64]) {
        const f = mkBacklog(loops);
        await timeIt(f);
        const ms = await timeIt(f);
        if (ms >= 3 && ms <= 9) { chosen = { loops, ms, f }; break; }
      }
      if (!chosen) chosen = { loops: 8, ms: await timeIt(mkBacklog(8)), f: mkBacklog(8) };
      const B = chosen.f, Bms = chosen.ms;
      const res = { backlogCal: { loops: chosen.loops, ms: +Bms.toFixed(2) } };
      const measure = async (label, fn, n) => {
        for (let i = 0; i < 3; i++) await fn();
        const a = [];
        for (let i = 0; i < n; i++) a.push(await fn());
        res[label] = st(a);
      };
      // 单独 RIFE（探针口径：t0 在 runPair 前，onSubmittedWorkDone 之后）
      await measure('rifeOnly', () => new Promise(async (resolve) => {
        const t0 = now(); rt.runPair(texA, texB, 0.5, outT);
        const p = device.queue.onSubmittedWorkDone().then(() => now() - t0);
        resolve(await p);
      }), 12);
      // 单独积压
      await measure('backlogOnly', async () => { const t0 = now(); B(); await device.queue.onSubmittedWorkDone(); return now() - t0; }, 12);
      // 先积压（同帧主管线渲染）再提交 RIFE → 探针墙钟
      await measure('backlogThenRife_probe', () => new Promise(async (resolve) => {
        B();
        const t0 = now(); rt.runPair(texA, texB, 0.5, outT);
        const p = device.queue.onSubmittedWorkDone().then(() => now() - t0);
        resolve(await p);
      }), 12);
      // RIFE 提交后又来一个积压（下一帧主管线）→ 探针墙钟被后续工作拖住
      await measure('rifeThenBacklog_probe', () => new Promise(async (resolve) => {
        const t0 = now(); rt.runPair(texA, texB, 0.5, outT); B();
        const p = device.queue.onSubmittedWorkDone().then(() => now() - t0);
        resolve(await p);
      }), 12);
      // 整帧总墙钟（积压 + RIFE 串行）
      await measure('frameTotal_backlogPlusRife', async () => {
        const t0 = now(); B(); rt.runPair(texA, texB, 0.5, outT); await device.queue.onSubmittedWorkDone(); return now() - t0;
      }, 12);
      // 纯 CPU 编码时间（RIFE js 编码 + 积压编码）
      {
        const a = [];
        for (let i = 0; i < 12; i++) { const t0 = now(); B(); rt.runPair(texA, texB, 0.5, outT); a.push(now() - t0); await device.queue.onSubmittedWorkDone(); }
        res.jsEncodeBoth = st(a);
      }
      out.ex.backlog = res;
      rt.destroy();
    }

    // ================= Exp6: GPU 时间戳（pass 级 + 逐 dispatch 级） =================
    if (hasTS) {
      try {
        const { texA, texB, outT } = window.__keep;
        const rt = await mkRT(1280, 720);
        const QN = 512;
        const qs = device.createQuerySet({ type: 'timestamp', count: QN });
        const resBuf = device.createBuffer({ size: QN * 8, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
        const readBuf = device.createBuffer({ size: QN * 8, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        const origCreate = device.createCommandEncoder.bind(device);
        const origSubmit = device.queue.submit.bind(device.queue);
        const state = { idx: 0, events: [], dispatches: 0, passes: 0, submits: 0, clears: 0, renderPasses: 0, copyBuf: 0, on: false, perDispatch: false };
        const wrapPass = (real, kind) => {
          const t = real;
          return new Proxy(real, {
            get(tgt, p) {
              if (p === 'dispatchWorkgroups' || p === 'dispatchWorkgroupsIndirect') {
                return (...args) => {
                  if (state.perDispatch && insideTS) { t.writeTimestamp(qs, state.idx); state.events.push({ k: 'ds', kind, i: state.idx, name: p }); state.idx++; }
                  const r = tgt[p](...args);
                  if (state.perDispatch && insideTS) { t.writeTimestamp(qs, state.idx); state.events.push({ k: 'de', kind, i: state.idx }); state.idx++; }
                  state.dispatches++;
                  return r;
                };
              }
              if (p === 'end') {
                return () => {
                  if (state.on) { try { tgt.writeTimestamp(qs, state.idx); } catch (e) { state.tsErr = String(e); } state.events.push({ k: 'pe', kind, i: state.idx }); state.idx++; }
                  return tgt.end();
                };
              }
              const v = tgt[p]; return typeof v === 'function' ? v.bind(tgt) : v;
            },
          });
        };
        device.createCommandEncoder = function () {
          const enc = origCreate();
          return new Proxy(enc, {
            get(tgt, p) {
              if (p === 'beginComputePass') return (...a) => {
                state.passes++;
                if (state.on) { try { tgt.writeTimestamp(qs, state.idx); state.events.push({ k: 'ps', kind: 'c', i: state.idx }); state.idx++; } catch (e) {} }
                return wrapPass(tgt.beginComputePass(...a), 'c');
              };
              if (p === 'beginRenderPass') return (...a) => {
                state.renderPasses++;
                if (state.on) { try { tgt.writeTimestamp(qs, state.idx); state.events.push({ k: 'ps', kind: 'r', i: state.idx }); state.idx++; } catch (e) {} }
                return wrapPass(tgt.beginRenderPass(...a), 'r');
              };
              if (p === 'clearBuffer') return (...a) => { state.clears++; return tgt.clearBuffer(...a); };
              if (p === 'copyBufferToBuffer') return (...a) => { state.copyBuf++; return tgt.copyBufferToBuffer(...a); };
              const v = tgt[p]; return typeof v === 'function' ? v.bind(tgt) : v;
            },
          });
        };
        device.queue.submit = (cbs) => { state.submits++; return origSubmit(cbs); };
        // 预热 + 武装
        for (let i = 0; i < 15; i++) rt.runPair(texA, texB, 0.5, outT);
        await device.queue.onSubmittedWorkDone();

        const doTimed = async (perDispatch, repeats) => {
          const runs = [];
          for (let rep = 0; rep < repeats; rep++) {
            state.idx = 0; state.events = []; state.dispatches = 0; state.passes = 0; state.submits = 0; state.clears = 0; state.renderPasses = 0; state.copyBuf = 0;
            state.on = true; state.perDispatch = perDispatch; state.tsErr = null;
            const t0 = now(); rt.runPair(texA, texB, 0.5, outT); const t1 = now();
            const p = device.queue.onSubmittedWorkDone().then(() => now());
            const t2 = await p;
            state.on = false;
            const used = state.idx;
            const enc2 = origCreate();
            enc2.resolveQuerySet(qs, 0, used, resBuf, 0);
            enc2.copyBufferToBuffer(resBuf, 0, readBuf, 0, used * 8);
            origSubmit([enc2.finish()]);
            await readBuf.mapAsync(GPUMapMode.READ);
            const raw = new BigInt64Array(readBuf.getMappedRange().slice(0));
            readBuf.unmap();
            const v = [];
            for (let i = 0; i < used; i++) v.push(Number(raw[i] - raw[0]) / 1e6);
            runs.push({
              wall: +(t2 - t0).toFixed(3), js: +(t1 - t0).toFixed(3), span: +(v[used - 1] - v[0]).toFixed(3),
              dispatches: state.dispatches, passes: state.passes, submits: state.submits, clears: state.clears,
              renderPasses: state.renderPasses, copyBuf: state.copyBuf, tsErr: state.tsErr,
              v, events: state.events.map((e) => Object.assign({}, e)),
            });
          }
          return runs;
        };
        const summarizeRun = (r) => {
          const v = r.v, ev = r.events;
          const res = { wall: r.wall, js: r.js, gpuSpan: r.span, dispatches: r.dispatches, passes: r.passes, submits: r.submits, clears: r.clears, renderPasses: r.renderPasses, copyBuf: r.copyBuf, tsErr: r.tsErr };
          if (ev.some((e) => e.k === 'ds')) {
            const dur = [], gaps = [];
            let lastEnd = null;
            for (let i = 0; i < ev.length; i++) {
              const e = ev[i];
              if (e.k === 'ds') {
                const de = ev[i + 1];
                if (de && de.k === 'de') { dur.push(+(v[de.i] - v[e.i]).toFixed(3)); if (lastEnd !== null) gaps.push(+(v[e.i] - v[lastEnd]).toFixed(3)); }
              }
              if (e.k === 'de') lastEnd = e.i;
              if (e.k === 'pe' || e.k === 'ps') { /* pass 边界不作为 dispatch gap 计入 */ lastEnd = e.k === 'de' ? lastEnd : lastEnd; if (e.k === 'pe') lastEnd = null; }
            }
            const sum = (a) => a.reduce((x, y) => x + y, 0);
            res.dispatchDurations = dur;
            res.dispatchGaps = gaps;
            res.sumDispatchMs = +sum(dur).toFixed(3);
            res.dispatchMed = dur.length ? +sorted(dur)[Math.floor(dur.length / 2)].toFixed(3) : null;
            res.sumGapMs = +sum(gaps).toFixed(3);
            res.gapMed = gaps.length ? +sorted(gaps)[Math.floor(gaps.length / 2)].toFixed(3) : null;
          } else {
            // pass 级：成对 ps/pe
            const passes = [];
            for (let i = 0; i < ev.length; i++) {
              if (ev[i].k === 'ps') {
                const j = ev.findIndex((x, k) => k > i && x.k === 'pe' && x.kind === ev[i].kind);
                if (j > 0) passes.push({ kind: ev[i].kind, ms: +(v[ev[j].i] - v[ev[i].i]).toFixed(3) });
              }
            }
            res.passesTimed = passes;
            res.sumPassMs = +passes.reduce((x, y) => x + y.ms, 0).toFixed(3);
          }
          return res;
        };
        const passRuns = (await doTimed(false, 5)).map(summarizeRun);
        const dispRunsRaw = await doTimed(true, 4);
        const dispRuns = dispRunsRaw.map(summarizeRun);
        out.ex.timestamps = {
          passLevel: passRuns,
          perDispatch: {
            runs: dispRuns,
            firstRunDurations: dispRunsRaw[0] ? dispRunsRaw[0].v.map((x) => +x.toFixed(3)) : null,
            firstRunEvents: dispRunsRaw[0] ? dispRunsRaw[0].events : null,
          },
        };
        // 还原方法
        device.createCommandEncoder = origCreate;
        device.queue.submit = origSubmit;
        rt.destroy();
      } catch (e) {
        out.errors.push('timestamps: ' + String(e && e.stack || e));
      }
    }

    device.destroy();
    out.doneAt = now();
    return out;
  } catch (e) {
    out.ok = false;
    out.fatal = String(e && e.stack || e);
    return out;
  }
};

'use strict';
/* RIFE 重测 · 第四轮：队列积压对探针墙钟的污染（积压量用热态吞吐标定） */
window.__run4 = async () => {
  const now = () => performance.now();
  const sorted = (a) => [...a].sort((x, y) => x - y);
  const qt = (s, p) => { const pos = (s.length - 1) * p; const lo = Math.floor(pos), hi = Math.ceil(pos); return lo === hi ? s[lo] : s[lo] + (s[hi] - s[lo]) * (pos - lo); };
  const st = (a) => { const s = sorted(a); return { n: s.length, min: +s[0].toFixed(2), p25: +qt(s, 0.25).toFixed(2), med: +qt(s, 0.5).toFixed(2), mean: +(s.reduce((x, y) => x + y, 0) / s.length).toFixed(2), p75: +qt(s, 0.75).toFixed(2), max: +s[s.length - 1].toFixed(2) }; };
  const out = { ex: {}, errors: [] };
  try {
    const adapter = await navigator.gpu.requestAdapter();
    const req = ['shader-f16'];
    if (adapter.features.has('timestamp-query')) req.push('timestamp-query');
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
    const outT = device.createTexture({ size: [1280, 720, 1], format: 'rgba8unorm', usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC });
    const texA = mkTex(1280, 720, 0), texB = mkTex(1280, 720, 1);
    const rt = await createRT(device, { w: 1280, h: 720, weightsBin: BIN, weightsManifest: MAN, textureInput: true, textureOutput: true, sparseRefine: true });
    const n = Math.ceil(1440 * 1080 / 4);
    const mkBacklog = (loops) => {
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
      return () => { const e = device.createCommandEncoder(); const p = e.beginComputePass(); p.setPipeline(pipe); p.setBindGroup(0, bg); p.dispatchWorkgroups(Math.ceil(n / 64)); p.end(); device.queue.submit([e.finish()]); };
    };
    // 预热 + RIFE 预热
    const B0 = mkBacklog(1024);
    for (let i = 0; i < 20; i++) { B0(); rt.runPair(texA, texB, 0.5, outT); }
    await device.queue.onSubmittedWorkDone();
    // 标定：热态吞吐（连发 16 次再 await），选一个 GPU 单发 ~8-10ms 的 loops
    let chosen = null;
    for (const loops of [2048, 4096, 8192, 16384]) {
      const B = mkBacklog(loops);
      for (let i = 0; i < 4; i++) { B(); rt.runPair(texA, texB, 0.5, outT); }
      await device.queue.onSubmittedWorkDone();
      const t0 = now(); for (let i = 0; i < 16; i++) B(); await device.queue.onSubmittedWorkDone();
      const per = (now() - t0) / 16;
      out.ex['cal_' + loops] = +per.toFixed(2);
      if (!chosen && per >= 8 && per <= 14) chosen = { loops, per, B };
    }
    if (!chosen) { chosen = { loops: 4096, per: 0, B: mkBacklog(4096) }; }
    const B = chosen.B;
    out.ex.backlog = { loops: chosen.loops, gpuMs: +chosen.per.toFixed(2) };
    // 每个样本前做小预热防降频
    const warm = async () => { for (let i = 0; i < 6; i++) { B(); rt.runPair(texA, texB, 0.5, outT); } await device.queue.onSubmittedWorkDone(); };
    const probe = async (fn, k) => { const a = []; for (let i = 0; i < 2; i++) { await warm(); await fn(); } for (let i = 0; i < k; i++) { await warm(); a.push(await fn()); } return st(a); };
    out.ex.rifeOnly_probe = await probe(() => new Promise(async (resolve) => { const t0 = now(); rt.runPair(texA, texB, 0.5, outT); resolve(await device.queue.onSubmittedWorkDone().then(() => now() - t0)); }), 12);
    out.ex.backlogOnly_probe = await probe(async () => { const t0 = now(); B(); await device.queue.onSubmittedWorkDone(); return now() - t0; }, 12);
    out.ex.backlogThenRife_probe = await probe(() => new Promise(async (resolve) => { B(); const t0 = now(); rt.runPair(texA, texB, 0.5, outT); resolve(await device.queue.onSubmittedWorkDone().then(() => now() - t0)); }), 12);
    out.ex.rifeThenBacklog_probe = await probe(() => new Promise(async (resolve) => { const t0 = now(); rt.runPair(texA, texB, 0.5, outT); B(); resolve(await device.queue.onSubmittedWorkDone().then(() => now() - t0)); }), 12);
    out.ex.frameTotal = await probe(async () => { const t0 = now(); B(); rt.runPair(texA, texB, 0.5, outT); await device.queue.onSubmittedWorkDone(); return now() - t0; }, 12);
    // 双倍积压 + RIFE：模拟「上一帧+本帧」都排在队列里
    out.ex.twoBacklogThenRife_probe = await probe(() => new Promise(async (resolve) => { B(); B(); const t0 = now(); rt.runPair(texA, texB, 0.5, outT); resolve(await device.queue.onSubmittedWorkDone().then(() => now() - t0)); }), 12);
    rt.destroy(); texA.destroy(); texB.destroy(); outT.destroy(); device.destroy();
    return out;
  } catch (e) { out.errors.push(String(e && e.stack || e)); return out; }
};

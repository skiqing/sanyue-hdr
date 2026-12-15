'use strict';
/* RIFE 重测 · 第五轮：调优旋钮逐项归因（720p 吞吐） */
window.__run5 = async () => {
  const now = () => performance.now();
  const sorted = (a) => [...a].sort((x, y) => x - y);
  const qt = (s, p) => { const pos = (s.length - 1) * p; const lo = Math.floor(pos), hi = Math.ceil(pos); return lo === hi ? s[lo] : s[lo] + (s[hi] - s[lo]) * (pos - lo); };
  const st = (a) => { const s = sorted(a); return { n: s.length, min: +s[0].toFixed(3), med: +qt(s, 0.5).toFixed(3), max: +s[s.length - 1].toFixed(3) }; };
  const out = { ex: {}, errors: [] };
  try {
    const adapter = await navigator.gpu.requestAdapter();
    const req = ['shader-f16'];
    if (adapter.features.has('timestamp-query')) req.push('timestamp-query');
    if (adapter.features.has('subgroups')) req.push('subgroups');
    const device = await adapter.requestDevice({ requiredFeatures: req });
    out.subgroups = device.features.has('subgroups');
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
    const heaterCode = `
@group(0) @binding(0) var<storage, read_write> b: array<f32>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) g: vec3<u32>) {
  var x = b[g.x & 1023u];
  for (var k = 0u; k < 3000u; k++) { x = x * 1.00001 + 0.00001; }
  b[g.x & 1023u] = x;
}`;
    const hp = device.createComputePipeline({ layout: 'auto', compute: { module: device.createShaderModule({ code: heaterCode }), entryPoint: 'main' } });
    const hb = device.createBuffer({ size: 4096, usage: GPUBufferUsage.STORAGE });
    const hbg = device.createBindGroup({ layout: hp.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: hb } }] });
    const heat = async (ms) => { const t0 = now(); while (now() - t0 < ms) { const e = device.createCommandEncoder(); const p = e.beginComputePass(); p.setPipeline(hp); p.setBindGroup(0, hbg); p.dispatchWorkgroups(1024); p.end(); device.queue.submit([e.finish()]); await device.queue.onSubmittedWorkDone(); } };

    const CFG = [
      ['default', {}],
      ['w4', { w4: true }],
      ['w4+v2', { w4: true, v2: true }],
      ['w4+v2+sg', { w4: true, v2: true, sg: true }],
      ['sg_only', { sg: true }],
      ['w4+wide_wg', { w4: true, wgx: 16, wgy: 8, slab: 12 }],
      ['best(coc4,slab12,wg16x8,sg,w4,v2)', { coc: 4, slab: 12, wgx: 16, wgy: 8, sg: true, w4: true, v2: true }],
    ];
    for (const [name, cfg] of CFG) {
      try {
        await heat(150);
        const c = Object.assign({}, cfg);
        if (name.startsWith('best')) c.s2 = { coc: 8, w4: true };
        const rt = await createRT(device, { w: 1280, h: 720, weightsBin: BIN, weightsManifest: MAN, textureInput: true, textureOutput: true, sparseRefine: true, convTune: Object.keys(cfg).length ? c : undefined });
        for (let i = 0; i < 20; i++) rt.runPair(texA, texB, 0.5, outT);
        await device.queue.onSubmittedWorkDone();
        const a = [];
        for (let r = 0; r < 6; r++) { const t0 = now(); for (let k = 0; k < 16; k++) rt.runPair(texA, texB, 0.5, outT); await device.queue.onSubmittedWorkDone(); a.push((now() - t0) / 16); }
        out.ex[name] = st(a);
        rt.destroy();
      } catch (e) { out.errors.push(name + ': ' + String(e && e.message || e)); }
    }
    texA.destroy(); texB.destroy(); outT.destroy(); device.destroy();
    return out;
  } catch (e) { out.errors.push('fatal: ' + String(e && e.stack || e)); return out; }
};

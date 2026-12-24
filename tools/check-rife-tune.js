#!/usr/bin/env node
/**
 * RIFE 自动调优 + GPU 探针口径门禁（2.2.2）。
 *
 * 验证的是「生产接线」而不是调优算法本身：无头 Chrome 里加载真实的
 * rife-rt.js + rife.js，只注入 chrome.storage / fetch 的桩，然后：
 *
 *   1. 冷启动（storage 为空）：调一次 ensureRT —— 必须走首次调优（日志 +
 *      tuneConvRB 实测）、把 convTune 交给 createRT、并把条目写进 storage；
 *   2. 热启动（新页面注入上一步的 storage）：再调 ensureRT —— 必须命中缓存
 *      （不再调优、不再写 storage、耗时显著低于冷启动）；
 *   3. 数值等价：生产路径（调优内核）与 createRT 默认内核在同一对输入帧上
 *      的 mid 逐像素比对 —— 调优不得改变画质（max ≤ 2/255、mean ≤ 0.05/255）；
 *   4. 吞吐不劣化：同口径下 tuned ≤ default × 1.05（并打印实际增益）；
 *   5. GPU 探针口径：先提交 ~15-20ms 的队列积压，再调生产 generateMid ——
 *      done 解析的 gpuMs 必须只含 RIFE 自身 pass（≈ tunedMs，远小于积压/墙钟），
 *      且 runPairTimed 路径的输出与 runPair 逐像素一致。
 *
 * 无 shader-f16 时记 SKIP（不假绿、不算失败）。
 * 用法：node tools/check-rife-tune.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { runInChrome, ROOT } = require('./lib/gpu-harness');

// 默认 720p 网格（80×45），另在 main 里对 1080p 网格（120×68）复跑同一组断言 ——
// v4 16×4 等变体只在较大网格胜出，必须覆盖以免「胜者被校验误杀回退默认内核」重现。
const DEFAULT_W = 1280;
const DEFAULT_H = 720;
const STORAGE_KEY = 'hdr_vision_rife_conv_tune';

function buildPage(initialStorage, W = DEFAULT_W, H = DEFAULT_H) {
  const rt = fs.readFileSync(path.join(ROOT, 'src/content/rife-rt.js'), 'utf8');
  const rife = fs.readFileSync(path.join(ROOT, 'src/content/rife.js'), 'utf8');
  const binB64 = fs.readFileSync(path.join(ROOT, 'src/content/weights/rt_v7s.bin')).toString('base64');
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/content/weights/rt_v7s.json'), 'utf8'));

  return `<!doctype html><meta charset="utf-8"><script>
window.__BIN_B64 = ${JSON.stringify(binB64)};
window.__MANIFEST = ${JSON.stringify(manifest)};
window.__storage = ${JSON.stringify(initialStorage || {})};
window.__storageWrites = 0;
window.__logs = [];
(function () {
  const info = console.info.bind(console), warn = console.warn.bind(console);
  console.info = (...a) => { window.__logs.push('I ' + a.map(String).join(' ')); info(...a); };
  console.warn = (...a) => { window.__logs.push('W ' + a.map(String).join(' ')); warn(...a); };
  window.chrome = {
    runtime: { getURL: (p) => 'https://hdr-vision.test/' + p },
    storage: { local: {
      get: async (key) => {
        const out = {};
        for (const k of [].concat(key)) {
          if (Object.prototype.hasOwnProperty.call(window.__storage, k)) out[k] = window.__storage[k];
        }
        return out;
      },
      set: async (obj) => {
        window.__storageWrites++;
        Object.assign(window.__storage, JSON.parse(JSON.stringify(obj)));
      },
    } },
  };
  window.fetch = async (url) => {
    const s = String(url);
    if (s.endsWith('.bin')) return { ok: true, arrayBuffer: async () => Uint8Array.from(atob(window.__BIN_B64), (c) => c.charCodeAt(0)).buffer };
    if (s.endsWith('.json')) return { ok: true, json: async () => window.__MANIFEST };
    throw new Error('unexpected fetch: ' + s);
  };
})();
</script>
<script>
${rt}
;${rife}
;${runnerSource(W, H)}
</script>`;
}

function runnerSource(W, H) {
  return `
window.__makeDevice = async () => {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) return { skipped: '没有可用的 WebGPU adapter' };
  if (!adapter.features.has('shader-f16')) return { skipped: '设备不支持 shader-f16' };
  const info = adapter.info || {};
  const req = ['shader-f16'];
  if (adapter.features.has('subgroups')) req.push('subgroups');
  if (adapter.features.has('timestamp-query')) req.push('timestamp-query');
  const device = await adapter.requestDevice({ requiredFeatures: req });
  // 生产由 controller._requestDevice 写入同一个字段
  device.__hdrAdapterInfo = { vendor: info.vendor || '', architecture: info.architecture || '', device: info.device || '' };
  return { device, adapter: { vendor: info.vendor || '', architecture: info.architecture || '' }, features: req };
};

window.__contentTex = (device, shift) => {
  const W = ${W}, H = ${H};
  const px = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const sx = (x + shift) % W;
      const v = sx < W * 0.5
        ? Math.round((sx / (W * 0.5)) * 255)
        : (Math.floor(sx / 16) % 2 === Math.floor(y / 16) % 2 ? 220 : 35);
      const i = (y * W + x) * 4;
      px[i] = px[i + 1] = px[i + 2] = v; px[i + 3] = 255;
    }
  }
  const t = device.createTexture({
    size: [W, H, 1], format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  device.queue.writeTexture({ texture: t }, px, { bytesPerRow: W * 4 }, [W, H]);
  return t;
};

window.__outTex = (device) => device.createTexture({
  size: [${W}, ${H}, 1], format: 'rgba16float', // ★ 2.2.26：mid 输出改 f16（与产品管线一致）
  usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING |
    GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST,
});

window.__bench = async (device, runPair, tA, tB, out) => {
  for (let i = 0; i < 8; i++) runPair(tA, tB, 0.5, out);
  await device.queue.onSubmittedWorkDone();
  const rounds = [];
  for (let r = 0; r < 5; r++) {
    const s = performance.now();
    for (let k = 0; k < 12; k++) runPair(tA, tB, 0.5, out);
    await device.queue.onSubmittedWorkDone();
    rounds.push((performance.now() - s) / 12);
  }
  const sorted = [...rounds].sort((a, b) => a - b);
  return { med: sorted[Math.floor(sorted.length / 2)], rounds };
};

window.__readTex = async (device, tex) => {
  // ★ 2.2.26：mid 输出改 rgba16float —— 8 bytes/px，按 half 解码回 0..255 Uint8Array
  const bpr = Math.ceil(${W} * 8 / 256) * 256;
  const buf = device.createBuffer({ size: bpr * ${H}, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const enc = device.createCommandEncoder();
  enc.copyTextureToBuffer({ texture: tex }, { buffer: buf, bytesPerRow: bpr, rowsPerImage: ${H} }, [${W}, ${H}]);
  device.queue.submit([enc.finish()]);
  await buf.mapAsync(GPUMapMode.READ);
  const arr = new Uint8Array(buf.getMappedRange().slice(0));
  buf.unmap(); buf.destroy();
  const out = new Uint8Array(${W} * ${H} * 4);
  const halfToFloat = (h) => {
    const sg = h < 0, e = (h & 0x7c00) >>> 10, f = h & 0x03ff;
    let v;
    if (e === 0) v = (f / 1024) * Math.pow(2, -14);
    else if (e === 31) v = f ? NaN : Infinity;
    else v = (1 + f / 1024) * Math.pow(2, e - 15);
    return sg ? -v : v;
  };
  for (let y = 0; y < ${H}; y++) {
    for (let x = 0; x < ${W}; x++) {
      const b = y * bpr + x * 8;
      const o = (y * ${W} + x) * 4;
      out[o] = Math.max(0, Math.min(255, Math.round(halfToFloat((arr[b] | (arr[b + 1] << 8))) * 255)));
      out[o + 1] = Math.max(0, Math.min(255, Math.round(halfToFloat((arr[b + 2] | (arr[b + 3] << 8))) * 255)));
      out[o + 2] = Math.max(0, Math.min(255, Math.round(halfToFloat((arr[b + 4] | (arr[b + 5] << 8))) * 255)));
      out[o + 3] = 255;
    }
  }
  return out;
};

window.__runCold = async () => {
  const out = { errors: [] };
  try {
    const d = await window.__makeDevice();
    if (d.skipped) return d;
    const t0 = performance.now();
    const rt = await HdrRife.ensureRT(d.device, ${W}, ${H});
    out.coldMs = Math.round(performance.now() - t0);
    out.rtOk = !!rt;
    out.logs = window.__logs.slice();
    out.storageWrites = window.__storageWrites;
    out.storage = JSON.parse(JSON.stringify(window.__storage));
    out.adapter = d.adapter;
    out.features = d.features;
    rt.destroy();
  } catch (e) { out.errors.push(String(e && e.stack || e)); }
  return out;
};

window.__runWarm = async () => {
  const out = { errors: [] };
  try {
    const d = await window.__makeDevice();
    if (d.skipped) return d;
    const device = d.device;
    const t0 = performance.now();
    const rt = await HdrRife.ensureRT(device, ${W}, ${H});
    out.loadMs = Math.round(performance.now() - t0);
    out.rtOk = !!rt;
    out.logs = window.__logs.slice();
    out.storageWritesAtLoad = window.__storageWrites;
    out.adapter = d.adapter;
    out.features = d.features;
    if (!rt) return out;

    const tA = window.__contentTex(device, 0), tB = window.__contentTex(device, 1);
    const outTuned = window.__outTex(device), outDef = window.__outTex(device);
    const bTuned = await window.__bench(device, (a, b, t, o) => rt.runPair(a, b, t, o), tA, tB, outTuned);
    out.tunedMs = +bTuned.med.toFixed(3);
    out.tunedRounds = bTuned.rounds.map((x) => +x.toFixed(2));

    // 单对延迟 vs 12 连发吞吐 / pass 级计时直测：区分 benchmark 吞吐口径与单次 GPU 耗时
    // （大分辨率下两者可能差数倍，探针阈值按单次口径判断）
    {
      await device.queue.onSubmittedWorkDone();
      const s1 = performance.now();
      rt.runPair(tA, tB, 0.5, outTuned);
      await device.queue.onSubmittedWorkDone();
      out.singleWallMs = +(performance.now() - s1).toFixed(3);
      const timedDirect = rt.runPairTimed ? rt.runPairTimed(tA, tB, 0.5, outTuned) : null;
      const tg = timedDirect ? await timedDirect.gpuMs : null;
      out.timedDirectGpuMs = typeof tg === 'number' ? +tg.toFixed(3) : tg;
      await device.queue.onSubmittedWorkDone();
    }

    // 默认内核对照：同参数、不传 convTune（生产 2.2.1 的行为）
    const BIN = Uint8Array.from(atob(window.__BIN_B64), (c) => c.charCodeAt(0)).buffer;
    const rtDef = await createRT(device, {
      w: ${W}, h: ${H}, weightsBin: BIN, weightsManifest: window.__MANIFEST,
      textureInput: true, textureOutput: true, sparseRefine: true,
    });
    const bDef = await window.__bench(device, (a, b, t, o) => rtDef.runPair(a, b, t, o), tA, tB, outDef);
    out.defaultMs = +bDef.med.toFixed(3);
    out.defaultRounds = bDef.rounds.map((x) => +x.toFixed(2));

    // 数值等价：同一对输入帧、各自输出纹理 → 逐像素比较
    rt.runPair(tA, tB, 0.5, outTuned);
    rtDef.runPair(tA, tB, 0.5, outDef);
    await device.queue.onSubmittedWorkDone();
    const a = await window.__readTex(device, outTuned);
    const b = await window.__readTex(device, outDef);
    let differing = 0, maxAbs = 0, sum = 0;
    for (let i = 0; i < a.length; i++) {
      const diff = Math.abs(a[i] - b[i]);
      if (diff) differing++;
      if (diff > maxAbs) maxAbs = diff;
      sum += diff;
    }
    out.diff = { bytes: a.length, differingBytes: differing, maxAbsDiff: maxAbs, meanAbsDiff: sum / a.length };
    // 非空断言：mid 不能是全 0（例如输出路径失效会假绿）
    let nonZero = 0;
    for (let i = 0; i < a.length; i += 4) if (a[i] || a[i + 1] || a[i + 2]) nonZero++;
    out.midNonZeroRatio = nonZero / (a.length / 4);

    // ---- GPU 探针口径（2.2.2）：队列积压不得污染 generateMid 的 gpuMs ----
    // 造一个存储循环 kernel，用时间戳精确标定它的 GPU 耗时（取 ~8-20ms 量级）；
    // 先提交积压（不 await）再立刻调生产 generateMid —— done 解析的 gpuMs 必须
    // 只含 RIFE 自己（≈ tunedMs），而不是墙钟的 积压 + RIFE + 同步往返。
    const mkBacklog = (loops) => {
      const code = '@group(0) @binding(0) var<storage, read_write> b: array<vec4<f32>>;\\n' +
        '@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) g: vec3<u32>) {\\n' +
        '  let i = g.x; var x = b[i];\\n' +
        '  for (var k = 0u; k < ' + loops + 'u; k++) { x = x * 1.0001 + vec4<f32>(0.0001); }\\n' +
        '  b[i] = x;\\n' +
        '}';
      const pipe = device.createComputePipeline({ layout: 'auto', compute: { module: device.createShaderModule({ code }), entryPoint: 'main' } });
      const n = Math.ceil(${W} * ${H} / 4);
      const buf = device.createBuffer({ size: n * 16, usage: GPUBufferUsage.STORAGE });
      const bg = device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: buf } }] });
      return { buf, pipe, bg, n };
    };
    const submitBacklog = (b) => {
      const e = device.createCommandEncoder();
      const p = e.beginComputePass();
      p.setPipeline(b.pipe); p.setBindGroup(0, b.bg); p.dispatchWorkgroups(Math.ceil(b.n / 64));
      p.end();
      device.queue.submit([e.finish()]);
    };
    const timeBacklogGpu = async (b) => {
      const qs = device.createQuerySet({ type: 'timestamp', count: 2 });
      const qbuf = device.createBuffer({ size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
      const qread = device.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      const e = device.createCommandEncoder();
      const p = e.beginComputePass({ timestampWrites: { querySet: qs, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 } });
      p.setPipeline(b.pipe); p.setBindGroup(0, b.bg); p.dispatchWorkgroups(Math.ceil(b.n / 64));
      p.end();
      e.resolveQuerySet(qs, 0, 2, qbuf, 0);
      e.copyBufferToBuffer(qbuf, 0, qread, 0, 16);
      device.queue.submit([e.finish()]);
      await qread.mapAsync(GPUMapMode.READ);
      const ts = new BigUint64Array(qread.getMappedRange().slice(0));
      qread.unmap(); qs.destroy(); qbuf.destroy(); qread.destroy();
      return Number(ts[1] - ts[0]) / 1e6;
    };
    let bl = mkBacklog(1024);
    await timeBacklogGpu(bl);   // 预热（首次运行含驱动 PSO 延迟，不计入标定）
    let backlogGpuMs = await timeBacklogGpu(bl);
    for (let loops = 2048; loops <= 262144 && backlogGpuMs < 30; loops *= 2) {
      bl.buf.destroy();
      bl = mkBacklog(loops);
      await timeBacklogGpu(bl);
      backlogGpuMs = await timeBacklogGpu(bl);
    }
    submitBacklog(bl);   // 先积压（不 await）
    const tGen0 = performance.now();
    const g = await HdrRife.generateMid(device, tA, tB, ${W}, ${H});
    const probeGpuMs = g ? await g.done : null;
    const probeWallMs = performance.now() - tGen0;
    let probeMidDiff = null;
    if (g && g.mid) {
      const midPx = await window.__readTex(device, g.mid);
      let maxAbs = 0, differing = 0;
      for (let i = 0; i < midPx.length; i++) {
        const dd = Math.abs(midPx[i] - a[i]);
        if (dd) differing++;
        if (dd > maxAbs) maxAbs = dd;
      }
      probeMidDiff = { differingBytes: differing, maxAbsDiff: maxAbs };
    }
    out.probe = {
      backlogGpuMs: +backlogGpuMs.toFixed(2),
      gpuMs: typeof probeGpuMs === 'number' ? +probeGpuMs.toFixed(3) : probeGpuMs,
      wallMs: +probeWallMs.toFixed(2),
      midDiff: probeMidDiff,
    };
    bl.buf.destroy();

    out.storage = JSON.parse(JSON.stringify(window.__storage));
    HdrRife.destroy(); rtDef.destroy();
    tA.destroy(); tB.destroy(); outTuned.destroy(); outDef.destroy();
  } catch (e) { out.errors.push(String(e && e.stack || e)); }
  return out;
};
`;
}

function fail(msg) {
  console.log('FAIL：' + msg);
  process.exit(1);
}

async function runSuite(W, H) {
  const cold = await runInChrome(buildPage({}, W, H), 'window.__runCold()', { warmupMs: 2500, timeoutMs: 120000 });
  if (!cold) fail('冷启动页面未返回结果');
  if (cold.skipped) { console.log('SKIP：' + cold.skipped + '（不假绿，不算失败）'); return; }
  if (cold.errors && cold.errors.length) fail('冷启动异常：' + cold.errors.join(' | '));
  console.log('设备: ' + [cold.adapter.vendor, cold.adapter.architecture, cold.features.join('/')].filter(Boolean).join(' · '));

  let failed = 0;
  const check = (name, ok, detail) => {
    console.log(`${detail ? detail + ' ' : ''}${ok ? 'PASS' : 'FAIL'}  ${W}×${H} ${name}`);
    if (!ok) failed++;
  };

  const logs = cold.logs || [];
  check('冷启动走首次调优（日志）', logs.some((l) => l.includes('首次调优')) && logs.some((l) => l.includes('已调优')),
    `冷启动 ensureRT ${cold.coldMs}ms`);
  const entryKey = cold.storage && cold.storage[STORAGE_KEY]
    ? Object.keys(cold.storage[STORAGE_KEY].entries || {}).find((k) => k.endsWith(`|96x96|${W / 16}x${H / 16}`))
    : null;
  const savedTune = entryKey ? cold.storage[STORAGE_KEY].entries[entryKey].tune : null;
  check('首次调优结果写入 storage（按适配器+模型+网格键控）', !!savedTune && cold.storageWrites >= 1,
    savedTune ? `key=${entryKey} tune=${JSON.stringify(savedTune)}` : '未找到缓存条目');
  check('冷启动返回可用 RT', !!cold.rtOk);
  if (failed) { console.log('结论: 冷启动接线失败'); process.exit(1); }

  const warm = await runInChrome(buildPage(cold.storage, W, H), 'window.__runWarm()', { warmupMs: 2500, timeoutMs: 120000 });
  if (!warm) fail('热启动页面未返回结果');
  if (warm.skipped) { console.log('SKIP：' + warm.skipped + '（不假绿，不算失败）'); return; }
  if (warm.errors && warm.errors.length) fail('热启动异常：' + warm.errors.join(' | '));
  if (!warm.rtOk) fail('热启动 ensureRT 未返回 RT');

  const wlogs = warm.logs || [];
  check('热启动命中持久化缓存（不再调优）',
    wlogs.some((l) => l.includes('命中缓存')) && !wlogs.some((l) => l.includes('首次调优')) && warm.storageWritesAtLoad === 0,
    `热启动 ensureRT ${warm.loadMs}ms（冷启动 ${cold.coldMs}ms）`);
  check('热启动耗时不高于冷启动（缓存收益）', warm.loadMs < cold.coldMs,
    `${warm.loadMs}ms < ${cold.coldMs}ms`);
  const d = warm.diff || {};
  check('数值等价：调优内核 vs 默认内核（max ≤ 2/255，mean ≤ 0.05/255）',
    d.maxAbsDiff <= 2 && d.meanAbsDiff <= 0.05,
    `max=${d.maxAbsDiff}/255 mean=${d.meanAbsDiff.toFixed(4)}/255 差异字节=${d.differingBytes}/${d.bytes}`);
  check('mid 输出非空（防输出路径失效假绿）', warm.midNonZeroRatio > 0.5,
    `非零像素占比 ${(warm.midNonZeroRatio * 100).toFixed(1)}%`);
  const ratio = warm.tunedMs / warm.defaultMs;
  check('吞吐不劣化（tuned ≤ default×1.05）', ratio <= 1.05,
    `tuned=${warm.tunedMs}ms default=${warm.defaultMs}ms（${((ratio - 1) * 100).toFixed(1)}%）`);
  console.log('吞吐明细: tuned rounds=[' + (warm.tunedRounds || []).join(',') + '] default rounds=[' + (warm.defaultRounds || []).join(',') + ']');
  console.log(`单次口径: runPair 单发墙钟=${warm.singleWallMs}ms timed直测gpuMs=${warm.timedDirectGpuMs}ms（bench 连发均值=${warm.tunedMs}ms）`);
  const p = warm.probe || {};
  const pGpu = typeof p.gpuMs === 'number' ? p.gpuMs : null;
  // 上限对照单发 timed 直测（timedDirectGpuMs）：大分辨率/时钟态下单发 GPU 耗时
  // 与 12 连发吞吐均值可以差数倍，不能用 tunedMs 当上限；真正的判据是
  // 「gpuMs 显著小于积压 GPU（旧墙钟口径会把积压+同步全算进来）且墙钟确实覆盖了积压」。
  const direct = typeof warm.timedDirectGpuMs === 'number' ? warm.timedDirectGpuMs : warm.tunedMs;
  check('GPU 探针口径：队列积压不污染 gpuMs（只量 RIFE 自身 pass）',
    pGpu !== null && pGpu > 0 && pGpu <= Math.max(1.5, direct * 1.5)
      && pGpu < p.backlogGpuMs * 0.8 && p.wallMs >= p.backlogGpuMs * 0.7,
    `积压 GPU=${p.backlogGpuMs}ms · 探针 gpuMs=${p.gpuMs}ms · 单发直测=${direct}ms · 墙钟=${p.wallMs}ms（bench 连发=${warm.tunedMs}ms）`);
  check('runPairTimed 生成输出与 runPair 一致（max ≤ 2/255）',
    !!(p.midDiff && p.midDiff.maxAbsDiff <= 2),
    p.midDiff ? `max=${p.midDiff.maxAbsDiff}/255 差异字节=${p.midDiff.differingBytes}/${d.bytes}` : '缺少 mid 比对');
  if (failed) { console.log(`结论: ${failed} 项超差 —— 自动调优接线/等价性不成立`); process.exit(1); }
  console.log(`结论(${W}×${H}): 自动调优接线成立 —— 首次调优持久化、二次命中缓存、数值等价、吞吐无劣化、GPU 探针不受积压污染`);
}

(async () => {
  for (const [W, H] of [[DEFAULT_W, DEFAULT_H], [1920, 1088]]) {
    console.log(`\n== ${W}×${H}（网格 ${W / 16}×${H / 16}）==`);
    await runSuite(W, H);
  }
  console.log('\n结论: 720p 与 1080p 网格调优均成立（含大网格 v4 16×4 等变体）');
})().catch((e) => { console.log('FAIL：' + (e && e.message || e)); process.exit(1); });

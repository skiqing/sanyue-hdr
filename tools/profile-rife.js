#!/usr/bin/env node
/**
 * RIFE 帧时分解：GPU 忙时 / 吞吐 / 墙钟三口径 + 逐 pass 时间戳。
 *
 * 2026-12-15 重测修正（见 docs/rife-perf-retest-2026-12-15.md）：
 *   - GPU 忙时：runPairTimed 用 pass 级时间戳夹住 RIFE 自己的 compute pass
 *     （trunk 起 → head 止），只含 RIFE 的 GPU 执行时间；
 *   - 吞吐：连发 12 个 runPair 再 await 的总墙钟 / 12（摊薄同步往返，期望每帧成本）；
 *   - 墙钟：runPair + await onSubmittedWorkDone，含 ~2-4ms 同步唤醒往返与队列
 *     前序（同帧主管线/中转/积压）—— 不能当 RIFE 算力，也不是 dispatch 开销；
 *   - 逐 pass 分解：profileT（把生产单 pass 拆成多 pass 计时，量级参考）。
 *
 * 关键：timestamp-query 必须显式写进 requestDevice({requiredFeatures}) ——
 * device.features 只反映「已启用」特性。旧版没申请，tsOK 恒为 false，
 * 只能退回墙钟缩放法并误把同步往返当 dispatch 开销。
 *
 * 无 timestamp-query 的设备：自动降级为吞吐/墙钟口径（不输出 dispatch 占比）。
 *
 * 用法：node tools/profile-rife.js [--res 1280x720] [--out report.json] [--check]
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { runInChrome, ROOT } = require('./lib/gpu-harness');

function parseArgs() {
  const out = { res: '1280x720', outFile: null, check: false };
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--res' && argv[i + 1]) { out.res = argv[i + 1]; i++; }
    else if (argv[i] === '--out' && argv[i + 1]) { out.outFile = argv[i + 1]; i++; }
    else if (argv[i] === '--check') out.check = true;
  }
  return out;
}

function buildPage(resList) {
  const rt = fs.readFileSync(path.join(ROOT, 'src/content/rife-rt.js'), 'utf8');
  const binB64 = fs.readFileSync(path.join(ROOT, 'src/content/weights/rt_v7s.bin')).toString('base64');
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/content/weights/rt_v7s.json'), 'utf8'));
  return `<!doctype html><meta charset="utf-8"><script>
${rt}
window.__run = async () => {
  const RES = ${JSON.stringify(resList.map((s) => s.split('x').map(Number)))};
  try {
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) return { skipped: '没有可用的 WebGPU adapter' };
    const f16 = adapter.features.has('shader-f16');
    if (!f16) return { skipped: '设备不支持 shader-f16' };
    const req = ['shader-f16'];
    if (adapter.features.has('timestamp-query')) req.push('timestamp-query');
    const device = await adapter.requestDevice({ requiredFeatures: req });
    const info = adapter.info || {};
    const bin = Uint8Array.from(atob(${JSON.stringify(binB64)}), (c) => c.charCodeAt(0)).buffer;
    const manifest = ${JSON.stringify(manifest)};
    const tsOK = device.features.has('timestamp-query');

    // 类真实内容：左半水平渐变 + 右半棋盘高频，帧间整体右移 1px（中等运动）
    const mk = (W, H, shift) => {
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
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });
      device.queue.writeTexture({ texture: t }, px, { bytesPerRow: W * 4 }, [W, H]);
      return t;
    };

    const med = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
    const results = [];
    for (const [W, H] of RES) {
      const texA = mk(W, H, 0), texB = mk(W, H, 1);
      const outTex = device.createTexture({
        size: [W, H, 1], format: 'rgba8unorm',
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
      });
      const rtOne = await createRT(device, {
        w: W, h: H, weightsBin: bin, weightsManifest: manifest,
        textureInput: true, textureOutput: true, sparseRefine: true,
      });
      // warmup：管线编译 + 权重上传 + 时钟预热不落进测量窗口
      rtOne.prepPair(texA, texB);
      rtOne.runT(0.5, outTex);
      for (let i = 0; i < 4; i++) rtOne.runPair(texA, texB, 0.5, outTex);
      await device.queue.onSubmittedWorkDone();

      // 1) 吞吐：连发 12 个 runPair 再 await（摊薄同步往返）
      const tp = [];
      for (let r = 0; r < 5; r++) {
        const s = performance.now();
        for (let k = 0; k < 12; k++) rtOne.runPair(texA, texB, 0.5, outTex);
        await device.queue.onSubmittedWorkDone();
        tp.push((performance.now() - s) / 12);
      }

      // 2) GPU 忙时：pass 级时间戳（只含 RIFE 自己的 compute pass）
      const gpu = [];
      if (tsOK && rtOne.runPairTimed) {
        for (let i = 0; i < 8; i++) {
          const g = await rtOne.runPairTimed(texA, texB, 0.5, outTex).gpuMs;
          if (typeof g === 'number' && Number.isFinite(g)) gpu.push(g);
        }
      }

      // 3) 墙钟：submit→done（含同步唤醒往返与队列前序，仅作对照/兜底）
      const wall = [];
      for (let i = 0; i < 12; i++) {
        const t0 = performance.now();
        rtOne.runPair(texA, texB, 0.5, outTex);
        await device.queue.onSubmittedWorkDone();
        wall.push(performance.now() - t0);
      }

      // 4) 逐 pass 分解（profileT：单 pass 拆多 pass，量级参考）
      const stageTimes = [];
      if (tsOK) {
        for (let i = 0; i < 3; i++) {
          const prof = await rtOne.profileT(texA, texB, 0.5, outTex);
          if (typeof prof === 'string' && prof.includes('ms')) {
            const parts = prof.split(' · ').map((s) => {
              const m = s.match(/^([\\w]+): ([\\d.]+)ms$/);
              return m ? { name: m[1], ms: parseFloat(m[2]) } : null;
            }).filter(Boolean);
            if (parts.length) stageTimes.push(parts);
          }
        }
      }
      const entry = {
        res: W + 'x' + H,
        gpuMed: gpu.length ? med(gpu) : null,
        gpuSamples: gpu.map((v) => Math.round(v * 100) / 100),
        throughputMed: med(tp),
        wallMed: med(wall),
        wallSamples: wall.map((v) => Math.round(v * 10) / 10),
      };
      if (stageTimes.length) {
        const names = stageTimes[0].map((p) => p.name);
        const stageMed = {};
        names.forEach((n) => {
          const vals = stageTimes.map((run) => { const f = run.find((p) => p.name === n); return f ? f.ms : 0; });
          stageMed[n] = med(vals);
        });
        entry.stageMed = stageMed;
        entry.sumStages = Object.values(stageMed).reduce((a, b) => a + b, 0);
        entry.dispatchCount = names.length;
      }
      results.push(entry);
      rtOne.destroy(); texA.destroy(); texB.destroy(); outTex.destroy();
    }
    device.destroy();
    return { skipped: null, mode: tsOK ? 'timestamp-query' : 'throughput-wall',
      device: { vendor: info.vendor || '', architecture: info.architecture || '' }, results };
  } catch (e) {
    return { error: e && e.message ? e.message : String(e) };
  }
};
</script>`;
}

(async () => {
  const args = parseArgs();
  // 主分辨率 + 低/高两档（均 16 倍数 —— createRT 硬性要求）：看吞吐随像素的缩放
  const resList = [args.res, '640x352', '1920x1088'].filter(
    (r, i, a) => a.indexOf(r) === i);
  const run = await runInChrome(
    buildPage(resList), 'window.__run()', { warmupMs: 3000, timeoutMs: 300000 });
  if (!run) { console.log('FAIL：页面未返回结果'); process.exit(1); }
  if (run.error) { console.log('FAIL：' + run.error); process.exit(1); }
  print(run, args);
  // Phase 3：CI 阈值模式（本机口径，可用 RIFE_PERF_MAX_MS 覆盖）。
  //   优先用 GPU 忙时（pass 时间戳，只含 RIFE 自身）；无时间戳时退回吞吐。
  //   任何让 RIFE 变慢的改动在这里现形。
  if (args.check) {
    const maxMs = Number(process.env.RIFE_PERF_MAX_MS || 7.0);
    const primary = run.results[0];
    if (!primary) { console.log('FAIL：无可评估的主分辨率结果'); process.exit(1); }
    const useGpu = primary.gpuMed != null;
    const value = useGpu ? primary.gpuMed : primary.throughputMed;
    const label = useGpu ? 'GPU 忙时' : '吞吐';
    const ok = value <= maxMs;
    console.log(`CI 阈值: ${primary.res} ${label}中位 ${value.toFixed(2)}ms ≤ ${maxMs}ms ${ok ? 'PASS' : 'FAIL'}`);
    if (!ok) process.exit(1);
  }
})().catch((e) => { console.log('FAIL：' + e.message); process.exit(1); });

function print(run, args) {
  if (run.skipped) { console.log('SKIP：' + run.skipped + '（不假绿，不算失败）'); return; }
  console.log('设备: ' + [run.device.vendor, run.device.architecture].filter(Boolean).join(' / '));
  console.log('口径: ' + run.mode);
  console.log('');
  for (const r of run.results) {
    console.log('## ' + r.res);
    console.log('- GPU 忙时中位（pass 时间戳）: ' + (r.gpuMed == null
      ? '不可用（设备无 timestamp-query）' : r.gpuMed.toFixed(2) + 'ms'));
    console.log('- 吞吐中位（连发/摊薄同步）: ' + r.throughputMed.toFixed(2) + 'ms');
    console.log('- submit→await 墙钟中位: ' + r.wallMed.toFixed(2) + 'ms（含同步往返与队列前序，不是算力）');
    if (r.stageMed) {
      console.log('');
      console.log('| 阶段 | GPU ms |');
      console.log('|------|--------|');
      for (const [name, ms] of Object.entries(r.stageMed)) {
        console.log('| ' + name + ' | ' + ms.toFixed(3) + ' |');
      }
      console.log('| **Σ 逐 pass 合计** | **' + r.sumStages.toFixed(3) + '** |');
      console.log('');
      console.log('逐 pass 合计（单 pass 拆多 pass 的计时，量级参考；dispatch 数 ' + r.dispatchCount + '）');
    }
    console.log('');
  }
  if (run.mode === 'timestamp-query') {
    console.log('结论: 耗时主体是 GPU 执行本身（GPU 忙时≈吞吐）；墙钟多出的是同步唤醒往返与队列前序，');
    console.log('      不是 dispatch 开销（见 docs/rife-perf-retest-2026-12-15.md §2.3/§2.5）。');
  } else {
    console.log('提示: 设备无 timestamp-query，只有吞吐/墙钟口径；墙钟含同步往返与队列前序，');
    console.log('      不能据此推断 dispatch 占比。');
  }
  if (args.outFile) {
    fs.writeFileSync(args.outFile, JSON.stringify(run, null, 2), 'utf8');
    console.log('原始数据已写入 ' + args.outFile);
  }
}

#!/usr/bin/env node
/**
 * RIFE 帧插值 dispatch 占比量化（profileT 的 CLI 封装 + 分辨率缩放法 fallback）。
 *
 * 为什么单独一个工具：tools/perf-frames.js 只测主管线着色器，RIFE framegen
 * 不在其覆盖内；而「AMD 上瓶颈是 dispatch 提交开销而非 ALU」目前只有融合
 * 实验的真机反证（unfused 21.5ms vs 融合 37.8ms），没有逐阶段数字。
 *
 * 两种口径（按设备能力自动选择）：
 *   A. timestamp-query 可用 → 借 rife-rt.js 内置 profileT 逐 pass 计时，
 *      dispatch 占比 = (墙钟 − Σ阶段GPU) / 墙钟；
 *   B. timestamp-query 不可用（多数桌面驱动如此，本机实测即此）→ 分辨率缩放法：
 *      dispatch 数基本恒定（~15/帧）而 ALU 随像素数线性增长，跨
 *      640x352 / 1280x720 / 1920x1088（均 16 倍数，createRT 硬性要求）测
 *      submit→done 墙钟中位数 —— 若耗时增长远小于像素比（4.1× / 2.3×），
 *      dispatch/提交开销主导。实测（AMD RDNA2）：3.10 / 6.00 / 9.20ms，
 *      线性分解 dispatch 开销 ≈ 帧时的 40~55%。
 *
 * 诚实口径：
 *   - profileT 为计时把生产单 pass 拆成多 pass（barrier 行为有差异），
 *     阶段时间是量级参考，墙钟才是生产口径；
 *   - 每配置 12 次采样取中位数，波动 >10% 属正常。
 *
 * 用法：node tools/profile-rife.js [--res 1280x720] [--out report.json]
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
    const device = await adapter.requestDevice({ requiredFeatures: ['shader-f16'] });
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
      // warmup：管线编译 + 权重上传不落进测量窗口
      rtOne.prepPair(texA, texB);
      rtOne.runT(0.5, outTex);
      await device.queue.onSubmittedWorkDone();

      const wall = [];
      const stageTimes = [];
      const N = 12;
      for (let i = 0; i < N; i++) {
        rtOne.prepPair(texA, texB);
        const t0 = performance.now();
        rtOne.runT(0.5, outTex);
        await device.queue.onSubmittedWorkDone();
        wall.push(performance.now() - t0);
        if (tsOK) {
          const prof = await rtOne.profileT(texA, texB, 0.5, outTex);
          if (typeof prof === 'string') {
            const parts = prof.split(' · ').map((s) => {
              const m = s.match(/^([\\w]+): ([\\d.]+)ms$/);
              return m ? { name: m[1], ms: parseFloat(m[2]) } : null;
            }).filter(Boolean);
            if (parts.length) stageTimes.push(parts);
          }
        }
      }
      const entry = { res: W + 'x' + H, wallMed: med(wall),
        wallSamples: wall.map((v) => Math.round(v * 10) / 10) };
      if (stageTimes.length) {
        const names = stageTimes[0].map((p) => p.name);
        const stageMed = {};
        stageTimes.forEach((run) => run.forEach((p) => {
          stageMed[p.name] = stageMed[p.name] ? (stageMed[p.name] + p.ms) / 2 : p.ms;
        }));
        const sumStages = Object.values(stageMed).reduce((a, b) => a + b, 0);
        entry.stageMed = stageMed;
        entry.sumStages = sumStages;
        entry.dispatchShare = Math.max(0, (entry.wallMed - sumStages) / entry.wallMed * 100);
        entry.dispatchCount = names.length;
      }
      results.push(entry);
      rtOne.destroy(); texA.destroy(); texB.destroy(); outTex.destroy();
    }
    device.destroy();
    return { skipped: null, mode: tsOK ? 'timestamp-query' : 'resolution-scaling',
      device: { vendor: info.vendor || '', architecture: info.architecture || '' }, results };
  } catch (e) {
    return { error: e && e.message ? e.message : String(e) };
  }
};
</script>`;
}

(async () => {
  const args = parseArgs();
  // 主分辨率 + 低/高两档：timestamp 可用时首档出逐阶段分解；不可用时三档
  // 墙钟做缩放法判读（dispatch 数恒定 vs ALU 随像素线性增长的斜率分离）
  // 主分辨率 + 低/高两档（均 16 倍数 —— createRT 硬性要求）：
  // 640x352（像素 ≈ 720p 的 1/4.1）与 1920x1088（≈ 2.3×），做缩放法斜率分离
  const resList = [args.res, '640x352', '1920x1088'].filter(
    (r, i, a) => a.indexOf(r) === i);
  const run = await runInChrome(
    buildPage(resList), 'window.__run()', { warmupMs: 3000, timeoutMs: 300000 });
  if (!run) { console.log('FAIL：页面未返回结果'); process.exit(1); }
  if (run.error) { console.log('FAIL：' + run.error); process.exit(1); }
  print(run, args);
  // Phase 3：CI 阈值模式（本机口径，可用 RIFE_PERF_MAX_MS 覆盖）。
  //   全链墙钟中位数超阈即失败 —— 任何让 RIFE 变慢的改动在这里现形。
  if (args.check) {
    const maxMs = Number(process.env.RIFE_PERF_MAX_MS || 7.0);
    const primary = run.results[0];
    if (!primary) { console.log('FAIL：无可评估的主分辨率结果'); process.exit(1); }
    const ok = primary.wallMed <= maxMs;
    console.log(`CI 阈值: ${primary.res} 全链中位 ${primary.wallMed.toFixed(2)}ms ≤ ${maxMs}ms ${ok ? 'PASS' : 'FAIL'}`);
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
    if (r.stageMed) {
      console.log('| 阶段 | GPU ms |');
      console.log('|------|--------|');
      for (const [name, ms] of Object.entries(r.stageMed)) {
        console.log('| ' + name + ' | ' + ms.toFixed(3) + ' |');
      }
      console.log('| **Σ 阶段合计** | **' + r.sumStages.toFixed(3) + '** |');
      console.log('');
      console.log('submit→done 墙钟中位数: ' + r.wallMed.toFixed(2) + 'ms');
      console.log('dispatch 占比 ≈ ' + r.dispatchShare.toFixed(1) + '%（dispatch 数 ' + r.dispatchCount + '）');
    } else {
      console.log('submit→done 墙钟中位数: ' + r.wallMed.toFixed(2) + 'ms（样本 ' +
        r.wallSamples.join(', ') + '）');
    }
    console.log('');
  }
  if (run.mode === 'resolution-scaling' && run.results.length >= 3) {
    const wLo = run.results.find((r) => r.res === '640x352');
    const w720 = run.results.find((r) => r.res === '1280x720');
    const wHi = run.results.find((r) => r.res === '1920x1088');
    if (wLo && w720 && wHi) {
      const tRatio = w720.wallMed / wLo.wallMed;      // 像素 ×4.1
      const hRatio = wHi.wallMed / w720.wallMed;      // 像素 ×2.3
      console.log('缩放法判读：720p/640p 耗时比 ' + tRatio.toFixed(2) + '（像素比 4.1×）；' +
        '1088p/720p 耗时比 ' + hRatio.toFixed(2) + '（像素比 2.3×）');
      if (tRatio < 2 && hRatio < 1.6) {
        console.log('结论: 耗时增长远小于像素增长 —— dispatch/提交开销主导，继续压 launch 的 ROI 高。');
      } else {
        console.log('结论: 耗时随像素明显增长 —— ALU/带宽主导，融合/量化类优化 ROI 更高。');
      }
    }
  } else if (run.results[0] && run.results[0].dispatchShare !== undefined) {
    const d = run.results[0].dispatchShare;
    if (d > 50) {
      console.log('结论: dispatch/提交开销主导 —— 继续压 launch 的 ROI 高（半速已摊销 2×，');
      console.log('      其余只能减 dispatch 数或降分辨率/降通道）。');
    } else {
      console.log('结论: ALU/带宽主导 —— 融合/量化类优化 ROI 高于继续压 launch。');
    }
  }
  if (args.outFile) {
    fs.writeFileSync(args.outFile, JSON.stringify(run, null, 2), 'utf8');
    console.log('原始数据已写入 ' + args.outFile);
  }
}

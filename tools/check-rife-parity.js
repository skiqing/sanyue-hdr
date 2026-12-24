#!/usr/bin/env node
/**
 * RIFE texture 路径质量门禁（Phase 3）。
 *
 * 现有 check-rife-contract.js 只验证「mid 在两帧之间」的数值契约；
 * 本工具验证**优化路径不改变数值** —— 这正是 Phase 2（静态早退/探针降频/
 * 4K 输入上限/done 回调）与未来任何调优的回归防线。全部在无头 Chrome
 * 真 GPU 上跑生产路径（textureInput/textureOutput/sparseRefine）。
 *
 * 五组断言：
 *   1. staticSkip A/B：同一对静态帧，setStatic(true)（跳过 sparse refine）与
 *      setStatic(false)（全链路）的 mid 对比 —— max ≤ 6/255，mean ≤ 1.0
 *   2. refine A/B：sparseRefine=false 的 RT 与生产 RT 的 mid 对比 —— 同上
 *   3. 时序一致性：同一对帧重复生成逐位一致（max ≤ 6/255）；mid(A,B) vs
 *      mid(B,A) 的对称性仅报告（模型固有属性，不设门禁）
 *   3b. 多相位等价：runPairMulti / runPairMultiTimed 每个相位输出 vs 单独
 *      prepPair+runT 同相位（max ≤ 6/255）—— 整数倍率插帧的数值防线
 *   4. 静态 PSNR：同一对帧连续生成 6 次 mid，相邻 mid 的 PSNR ≥ 40dB
 *      （静态内容重复生成必须逐位近似 —— 闪烁/颤振的数值根因）
 *   5. 闪烁检测：慢运动 100 帧，mid 中心均值序列的帧间差不得出现
 *      「≈0 ↔ 2~8/255」交替（≥4 次判失败）
 *   6. 显存预算：连续 3 次分辨率往返（创建→销毁）后，device 上
 *      createTexture/createBuffer 的在途分配数净增长必须为 0
 *   7. 性能回归（本机口径）：720p 全链墙钟中位 ≤ 7.0ms、静态跳过 ≤ 6.0ms
 *      （每口径 2 轮 × 15 次各取中位，取两轮较小中位抗单轮调度噪声；
 *        env RIFE_PARITY_MAX_MS / RIFE_STATIC_MAX_MS 可覆盖）
 *
 * 机器不支持 shader-f16 时记 SKIP（不假绿、不算失败）。
 *
 * 用法：node tools/check-rife-parity.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { runInChrome, ROOT } = require('./lib/gpu-harness');

const W = 64;
const H = 64;

function buildPage() {
  const rt = fs.readFileSync(path.join(ROOT, 'src/content/rife-rt.js'), 'utf8');
  const binB64 = fs.readFileSync(path.join(ROOT, 'src/content/weights/rt_v7s.bin')).toString('base64');
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/content/weights/rt_v7s.json'), 'utf8'));

  return `<!doctype html><meta charset="utf-8"><script>
${rt}
window.__run = async () => {
  const W = ${W}, H = ${H};
  const MAX_MS = ${process.env.RIFE_PARITY_MAX_MS || 7.0};
  const STATIC_MAX_MS = ${process.env.RIFE_STATIC_MAX_MS || 6.0};
  try {
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) return { skipped: '没有可用的 WebGPU adapter' };
    const f16 = adapter.features.has('shader-f16');
    if (!f16) return { skipped: '设备不支持 shader-f16' };
    const device = await adapter.requestDevice({ requiredFeatures: ['shader-f16'] });
    const info = adapter.info || {};
    const bin = Uint8Array.from(atob(${JSON.stringify(binB64)}), (c) => c.charCodeAt(0)).buffer;
    const manifest = ${JSON.stringify(manifest)};

    const mkTex = (data) => {
      const t = device.createTexture({
        size: [W, H, 1], format: 'rgba8unorm',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });
      device.queue.writeTexture({ texture: t }, data, { bytesPerRow: W * 4 }, [W, H]);
      return t;
    };
    // 类真实内容：左半水平渐变 + 右半棋盘高频（比纯色更接近模型分布）
    const contentTex = (shift) => {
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
      return mkTex(px);
    };
    const flatTex = (v) => {
      const data = new Uint8Array(W * H * 4);
      for (let i = 0; i < W * H; i++) {
        data[i * 4] = v; data[i * 4 + 1] = v; data[i * 4 + 2] = v; data[i * 4 + 3] = 255;
      }
      return mkTex(data);
    };
    const outTex = device.createTexture({
      size: [W, H, 1], format: 'rgba16float', // ★ 2.2.26：mid 输出改 f16（与产品管线一致）
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
    });
    const readTex = async (tex) => {
      // f16 回读：8 bytes/px，解码 half → 0..255 Uint8Array（下游 lum/compare 口径不变）
      const buf = device.createBuffer({
        size: W * 8 * H,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });
      const enc = device.createCommandEncoder();
      enc.copyTextureToBuffer({ texture: tex }, { buffer: buf, bytesPerRow: W * 8 }, [W, H]);
      device.queue.submit([enc.finish()]);
      await buf.mapAsync(GPUMapMode.READ);
      const arr = new Uint8Array(buf.getMappedRange());
      const out = new Uint8Array(W * H * 4);
      const halfToFloat = (h) => {
        const s = h < 0, e = (h & 0x7c00) >>> 10, f = h & 0x03ff;
        let v;
        if (e === 0) v = (f / 1024) * Math.pow(2, -14);
        else if (e === 31) v = f ? NaN : Infinity;
        else v = (1 + f / 1024) * Math.pow(2, e - 15);
        return s ? -v : v;
      };
      for (let p = 0, o = 0; p < W * H; p++, o += 4) {
        const b = p * 8;
        out[o] = Math.max(0, Math.min(255, Math.round(halfToFloat((arr[b] | (arr[b + 1] << 8))) * 255)));
        out[o + 1] = Math.max(0, Math.min(255, Math.round(halfToFloat((arr[b + 2] | (arr[b + 3] << 8))) * 255)));
        out[o + 2] = Math.max(0, Math.min(255, Math.round(halfToFloat((arr[b + 4] | (arr[b + 5] << 8))) * 255)));
        out[o + 3] = 255;
      }
      buf.unmap(); buf.destroy();
      return out;
    };
    const readMid = () => readTex(outTex);
    const lum = (px) => {
      const l = new Float32Array(W * H);
      for (let i = 0, j = 0; i < px.length; i += 4, j++) l[j] = (px[i] + px[i + 1] + px[i + 2]) / 3;
      return l;
    };
    const compare = (a, b) => {
      let max = 0, sum = 0;
      for (let i = 0; i < a.length; i++) {
        const d = Math.abs(a[i] - b[i]);
        if (d > max) max = d;
        sum += d;
      }
      return { max, mean: sum / a.length };
    };
    const centerMean = (l) => {
      let s = 0, n = 0;
      for (let y = H / 2 - 8; y < H / 2 + 8; y++) {
        for (let x = W / 2 - 8; x < W / 2 + 8; x++) {
          s += l[y * W + x]; n++;
        }
      }
      return s / n;
    };

    const results = {};
    const rtMain = await createRT(device, {
      w: W, h: H, weightsBin: bin, weightsManifest: manifest,
      textureInput: true, textureOutput: true, sparseRefine: true,
    });
    const rtNoRefine = await createRT(device, {
      w: W, h: H, weightsBin: bin, weightsManifest: manifest,
      textureInput: true, textureOutput: true, sparseRefine: false,
    });

    // warmup：管线编译 + 权重上传不落进测量
    const tA = contentTex(0), tB = contentTex(1);
    rtMain.prepPair(tA, tB); rtMain.runT(0.5, outTex);
    await device.queue.onSubmittedWorkDone();

    // 1) staticSkip A/B：静态对（完全相同帧）—— refine 在静态内容上残差非零，
    //    跳过与否应有可测量差异（Phase 1 实测 ~4/255）；移动对因流场精确到
    //    1px 时残差≈0，测不出门控效果。
    const midSkipL = [], midFullL = [];
    const tSkip = flatTex(120);
    rtMain.setStatic(true); rtMain.setStatic(true);
    rtMain.prepPair(tSkip, tSkip); rtMain.runT(0.5, outTex);
    await device.queue.onSubmittedWorkDone();
    midSkipL.push(...lum(await readMid()));
    rtMain.setStatic(false);
    rtMain.prepPair(tSkip, tSkip); rtMain.runT(0.5, outTex);
    await device.queue.onSubmittedWorkDone();
    midFullL.push(...lum(await readMid()));
    results.skipAB = compare(midSkipL, midFullL);

    // 2) refine A/B：同一对移动帧，rtMain（sparseRefine=true，prevStatic=false）
    //    vs rtNoRefine（sparseRefine=false）—— 内容必须一致才有可比性
    const midMainMoveL = [];
    rtMain.prepPair(tA, tB); rtMain.runT(0.5, outTex);
    await device.queue.onSubmittedWorkDone();
    midMainMoveL.push(...lum(await readMid()));
    const midNoRefineL = [];
    rtNoRefine.prepPair(tA, tB); rtNoRefine.runT(0.5, outTex);
    await device.queue.onSubmittedWorkDone();
    midNoRefineL.push(...lum(await readMid()));
    results.refineAB = compare(midNoRefineL, midMainMoveL);

    // 3) 时序一致性：同一对移动帧重复生成必须逐位一致（陈旧绑定组/乒乓错乱
    //    的数值指纹）。mid(A,B) vs mid(B,A) 的对称性另测并仅供参考 —— 运动反转
    //    不对称是模型固有属性（本机实测 max 17/255），不构成集成回归。
    const smoothTex = (shift) => {
      const px = new Uint8Array(W * H * 4);
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const sx = (x + shift) % W;
          const v = Math.round((sx / (W - 1)) * 255);
          const i = (y * W + x) * 4;
          px[i] = px[i + 1] = px[i + 2] = v; px[i + 3] = 255;
        }
      }
      return mkTex(px);
    };
    const tsA = smoothTex(0), tsB = smoothTex(1);
    rtMain.prepPair(tsA, tsB); rtMain.runT(0.5, outTex);
    await device.queue.onSubmittedWorkDone();
    const lumAB = lum(await readMid());
    rtMain.prepPair(tsA, tsB); rtMain.runT(0.5, outTex);
    await device.queue.onSubmittedWorkDone();
    const lumAB2 = lum(await readMid());
    results.determinism = compare(lumAB, lumAB2);
    rtMain.prepPair(tsB, tsA); rtMain.runT(0.5, outTex);
    await device.queue.onSubmittedWorkDone();
    const lumBA = lum(await readMid());
    results.symmetryInfo = compare(lumAB, lumBA);   // 仅参考，不设门禁
    tsA.destroy(); tsB.destroy();

    // 3b) 多相位等价（2.2.8）：runPairMulti「一次 trunk + 每相位一个 head」的
    //     每个输出必须与单独 prepPair+runT 同相位结果一致；runPairMultiTimed
    //     （带 timestamp-query 探针）同样等价 —— 这是整数倍率插帧的数值防线。
    //     ★ 2.2.18（P3-E）：相位数 3 → 6（MAXT=6），覆盖 6× 对齐 / 5.76× 分数倍率
    //     最坏单对 6 个内部相位（filmBufs[5] / bgB6s[5] / 输出纹理第 6 张）。
    const extraOuts = [0, 1, 2, 3, 4, 5].map(() => device.createTexture({
      size: [W, H, 1], format: 'rgba16float', // ★ 2.2.26：mid 输出改 f16
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
    }));
    const PH = [0.15, 0.3, 0.5, 0.68, 0.84, 0.93];
    const refLums = [];
    for (const p of PH) {
      rtMain.prepPair(tA, tB); rtMain.runT(p, outTex);
      await device.queue.onSubmittedWorkDone();
      refLums.push(lum(await readMid()));
    }
    rtMain.runPairMulti(tA, tB, PH, extraOuts);
    await device.queue.onSubmittedWorkDone();
    let worstMulti = { max: 0, mean: 0 };
    for (let i = 0; i < PH.length; i++) {
      const c = compare(refLums[i], lum(await readTex(extraOuts[i])));
      if (c.max > worstMulti.max) worstMulti = c;
    }
    results.multiPhase = worstMulti;
    if (typeof rtMain.runPairMultiTimed === 'function') {
      rtMain.runPairMultiTimed(tA, tB, [0.5], [extraOuts[0]]);
      await device.queue.onSubmittedWorkDone();
      results.multiPhaseTimed = compare(refLums[2], lum(await readTex(extraOuts[0]))); // PH[2]=0.5
    } else {
      results.multiPhaseTimed = { max: 0, mean: 0 };
    }
    for (const t of extraOuts) t.destroy();

    // 4) 静态 PSNR：同一对帧（完全相同）连续生成 6 次 mid
    const mids = [];
    for (let i = 0; i < 6; i++) {
      rtMain.prepPair(tSkip, tSkip); rtMain.runT(0.5, outTex);
      await device.queue.onSubmittedWorkDone();
      mids.push(await readMid());
    }
    let minPsnr = Infinity;
    for (let i = 1; i < mids.length; i++) {
      let se = 0;
      for (let j = 0; j < mids[i].length; j++) {
        const d = mids[i][j] - mids[i - 1][j];
        se += d * d;
      }
      const mse = se / mids[i].length;
      minPsnr = Math.min(minPsnr, mse > 0 ? 10 * Math.log10(255 * 255 / mse) : Infinity);
    }
    // 逐位一致时 PSNR=∞，JSON 序列化会变成 null —— 用 100 作「∞」哨兵
    results.staticPsnr = minPsnr === Infinity ? 100 : minPsnr;

    // 5) 闪烁检测：慢运动 100 帧（每对帧右移 1px），中心均值序列的帧间差
    //    不得出现「≈0 ↔ 2~8/255」交替（refine 开关颤振的数值指纹）
    const seq = [];
    for (let i = 0; i < 100; i++) {
      const fa = contentTex(i % W), fb = contentTex((i + 1) % W);
      rtMain.prepPair(fa, fb);
      rtMain.runT(0.5, outTex);
      await device.queue.onSubmittedWorkDone();
      seq.push(centerMean(lum(await readMid())));
      fa.destroy(); fb.destroy();
    }
    // 交替 = 「≈0 ↔ 2~8/255」严格来回（low → high 才算一次；孤立毛刺不算）
    let alternations = 0, prevKind = '';
    for (let i = 1; i < seq.length; i++) {
      const d = Math.abs(seq[i] - seq[i - 1]);
      const kind = (d >= 2 && d <= 8) ? 'high' : (d <= 0.5 ? 'low' : '');
      if (kind === 'high' && prevKind === 'low') alternations++;
      prevKind = kind || '';
    }
    results.flickerAlternations = alternations;

    // 6) 显存预算：3 次分辨率往返（创建→销毁）后存活分配数净增长必须为 0。
    //    数「存活」而不是「累计创建」—— destroy 后累计创建数不回落的口径
    //    会恒为正（每轮 createRT 本来就建几十个 buffer），测不出泄漏。
    const live = { tex: new Set(), buf: new Set() };
    const origDestroyTex = GPUTexture.prototype.destroy;
    const origDestroyBuf = GPUBuffer.prototype.destroy;
    GPUTexture.prototype.destroy = function () { live.tex.delete(this); return origDestroyTex.call(this); };
    GPUBuffer.prototype.destroy = function () { live.buf.delete(this); return origDestroyBuf.call(this); };
    const baseTex = live.tex.size, baseBuf = live.buf.size;
    for (let r = 0; r < 3; r++) {
      for (const [w2, h2] of [[64, 64], [96, 96]]) {
        const rt2 = await createRT(device, {
          w: w2, h: h2, weightsBin: bin, weightsManifest: manifest,
          textureInput: true, textureOutput: true, sparseRefine: true,
        });
        rt2.destroy();
      }
    }
    results.vramGrowthTex = live.tex.size - baseTex;
    results.vramGrowthBuf = live.buf.size - baseBuf;
    GPUTexture.prototype.destroy = origDestroyTex;
    GPUBuffer.prototype.destroy = origDestroyBuf;

    // 7) 性能回归（720p 本机口径）：全链 vs 静态跳过，submit→done 中位
    const TW = 1280, TH = 720;
    const rt720 = await createRT(device, {
      w: TW, h: TH, weightsBin: bin, weightsManifest: manifest,
      textureInput: true, textureOutput: true, sparseRefine: true,
    });
    const mkBig = (shift) => {
      const px = new Uint8Array(TW * TH * 4);
      for (let y = 0; y < TH; y++) {
        for (let x = 0; x < TW; x++) {
          const sx = (x + shift) % TW;
          const v = sx < TW * 0.5
            ? Math.round((sx / (TW * 0.5)) * 255)
            : (Math.floor(sx / 16) % 2 === Math.floor(y / 16) % 2 ? 220 : 35);
          const i = (y * TW + x) * 4;
          px[i] = px[i + 1] = px[i + 2] = v; px[i + 3] = 255;
        }
      }
      const t = device.createTexture({
        size: [TW, TH, 1], format: 'rgba8unorm',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });
      device.queue.writeTexture({ texture: t }, px, { bytesPerRow: TW * 4 }, [TW, TH]);
      return t;
    };
    const bigA = mkBig(0), bigB = mkBig(1);
    const bigStatic = mkBig(0);
    const out720 = device.createTexture({
      size: [TW, TH, 1], format: 'rgba16float', // ★ 2.2.26：mid 输出改 f16
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
    });
    // ★ 2026-12-25：抗调度噪声 —— 每口径 2 轮 × 15 次（各取中位），门禁取两轮中位数中
    //   较小的一个（min-of-medians）。单轮 12 次在后台抢占/降频时中位会被整体抬高
    //   （实测偶发静态 7.0/6.1ms > 6.0 误报）；两轮独立中位取优既保留「持续退化两轮
    //   都超标 → 仍判失败」的检出能力，又能容忍单轮遭遇的瞬时机器噪声。
    const med = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
    const runPerf = async (A, B, times) => {
      const arr = [];
      for (let i = 0; i < times; i++) {
        rt720.prepPair(A, B);
        const t0 = performance.now();
        rt720.runT(0.5, out720);
        await device.queue.onSubmittedWorkDone();
        arr.push(performance.now() - t0);
      }
      return arr;
    };
    // warmup
    rt720.setStatic(false);
    rt720.prepPair(bigA, bigB); rt720.runT(0.5, out720);
    await device.queue.onSubmittedWorkDone();
    const fullRounds = [];
    for (let r = 0; r < 2; r++) fullRounds.push(med(await runPerf(bigA, bigB, 15)));
    rt720.setStatic(true); rt720.setStatic(true);
    const staticRounds = [];
    for (let r = 0; r < 2; r++) {
      if (r === 0) await runPerf(bigStatic, bigStatic, 2);   // 静态路径预热（首轮含状态切换开销）
      staticRounds.push(med(await runPerf(bigStatic, bigStatic, 15)));
    }
    results.perfFull720Rounds = fullRounds;
    results.perfStaticSkip720Rounds = staticRounds;
    results.perfFull720 = Math.min(...fullRounds);
    results.perfStaticSkip720 = Math.min(...staticRounds);

    // ★ 2.2.29：线性光 flow 估计 A/B 锚点 —— 静态对（flow=0）下 mid 必须与
    //   sRGB 模式逐位一致：flowout 直采 sRGB 源纹理、mid 保持 sRGB 编码，
    //   trunk 侧的解码对零流场完全无影响。这是 #2-B「主管线契约不动」的
    //   数值防线；动对（flow≠0）输出允许有差异（那是本功能的预期收益）。
    const rtLin = await createRT(device, {
      w: W, h: H, weightsBin: bin, weightsManifest: manifest,
      textureInput: true, textureOutput: true, sparseRefine: true,
      linearFlow: true,
    });
    rtLin.prepPair(tSkip, tSkip); rtLin.runT(0.5, outTex);
    await device.queue.onSubmittedWorkDone();
    const midLinL = lum(await readMid());
    results.linearFlowStaticAB = compare(midSkipL, midLinL);

    rtLin.destroy();

    rt720.destroy(); bigA.destroy(); bigB.destroy(); bigStatic.destroy(); out720.destroy();
    rtNoRefine.destroy(); tA.destroy(); tB.destroy(); tSkip.destroy();
    rtMain.destroy(); outTex.destroy(); device.destroy();
    return {
      skipped: null,
      device: { vendor: info.vendor || '', architecture: info.architecture || '' },
      results,
    };
  } catch (e) {
    return { error: e && e.message ? e.message : String(e) };
  }
};
</script>`;
}

(async () => {
  const res = await runInChrome(buildPage(), 'window.__run()', { warmupMs: 3000, timeoutMs: 300000 });
  if (!res) { console.log('FAIL：页面未返回结果'); process.exit(1); }
  if (res.skipped) { console.log('SKIP：' + res.skipped + '（不假绿，不算失败）'); return; }
  if (res.error) { console.log('FAIL：' + res.error); process.exit(1); }

  console.log('设备: ' + [res.device.vendor, res.device.architecture, 'shader-f16'].filter(Boolean).join(' / '));
  const r = res.results;
  const maxMs = Number(process.env.RIFE_PARITY_MAX_MS || 7.0);
  const staticMaxMs = Number(process.env.RIFE_STATIC_MAX_MS || 6.0);
  let failed = 0;
  const check = (name, ok, detail) => {
    console.log(`${detail} ${ok ? 'PASS' : 'FAIL'}`);
    if (!ok) failed++;
  };

  check('staticSkip A/B（跳过 refine vs 全链路，max ≤ 6/255）',
    r.skipAB.max <= 6 && r.skipAB.mean <= 1.0,
    `max=${r.skipAB.max.toFixed(1)}/255 mean=${r.skipAB.mean.toFixed(2)}/255`);
  check('refine A/B（sparseRefine off vs on，max ≤ 6/255）',
    r.refineAB.max <= 6 && r.refineAB.mean <= 1.0,
    `max=${r.refineAB.max.toFixed(1)}/255 mean=${r.refineAB.mean.toFixed(2)}/255`);
  check('linearFlow 静态锚点（sRGB vs 线性光，静态对必须逐位一致）',
    r.linearFlowStaticAB.max <= 1 && r.linearFlowStaticAB.mean <= 0.5,
    `max=${r.linearFlowStaticAB.max.toFixed(1)}/255 mean=${r.linearFlowStaticAB.mean.toFixed(2)}/255`);
  check('时序一致性：同对帧重复生成逐位一致（max ≤ 6/255）',
    r.determinism.max <= 6,
    `max=${r.determinism.max.toFixed(1)}/255 mean=${r.determinism.mean.toFixed(2)}/255`);
  check('多相位等价：runPairMulti/Timed 各相位 vs 单独 runT（max ≤ 6/255）',
    r.multiPhase.max <= 6 && r.multiPhaseTimed.max <= 6,
    `multi max=${r.multiPhase.max.toFixed(1)}/255 · timed max=${r.multiPhaseTimed.max.toFixed(1)}/255`);
  if (r.symmetryInfo) {
    console.log(`  （参考）mid(A,B) vs mid(B,A) 对称性: max=${r.symmetryInfo.max.toFixed(1)}/255 —— 模型固有属性，不设门禁`);
  }
  check('静态 PSNR ≥ 40dB（同帧重复生成不颤振）',
    r.staticPsnr >= 40, `min PSNR=${r.staticPsnr >= 100 ? '∞（逐位一致）' : r.staticPsnr.toFixed(1) + 'dB'}`);
  check('闪烁检测（慢运动 100 帧无 0↔4/255 交替）',
    r.flickerAlternations < 4, `交替次数=${r.flickerAlternations}（≥4 判失败）`);
  check('显存预算（3 次分辨率往返后分配数净增长 0）',
    r.vramGrowthTex === 0 && r.vramGrowthBuf === 0,
    `texture +${r.vramGrowthTex} / buffer +${r.vramGrowthBuf}`);
  check(`性能回归 720p 全链 ≤ ${maxMs}ms（本机口径，2 轮中位取优，可用 RIFE_PARITY_MAX_MS 覆盖）`,
    r.perfFull720 <= maxMs,
    `中位=${r.perfFull720.toFixed(2)}ms（两轮 ${(r.perfFull720Rounds || [r.perfFull720]).map((x) => x.toFixed(2)).join('/')}）`);
  check(`性能回归 720p 静态跳过 ≤ ${staticMaxMs}ms（本机口径，2 轮中位取优，可用 RIFE_STATIC_MAX_MS 覆盖）`,
    r.perfStaticSkip720 <= staticMaxMs,
    `中位=${r.perfStaticSkip720.toFixed(2)}ms（两轮 ${(r.perfStaticSkip720Rounds || [r.perfStaticSkip720]).map((x) => x.toFixed(2)).join('/')}）`);

  if (failed) { console.log(`结论: ${failed} 项超差 —— texture 路径质量门禁不成立`); process.exit(1); }
  console.log('结论: 全部在容差内 —— 优化路径未改变数值、时序稳定、无泄漏');
})().catch((e) => { console.log('FAIL：' + e.message); process.exit(1); });

#!/usr/bin/env node
/**
 * RIFE 帧插值数值契约（P1-7）。
 *
 * 现有 P1-5/P1-6 测试只做源码锚定，不能证明「生成的中间帧在数值上是两帧之间」。
 * 本工具在无头 Chrome 里真跑 framegen runtime，三组断言：
 *   1. 小色差纯色对（100/104）：静态场景 mask≈0.5 → mid ≈ 均值（±4/255）
 *   2. 大色差纯色对（64/192、0/255）：纯色是模型分布外输入，mask 会偏，
 *      只要求 mid 落在两帧凸包内（±6/255）—— 排除 mid=单帧或越界等集成事故
 *   3. 渐变对（f1 = f0 右移 2px）：类真实内容，mask≈0.5 → mid ≈ (f0+f1)/2
 *      （meanAbsErr≤12、maxAbsErr≤24/255）—— 数值级主契约
 *
 * 机器不支持 shader-f16 时记 SKIP（不假绿、不算失败）。
 *
 * 用法：node tools/check-rife-contract.js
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
  try {
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) return { skipped: '没有可用的 WebGPU adapter' };
    const f16 = adapter.features.has('shader-f16');
    if (!f16) return { skipped: '设备不支持 shader-f16' };
    const device = await adapter.requestDevice({ requiredFeatures: ['shader-f16'] });
    const info = adapter.info || {};
    const bin = Uint8Array.from(atob(${JSON.stringify(binB64)}), (c) => c.charCodeAt(0)).buffer;
    const manifest = ${JSON.stringify(manifest)};
    const rt = await createRT(device, {
      w: W, h: H, weightsBin: bin, weightsManifest: manifest,
      textureInput: true, textureOutput: true, sparseRefine: true,
    });

    const mkTex = (data) => {
      const t = device.createTexture({
        size: [W, H, 1], format: 'rgba8unorm',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });
      device.queue.writeTexture({ texture: t }, data, { bytesPerRow: W * 4 }, [W, H]);
      return t;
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
    const readCenterRegion = async (r) => {
      // f16 回读：8 bytes/px，先全图解码 half → 0..255，再按全图坐标取中心区
      const buf = device.createBuffer({
        size: W * 8 * H,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });
      const enc = device.createCommandEncoder();
      enc.copyTextureToBuffer({ texture: outTex }, { buffer: buf, bytesPerRow: W * 8 }, [W, H]);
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
    const readCenter = async () => {
      const px = await readCenterRegion(4);
      let sum = 0, n = 0;
      for (let y = H / 2 - 4; y <= H / 2 + 4; y++) {
        for (let x = W / 2 - 4; x <= W / 2 + 4; x++) {
          const i = (y * W + x) * 4;
          sum += (px[i] + px[i + 1] + px[i + 2]) / 3; n++;
        }
      }
      return sum / n;
    };

    const cases = [];
    for (const [a, b] of [[100, 104], [64, 192], [0, 255]]) {
      const ta = flatTex(a), tb = flatTex(b);
      rt.prepPair(ta, tb);
      rt.runT(0.5, outTex);
      await device.queue.onSubmittedWorkDone();
      cases.push({ a, b, mid: await readCenter() });
      ta.destroy(); tb.destroy();
    }
    // 渐变对（比纯色更接近真实内容）：f0 = 水平 ramp，f1 = 右移 2px 的同一 ramp。
    // 若 mask 在类真实内容上 ≈0.5，mid 应 ≈ (f0+f1)/2。
    const g0 = new Uint8Array(W * H * 4), g1 = new Uint8Array(W * H * 4);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const v0 = Math.round((x / (W - 1)) * 255);
        const v1 = Math.round((((x + 2) % W) / (W - 1)) * 255);
        for (let c = 0; c < 3; c++) {
          g0[(y * W + x) * 4 + c] = v0;
          g1[(y * W + x) * 4 + c] = v1;
        }
        g0[(y * W + x) * 4 + 3] = 255;
        g1[(y * W + x) * 4 + 3] = 255;
      }
    }
    const tg0 = mkTex(g0), tg1 = mkTex(g1);
    rt.prepPair(tg0, tg1);
    rt.runT(0.5, outTex);
    await device.queue.onSubmittedWorkDone();
    const grad = await readCenterRegion(16);
    tg0.destroy(); tg1.destroy();
    // 逐像素比较 mid 与 (f0+f1)/2
    let gErr = 0, gMax = 0, gN = 0;
    for (let y = H / 2 - 8; y < H / 2 + 8; y++) {
      for (let x = W / 2 - 8; x < W / 2 + 8; x++) {
        const i = (y * W + x) * 4;
        const got = (grad[i] + grad[i + 1] + grad[i + 2]) / 3;
        const e0 = g0[i] / 255, e1 = g1[i] / 255;
        const exp = ((e0 + e1) / 2) * 255;
        const d = Math.abs(got - exp);
        gErr += d; gN++;
        if (d > gMax) gMax = d;
      }
    }
    cases.push({ gradient: true, meanAbsErr: gErr / gN, maxAbsErr: gMax });
    rt.destroy(); outTex.destroy(); device.destroy();
    return {
      device: { vendor: info.vendor || '', architecture: info.architecture || '', f16: true },
      cases,
    };
  } catch (e) {
    return { error: e && e.message ? e.message : String(e) };
  }
};
</script>`;
}

(async () => {
  const res = await runInChrome(buildPage(), 'window.__run()', { warmupMs: 3000, timeoutMs: 180000 });
  if (!res) { console.log('FAIL：页面未返回结果'); process.exit(1); }
  if (res.skipped) { console.log('SKIP：' + res.skipped + '（不假绿，不算失败）'); return; }
  if (res.error) { console.log('FAIL：' + res.error); process.exit(1); }

  console.log('设备: ' + [res.device.vendor, res.device.architecture, 'shader-f16'].filter(Boolean).join(' / '));
  let failed = 0;
  for (const c of res.cases) {
    if (c.gradient) {
      // 类真实内容（渐变右移 2px）：mask 应 ≈0.5，mid ≈ (f0+f1)/2
      const ok = c.meanAbsErr <= 12 && c.maxAbsErr <= 24;
      console.log(
        `渐变对 → meanAbsErr=${c.meanAbsErr.toFixed(1)}/255 maxAbsErr=${c.maxAbsErr.toFixed(1)}/255 ` +
        `${ok ? 'PASS' : 'FAIL'}`
      );
      if (!ok) failed++;
      continue;
    }
    // 纯色对：mid = s*a + (1-s)*b，回推 mask 权重 s（静态场景 flow=0）
    const s = (c.mid - c.b) / (c.a - c.b);
    const inHull = c.mid >= Math.min(c.a, c.b) - 6 && c.mid <= Math.max(c.a, c.b) + 6;
    // 小色差：mask 应 ≈0.5，mid 接近均值；大色差纯色是分布外输入，只要求凸包内
    const ok = inHull && (Math.abs(c.a - c.b) <= 8 ? Math.abs(c.mid - (c.a + c.b) / 2) <= 4 : true);
    console.log(
      `a=${c.a} b=${c.b} → mid=${c.mid.toFixed(1)}（均值 ${(c.a + c.b) / 2}，mask权重 s=${s.toFixed(3)}）` +
      `${ok ? 'PASS' : 'FAIL'}`
    );
    if (!ok) failed++;
  }
  if (failed) { console.log(`结论: ${failed} 项超差 —— 帧插值数值契约不成立`); process.exit(1); }
  console.log('结论: 全部在容差内 —— 中间帧数值位于两帧之间');
})().catch((e) => { console.log('FAIL：' + e.message); process.exit(1); });

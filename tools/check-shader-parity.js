#!/usr/bin/env node
/**
 * P1-1 验证：用真实 WebGPU 渲染，对比 video/copy 与 image 着色器的输出。
 *
 * 两者在同一个测试页里使用：
 *   - 同一张 1x1 输入纹理（多个颜色）
 *   - 同一份 uniform（8bit 画布、单层 legacy 曲线、双层关闭）
 *   - 同一目标格式 rgba16float
 * 读回像素后逐半精度值比对，最大差应当为 0（或至多 1 个 half ULP）。
 *
 * 用法：node tools/check-shader-parity.js
 * 退出码：0 = 一致，1 = 不一致 / 环境不支持
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { GPU_PAGE_HELPERS } = require('./lib/gpu-page');
const { runInChrome } = require('./lib/gpu-harness');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'src', 'content', 'shaders.js');
const PORT = 9417;

function extractShaders() {
  const src = fs.readFileSync(SRC, 'utf8');
  const start = src.indexOf('const UNIFORM_FIELDS = [');
  const imgIdx = src.indexOf('const imageShaderCode = `');
  const end = src.indexOf('\n`;', imgIdx) + 4;
  if (start < 0 || end < 4) throw new Error('未找到着色器定义');
  const ctx = { console };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(
    src.slice(start, end) +
    '\nthis.out = { copy: videoShaderCodeCopy, image: imageShaderCode };',
    ctx
  );
  return ctx.out;
}

function buildPage(shaders) {
  return `<!DOCTYPE html><html><body><pre id="out">pending</pre><script type="module">
const shaders = ${JSON.stringify(shaders)};
${GPU_PAGE_HELPERS}

window.__run = async function () {
  const log = [];
  try {
    if (!navigator.gpu) throw new Error('navigator.gpu 不存在');
    const device = await gpuBoot();

    const bgl = makeSdrLayout(device);
    const layout = device.createPipelineLayout({ bindGroupLayouts: [bgl] });

    const pipes = {
      copy: makeSdrPipeline(device, layout, shaders.copy, 'copy', 'rgba16float'),
      image: makeSdrPipeline(device, layout, shaders.image, 'image', 'rgba16float'),
    };

    const srcTex = device.createTexture({
      size: [1, 1, 1], format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    const lut = makeLut(device, new Uint16Array(256 * 6).fill(0x3c00)); // 全 1.0
    const sampler = makeSampler(device);
    const ub = device.createBuffer({ size: 48 * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const u = new Float32Array(48);
    u[0] = 1;   // exposure
    u[1] = 1;   // saturation
    u[2] = 1.4; // peak
    u[3] = 1;   // skipSaturation
    u[10] = 1;  // useBT2446a
    u[11] = 1;  // boost
    u[12] = 2.0; u[13] = Math.log(2.0);
    u[14] = 0.5; // midToneLift
    u[16] = 0;  // deband off
    u[17] = 0;  // useLUT off -> legacy 曲线
    u[20] = 1; u[21] = 1; u[22] = 1; u[23] = 1;
    u[28] = 0;  // sharpen off
    u[30] = 0;  // 8bit canvas
    u[31] = 0;  // hdrMode off
    u[36] = 1;  // outputGain
    u[39] = 1.2;
    u[40] = 0;  // dualLayer off
    u[43] = 1; u[44] = 12; u[45] = 1;
    device.queue.writeBuffer(ub, 0, u);

    const bg = device.createBindGroup({ layout: bgl, entries: [
      { binding: 0, resource: srcTex.createView() },
      { binding: 1, resource: sampler },
      { binding: 2, resource: { buffer: ub } },
      { binding: 3, resource: lut.createView() },
      { binding: 4, resource: sampler },
    ] });

    const outTex = device.createTexture({
      size: [1, 1, 1], format: 'rgba16float',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
    const readBuf = device.createBuffer({ size: 256, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });

    async function render(pipe, color) {
      device.queue.writeTexture({ texture: srcTex }, new Uint8Array([...color, 255]),
        { bytesPerRow: 256 }, { width: 1, height: 1 });
      const enc = device.createCommandEncoder();
      const pass = enc.beginRenderPass({ colorAttachments: [{
        view: outTex.createView(), loadOp: 'clear', storeOp: 'store',
        clearValue: { r: 0, g: 0, b: 0, a: 0 },
      }] });
      pass.setPipeline(pipe);
      pass.setBindGroup(0, bg);
      pass.draw(3);
      pass.end();
      enc.copyTextureToBuffer({ texture: outTex }, { buffer: readBuf, bytesPerRow: 256 },
        { width: 1, height: 1, depthOrArrayLayers: 1 });
      device.queue.submit([enc.finish()]);
      await readBuf.mapAsync(GPUMapMode.READ);
      const u16 = new Uint16Array(readBuf.getMappedRange().slice(0, 8));
      readBuf.unmap();
      return [half(u16[0]), half(u16[1]), half(u16[2]), half(u16[3])];
    }

    const colors = [[255, 255, 255], [204, 128, 51], [64, 64, 64], [0, 0, 0]];
    let maxDiff = 0;
    for (const c of colors) {
      const a = await render(pipes.copy, c);
      const b = await render(pipes.image, c);
      const d = Math.max(...a.map((v, i) => Math.abs(v - b[i])));
      maxDiff = Math.max(maxDiff, d);
      log.push('  输入 ' + c.join(',') +
        '  copy=[' + a.map(x => x.toFixed(4)).join(',') + ']' +
        '  image=[' + b.map(x => x.toFixed(4)).join(',') + ']' +
        '  最大差 ' + d.toExponential(2));
    }
    log.push('最大逐点差: ' + maxDiff.toExponential(3));
    log.push(maxDiff <= 1 / 255 ? '一致（PASS）' : '不一致（FAIL）');
    return log.join('\\n');
  } catch (e) {
    return '验证失败: ' + (e && e.stack ? e.stack : String(e));
  }
};
</script></body></html>`;
}

async function main() {
  const shaders = extractShaders();
  const text = await runInChrome(buildPage(shaders), 'window.__run()', {
    port: PORT,
    warmupMs: 2000,
    timeoutMs: 120000,
  });
  console.log(text);
  process.exitCode = /一致（PASS）/.test(text) ? 0 : 1;
}

main().catch((e) => { console.error('检查失败:', e.message); process.exitCode = 1; });

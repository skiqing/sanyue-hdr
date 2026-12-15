#!/usr/bin/env node
/**
 * P1-1 验证：用真实 WebGPU 渲染，对比 video/copy 与 image 着色器的输出。
 *
 * 两者在同一个测试页里使用：
 *   - 同一张 1x1 输入纹理（多个颜色）
 *   - 同一份 uniform（8bit 画布、LUT 单层映射、双层关闭）
 *   - 同一目标格式 rgba16float
 * 读回像素后逐半精度值比对，差异按 half ULP 口径判定（>1 ULP 即 FAIL）。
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

function extractShaders() {
  const src = fs.readFileSync(SRC, 'utf8');
  const start = src.indexOf('const UNIFORM_FIELDS = [');
  const imgIdx = src.indexOf('const imageShaderCode = `');
  const end = src.indexOf('\n`;', imgIdx) + 4;
  if (start < 0 || end < 4) throw new Error('未找到着色器定义');
  const ctx = { console };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'src', 'shared', 'tone-math.js'), 'utf8'), ctx);
  vm.runInContext(
    src.slice(start, end) +
    '\nthis.out = { copy: videoShaderCodeCopy, image: imageShaderCode, fields: UNIFORM_FIELDS,' +
    ' lut: Array.from(HdrToneMath.buildDualLut({ targetWhite: 1.4, targetMid: 0.5, saturation: 1.1 }, 256)) };',
    ctx
  );
  return ctx.out;
}

function buildPage(shaders) {
  return `<!DOCTYPE html><html><body><pre id="out">pending</pre><script type="module">
const SHADERS = ${JSON.stringify(shaders)};
const FIELDS = SHADERS.fields;
const LUT = new Uint16Array(SHADERS.lut);
const U = Object.fromEntries(FIELDS.map((n, i) => [n, i]));
${GPU_PAGE_HELPERS}

window.__run = async function () {
  const log = [];
  try {
    if (!navigator.gpu) throw new Error('navigator.gpu 不存在');
    const device = await gpuBoot();

    const bgl = makeSdrLayout(device);
    const layout = device.createPipelineLayout({ bindGroupLayouts: [bgl] });

    const pipes = {
      copy: makeSdrPipeline(device, layout, SHADERS.copy, 'copy', 'rgba16float'),
      image: makeSdrPipeline(device, layout, SHADERS.image, 'image', 'rgba16float'),
    };

    const srcTex = device.createTexture({
      size: [1, 1, 1], format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    const lut = makeLut(device, LUT);
    const sampler = makeSampler(device);
    // 按字段名写入，不写死下标：1.3.32 删掉四个 legacy 字段后，所有后续下标
    // 都位移了，写死下标会静默改到别的字段上（这个工具就这样错过一次）。
    const ub = device.createBuffer({ size: FIELDS.length * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const u = new Float32Array(FIELDS.length);
    u[U.exposureMultiplier] = 1;
    u[U.saturation] = 1;
    u[U.peakBrightness] = 1.4;
    u[U.skipSaturation] = 1;
    u[U.useBT2446a] = 1;
    u[U.useLUT] = 1;
    u[U.debandEnabled] = 0;
    u[U.sharpenEnabled] = 0;
    u[U.outputIsHDR] = 0;
    u[U.outputGain] = 1;
    u[U.highlightCeiling] = 1.2;
    u[U.dualLayerEnabled] = 0;
    u[U.canvasWidth] = 1; u[U.canvasHeight] = 1;
    u[U.texelWidth] = 1; u[U.texelHeight] = 1;
    u[U.sourceTexelWidth] = 1; u[U.sourceTexelHeight] = 1;
    u[U.uvScaleX] = 1; u[U.uvScaleY] = 1;
    u[U.refWhiteNits] = 220; u[U.displayPeakNits] = 1000;
    device.queue.writeBuffer(ub, 0, u);

    const bg = device.createBindGroup({ layout: bgl, entries: [
      { binding: 0, resource: srcTex.createView() },
      { binding: 1, resource: sampler },
      { binding: 2, resource: { buffer: ub } },
      { binding: 3, resource: lut.createView() },
      { binding: 4, resource: sampler },
      { binding: 5, resource: lut.createView() },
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
    let maxUlp = 0;
    for (const c of colors) {
      const a = await render(pipes.copy, c);
      const b = await render(pipes.image, c);
      // M-容差：逐通道换算成 half ULP 再比。旧的固定 1/255 是 8bit 码值口径，
      // 在 1.0 附近≈1 个 ULP 还说得过去，但在 0.1 附近能放过近百个 ULP 的
      // 差异，parity 就失去意义了。half 的 1 ULP = 2^(floor(log2|v|) - 10)。
      const ulp = Math.max(...a.map((v, i) => {
        const ref = Math.max(Math.abs(v), Math.abs(b[i]));
        const oneUlp = ref === 0 ? 2 ** -24 : 2 ** (Math.floor(Math.log2(ref)) - 10);
        return Math.abs(v - b[i]) / oneUlp;
      }));
      maxUlp = Math.max(maxUlp, ulp);
      log.push('  输入 ' + c.join(',') +
        '  copy=[' + a.map(x => x.toFixed(4)).join(',') + ']' +
        '  image=[' + b.map(x => x.toFixed(4)).join(',') + ']' +
        '  最大差 ' + ulp.toFixed(2) + ' ULP');
    }
    log.push('最大逐点差: ' + maxUlp.toFixed(2) + ' half ULP');
    log.push(maxUlp <= 1 ? '一致（PASS）' : '不一致（FAIL）');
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
    warmupMs: 2000,
    timeoutMs: 120000,
  });
  console.log(text);
  process.exitCode = /一致（PASS）/.test(text) ? 0 : 1;
}

main().catch((e) => { console.error('检查失败:', e.message); process.exitCode = 1; });

'use strict';
/**
 * 页面内 WebGPU 样板（以源码字符串注入 <script>，四个工具共用一份）。
 *
 * 抽出来的原因不是省行数，而是这份「SDR copy shader 的绑定契约」原来在
 * baseline / check-dual-output / probe-knobs / check-shader-parity 各写一遍：
 *   - 布局条目（0..4）
 *   - 管线入口与目标格式
 *   - 256×6 r16float 的 LUT 上传
 *   - 半精度解码
 * 任何一处改动（比如 1.3.32 删掉金字塔占位槽 5/6/7）都要四处同步，
 * 漏一处就会得到「工具通过、真机崩溃」的假绿。
 *
 * 约束：这段字符串里不能出现反引号与 `${`，它会被拼进各工具的模板字面量里。
 */
const GPU_PAGE_HELPERS = `
async function gpuBoot() {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('requestAdapter 返回 null');
  return adapter.requestDevice();
}

// SDR copy shader 的绑定契约：0 纹理 / 1 采样器 / 2 uniform / 3 LUT / 4 LUT 采样器 / 5 prevFrame。
function sdrLayoutEntries() {
  return [
    { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
    { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
    { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
    { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
    { binding: 4, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
    { binding: 5, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
  ];
}

function makeSdrLayout(device) {
  return device.createBindGroupLayout({ entries: sdrLayoutEntries() });
}

function makeSdrPipeline(device, layout, code, label, format) {
  const module = device.createShaderModule({ code: code, label: label });
  return device.createRenderPipeline({
    layout: layout,
    vertex: { module: module, entryPoint: 'vertexMain' },
    fragment: { module: module, entryPoint: 'fragmentMain', targets: [{ format: format }] },
    primitive: { topology: 'triangle-list' },
  });
}

function makeLut(device, lut) {
  const tex = device.createTexture({
    size: [256, 6, 1], format: 'r16float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  device.queue.writeTexture({ texture: tex }, lut,
    { bytesPerRow: 256 * 2, rowsPerImage: 6 }, { width: 256, height: 6 });
  return tex;
}

function makeSampler(device) {
  return device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
}

function half(h) {
  const s = (h & 0x8000) ? -1 : 1, e = (h >> 10) & 0x1f, m = h & 0x3ff;
  if (e === 0) return s * Math.pow(2, -14) * (m / 1024);
  if (e === 31) return m ? NaN : s * Infinity;
  return s * Math.pow(2, e - 15) * (1 + m / 1024);
}
`;

module.exports = { GPU_PAGE_HELPERS };

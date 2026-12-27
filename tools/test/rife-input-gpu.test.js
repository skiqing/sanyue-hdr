'use strict';
/**
 * 2.2.13（C2）：RIFE 输入拷贝去 2D canvas，改 GPU 重采样（external → rgba8unorm）。
 *
 * 旧路径主线程 drawImage(video) 光栅化 + canvas 快照上传到纹理；新路径用一次
 * 全屏三角渲染 pass：importExternalTexture（与主管线同源）线性采样到 RIFE 输入
 * 纹理，content 区铺满、16 对齐补齐行/列由 uv clamp 拉伸边缘；external 管线
 * 未就绪/失败时退到 copy 路径（staging 1:1 拷贝 + texture_2d 变体重采样）。
 *
 * 运行：node --test tools/test/*.test.js
 */
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const videoSrc = read('src/content/video.js');
const sharedSrc = read('src/content/shared-resources.js');
const shaderSrc = read('src/content/shaders.js');

// 与 WGSL fragmentMain 同式的映射：输出像素坐标 → 源纹理 UV
function mapOutPixel(px, py, content, srcScale, srcOffset) {
  const u = Math.max(0, Math.min(1, px / content[0]));
  const v = Math.max(0, Math.min(1, py / content[1]));
  return [u * srcScale[0] + srcOffset[0], v * srcScale[1] + srcOffset[1]];
}

test('2.2.13（C2）源码：重采样 shader 两变体，参数结构与 JS 写入顺序一致', () => {
  assert.ok(shaderSrc.includes('const rifeInputShaderBody = (texDecl, sampleExpr) => `'), '参数化 shader 生成器');
  assert.ok(shaderSrc.includes("@group(0) @binding(0) var rifeSourceTexture: ${texDecl};"), 'binding 0 = 源纹理');
  assert.ok(shaderSrc.includes('@group(0) @binding(1) var rifeSourceSampler: sampler;'), 'binding 1 = 采样器');
  assert.ok(shaderSrc.includes('@group(0) @binding(2) var<uniform> rifeParams: RifeInputParams;'), 'binding 2 = 参数');
  // struct 字段顺序必须与 _rifeInputWriteUbo 的 data[0..7] 写入一一对应
  const structAt = shaderSrc.indexOf('struct RifeInputParams {');
  const structBody = shaderSrc.slice(structAt, shaderSrc.indexOf('}', structAt));
  const fields = [...structBody.matchAll(/^\s*(\w+): f32,$/gm)].map((m) => m[1]);
  assert.deepEqual(fields, [
    'contentX', 'contentY', 'srcScaleX', 'srcScaleY', 'srcOffsetX', 'srcOffsetY',
    'aaStepX', 'aaStepY',
  ], '8 个 f32 字段顺序与 JS 写入顺序一致（2.2.44 加 box AA 步长）');
  const uboAt = videoSrc.indexOf('_rifeInputWriteUbo(ubo, cw, ch, sx, sy, ox, oy, ax = 0, ay = 0) {');
  const uboBody = videoSrc.slice(uboAt, uboAt + 900);
  assert.ok(uboBody.includes('data[0] = cw; data[1] = ch;'), 'data[0..1] = content');
  assert.ok(uboBody.includes('data[2] = sx; data[3] = sy;'), 'data[2..3] = srcScale');
  assert.ok(uboBody.includes('data[4] = ox; data[5] = oy;'), 'data[4..5] = srcOffset');
  assert.ok(uboBody.includes('data[6] = ax; data[7] = ay;'), 'data[6..7] = AA 步长');
  // 两个变体的采样函数不能混用：texture_external 只能用 BaseClampToEdge
  assert.ok(shaderSrc.includes("'texture_external',\n  'textureSampleBaseClampToEdge(rifeSourceTexture, rifeSourceSampler, srcUv)'"),
    'external 变体使用 textureSampleBaseClampToEdge');
  assert.ok(shaderSrc.includes("'texture_2d<f32>',\n  'textureSampleLevel(rifeSourceTexture, rifeSourceSampler, srcUv, 0.0)'"),
    'copy 变体使用显式 LOD 的 textureSampleLevel（AA 分支内无隐式导数约束）');
  assert.ok(!/textureSample\(rifeSourceTexture, rifeSourceSampler, srcUv\)/.test(
    shaderSrc.slice(shaderSrc.indexOf('const rifeInputShaderCode'), shaderSrc.indexOf('const rifeInputShaderCopy'))
  ), 'external 变体不得用普通 textureSample（WGSL 校验失败）');
});

test('2.2.13（C2）行为：uv clamp 拉伸补齐行/列、1:1 落在纹素中心、降采样/裁切映射正确', () => {
  // 1:1（1280×720 内容 = 目标纹理）：像素中心精确映射到纹素中心 → 线性采样逐位不混叠
  let [u, v] = mapOutPixel(0.5, 0.5, [1280, 720], [1, 1], [0, 0]);
  assert.ok(Math.abs(u - 0.5 / 1280) < 1e-12 && Math.abs(v - 0.5 / 720) < 1e-12, '首像素落在首个纹素中心');
  [u, v] = mapOutPixel(1279.5, 719.5, [1280, 720], [1, 1], [0, 0]);
  assert.ok(Math.abs(u - 1279.5 / 1280) < 1e-12 && Math.abs(v - 719.5 / 720) < 1e-12, '末像素落在末纹素中心');
  // 16 对齐补齐行/列（1080 → 1088）：超出 content 的像素被 clamp 到边缘 = 拉伸最后一行/列
  [u, v] = mapOutPixel(640, 1080.5, [1920, 1080], [1, 1], [0, 0]);
  assert.equal(v, 1, '补齐行采样底部边缘（等价旧实现最后一行拉伸）');
  [u, v] = mapOutPixel(1920.5, 540, [1920, 1080], [1, 1], [0, 0]);
  assert.equal(u, 1, '右侧补齐列采样右边缘');
  // 降采样 1920×1080 → 内容区 1280×720：输出像素中心按比例线性映射到源 UV
  //   （x+0.5）/cw，对应源像素坐标 (x+0.5)×1.5 —— 无半像素偏移
  [u, v] = mapOutPixel(639.5, 359.5, [1280, 720], [1, 1], [0, 0]);
  assert.ok(Math.abs(u - 639.5 / 1280) < 1e-12 && Math.abs(v - 359.5 / 720) < 1e-12, '降采样像素中心按比例映射');
  assert.ok(Math.abs(u * 1920 - 639.5 * 1.5) < 1e-9 && Math.abs(v * 1080 - 359.5 * 1.5) < 1e-9, '映射到源像素坐标无半像素偏移');
  [u, v] = mapOutPixel(1279.5, 719.5, [853, 480], [1, 1], [0, 0]);
  assert.ok(u <= 1 && v <= 1, '内容区末端不越界');
  // 补齐行裁切：external 纹理含 top/bottom pad → 源可见区映射 [top, 1-bottom]
  const topUV = 8 / 1088, bottomUV = 0.0;
  const sy = 1 - topUV - bottomUV, oy = topUV;
  [u, v] = mapOutPixel(0.5, 0.5, [1920, 1080], [1, sy], [0, oy]);
  assert.ok(Math.abs(v - (0.5 / 1080) * sy - oy) < 1e-12, '顶部偏移生效');
  [u, v] = mapOutPixel(960, 1080, [1920, 1080], [1, sy], [0, oy]);
  assert.ok(Math.abs(v - (sy + oy)) < 1e-12 && Math.abs(v - 1) < 1e-12, '底部可见区边界到 1-bottomUV');
});

test('2.2.13（C2）shared：RIFE 输入管线按需异步编译、两变体独立重试上限 2、销毁清理', () => {
  assert.ok(sharedSrc.includes('this.shaderModuleRifeExt = device.createShaderModule({ code: rifeInputShaderCode });'), 'external 模块');
  assert.ok(sharedSrc.includes('this.shaderModuleRifeCopy = device.createShaderModule({ code: rifeInputShaderCopy });'), 'copy 模块');
  assert.ok(sharedSrc.includes("reportShaderErrors(this.shaderModuleRifeExt, 'rife-input/ext');"), '编译错误上报');
  // 精简 3 项布局（0 源 / 1 采样器 / 2 uniform）
  assert.ok(sharedSrc.includes('this.rifeInputLayoutExt = device.createBindGroupLayout({'), 'external 布局');
  assert.ok(sharedSrc.includes('this.rifeInputLayoutCopy = device.createBindGroupLayout({'), 'copy 布局');
  assert.ok(sharedSrc.includes("getRifeInputLayout(useExternal) {"), '布局 getter');
  // 按需异步编译 + 重试
  const at = sharedSrc.indexOf('getRifeInputPipeline(useExternal) {');
  assert.ok(at >= 0, '缺少 getRifeInputPipeline');
  const body = sharedSrc.slice(at, sharedSrc.indexOf('\n  }', at) + 4);
  assert.ok(body.includes('this._buildRifeInputPipeline(useExternal);'), '未就绪触发异步编译');
  assert.ok(body.includes('return null;'), '未就绪返回 null（调用方本帧跳过）');
  const buildAt = sharedSrc.indexOf('_buildRifeInputPipeline(useExternal) {');
  assert.ok(buildAt >= 0, '缺少 _buildRifeInputPipeline');
  const buildBody = sharedSrc.slice(buildAt, sharedSrc.indexOf('\n  }', buildAt) + 4);
  assert.ok(buildBody.includes('createPipelineCheckedAsync(this.device, {'), '必须异步编译（不阻塞主线程）');
  assert.ok(buildBody.includes("targets: [{ format: 'rgba8unorm' }]"), '目标格式 rgba8unorm（RIFE 输入纹理）');
  assert.ok(buildBody.includes('(this._rifeInputRetries[key] || 0) >= 2'), '单变体重试上限 2');
  assert.ok(buildBody.includes('if (this._disposed) return null;'), '销毁后拒绝编译');
  // destroy 清理
  assert.ok(sharedSrc.includes('this.rifeInputPipelineExt = null;') && sharedSrc.includes('this.rifeInputPipelineCopy = null;'), 'destroy 清管线');
  assert.ok(sharedSrc.includes('this._rifeInputBuilds = { external: null, copy: null };'), 'destroy 清在途构建缓存');
});

test('2.2.13（C2）video：external 优先 → copy staging 兜底，参数键控，无 canvas 残留', () => {
  const at = videoSrc.indexOf('_copyVideoToRifeTex(tex, w, h) {');
  assert.ok(at >= 0, '缺少 _copyVideoToRifeTex');
  const body = videoSrc.slice(at, videoSrc.indexOf('\n  }', at));
  // 顺序：external 分支在前，copy 兜底在后
  assert.ok(body.indexOf('shared.getRifeInputPipeline(true)') > 0
    && body.indexOf('shared.getRifeInputPipeline(true)') < body.indexOf('shared.getRifeInputPipeline(false)'),
  'external 优先、copy 兜底');
  assert.ok(body.includes('let ext = null;') && body.includes('ext = device.importExternalTexture({ source: this.video });'),
    'import 失败不抛到跨域分支（回落 copy staging）');
  assert.ok(body.includes('const pad = typeof this._externalPad === \'function\' ? this._externalPad() : null;'),
    '补齐行裁切取实测 pad（与主管线同口径）');
  assert.ok(body.includes('const targetView = this._rifeInputView(tex);'), '目标纹理 view 走 WeakMap 缓存');
  assert.ok(body.includes('const ubo = this._ensureRifeInputUbo();'), '每渲染器参数缓冲');
  // 诊断：记录实际取帧路径（ext / copy），供真机确认走的是哪条
  assert.ok(body.includes("this._rifeInputPath = 'ext';") && body.includes("this._rifeInputPath = 'copy';"),
    '两条路径分别记录 input 路径');
  assert.ok(videoSrc.includes('input: this._rifeInputPath || null,'), '诊断输出 rife.input');
  // 全程无 canvas / 无主线程绘制
  assert.ok(!/_rifeInputCanvas/.test(videoSrc), 'video.js 不得残留输入中转 canvas 引用');
  assert.ok(!/drawImage\(this\.video, 0, 0, cw, ch\)/.test(videoSrc), '不得回到 2D 缩放路径');
  // _rifeInputDraw：单 encoder 单 render pass 全屏三角 + 单次 submit
  const dAt = videoSrc.indexOf('_rifeInputDraw(pipeline, bindGroup, view) {');
  const dBody = videoSrc.slice(dAt, videoSrc.indexOf('\n  }', dAt));
  assert.ok(dBody.includes('const encoder = device.createCommandEncoder();'), '单 command encoder');
  assert.ok(dBody.includes('const pass = encoder.beginRenderPass({'), '单 render pass');
  assert.ok(dBody.includes('pass.draw(3);'), '全屏三角');
  assert.ok(dBody.includes('device.queue.submit([encoder.finish()]);'), '单次 submit');
  // 参数键控：content/源映射/AA 步长不变时不重复 writeBuffer
  const wAt = videoSrc.indexOf('_rifeInputWriteUbo(ubo, cw, ch, sx, sy, ox, oy, ax = 0, ay = 0) {');
  const wBody = videoSrc.slice(wAt, videoSrc.indexOf('\n  }', wAt));
  assert.ok(wBody.includes("if (key === this._rifeInUboKey) return;"), '参数未变跳过写入');
  assert.ok(wBody.includes('this.device.queue.writeBuffer(ubo, 0, data);'), '参数变化才写 UBO');
  // staging 纹理：源尺寸 1:1、TEXTURE_BINDING｜COPY_DST｜RENDER_ATTACHMENT（拷贝目标需 RENDER_ATTACHMENT）
  const sAt = videoSrc.indexOf('_ensureRifeStage(w, h) {');
  const sBody = videoSrc.slice(sAt, videoSrc.indexOf('\n  }', sAt));
  assert.ok(sBody.includes('format: \'rgba8unorm\''), 'staging 格式 rgba8unorm（RIFE 输入 SDR）');
  assert.ok(/GPUTextureUsage\.TEXTURE_BINDING \| GPUTextureUsage\.COPY_DST \|\s*GPUTextureUsage\.RENDER_ATTACHMENT/.test(sBody),
    'staging 需 COPY_DST + RENDER_ATTACHMENT + TEXTURE_BINDING');
  assert.ok(sBody.includes('this._rifeStageBind = null;') && sBody.includes('this._rifeStageBindTex = null;'), '尺寸变化作废绑定组缓存');
  assert.ok(sBody.includes('onSubmittedWorkDone().then(release).catch(release)'), '旧 staging 等队列静默再销毁');
});

test('2.2.13（C2）清理：重置清参数键、销毁释放 UBO/staging/view 缓存', () => {
  const resetAt = videoSrc.indexOf('_resetRifeState() {');
  const resetBody = videoSrc.slice(resetAt, videoSrc.indexOf('\n  }', resetAt));
  assert.ok(resetBody.includes("this._rifeInUboKey = '';"), '_resetRifeState 清参数键强制重写');
  const destroyAt = videoSrc.indexOf('// ★ 2.2.13（C2）：RIFE 输入重采样资源（参数缓冲 / staging 纹理 / view 缓存）');
  assert.ok(destroyAt > 0, 'destroy 释放段存在');
  const seg = videoSrc.slice(destroyAt, destroyAt + 600);
  assert.ok(seg.includes('this._rifeInUbo?.destroy()'), '释放参数缓冲');
  assert.ok(seg.includes('this._rifeStageTex?.destroy()'), '释放 staging 纹理');
  assert.ok(seg.includes('this._rifeInputViews = null;'), '释放 view 缓存');
  // WGSL 自检脚本覆盖新 shader
  const wgsl = read('tools/check-wgsl.js');
  assert.ok(wgsl.includes('rifeExt: rifeInputShaderCode, rifeCopy: rifeInputShaderCopy'), 'check-wgsl 提取新 shader');
  assert.ok(wgsl.includes("name === 'rifeExt'"), 'check-wgsl 为 rifeExt 使用 externalTexture 布局');
});

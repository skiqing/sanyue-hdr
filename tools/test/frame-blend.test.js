'use strict';
/**
 * 2.2.11：帧混合（frameInterpolation=1）运动自适应防重影回归。
 *
 * 旧实现无条件 mix(prev, curr, 0.5)：镜头摇移/角色动作/字幕移动时前后帧
 * 直接叠成双影，首帧还会与未初始化的 prev 混黑。现按逐像素前后差判定运动：
 * 差异大（运动边缘/切镜/首帧）取当前帧（权重 1.0），仅低差异区域保留混合。
 *
 * 运行：node --test tools/test/*.test.js
 */
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const shaderSrc = read('src/content/shaders.js');

// 与 WGSL 同式的权重模型（WGSL smoothstep 语义：clamp((x-a)/(b-a),0,1) 后 smooth）
function smoothstep(a, b, x) {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}
function blendWeight(diff, frameIndex) {
  return frameIndex + (1 - frameIndex) * smoothstep(0.012, 0.05, diff);
}

test('2.2.11 源码：帧混合分支按逐像素差异自适应，不再无条件 50/50 叠帧', () => {
  const start = shaderSrc.indexOf('if (uniforms.frameInterpolation > 0.5 && uniforms.frameInterpolation < 1.5) {');
  assert.ok(start > 0, '帧混合分支存在');
  const end = shaderSrc.indexOf('\n}', start);
  const body = shaderSrc.slice(start, end);
  assert.ok(body.includes('textureSample(prevFrameTexture, videoSampler, uv)'), '仍读取上一帧纹理');
  assert.ok(/abs\(rawColor - prevColor\)/.test(body), '逐像素前后帧差');
  assert.ok(/max\(diff3\.r, max\(diff3\.g, diff3\.b\)\)/.test(body), '取三通道最大绝对差');
  assert.ok(/smoothstep\(0\.012, 0\.05, diffMax\)/.test(body), '运动权重平滑阶梯');
  assert.ok(body.includes('mix(uniforms.frameIndex, 1.0, motionW)'), '运动区权重取 1.0，仅静态区保留 frameIndex');
  assert.ok(body.includes('mix(prevColor, rawColor, blendW)'), '按键权重混合');
  assert.ok(!body.includes('rawColor = mix(prevColor, rawColor, uniforms.frameIndex)'),
    '不得退回无条件 50/50 叠帧（重影根因）');
});

test('2.2.11 行为：同式权重——静态 0.5 混合、运动/切镜/首帧取当前帧、中间单调过渡', () => {
  const FI = 0.5;
  // 前后帧相同（静态）：保持 0.5 混合（结果等于同一画面，起抑噪作用）
  assert.equal(blendWeight(0, FI), 0.5);
  // 运动边缘 / 切镜 / 首帧（prev 为黑）：权重 1.0 → 只画当前帧，无重影
  assert.equal(blendWeight(0.05, FI), 1);
  assert.equal(blendWeight(0.5, FI), 1);
  assert.equal(blendWeight(1.0, FI), 1);
  // 中间差异单调趋近当前帧（不突变闪跳）
  const w1 = blendWeight(0.02, FI);
  const w2 = blendWeight(0.035, FI);
  assert.ok(w1 > 0.5 && w1 < 1, '低差异开始偏移向当前帧');
  assert.ok(w2 > w1 && w2 < 1, '差异越大越偏向当前帧');
  // 合成结果：运动区等于当前帧（彻底消除旧帧鬼影）
  const prev = [0.05, 0.1, 0.2], curr = [0.9, 0.8, 0.7];
  const d = Math.max(Math.abs(curr[0] - prev[0]), Math.abs(curr[1] - prev[1]), Math.abs(curr[2] - prev[2]));
  const w = blendWeight(d, FI);
  const out = curr.map((c, i) => prev[i] + (c - prev[i]) * w);
  assert.ok(Math.abs(out[0] - curr[0]) < 1e-9 && Math.abs(out[1] - curr[1]) < 1e-9
    && Math.abs(out[2] - curr[2]) < 1e-9, '高差异像素输出当前帧，无旧帧残影');
  // 首帧：prev 全黑（0），当前亮画面 → 差异大 → 输出当前帧，不再整体混黑
  const first = [0.8, 0.8, 0.8].map((c) => 0 + c * blendWeight(c, FI));
  assert.ok(first.every((v) => Math.abs(v - 0.8) < 1e-9), '首帧不混黑');
});

test('2.2.11 边界：非 blend 模式不进入该分支（RIFE/关闭路径零影响）', () => {
  // 分支条件严格为 0.5 < frameInterpolation < 1.5：0=off、2=rife 都不执行
  const cond = shaderSrc.match(/uniforms\.frameInterpolation > 0\.5 && uniforms\.frameInterpolation < 1\.5/);
  assert.ok(cond, '模式判断保持严格区间');
  assert.ok(!/uniforms\.frameInterpolation > 0\.0/.test(shaderSrc), '不得放宽到 off 模式');
});

test('2.2.11 回归：帧混合/关闭模式不得在后台生成 RIFE（仅 rife 模式进入生成入口）', () => {
  const videoSrc = read('src/content/video.js');
  const at = videoSrc.indexOf('_maybeGenerateRifeMid() {');
  assert.ok(at > 0, '找到 RIFE 生成入口');
  const head = videoSrc.slice(at, at + 900);
  assert.ok(/if \(Number\(this\.settings\?\.frameInterpolation\) !== 2\) return;/.test(head),
    '入口必须按 frameInterpolation===2 门控（blend=1/off=0 直接返回）');
  assert.ok(head.indexOf('frameInterpolation') < head.indexOf('_rifeProbeLogged'),
    '模式判断在探测日志与一切生成逻辑之前');
});

// ============================================================================
// P0：HDR 源选 RIFE 回退 blend 的有效模式与 prevFrameTexture 生命周期
// ============================================================================
const vm = require('vm');

function loadBlendBundle() {
  const noop = () => {};
  class FakeObserver {
    observe() {} unobserve() {} disconnect() {} takeRecords() { return []; }
  }
  const ctx = {
    console: { log: noop, info: noop, warn: noop, error: noop },
    Promise, Map, Set, WeakSet, WeakMap, Math, Object, Array, JSON,
    String, Number, Boolean, Error, TypeError, Float32Array, Uint16Array, Uint8Array, Date,
    setTimeout, clearTimeout, setInterval, clearInterval,
    performance: { now: () => 0 },
    document: {
      createElement: () => ({ style: {}, getContext: () => null }),
      querySelectorAll: () => [], querySelector: () => null,
      addEventListener: noop, body: null, documentElement: null,
    },
    window: {}, navigator: { platform: 'Win32', gpu: null },
    MutationObserver: FakeObserver, IntersectionObserver: FakeObserver,
    requestAnimationFrame: () => 0, cancelAnimationFrame: noop,
    GPUBufferUsage: {}, GPUShaderStage: {}, GPUMapMode: {},
    GPUTextureUsage: { TEXTURE_BINDING: 1, COPY_DST: 2, STORAGE_BINDING: 4, RENDER_ATTACHMENT: 8, COPY_SRC: 16 },
    VideoFrame: class { close() {} },
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  const bundle = [
    '../shared/settings-schema.js', 'core.js', 'shaders.js', 'utils.js', 'tone-lut.js',
    'shared-resources.js', 'base.js', 'video.js',
  ].map((name) => read('src/content/' + name)).join('\n');
  vm.runInContext(bundle + '\nthis.__B = { VideoRenderer, computeUniformData, resolveFrameInterpolationMode, U, UNIFORM_FLOATS, HDRSettings };', ctx);
  return ctx.__B;
}

test('P0 行为：HDR 源选 RIFE 时 computeUniformData 输出 blend=1，SDR 仍为 2，且与解析函数一致', () => {
  const B = loadBlendBundle();
  const base = B.HDRSettings.deepClone(B.HDRSettings.DEFAULT_SETTINGS);
  const settingsWithFi = (fi) => {
    const s = B.HDRSettings.deepClone(base);
    s.frameInterpolation = fi;
    return s;
  };
  for (const hdrMode of [0, 1, 2]) {
    for (const fi of [0, 1, 2]) {
      const s = settingsWithFi(fi);
      const out = new Float32Array(B.UNIFORM_FLOATS);
      B.computeUniformData(s, 1920, 1080, 1 / 1920, 1 / 1080, 0, null, out, { hdrMode });
      const expectFi = (hdrMode > 0 && fi === 2) ? 1 : fi;
      assert.equal(out[B.U.frameInterpolation], expectFi,
        `hdrMode=${hdrMode} fi=${fi} → uniform ${out[B.U.frameInterpolation]}`);
      assert.equal(B.resolveFrameInterpolationMode(s, hdrMode), expectFi, 'resolveFrameInterpolationMode 与 uniform 同口径');
    }
  }
});

test('P0 行为：prevFrameTexture 可从未建状态首次创建（不再死锁于早退）、带 RENDER_ATTACHMENT 并失效 copy 绑定缓存', async () => {
  const B = loadBlendBundle();
  const created = [];
  const copies = [];
  const stub = Object.create(B.VideoRenderer.prototype);
  Object.assign(stub, {
    video: { videoWidth: 1920, videoHeight: 1080 },
    device: {
      createTexture: (desc) => {
        const t = { desc, destroyed: false, destroy() { this.destroyed = true; }, createView() { return { t }; } };
        created.push(t);
        return t;
      },
      queue: {
        copyExternalImageToTexture: (src, dst) => copies.push({ src, dst }),
        onSubmittedWorkDone: () => new Promise(() => {}), // 挂起模拟在途队列：旧纹理不能立即销毁
      },
    },
    _prevFrameTexture: null,
    _prevFrameW: 0,
    _prevFrameH: 0,
    _copyBindGroup: { old: true },
    _copyBindGroupTexture: { old: true },
  });
  const P = B.VideoRenderer.prototype;
  assert.equal(stub._prevFrameTexture, null, '初始 prevFrameTexture 为空（复现旧 bug 前置状态）');
  // 旧实现此处直接 return、永远不创建纹理；修复后必须建出来
  P._copyCurrentToPrevFrame.call(stub);
  assert.equal(created.length, 1, '首次调用即创建 prevFrameTexture');
  const usage = created[0].desc.usage;
  assert.ok(usage & 8, '带 RENDER_ATTACHMENT（copyExternalImageToTexture 规范用途要求）');
  assert.ok(usage & 1 && usage & 2, '带 TEXTURE_BINDING | COPY_DST');
  assert.equal(copies.length, 1, '拷贝当前帧到 prevFrameTexture');
  assert.equal(stub._prevFrameTexture, created[0]);
  assert.equal(stub._copyBindGroup, null, 'prev 纹理变化使缓存的 _copyBindGroup 失效（binding 5 不残留旧 view）');
  assert.equal(stub._copyBindGroupTexture, null);

  // 同尺寸再次调用复用纹理；尺寸变化重建且旧纹理延迟到队列静默后销毁
  P._copyCurrentToPrevFrame.call(stub);
  assert.equal(created.length, 1, '同尺寸复用不重建');
  stub.video.videoWidth = 1280; stub.video.videoHeight = 720;
  P._copyCurrentToPrevFrame.call(stub);
  assert.equal(created.length, 2, '尺寸变化重建 prevFrameTexture');
  assert.equal(created[0].destroyed, false, '在途队列未静默前不立即销毁旧 prev 纹理');
});

test('P0 接线：_renderFrame 用有效模式 blendDraw 初始化/首帧对齐并更新 prev 帧', () => {
  const videoSrc = read('src/content/video.js');
  assert.ok(videoSrc.includes('const blendDraw = resolveFrameInterpolationMode(this.settings, this.hdrMode) === 1;'),
    '_renderFrame 按有效模式判定 blend（含 HDR 回退）');
  assert.ok(videoSrc.includes('if (blendDraw) {\n        // 帧混合（含 HDR RIFE 回退 blend）'),
    '画完更新 prev 帧同样走 blendDraw 而非原 settings.frameInterpolation');
});

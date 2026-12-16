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

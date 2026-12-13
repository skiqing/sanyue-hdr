'use strict';
/**
 * D1 v2 第一步（噪声探针管线）测试：
 *   - 着色器锚点：noiseProbeMain 两变体、3×3 luma MAD、rgba16float、NoiseUniforms
 *   - shared-resources：getNoiseProbePipeline 复用主 layout、destroy 清理
 *   - renderers：_syncNoiseProbe 守卫矩阵（vm 沙箱真跑节流/重置逻辑）、
 *     _probeNoiseScoreLocked 链路锚点（探针 → NOISE_SCORE 消息）
 *   - core.js / service-worker.js：NOISE_SCORE 消息类型与 handler（第一步零写盘）
 *   - utils：NOISE_PROBE_INTERVAL_MS 单一来源
 *
 * 运行：node --test tools/test/*.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '../..');
// M-1：renderers 拆成多文件后，测试要拼接全文（见 harness 的说明）
const { renderersBundle } = require('./lib/settings-harness');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const shadersSrc = read('src/content/shaders.js');
const sharedSrc = read('src/content/shared-resources.js');
const renderersSrc = renderersBundle;
const utilsSrc = read('src/content/utils.js');
const coreSrc = read('src/content/core.js');
const swSrc = read('src/background/service-worker.js');

// ---------- 类方法抽取（花括号配对，锚定 2 空格缩进的**定义**而非调用点） ----------
function extractMethod(src, name, prefix) {
  // 类方法定义形如「\n  name(args) {」或「\n  async name(args) {」；
  // 调用点是「this.name(...)」或「name(...)」在别的缩进层级 —— 不锚定定义
  // 会把调用点当函数体抓走（花括号配对从调用点之后的下一个 { 开始，语义全错）。
  const anchor = prefix
    ? `\n  ${prefix}${name}(`
    : `\n  ${name}(`;
  const at = src.indexOf(anchor);
  if (at < 0) throw new Error(`测试锚点丢失：找不到 ${name}() 的定义（改名或挪位都会断）`);
  let depth = 0;
  let end = -1;
  for (let i = src.indexOf('{', at); i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) { end = i + 1; break; }
  }
  if (end < 0) throw new Error(`测试锚点损坏：${name}() 的函数体括号不配对`);
  return src.slice(at + 1, end);
}

// ============ 着色器 ============
test('行为：噪声探针着色器两变体都定义了 noiseProbeMain 与 NoiseUniforms', () => {
  for (const name of ['noiseProbeShaderCode', 'noiseProbeShaderCodeCopy']) {
    assert.ok(shadersSrc.includes(`const ${name} = `), `${name} 必须存在`);
  }
  const ext = shadersSrc.slice(
    shadersSrc.indexOf('const noiseProbeShaderCode = '),
    shadersSrc.indexOf('const noiseProbeShaderCodeCopy = '));
  const copy = shadersSrc.slice(
    shadersSrc.indexOf('const noiseProbeShaderCodeCopy = '));
  const body = shadersSrc.slice(
    shadersSrc.indexOf('const noiseProbeFragmentBody = '),
    shadersSrc.indexOf('const noiseProbeShaderCode = '));
  // external 变体绑 texture_external，copy 变体绑 texture_2d<f32>
  // （texture_external 只能绑 texture_external 声明的变量）
  assert.match(ext, /var videoTexture: texture_external;/);
  assert.match(copy, /var videoTexture: texture_2d<f32>;/);
  for (const mod of [ext, copy]) {
    assert.match(mod, /struct NoiseUniforms \{/);
    assert.match(mod, /noiseTexelW: f32,/);
    assert.match(mod, /noiseTexelH: f32,/);
    assert.match(mod, /var<uniform> uniforms: NoiseUniforms;/);
  }
  assert.match(body, /fn noiseProbeMain\(/, 'fragment body 定义探针入口');
});

test('行为：探针每像素 3×3 luma 采样，metric = 平均绝对偏差写 r 通道', () => {
  const body = shadersSrc.slice(
    shadersSrc.indexOf('const noiseProbeFragmentBody = '),
    shadersSrc.indexOf('const noiseProbeShaderCode = '));
  // 9 次采样（中心 + 8 邻域），间距按源 texel（噪声是像素尺度现象）
  const taps = (body.match(/textureSampleBaseClampToEdge\(/g) || []).length;
  assert.equal(taps, 9, '3×3 邻域必须恰好 9 次采样');
  assert.match(body, /uniforms\.noiseTexelW, uniforms\.noiseTexelH/,
    '采样间距必须用源 texel（不是画布 texel）');
  assert.match(body, /let mean3 = .*[\s\S]{0,40}?\/ 9\.0;/, '邻域均值');
  assert.match(body, /let metric = \(abs\(lC - mean3\)/, 'MAD 公式');
  assert.match(body, /abs\(lSW - mean3\)/, 'MAD 公式覆盖全部 9 个样本');
  assert.match(body, /return vec4<f32>\(metric, 0\.0, 0\.0, 1\.0\);/,
    'metric 写 r 通道（rgba16float 保精度）');
  assert.match(body, /let uv = position\.xy \/ vec2<f32>\(32\.0, 32\.0\);/,
    '32×32 tile 铺满整帧（覆盖全画面，不是角落一块）');
});

test('行为：探针管线输出格式是 rgba16float（8bit 会把干净源读数压成 0/1）', () => {
  // 1.5.0：描述符从两个 getter 抽进共用构建器 _buildProbePipeline（异步编译），
  // rgba16float 断言跟着搬到构建器体内；入口点名仍在 getNoiseProbePipeline 的
  // 实参里（构建器按 entryPoint 参数实例化两个探针）。
  const builderAt = sharedSrc.indexOf('async _buildProbePipeline(');
  assert.ok(builderAt >= 0, '共用构建器 _buildProbePipeline 必须存在');
  const builderEnd = sharedSrc.indexOf('getProbePipeline(useExternal)', builderAt);
  assert.ok(builderEnd > builderAt, '构建器后要有 getProbePipeline');
  assert.match(sharedSrc.slice(builderAt, builderEnd),
    /targets: \[\{ format: 'rgba16float' \}\]/,
    '探针管线必须输出 rgba16float');
  assert.match(sharedSrc, /'noiseShaderModuleExt' : 'noiseShaderModuleCopy', 'noiseProbeMain',/,
    '噪声探针入口 = noiseProbeMain（构建器实参）');
  assert.match(sharedSrc, /\/\/ ★ 1\.3\.35（D1 v2）：噪声探针管线/, '探针与校准探针共用说明在位');
});

// ============ shared-resources ============
test('行为：getNoiseProbePipeline 复用主 layout，destroy 清理探针资源', () => {
  assert.match(sharedSrc, /getNoiseProbePipeline\(useExternal\)/);
  assert.match(sharedSrc, /useExternal \? this\.pipelineLayoutExternal : this\.pipelineLayoutCopy/,
    '复用主 pipelineLayout（binding 2 = uniform，与 struct 布局无关）');
  assert.match(sharedSrc, /invalidPipelines\.has\(this\[key\]\)/,
    '坏管线要能被判失效（与 getProbePipeline 同口径）');
  assert.match(sharedSrc, /this\.noiseProbePipelineExt = null;/, 'destroy 清理 external 管线');
  assert.match(sharedSrc, /this\.noiseProbePipelineCopy = null;/, 'destroy 清理 copy 管线');
  assert.match(sharedSrc, /this\.noiseShaderModuleExt = null;/, 'destroy 清理 external 模块');
  assert.match(sharedSrc, /this\.noiseShaderModuleCopy = null;/, 'destroy 清理 copy 模块');
  assert.match(sharedSrc, /reportShaderErrors\(this\.noiseShaderModuleExt, 'noise\/ext'\)/,
    '探针模块编译错误要上报（静默 null = 排查无门）');
});

// 1.6.1（F1/F12）行为级回归：真造一个 SharedVideoResources，真跑 getProbePipeline。
// 文本断言抓不住这两条 —— F1 是构造函数漏初始化（运行时才炸），F12 是字符串写错
// （运行期 this[moduleKey] 为 undefined，管线静默建不出来）。
test('行为：F1/F12 —— 探针状态在构造时初始化，且外部路径用 shaderModuleExternal', async () => {
  let lastDesc = null;
  const sandbox = {
    console,
    LUT_SIZE: 64,
    NOISE_PROBE_TILE: 32,
    HDR_DISPLAY_AVAILABLE: false,
    GPUShaderStage: { FRAGMENT: 1, VERTEX: 2 },
    GPUBufferUsage: { COPY_DST: 1, MAP_READ: 2, UNIFORM: 4 },
    GPUTextureUsage: { COPY_SRC: 1, RENDER_ATTACHMENT: 2, TEXTURE_BINDING: 4 },
    invalidPipelines: new Set(),
    videoShaderCode: '', videoShaderCodeCopy: '',
    noiseProbeShaderCode: '', noiseProbeShaderCodeCopy: '',
    reportShaderErrors: () => {},
    ToneLutManager: class { update() { return true; } destroy() {} },
    navigator: { gpu: { getPreferredCanvasFormat: () => 'bgra8unorm' } },
    createPipelineChecked: () => null,
    createPipelineCheckedAsync: async (device, desc, label) => {
      lastDesc = desc;
      return { label, desc };
    },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(sharedSrc + '\nthis.__SVR = SharedVideoResources;', sandbox);

  const device = {
    createShaderModule: (d) => ({ code: d.code }),
    createSampler: () => ({}),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
  };
  const r = new sandbox.__SVR(device, 'external');
  // F1：三个状态必须是对象（缺一个，_buildProbePipeline 首句就抛 TypeError）
  // 注意：对象建在 vm 另一个 realm 里，deepEqual 会因原型不同而失败，改判类型 + 键数
  for (const k of ['_probeBroken', '_probeRetries', '_probeBuilds']) {
    assert.equal(typeof r[k], 'object', `F1：${k} 必须在构造时初始化`);
    assert.ok(r[k] && Object.keys(r[k]).length === 0, `F1：${k} 初始应为空对象`);
  }

  const pipeline = await r.getProbePipeline(true);
  assert.ok(pipeline, 'F1/F12：external 探针管线必须能真正建出来（修前这里恒为 null）');
  // F12：模块必须取自真实属性 shaderModuleExternal（拼错成 shaderModuleExt 时是 undefined）
  assert.equal(lastDesc.fragment.module, r.shaderModuleExternal,
    'F12：探针管线必须用 shaderModuleExternal，不能是 undefined');
  assert.equal(lastDesc.fragment.entryPoint, 'fragmentMain');
  assert.equal(lastDesc.fragment.targets[0].format, 'rgba16float');
});

// ============ renderers：节流与重置（vm 沙箱真跑） ============
const noiseSyncDef = extractMethod(renderersSrc, '_syncNoiseProbe');
// 定义文本形如「  _syncNoiseProbe(now, dt) { ... }」，把签名改写成函数表达式
const noiseSyncFn = noiseSyncDef.replace(/^ {2}_syncNoiseProbe\(now, dt\)/, 'function(now, dt)');

function makeFakeRenderer(overrides) {
  const base = {
    settings: { autoTune: { enabled: true } },
    video: {
      paused: false, seeking: false, ended: false,
      readyState: 4, currentTime: 1,
      currentSrc: 'https://example.com/a.mp4',
    },
    _noiseStableMs: 0,
    _noiseLastAt: 0,
    _noiseSrcKey: null,
    _noiseProbeBroken: false,
    _noiseWarned: false,
    _probeCount: 0,
    _runNoiseProbe: function () { this._probeCount++; },
  };
  return Object.assign(base, overrides || {});
}

function runNoiseSync(renderer, now, dt, extra) {
  const sandbox = {
    console,
    AUTO_TUNE_STABLE_MS: 10_000,
    NOISE_PROBE_INTERVAL_MS: 5_000,
    _self: renderer,
  };
  Object.assign(sandbox, extra || {});
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  // _syncNoiseProbe 内部调用的 utils 纯函数（isVideoPlaying / videoSrcKey）：
  // 从 utils.js 源码按定义文本抽出后插值进沙箱 —— 与被测方法同源的口径，
  // 而不是在测试里手写一份副本（副本漂移 = 测的就不是线上逻辑了）。
  const utilsFns = {};
  for (const fnName of ['isVideoPlaying', 'videoSrcKey']) {
    const anchor = `function ${fnName}(`;
    const at = utilsSrc.indexOf(anchor);
    assert.ok(at >= 0, `utils.js 缺 ${fnName} 定义`);
    let depth = 0;
    let end = -1;
    for (let i = utilsSrc.indexOf('{', at); i < utilsSrc.length; i++) {
      if (utilsSrc[i] === '{') depth++;
      else if (utilsSrc[i] === '}' && --depth === 0) { end = i + 1; break; }
    }
    utilsFns[fnName] = utilsSrc.slice(at, end);
  }
  // 函数文本直接插值进 vm 代码（eval 字符串赋值只会得到字符串本身）
  vm.runInContext(`
    const self = _self;
    ${utilsFns.isVideoPlaying}
    ${utilsFns.videoSrcKey}
    const _syncNoiseProbe = ${noiseSyncFn};
    _syncNoiseProbe.call(self, ${now}, ${dt});
  `, sandbox);
}

test('行为：总开关关闭 / 结构性停用时探针完全不启动', () => {
  for (const settings of [
    { autoTune: { enabled: false } },
    { autoTune: { enabled: true, previous: {} } },
  ]) {
    const r = makeFakeRenderer({ settings });
    runNoiseSync(r, 30_000, 1000);
    assert.equal(r._probeCount, 0, 'enabled=false 不应探针');
    assert.equal(r._noiseStableMs, 0, 'enabled=false 不应累积稳定时间');
  }
  const broken = makeFakeRenderer({ _noiseProbeBroken: true });
  runNoiseSync(broken, 30_000, 1000);
  assert.equal(broken._noiseStableMs, 0, '结构性停用后不累积');
});

test('行为：暂停 / seek / 未起播清零稳定计时，不探针', () => {
  for (const patch of [
    { paused: true },
    { seeking: true },
    { ended: true },
    { readyState: 1 },
    { currentTime: 0 },
  ]) {
    const r = makeFakeRenderer();
    // 换源首拍先把稳定计时清零再累积，所以三拍 = 2000ms
    runNoiseSync(r, 20_000, 1000);
    runNoiseSync(r, 21_000, 1000);
    runNoiseSync(r, 22_000, 1000);
    assert.equal(r._noiseStableMs, 2000, '播放中应累积');
    r.video = Object.assign({}, r.video, patch);
    runNoiseSync(r, 23_000, 1000);
    assert.equal(r._noiseStableMs, 0, '未播放必须清零（' + JSON.stringify(patch) + '）');
  }
});

test('行为：稳定窗口未满（<10s）不探针；满后首次立即探', () => {
  const r = makeFakeRenderer();
  runNoiseSync(r, 1_000, 1000);   // 1s
  runNoiseSync(r, 2_000, 1000);   // 2s
  assert.equal(r._probeCount, 0, '2s 远未满 10s');
  assert.equal(r._noiseLastAt, 0);
  for (let t = 3_000; t <= 11_000; t += 1000) runNoiseSync(r, t, 1000);
  assert.equal(r._probeCount, 1, '11s 跨过 10s 窗口，首次探');
  assert.equal(r._noiseLastAt, 11_000);
});

test('行为：5s 节流 —— 探针后 4s 不重复，5s 后重复', () => {
  const r = makeFakeRenderer();
  for (let t = 1_000; t <= 11_000; t += 1000) runNoiseSync(r, t, 1000);
  assert.equal(r._probeCount, 1);
  runNoiseSync(r, 12_000, 1000);   // +1s
  runNoiseSync(r, 13_000, 1000);   // +2s
  runNoiseSync(r, 14_000, 1000);   // +3s
  runNoiseSync(r, 15_000, 1000);   // +4s
  assert.equal(r._probeCount, 1, '+4s 未到节流间隔（严格 ≥5s）');
  runNoiseSync(r, 16_000, 1000);   // +5s
  assert.equal(r._probeCount, 2, '+5s 到间隔，应再探');
});

test('行为：换源重置稳定计时与节流 —— 新 srcKey 重新等 10s', () => {
  const r = makeFakeRenderer();
  for (let t = 1_000; t <= 11_000; t += 1000) runNoiseSync(r, t, 1000);
  assert.equal(r._probeCount, 1);
  // 换源：srcKey 变化。换源首拍先清零再累积，稳定计时从 0 重新数
  r.video = Object.assign({}, r.video, { currentSrc: 'https://example.com/b.mp4' });
  runNoiseSync(r, 12_000, 1000);
  assert.equal(r._noiseStableMs, 0, '换源首拍清零，稳定计时从 0 重新累积');
  assert.equal(r._noiseLastAt, 0, '换源重置节流（否则新源瞬间连发）');
  assert.equal(r._probeCount, 1, '换源后未满 10s 不探');
  for (let t = 13_000; t <= 22_000; t += 1000) runNoiseSync(r, t, 1000);
  assert.equal(r._probeCount, 2, '新源稳定 10s 后探');
});

// ============ renderers：探针执行链路（锚点） ============
test('行为：后台标签页不探针（唯一周期性 mapAsync 的任务），回前台立即补探', () => {
  // 稳定窗口已满 + 源键已建立（否则首拍会按「换源」清零，测不到节流分支）
  const r = makeFakeRenderer({
    _noiseStableMs: 10_000,
    _noiseSrcKey: 'https://example.com/a.mp4',
  });
  runNoiseSync(r, 20_000, 1000, { document: { visibilityState: 'visible' } });
  assert.equal(r._probeCount, 1, '前置条件：可见 + 稳定满 → 首探');
  // 到期且已过节流，但页面隐藏 → 不读回 GPU，且不推进节流时间
  runNoiseSync(r, 26_000, 1000, { document: { visibilityState: 'hidden' } });
  assert.equal(r._probeCount, 1, '隐藏页到期也不探');
  assert.equal(r._noiseLastAt, 20_000, '节流时间不推进（后台时间不算「上次探测」）');
  runNoiseSync(r, 26_000, 1000, { document: { visibilityState: 'visible' } });
  assert.equal(r._probeCount, 2, '回到前台立即补探');
});

test('行为：_syncNoiseProbe 挂在 1s 窗口回调上（与 v1 证据同点位）', () => {
  assert.match(renderersSrc, /_syncPlaybackQuality\(dt\);[\s\S]{0,30}?_syncAutoTuneEvidence\(t, dt\);[\s\S]{0,30}?_syncNoiseProbe\(t, dt\);/,
    '探针节流必须跑在 1s 窗口里（dt 累积口径与 v1 一致）');
});

test('行为：探针执行走 withProbeLock 串行化，与校准探针共用纹理', () => {
  const run = extractMethod(renderersSrc, '_runNoiseProbe');
  assert.match(run, /withProbeLock\(/, '必须排队（共用 32×32 纹理与回读缓冲）');
  assert.match(run, /_probeNoiseScoreLocked\(srcKey\)/);
  assert.match(run, /\.catch\(/, '排队异常不致命');
});

test('行为：探针渲染 → readback → median/p90 → NOISE_SCORE 消息（码值域）', () => {
  const probe = extractMethod(renderersSrc, '_probeNoiseScoreLocked', 'async ');
  assert.match(probe, /getNoiseProbePipeline\(this\.useExternalTexture\)/,
    '按当前取帧方式选管线');
  assert.match(probe, /getProbeTargets\(\)/, '复用校准探针的纹理与缓冲');
  assert.match(probe, /importExternalTexture\(\{ source: this\.video \}\)/,
    'external 路径自己 import（不经渲染管线）');
  assert.match(probe, /writeBuffer\(this\._noiseUniform, 0, texel\)/,
    '源 texel 尺寸写进 uniform（16 字节 buffer）');
  assert.match(probe, /metrics\.sort\(\);/, '整 tile 排序');
  assert.match(probe, /metrics\[\(n - 1\) >> 1\]/, 'median（下标中位数，偶数 tile 稳定）');
  assert.match(probe, /Math\.ceil\(n \* 0\.9\) - 1\)/, 'p90（诊断展示用）');
  assert.match(probe, /Math\.round\(median \* 255 \* 100\) \/ 100/, '编码域 ×255 → 码值域');
  assert.match(probe, /type: MESSAGE_TYPES\.NOISE_SCORE,[\s\S]{0,30}?data: \{ srcKey, score, p90: p90Score \}/,
    '消息体带 srcKey（幂等键）+ score + p90');
  assert.match(probe, /pending\.catch\(\(\) => \{\}\)/, '无接收方吞掉不刷面板');
});

test('行为：管线缺失 = 结构性失败置停用；瞬时失败只 warn 一次', () => {
  const probe = extractMethod(renderersSrc, '_probeNoiseScoreLocked', 'async ');
  assert.match(probe, /if \(!pipeline\) \{[\s\S]{0,80}?this\._noiseProbeBroken = true;/,
    '管线 null → 本页停用探针（不再重试刷屏）');
  assert.match(probe, /if \(!this\._noiseWarned\) \{/, '瞬时失败限频 warn');
  assert.match(probe, /this\._noiseWarned = true;/, 'warn 只一次');
  assert.doesNotMatch(probe, /throw /, '探针失败不得向上抛（不影响渲染）');
});

test('行为：绑定组覆盖主 layout 全部 5 个条目（少给是立即校验失败，不是可省略）', () => {
  const probe = extractMethod(renderersSrc, '_probeNoiseScoreLocked', 'async ');
  assert.match(probe, /\{ binding: 3, resource: shared\.toneLut\.view \}/,
    'external 路径补 LUT 纹理槽位');
  assert.match(probe, /\{ binding: 4, resource: shared\.toneLut\.sampler \}/,
    'external 路径补 LUT sampler 槽位');
  const copyBlock = probe.slice(probe.indexOf('getCopyLayout()'));
  assert.match(copyBlock, /binding: 3, resource: shared\.toneLut\.view/, 'copy 路径同样补齐');
  assert.match(copyBlock, /binding: 4, resource: shared\.toneLut\.sampler/, 'copy 路径同样补齐');
});

test('行为：探针资源随渲染器销毁（_noiseUniform 与 _probeUniform 同口径）', () => {
  assert.match(renderersSrc, /this\._noiseUniform\?\.destroy\(\)/,
    'destroy 必须释放 uniform（否则每换一次播放器泄漏一个 GPUBuffer）');
  const destroyAt = renderersSrc.indexOf('destroy() {');
  assert.ok(destroyAt > 0, 'destroy 必须存在');
  assert.ok(renderersSrc.indexOf('this._noiseUniform?.destroy()') > destroyAt,
    '释放写在 destroy 内');
});

test('行为：shared 的 sampler 只置空引用 —— GPUSampler 没有 destroy()', () => {
  // 实测 Chrome/D3D11：GPUSampler.prototype.destroy === undefined，
  // 调用只抛 TypeError。写成 sampler?.destroy() 会被空 catch 吞掉，
  // 看着像释放、实际什么都没发生 —— 比不写更糟（注释还会骗人）。
  assert.doesNotMatch(sharedSrc, /sampler\?\.destroy\(\)/,
    'sampler 无 destroy()，只能置空引用（对照 tone-lut：texture.destroy + sampler 置 null）');
  assert.match(sharedSrc, /this\.sampler = null;/, '两端 destroy 都要置空 sampler');
  // 与既有约定对齐：LUT 的 sampler 一直是置 null 而非 destroy
  assert.doesNotMatch(read('src/content/tone-lut.js'), /sampler\.destroy/,
    'tone-lut 是这条约定的原始出处，别在那边也改成安慰剂');
});

test('行为：tile 边长三处一致（WGSL 字面量 / NOISE_PROBE_TILE / 回读步进）', () => {
  const tile = Number((/const NOISE_PROBE_TILE = (\d+);/.exec(utilsSrc) || [])[1]);
  assert.ok(tile > 0, 'NOISE_PROBE_TILE 必须存在');
  const body = shadersSrc.slice(
    shadersSrc.indexOf('const noiseProbeFragmentBody = '),
    shadersSrc.indexOf('const noiseProbeShaderCode = '));
  const wgslTile = Number((/vec2<f32>\((\d+)\.0, \1\.0\)/.exec(body) || [])[1]);
  assert.equal(wgslTile, tile, 'uv 分母必须等于 tile 常量（不等则回读错行、读数全废）');
  assert.match(renderersSrc, /const W = NOISE_PROBE_TILE;/, '回读尺寸引用常量');
  assert.match(renderersSrc, /const H = NOISE_PROBE_TILE;/, '高度也得引用常量（只锁 W 会漏改 H）');
  assert.match(sharedSrc, /size: T \* T \* 8,/, '回读缓冲按同一常量推导');
});

// ============ utils / core / service-worker ============
test('行为：NOISE_PROBE_INTERVAL_MS 单一来源（utils.js 顶层常量，renderers 引用不写字面量）', () => {
  const at = utilsSrc.indexOf('const NOISE_PROBE_INTERVAL_MS =');
  assert.ok(at >= 0, '常量必须存在');
  assert.match(utilsSrc.slice(at, at + 60), /const NOISE_PROBE_INTERVAL_MS = 5_000;/);
  assert.match(renderersSrc, /now - \(this\._noiseLastAt \|\| 0\) < NOISE_PROBE_INTERVAL_MS/,
    'renderers 必须引用常量，不写字面量');
  const syncStart = renderersSrc.indexOf('_syncNoiseProbe(now, dt)');
  assert.doesNotMatch(renderersSrc.slice(syncStart, syncStart + 900), /< 5000/,
    '节流不得内联 5000 字面量');
});

test('行为：core.js 与 service-worker.js 都注册 NOISE_SCORE', () => {
  for (const [name, src] of [['core.js', coreSrc], ['service-worker.js', swSrc]]) {
    assert.match(src, /NOISE_SCORE: 'NOISE_SCORE',/,
      `${name} 的 MESSAGE_TYPES 必须有 NOISE_SCORE`);
  }
});

// ---------- SW case 体抽取（用于真跑校验逻辑） ----------
function extractSwCase(src, typeName) {
  const at = src.indexOf(`case MESSAGE_TYPES.${typeName}: {`);
  if (at < 0) throw new Error(`测试锚点丢失：SW 找不到 ${typeName} case`);
  let depth = 0;
  let end = -1;
  for (let i = src.indexOf('{', at); i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) { end = i + 1; break; }
  }
  if (end < 0) throw new Error(`测试锚点损坏：${typeName} case 括号不配对`);
  return src.slice(at, end);
}

test('行为：SW NOISE_SCORE 第三步接线 —— 读数进 computeAutoTune（迟滞 + 所有权）', () => {
  const body = extractSwCase(swSrc, 'NOISE_SCORE');
  assert.match(body, /typeof score !== 'number' \|\| !Number\.isFinite\(score\) \|\| score < 0 \|\| score > 255/,
    'score 必须是 0~255 的有限数（NaN/Infinity/越界不当读数）');
  assert.match(body, /return \{ error: 'Noise score is required' \}/, '非法输入回错误');
  assert.match(body, /_settingsChain\.then/, '读 + 算 + 写整体入队（与用户保存互斥）');
  assert.match(body, /computeAutoTune\(current, \{\}, \{ srcKey, score, p90: p90Safe \}\)/,
    '决策走唯一写映射（noise 第三参，evidence 传空 —— 噪声分支不依赖码率证据；p90 非法先降级为 undefined）');
  assert.match(body, /persistSettings\(result\.next\)/, 'changed 才写盘');
  assert.match(body, /result\.changed && result\.next/, 'changed:false 不写盘');
});

test('行为：SW NOISE_SCORE 校验矩阵（vm 沙箱真跑 case 体，链路带桩）', () => {
  const body = extractSwCase(swSrc, 'NOISE_SCORE')
    .replace(/^case MESSAGE_TYPES\.NOISE_SCORE: \{/, '')
    .replace(/\}$/, '');
  const logs = [];
  const calls = { compute: 0, persist: 0, get: 0 };
  const sandbox = {
    console: { info: (...a) => logs.push(a.join(' ')) },
    // 链路桩：_settingsChain 微任务队列 + storage 读写 + 决策 + 写盘
    _settingsChain: Promise.resolve(),
    getSettings: async () => { calls.get++; return { denoise: { enabled: true, strength: 0.6 } }; },
    computeAutoTune: (s, e, n) => {
      calls.compute++;
      return { ok: true, changed: false, next: null, warnings: [], skipped: [], classification: { id: 'nominal' } };
    },
    persistSettings: async () => { calls.persist++; },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  const fn = new vm.Script('(function handle(data) {' + body + '})');
  const handle = fn.runInContext(sandbox);
  const ok = handle({ srcKey: 'a.mp4', score: 3.2, p90: 5.1 });
  assert.equal(ok.success, true, '合法读数回成功');
  for (const bad of [null, {}, { srcKey: 'a' }, { srcKey: 'a', score: '3' },
    { srcKey: 'a', score: NaN }, { srcKey: 'a', score: Infinity }]) {
    const r = handle(bad);
    assert.match(r.error, /Noise score is required/, JSON.stringify(bad) + ' 应被拒');
  }
  assert.equal(calls.compute, 0, '非法读数不得进决策');
});

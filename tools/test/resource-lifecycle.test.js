'use strict';
/**
 * GPU 资源生命周期守卫（1.6.4 / T-3 + R-3）。
 *
 * T-3：每个 `this.X = device.createTexture|createBuffer` 必须有对应的 destroy。
 *   为什么不能靠人眼：F10 就是「uniformBuffer 只置 null」——GC 只回收 JS 引用，
 *   GPUBuffer 要等整个 device 一起没；反复换源/降档重建渲染器时这些对象一直攒着。
 *   这条守卫写完当场抓到两处（VideoRenderer / ImageRenderer 的 uniformBuffer）。
 *
 * R-3：invalidPipelines 是按对象记账的 WeakSet，跨 device 重建的正确性依赖两件事：
 *   ① 管线缓存只活在 shared 实例上（重建 = 换实例 = 换对象）；
 *   ② 旧实例的失效标记不会误伤新实例。
 *   这条用真实例跑一遍钉住 ②，用源码断言钉住 ①（防止有人把缓存搬到 controller，
 *   那样新旧 device 会共用同一份缓存，失效标记的作用域立刻错位）。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..', '..');
// M-1：renderers 拆成多文件后，测试要拼接全文（见 harness 的说明）
const { renderersBundle } = require('./lib/settings-harness');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/** src 下所有内容脚本 + 共享模块。 */
function contentSources() {
  const out = [];
  for (const dir of ['src/content', 'src/shared']) {
    for (const f of fs.readdirSync(path.join(ROOT, dir)).filter((x) => x.endsWith('.js'))) {
      out.push({ file: dir + '/' + f, text: read(dir + '/' + f) });
    }
  }
  return out;
}

/** 按 class 切段，避免「同类字段在别的类里销毁过」造成假通过。 */
function classSegments(text) {
  const marks = [...text.matchAll(/^class (\w+)/gm)].map((m) => ({ name: m[1], at: m.index }));
  return marks.map((m, i) => ({
    name: m.name,
    text: text.slice(m.at, i + 1 < marks.length ? marks[i + 1].at : text.length),
  }));
}

// createTexture / createBuffer 是「有 destroy 的对象」；
// createSampler 没有 destroy（规范里就没有，置 null 即释放）；
// importExternalTexture 是每帧瞬态对象，不属于实例持有，故三者都不在守卫范围内。
//
// 1.6.5（M-3）：uniformBuffer 的创建/释放在 core.js 里收成了
// createUniformBuffer / releaseUniformBuffer 一对。**守卫必须跟着改**——
// 否则 `this.x = createUniformBuffer(...)` 匹配不上原来的正则，字段从视野里
// 消失，「全绿」变成「没看」。creator 表化之后，新增一种共用创建方式只需加一行。
const CREATORS = [
  {
    // 直接调 device.createTexture / createBuffer
    at: /this\.(\w+)\s*=\s*(?:this\.)?device\.create(Texture|Buffer)\s*\(/g,
    released: (field) => new RegExp('this\\.' + field + '\\s*\\??\\.destroy\\('),
    releaseHint: 'this.X.destroy()',
  },
  {
    // 走 core.js 的共用创建器
    at: /this\.(\w+)\s*=\s*createUniformBuffer\(/g,
    released: () => /releaseUniformBuffer\(this\b/,
    releaseHint: 'releaseUniformBuffer(this, ...)',
  },
];

/** 返回某个 class 段内「建了但没释放」的字段（附上它该用的释放方式）。 */
function unreleasedIn(clsText) {
  const missing = [];
  for (const creator of CREATORS) {
    for (const m of clsText.matchAll(creator.at)) {
      if (!creator.released(m[1]).test(clsText)) missing.push(m[1] + ' → ' + creator.releaseHint);
    }
  }
  return missing;
}

test('资源生命周期：每个 createTexture/createBuffer 都有对应 destroy（T-3）', () => {
  const offenders = [];
  for (const { file, text } of contentSources()) {
    for (const cls of classSegments(text)) {
      for (const miss of unreleasedIn(cls.text)) offenders.push(file + ' › ' + cls.name + '.' + miss);
    }
  }
  assert.deepEqual(offenders, [],
    '这些显存对象只置 null 没有 destroy（GC 不管 GPU 资源，要等 device 一起销毁）：\n  ' +
    offenders.join('\n  '));
});

test('资源生命周期：守卫本身能抓到遗漏（自检，防守卫写成摆设）', () => {
  // 用一段人造代码跑同一套判定，确认它真的会红 —— 否则「全绿」只说明没检查。
  const fake = `
class FakeRenderer {
  constructor(device) {
    this.buffer = device.createBuffer({});
    this.texture = device.createTexture({});
  }
  destroy() {
    this.texture.destroy();
    this.buffer = null;
  }
}`;
  const missing = unreleasedIn(classSegments(fake)[0].text);
  assert.deepEqual(missing, ['buffer → this.X.destroy()'], '守卫必须抓出「只置 null」的 buffer');
});

test('资源生命周期：共用创建器漏了释放也必须被抓到（M-3 的坑）', () => {
  // 这条专治「抽了 helper 之后守卫失灵」：创建方式变了，守卫仍然要看得到
  const fake = `
class FakeRenderer {
  constructor(device) {
    this.uniformBuffer = createUniformBuffer(device);
  }
  destroy() {
    this.uniformBuffer = null;
  }
}`;
  const missing = unreleasedIn(classSegments(fake)[0].text);
  assert.deepEqual(missing, ['uniformBuffer → releaseUniformBuffer(this, ...)'],
    '走 createUniformBuffer 创建的缓冲，守卫必须要求 releaseUniformBuffer');
});

test('资源生命周期：两个渲染器都不许再手搓 uniform 缓冲（M-3 收口后）', () => {
  const src = renderersBundle;
  // 只盯主 uniform 缓冲：探针用的 _probeUniform 生命周期独立（自己建、自己销毁），
  // 由上面的 CREATORS[0] 守卫覆盖，不强行并到共用创建器里。
  assert.doesNotMatch(src, /this\.uniformBuffer\s*=\s*this\.device\.createBuffer\(/,
    '又有人手写主 uniform 缓冲创建 —— 统一走 core.js 的 createUniformBuffer');
  const helperUses = [...src.matchAll(/=\s*createUniformBuffer\(this\.device\)/g)].length;
  assert.equal(helperUses, 2, '两个渲染器（视频 / 图片）都必须走共用创建器，实际 ' + helperUses + ' 处');
  const releases = [...src.matchAll(/releaseUniformBuffer\(this,/g)].length;
  assert.equal(releases, 2, '两条 destroy 路径都必须走共用释放，实际 ' + releases + ' 处');
});

// ==================================================================
// R-3：invalidPipelines 跨 device 重建的语义
// ==================================================================

/** 造一个能真正跑通 SharedVideoResources 构造与取管线的沙箱。 */
function makeSharedSandbox() {
  const sandbox = {
    console,
    LUT_SIZE: 64,
    NOISE_PROBE_TILE: 32,
    HDR_DISPLAY_AVAILABLE: false,
    GPUShaderStage: { FRAGMENT: 1, VERTEX: 2 },
    GPUBufferUsage: { COPY_DST: 1, MAP_READ: 2, UNIFORM: 4 },
    GPUTextureUsage: { COPY_SRC: 1, RENDER_ATTACHMENT: 2, TEXTURE_BINDING: 4 },
    invalidPipelines: new Set(),
    videoShaderCode: '',
    videoShaderCodeCopy: '',
    noiseProbeShaderCode: '',
    noiseProbeShaderCodeCopy: '',
    reportShaderErrors: () => {},
    ToneLutManager: class { update() { return true; } destroy() {} },
    navigator: { gpu: { getPreferredCanvasFormat: () => 'bgra8unorm' } },
    createPipelineChecked: () => null,
    createPipelineCheckedAsync: async (device, desc, label) => ({ device, label }),
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('src/content/shared-resources.js') + '\nthis.__SVR = SharedVideoResources;', sandbox);
  return sandbox;
}

const fakeDevice = (name) => ({
  name,
  createShaderModule: () => ({}),
  createSampler: () => ({}),
  createBindGroupLayout: () => ({}),
  createPipelineLayout: () => ({}),
});

test('资源生命周期 行为：旧 device 的失效标记不会误伤重建后的新实例（R-3）', async () => {
  const sb = makeSharedSandbox();
  const devA = fakeDevice('A');
  const devB = fakeDevice('B');

  const first = new sb.__SVR(devA, 'external');
  await first.ready;
  const p1 = first.getExternalPipeline('bgra8unorm');
  assert.ok(p1, '首轮管线必须能取到');
  assert.equal(p1.device, devA);

  // 模拟驱动异步校验判失效（createPipelineChecked 的 popErrorScope 回调）
  sb.invalidPipelines.add(p1);
  assert.equal(first.getExternalPipeline('bgra8unorm'), null,
    '失效标记必须立刻生效；这里若返回 p1 说明失效语义被绕过');

  // 重建 = 新 device + 新 shared 实例（controller._rebuildRenderers 的路径）
  const second = new sb.__SVR(devB, 'external');
  await second.ready;
  const p2 = second.getExternalPipeline('bgra8unorm');
  assert.ok(p2, '新实例必须拿到自己的管线 —— 旧实例的失效标记不该传染');
  assert.equal(p2.device, devB);
  assert.notEqual(p2, p1, '重建后必须是新的管线对象（对象身份就是失效标记的作用域）');
  assert.ok(!sb.invalidPipelines.has(p2), '新管线不能被旧标记覆盖');
});

test('资源生命周期：管线缓存只活在 shared 实例上（R-3 的作用域前提）', () => {
  // 一旦有人把 pipelineSDR*/pipelineHDR* 缓存到 controller 或 renderer，
  // 「重建实例 = 换掉全部管线」这个前提就没了，旧 device 的管线会被复用。
  for (const f of ['src/content/controller.js', 'src/content/renderers.js']) {
    const src = read(f);
    const leaked = src.match(/pipelineSDR|pipelineHDR/g);
    assert.equal(leaked, null, f + ' 里出现了管线缓存字段，缓存所有权必须留在 SharedVideoResources');
  }
  // 反向确认：shared 里确实有这四个字段（别把守卫写成永远为真）
  const shared = read('src/content/shared-resources.js');
  for (const field of ['pipelineSDRExt', 'pipelineHDRExt', 'pipelineSDRCopy', 'pipelineHDRCopy']) {
    assert.ok(shared.includes('this.' + field), 'shared 缺少管线字段 ' + field);
  }
});

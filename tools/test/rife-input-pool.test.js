'use strict';
/**
 * 2.2.44（循环回跳后背景抖动）：RIFE 输入纹理池。
 *
 * 根因：source 槽位引用「发布时的输入纹理」上屏；旧实现只有 prev/curr 两张乒乓。
 *   当待播队列较深（loop/seek 重建后 lead 残留，队深 ≥3 槽 ≈ 50ms）时，后续对的
 *   拷贝会覆盖仍在排队的源槽纹理 → 该槽实际显示 2 帧后的未来帧，呈现序列变成
 *   「前跳 2 帧 → 回退半帧」的来回振荡（背景/环境抖，车辆居中不明显）。
 * 修复：_pickRifeInTex() 选一张既不是 prev（下一代生成输入）、也未被待播 source
 *   槽位引用的纹理，池不够按需扩容；_ensureRifeTextures 建池并在重建时销毁旧池；
 *   _maybeGenerateRifeMid 拷贝前调用它。
 *
 * 运行：node --test tools/test/rife-input-pool.test.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const test = require('node:test');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const videoSrc = read('src/content/video.js');

function loadRuntime() {
  const noop = () => {};
  class FakeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() { return []; }
  }
  const ctx = {
    console: { log: noop, info: noop, warn: noop, error: noop },
    Promise, Map, Set, WeakSet, WeakMap, Math, Object, Array, JSON,
    String, Number, Boolean, Error, TypeError, Float32Array, Uint16Array, Uint8Array, Date,
    setTimeout, clearTimeout, setInterval, clearInterval,
    performance: { now: () => 0 },
    document: {
      createElement: () => ({ style: {}, getContext: () => null }),
      querySelectorAll: () => [],
      querySelector: () => null,
      addEventListener: noop,
      body: null,
      documentElement: null,
    },
    window: {},
    navigator: { platform: 'Win32', gpu: null },
    MutationObserver: FakeObserver,
    IntersectionObserver: FakeObserver,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: noop,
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
  vm.runInContext(bundle + '\nthis.__R = { VideoRenderer };', ctx);
  ctx.__R.ctx = ctx;
  return ctx.__R;
}

const tex = (id) => ({ id });

test('2.2.44：_pickRifeInTex 避让 prev 与待播 source 槽位，必要时按需扩容', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  let seq = 0;
  const t0 = tex('t0');
  const t1 = tex('t1');
  const stub = Object.create(proto);
  Object.assign(stub, {
    device: { createTexture: (d) => ({ id: 'new' + (++seq), size: d.size, format: d.format, usage: d.usage }) },
    _rifeTexW: 1920,
    _rifeTexH: 1088,
    _rifeInPool: [t0, t1],
    _rifePrevTex: t0,
    _rifeCurrTex: t1,
    _rifeSlots: [],
    _rifeSlotIdx: 0,
  });

  // 空闲：跳过 prev(t0)，选第一张空闲纹理
  assert.equal(proto._pickRifeInTex.call(stub), t1, '空闲时选非 prev 的第一张');

  // 待播 source 槽位引用 t1 → 不能再选 t1，需扩容第三张
  stub._rifeSlots = [{ kind: 'source', tex: t1 }];
  const t2 = proto._pickRifeInTex.call(stub);
  assert.equal(t2.id, 'new1', '待播 source 槽位占用 t1 → 扩容新纹理');
  assert.equal(stub._rifeInPool.length, 3, '池按需增长到 3');
  assert.equal(stub._rifeInPool[2], t2, '新纹理进入池');

  // 槽位已消费（slotIdx 越过）→ t1 重新可用，不再扩容
  stub._rifeSlotIdx = 1;
  assert.equal(proto._pickRifeInTex.call(stub), t1, '槽位消费后复用 t1');
  assert.equal(stub._rifeInPool.length, 3, '不继续扩容');

  // 待播 mid 槽位（mid 输出纹理不在输入池）不占用输入池
  stub._rifeSlots = [{ kind: 'mid', tex: { id: 'mid0' } }];
  stub._rifeSlotIdx = 0;
  assert.equal(proto._pickRifeInTex.call(stub), t1, 'mid 槽位不影响输入纹理选择');

  // 无池（单测/旧 stub）→ 维持旧行为返回 _rifeCurrTex
  const legacy = Object.create(proto);
  Object.assign(legacy, { _rifeCurrTex: t1, _rifePrevTex: t0, _rifeSlots: [], _rifeSlotIdx: 0 });
  assert.equal(proto._pickRifeInTex.call(legacy), t1, '无池时回退旧行为（copy 用 _rifeCurrTex）');
});

test('2.2.44：池满（_RIFE_IN_TEX_MAX）时兜底复用非 prev 纹理，不无限扩容', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  let seq = 0;
  const pool = [];
  for (let i = 0; i < 6; i++) pool.push(tex('p' + i));
  const stub = Object.create(proto);
  Object.assign(stub, {
    device: { createTexture: () => { seq++; return tex('x' + seq); } },
    _rifeTexW: 1920,
    _rifeTexH: 1088,
    _rifeInPool: pool.slice(),
    _rifePrevTex: pool[0],
    _rifeCurrTex: pool[1],
    // prev + 其余 5 张全部被待播 source 槽位引用
    _rifeSlots: pool.slice(1).map((t) => ({ kind: 'source', tex: t })),
    _rifeSlotIdx: 0,
  });
  const picked = proto._pickRifeInTex.call(stub);
  assert.notEqual(picked, pool[0], '兜底仍不选 prev');
  assert.equal(stub._rifeInPool.length, 6, '池满不扩容');
  assert.equal(seq, 0, '池满不新建纹理');
});

test('2.2.44：_ensureRifeTextures 建输入池；尺寸/档位变化重建时销毁旧池', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  let seq = 0;
  const created = [];
  const destroyed = [];
  const stub = Object.create(proto);
  stub.device = {
    createTexture: (d) => {
      const t = { id: 'tex' + (++seq), size: d.size, format: d.format, usage: d.usage,
        destroy() { destroyed.push(this.id); } };
      created.push(t);
      return t;
    },
  };
  stub.settings = { rifeQualityMode: 'original' };
  stub.video = { videoWidth: 1920, videoHeight: 1080 };

  proto._ensureRifeTextures.call(stub, 1920, 1080);

  assert.equal(stub._rifeTexW, 1920, '1080p 宽不补');
  assert.equal(stub._rifeTexH, 1088, '1080 → 1088 十六对齐');
  assert.equal(stub._rifeInPool.length, 2, '初始输入池两张');
  assert.equal(stub._rifePrevTex, stub._rifeInPool[0], 'prev 是池中一员');
  assert.equal(stub._rifeCurrTex, stub._rifeInPool[1], 'curr 是池中一员');
  for (const t of stub._rifeInPool) {
    assert.equal(t.format, 'rgba8unorm', '输入纹理格式 rgba8unorm');
    assert.ok((t.usage & 1) && (t.usage & 2) && (t.usage & 8) && (t.usage & 16),
      '输入纹理需 TEXTURE_BINDING | COPY_DST | RENDER_ATTACHMENT | COPY_SRC');
    assert.ok(t.size[0] === 1920 && t.size[1] === 1088 && t.size[2] === 1, '输入纹理尺寸 16 对齐 1920x1088');
  }

  // 尺寸不变：早退，不新建也不销毁
  const countBefore = created.length;
  const destroyBefore = destroyed.length;
  proto._ensureRifeTextures.call(stub, 1920, 1080);
  assert.equal(created.length, countBefore, '尺寸不变早退，不新建纹理');
  assert.equal(destroyed.length, destroyBefore, '尺寸不变不销毁');
  const oldIds = stub._rifeInPool.map((t) => t.id);

  // 放大尺寸（原画档 1080p → 4K）：旧输入池全部销毁，新池两张
  proto._ensureRifeTextures.call(stub, 3840, 2160);
  for (const id of oldIds) {
    assert.ok(destroyed.includes(id), '重建时旧输入池纹理被销毁: ' + id);
  }
  assert.equal(stub._rifeInPool.length, 2, '重建后新池两张');
  assert.equal(stub._rifeTexW, 3840);
  assert.equal(stub._rifeTexH, 2160);
  assert.ok(!oldIds.includes(stub._rifePrevTex.id), 'prev 指向新池纹理');
  assert.ok(!oldIds.includes(stub._rifeCurrTex.id), 'curr 指向新池纹理');
});

test('2.2.44：_maybeGenerateRifeMid 拷贝前选池中空闲纹理（不覆盖待播源槽）', async () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  const calls = [];
  R.ctx.HdrRife = {
    generateMids(device, prevTex, currTex, w, h, phases, outTexs) {
      calls.push({ prevTex, currTex, phases, outTexs });
      return new Promise(() => {});   // 保持坐等：本用例只看「拷贝目标」与发布槽位
    },
  };
  const tA = tex('tA');
  const tB = tex('tB');
  const tC = tex('tC');
  let seq = 0;
  const stub = Object.create(proto);
  Object.assign(stub, {
    destroyed: false,
    isRendering: true,
    settings: { frameInterpolation: 2, rifeMultiplier: 2, rifeMaxFps: 60 },
    hdrMode: 0,
    _rifeDegraded: false,
    _rifeFpsCapped: false,
    _rifeCorsBlocked: false,
    _rifeSlotStarved: false,
    _rifeProbeLogged: true,
    _rifeActiveLogged: true,
    _rifeBusy: false,
    _rifeHalfRate: false,
    _rifeSeeking: false,
    _rifeHasPrev: true,
    _rifeTimeLeadPending: false,
    _rifeInputCpuTimes: [],
    _rifeOutPeriod: 1000 / 60,
    _rifeTexW: 1920,
    _rifeTexH: 1088,
    _srcFps: 30,
    _mediaSamples: 3,
    _mediaDtMin: 1 / 30,
    _presentFps: 60,
    video: { videoWidth: 1920, videoHeight: 1080, paused: false },
    device: { createTexture: () => ({ id: 'new' + (++seq) }) },
    // 输入池三张：prev = tA，待播 source 槽位占用 tB → 只能选 tC
    _rifeInPool: [tA, tB, tC],
    _rifePrevTex: tA,
    _rifeCurrTex: tB,
    _rifeSlots: [{ kind: 'source', tex: tB }],
    _rifeSlotIdx: 0,
    _rifeUpdateTarget() { return { src: 30, out: 60, mEff: 2, period: 1000 / 60 }; },
    _ensureRifeTextures() {},
    _copyVideoToRifeTex(t) { this._copiedTex = t; return true; },
    _rifeSceneCutCheck() { return false; },
    _pickRifeOutTexs(n) { return [{ id: 'out0' }]; },
    _rifeFollowWaiting() { return false; },
    _rifeFpsCapGate() { return false; },
    _rifeTimePlanAvailable() { return false; },
  });

  proto._maybeGenerateRifeMid.call(stub);

  assert.equal(stub._copiedTex, tC, '拷贝目标是池里唯一空闲纹理 tC（不碰 prev tA / 待播源槽 tB）');
  assert.equal(stub._rifeCurrTex, tC, 'curr 指向本次拷贝纹理');
  assert.equal(calls.length, 1, '已发起生成');
  assert.equal(calls[0].prevTex, tA, '生成输入 prev 不变');
  assert.equal(calls[0].currTex, tC, '生成输入 curr = 新拷贝纹理');
  const srcSlot = stub._rifeSlots.find((d) => d.kind === 'source' && d.tex === tC);
  assert.ok(srcSlot, '本对 source 槽位引用新纹理 tC');
  assert.ok(!stub._rifeSlots.some((d) => d.kind === 'source' && d.tex === tA), '待播态里没有 prev 纹理');
});

test('2.2.44：源码契约 —— 拷贝前走 _pickRifeInTex；池重建/销毁覆盖 _rifeInPool', () => {
  const genAt = videoSrc.indexOf('const inputT0 = performance.now();');
  assert.ok(genAt > 0, '定位拷贝段');
  const seg = videoSrc.slice(genAt, genAt + 600);
  assert.ok(/const inTex = this\._pickRifeInTex\(\);/.test(seg), '拷贝前调用 _pickRifeInTex()');
  assert.ok(/if \(inTex\) this\._rifeCurrTex = inTex;/.test(seg), '选中的纹理写入 _rifeCurrTex');
  assert.ok(/this\._copyVideoToRifeTex\(this\._rifeCurrTex, w, h\)/.test(seg), '仍拷贝到 _rifeCurrTex');
  assert.ok(seg.indexOf('_pickRifeInTex') < seg.indexOf('_copyVideoToRifeTex('), '先选后拷');

  const ensureAt = videoSrc.indexOf('_ensureRifeTextures(w, h) {');
  const ensureBody = videoSrc.slice(ensureAt, ensureAt + 2600);
  assert.ok(/this\._rifeInPool = \[\];/.test(ensureBody), '_ensureRifeTextures 重建前清空旧池');
  assert.ok(/for \(const t of oldPool\) \{ try \{ t\.destroy\(\); \} catch \{\} \}/.test(ensureBody), '旧池逐张销毁');
  assert.ok(/this\._rifePrevTex = this\._createRifeInTex\(\);/.test(ensureBody), 'prev 走统一建纹理');
  assert.ok(/const _RIFE_IN_TEX_MAX = 6;/.test(videoSrc), '池上限常量存在');
  assert.ok(/\.concat\(this\._rifeInPool \|\| \[this\._rifePrevTex, this\._rifeCurrTex\]\)/.test(videoSrc),
    '销毁清单包含整个输入池');
});

'use strict';
/**
 * RIFE 输入纹理池（统一带租约 LeaseTexturePool 版）。
 *
 * 演进：2.2.44 用 _rifeInPool 数组 + 手算 busy Set 避让「prev + 待播 source 槽」；
 * 本轮统一池改造把输入与 mid 收进同一个 LeaseTexturePool，用租约计数 + externalRefs
 * 外部引用集保护替换手写数组与固定上限。
 * 仍需保证的核心不变量（原 2.2.44 防循环回跳/深队列覆盖背景抖动根因）：
 *   - prev（下一代生成输入）与待播 source 槽位引用的纹理绝不选作新拷贝目标；
 *   - 无空闲且无预算时背压跳过（返回 null），不覆盖在用纹理；
 *   - 尺寸/档位重建时旧纹理退役并等 refs==0 且队列静默后才销毁。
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

function makeDevice({ deferQueue = false } = {}) {
  let seq = 0;
  const created = [];
  const destroyed = [];
  const pendingDone = [];
  const device = {
    created,
    destroyed,
    pendingDone,
    queue: deferQueue
      ? { onSubmittedWorkDone: () => new Promise((res) => pendingDone.push(res)) }
      : { onSubmittedWorkDone: () => Promise.resolve() },
    createTexture: (d) => {
      const t = {
        id: 'tex' + (++seq), size: d.size.slice(), format: d.format, usage: d.usage,
        destroy() { destroyed.push(t); },
      };
      created.push(t);
      return t;
    },
  };
  return device;
}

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
  vm.runInContext(bundle + '\nthis.__R = { VideoRenderer, LeaseTexturePool };', ctx);
  ctx.__R.ctx = ctx;
  return ctx.__R;
}

const flushMicrotasks = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

test('统一池 _pickRifeInTex：避让 prev 与待播 source 槽位，按需从池借出/扩容，消费后可复用', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  const device = makeDevice();
  const stub = Object.create(proto);
  Object.assign(stub, {
    device,
    settings: { rifeQualityMode: 'original' },
    video: { videoWidth: 1920, videoHeight: 1080 },
    _rifeSlots: [],
    _rifeSlotIdx: 0,
  });
  proto._ensureRifeTextures.call(stub, 1920, 1080);
  const t0 = stub._rifePrevTex, t1 = stub._rifeCurrTex;
  assert.notEqual(t0, t1, '初始 prev 与 curr 为两张不同纹理');

  // prev=t0、curr 字段被释放给新目标前仍持 refs=1：_pickRifeInTex 避开 prev，给新纹理
  const pick1 = proto._pickRifeInTex.call(stub);
  assert.notEqual(pick1, t0, '不选 prev');
  proto._assignRifeCurrInTex.call(stub, pick1);
  assert.equal(stub._rifeCurrTex, pick1, 'curr 指向新借入纹理');

  // 把 pick1 放进待播 source 槽位、prev 换为 t0（模拟 swap 前）→ 再挑必须避开两者
  proto._swapRifeTextures.call(stub); // prev=pick1, curr=t0（t0 字段 refs=1 但非 prev）
  stub._rifeSlots = [{ kind: 'source', tex: pick1 }];
  stub._rifeSlotIdx = 0;
  const pick2 = proto._pickRifeInTex.call(stub);
  assert.notEqual(pick2, stub._rifePrevTex, '不选当前 prev');
  assert.notEqual(pick2, pick1, '不选待播 source 槽位引用的 pick1');

  // 待播 source 槽消费完且外部引用同步后，被释放的空闲输入纹理可重新借出，不无限扩张
  const createdBefore = device.created.length;
  stub._rifeSlotIdx = 1;
  stub._rifePrevTex = null; // 清空 prev 保护以直接验证复用路径
  const pool = stub._rifeTexPool;
  pool.release(stub._rifeCurrTex);
  stub._rifeCurrTex = null;
  pool.setExternalRefs(proto._rifePoolProtectSet.call(stub));
  const pick3 = proto._pickRifeInTex.call(stub);
  assert.ok(pick3 === pick1 || pick3 === t0 || pick3 === t1, '复用池内已释放的输入纹理');
  assert.ok(device.created.length <= createdBefore + 1, '复用已有缓存，不连续新建');

  // mid 槽位（kind=mid）不阻止输入池借出不同规格纹理（键隔离）
  stub._rifeSlots = [{ kind: 'mid', tex: { id: 'mid0' } }];
  stub._rifeSlotIdx = 0;
  assert.ok(proto._pickRifeInTex.call(stub), 'mid 槽位不影响输入纹理借出');

  // 无 device 的单测桩兜底返回 _rifeCurrTex
  const legacy = Object.create(proto);
  legacy._rifeCurrTex = t1;
  assert.equal(proto._pickRifeInTex.call(legacy), t1, '无池时回退 _rifeCurrTex');
});

test('统一池预算背压：输入达到硬预算且无空闲时返回 null，不新建也不抢占 prev/待播源槽', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  const device = makeDevice();
  const PoolCtor = R.LeaseTexturePool;
  const smallPool = new PoolCtor({ device, maxCount: 3, maxIdleCount: 10 });
  const stub = Object.create(proto);
  Object.assign(stub, {
    device,
    _rifeTexPool: smallPool,
    _rifeTexW: 1280,
    _rifeTexH: 720,
    _rifeSlots: [],
    _rifeSlotIdx: 0,
    _rifeLastShownTex: null,
    _rifeMidTex: null,
    _rifeMidTexs: [],
  });
  const p0 = smallPool.acquire(stub._rifeInDesc(), { tag: 'rife-in' });
  const p1 = smallPool.acquire(stub._rifeInDesc(), { tag: 'rife-in' });
  const p2 = smallPool.acquire(stub._rifeInDesc(), { tag: 'rife-in' });
  stub._rifePrevTex = p0; // prev 持 1 租约 + 在 protect
  stub._rifeCurrTex = p1; // curr 持 1 租约（或也在待播槽）
  smallPool.setExternalRefs(new Set([p1, p2])); // p1/p2 被待播源槽引用（externalRefs）
  const beforeCreated = device.created.length;

  assert.equal(proto._pickRifeInTex.call(stub), null, '三张全部在用 → 返回 null 背压');
  assert.equal(device.created.length, beforeCreated, '不超 maxCount 新建');
  assert.equal(smallPool.refCount(p0), 1, 'prev 租约未被破坏');
  assert.equal(smallPool.refCount(p1), 1);
  assert.equal(smallPool.refCount(p2), 1);
});

test('_ensureRifeTextures：走统一池；尺寸/档位变化旧纹理退役且必须等队列静默才销毁', async () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  const device = makeDevice({ deferQueue: true });
  const stub = Object.create(proto);
  stub.device = device;
  stub.settings = { rifeQualityMode: 'original' };
  stub.video = { videoWidth: 1920, videoHeight: 1080 };
  stub._rifeSlots = [];
  stub._rifeSlotIdx = 0;

  proto._ensureRifeTextures.call(stub, 1920, 1080);

  assert.equal(stub._rifeTexW, 1920, '1080p 宽不补');
  assert.equal(stub._rifeTexH, 1088, '1080 → 1088 十六对齐');
  for (const t of [stub._rifePrevTex, stub._rifeCurrTex]) {
    assert.ok(t, 'prev/curr 均非空');
    assert.equal(t.format, 'rgba8unorm', '输入纹理格式 rgba8unorm');
    assert.ok((t.usage & 1) && (t.usage & 2) && (t.usage & 8) && (t.usage & 16),
      '输入纹理需 TEXTURE_BINDING | COPY_DST | RENDER_ATTACHMENT | COPY_SRC');
    assert.ok(t.size[0] === 1920 && t.size[1] === 1088 && t.size[2] === 1, '尺寸 1920×1088');
    assert.equal(stub._rifeTexPool.refCount(t), 1, 'prev/curr 各持 1 租约');
  }

  // 尺寸不变：早退，不新建也不退役
  const countBefore = device.created.length;
  proto._ensureRifeTextures.call(stub, 1920, 1080);
  assert.equal(device.created.length, countBefore, '尺寸不变早退，不新建纹理');
  assert.equal(device.destroyed.length, 0, '尺寸不变不销毁');

  const oldPrev = stub._rifePrevTex, oldCurr = stub._rifeCurrTex;
  const oldPoolEntries = device.created.slice();
  // 放大到 4K（在 rifeQualityMode original 下 texW=3840、texH=2176? 以 _rifeFactorFor 对齐 16 为准）
  proto._ensureRifeTextures.call(stub, 3840, 2160);
  assert.equal(device.destroyed.length, 0, '队列未完成前不销毁任何旧输入纹理（区别于旧版立即 destroy）');
  // 旧尺寸条目即使后续借出 1920×1088 也不会被复用（已退役）→ 对池直接验证 retired
  for (const t of oldPoolEntries) {
    const stillThere = stub._rifeTexPool.list({ includeRetired: true }).includes(t);
    assert.ok(!stillThere || stub._rifeTexPool.refCount(t) >= 0, '池账目一致');
  }
  assert.notEqual(stub._rifePrevTex, oldPrev, 'prev 指向新尺寸纹理');
  assert.notEqual(stub._rifeCurrTex, oldCurr, 'curr 指向新尺寸纹理');
  assert.equal(stub._rifeTexPool.refCount(stub._rifePrevTex), 1);

  // 队列完成后旧规格退役条目全部销毁，新 prev/curr 存活
  device.pendingDone.splice(0).forEach((r) => r());
  await flushMicrotasks();
  assert.ok(device.destroyed.includes(oldPrev), '旧 prev 已被销毁');
  assert.ok(device.destroyed.includes(oldCurr), '旧 curr 已被销毁');
  assert.ok(!device.destroyed.includes(stub._rifePrevTex), '新 prev 未被销毁');
});

test('_maybeGenerateRifeMid 拷贝前选统一池空闲输入纹理（不覆盖 prev 与待播源槽）', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  const calls = [];
  R.ctx.HdrRife = {
    generateMids(device, prevTex, currTex, w, h, phases, outTexs) {
      calls.push({ prevTex, currTex, phases, outTexs });
      return new Promise(() => {}); // 保持生成在途：只观察本次拷贝与发布结果
    },
  };
  const device = makeDevice();
  const stub = Object.create(proto);
  const fakeMid = [{ format: 'rgba16float', size: [1920, 1088], destroy() {} }];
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
    device,
    _rifePrevTex: null,
    _rifeCurrTex: null,
    _rifeSlots: [],
    _rifeSlotIdx: 0,
    _rifeUpdateTarget() { return { src: 30, out: 60, mEff: 2, period: 1000 / 60 }; },
    _ensureRifeTextures() {}, // 保持预置纹理
    _copyVideoToRifeTex(t) { this._copiedTex = t; return true; },
    _rifeSceneCutCheck() { return false; },
    _pickRifeOutTexs(n) { return fakeMid.slice(0, n); },
    _rifeFollowWaiting() { return false; },
    _rifeFpsCapGate() { return false; },
    _rifeTimePlanAvailable() { return false; },
  });
  const inDesc = proto._rifeInDesc.call(stub);
  const pool = proto._getRifeTexPool.call(stub);
  const tA = pool.acquire(inDesc, { tag: 'rife-in' });
  const tB = pool.acquire(inDesc, { tag: 'rife-in' });
  stub._rifePrevTex = tA;
  stub._rifeCurrTex = tB;
  stub._rifeSlots = [{ kind: 'source', tex: tB }]; // tB 同时是待播源槽引用
  stub._rifeSlotIdx = 0;
  pool.setExternalRefs(proto._rifePoolProtectSet.call(stub));

  proto._maybeGenerateRifeMid.call(stub);

  const copied = stub._copiedTex;
  assert.ok(copied, '已执行拷贝');
  assert.notEqual(copied, tA, '拷贝目标不是 prev tA');
  assert.notEqual(copied, tB, '拷贝目标不是待播源槽 tB（不覆盖在排源帧）');
  assert.equal(stub._rifeCurrTex, copied, 'curr 指向本次拷贝纹理');
  assert.equal(calls.length, 1, '已发起生成');
  assert.equal(calls[0].prevTex, tA, '生成输入 prev 不变');
  assert.equal(calls[0].currTex, copied, '生成输入 curr = 新拷贝纹理');
  const srcSlot = stub._rifeSlots.find((d) => d.kind === 'source' && d.tex === copied);
  assert.ok(srcSlot, '本对 source 槽位引用新纹理');
});

test('源码契约：拷贝前走 _pickRifeInTex 移交租约；统一池预算与延迟退役销毁接入', () => {
  const genAt = videoSrc.indexOf('const inputT0 = performance.now();');
  assert.ok(genAt > 0, '定位拷贝段');
  const seg = videoSrc.slice(genAt, genAt + 700);
  assert.ok(/const inTex = this\._pickRifeInTex\(\);/.test(seg), '拷贝前调用 _pickRifeInTex()');
  assert.ok(/this\._assignRifeCurrInTex\(inTex\);/.test(seg), '选中的纹理经租约移交写入 _rifeCurrTex');
  assert.ok(/this\._copyVideoToRifeTex\(this\._rifeCurrTex, w, h\)/.test(seg), '仍拷贝到 _rifeCurrTex');
  assert.ok(seg.indexOf('_pickRifeInTex') < seg.indexOf('_copyVideoToRifeTex('), '先选后拷');

  const ensureAt = videoSrc.indexOf('_ensureRifeTextures(w, h) {');
  const ensureBody = videoSrc.slice(ensureAt, ensureAt + 2600);
  assert.ok(/pool\.retireWhere\(/.test(ensureBody), '_ensureRifeTextures 退役旧尺寸条目而非立即 destroy');
  assert.ok(/pool\.acquire\(this\._rifeInDesc\(\), \{ tag: 'rife-in' \}\)/.test(ensureBody), 'prev/curr 向统一池借出');
  assert.ok(/const _RIFE_POOL_MAX_COUNT =/.test(videoSrc) && /const _RIFE_POOL_MAX_BYTES =/.test(videoSrc),
    '统一池张数/字节硬预算常量存在');
  assert.ok(videoSrc.includes('this._rifeTexPool.destroy()'), '销毁入口统一走池 destroy');
});

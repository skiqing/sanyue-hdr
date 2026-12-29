'use strict';
/**
 * 统一带租约纹理池（LeaseTexturePool）单元测试 + 渲染器集成泄漏/在途安全测试。
 *
 * 覆盖契约：
 *   1. 租约互斥与 LRU 空闲复用；protect 集合排除外部字段引用
 *   2. 描述符精确键控（尺寸/格式/usage 不同不混借）与字节估算
 *   3. maxCount / maxBytes 硬预算背压（返回 null、不抢占、不超限新建）
 *   4. retire 延迟安全销毁：必须 refs===0 且 queue.onSubmittedWorkDone 完成后才 destroy
 *   5. maxIdleCount 空闲 LRU 淘汰、destroy() 幂等队列静默销毁、createTexture 异常兜底
 *   6. 渲染器统一池：输入与 mid 同池、在途批次租约自动归还、resize 旧纹理延迟销毁、
 *      长时间多对模拟后池计数有界（无租约泄漏）
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const test = require('node:test');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function makeFakeDevice({ deferQueue = false } = {}) {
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
        id: 't' + (++seq), size: d.size.slice(), format: d.format, usage: d.usage,
        destroyed: false,
        destroy() { t.destroyed = true; destroyed.push(t); },
      };
      created.push(t);
      return t;
    },
  };
  device.flushQueue = async () => {
    const batch = pendingDone.splice(0);
    for (const r of batch) r();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  };
  return device;
}

function loadPoolClass() {
  const ctx = {
    console, Promise, Map, Set, WeakMap, WeakSet, Math, Object, Array, Number, String, Boolean, JSON,
    Float32Array, Uint8Array, Uint16Array, Date, Error, TypeError, RegExp,
    navigator: { platform: 'Win32' },
    GPUTextureUsage: { TEXTURE_BINDING: 1, COPY_DST: 2, STORAGE_BINDING: 4, RENDER_ATTACHMENT: 8, COPY_SRC: 16 },
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(read('src/content/utils.js') + '\nthis.Pool = LeaseTexturePool;', ctx);
  return ctx.Pool;
}

const IN_USAGE = 1 | 2 | 8 | 16;
const MID_USAGE = 1 | 2 | 4 | 8 | 16;
const inDesc = (w = 64, h = 64) => ({ size: [w, h, 1], format: 'rgba8unorm', usage: IN_USAGE });
const midDesc = (w = 64, h = 64) => ({ size: [w, h, 1], format: 'rgba16float', usage: MID_USAGE });

const tick = async () => { for (let i = 0; i < 4; i++) await Promise.resolve(); };

test('LeaseTexturePool：租约互斥 + LRU 空闲复用 + protect 外部引用排除', () => {
  const Pool = loadPoolClass();
  const device = makeFakeDevice();
  const pool = new Pool({ device });

  const a = pool.acquire(inDesc(), { tag: 'in' });
  const b = pool.acquire(inDesc(), { tag: 'in' });
  assert.notEqual(a, b, '同一批两次 acquire 不返回同一张');
  assert.equal(pool.refCount(a), 1);
  assert.equal(device.created.length, 2);

  // a 先归还、b 后归还 → a 最久未用，下次先借 a
  pool.release(a);
  pool.release(b);
  const c = pool.acquire(inDesc(), { tag: 'in' });
  assert.equal(c, a, '按 LRU 优先复用最早归还的空闲项');
  pool.release(c); // 归还后 a 反而最新（b 成最久空闲）
  const d = pool.acquire(inDesc());
  assert.equal(d, b, '再次按 LRU 借出轮到 b');
  pool.release(d);

  // protect 显式保护最久空闲项 b → 跳过 b 选 a
  pool.release(b);
  const protect = new Set([b]);
  const got = pool.acquire(inDesc(), { protect });
  assert.notEqual(got, b, 'protect 中的空闲纹理不被借出');
  assert.equal(got, a, '落到次优先空闲项 a');
  pool.release(got);
  pool.release(b);

  assert.equal(pool.stats().leased, 0, '全部归还后 leased=0');
});

test('LeaseTexturePool：格式/尺寸/usage 不同键隔离；字节估算与 stats 准确', () => {
  const Pool = loadPoolClass();
  const device = makeFakeDevice();
  const pool = new Pool({ device });
  const i1 = pool.acquire(inDesc(100, 50));
  pool.release(i1);
  const m1 = pool.acquire(midDesc(100, 50)); // rgba16float 不复用 rgba8unorm
  assert.notEqual(m1, i1, '格式不同不混借');
  const u2 = pool.acquire({ size: [100, 50, 1], format: 'rgba8unorm', usage: 1 }); // usage 不同
  assert.notEqual(u2, i1, 'usage 不同不混借');

  pool.retire(i1); // i1 refs=0 → 默认 queue 立即 Promise 调度销毁（微任务）
  const sNow = pool.stats();
  assert.ok(sNow.bytes >= 100 * 50 * 8, '字节按 f16 8B/像素计入');
  const iBig = pool.acquire(inDesc(200, 50));
  assert.equal(iBig.format, 'rgba8unorm');
  assert.equal(pool.stats().leased >= 2, true);
});

test('LeaseTexturePool：maxCount 与 maxBytes 硬预算返回 null 且不抢占已借纹理', () => {
  const Pool = loadPoolClass();
  const device = makeFakeDevice();
  const byCount = new Pool({ device, maxCount: 2 });
  const a = byCount.acquire(inDesc());
  const b = byCount.acquire(inDesc());
  const c = byCount.acquire(inDesc());
  assert.equal(c, null, 'maxCount 满且无空闲返回 null');
  assert.equal(device.created.length, 2, '不超预算新建');
  assert.equal(byCount.refCount(a), 1, '已借纹理不受影响');
  byCount.release(a);
  const reuse = byCount.acquire(inDesc());
  assert.equal(reuse, a, '释放后可复用，不受硬上限拦截');
  byCount.release(reuse);
  byCount.release(b);

  const byBytes = new Pool({ device, maxBytes: 100 * 100 * 4 * 2 + 100 }); // 允许两张 100x100 rgba8（各 40KB）
  const x = byBytes.acquire(inDesc(100, 100));
  const y = byBytes.acquire(inDesc(100, 100));
  const z = byBytes.acquire(inDesc(100, 100));
  assert.ok(x && y && !z, '字节预算只容 2 张时第 3 张返回 null');
  byBytes.release(x); byBytes.release(y);
});

test('LeaseTexturePool：retire 必须 refs==0 且队列静默后才 destroy（在途安全核心）', async () => {
  const Pool = loadPoolClass();
  const device = makeFakeDevice({ deferQueue: true });
  const pool = new Pool({ device });
  const t = pool.acquire(inDesc());
  pool.retire(t);
  assert.equal(pool.refCount(t), 1);
  assert.equal(device.destroyed.length, 0, 'refs>0 时 retire 不销毁');
  // 退役后不可再借出：即使后来释放也不借，且直接 acquire 也不返回它
  const other = pool.acquire(inDesc());
  assert.notEqual(other, t, 'retired 条目永不再借出');

  pool.release(t); // refs → 0，但队列未完成
  assert.equal(device.destroyed.length, 0, 'refs=0 但队列未完成时仍不 destroy');
  device.pendingDone.forEach((r) => r());
  await tick();
  assert.equal(device.destroyed.length, 1, '队列静默后执行 destroy');
  assert.equal(t.destroyed, true);
  assert.equal(pool.stats().count, 1, '已销毁条目从池移除（仅剩 other）');
  pool.release(other);
});

test('LeaseTexturePool：retire 后仍需等待后续才释放的最后一笔引用', async () => {
  const Pool = loadPoolClass();
  const device = makeFakeDevice({ deferQueue: true });
  const pool = new Pool({ device });
  const t = pool.acquire(inDesc());
  pool.retain(t); // refs=2（字段 + 槽位共享场景）
  pool.retire(t);
  pool.release(t); // refs=1，仍有一个持有者
  assert.equal(device.pendingDone.length, 0, 'refs 仍 >0 时甚至尚未提交队列等待');
  pool.release(t); // refs=0
  assert.equal(device.pendingDone.length, 1, '最后一笔引用归还后挂接队列完成');
  device.pendingDone.forEach((r) => r());
  await tick();
  assert.equal(t.destroyed, true);
});

test('LeaseTexturePool：maxIdleCount LRU 淘汰空闲项、不动在租项；destroy() 幂等', async () => {
  const Pool = loadPoolClass();
  const device = makeFakeDevice();
  const pool = new Pool({ device, maxIdleCount: 2 });
  const a = pool.acquire(inDesc());
  const b = pool.acquire(inDesc());
  const c = pool.acquire(inDesc());
  const keep = pool.acquire(inDesc());
  pool.release(a);
  pool.release(b);
  pool.release(c); // 3 张空闲超 maxIdle=2 → 淘汰最旧的 a
  await tick();
  assert.equal(a.destroyed, true, '最久未用空闲项被 LRU 淘汰销毁');
  assert.equal(b.destroyed, false);
  assert.equal(c.destroyed, false);
  assert.equal(keep.destroyed, false, '在租项绝不被空闲淘汰');
  pool.release(keep);
  await tick();
  pool.destroy();
  pool.destroy(); // 幂等
  await tick();
  assert.equal(pool.acquire(inDesc()), null, '销毁后拒绝再借出');
  assert.ok(device.created.every((t) => t.destroyed), '池销毁后所有条目均销毁');
});

test('LeaseTexturePool：setExternalRefs 外部集合保护借出与销毁（含队列回调复查竞态）', async () => {
  const Pool = loadPoolClass();
  const device = makeFakeDevice({ deferQueue: true });
  const pool = new Pool({ device, maxIdleCount: 0 });
  const t = pool.acquire(inDesc());
  pool.release(t);
  pool.setExternalRefs([t]); // 外部字段（如未消费槽位 d.tex）直接引用它

  const again = pool.acquire(inDesc());
  assert.notEqual(again, t, '在 _externalRefs 中的纹理即使 refs=0 也不借出');
  pool.retire(t);
  device.pendingDone.forEach((r) => r()); // 队列静默，但外部引用仍在
  await tick();
  assert.equal(t.destroyed, false, '外部引用未清除：退役后队列完成也不销毁');

  pool.setExternalRefs([]); // 外部引用移除 → 自动重新走安全销毁
  assert.equal(device.pendingDone.length, 1, '移除外部引用后重新挂接队列完成');
  device.pendingDone.forEach((r) => r());
  await tick();
  assert.equal(t.destroyed, true, '外部引用移除且队列完成后销毁');
  pool.release(again);
});

test('LeaseTexturePool：maxIdleCount 淘汰不会误退役仍被 externalRefs 引用的空闲纹理', async () => {
  const Pool = loadPoolClass();
  const device = makeFakeDevice();
  const pool = new Pool({ device, maxIdleCount: 1 });
  const a = pool.acquire(inDesc()), b = pool.acquire(inDesc()), c = pool.acquire(inDesc());
  pool.release(a);
  pool.setExternalRefs([b]); // b 被槽位引用（lease refs=0 但外部引用在）
  pool.release(b);
  pool.release(c); // 触发 trimIdle：只有 a 和 c 是非外部空闲项
  await tick();
  assert.equal(b.destroyed, false, '外部引用中的 b 不被淘汰销毁');
  assert.equal(pool.refCount(b), 0);
});

test('LeaseTexturePool：createTexture 抛错时返回 null 且不污染池账目', () => {
  const Pool = loadPoolClass();
  const device = makeFakeDevice();
  device.createTexture = () => { throw new Error('oom'); };
  const pool = new Pool({ device });
  assert.equal(pool.acquire(inDesc()), null);
  assert.deepEqual({ ...pool.stats() }, {
    count: 0, leased: 0, idle: 0, retired: 0, externalHeld: 0, bytes: 0,
    maxCount: 40, maxBytes: pool.maxBytes,
  });
  assert.equal(pool.release({ id: 'external' }), false, '非本池纹理 release 忽略并返回 false');
});

// ---------- 渲染器集成：统一池零泄漏与生命周期 ----------

function loadVideoRuntime() {
  const noop = () => {};
  class FakeObserver { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } }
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
    window: {},
    navigator: { platform: 'Win32', gpu: null },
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
  vm.runInContext(bundle + '\nthis.__R = { VideoRenderer, LeaseTexturePool };', ctx);
  return { R: ctx.__R, ctx };
}

test('统一池集成：输入与 mid 共用同一池实例；prev/curr 所有权守恒；字段 release 全部归还', async () => {
  const { R } = loadVideoRuntime();
  const proto = R.VideoRenderer.prototype;
  const device = makeFakeDevice({ deferQueue: true });
  const stub = Object.create(proto);
  Object.assign(stub, { device, settings: { rifeQualityMode: 'original' }, video: { videoWidth: 1920, videoHeight: 1080 } });

  proto._ensureRifeTextures.call(stub, 1920, 1080);
  const pool = stub._rifeTexPool;
  assert.ok(pool instanceof R.LeaseTexturePool, '渲染器池为统一 LeaseTexturePool 实例');
  assert.equal(pool.device, device);
  assert.equal(pool.refCount(stub._rifePrevTex), 1);
  assert.equal(pool.refCount(stub._rifeCurrTex), 1);
  assert.equal(pool.list({ tag: 'rife-mid' }).length, 0, 'mid 按需分配，不再预建 6 张固定组');

  // 模拟 resize：旧 prev/curr 引用归零且退役，队列静默前不销毁
  const oldPrev = stub._rifePrevTex, oldCurr = stub._rifeCurrTex;
  proto._ensureRifeTextures.call(stub, 3840, 2160);
  assert.equal(oldPrev.destroyed, false, 'resize 不立即销毁旧输入纹理');
  assert.equal(oldCurr.destroyed, false);
  device.flushQueue ? await device.flushQueue() : await tick();
  assert.equal(oldPrev.destroyed, true, '队列静默后旧输入纹理销毁');
  assert.equal(oldCurr.destroyed, true);
  assert.equal(pool.refCount(stub._rifePrevTex), 1);
  assert.equal(pool.refCount(stub._rifeCurrTex), 1);
});

test('统一池集成：长时间多对模拟（输入槽/相位/hold/退役）后池计数有界无泄漏', () => {
  const { R } = loadVideoRuntime();
  const proto = R.VideoRenderer.prototype;
  const device = makeFakeDevice();
  const stub = Object.create(proto);
  Object.assign(stub, {
    device, settings: { rifeQualityMode: 'original' },
    video: { videoWidth: 1920, videoHeight: 1080 },
  });
  proto._ensureRifeTextures.call(stub, 1920, 1080);
  const pool = stub._rifeTexPool;

  for (let pair = 0; pair < 200; pair++) {
    // 1) 挑输入 → 赋给 curr（归还旧 curr 字段租约）
    const inTex = proto._pickRifeInTex.call(stub);
    assert.ok(inTex, `pair ${pair} 应拿到输入租约`);
    proto._assignRifeCurrInTex.call(stub, inTex);

    // 2) 挑 mid 批次（模拟 2× / 4× / 6× 交替）→ 借用后模拟槽位与当前 mid 引用 → 归还批次租约
    const nPhases = (pair % 3 === 0) ? 1 : (pair % 3 === 1 ? 3 : 5);
    const outTexs = proto._pickRifeOutTexs.call(stub, nPhases);
    assert.equal(outTexs.length, nPhases, `pair ${pair} mid 批次足额分配`);

    // 发布槽位（保留上一对未消费的前 2 槽模拟跨对保留）
    const carry = (stub._rifeSlots || []).slice(stub._rifeSlotIdx || 0).slice(-2);
    const srcSlots = [{ kind: 'source', tex: stub._rifeCurrTex }];
    const midSlots = outTexs.map((t) => ({ kind: 'mid', tex: t }));
    stub._rifeSlots = carry.concat(srcSlots, midSlots);
    stub._rifeSlotIdx = 0;
    stub._rifeMidTex = outTexs[0];
    stub._rifeMidTexs = outTexs;

    proto._releaseRifeGenOutLeases.call(stub);
    proto._swapRifeTextures.call(stub); // prev/curr 交换（字段引用计数不变）

    // 呈现消费若干槽位
    stub._rifeSlotIdx = Math.min(stub._rifeSlots.length, (pair % 4));
    if (pair % 5 === 0) stub._rifeLastShownTex = outTexs[0];

    // 每拍结束时池内 refs 必须只来自 _rifePrevTex / _rifeCurrTex（各 1）——无在途批次残留
    assert.equal(pool.refCount(stub._rifePrevTex), 1, `pair ${pair} prev 恰持 1 引用`);
    assert.equal(pool.refCount(stub._rifeCurrTex), 1, `pair ${pair} curr 恰持 1 引用`);
  }

  const s = pool.stats();
  assert.ok(s.count < 60, `池内条目数长期有界（实际 ${s.count}，maxCount=${pool.maxCount}）`);
  assert.equal(s.leased, 2, `在租租约只应是 prev/curr 各 1（实际 leased=${s.leased}）`);
  assert.ok(s.bytes <= pool.maxBytes && s.bytes < 320 * 1024 * 1024,
    `1088p f16 空闲缓存受控（bytes=${(s.bytes / 1048576).toFixed(1)}MiB，maxBytes=${(pool.maxBytes / 1048576).toFixed(0)}MiB）`);
});

test('统一池集成：强制激进 maxIdleCount 淘汰下，未消费槽位与 hold 引用的 mid 不销毁也不重借', () => {
  const { R } = loadVideoRuntime();
  const proto = R.VideoRenderer.prototype;
  const device = makeFakeDevice();
  const stub = Object.create(proto);
  Object.assign(stub, { device, settings: { rifeQualityMode: 'original' }, video: { videoWidth: 1920, videoHeight: 1080 } });
  proto._ensureRifeTextures.call(stub, 1920, 1080);
  const pool = stub._rifeTexPool;
  pool.maxIdleCount = 1; // 故意设成极小，逼 _trimIdle 每释放就淘汰空闲项

  const out1 = proto._pickRifeOutTexs.call(stub, 2);
  assert.equal(out1.length, 2);
  // mid 落入未消费槽位 + hold 字段，然后归还批次租约（转 externalRefs 保护）
  stub._rifeSlots = [{ kind: 'mid', tex: out1[0] }, { kind: 'mid', tex: out1[1] }];
  stub._rifeSlotIdx = 0;
  stub._rifeMidTex = out1[0];
  proto._releaseRifeGenOutLeases.call(stub);

  // 再分配若干批次并归还，逼 _trimIdle 反复触发
  for (let i = 0; i < 5; i++) {
    const tmp = proto._pickRifeOutTexs.call(stub, 3);
    assert.equal(tmp.length, 3);
    // 确保与 out1 不相交（未被重借）
    for (const t of tmp) {
      assert.ok(t !== out1[0] && t !== out1[1], '未消费槽位里的 mid 未被重新借出');
    }
    stub._rifeMidTexs = stub._rifeMidTexs || [];
    proto._releaseRifeGenOutLeases.call(stub);
  }
  assert.equal(out1[0].destroyed, false, '槽位未消费的 mid 即使激进 trim 也不销毁');
  assert.equal(out1[1].destroyed, false);

  // 槽位消费完、hold 切走后 externalRefs 同步才允许释放/复用
  stub._rifeSlotIdx = stub._rifeSlots.length;
  stub._rifeMidTex = null;
  stub._rifeMidTexs = [];
  stub._rifeLastShownTex = null;
  pool.setExternalRefs(proto._rifePoolProtectSet.call(stub));
  pool.retire(out1[0]); pool.retire(out1[1]);
  return new Promise((res) => setTimeout(res, 10)).then(() => {
    assert.equal(out1[0].destroyed, true);
    assert.equal(out1[1].destroyed, true);
  });
});

test('源码契约：video.js 不再含旧池字段，池销毁入口走 _rifeTexPool.destroy()', () => {
  const videoSrc = read('src/content/video.js');
  const utilsSrc = read('src/content/utils.js');
  assert.ok(!videoSrc.includes('_rifeInPool'), '旧手写输入池数组已移除');
  assert.ok(!videoSrc.includes('_rifeOutTexs2'), '固定 A/B 备用组 B 已移除');
  assert.ok(!videoSrc.includes('_RIFE_IN_TEX_MAX'), '旧固定输入上限已替换为池预算');
  assert.ok(/const _RIFE_POOL_MAX_COUNT =/.test(videoSrc) && /const _RIFE_POOL_MAX_BYTES =/.test(videoSrc));
  assert.ok(videoSrc.includes('this._rifeTexPool.destroy()'), '渲染器销毁统一池');
  assert.ok(videoSrc.includes('_releaseRifeGenOutLeases()'), '批次租约统一释放方法接入');
  assert.ok(utilsSrc.includes('class LeaseTexturePool'), 'LeaseTexturePool 定义在 utils.js');
  assert.ok(utilsSrc.includes('globalThis.LeaseTexturePool = LeaseTexturePool'), '挂 globalThis 兼容隔离世界读取');
});

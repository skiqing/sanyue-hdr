'use strict';
/**
 * 2.2.6：多视频/多尺寸并存回归（真实站点验收发现）。
 *
 * 背景：B 站等页面常同时存在多个 <video>（主视频 + 预览/小窗，尺寸不同）。
 * 旧实现 HdrRife 全局只保留唯一 rt 与唯一 _midTex：两种尺寸交替生成时，
 * 后一路会把前一路仍在渲染采样的 mid 纹理销毁，Dawn 报
 * 「Destroyed texture used in a submit」风暴 → 10s 内 >8 次报错 → RIFE 被
 * 熔断回退帧混合。
 *
 * 修复：
 *   - ensureRT 按 (device, 尺寸) 缓存最多 RT_CACHE_MAX 个运行时，按 LRU 延迟释放；
 *     同键单飞用 flight 表跟踪，不同尺寸并发初始化互不覆盖；
 *   - generateMid 接受调用方传入的 outTex（video.js 每渲染器自持 _rifeOutTex），
 *     未传时保持旧 ensureMidTex 行为；
 *   - 尺寸变化/销毁时旧纹理等队列静默后再 destroy。
 *
 * 运行：node --test tools/test/*.test.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const test = require('node:test');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '..', '..');
const rifeSrc = fs.readFileSync(path.join(ROOT, 'src/content/rife.js'), 'utf8');
const videoSrc = fs.readFileSync(path.join(ROOT, 'src/content/video.js'), 'utf8');

const GOOD_TUNE = {
  v4: true, coc: 4, slab: 12, wgx: 16, wgy: 8,
  s2: { v4: true, coc: 8, slab: 6, hoist: 'all' },
};
const MANIFEST = {
  'block0.convblock.0.0.weight': { shape: [96, 96, 3, 3], offset: 0 },
  'block0.conv0.0.0.weight': { shape: [48, 6, 3, 3], offset: 0 },
};
const flush = () => new Promise((r) => setTimeout(r, 0));

function makeDevice() {
  const createdTextures = [];
  return {
    features: new Set(['shader-f16', 'subgroups', 'timestamp-query']),
    __hdrAdapterInfo: { vendor: 'amd', architecture: 'rdna-2', device: '' },
    queue: { onSubmittedWorkDone: async () => {} },
    createTexture: (desc) => {
      const t = { desc, destroyed: false, destroy() { this.destroyed = true; } };
      createdTextures.push(t);
      return t;
    },
    __createdTextures: createdTextures,
  };
}

function makeCtx(createRTImpl) {
  const tuneCalls = [];
  const rtCalls = [];
  const ctx = {
    console: { info() {}, warn() {}, error() {}, log() {} },
    performance: { now: () => performance.now() },
    setTimeout,
    clearTimeout,
    document: { documentElement: { dataset: {} } },
    GPUTextureUsage: { TEXTURE_BINDING: 1, COPY_DST: 2, STORAGE_BINDING: 4, RENDER_ATTACHMENT: 8, COPY_SRC: 16 },
    chrome: { runtime: { getURL: (p) => 'ext://' + p }, storage: { local: undefined } },
    fetch: async (url) => {
      const s = String(url);
      if (s.endsWith('.bin')) return { ok: true, arrayBuffer: async () => new ArrayBuffer(16) };
      if (s.endsWith('.json')) return { ok: true, json: async () => MANIFEST };
      return { ok: false };
    },
    tuneConvRB: async (dev, opts) => {
      tuneCalls.push({ w: opts.w16, h: opts.h16 });
      return GOOD_TUNE;
    },
    createRT: async (dev, opts) => {
      rtCalls.push({ w: opts.w, h: opts.h });
      return createRTImpl(dev, opts);
    },
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(rifeSrc, ctx);
  return { HdrRife: ctx.HdrRife, rtCalls, tuneCalls };
}

test('多尺寸并存：两个网格各自建 RT、互不销毁、重复调用复用', async () => {
  const device = makeDevice();
  const rts = [];
  const { HdrRife, rtCalls } = makeCtx(async (dev, opts) => {
    const rt = { w: opts.w, h: opts.h, destroyed: false, destroy() { this.destroyed = true; }, runPair() {} };
    rts.push(rt);
    return rt;
  });
  const [a, b] = await Promise.all([
    HdrRife.ensureRT(device, 640, 368),
    HdrRife.ensureRT(device, 368, 368),
  ]);
  assert.ok(a && b, '两个尺寸都应初始化成功');
  assert.notEqual(a, b, '不同尺寸不能共用同一个 rt');
  assert.equal(a.w, 640); assert.equal(a.h, 368);
  assert.equal(b.w, 368); assert.equal(b.h, 368);
  assert.equal(rtCalls.length, 2, '每个尺寸各建一次');
  await flush();
  assert.equal(rts[0].destroyed, false, '两个 rt 都必须存活（旧全局单例会把前一个释放）');
  assert.equal(rts[1].destroyed, false);

  // 交错回来再取：都应命中缓存，不重建、不销毁
  const a2 = await HdrRife.ensureRT(device, 640, 368);
  const b2 = await HdrRife.ensureRT(device, 368, 368);
  assert.equal(a2, a); assert.equal(b2, b);
  assert.equal(rtCalls.length, 2, '多尺寸缓存命中不重建');
  assert.equal(rts[0].destroyed, false);
  HdrRife.destroy();
  assert.equal(rts[0].destroyed, true, 'destroy() 释放所有缓存实例');
  assert.equal(rts[1].destroyed, true);
});

test('同尺寸并发只初始化一次（同键单飞不被另一尺寸覆盖）', async () => {
  const device = makeDevice();
  let n = 0;
  const { HdrRife } = makeCtx(async (dev, opts) => {
    n++;
    await new Promise((r) => setTimeout(r, 10));
    return { w: opts.w, h: opts.h, destroy() {}, runPair() {} };
  });
  const [r1, r2, r3] = await Promise.all([
    HdrRife.ensureRT(device, 640, 368),
    HdrRife.ensureRT(device, 368, 368), // 不同尺寸并行
    HdrRife.ensureRT(device, 640, 368), // 同尺寸重复请求
  ]);
  assert.equal(n, 2, '同尺寸只建一次，不同尺寸各一次');
  assert.equal(r1, r3, '同尺寸并发返回同一实例');
  assert.notEqual(r1, r2);
});

test('RT 缓存容量 4 真 LRU：命中提位后最久未用项被淘汰并等队列静默后销毁', async () => {
  const device = makeDevice();
  const rts = [];
  const { HdrRife } = makeCtx(async (dev, opts) => {
    const rt = { w: opts.w, h: opts.h, bufferBytes: 1024, destroyed: false, destroy() { this.destroyed = true; } };
    rts.push(rt);
    return rt;
  });
  const sizes = [[640, 368], [368, 368], [320, 368], [512, 288]];
  for (const [w, h] of sizes) await HdrRife.ensureRT(device, w, h);
  // 触摸 rts[0]（提到最近使用末尾），顺序变为 rts[1], rts[2], rts[3], rts[0]
  await HdrRife.ensureRT(device, 640, 368);
  await HdrRife.ensureRT(device, 720, 416);
  await flush(); await flush();
  assert.equal(rts.length, 5);
  assert.equal(rts[1].destroyed, true, '最久未访问的 rts[1] 被淘汰释放（不是插入最早的 rts[0]）');
  assert.equal(rts[0].destroyed, false, '命中过的 rts[0] 因 LRU 提位保留');
  assert.equal(rts[2].destroyed, false);
  assert.equal(rts[3].destroyed, false);
  assert.equal(rts[4].destroyed, false);
  const keep = await HdrRife.ensureRT(device, 640, 368);
  assert.equal(keep, rts[0], '保留的实例仍命中缓存');
  assert.equal(rts.length, 5, '命中缓存不新建');
});

test('generateMid 优先写调用方自持 outTex；未传时回退全局 ensureMidTex', async () => {
  const device = makeDevice();
  const outSeen = [];
  const { HdrRife } = makeCtx(async () => ({
    destroy() {},
    pollStatic: null,
    runPairTimed(a, b, t, outTex) {
      outSeen.push(outTex);
      return { gpuMs: Promise.resolve(1.5) };
    },
    runPair() {},
  }));
  await HdrRife.ensureRT(device, 1280, 720);
  const g1 = await HdrRife.generateMid(device, {}, {}, 1280, 720);
  const texCount1 = device.__createdTextures.length;
  assert.equal(texCount1, 1, '未传 outTex 时走全局 ensureMidTex 创建');
  assert.equal(g1.mid, device.__createdTextures[0]);
  await g1.done;

  const own = { __own: true, destroy() {} };
  const g2 = await HdrRife.generateMid(device, {}, {}, 1280, 720, own);
  assert.equal(g2.mid, own, '返回调用方传入的纹理');
  assert.equal(outSeen[1], own, 'runPairTimed 写入调用方纹理');
  assert.equal(device.__createdTextures.length, texCount1, '传了 outTex 就不再创建全局 mid');
  await g2.done;
});

test('2.2.8 generateMids：一次多相位调用，outTexs 一一对应，优先时间戳 gpuMs', async () => {
  const device = makeDevice();
  const calls = [];
  const { HdrRife } = makeCtx(async () => ({
    destroy() {},
    pollStatic: null,
    runPairMultiTimed(a, b, ts, outTexs) {
      calls.push({ a, b, ts: [...ts], outTexs: [...outTexs] });
      return { gpuMs: Promise.resolve(7.5) };
    },
  }));
  await HdrRife.ensureRT(device, 1280, 720);
  const texs = [{ id: 1 }, { id: 2 }, { id: 3 }];
  const g = await HdrRife.generateMids(device, { a: 1 }, { b: 2 }, 1280, 720, [0.25, 0.5, 0.75], texs);
  assert.ok(g && g.mids, 'generateMids 返回 mids');
  assert.deepEqual([...g.mids.map((t) => t.id)], [1, 2, 3], 'outTexs 按相位一一对应');
  assert.equal(calls.length, 1, '一次多相位调用');
  assert.deepEqual(calls[0].ts, [0.25, 0.5, 0.75]);
  assert.deepEqual(calls[0].outTexs.map((t) => t.id), [1, 2, 3]);
  assert.equal(await g.done, 7.5, '时间戳 gpuMs 优先于墙钟');
});

test('2.2.8 generateMids：无计时多相位接口时回退 prepPair + 逐相位 runT', async () => {
  const device = makeDevice();
  const order = [];
  const { HdrRife } = makeCtx(async () => ({
    destroy() {},
    pollStatic: null,
    prepPair() { order.push('trunk'); },
    runT(t, outTex) { order.push('head:' + t + ':' + outTex.id); },
  }));
  await HdrRife.ensureRT(device, 1280, 720);
  const texs = [{ id: 'a' }, { id: 'b' }];
  const g = await HdrRife.generateMids(device, {}, {}, 1280, 720, [1 / 3, 2 / 3], texs);
  assert.ok(g && g.mids, '回退路径也返回 mids');
  assert.deepEqual(order, ['trunk', 'head:0.3333333333333333:a', 'head:0.6666666666666666:b'],
    'trunk 一次，随后每个相位各一个 head');
  const ms = await g.done;
  assert.ok(ms === null || typeof ms === 'number', 'done 解析为数值或 null');
});

test('源码锚点：video.js 每渲染器统一纹理池管理 RIFE mid/输入租约与销毁', () => {
  assert.ok(videoSrc.includes('this._rifeTexPool = null'), '渲染器初始化统一纹理池字段');
  assert.ok(videoSrc.includes('_getRifeTexPool() {'), '存在按 device 获取/创建池的入口');
  const at = videoSrc.indexOf('_ensureRifeTextures(w, h) {');
  assert.ok(at >= 0);
  const body = videoSrc.slice(at, videoSrc.indexOf('\n  }', at) + 3);
  assert.ok(/_rifeMidDesc\(\)/.test(videoSrc) && /GPUTextureUsage\.STORAGE_BINDING/.test(body) || /STORAGE_BINDING/.test(videoSrc),
    'mid 描述符含 STORAGE_BINDING');
  assert.ok(!/this\.device\.createTexture\(/.test(body), '不再绕开池直接 createTexture 预分配固定组');
  assert.ok(/pool\.retireWhere\(/.test(body), '尺寸变化时旧规格纹理退役交池处理');
  assert.ok(/this\._rifeMidTex = null;/.test(body), '尺寸变化后作废旧 mid 引用');
  assert.ok(videoSrc.includes('generateMid(this.device, prevTex, currTex, this._rifeTexW, this._rifeTexH, outTexs[0] || null)'),
    'generateMid 回退使用本批借出的 outTexs[0]');
  assert.ok(/this\._rifeTexPool\.destroy\(\)/.test(videoSrc), '销毁时统一池按队列静默释放全部 RIFE 纹理');
});

test('源码锚点：rife.js 多尺寸缓存/单飞/outTex 回退', () => {
  assert.ok(/const RT_CACHE_MAX = 4;/.test(rifeSrc));
  assert.ok(/let _rtCache = \[\];/.test(rifeSrc));
  assert.ok(/const _initFlights = \[\];/.test(rifeSrc));
  assert.ok(/function findCacheEntry\(device, key, touch = true\)/.test(rifeSrc), '缓存查找带 LRU touch');
  assert.ok(/async function generateMid\(device, prevTex, currTex, w, h, outTex\) \{/.test(rifeSrc));
  assert.ok(/const mid = outTex \|\| ensureMidTex\(device, w, h\);/.test(rifeSrc), 'outTex 优先，未传回退全局');
  assert.ok(/for \(const e of _rtCache\) drop\(e\.rt\);/.test(rifeSrc), 'destroy 释放全部缓存实例');
});

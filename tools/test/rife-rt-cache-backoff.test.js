'use strict';
/**
 * P0 缓存与退避治理回归（行为测试，不靠源码正则猜结果）：
 *   1. 失败退避按 (device, 尺寸键) 隔离：预热水位失败不拖累主尺寸/其他视频，30s 后该键独立重试；
 *   2. 真 LRU：findCachedRT 命中提位，淘汰的是最久未使用项而非插入最早项；
 *   3. 预热保护：仅预热（bg=true、未用于生成）的 RT 优先于前台在用 RT 被淘汰；
 *   4. 缓冲显存预算护栏：总 bufferBytes 超预算时按 LRU 继续淘汰；
 *   5. 并发不同尺寸初始化共享同一份权重 fetch（_weightFlight 去重）。
 *
 * 运行：node --test tools/test/rife-rt-cache-backoff.test.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const test = require('node:test');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '..', '..');
const rifeSrc = fs.readFileSync(path.join(ROOT, 'src/content/rife.js'), 'utf8');

const MANIFEST = {
  'block0.convblock.0.0.weight': { shape: [96, 96, 3, 3], offset: 0 },
  'block0.conv0.0.0.weight': { shape: [48, 6, 3, 3], offset: 0 },
};
const GOOD_TUNE = { v4: true, coc: 4, slab: 12, wgx: 16, wgy: 8 };
const flush = () => new Promise((r) => setTimeout(r, 0));

function makeDevice() {
  return {
    features: new Set(['shader-f16', 'subgroups', 'timestamp-query']),
    __hdrAdapterInfo: { vendor: 'amd', architecture: 'rdna-2', device: '' },
    queue: { onSubmittedWorkDone: async () => {} },
  };
}

function makeHarness({ failWhen, bufferBytes } = {}) {
  const clock = { t: 1000 };
  const calls = { fetch: 0, fetchUrls: [], rt: [], warnings: [] };
  const ctx = {
    console: {
      info() {}, log() {}, error() {},
      warn: (...a) => calls.warnings.push(a.map(String).join(' ')),
    },
    performance: { now: () => clock.t },
    setTimeout, clearTimeout,
    document: { documentElement: { dataset: {} } },
    GPUTextureUsage: { TEXTURE_BINDING: 1, COPY_DST: 2, STORAGE_BINDING: 4, RENDER_ATTACHMENT: 8, COPY_SRC: 16 },
    chrome: { runtime: { id: 'abcdef', getURL: (p) => 'ext://' + p }, storage: { local: undefined } },
    fetch: async (url) => {
      calls.fetch++;
      calls.fetchUrls.push(String(url));
      const s = String(url);
      if (s.endsWith('.bin')) return { ok: true, arrayBuffer: async () => new ArrayBuffer(16) };
      if (s.endsWith('.json')) return { ok: true, json: async () => MANIFEST };
      return { ok: false };
    },
    tuneConvRB: async () => GOOD_TUNE,
    createRT: async (dev, opts) => {
      calls.rt.push({ w: opts.w, h: opts.h });
      if (failWhen && failWhen(opts.w, opts.h)) throw new Error('mock createRT failure ' + opts.w + 'x' + opts.h);
      const rt = {
        w: opts.w, h: opts.h, bufferBytes: bufferBytes || 1024,
        destroyed: false, destroy() { this.destroyed = true; },
      };
      return rt;
    },
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(rifeSrc, ctx);
  return { HdrRife: ctx.HdrRife, clock, calls };
}

test('按键退避隔离：预热水位初始化失败只锁该尺寸 30s，主尺寸与其他 device 照常初始化', async () => {
  let fail960 = true;
  const h = makeHarness({ failWhen: (w) => w === 960 && fail960 });
  const dev = makeDevice();

  // 后台预热水位 960x544 失败
  h.HdrRife.prewarm(dev, 960, 544);
  for (let i = 0; i < 20; i++) await flush();
  const attempts960 = h.calls.rt.filter((c) => c.w === 960).length;
  assert.ok(attempts960 >= 1, '预热水位尝试过 createRT 并失败');
  assert.ok(h.calls.warnings.some((m) => m.includes('960x544') && m.includes('30s')), '告警注明具体尺寸键');

  // 退避窗口内同尺寸不再重试
  const rBlocked = await h.HdrRife.ensureRT(dev, 960, 544);
  assert.equal(rBlocked, null);
  assert.equal(h.calls.rt.filter((c) => c.w === 960).length, attempts960, '同键退避窗口内不重复 createRT');

  // 主尺寸 1920x1088 完全不受预热水位失败影响
  const mainRt = await h.HdrRife.ensureRT(dev, 1920, 1088);
  assert.ok(mainRt && mainRt.w === 1920, '主尺寸立即初始化成功，不被全局 30s 退避卡死');

  // 另一块 device 上的同尺寸 key 也不被这台 device 的失败记录拦截
  const dev2 = makeDevice();
  fail960 = false;
  const rOtherDev = await h.HdrRife.ensureRT(dev2, 960, 544);
  assert.ok(rOtherDev && rOtherDev.w === 960, '退避记录按 device 隔离');

  // 30s 后原 device 的 960x544 独立恢复重试
  fail960 = false;
  h.clock.t += 30001;
  const rRecovered = await h.HdrRife.ensureRT(dev, 960, 544);
  assert.ok(rRecovered && rRecovered.w === 960, '退避到期后该尺寸可自愈重试');
});

test('真 LRU：ensureRT 缓存命中提位，超容量时淘汰最久未访问而非最早创建', async () => {
  const h = makeHarness();
  const dev = makeDevice();
  const list = [];
  for (const w of [1280, 1200, 1120, 1040]) {
    const rt = await h.HdrRife.ensureRT(dev, w, 720);
    list.push(rt);
  }
  // 命中提位：访问第 0 个（w=1280），使其成为最近使用
  const hit = await h.HdrRife.ensureRT(dev, 1280, 720);
  assert.equal(hit, list[0], '命中返回同一实例');
  // 插入第 5 个尺寸 → 淘汰最久未用的 list[1]（1200），而不是创建最早的 list[0]
  await h.HdrRife.ensureRT(dev, 960, 720);
  await flush(); await flush();
  assert.equal(list[1].destroyed, true, '最久未使用的 1200 被淘汰');
  assert.equal(list[0].destroyed, false, '刚命中过的 1280 保留');
  assert.equal(h.calls.rt.length, 5, '缓存命中不重建 RT');
});

test('预热保护：前台活跃 RT 不被预热水位挤掉，仅预热未用项优先淘汰', async () => {
  const h = makeHarness();
  const dev = makeDevice();
  const mainA = await h.HdrRife.ensureRT(dev, 1920, 1088);
  const subB = await h.HdrRife.ensureRT(dev, 1280, 720);
  // 两个后台预热水位 C、D（从未被生成路径调用）
  h.HdrRife.prewarm(dev, 960, 544);
  h.HdrRife.prewarm(dev, 640, 368);
  for (let i = 0; i < 20; i++) await flush();
  assert.ok(h.HdrRife.isReady(dev, 960, 544) && h.HdrRife.isReady(dev, 640, 368), '两个预热水位已就绪');
  const cacheAfterPrewarm = await Promise.all([
    h.HdrRife.ensureRT(dev, 960, 544, { background: true }),
    h.HdrRife.ensureRT(dev, 640, 368, { background: true }),
  ]);
  const [preC, preD] = cacheAfterPrewarm;

  // 注意：上面两行 ensureRT(..., {background:true}) 为 touch=true 命中，顺序变为
  // [A, B, C, D]（C 在前 D 在后），C 仍是最早的 bg 项。
  // 再来一个前台新尺寸 E：应淘汰 bg 的 C，而不是主视频 A 或小窗 B。
  await h.HdrRife.ensureRT(dev, 480, 272);
  await flush(); await flush();
  assert.equal(preC.destroyed, true, '最早未使用的预热水位 C 优先淘汰');
  assert.equal(mainA.destroyed, false, '主视频前台运行时 A 存活');
  assert.equal(subB.destroyed, false, '第二路视频前台运行时 B 存活');
  assert.equal(preD.destroyed, false, '其余预热水位 D 本轮不淘汰');
  // 再插入一个前台尺寸 F：继续优先淘汰剩余的 bg 项 D
  await h.HdrRife.ensureRT(dev, 416, 240);
  await flush(); await flush();
  assert.equal(preD.destroyed, true, '第二个预热水位 D 随后淘汰');
  assert.ok(!mainA.destroyed && !subB.destroyed, '两个前台尺寸继续保留');
});

test('前台复用预热水位后升级为活跃项：即使 LRU 更老也不按纯预热淘汰', async () => {
  const h = makeHarness();
  const dev = makeDevice();
  const mainA = await h.HdrRife.ensureRT(dev, 1920, 1088);
  h.HdrRife.prewarm(dev, 960, 544);
  h.HdrRife.prewarm(dev, 640, 368);
  for (let i = 0; i < 20; i++) await flush();
  // 前台实际启用 C（bg → false），随后用 background 模式 touch D 使顺序为 [A, C(bg=false), D(bg=true)]
  // —— 此时 C 的 LRU 位置比 D 更老。
  const usedC = await h.HdrRife.ensureRT(dev, 960, 544);
  assert.ok(usedC, '前台命中预热实例');
  await h.HdrRife.ensureRT(dev, 640, 368, { background: true });
  // 插入 E 填满 4 槽 [A, C, D, E]；插入 F 触发第 5 项淘汰 → 若升级生效，D 因 bg=true 出局而非更老的 C
  await h.HdrRife.ensureRT(dev, 1280, 720);
  await h.HdrRife.ensureRT(dev, 512, 288);
  await flush(); await flush();
  const preD = h.HdrRife.isReady(dev, 640, 368);
  assert.equal(preD, false, '仍标记 bg=true 的 D 被淘汰（尽管 C 的 LRU 位置更老）');
  assert.equal(usedC.destroyed, false, '已升级为前台活跃项的 C 保留');
  assert.equal(mainA.destroyed, false, '主尺寸存活');
});

test('显存缓冲预算护栏：bufferBytes 总和超预算时按 LRU 淘汰到预算内', async () => {
  const MB = 1024 * 1024;
  const h = makeHarness({ bufferBytes: 150 * MB });
  const dev = makeDevice();
  const a = await h.HdrRife.ensureRT(dev, 1280, 720); // 150MB
  const b = await h.HdrRife.ensureRT(dev, 1200, 720); // 300MB
  await h.HdrRife.ensureRT(dev, 1120, 720);           // 450MB > 384MB → 淘汰 a
  await flush(); await flush();
  assert.equal(a.destroyed, true, '超出字节预算时淘汰最久未用项');
  assert.equal(b.destroyed, false, '预算内的近期项保留');
});

test('并发初始化去重：预热水位与主尺寸同时 ensureRT 只拉取一次权重 bin/json', async () => {
  const h = makeHarness();
  const dev = makeDevice();
  const [a, b] = await Promise.all([
    h.HdrRife.ensureRT(dev, 1920, 1088),
    h.HdrRife.ensureRT(dev, 1280, 720),
  ]);
  assert.ok(a && b);
  const binFetches = h.calls.fetchUrls.filter((u) => u.endsWith('.bin')).length;
  const jsonFetches = h.calls.fetchUrls.filter((u) => u.endsWith('.json')).length;
  assert.equal(binFetches, 1, '并发初始化共享 bin 请求（旧实现各拉一次 2.9MB）');
  assert.equal(jsonFetches, 1, '并发初始化共享 manifest 请求');
});

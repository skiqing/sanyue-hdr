'use strict';
/**
 * 2.2.2：RIFE 卷积内核自动调优（convTune）接入的行为测试。
 *
 * 被测对象是 src/content/rife.js 的 ensureRT → ensureConvTune：
 *   - 首次 (适配器, 模型, 网格) 调优一次，结果传给 createRT 并写入 chrome.storage.local
 *   - 同键只调一次（内存缓存）；新会话 / 新上下文命中持久化缓存，零等待
 *   - 损坏/越界/超 16KB shared 的缓存条目丢弃重调
 *   - 调优失败 / 超时 → 回退默认内核（不阻塞 RIFE），本会话不再重试
 *   - 设备无 subgroups 时 sg 变体降级（重新验算 shared 内存）
 *   - dataset.rifeTune='0' 禁用；条目数上限 8（淘汰最旧）
 *
 * 做法：vm 沙箱载入真实 rife.js，stub 掉 tuneConvRB / createRT / fetch / chrome。
 * 运行：node --test tools/test/*.test.js
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const test = require('node:test');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '..', '..');
const rifePath = path.join(ROOT, 'src/content/rife.js');
const rifeSrc = fs.readFileSync(rifePath, 'utf8');

const STORAGE_KEY = 'hdr_vision_rife_conv_tune';
const KEY_720 = 'amd:rdna-2|96x96|80x45';
// tuneConvRB 在本机 720p 上的真实返回形状（含 ms/s2.ms，sanitize 应剔除计时字段）
// 第 4 条优化后本机胜出的是 v4 内核（v2 缓存版本开始）
const GOOD_TUNE = {
  v4: true, coc: 4, slab: 12, wgx: 16, ms: 0.1127,
  s2: { v4: true, coc: 8, slab: 6, hoist: 'all', ms: 0.081 },
};

const MANIFEST = {
  'block0.convblock.0.0.weight': { shape: [96, 96, 3, 3], offset: 0 },
  'block0.conv0.0.0.weight': { shape: [48, 6, 3, 3], offset: 0 },
};

const plain = (x) => JSON.parse(JSON.stringify(x));
const flush = () => new Promise((r) => setTimeout(r, 0));

function makeStorage(initial) {
  const data = JSON.parse(JSON.stringify(initial || {}));
  const writes = [];
  return {
    data,
    writes,
    api: {
      get: async (key) => (key in data ? { [key]: data[key] } : {}),
      set: async (obj) => {
        writes.push(JSON.parse(JSON.stringify(obj)));
        Object.assign(data, JSON.parse(JSON.stringify(obj)));
      },
    },
  };
}

function makeDevice({ subgroups = true, info = { vendor: 'amd', architecture: 'rdna-2', device: '' } } = {}) {
  const features = new Set(['shader-f16', 'timestamp-query']);
  if (subgroups) features.add('subgroups');
  return {
    features,
    __hdrAdapterInfo: info,
    queue: { onSubmittedWorkDone: async () => {} },
  };
}

function makeCtx({ storage, tuneConvRB, createRT, dataset = {} } = {}) {
  const logs = [];
  const tuneCalls = [];
  const rtCalls = [];
  const ctx = {
    console: {
      info: (...a) => logs.push(['info', a.map(String).join(' ')]),
      warn: (...a) => logs.push(['warn', a.map(String).join(' ')]),
      error: (...a) => logs.push(['error', a.map(String).join(' ')]),
      log: (...a) => logs.push(['log', a.map(String).join(' ')]),
    },
    performance: { now: () => performance.now() },
    setTimeout,
    clearTimeout,
    document: { documentElement: { dataset } },
    chrome: {
      runtime: { getURL: (p) => 'ext://' + p },
      storage: { local: storage ? storage.api : undefined },
    },
    fetch: async (url) => {
      const s = String(url);
      if (s.endsWith('.bin')) return { ok: true, arrayBuffer: async () => new ArrayBuffer(16) };
      if (s.endsWith('.json')) return { ok: true, json: async () => MANIFEST };
      return { ok: false };
    },
    tuneConvRB: (dev, opts) => {
      tuneCalls.push({ dev, opts: plain({ ...opts, shouldStop: undefined }) });
      if (tuneConvRB) return tuneConvRB(dev, opts);
      return Promise.resolve(GOOD_TUNE);
    },
    createRT: async (dev, opts) => {
      rtCalls.push(plain({ ...opts, weightsBin: undefined, weightsManifest: undefined }));
      if (createRT) return createRT(dev, opts);
      return { __fake: true, opts, destroy() {}, runPair() {} };
    },
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(rifeSrc, ctx);
  return {
    HdrRife: ctx.HdrRife,
    ctx,
    logs,
    tuneCalls,
    rtCalls,
    hasLog: (kind, sub) => logs.some(([k, m]) => k === kind && m.includes(sub)),
  };
}

test('首次 ensureRT：调优一次、convTune 传给 createRT、写入 storage', async () => {
  const storage = makeStorage();
  const device = makeDevice();
  const h = makeCtx({ storage });
  const rt = await h.HdrRife.ensureRT(device, 1280, 720);
  assert.ok(rt && rt.__fake);
  assert.equal(h.tuneCalls.length, 1, '首次应调优一次');
  assert.equal(h.tuneCalls[0].dev, device);
  assert.deepEqual(plain(h.tuneCalls[0].opts), { ci: 96, co: 96, w16: 80, h16: 45, s2ci: 48 });
  assert.equal(h.rtCalls.length, 1);
  assert.deepEqual(h.rtCalls[0].convTune, {
    v4: true, coc: 4, slab: 12, wgx: 16,
    s2: { v4: true, coc: 8, slab: 6, hoist: 'all' },
  });
  assert.ok(h.hasLog('info', '首次调优') && h.hasLog('info', '已调优'), '应有首次调优/完成日志');
  await flush();
  const saved = storage.data[STORAGE_KEY];
  assert.ok(saved && saved.v === 3, '应写入带版本号的条目（当前 v3）');
  assert.deepEqual(saved.entries[KEY_720].tune, h.rtCalls[0].convTune);
  // 同键再调：命中内存缓存，不再调优 / 不再 createRT
  const rt2 = await h.HdrRife.ensureRT(device, 1280, 720);
  assert.equal(rt2, rt);
  assert.equal(h.tuneCalls.length, 1);
  assert.equal(h.rtCalls.length, 1);
});

test('新会话命中持久化缓存：零调优、零写入，createRT 仍拿到 convTune', async () => {
  const storage = makeStorage({
    [STORAGE_KEY]: { v: 3, entries: { [KEY_720]: { tune: GOOD_TUNE, at: Date.now(), ms: 5200 } } },
  });
  const h = makeCtx({ storage });
  const rt = await h.HdrRife.ensureRT(makeDevice(), 1280, 720);
  assert.ok(rt);
  assert.equal(h.tuneCalls.length, 0, '命中缓存不得再调优');
  assert.equal(h.rtCalls[0].convTune.coc, 4);
  assert.equal(h.rtCalls[0].convTune.v4, true);
  assert.ok(h.hasLog('info', '命中缓存'));
  assert.equal(storage.writes.length, 0, '命中缓存不应回写 storage');
});

test('损坏缓存（shared 内存超限）丢弃并重调', async () => {
  // coc4/slab20/wgx16/wgy8/w4 且非 sg：shared = 20*612*2 + 4*20*9*4 = 27360 > 16384
  const bad = { coc: 4, slab: 20, wgx: 16, wgy: 8, sg: false, w4: true, v2: true };
  const storage = makeStorage({
    [STORAGE_KEY]: { v: 3, entries: { [KEY_720]: { tune: bad, at: 1, ms: 1 } } },
  });
  const h = makeCtx({ storage });
  await h.HdrRife.ensureRT(makeDevice(), 1280, 720);
  assert.equal(h.tuneCalls.length, 1, '坏条目必须触发重调');
  assert.equal(h.rtCalls[0].convTune.slab, 12, '应使用新调优结果而非坏条目');
  await flush();
  assert.equal(storage.data[STORAGE_KEY].entries[KEY_720].tune.slab, 12);
});

test('调优抛错：回退默认内核继续初始化；本会话不再重试同键', async () => {
  const storage = makeStorage();
  let tuneCalls = 0;
  const h = makeCtx({
    storage,
    tuneConvRB: async () => { tuneCalls++; throw new Error('boom'); },
  });
  const device = makeDevice();
  const rt = await h.HdrRife.ensureRT(device, 1280, 720);
  assert.ok(rt, '调优失败不得让 ensureRT 失败');
  assert.equal(h.rtCalls[0].convTune, undefined, '失败时不应传 convTune');
  assert.ok(h.hasLog('warn', '调优失败'));
  await flush();
  assert.equal(storage.writes.length, 0, '失败不应写缓存');
  // destroy 后同键重建：内存里的失败标记仍生效，不再重试
  h.HdrRife.destroy();
  await h.HdrRife.ensureRT(device, 1280, 720);
  assert.equal(tuneCalls, 1, '同键失败本会话只尝试一次');
  assert.equal(h.rtCalls.length, 2);
  assert.equal(h.rtCalls[1].convTune, undefined);
});

test('dataset.rifeTune=0 禁用调优：直接默认内核', async () => {
  const storage = makeStorage();
  const h = makeCtx({ storage, dataset: { rifeTune: '0' } });
  await h.HdrRife.ensureRT(makeDevice(), 1280, 720);
  assert.equal(h.tuneCalls.length, 0);
  assert.equal(h.rtCalls[0].convTune, undefined);
  assert.ok(h.hasLog('info', '调优已禁用'));
});

test('调优超时（dataset.rifeTuneTimeout）：中止并回退默认内核', async () => {
  const storage = makeStorage();
  let stopped = false;
  const h = makeCtx({
    storage,
    dataset: { rifeTuneTimeout: '25' },
    tuneConvRB: (dev, opts) => new Promise((resolve) => {
      const tick = () => {
        if (opts.shouldStop && opts.shouldStop()) { stopped = true; resolve(null); return; }
        setTimeout(tick, 5);
      };
      tick();
    }),
  });
  const t0 = performance.now();
  const rt = await h.HdrRife.ensureRT(makeDevice(), 1280, 720);
  assert.ok(rt, '超时后仍应返回可用 RT');
  assert.equal(h.rtCalls[0].convTune, undefined);
  assert.ok(h.hasLog('warn', '调优超时'));
  assert.ok(performance.now() - t0 < 2000, '不应等到默认 30s 超时');
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(stopped, true, '超时后 tuneConvRB 应通过 shouldStop 收到中止信号');
  await flush();
  assert.equal(storage.writes.length, 0, '超时结果不缓存');
});

test('设备无 subgroups：sg 变体降级并重新验算 shared 内存', async () => {
  // 非 sg 版本 shared = 8*612*2 + 4*8*9*4 = 10944 ≤ 16384 → 可降级使用
  const tune = { coc: 4, slab: 8, wgx: 16, wgy: 8, sg: true, w4: true, v2: true };
  const h = makeCtx({ tuneConvRB: async () => tune });
  await h.HdrRife.ensureRT(makeDevice({ subgroups: false }), 1280, 720);
  assert.deepEqual(h.rtCalls[0].convTune, { coc: 4, slab: 8, sg: false, w4: true, v2: true, wgx: 16 });
  // coc4/slab12/wgx16/wgy8/w4 的 sg 变体（shared=14688）降级后 16416 > 16384 → 整条丢弃
  const h2 = makeCtx({
    tuneConvRB: async () => ({ coc: 4, slab: 12, wgx: 16, wgy: 8, sg: true, w4: true, v2: true }),
  });
  await h2.HdrRife.ensureRT(makeDevice({ subgroups: false }), 1280, 720);
  assert.equal(h2.rtCalls[0].convTune, undefined);
});

test('v4 条目：shared 超限丢弃重调；无 subgroups 设备仍保留 v4（不依赖广播）', async () => {
  // v4 coc4/slab20/wgx16/wgy8：shared = 20*18*18*4 = 25920 > 16384 → 丢弃重调
  const badV4 = { v4: true, coc: 4, slab: 20, wgx: 16, wgy: 8 };
  const storage = makeStorage({
    [STORAGE_KEY]: { v: 3, entries: { [KEY_720]: { tune: badV4, at: 1, ms: 1 } } },
  });
  const h = makeCtx({ storage });
  await h.HdrRife.ensureRT(makeDevice(), 1280, 720);
  assert.equal(h.tuneCalls.length, 1, '坏 v4 条目必须触发重调');
  assert.equal(h.rtCalls[0].convTune.v4, true);
  assert.equal(h.rtCalls[0].convTune.slab, 12);
  // 无 subgroups：v4 不是 sg 变体，不应被降级/丢弃
  const h2 = makeCtx({ tuneConvRB: async () => GOOD_TUNE });
  await h2.HdrRife.ensureRT(makeDevice({ subgroups: false }), 1280, 720);
  assert.deepEqual(h2.rtCalls[0].convTune, { v4: true, coc: 4, slab: 12, wgx: 16, s2: { v4: true, coc: 8, slab: 6, hoist: 'all' } });
  // 旧版本号（v2）缓存整体失效：重新调优（v3 加 conv0b v4 内核）
  const old = makeStorage({ [STORAGE_KEY]: { v: 2, entries: { [KEY_720]: { tune: GOOD_TUNE, at: 1, ms: 1 } } } });
  const h3 = makeCtx({ storage: old });
  await h3.HdrRife.ensureRT(makeDevice(), 1280, 720);
  assert.equal(h3.tuneCalls.length, 1, 'v2 缓存应失效（调优器/变体表变更）');
});

test('s2 v4 条目校验：超 shared 丢弃（回退 s2 默认）、wg/hoist 越界丢弃、旧 {coc,w4} 形状仍兼容', async () => {
  const mk = (s2) => ({
    v4: true, coc: 4, slab: 12, wgx: 16, s2,
  });
  // 16x8 wg + slab12：s2 布局放不下（12*33*33*4 = 52272 > 16384）→ s2 丢弃
  const hasS2 = async (s2) => {
    const h = makeCtx({ tuneConvRB: async () => mk(s2) });
    await h.HdrRife.ensureRT(makeDevice(), 1280, 720);
    return h.rtCalls[0].convTune.s2;
  };
  assert.equal(await hasS2({ v4: true, coc: 8, slab: 12, hoist: 'all', wgx: 16, wgy: 8 }), undefined);
  assert.equal(await hasS2({ v4: true, coc: 8, slab: 6, hoist: 'nope' }), undefined);
  assert.equal(await hasS2({ v4: true, coc: 8, slab: 6, hoist: 'all', wgx: 7, wgy: 8 }), undefined);
  assert.deepEqual(await hasS2({ v4: true, coc: 8, slab: 6, hoist: 'all' }),
    { v4: true, coc: 8, slab: 6, hoist: 'all' });
  // 非默认几何保留字段
  assert.deepEqual(await hasS2({ v4: true, coc: 8, slab: 6, hoist: 'ky', wgx: 16, wgy: 4 }),
    { v4: true, coc: 8, slab: 6, hoist: 'ky', wgx: 16, wgy: 4 });
  // 旧形状 { coc, w4 } 继续接受（未升级缓存/旧调优器）
  assert.deepEqual(await hasS2({ coc: 8, w4: true }), { coc: 8, w4: true });
  assert.deepEqual(await hasS2({ coc: 16 }), { coc: 16, w4: false });
});

test('无 chrome.storage 也能工作（本会话现调，不持久化）', async () => {
  const h = makeCtx({ storage: null });
  const rt = await h.HdrRife.ensureRT(makeDevice(), 1280, 720);
  assert.ok(rt);
  assert.equal(h.tuneCalls.length, 1);
  assert.equal(h.rtCalls[0].convTune.coc, 4);
});

test('缓存条目上限 8：超出按时间淘汰最旧', async () => {
  const storage = makeStorage();
  const h = makeCtx({ storage });
  const device = makeDevice();
  const widths = [1280, 1264, 1248, 1232, 1216, 1200, 1184, 1168, 1152, 1136];
  for (const w of widths) await h.HdrRife.ensureRT(device, w, 720);
  await flush();
  const entries = storage.data[STORAGE_KEY].entries;
  const keys = Object.keys(entries);
  assert.equal(keys.length, 8, '最多保留 8 条');
  assert.ok(!keys.some((k) => k.endsWith('|' + (1280 / 16) + 'x45')), '最旧的 1280 条目应被淘汰');
  assert.ok(keys.some((k) => k.endsWith('|' + (1136 / 16) + 'x45')), '最新条目应保留');
  assert.ok(keys.every((k) => k.startsWith('amd:rdna-2|96x96|')), '键含适配器与模型通道');
});

test('2.2.23 预热解耦：prewarm 后台单飞初始化，isReady 就绪后 ensureRT 复用之', async () => {
  const storage = makeStorage();
  let releaseTune;
  const tuneGate = new Promise((r) => { releaseTune = r; });
  let tuneStarted = 0;
  const h = makeCtx({
    storage,
    tuneConvRB: async () => { tuneStarted++; await tuneGate; return GOOD_TUNE; },
  });
  const device = makeDevice();
  const waitFor = async (cond, ms = 1000) => {
    const t0 = performance.now();
    while (!cond()) {
      if (performance.now() - t0 > ms) throw new Error('waitFor timeout');
      await new Promise((r) => setTimeout(r, 5));
    }
  };
  assert.equal(h.HdrRife.isReady(device, 1280, 720), false, '未初始化不就绪');
  const t0 = performance.now();
  assert.equal(h.HdrRife.prewarm(device, 1280, 720), false, '未就绪时发起后台初始化并返回 false');
  assert.ok(performance.now() - t0 < 200, 'prewarm 不得同步阻塞');
  await waitFor(() => tuneStarted === 1);
  assert.equal(h.HdrRife.isReady(device, 1280, 720), false, '调优未完成前不就绪');
  assert.equal(h.HdrRife.prewarm(device, 1280, 720), false, '在途重复调用仍返回 false');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(tuneStarted, 1, '预热单飞：重复 prewarm 不得重复发起调优');
  releaseTune();
  await waitFor(() => h.HdrRife.isReady(device, 1280, 720));
  assert.equal(h.HdrRife.prewarm(device, 1280, 720), true, '就绪后 prewarm 直接返回 true');
  const rt = await h.HdrRife.ensureRT(device, 1280, 720);
  assert.ok(rt && rt.__fake);
  assert.equal(h.tuneCalls.length, 1, 'ensureRT 应复用预热结果，不再调优');
  assert.equal(h.rtCalls.length, 1, '只建一次 RT');
  await flush();
  assert.ok(storage.data[STORAGE_KEY] && storage.data[STORAGE_KEY].v === 3, '预热调优结果照常持久化');
});

test('2.2.23 预热解耦：无 shader-f16 不发起预热；调优失败回退默认内核；权重失败按退避不重刷', async () => {
  const storage = makeStorage();
  const waitFor = async (cond, ms = 1000) => {
    const t0 = performance.now();
    while (!cond()) {
      if (performance.now() - t0 > ms) throw new Error('waitFor timeout');
      await new Promise((r) => setTimeout(r, 5));
    }
  };
  const h = makeCtx({ storage });
  const noF16 = { features: new Set(['timestamp-query']), __hdrAdapterInfo: { vendor: 'x', architecture: 'y' },
    queue: { onSubmittedWorkDone: async () => {} } };
  assert.equal(h.HdrRife.prewarm(noF16, 1280, 720), false);
  await flush();
  assert.equal(h.tuneCalls.length, 0, '无 shader-f16 不应启动调优');
  assert.equal(h.HdrRife.isReady(noF16, 1280, 720), false);

  let tuneCalls = 0;
  const h2 = makeCtx({
    storage,
    tuneConvRB: async () => { tuneCalls++; throw new Error('boom'); },
  });
  const dev = makeDevice();
  assert.equal(h2.HdrRife.prewarm(dev, 1280, 720), false);
  await waitFor(() => h2.HdrRife.isReady(dev, 1280, 720));
  assert.equal(tuneCalls, 1, '调优失败只尝试一次');
  assert.equal(h2.HdrRife.prewarm(dev, 1280, 720), true, '回退默认内核初始化成功后即就绪');
  assert.equal(h2.rtCalls.length, 1);
  assert.equal(h2.rtCalls[0].convTune, undefined, '失败时用默认内核');

  // 权重加载失败（ensureRT 抛错路径）：进入失败退避，退避期内 prewarm 不重复发起
  let fetchCalls = 0;
  const h3 = makeCtx({ storage });
  h3.ctx.fetch = async () => { fetchCalls++; return { ok: false }; };
  const dev3 = makeDevice();
  h3.HdrRife.prewarm(dev3, 1280, 720);
  await waitFor(() => fetchCalls >= 2);
  await new Promise((r) => setTimeout(r, 20));
  const before = fetchCalls;
  assert.equal(h3.HdrRife.prewarm(dev3, 1280, 720), false, '退避期内仍返回未就绪');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fetchCalls, before, '退避期内 prewarm 不得重复发起权重加载');
  assert.equal(h3.HdrRife.isReady(dev3, 1280, 720), false);
});

test('2.2.24 行为：tuneCompileLimit 按逻辑核数留出渲染余量（2~8 路封顶）', () => {
  const rt = fs.readFileSync(path.join(ROOT, 'src/content/rife-rt.js'), 'utf8');
  const m = rt.match(/function tuneCompileLimit\(hardwareConcurrency\) \{[\s\S]*?\n\}/);
  assert.ok(m, '找到 tuneCompileLimit');
  const ctx = {};
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(m[0] + '\nthis.f = tuneCompileLimit;', ctx);
  const f = ctx.f;
  assert.equal(f(12), 8, '12 线程 → 8 路（本机实测安全上限，留 ~1/3 核给渲染/合成/GPU 进程）');
  assert.equal(f(16), 8, '更多核仍封顶 8');
  assert.equal(f(8), 5, '8 线程 → 5 路');
  assert.equal(f(6), 4);
  assert.equal(f(4), 2, '4 线程 → 最低 2 路');
  assert.equal(f(2), 2);
  assert.equal(f(undefined), 2, '未知核数保守回退');
  assert.equal(f('abc'), 2);
  assert.equal(f(0), 2);
});

test('2.2.24 源码锚点：滑动窗口并发编译 + GPU 分块让出 + 预热闸解耦呈现', () => {
  const rt = fs.readFileSync(path.join(ROOT, 'src/content/rife-rt.js'), 'utf8');
  assert.ok(/function tuneCompileLimit\(hardwareConcurrency\)/.test(rt), '并发上限须按核数计算');
  assert.ok(/const TUNE_COMPILE_LIMIT = tuneCompileLimit\(/.test(rt));
  assert.ok(/const TUNE_GPU_CHUNK_MS = 20;/.test(rt), '单次 GPU 测量预算应为 20ms');
  assert.ok(/const compilePipelines = async \(items, gen\) => \{/.test(rt), '应使用滑动窗口并发编译');
  assert.ok(/pending\.size < TUNE_COMPILE_LIMIT/.test(rt) && /await Promise\.race\(pending\)/.test(rt),
    '任意一路完成即补位，不等整批栅栏');
  assert.ok(/if \(firstErr\) throw firstErr;/.test(rt), '编译失败须向上抛出');
  assert.ok(/if \(shouldStop && shouldStop\(\)\) return null; \/\/ 未完成编译的结果由各自回调丢弃/.test(rt),
    '中止信号在补位前检查');
  assert.ok(/if \(out\.some\(\(p\) => !p\)\) throw new Error\('pipeline pool incomplete'\)/.test(rt),
    '编完后校验全部管道就绪');
  assert.ok(/const pipes = await compilePipelines\(variants,/.test(rt), '主变体走并发池');
  assert.ok(/const s2p = await compilePipelines\(s2v,/.test(rt), 's2 变体走并发池');
  assert.ok(!/TUNE_COMPILE_BATCH/.test(rt) && !/yieldHost/.test(rt), '旧分批栅栏应已移除');
  assert.ok(/Math\.floor\(TUNE_GPU_CHUNK_MS \/ per\)/.test(rt), 'GPU 分块预算须按实测每变体耗时重算');
  assert.ok(/budget = Math\.max\(1, Math\.min\(16, Math\.floor\(TUNE_GPU_CHUNK_MS \/ per\)\)\);\n\s*await yieldTask\(\);/.test(rt),
    '每个测量块后须让出任务');
  assert.ok(/let s2src = null;/.test(rt) && /\[src, dst, wgt, wgt32, bias, alpha, s2src\]/.test(rt),
    's2src 纳入统一释放');
  assert.ok(/finally \{\n\s*releaseBuffers\(\);\n\s*\}/.test(rt), '缓冲区统一在 finally 释放');

  const rife = fs.readFileSync(path.join(ROOT, 'src/content/rife.js'), 'utf8');
  assert.ok(/function isReady\(device, w, h\)/.test(rife));
  assert.ok(/function prewarm\(device, w, h\)/.test(rife));
  assert.ok(/globalThis\.HdrRife = \{ ensureRT, generateMid, generateMids, destroy, prewarm, isReady/.test(rife));
  const video = fs.readFileSync(path.join(ROOT, 'src/content/video.js'), 'utf8');
  assert.ok(/&& !this\._rifeWarming/.test(video), '_rifePresentActive 预热期必须退回实时源帧');
  assert.ok(/R\.isReady\(this\.device, this\._rifeTexW, this\._rifeTexH\)/.test(video)
    && /R\.prewarm\(this\.device, this\._rifeTexW, this\._rifeTexH\)/.test(video));
  assert.ok(/if \(this\._rifeWarming\) \{\r?\n\s*this\._rifeWarming = false;\r?\n\s*this\._rifeWarmingAt = 0;\r?\n\s*this\._rifeHasPrev = false;/.test(video),
    '预热就绪后须清计时并从当前帧重建 prev');
});

test('源码锚点：controller 申请 subgroups/timestamp-query；tuneConvRB 支持 shouldStop', () => {
  const ctl = fs.readFileSync(path.join(ROOT, 'src/content/controller.js'), 'utf8');
  assert.ok(/if \(adapter\.features\.has\('subgroups'\)\) requiredFeatures\.push\('subgroups'\)/.test(ctl));
  assert.ok(/if \(adapter\.features\.has\('timestamp-query'\)\) requiredFeatures\.push\('timestamp-query'\)/.test(ctl));
  assert.ok(/__hdrAdapterInfo = this\._adapterInfo/.test(ctl), 'device 上应挂适配器身份');
  const rt = fs.readFileSync(path.join(ROOT, 'src/content/rife-rt.js'), 'utf8');
  assert.ok(/async function tuneConvRB\(device, \{ ci, co, w16, h16, s2ci, shouldStop \}\)/.test(rt));
  assert.ok(/shouldStop && shouldStop\(\)\) return null/.test(rt), '中止信号须有出口');
  assert.ok(/function wgslConvRBs2V4\(/.test(rt), 'conv0b v4 内核存在');
  assert.ok(/s2V4Shared\(v\.wgx \|\| 8, v\.wgy \|\| 8, v\.slab\)/.test(rt), 's2 调优器应校验 v4 共享内存');
});

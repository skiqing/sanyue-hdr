'use strict';
/**
 * 2026-12-22 立项排查：1080p 主网格（120×68）首次调优偶发 `tune.status='invalid'`。
 *
 * 根因：tuneConvRB 的 v4 内核族含 16×4 变体（大网格下 tile 更小、并行度更高，
 *   1080p 网格实测会胜出），但 sanitizeConvTune 的 wgy 白名单只允许 8/16，
 *   把合法胜者整条判无效 → ensureConvTune 静默回退默认内核（无 warn 日志）。
 *   720p 网格通常 wg16x8 胜出故多为 fresh；偶发一轮 wg16x4 胜出时也表现为
 *   gpuMs 异常翻倍（14.7/15.4ms）+ 缺「已调优」完成日志，同一根因。
 *
 * 覆盖：
 *   - v4 wg16x4 胜出：接受、传 createRT、status=fresh、描述含 wg16x4、写入缓存并可命中
 *   - v4 wg16x4 的 shared 上限仍生效（slab24 → 24*10*18*4=17280 > 16384 拒绝）
 *   - 非 v4 的 wgy=4 仍拒绝（白名单只对 v4 放开）
 *   - 无效结果有 warn 日志（不再静默），status 仍为 invalid 并回退默认内核
 *
 * 运行：node --test tools/test/rife-tune-v4-wg16x4.test.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const test = require('node:test');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const rifeSrc = read('src/content/rife.js');
const rtSrc = read('src/content/rife-rt.js');

const STORAGE_KEY = 'hdr_vision_rife_conv_tune';
const MANIFEST = {
  'block0.convblock.0.0.weight': { shape: [96, 96, 3, 3], offset: 0 },
  'block0.conv0.0.0.weight': { shape: [48, 6, 3, 3], offset: 0 },
};
const WIN_V4_WG16X4 = { v4: true, coc: 4, slab: 12, wgx: 16, wgy: 4, ms: 0.088 };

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
      return Promise.resolve(WIN_V4_WG16X4);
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
    logs,
    tuneCalls,
    rtCalls,
    hasLog: (kind, sub) => logs.some(([k, m]) => k === kind && m.includes(sub)),
  };
}

test('v4 wg16x4（1080p 120×68 胜者形状）：接受、传给 createRT、fresh、缓存可命中', async () => {
  const storage = makeStorage();
  const h = makeCtx({ storage });
  const device = makeDevice();
  const rt = await h.HdrRife.ensureRT(device, 1920, 1088);
  assert.ok(rt && rt.__fake);
  assert.equal(h.tuneCalls.length, 1);
  assert.deepEqual(plain(h.tuneCalls[0].opts), { ci: 96, co: 96, w16: 120, h16: 68, s2ci: 48 });
  assert.deepEqual(h.rtCalls[0].convTune, { v4: true, coc: 4, slab: 12, wgx: 16, wgy: 4 },
    'wg16x4 胜者必须通过校验并真正交给 createRT（修复前整条被丢弃回退默认内核）');
  const info = h.HdrRife.getRuntimeInfo(device, 1920, 1088);
  assert.equal(info.tune.status, 'fresh', '状态应为 fresh 而非 invalid');
  assert.ok(/v4 coc4\/slab12 · wg16x4/.test(info.tune.desc), '描述带 wg16x4: ' + info.tune.desc);
  assert.equal(h.hasLog('warn', '调优结果未通过校验'), false, '有效结果无告警');
  await flush();
  const saved = storage.data[STORAGE_KEY];
  assert.equal(saved.v, 3, '缓存格式版本不变');
  assert.deepEqual(saved.entries['amd:rdna-2|96x96|120x68'].tune,
    { v4: true, coc: 4, slab: 12, wgx: 16, wgy: 4 }, '持久化不含 ms');
  assert.deepEqual(plain(saved.entries['amd:rdna-2|96x96|120x68'].tune), h.rtCalls[0].convTune);

  // 新会话命中缓存：同一个 16×4 条目必须被 sanitize 接受（否则又回到重调/无效）
  const h2 = makeCtx({ storage });
  const rt2 = await h2.HdrRife.ensureRT(makeDevice(), 1920, 1088);
  assert.ok(rt2);
  assert.equal(h2.tuneCalls.length, 0, '命中缓存不再调优');
  assert.deepEqual(h2.rtCalls[0].convTune, { v4: true, coc: 4, slab: 12, wgx: 16, wgy: 4 });
  assert.equal(h2.HdrRife.getRuntimeInfo(makeDevice(), 1920, 1088).tune.status, 'cache');
});

test('v4 wg16x4 的 shared 上限仍生效：slab24 → 24*10*18*4=17280 > 16384 拒绝并告警', async () => {
  const bad = { v4: true, coc: 4, slab: 24, wgx: 16, wgy: 4, ms: 0.1 };
  const storage = makeStorage();
  const h = makeCtx({ storage, tuneConvRB: async () => bad });
  const device = makeDevice();
  const rt = await h.HdrRife.ensureRT(device, 1920, 1088);
  assert.ok(rt, '无效结果仍须回退默认内核并建好 RT');
  assert.equal(h.rtCalls[0].convTune, undefined, '超限结果不得传给 createRT');
  assert.equal(h.HdrRife.getRuntimeInfo(device, 1920, 1088).tune.status, 'invalid');
  assert.ok(h.hasLog('warn', '调优结果未通过校验'), '无效结果必须有 warn 日志（不再静默）');
  assert.ok(h.hasLog('warn', '"wgy":4'), '日志带候选参数便于定位');
  await flush();
  assert.equal(storage.writes.length, 0, '无效结果不写缓存');
});

test('wgy=4 白名单只对 v4 放开：非 v4 的 16×4 候选仍判无效', async () => {
  const bad = { coc: 4, slab: 12, wgx: 16, wgy: 4, ms: 0.1 };
  const h = makeCtx({ tuneConvRB: async () => bad });
  const device = makeDevice();
  const rt = await h.HdrRife.ensureRT(device, 1280, 720);
  assert.ok(rt);
  assert.equal(h.rtCalls[0].convTune, undefined, '非 v4 的 wgy=4 不得放行');
  assert.equal(h.HdrRife.getRuntimeInfo(device, 1280, 720).tune.status, 'invalid');
  assert.ok(h.hasLog('warn', '调优结果未通过校验'));
});

test('源码锚点：16×4 变体存在于调优表且 sanitize/runtime 约束一致', () => {
  assert.ok(/\{ v4: true, coc: 4, slab: 12, wgx: 16, wgy: 4 \}/.test(rtSrc),
    'tuneConvRB 的 v4 变体表含 16×4');
  // runtime 生成器按 wgx/wgy 参数化：workgroup_size(WGX, WGY, 1)、TH=wgy*2+2，无 8 的硬限制
  const genAt = rtSrc.indexOf('function wgslConvRBV4(');
  const gen = rtSrc.slice(genAt, rtSrc.indexOf('// convblock 权重打包（v4 内核）', genAt));
  assert.ok(/const WGX = \(tune && tune\.wgx\) \|\| 8, WGY = \(tune && tune\.wgy\) \|\| 8;/.test(gen));
  assert.ok(/@workgroup_size\(\$\{WGX\}, \$\{WGY\}, 1\)/.test(gen), 'workgroup_size 参数化');
  assert.ok(/const TH = OTH \+ 2;/.test(gen), 'TH 随 WGY 计算（WGY=4 → TH=10）');
  // 调优侧 shared() 与 sanitize 的 v4 公式一致（slab*TH*baseSp*4）
  assert.ok(/const th = wgy \* 2 \+ 2;/.test(rifeSrc), 'sanitize 的 TH 与生成器一致');
  assert.ok(/const baseSp = Math\.ceil\(\(wgx \* 2 \+ 3\) \/ 2\);/.test(rifeSrc),
    'sanitize 的 baseSp 与生成器一致');
  assert.ok(/const wgyOk = wgy === 8 \|\| wgy === 16 \|\| \(!!raw\.v4 && wgy === 4\);/.test(rifeSrc),
    'v4 允许 wgy=4');
  assert.ok(/RIFE 卷积内核调优结果未通过校验/.test(rifeSrc), '无效结果有可观测告警');
});

'use strict';
/**
 * 2.2.2：RIFE GPU 计时探针口径（generateMid → done 的 gpuMs）。
 *
 * 真机 53.8ms 的探针墙钟把同帧主管线、输入中转与队列积压都算了进去（实测
 * 积压 13.24ms 时探针 19.05ms）。现在 runPairTimed 用 pass 级时间戳夹住
 * RIFE 自己的 compute pass，done 优先解析为时间戳差值；墙钟仅作兜底：
 *   - 有时间戳读数 → 用时间戳（与墙钟延迟无关）
 *   - 时间戳读回失败/null → 回退墙钟
 *   - runtime 无 runPairTimed（旧运行库）→ runPair + 墙钟
 *   - dataset.rifeGpuProbe='wall' → 强制旧口径（逃逸阀）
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
const rtSrc = fs.readFileSync(path.join(ROOT, 'src/content/rife-rt.js'), 'utf8');

const GOOD_TUNE = { coc: 4, slab: 12, wgx: 16, wgy: 8, sg: true, w4: true, v2: true };
const MANIFEST = {
  'block0.convblock.0.0.weight': { shape: [96, 96, 3, 3], offset: 0 },
  'block0.conv0.0.0.weight': { shape: [48, 6, 3, 3], offset: 0 },
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeDevice() {
  return {
    features: new Set(['shader-f16', 'subgroups', 'timestamp-query']),
    __hdrAdapterInfo: { vendor: 'amd', architecture: 'rdna-2', device: '' },
    queue: { onSubmittedWorkDone: async () => {} },
    createTexture: (desc) => ({ desc, destroy() {} }),
  };
}

function makeCtx(createRTImpl, { dataset = {} } = {}) {
  const calls = { timed: 0, pair: 0, prep: 0, runT: 0 };
  const ctx = {
    console: { info() {}, warn() {}, error() {}, log() {} },
    performance: { now: () => performance.now() },
    setTimeout,
    clearTimeout,
    document: { documentElement: { dataset } },
    // rife.js 的 ensureMidTex 用到的全局常量
    GPUTextureUsage: { TEXTURE_BINDING: 1, COPY_DST: 2, STORAGE_BINDING: 4, RENDER_ATTACHMENT: 8, COPY_SRC: 16 },
    chrome: { runtime: { getURL: (p) => 'ext://' + p }, storage: { local: undefined } },
    fetch: async (url) => {
      const s = String(url);
      if (s.endsWith('.bin')) return { ok: true, arrayBuffer: async () => new ArrayBuffer(16) };
      if (s.endsWith('.json')) return { ok: true, json: async () => MANIFEST };
      return { ok: false };
    },
    tuneConvRB: async () => GOOD_TUNE,
    createRT: async (dev, opts) => createRTImpl(dev, opts, calls),
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(rifeSrc, ctx);
  return { HdrRife: ctx.HdrRife, calls };
}

test('generateMid 优先使用时间戳 gpuMs，不被墙钟积压污染', async () => {
  const device = makeDevice();
  // 模拟 40ms 积压：墙钟往返被拖长，但时间戳读数只有 2.07ms
  device.queue.onSubmittedWorkDone = async () => { await sleep(40); };
  const { HdrRife, calls } = makeCtx(() => ({
    destroy() {},
    runPairTimed() { calls.timed++; return { gpuMs: Promise.resolve(2.07) }; },
    runPair() { calls.pair++; },
  }));
  await HdrRife.ensureRT(device, 1280, 720);
  const g = await HdrRife.generateMid(device, {}, {}, 1280, 720);
  const ms = await g.done;
  assert.equal(ms, 2.07, 'done 应解析为时间戳差值而非墙钟');
  assert.equal(calls.timed, 1, '应调用 runPairTimed');
  assert.equal(calls.pair, 0, '有时间戳路径时不得再走 runPair');
});

test('时间戳读回失败（null）时回退墙钟', async () => {
  const device = makeDevice();
  device.queue.onSubmittedWorkDone = async () => { await sleep(30); };
  const { HdrRife, calls } = makeCtx(() => ({
    destroy() {},
    runPairTimed() { calls.timed++; return { gpuMs: Promise.resolve(null) }; },
    runPair() { calls.pair++; },
  }));
  await HdrRife.ensureRT(device, 1280, 720);
  const g = await HdrRife.generateMid(device, {}, {}, 1280, 720);
  const ms = await g.done;
  assert.ok(ms >= 25 && ms < 500, 'null 读数应回退墙钟，实际 ' + ms);
  assert.equal(calls.timed, 1);
  assert.equal(calls.pair, 0, 'runPairTimed 已内部执行 runPair，不应重复提交');
});

test('旧 runtime（无 runPairTimed）回退 runPair + 墙钟', async () => {
  const device = makeDevice();
  device.queue.onSubmittedWorkDone = async () => { await sleep(25); };
  const { HdrRife, calls } = makeCtx(() => ({
    destroy() {},
    runPair() { calls.pair++; },
  }));
  await HdrRife.ensureRT(device, 1280, 720);
  const g = await HdrRife.generateMid(device, {}, {}, 1280, 720);
  const ms = await g.done;
  assert.equal(calls.pair, 1);
  assert.ok(ms >= 20 && ms < 500, '无 runPairTimed 时应回退墙钟，实际 ' + ms);
});

test('dataset.rifeGpuProbe=wall 强制旧墙钟口径（逃逸阀）', async () => {
  const device = makeDevice();
  device.queue.onSubmittedWorkDone = async () => { await sleep(25); };
  const { HdrRife, calls } = makeCtx(() => ({
    destroy() {},
    runPairTimed() { calls.timed++; return { gpuMs: Promise.resolve(0.5) }; },
    runPair() { calls.pair++; },
  }), { dataset: { rifeGpuProbe: 'wall' } });
  await HdrRife.ensureRT(device, 1280, 720);
  const g = await HdrRife.generateMid(device, {}, {}, 1280, 720);
  const ms = await g.done;
  assert.equal(calls.timed, 0, '逃逸阀下不得走时间戳路径');
  assert.equal(calls.pair, 1);
  assert.ok(ms >= 20, '应回到墙钟口径（≥25ms 积压），实际 ' + ms);
});

test('源码锚点：runPairTimed 用 pass 级时间戳夹住 trunk 起 / head 止', () => {
  assert.ok(/function runPairTimed\(a, b, t, outTex\)/.test(rtSrc));
  assert.ok(/beginningOfPassWriteIndex: tsBegin\.idx/.test(rtSrc), 'trunk 起始时间戳');
  assert.ok(/endOfPassWriteIndex: tsEnd\.idx/.test(rtSrc), 'head 结束时间戳');
  assert.ok(/resolveQuerySet\(tqSet, 0, 2, tqResolve, 0\)/.test(rtSrc));
  assert.ok(/return \{ run, runMulti, prepPair, runT, runPair, runPairTimed,/.test(rtSrc), 'runPairTimed 暴露在 rt 上');
  assert.ok(/function gpuProbeWallMode\(\)/.test(rifeSrc));
  assert.ok(/rt\.runPairTimed\(prevTex, currTex, 0\.5, mid\)/.test(rifeSrc));
});

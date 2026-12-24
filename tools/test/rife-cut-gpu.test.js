'use strict';
/**
 * 2026-12-23：切镜检测 GPU 异步化（P0）测试。
 *
 * 背景：旧 _rifeSceneCutCheck 每源帧在主线程用 2D canvas drawImage(1080p) +
 *   getImageData 同步回读 64×36 缩略图（实测 p50 4.3ms / p99 24–25ms），周期性
 *   拖慢主线程并把 rAF 节拍打成 25–30ms + 4–8ms 成对（约 133ms 一次），快速
 *   摇镜时表现为周期性微顿。新路径：compute shader 在 RIFE 输入纹理上算
 *   64×36 统计 → 32B storage buffer → 异步 mapAsync 读回，不阻塞主线程。
 *
 * 覆盖：
 *   - _rifeCutVerdictFromStats：与 CPU 判据同阈值（硬切 / 闪光 / 局部变化）
 *   - _rifeCutSubmitGpu：惰性异步建管线、丢帧守卫、compute+copy+mapAsync 调用、
 *     字节数/工作组数、结论回传、读回超时 fail-open、初始化失败回退
 *   - _maybeGenerateRifeMid 异步合并：先发槽位与生成，回填前等判定；cut 时丢弃
 *     mid、占位标 cut、换 prev、不触发同步 CPU 检测；非 cut 正常回填
 *   - 源码锚点：默认热路径无同步 canvas 回读
 *
 * 运行：node --test tools/test/rife-cut-gpu.test.js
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
  const logs = [];
  const noop = () => {};
  class FakeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() { return []; }
  }
  const ctx = {
    console: {
      info: (...a) => logs.push(['info', a.map(String).join(' ')]),
      warn: (...a) => logs.push(['warn', a.map(String).join(' ')]),
      error: (...a) => logs.push(['error', a.map(String).join(' ')]),
      log: noop,
    },
    Promise, Map, Set, WeakSet, WeakMap, Math, Object, Array, JSON,
    String, Number, Boolean, Error, TypeError, Float32Array, Uint32Array, Uint16Array,
    Uint8Array, Uint8ClampedArray, ArrayBuffer, DataView, Date,
    setTimeout, clearTimeout, setInterval, clearInterval,
    performance: { now: () => 0 },
    document: {
      documentElement: { dataset: {} },
      createElement: (tag) => {
        if (tag !== 'canvas') return { style: {}, getContext: () => null };
        return {
          width: 0, height: 0,
          getContext: () => ({
            drawImage() { ctx.__cutState.draws++; },
            getImageData: () => ({ data: ctx.__cutState.frame }),
          }),
        };
      },
      querySelectorAll: () => [],
      querySelector: () => null,
      addEventListener: noop,
      body: null,
    },
    window: {},
    navigator: { platform: 'Win32', gpu: null },
    MutationObserver: FakeObserver,
    IntersectionObserver: FakeObserver,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: noop,
    GPUBufferUsage: { UNIFORM: 1, COPY_DST: 2, COPY_SRC: 4, STORAGE: 8, MAP_READ: 16 },
    GPUShaderStage: {},
    GPUMapMode: { READ: 1 },
    GPUTextureUsage: { TEXTURE_BINDING: 1, COPY_DST: 2, STORAGE_BINDING: 4, RENDER_ATTACHMENT: 8, COPY_SRC: 16 },
    VideoFrame: class { close() {} },
    __cutState: { frame: null, draws: 0 },
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  const bundle = [
    '../shared/settings-schema.js', 'core.js', 'shaders.js', 'utils.js', 'tone-lut.js',
    'shared-resources.js', 'base.js', 'video.js',
  ].map((name) => read('src/content/' + name)).join('\n');
  vm.runInContext(bundle + '\nthis.__R = { VideoRenderer };', ctx);
  ctx.__R.ctx = ctx;
  ctx.__R.logs = logs;
  return ctx.__R;
}

const flush = () => new Promise((r) => setTimeout(r, 0));

// ---- 按 WGSL 同口径算 8×u32 统计缓冲（64×36 网格，每格 4×4 点采样）----
const W = 64, H = 36;
function gpuStatsFromFrames(a, b) {
  const sum = new Uint32Array(8);
  for (let cy = 0; cy < H; cy++) {
    for (let cx = 0; cx < W; cx++) {
      let ar = 0, ag = 0, ab = 0, br = 0, bg = 0, bb = 0;
      for (let sy = 0; sy < 4; sy++) {
        for (let sx = 0; sx < 4; sx++) {
          const ix = Math.min(W - 1, Math.floor(cx + (sx + 0.5) / 4));
          const iy = Math.min(H - 1, Math.floor(cy + (sy + 0.5) / 4));
          const i = (iy * W + ix) * 4;
          ar += a[i]; ag += a[i + 1]; ab += a[i + 2];
          br += b[i]; bg += b[i + 1]; bb += b[i + 2];
        }
      }
      const A = [ar * 255 / 16 / 255, ag * 255 / 16 / 255, ab * 255 / 16 / 255].map((v) => v);
      const Bv = [br * 255 / 16 / 255, bg * 255 / 16 / 255, bb * 255 / 16 / 255];
      // 上面除以 255 又乘 255 等价于原值平均（帧数据 0..255）
      const d = (Math.abs(Bv[0] - A[0]) + Math.abs(Bv[1] - A[1]) + Math.abs(Bv[2] - A[2])) / 3;
      sum[0] += Math.round(d * 16);
      if (d > 30) sum[1] += 1;
      const ya = (77 * Math.round(A[0]) + 150 * Math.round(A[1]) + 29 * Math.round(A[2])) >> 8;
      const yb = (77 * Math.round(Bv[0]) + 150 * Math.round(Bv[1]) + 29 * Math.round(Bv[2])) >> 8;
      sum[2] += ya; sum[3] += yb;
      sum[4] += ya * ya; sum[5] += yb * yb; sum[6] += ya * yb;
      sum[7] += 1;
    }
  }
  return sum;
}

function mkFrame(kind) {
  const a = new Uint8ClampedArray(W * H * 4);
  let seed = kind === 'B' ? 99991 : (kind === 'C' ? 424242 : 12345);
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      let r, g, b;
      if (kind === 'A') {
        r = (Math.sin(x * 0.2) + 1) * 100;
        g = (Math.cos(y * 0.3) + 1) * 100;
        b = (Math.sin((x + y) * 0.15) + 1) * 100;
      } else if (kind === 'flashA') {
        r = (Math.sin(x * 0.2) + 1) * 100 + 40;
        g = (Math.cos(y * 0.3) + 1) * 100 + 40;
        b = (Math.sin((x + y) * 0.15) + 1) * 100 + 40;
      } else if (kind === 'invert') {
        r = 255 - (Math.sin(x * 0.2 + 1.2) + 1) * 100;
        g = 255 - (Math.cos(y * 0.3 + 0.8) + 1) * 100;
        b = 255 - (Math.sin((x - y) * 0.25) + 1) * 100;
      } else {
        r = Math.floor(rnd() * 255);
        g = Math.floor(rnd() * 255);
        b = Math.floor(rnd() * 255);
      }
      a[i] = r; a[i + 1] = g; a[i + 2] = b; a[i + 3] = 255;
    }
  }
  return a;
}

function makeStub(R, overrides) {
  const stub = Object.create(R.VideoRenderer.prototype);
  Object.assign(stub, {
    settings: { frameInterpolation: 2, rifeQualityMode: '1080p', rifeMultiplier: 2, rifeMaxFps: 60 },
    video: { videoWidth: 1920, videoHeight: 1080, paused: false, ended: false, readyState: 4, playbackRate: 1 },
    destroyed: false,
    isRendering: true,
    hdrMode: 0,
    _srcFps: 30,
    _mediaSamples: 3,
    _mediaDtMin: 1 / 30,
    _presentFps: 60,
    _rifeTexW: 1920,
    _rifeTexH: 1088,
    _rifeContentW: 1920,
    _rifeContentH: 1080,
    _rifePrevTex: null,
    _rifeCurrTex: null,
    _rifeHasPrev: true,
    _rifeSlots: [],
    _rifeSlotIdx: 0,
    _rifeMidTexs: [],
    _rifeOutCarry: 0,
    _rifePairReady: false,
    _rifePairTexB: null,
    _rifeLastShownTex: null,
    _rifeActiveLogged: true,
    _rifeInputCpuTimes: [],
    _rifeOutPeriod: 1000 / 60,
    _rifeCutPrevMt: 1 / 30,
    _rifeSrcMt: 2 / 30,
    _rifeUpdateTarget() { return { src: 30, out: 60, mEff: 2, period: 1000 / 60 }; },
    _ensureRifeTextures() {},
    _copyVideoToRifeTex(tex) { this._copiedTex = tex; return true; },
    _rifeSceneCutCheck() { this._cpuChecks = (this._cpuChecks || 0) + 1; return false; },
    _pickRifeOutTexs(n) { return [{ id: 'out0' }, { id: 'out1' }].slice(0, n); },
    _rifeFollowWaiting() { return false; },
    _rifeFpsCapGate() { return false; },
  }, overrides || {});
  return stub;
}

function makeFakeTex(id) {
  return { id, createView() { return { id, view: true }; } };
}

function makeFakeDevice(opts = {}) {
  const calls = { shader: '', submit: 0, dispatch: [], copy: 0, clear: 0, mapAsync: 0, bindGroup: 0, pipe: null };
  const makeBuf = (desc) => {
    const u32 = new Uint32Array(Math.max(1, Math.floor(desc.size / 4)));
    return {
      size: desc.size, usage: desc.usage, _u32: u32, destroyed: false,
      mapAsync() {
        calls.mapAsync++;
        if (opts.mapNever) return new Promise(() => {});
        if (opts.mapReject) return Promise.reject(new Error('map failed'));
        return Promise.resolve();
      },
      getMappedRange() { return u32.buffer; },
      unmap() {},
      destroy() { this.destroyed = true; },
    };
  };
  const device = {
    createShaderModule(desc) { calls.shader = desc.code; return { code: desc.code }; },
    createComputePipelineAsync(desc) {
      calls.pipe = desc;
      if (opts.pipeReject) return Promise.reject(new Error('shader compile failed'));
      return Promise.resolve({ getBindGroupLayout() { return { layout: true }; } });
    },
    createBuffer(desc) { return makeBuf(desc); },
    createBindGroup(desc) { calls.bindGroup++; return { desc }; },
    createCommandEncoder() {
      return {
        clearBuffer(buf, off, size) { calls.clear++; },
        beginComputePass() {
          return {
            setPipeline(p) { calls.pipeline = p; },
            setBindGroup(i, bg) { calls.bg = bg; },
            dispatchWorkgroups(x, y, z) { calls.dispatch.push([x, y, z]); },
            end() {},
          };
        },
        copyBufferToBuffer(src, so, dst, doff, size) {
          calls.copy++;
          if (src && src._u32 && dst && dst._u32) {
            dst._u32.set(src._u32.subarray(0, Math.min(src._u32.length, Math.floor(size / 4))));
          }
        },
        finish() { return { done: true }; },
      };
    },
    queue: {
      writeBuffer() {},
      submit(list) { calls.submit++; calls.lastSubmit = list; },
    },
  };
  return { device, calls };
}

// ---- 判定函数 ----
test('GPU 判定：硬切/反转 → true；闪光/局部变化 → false（与 CPU 判据同阈值）', () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  const A = mkFrame('A');
  const cases = [
    ['random B（硬切）', mkFrame('B'), true],
    ['invert（反相硬切）', mkFrame('invert'), true],
    ['flashA（整体提亮+40）', mkFrame('flashA'), false],
  ];
  for (const [name, B, want] of cases) {
    const st = gpuStatsFromFrames(A, B);
    const got = proto._rifeCutVerdictFromStats.call({}, st);
    assert.equal(got, want, name + ' 判定');
  }
  // 局部变化（右侧 ~37% 涂暗）：MAD 高但变化占比 < 50%、相关仍高 → 不判切
  const partial = new Uint8ClampedArray(A);
  for (let y = 0; y < H; y++) for (let x = 40; x < W; x++) {
    const i = (y * W + x) * 4;
    partial[i] = 10; partial[i + 1] = 10; partial[i + 2] = 10;
  }
  assert.equal(proto._rifeCutVerdictFromStats.call({}, gpuStatsFromFrames(A, partial)), false, '局部变化不判切');
  // 空统计不崩、不判切
  assert.equal(proto._rifeCutVerdictFromStats.call({}, new Uint32Array(8)), false, '空统计不判切');
});

// ---- GPU 提交路径 ----
test('GPU 提交：惰性异步建管线（8×5 工作组 / 32B 统计+读回），mapAsync 返回判定', async () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  const { device, calls } = makeFakeDevice();
  const texA = makeFakeTex('texA');
  const texB = makeFakeTex('texB');
  const stub = makeStub(R, {
    device,
    _rifePrevTex: texA,
    _rifeCurrTex: texB,
  });
  // 首次：发起异步初始化，本对返回 null（调用方回退 CPU 一帧）
  assert.equal(proto._rifeCutSubmitGpu.call(stub, texA, texB), null, '管线未就绪返回 null');
  await flush();
  assert.ok(stub._rifeCutGpu, '异步初始化完成');
  assert.ok(/atomicAdd/.test(calls.shader), 'WGSL 含原子累加');
  assert.equal(calls.pipe.compute.entryPoint, 'main');

  // 硬切统计
  const stats = gpuStatsFromFrames(mkFrame('A'), mkFrame('B'));
  stub._rifeCutGpu.stats._u32.set(stats);
  const p = proto._rifeCutSubmitGpu.call(stub, texA, texB);
  assert.ok(p && typeof p.then === 'function', '返回 Promise');
  const res = await p;
  assert.equal(res.cut, true, '统计为硬切 → cut=true');
  assert.equal(calls.clear, 1, '每次提交清空统计 buffer');
  assert.deepEqual(calls.dispatch[0], [8, 5, 1], '64×36 / workgroup 8×8');
  assert.equal(calls.copy, 1, 'copyBufferToBuffer 32B');
  assert.equal(calls.mapAsync, 1, 'mapAsync 异步读回');
  assert.equal(calls.submit, 1, '一次 submit');
  assert.equal(stub._rifeCutGpuSubmits, 1);
  assert.equal(stub._rifeCutPrevMt, 2 / 30, 'mediaTime 基准推进');

  // 正常帧统计（与自身相同）→ false
  stub._rifeCutGpu.stats._u32.set(gpuStatsFromFrames(mkFrame('A'), mkFrame('A')));
  const p2 = proto._rifeCutSubmitGpu.call(stub, texA, texB);
  assert.equal((await p2).cut, false, '同帧不判切');
  assert.equal(calls.mapAsync, 2);
});

test('GPU 提交：丢帧守卫/首帧跳过不占 GPU；逃逸阀/无设备返回 null', async () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  const { device, calls } = makeFakeDevice();
  const texA = makeFakeTex('texA');
  const texB = makeFakeTex('texB');
  // 首帧（prevMt=-1）：建基准，不判切、不提交
  const s1 = makeStub(R, { device, _rifeCutPrevMt: -1, _rifeSrcMt: 57.0 });
  const r1 = proto._rifeCutSubmitGpu.call(s1, texA, texB);
  assert.equal((await r1).cut, false, '首帧不判切');
  assert.equal(s1._rifeCutPrevMt, 57.0, '记录基准 mediaTime');

  // 丢帧守卫：mediaTime 跨 >1.6 帧间隔 → 不判切（只推进基准）
  const s2 = makeStub(R, { device, _rifeCutPrevMt: 57.0, _rifeSrcMt: 57.1, _rifeCutGpu: null });
  const before = calls.submit + calls.mapAsync;
  const r2 = proto._rifeCutSubmitGpu.call(s2, texA, texB);
  assert.equal((await r2).cut, false, '跨帧缩略图不当硬切');
  assert.equal(s2._rifeCutPrevMt, 57.1, '基准仍更新到当前帧');
  assert.equal(calls.mapAsync, before, '守卫跳过不产生读回');

  // 逃逸阀：rifeCutGuard=0 / rifeCutGpu=0
  const s3 = makeStub(R, { device, _rifeCutPrevMt: 0, _rifeSrcMt: 0.033 });
  R.ctx.document.documentElement.dataset.rifeCutGuard = '0';
  assert.equal(proto._rifeCutSubmitGpu.call(s3, texA, texB), null, 'rifeCutGuard=0 停用');
  delete R.ctx.document.documentElement.dataset.rifeCutGuard;
  R.ctx.document.documentElement.dataset.rifeCutGpu = '0';
  assert.equal(proto._rifeCutSubmitGpu.call(s3, texA, texB), null, 'rifeCutGpu=0 强制回退 CPU');
  delete R.ctx.document.documentElement.dataset.rifeCutGpu;

  // 无设备（单测桩 / 无 WebGPU）→ null 走 CPU 回退
  const s4 = makeStub(R, { device: null });
  assert.equal(proto._rifeCutSubmitGpu.call(s4, texA, texB), null, '无设备返回 null');
});

test('GPU 提交：读回超时 fail-open；初始化失败标记并永久回退', async () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  // 超时：mapAsync 永不 resolve → 35ms 后返回 {cut:false, timeout:true}
  const { device } = makeFakeDevice({ mapNever: true });
  const texA = makeFakeTex('texA');
  const texB = makeFakeTex('texB');
  const s1 = makeStub(R, { device, _rifeCutPrevMt: 1 / 30, _rifeSrcMt: 2 / 30 });
  proto._rifeCutSubmitGpu.call(s1, texA, texB);   // 触发 init
  await flush();
  s1._rifeCutGpu.stats._u32.set(gpuStatsFromFrames(mkFrame('A'), mkFrame('B')));
  const p = proto._rifeCutSubmitGpu.call(s1, texA, texB);
  const res = await p;
  assert.equal(res.cut, false, '超时 fail-open 不判切');
  assert.equal(res.timeout, true, '超时标记');
  assert.ok(s1._rifeCutGpu.slots[0].busy, '超时后槽位仍占用至读回结束（防覆盖）');

  // 初始化失败：失败标记 + 回退 null + 不重复尝试
  const { device: devBad } = makeFakeDevice({ pipeReject: true });
  const s2 = makeStub(R, { device: devBad, _rifeCutPrevMt: 1 / 30, _rifeSrcMt: 2 / 30 });
  assert.equal(proto._rifeCutSubmitGpu.call(s2, texA, texB), null);
  await flush();
  assert.equal(s2._rifeCutGpuFailed, true, '初始化失败标记');
  assert.equal(proto._rifeCutSubmitGpu.call(s2, texA, texB), null, '失败后返回 null 走 CPU');
  assert.equal(s2._rifeCutGpuInit, null, '失败后清 init 记录');
});

// ---- 生成流程异步合并 ----
function installGenMock(R, { autoResolve = true, mids = [{ id: 'mid1' }] } = {}) {
  const state = { calls: [], resolvers: [] };
  R.ctx.HdrRife = {
    generateMids(device, prevTex, currTex, w, h, phases, outTexs) {
      state.calls.push({ prevTex, currTex, phases, outTexs });
      if (autoResolve) return Promise.resolve({ mids });
      return new Promise((resolve) => state.resolvers.push(resolve));
    },
  };
  return state;
}

test('异步合并：cut 判定为真 → 撤回/标记未消费 mid 占位、不阻塞正常回填、计数+日志', async () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  installGenMock(R, { autoResolve: true });
  let resolveCut;
  const cutPromise = new Promise((res) => { resolveCut = res; });
  let submitCalls = 0;
  const stub = makeStub(R, {
    _rifePrevTex: { id: 'texA' },
    _rifeCurrTex: { id: 'texB' },
    _rifeLastShownTex: { id: 'shownA' },
    _rifeCutSubmitGpu() { submitCalls++; return cutPromise; },
  });
  proto._maybeGenerateRifeMid.call(stub);
  assert.equal(submitCalls, 1, '生成前提交 GPU 切镜检测');
  assert.equal(stub._cpuChecks || 0, 0, 'GPU 路径不调用同步 CPU 切镜');
  assert.equal(stub._rifeSlots.length, 2, '槽位先发布（source 独立上屏）');
  await flush(); await flush();
  // 切镜读回尚未返回：mid 已按正常节奏回填（不阻塞上屏/不制造 miss）
  assert.equal(stub._rifeSlots[0].tex.id, 'mid1', '回填不等切镜读回');
  assert.equal(stub._rifePairReady, true);
  assert.equal(stub._rifePrevTex.id, 'texB', 'B 成为新场景 prev');

  // 判定到达（cut=true）：未消费 mid 提前撤回 + 标 cut（呈现侧 hold 上一帧，不显示鬼影）
  resolveCut({ cut: true });
  await flush(); await flush();
  assert.equal(stub._rifeCutCount, 1, '切镜命中计数 +1');
  assert.equal(stub._rifeSlots[0].cut, true, 'mid 占位标 cut（按有意 hold 处理）');
  assert.equal(stub._rifeSlots[0].tex, null, '已回填未消费的 mid 被撤回');
  assert.equal(stub._rifeSlots[1].tex.id, 'texB', 'source 槽不受影响');
  assert.equal(stub._rifePairReady, false, '本对不再视为 ready');
  assert.equal(stub._rifePrevTex.id, 'texB', 'B 仍为新场景 prev');
  assert.ok(R.logs.some(([, m]) => /检测到场景切换/.test(m)), '切镜日志');
  assert.equal(stub._rifeCutLogged, true);
  assert.equal(stub._rifeCutLate || 0, 0, '未迟到');
});

test('异步合并：判定为真且早于生成回填 → 占位直接标 cut，生成结果跳过不回填', async () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  const gen = installGenMock(R, { autoResolve: false });
  let resolveCut;
  const cutPromise = new Promise((res) => { resolveCut = res; });
  const stub = makeStub(R, {
    _rifePrevTex: { id: 'texA' },
    _rifeCurrTex: { id: 'texB' },
    _rifeCutSubmitGpu() { return cutPromise; },
  });
  proto._maybeGenerateRifeMid.call(stub);
  resolveCut({ cut: true });
  await flush(); await flush();
  assert.equal(stub._rifeSlots[0].cut, true, '生成未回填前先标 cut');
  assert.equal(stub._rifeCutCount, 1);
  gen.resolvers[0]({ mids: [{ id: 'mid1' }] });
  await flush(); await flush();
  assert.equal(stub._rifeSlots[0].tex, null, 'cut 占位不被回填');
  assert.equal(stub._rifePairReady, false, 'pairReady 未被置真');
  assert.equal(stub._rifeBusy, false, 'finally 释放 busy');
});

test('异步合并：cut 判定为假 → 保持正常回填；判定延迟不阻塞源槽/生成', async () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  const gen = installGenMock(R, { autoResolve: true, mids: [{ id: 'mid1' }] });
  let resolveCut;
  const cutPromise = new Promise((res) => { resolveCut = res; });
  const stub = makeStub(R, {
    _rifePrevTex: { id: 'texA' },
    _rifeCurrTex: { id: 'texB' },
    _rifeLastShownTex: { id: 'shownA' },
    _rifeCutSubmitGpu() { return cutPromise; },
  });
  proto._maybeGenerateRifeMid.call(stub);
  assert.equal(gen.calls.length, 1, '生成已发起（不等切镜判定）');
  await flush(); await flush();
  assert.equal(stub._rifeSlots[0].tex.id, 'mid1', '正常回填 mid（不等读回）');
  assert.equal(stub._rifePairReady, true);
  assert.equal(stub._rifeBusy, false, 'busy 不被切镜读回拖住');
  assert.equal(stub._rifePrevTex.id, 'texB', '采用后 swap');
  resolveCut({ cut: false });
  await flush(); await flush();
  assert.equal(stub._rifeCutCount || 0, 0, '非切镜不计数');
  assert.equal(stub._rifeSlots[0].tex.id, 'mid1', '非切镜不回撤');
  assert.equal(stub._rifeSlots[0].cut, undefined, '不标 cut');
  assert.equal(stub._cpuChecks || 0, 0, '未触发同步 CPU 检查');
});

test('异步合并：epoch 失效后判定到达 → 丢弃（不改状态）', async () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  installGenMock(R, { autoResolve: true });
  let resolveCut;
  const cutPromise = new Promise((res) => { resolveCut = res; });
  const stub = makeStub(R, {
    _rifePrevTex: { id: 'texA' },
    _rifeCurrTex: { id: 'texB' },
    _rifeCutSubmitGpu() { return cutPromise; },
  });
  proto._maybeGenerateRifeMid.call(stub);
  await flush(); await flush();
  stub._rifeEpoch = (stub._rifeEpoch || 0) + 1;   // 模拟 reset/换源
  resolveCut({ cut: true });
  await flush(); await flush();
  assert.equal(stub._rifeCutCount || 0, 0, 'epoch 失效后不记切镜');
  assert.equal(stub._rifeSlots[0].cut, undefined, '不标记旧槽位');
  assert.equal(stub._rifeSlots[0].tex.id, 'mid1', '不撤回已回填 mid');
  assert.equal(stub._rifeBusy, false, 'finally 仍释放 busy');
});

test('迟到场景：mid 槽已被呈现消费后判定才到 → 不撤回，记 cutLate 诊断', async () => {
  const R = loadRuntime();
  const proto = R.VideoRenderer.prototype;
  installGenMock(R, { autoResolve: true });
  let resolveCut;
  const cutPromise = new Promise((res) => { resolveCut = res; });
  const stub = makeStub(R, {
    _rifePrevTex: { id: 'texA' },
    _rifeCurrTex: { id: 'texB' },
    _rifeLastShownTex: { id: 'shownA' },
    _rifeCutSubmitGpu() { return cutPromise; },
  });
  proto._maybeGenerateRifeMid.call(stub);
  await flush(); await flush();
  // 消费 mid 槽（索引 0）
  proto._rifePresentTick.call(stub, 1000);
  assert.ok(stub._rifeSlotIdx > 0, 'mid 槽已消费');
  resolveCut({ cut: true });
  await flush(); await flush();
  assert.equal(stub._rifeCutCount, 1, '仍记切镜命中');
  assert.equal(stub._rifeCutLate || 0, 1, '迟到计数 +1');
  assert.equal(stub._rifeSlots[0].cut, undefined, '已消费槽不再改标');
});

// ---- 源码锚点 ----
test('源码锚点：GPU 异步路径默认生效、旧同步 CPU 仅作回退', () => {
  const atSubmit = videoSrc.indexOf('  _rifeCutSubmitGpu(prevTex, currTex) {');
  assert.ok(atSubmit > 0, '存在 _rifeCutSubmitGpu');
  const submitBody = videoSrc.slice(atSubmit, videoSrc.indexOf('\n  // GPU 统计缓冲', atSubmit));
  assert.ok(/createComputePipelineAsync/.test(videoSrc), '异步编译 compute 管线');
  assert.ok(/mapAsync\(mapMode\)/.test(submitBody), '异步读回（mapAsync）');
  assert.ok(/clearBuffer\(gpu\.stats, 0, 32\)/.test(submitBody), '清空 32B 统计');
  assert.ok(/copyBufferToBuffer\(gpu\.stats, 0, slot\.buf, 0, 32\)/.test(submitBody), '只回读 32B');
  assert.ok(/dispatchWorkgroups\(8, 5, 1\)/.test(submitBody), '64×36 网格 dispatch');
  assert.ok(!/getImageData|drawImage/.test(submitBody), 'GPU 路径无 canvas 像素回读');

  // _maybeGenerateRifeMid：先提交 GPU 判定；生成结果到达照常回填，不 await 读回；
  //   切镜结论独立 .then 落地（_applyRifeCutVerdict 撤回/标记未消费 mid）
  const genAt = videoSrc.indexOf('  _maybeGenerateRifeMid() {');
  const genBody = videoSrc.slice(genAt, videoSrc.indexOf('\n  // ★ P2-5：帧时探针窗口', genAt));
  assert.ok(/cutVerdict = this\._rifeCutSubmitGpu\(prevTex, currTex\)/.test(genBody), '生成前提交 GPU 切镜');
  assert.ok(/if \(!cutVerdict\) \{/.test(genBody), 'GPU 不可用才回退同步 CPU 检测');
  assert.ok(/cutVerdict\.then\(\(cv\) => \{[\s\S]{0,220}?this\._applyRifeCutVerdict\(pairId\);/.test(genBody), '切镜结论独立异步落地');
  assert.ok(!/\.then\(async \(result\)/.test(genBody), '生成结果回调不改 async（不阻塞于读回）');
  assert.ok(!/await cutVerdict/.test(genBody), '回填路径不等待切镜读回');
  assert.ok(/_rifeCutGpuEnabled\(\)/.test(videoSrc), '有逃逸阀/失败回退开关');
});

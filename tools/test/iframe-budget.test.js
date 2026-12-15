'use strict';
// iframe 接管（全局显存预算）测试 —— 中期项代码侧。
//
// 为什么需要：all_frames 开启后主 frame + N 个 iframe 各有独立 VideoManager，
// 各自 320MB 本地预算、互不相干，总量随 iframe 数线性增长。SW 作为跨 frame
// 中转协调全局配额。这里覆盖：
//   A. SW 侧 tryAcquireGlobalVideoBudget / releaseGlobalVideoBudget 的账本规则
//   B. VideoManager 侧申请/归还/回退/拒绝/兜底清扫的完整链路
//
// 运行：node --test tools/test/*.test.js

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const test = require('node:test');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// ==================================================================
// A. SW 侧全局预算账本（抽取 service-worker.js 的常量与两个函数）
// ==================================================================
function loadSwBudget() {
  const src = read('src/background/service-worker.js');
  const start = src.indexOf('const GLOBAL_VIDEO_TEXTURE_BUDGET_DEFAULT');
  assert.ok(start >= 0, 'SW 预算常量锚点丢失');
  // 两个函数 + 状态声明是连续块（常量 → let → tryAcquire → release）
  const end = src.indexOf('function releaseGlobalVideoBudget', start);
  assert.ok(end >= 0, 'release 函数锚点丢失');
  let depth = 0;
  let funcEnd = -1;
  for (let i = src.indexOf('{', end); i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) { funcEnd = i + 1; break; }
  }
  assert.ok(funcEnd > 0, 'release 函数闭合括号未找到');

  const sandbox = { console: { warn() {}, log() {}, error() {} } };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  // const 声明是词法绑定，不进 sandbox 属性 —— 显式导出供断言取上限值
  vm.runInContext(
    src.slice(start, funcEnd) + '\nthis.GLOBAL_VIDEO_TEXTURE_BUDGET_DEFAULT = GLOBAL_VIDEO_TEXTURE_BUDGET_DEFAULT;',
    sandbox
  );
  return sandbox;
}

test('A：全局预算账本 —— 额度内放行、超限拒绝并回当前占用', () => {
  const sb = loadSwBudget();
  const CAP = sb.GLOBAL_VIDEO_TEXTURE_BUDGET_DEFAULT;

  // 跨 realm 对象不能 deepEqual（vm 沙箱原型不同），逐字段断言
  const first = sb.tryAcquireGlobalVideoBudget(100);
  assert.equal(first.ok, true, '首次申请放行');
  assert.equal(first.used, 100, '占用从 0 起算');
  const edge = sb.tryAcquireGlobalVideoBudget(CAP - 100);
  assert.equal(edge.ok, true, '恰好到上限仍放行（边界含端点）');
  assert.equal(edge.used, CAP);
  const over = sb.tryAcquireGlobalVideoBudget(1);
  assert.equal(over.ok, false, '超 1 字节也拒绝');
  assert.equal(over.used, CAP, '拒绝时回当前占用，供调用方诊断');
  const rel = sb.releaseGlobalVideoBudget(100);
  assert.equal(rel.ok, true);
  assert.equal(rel.used, CAP - 100, '归还后额度可复用');
  const reuse = sb.tryAcquireGlobalVideoBudget(100);
  assert.equal(reuse.ok, true, '归还的额度立刻可以被下一个 frame 申请（跨 frame 复用即此意）');
  assert.equal(reuse.used, CAP);
});

test('A：全局预算账本 —— 脏消息防护（bytes 非法拒绝、过度归还不做负）', () => {
  const sb = loadSwBudget();
  for (const bad of [undefined, null, '100', NaN, 0, -1, {}]) {
    const res = sb.tryAcquireGlobalVideoBudget(bad);
    assert.equal(res.ok, false, `非法 bytes ${JSON.stringify(bad)} 必须拒绝`);
  }
  sb.tryAcquireGlobalVideoBudget(500);
  assert.equal(sb.releaseGlobalVideoBudget(9999).used, 0, '过度归还钳到 0，账不做负');
  assert.equal(sb.releaseGlobalVideoBudget('x').used, 0, '非法归还消息不改账');
});

// ==================================================================
// B. VideoManager 侧集成（加载真实 bundle，桩替换 VideoRenderer 与 chrome）
// ==================================================================
function loadRuntime() {
  const noop = () => {};
  class FakeObserver {
    observe() {} unobserve() {} disconnect() {} takeRecords() { return []; }
  }
  const ctx = {
    console: { log: noop, info: noop, warn: noop, error: noop },
    Promise, Map, Set, WeakSet, WeakMap, Math, Object, Array, JSON,
    String, Number, Boolean, Error, TypeError, Float32Array, Uint16Array, Uint8Array, Date,
    setTimeout, clearTimeout, setInterval, clearInterval,
    document: {
      createElement: () => ({ style: {}, getContext: () => null }),
      querySelectorAll: () => [],
      querySelector: () => null,
      addEventListener: noop,
      body: null, documentElement: null,
    },
    window: {},
    navigator: { platform: 'Win32', gpu: null },
    MutationObserver: FakeObserver,
    IntersectionObserver: FakeObserver,
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
    GPUBufferUsage: {}, GPUShaderStage: {}, GPUMapMode: {},
    VideoFrame: class { close() {} },
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  const bundle = [
    '../shared/settings-schema.js', 'core.js', 'shaders.js', 'utils.js', 'tone-lut.js',
    'shared-resources.js', 'base.js', 'video.js', 'image.js', 'managers.js',
  ].map((name) => read('src/content/' + name)).join('\n');
  vm.runInContext(
    bundle + '\nthis.__R = { VideoManager, VideoRenderer, MESSAGE_TYPES, VIDEO_TEXTURE_BUDGET_DEFAULT };',
    ctx
  );
  ctx.__R.ctx = ctx;
  // bundle 的 class 是词法绑定，外部赋值会被遮蔽 —— 提供脚本内替换 hook
  vm.runInContext('globalThis.__setVideoRenderer = (cls) => { VideoRenderer = cls; };', ctx);
  return ctx.__R;
}

function makeManager(R, { capBytes = 512 * 1024 * 1024, relayOk = true } = {}) {
  const mgr = new R.VideoManager(null);
  mgr.isEnabled = true;
  mgr.shaderReady = true;
  mgr.settings = { hdrSourceMode: 'auto' };
  mgr.minArea = 1;
  const sent = [];
  const pending = [];
  // managers.js 引用的是全局 chrome —— 注入 vm 上下文（不是 manager 实例上）
  R.ctx.chrome = {
    runtime: {
      sendMessage: (msg) => {
        sent.push(msg);
        if (!relayOk) return Promise.reject(new Error('SW down'));
        // 假 SW：按与真实账本相同的规则应答
        const bytes = msg.data && msg.data.bytes;
        if (msg.type === R.MESSAGE_TYPES.VIDEO_BUDGET_REQUEST) {
          const used = pending.reduce((s, p) => s + p, 0);
          if (typeof bytes !== 'number' || !(bytes > 0) || used + bytes > capBytes) {
            return Promise.resolve({ ok: false, used });
          }
          pending.push(bytes);
          return Promise.resolve({ ok: true, used: used + bytes });
        }
        if (msg.type === R.MESSAGE_TYPES.VIDEO_BUDGET_RELEASE) {
          for (let i = 0; i < pending.length; i++) {
            if (pending[i] === bytes) { pending.splice(i, 1); break; }
          }
          return Promise.resolve({ ok: true, used: pending.reduce((s, b) => s + b, 0) });
        }
        return Promise.resolve({ ok: false });
      },
    },
  };
  mgr.__sent = sent;
  mgr.__pending = pending;
  return mgr;
}

function makeVideo(overrides = {}) {
  return {
    videoWidth: 1920, videoHeight: 1080, readyState: 4,
    currentSrc: 'https://site.example/v.mp4', src: '',
    paused: false, seeking: false, ended: false, currentTime: 1,
    ...overrides,
  };
}

test('B：_requestGlobalBudget —— external 路径（0 字节）不占配额、不发消息', async () => {
  const R = loadRuntime();
  const mgr = makeManager(R);
  const ext = { estimateTextureBytes: () => 0 };
  assert.equal(await mgr._requestGlobalBudget(ext), true, 'external 路径直接放行');
  assert.equal(mgr.__sent.length, 0, '不发申请消息');
});

test('B：_requestGlobalBudget —— 中继故障回退本地预算（不因协调器不可用拒绝接管）', async () => {
  const R = loadRuntime();
  const mgr = makeManager(R, { relayOk: false });
  const tex = { estimateTextureBytes: () => 100 };
  assert.equal(await mgr._requestGlobalBudget(tex), true, 'SW 不可用 → 回退本地预算兜底');
});

test('B：_admitAndStart —— 配额通过才启用；拒绝走退避路径并清激活标记', async () => {
  const R = loadRuntime();
  const mgr = makeManager(R, { capBytes: 100 });
  let started = 0;
  const renderer = {
    estimateTextureBytes: () => 100,
    destroy() { this.destroyed = true; },
    startRendering() { started++; },
  };
  const video = makeVideo();
  await mgr._admitAndStart(video, renderer);
  assert.equal(started, 1, '配额通过 → 启用渲染');
  assert.equal(mgr.renderers.get(video), renderer, '渲染器入表');
  assert.equal(mgr._grantedBytes.get(renderer), 100, '配额记入 _grantedBytes');
  assert.equal(video.__hdrAdmitting, undefined, '收尾清激活标记');
  renderer.onDestroyed && renderer.onDestroyed();
  mgr._releaseGlobalBudget(renderer);

  // 拒绝路径：全局配额已满
  const mgr2 = makeManager(R, { capBytes: 100 });
  mgr2.__pending.push(100);   // 配额已被别的 frame 占满
  let destroyed2 = 0;
  const renderer2 = { estimateTextureBytes: () => 100, destroy() { destroyed2++; } };
  const video2 = makeVideo();
  await mgr2._admitAndStart(video2, renderer2);
  assert.equal(destroyed2, 1, '拒绝 → 渲染器销毁');
  assert.ok(video2.__hdrBudgetUntil > Date.now(), '留退避时间');
  assert.equal(mgr2.renderers.size, 0, '不入表');
  assert.equal(video2.__hdrAdmitting, undefined, '拒绝路径同样清激活标记');
  clearTimeout(mgr2._budgetRetryTimer);
});

test('B：_releaseGlobalBudget —— 幂等归还，未获配额不重复扣减', () => {
  const R = loadRuntime();
  const mgr = makeManager(R);
  const renderer = { estimateTextureBytes: () => 50 };
  mgr._releaseGlobalBudget(renderer);
  assert.equal(mgr.__sent.length, 0, '未获配额 → 不发归还消息');
  mgr._grantedBytes.set(renderer, 50);
  mgr._releaseGlobalBudget(renderer);
  assert.equal(mgr.__sent.length, 1, '归还一次');
  assert.equal(mgr.__sent[0].type, R.MESSAGE_TYPES.VIDEO_BUDGET_RELEASE);
  assert.equal(mgr.__sent[0].data.bytes, 50, '归还字节数与获配额一致');
  mgr._releaseGlobalBudget(renderer);
  assert.equal(mgr.__sent.length, 1, '幂等：重复归还不发第二条');
});

test('B：clearAll —— 兜底清扫未走销毁回调的残留配额', () => {
  const R = loadRuntime();
  const mgr = makeManager(R);
  const r1 = { estimateTextureBytes: () => 30 };
  mgr._grantedBytes.set(r1, 30);
  mgr.clearAll();
  assert.equal(mgr.__sent.length, 1, '只对获配额的渲染器发归还');
  assert.equal(mgr.__sent[0].data.bytes, 30);
  assert.equal(mgr._grantedBytes.size, 0, '清扫后账目清空');
});

test('B：_activate 全链路 —— onDestroyed 自动归还配额（iframe 场景核心不变量）', async () => {
  const R = loadRuntime();
  const ctx = R.ctx;
  // 桩替换 VideoRenderer：_activate 会 new 它（vm 内全局可改）
  class FakeRenderer {
    constructor(shared, video, settings) {
      this.shared = shared; this.video = video; this.settings = settings;
      this.bytes = 1920 * 1080 * 8;
      this.destroyed = false; this.started = 0;
    }
    estimateTextureBytes() { return this.bytes; }
    destroy() {
      this.destroyed = true;
      const cb = this.onDestroyed;
      this.onDestroyed = null;
      if (cb) cb(this);
    }
    startRendering() { this.started++; }
  }
  ctx.__setVideoRenderer(FakeRenderer);

  const mgr = makeManager(R);
  mgr.shared = { device: {} };     // 真实流程由 _prepareShared 建；这里直接给桩
  mgr.intersectionObserver = { unobserve() {} };
  // probeSource 需要 VideoFrame + 可读像素：桩掉文档与 VideoFrame
  ctx.document.createElement = () => ({
    getContext: () => ({ drawImage() {}, getImageData: () => ({ data: [] }) }),
  });
  ctx.VideoFrame = class {
    constructor() {
      this.format = 'RGBA16F';
      this.colorSpace = { primaries: 'bt2020', transfer: 'smpte2084', fullRange: true };
      this.codedWidth = 1920; this.codedHeight = 1088;
      this.visibleRect = { width: 1920, height: 1080, top: 0 };
    }
    close() {}
  };

  const video = makeVideo();
  await mgr._activate(video);
  const renderer = mgr.renderers.get(video);
  assert.ok(renderer, '渲染器入表');
  assert.equal(renderer.started, 1, '已启用');
  assert.equal(mgr._grantedBytes.get(renderer), renderer.bytes, '配额已记');

  // 销毁（模拟 iframe 移除视频 / 滚出视口）→ onDestroyed → 归还配额
  renderer.destroy();
  assert.equal(renderer.destroyed, true);
  assert.equal(mgr.renderers.has(video), false, 'onDestroyed 移除条目');
  assert.equal(mgr._grantedBytes.has(renderer), false, '配额已归还');
  const releases = mgr.__sent.filter((m) => m.type === R.MESSAGE_TYPES.VIDEO_BUDGET_RELEASE);
  assert.equal(releases.length, 1, '销毁触发一次归还');
  assert.equal(releases[0].data.bytes, renderer.bytes);
  assert.equal(mgr.__pending.length, 0, '假 SW 账目同步清零');
});

test('B：_activate 并发防护 —— 等待配额期间同一 video 不重复建渲染器', async () => {
  const R = loadRuntime();
  const ctx = R.ctx;
  let constructed = 0;
  class FakeRenderer {
    constructor() { constructed++; this.bytes = 100; }
    estimateTextureBytes() { return this.bytes; }
    destroy() {}
    startRendering() {}
  }
  ctx.__setVideoRenderer(FakeRenderer);

  const mgr = makeManager(R);
  mgr.shared = { device: {} };
  mgr.intersectionObserver = { unobserve() {} };
  ctx.document.createElement = () => ({
    getContext: () => ({ drawImage() {}, getImageData: () => ({ data: [] }) }),
  });
  ctx.VideoFrame = class {
    constructor() {
      this.format = 'RGBA16F';
      this.colorSpace = { primaries: 'bt2020', transfer: 'smpte2084', fullRange: true };
      this.codedWidth = 1920; this.codedHeight = 1088;
      this.visibleRect = { width: 1920, height: 1080, top: 0 };
    }
    close() {}
  };

  const video = makeVideo();
  const p1 = mgr._activate(video);   // 不 await：配额申请在途
  const p2 = mgr._activate(video);   // 同一 video 再次激活
  await Promise.all([p1, p2]);
  assert.equal(constructed, 1, '只建了一个渲染器');
  assert.equal(mgr.renderers.size, 1);
  assert.equal(video.__hdrAdmitting, undefined, '两条路径都清掉了标记');
});

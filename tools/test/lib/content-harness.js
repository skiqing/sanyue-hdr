'use strict';
/**
 * 内容脚本「真产物」运行沙箱（实机加载验证的自动化代理，1.6.9）。
 *
 * 与 frame-budget.test.js 的区别：那边把 controller 的单个方法切出来跑，测的是
 * 「这个方法写对了没」；这里跑的是 **build 出来的整份 content.js**，测的是
 * 「装进浏览器、页面刷新之后，这份 bundle 到底会不会动起来」——
 * 语法、依赖顺序、严格模式、启动分支、名额门、device 申请，一次全在链上。
 *
 * 为什么必须用产物而不是 src 拼接：真机上只有一个 content.js，构建期的拼接
 * 顺序、bundle 顶层的 'use strict'、shared 文件是否被保留，全部只体现在产物里。
 * 1.6.6 就发生过「src 全绿、产物树里 popup 空白」。
 *
 * 沙箱里所有定时器都 unref：controller 会起 20s 心跳与 3s kick，不 unref 的话
 * node --test 会挂在这里（本文件第一版就卡了 2 分钟）。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const { buildTree, BUNDLE_NAME } = require('../../build.js');

let cached = null;
/** 构建一次产物树，全进程复用（5 条用例跑一次构建，不是五次）。 */
function builtTree() {
  if (cached) return cached;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hdr-runtime-'));
  buildTree(dir);
  cached = { dir, bundle: fs.readFileSync(path.join(dir, BUNDLE_NAME), 'utf8') };
  process.on('exit', () => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 进程退出时尽力 */ }
  });
  return cached;
}

/** 不阻止进程退出的定时器。 */
function unrefSetTimeout(fn, ms, ...args) {
  const h = setTimeout(fn, ms, ...args);
  if (h && typeof h.unref === 'function') h.unref();
  return h;
}
function unrefSetInterval(fn, ms, ...args) {
  const h = setInterval(fn, ms, ...args);
  if (h && typeof h.unref === 'function') h.unref();
  return h;
}

/** 一个够用的假 <video>：只出现在 querySelectorAll('video') 与优先级计算里。 */
function fakeVideo(extra = {}) {
  return Object.assign({
    tagName: 'VIDEO',
    videoWidth: 1920,
    videoHeight: 1080,
    clientWidth: 1280,
    clientHeight: 720,
    width: 1280,
    height: 720,
    readyState: 4,
    paused: false,
    ended: false,
    muted: false,
    currentSrc: 'https://cdn.example.com/a.mp4',
    src: 'https://cdn.example.com/a.mp4',
    duration: 120,
    style: {},
    dataset: {},
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    addEventListener() {}, removeEventListener() {},
    setAttribute() {}, getAttribute: () => null,
    play: () => Promise.resolve(), pause() {},
    querySelector: () => null, querySelectorAll: () => [],
    getBoundingClientRect: () => ({ width: 1280, height: 720, top: 0, left: 0 }),
    isConnected: true,
    parentNode: null,
  }, extra);
}

function fakeElement() {
  const node = {
    tagName: 'DIV', style: {}, dataset: {},
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    children: [], appendChild(c) { this.children.push(c); return c; },
    removeChild() {}, remove() {}, insertBefore(c) { return c; },
    addEventListener() {}, removeEventListener() {},
    setAttribute() {}, getAttribute: () => null,
    querySelector: () => null, querySelectorAll: () => [],
    getBoundingClientRect: () => ({ width: 0, height: 0, top: 0, left: 0 }),
    getContext: () => null, textContent: '', innerHTML: '',
    isConnected: true,
  };
  node.parentNode = null;
  return node;
}

/**
 * 跑整份 content.js。
 *
 * @param {object} opts
 *  - subFrame   以子 frame 身份运行（window.top !== window），模拟聚合站里的 iframe
 *  - grantSlot  名额申请的结果：true 准予 / false 已满 / 'throw' SW 不可达
 *  - iframeEnhance  设置里的 performance.iframeEnhance（缺省 true）
 *  - enabled    设置里的总开关（缺省 true）
 *  - videos     页面上的 video 列表
 *  - gpu        navigator.gpu 是否存在（缺省 true，但 requestAdapter 返回 null）
 */
async function runContent(opts = {}) {
  const { bundle } = builtTree();
  const videos = opts.videos === undefined ? [fakeVideo()] : opts.videos;
  const grantSlot = opts.grantSlot === undefined ? true : opts.grantSlot;
  const settingsInput = {
    enabled: opts.enabled === undefined ? true : opts.enabled,
    performance: { iframeEnhance: opts.iframeEnhance === undefined ? true : opts.iframeEnhance },
  };

  const calls = {
    adapter: 0, slotRequest: 0, slotRelease: 0, getSettings: 0,
    // 顺序留痕：名额门必须先于 device 申请（反了等于没拦）
    order: [],
    errors: [], warns: [],
  };

  const doc = {
    readyState: 'complete',
    contentType: 'text/html',
    body: fakeElement(),
    documentElement: fakeElement(),
    head: fakeElement(),
    activeElement: null,
    visibilityState: 'visible',
    querySelector: (sel) => (sel === 'video' ? (videos[0] || null) : null),
    querySelectorAll: (sel) => (sel === 'video' ? videos.slice() : []),
    getElementById: () => null,
    createElement: () => fakeElement(),
    createTextNode: (text) => ({ nodeType: 3, textContent: text }),
    addEventListener() {}, removeEventListener() {},
  };

  const sandbox = {
    console: {
      log() {},
      info() {},
      warn: (...a) => calls.warns.push(a.join(' ')),
      error: (...a) => calls.errors.push(a.join(' ')),
      debug() {},
    },
    setTimeout: unrefSetTimeout,
    clearTimeout,
    setInterval: unrefSetInterval,
    clearInterval,
    queueMicrotask,
    Promise,
    performance: { now: () => Date.now() },
    Date, Math, JSON, Object, Array, Number, String, Boolean, RegExp, Error, TypeError,
    document: doc,
    history: { pushState() {}, replaceState() {} },
    location: { href: 'https://player.example.com/watch', hostname: 'player.example.com' },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    MutationObserver: class { observe() {} disconnect() {} takeRecords() { return []; } },
    ResizeObserver: class { observe() {} disconnect() {} },
    IntersectionObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: (fn) => unrefSetTimeout(fn, 0),
    cancelAnimationFrame: clearTimeout,
    HTMLVideoElement: class {},
    HTMLImageElement: class {},
    HTMLCanvasElement: class {},
    Image: class {},
    addEventListener() {},
    removeEventListener() {},
    chrome: {
      runtime: {
        id: 'hdr-test',
        getURL: (p) => p,
        getManifest: () => ({ version: '1.6.8' }),
        onMessage: { addListener() {}, removeListener() {} },
        sendMessage: async (msg) => {
          const type = msg && msg.type;
          if (type === 'FRAME_SLOT_REQUEST') {
            calls.slotRequest++;
            calls.order.push('slot');
            if (grantSlot === 'throw') throw new Error('Extension context invalidated');
            if (grantSlot === false) return { granted: false, reason: 'full', used: 3, limit: 3 };
            return { granted: true, used: 1, limit: 3 };
          }
          if (type === 'FRAME_SLOT_RELEASE') { calls.slotRelease++; return { ok: true }; }
          if (type === 'GET_SETTINGS') {
            calls.getSettings++;
            return { settings: sandbox.HDRV.HDRSettings.normalizeSettings(settingsInput) };
          }
          return {};
        },
      },
      storage: {
        local: { get: async () => ({}), set: async () => {} },
        session: { get: async () => ({}), set: async () => {} },
        onChanged: { addListener() {}, removeListener() {} },
      },
    },
    navigator: {
      userAgent: 'node-harness',
      gpu: opts.gpu === false ? undefined : {
        requestAdapter: async () => { calls.adapter++; calls.order.push('adapter'); return null; },
        getPreferredCanvasFormat: () => 'bgra8unorm',
      },
    },
  };

  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  // 主 frame：top 指向自己；子 frame：top 指向另一个对象（跨域时只是不能读属性，
  // 比较本身安全 —— controller._isSubFrame 用的就是比较）
  sandbox.top = opts.subFrame ? {} : sandbox;

  vm.createContext(sandbox);
  let loadError = null;
  try {
    vm.runInContext(bundle, sandbox, { filename: BUNDLE_NAME });
  } catch (e) {
    loadError = e;
  }

  // 等 init 的 async 链走完（loadSettings → 名额 → requestAdapter 都是立即 resolve 的 mock，
  // 但链上有多个 await；用宏任务拍平，比数 microtask 稳）
  const settle = async (ticks = 12) => {
    for (let i = 0; i < ticks; i++) {
      await new Promise((r) => setImmediate(r));
    }
  };
  await settle();

  return { sandbox, calls, doc, videos, loadError, settle };
}

module.exports = { runContent, fakeVideo, builtTree, ROOT, BUNDLE_NAME };

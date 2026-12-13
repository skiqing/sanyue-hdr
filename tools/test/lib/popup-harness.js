'use strict';
/**
 * popup「真产物」运行沙箱（实机加载验证的自动化代理，1.6.9）。
 *
 * 真机上 popup 的失败方式很朴素：**打开是空白**或者**控件停在默认值**。
 * 原因几乎都出在「产物树少了 popup.html 引用的脚本」或「脚本顺序变了」，
 * 而 src 目录下永远是对的 —— 所以必须从 build 出来的产物树里按 popup.html
 * 的 <script src> 顺序加载，这才是浏览器实际执行的序列。
 *
 * 不引 jsdom：本项目零运行时依赖，为了两条断言装一棵 DOM 树不划算。
 * 这里按 popup.html 里真实存在的 id / data-range / data-i18n 造节点，
 * 某个 id 在 HTML 里不存在时 getElementById 就返回 null —— 和浏览器一致，
 * 于是 el.x 上的 TypeError 会像真机一样暴露出来。
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const { buildTree } = require('../../build.js');
const { builtTree } = require('./content-harness.js');

function unrefTimeout(fn, ms, ...args) {
  const h = setTimeout(fn, ms, ...args);
  if (h && typeof h.unref === 'function') h.unref();
  return h;
}
function unrefInterval(fn, ms, ...args) {
  const h = setInterval(fn, ms, ...args);
  if (h && typeof h.unref === 'function') h.unref();
  return h;
}

const ATTR_RE = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*"([^"]*)")?/g;

/** 解析一个标签的属性串。 */
function parseAttrs(raw) {
  const attrs = {};
  ATTR_RE.lastIndex = 0;
  let m;
  while ((m = ATTR_RE.exec(raw))) attrs[m[1].toLowerCase()] = m[2] === undefined ? '' : m[2];
  return attrs;
}

class FakeNode {
  constructor(tagName, attrs = {}) {
    this.tagName = String(tagName || 'div').toUpperCase();
    this.attrs = attrs;
    this.id = attrs.id || '';
    this.className = attrs.class || '';
    this.dataset = {};
    for (const [k, v] of Object.entries(attrs)) {
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        this.dataset[camel] = v;
      }
    }
    this.style = { setProperty() {}, removeProperty() {}, getPropertyValue: () => '' };
    this.classList = {
      _set: new Set(String(this.className).split(/\s+/).filter(Boolean)),
      add: (...names) => names.forEach((n) => this.classList._set.add(n)),
      remove: (...names) => names.forEach((n) => this.classList._set.delete(n)),
      toggle: (name, force) => {
        const on = force === undefined ? !this.classList._set.has(name) : !!force;
        if (on) this.classList._set.add(name); else this.classList._set.delete(name);
        return on;
      },
      contains: (name) => this.classList._set.has(name),
    };
    this.children = [];
    this.parentNode = null;
    this.textContent = '';
    this._innerHTML = '';
    this._value = attrs.value || '';
    this.checked = Object.prototype.hasOwnProperty.call(attrs, 'checked');
    this.disabled = Object.prototype.hasOwnProperty.call(attrs, 'disabled');
    this.hidden = Object.prototype.hasOwnProperty.call(attrs, 'hidden');
    this.selected = false;
    this.selectedIndex = 0;
    this.options = [];
    this.min = attrs.min || '';
    this.max = attrs.max || '';
    this.step = attrs.step || '';
    this.title = attrs.title || '';
    this.placeholder = '';
    this.width = Number(attrs.width) || 0;
    this.height = Number(attrs.height) || 0;
    this.clientWidth = this.width;
    this.clientHeight = this.height;
    this.offsetWidth = this.width;
    this.isConnected = true;
    this._listeners = [];
  }
  // input.value 在真实 DOM 里恒为字符串：popup 里 `el.x.value = 61` 之后
  // 读回来是 '61'，有的地方再 Number() 一次。沙箱不转的话断言读到的类型就不对。
  get value() { return this._value; }
  set value(v) { this._value = v === undefined || v === null ? '' : String(v); }
  addEventListener(type, fn) { this._listeners.push({ type, fn }); }
  removeEventListener() {}
  /**
   * innerHTML：只做「写一串标签再按 class 查回来」这一件事。
   * 真代码就这么用（renderPresets 先 innerHTML 出两个 span，再 querySelector
   * 往里写名字），如果这里只存字符串、querySelector 恒返回 null，报的会是
   * 沙箱的错而不是页面的错 —— 假绿比漏测更糟。
   */
  get innerHTML() { return this._innerHTML; }
  set innerHTML(html) {
    this._innerHTML = String(html);
    this.children = [];
    for (const m of this._innerHTML.matchAll(/<([a-zA-Z][\w-]*)\b([^>]*)>/g)) {
      const child = new FakeNode(m[1], parseAttrs(m[2]));
      child.parentNode = this;
      this.children.push(child);
    }
  }
  /** 测试用：真的触发一次监听器（点击类断言不靠它，留着排查）。 */
  fire(type, ev = {}) {
    for (const l of this._listeners) if (l.type === type) l.fn.call(this, ev);
  }
  appendChild(child) { this.children.push(child); child.parentNode = this; return child; }
  removeChild(child) {
    const i = this.children.indexOf(child);
    if (i >= 0) this.children.splice(i, 1);
    return child;
  }
  insertBefore(child) { this.children.unshift(child); return child; }
  remove() {}
  setAttribute(name, value) { this.attrs[name] = String(value); }
  getAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
  }
  hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name); }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  querySelectorAll(sel) {
    const out = [];
    const walk = (node) => {
      for (const c of node.children) {
        if (sel.startsWith('.') ? c.classList.contains(sel.slice(1)) : c.tagName === sel.toUpperCase()) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  getBoundingClientRect() { return { width: 0, height: 0, top: 0, left: 0 }; }
  focus() {}
  blur() {}
  click() {}
  select() {}
  getContext() { return null; }
}

/** 从 popup.html 造出「真实存在的元素」集合。 */
function parsePopupHtml(html) {
  const byId = new Map();
  const all = [];
  const tagRe = /<([a-zA-Z][\w-]*)\b([^>]*)>/g;
  let m;
  while ((m = tagRe.exec(html))) {
    const tag = m[1].toLowerCase();
    if (tag === 'script' || tag === 'link' || tag === 'meta' || tag === 'head') continue;
    const attrs = parseAttrs(m[2]);
    const node = new FakeNode(tag, attrs);
    all.push(node);
    if (attrs.id) byId.set(attrs.id, node);
  }
  const bodyMatch = /<body\b([^>]*)>/i.exec(html);
  const body = new FakeNode('body', bodyMatch ? parseAttrs(bodyMatch[1]) : {});
  body.id = body.id || 'body';
  return { byId, all, body };
}

function localeMessages() {
  const zh = JSON.parse(fs.readFileSync(path.join(ROOT, '_locales/zh_CN/messages.json'), 'utf8'));
  return zh;
}

/** console 参数拍平：Error 带上 stack，否则只剩一句 message 没法定位。 */
function describe(args) {
  // 跨 realm：VM 里造的 Error 不是宿主 Error 的实例，只能看 stack 这个鸭子类型特征
  return args.map((a) => (a && a.stack ? a.stack : String(a))).join(' ');
}

/**
 * 跑一遍 popup。
 * @param {object} opts
 *  - settings      GET_SETTINGS 返回的 settings（会先过 normalize 由 popup 自己做）
 *  - status        主 frame 的 GET_STATUS 响应
 *  - statusByFrame (opts) => 响应，用于模拟「不带 frameId 会被 iframe 抢先回答」
 *  - tabUrl        当前标签页 url
 *  - tabMessageThrows  sendMessage 直接抛（模拟孤儿脚本）
 */
async function runPopup(opts = {}) {
  const { dir } = builtTree();
  const htmlPath = path.join(dir, 'src/popup/popup.html');
  const html = fs.readFileSync(htmlPath, 'utf8');
  const { byId, all, body } = parsePopupHtml(html);

  const scripts = [...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"[^>]*>/g)]
    .map((m) => path.normalize(path.join(dir, 'src/popup', m[1])).replace(/\\/g, '/'));

  const calls = {
    popupToSw: [], tabMessages: [], storageSet: [],
    errors: [], warns: [], missingIds: [],
  };

  const msgs = localeMessages();
  const doc = {
    readyState: 'complete',
    visibilityState: 'visible',
    contentType: 'text/html',
    body,
    documentElement: new FakeNode('html'),
    activeElement: null,
    getElementById: (id) => {
      const node = byId.get(id);
      if (!node) calls.missingIds.push(id);
      return node || null;
    },
    querySelectorAll: (sel) => {
      if (sel === '[data-i18n]') return all.filter((n) => n.hasAttribute('data-i18n'));
      if (sel === '[data-range]') return all.filter((n) => n.hasAttribute('data-range'));
      if (sel.startsWith('.')) {
        const cls = sel.slice(1);
        return all.filter((n) => n.classList.contains(cls));
      }
      return [];
    },
    querySelector: (sel) => doc.querySelectorAll(sel)[0] || null,
    createElement: (tag) => new FakeNode(tag),
    createTextNode: (text) => ({ nodeType: 3, textContent: text }),
    addEventListener() {}, removeEventListener() {},
    execCommand: () => false,
  };

  const status = opts.status === undefined
    ? {
      status: 'active',
      v: '1.6.8',
      diag: {
        video: { w: 1920, h: 1080 },
        frameSlot: { state: 'top', used: 0, limit: 3 },
        counts: { videos: 1, hdr: 0, crossOrigin: 0, drm: 0, codecFailed: 0 },
      },
    }
    : opts.status;

  const sandbox = {
    console: {
      log() {}, info() {}, debug() {},
      warn: (...a) => calls.warns.push(describe(a)),
      error: (...a) => calls.errors.push(describe(a)),
    },
    setTimeout: unrefTimeout,
    clearTimeout,
    setInterval: unrefInterval,
    clearInterval,
    queueMicrotask,
    Promise,
    Date, Math, JSON, Object, Array, Number, String, Boolean, RegExp, Error, TypeError,
    document: doc,
    history: { pushState() {}, replaceState() {} },
    location: { href: 'chrome-extension://hdr-test/popup.html' },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    requestAnimationFrame: (fn) => unrefTimeout(fn, 0),
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    navigator: { userAgent: 'node-harness', clipboard: { writeText: async () => {} } },
    chrome: {
      runtime: {
        id: 'hdr-test',
        getURL: (p) => p,
        getManifest: () => ({ version: '1.6.8' }),
        onMessage: { addListener() {}, removeListener() {} },
        sendMessage: async (msg) => {
          calls.popupToSw.push(msg);
          if (msg && msg.type === 'GET_SETTINGS') {
            if (opts.settingsError) throw new Error('SW not ready');
            return { settings: opts.settings || {} };
          }
          return {};
        },
      },
      i18n: {
        getMessage: (key) => (msgs[key] && msgs[key].message) || '',
      },
      tabs: {
        query: async () => [{ id: 42, url: opts.tabUrl || 'https://player.example.com/watch' }],
        sendMessage: async (tabId, msg, options) => {
          calls.tabMessages.push({ tabId, msg, options });
          if (opts.tabMessageThrows) throw new Error('Could not establish connection');
          if (typeof opts.statusByFrame === 'function') {
            return opts.statusByFrame({ tabId, msg, options });
          }
          return status;
        },
      },
      storage: {
        local: {
          get: async () => ({}),
          set: async (v) => { calls.storageSet.push(v); },
        },
        onChanged: { addListener() {}, removeListener() {} },
      },
    },
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  // popup 在 window 上挂 pagehide 之类的收尾钩子（窗口关掉时 flushSave）
  sandbox.addEventListener = () => {};
  sandbox.removeEventListener = () => {};

  vm.createContext(sandbox);
  const loadErrors = [];
  for (const file of scripts) {
    try {
      vm.runInContext(fs.readFileSync(file, 'utf8'), sandbox, { filename: path.basename(file) });
    } catch (e) {
      loadErrors.push(path.basename(file) + ': ' + e.message);
    }
  }

  const settle = async (ticks = 16) => {
    for (let i = 0; i < ticks; i++) {
      await new Promise((r) => setImmediate(r));
    }
  };
  await settle();

  const get = (id) => byId.get(id) || null;
  return { sandbox, doc, els: byId, body, calls, scripts, loadErrors, settle, get };
}

module.exports = { runPopup, parsePopupHtml, FakeNode, ROOT, buildTree };

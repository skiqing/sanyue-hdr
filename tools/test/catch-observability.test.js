'use strict';
/**
 * 静默 catch 的可观测性守卫（1.6.4 / M-2）。
 *
 * 背景：全仓几十处 `catch {}` 是「旧浏览器无此 API」「降级失败不该炸主流程」的
 * 合理写法，但一个都不留痕，真缺陷就会穿着降级的外衣溜过去 —— F1/F12 正是这样
 * 从 1.5.1 潜伏到 1.6.1 的：噪声探针每 5s 抛一次 TypeError，被 `.catch(() => {})`
 * 全数吞掉，表现为「探针永不成功且不报错」，还顺带让 D1 感知调参空转了两个版本。
 *
 * 现在的规矩：空 catch 必须挂 debugWarn（默认零输出，现场用 window 开关打开）。
 * 这条测试守两件事：① 不许再出现裸的空 catch；② 开关真的能打开、标签形状对。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/** 在 vm 里加载 core.js，返回 { sandbox, calls }。 */
function loadCore(opts) {
  const calls = [];
  const sandbox = {
    console: {
      log: () => {},
      info: () => {},
      warn: (...a) => calls.push(a.map(String).join(' ')),
      error: () => {},
    },
    navigator: {},
  };
  if (opts && opts.windowFlag) sandbox.window = { __hdrVisionDebug: true, matchMedia: () => ({ matches: false }) };
  if (opts && opts.localStorage) sandbox.localStorage = { getItem: (k) => (k === 'hdrVisionDebug' ? '1' : null) };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('src/content/core.js'), sandbox);
  return { sandbox, calls };
}

test('可观测性 行为：debugWarn 默认零输出（关着时等于什么都没发生）', () => {
  const { sandbox, calls } = loadCore();
  sandbox.debugWarn('renderers/_setup', new Error('boom'));
  sandbox.debugWarn('renderers/_setup', 'still nothing');
  assert.deepEqual(calls, [], '默认必须静默 —— 否则每次降级都会往控制台刷噪声');
});

test('可观测性 行为：window.__hdrVisionDebug 打开后带标签输出', () => {
  const { sandbox, calls } = loadCore({ windowFlag: true });
  sandbox.debugWarn('renderers/_setup', new Error('boom'));
  assert.equal(calls.length, 1);
  assert.match(calls[0], /\[HDR Vision\] renderers\/_setup:/, '标签必须包含调用点（否则报了也不知道在哪');
  assert.match(calls[0], /boom/, '必须带上原始错误信息');
});

test('可观测性 行为：localStorage.hdrVisionDebug=1 也能打开（刷新后仍然有效）', () => {
  const { sandbox, calls } = loadCore({ localStorage: true });
  sandbox.debugWarn('managers/_activate', new Error('x'));
  assert.equal(calls.length, 1);
  assert.match(calls[0], /managers\/_activate/);
});

test('可观测性 行为：探测失败必须降级成静默，不能反过来抛错', () => {
  // 某些页面 localStorage 访问会抛 SecurityError，window 也可能不可用
  const calls = [];
  const sandbox = {
    console: { log() {}, info() {}, warn: (...a) => calls.push(a.join(' ')), error() {} },
    get window() { throw new Error('blocked'); },
    get localStorage() { throw new Error('SecurityError'); },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('src/content/core.js'), sandbox);
  assert.doesNotThrow(() => sandbox.debugWarn('x/y', new Error('z')),
    '探测开关本身失败时不能把调用方一起炸掉');
  assert.deepEqual(calls, []);
});

// ==================================================================
// 守卫：不许再出现裸空 catch
// ==================================================================

/** core.js 里 debugWarn 自己的 catch 是管道本体，允许为空（否则自己调自己）。 */
const SELF_PLUMBING = new Set(['detectDebugEnabled', 'debugWarn']);

function emptyCatches(file) {
  const espree = require('espree');
  const src = read(file);
  const ast = espree.parse(src, { ecmaVersion: 2022, sourceType: 'script', range: true });
  const out = [];
  const walk = (node, parents) => {
    if (!node || typeof node.type !== 'string') return;
    if (node.type === 'CatchClause' && node.body.body.length === 0) {
      let owner = 'anonymous';
      for (let i = parents.length - 1; i >= 0; i--) {
        const p = parents[i];
        if (p.type === 'FunctionDeclaration' && p.id) { owner = p.id.name; break; }
        if (p.type === 'MethodDefinition' && p.key) { owner = p.key.name || p.key.value; break; }
        if (p.type === 'Property' && p.key) { owner = p.key.name || p.key.value; break; }
        if (p.type === 'FunctionExpression' && p.id) { owner = p.id.name; break; }
      }
      out.push({ owner, at: node.range[0] });
    }
    const next = parents.concat([node]);
    for (const key of Object.keys(node)) {
      if (key === 'range' || key === 'loc') continue;
      const v = node[key];
      if (Array.isArray(v)) v.forEach((c) => walk(c, next));
      else if (v && typeof v.type === 'string') walk(v, next);
    }
  };
  walk(ast, []);
  return out;
}

test('可观测性：src/content 下不允许再出现裸的空 catch', () => {
  const offenders = [];
  for (const f of fs.readdirSync(path.join(ROOT, 'src/content')).filter((x) => x.endsWith('.js'))) {
    const rel = 'src/content/' + f;
    for (const hit of emptyCatches(rel)) {
      const isPlumbing = f === 'core.js' && SELF_PLUMBING.has(hit.owner);
      if (!isPlumbing) offenders.push(rel + ' › ' + hit.owner);
    }
  }
  assert.deepEqual(offenders, [],
    '这些 catch 把失败吞得一点痕迹都不留（挂上 debugWarn 至少能现场打开看）：\n  ' +
    offenders.join('\n  '));
});

test('可观测性：debugWarn 的标签必须是「文件/函数」形状', () => {
  const bad = [];
  let count = 0;
  for (const f of fs.readdirSync(path.join(ROOT, 'src/content')).filter((x) => x.endsWith('.js'))) {
    const src = read('src/content/' + f);
    for (const m of src.matchAll(/debugWarn\(\s*'([^']*)'/g)) {
      count++;
      if (!/^[a-z-]+\/[A-Za-z_$][\w$]*$/.test(m[1])) bad.push(f + ' → ' + m[1]);
    }
  }
  assert.deepEqual(bad, [], '标签形如 renderers/_setup（文件名/函数名），便于按调用点过滤');
  assert.ok(count >= 30, '全仓只有 ' + count + ' 处 debugWarn，M-2 的接线被回退了？');
});

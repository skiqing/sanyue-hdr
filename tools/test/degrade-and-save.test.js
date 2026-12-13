'use strict';
/**
 * 降档与差分保存（1.6.x 行为级）。从 settings.test.js 拆出（T-1 / 1.6.5）。
 *
 * 这一段的特点：不锁源码字符串，而是把 VideoRenderer 的真实方法体取出来，
 * 在 mock this 上真正跑一遍 —— 5 级退让、冷却、预热、预算边界、差分补丁、
 * 超时回读判定。所以它自己带四个小工具（extractClassMethod / makeMockRenderer /
 * makeRunner / sliceFn），跟着一起搬，不与设置域共用。
 *
 * 运行：node --test tools/test/*.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('vm');

const { read, fnAt, S, popup, popupHtml, sw } = require('./lib/settings-harness');

// ---- 行为级模拟：真正驱动 _checkAutoDegrade / _applyDegradeLevel / _resetAutoDegrade ----
// 提取三个方法体，在 mock this 上执行，检查感知问题（设置污染 / 振荡 / 恢复不完整 / 冷却失效）。

/** 从 renderers.js 提取 class 方法体（缩进 2 空格 + _methodName( 开头），返回方法声明文本。 */
function extractClassMethod(src, className, methodName) {
  const classAt = src.indexOf('class ' + className + ' {');
  assert.ok(classAt >= 0, '找不到 class ' + className);
  const methodNeedle = '  ' + methodName + '(';
  const at = src.indexOf(methodNeedle, classAt);
  assert.ok(at >= 0, '找不到 ' + className + '.' + methodName);
  // 括号配对截取函数体（含签名）
  let depth = 0, end = -1;
  for (let i = src.indexOf('{', at); i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) { end = i + 1; break; }
  }
  assert.ok(end > 0, methodName + ' 函数体括号不配对');
  return src.slice(at, end);
}

/**
 * T-4：降档场景必须从 schema 派生，不能手搓一份字段表。
 *
 * 修前这里是手写的 4 个字段。而「这个字段到底存不存在、会不会被
 * normalizeSettings 的归一化保留」正是 F9 那种缺陷的藏身处 ——
 * mock 自带 `performance.autoDegrade: true`，于是「它是真实字段」这个前提
 * 从来没被验证过（实际归一化白名单漏了它，storage 里的 false 会被丢弃）。
 *
 * 现在 settings = DEFAULT_SETTINGS 深拷贝 + 显式场景覆盖，且每个覆盖键都断言
 * 存在于 DEFAULT_SETTINGS：键名写错、schema 删字段，这里立刻红。
 */
const DEGRADE_SCENARIO = {
  'renderScale': 1,
  'dualLayer.enabled': true,
  'dualLayer.layers': 2,
  'deband.enabled': true,
  'sharpen.enabled': true,
  'performance.autoDegrade': true,
};

function mockSettings() {
  const s = S.deepClone(S.DEFAULT_SETTINGS);
  for (const [path, value] of Object.entries(DEGRADE_SCENARIO)) {
    const seg = path.split('.');
    let cur = s;
    for (let i = 0; i < seg.length - 1; i++) {
      assert.ok(cur[seg[i]] && typeof cur[seg[i]] === 'object',
        'T-4：DEFAULT_SETTINGS 缺少 ' + path + ' 的父级（键名写错或 schema 删改）');
      cur = cur[seg[i]];
    }
    const leaf = seg[seg.length - 1];
    assert.ok(leaf in cur,
      'T-4：DEFAULT_SETTINGS 里没有 ' + path + ' —— mock 不许自带 schema 之外的字段');
    cur[leaf] = value;
  }
  return s;
}

/** 构造 mock VideoRenderer 实例，仅含降档相关字段 + 被调用的 stub。 */
function makeMockRenderer() {
  const r = {
    settings: mockSettings(),
    _cbFps: 60,
    _renderMs: 0,
    _autoDegradeLevel: 0,
    _autoDegradeOverBudget: 0,
    _autoDegradeUnderBudget: 0,
    _autoDegradeLastActionAt: 0,
    _autoDegradeStartAt: 0,
    _autoDegradeOriginalSettings: null,
    _canvasSizeCalls: 0,
    _uniformCalls: 0,
    _updateCanvasSize() { this._canvasSizeCalls++; },
    _updateUniformBuffer() { this._uniformCalls++; },
    console,
  };
  // _checkAutoDegrade 内部调用 this._applyDegradeLevel。这里挂**真代码**：
  // 修前挂的是一份手抄镜像，镜像漂移了测试也不会红（T-4 的另一半）。
  const applySrc = extractClassMethod(read('src/content/renderers.js'), 'VideoRenderer', '_applyDegradeLevel');
  r._applyDegradeLevel = makeRunner(r, applySrc);
  return r;
}

/** 把方法声明文本变成可在 mock 上执行的函数。 */
function makeRunner(r, methodSrc) {
  // 提取参数列表
  const paramsMatch = methodSrc.match(/^ {2}\w+\(([^)]*)\)/);
  const params = paramsMatch ? paramsMatch[1] : '';
  // 提取方法体（第一个 { 到匹配的 }）
  const bodyStart = methodSrc.indexOf('{');
  const bodyEnd = methodSrc.lastIndexOf('}');
  const body = methodSrc.slice(bodyStart + 1, bodyEnd);
  const fn = new Function(params, body);
  return (...args) => {
    // _checkAutoDegrade 内部用 Date.now() 做冷却判断，mock 成第一个参数（模拟时间 t）
    const realNow = Date.now;
    Date.now = () => args[0];
    try { return fn.apply(r, args); }
    finally { Date.now = realNow; }
  };
}

test('行为：降档全流程——5 级退让 → 恢复原值 → 无设置污染', () => {
  const renderersSrc = read('src/content/renderers.js');
  const checkSrc = extractClassMethod(renderersSrc, 'VideoRenderer', '_checkAutoDegrade');
  const resetSrc = extractClassMethod(renderersSrc, 'VideoRenderer', '_resetAutoDegrade');

  const r = makeMockRenderer();
  const origSettingsRef = r.settings;
  const check = makeRunner(r, checkSrc);
  const reset = makeRunner(r, resetSrc);

  // --- 1. 5 级降档 ---
  r._autoDegradeStartAt = 1000;
  r._cbFps = 60; // budget = 16.67ms
  r._renderMs = 20; // 超预算 60% → 20 > 16.67*0.6=10

  // 驱动 _checkAutoDegrade 3 次（3 窗触发 level 1）
  for (let i = 0; i < 3; i++) check(6000 + i * 1000);
  assert.equal(r._autoDegradeLevel, 1, '3 窗后退到 level 1');
  assert.equal(r.settings.renderScale, 0.85, 'level 1: renderScale=0.85');
  assert.equal(r.settings.dualLayer.enabled, true, 'level 1: 双层保持开');
  assert.equal(r.settings.deband.enabled, true, 'level 1: deband 保持开');
  assert.equal(r.settings.sharpen.enabled, true, 'level 1: CAS 保持开');
  assert.notEqual(r.settings, origSettingsRef, '降档后 settings 是浅拷贝（非原引用）');

  // level 2：再 3 窗
  for (let i = 0; i < 3; i++) check(10000 + i * 1000);
  assert.equal(r._autoDegradeLevel, 2, '再 3 窗 → level 2');
  assert.equal(r.settings.renderScale, 0.75, 'level 2: renderScale=0.75');

  // level 3：关双层
  for (let i = 0; i < 3; i++) check(14000 + i * 1000);
  assert.equal(r._autoDegradeLevel, 3, 'level 3');
  assert.equal(r.settings.dualLayer.enabled, false, 'level 3: 双层关');

  // level 4：关 deband
  for (let i = 0; i < 3; i++) check(18000 + i * 1000);
  assert.equal(r._autoDegradeLevel, 4, 'level 4');
  assert.equal(r.settings.deband.enabled, false, 'level 4: deband 关');

  // level 5：关 CAS
  for (let i = 0; i < 3; i++) check(22000 + i * 1000);
  assert.equal(r._autoDegradeLevel, 5, 'level 5');
  assert.equal(r.settings.sharpen.enabled, false, 'level 5: CAS 关');
  assert.equal(r._autoDegradeLevel, 5, 'level 5 封顶（不再升）');

  // --- 2. 恢复原值（level 0）---
  reset();
  assert.equal(r._autoDegradeLevel, 0, 'reset 后 level=0');
  assert.equal(r.settings.renderScale, 1.0, '恢复 renderScale=1.0');
  assert.equal(r.settings.dualLayer.enabled, true, '恢复双层=true');
  assert.equal(r.settings.deband.enabled, true, '恢复 deband=true');
  assert.equal(r.settings.sharpen.enabled, true, '恢复 CAS=true');
  assert.equal(r._autoDegradeOriginalSettings, null, '备份清空');
  assert.equal(r._autoDegradeOverBudget, 0, '超预算计数清零');
  assert.equal(r._autoDegradeUnderBudget, 0, '低于预算计数清零');
});

test('行为：降档不误触用户设置——原 settings 对象不被修改', () => {
  const renderersSrc = read('src/content/renderers.js');
  const applySrc = extractClassMethod(renderersSrc, 'VideoRenderer', '_applyDegradeLevel');
  const r = makeMockRenderer();
  const apply = makeRunner(r, applySrc);

  // 降档到 level 2
  apply(2);
  assert.equal(r.settings.renderScale, 0.75, '降档后 renderScale=0.75');
  assert.equal(r._autoDegradeOriginalSettings.renderScale, 1.0, '备份里 renderScale=1.0');

  // 恢复到 0
  apply(0);
  assert.equal(r.settings.renderScale, 1.0, '恢复后 renderScale=1.0');
  assert.equal(r.settings.dualLayer.enabled, true, '恢复后双层=true');
});

test('行为：冷却防抖——2s 内不重复动作', () => {
  const renderersSrc = read('src/content/renderers.js');
  const checkSrc = extractClassMethod(renderersSrc, 'VideoRenderer', '_checkAutoDegrade');
  const r = makeMockRenderer();
  r._autoDegradeStartAt = 1000;
  r._cbFps = 60;
  r._renderMs = 20;
  const check = makeRunner(r, checkSrc);

  // 3 窗触发 level 1（t=6000,7000,8000 → 第 3 窗触发，_autoDegradeLastActionAt=8000）
  for (let i = 0; i < 3; i++) check(6000 + i * 1000);
  assert.equal(r._autoDegradeLevel, 1, 'level 1');

  // 冷却期内（t=9000，距上次 1000ms < 2000ms）不动作
  check(9000);
  assert.equal(r._autoDegradeLevel, 1, '冷却期内不重复降档');
  assert.equal(r._autoDegradeOverBudget, 0, '冷却期内计数被重置');

  // 冷却结束后（t=10000，距上次 2000ms ≥ 2000ms）重新累积 3 窗 → level 2
  for (let i = 0; i < 3; i++) check(10000 + i * 1000);
  assert.equal(r._autoDegradeLevel, 2, '冷却结束后再 3 窗 → level 2');
});

test('行为：5s 预热——起播初期不判死刑', () => {
  const renderersSrc = read('src/content/renderers.js');
  const checkSrc = extractClassMethod(renderersSrc, 'VideoRenderer', '_checkAutoDegrade');
  const r = makeMockRenderer();
  r._autoDegradeStartAt = 1000;
  r._cbFps = 60;
  r._renderMs = 50;
  const check = makeRunner(r, checkSrc);

  // t=2000 (距起播 1s) → 预热期不判
  check(2000);
  assert.equal(r._autoDegradeLevel, 0, '预热期内不降档');
  assert.equal(r._autoDegradeOverBudget, 0, '预热期不累积计数');

  // t=6000 (距起播 5s) → 刚好出预热
  check(6000);
  assert.equal(r._autoDegradeOverBudget, 1, '出预热后开始计数');
});

test('行为：开关关闭——autoDegrade=false 时不动作', () => {
  const renderersSrc = read('src/content/renderers.js');
  const checkSrc = extractClassMethod(renderersSrc, 'VideoRenderer', '_checkAutoDegrade');
  const r = makeMockRenderer();
  r.settings.performance.autoDegrade = false;
  r._autoDegradeStartAt = 1000;
  r._cbFps = 60;
  r._renderMs = 50;
  const check = makeRunner(r, checkSrc);

  for (let i = 0; i < 10; i++) check(6000 + i * 1000);
  assert.equal(r._autoDegradeLevel, 0, '关闭时不降档');
  assert.equal(r._autoDegradeOverBudget, 0, '关闭时不计数');
});

test('行为：预算边界——renderMs 在 35%~60% 区间不动作', () => {
  const renderersSrc = read('src/content/renderers.js');
  const checkSrc = extractClassMethod(renderersSrc, 'VideoRenderer', '_checkAutoDegrade');
  const r = makeMockRenderer();
  r._autoDegradeStartAt = 1000;
  r._cbFps = 60; // budget = 16.67ms
  r._renderMs = 8; // 在 5.83~10.0 之间 → 中间区间
  const check = makeRunner(r, checkSrc);

  for (let i = 0; i < 20; i++) check(6000 + i * 1000);
  assert.equal(r._autoDegradeLevel, 0, '中间区间不降档');
  assert.equal(r._autoDegradeOverBudget, 0, '中间区间不累积超预算');
  assert.equal(r._autoDegradeUnderBudget, 0, '中间区间不累积低于预算');
});

// ============ 1.6.1 F9：自适应降档开关必须能关、能存、有入口 ============
test('1.6.1 行为：normalizeSettings 保留 performance.autoDegrade=false', () => {
  // 修前：白名单漏了这个字段，false 被整体丢弃 → 渲染端永远读到 true
  const off = S.normalizeSettings({ performance: { autoDegrade: false } });
  assert.equal(off.performance.autoDegrade, false, 'false 必须被保留（否则开关恒开）');
  const on = S.normalizeSettings({ performance: { autoDegrade: true } });
  assert.equal(on.performance.autoDegrade, true);
  // 缺省仍是默认 true
  assert.equal(S.normalizeSettings({}).performance.autoDegrade, true);
  // 非布尔脏值不接收（与其它枚举字段同口径）
  assert.equal(S.normalizeSettings({ performance: { autoDegrade: 'no' } }).performance.autoDegrade, true);
  assert.equal(S.normalizeSettings({ performance: { autoDegrade: 0 } }).performance.autoDegrade, true);
  // 往返：归一化后的结果再归一化必须稳定
  assert.equal(S.normalizeSettings(off).performance.autoDegrade, false, '归一化必须幂等');
});

test('1.6.1：自动降档有 UI 入口，读写链路完整，双语文案成对', () => {
  assert.match(popupHtml, /id="auto-degrade-toggle"/, 'popup.html 缺自动降档开关');
  assert.match(popupHtml, /data-i18n="autoDegrade"/, '开关标签走 i18n');
  assert.match(popup, /autoDegradeToggle: document\.getElementById\('auto-degrade-toggle'\)/,
    'popup.js 未取控件引用');
  assert.match(popup, /el\.autoDegradeToggle\.checked = settings\.performance\?\.autoDegrade !== false/,
    'UI 回填缺省按开（旧配置无 performance 字段）');
  assert.match(popup, /settings\.performance = \{[\s\S]{0,120}?autoDegrade: el\.autoDegradeToggle\.checked/,
    '控件改动必须写回 settings.performance.autoDegrade');

  const zh = JSON.parse(read('_locales/zh_CN/messages.json'));
  const en = JSON.parse(read('_locales/en/messages.json'));
  for (const key of ['autoDegrade', 'autoDegradeDesc']) {
    assert.ok(zh[key] && zh[key].message, 'zh_CN 缺 ' + key);
    assert.ok(en[key] && en[key].message, 'en 缺 ' + key);
    assert.notEqual(zh[key].message, en[key].message, key + ' 中英不应同文');
  }
});

// ============ 1.6.2：写盘归一化（F4）/ 超时回读（F15）/ 图片建失败重试（F13） ============
function sliceFn(src, anchor) {
  const at = src.indexOf(anchor);
  assert.ok(at >= 0, '锚点丢失：' + anchor);
  let depth = 0, end = -1;
  for (let i = src.indexOf('{', at); i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) { end = i + 1; break; }
  }
  assert.ok(end > 0, anchor + ' 括号不配对');
  return src.slice(at, end);
}

test('1.6.2 行为：写盘出口归一化（F4）—— 越界值落盘前夹紧，布尔开关保留', async () => {
  const fnSrc = sliceFn(sw, 'async function persistSettings(');
  let saved = null;
  const sandbox = {
    console,
    normalizeSettings: S.normalizeSettings,
    saveSettings: async (s) => { saved = s; },
    updateBadgeForActiveTab: () => {},
    notifyContentScripts: async () => {},
    setTimeout,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fnSrc + '\nthis.__persist = persistSettings;', sandbox);

  const dirty = S.deepClone(S.DEFAULT_SETTINGS);
  dirty.denoise = { enabled: true, strength: 5 };      // 越界
  dirty.renderScale = 9;                                // 越界
  dirty.performance = { autoDegrade: false };           // 合法布尔
  // 自动调参账本必须原样穿过归一化 —— 丢 applied/userTouched 会让所有权判定失效
  dirty.autoTune = S.normalizeAutoTune({
    version: S.AUTO_TUNE_VERSION, enabled: true,
    applied: { 'denoise.strength': { value: 0.6, at: 123, srcKey: 'k' } },
    previous: { 'denoise.strength': 0.5 },
    userTouched: { 'deband.threshold': true },
    noise: { srcKey: 'k', hiStreak: 1, loStreak: 0 },
  });
  await sandbox.__persist(dirty);

  assert.ok(saved, 'persistSettings 必须调用 saveSettings');
  assert.equal(saved.denoise.strength, 1, '越界强度必须夹到 1 再落盘');
  assert.equal(saved.renderScale, 1, '越界缩放必须夹到 1 再落盘');
  assert.equal(saved.performance.autoDegrade, false, '合法布尔不能被归一化丢掉');
  assert.equal(saved._version, S.CURRENT_SETTINGS_VERSION);
  // 账本三项 + noise 迟滞状态一个都不能少
  assert.ok(saved.autoTune.applied['denoise.strength'], 'applied 被归一化丢掉');
  assert.equal(saved.autoTune.applied['denoise.strength'].value, 0.6);
  assert.equal(saved.autoTune.previous['denoise.strength'], 0.5);
  assert.equal(saved.autoTune.userTouched['deband.threshold'], true);
  // 跨 realm 对象不能 deepStrictEqual（原型不同），逐字段比
  assert.equal(saved.autoTune.noise.srcKey, 'k');
  assert.equal(saved.autoTune.noise.hiStreak, 1);
  assert.equal(saved.autoTune.noise.loStreak, 0);
});

test('1.6.3 行为：超时回读只认补丁叶子（A+C）—— 自动调参改别的字段不误报', async () => {
  // settingsLandedOnDisk 依赖同作用域的四个辅助（getPath / flattenPatch /
  // omitAutoOwned / AUTO_OWNED），沙箱里必须一并注入，否则会落进 catch 判 false
  const constAt = popup.indexOf('  const AUTO_OWNED');
  const constEnd = popup.indexOf(';', popup.indexOf('.concat(', constAt)) + 1;
  const prelude = [
    popup.slice(constAt, constEnd),
    sliceFn(popup, '  function getPath('),
    sliceFn(popup, '  function flattenPatch('),
    sliceFn(popup, '  function omitAutoOwned('),
  ].join('\n');
  const fnSrc = prelude + '\n' + sliceFn(popup, '  async function settingsLandedOnDisk(');
  const base = S.normalizeSettings(S.deepClone(S.DEFAULT_SETTINGS));

  const runWith = async (disk, patch, sent) => {
    const sandbox = {
      console, Promise, setTimeout,
      MESSAGE_TYPES: { GET_SETTINGS: 'GET_SETTINGS' },
      chrome: { runtime: { sendMessage: async () => ({ settings: disk }) } },
      HDRSettings: S,
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(fnSrc + '\nthis.__fn = settingsLandedOnDisk;', sandbox);
    return sandbox.__fn(patch, sent);
  };

  const sent = S.deepClone(base);
  sent.renderScale = 0.8;

  // 1) 核心场景：补丁叶子已落盘，同时自动调参把 denoise.strength 改成了别的值 → 判成功
  const diskOk = S.deepClone(sent);
  diskOk.denoise.strength = 0.55;
  assert.equal(await runWith(diskOk, { renderScale: 0.8 }, sent), true,
    '自动调参改非补丁字段不得导致误报');

  // 2) 补丁叶子没写进去 → 判失败
  const diskMiss = S.deepClone(base);
  assert.equal(await runWith(diskMiss, { renderScale: 0.8 }, sent), false, '补丁叶子缺失必须判未落盘');

  // 3) 用户自己改的自动字段（在补丁里）也不能豁免：磁盘仍是旧值 → 判失败
  const sentD = S.deepClone(base);
  sentD.denoise.strength = 0.4;
  const diskD = S.deepClone(base);
  diskD.denoise.strength = 0.6;
  assert.equal(await runWith(diskD, { denoise: { strength: 0.4 } }, sentD), false,
    '用户显式改过的字段必须严格比');

  // 4) 降级整包（无补丁）：只差自动调参可能写的字段 → 判成功（A 的豁免）
  const diskAuto = S.deepClone(sent);
  diskAuto.denoise.strength = 0.55;
  diskAuto.autoTune = S.normalizeAutoTune({ version: S.AUTO_TUNE_VERSION, enabled: true });
  assert.equal(await runWith(diskAuto, null, sent), true, '账本未记 userTouched 的自动字段应豁免');

  // 5) 降级整包 + 用户碰过的自动字段不一致 → 判失败
  const ledgerTouched = S.normalizeAutoTune({
    version: S.AUTO_TUNE_VERSION, enabled: true,
    userTouched: { 'denoise.strength': true },
  });
  const diskTouched = S.deepClone(sent);
  diskTouched.denoise.strength = 0.55;
  diskTouched.autoTune = ledgerTouched;
  assert.equal(await runWith(diskTouched, null, sent), false, 'userTouched 字段不得豁免');

  // 6) 降级整包 + 普通字段不一致 → 判失败
  const diskPlain = S.deepClone(sent);
  diskPlain.renderScale = 1.0;
  assert.equal(await runWith(diskPlain, null, sent), false, '普通字段不一致必须判未落盘');

  // 7) 回读异常 → false
  const sandboxErr = {
    console, Promise, setTimeout,
    MESSAGE_TYPES: { GET_SETTINGS: 'GET_SETTINGS' },
    chrome: { runtime: { sendMessage: async () => { throw new Error('no receiver'); } } },
    HDRSettings: S,
  };
  sandboxErr.globalThis = sandboxErr;
  vm.createContext(sandboxErr);
  vm.runInContext(fnSrc + '\nthis.__fn = settingsLandedOnDisk;', sandboxErr);
  assert.equal(await sandboxErr.__fn({ renderScale: 0.8 }, sent), false, '回读异常必须判未落盘');
});

test('1.6.2：图片建渲染器失败最多重试 2 次（F13）', () => {
  const m = read('src/content/managers.js');
  assert.match(m, /img\.__hdrImgRetry = \(img\.__hdrImgRetry \|\| 0\) \+ 1/,
    '缺重试计数');
  assert.match(m, /if \(img\.__hdrImgRetry <= 2\) this\.observed\.delete\(img\)/,
    '次数内要放回扫描队列（否则 observed 挡住，这张图到刷新前不再被接管）');
  // 必须先 destroy 再放回，否则残留渲染器占用预算
  const retryAt = m.indexOf('img.__hdrImgRetry');
  const window = m.slice(Math.max(0, retryAt - 400), retryAt);
  assert.ok(window.includes('renderer.destroy()'), '必须先销毁再决定重试');
});

// ============ 1.6.3 A+C：差分写入 + 只认补丁叶子 ============
test('1.6.3 行为：diffSettings 只产出用户改过的叶子，排除账本与版本', () => {
  const base = S.normalizeSettings(S.deepClone(S.DEFAULT_SETTINGS));
  const next = S.deepClone(base);
  next.bt2446a.exposure = 1.2;          // 嵌套叶子
  next.renderScale = 0.8;
  next.autoTune = { hacked: true };      // 账本不进补丁
  next._version = 999;                   // 版本由 SW 维护
  const patch = S.diffSettings(base, next);
  assert.deepEqual(Object.keys(patch).sort(), ['bt2446a', 'renderScale']);
  assert.equal(patch.renderScale, 0.8);
  assert.equal(patch.bt2446a.exposure, 1.2);
  assert.equal(patch.bt2446a.targetWhite, undefined, '未改的同级字段不能进补丁');
  assert.equal(patch.autoTune, undefined);
  assert.equal(patch._version, undefined);
  // 无改动 → 空补丁（跨 realm 对象不能 deepEqual，判键数为 0）
  assert.equal(Object.keys(S.diffSettings(base, S.deepClone(base))).length, 0);
});

test('1.6.3 行为：applySettingsPatch 合并到磁盘现值，未覆盖字段保持磁盘值', () => {
  const disk = S.normalizeSettings(S.deepClone(S.DEFAULT_SETTINGS));
  disk.denoise.strength = 0.55;          // 自动调参刚写的值
  const merged = S.applySettingsPatch(disk, { renderScale: 0.8, bt2446a: { exposure: 1.2 } });
  assert.equal(merged.renderScale, 0.8, '补丁字段要生效');
  assert.equal(merged.bt2446a.exposure, 1.2);
  assert.equal(merged.bt2446a.targetWhite, disk.bt2446a.targetWhite, '同级未改字段保留磁盘值');
  assert.equal(merged.denoise.strength, 0.55, '补丁未触及的自动字段不得被盖回');
  // 原型污染键必须被丢弃
  const evil = S.applySettingsPatch(disk, JSON.parse('{"__proto__":{"polluted":1}}'));
  assert.equal({}.polluted, undefined);
  assert.equal(evil.polluted, undefined);
});

test('1.6.3 行为：popup 有基准时只发补丁；空补丁不写盘；成功后基准取 SW 回传值', async () => {
  const start = fnAt(popup, 'setSaveState');
  const end = popup.indexOf('  async function fetchStatus() {');
  const block = popup.slice(start, end);
  const hint = { textContent: '' };
  const sentMsgs = [];
  const base = S.normalizeSettings(S.deepClone(S.DEFAULT_SETTINGS));
  base.denoise.strength = 0.4;
  const persisted = S.deepClone(base);
  persisted.denoise.strength = 0.55;     // 服务端回传：自动调参写过
  persisted.renderScale = 0.9;

  const mk = (settingsObj, resp) => {
    const ctx = {
      console, Promise, setTimeout, clearTimeout,
      chrome: { runtime: { sendMessage: async (m) => { sentMsgs.push(m); return resp; } } },
      el: {
        advancedSaveBar: { classList: { remove() {}, add() {} } },
        advancedSaveHint: hint, advancedSave: { disabled: false },
      },
      MESSAGE_TYPES: { SET_SETTINGS: 'SET_SETTINGS' },
      HDRSettings: S,
      t: (k, f) => f,
      clampByRange: (k, v, f) => v,
      sdrSliderRelevant: () => false,
      settings: settingsObj,
      baseSnapshot: S.deepClone(base),
      advancedDirty: true,
      settingsLoadFailed: false,
      render() {},
    };
    ctx.globalThis = ctx;
    vm.createContext(ctx);
    vm.runInContext(block + '\nthis.api = { save, flushSave };', ctx);
    return ctx;
  };

  // 用户只改了 renderScale：补丁里不能出现 denoise（否则会把 0.55 盖回 0.4）
  const userSettings = S.deepClone(base);
  userSettings.renderScale = 0.9;
  const ctx = mk(userSettings, { success: true, settings: persisted });
  assert.equal(await ctx.api.save(), true);
  const msg = sentMsgs.find((m) => m.type === 'SET_SETTINGS');
  assert.ok(msg, '必须发出 SET_SETTINGS');
  assert.equal(msg.data.patch.renderScale, 0.9);
  assert.equal(msg.data.patch.denoise, undefined, '用户没碰的自动字段不得进补丁');
  // 基准记「本次提交的那份」（0.4）；若改记磁盘值（0.55），下次保存会把
  // 界面的 0.4 当成用户改动重新发出去 —— 自动调参的值又被盖掉。
  assert.equal(ctx.baseSnapshot.denoise.strength, 0.4, '基准必须记提交值，不能记磁盘值');

  // 第二次保存：自动调参已在磁盘写了 0.55，用户只改 renderScale —— 补丁仍不得含 denoise
  sentMsgs.length = 0;
  ctx.settings.renderScale = 0.7;
  assert.equal(await ctx.api.save(), true);
  const msg2 = sentMsgs.find((m) => m.type === 'SET_SETTINGS');
  assert.ok(msg2, '第二次保存必须发出');
  assert.equal(msg2.data.patch.renderScale, 0.7);
  assert.equal(msg2.data.patch.denoise, undefined, '磁盘的自动字段不能被当成用户改动再发一遍');

  // 没有改动：不写盘，直接显示已保存
  sentMsgs.length = 0;
  const ctx2 = mk(S.deepClone(base), { success: true });
  assert.equal(await ctx2.api.save(), true);
  assert.equal(sentMsgs.filter((m) => m.type === 'SET_SETTINGS').length, 0, '空补丁不应写盘');
  assert.equal(hint.textContent, '已保存');
});

test('1.6.3 行为：SW 收到补丁后合并到磁盘现值，不覆盖自动调参的新值', async () => {
  const text = read('src/background/service-worker.js');
  const a = text.indexOf('async function saveSettings(settings) {');
  const b = text.indexOf('chrome.runtime.onMessage.addListener');
  const block = text.slice(a, b);
  const base = S.normalizeSettings(S.deepClone(S.DEFAULT_SETTINGS));
  const disk = S.deepClone(base);
  disk.denoise.strength = 0.55;
  let saved = null;
  const ctx = {
    console, Promise,
    chrome: { storage: { local: { set: async (o) => { saved = o.hdr_vision_global; } } } },
    notifyContentScripts: async () => {},
    updateBadgeForActiveTab: () => {},
    STORAGE_KEY: 'hdr_vision_global',
    normalizeSettings: S.normalizeSettings,
    applySettingsPatch: S.applySettingsPatch,
    getSettings: async () => S.deepClone(disk),
    applyUserDiff: async () => {},
    normalizeAutoTune: (x) => x,
    AUTO_TUNE_WRITABLE: [],
    AUTO_TUNE_ACCESSORS: {},
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(block + '\nthis.api = { enqueueSettingsUpdate };', ctx);

  const incoming = S.deepClone(base);
  incoming.renderScale = 0.8;
  incoming.denoise.strength = 0.4;      // 弹窗里的旧快照
  const ret = await ctx.api.enqueueSettingsUpdate(incoming, { renderScale: 0.8 });
  assert.equal(saved.renderScale, 0.8, '补丁字段必须落盘');
  assert.equal(saved.denoise.strength, 0.55, '未被补丁触及的自动字段必须保持磁盘值');
  assert.ok(ret && ret.renderScale === 0.8, '必须回传落盘结果给 popup');
});

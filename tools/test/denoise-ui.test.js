// ============================================================================
// denoise-ui.test.js —— 1.3.36：B1 前置去噪的 popup 界面 + 诊断读数链路
//
// 覆盖：
//   - popup.html：两个新 setting-item（强度项初始隐藏）
//   - popup.js：el 映射 / render 同步 / listeners / 诊断行人话格式
//   - renderers：_lastNoiseReadout 记录与销毁清理
//   - controller：diag.autoTune.noise 读数字段
//   - locale：六键进两个文件
//
// 运行：node --test tools/test/denoise-ui.test.js
// ============================================================================
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
// 阶段 1 拆分后按拼接口径读取（纯搬迁，锚点语义不变）
const readRenderers = () => read('src/content/video.js') + '\n' + read('src/content/image.js');

const popup = read('src/popup/popup.js');
const html = read('src/popup/popup.html');
const renderers = readRenderers();
const controller = read('src/content/controller.js');
const localeEn = read('_locales/en/messages.json');
const localeZh = read('_locales/zh_CN/messages.json');

// ---------- popup.html ----------
test('行为：popup.html 两个新 setting-item，强度项初始隐藏', () => {
  assert.ok(html.includes('id="denoise-toggle-item"'), 'html 缺 denoise-toggle-item');
  assert.ok(html.includes('id="denoise-strength-item"'), 'html 缺 denoise-strength-item');
  // 强度项初始隐藏（仿 grain：开关关闭时不留死滑块）
  assert.match(html, /class="setting-item hidden" id="denoise-strength-item"/,
    'denoise-strength-item 必须初始 hidden');
  // 滑块范围走 data-range（唯一来源 RANGES）
  assert.match(html, /<input type="range" id="denoise-strength" value="0.6" data-range="denoiseStrength"/,
    '强度滑块必须 data-range="denoiseStrength"');
});

// ---------- popup.js：el 映射 ----------
test('行为：popup el 映射覆盖 denoise 五元素', () => {
  for (const id of ['denoise-toggle', 'denoise-toggle-item', 'denoise-strength',
    'denoise-strength-value', 'denoise-strength-item']) {
    assert.ok(popup.includes(`getElementById('${id}')`), `el 缺映射 ${id}`);
  }
});

// ---------- popup.js：render 同步 ----------
test('行为：popup render 同步开关/滑块 + 强度项展开逻辑', () => {
  assert.match(popup, /el\.denoiseToggle\.checked = settings\.denoise\?\.enabled === true;/,
    'render 同步去噪开关（可选链防御旧配置）');
  assert.match(popup, /el\.denoiseStrength\.value = settings\.denoise\?\.strength \?\? 0\.6;/,
    'render 同步强度滑块（缺省 0.6）');
  assert.match(popup, /el\.denoiseStrengthItem\.classList\.toggle\('hidden', settings\.denoise\?\.enabled !== true\)/,
    'render 按开关态展开/收起强度项');
});

// ---------- popup.js：listeners ----------
test('行为：popup listeners —— 开关/强度', () => {
  assert.match(popup, /el\.denoiseToggle\.addEventListener\('change'/);
  assert.match(popup, /el\.denoiseStrength\.addEventListener\('input'/);
  // 开关切换同步展开强度项（监听器与 render 双写同一判据）
  const toggleSrc = popup.slice(
    popup.indexOf("el.denoiseToggle.addEventListener('change'"),
    popup.indexOf("el.denoiseStrength.addEventListener('input'"));
  assert.match(toggleSrc, /denoiseStrengthItem\.classList\.toggle\('hidden', !settings\.denoise\.enabled\)/,
    '开关监听器要同步展开强度项');
  // 强度写入 settings.denoise.strength
  assert.match(popup, /settings\.denoise\.strength = v;/);
});

// ---------- popup.js：诊断行人话格式 ----------
test('行为：诊断行 —— denoise.strength 带噪声读数时用人话格式', () => {
  // 带读数：源噪声 x → 去噪 y（tf 占位符插值，locale 键真用）
  const rowStart = popup.indexOf("const parts = Object.keys(at.applied).map((field)");
  assert.ok(rowStart >= 0, '诊断行组装代码必须存在');
  const rowSrc = popup.slice(rowStart, rowStart + 2200);
  assert.match(rowSrc, /field === 'denoise\.strength' && at\.noise/,
    'denoise.strength 分支要读 at.noise 读数');
  assert.match(rowSrc, /tf\(hasP90 \? 'denoiseAutoAppliedP90' : 'denoiseAutoApplied',/,
    'p90 有读数用 P90 模板、无读数回退旧模板（locale 键真用）');
  assert.match(rowSrc, /'源噪声 \{score\}（p90 \{p90\}）→ 去噪 \{strength\}'/,
    'P90 模板带 {p90} 占位符');
  assert.match(rowSrc, /vars\.p90 = at\.noise\.p90;/,
    'p90 只在有读数时进插值变量（没有时 {p90} 不能留成字面量）');
  // 无读数（旧脚本/探针未跑）→ 退回通用 field: from→to 格式
  assert.match(rowSrc, /return field \+ ': ' \+ \(from === undefined \? '缺失' : from\) \+ '→' \+ to;/,
    '无读数退回通用格式');
});

// ---------- renderers：读数留档 ----------
test('行为：探针成功读数留档 _lastNoiseReadout（含 score/p90/srcKey/at）', () => {
  const at = renderers.indexOf('this._lastNoiseReadout = { score, p90: p90Score, srcKey, at: Date.now() };');
  assert.ok(at >= 0, '读数留档赋值必须存在');
  // 留档在发送 NOISE_SCORE 之后 —— 发送失败也留档（面板排查面更大）
  const sendAt = renderers.lastIndexOf('MESSAGE_TYPES.NOISE_SCORE', at);
  assert.ok(sendAt >= 0 && sendAt < at, '留档必须在 NOISE_SCORE 发送之后');
  // 初始化与销毁清理
  assert.match(renderers, /this\._lastNoiseReadout = null;/);
  assert.match(renderers, /destroyed = true;[\s\S]{0,400}?this\._lastNoiseReadout = null;/,
    'destroy 清空读数（悬空读数不进诊断）');
});

// ---------- controller：diag.noise 字段 ----------
test('行为：controller diag.autoTune 带 noise 读数（只读展示，整体转发）', () => {
  const at = controller.indexOf('noise: (active && active._lastNoiseReadout)');
  assert.ok(at >= 0, 'diag.autoTune.noise 字段必须存在');
  const src = controller.slice(at, at + 400);
  // 整体转发而不是按字段白名单挑：白名单就是字段「静默死亡」的入口 ——
  // p90 曾经在渲染器侧算好、随消息上报，最后在这条边界上被丢掉。
  assert.match(src, /\{ \.\.\.active\._lastNoiseReadout \}/,
    'noise 必须整体转发留档对象，不挑字段');
  // 整体转发的前提：渲染器确实写全了这些字段（缺 p90 就等于没转发）
  assert.match(renderers,
    /this\._lastNoiseReadout = \{ score, p90: p90Score, srcKey, at: Date\.now\(\) \}/,
    'score / p90 / srcKey / at 都要写进留档');
  // 只读展示：不进账本（不写 applied/previous）
  assert.doesNotMatch(src, /applied\[|previous\[|persist|storage/,
    'noise 字段是只读展示，不参与账本');
});

// ---------- i18n ----------
test('行为：七键进两个 locale', () => {
  for (const key of ['denoiseEnabled', 'denoiseEnabledDesc', 'denoiseVideoOnly',
    'denoiseStrengthLabel', 'denoiseStrengthDesc', 'denoiseAutoApplied',
    'denoiseAutoAppliedP90']) {
    assert.ok(localeEn.includes(`"${key}"`), `en 缺 ${key}`);
    assert.ok(localeZh.includes(`"${key}"`), `zh_CN 缺 ${key}`);
  }
  // denoiseAutoApplied 带占位符（tf 插值真用）
  for (const loc of [localeEn, localeZh]) {
    assert.match(loc, /"denoiseAutoApplied": \{[\s\S]*?\{score\}[^\n]*\{strength\}/,
      'denoiseAutoApplied 必须带 {score}/{strength} 占位符');
    assert.match(loc, /"denoiseAutoAppliedP90": \{[\s\S]*?\{score\}[^\n]*\{p90\}[^\n]*\{strength\}/,
      'denoiseAutoAppliedP90 必须带 {score}/{p90}/{strength} 占位符');
  }
});

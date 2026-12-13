'use strict';
// 1.3.34：A1 输出抖动 + A2 胶片颗粒 —— 源码锚点 + 行为测试
//
// 覆盖：
//   - uniform 4 新字段进单源模板（UNIFORM_FIELDS）
//   - 蓝噪声 tile 存在且低频能量达标（防「生成器改坏没人发现」）
//   - 两个 return 点各一次调用（图片路径不接）
//   - schema：默认值 / RANGES / v18 迁移 / normalize clamp
//   - computeUniformData 填充 4 字段（真实函数跑 vm）
//   - frameSeed 递增条件含 dither/grain
//   - 基线 harness 天然旁路（BASE 不含新字段 —— 零初始化 uniform）
//   - popup：el 映射 / render / listeners
//   - locale：十键进两个文件

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const test = require('node:test');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '..', '..');
// M-1：renderers 拆成多文件后，测试要拼接全文（见 harness 的说明）
const { renderersBundle } = require('./lib/settings-harness');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const shaders = read('src/content/shaders.js');
const utilsSrc = read('src/content/utils.js');
const schemaSrc = read('src/shared/settings-schema.js');
const renderers = renderersBundle;
const popup = read('src/popup/popup.js');
const html = read('src/popup/popup.html');
const localeEn = read('_locales/en/messages.json');
const localeZh = read('_locales/zh_CN/messages.json');
const baselineSrc = read('tools/baseline.js');

// ---------- 加载 schema（真实模块，vm 隔离） ----------
const ctx = { console };
ctx.globalThis = ctx;
vm.createContext(ctx);
vm.runInContext(read('src/shared/tone-math.js'), ctx);
vm.runInContext(schemaSrc, ctx);
const S = ctx.HDRSettings;

// ---------- UNIFORM_FIELDS 索引（文本提取，与 shaders.js 单源一致） ----------
const fieldsMatch = shaders.match(/const UNIFORM_FIELDS = \[([\s\S]*?)\];/);
assert.ok(fieldsMatch, 'UNIFORM_FIELDS 锚点丢失');
const FIELDS = fieldsMatch[1].match(/'([^']+)'/g).map((s) => s.slice(1, -1));
const U = Object.fromEntries(FIELDS.map((n, i) => [n, i]));

// ---------- 抽取 utils.js 顶层函数（花括号配对） ----------
function loadUtilsFn(names, extraCtx) {
  const sandbox = {
    console,
    HDRSettings: S,
    ...extraCtx,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  for (const name of names) {
    const at = utilsSrc.indexOf(`function ${name}(`);
    if (at < 0) throw new Error(`测试锚点丢失：utils.js 里找不到 ${name}()`);
    let depth = 0;
    let end = -1;
    for (let i = utilsSrc.indexOf('{', at); i < utilsSrc.length; i++) {
      if (utilsSrc[i] === '{') depth++;
      else if (utilsSrc[i] === '}' && --depth === 0) { end = i + 1; break; }
    }
    vm.runInContext(utilsSrc.slice(at, end), sandbox);
  }
  return sandbox;
}

// ==================================================================
// uniform 字段
// ==================================================================
test('行为：UNIFORM_FIELDS 含 4 个新字段（dither/grain）', () => {
  for (const f of ['ditherEnabled', 'grainEnabled', 'grainAmount', 'grainScale']) {
    assert.ok(FIELDS.includes(f), `缺字段 ${f}`);
  }
  assert.ok(FIELDS.length >= 36 && FIELDS.length <= 64, '字段数越界（UNIFORM_FLOATS 守卫）');
});

// ==================================================================
// 着色器锚点
// ==================================================================
test('行为：蓝噪声 tile 存在且低频能量达标（<0.25）', () => {
  assert.match(shaders, /const BLUE_NOISE_TILE: array<f32, 1024>/);
  const m = shaders.match(/const BLUE_NOISE_TILE: array<f32, 1024> = array<f32, 1024>\(\n([\s\S]*?)\);/);
  assert.ok(m, 'tile 字面量提取失败');
  const values = m[1].split(',').map((s) => parseFloat(s)).filter((v) => isFinite(v));
  assert.equal(values.length, 1024, 'tile 应为 32×32 = 1024 值');
  assert.ok(values.every((v) => v >= 0 && v <= 1), 'tile 值应在 [0,1]');
  // 低频能量冒烟检查（与生成器同口径）
  let total = 0, low = 0;
  for (let y = 0; y < 32; y++) {
    for (let x = 0; x < 32; x++) {
      const v = values[y * 32 + x];
      total += v * v;
      const right = values[y * 32 + (x + 1) % 32];
      const down = values[(y + 1) % 32 * 32 + x];
      const diff = (v - right) ** 2 + (v - down) ** 2;
      if (diff < 0.02) low += v * v;
    }
  }
  const ratio = low / total;
  assert.ok(ratio < 0.25, `低频能量 ${ratio.toFixed(4)} 偏高（蓝噪声应 <0.25）`);
});

test('行为：blueNoiseAt / ditherOutput / applyGrain 函数存在', () => {
  assert.match(shaders, /fn blueNoiseAt\(uv: vec2<f32>, scale: f32\)/);
  assert.match(shaders, /fn ditherOutput\(color: vec3<f32>, uv: vec2<f32>\)/);
  assert.match(shaders, /fn applyGrain\(color: vec3<f32>, uv: vec2<f32>\)/);
  // 抖动幅度固定 ±0.5 LSB（n/255，n∈[-0.5,0.5]）
  assert.match(shaders, /n \/ 255\.0/);
  // 颗粒亮度掩蔽（深影/高光衰减）
  assert.match(shaders, /smoothstep\(0\.04, 0\.25, l\) \* \(1\.0 - smoothstep\(0\.85, 1\.0, l\)\)/);
});

test('行为：video 两个 return 点各一次调用；图片路径不接', () => {
  // 定义 1 处 + 调用 2 处：调用点带实参（color/finalColor），定义带类型标注
  const ditherCalls = shaders.match(/= ditherOutput\((color|finalColor)/g);
  const grainCalls = shaders.match(/= applyGrain\((color|finalColor)/g);
  assert.equal(ditherCalls.length, 2, 'ditherOutput 应恰好 2 处调用');
  assert.equal(grainCalls.length, 2, 'applyGrain 应恰好 2 处调用');
  // 图片模板不含输出噪声函数
  const imgStart = shaders.indexOf('const imageShaderCode');
  const imgEnd = shaders.indexOf('const ', imgStart + 10);
  const imgRegion = shaders.slice(imgStart, imgEnd);
  assert.ok(!imgRegion.includes('outputNoiseFunctions'), '图片 shader 不应接入输出噪声');
  assert.ok(!imgRegion.includes('ditherOutput'), '图片 shader 不应有抖动调用');
  // 16float 守卫存在（两条路径都判 outputIsHDR < 0.5）
  const guards = shaders.match(/uniforms\.outputIsHDR < 0\.5/g);
  assert.ok(guards && guards.length >= 2, '两条路径都应有 16float 守卫');
});

// ==================================================================
// schema
// ==================================================================
test('行为：默认值 —— dither 开 / grain 关（干净源不加噪）', () => {
  assert.equal(S.DEFAULT_SETTINGS.dither.enabled, true);
  assert.equal(S.DEFAULT_SETTINGS.grain.enabled, false);
  assert.equal(S.DEFAULT_SETTINGS.grain.amount, 0.15);
  assert.equal(S.DEFAULT_SETTINGS.grain.scale, 32);
});

test('行为：RANGES 域 —— grainAmount 0~0.5 / grainScale 8~64', () => {
  assert.equal(S.RANGES.grainAmount.min, 0);
  assert.equal(S.RANGES.grainAmount.max, 0.5);
  assert.equal(S.RANGES.grainScale.min, 8);
  assert.equal(S.RANGES.grainScale.max, 64);
});

test('行为：v19 迁移只补缺省，不动既有参数', () => {
  const s = S.migrateSettings({ _version: 17, deband: { threshold: 0.02 }, dither: { enabled: false } });
  assert.equal(s._version, 19);
  assert.equal(s.dither.enabled, false, '显式存过的值原样保留');
  assert.equal(s.deband.threshold, 0.02, '既有参数不动');
  const s2 = S.migrateSettings({ _version: 17 });
  assert.equal(s2.dither.enabled, true, '缺省补默认');
  assert.equal(s2.grain.enabled, false);
  assert.equal(s2.grain.amount, 0.15);
  assert.equal(s2.grain.scale, 32);
  // v16 直接跳 v18 也补
  const s3 = S.migrateSettings({ _version: 16 });
  assert.equal(s3._version, 19);
  assert.equal(s3.dither.enabled, true);
});

test('行为：normalizeSettings 域 clamp + 白名单', () => {
  const norm = S.normalizeSettings({
    dither: { enabled: 'yes' },
    grain: { enabled: true, amount: 99, scale: 2 },
  });
  assert.equal(norm.dither.enabled, true, '非布尔忽略，走默认');
  assert.equal(norm.grain.enabled, true);
  assert.equal(norm.grain.amount, 0.5, 'amount 越界夹紧到上限');
  assert.equal(norm.grain.scale, 8, 'scale 越界夹紧到下界');
  // 无字段 → 默认
  const bare = S.normalizeSettings({});
  assert.equal(bare.dither.enabled, true);
  assert.equal(bare.grain.enabled, false);
});

// ==================================================================
// computeUniformData 填充
// ==================================================================
test('行为：computeUniformData 填充 4 字段（真实函数）', () => {
  // toneCache 是 utils.js 模块级缓存（resolveToneTargets 读写它），
  // HdrToneMath 缺失时 resolveToneTargets 有兜底 —— 桩即可
  const sb = loadUtilsFn(['clampUnit', 'resolveToneTargets', 'computeUniformData'], {
    toneCache: {},
    U,
  });
  const out = new Float32Array(FIELDS.length);
  sb.computeUniformData(S.deepClone(S.DEFAULT_SETTINGS), 1920, 1080, 1 / 1920, 1 / 1080, 0, null, out, {});
  assert.equal(out[U.ditherEnabled], 1.0);
  assert.equal(out[U.grainEnabled], 0.0);
  // Float32 存储精度（0.15 → 0.15000000596046448）
  assert.ok(Math.abs(out[U.grainAmount] - 0.15) < 1e-6, 'grainAmount 填充');
  assert.equal(out[U.grainScale], 32);
  // 用户配置透传
  const s = S.deepClone(S.DEFAULT_SETTINGS);
  s.grain.enabled = true;
  s.grain.amount = 0.3;
  s.grain.scale = 48;
  const out2 = new Float32Array(FIELDS.length);
  sb.computeUniformData(s, 1920, 1080, 1 / 1920, 1 / 1080, 0, null, out2, {});
  assert.equal(out2[U.grainEnabled], 1.0);
  assert.ok(Math.abs(out2[U.grainAmount] - 0.3) < 1e-6, 'grainAmount 透传');
  assert.equal(out2[U.grainScale], 48);
});

// ==================================================================
// frameSeed 递增条件
// ==================================================================
// 从 renderers.js 取一个类方法声明文本（缩进 2 空格 + 方法名），用于行为测试。
function extractClassMethod(src, name) {
  const at = src.indexOf('  ' + name + '(');
  assert.ok(at > 0, '找不到方法 ' + name);
  let depth = 0;
  let end = -1;
  for (let i = src.indexOf('{', at); i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) { end = i + 1; break; }
  }
  assert.ok(end > 0, name + ' 括号不配对');
  const text = src.slice(at, end);
  const params = text.slice(text.indexOf('(') + 1, text.indexOf(')'));
  const body = text.slice(text.indexOf('{') + 1, text.lastIndexOf('}'));
  return new Function(params, body);
}

test('行为：frameSeed 只在 dither/grain 开启且 8bit 画布时前进（P-1）', () => {
  const advance = extractClassMethod(renderers, '_advanceFrameSeed');
  const mk = (canvasFormat, dither, grain, deband) => ({
    canvasFormat,
    _frameSeed: 0,
    settings: { dither: { enabled: dither }, grain: { enabled: grain }, deband: { enabled: deband } },
  });

  // 消费者开着 + 8bit 画布 → 每帧前进
  let r = mk('bgra8unorm', true, false, false);
  assert.equal(advance.call(r), true, 'dither 开 + 8bit 必须前进');
  assert.equal(r._frameSeed, 1);
  r = mk('bgra8unorm', false, true, false);
  assert.equal(advance.call(r), true, 'grain 开 + 8bit 必须前进');

  // P-1 的核心：deband 不是种子的消费者，开着也不能让种子动
  r = mk('bgra8unorm', false, false, true);
  assert.equal(advance.call(r), false, 'deband 开不足以让种子前进（它不读 noiseSlide）');
  assert.equal(r._frameSeed, 0, '种子必须保持常量，uniform 去重才能命中');

  // HDR 画布（16float）下 shader 整个跳过输出端附加 → 冻结
  r = mk('rgba16float', true, true, true);
  assert.equal(advance.call(r), false, '16float 画布必须冻结种子');
  assert.equal(r._frameSeed, 0);

  // 回绕与幂等
  r = mk('bgra8unorm', true, false, false);
  r._frameSeed = 999;
  advance.call(r);
  assert.equal(r._frameSeed, 0, '种子必须回绕到 0，不能无限增大');

  // 设置缺失也不能抛（起播早期 settings 可能还没到）
  r = { canvasFormat: 'bgra8unorm', _frameSeed: 0, settings: null };
  assert.equal(advance.call(r), false);
});

// ==================================================================
// 基线旁路（§4 决策：基线采集时输出端附加必须禁用）
// ==================================================================
test('行为：基线 harness 天然旁路 —— BASE 不含 dither/grain 字段', () => {
  // baseline.js 的 uniform 数组零初始化，BASE 显式列字段；新字段不在
  // BASE 里就保持 0 → 抖动/颗粒在基线采集时自动关闭。红线：谁把
  // ditherEnabled 加进 BASE，基线就会被 ±0.5 LSB 噪声污染（阈值 1/255）。
  assert.ok(!/ditherEnabled/.test(baselineSrc), 'BASE 出现 ditherEnabled —— 基线旁路失效');
  assert.ok(!/grainEnabled/.test(baselineSrc), 'BASE 出现 grainEnabled —— 基线旁路失效');
  assert.ok(!/grainAmount/.test(baselineSrc), 'BASE 出现 grainAmount');
});

// ==================================================================
// popup
// ==================================================================
test('行为：popup el 映射覆盖 dither/grain 九元素', () => {
  for (const id of ['dither-toggle', 'grain-toggle', 'grain-amount', 'grain-scale',
    'grain-amount-item', 'grain-scale-item', 'grain-amount-value', 'grain-scale-value',
    'dither-toggle-item', 'grain-toggle-item']) {
    assert.ok(popup.includes(`getElementById('${id}')`), `el 缺映射 ${id}`);
  }
});

test('行为：popup render 同步开关/滑块 + 颗粒项展开逻辑', () => {
  assert.match(popup, /el\.ditherToggle\.checked = settings\.dither\.enabled/);
  assert.match(popup, /el\.grainToggle\.checked = settings\.grain\.enabled/);
  assert.match(popup, /el\.grainAmountItem\.classList\.toggle\('hidden', !settings\.grain\.enabled\)/);
});

test('行为：popup listeners —— 开关/幅度/粗细', () => {
  assert.match(popup, /el\.ditherToggle\.addEventListener\('change'/);
  assert.match(popup, /el\.grainToggle\.addEventListener\('change'/);
  assert.match(popup, /el\.grainAmount\.addEventListener\('input'/);
  assert.match(popup, /el\.grainScale\.addEventListener\('input'/);
});

test('行为：popup.html 四个新 setting-item', () => {
  for (const id of ['dither-toggle-item', 'grain-toggle-item', 'grain-amount-item', 'grain-scale-item']) {
    assert.ok(html.includes(`id="${id}"`), `html 缺 ${id}`);
  }
  // 颗粒参数项初始隐藏
  assert.match(html, /class="setting-item hidden" id="grain-amount-item"/);
  assert.match(html, /class="setting-item hidden" id="grain-scale-item"/);
});

// ==================================================================
// i18n
// ==================================================================
test('行为：十键进两个 locale', () => {
  for (const key of ['ditherEnabled', 'ditherEnabledDesc', 'ditherVideoOnly',
    'grainEnabled', 'grainEnabledDesc', 'grainVideoOnly',
    'grainAmountLabel', 'grainAmountDesc', 'grainScaleLabel', 'grainScaleDesc']) {
    assert.ok(localeEn.includes(`"${key}"`), `en 缺 ${key}`);
    assert.ok(localeZh.includes(`"${key}"`), `zh_CN 缺 ${key}`);
  }
});

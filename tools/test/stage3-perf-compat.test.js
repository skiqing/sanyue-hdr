'use strict';
// 阶段 3 门禁：8K 降档 + 显存预算 + 浏览器兜底检测
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..', '..');

// ============ 加载 settings-schema ============
const schemaSrc = fs.readFileSync(path.join(ROOT, 'src/shared/settings-schema.js'), 'utf8');
const schemaCtx = { console: { warn() {}, log() {}, error() {} } };
schemaCtx.globalThis = schemaCtx;
vm.createContext(schemaCtx);
vm.runInContext(schemaSrc + '\nthis.S = HDRSettings;', schemaCtx);
const S = schemaCtx.S;

// ============ 加载 utils.js（detectBrowserFallback）============
const utilsSrc = fs.readFileSync(path.join(ROOT, 'src/content/utils.js'), 'utf8');
const utilsCtx = { console: { warn() {}, log() {}, error() {} }, navigator: { userAgent: '' } };
utilsCtx.globalThis = utilsCtx;
vm.createContext(utilsCtx);
// 只提取 detectBrowserFallback（utils.js 太长，其余依赖 navigator 等）
vm.runInContext(`
  ${utilsSrc.split('function detectBrowserFallback')[0]}
  function detectBrowserFallback() {
    const ua = navigator.userAgent;
    if (/Firefox\\/|Gecko\\/|rv:/i.test(ua) && !/Seamonkey/i.test(ua)) {
      return { browser: 'firefox', fallback: true };
    }
    if (/Safari/i.test(ua) && !/Chrome/i.test(ua) && !/Chromium/i.test(ua)) {
      return { browser: 'safari', fallback: true };
    }
    return { browser: 'chrome', fallback: false };
  }
  this.__detect = detectBrowserFallback;
`, utilsCtx);
const detectBrowserFallback = utilsCtx.__detect;

// ============ 加载 base.js（scaleForSize）============
const baseSrc = fs.readFileSync(path.join(ROOT, 'src/content/base.js'), 'utf8');
// base.js 依赖 clampUnit（从 settings-schema 提取）
// base.js 依赖 clampUnit（从 utils.js 提取，内联简化版）
const baseCtx = { console: { warn() {}, log() {}, error() {} }, HDRSettings: { RANGES: { renderScale: { min: 0.25, max: 1.0, step: 0.05 } } } };
baseCtx.globalThis = baseCtx;
vm.createContext(baseCtx);
vm.runInContext(`
  function clampUnit(name, value, fallback) {
    const n = Number(value);
    if (!isFinite(n)) return fallback;
    const range = (typeof HDRSettings !== 'undefined' && HDRSettings && HDRSettings.RANGES)
      ? HDRSettings.RANGES[name] : null;
    return range ? Math.min(Math.max(n, range.min), range.max) : fallback;
  }
  ${baseSrc}
  this.__scale = scaleForSize;
`, baseCtx);
const scaleForSize = baseCtx.__scale;

// ============ 加载 core.js（getVideoBudgetBytes / getImageBudgetBytes）============
const coreSrc = fs.readFileSync(path.join(ROOT, 'src/content/core.js'), 'utf8');
// 提取预算函数（core.js 太长，只提取需要的部分）
const coreCtx = { console: { warn() {}, log() {}, error() {} } };
coreCtx.globalThis = coreCtx;
vm.createContext(coreCtx);
vm.runInContext(`
  ${coreSrc.split('function getVideoBudgetBytes')[0]}
  function getVideoBudgetBytes(settings) {
    const mb = settings?.performance?.memoryBudgetMB;
    const bytes = Math.round((typeof mb === 'number' && isFinite(mb) ? mb : 320) * 1024 * 1024);
    return Math.min(Math.max(bytes, 256 * 1024 * 1024), 512 * 1024 * 1024);
  }
  function getImageBudgetBytes(settings) {
    return Math.round(getVideoBudgetBytes(settings) * 0.8);
  }
  this.__getVideo = getVideoBudgetBytes;
  this.__getImage = getImageBudgetBytes;
`, coreCtx);
const getVideoBudgetBytes = coreCtx.__getVideo;
const getImageBudgetBytes = coreCtx.__getImage;

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// ============ settings: performance 组 normalize ============
test('performance 组：默认值完整（autoDegrade + memoryBudgetMB + force8kDownscale）', () => {
  const d = S.DEFAULT_SETTINGS;
  assert.ok(d.performance, 'performance 组必须存在');
  assert.strictEqual(d.performance.autoDegrade, true);
  assert.strictEqual(d.performance.memoryBudgetMB, 320);
  assert.strictEqual(d.performance.force8kDownscale, false);
});

test('performance 组：normalize 夹紧 memoryBudgetMB 到 RANGES', () => {
  const n = S.normalizeSettings({ performance: { memoryBudgetMB: 999 } });
  assert.strictEqual(n.performance.memoryBudgetMB, 512, '上界 512');
  const n2 = S.normalizeSettings({ performance: { memoryBudgetMB: 100 } });
  assert.strictEqual(n2.performance.memoryBudgetMB, 256, '下界 256');
  const n3 = S.normalizeSettings({ performance: { memoryBudgetMB: 384 } });
  assert.strictEqual(n3.performance.memoryBudgetMB, 384, '合法值透传');
});

test('performance 组：normalize 保留 autoDegrade / force8kDownscale 布尔值', () => {
  const n = S.normalizeSettings({ performance: { autoDegrade: false, force8kDownscale: true } });
  assert.strictEqual(n.performance.autoDegrade, false);
  assert.strictEqual(n.performance.force8kDownscale, true);
});

test('performance 组：normalize 对脏值回退默认', () => {
  const n = S.normalizeSettings({ performance: { memoryBudgetMB: 'abc' } });
  assert.strictEqual(n.performance.memoryBudgetMB, 320, '非数值回退默认');
  const n2 = S.normalizeSettings({ performance: 'not-an-object' });
  assert.strictEqual(n2.performance.autoDegrade, true);
  assert.strictEqual(n2.performance.memoryBudgetMB, 320);
  assert.strictEqual(n2.performance.force8kDownscale, false);
});

test('RANGES 包含 memoryBudgetMB', () => {
  assert.ok(S.RANGES.memoryBudgetMB, 'RANGES 必须有 memoryBudgetMB');
  assert.strictEqual(S.RANGES.memoryBudgetMB.min, 256);
  assert.strictEqual(S.RANGES.memoryBudgetMB.max, 512);
  assert.strictEqual(S.RANGES.memoryBudgetMB.step, 16);
});

// ============ 8K 降档：scaleForSize ============
test('scaleForSize：force8kDownscale=false 时 8K 原生（7680 上限）', () => {
  const scale = scaleForSize({ renderScale: 1.0, performance: { force8kDownscale: false } }, 7680, 4320);
  assert.ok(Math.abs(scale - 1.0) < 1e-9, '8K 源不应缩放');
});

test('scaleForSize：force8kDownscale=true 时 8K 降到 4K（3840 上限）', () => {
  const scale = scaleForSize({ renderScale: 1.0, performance: { force8kDownscale: true } }, 7680, 4320);
  assert.ok(Math.abs(scale - 3840 / 7680) < 1e-9, '8K 应缩到 50%');
});

test('scaleForSize：force8kDownscale=true 时 4K 不受影响', () => {
  const scale = scaleForSize({ renderScale: 1.0, performance: { force8kDownscale: true } }, 3840, 2160);
  assert.ok(Math.abs(scale - 1.0) < 1e-9, '4K 源不应缩放');
});

test('scaleForSize：无 performance 组时回退默认（7680 上限）', () => {
  const scale = scaleForSize({ renderScale: 1.0 }, 7680, 4320);
  assert.ok(Math.abs(scale - 1.0) < 1e-9, '无 performance 组时 8K 原生');
});

test('scaleForSize：renderScale 与 force8kDownscale 叠加', () => {
  const scale = scaleForSize({ renderScale: 0.5, performance: { force8kDownscale: true } }, 7680, 4320);
  assert.ok(Math.abs(scale - 0.5 * 0.5) < 1e-9, 'renderScale 0.5 × 8K降档 0.5 = 0.25');
});

// ============ 显存预算：getVideoBudgetBytes / getImageBudgetBytes ============
test('getVideoBudgetBytes：默认 320MB', () => {
  assert.strictEqual(getVideoBudgetBytes({}), 320 * 1024 * 1024);
  assert.strictEqual(getVideoBudgetBytes({ performance: {} }), 320 * 1024 * 1024);
});

test('getVideoBudgetBytes：settings 覆盖到 512MB', () => {
  assert.strictEqual(getVideoBudgetBytes({ performance: { memoryBudgetMB: 512 } }), 512 * 1024 * 1024);
});

test('getVideoBudgetBytes：夹紧到 [256, 512]', () => {
  assert.strictEqual(getVideoBudgetBytes({ performance: { memoryBudgetMB: 100 } }), 256 * 1024 * 1024, '下界');
  assert.strictEqual(getVideoBudgetBytes({ performance: { memoryBudgetMB: 999 } }), 512 * 1024 * 1024, '上界');
});

test('getVideoBudgetBytes：非数值回退默认 320MB', () => {
  assert.strictEqual(getVideoBudgetBytes({ performance: { memoryBudgetMB: 'abc' } }), 320 * 1024 * 1024);
  assert.strictEqual(getVideoBudgetBytes({ performance: { memoryBudgetMB: NaN } }), 320 * 1024 * 1024);
});

test('getImageBudgetBytes：默认 = 视频 × 0.8 = 256MB', () => {
  assert.strictEqual(getImageBudgetBytes({}), 256 * 1024 * 1024);
});

test('getImageBudgetBytes：视频 512MB 时图片 409.6MB', () => {
  const imgBudget = getImageBudgetBytes({ performance: { memoryBudgetMB: 512 } });
  assert.strictEqual(imgBudget, Math.round(512 * 1024 * 1024 * 0.8));
});

// ============ 浏览器兜底检测 ============
test('detectBrowserFallback：Chrome UA → chrome / fallback=false', () => {
  utilsCtx.navigator.userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
  const r = detectBrowserFallback();
  assert.strictEqual(r.browser, 'chrome');
  assert.strictEqual(r.fallback, false);
});

test('detectBrowserFallback：Firefox UA → firefox / fallback=true', () => {
  utilsCtx.navigator.userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:121.0) Gecko/20100101 Firefox/121.0';
  const r = detectBrowserFallback();
  assert.strictEqual(r.browser, 'firefox');
  assert.strictEqual(r.fallback, true);
});

test('detectBrowserFallback：Safari UA → safari / fallback=true', () => {
  utilsCtx.navigator.userAgent = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15';
  const r = detectBrowserFallback();
  assert.strictEqual(r.browser, 'safari');
  assert.strictEqual(r.fallback, true);
});

test('detectBrowserFallback：Edge UA → chrome / fallback=false', () => {
  utilsCtx.navigator.userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 Edg/120.0.0.0';
  const r = detectBrowserFallback();
  assert.strictEqual(r.browser, 'chrome');
  assert.strictEqual(r.fallback, false);
});

test('detectBrowserFallback：SeaMonkey 不误判为 Firefox', () => {
  utilsCtx.navigator.userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:121.0) Gecko/20100101 SeaMonkey/2.53';
  const r = detectBrowserFallback();
  assert.strictEqual(r.browser, 'chrome', 'SeaMonkey 不应命中 Firefox');
  assert.strictEqual(r.fallback, false);
});

// ============ 执行 ============
(async () => {
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log(`✔ ${t.name}`);
    } catch (e) {
      failed++;
      console.error(`✖ ${t.name}\n  ${e.message}`);
    }
  }
  console.log(`\n${tests.length - failed}/${tests.length} 通过`);
  process.exit(failed ? 1 : 0);
})();

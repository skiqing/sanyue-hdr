'use strict';
/**
 * Phase 0 回归测试：设置单一来源、P0-1 不回写、P0-4 保存判定。
 * 运行：node --test tools/test/*.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '../..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
// 阶段 1 拆分后 renderers.js → base/video/image 三文件；锚点测试按拼接口径读取，
// 保持「单体时代」的文本断言语义不变（纯搬迁不变量）。
const readRenderers = () => read('src/content/video.js') + '\n' + read('src/content/image.js');

function loadShared() {
  const ctx = { console };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(read('src/shared/tone-math.js'), ctx);
  vm.runInContext(read('src/shared/settings-schema.js'), ctx);
  return ctx;
}

// 抽出 popup.js 里的纯函数在沙箱里真正执行，避免只对文案做字符串匹配。
function loadPopupFn(src, name) {
  const at = src.indexOf(`function ${name}(`);
  if (at < 0) throw new Error(`测试锚点丢失：popup.js 里找不到 ${name}()（改名或挪位都会让这里静默失配）`);
  let depth = 0;
  let end = -1;
  for (let i = src.indexOf('{', at); i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) { end = i + 1; break; }
  }
  if (end < 0) throw new Error(`测试锚点损坏：${name}() 的函数体括号不配对`);
  const ctx = {
    console,
    // bandHint 走 t()/tf()，沙箱里没有 chrome.i18n；按「缺键回退中文」的真实行为补两个桩
    t: (k, f) => (f == null ? '' : f),
    tf: (k, f, vars) => String(f == null ? '' : f)
      .replace(/\{(\w+)\}/g, (m, n) => (vars && vars[n] != null ? String(vars[n]) : m)),
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(src.slice(at, end) + `\nthis.fn = ${name};`, ctx);
  return ctx.fn;
}

/**
 * 源码文本锚点：按函数名取声明位置。
 *
 * 原生 indexOf 找不到时返回 -1，外层 slice(-1) 会切出末尾一个字符，
 * 断言于是在空串上「通过」或抛出与真正原因无关的错误 —— 一次改名就能连锁
 * 20 项失败且看不出根因（1.3.29 抽出 buildDiagRows 时就是这样）。这里改成
 * 找不到立刻指名道姓地失败。
 */
function fnAt(src, name) {
  const needle = '  function ' + name;
  const at = src.indexOf(needle);
  assert.ok(at >= 0, '测试锚点丢失：找不到 ' + name + '()（测试按源码文本定位，改名或挪位都会断）');
  assert.equal(src[at + needle.length], '(',
    '锚点 ' + name + ' 后面不是 "("，可能匹配到了同名前缀的另一个函数');
  return at;
}

const ctx = loadShared();const S = ctx.HDRSettings;
const sw = read('src/background/service-worker.js');
const popup = read('src/popup/popup.js');
const popupHtml = read('src/popup/popup.html');
const content = [
  'core.js', 'shaders.js', 'utils.js', 'tone-lut.js',
  'shared-resources.js', 'base.js', 'video.js', 'image.js', 'managers.js', 'controller.js',
].map((name) => read('src/content/' + name)).join('\n');
const manifest = JSON.parse(read('manifest.json'));

// ---------- P0-2：单一来源 ----------
test('schema 版本与默认值自洽', () => {
  assert.equal(S.CURRENT_SETTINGS_VERSION, 23);
  assert.equal(S.DEFAULT_SETTINGS._version, 23);
  assert.equal(S.DEFAULT_SETTINGS.presetByMode.bt2446a, 'highDynamic');
  assert.equal(S.DEFAULT_SETTINGS.bt2446a.targetWhite, 1.4);
  assert.equal(S.DEFAULT_SETTINGS.outputGain, 1.0);
});

test('默认 BT 参数直接来自 highDynamic 预设', () => {
  const preset = S.BT2446A_PRESETS.highDynamic.settings;
  assert.equal(S.DEFAULT_SETTINGS.bt2446a.targetWhite, preset.targetWhite);
  assert.equal(S.DEFAULT_SETTINGS.bt2446a.targetMid, preset.targetMid);
  assert.equal(S.DEFAULT_SETTINGS.bt2446a.saturation, preset.saturation);
  assert.deepEqual(S.DEFAULT_SETTINGS.powerCurve, S.POWER_PRESETS.standard.settings);
});

test('三端不再重复定义默认值 / 预设 / normalize / migrate', () => {
  assert.ok(!/const DEFAULT_SETTINGS\s*=\s*\{/.test(sw));
  assert.ok(!/function migrateSettings\(/.test(sw));
  assert.ok(!/function deepMerge\(/.test(sw));
  assert.ok(!/const POWER_PRESETS\s*=\s*\{/.test(popup));
  assert.ok(!/const BT2446A_PRESETS\s*=\s*\{/.test(popup));
  assert.ok(!/function normalize\(raw\)/.test(popup));
  assert.ok(/importScripts\('\.\.\/shared\/settings-schema\.js'\)/.test(sw));
  assert.ok(/const normalize = HDRSettings\.normalizeSettings;/.test(popup));
});

test('manifest / popup 加载顺序正确', () => {
  const js = manifest.content_scripts[0].js;
  const idx = (name) => js.findIndex((x) => x.includes(name));
  assert.ok(idx('settings-schema.js') >= 0);
  assert.ok(idx('settings-schema.js') < idx('tone-math.js'));
  assert.ok(idx('tone-math.js') < idx('controller.js'));
  const s = popupHtml.indexOf('settings-schema.js');
  const p = popupHtml.indexOf('popup.js');
  assert.ok(s > 0 && p > s);
});

// ---------- 迁移链 ----------
test('v12 → v13：旧默认 sdr / 被夹过的 1.25 被修正', () => {
  const s = S.migrateSettings({
    _version: 12,
    canvasMode: 'sdr',
    presetByMode: { power: 'standard', bt2446a: 'highDynamic' },
    bt2446a: { targetWhite: 1.25, targetMid: 0.50, saturation: 1.10, exposure: 0 },
  });
  assert.equal(s.canvasMode, 'auto');
  assert.equal(s.bt2446a.targetWhite, 1.4);
  assert.equal(s.bt2446a.targetMid, 0.50);
  assert.equal(s._version, 23);
});

test('v12 → v13：手调过的白点不被覆盖', () => {
  const s = S.migrateSettings({
    _version: 12,
    canvasMode: 'sdr',
    presetByMode: { bt2446a: 'highDynamic' },
    bt2446a: { targetWhite: 1.35, targetMid: 0.52, saturation: 1.05 },
  });
  assert.equal(s.canvasMode, 'auto');
  assert.equal(s.bt2446a.targetWhite, 1.35);
});

test('v12 → v13：cinema / faithful 预设白点不动', () => {
  for (const preset of ['cinema', 'faithful']) {
    const s = S.migrateSettings({
      _version: 12,
      canvasMode: 'sdr',
      presetByMode: { bt2446a: preset },
      bt2446a: { targetWhite: 1.15, targetMid: 0.46, saturation: 1.0 },
    });
    assert.equal(s.bt2446a.targetWhite, 1.15);
    assert.equal(s.canvasMode, 'auto');
  }
});

test('缺 canvasMode 也补成 auto', () => {
  const s = S.migrateSettings({ _version: 12, presetByMode: {} });
  assert.equal(s.canvasMode, 'auto');
});

test('v5 老配置链式迁移到当前版本且幂等', () => {
  const once = S.migrateSettings({
    _version: 5,
    canvasMode: 'sdr',
    presetByMode: { bt2446a: 'faithful' },
    bt2446a: { peakBrightness: 1.7, boost: 1, midToneLift: 0.35 },
  });
  assert.equal(once._version, 23);
  const twice = S.migrateSettings(once);
  assert.deepEqual(twice, once);
});

// ---------- v14：twoLayer 预设下线 ----------
test('v13 → v14：twoLayer 指针改指 highDynamic，观感值原样保留', () => {
  const s = S.migrateSettings({
    _version: 13,
    presetByMode: { power: 'standard', bt2446a: 'twoLayer' },
    bt2446a: { exposure: 0, saturation: 1.12, targetWhite: 1.45, targetMid: 0.48 },
  });
  assert.equal(s._version, 23);
  assert.equal(s.presetByMode.bt2446a, 'highDynamic');
  assert.equal(s.presetByMode.power, 'standard', '另一个模式的指针不应被动');
  assert.equal(s.bt2446a.targetWhite, 1.45, '观感应保留，不回灌 1.40');
  assert.equal(s.bt2446a.targetMid, 0.48);
  assert.equal(s.bt2446a.saturation, 1.12);
});

test('twoLayer 已从预设与 locale 中移除', () => {
  assert.equal(S.BT2446A_PRESETS.twoLayer, undefined);
  for (const loc of ['en', 'zh_CN']) {
    const messages = JSON.parse(read('_locales/' + loc + '/messages.json'));
    assert.equal(messages.presetTwoLayer, undefined, loc + ' 仍残留 presetTwoLayer');
    assert.equal(messages.presetTwoLayerDesc, undefined, loc + ' 仍残留 presetTwoLayerDesc');
  }
});

test('normalize 兜底：配置快照里的 twoLayer 指针不产生幽灵高亮', () => {
  const n = S.normalizeSettings({ presetByMode: { bt2446a: 'twoLayer' } });
  assert.equal(n.presetByMode.bt2446a, 'highDynamic');
});

// ---------- P0-1：normalize 与 render 不按画布夹紧 ----------
test('normalize 不按画布夹紧用户目标值，也不修改入参', () => {
  const raw = {
    canvasMode: 'sdr',
    bt2446a: { targetWhite: 1.4, targetMid: 0.60, saturation: 1.1, exposure: 0 },
  };
  const n = S.normalizeSettings(raw);
  assert.equal(n.bt2446a.targetWhite, 1.4, 'SDR 配置不应把 1.4 改成 1.25');
  assert.equal(n.bt2446a.targetMid, 0.60);
  assert.equal(raw.bt2446a.targetWhite, 1.4, '入参不应被修改');
});

test('normalize 只按用户可输入域夹紧', () => {
  const n = S.normalizeSettings({
    bt2446a: { targetWhite: 3.0, targetMid: 0.10, saturation: 1.0, exposure: 0 },
  });
  assert.equal(n.bt2446a.targetWhite, 2.0);
  assert.equal(n.bt2446a.targetMid, 0.30);
});

test('normalize 补齐缺失的 dualLayer / outputGain', () => {
  const n = S.normalizeSettings({ canvasMode: 'auto' });
  assert.equal(n.dualLayer.enabled, false);
  assert.equal(n.dualLayer.mode, 'local');
  assert.equal(n.outputGain, 1.0);
});

test('popup.render 不再写回 settings.bt2446a', () => {
  const renderBody = popup.match(/ {2}function render\(\) \{([\s\S]*?)\n {2}\}/)[1];
  assert.ok(!/settings\.bt2446a\.\w+\s*=/.test(renderBody), 'render 内不得给 settings.bt2446a 赋值');
  assert.ok(/shownWhite/.test(renderBody));
  assert.ok(/desiredWhite/.test(renderBody));
  assert.ok(/target-mid/.test(popupHtml));
  // P2-5：范围改由 data-range 注入，HTML 不再写死数字
  assert.ok(/id="target-mid"[^>]*data-range="targetMid"/.test(popupHtml));
});

// ---------- P0-4：保存失败判定 ----------
test('save 只认 success:true，且失败保留脏标记', () => {
  assert.ok(/response && response\.success === true/.test(popup));
  const flush = popup.match(/ {2}async function flushSave\(\) \{([\s\S]*?)\n {2}\}/)[1];
  assert.ok(!/advancedDirty = false/.test(flush), 'flushSave 不得在保存前清脏');
  assert.ok(!/saveTimeout/.test(popup), '废弃的 saveTimeout 应清理干净');
  assert.ok(/settingsLoadFailed/.test(popup));
});

test('SW 对 handleMessage 异常回传错误响应', () => {
  const listener = sw.match(/chrome\.runtime\.onMessage\.addListener\([\s\S]*?\n\}\);/)[0];
  assert.ok(/\.catch\(\(e\) => \{/.test(listener));
  assert.ok(/sendResponse\(\{ error:/.test(listener));
});

test('保存前状态提示使用 error 样式', () => {
  assert.ok(/\.advanced-save-bar\.error/.test(read('src/popup/popup.css')));
});

// ---------- 行为级：直接驱动保存状态机 ----------
function makeSaveContext(response, shouldReject = false) {
  const start = fnAt(popup, 'setSaveState');
  const end = popup.indexOf('  async function fetchStatus() {');
  assert.ok(start > 0 && end > start, '保存状态机代码块未找到');
  const block = popup.slice(start, end);

  const hint = { textContent: '' };
  const btn = { disabled: false };
  let sent = 0;
  const ctx = {
    console,
    Promise,
    setTimeout,
    clearTimeout,
    chrome: {
      runtime: {
        sendMessage: async () => {
          sent++;
          if (shouldReject) throw new Error('port closed');
          return response;
        },
      },
    },
    el: {
      advancedSaveBar: { classList: { remove() {}, add() {} } },
      advancedSaveHint: hint,
      advancedSave: btn,
    },
    MESSAGE_TYPES: { SET_SETTINGS: 'SET_SETTINGS' },
    HDRSettings: S,
    t: (key, fallback) => fallback,
    clampByRange: (key, v, fallback) => v,
    sdrSliderRelevant: () => false,
    settings: { enabled: true },
    advancedDirty: true,
    settingsLoadFailed: false,
    render() {},
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(block + '\nthis.api = { save, flushSave };', ctx);
  return { ctx, hint, btn, sentCount: () => sent };
}

test('保存成功：清脏并显示已保存', async () => {
  const c = makeSaveContext({ success: true });
  assert.equal(await c.ctx.api.save(), true);
  assert.equal(c.ctx.advancedDirty, false);
  assert.equal(c.hint.textContent, '已保存');
  assert.equal(c.btn.disabled, true);
  assert.equal(c.sentCount(), 1);
});

test('保存失败(error)：保留脏标记并显示原因', async () => {
  const c = makeSaveContext({ error: 'storage quota' });
  assert.equal(await c.ctx.api.save(), false);
  assert.equal(c.ctx.advancedDirty, true);
  assert.match(c.hint.textContent, /保存失败：storage quota/);
  assert.equal(c.btn.disabled, false);
});

test('保存超时：与失败同等处理，不清脏', async () => {
  const c = makeSaveContext({ timeout: true });
  assert.equal(await c.ctx.api.save(), false);
  assert.equal(c.ctx.advancedDirty, true);
  assert.match(c.hint.textContent, /保存超时/);
});

test('sendMessage 抛异常：不清脏且保留改动', async () => {
  const c = makeSaveContext(null, true);
  assert.equal(await c.ctx.api.save(), false);
  assert.equal(c.ctx.advancedDirty, true);
  assert.match(c.hint.textContent, /port closed/);
});

test('读取失败时禁止写盘，避免覆盖已有配置', async () => {
  const c = makeSaveContext({ success: true });
  c.ctx.settingsLoadFailed = true;
  assert.equal(await c.ctx.api.flushSave(), false);
  assert.equal(c.sentCount(), 0, '读取失败时不应发送 SET_SETTINGS');
  assert.equal(c.ctx.advancedDirty, true);
});

// ---------- Phase 1：设置即时生效 / 图片末端 / pipeline 可见 / 画布移除 ----------
test('P0-3：视频对缩放/取帧/裁切变化做 diff 并重新应用', () => {
  const vr = content.indexOf('class VideoRenderer {');
  const s0 = content.indexOf('updateSettings(settings) {', vr);
  const s1 = content.indexOf('_uniformExtra() {', s0);
  const videoBlock = content.slice(s0, s1);
  for (const key of ['renderScale', 'capturePath', 'cropTopPx', 'canvasMode']) {
    assert.ok(videoBlock.includes(key), '视频 updateSettings 应处理 ' + key);
  }
  assert.ok(videoBlock.includes('_updateCanvasSize()'));
  assert.ok(videoBlock.includes('_configureCanvas()'));
  assert.ok(videoBlock.includes('_cropDetected = false'));
  const ir = content.indexOf('class ImageRenderer {');
  const i0 = content.indexOf('updateSettings(settings) {', ir);
  const i1 = content.indexOf('_createTexture(width, height) {', i0);
  const imgBlock = content.slice(i0, i1);
  assert.ok(imgBlock.includes('_configureCanvas()'));
  assert.ok(imgBlock.includes('_updateCanvasSize()'));
});

test('P1-1：三份 shader 共用 applyOutputStage，图片不再单独叠 detail', () => {
  assert.equal((content.match(/fn applyOutputStage\(/g) || []).length, 1);
  // P3-1：video/copy 共用 videoFragment，所以调用点由 3 降为 2
  assert.equal((content.match(/color = applyOutputStage\(/g) || []).length, 2);
  assert.equal((content.match(/\$\{videoFragment\}/g) || []).length, 2);
  const img = content.match(/const imageShaderCode = `([\s\S]*?)`;/)[1];
  assert.ok(img.includes('applyOutputStage('));
  assert.ok(!img.includes('applyDetailLayer('));
  assert.ok(img.includes('applyOutputStage(color, imgBase, imgOrigLuma, imgCascade)'));

  const ir0 = content.indexOf('class ImageRenderer {');
  const ir1 = content.indexOf('class ImageManager {', ir0);
  const imgRenderer = content.slice(ir0, ir1);
  assert.ok(imgRenderer.includes("this.settings?.canvasMode !== 'sdr'"));
  assert.ok(imgRenderer.includes('outputLinear: this.canvasFormat === \'rgba16float\''));
});

test('v15：detail 不再预压 base，正向 detail 按剩余 headroom 饱和', () => {
  const sh = read('src/content/shaders.js');
  assert.ok(!/fn softLimit\(/.test(sh), 'softLimit（双层预压）应已删除');
  assert.ok(!/cap - 0\.015/.test(sh), '不应再有 cap-0.015 预压');
  assert.ok(/let room = max\(cap - l, 0\.0\);/.test(sh), '应改用剩余 headroom');
  assert.ok(/add = room \* add \/ \(add \+ room \+ 1e-5\);/.test(sh), '正向 detail 应平滑饱和');
  assert.ok(/let targetL = clamp\(l \+ add, 0\.0, cap\);/.test(sh), 'base 保持单层结果，不再二次压缩');
});

test('P1-6：pipeline 校验 / HDR 回退 / shader_error 状态齐备', () => {
  assert.ok(content.includes('SHADER_ERROR: \'shader_error\''));
  assert.ok(content.includes('if (this._pipelineError) return STATUS.SHADER_ERROR;'));
  assert.ok(popup.includes("case 'shader_error':"));
  assert.ok(content.includes('createPipelineChecked('));
  assert.ok(content.includes('invalidPipelines.has(p)'));
  const getters = content.match(/getExternalPipeline\(format\) \{[\s\S]*?\n {4}\}/)[0];
  assert.ok(!/return this\.pipelineSDRExt;\s*\n\s*\}/.test(getters),
    'HDR pipeline 不可用不得回退到格式不匹配的 SDR pipeline');
  assert.ok(content.includes('渲染资源初始化失败'));
});

test('P1-6 行为：pipeline validation error 触发错误上报', async () => {
  const start = content.indexOf('const invalidPipelines = new WeakSet();');
  const end = content.indexOf('const vertexShader = `');
  assert.ok(start > 0 && end > start);
  const block = content.slice(start, end);
  const seen = [];
  const ctx = { console: { error() {}, warn() {}, log() {} } };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(
    block + '\nthis.api = { createPipelineChecked, setHandler: (h) => { pipelineErrorHandler = h; } };',
    ctx
  );
  ctx.api.setHandler((label, text) => seen.push({ label, text }));
  const fakePipeline = {};
  const device = {
    pushErrorScope() {},
    popErrorScope: async () => ({ message: 'validation failed' }),
    createRenderPipeline: () => fakePipeline,
  };
  const p = ctx.api.createPipelineChecked(device, {}, 'test/pipeline');
  assert.equal(p, fakePipeline);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].label, 'test/pipeline');
  assert.match(seen[0].text, /validation failed/);
});

test('P1-7：视频与图片都有画布连接性心跳', () => {
  assert.equal((content.match(/_startCanvasWatch\(\) \{/g) || []).length, 2);
  assert.equal((content.match(/_stopCanvasWatch\(\) \{/g) || []).length, 2);
  assert.ok(content.includes('this.canvas.isConnected'));
  assert.ok(content.includes("this.video.insertAdjacentElement('afterend', this.canvas)"));
  assert.ok(content.includes("this.image.insertAdjacentElement('afterend', this.canvas)"));
});

test('P2-10：deband/sharpen 互斥在 normalize 与 SW 出口都成立', () => {
  const n = S.normalizeSettings({
    deband: { enabled: true, threshold: 0.012 },
    sharpen: { enabled: true, strength: 0.5 },
  });
  assert.equal(n.deband.enabled, true);
  assert.equal(n.sharpen.enabled, false);
  const body = sw.match(/async function getSettings\(\) \{([\s\S]*?)\n\}/)[1];
  assert.ok(!/return deepMerge\(DEFAULT_SETTINGS, stored\)/.test(body));
  assert.ok(body.includes('normalizeSettings(deepMerge(DEFAULT_SETTINGS, stored))'));
});

// ---------- Phase 2：采样开销 / 懒初始化 / 资源 / 回收 ----------
test('P1-2：computeLocalBase 只在双层分支内，视频侧是融合失败时的回退', () => {
  // 图片 shader 没有 deband，仍直接在双层分支里算 9-tap
  assert.ok(/if \(uniforms\.dualLayerEnabled > 0\.5 && uniforms\.dualLayerMode > 0\.5\) \{[\s\S]{0,160}?computeLocalBase\(/.test(content));
  // P0-2：视频侧优先复用 deband 的 r12 环，只有不能融合时才补 9-tap
  // 1.3.14：两个 base 函数现在都返回 (均值, 标准差)，数值由 DETAIL 插值提供
  const shader = read('src/content/shaders.js');
  const fuseAt = shader.indexOf('if (canFuse) {');
  assert.ok(fuseAt > 0);
  const fuseBlock = shader.slice(fuseAt, fuseAt + 700);
  // 1.3.24：base 连同环样本极差一起返回，两个分支都要带出 baseSpread 供门控使用
  assert.match(fuseBlock, /let s = baseFromRing12\(ring12Samples, rawColor\);/);
  assert.match(fuseBlock, /dualBase = s\.luma;/);
  assert.match(fuseBlock, /baseSpread = s\.spread;/);
  assert.match(fuseBlock, /\} else \{[\s\S]*?computeLocalBase\(uv,[\s\S]*?baseSpread = s\.spread;/);
  assert.ok(!content.includes('let dualBase = computeLocalBase('));
  assert.ok(!content.includes('let imgBase = computeLocalBase('));
});

test('P2-5：deband / CAS 都有早退，远邻采样移到噪声判断之后', () => {
  assert.ok(content.includes('if (d3 > 0.9)'));
  assert.ok(content.includes('if (noiseMask < 0.01)'));
  const casStart = content.indexOf('fn applyCAS(');
  const iNoise = content.indexOf('noiseMask = smoothstep', casStart);
  const iFar = content.indexOf('let fN16 =', casStart);
  assert.ok(iNoise > 0 && iFar > iNoise, '16px 远邻采样必须在 noiseMask 早退之后');
});

test('P1-3 / P2-2：先读设置再建 GPU，优先高性能适配器，图片懒创建', () => {
  const init = content.match(/[ \t]*async _init\(\) \{([\s\S]*?)\n[ \t]*\}\n\n[ \t]*\/\/ P1-3 \/ P2-2/)[1];
  const iLoad = init.indexOf('await this.loadSettings();');
  const iDevice = init.indexOf('this._requestDevice()');
  assert.ok(iLoad > 0 && iDevice > iLoad, 'loadSettings 必须早于 GPU 申请');
  assert.ok(init.indexOf('if (!this.settings?.enabled)') < iDevice);
  const e0 = content.indexOf('_ensureManagers() {');
  const e1 = content.indexOf('// P0-1：为一个 device 注册错误与 lost 监听', e0);
  const ensure = content.slice(e0, e1);
  assert.ok(ensure.includes('this.settings?.enhanceImages && !this.imageManager'));
  const q0 = content.indexOf('async _requestDevice() {');
  const q1 = content.indexOf('// P1-3：manager 懒创建', q0);
  const req = content.slice(q0, q1);
  assert.ok(req.includes('requestAdapter(ADAPTER_OPTIONS)'));
  assert.ok(!req.includes("powerPreference: 'high-performance'"), 'powerPreference 不应写死在调用点');
  assert.ok(req.includes('this._deviceGeneration++'));
  // Windows 上 Chrome 忽略该选项并告警（crbug.com/369219127），必须按平台跳过
  const utilsSrc = read('src/content/utils.js');
  assert.ok(utilsSrc.includes('ADAPTER_OPTIONS'));
  assert.ok(utilsSrc.includes('/^win/i.test(platform)'));
});

test('P1-4：shared / device / probe 资源都有释放路径', () => {
  for (const cls of ['ToneLutManager', 'SharedVideoResources', 'SharedImageResources']) {
    const block = content.match(new RegExp('class ' + cls + ' \\{[\\s\\S]*?\\n\\}'));
    assert.ok(block && /destroy\(\) \{/.test(block[0]), cls + ' 缺少 destroy()');
  }
  const c0 = content.indexOf('class HDRController {');
  const d0 = content.indexOf('destroy() {', c0);
  const d1 = content.indexOf('\n}', d0);
  const ctrlDestroy = content.slice(d0, d1);
  assert.ok(ctrlDestroy.includes('this.device?.destroy()'));
  assert.ok(content.includes('_watchDevice(device, generation)'));
  assert.ok(content.includes('generation !== this._deviceGeneration'));
});

test('P1-5 / P1-8：管理器回收与错误归属', () => {
  assert.equal((content.match(/renderer\.onDestroyed = \(\) => \{/g) || []).length, 2);
  assert.equal((content.match(/if \(!el\.isConnected\) \{/g) || []).length, 2);
  const status = content.match(/[ \t]*getStatus\(\) \{([\s\S]*?)\n[ \t]*\}/)[1];
  assert.ok(status.includes('.some('));
  assert.ok(!content.includes("this.device.addEventListener('uncapturederror'"));
  // P2-7：错误预算改为时间窗 + 一次性延迟重建
  assert.ok(content.includes('GPU_ERROR_LIMIT'));
  assert.ok(content.includes('GPU_ERROR_WINDOW_MS'));
  assert.ok(content.includes('_onGpuErrorBudgetExceeded'));
});

test('P2-1 / P2-3：图片队列退避与显存预算', () => {
  const fm = content.indexOf('_flushPending() {');
  const fn = content.indexOf('_deactivate(img) {', fm);
  const flush = content.slice(fm, fn);
  assert.ok(flush.includes('getImageBudgetBytes'));
  assert.ok(flush.includes('this._textureBytes + bytes'));
  assert.ok(flush.includes('IMAGE_PENDING_BACKOFF_MS'));
  assert.ok(!/if \(this\.pending\.size > 0 && this\.isEnabled\) this\._scheduleFlush\(\);/.test(flush));
});

// ---------- Phase 3：架构整理 ----------
test('P3-3：死代码已清理', () => {
  assert.ok(!content.includes('rgbToYCbCr'));
  assert.ok(!content.includes('yCbCrToRgb'));
  assert.ok(!content.includes('NIJILUCID_CHECK_INTERVAL_MS'));
  assert.ok(!sw.includes('TOGGLE_HDR'));
  // 1.2.19 / P1-5：drm_protected 已由「无来源的死分支」变成真实状态，
  // 这条旧的「不存在」断言随之失效，改由 P1-5 用例正向校验。
  assert.ok(!popup.includes("case 'render_failed'"));
});

test('P3-1 / P3-2：fragment 与 uniform/LUT 单一来源', () => {
  // 1.3.6：金字塔 pass 移除后只剩 videoFragment + image 两份入口
  // 2.2.13（C2）：RIFE 输入重采样模板再加 1 份（external/copy 两变体共用同一模板体）→ 3
  assert.equal((content.match(/fn fragmentMain\(/g) || []).length, 3, 'videoFragment + image pass + rife input');
  assert.equal((content.match(/\$\{videoFragment\}/g) || []).length, 2);
  const fields = content.match(/const UNIFORM_FIELDS = \[([\s\S]*?)\];/)[1];
  // 1.3.32：删掉 legacy 曲线的四个字段（bt2446aBoost/pHDR/logPHDR/midToneLift），48 → 44。
  // 1.3.34：加 A1/A2 输出端附加四个字段（ditherEnabled/grainEnabled/grainAmount/
  //   grainScale），44 → 48。写入点在 computeUniformData（utils.js 单源）。
  // 1.3.35：加 B1 前置去噪两个字段（denoiseEnabled/denoiseStrength），48 → 50。
  // 阶段 1：加缩放算法一个字段（scaleAlgorithm），50 → 51。
  // 阶段 2：加色域映射一个字段（gamutMapping），51 → 52。
  // 阶段 4：加帧插值两个字段（frameInterpolation/frameIndex），52 → 54。
  // 这个数是有意冻结的：加减字段必须同时确认着色器结构体与所有写入点。
  // 2026-12-27: + boundTexelWidth/boundTexelHeight for RIFE output-canvas tap ratio (54 -> 56).
  assert.equal((fields.match(/'/g) || []).length / 2, 56);
  assert.ok(!/out\[\d+\]/.test(content));
  assert.ok(content.includes('out[U.outputGain]'));
  assert.ok(content.includes('${LUT_SIZE}.0'));
  assert.ok(content.includes('${lutV(5)}'));
  assert.ok(!content.includes('0.9166667'));
  const tm = read('src/shared/tone-math.js');
  assert.ok(tm.includes('DUAL_BRIGHT.targetWhite'));
});

test('P3 清理后注释不得再声称 LUT 失败会退回 legacy 曲线', () => {
  // legacy 曲线已删；真实行为是 useLUT=0 跳过映射。注释说反会让下次维护按错口径改。
  for (const rel of [
    'src/content/utils.js', 'src/content/video.js', 'src/content/image.js',
    'src/content/tone-lut.js', 'tools/check-shader-parity.js',
  ]) {
    assert.doesNotMatch(read(rel), /退回 legacy 曲线|自动退回 legacy 曲线|回退 legacy 曲线|单层 legacy 曲线/,
      rel + ' 仍在描述已删除的回滚通路');
  }
  assert.match(read('src/content/utils.js'), /跳过 BT\.2446a 映射/);
  assert.match(readRenderers(), /置 useLUT=0，跳过色调映射避免黑屏/);
});

test('P3-4：content script 已拆分且 manifest 按序加载', () => {
  const names = [
    'core.js', 'shaders.js', 'utils.js', 'tone-lut.js',
    'shared-resources.js', 'rife-rt.js', 'rife.js', 'base.js', 'video.js', 'image.js', 'managers.js', 'controller.js',
  ];
  for (const name of names) {
    assert.ok(read('src/content/' + name).length > 100, name + ' 不应为空');
  }
  const js = manifest.content_scripts[0].js.filter((x) => x.includes('/content/'));
  assert.equal(js.length, names.length);
  assert.ok(js[js.length - 1].includes('controller.js'));
  // P3-1：兼容壳从未列入 manifest，且只有注释，已删除
  assert.equal(fs.existsSync(path.join(ROOT, 'src/content/content-script.js')), false);
});

test('P3-7 / P3-8：本地化与 manifest 整理', () => {
  const en = JSON.parse(read('_locales/en/messages.json'));
  const zh = JSON.parse(read('_locales/zh_CN/messages.json'));
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort());
  for (const key of Object.keys(en)) {
    assert.ok(en[key].message && zh[key].message, key + ' 缺少 message');
  }
  assert.notEqual(en.hdrActive.message, zh.hdrActive.message, 'en/zh 不应是同一份文案');
  assert.equal(manifest.default_locale, 'zh_CN');
  assert.ok(manifest.minimum_chrome_version);
  assert.ok(!manifest.permissions.includes('activeTab'));
});

test('P3-9：WGSL 自检工具使用动态端口', () => {
  const tool = read('tools/check-wgsl.js');
  assert.ok(tool.includes('freePort()'));
  assert.ok(tool.includes("'rgba8unorm'"));
  assert.ok(tool.includes('taskkill'));
});

test('P2-3 行为：超过显存预算的图片留在 pending 并退避', async () => {
  const a = content.indexOf('_flushPending() {');
  const b = content.indexOf('_deactivate(img) {', a);
  assert.ok(a > 0 && b > a);
  const block = content.slice(a, b).replace('_flushPending()', 'function _flushPending()');

  const ctx = {
    console,
    IMAGE_BATCH_PER_FRAME: 16,
    getImageBudgetBytes: () => 256 * 1024 * 1024,
    IMAGE_PENDING_BACKOFF_MS: 250,
    setTimeout,
    clearTimeout,
    ImageRenderer: class {
      constructor(shared, img) { this.img = img; this.failed = false; }
      _render() {}
      destroy() { if (this.onDestroyed) this.onDestroyed(); }
    },
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(block + '\nthis.fn = _flushPending;', ctx);

  const imgs = [0, 1, 2].map((i) => ({
    naturalWidth: 6000,
    naturalHeight: 4000,
    isConnected: true,
    id: i,
  }));
  const mgr = {
    pending: new Set(imgs),
    renderers: new Map(),
    settings: { renderScale: 1 },
    isEnabled: true,
    shaderReady: true,
    _textureBytes: 0,
    _pendingBackoff: null,
    observed: new WeakSet(),
    intersectionObserver: { unobserve() {} },
    _getTier: () => ({ max: 10 }),
    _countInTier: () => 0,
    _scheduleFlush() {},
  };
  ctx.fn.call(mgr);
  assert.equal(mgr.renderers.size, 2, '两张 96MB 图可容纳，第三张应被预算挡住');
  assert.equal(mgr.pending.size, 1);
  assert.equal(mgr._textureBytes, 2 * 6000 * 4000 * 4);

  ctx.fn.call(mgr); // 无进展的一轮应退避而不是继续 RAF
  assert.ok(mgr._pendingBackoff !== null);
  clearTimeout(mgr._pendingBackoff);
});

test('P4-1：pipeline 改异步编译，且只预编译当前取帧路径', () => {
  assert.ok(content.includes('async function createPipelineCheckedAsync'));
  const asyncFn = content.match(/async function createPipelineCheckedAsync[\s\S]*?\n\}/)[0];
  assert.ok(asyncFn.includes('device.createRenderPipelineAsync'));
  assert.ok(asyncFn.includes('createPipelineChecked(device, descriptor, label)'), '不支持 async 时需回退同步实现');
  // 并行编译时交错 push/pop 会打乱 error scope 栈，异步路径不得使用
  assert.ok(!asyncFn.includes('pushErrorScope'));
  assert.ok(content.includes('this.ready = this._buildPath(this.preferredPath)'));
  assert.ok(content.includes('this._built = { external: false, copy: false }'));
  // 另一条路径按需补建（统一经 _getPathPipeline → _ensurePathSync(path)）
  assert.ok(content.includes('this._ensurePathSync(path)'));
  assert.ok(content.includes('this._getPathPipeline(true, format)'));
  assert.ok(content.includes('this._getPathPipeline(false, format)'));
});

test('P4-1 行为：取帧方式决定预编译哪条路径', () => {
  const a = content.indexOf('_prepareShared() {');
  const b = content.indexOf('_createIntersectionObserver() {', a);
  assert.ok(a > 0 && b > a);
  const block = content.slice(a, b).replace('_prepareShared()', 'function _prepareShared()');

  const built = [];
  const ctx = {
    console,
    Promise,
    SharedVideoResources: class {
      constructor(device, path) { built.push(path); this.ready = Promise.resolve(); }
      preparePath(path) { built.push(path); return Promise.resolve(); }
    },
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(block + '\nthis.fn = _prepareShared;', ctx);

  const make = (capturePath) => ({
    device: {}, settings: { capturePath }, shared: null, ready: null,
    isEnabled: false, _destroyed: false,
  });

  ctx.fn.call(make('snapshot'));
  assert.deepEqual(built, ['copy'], 'snapshot 走 2D 快照，应预编译 copy');
  ctx.fn.call(make('copy'));
  assert.deepEqual(built, ['copy', 'copy']);
  ctx.fn.call(make('import'));
  assert.deepEqual(built, ['copy', 'copy', 'external']);
  // P1-4：auto 两条路径都可能用到 —— external 为首选，copy 提前异步预取
  const auto = make('auto');
  ctx.fn.call(auto);
  assert.deepEqual(built, ['copy', 'copy', 'external', 'external', 'copy']);
  assert.ok(auto.ready && typeof auto.ready.then === 'function', 'ready 应等到两条路径都就绪');
});

test('P4-1：编译未完成时 manager 不建渲染器，就绪后重扫', () => {
  const vm0 = content.indexOf('_prepareShared() {');
  const vm1 = content.indexOf('_createIntersectionObserver() {', vm0);
  const prep = content.slice(vm0, vm1);
  assert.ok(prep.includes('this.shaderReady = true'));
  assert.ok(prep.includes('if (this.isEnabled) this.scan()'));

  const s0 = content.indexOf('class VideoManager {');
  const s1 = content.indexOf('_prepareShared() {', s0);
  const body = content.slice(s0, s1);
  assert.ok(body.includes('this.shaderReady = false'));
  assert.ok(body.includes('this.shared = null'));

  const scan = content.match(/[ \t]*scan\(\) \{\n[ \t]*if \(!this\.isEnabled\) return;[\s\S]*?\n[ \t]*\}/g) || [];
  assert.ok(scan.some((s) => s.includes('if (!this.shaderReady) return') || s.includes('!this.shaderReady')));
  const imgFlush = content.match(/[ \t]*_flushPending\(\) \{([\s\S]*?)\n[ \t]*\}/)[1];
  assert.ok(imgFlush.includes('if (!this.shaderReady) return'));
});

test('P4-1 行为：shared 只编译首选路径，另一条按需补建', async () => {
  const a = content.indexOf('class SharedVideoResources');
  const b = content.indexOf('// ============ 共享图片资源 ============');
  assert.ok(a > 0 && b > a);
  const block = content.slice(a, b);

  const made = [];
  const ctx = {
    console,
    Promise,
    WeakSet,
    LUT_SIZE: 256,
    GPUShaderStage: { FRAGMENT: 1 },
    GPUTextureUsage: { TEXTURE_BINDING: 1, RENDER_ATTACHMENT: 2 },
    videoShaderCode: '',
    videoShaderCodeCopy: '',
    // 1.3.35（D1 v2）：噪声探针模块（P4-1 的 mock 构造 SharedVideoResources 需要）
    noiseProbeShaderCode: '',
    noiseProbeShaderCodeCopy: '',
    // 2.2.13（C2）：RIFE 输入重采样模块
    rifeInputShaderCode: '',
    rifeInputShaderCopy: '',
    HDR_DISPLAY_AVAILABLE: false,
    invalidPipelines: new WeakSet(),
    reportGpuSetupError() {},
    reportShaderErrors() {},
    ToneLutManager: class { destroy() {} },
    navigator: { gpu: { getPreferredCanvasFormat: () => 'bgra8unorm' } },
    createPipelineChecked(device, desc, label) { made.push(label); return { label }; },
    createPipelineCheckedAsync(device, desc, label) { made.push(label); return Promise.resolve({ label }); },
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(block + '\nthis.Shared = SharedVideoResources;', ctx);

  const device = {
    createShaderModule: () => ({}),
    createSampler: () => ({}),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    // 1.3.16 / P1：占位 view 现在在构造时创建一次，mock 要提供 createView
    createTexture: () => ({ createView: () => ({}), destroy() {} }),
    createBuffer: () => ({ destroy() {} }),
    queue: { writeTexture() {} },
  };

  const shared = new ctx.Shared(device, 'copy');
  await shared.ready;
  assert.deepEqual(made, ['video/copy/sdr'], '默认只编译 copy 路径的 SDR 管线');
  shared.getCopyPipeline('bgra8unorm');
  assert.deepEqual(made, ['video/copy/sdr'], '首选路径不应重复编译');
  shared.getExternalPipeline('bgra8unorm');
  assert.deepEqual(made, ['video/copy/sdr', 'video/external/sdr'], '另一条路径首次请求时才补建');
});

test('P4-2 / B 站首帧超时：只在可播 video（readyState≥2 且有尺寸）就绪后才启动 GPU', () => {
  const a = content.indexOf('_pageNeedsGpu() {');
  const b = content.indexOf('_watchForMedia() {', a);
  assert.ok(a > 0 && b > a);
  const block = content.slice(a, b).replace('_pageNeedsGpu()', 'function _pageNeedsGpu()');

  const videos = [];
  const imgs = [];
  const ctx = {
    document: {
      querySelector: (sel) => (sel === 'img' ? (imgs[0] || null) : (videos[0] || null)),
      querySelectorAll: (sel) => (sel === 'video' ? videos : []),
    },
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(block + '\nthis.fn = _pageNeedsGpu;', ctx);

  const self = { settings: { enhanceImages: false } };
  assert.equal(ctx.fn.call(self), false, '无媒体时不启动 GPU');
  videos.push({ readyState: 1, videoWidth: 0, videoHeight: 0 });
  assert.equal(ctx.fn.call(self), false, 'video 仅插入 DOM 未到 HAVE_CURRENT_DATA 时不得启动（避免与播放器取流/解码抢资源）');
  videos[0] = { readyState: 2, videoWidth: 0, videoHeight: 0 };
  assert.equal(ctx.fn.call(self), false, '没有画面尺寸（纯音频）不启动');
  videos[0] = { readyState: 2, videoWidth: 1920, videoHeight: 1080 };
  assert.equal(ctx.fn.call(self), true, '可播首帧就绪后才放行');
  videos.length = 0;
  imgs.push({});
  assert.equal(ctx.fn.call(self), false, '图片增强关闭时 img 不应触发 GPU');
  assert.equal(ctx.fn.call({ settings: { enhanceImages: true } }), true, '图片增强开启时 img 仍触发');

  assert.ok(content.includes('await this._startGpu()'), '初始化应统一走 _startGpu');
  assert.ok(content.includes('if (this._destroyed || this._recovering) return;'), '_startGpu 需幂等且不与恢复流程并发');
  assert.ok(content.includes("this._cleanupFns.push(() => this._stopMediaWatch());"), '监视器清理统一走 _stopMediaWatch');
  assert.ok(/document\.addEventListener\(ev, schedule, true\)/.test(content), '媒体就绪事件在捕获阶段监听');
  const ctrlSrc = read('src/content/controller.js');
  const dAt = ctrlSrc.indexOf('  destroy() {');
  assert.ok(dAt > 0 && ctrlSrc.slice(dAt, dAt + 500).includes('this._stopMediaWatch();'), 'destroy 需清掉媒体就绪监听');
});

test('B 站首帧超时行为：video 未可播时 _startGpu 不申请 adapter；就绪事件到达后才启动', async () => {
  let adapterRequests = 0;
  const h = loadControllerHarness(async (adapter) => { adapterRequests++; return adapter; });
  const c = new h.Ctrl();
  c.settings = { enabled: true, enhanceImages: false, outputGain: 1 };
  h.ctx.__doc.state.videos = [{ readyState: 0, videoWidth: 0, videoHeight: 0 }];

  await c._startGpu();
  assert.equal(adapterRequests, 0, '页面只有未就绪的 video 时不得抢跑申请 GPU');
  assert.equal(c.device, null);
  assert.ok(c._videoWatch, '应挂上 DOM 变化与媒体就绪监听');
  assert.ok((h.ctx.__doc.listeners.canplay || []).length === 1, '应监听 canplay 等媒体就绪事件');

  // 模拟播放器完成首帧解码：canplay 到达 → 让出当前任务后再启动 GPU
  h.ctx.__doc.state.videos = [{ readyState: 2, videoWidth: 1280, videoHeight: 720 }];
  h.ctx.__doc.listeners.canplay[0]({ type: 'canplay' });
  assert.equal(adapterRequests, 0, '事件当轮先让出，不在播放器事件处理中间抢资源');
  h.advance(0);
  assert.ok(c._gpuStartPromise, '让出后触发 GPU 启动');
  await c._gpuStartPromise;
  assert.equal(adapterRequests, 1);
  assert.ok(c.device && c.videoManager, 'device 与 manager 已建立');
  assert.equal(c._videoWatch, null, '启动后撤掉媒体就绪监视');
  assert.equal((h.ctx.__doc.listeners.canplay || []).length, 0, '撤掉媒体事件监听');
  assert.equal(c._mediaWatchTimer, null, '无残留延时器');
});

test('1.2.16：分层子项随层数置灰，文案与当前实现一致', () => {
  const fn = popup.match(/ {2}function updateDualState\(\) \{([\s\S]*?)\n {2}\}/);
  assert.ok(fn, 'updateDualState 应存在');
  assert.ok(/el\.dualDetail\.disabled = !on/.test(fn[1]), '双层关闭时细节增益应禁用');
  assert.ok(/el\.dualRadius\.disabled = !on/.test(fn[1]), '双层关闭时半径应禁用');
  assert.ok(/updateDualState\(\)/.test(popup.slice(popup.indexOf('function render()'))), 'render 应刷新双层子项状态');

  // 1.2.15 修复后 base 不再预压，白点不再下降 —— 旧文案必须删掉，否则前后矛盾
  assert.ok(!/白点会从 0\.99 降到约 0\.95/.test(popupHtml), '过期文案应移除');
  assert.ok(/低频走完整色调映射/.test(popupHtml));
  assert.ok(/只在分层合成层数大于 1 时生效/.test(popupHtml), '细节增益需说明生效条件');
  // 层数滑块是唯一入口，旧的双层开关已去掉
  assert.ok(!popupHtml.includes('dual-layer-toggle'), '不应再保留重复的双层开关');
  assert.ok(!popup.includes('dualLayerToggle'), 'popup.js 不应再引用旧开关');
  assert.ok(/排在软膝\/高光上限之后/.test(popupHtml), '整体强度需说明作用位置');
});

test('1.3.32：分层控件按实测 hdrMode 解禁，auto + SDR 不得置灰', () => {
  const resolve = loadPopupFn(popup, 'resolveHdrSource');
  const AUTO = { hdrSourceMode: 'auto' };
  const OFF = { hdrSourceMode: 'off' };
  // auto + 实测 SDR：分层照常执行，控件必须可用（否则用户拧不了一个真在生效的旋钮）
  assert.equal(resolve({ video: { hdrMode: 0 } }, AUTO), false);
  // 实测 HDR 源：那条路径不执行分层，置灰是对的
  assert.equal(resolve({ video: { hdrMode: 1 } }, AUTO), true);
  assert.equal(resolve({ video: { hdrMode: 2 } }, AUTO), true);
  // 还没拿到诊断 / 诊断里没有 hdrMode（旧版脚本）：退回设置判，保守置灰
  assert.equal(resolve(null, AUTO), true);
  assert.equal(resolve({}, AUTO), true);
  assert.equal(resolve({ video: {} }, AUTO), true);
  assert.equal(resolve(null, OFF), false);
  // 显式模式优先：弹窗里改了处理方式但 lastDiag 还是旧值时，不能被旧 hdrMode 拉回去
  const SDR_FORCE = { hdrSourceMode: 'sdr' };
  const PQ_FORCE = { hdrSourceMode: 'pq' };
  assert.equal(resolve({ video: { hdrMode: 1 } }, SDR_FORCE), false,
    '强制 SDR 不能被旧诊断拉回 HDR 口径');
  assert.equal(resolve({ video: { hdrMode: 0 } }, PQ_FORCE), true,
    '强制 PQ 不需要等诊断就能判为接管');
  assert.equal(resolve({ video: { hdrMode: 1 } }, OFF), false,
    '跳过 HDR 源时旧诊断也必须让路');

  // 两个消费者都必须走同一判据，不能各自再读一次设置
  assert.match(popup, /const hdrSrc = resolveHdrSource\(lastDiag, settings\);/);
  assert.match(popup, /const hdrSrcActive = resolveHdrSource\(lastDiag, settings\);/);
  // 通带文案也是同一判据：解禁控件却写「不执行分层」比置灰更让人困惑
  assert.match(popup, /el\.dualRadiusBand\.textContent = resolveHdrSource\(lastDiag, settings\)/);
  // 「HDR 源是否接管」在整个 popup 里只允许有一个判据。
  // 六处消费者：置灰、通带文案、deband/sharpen 提示、SDR 滑块相关、SDR 提示、高光上限提示。
  assert.ok(!/settings\.hdrSourceMode !== 'off'/.test(popup),
    '不应再有按设置判「HDR 源接管」的分支（auto + SDR 会给出错误文案）');
  assert.ok((popup.match(/resolveHdrSource\(/g) || []).length >= 6,
    '六处消费者都要走 resolveHdrSource');
  // 诊断到达后要补一次重判，否则首次打开会一直灰到下次整页重绘。
  // 判空必须用 typeof：测试沙箱里没有 settings 绑定，直接引用会在异步回调里抛。
  // fetchStatus 把判空收敛到函数入口（drawDiag / diagReadouts），锚点随之更新。
  assert.match(popup, /typeof settings !== 'undefined' && settings &&/);
  assert.match(popup, /typeof updateDualState === 'function' \? updateDualState/);
  // M-诊断迟到：同一处还要刷新 SDR 滑块/高光上限/白点读数，不能只重判分层
  assert.match(popup, /diagReadouts && diagReadouts\.dual/);
  assert.match(popup, /diagReadouts\.dual\(\);\s*\n\s*diagReadouts\.sdr\?\.\(\);\s*\n\s*diagReadouts\.white\?\.\(\);/);
  assert.match(popup, /diagReadouts\.white\?\.\(\);\s*\n\s*\}\s*\n\s*return status;/,
    '主路径（未超时）同样要刷新依赖 lastDiag 的读数');
  // 用户刚改处理方式时，分层控件必须立刻重判，不能等下一次诊断或整页重绘
  const modeChange = popup.slice(
    popup.indexOf("el.hdrSourceMode.addEventListener('change'"),
    popup.indexOf("el.cropTopPx.addEventListener('input'")
  );
  assert.match(modeChange, /updateDualState\(\);/,
    'hdrSourceMode 切换后要立即刷新分层控件的禁用状态');
});

test('1.3.32 行为：自动源 + 实测 SDR 时，分层的层数/半径/细节真的可操作', () => {
  const start = popup.indexOf('  function resolveHdrSource(');
  const end = popup.indexOf('  // 1.3.22：把 radius 翻译成用户能判断的通带尺度。');
  assert.ok(start > 0 && end > start, 'resolveHdrSource / updateDualState 的锚点丢失');

  const mkEl = () => {
    const cls = new Set();
    return {
      disabled: false,
      classList: {
        toggle: (c, on) => { if (on) cls.add(c); else cls.delete(c); },
        has: (c) => cls.has(c),
      },
    };
  };
  const ctx = {
    console, lastDiag: null, settings: null,
    el: {
      dualLayerCountItem: mkEl(), dualLayerCount: mkEl(),
      dualRadiusItem: mkEl(), dualDetailItem: mkEl(),
      dualRadius: mkEl(), dualDetail: mkEl(),
    },
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(popup.slice(start, end) + '\nthis.api = { resolveHdrSource, updateDualState };', ctx);
  const api = ctx.api;

  ctx.settings = { hdrSourceMode: 'auto', dualLayer: { layers: 2 } };
  ctx.lastDiag = { video: { hdrMode: 0 } };
  api.updateDualState();
  assert.equal(ctx.el.dualLayerCount.disabled, false, 'auto + 实测 SDR：层数必须可选');
  assert.equal(ctx.el.dualRadius.disabled, false, 'auto + 实测 SDR：半径必须可调');
  assert.equal(ctx.el.dualDetail.disabled, false, 'auto + 实测 SDR：细节必须可调');
  assert.equal(ctx.el.dualLayerCountItem.classList.has('disabled'), false);

  ctx.lastDiag = { video: { hdrMode: 1 } };
  api.updateDualState();
  assert.equal(ctx.el.dualLayerCount.disabled, true, 'HDR 源接管：层数置灰');
  assert.equal(ctx.el.dualRadius.disabled, true, 'HDR 源接管：半径置灰');

  ctx.lastDiag = null;
  api.updateDualState();
  assert.equal(ctx.el.dualLayerCount.disabled, true, '没有诊断时退回设置判，保守置灰');

  ctx.lastDiag = { video: { hdrMode: 0 } };
  ctx.settings.dualLayer.layers = 1;
  api.updateDualState();
  assert.equal(ctx.el.dualLayerCount.disabled, false, '1 层时层数控件本身仍可用');
  assert.equal(ctx.el.dualRadius.disabled, true, '1 层时半径没有作用对象');
});

test('1.2.17：SDR 提示不再冒充高光上限，上限行给出花费/额度读数', () => {
  const sdr = popup.match(/ {2}function updateSdrReadout\(\) \{([\s\S]*?)\n {2}\}/);
  assert.ok(sdr, 'updateSdrReadout 应存在');
  assert.ok(!/高光上限不会超过它/.test(popupHtml), '旧文案会让人以为与 HDR 峰值重复，必须移除');
  assert.ok(!/高光余量/.test(sdr[1]), 'SDR 提示只回答「1.0× 值多少 nits」，不承担余量说明');
  assert.ok(/1\.0× = \$\{nits\} nits/.test(sdr[1]), 'SDR 提示应给出参考白换算');
  assert.ok(/headroom < 2/.test(sdr[1]), '只有余量不足 2× 才提示夹紧');
  assert.ok(/会把高光上限压到/.test(sdr[1]), '余量不足时要说明具体压到多少');
  assert.ok(/updateCeilingReadout\(\)/.test(sdr[1]), 'SDR 刷新应联动高光上限读数');

  const ceil = popup.match(/ {2}function updateCeilingReadout\(\) \{([\s\S]*?)\n {2}\}/);
  assert.ok(ceil, 'updateCeilingReadout 应存在');
  assert.ok(/Math\.max\(1\.0, headroom\)/.test(ceil[1]), '额度计算需与 utils.js 的夹紧公式同源');
  assert.ok(/会被夹到/.test(ceil[1]), '超出额度时要说明当前值被夹紧');
  assert.ok(/HDR 源接管时不读取此值/.test(ceil[1]), 'HDR 源接管时需说明此项不参与');

  // 分组：高光上限属于「输出」，不再挂在「HDR 源」下
  const hdrStart = popupHtml.indexOf('HDR 源（AV1 / HEVC）');
  const outStart = popupHtml.search(/<div class="subsection-title[^"]*"[^>]*>输出</);
  const baseStart = popupHtml.search(/<div class="subsection-title[^"]*"[^>]*>基础参数</);
  assert.ok(hdrStart > 0 && outStart > hdrStart && baseStart > outStart, '分组顺序应为 HDR 源 → 输出 → 基础参数');
  assert.ok(!/id="highlight-ceiling"/.test(popupHtml.slice(hdrStart, outStart)), 'HDR 源分组不应再包含高光上限');
  assert.ok(popupHtml.indexOf('id="highlight-ceiling-hint"') > outStart, '读数行应在输出分组内');
  assert.ok(/SDR 高光上限/.test(popupHtml), '标题应改为 SDR 高光上限');
});

// ---------- 1.2.18 / P0-1：device 与 manager 必须同代 ----------
// 这组用例驱动真实方法体（vm 加载 HDRController 类），而不是断言源码字符串 ——
// 上一轮报告指出「静态正则锁实现」正是 P0-1 没被拦住的原因。
function loadControllerHarness(adapterBehaviour, opts) {
  const a = content.indexOf('class HDRController {');
  const b = content.indexOf('const controller = new HDRController();');
  assert.ok(a > 0 && b > a, 'HDRController 类应可定位');

  const log = [];
  let seq = 0;
  const makeDevice = (tag) => ({
    tag,
    destroyed: false,
    listeners: {},
    destroy() { this.destroyed = true; log.push('device:destroy:' + tag); },
    addEventListener(type, fn) { (this.listeners[type] || (this.listeners[type] = [])).push(fn); },
    lost: new Promise(() => {}),
  });

  // P2-7：可控时钟 —— 错误计数窗口与 2s 延迟重建都需要推进时间
  let clock = 0;
  const timers = [];
  const setTimeoutStub = (fn, ms) => {
    const t = { fn, at: clock + (ms || 0), id: timers.length + 1, cleared: false };
    timers.push(t);
    return t.id;
  };
  const clearTimeoutStub = (id) => {
    const t = timers.find((x) => x.id === id);
    if (t) t.cleared = true;
  };
  const advance = (ms) => {
    clock += ms;
    for (const t of timers) {
      if (!t.cleared && t.at <= clock) { t.cleared = true; t.fn(); }
    }
  };
  const fireDeviceEvent = (device, type, payload) => {
    for (const fn of (device.listeners && device.listeners[type]) || []) fn(payload);
  };

  const managerClass = (kind) => class {
    constructor(device) {
      this.device = device;
      this.kind = kind;
      this.isEnabled = false;
      this.settings = null;
      this.renderers = new Map();
      this.destroyed = false;
      log.push(kind + ':new:' + device.tag);
    }
    updateSettings(s) { this.settings = s; log.push(kind + ':update:' + (s && s.outputGain)); }
    setEnabled(v) { this.isEnabled = v; log.push(kind + ':enabled:' + v); }
    destroy() { this.destroyed = true; log.push(kind + ':destroy:' + this.device.tag); }
  };

  const VideoManager = managerClass('video');
  const ImageManager = managerClass('image');

  // 页面必须有可播 video（readyState≥2 且有画面尺寸），_pageNeedsGpu() 才放行
  // （否则只会挂媒体就绪监听、不启动 GPU）
  const docState = { videos: [{ readyState: 2, videoWidth: 640, videoHeight: 360 }] };
  const docListeners = {};
  class FakeMutationObserver {
    constructor(cb) { this.cb = cb; }
    observe() {}
    disconnect() {}
  }
  const ctx = {
    console,
    Promise,
    Map,
    WeakSet,
    STATUS: {
      INACTIVE: 'INACTIVE', NO_WEBGPU: 'NO_WEBGPU', SHADER_ERROR: 'SHADER_ERROR',
      ACTIVE: 'ACTIVE', SOURCE_HDR: 'SOURCE_HDR', CROSS_ORIGIN: 'CROSS_ORIGIN',
      CODEC_FAILED: 'CODEC_FAILED', NO_VIDEO: 'NO_VIDEO', DRM_PROTECTED: 'DRM_PROTECTED',
    },
    MESSAGE_TYPES: { GET_SETTINGS: 'GET_SETTINGS', SETTINGS_UPDATED: 'SETTINGS_UPDATED', GET_STATUS: 'GET_STATUS' },
    ADAPTER_OPTIONS: undefined,
    pipelineErrorHandler: null,
    CONTENT_DEPS_MISSING: [],  // P4-2：getDiagnostics 现在会带上依赖状态
    // P2-7：错误预算与延迟重建
    GPU_ERROR_LIMIT: 20,
    GPU_ERROR_WINDOW_MS: 10000,
    GPU_ERROR_RECOVERY_DELAY_MS: 2000,
    setTimeout: setTimeoutStub,
    clearTimeout: clearTimeoutStub,
    performance: { now: () => clock },
    MutationObserver: FakeMutationObserver,
    document: {
      documentElement: {},
      body: {},
      querySelector: () => ({}),
      querySelectorAll: (sel) => (sel === 'video' ? docState.videos : []),
      addEventListener: (type, fn) => { (docListeners[type] || (docListeners[type] = [])).push(fn); },
      removeEventListener: (type, fn) => {
        const list = docListeners[type] || [];
        const i = list.indexOf(fn);
        if (i >= 0) list.splice(i, 1);
      },
    },
    __doc: { state: docState, listeners: docListeners },
    navigator: {
      gpu: {
        requestAdapter: async () => adapterBehaviour({
          requestDevice: async () => makeDevice('new' + (++seq)),
        }),
      },
    },
    VideoManager,
    ImageManager,
  };
  // ★ 2.2.22：子 frame 场景（window.top !== window）。默认不注入 window，
  //   保持既有用例沙箱原样（_isTopFrame 对无 window 的沙箱按顶层处理）。
  if (opts && opts.childFrame) ctx.window = { top: {} };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(content.slice(a, b) + '\nthis.Ctrl = HDRController;', ctx);
  return { Ctrl: ctx.Ctrl, VideoManager, ImageManager, log, makeDevice, advance, timers, fireDeviceEvent, ctx };
}

test('P0-1 行为：device lost 后改设置，manager 必须重建到新 device 上', async () => {
  const h = loadControllerHarness(async (adapter) => adapter);
  const c = new h.Ctrl();
  const oldDevice = h.makeDevice('old');
  const oldVM = new h.VideoManager(oldDevice);
  oldVM.isEnabled = true;
  c.settings = { enabled: true, enhanceImages: false, outputGain: 1.0 };
  c.device = oldDevice;
  c.videoManager = oldVM;
  c._deviceLost = true;          // 首次自动恢复失败后的状态

  c._doUpdateSettings({ enabled: true, enhanceImages: false, outputGain: 1.35 });
  assert.ok(c._gpuStartPromise, '改设置应真的触发一次启动');
  await c._gpuStartPromise;
  await new Promise((r) => setTimeout(r, 0));   // 等 .then(_applySettings) 落地

  assert.equal(oldVM.destroyed, true, '绑在旧 device 上的 manager 必须被拆掉');
  assert.equal(oldDevice.destroyed, true, '失效 device 必须被释放');
  assert.ok(c.device && c.device !== oldDevice, '应换到新 device');
  assert.equal(c.videoManager.device, c.device, 'manager 必须绑定当前 device');
  assert.equal(c.videoManager.isEnabled, true, '新 manager 必须被启用');
  assert.equal(c.videoManager.settings.outputGain, 1.35, '新设置必须落到新 manager 上');
  assert.equal(c._deviceLost, false, '恢复成功后不得再标记为 lost');
});

test('P0-1 行为：_ensureManagers 发现 device 不同代时自动兜底重建', () => {
  const h = loadControllerHarness(async (adapter) => adapter);
  const c = new h.Ctrl();
  const oldDevice = h.makeDevice('old');
  const newDevice = h.makeDevice('new');
  const oldVM = new h.VideoManager(oldDevice);
  c.settings = { enabled: true, enhanceImages: false, outputGain: 1.1 };
  c.device = newDevice;
  c.videoManager = oldVM;
  c._deviceLost = false;

  assert.equal(c._ensureManagers(), true);
  assert.equal(oldVM.destroyed, true, '不同代的 manager 必须先销毁');
  assert.equal(c.videoManager.device, newDevice);
  assert.equal(c.videoManager.settings.outputGain, 1.1);
});

test('P0-1 行为：替换 device 释放旧的；申请失败时保留旧的', async () => {
  const h = loadControllerHarness(async (adapter) => adapter);
  const c = new h.Ctrl();
  const oldDevice = h.makeDevice('old');
  c.device = oldDevice;

  const next = await c._requestDevice();
  assert.ok(next && next !== oldDevice);
  assert.equal(oldDevice.destroyed, true, '旧 device 不能只被覆盖引用');

  const kept = h.makeDevice('keep');
  c.device = kept;
  const h2 = loadControllerHarness(async () => null);
  const c2 = new h2.Ctrl();
  const kept2 = h2.makeDevice('keep');
  c2.device = kept2;
  assert.equal(await c2._requestDevice(), null);
  assert.equal(c2.device, kept2, '申请失败时不能把还能用的 device 弄没');
  assert.equal(kept2.destroyed, false);
  assert.equal(c2._deviceLost, true);
});

test('P0-1 行为：恢复路径独立于「用户是否改设置」', async () => {
  const h = loadControllerHarness(async (adapter) => adapter);
  const c = new h.Ctrl();
  const oldDevice = h.makeDevice('old');
  const oldVM = new h.VideoManager(oldDevice);
  c.settings = { enabled: true, enhanceImages: false, outputGain: 1.0 };
  c.device = oldDevice;
  c.videoManager = oldVM;

  await c._handleDeviceLost({ reason: 'unknown', message: 'injected' });

  assert.ok(c.device && c.device !== oldDevice, '不依赖改设置也应换到新 device');
  assert.equal(c.videoManager.device, c.device);
  assert.equal(c._deviceLost, false);
  assert.equal(c._recovering, false, '恢复流程必须复位，否则后续再也不会重试');
});

test('P0-1：恢复失败后仍可重试，且状态不谎报 ACTIVE', async () => {
  const h = loadControllerHarness(async () => null);   // 拿不到 adapter
  const c = new h.Ctrl();
  const oldDevice = h.makeDevice('old');
  const oldVM = new h.VideoManager(oldDevice);
  c.settings = { enabled: true, enhanceImages: false, outputGain: 1.0 };
  c.device = oldDevice;
  c.videoManager = oldVM;

  await c._handleDeviceLost({ reason: 'unknown', message: 'injected' });
  assert.equal(c._deviceLost, true);
  assert.equal(c.videoManager, null, '恢复失败时不能留着继续用失效 device 的渲染器');
  assert.ok(c.getStatus() === 'NO_WEBGPU', '恢复失败不得报 ACTIVE');

  const ok = loadControllerHarness(async (adapter) => adapter);
  const c2 = new ok.Ctrl();
  c2.settings = { enabled: true, enhanceImages: false, outputGain: 1.0 };
  c2.device = ok.makeDevice('old');
  c2._deviceLost = true;
  c2._doUpdateSettings({ enabled: true, enhanceImages: false, outputGain: 1.0 });
  await c2._gpuStartPromise;
  assert.equal(c2._deviceLost, false, '后续任意一次触发都应能恢复');
  assert.ok(c2.videoManager && c2.videoManager.device === c2.device);
});

// ---------- 1.2.19 / Stage 1 P1：行为测试（驱动真实方法体，不锁源码字符串） ----------
function loadRenderRuntime() {
  const noop = () => {};
  class FakeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() { return []; }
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
      body: null,
      documentElement: null,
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
  // settings-schema 也进 bundle：utils 的 clampUnit 直接读 HDRSettings.RANGES，
  // 保证测试里跑的是与线上同一张范围表。
  const bundle = [
    '../shared/settings-schema.js', 'core.js', 'shaders.js', 'utils.js', 'tone-lut.js',
    'shared-resources.js', 'base.js', 'video.js', 'image.js', 'managers.js',
  ].map((name) => read('src/content/' + name)).join('\n');
  vm.runInContext(
    bundle + '\nthis.__R = { VideoRenderer, ImageRenderer, VideoManager, ImageManager, ' +
      'SharedVideoResources, SharedImageResources, isDRMProtected, STATUS, HDRSettings, ' +
      'computeUniformData, U, UNIFORM_FLOATS };',
    ctx
  );
  ctx.__R.ctx = ctx;
  return ctx.__R;
}

function makeVideoRendererStub(R, overrides) {
  const fake = Object.create(R.VideoRenderer.prototype);
  Object.assign(fake, {
    video: { currentSrc: 'https://a/1.mp4', src: '', readyState: 4, videoWidth: 1920, videoHeight: 1080 },
    settings: { capturePath: 'auto', cropTopPx: 0, hdrSourceMode: 'auto' },
    probe: { padded: false, isHDR: false, bt2020: false },
    hdrMode: 0,
    sourceIsHDR: false,
    failed: false,
    destroyed: false,
    // P2-6：vm 里不会跑 constructor，失败跟踪字段要显式补齐
    _consecutiveFailures: 0,
    _failureSince: 0,
    _backoffUntil: 0,
    _backoffCount: 0,
    _hasRenderedOnce: false,
    _manualCrop: 0,
    _cropTopPx: 0,
    _cropDetected: true,
    _cropSrcKey: 'https://a/1.mp4',
    _greenDetectTimer: null,   // P1-1：延迟检测句柄，桩里预置 null
    _autoSnapshot: false,
    useExternalTexture: true,
    nijiLucidCanvas: null,
    _calibrated: true,
    _calibrationFallback: true,
    _calibrationAttempts: 2,
    _calibrationTimer: null,
    _calibrationRetryMs: 1,
    shared: { getExternalLayout: () => 'ext', getCopyLayout: () => 'copy' },
    _configureCanvas() {},
    _updateCanvasSize() {},
    _updateUniformBuffer() {},
    _detectTopGreenBand: () => 0,
    destroy() { this.destroyed = true; },
  }, overrides || {});
  return fake;
}

test('P1-1 行为：换集后重新检测，上一集的裁切与快照路径不会残留', () => {
  const R = loadRenderRuntime();
  const calls = [];
  const fake = makeVideoRendererStub(R, {
    // 上一集检出 8 行绿条：裁 8 行 + 强制快照路径
    _cropTopPx: 8,
    _autoSnapshot: true,
    useExternalTexture: false,
    _configureCanvas: () => calls.push('configure'),
    _updateCanvasSize: () => calls.push('size'),
    _updateUniformBuffer: () => calls.push('uniform'),
  });

  // 切集：新片源没有绿边
  fake.video.currentSrc = 'https://a/2.mp4';
  assert.equal(fake._syncSourceState(), true);
  assert.equal(fake._cropTopPx, 0, '新片源没有绿边时不能继续裁 8 行');
  assert.equal(fake._autoSnapshot, false, '裁切专用的快照路径要撤回');
  assert.equal(fake.useExternalTexture, true, '应回到零拷贝 external 路径');
  assert.equal(fake._cropSrcKey, 'https://a/2.mp4');
  assert.equal(fake._calibrated, false, '新片源需要重新校准');
  assert.equal(fake._calibrationFallback, false);
  assert.deepEqual(calls, ['configure', 'size', 'uniform']);

  // 同一片源的后续帧不应重复触发
  const before = calls.length;
  fake._syncSourceState();
  assert.equal(calls.length, before, '同源帧不得反复重配画布');
});

test('P1-1 行为：新片源自带绿边时重新裁切并切到快照路径', async () => {
  const R = loadRenderRuntime();
  const fake = makeVideoRendererStub(R, {
    _detectTopGreenBand: () => 8,
    useExternalTexture: true,
  });
  fake.video.currentSrc = 'https://a/3.mp4';
  fake._syncSourceState();
  // P1-1：检测已挪到 idle，同步断言只能验证「未立即裁切」——
  // 排空延迟回调后再验证裁切结果。
  assert.equal(fake._cropTopPx, 0, 'idle 前不应已裁切（检测尚未执行）');
  await new Promise(r => setTimeout(r, 0));  // 排空 setTimeout 兜底回调
  assert.equal(fake._cropTopPx, 8);
  assert.equal(fake._autoSnapshot, true);
  assert.equal(fake.useExternalTexture, false, '裁切只能在快照路径里做');
});

test('P1-2 行为：图片渲染失败必须走完整销毁并回调 manager', () => {
  const R = loadRenderRuntime();
  const released = [];
  const img = { style: { opacity: '1' }, removeEventListener() {} };
  const fake = Object.create(R.ImageRenderer.prototype);
  Object.assign(fake, {
    destroyed: false,
    failed: false,
    image: img,
    texture: null,
    canvas: null,
    context: null,
    uniformBuffer: null,
    container: null,
    resizeObserver: null,
    _positionAcquired: false,
    _canvasWatchTimer: null,
    _drawBindGroup: null,
    _drawBindGroupTexture: null,
    _drawUniformData: null,
    onDestroyed: (r) => released.push(r),
  });

  fake._fail();

  assert.equal(fake.failed, true);
  assert.equal(fake.destroyed, true, '失败必须真正销毁，否则 manager 永远拿不到 onDestroyed');
  assert.equal(released.length, 1, '必须且只能回调一次（预算/tier 名额靠它归还）');
  assert.equal(released[0], fake);
  assert.equal(img.style.opacity, '1', '原图片必须恢复可见');
  assert.equal(fake.onDestroyed, null, '回调后清空，避免重复归还');
});

test('P1-3 行为：共享探测排队执行，后来者不再被丢弃', async () => {
  const R = loadRenderRuntime();
  const shared = Object.create(R.SharedVideoResources.prototype);
  shared._probeChain = Promise.resolve();

  const order = [];
  let releaseFirst;
  const gate = new Promise((resolve) => { releaseFirst = resolve; });

  const first = shared.withProbeLock(async () => {
    order.push('a:start');
    await gate;
    order.push('a:end');
  });
  const second = shared.withProbeLock(async () => { order.push('b:start'); });

  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(order, ['a:start'], '第二个探测必须等第一个完成，而不是直接放弃');

  releaseFirst();
  await Promise.all([first, second]);
  assert.deepEqual(order, ['a:start', 'a:end', 'b:start']);
});

test('P1-3 行为：探测没结论时退避重试，不会一次判死', async () => {
  const R = loadRenderRuntime();
  let calls = 0;
  const fake = makeVideoRendererStub(R, {
    hdrMode: 2,
    _calibrated: false,
    _calibrationFallback: false,
    _calibrationAttempts: 0,
    _probeFrameStats: async () => {
      calls++;
      return calls < 3 ? null : { above: 0.5 };
    },
  });

  await fake._calibrateHDRSource();
  assert.equal(fake._calibrated, false, '拿不到结论不能标记为已校准');

  await new Promise((r) => setTimeout(r, 30));
  assert.equal(calls, 3);
  assert.equal(fake._calibrated, true);
  assert.equal(fake.hdrMode, 0, '50% 像素超出白点 → 回退 SDR');
  assert.equal(fake._calibrationFallback, true);
});

test('P1-3 行为：重试有上限，避免无限定时器', async () => {
  const R = loadRenderRuntime();
  let calls = 0;
  const fake = makeVideoRendererStub(R, {
    hdrMode: 2,
    _calibrated: false,
    _calibrationAttempts: 0,
    _probeFrameStats: async () => { calls++; return null; },
  });

  await fake._calibrateHDRSource();
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(calls, 5, '首次 + CALIBRATION_MAX_RETRIES(4) 次重试后停止');
  assert.equal(fake._calibrated, true, '放弃时也要收敛，防止无限重试');
  assert.equal(fake._calibrationTimer, null);
});

test('P1-5 行为：DRM 视频不建渲染器，并计入 drmProtectedCount', () => {
  const R = loadRenderRuntime();
  const mgr = Object.create(R.VideoManager.prototype);
  Object.assign(mgr, {
    isEnabled: true,
    shaderReady: true,
    renderers: new Map(),
    observed: new WeakSet(),
    drmProtectedCount: 0,
    crossOriginCount: 0,
    failedCodecCount: 0,
    _countedDRM: new WeakSet(),
    _countedCrossOrigin: new WeakSet(),
    _loggedDRM: false,
    settings: { hdrSourceMode: 'auto' },
    shared: {},
    minArea: 1,
    intersectionObserver: { observe() {} },
  });

  const video = {
    mediaKeys: { keySystem: 'com.widevine.alpha' },
    videoWidth: 1920, videoHeight: 1080, readyState: 4,
    currentSrc: 'https://drm.example/a.mpd',
  };
  R.VideoManager.prototype._activate.call(mgr, video);

  assert.equal(mgr.drmProtectedCount, 1);
  assert.equal(mgr.crossOriginCount, 0, 'DRM 不应被误计为跨域');
  assert.equal(mgr.renderers.size, 0, '受保护内容不得创建渲染器（否则黑帧盖原视频）');
  assert.ok(mgr.observed.has(video));
  assert.equal(R.isDRMProtected({ mediaKeys: {} }), true);
  assert.equal(R.isDRMProtected({ mediaKeys: null }), false);
  assert.equal(R.isDRMProtected(null), false);

  // L-计数去重：DRM 视频没有 renderer，_deactivate 是空操作也不 unobserve，
  // 滚出再滚入会再走一遍 _activate —— 同一元素不得重复累加。
  R.VideoManager.prototype._activate.call(mgr, video);
  R.VideoManager.prototype._activate.call(mgr, video);
  assert.equal(mgr.drmProtectedCount, 1, '滚动重入不得把计数累加虚高');

  // 跨域同理：同一个元素重复 _activate 只计一次。
  // 桩必须替换 ctx 全局绑定（导出对象 R.isVideoPixelReadable 只是引用拷贝）。
  const co = {
    mediaKeys: null, videoWidth: 640, videoHeight: 360, readyState: 4,
    currentSrc: 'https://other.example/b.mp4',
  };
  const realReadable = R.ctx.isVideoPixelReadable;
  R.ctx.isVideoPixelReadable = () => false;
  try {
    R.VideoManager.prototype._activate.call(mgr, co);
    R.VideoManager.prototype._activate.call(mgr, co);
    assert.equal(mgr.crossOriginCount, 1, '跨域计数同样只按元素计一次');
    assert.equal(mgr.drmProtectedCount, 1, '跨域元素不得被误计为 DRM');
  } finally {
    R.ctx.isVideoPixelReadable = realReadable;
  }
});

test('P1-5 行为：状态优先上报 drm_protected，而不是谎报未激活', () => {
  const h = loadControllerHarness(async (adapter) => adapter);
  const c = new h.Ctrl();
  c.settings = { enabled: true };
  c.device = h.makeDevice('d');
  c.videoManager = {
    renderers: new Map(),
    detectedVideoCount: 2,
    detectedHDRCount: 0,
    drmProtectedCount: 1,
    crossOriginCount: 0,
    failedCodecCount: 0,
  };
  c.imageManager = null;
  assert.equal(c.getStatus(), 'DRM_PROTECTED');

  c.videoManager.drmProtectedCount = 0;
  c.videoManager.crossOriginCount = 1;
  assert.equal(c.getStatus(), 'CROSS_ORIGIN');
});

test('P1-5 行为：播放中途出现 encrypted 事件会停止增强且只销毁一次', () => {
  const R = loadRenderRuntime();
  let destroyed = 0;
  const fake = Object.create(R.VideoRenderer.prototype);
  Object.assign(fake, {
    destroyed: false,
    drmProtected: false,
    destroy() { destroyed++; this.destroyed = true; },
  });

  fake._abortForDRM('encrypted 事件');
  assert.equal(fake.drmProtected, true);
  assert.equal(destroyed, 1, '必须立刻交回原视频，而不是继续盖黑帧');

  fake._abortForDRM('encrypted 事件');
  assert.equal(destroyed, 1, '已销毁后不得重复销毁');
});

// ---------- Stage 3（1.2.20）：性能 ----------
test('P1-4：默认取帧改为 auto，v14 配置迁移时同步抬升', () => {
  assert.equal(S.DEFAULT_SETTINGS.capturePath, 'auto');
  // v7 写入的 snapshot 是默认值而非用户选择，v15 统一抬到 auto
  const s = S.migrateSettings({
    _version: 14, capturePath: 'snapshot', cropTopPx: 0,
    presetByMode: { power: 'standard', bt2446a: 'highDynamic' },
    bt2446a: { targetWhite: 1.4, targetMid: 0.5, saturation: 1.1, exposure: 0 },
  });
  assert.equal(s.capturePath, 'auto');
  // 用户手选的兼容档位不能被覆盖
  for (const keep of ['copy', 'import']) {
    assert.equal(S.migrateSettings({ _version: 14, capturePath: keep }).capturePath, keep);
  }
  // 幂等：再迁一次仍是 auto
  assert.equal(S.migrateSettings(s).capturePath, 'auto');
});

// ---------- v16：2 层回到 1.2.66 的 detail 基线 ----------
test('v15 → v16：detail 从 1.3 的默认值归到 1.10，自定义值保留', () => {
  for (const legacy of [1.15, 1.40]) {
    const s = S.migrateSettings({
      _version: 15,
      dualLayer: { enabled: true, layers: 2, detail: legacy },
    });
    assert.equal(s.dualLayer.detail, 1.10, '1.3 的默认 detail 应回 1.2 基线');
  }
  const custom = S.migrateSettings({
    _version: 15,
    dualLayer: { enabled: true, layers: 2, detail: 1.25 },
  });
  assert.equal(custom.dualLayer.detail, 1.25, '用户手调的值不应被覆盖');
});

test('P2-11 行为：快照按目标尺寸绘制，裁切与缩放同时生效', () => {
  const R = loadRenderRuntime();
  const draws = [];
  R.ctx.document.createElement = () => ({
    style: {}, width: 0, height: 0,
    getContext: () => ({ drawImage: (...args) => draws.push(args) }),
  });
  const video = { videoWidth: 3840, videoHeight: 2160 };
  const fake = makeVideoRendererStub(R, {
    video,
    settings: { capturePath: 'snapshot', cropTopPx: 0, renderScale: 0.5 },
    _cropTopPx: 0,
    nijiLucidCanvas: null,
  });

  const snap = fake._snapshotToCanvas();
  assert.deepEqual([snap.w, snap.h], [1920, 1080], '4K + 0.5 缩放应只分配 1080p 画布');
  assert.equal(fake._snapshotCanvas.width, 1920);
  assert.equal(draws.length, 1);
  // drawImage(video, sx, sy, sw, sh, dx, dy, dw, dh)
  assert.deepEqual(draws[0].slice(1), [0, 0, 3840, 2160, 0, 0, 1920, 1080]);

  // 带顶部裁切时：源区域少 8 行，输出仍是目标尺寸
  fake._cropTopPx = 8;
  fake._snapshotToCanvas();
  assert.deepEqual(draws[1].slice(1), [0, 8, 3840, 2152, 0, 0, 1920, 1080]);
});

test('P2-11：estimateTextureBytes 只算自己分配的纹理', () => {
  const R = loadRenderRuntime();
  const video = { videoWidth: 3840, videoHeight: 2160 };
  const base = { video, settings: { capturePath: 'auto', renderScale: 1 }, nijiLucidCanvas: null };

  const external = makeVideoRendererStub(R, { ...base, useExternalTexture: true, hdrMode: 1 });
  assert.equal(external.estimateTextureBytes(), 0, 'external 零拷贝不占自有纹理');

  const snapSdr = makeVideoRendererStub(R, {
    ...base, useExternalTexture: false, hdrMode: 0, _autoSnapshot: true,
  });
  assert.equal(snapSdr.estimateTextureBytes(), 3840 * 2160 * 4, '快照 SDR 按目标尺寸 × 4B');

  const copyHdr = makeVideoRendererStub(R, {
    ...base, useExternalTexture: false, hdrMode: 2, _autoSnapshot: false,
  });
  assert.equal(copyHdr.estimateTextureBytes(), 3840 * 2160 * 8, '直拷 HDR 按源尺寸 × 8B');
});

test('P2-11 行为：纹理预算准入与拒绝后的退避', () => {
  const R = loadRenderRuntime();
  const MB = 1024 * 1024;
  const mgr = Object.create(R.VideoManager.prototype);
  Object.assign(mgr, {
    renderers: new Map(),
    _textureBytes: 0,
    observed: new WeakSet(),
    intersectionObserver: { unobserve() {} },
    _loggedBudget: false,
    _budgetRetryTimer: null,
    isEnabled: true,
    _scanDebounce: null,
    scheduleScan() { mgr.scanCalls = (mgr.scanCalls || 0) + 1; },
  });
  const mk = (bytes) => ({ estimateTextureBytes: () => bytes });

  assert.equal(mgr._admitRenderer(mk(400 * MB)), true, '空页面允许第一个超大视频');
  mgr.renderers.set('a', mk(300 * MB));
  assert.equal(mgr._recountTextureBytes(), 300 * MB);
  assert.equal(mgr._admitRenderer(mk(50 * MB)), false, '300+50 超 320MB 预算');
  assert.equal(mgr._admitRenderer(mk(10 * MB)), true);

  const video = {};
  let destroyed = 0;
  mgr._rejectForBudget(video, { destroy() { destroyed++; } });
  assert.equal(destroyed, 1);
  assert.equal(mgr.observed.has(video), false, '拒绝后必须退回观察队列，否则永不重试');
  assert.ok(video.__hdrBudgetUntil > Date.now(), '需留出退避时间，避免每轮扫描都建/拆一次');
  assert.ok(mgr._budgetRetryTimer, '应安排一次延迟重扫');
  clearTimeout(mgr._budgetRetryTimer);
});

test('P2-10 行为：未加载完的图片只挂一次 load 监听', () => {
  const R = loadRenderRuntime();
  const handlers = [];
  const imgs = [{
    complete: false,
    naturalWidth: 0,
    isConnected: true,
    addEventListener(type, fn) { if (type === 'load') handlers.push(fn); },
  }];
  R.ctx.document.querySelectorAll = () => imgs;

  const mgr = Object.create(R.ImageManager.prototype);
  Object.assign(mgr, {
    isEnabled: true,
    shaderReady: true,
    observed: new WeakSet(),
    renderers: new Map(),
    pending: new Set(),
    intersectionObserver: null,
    _maybeObserve() { mgr.observedCalls = (mgr.observedCalls || 0) + 1; },
  });

  mgr.scan();
  mgr.scan();
  mgr.scan();
  assert.equal(handlers.length, 1, '三次扫描只能挂一个 load 回调');

  handlers[0]();
  assert.equal(mgr.observedCalls, 1, 'load 后应尝试纳入观察');
  assert.equal(imgs[0].__hdrLoadHooked, false, '回调触发后释放标记');
});

test('P2-7 行为：GPU 校验错误超限后停用并延迟重建一次', async () => {
  const h = loadControllerHarness(async (adapter) => adapter);
  const c = new h.Ctrl();
  c.settings = { enabled: true, enhanceImages: true, outputGain: 1 };
  await c._startGpu();
  const device = c.device;
  assert.ok(device, '应先拿到 device');
  assert.equal(device.listeners.uncapturederror.length, 1, 'device 级错误只挂一个监听');

  const fire = () => h.fireDeviceEvent(device, 'uncapturederror', { error: { message: 'boom' } });

  // 时间窗内 19 次不该触发（预算是 20）
  for (let i = 0; i < 19; i++) fire();
  assert.equal(c.videoManager.isEnabled, true);
  assert.equal(c._pipelineError, null);

  fire();
  assert.equal(c._pipelineError, 'runtime：GPU 校验错误过多');
  assert.equal(c.videoManager.isEnabled, false, '超限后先整体停用，不再提交绘制');
  assert.equal(c.getStatus(), 'SHADER_ERROR', '状态要如实显示错误，而不是未激活');
  const pending = h.timers.filter((t) => !t.cleared);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].at, 2000, '延迟 2s 再重建');

  h.advance(2000);
  assert.equal(c._pipelineError, null, '重建成功后清掉错误');
  assert.ok(c.videoManager && c.videoManager.isEnabled, '重建后恢复增强');
  assert.equal(c.videoManager.device, device, '只重建管线，不换 device');

  // 同一 device 代际只自愈一次：再次超限就真正停用
  for (let i = 0; i < 20; i++) fire();
  assert.equal(c.videoManager.isEnabled, false);
  assert.equal(h.timers.length, 1, '不得再安排第二次重建');
});

test('P2-7 行为：错误计数按时间窗衰减，偶发错误不累积成停用', async () => {
  const h = loadControllerHarness(async (adapter) => adapter);
  const c = new h.Ctrl();
  c.settings = { enabled: true, enhanceImages: false, outputGain: 1 };
  await c._startGpu();
  const fire = () => h.fireDeviceEvent(c.device, 'uncapturederror', { error: { message: 'x' } });

  for (let i = 0; i < 19; i++) fire();
  h.advance(11000);          // 超出 10s 窗口 → 计数清零
  for (let i = 0; i < 19; i++) fire();
  assert.equal(c._pipelineError, null);
  assert.equal(c.videoManager.isEnabled, true, '跨窗口的偶发错误不应触发停用');
});

// ---------- Stage 2（1.2.21）：健壮性与一致性 ----------

function makeWild(seed) {
  let s = seed;
  const rand = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
  // 覆盖正负、0 附近与 1e9 量级
  return () => (rand() < 0.5 ? -1 : 1) * (rand() * 1e9 + rand());
}

test('P2-5：滑杆范围只来自 RANGES，HTML 不再硬编码 min/max', () => {
  assert.ok(S.RANGES && typeof S.clampField === 'function');
  assert.ok(!/(^|\s)(min|max|step)=/.test(popupHtml), 'popup.html 不得再写死 min/max/step');
  const keys = [...popupHtml.matchAll(/data-range="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(keys.length, 30, '30 个数值控件都应带 data-range（含 2.0 观感强度/环境亮度 + 阶段 3 显存预算 + 2.1 RIFE 最高帧率 + 2.2.8 RIFE 倍率）');
  for (const key of keys) assert.ok(S.RANGES[key], 'RANGES 缺少 ' + key);
  assert.ok(popup.includes('function applyRanges()'));
  // 必须在 render() 读 min/max 之前注入
  assert.ok(/async function init\(\) \{\s*applyRanges\(\);/.test(popup));
});

test('P2-5：默认值与预设都落在 RANGES 内', () => {
  const d = S.DEFAULT_SETTINGS;
  const pairs = [
    ['sdrSliderPercent', d.sdrSliderPercent], ['hdrPeakNits', d.hdrPeakNits],
    ['cropTopPx', d.cropTopPx], ['highlightCeiling', d.highlightCeiling],
    ['outputGain', d.outputGain], ['renderScale', d.renderScale],
    ['exposure', d.bt2446a.exposure], ['saturation', d.bt2446a.saturation],
    ['targetWhite', d.bt2446a.targetWhite], ['targetMid', d.bt2446a.targetMid],
    ['peakBrightness', d.powerCurve.peakBrightness], ['maxBoost', d.powerCurve.maxBoost],
    ['brightnessThreshold', d.powerCurve.brightnessThreshold],
    ['shadowThreshold', d.powerCurve.shadowThreshold],
    ['shadowCrush', d.powerCurve.shadowCrush],
    ['dualRadius', d.dualLayer.radius], ['dualDetail', d.dualLayer.detail],
    ['dualSplit', d.dualLayer.split], ['dualSoft', d.dualLayer.soft],
    ['debandThreshold', d.deband.threshold], ['sharpenStrength', d.sharpen.strength],
  ];
  for (const [key, value] of pairs) {
    const r = S.RANGES[key];
    assert.ok(value >= r.min && value <= r.max, key + ' 默认值越界: ' + value);
  }
  for (const [name, preset] of Object.entries(S.BT2446A_PRESETS)) {
    const st = preset.settings;
    for (const key of ['exposure', 'saturation', 'targetWhite', 'targetMid']) {
      const r = S.RANGES[key];
      assert.ok(st[key] >= r.min && st[key] <= r.max, name + '.' + key + ' 越界');
    }
  }
});

test('P2-4 属性：±1e9 随机输入归一化后必落在 RANGES 内', () => {
  const wild = makeWild(20261124);
  const reach = {
    renderScale: (n) => n.renderScale,
    sdrSliderPercent: (n) => n.sdrSliderPercent,
    hdrPeakNits: (n) => n.hdrPeakNits,
    cropTopPx: (n) => n.cropTopPx,
    highlightCeiling: (n) => n.highlightCeiling,
    outputGain: (n) => n.outputGain,
    exposure: (n) => n.bt2446a.exposure,
    saturation: (n) => n.bt2446a.saturation,
    targetWhite: (n) => n.bt2446a.targetWhite,
    targetMid: (n) => n.bt2446a.targetMid,
    peakBrightness: (n) => n.powerCurve.peakBrightness,
    maxBoost: (n) => n.powerCurve.maxBoost,
    brightnessThreshold: (n) => n.powerCurve.brightnessThreshold,
    shadowThreshold: (n) => n.powerCurve.shadowThreshold,
    shadowCrush: (n) => n.powerCurve.shadowCrush,
    dualRadius: (n) => n.dualLayer.radius,
    dualDetail: (n) => n.dualLayer.detail,
    dualSplit: (n) => n.dualLayer.split,
    dualSoft: (n) => n.dualLayer.soft,
    debandThreshold: (n) => n.deband.threshold,
    sharpenStrength: (n) => n.sharpen.strength,
  };

  for (let i = 0; i < 200; i++) {
    const n = S.normalizeSettings({
      renderScale: wild(),
      sdrSliderPercent: wild(),
      hdrPeakNits: wild(),
      cropTopPx: wild(),
      highlightCeiling: wild(),
      outputGain: wild(),
      powerCurve: {
        exposure: wild(), saturation: wild(), peakBrightness: wild(),
        brightnessThreshold: wild(), maxBoost: wild(),
        shadowThreshold: wild(), shadowCrush: wild(),
      },
      bt2446a: {
        exposure: wild(), saturation: wild(), targetWhite: wild(), targetMid: wild(),
      },
      dualLayer: { radius: wild(), detail: wild(), split: wild(), soft: wild() },
      deband: { threshold: wild() },
      sharpen: { strength: wild() },
    });

    for (const [key, get] of Object.entries(reach)) {
      const r = S.RANGES[key];
      const v = get(n);
      assert.ok(Number.isFinite(v), key + ' 必须是有限值，实际 ' + v);
      assert.ok(v >= r.min && v <= r.max, key + ' 越界: ' + v);
    }
    // 最危险的一条：exposure 1e9 → Math.pow(2, 1e9) = Infinity → 整屏白
    assert.ok(Number.isFinite(Math.pow(2, n.bt2446a.exposure)));
  }
});

test('P2-4：非数值 / NaN / 字符串一律退回默认值', () => {
  const d = S.DEFAULT_SETTINGS;
  const n = S.normalizeSettings({
    renderScale: 'huge',
    sdrSliderPercent: null,
    hdrPeakNits: NaN,
    powerCurve: { exposure: Infinity, maxBoost: '9', shadowCrush: -Infinity },
    dualLayer: { radius: undefined, detail: null },
    deband: { threshold: '0.5' },
    sharpen: { strength: NaN },
  });
  assert.equal(n.renderScale, d.renderScale);
  assert.equal(n.sdrSliderPercent, d.sdrSliderPercent);
  assert.equal(n.hdrPeakNits, d.hdrPeakNits);
  assert.equal(n.powerCurve.exposure, d.powerCurve.exposure);
  assert.equal(n.powerCurve.maxBoost, d.powerCurve.maxBoost);
  assert.equal(n.powerCurve.shadowCrush, d.powerCurve.shadowCrush);
  assert.equal(n.dualLayer.radius, d.dualLayer.radius);
  assert.equal(n.dualLayer.detail, d.dualLayer.detail);
  assert.equal(n.deband.threshold, d.deband.threshold);
  assert.equal(n.sharpen.strength, d.sharpen.strength);
});

test('P2-4 行为：computeUniformData 对越界值兜底夹紧', () => {
  const R = loadRenderRuntime();
  const settings = S.deepClone(S.DEFAULT_SETTINGS);
  settings.mappingMode = 'bt2446a';
  settings.bt2446a.exposure = 1e9;
  settings.bt2446a.saturation = 1e9;
  settings.powerCurve.maxBoost = 1e9;
  settings.powerCurve.peakBrightness = 1e9;
  settings.deband.threshold = 1e9;
  settings.dualLayer.radius = 1e9;
  settings.hdrPeakNits = 1e9;
  settings.outputGain = 1e9;

  const out = new Float32Array(R.UNIFORM_FLOATS);
  R.computeUniformData(settings, 1920, 1080, 1 / 1920, 1 / 1080, 0, null, out, {
    outputIsHDR: false, hdrMode: 0,
  });

  assert.equal(out[R.U.exposureMultiplier], 4, '2^1e9 必须夹到 2^2');
  assert.ok(Number.isFinite(out[R.U.peakBrightness]));
  // Float32Array 有精度损失（0.03 → 0.0299999993），用容差比较
  const near = (actual, expected, label) =>
    assert.ok(Math.abs(actual - expected) < 1e-6, label + ' 期望 ' + expected + '，实际 ' + actual);
  near(out[R.U.maxBoost], S.RANGES.maxBoost.max, 'maxBoost');
  near(out[R.U.debandThreshold], S.RANGES.debandThreshold.max, 'debandThreshold');
  near(out[R.U.dualLayerRadius], S.RANGES.dualRadius.max, 'dualRadius');
  near(out[R.U.displayPeakNits], S.RANGES.hdrPeakNits.max, 'hdrPeakNits');
  near(out[R.U.outputGain], S.RANGES.outputGain.max, 'outputGain');
  for (let i = 0; i < out.length; i++) {
    assert.ok(Number.isFinite(out[i]), 'uniform[' + i + '] 不能是 NaN/Infinity');
  }
});

test('P2-2 行为：管线编译失败回滚标记，最多重试一次', async () => {
  const R = loadRenderRuntime();
  let calls = 0;
  const fake = Object.create(R.SharedVideoResources.prototype);
  Object.assign(fake, {
    device: {
      createRenderPipelineAsync: async () => {
        calls++;
        throw new Error('driver reset');
      },
    },
    _sdrFormat: 'rgba8unorm',
    shaderModuleExternal: {}, shaderModuleCopy: {},
    pipelineLayoutExternal: {}, pipelineLayoutCopy: {},
    pipelineSDRExt: null, pipelineHDRExt: null,
    pipelineSDRCopy: null, pipelineHDRCopy: null,
    _built: { external: false, copy: false },
    _buildPromises: { external: null, copy: null },
    _buildRetries: { external: 0, copy: 0 },
    _disposed: false,
  });

  await fake._buildPath('external');
  assert.equal(calls, 1);
  assert.equal(fake._built.external, false, '首次失败必须回滚，否则该路径本页永久不可用');
  assert.equal(fake._buildPromises.external, null, '失败结果不得被缓存');
  assert.equal(fake._buildRetries.external, 1);

  await fake._buildPath('external');
  assert.equal(calls, 2, '第二次仍应尝试');
  assert.equal(fake._built.external, true, '两次都失败后停止重试');
  assert.equal(fake._buildRetries.external, 2);

  await fake._buildPath('external');
  assert.equal(calls, 2, '不得无限重编译');
});

test('P2-3 行为：图片 shared 销毁后异步编译结果不再落地', async () => {
  const R = loadRenderRuntime();
  const fake = Object.create(R.SharedImageResources.prototype);
  Object.assign(fake, {
    device: { createRenderPipelineAsync: async () => ({ tag: 'pipeline' }) },
    shaderModule: {},
    pipelineLayout: {},
    _sdrFormat: 'rgba8unorm',
    pipelineSDR: null,
    pipelineHDR: null,
    _disposed: true,
  });
  await fake._buildPipelines();
  assert.equal(fake.pipelineSDR, null, 'destroy 之后的编译结果必须被丢弃');
});

test('P2-12 行为：恢复原视频时写回站点自己的 opacity', () => {
  const R = loadRenderRuntime();
  const video = { style: { opacity: '0' }, removeEventListener() {} };
  const fake = makeVideoRendererStub(R, {
    video,
    isRendering: true,
    videoFrameCallbackId: null,
    animationFrameId: null,
    _isFramePending: false,
    _stopCanvasWatch() {},
    _originalOpacity: '0',
    _opacitySaved: true,
  });
  fake.stopRendering();
  assert.equal(video.style.opacity, '0', '站点本来隐藏的视频不得被强制显示');

  const site = { style: { opacity: '0.5' }, removeEventListener() {} };
  const untouched = makeVideoRendererStub(R, {
    video: site,
    isRendering: true,
    videoFrameCallbackId: null,
    animationFrameId: null,
    _isFramePending: false,
    _stopCanvasWatch() {},
    _originalOpacity: null,
    _opacitySaved: false,
  });
  untouched.stopRendering();
  assert.equal(site.style.opacity, '0.5', '没改过就不能动站点的内联样式');

  // 记录必须发生在第一次改写之前
  const block = content.match(/if \(!this\._hasRenderedOnce\) \{[\s\S]*?\n {6}\}/)[0];
  assert.ok(block.indexOf('_originalOpacity = this.video.style.opacity') > -1);
  assert.ok(block.indexOf('_originalOpacity = this.video.style.opacity') <
    block.indexOf("this.video.style.opacity = '0'"));
});

test('P2-12 行为：图片销毁同样还原原值', () => {
  const R = loadRenderRuntime();
  const img = { style: { opacity: '0' }, removeEventListener() {} };
  const fake = Object.create(R.ImageRenderer.prototype);
  Object.assign(fake, {
    destroyed: false,
    image: img,
    texture: null,
    canvas: null,
    context: null,
    uniformBuffer: null,
    container: null,
    resizeObserver: null,
    _positionAcquired: false,
    _opacitySaved: true,
    _originalOpacity: '0',
    _stopCanvasWatch() {},
    onDestroyed: null,
  });
  fake.destroy();
  assert.equal(img.style.opacity, '0');
  assert.equal(fake._opacitySaved, false);
});

test('P2-1 行为：hdrMode 变化时解除 copy 纹理格式锁', () => {
  const R = loadRenderRuntime();
  const fake = makeVideoRendererStub(R, {
    hdrMode: 0,
    _copyFormatLocked: 'rgba8unorm',
    _copyBindGroup: { tag: 'bind' },
    _copyBindGroupTexture: { tag: 'texture' },
    settings: {
      capturePath: 'auto', cropTopPx: 0, hdrSourceMode: 'off',
      canvasMode: 'auto', renderScale: 1, mappingMode: 'bt2446a',
    },
  });

  fake.updateSettings({ ...fake.settings, hdrSourceMode: 'pq' });
  assert.equal(fake.hdrMode, 1);
  assert.equal(fake._copyFormatLocked, null, '接管 PQ 后必须允许 rgba16float 承接 10bit');
  assert.equal(fake._copyBindGroup, null);

  // 反向也要解锁：16float 纹理在纯 SDR 下没必要继续占双倍显存
  fake._copyFormatLocked = 'rgba16float';
  fake.updateSettings({ ...fake.settings, hdrSourceMode: 'off' });
  assert.equal(fake.hdrMode, 0);
  assert.equal(fake._copyFormatLocked, null);
});

// ---------- Stage 2.5（1.2.22）：剩余健壮性项 ----------

function makeClockContext(R, start = 1000) {
  let now = start;
  R.ctx.Date = { now: () => now };
  return {
    advance: (ms) => { now += ms; },
    now: () => now,
  };
}

test('P2-6 行为：已成功过的视频需连续失败且超过 3s 才停止', () => {
  const R = loadRenderRuntime();
  const clock = makeClockContext(R);
  const fake = makeVideoRendererStub(R, { _hasRenderedOnce: true });

  for (let i = 0; i < 90; i++) assert.equal(fake._noteRenderFailure(), true);
  assert.equal(fake.destroyed, false, '90 帧但还在 3s 时间窗内，不应误杀');

  clock.advance(3001);
  assert.equal(fake._noteRenderFailure(), false);
  assert.equal(fake.destroyed, true, '连续失败超过 3s 才停止');
});

test('P2-6 行为：首帧前失败走指数退避，不是 1.5s 永久 destroy', () => {
  const R = loadRenderRuntime();
  const clock = makeClockContext(R);
  let uniformCalls = 0;
  const fake = makeVideoRendererStub(R, {
    _hasRenderedOnce: false,
    device: { queue: {} },
    context: {},
    pipeline: {},
    canvas: { width: 1920, height: 1080 },
    _updateUniformBuffer: () => { uniformCalls++; },
  });

  for (let i = 0; i < 90; i++) assert.equal(fake._noteRenderFailure(), true);
  assert.equal(fake.destroyed, false);
  assert.equal(fake._backoffCount, 1);
  assert.equal(fake._backoffUntil, clock.now() + 500, '首档退避 500ms');
  assert.equal(fake._consecutiveFailures, 45, '半开计数，避免每帧推高指数');

  const before = uniformCalls;
  assert.equal(fake._renderFrame(), false);
  assert.equal(uniformCalls, before, '退避窗口内不提交任何绘制');

  clock.advance(501);
  fake._renderFrame();
  assert.ok(uniformCalls > before, '退避结束后恢复尝试');

  // 六档之后才真正放弃
  for (let k = 0; k < 6; k++) {
    clock.advance(9000);
    fake._consecutiveFailures = 90;
    fake._failureSince = clock.now() - 4000;
    assert.equal(fake._noteRenderFailure(), k < 5);
  }
  assert.equal(fake.destroyed, true);
});

test('P2-6 行为：换源与成功后清空失败/退避状态', () => {
  const R = loadRenderRuntime();
  makeClockContext(R);
  const fake = makeVideoRendererStub(R, {
    _consecutiveFailures: 80,
    _failureSince: 1,
    _backoffUntil: 99999,
    _backoffCount: 3,
  });
  fake.video.currentSrc = 'https://a/2.mp4';
  fake._syncSourceState();
  assert.equal(fake._consecutiveFailures, 0);
  assert.equal(fake._failureSince, 0);
  assert.equal(fake._backoffUntil, 0);
  assert.equal(fake._backoffCount, 0);

  fake._consecutiveFailures = 70;
  fake._resetFailureTracker();
  assert.equal(fake._consecutiveFailures, 0);
});

function makeQueueSaveContext() {
  const start = fnAt(popup, 'setSaveState');
  const end = popup.indexOf('  async function fetchStatus() {');
  const block = popup.slice(start, end);
  assert.ok(start > 0 && end > start);

  const hint = { textContent: '' };
  const btn = { disabled: false };
  let inFlight = 0;
  let maxInFlight = 0;
  const sent = [];
  const ctx = {
    console,
    Promise,
    setTimeout,
    clearTimeout,
    chrome: {
      runtime: {
        sendMessage: async (msg) => {
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          sent.push(msg.data.settings);
          // 第一次写故意慢，制造与第二次写并发的窗口
          if (sent.length === 1) await new Promise((r) => setTimeout(r, 20));
          inFlight--;
          return { success: true };
        },
      },
    },
    el: {
      advancedSaveBar: { classList: { remove() {}, add() {} } },
      advancedSaveHint: hint,
      advancedSave: btn,
    },
    MESSAGE_TYPES: { SET_SETTINGS: 'SET_SETTINGS' },
    settings: { v: 1 },
    advancedDirty: true,
    settingsLoadFailed: false,
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(block + '\nthis.api = { save, flushSave, markDirty };', ctx);
  return { ctx, hint, sent, maxInFlight: () => maxInFlight };
}

test('P2-8 行为：并发保存串行化，后一次写带最新值', async () => {
  const c = makeQueueSaveContext();
  const p1 = c.ctx.api.save();
  // 等队列里的 saveNow 真正发出第一次消息，再模拟用户改动
  await Promise.resolve();
  assert.equal(c.sent.length, 1);
  c.ctx.settings = { v: 2 };
  c.ctx.api.markDirty();
  const p2 = c.ctx.api.save();

  assert.equal(await p1, true);
  assert.equal(await p2, true);
  assert.equal(c.maxInFlight(), 1, '两次 storage.set 不得同时在飞');
  assert.deepEqual(c.sent, [{ v: 1 }, { v: 2 }], '后写必须带最新值');
  assert.equal(c.ctx.advancedDirty, false, '最后一次写成功后才清脏');
  assert.equal(c.hint.textContent, '已保存');
});

test('P2-8 行为：写盘期间的新改动不会被误判为已保存', async () => {
  const c = makeQueueSaveContext();
  const p = c.ctx.api.save();
  await Promise.resolve();
  assert.equal(c.sent.length, 1);
  c.ctx.settings = { v: 3 };
  c.ctx.api.markDirty();
  assert.equal(await p, true);
  assert.deepEqual(c.sent, [{ v: 1 }]);
  assert.equal(c.ctx.advancedDirty, true, '旧版本写成功不能清掉新改动');
  assert.equal(c.hint.textContent, '有未保存的改动 · 点「保存设置」生效');
});

test('P2-8 源码：SW 侧写盘与广播整体排队，读取等队列排空', () => {
  assert.ok(sw.includes('let _settingsChain = Promise.resolve()'));
  assert.ok(sw.includes('function enqueueSettingsUpdate(settings)'));
  assert.ok(/await enqueueSettingsUpdate\(settings\);/.test(sw));
  // 1.3.32：读（含迁移写回）也必须入队，不能只在读之前 await 一次队列
  assert.ok(/function getSettingsQueued\(\)/.test(sw));
  assert.ok(/return \{ settings: await getSettingsQueued\(\) \}/.test(sw));
  assert.doesNotMatch(sw, /await _settingsChain;\s*\n\s*return \{ settings: await getSettings\(\) \}/);
  assert.ok(popup.includes('  function save() {'));
  assert.ok(popup.includes('_saveChain.then(() => saveNow())'));
});

test('工具守卫：check-dual-output 远场采样覆盖 3*BR，无样本时判 FAIL', () => {
  const s = read('tools/check-dual-output.js');
  assert.match(s, /const reach = 3 \* BR \+ 4;/);
  assert.match(s, /BW \/ 2 - reach/);
  assert.match(s, /farSamples === 0 \|\| side > 0\.012/);
  assert.doesNotMatch(s, /x <= BW \/ 2 \+ 28;/);
});

test('工具守卫：probe-knobs 失败文本必须让进程非零退出', () => {
  const s = read('tools/probe-knobs.js');
  assert.match(s, /process\.exitCode = \/探测失败\|GPU 初始化失败\|pipeline 创建失败\/\.test\(value\) \? 1 : 0/);
});

test('P2-8 SW 行为：写盘按到达顺序执行', async () => {
  const text = read('src/background/service-worker.js');
  const a = text.indexOf('async function saveSettings(settings) {');
  const b = text.indexOf('chrome.runtime.onMessage.addListener');
  assert.ok(a > 0 && b > a);
  const block = text.slice(a, b);

  const writes = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const ctx = {
    console,
    Promise,
    chrome: {
      storage: {
        local: {
          set: async (obj) => {
            inFlight++;
            maxInFlight = Math.max(maxInFlight, inFlight);
            writes.push(obj.hdr_vision_global.v);
            if (writes.length === 1) await new Promise((r) => setTimeout(r, 20));
            inFlight--;
          },
        },
      },
    },
    notifyContentScripts: async () => {},
    // 1.3.16 / P4：写盘后直接用 settings 刷 badge，测试片段不含该函数定义
    updateBadgeForActiveTab: () => {},
    STORAGE_KEY: 'hdr_vision_global',
    // applyUserDiff 读 storage 现值做用户改动 diff；本测试只验证串行化，
    // 桩返回一个无 autoTune 相关改动的最小现值即可
    getSettings: async () => ({ v: 0, autoTune: null }),
    // applyUserDiff 依赖 schema 侧纯函数；本测试只验证串行化，桩掉即可
    normalizeAutoTune: (x) => x,
    AUTO_TUNE_WRITABLE: [],
    AUTO_TUNE_ACCESSORS: {},
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(block + '\nthis.api = { enqueueSettingsUpdate };', ctx);

  const p1 = ctx.api.enqueueSettingsUpdate({ v: 1 });
  const p2 = ctx.api.enqueueSettingsUpdate({ v: 2 });
  await Promise.all([p1, p2]);
  assert.equal(maxInFlight, 1, 'SW 侧也不得并发写盘');
  assert.deepEqual(writes, [1, 2]);
});

test('1.3.32 行为：升级期 GET_SETTINGS 的迁移写回不覆盖并发 SET_SETTINGS', async () => {
  const store = { hdr_vision_global: { _version: 1, enabled: true, outputGain: 0.5 } };
  let releaseGet = null;
  let firstGet = true;
  const chromeStub = {
    storage: {
      local: {
        get: async () => {
          if (firstGet) {
            firstGet = false;
            await new Promise((r) => { releaseGet = r; });
          }
          return { hdr_vision_global: store.hdr_vision_global };
        },
        set: async (obj) => Object.assign(store, obj),
      },
      onChanged: { addListener: () => {} },
    },
    tabs: {
      query: async () => [{ id: 1, url: 'https://example.com/' }],
      sendMessage: async () => {},
      onActivated: { addListener: () => {} },
      onUpdated: { addListener: () => {} },
    },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    runtime: { onMessage: { addListener: () => {} } },
  };
  const c = {
    chrome: chromeStub, console, Promise, setTimeout, clearTimeout,
    HDRSettings: S, importScripts: () => {},
  };
  c.globalThis = c;
  vm.createContext(c);
  vm.runInContext(sw, c);

  const getP = c.handleMessage({ type: 'GET_SETTINGS' });
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(releaseGet, 'GET 应已进入 storage.local.get');
  const next = S.normalizeSettings({});
  next.outputGain = 1.5;
  const setP = c.handleMessage({ type: 'SET_SETTINGS', data: { settings: next } });
  releaseGet();
  await Promise.all([getP, setP]);

  assert.equal(store.hdr_vision_global.outputGain, 1.5, '迁移写回不得覆盖并发保存');
  const after = await c.handleMessage({ type: 'GET_SETTINGS' });
  assert.equal(after.settings.outputGain, 1.5, '后续读取必须拿到用户保存的值');
});

function makeFetchStatusContext(sendImpl, queryImpl = async () => [{ id: 1 }]) {
  const start = popup.indexOf('  async function fetchStatus() {');
  const end = fnAt(popup, 'updateStatus');
  assert.ok(start > 0 && end > start);
  const block = popup.slice(start, end);

  const statuses = [];
  let cleared = 0;
  const ctx = {
    console,
    Promise,
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => { cleared++; clearTimeout(id); },
    // 缩短到 30ms，避免测试真的等 2s
    STATUS_TIMEOUT_MS: 30,
    STATUS_SENTINEL_TIMEOUT: '__status_timeout__',
    MESSAGE_TYPES: { GET_STATUS: 'GET_STATUS' },
    chrome: {
      tabs: { query: queryImpl, sendMessage: sendImpl },
    },
    updateStatus: (s) => statuses.push(s),
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(block + '\nthis.api = { fetchStatus };', ctx);
  return { ctx, statuses, cleared: () => cleared };
}

test('P2-9 行为：内容脚本不回包时 2s 内转为 no_receiver 并清定时器', async () => {
  const c = makeFetchStatusContext(() => new Promise(() => {}));
  const result = await c.ctx.api.fetchStatus();
  assert.equal(result, 'no_receiver');
  assert.deepEqual(c.statuses, ['no_receiver']);
  assert.equal(c.cleared(), 1, '超时后必须清掉定时器');
});

test('P2-9 行为：正常回包与无标签页不受超时影响', async () => {
  const ok = makeFetchStatusContext(async () => ({ status: 'active' }));
  assert.equal(await ok.ctx.api.fetchStatus(), 'active');
  assert.deepEqual(ok.statuses, ['active']);
  assert.equal(ok.cleared(), 1);

  const none = makeFetchStatusContext(async () => { throw new Error('no receiver'); }, async () => []);
  assert.equal(await none.ctx.api.fetchStatus(), 'unavailable');
  assert.deepEqual(none.statuses, ['unavailable']);
});

test('P2-9 行为：sendMessage 抛异常走 no_receiver', async () => {
  const c = makeFetchStatusContext(async () => { throw new Error('context invalidated'); });
  assert.equal(await c.ctx.api.fetchStatus(), 'no_receiver');
  assert.equal(c.cleared(), 1, '异常路径也要清定时器');
});

test('P2-13：去色带 / 锐化在 UI 与手册上标注为仅视频', () => {
  assert.ok(/data-i18n="debandVideoOnly"/.test(popupHtml));
  assert.ok(/data-i18n="sharpenVideoOnly"/.test(popupHtml));
  const zh = JSON.parse(read('_locales/zh_CN/messages.json'));
  const en = JSON.parse(read('_locales/en/messages.json'));
  for (const key of ['debandVideoOnly', 'sharpenVideoOnly']) {
    assert.match(zh[key].message, /仅视频/);
    assert.match(en[key].message, /Video only/i);
  }
  // 手册在工作区而不是扩展目录，存在时才校验（测试不依赖工作区路径）
  const manualPath = path.resolve(
    ROOT, '..', '..', 'WorkBuddy', '2026-11-19-23-14-19', 'HDR Vision 参数使用手册.html');
  if (fs.existsSync(manualPath)) {
    assert.match(fs.readFileSync(manualPath, 'utf8'), /去色带与 CAS 锐化不生效/);
  }
});

// ---------- Stage 4（1.2.23）：可维护性收口 ----------

test('P3-8 行为：导入 __proto__ 不会污染 powerCurve 原型', () => {
  const raw = JSON.parse('{"powerCurve":{"__proto__":{"polluted":true},"exposure":0.5}}');
  const n = S.normalizeSettings(raw);
  assert.equal({}.polluted, undefined, '原型不得被导入快照改写');
  // vm 里创建的对象的原型与宿主 realm 不是同一个引用，只检查「没被改成 null 原型」
  assert.notEqual(Object.getPrototypeOf(n.powerCurve), null);
  assert.equal(Object.prototype.hasOwnProperty.call(n.powerCurve, '__proto__'), false);
  assert.equal(n.powerCurve.exposure, 0.5);
});

test('P3-8 行为：normalizeSettings 幂等且不改动输入对象', () => {
  const raw = S.normalizeSettings({ _version: 15, renderScale: 0.5, powerCurve: { maxBoost: 2.5 } });
  const snapshot = JSON.stringify(raw);
  const once = S.normalizeSettings(raw);
  const twice = S.normalizeSettings(once);
  assert.equal(JSON.stringify(raw), snapshot, 'normalize 不得改写入参');
  assert.deepEqual(twice, once, '二次归一化必须是空操作');
});

test('P3-1 行为：v9 旧曲线迁移不再留下从未被读取的副本字段', () => {
  const s = S.migrateSettings({
    _version: 9,
    bt2446a: { peakBrightness: 1.25, boost: 1.2, midToneLift: 0.85, exposure: 0, saturation: 1 },
  });
  assert.equal('legacyBt2446a' in s, false);
  const n = S.normalizeSettings(s);
  assert.ok(n.bt2446a.targetWhite > 0 && n.bt2446a.targetMid > 0, '旧字段仍应参与目标反解');
});

test('P3-1 行为：无调用的 buildLut 已下线，双层 LUT 仍按 6 行生成', () => {
  const TM = loadShared().HdrToneMath;
  assert.equal(TM.buildLut, undefined);
  const lut = TM.buildDualLut({ targetWhite: 1.4, targetMid: 0.5 }, 32);
  assert.equal(lut.length, 32 * TM.DUAL_ROWS);
  assert.ok(TM.lutFingerprint({ targetWhite: 1.4, targetMid: 0.5 }).startsWith('L6|'));
});

test('P3-1 行为：PRESETS 聚合已删除但两张预设表仍可用', () => {
  assert.equal(S.PRESETS, undefined);
  assert.equal(S.BT2446A_PRESETS.highDynamic.settings.targetWhite, 1.4);
  assert.equal(S.POWER_PRESETS.standard.settings.maxBoost, 1.4);
  const n = S.normalizeSettings({ presetByMode: { bt2446a: 'twoLayer' } });
  assert.equal(n.presetByMode.bt2446a, 'highDynamic', 'v14 的旧指针兜底仍生效');
});

test('P3-2 行为：sliderToNits 单一来源与渲染端读数一致', () => {
  assert.equal(S.sliderToNits(35), 220);
  assert.equal(S.sliderToNits(0), 80);
  const R = loadRenderRuntime();
  const settings = S.deepClone(S.DEFAULT_SETTINGS);
  settings.sdrSliderPercent = 35;
  const out = new Float32Array(R.UNIFORM_FLOATS);
  R.computeUniformData(settings, 1920, 1080, 1 / 1920, 1 / 1080, 0, null, out, {
    outputIsHDR: false, hdrMode: 0,
  });
  assert.equal(out[R.U.refWhiteNits], S.sliderToNits(35));
});

test('P3-2 行为：视频与图片尺寸共用缩放，7680 上限仍生效', () => {
  const R = loadRenderRuntime();
  const video = makeVideoRendererStub(R, {
    video: { videoWidth: 16000, videoHeight: 9000, readyState: 4 },
    settings: { renderScale: 1 },
  });
  const size = video._getTargetSize();
  assert.equal(size.width / size.height, 16000 / 9000, '等比缩放');
  assert.ok(Math.max(size.width, size.height) <= 7680, '单边不得超过 7680');

  video.settings = { renderScale: 0.5 };
  const half = video._getTargetSize();
  assert.ok(Math.abs(half.width - size.width * 0.5) <= 1);

  const img = Object.create(R.ImageRenderer.prototype);
  Object.assign(img, {
    image: { naturalWidth: 4000, naturalHeight: 3000 },
    settings: { renderScale: 0.5 },
  });
  const imgSize = img._getTextureSize();
  assert.equal(imgSize.width, 2000);
  assert.equal(imgSize.height, 1500);
});

test('P3-2 行为：导入 zone 快照仍走旧双层分支，local 走真双层', () => {
  const R = loadRenderRuntime();
  const out = new Float32Array(R.UNIFORM_FLOATS);
  const settings = S.deepClone(S.DEFAULT_SETTINGS);
  settings.dualLayer.mode = 'zone';
  R.computeUniformData(settings, 1920, 1080, 1 / 1920, 1 / 1080, 0, null, out, {
    outputIsHDR: false, hdrMode: 0,
  });
  assert.equal(out[R.U.dualLayerMode], 0, 'zone 分支保留，避免老快照静默换算法');
  settings.dualLayer.mode = 'local';
  R.computeUniformData(settings, 1920, 1080, 1 / 1920, 1 / 1080, 0, null, out, {
    outputIsHDR: false, hdrMode: 0,
  });
  assert.equal(out[R.U.dualLayerMode], 1);
});

test('P3-2 行为：所有预设经 computeUniformData 后 uniform 全为有限值', () => {
  const R = loadRenderRuntime();
  const out = new Float32Array(R.UNIFORM_FLOATS);
  const groups = [];
  for (const [mode, table] of [['bt2446a', S.BT2446A_PRESETS], ['power', S.POWER_PRESETS]]) {
    for (const preset of Object.values(table)) {
      const settings = S.deepClone(S.DEFAULT_SETTINGS);
      settings.mappingMode = mode;
      const target = mode === 'bt2446a' ? settings.bt2446a : settings.powerCurve;
      Object.assign(target, preset.settings);
      groups.push(mode + '/' + JSON.stringify(preset.settings));
      R.computeUniformData(settings, 1920, 1080, 1 / 1920, 1 / 1080, 0, null, out, {
        outputIsHDR: false, hdrMode: 0,
      });
      for (let i = 0; i < out.length; i++) {
        assert.ok(Number.isFinite(out[i]), groups[groups.length - 1] + ' uniform[' + i + '] 非有限');
      }
    }
  }
  assert.ok(groups.length >= 7);
});

test('P3-4：HTML 静态 value 与 schema 默认值一致', () => {
  const d = S.DEFAULT_SETTINGS;
  const expected = {
    'sdr-slider': d.sdrSliderPercent,
    'hdr-peak': d.hdrPeakNits,
    'crop-top': d.cropTopPx,
    'highlight-ceiling': d.highlightCeiling,
    'output-gain': d.outputGain,
    'exposure': d.powerCurve.exposure,
    'saturation': d.powerCurve.saturation,
    'peak-brightness': d.powerCurve.peakBrightness,
    'target-white': d.bt2446a.targetWhite,
    'target-mid': d.bt2446a.targetMid,
    'brightness-threshold': d.powerCurve.brightnessThreshold * 100,
    'max-boost': d.powerCurve.maxBoost,
    'shadow-threshold': d.powerCurve.shadowThreshold * 100,
    'shadow-crush': d.powerCurve.shadowCrush,
    'dual-radius': d.dualLayer.radius,
    'dual-detail': d.dualLayer.detail,
    'deband-strength': d.deband.threshold,
    'sharpen-strength': d.sharpen.strength,
    'render-scale': d.renderScale,
  };
  for (const [id, value] of Object.entries(expected)) {
    const m = popupHtml.match(new RegExp('id="' + id + '"[^>]*value="([^"]+)"'));
    assert.ok(m, id + ' 缺少静态 value');
    const tolerance = Math.max(1e-4, Math.abs(value) * 1e-6);
    assert.ok(Math.abs(Number(m[1]) - value) <= tolerance,
      id + ' 静态值 ' + m[1] + ' 与 schema 默认 ' + value + ' 不一致');
  }
});

test('P3-5 行为：tf 插值本地化文案，缺键时退回中文', () => {
  const start = fnAt(popup, 'tf');
  const end = popup.indexOf('\n  }', start) + 4;
  assert.ok(start > 0 && end > start);
  const ctx = {
    chrome: { i18n: { getMessage: (key) => ({ profileApplied: 'Applied "{name}"' })[key] || '' } },
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(popup.slice(start, end) + '\nthis.fn = tf;', ctx);
  assert.equal(ctx.fn('profileApplied', '已应用「{name}」', { name: 'A' }), 'Applied "A"');
  assert.equal(ctx.fn('missingKey', '已应用「{name}」', { name: 'B' }), '已应用「B」');
});

test('P3-9 行为：依赖断言在齐全时通过，缺文件时点名', () => {
  const start = content.indexOf('function assertContentDependencies() {');
  const end = content.indexOf('const CONTENT_DEPS_MISSING', start);
  assert.ok(start > 0 && end > start);
  const block = content.slice(start, end);
  const names = [...block.matchAll(/^\s{4}(\w+): typeof/gm)].map((m) => m[1]);
  assert.ok(names.length >= 15, '断言应覆盖所有关键全局');

  const ctx = { console: { error() {} } };
  for (const name of names) ctx[name] = {};
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(block + '\nthis.fn = assertContentDependencies;', ctx);
  assert.equal(ctx.fn().length, 0);

  delete ctx.VideoRenderer;
  const missing = ctx.fn();
  assert.equal(missing.length, 1);
  assert.equal(missing[0], 'VideoRenderer', '缺哪个就报哪个');
});

test('P4-2 行为：合法取值为 undefined 的符号不得被判为依赖缺失（Windows 真机）', () => {
  const start = content.indexOf('function assertContentDependencies() {');
  const end = content.indexOf('const CONTENT_DEPS_MISSING', start);
  assert.ok(start > 0 && end > start, '依赖断言函数应存在');
  const block = content.slice(start, end);
  const names = [...block.matchAll(/^\s{4}(\w+): typeof/gm)].map((m) => m[1]);

  // 真机回归：1.2.42 把 ADAPTER_OPTIONS 放进表里，Windows 上该常量合法为
  // undefined，typeof 无法区分「声明为 undefined」与「未声明」，于是每台
  // Windows 机器都报「依赖缺失 · ADAPTER_OPTIONS」。这里直接复现该取值。
  assert.ok(!names.includes('ADAPTER_OPTIONS'),
    'ADAPTER_OPTIONS 在 Windows 上合法为 undefined，不能用 typeof 做存在性探针');
  const utilsSrc = read('src/content/utils.js');
  assert.match(utilsSrc, /const ADAPTER_OPTIONS = \(\(\) => \{/);
  assert.match(utilsSrc, /return undefined;/, 'utils.js 必须保留 Windows 分支返回 undefined');

  const ctx = { console: { error() {} } };
  for (const name of names) ctx[name] = {};
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext('const ADAPTER_OPTIONS = undefined;', ctx);
  vm.runInContext(block + '\nthis.fn = assertContentDependencies;', ctx);
  assert.equal(ctx.fn().length, 0, 'Windows 取值下不应报任何依赖缺失');

  // 探针本身不能失效：真正缺文件时仍要能点名
  delete ctx.VideoRenderer;
  assert.deepEqual([...ctx.fn()], ['VideoRenderer']);
});

test('P3-6：package.json 的 lint/test/check 入口，check 经 check:node 覆盖前两者', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.scripts.lint, 'eslint src tools');
  assert.match(pkg.scripts.test, /node --test/);
  // check 链必须真的跑到 lint 与 test，允许直连或经 check:node 转一次。
  // 但 check:node 必须自己含这两条，否则「间接」只是个空壳。
  assert.match(pkg.scripts['check:node'], /npm run lint/);
  assert.match(pkg.scripts['check:node'], /npm test|npm run test/);
  assert.match(pkg.scripts.check, /npm run check:node/);
  // 纯 Node 子集不得混入需要 Chrome 的环节，否则 CI 会假红灯。
  // 注意 `verify-baseline.js` 是纯 Node 的，不属于这条排除范围。
  assert.doesNotMatch(pkg.scripts['check:node'], /check-wgsl|probe-knobs|tools\/baseline\.js/);
  assert.ok(pkg.devDependencies.eslint);
  const config = read('eslint.config.mjs');
  assert.match(config, /no-undef/);
  assert.match(config, /no-unused-vars/);
});

test('P3-8：版本号在 manifest / package / CHANGELOG 三处一致', () => {
  const man = JSON.parse(read('manifest.json'));
  const pkg = JSON.parse(read('package.json'));
  assert.equal(man.version, pkg.version,
    'manifest.json 与 package.json 的版本必须一致：发版时手改两处，漏一处不会被别的测试发现');
  const log = read('CHANGELOG.md');
  const quoted = man.version.replace(/\./g, '\\.');
  assert.match(log, new RegExp('^## \\[' + quoted + '\\]', 'm'),
    'CHANGELOG 必须有当前版本的条目（发版时把 [未发布] 段转正）');
  assert.doesNotMatch(log, /^## \[未发布\]/m,
    '已发版就不该再有 [未发布] 段：它意味着版本号和内容对不上');
});

test('P3-13：行为测试占比达到出口标准 50%（统计整个测试套件）', () => {
  // 原先只数 settings.test.js，pack.test.js 与 verify.test.js 里的用例完全在
  // 监管之外 —— 而「出口标准」说的是整个套件，范围必须与 `npm test` 一致。
  const dir = path.join(ROOT, 'tools/test');
  let total = 0;
  let behavioral = 0;
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.test.js')).sort()) {
    const s = fs.readFileSync(path.join(dir, f), 'utf8');
    total += [...s.matchAll(/^test\('/gm)].length;
    behavioral += [...s.matchAll(/^test\('[^']*行为/gm)].length;
  }
  // 两道都是下限，不存在「改个名字就过」的通道：
  // - 绝对数：把标题里的「行为」二字删掉会立刻掉下去
  // - 比例：加一堆静态断言测试会把它稀释掉
  // 余量约 10 条：新增非行为测试时增量很小，红了应补真行为测试，不要改标题。
  assert.ok(behavioral >= 120, '行为测试绝对数 ' + behavioral + ' < 120');
  const ratio = behavioral / total;
  assert.ok(ratio >= 0.5,
    '行为测试 ' + behavioral + '/' + total + ' = ' + (100 * ratio).toFixed(1) + '%');
});

test('P3-7 行为：v7 旧配置的取帧方式经完整迁移链抬到 auto 且幂等', () => {
  const s = S.migrateSettings({ _version: 7, capturePath: 'snapshot', cropTopPx: 3 });
  assert.equal(s.capturePath, 'auto');
  assert.equal(s.cropTopPx, 3);
  const s2 = S.migrateSettings(s);
  assert.equal(s2.capturePath, 'auto');
  assert.equal(s._version, 23);
});

test('P3-7 行为：非法枚举值退回默认，合法枚举值保留', () => {
  const bad = S.normalizeSettings({ hdrSourceMode: 'bogus', canvasMode: 'hdr', capturePath: 'foo' });
  assert.equal(bad.hdrSourceMode, S.DEFAULT_SETTINGS.hdrSourceMode);
  assert.equal(bad.canvasMode, S.DEFAULT_SETTINGS.canvasMode);
  assert.equal(bad.capturePath, S.DEFAULT_SETTINGS.capturePath);
  const ok = S.normalizeSettings({ hdrSourceMode: 'pq', canvasMode: 'sdr', capturePath: 'copy' });
  assert.equal(ok.hdrSourceMode, 'pq');
  assert.equal(ok.canvasMode, 'sdr');
  assert.equal(ok.capturePath, 'copy');
});

test('P3-7 行为：去色带与锐化互斥，导入同时开启时关掉锐化', () => {
  const n = S.normalizeSettings({ deband: { enabled: true }, sharpen: { enabled: true, strength: 0.8 } });
  assert.equal(n.deband.enabled, true);
  assert.equal(n.sharpen.enabled, false);
  const n2 = S.normalizeSettings({ deband: { enabled: false }, sharpen: { enabled: true } });
  assert.equal(n2.sharpen.enabled, true);
});

test('P3-7 行为：整体强度在 uniform 里保持严格线性', () => {
  const R = loadRenderRuntime();
  const out = new Float32Array(R.UNIFORM_FLOATS);
  const read = (gain) => {
    const settings = S.deepClone(S.DEFAULT_SETTINGS);
    settings.outputGain = gain;
    R.computeUniformData(settings, 1920, 1080, 1 / 1920, 1 / 1080, 0, null, out, {
      outputIsHDR: false, hdrMode: 0,
    });
    return out[R.U.outputGain];
  };
  const g08 = read(0.8);
  const g16 = read(1.6);
  assert.ok(Math.abs(g16 / g08 - 2) < 1e-5, '1.6 应为 0.8 的两倍');
});

test('P3-7 行为：高光上限按显示器物理余量夹紧', () => {
  const R = loadRenderRuntime();
  const out = new Float32Array(R.UNIFORM_FLOATS);
  const settings = S.deepClone(S.DEFAULT_SETTINGS);
  settings.highlightCeiling = 2.0;
  settings.hdrPeakNits = 400;
  settings.sdrSliderPercent = 35;      // 220 nits → 余量 1.82×
  R.computeUniformData(settings, 1920, 1080, 1 / 1920, 1 / 1080, 0, null, out, {
    outputIsHDR: true, hdrMode: 0,
  });
  const expected = 400 / 220;
  assert.ok(Math.abs(out[R.U.highlightCeiling] - expected) < 1e-5);
});

test('行为：高光上限不再有 2.0× 天花板，只由物理余量夹紧', () => {
  const R = loadRenderRuntime();
  const out = new Float32Array(R.UNIFORM_FLOATS);
  const settings = S.deepClone(S.DEFAULT_SETTINGS);
  const push = () => R.computeUniformData(
    settings, 1920, 1080, 1 / 1920, 1 / 1080, 0, null, out,
    { outputIsHDR: true, hdrMode: 0 });

  settings.hdrPeakNits = 1000;
  settings.sdrSliderPercent = 35;            // 220 nits → 余量 4.545×
  const headroom = 1000 / 220;

  // 1) 旧实现在这里会给 2.0；放开后 4.0 原样生效
  settings.highlightCeiling = 4.0;
  push();
  assert.ok(Math.abs(out[R.U.highlightCeiling] - 4.0) < 1e-5,
    '4.0× 应原样生效，不再被 2.0 截断');

  // 2) 设定值超过余量时仍由余量兜底，不会冲出面板能力
  settings.highlightCeiling = 25;
  push();
  assert.ok(Math.abs(out[R.U.highlightCeiling] - headroom) < 1e-5,
    '上限不得超过真实余量 ' + headroom.toFixed(3));

  // 3) 余量不足 1× 时退到 1.0（软肩 cap≤1.001 早退，不压也不放）
  settings.hdrPeakNits = 400;
  settings.sdrSliderPercent = 100;           // 480 nits → 余量 0.833×
  settings.highlightCeiling = 2.0;
  push();
  assert.equal(out[R.U.highlightCeiling], 1.0, '负余量必须退到 1.0');
});

test('边界：RANGES 放开到物理上界 25，normalize 不再腰斩且仍夹紧', () => {
  assert.equal(S.RANGES.highlightCeiling.max, 25,
    '上限应等于 hdrPeakNits.max(2000) ÷ 参考白下限(80)');
  assert.equal(S.normalizeSettings({ highlightCeiling: 10 }).highlightCeiling, 10,
    '10× 是合法值，旧 RANGES 会夹成 2.0');
  assert.equal(S.normalizeSettings({ highlightCeiling: 99 }).highlightCeiling, 25,
    '超物理上界仍要夹紧');
});

test('体验：高光上限滑块行程按物理余量收窄，推荐值不再贴最左端', () => {
  const fn = loadPopupFn(popup, 'ceilingSliderMax');
  assert.ok(fn, 'ceilingSliderMax 应存在且可独立执行');

  // 1000 nits ÷ 220 nits = 4.545 → 行程 1.00~4.55
  assert.equal(fn(1000 / 220, 25), 4.55);
  const pos = (1.2 - 1) / (4.55 - 1);
  assert.ok(pos > 0.05, '1.20 应至少占 5% 行程，实际 ' + (pos * 100).toFixed(1) + '%');

  // 余量不足 2× 时保底 2.0，滑块不至于短到无法操作
  assert.equal(fn(1.82, 25), 2);
  // 病态余量（参考白被拉到极低）不越 storage 上界
  assert.equal(fn(200, 25), 25);
  // 非法输入退回上界，绝不让 max 变成 NaN —— 那会让整个滑块失效
  assert.equal(fn(NaN, 25), 25);
  assert.equal(fn(0, 25), 25);
  assert.equal(fn(undefined, 25), 25);

  const ceilSrc = popup.match(/ {2}function updateCeilingReadout\(\) \{([\s\S]*?)\n {2}\}/);
  assert.ok(ceilSrc && /syncCeilingSliderRange\(headroom\)/.test(ceilSrc[1]),
    'updateCeilingReadout 必须同步滑块行程，否则范围永远停在初始 25');
});

test('P3-7 行为：HDR 源模式写入 uniform 的 mode 字段', () => {
  const R = loadRenderRuntime();
  const out = new Float32Array(R.UNIFORM_FLOATS);
  for (const [mode, expected] of [['off', 0], ['pq', 1], ['hlg', 2]]) {
    const settings = S.deepClone(S.DEFAULT_SETTINGS);
    settings.hdrSourceMode = mode;
    R.computeUniformData(settings, 1920, 1080, 1 / 1920, 1 / 1080, 0, null, out, {
      outputIsHDR: false, hdrMode: expected,
    });
    assert.equal(out[R.U.inputTransfer], expected);
  }
});

test('P3-7 行为：DRM 识别覆盖 mediaKeys 与 webkitKeys', () => {
  const R = loadRenderRuntime();
  assert.equal(R.isDRMProtected({ mediaKeys: {} }), true);
  assert.equal(R.isDRMProtected({ webkitKeys: {} }), true);
  assert.equal(R.isDRMProtected({}), false);
  assert.equal(R.isDRMProtected(null), false);
});

test('P3-7 行为：renderScale 超界时按 RANGES 夹紧到 1.0', () => {
  const R = loadRenderRuntime();
  const video = makeVideoRendererStub(R, {
    video: { videoWidth: 1920, videoHeight: 1080, readyState: 4 },
    settings: { renderScale: 9 },
  });
  assert.deepEqual(
    [video._getTargetSize().width, video._getTargetSize().height], [1920, 1080]);
  video.settings = { renderScale: 0.01 };
  assert.equal(video._getTargetSize().width, Math.round(1920 * 0.25));
});

test('P3-7 行为：v14 twoLayer 预设下线但用户曲线值原样保留', () => {
  const s = S.migrateSettings({
    // v14 的迁移条件是从 <14 的版本升级，所以这里必须从 13 起
    _version: 13,
    presetByMode: { power: 'standard', bt2446a: 'twoLayer' },
    bt2446a: { targetWhite: 1.45, targetMid: 0.48, saturation: 1.12, exposure: 0 },
  });
  assert.equal(s.presetByMode.bt2446a, 'highDynamic');
  assert.equal(s.bt2446a.targetWhite, 1.45);
  assert.equal(s.bt2446a.targetMid, 0.48);
  assert.equal(s.bt2446a.saturation, 1.12);
});

test('P3-7 行为：deepClone 深拷贝不与源对象共享嵌套引用', () => {
  const src = { bt2446a: { targetWhite: 1.4 }, list: [1, 2] };
  const copy = S.deepClone(src);
  copy.bt2446a.targetWhite = 1.1;
  copy.list.push(3);
  assert.equal(src.bt2446a.targetWhite, 1.4);
  assert.equal(src.list.length, 2);
});

test('P3-7 行为：导入超大半径夹到滑块上限 32', () => {
  const n = S.normalizeSettings({ dualLayer: { radius: 40, detail: 5 } });
  assert.equal(n.dualLayer.radius, 32);
  assert.equal(n.dualLayer.detail, 2);
  const R = loadRenderRuntime();
  const out = new Float32Array(R.UNIFORM_FLOATS);
  R.computeUniformData(n, 1920, 1080, 1 / 1920, 1 / 1080, 0, null, out, {
    outputIsHDR: false, hdrMode: 0,
  });
  assert.equal(out[R.U.dualLayerRadius], 32);
});

test('P3-7 行为：deband / sharpen 互斥在 uniform 层同样成立', () => {
  const R = loadRenderRuntime();
  const n = S.normalizeSettings({ deband: { enabled: true, threshold: 0.02 }, sharpen: { enabled: true } });
  const out = new Float32Array(R.UNIFORM_FLOATS);
  R.computeUniformData(n, 1920, 1080, 1 / 1920, 1 / 1080, 0, null, out, {
    outputIsHDR: false, hdrMode: 0,
  });
  assert.equal(out[R.U.debandEnabled], 1);
  assert.equal(out[R.U.sharpenEnabled], 0);
});

test('P0-2：deband/双边 base 复用仅在半径 12 且两条链都开启时启用', () => {
  assert.match(content, /const FUSED_BASE_ENABLED = true;/);
  assert.match(content, /ring12 = r12\.samples;/);
  assert.match(content, /hasRing12 > 0\.5 && abs\(uniforms\.dualLayerRadius - 12\.0\) < 0\.01/);
  assert.match(content, /baseFromRing12\(ring12Samples, rawColor\)/);
  // 早退分支不带 r12 样本，必须保留原来的 9-tap 回退
  const shader = read('src/content/shaders.js');
  const fuseAt = shader.indexOf('if (canFuse) {');
  assert.match(shader.slice(fuseAt, fuseAt + 500), /\} else \{[\s\S]*?computeLocalBase\(uv,/);
});

test('回归：HDR 开关等即时路径在未标脏时也必须真正写盘', async () => {
  const c = makeQueueSaveContext();
  // 开关 handler 只改 settings 并直接 save()，不经过 markDirty()
  c.ctx.advancedDirty = false;
  c.ctx.settings = { enabled: false };
  assert.equal(await c.ctx.api.save(), true);
  assert.equal(c.sent.length, 1, '未脏也不能跳过写盘，否则开关永远不生效');
  assert.deepEqual(c.sent[0], { enabled: false });
});

// ---------- 1.2.26：系统 SDR 亮度同步 ----------

test('SDR 同步行为：默认值只派生参考白与高光上限，其他设置原样保留', () => {
  const s = S.normalizeSettings({});
  const r = S.computeCalibration(s, 50);
  assert.equal(r.ok, true);
  assert.equal(r.changed, true);
  assert.equal(r.nits, 280);
  assert.equal(r.next.sdrSliderPercent, 50);
  assert.equal(r.next.highlightCeiling, 1.2);
  assert.equal(r.derived.sdrSliderPercent, 50);
  assert.equal(r.derived.highlightCeiling, 1.2);
  for (const key of ['targetWhite', 'targetMid', 'outputGain', 'hdrPeakNits',
                     'exposure', 'saturation', 'deband', 'dualLayer', 'presetByMode']) {
    assert.equal(JSON.stringify(r.next[key]), JSON.stringify(s[key]), key + ' 不应被同步覆盖');
  }
  assert.equal(r.next.calibration.sdrPercent, 50);
  assert.equal(r.next.calibration.nits, 280);
  assert.ok(r.next.calibration.appliedAt > 0);
  assert.equal(r.next.calibration.previous.sdrSliderPercent, 35);
});

test('SDR 同步行为：物理余量不足时高光上限降到 1.0 并给出警告', () => {
  const s = S.normalizeSettings({ hdrPeakNits: 400 });
  const r = S.computeCalibration(s, 95);   // 460 nits > 400 nits 峰值
  assert.equal(r.headroom < 1, true);
  assert.equal(r.next.highlightCeiling, 1.0);
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /低于系统参考白/);
});

test('SDR 同步行为：用户改过的高光上限不被覆盖，只记录 skipped', () => {
  const first = S.computeCalibration(S.normalizeSettings({}), 50);
  const custom = S.normalizeSettings(first.next);
  custom.highlightCeiling = 1.05;   // 用户手动改
  const second = S.computeCalibration(custom, 60);
  assert.equal(second.next.highlightCeiling, 1.05, '用户值必须保留');
  assert.equal(second.skipped.length, 1);
  assert.equal(second.skipped[0], 'highlightCeiling');
  assert.equal(second.next.calibration.previous.sdrSliderPercent, 50);
  assert.equal('highlightCeiling' in second.next.calibration.previous, false);
});

test('SDR 同步行为：用户把值改回校准写入值后重新获得所有权', () => {
  const first = S.computeCalibration(S.normalizeSettings({}), 50);   // ceiling 1.2
  const custom = S.normalizeSettings(first.next);
  custom.highlightCeiling = 1.05;
  const skipped = S.computeCalibration(custom, 55);
  assert.equal(skipped.skipped.length, 1);
  assert.equal(skipped.skipped[0], 'highlightCeiling');
  const restored = S.normalizeSettings(skipped.next);
  restored.highlightCeiling = 1.2;   // 改回我们上次写入的值
  const again = S.computeCalibration(restored, 60);
  assert.equal(again.skipped.length, 0);
  assert.equal(again.next.highlightCeiling, 1.2);
});

test('SDR 同步行为：相同百分比重复同步是 no-op 且不写盘', () => {
  const first = S.computeCalibration(S.normalizeSettings({}), 42);
  assert.equal(first.changed, true);
  const again = S.computeCalibration(first.next, 42);
  assert.equal(again.ok, true);
  assert.equal(again.changed, false);
  assert.equal(again.next, first.next, 'no-op 应返回原对象引用');
  assert.match(again.reason, /无需调整/);
});

test('SDR 同步行为边界：非法输入一律拒绝且不产生 next', () => {
  const s = S.normalizeSettings({});
  for (const bad of [NaN, Infinity, -1, 101, '50', '', null, undefined, {}]) {
    const r = S.computeCalibration(s, bad);
    assert.equal(r.ok, false, String(bad) + ' 应被拒绝');
    assert.equal(r.next, null);
  }
  const edge0 = S.computeCalibration(s, 0);
  const edge100 = S.computeCalibration(s, 100);
  assert.equal(edge0.ok, true);
  assert.equal(edge0.nits, 80);
  assert.equal(edge100.ok, true);
  assert.equal(edge100.nits, 480);
  const frac = S.computeCalibration(s, 35.7);
  assert.equal(frac.next.sdrSliderPercent, 36, '百分比取整数');
});

test('SDR 同步行为兼容性：旧配置无 calibration 时按默认值处理，导出快照被校验', () => {
  const legacy = S.migrateSettings({ _version: 15, sdrSliderPercent: 35 });
  const normalized = S.normalizeSettings(legacy);
  assert.ok(normalized.calibration);
  const r = S.computeCalibration(normalized, 40);
  assert.equal(r.ok, true);

  const poisoned = S.normalizeSettings({
    calibration: {
      version: 1, sdrPercent: 999, nits: -1, appliedAt: 'x', source: 'evil',
      derived: { sdrSliderPercent: 999, outputGain: 99, __proto__: { polluted: true } },
      previous: { targetWhite: 99 },
    },
  });
  assert.equal(poisoned.calibration.sdrPercent, null);
  assert.equal(poisoned.calibration.nits, null);
  assert.equal(poisoned.calibration.appliedAt, 0);
  assert.equal(poisoned.calibration.source, 'manual');
  assert.equal(poisoned.calibration.derived.outputGain, undefined);
  assert.equal(poisoned.calibration.previous.targetWhite, undefined);
  assert.equal({}.polluted, undefined);

  const wrongVersion = S.normalizeSettings({ calibration: { version: 99, sdrPercent: 40 } });
  assert.equal(wrongVersion.calibration.sdrPercent, null);
});

test('保存前校准：同值不派生，改动时派生高光上限；写盘统一走 flushSave', async () => {
  const start = popup.indexOf('  // ★ 原「按此值同步系统亮度」按钮的实质工作合并到这里');
  const end = fnAt(popup, 'save');
  assert.ok(start > 0 && end > start);
  const block = popup.slice(start, end);

  let sent = 0;
  let failNext = false;
  const status = { textContent: '' };
  const ctx = {
    console,
    HDRSettings: S,
    settings: S.normalizeSettings({}),
    advancedDirty: true,
    el: { calibrationStatus: status },
    t: (key, fallback) => fallback,
    sdrSliderRelevant: () => true,
    clampByRange: (key, v, fallback) => v,
    render() { ctx.rendered = (ctx.rendered || 0) + 1; },
    save: async () => {
      sent++;
      if (failNext) { failNext = false; return false; }
      ctx.advancedDirty = false;
      return true;
    },
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(block + '\nthis.apply = applySdrCalibration; this.flush = flushSave;', ctx);

  // 首次保存：建立校准记录，但校准函数本身不写盘
  let cal = ctx.apply();
  assert.equal(cal.changed, true);
  assert.equal(sent, 0, '校准函数不得自己写盘');
  cal = ctx.apply();
  assert.equal(cal.changed, false, '同值重复调用不派生');

  // 统一保存入口：写一次盘
  await ctx.flush();
  assert.equal(sent, 1);
  assert.equal(ctx.settings.calibration.sdrPercent, 35);

  // 改值后保存：ceiling 按余量派生，状态显示同步结果
  ctx.advancedDirty = true;
  ctx.settings.sdrSliderPercent = 50;
  await ctx.flush();
  assert.equal(sent, 2);
  assert.equal(ctx.settings.calibration.sdrPercent, 50);
  assert.equal(ctx.settings.calibration.nits, 280);
  assert.match(status.textContent, /已按 50%/);

  // 保存后不再脏：重复 flush 不写盘
  await ctx.flush();
  assert.equal(sent, 2);

  // 保存失败：滑块改动保留，但本次校准派生必须回滚
  ctx.advancedDirty = true;
  ctx.settings.sdrSliderPercent = 70;
  failNext = true;
  await ctx.flush();
  assert.equal(sent, 3);
  assert.equal(ctx.settings.sdrSliderPercent, 70);
  assert.equal(ctx.settings.calibration.sdrPercent, 50, '校准记录也应回滚');
  assert.match(status.textContent, /已恢复/);
});

// ---------- 1.2.26：canvas watch 区分「元素被替换」与「画布被删」 ----------

function makeCanvasWatchHarness(R, img = false) {
  const warnings = [];
  const infos = [];
  const ctx = R.ctx;
  const realConsole = ctx.console;
  ctx.console = {
    warn: (...a) => warnings.push(a.join(' ')),
    info: (...a) => infos.push(a.join(' ')),
    error: realConsole.error,
    log: realConsole.log,
  };
  const style = { opacity: '0' };
  const el = {
    isConnected: true,
    style,
    insertAdjacentElement(pos, node) { node.isConnected = true; },
    removeEventListener() {},
  };
  const canvas = { isConnected: true, remove() { this.isConnected = false; } };
  const Proto = img ? R.ImageRenderer.prototype : R.VideoRenderer.prototype;
  const fake = Object.create(Proto);
  Object.assign(fake, {
    destroyed: false,
    failed: false,
    isRendering: true,
    video: img ? null : el,
    image: img ? el : null,
    canvas,
    _canvasWatchTimer: null,
    _canvasMissingCount: 0,
    _canvasWasMissing: false,
    _opacitySaved: true,
    _originalOpacity: '0.5',
    _updateCanvasSize() {},
    _draw() {},
    stopRendering() { this.isRendering = false; if (this._opacitySaved) el.style.opacity = this._originalOpacity; },
    destroy() { this.destroyed = true; },
    _fail() { this.failed = true; el.style.opacity = this._originalOpacity; },
  });
  let tick = null;
  ctx.setInterval = (fn) => { tick = fn; return 1; };
  ctx.clearInterval = () => {};
  fake._startCanvasWatch();
  return { fake, el, canvas, warnings, infos, tick: () => tick && tick() };
}

test('canvas watch 行为：元素被站点替换时直接销毁，不误报画布被移除', () => {
  const R = loadRenderRuntime();
  const h = makeCanvasWatchHarness(R);
  h.el.isConnected = false;
  h.canvas.isConnected = false;
  h.tick();
  assert.equal(h.fake.destroyed, true, '站点换掉 video 后应销毁，让 manager 重扫');
  assert.equal(h.fake.isRendering, false);
  assert.equal(h.warnings.length, 0, '不应误报「画布被反复移除」');
  assert.match(h.infos.join(' '), /视频元素已被站点替换/);
  assert.equal(h.el.style.opacity, '0.5', '原视频 opacity 必须恢复');
});

test('canvas watch 行为：画布单独被删时立即恢复原视频可见，插回后重新隐藏', () => {
  const R = loadRenderRuntime();
  const h = makeCanvasWatchHarness(R);
  h.canvas.isConnected = false;
  h.tick();
  assert.equal(h.canvas.isConnected, true, '应尝试插回');
  assert.equal(h.el.style.opacity, '0', '插回成功后重新隐藏原视频');
  assert.equal(h.fake._canvasMissingCount, 0);
  assert.equal(h.fake.destroyed, false);
});

test('canvas watch 行为：插回失败时维持原视频可见，连续 3 次才恢复并告警', () => {
  const R = loadRenderRuntime();
  const h = makeCanvasWatchHarness(R);
  h.el.insertAdjacentElement = () => {};   // 站点拒绝插入
  h.canvas.isConnected = false;
  h.tick();
  assert.equal(h.el.style.opacity, '0.5', '空窗期不能黑屏');
  assert.equal(h.fake.destroyed, false);
  h.tick();
  assert.equal(h.el.style.opacity, '0.5');
  assert.equal(h.warnings.length, 0);
  h.tick();
  assert.equal(h.fake.isRendering, false);
  assert.equal(h.warnings.length, 1);
  assert.match(h.warnings[0], /反复移除/);
});

test('canvas watch 行为：图片端同样区分元素替换与画布被删', () => {
  const R = loadRenderRuntime();
  const h = makeCanvasWatchHarness(R, true);
  h.el.isConnected = false;
  h.tick();
  assert.equal(h.fake.failed, true);
  assert.equal(h.warnings.length, 0);
  assert.match(h.infos.join(' '), /图片元素已被站点替换/);

  const h2 = makeCanvasWatchHarness(R, true);
  h2.canvas.isConnected = false;
  h2.tick();
  assert.equal(h2.canvas.isConnected, true);
  assert.equal(h2.el.style.opacity, '0');
  assert.equal(h2.fake.failed, false);
});

test('系统 SDR 滑块：不相关配置下禁用，提示不再提同步按钮', () => {
  const start = popup.indexOf('  // ★ 这个滑块在哪些配置下真的参与渲染');
  const end = popup.indexOf('  // ★ 高光上限的「花费 / 额度」读数');
  assert.ok(start > 0 && end > start);
  const block = popup.slice(start, end);

  let active = false;
  const slider = { value: 35, disabled: false };
  const item = { classList: { toggle() {} } };
  const hint = { textContent: '' };
  // 这块代码现在走真实的 resolveHdrSource（1.3.32 收敛判据），沙箱里要把它带进来，
  // 否则 ReferenceError 会伪装成「滑块逻辑坏了」。
  const resolveHdrSource = loadPopupFn(popup, 'resolveHdrSource');
  const ctx = {
    HDRSettings: S,
    lastDiag: null,
    resolveHdrSource,
    settings: { sdrSliderPercent: 35, hdrPeakNits: 1000, hdrSourceMode: 'off', canvasMode: 'auto' },
    el: { sdrSlider: slider, sdrItem: item, sdrHint: hint,
          sdrSliderValue: { textContent: '' }, sdrNits: { textContent: '' } },
    t: (k, f) => f,
    clampByRange: (k, v, f) => v,
    hdrDisplayActive: () => active,
    updateCeilingReadout() {},
    updateCalibrationStatus() {},
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(block + '\nthis.fn = updateSdrReadout;', ctx);

  // 8bit 画布 + HDR 源跳过 → 不读取参考白 → 滑块禁用，文案不再指向同步按钮
  ctx.fn();
  assert.equal(slider.disabled, true);
  assert.doesNotMatch(hint.textContent, /同步按钮/);

  // 接管 HDR 源 → 参考白生效
  ctx.settings.hdrSourceMode = 'pq';
  ctx.fn();
  assert.equal(slider.disabled, false);
  assert.match(hint.textContent, /接管 HDR 源/);

  // 16float 画布 + HDR 源跳过 → 同样可用
  ctx.settings.hdrSourceMode = 'off';
  active = true;
  ctx.fn();
  assert.equal(slider.disabled, false);
});

// ---------- 1.2.32：推荐设置前的物理参数输入 ----------

test('推荐输入：峰值 / SDR 必须是范围内的整数', () => {
  const r = S.recommendedTargets(1000, 35);
  assert.equal(r.ok, true);
  assert.equal(r.nits, 220);
  assert.equal(r.targetWhite, 1.4);
  assert.equal(r.highlightCeiling, 1.2);
  assert.equal(r.outputGain, 1.05);

  for (const [peak, pct, field] of [
    ['1000', 35, 'peakNits'],
    [1000.5, 35, 'peakNits'],
    [401, 35, 'peakNits'],
    [399, 35, 'peakNits'],
    [2001, 35, 'peakNits'],
    [1000, '35', 'sdrPercent'],
    [1000, 35.5, 'sdrPercent'],
    [1000, -1, 'sdrPercent'],
    [1000, 101, 'sdrPercent'],
    [NaN, 35, 'peakNits'],
    [1000, Infinity, 'sdrPercent'],
  ]) {
    const bad = S.recommendedTargets(peak, pct);
    assert.equal(bad.ok, false, peak + '/' + pct + ' 应被拒绝');
    assert.equal(bad.field, field, peak + '/' + pct + ' 应指向 ' + field);
    assert.ok(bad.reason.length > 0);
  }
  assert.equal(S.recommendedTargets(450, 35).ok, true, '50 的倍数应通过');
});

test('推荐输入：按物理余量只降不升', () => {
  // 峰值 400 / SDR 80% = 参考白 400 → 余量 1.0，三个派生值都降到 1.0
  const edge = S.recommendedTargets(400, 80);
  assert.equal(edge.headroom, 1);
  assert.equal(edge.available, 1);
  assert.equal(edge.targetWhite, 1.0);
  assert.equal(edge.highlightCeiling, 1.0);
  assert.equal(edge.outputGain, 1.0);
  assert.equal(edge.tuned.targetWhite, true);
  assert.equal(edge.tuned.highlightCeiling, true);
  assert.equal(edge.tuned.outputGain, true);
  assert.equal(edge.warnings.length, 0);

  // 峰值低于参考白：允许应用但必须给警告
  const bad = S.recommendedTargets(400, 90);
  assert.equal(bad.ok, true);
  assert.ok(bad.headroom < 1);
  assert.equal(bad.warnings.length, 1);
  assert.match(bad.warnings[0], /低于系统参考白/);

  // 余量在 1.0–1.2：只有高光上限 / 强度收敛，白点仍在 1.40
  const limited = S.recommendedTargets(400, 70);
  assert.equal(limited.nits, 360);
  assert.equal(limited.targetWhite, 1.11);
  assert.equal(limited.highlightCeiling, 1.11);
  assert.equal(limited.outputGain, 1.05);

  // 余量充足时保持推荐的 1.40 / 1.20 / 1.05
  const full = S.recommendedTargets(1000, 35);
  assert.equal(full.targetWhite, 1.4);
  assert.equal(full.highlightCeiling, 1.2);
  assert.equal(full.outputGain, 1.05);
  assert.equal(full.tuned.targetWhite, false);
  assert.equal(full.tuned.highlightCeiling, false);
  assert.equal(full.tuned.outputGain, false);

  // 用户自定义的高光上限：低于余量时保留，高于余量时只降到余量
  const keep = S.recommendedTargets(1000, 35, 1.5);
  assert.equal(keep.highlightCeiling, 1.5, '余量充足时不得把 1.5 改回 1.2');
  assert.equal(keep.tuned.highlightCeiling, false);
  const clamped = S.recommendedTargets(400, 70, 1.5);
  assert.equal(clamped.highlightCeiling, 1.11, '超过余量时才下调');
  assert.equal(clamped.tuned.highlightCeiling, true);
});

test('推荐应用：覆盖全局组合、写入两个事实并记录 calibration', () => {
  const src = S.normalizeSettings({
    mappingMode: 'power',
    hdrPeakNits: 1400,
    sdrSliderPercent: 60,
    outputGain: 0.8,
    highlightCeiling: 1.5,
    dualLayer: { enabled: false },
    deband: { enabled: false },
    sharpen: { enabled: true, strength: 0.8 },
  });
  const before = JSON.stringify(src);
  const r = S.computeRecommended(src, 1000, 35);

  assert.equal(r.ok, true);
  assert.equal(r.next.mappingMode, 'bt2446a');
  assert.equal(r.next.presetByMode.bt2446a, 'highDynamic');
  assert.equal(r.next.hdrSourceMode, 'auto');
  assert.equal(r.next.canvasMode, 'auto');
  assert.equal(r.next.capturePath, 'auto');
  assert.equal(r.next.dualLayer.enabled, true);
  assert.equal(r.next.deband.enabled, true);
  assert.equal(r.next.sharpen.enabled, false, 'deband / sharpen 互斥');
  assert.equal(r.next.outputGain, 1.05);
  assert.equal(r.next.bt2446a.saturation, 1.10);
  assert.equal(r.next.bt2446a.targetWhite, 1.4);
  assert.equal(r.next.bt2446a.targetMid, 0.50);
  assert.equal(r.next.powerCurve.brightnessThreshold, 0.55,
    'presetByMode.power 指向 vivid 时，powerCurve 也必须是 vivid');
  assert.equal(r.next.powerCurve.maxBoost, 1.8);
  assert.equal(r.next.powerCurve.peakBrightness, 30);
  assert.equal(r.next.hdrPeakNits, 1000);
  assert.equal(r.next.sdrSliderPercent, 35);
  assert.equal(r.next.highlightCeiling, 1.5, '余量充足时保留用户的高光上限');
  assert.equal(r.next.calibration.sdrPercent, 35);
  assert.equal(r.next.calibration.nits, 220);
  assert.equal(r.next.calibration.derived.sdrSliderPercent, 35);
  assert.equal(r.next.calibration.derived.highlightCeiling, undefined,
    '未下调高光上限时不应标记为已调整');
  assert.equal('highlightCeiling' in r.next.calibration.previous, false,
    '没有下调时不应记录 previous');

  // 结果经过 normalize，写盘后读数与滑块域一致
  const normalized = S.normalizeSettings(r.next);
  assert.equal(normalized.hdrPeakNits, 1000);
  assert.equal(normalized.sdrSliderPercent, 35);
  assert.equal(normalized.calibration.sdrPercent, 35);
  assert.equal(JSON.stringify(src), before, '不得改写入参');

  // 最小对象也要能生成完整设置（powerCurve 不依赖入参已有该键）
  const minimal = S.computeRecommended({}, 1000, 35);
  assert.equal(minimal.ok, true);
  assert.equal(minimal.next.mappingMode, 'bt2446a');
  assert.equal(minimal.next.powerCurve.maxBoost, 1.8);
  // 用户手动选的 2D 快照是顶部绿边的兼容兜底，不得被推荐重置为 auto
  const withSnapshot = S.computeRecommended(
    S.normalizeSettings({ capturePath: 'snapshot' }), 1000, 35);
  assert.equal(withSnapshot.next.capturePath, 'snapshot');
  assert.equal(S.computeRecommended(S.normalizeSettings({}), 1000, 35).next.capturePath, 'auto');
});

test('推荐应用：低余量时结果收敛且仍在 RANGES 内', () => {
  const r = S.computeRecommended(S.normalizeSettings({}), 400, 80);
  assert.equal(r.targetWhite, 1.0);
  assert.equal(r.highlightCeiling, 1.0);
  assert.equal(r.outputGain, 1.0);
  assert.equal(r.next.bt2446a.targetWhite, 1.0);
  assert.equal(r.next.highlightCeiling, 1.0);
  for (const [key, value] of [
    ['hdrPeakNits', r.next.hdrPeakNits],
    ['sdrSliderPercent', r.next.sdrSliderPercent],
    ['highlightCeiling', r.next.highlightCeiling],
    ['outputGain', r.next.outputGain],
  ]) {
    const range = S.RANGES[key];
    assert.ok(value >= range.min && value <= range.max, key + ' 越界: ' + value);
  }

  // 用户原来 1.5，余量 1.11：需要下调并记录 derived / previous
  const clamped = S.computeRecommended(
    S.normalizeSettings({ highlightCeiling: 1.5 }), 400, 70);
  assert.equal(clamped.next.highlightCeiling, 1.11);
  assert.equal(clamped.next.calibration.derived.highlightCeiling, 1.11);
  assert.equal(clamped.next.calibration.previous.highlightCeiling, 1.5);
});

test('推荐输入步骤：弹层、取消与校验入口存在', () => {
  assert.match(popupHtml, /id="recommended-modal"/);
  assert.match(popupHtml, /id="recommended-peak"/);
  assert.match(popupHtml, /id="recommended-sdr"/);
  assert.match(popupHtml, /id="recommended-confirm"/);
  assert.match(popupHtml, /id="recommended-cancel"/);
  assert.match(popupHtml, /id="recommended-error"/);
  assert.match(popupHtml, /id="recommended-capture-note"/);
  assert.match(popupHtml, /data-i18n="capturePathHint"/);
  assert.match(popup, /recommendedKeepSnapshot/);
  assert.match(popup, /recommendedAutoGreenBand/);
  assert.match(popup, /function readRecommendedInputs\(\)/);
  assert.match(popup, /function showRecommendedErrors\(errors\)/);
  assert.match(popup, /if \(e\.key === 'Escape'\)/);
  assert.match(popup, /recommendedCancel\.addEventListener\('click', closeRecommendedDialog\)/);
});

test('取帧方式：位于预设板块下方，且不在高级设置面板内', () => {
  const presets = popupHtml.indexOf('id="presets-section"');
  const captureSection = popupHtml.indexOf('id="capture-section"');
  const captureControl = popupHtml.indexOf('id="capture-path-list"');
  const advanced = popupHtml.indexOf('id="advanced-panel"');
  assert.ok(presets > 0 && captureSection > presets, '取帧区块应紧跟预设板块');
  assert.ok(captureControl > captureSection && captureControl < advanced,
    '取帧控件应在高级设置面板之外');
  assert.equal(/id="capture-path"/.test(popupHtml), false, '不应再有下拉框');
  assert.match(popupHtml, /class="preset-list" id="capture-path-list"/);
  assert.match(popup, /function renderCapturePath\(\)/);
});

test('帧插值：从高级设置拎出，位于取帧方式下方、高级面板之外', () => {
  const capture = popupHtml.indexOf('id="capture-section"');
  const section = popupHtml.indexOf('id="frame-interp-section"');
  const select = popupHtml.indexOf('id="frame-interpolation"');
  const downscale = popupHtml.indexOf('id="rife-quality-mode"');
  const maxFps = popupHtml.indexOf('id="rife-max-fps"');
  const advanced = popupHtml.indexOf('id="advanced-panel"');
  assert.ok(capture > 0 && section > capture, '帧插值板块应紧跟取帧方式板块');
  assert.ok(select > section && select < advanced, '帧插值下拉应在高级设置面板之外');
  assert.ok(downscale > section && downscale < advanced, 'RIFE 画质档应随板块拎出');
  assert.ok(maxFps > section && maxFps < advanced, 'RIFE 最高帧率应随板块拎出');
});

test('取帧方式卡片：复用预设样式，选中态与点击行为正确', async () => {
  const start = popup.indexOf('  // 取帧方式卡片：与预设共用 .preset-item 样式');
  const end = fnAt(popup, 'applyPreset');
  assert.ok(start > 0 && end > start);
  const block = popup.slice(start, end);

  let children = [];
  const list = {
    set innerHTML(v) { if (v === '') children = []; },
    appendChild(btn) { children.push(btn); },
  };
  let saved = 0;
  let rendered = 0;
  const ctx = {
    document: {
      createElement() {
        const spans = {
          '.preset-name': { textContent: '' },
          '.preset-desc': { textContent: '' },
        };
        return {
          type: '', className: '', dataset: {}, innerHTML: '',
          querySelector(sel) { return spans[sel]; },
          addEventListener(evt, fn) { this._onClick = fn; },
        };
      },
    },
    el: { capturePathList: list, captureStatus: { textContent: '' } },
    settings: { capturePath: 'auto' },
    t: (key, fallback) => fallback,
    tf: (key, fallback) => fallback,
    render() { rendered++; },
    save() { saved++; return Promise.resolve(true); },
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(block + '\nthis.fn = renderCapturePath;', ctx);

  ctx.fn();
  assert.equal(children.length, 4);
  assert.match(children[0].className, /preset-item/);
  assert.match(children[0].className, /active/, '默认 auto 应高亮');
  assert.equal(children[0].querySelector('.preset-name').textContent, '自动（零拷贝优先）');

  const snapshotBtn = children.find((b) => b.dataset.capture === 'snapshot');
  snapshotBtn._onClick();
  assert.equal(ctx.settings.capturePath, 'snapshot');
  assert.equal(saved, 1);
  assert.equal(rendered, 1);
  assert.match(ctx.el.captureStatus.textContent, /正在保存/, '点击后应立即给出保存中提示');
  await new Promise((r) => setTimeout(r, 0));
  assert.match(ctx.el.captureStatus.textContent, /已保存/, '保存成功后必须给出确认');

  ctx.fn();
  assert.match(children[1].className, /active/, '重新渲染后应高亮新选中的卡片');

  // 1.2.41：点当前已选中的卡片不再静默返回
  children[1]._onClick();
  assert.equal(saved, 1, '重复点当前项不应再次写盘');
  assert.match(ctx.el.captureStatus.textContent, /已是当前选择/);
});

test('系统 SDR 亮度：只保留一个写盘入口，同步按钮已移除', () => {
  assert.equal(/id="sdr-sync-btn"/.test(popupHtml), false, '不应再有同步按钮');
  assert.equal(/sdrSyncBtn|syncSystemSdr|sdrSyncButton/.test(popup), false,
    'popup.js 不应残留同步按钮逻辑');
  assert.match(popup, /function applySdrCalibration\(\)/);
  assert.match(popup, /const cal = applySdrCalibration\(\);/);
  assert.match(popup, /const ok = await save\(\);/);
});

test('推荐输入步骤：空值 / 非数字 / 越界分别给出字段错误', () => {
  const start = fnAt(popup, 'readRecommendedInputs');
  const end = fnAt(popup, 'showRecommendedErrors');
  assert.ok(start > 0 && end > start);
  const block = popup.slice(start, end);

  const ctx = {
    HDRSettings: S,
    el: { recommendedPeak: { value: '' }, recommendedSdr: { value: '' } },
    t: (k, f) => f,
    tf: (k, f, vars) => String(f).replace(/\{(\w+)\}/g,
      (m, key) => (vars && vars[key] !== undefined ? vars[key] : m)),
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(block + '\nthis.fn = readRecommendedInputs;', ctx);

  let r = ctx.fn();
  assert.equal(r.ok, false);
  assert.match(r.errors.peak, /请输入显示器峰值/);
  assert.match(r.errors.sdr, /请输入系统 SDR 亮度/);

  ctx.el.recommendedPeak.value = 'abc';
  ctx.el.recommendedSdr.value = '35';
  r = ctx.fn();
  assert.equal(r.ok, false);
  assert.match(r.errors.peak, /整数/);

  ctx.el.recommendedPeak.value = '399';
  r = ctx.fn();
  assert.match(r.errors.peak, /400/);

  ctx.el.recommendedPeak.value = '401';
  r = ctx.fn();
  assert.match(r.errors.peak, /50/);

  ctx.el.recommendedPeak.value = '1000';
  ctx.el.recommendedSdr.value = '101';
  r = ctx.fn();
  assert.match(r.errors.sdr, /0.*100/);

  ctx.el.recommendedSdr.value = '35';
  r = ctx.fn();
  assert.equal(r.ok, true);
  assert.equal(r.peak, 1000);
  assert.equal(r.pct, 35);
});

// ---------- 1.2.31 / 1.2.32：全局应用推荐 ----------

test('全局推荐行为：字段覆盖完整，物理峰值与参考白来自输入', () => {
  const src = S.normalizeSettings({ hdrPeakNits: 1400, sdrSliderPercent: 60 });
  const before = JSON.stringify(src);
  const rec = S.GLOBAL_RECOMMENDED;

  for (const key of ['mappingMode', 'presetByMode', 'hdrSourceMode', 'canvasMode',
                     'capturePath', 'outputGain', 'dualLayer', 'deband', 'sharpen']) {
    assert.ok(key in rec, key + ' 应在全局推荐中');
  }
  assert.equal('hdrPeakNits' in rec, false, '显示器峰值不得被预设写死');
  assert.equal('sdrSliderPercent' in rec, false, '系统同步值不得被预设覆盖');
  assert.equal('calibration' in rec, false, '校准记录不得被预设清除');
  assert.equal(rec.mappingMode, 'bt2446a');
  assert.equal(rec.hdrSourceMode, 'auto');
  assert.equal(rec.dualLayer.enabled, true);
  assert.equal(rec.deband.enabled, true);
  assert.equal(rec.sharpen.enabled, false, 'deband 与 sharpen 互斥');
  assert.equal(S.GLOBAL_RECOMMENDED_SATURATION, 1.10);

  const applied = S.computeRecommended(src, 1000, 35).next;
  assert.equal(applied.hdrPeakNits, 1000);
  assert.equal(applied.sdrSliderPercent, 35);
  assert.equal(applied.hdrSourceMode, 'auto');
  assert.equal(applied.dualLayer.enabled, true);
  assert.equal(applied.deband.enabled, true);
  assert.equal(JSON.stringify(src), before, '不得改写入参');
});

test('全局推荐行为：应用后预设与曲线一致，saturation 不写入非法顶层字段', () => {
  const start = popup.indexOf('  // ★ 全局推荐设置：先让用户确认两个物理事实');
  const end = popup.indexOf('  // ★ 刷新 SDR 滑块的读数');
  assert.ok(start > 0 && end > start);
  const block = popup.slice(start, end);

  let fail = false;
  let saved = 0;
  const ctx = {
    HDRSettings: S,
    settings: S.normalizeSettings({ hdrPeakNits: 1200, sdrSliderPercent: 40, mappingMode: 'power' }),
    el: {
      applyRecommendedStatus: { textContent: '' },
      recommendedError: { textContent: '', hidden: true },
    },
    t: (k, f) => f,
    tf: (k, f, vars) => String(f).replace(/\{(\w+)\}/g,
      (m, key) => (vars && vars[key] !== undefined ? vars[key] : m)),
    activeGroup() { return ctx.settings[ctx.settings.mappingMode === 'bt2446a' ? 'bt2446a' : 'powerCurve']; },
    activePresets() { return ctx.settings.mappingMode === 'bt2446a' ? S.BT2446A_PRESETS : S.POWER_PRESETS; },
    render() {},
    save: async () => { saved++; return !fail; },
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(block + '\nthis.fn = applyRecommended;', ctx);

  const p = ctx.fn(1000, 35).then((ok) => {
    assert.equal(ok, true);
    assert.equal(saved, 1);
    assert.equal(ctx.settings.hdrPeakNits, 1000);
    assert.equal(ctx.settings.sdrSliderPercent, 35);
    assert.equal(ctx.settings.mappingMode, 'bt2446a');
    assert.equal(ctx.settings.presetByMode.bt2446a, 'highDynamic');
    assert.equal(ctx.settings.bt2446a.targetWhite, 1.4, '预设值应写入当前曲线');
    assert.equal(ctx.settings.bt2446a.saturation, 1.10);
    assert.equal('saturation' in ctx.settings, false, '顶层不应出现无效 saturation 字段');
    assert.match(ctx.el.applyRecommendedStatus.textContent, /已应用/);
    assert.match(ctx.el.applyRecommendedStatus.textContent, /峰值 1000/);

    const snapshot = JSON.stringify(ctx.settings);
    fail = true;
    return ctx.fn(400, 90).then((ok2) => {
      assert.equal(ok2, false);
      assert.equal(JSON.stringify(ctx.settings), snapshot, '保存失败必须恢复原设置');
      assert.match(ctx.el.applyRecommendedStatus.textContent, /已恢复/);
      assert.match(ctx.el.recommendedError.textContent, /已恢复/);
    });
  });
  return p;
});

test('全局推荐行为：勾选 RIFE 附加项时叠加帧插值与 720p 档（2.1+→2.2.28）', () => {
  const start = popup.indexOf('  // ★ 全局推荐设置：先让用户确认两个物理事实');
  const end = popup.indexOf('  // ★ 刷新 SDR 滑块的读数');
  assert.ok(start > 0 && end > start);
  const block = popup.slice(start, end);

  const ctx = {
    HDRSettings: S,
    settings: S.normalizeSettings({ frameInterpolation: 0, rifeQualityMode: 'original' }),
    el: {
      applyRecommendedStatus: { textContent: '' },
      recommendedError: { textContent: '', hidden: true },
    },
    t: (k, f) => f,
    tf: (k, f, vars) => String(f).replace(/\{(\w+)\}/g,
      (m, key) => (vars && vars[key] !== undefined ? vars[key] : m)),
    activeGroup() { return ctx.settings[ctx.settings.mappingMode === 'bt2446a' ? 'bt2446a' : 'powerCurve']; },
    activePresets() { return ctx.settings.mappingMode === 'bt2446a' ? S.BT2446A_PRESETS : S.POWER_PRESETS; },
    render() {},
    save: async () => true,
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(block + '\nthis.fn = applyRecommended;', ctx);

  return ctx.fn(1000, 35, { rife: true, rifeDownscale: true }).then((ok) => {
    assert.equal(ok, true);
    assert.equal(ctx.settings.frameInterpolation, S.FRAME_INTERPOLATION_MODES.indexOf('rife'), '直接切到 rife 枚举索引');
    assert.equal(ctx.settings.rifeQualityMode, '720p', '720p 档开启');
    assert.match(ctx.el.applyRecommendedStatus.textContent, /已开启 RIFE/);
    assert.match(ctx.el.applyRecommendedStatus.textContent, /720p/);
  });
});

// ---------- 1.2.37：两条真机回归护栏 ----------
test('护栏①手工兼容字段白名单：真机逃生口不被全局推荐覆盖', () => {
  const guards = S.MANUAL_COMPAT_FIELDS;
  assert.equal(guards.length, 3);
  assert.equal(guards[0].field, 'capturePath');
  assert.equal(guards[1].field, 'canvasMode');
  assert.equal(guards[2].field, 'cropTopPx');

  // 只有明确的兼容态才被认领；默认值和非兼容态仍归推荐管
  const kept = S.manualCompatOverrides({
    capturePath: 'snapshot',
    canvasMode: 'sdr',
    cropTopPx: 16,
  });
  assert.equal(kept.capturePath, 'snapshot');
  assert.equal(kept.canvasMode, 'sdr');
  assert.equal(kept.cropTopPx, 16);
  assert.equal(Object.keys(S.manualCompatOverrides({
    capturePath: 'auto', canvasMode: 'auto', cropTopPx: 0,
  })).length, 0);

  // 推荐结果：三个逃生口原样保留，其他参数照常收敛
  const base = S.normalizeSettings({
    capturePath: 'snapshot',
    canvasMode: 'sdr',
    cropTopPx: 16,
    mappingMode: 'power',
    hdrPeakNits: 1400,
  });
  const before = JSON.stringify(base);
  const r = S.computeRecommended(base, 1000, 35);
  assert.equal(r.ok, true);
  assert.equal(r.next.capturePath, 'snapshot', '2D 快照不能被重置为 auto（1.2.33 回归）');
  assert.equal(r.next.canvasMode, 'sdr', '手选 8bit 画布不能被重置为 auto');
  assert.equal(r.next.cropTopPx, 16, '手工裁切不能被推荐清掉');
  assert.equal(r.next.mappingMode, 'bt2446a', '推荐本身仍须生效');
  assert.equal(r.next.hdrPeakNits, 1000, '物理峰值仍按输入写入');
  assert.equal(JSON.stringify(base), before, '不得改写入参');

  // 反向：非兼容态仍按推荐写
  const normal = S.computeRecommended(
    S.normalizeSettings({ capturePath: 'copy', canvasMode: 'auto', cropTopPx: 0 }), 1000, 35).next;
  assert.equal(normal.capturePath, 'auto');
  assert.equal(normal.canvasMode, 'auto');
});

test('护栏②写盘入口去重：同一语义只有一个入口，按钮不再成对', () => {
  // 1. SDR 百分比只有一个赋值点（1.2.28 滑块+同步 / 1.2.35 同步+保存都是这条）
  const writes = popup.match(/settings\.sdrSliderPercent\s*=/g) || [];
  assert.equal(writes.length, 1, 'SDR 百分比只能有一个写入点');

  // 2. setupListeners 内每个「写字段 + 立即 save」的入口，字段不得重叠
  const start = fnAt(popup, 'setupListeners');
  const end = popup.indexOf('  // ===== 保存状态机');
  assert.ok(start > 0 && end > start);
  const setup = popup.slice(start, end);
  const marks = [...setup.matchAll(/([\w.]+)\.addEventListener\('(\w+)'/g)];
  const owners = new Map();
  for (let i = 0; i < marks.length; i++) {
    const m = marks[i];
    const body = setup.slice(m.index, i + 1 < marks.length ? marks[i + 1].index : setup.length);
    if (!/\bsave\(|\bflushSave\(/.test(body)) continue;
    const control = m[1];
    // resetBtn 是整套配置的原子复位，语义与单项控件不同，允许写多字段
    if (control === 'el.resetBtn') continue;
    const fields = [...new Set([...body.matchAll(/settings\.(\w+)\s*=/g)].map((x) => x[1]))];
    for (const field of fields) {
      assert.equal(owners.has(field), false,
        field + ' 同时被 ' + owners.get(field) + ' 与 ' + control + ' 当作立即保存入口');
      owners.set(field, control);
    }
  }
  assert.ok(owners.size >= 6, '应覆盖主要单项控件，避免空跑');

  // 3. flushSave 的 click 入口唯一，且就是高级设置的保存按钮
  const flushClicks = marks.filter((m, i) => {
    const body = setup.slice(m.index, i + 1 < marks.length ? marks[i + 1].index : setup.length);
    return m[2] === 'click' && /\bflushSave\(/.test(body);
  });
  assert.equal(flushClicks.length, 1);
  assert.match(flushClicks[0][1], /el\.advancedSave/);

  // 4. HTML 中不存在第二组同步/保存按钮
  assert.equal(/id="sdr-sync-btn"|id="advanced-save-2"/.test(popupHtml), false);
  assert.equal((popupHtml.match(/保存设置<\/button>/g) || []).length, 1);
});

// ---------- 1.2.38：状态诊断护栏③ ----------

test('护栏③状态诊断：字段齐全且 GET_STATUS 带回 diag', () => {
  const content = read('src/content/controller.js');
  const renderers = readRenderers();

  // content 端：GET_STATUS 必须同时回 status / diag / v（1.2.39 加版本）
  const hm = content.indexOf('case MESSAGE_TYPES.GET_STATUS:');
  const hmEnd = content.indexOf('break;', hm);
  assert.ok(hm > 0 && hmEnd > hm);
  const hmBlock = content.slice(hm, hmEnd);
  assert.match(hmBlock, /status: this\.getStatus\(\)/);
  assert.match(hmBlock, /diag: this\.getDiagnostics\(\)/);
  assert.match(hmBlock, /v: this\.getScriptVersion\(\)/);
  assert.ok(content.includes('getDiagnostics()'));
  assert.ok(content.includes('getScriptVersion()'));

  // renderer 诊断字段缺失即失败
  const d0 = renderers.indexOf('  readDiagnostics() {');
  const d1 = renderers.indexOf('  // ★ P2-11', d0);
  assert.ok(d0 > 0 && d1 > d0, 'VideoRenderer.readDiagnostics() 必须存在');
  const diagBlock = renderers.slice(d0, d1);
  for (const field of [
    'path', 'reason', 'configured', 'padded', 'coded', 'visible',
    'greenRows', 'manualCrop', 'hdrMode', 'canvas', 'failed', 'destroyed', 'tainted', 'drm',
  ]) {
    assert.ok(new RegExp('\\b' + field + '\\b').test(diagBlock),
      '诊断字段缺失: ' + field);
  }

  // popup 端：核心行节点（2.2.21 精简后）+ 渲染函数 + fetchStatus 接收 diag
  for (const id of ['diag-toggle', 'diag-body', 'diag-source', 'diag-gpu',
                    'diag-error', 'diag-error-row', 'diag-chain', 'diag-path',
                    'diag-size', 'diag-edge', 'diag-hdr', 'diag-curve',
                    'diag-pace', 'diag-skip', 'diag-rife', 'diag-copy']) {
    assert.ok(popupHtml.includes('id="' + id + '"'), 'popup.html 缺少诊断节点: ' + id);
  }
  // 2.2.21：冗余/无关行已移除，不再回到弹窗里
  for (const id of ['diag-ui-version', 'diag-tab', 'diag-counts', 'diag-save',
                    'diag-layers', 'diag-padded', 'diag-green']) {
    assert.ok(!popupHtml.includes('id="' + id + '"'), 'popup.html 不应再有冗余诊断节点: ' + id);
  }
  assert.match(popup, /function renderDiagnostics\(\)/);
  assert.match(popup, /lastDiag = response\?\.diag \|\| null/);
  assert.match(popup, /if \(typeof renderDiagnostics === 'function'\) renderDiagnostics\(\)/);
});

test('状态诊断行为：readDiagnostics 正确区分用户快照/补齐降级/绿边裁切', () => {
  const start = readRenderers().indexOf('  readDiagnostics() {');
  const contentSrc = readRenderers();
  const end = contentSrc.indexOf('  // ★ P2-11', start);
  // 类方法简写在 vm 顶层不是合法函数声明，补 function 关键字
  const block = contentSrc.slice(start, end).replace(
    '  readDiagnostics() {', '  function readDiagnostics() {');

  const ctx = {};
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(block + '\nthis.fn = readDiagnostics;', ctx);

  function make(overrides) {
    return Object.assign({
      probe: { padded: false, codedWidth: 0, codedHeight: 0, visibleWidth: 0, visibleHeight: 0 },
      settings: { capturePath: 'auto', cropTopPx: 0 },
      useExternalTexture: true,
      _autoSnapshot: false,
      _cropTopPx: 0,
      _cropDetected: false,
      _manualCrop: 0,
      hdrMode: 0,
      canvasFormat: 'rgba8unorm',
      failed: false, destroyed: false, tainted: false, drmProtected: false,
    }, overrides);
  }

  let d = ctx.fn.call(make({}));
  assert.equal(d.path, 'external');
  assert.equal(d.padded, false);

  d = ctx.fn.call(make({
    settings: { capturePath: 'snapshot', cropTopPx: 0 }, useExternalTexture: false,
  }));
  assert.equal(d.path, 'snapshot');
  assert.equal(d.reason, 'user');

  d = ctx.fn.call(make({
    useExternalTexture: false, _autoSnapshot: true,
    probe: { padded: true, codedWidth: 1920, codedHeight: 1088, visibleWidth: 1920, visibleHeight: 1080 },
  }));
  assert.equal(d.reason, 'padded');
  assert.equal(d.coded, '1920x1088');
  assert.equal(d.visible, '1920x1080');

  d = ctx.fn.call(make({
    useExternalTexture: false, _cropDetected: true, _cropTopPx: 8,
  }));
  assert.equal(d.reason, 'green-band');

  d = ctx.fn.call(make({
    useExternalTexture: false, _manualCrop: 16, settings: { capturePath: 'auto', cropTopPx: 16 },
  }));
  assert.equal(d.reason, 'manual-crop');
});

// ---------- 1.2.39：诊断块空态必须自证 ----------

test('诊断块空态自证：连接状态逐种情况给出原因，而不是一排「—」', () => {
  const src = read('src/popup/popup.js');
  const s = fnAt(src, 'diagFill');
  const e = fnAt(src, 'renderDiagnostics');
  assert.ok(s > 0 && e > s, 'buildDiagRows() 必须存在');
  const block = src.slice(s, e);

  const ctx = {
    EXT_VERSION: '1.2.39',
    lastConn: { state: 'idle', version: '' },
    lastDiag: null,
    lastSave: { state: 'idle', text: '' },
    t: (k, f) => f,
    tf: (k, f, vars) => f.replace(/\{(\w+)\}/g, (m, x) => (vars && vars[x] !== undefined ? vars[x] : m)),
  };
  // buildDiagRows 与控件共用 resolveHdrSource；沙箱只抽了诊断块，要把它带进来。
  ctx.resolveHdrSource = loadPopupFn(popup, 'resolveHdrSource');
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(block + '\nthis.fn = buildDiagRows;', ctx);

  const rows = () => {
    const map = {};
    for (const r of ctx.fn()) map[r.id] = r;
    return map;
  };

  // 1) 还没查询：连接状态显示未知，其他行留空（2.2.21：最近保存行已移除）
  let r = rows();
  assert.equal(r.diagSource.value, '—');
  assert.equal(r.diagPath.value, '');
  assert.equal(r.diagSave, undefined, '最近保存不属于诊断信息，已移除');
  assert.equal(r.diagError.value, '', '管线错误为空时不得占位');

  // 2) 内容脚本孤儿 / 超时
  for (const state of ['no_receiver', 'timeout']) {
    ctx.lastConn = { state, version: '' };
    r = rows();
    assert.match(r.diagSource.value, /未响应/);
    assert.equal(r.diagPath.value, '');
  }

  // 3) 能回包但没带版本 → 旧脚本
  ctx.lastConn = { state: 'ok', version: '' };
  assert.match(rows().diagSource.value, /版本未知/);

  // 4) 版本不一致 → 必须提示刷新
  ctx.lastConn = { state: 'ok', version: '1.2.30' };
  assert.match(rows().diagSource.value, /请刷新页面/);

  // 5) 版本一致但页面无视频
  ctx.lastConn = { state: 'ok', version: '1.2.39' };
  assert.match(rows().diagSource.value, /无有效视频/);

  // 6) 正常：路径带多视频标识，计数行完整
  ctx.lastDiag = {
    videoTotal: 3,
    videoIndex: 2,
    pipelineError: '',
    counts: { videos: 3, hdr: 1, crossOrigin: 0, drm: 0, codecFailed: 0 },
    video: {
      path: 'snapshot', reason: 'padded', padded: true, padProbe: 'done',
      coded: '1920x1088', visible: '1920x1080',
      greenRows: null, manualCrop: 0, hdrMode: 0, canvas: 'rgba8unorm',
    },
  };
  r = rows();
  assert.match(r.diagSource.value, /脚本 1\.2\.39/);
  // 2.2.21：path / reason 代码翻译成人话
  assert.match(r.diagPath.value, /2D 快照（解码补齐）/);
  assert.match(r.diagPath.value, /第 2\/3 个视频/);
  assert.match(r.diagEdge.value, /1920x1088 → 1920x1080/);
  assert.equal(r.diagCounts, undefined, '页面计数不属于核心诊断字段，已移除');
  assert.equal(r.diagError.value, '');

  // 7) 管线错误出现时必须占位且有值
  ctx.lastDiag.pipelineError = 'WGSL compile failed';
  r = rows();
  assert.equal(r.diagError.value, 'WGSL compile failed');
  assert.equal(r.diagError.hideIfEmpty, true);
  assert.equal(r.diagError.rowId, 'diagErrorRow');

  // 8) 渲染与复制共用同一份行数据（复制不得另取一套字段）
  assert.match(src, /function buildDiagRows\(\)/);
  assert.match(src, /for \(const row of buildDiagRows\(\)\)/);
  assert.match(src, /const rows = buildDiagRows\(\)\.filter\(\(r\) => r\.value\)/);
});

// ---------- 面板口径：自相矛盾与失败归因 ----------

test('生效环节必须用实测 hdrMode，而不是 hdrSourceMode 设置', () => {
  const src = read('src/popup/popup.js');
  const s = fnAt(src, 'diagFill');
  const e = fnAt(src, 'renderDiagnostics');
  const block = src.slice(s, e);

  const ctx = {
    EXT_VERSION: '1.3.32',
    lastConn: { state: 'ok', version: '1.3.32' },
    lastSave: { state: 'idle', text: '' },
    // 设置是 auto（≠ off），但下面两种实测结果都要能被如实显示
    settings: {
      hdrSourceMode: 'auto',
      deband: { enabled: false },
      sharpen: { enabled: false },
      dualLayer: { layers: 2, enabled: true },
      mappingMode: 'bt2446a',
      bt2446a: {},
    },
    t: (k, f) => f,
    tf: (k, f, vars) => f.replace(/\{(\w+)\}/g, (m, x) => (vars && vars[x] !== undefined ? vars[x] : m)),
  };
  // buildDiagRows 与控件共用 resolveHdrSource；沙箱只抽了诊断块，要把它带进来。
  ctx.resolveHdrSource = loadPopupFn(popup, 'resolveHdrSource');
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(block + '\nthis.fn = buildDiagRows;', ctx);
  const map = () => {
    const m = {};
    for (const row of ctx.fn()) m[row.id] = row;
    return m;
  };

  // 实测 SDR（hdrMode 0）：走逆色调映射，分层合成照常执行
  ctx.lastDiag = {
    pipelineError: '',
    video: { path: 'snapshot', reason: 'user', hdrMode: 0, layers: 2, layersActive: 2, canvas: 'rgba16float' },
  };
  let r = map();
  assert.match(r.diagChain.value, /逆色调映射/, 'hdrMode 0 时必须是逆色调映射');
  assert.ok(!/解码（PQ\/HLG）/.test(r.diagChain.value), 'hdrMode 0 时不得声称在做 PQ/HLG 解码');
  assert.ok(!/分层合成未执行/.test(r.diagChain.value), 'hdrMode 0 时分层是执行了的');
  // 2.2.21：分层合成行已并入「生效环节」，链里必须能看出实际层数
  assert.match(r.diagChain.value, /分层合成 2 层/);

  // 实测 HDR（hdrMode 1）：解码后直接 return，分层不执行
  ctx.lastDiag.video.hdrMode = 1;
  r = map();
  assert.match(r.diagChain.value, /解码（PQ\/HLG）/);
  assert.match(r.diagChain.value, /分层合成未执行/);
  assert.ok(!/分层合成 2 层/.test(r.diagChain.value), 'HDR 接管时链里不得再声称在跑分层');

  // 显式「强制 SDR」不能被刚改设置前的 hdrMode=1 拉回 HDR 口径
  ctx.settings.hdrSourceMode = 'sdr';
  r = map();
  assert.match(r.diagChain.value, /逆色调映射/);
  assert.ok(!/分层合成未执行/.test(r.diagChain.value));
  assert.match(r.diagChain.value, /分层合成 2 层/);
  // 显式 PQ 反过来不需要诊断：hdrMode=0 也要按接管显示
  ctx.settings.hdrSourceMode = 'pq';
  ctx.lastDiag.video.hdrMode = 0;
  r = map();
  assert.match(r.diagChain.value, /解码（PQ\/HLG）/);
  assert.match(r.diagChain.value, /分层合成未执行/);
  ctx.settings.hdrSourceMode = 'auto';
  ctx.lastDiag.video.hdrMode = 1;

  // 渲染异常要能进「管线错误」行，且失败次数单独计数
  ctx.lastDiag.renderError = 'copyExternalImageToTexture: 尺寸不匹配';
  ctx.lastDiag.video.skips = { fail: 241, backoff: 219 };
  r = map();
  assert.match(r.diagError.value, /尺寸不匹配/);
  assert.match(r.diagSkip.value, /失败 241/);
  assert.match(r.diagSkip.value, /退避 219/);
});


// ---------- 1.2.40：绿边行的语义不能被读成「查过、没问题」 ----------

test('绿边检测行：快照/直拷路径不适用，external 未检出只代表可见区', () => {
  const src = read('src/popup/popup.js');
  const s = fnAt(src, 'diagFill');
  const e = fnAt(src, 'renderDiagnostics');
  const block = src.slice(s, e);

  const ctx = {
    EXT_VERSION: '1.2.40',
    lastConn: { state: 'ok', version: '1.2.40' },
    lastSave: { state: 'idle', text: '' },
    t: (k, f) => f,
    tf: (k, f, vars) => f.replace(/\{(\w+)\}/g, (m, x) => (vars && vars[x] !== undefined ? vars[x] : m)),
  };
  // buildDiagRows 与控件共用 resolveHdrSource；沙箱只抽了诊断块，要把它带进来。
  ctx.resolveHdrSource = loadPopupFn(popup, 'resolveHdrSource');
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(block + '\nthis.fn = buildDiagRows;', ctx);

  const green = (video) => {
    ctx.lastDiag = {
      videoTotal: 1, videoIndex: 1, pipelineError: '',
      counts: { videos: 1, hdr: 0, crossOrigin: 0, drm: 0, codecFailed: 0 },
      video: Object.assign({
        path: 'external', reason: 'zero-copy', padded: false,
        coded: '', visible: '', greenRows: 0, manualCrop: 0,
        hdrMode: 0, canvas: 'rgba16float',
      }, video),
    };
    return ctx.fn().find((r) => r.id === 'diagEdge').value;
  };

  // 快照/直拷：根本不存在填充行，不能显示成「查过、没问题」
  assert.match(green({ path: 'snapshot' }), /无填充行/);
  assert.match(green({ path: 'copy' }), /无填充行/);

  // external：未检测 / 未检出（仅可见区）/ 检出
  assert.match(green({ path: 'external', greenRows: null }), /未检测/);
  assert.match(green({ path: 'external', greenRows: 0 }), /仅可见区/);
  assert.match(green({ path: 'external', greenRows: 8 }), /检出绿边 8px/);

  // 用户手裁优先于路径判断
  assert.match(green({ path: 'snapshot', manualCrop: 16 }), /手工裁切 16px/);
});

// ---------- 1.2.41：取帧卡片的三种结果都必须有可见反馈 ----------

test('取帧卡片反馈：已选中 / 保存中 / 已保存 / 失败各有文案，且不再静默返回', () => {
  assert.match(popupHtml, /id="capture-status"/);

  // 已选中的分支必须给出提示，而不是裸 return
  const sameBranch = popup.match(
    /if \(\(settings\.capturePath \|\| 'auto'\) === mode\.key\) \{\s*\n\s*setCaptureStatus\(tf\('captureSame'/);
  assert.ok(sameBranch, '点击已选中的卡片必须提示「已是当前选择」');

  for (const key of ['captureSame', 'captureSaving', 'captureSaved', 'captureSaveFailed']) {
    assert.ok(popup.includes("tf('" + key + "'"), '缺少反馈文案调用: ' + key);
  }

  // 保存结果必须真正参与文案：成功与失败分支都要出现
  assert.match(popup, /task\.then\(\(ok\) => \{/);
  assert.match(popup, /ok\s*\n?\s*\? tf\('captureSaved'/);

  // 中英键必须齐全，否则真机上 tf() 会退回中文兜底
  for (const loc of ['zh_CN', 'en']) {
    const msgs = JSON.parse(read('_locales/' + loc + '/messages.json'));
    for (const key of ['captureSame', 'captureSaving', 'captureSaved', 'captureSaveFailed']) {
      assert.ok(msgs[key] && msgs[key].message, loc + ' 缺少 ' + key);
    }
  }
});

// ---------- P4-2：uniform 布局三文件隐式契约的静态校验 ----------
// 背景：UNIFORM_FIELDS(shaders.js) → U 索引 → computeUniformData(utils.js) 的
// 46 处 out[U.xxx] → WGSL struct。字段名写错时 U.xxx === undefined，
// out[undefined] = v 是静默失败（写到数组字符串属性上），表现为画面异常而非报错。
// 这里把契约变成可校验的：任何字段引用必须从 UNIFORM_FIELDS 中来。

function parseUniformFields() {
  const m = content.match(/const UNIFORM_FIELDS = \[([\s\S]*?)\];/);
  assert.ok(m, '应能定位 UNIFORM_FIELDS 定义');
  return [...m[1].matchAll(/'([A-Za-z0-9_]+)'/g)].map((x) => x[1]);
}

test('P4-2 契约：computeUniformData 的所有 U.xxx 引用都在 UNIFORM_FIELDS 中', () => {
  const fields = parseUniformFields();
  const declared = new Set(fields);
  assert.ok(fields.length >= 36 && fields.length <= 64, '字段数应在 shader 自检范围内');

  // U 必须由字段表生成，不能手写索引表（手写会与字段表漂移）
  assert.ok(/const U = Object\.fromEntries\(UNIFORM_FIELDS\.map\(/.test(content),
    'U 必须由 UNIFORM_FIELDS 推导，禁止手写索引');

  // 提取 computeUniformData 函数体
  const start = content.indexOf('function computeUniformData(');
  const end = content.indexOf('\n}\n', start);
  assert.ok(start > 0 && end > start, '应能定位 computeUniformData');
  const body = content.slice(start, end);

  const refs = [...body.matchAll(/\bU\.([A-Za-z0-9_]+)/g)].map((x) => x[1]);
  assert.ok(refs.length >= 40, '应覆盖主要 uniform 字段，实际 ' + refs.length);

  const unknown = [...new Set(refs)].filter((name) => !declared.has(name));
  assert.deepEqual(unknown, [], '存在未声明的 uniform 字段引用（会静默失败）: ' + unknown.join(', '));

  // 反向：字段表里每个非占位字段都应被赋值（_pad* 单独放行）
  const assigned = new Set(refs);
  const neverAssigned = fields.filter((f) => !f.startsWith('_pad') && !assigned.has(f));
  assert.deepEqual(neverAssigned, [], '字段已声明但从未被 computeUniformData 赋值: ' + neverAssigned.join(', '));
});

test('P4-2 契约行为：uniform 字段真实写入浮点数组且不产生字符串属性', () => {
  const fields = parseUniformFields();

  // WGSL struct 由 UNIFORM_FIELDS 运行时生成（单一来源），这里验证生成式而非字面字段
  const m = content.match(/const uniformsDecl = `([\s\S]*?)`;/);
  assert.ok(m, '应能定位 uniformsDecl');
  assert.ok(/\$\{UNIFORM_FIELDS\.map/.test(m[1]),
    'WGSL struct 必须由 UNIFORM_FIELDS 生成，禁止另写一份字段表');

  // 用整包运行时执行真实 computeUniformData（所有依赖已在 bundle 内）。
  // 切片 vm 会因 resolveToneTargets 等前置函数缺失而失败，整包才是线上真实形态。
  const R = loadRenderRuntime();
  const U = R.U;
  const out = new Float32Array(fields.length);
  const settings = S.normalizeSettings({});
  R.computeUniformData(settings, 1920, 1080, 1 / 1920, 1 / 1080, 0, null, out, null);

  // 每个非占位字段都应被写入有限数值
  const bad = fields.filter((f) => !f.startsWith('_pad') && !Number.isFinite(out[U[f]]));
  assert.deepEqual(bad, [], '以下字段未被写入有效值: ' + bad.join(', '));

  // 关键字段的实际取值（验证写入的是正确索引，不是错位）
  assert.equal(out[U.exposureMultiplier], 1, 'exposure=0 → 2^0 = 1');
  assert.ok(out[U.saturation] > 0, 'saturation 应被写入正值');
  assert.equal(out[U.outputGain], 1, '默认整体强度应为 1');
  assert.equal(out[U.canvasWidth], 1920);
  assert.equal(out[U.canvasHeight], 1080);

  // ★ 静默失败的核心证据：Float32Array 上不应出现字符串键
  const strKeys = Object.keys(out).filter((k) => !/^\d+$/.test(k));
  assert.deepEqual(strKeys, [], '出现字符串属性，说明某个 U.xxx 未定义（字段名写错）');

  // 缓冲大小必须从字段数推导，禁止硬编码
  assert.ok(/const UNIFORM_FLOATS = UNIFORM_FIELDS\.length;/.test(content));
  assert.ok(/const UNIFORM_BYTES = UNIFORM_FLOATS \* 4;/.test(content));
});

test('P4-2 契约：依赖断言覆盖所有被跨文件引用的共享符号', () => {
  const start = content.indexOf('function assertContentDependencies() {');
  const end = content.indexOf('const CONTENT_DEPS_MISSING', start);
  const block = content.slice(start, end);
  const names = [...block.matchAll(/^\s{4}(\w+): typeof/gm)].map((m) => m[1]);

  // 首版 17 项；补齐后应覆盖 shared-resources / tone-lut / core 的关键符号
  assert.ok(names.length >= 38, '依赖断言应覆盖 38+ 符号，实际 ' + names.length);
  for (const required of [
    'ToneLutManager', 'videoShaderCode', 'imageShaderCode',
    'UNIFORM_FLOATS', 'LUT_SIZE', 'STATUS', 'MESSAGE_TYPES',
    'pickTier', 'debouncedScan', 'GPU_ERROR_LIMIT',
  ]) {
    assert.ok(names.includes(required), '依赖断言缺少: ' + required);
  }

  // 断言结果必须进入诊断，真机才能自证
  assert.ok(/depsMissing:/.test(content), 'getDiagnostics 应暴露 depsMissing');
});

// ---------- P4-2：popup ↔ SW ↔ content 端到端往返（补 §23 点名的最大盲区） ----------
// 首版测试把三层各自关在独立 vm ctx 里，从没有一条用例把
// SET_SETTINGS → storage + 广播 → content 消费 → GET_STATUS 回传串起来。
// 这里用同一条消息总线串起三层，验证配置能闭环到达渲染器诊断。

test('P4-2 行为：设置从 popup 写盘、广播到 content、再由 GET_STATUS 回到 popup', async () => {
  // ---- 共享消息总线 ----
  const store = {};
  const listeners = [];
  const sent = [];
  const tabMessages = [];
  const chromeStub = {
    runtime: {
      getManifest: () => ({ version: '1.2.42' }),
      sendMessage: (msg) => {
        sent.push(msg);
        // SW 的监听器返回 true 表示异步响应，真实响应走 sendResponse 回调
        let response;
        for (const fn of listeners) {
          const reply = (r) => { response = r; };
          fn(msg, {}, reply);
        }
        // 等一个 tick 让 handleMessage 的 Promise 兑现并回调 reply
        return new Promise((resolve) => setTimeout(() => resolve(response || {}), 0));
      },
      onMessage: { addListener: (fn) => listeners.push(fn) },
    },
    storage: {
      local: {
        get: async (key) => ({ [key]: store[key] }),
        set: async (obj) => Object.assign(store, obj),
      },
      onChanged: { addListener: () => {} },
    },
    tabs: {
      query: async () => [{ id: 1, url: 'https://example.com/video' }],
      sendMessage: (tabId, msg) => {
        tabMessages.push({ tabId, msg });
        return Promise.resolve();
      },
      onActivated: { addListener: () => {} },
      onUpdated: { addListener: () => {} },
    },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
  };

  // ---- 加载 SW（真实 handleMessage / enqueueSettingsUpdate / notifyContentScripts）----
  // importScripts 加载的 shared 符号用测试里已初始化的 S / HdrToneMath 注入
  const swCtx = {
    chrome: chromeStub, console, Promise, setTimeout, clearTimeout,
    HDRSettings: S,
    HdrToneMath: ctx.HdrToneMath,
    importScripts: () => {},
  };
  swCtx.globalThis = swCtx;
  vm.createContext(swCtx);
  vm.runInContext(sw, swCtx);
  await swCtx.handleMessage({ type: 'GET_SETTINGS' }); // 触发一次读，确认初始状态

  // ---- 加载 content controller（真实 onMessage + getDiagnostics）----
  const h = loadControllerHarness(async (adapter) => adapter);
  const controller = new h.Ctrl();
  controller.settings = S.normalizeSettings({});

  // ---- popup 侧：saveNow 发 SET_SETTINGS ----
  const saveCtx = makeSaveContext({ response: { success: true } });
  saveCtx.ctx.chrome.runtime.sendMessage = chromeStub.runtime.sendMessage;
  const changed = saveCtx.ctx.settings;
  changed.capturePath = 'snapshot';
  changed.outputGain = 1.35;
  saveCtx.ctx.api.save();
  await new Promise((r) => setTimeout(r, 0));

  // ---- 断言 1：写盘落库，且带上版本号 ----
  assert.ok(store.hdr_vision_global, '配置应写入 storage');
  assert.equal(store.hdr_vision_global.capturePath, 'snapshot');
  assert.equal(store.hdr_vision_global.outputGain, 1.35);
  assert.ok(store.hdr_vision_global._version, '保存时应写入 _version');

  // ---- 断言 2：广播到 content，且只发主 frame ----
  const updated = tabMessages.find((m) => m.msg.type === 'SETTINGS_UPDATED');
  assert.ok(updated, '应向标签页广播 SETTINGS_UPDATED');
  assert.equal(updated.msg.data.settings.capturePath, 'snapshot');
  assert.equal(updated.tabId, 1);

  // ---- 断言 3：content 收到广播后，GET_STATUS 带回 diag 与版本 ----
  controller.onSettingsUpdated(updated.msg.data.settings);
  await new Promise((r) => setTimeout(r, 0));
  // 直接调 controller 的诊断方法（GET_STATUS 分支的数据来源）
  const status = controller.getStatus();
  const diag = controller.getDiagnostics();
  assert.equal(typeof status, 'string', 'getStatus 返回状态枚举');
  assert.ok(diag && typeof diag === 'object', 'getDiagnostics 返回对象');
  assert.ok('depsMissing' in diag, '诊断应携带依赖状态字段');
  assert.equal(diag.status, status, 'diag.status 与 getStatus 一致');

  // ---- 断言 4：popup 读回时拿到的是刚写入的值（队列串行的结果）----
  const readBack = await chromeStub.runtime.sendMessage({ type: 'GET_SETTINGS' });
  assert.equal(readBack.settings.capturePath, 'snapshot');
  assert.equal(readBack.settings.outputGain, 1.35);
});

// ★ 2.2.22 回归：GET_STATUS 多 frame 抢答 —— all_frames 注入下，无视频的 iframe
//   （广告 / 弹层）抢先回空诊断，popup 诊断面板就只剩「本页无有效视频 / —」。
test('2.2.22 回归：子 frame 无视频不应答 GET_STATUS，顶层无视频延后才回', () => {
  const child = loadControllerHarness(async (a) => a, { childFrame: true });
  const cc = new child.Ctrl();
  cc.settings = S.normalizeSettings({});
  cc.videoManager = { renderers: new Map() };
  const replies = [];
  const ret = cc.handleMessage({ type: 'GET_STATUS' }, {}, (r) => replies.push(r));
  assert.equal(ret, false, '无视频子 frame 应返回 false 让消息通道立即关闭');
  assert.equal(replies.length, 0, '无视频子 frame 不得回包');
  child.advance(500);
  assert.equal(replies.length, 0, '无视频子 frame 延后也不得回包');

  const top = loadControllerHarness(async (a) => a);
  const tc = new top.Ctrl();
  tc.settings = S.normalizeSettings({});
  tc.videoManager = { renderers: new Map() };
  const topReplies = [];
  tc.handleMessage({ type: 'GET_STATUS' }, {}, (r) => topReplies.push(r));
  assert.equal(topReplies.length, 0, '顶层无视频不得同步抢答（给有视频的子 frame 让路）');
  top.advance(79);
  assert.equal(topReplies.length, 0);
  top.advance(1);
  assert.equal(topReplies.length, 1, '顶层 80ms 后兜底回「本页无有效视频」');
  assert.equal(topReplies[0].diag.video, null);
  assert.equal(typeof topReplies[0].status, 'string');
  assert.ok('v' in topReplies[0]);
});

test('2.2.22 回归：有视频的 frame 应答优先级（顶层 0ms → 子 frame 30ms）', () => {
  const makeRenderer = () => ({
    destroyed: false, failed: false, isRendering: true, renderError: '',
    readDiagnostics: () => ({ path: 'external', reason: 'zero-copy', hdrMode: 1 }),
  });
  const top = loadControllerHarness(async (a) => a);
  const tc = new top.Ctrl();
  tc.settings = S.normalizeSettings({});
  tc.videoManager = { renderers: new Map([[1, makeRenderer()]]), detectedVideoCount: 1 };
  const topReplies = [];
  tc.handleMessage({ type: 'GET_STATUS' }, {}, (r) => topReplies.push(r));
  assert.equal(topReplies.length, 1, '顶层有视频必须同步回包');
  assert.equal(topReplies[0].status, top.ctx.STATUS.ACTIVE);
  assert.ok(topReplies[0].diag.video, '诊断应来自接管视频的渲染器');
  assert.equal(topReplies[0].diag.video.hdrMode, 1);

  const child = loadControllerHarness(async (a) => a, { childFrame: true });
  const cc = new child.Ctrl();
  cc.settings = S.normalizeSettings({});
  cc.videoManager = { renderers: new Map([[1, makeRenderer()]]), detectedVideoCount: 1 };
  const childReplies = [];
  const ret = cc.handleMessage({ type: 'GET_STATUS' }, {}, (r) => childReplies.push(r));
  assert.notEqual(ret, false, '有视频子 frame 需要保持通道等异步回包');
  assert.equal(childReplies.length, 0, '子 frame 不能同步抢答（顶层若有视频要先赢）');
  child.advance(29);
  assert.equal(childReplies.length, 0);
  child.advance(1);
  assert.equal(childReplies.length, 1, '子 frame 30ms 后回包');
  assert.ok(childReplies[0].diag.video);
});

test('P4-2 行为：依赖缺失随诊断回到 popup 的连接状态行', () => {
  const start = fnAt(popup, 'diagFill');
  const end = fnAt(popup, 'renderDiagnostics');
  assert.ok(start > 0 && end > start);
  const block = popup.slice(start, end);
  const ctx = {
    EXT_VERSION: '1.2.42',
    lastConn: { state: 'ok', version: '1.2.42' },
    lastSave: { state: 'idle', text: '' },
    lastDiag: {
      videoTotal: 1, videoIndex: 1, pipelineError: '',
      depsMissing: ['ToneLutManager', 'LUT_SIZE'],
      counts: { videos: 1 }, video: null,
    },
    t: (k, f) => f,
    tf: (k, f, vars) => f.replace(/\{(\w+)\}/g, (m, x) => (vars && vars[x] !== undefined ? vars[x] : m)),
  };
  // buildDiagRows 与控件共用 resolveHdrSource；沙箱只抽了诊断块，要把它带进来。
  ctx.resolveHdrSource = loadPopupFn(popup, 'resolveHdrSource');
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(block + '\nthis.fn = buildDiagRows;', ctx);
  const row = ctx.fn().find((r) => r.id === 'diagSource');
  assert.match(row.value, /依赖缺失/);
  assert.match(row.value, /ToneLutManager/);
  assert.match(row.value, /LUT_SIZE/);

  // 正常路径（depsMissing 为 null）必须保持原文案，不能被新分支污染
  ctx.lastDiag.depsMissing = null;
  vm.runInContext('this.fn = buildDiagRows;', ctx);
  const normal = ctx.fn().find((r) => r.id === 'diagSource');
  assert.match(normal.value, /脚本 1\.2\.42/);
  assert.doesNotMatch(normal.value, /依赖缺失/);
});

// ---------- 1.2.51：画布收敛到显示尺寸（省算力）+ 多点降采样（保画质）----------

test('1.2.51 行为：画布 backing 收敛到显示尺寸×DPR，只缩不放，宽高比不歪', () => {
  const R = loadRenderRuntime();
  const near = (a, b, label, tol) =>
    assert.ok(Math.abs(a - b) < (tol || 1e-6), label + ' 期望 ' + b + '，实际 ' + a);
  const fake = makeVideoRendererStub(R, {
    video: { currentSrc: 'https://a/4k.mp4', src: '', readyState: 4, videoWidth: 3840, videoHeight: 2160 },
  });

  // 4K 源塞进 1280×720 播放器：以前会分配 3840×2160，现在按显示尺寸出画布
  fake._displaySize = { width: 1280, height: 720 };
  fake._devicePixelRatio = 1;
  let t = fake._getTargetSize();
  assert.equal(t.width, 1280);
  assert.equal(t.height, 720);

  // HiDPI 给足物理像素
  fake._devicePixelRatio = 2;
  t = fake._getTargetSize();
  assert.equal(t.width, 2560);
  assert.equal(t.height, 1440);

  // 显示比源大时绝不放大
  fake._displaySize = { width: 2560, height: 1440 };
  t = fake._getTargetSize();
  assert.equal(t.width, 3840);
  assert.equal(t.height, 2160);

  // 非 16:9 源 + 方形窗口：必须单一系数，不能宽高各取 min
  fake.video.videoWidth = 3000;
  fake.video.videoHeight = 1000;
  fake._displaySize = { width: 1000, height: 1000 };
  fake._devicePixelRatio = 1;
  t = fake._getTargetSize();
  // 取整会带来不到 1 个像素的误差（1000×333），比例容差放到 1%
  near(t.width / t.height, 3, '3:1 源被拉变形了', 0.03);

  // renderScale 仍然叠乘
  fake.video.videoWidth = 1920;
  fake.video.videoHeight = 1080;
  fake._displaySize = { width: 1920, height: 1080 };
  fake.settings = { ...fake.settings, renderScale: 0.5 };
  t = fake._getTargetSize();
  assert.equal(t.width, 960);
  assert.equal(t.height, 540);

  // 逃生阀：控制台里可以关掉收敛做 A/B。
  //   注意内容脚本在隔离世界，页面控制台改 window.* 到不了这里 —— 所以必须
  //   同时认 <html data-hdr-vision-size-cap="off">（页面能写的那个信号）。
  fake.settings = { ...fake.settings, renderScale: 1 };
  fake.video.videoWidth = 3840;
  fake.video.videoHeight = 2160;
  fake._displaySize = { width: 1280, height: 720 };
  assert.equal(fake._getTargetSize().width, 1280, '默认收敛到显示尺寸');

  R.ctx.document = { documentElement: { getAttribute: (n) =>
    (n === 'data-hdr-vision-size-cap' ? 'off' : null) } };
  assert.equal(fake._getTargetSize().width, 3840, 'DOM 开关关掉后必须回到源尺寸');
  delete R.ctx.document;

  R.ctx.window.__hdrVisionSizeCap = false;
  assert.equal(fake._getTargetSize().width, 3840, 'window 开关在同一上下文里仍生效');
  delete R.ctx.window.__hdrVisionSizeCap;
  assert.equal(fake._getTargetSize().width, 1280, '关掉开关后恢复收敛');
});

test('1.2.51 行为：_requestRepaint 一帧内合并，且不在渲染时不动画布', async () => {
  const R = loadRenderRuntime();
  let renders = 0;
  const fake = makeVideoRendererStub(R, {
    isRendering: true,
    _repaintHandle: 0,
    _renderFrame: () => { renders++; return true; },
  });
  const repaint = R.VideoRenderer.prototype._requestRepaint;
  repaint.call(fake);
  repaint.call(fake);
  repaint.call(fake);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(renders, 1, '同一帧内的多次请求只能画一次');

  // 未在渲染（已停止/已销毁）时不应排任务
  const idle = makeVideoRendererStub(R, { isRendering: false, _renderFrame: () => { renders++; } });
  repaint.call(idle);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(renders, 1);
});

test('1.2.51 契约：改设置与画布尺寸变化都接上补帧，DPR 变化会重算尺寸', () => {
  const src = readRenderers();
  const upd = src.slice(src.indexOf('  updateSettings(settings) {'), src.indexOf('  _uniformExtra() {'));
  assert.match(upd, /this\._requestRepaint\(\);/, '暂停时改设置必须补一帧，否则画面停在旧值');
  const size = src.slice(src.indexOf('  _updateCanvasSize() {'), src.indexOf('  updateSettings(settings) {'));
  assert.match(size, /this\._requestRepaint\(\);/, '画布重建后必须补一帧，否则暂停时是一块黑');
  assert.match(size, /this\._displaySize = \{ width: displayWidth, height: displayHeight \}/);
  assert.match(src, /_watchDevicePixelRatio\(\)/);
  // 清理：销毁时要解绑 matchMedia，否则泄漏到下一个页面
  const destroy = src.slice(src.indexOf('  destroy() {'));
  assert.match(destroy, /_unwatchDevicePixelRatio\(\)/);
});

test('1.2.51 行为：源 texel 进 uniform；缺省退回画布 texel（图片与校准探测不变）', () => {
  const R = loadRenderRuntime();
  const near = (a, b, label) =>
    assert.ok(Math.abs(a - b) < 1e-6, label + ' 期望 ' + b + '，实际 ' + a);
  const settings = S.deepClone(S.DEFAULT_SETTINGS);
  const out = new Float32Array(R.UNIFORM_FLOATS);

  R.computeUniformData(settings, 1280, 720, 1 / 1280, 1 / 720, 0, null, out, {
    outputIsHDR: false, hdrMode: 0,
    sourceTexelWidth: 1 / 3840, sourceTexelHeight: 1 / 2160,
  });
  near(out[R.U.sourceTexelWidth], 1 / 3840, 'sourceTexelWidth');
  near(out[R.U.sourceTexelHeight], 1 / 2160, 'sourceTexelHeight');

  R.computeUniformData(settings, 1280, 720, 1 / 1280, 1 / 720, 0, null, out, {
    outputIsHDR: false, hdrMode: 0,
  });
  near(out[R.U.sourceTexelWidth], 1 / 1280, '缺省应等于画布 texel → 倍率 1，行为与旧版一致');
  near(out[R.U.sourceTexelHeight], 1 / 720, '缺省应等于画布 texel');
});

test('1.2.51 契约：缩小倍率分档采样，滤镜半径改用源 texel', () => {
  const shaders = read('src/content/shaders.js');
  // 1.3.27 / O5：倍率由 sampleScaleRatio 单独算出后传入，探针中心才能复用它判断分档
  assert.match(shaders, /fn sampleScaleRatio\(\) -> f32/);
  assert.match(shaders, /fn sampleVideoBase\(uv: vec2<f32>, ratio: f32\) -> vec3<f32>/);
  assert.match(shaders, /var rawColor = sampleVideoBase\(uv, sampleRatio\);/,
    '基础采样必须走缩采样，否则缩小后细纹理闪烁');

  const fn = shaders.slice(shaders.indexOf('fn sampleVideoBase'), shaders.indexOf('fn sampleRingWithStats'));
  assert.match(fn, /ratio < 1\.5/, '1:1 附近必须只采一次（与旧版逐像素一致）');
  assert.match(fn, /ratio < 2\.5/, '2× 附近走 2×2');
  // 3×3 分支要有 9 次采样
  const taps = (fn.match(/textureSampleBaseClampToEdge/g) || []).length;
  assert.ok(taps >= 1 + 4 + 9, '2×2 与 3×3 两个分支都要在，实际 tap 数 ' + taps);

  // deband / CAS / 双层半径都必须是源 texel：否则 renderScale 一变滤镜就漂
  const ring = shaders.slice(shaders.indexOf('fn sampleRingWithStats'),
    shaders.indexOf('fn sampleRingWithStats') + 400);
  assert.match(ring, /uniforms\.sourceTexelWidth \* radius/);
  assert.doesNotMatch(ring, /uniforms\.texelWidth \* radius/);
  assert.match(shaders, /let tx = uniforms\.sourceTexelWidth;/);
  assert.match(shaders, /uniforms\.sourceTexelWidth \* r, uniforms\.sourceTexelHeight \* r/);
});

test('1.2.51 行为：快照路径按「纹理实际尺寸」算倍率，避免二次模糊', () => {
  const R = loadRenderRuntime();
  const fake = makeVideoRendererStub(R, {
    _srcW: 3840,
    _srcH: 2160,
    _texUsesTarget: false,
    _getTargetSize: () => ({ width: 1280, height: 720 }),
  });
  let extra = fake._uniformExtra();
  assert.equal(extra.sourceTexelWidth, 1 / 3840, '直拷/external：纹理就是源尺寸');
  assert.equal(extra.sourceTexelHeight, 1 / 2160);

  fake._texUsesTarget = true;
  extra = fake._uniformExtra();
  assert.equal(extra.sourceTexelWidth, 1 / 1280,
    '快照纹理已是目标尺寸，按源尺寸算会再叠一次 3×3 模糊');
  assert.equal(extra.sourceTexelHeight, 1 / 720);
});

test('1.2.52 行为：DPR 让显示所需像素超过源尺寸时，收敛系数必须回到 1', () => {
  const R = loadRenderRuntime();
  const fake = makeVideoRendererStub(R, {
    video: { currentSrc: 'https://a/1080.mp4', src: '', readyState: 4, videoWidth: 1920, videoHeight: 1080 },
  });
  // 真机报的尺寸：画布 1920x1080，CSS 盒 1640x922.5 —— 16:9 源放进 1640 宽的播放区。
  // 为什么没收敛取决于 DPR：临界点是 1920/1640 = 1.1707。
  fake._displaySize = { width: 1640, height: 922.5 };

  fake._devicePixelRatio = 1;
  let t = fake._getTargetSize();
  assert.equal(t.width, 1640);
  assert.ok(fake._sizeCap < 0.9, 'DPR 1 时必须收敛');

  fake._devicePixelRatio = 1.25;
  t = fake._getTargetSize();
  assert.equal(t.width, 1920, '125% 缩放下显示所需 2050 物理像素 > 源 1920，没有可省的');
  assert.equal(t.height, 1080, '高度同理：1153 > 1080');
  assert.equal(fake._sizeCap, 1);

  fake._devicePixelRatio = 1.17;
  assert.ok(fake._getTargetSize().width < 1920, '低于临界点必须收敛');
  fake._devicePixelRatio = 1.18;
  assert.equal(fake._getTargetSize().width, 1920, '高于临界点就回到源尺寸');

  // 4K 源在同一窗口里才是真有收益的场景
  fake.video.videoWidth = 3840;
  fake.video.videoHeight = 2160;
  fake._devicePixelRatio = 1.25;
  t = fake._getTargetSize();
  assert.equal(t.width, 2050, '3840 → 1640×1.25');
  assert.equal(t.height, 1153);
  assert.ok(Math.abs(fake._sizeCap - 2050 / 3840) < 0.002);
});

test('1.2.52 契约：诊断把 DPR 与收敛系数一起报出来（不然看不出「没生效」还是「没空间」）', () => {
  const renderers = readRenderers();
  const d0 = renderers.indexOf('  readDiagnostics() {');
  const d1 = renderers.indexOf('  destroy() {', d0);
  const diagBlock = renderers.slice(d0, d1);
  for (const field of ['srcSize', 'canvasSize', 'displaySize', 'dpr', 'sizeCap']) {
    assert.ok(new RegExp('\\b' + field + '\\b').test(diagBlock), '诊断字段缺失: ' + field);
  }
  const popup = read('src/popup/popup.js');
  assert.match(popup, /add\('diagSize', tr\('diagSize', '画布尺寸'\)/);
  assert.match(popup, /diagSizeCapped|diagSizeNoCap/);
});

// ---------- 1.2.53：降级可回切 + 时序记账 ----------

test('1.2.53 行为：external 降级按退避回切；用户显式选 copy / 补齐源不抢回', () => {
  const R = loadRenderRuntime();
  const fake = makeVideoRendererStub(R, {
    useExternalTexture: true,
    bindGroupLayout: 'ext',
    device: {}, context: {},           // 回切要重配 canvas，缺设备时应拒绝
    _externalRetryAt: 0,
    _externalRetryCount: 0,
    _externalFails: 0,
    videoTexture: null,
    settings: { capturePath: 'auto', cropTopPx: 0 },
    _resolveCaptureMode: () => ({ useExternal: true, autoSnapshot: false, cropTopPx: 0 }),
  });
  const degrade = R.VideoRenderer.prototype._degradeToCopyPath;
  const restore = R.VideoRenderer.prototype._maybeRestoreExternal;

  degrade.call(fake, new Error('boom'));
  assert.equal(fake.useExternalTexture, false);
  assert.equal(fake.bindGroupLayout, 'copy');
  assert.equal(fake._externalFails, 1);
  const firstWait = fake._externalRetryAt - Date.now();
  assert.ok(firstWait > 55000 && firstWait <= 60000,
    '首次退避应为 60s，实际 ' + firstWait);
  assert.equal(restore.call(fake), false, '退避未到点不许重试');

  // 到点：切回 external 并清掉倒计时
  fake._externalRetryAt = Date.now() - 1;
  assert.equal(restore.call(fake), true);
  assert.equal(fake.useExternalTexture, true);
  assert.equal(fake.bindGroupLayout, 'ext');
  assert.equal(fake._externalRetryAt, 0, '到点后必须清标记，否则每帧都会重试');

  // 用户显式选了 copy：那是意图不是故障，不许抢回来
  fake.useExternalTexture = false;
  fake.settings = { ...fake.settings, capturePath: 'copy' };
  fake._externalRetryAt = Date.now() - 1;
  assert.equal(restore.call(fake), false);
  assert.equal(fake.useExternalTexture, false);

  // 补齐源本来就要走快照，回切会重新引入绿边
  fake.settings = { ...fake.settings, capturePath: 'auto' };
  fake._resolveCaptureMode = () => ({ useExternal: false, autoSnapshot: true, cropTopPx: 0 });
  fake._externalRetryAt = Date.now() - 1;
  assert.equal(restore.call(fake), false);

  // 连续失败：退避翻倍，不是每分钟重撞一次
  fake._resolveCaptureMode = () => ({ useExternal: true, autoSnapshot: false, cropTopPx: 0 });
  fake.useExternalTexture = true;
  fake._externalRetryCount = 1;
  degrade.call(fake, new Error('again'));
  const secondWait = fake._externalRetryAt - Date.now();
  assert.ok(secondWait > 115000, '第二次退避应翻倍到 120s，实际 ' + secondWait);

  // 上限 10 分钟，不能无限翻倍
  fake.useExternalTexture = true;
  fake._externalRetryCount = 20;
  degrade.call(fake, new Error('many'));
  const cappedWait = fake._externalRetryAt - Date.now();
  assert.ok(cappedWait <= 600000, '退避必须封顶 10 分钟，实际 ' + cappedWait);
});

test('1.2.53 行为：rVFC metadata 记基线、增量与帧率窗口', () => {
  const R = loadRenderRuntime();
  const fake = makeVideoRendererStub(R, {
    _rvfcBaseline: -1, _rvfcPresented: 0, _framesDrawn: 0, _cbTotal: 0, _cbFps: 0,
    _procSum: 0, _procCount: 0, _drawFps: 0, _fpsWindowStart: 0, _fpsWindowCount: 0,
    _winDrawn0: 0, _winPresented0: 0,
  });
  const note = R.VideoRenderer.prototype._noteFrameMetadata;

  note.call(fake, { presentedFrames: 1000, processingDuration: 0.004 }, 1000);
  // 1.2.54：基线取首帧 -1，让第一帧也计入（否则每会话少算 1 帧，速率差恒负）
  assert.equal(fake._rvfcBaseline, 999, '首帧不能当成「已呈现 1000 帧」');
  assert.equal(fake._rvfcPresented, 1);
  fake._framesDrawn = 1;

  note.call(fake, { presentedFrames: 1060, processingDuration: 0.006 }, 1100);
  assert.equal(fake._rvfcPresented, 61, 'presentedFrames 必须换算成相对增量');
  assert.equal(fake._procCount, 2);
  assert.ok(Math.abs(fake._procSum - 0.010) < 1e-9);
  fake._framesDrawn = 2;

  // 1s 窗口：从 1000 到 2000 共 11 次回调，每次都画出来
  for (let i = 2; i <= 10; i++) {
    note.call(fake, { presentedFrames: 1000 + i * 10 }, 1000 + i * 100);
    fake._framesDrawn = i + 1;
  }
  assert.ok(fake._cbFps >= 10 && fake._cbFps <= 12,
    '回调率应约 11/s，实际 ' + fake._cbFps);
  assert.ok(fake._drawFps >= 10 && fake._drawFps <= 12,
    '每帧都画时实画率也应约 11/s，实际 ' + fake._drawFps);

  // 无 metadata（rAF 回退）也要能算帧率，不能整体失效
  const before = fake._drawFps;
  note.call(fake, null, 2100);
  note.call(fake, null, 2200);
  assert.equal(fake._drawFps, before, '窗口未满 1s 时不应改写 fps');

  // 脏值不能污染统计
  fake._procCount = 0; fake._procSum = 0;
  note.call(fake, { presentedFrames: 2000, processingDuration: NaN }, 3000);
  note.call(fake, { presentedFrames: 2001, processingDuration: -1 }, 3001);
  assert.equal(fake._procCount, 0, 'NaN / 负值必须被丢弃');
});

test('1.2.53 契约：诊断报出降级倒计时与帧时序，弹窗有对应行', () => {
  const renderers = readRenderers();
  const d0 = renderers.indexOf('  readDiagnostics() {');
  const d1 = renderers.indexOf('  destroy() {', d0);
  const diagBlock = renderers.slice(d0, d1);
  for (const field of ['externalFails', 'retryInSec', 'drawFps', 'framesDrawn',
    'presentedFrames', 'procMs', 'paused']) {
    assert.ok(new RegExp('\\b' + field + '\\b').test(diagBlock), '诊断字段缺失: ' + field);
  }

  const popup = read('src/popup/popup.js');
  assert.match(popup, /add\('diagPace', tr\('diagPace', '帧时序'\)/);
  assert.match(popup, /diagExternalRetry/);
  assert.match(read('src/popup/popup.html'), /id="diag-pace"/);

  // 内容脚本必须在渲染循环里真的记账，不能只是有字段
  assert.match(renderers, /this\._noteFrameMetadata\(metadata, now\)/);
  // 1.3.16 / P3：绘制统一走 _drawOnce，诊断记账只在 rVFC 路径（record=true）开
  assert.match(renderers, /this\._drawOnce\(true\);/);
  assert.match(renderers, /if \(drawn && record\) \{/);
  assert.match(renderers, /this\._framesDrawn\+\+;/);
  assert.match(renderers, /this\._maybeRestoreExternal\(\);/);
});

// ---------- 1.2.54：落后要按「速率差」算，不能按绝对差值 ----------

function makePaceStub(R) {
  return makeVideoRendererStub(R, {
    _rvfcBaseline: -1, _rvfcPresented: 0, _framesDrawn: 0,
    _procSum: 0, _procCount: 0, _drawFps: 0, _fpsWindowStart: 0, _fpsWindowCount: 0,
    _cbTotal: 0, _cbFps: 0, _winDrawn0: 0, _winPresented0: 0,
    _paceWindowStart: 0, _pacePresented0: 0, _paceDrawn0: 0, _paceCb0: 0, _paceDrift: 0,
    _paceLast: null,
  });
}

test('1.2.54 行为：1:1 跟上时速率差为 0，采样口径不引入固定偏置', () => {
  const R = loadRenderRuntime();
  const fake = makePaceStub(R);
  const note = R.VideoRenderer.prototype._noteFrameMetadata;

  // 模拟真实调用顺序：先记账（此时本帧还没画），再 drawn++
  let presented = 1000;
  let drawn = 0;
  let t = 2000;
  for (let i = 0; i < 90; i++) {
    presented++;
    note.call(fake, { presentedFrames: presented, processingDuration: 0.073 }, t);
    drawn++;
    fake._framesDrawn = drawn;
    t += 33;
  }
  assert.equal(fake._rvfcPresented, 90);
  assert.equal(fake._framesDrawn, 90);
  // 两次采样点都在「本帧绘制之前」，所以 dDrawn 与 dPresented 口径一致，无 1 帧偏置
  assert.ok(Math.abs(fake._paceDrift) < 0.2,
    '1:1 跟上是 0，不能因采样顺序差出固定偏置，实际 ' + fake._paceDrift);
});

test('1.2.54 行为：真掉队时给出帧/秒，启动阶段的一次性漏画会自行衰减', () => {
  const R = loadRenderRuntime();
  const note = R.VideoRenderer.prototype._noteFrameMetadata;

  // A：启动漏画 4 帧 → 之后完全跟上。绝对差恒为 4，但速率差必须衰减到 0
  let fake = makePaceStub(R);
  let presented = 500;
  let drawn = 0;
  let t = 1000;
  for (let i = 0; i < 4; i++) { presented++; note.call(fake, { presentedFrames: presented }, t); fake._framesDrawn = ++drawn; t += 33; }
  // 前 4 帧只呈现不画（相当于 readyState 未就位）
  for (let i = 0; i < 4; i++) { presented++; note.call(fake, { presentedFrames: presented }, t); t += 33; }
  for (let i = 0; i < 300; i++) { presented++; note.call(fake, { presentedFrames: presented }, t); fake._framesDrawn = ++drawn; t += 33; }
  assert.equal(fake._rvfcPresented, 308);
  assert.equal(fake._framesDrawn, 304);
  assert.equal(fake._rvfcPresented - fake._framesDrawn, 4, '绝对差确实停在 4');
  assert.ok(Math.abs(fake._paceDrift) < 0.5,
    '一次性漏画不能长期报警，实际 ' + fake._paceDrift);

  // B：持续每 2 帧只画 1 帧 → 15 帧/秒
  fake = makePaceStub(R);
  presented = 0;
  drawn = 0;
  t = 1000;
  for (let i = 0; i < 180; i++) {          // 约 6 秒的呈现帧
    presented++;
    note.call(fake, { presentedFrames: presented }, t);
    if (i % 2 === 1) fake._framesDrawn = ++drawn;
    t += 33;
  }
  assert.ok(fake._paceDrift > 10,
    '少画一半应报约 15 帧/秒，实际 ' + fake._paceDrift);
});

test('1.2.54 行为：暂停/seek 的长间隔作废样本；无 metadata 时不参与计算', () => {
  const R = loadRenderRuntime();
  const note = R.VideoRenderer.prototype._noteFrameMetadata;

  // 一个窗口（2s / 约 60 帧）还不足以定性：单窗口的整数抖动不算结论
  const fake = makePaceStub(R);
  let presented = 0;
  let t = 1000;
  for (let i = 0; i < 61; i++) { presented++; note.call(fake, { presentedFrames: presented }, t); t += 33; }
  assert.equal(fake._paceDrift, 0, '第一个窗口不许报警，必须连续两个窗口');
  // 继续到第二个窗口结束：一帧不画应稳定报约 30 帧/秒
  for (let i = 0; i < 130; i++) { presented++; note.call(fake, { presentedFrames: presented }, t); t += 33; }
  assert.ok(fake._paceDrift > 20, '一帧不画应报约 30 帧/秒，实际 ' + fake._paceDrift);
  const before = fake._paceDrift;

  // 暂停 10 分钟后恢复：窗口必须重开，不能把这段算成一次追赶
  presented += 1;
  note.call(fake, { presentedFrames: presented }, t + 600000);
  assert.equal(fake._paceDrift, before, '长间隔只重开窗口，不改写既有结论');
  assert.equal(fake._paceDrawn0, fake._framesDrawn);

  // rAF 回退（meta = null）：没有 presented，但「回调 vs 实画」仍然成立
  const raf = makePaceStub(R);
  for (let i = 0; i < 60; i++) { raf._framesDrawn = i + 1; note.call(raf, null, 1000 + i * 33); }
  assert.equal(raf._paceDrift, 0, '每个回调都画了，不能凭空报掉队');
  assert.ok(raf._paceWindowStart > 0, '回调口径不依赖 metadata，窗口照开');
  assert.equal(raf._cbTotal, 60, '回调次数必须逐次累计');
});

test('1.2.54 契约：诊断分开报「漏画总量」与「掉队速率」，弹窗按速率报警', () => {
  const renderers = readRenderers();
  const d0 = renderers.indexOf('  readDiagnostics() {');
  const d1 = renderers.indexOf('  destroy() {', d0);
  const diagBlock = renderers.slice(d0, d1);
  for (const field of ['paceGap', 'paceDrift']) {
    assert.ok(new RegExp('\\b' + field + '\\b').test(diagBlock), '诊断字段缺失: ' + field);
  }
  // 窗口常量必须存在，否则 magic number 会被改坏
  assert.match(renderers, /const PACE_WINDOW_MS = 2000;/);
  assert.match(renderers, /Math\.min\(inst, this\._paceLast\)/,
    '必须要求连续两个窗口都掉队，单窗口抖动不能报警');

  const popup = read('src/popup/popup.js');
  assert.match(popup, /drift >= 0\.5/, '报警阈值必须作用在速率上');
  assert.match(popup, /diagPaceDrift/);
  assert.match(popup, /diagPaceGap/);
  assert.doesNotMatch(popup, /diagPaceBehind/, '旧的绝对差文案必须移除');

  // 两个语言包的键必须一致，且新键都在
  const zh = JSON.parse(read('_locales/zh_CN/messages.json'));
  const en = JSON.parse(read('_locales/en/messages.json'));
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort());
  for (const k of ['diagPaceGap', 'diagPaceDrift']) {
    assert.ok(zh[k] && en[k], '语言包缺少 ' + k);
  }
});

// ---------- 1.2.55：跳帧必须可归因（每条提前返回都计数）----------

test('1.2.55 行为：六条提前返回各自计数，且 _skip 返回 false', () => {
  const R = loadRenderRuntime();
  const render = R.VideoRenderer.prototype._renderFrame;
  const skip0 = () => ({ dead: 0, backoff: 0, nodev: 0, nosize: 0, notready: 0, source: 0, error: 0 });
  const stub = (o) => makeVideoRendererStub(R, Object.assign({ _skips: skip0() }, o));

  let f = stub({ failed: true });
  assert.equal(render.call(f), false);
  assert.equal(f._skips.dead, 1, '已停止的渲染器必须记 dead');

  f = stub({ _backoffUntil: Date.now() + 5000 });
  assert.equal(render.call(f), false);
  assert.equal(f._skips.backoff, 1, '退避窗口内必须记 backoff');

  f = stub({ device: null, context: null, pipeline: null });
  assert.equal(render.call(f), false);
  assert.equal(f._skips.nodev, 1, '缺设备/管线必须记 nodev');

  f = stub({ device: {}, context: {}, pipeline: {}, canvas: null });
  assert.equal(render.call(f), false);
  assert.equal(f._skips.nosize, 1, '画布还没尺寸必须记 nosize');

  f = stub({
    device: {}, context: {}, pipeline: {},
    canvas: { width: 640, height: 360 },
    video: { currentSrc: 'https://a/1.mp4', src: '', readyState: 1, videoWidth: 1920, videoHeight: 1080 },
  });
  assert.equal(render.call(f), false);
  assert.equal(f._skips.notready, 1, 'readyState<2 必须记 notready');

  // 计数不能互相污染
  assert.equal(f._skips.dead + f._skips.backoff + f._skips.nodev + f._skips.nosize, 0);

  // catch 分支也要留痕（正则钉住，避免以后被改回裸 return false）
  const src = readRenderers();
  assert.match(src, /if \(!this\._noteRenderFailure\(\)\) return this\._skip\('error'\);/);
  assert.doesNotMatch(src, /if \(this\.failed \|\| this\.destroyed\) return false;/,
    '失败/销毁路径必须计数');
});

test('诊断行为：renderError 在成功出帧与换源后清零，不再永久残留', () => {
  const R = loadRenderRuntime();
  const render = R.VideoRenderer.prototype._renderFrame;
  const okDevice = {
    createCommandEncoder: () => ({
      beginRenderPass: () => ({ setPipeline() {}, setBindGroup() {}, draw() {}, end() {} }),
      finish: () => ({}),
    }),
    queue: { submit() {} },
  };
  const base = {
    device: okDevice,
    context: { getCurrentTexture: () => ({ createView: () => ({}) }) },
    pipeline: {},
    canvas: { width: 640, height: 360 },
    video: {
      currentSrc: 'https://a/1.mp4', src: '', readyState: 4,
      videoWidth: 1920, videoHeight: 1080, style: {},
    },
    useExternalTexture: false,
    _hasRenderedOnce: true,
    _syncSourceState: () => true,
    _createCopyBindGroup: () => ({}),
    _skips: { fail: 0, error: 0 },
  };

  // 已经有一帧成功：旧错误必须在 return true 之前清掉
  let f = makeVideoRendererStub(R, base);
  f.renderError = '上一次的瞬时错误';
  assert.equal(render.call(f), true, '成功路径必须返回 true');
  assert.equal(f.renderError, '', '成功出帧后不能继续显示旧错误');
  assert.equal(f._skips.fail, 0);

  // catch 写入 → 恢复设备后再成功，文本必须清掉；失败次数照常累计
  f = makeVideoRendererStub(R, Object.assign({}, base, {
    device: { createCommandEncoder() { throw new Error('提交失败'); } },
    _skips: { fail: 0, error: 0 },
  }));
  assert.equal(render.call(f), false);
  assert.match(f.renderError, /提交失败/);
  assert.equal(f._skips.fail, 1, '失败计数不能因为清理文本而丢失');
  f.device = okDevice;
  assert.equal(render.call(f), true);
  assert.equal(f.renderError, '');

  // 换源：旧片源的错误不属于新片源
  f = makeVideoRendererStub(R, Object.assign({}, base, { _skips: { fail: 0, error: 0 } }));
  f.renderError = 'old source error';
  f._onSourceChanged();
  assert.equal(f.renderError, '');
});

test('1.3.32 行为：HDR 源切到「跳过」时已存在的 renderer 必须销毁', () => {
  const R = loadRenderRuntime();
  // probeSource 靠 VideoFrame 判定 HDR；给沙箱一个 PQ 帧
  R.ctx.VideoFrame = class {
    constructor() {
      this.colorSpace = { transfer: 'pq', primaries: 'bt2020' };
      this.format = '';
      this.visibleRect = { width: 1920, height: 1080, top: 0 };
    }
    close() {}
  };
  const auto = S.normalizeSettings({});
  auto.hdrSourceMode = 'auto';
  const f = makeVideoRendererStub(R, { settings: auto, sourceIsHDR: true, hdrMode: 1 });
  const off = S.normalizeSettings({});
  off.hdrSourceMode = 'off';
  f.updateSettings(off);
  assert.equal(f.destroyed, true, '跳过 HDR 源时不能继续用 SDR 路径渲染该视频');
});

test('1.2.55 行为：回调 30/s、实画 15/s 时，两个率与掉队速率自洽', () => {
  const R = loadRenderRuntime();
  const fake = makePaceStub(R);
  const note = R.VideoRenderer.prototype._noteFrameMetadata;
  let t = 1000;
  let drawn = 0;
  for (let i = 0; i < 180; i++) {          // 约 6 秒的 30fps 回调
    note.call(fake, { presentedFrames: 1000 + i }, t);
    if (i % 2 === 1) fake._framesDrawn = ++drawn;   // 一半回调被跳过
    t += 33;
  }
  assert.ok(Math.abs(fake._cbFps - 30) < 2, '回调率应约 30/s，实际 ' + fake._cbFps);
  assert.ok(Math.abs(fake._drawFps - 15) < 2, '实画率应约 15/s，实际 ' + fake._drawFps);
  assert.ok(Math.abs(fake._paceDrift - 15) < 2,
    '掉队速率应等于两者之差 15 帧/秒，实际 ' + fake._paceDrift);
  // 累计漏画 = 回调数 - 实画数
  assert.equal(fake._cbTotal - fake._framesDrawn, 90);
});

test('1.2.55 契约：诊断报出 cbFps/skips/backoffInSec，弹窗有跳帧原因行', () => {
  const renderers = readRenderers();
  const d0 = renderers.indexOf('  readDiagnostics() {');
  const d1 = renderers.indexOf('  destroy() {', d0);
  const diagBlock = renderers.slice(d0, d1);
  for (const field of ['cbFps', 'cbFrames', 'skips', 'backoffInSec', 'paceGap', 'paceDrift']) {
    assert.ok(new RegExp('\\b' + field + '\\b').test(diagBlock), '诊断字段缺失: ' + field);
  }

  const popup = read('src/popup/popup.js');
  assert.match(popup, /add\('diagSkip', tr\('diagSkip', '跳帧原因'\)/);
  assert.match(popup, /diagSkipNotReady/);
  assert.match(popup, /diagSkipBackoff/);
  assert.match(read('src/popup/popup.html'), /id="diag-skip"/);

  const zh = JSON.parse(read('_locales/zh_CN/messages.json'));
  const en = JSON.parse(read('_locales/en/messages.json'));
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort());
  for (const k of ['diagSkip', 'diagSkipNone', 'diagSkipNotReady', 'diagPaceRates', 'diagPaceRate']) {
    assert.ok(zh[k] && en[k], '语言包缺少 ' + k);
  }
});

// ---------- 1.2.56：倍速是常态，帧时序要能自解释 ----------

test('1.2.56 行为：源帧率按 mediaTime 最小差值估，1.5× 下仍报 30', () => {
  const R = loadRenderRuntime();
  const fake = makePaceStub(R);
  Object.assign(fake, { _mediaDtMin: 0, _lastMediaTime: -1, _srcFps: 0 });
  const note = R.VideoRenderer.prototype._noteFrameMetadata;

  // 1.5× 播放 30fps 源：回调间隔 22.2ms，mediaTime 每帧仍走 1/30 秒
  let mt = 5;
  let t = 1000;
  for (let i = 0; i < 90; i++) {
    note.call(fake, { presentedFrames: 1000 + i, mediaTime: mt }, t);
    // 每三次有一次丢帧（mediaTime 跳两帧），最小值仍应指回 1/30
    mt += (i % 3 === 2) ? 2 / 30 : 1 / 30;
    t += 22.2;
  }
  assert.ok(Math.abs(fake._srcFps - 30) <= 1,
    '1.5× 不应把源帧率抬到 45，实际 ' + fake._srcFps);
  assert.ok(Math.abs(fake._cbFps - 45) < 3, '回调率应约 45/s，实际 ' + fake._cbFps);

  // seek / 循环回绕会给出巨大跳变，不能当成「1fps 源」
  const before = fake._srcFps;
  note.call(fake, { presentedFrames: 2000, mediaTime: 900 }, 5000);
  note.call(fake, { presentedFrames: 2001, mediaTime: 900.03 }, 5033);
  assert.ok(fake._srcFps >= before - 1, 'seek 跳变不能污染源帧率，实际 ' + fake._srcFps);
});

test('1.2.56 行为：单帧耗时只统计真的画出来的帧', () => {
  const R = loadRenderRuntime();
  const fake = makePaceStub(R);
  Object.assign(fake, {
    _renderMsSum: 0, _renderMsCount: 0, _renderMsMax: 0, _renderMs: 0, _renderMsMaxWin: 0,
  });
  const rec = R.VideoRenderer.prototype._recordRenderCost;

  rec.call(fake, 10);
  rec.call(fake, 20);
  rec.call(fake, 30);
  assert.equal(fake._renderMsCount, 3);
  assert.equal(fake._renderMsMax, 30, '峰值要单独记，均值会掩盖偶发长帧');

  rec.call(fake, NaN);
  rec.call(fake, -1);
  assert.equal(fake._renderMsCount, 3, '脏值不能进统计');

  // 窗口结算：均值 20ms，峰值 30ms
  const note = R.VideoRenderer.prototype._noteFrameMetadata;
  note.call(fake, null, 1000);
  note.call(fake, null, 2010);
  assert.ok(Math.abs(fake._renderMs - 20) < 0.01, '均值应 20ms，实际 ' + fake._renderMs);
  assert.equal(fake._renderMsMaxWin, 30);
  assert.equal(fake._renderMsCount, 0, '结算后必须清零，否则均值会一直背着历史');
});

test('1.2.56 契约：诊断报出 playbackRate/srcFps/renderMs，弹窗先报倍速', () => {
  const renderers = readRenderers();
  const d0 = renderers.indexOf('  readDiagnostics() {');
  const d1 = renderers.indexOf('  destroy() {', d0);
  const diagBlock = renderers.slice(d0, d1);
  for (const field of ['playbackRate', 'srcFps', 'renderMs', 'renderMsMax', 'frameBudgetMs']) {
    assert.ok(new RegExp('\\b' + field + '\\b').test(diagBlock), '诊断字段缺失: ' + field);
  }

  const popup = read('src/popup/popup.js');
  assert.match(popup, /diagPaceSpeed/, '倍速必须显示，否则 45fps 无法判读');
  assert.match(popup, /diagPaceSrcFps/);
  assert.match(popup, /diagPaceRender/);
  // 倍速要出现在 fps 之前：先给前提，再给结论
  assert.ok(popup.indexOf('diagPaceSpeed') < popup.indexOf("tr('diagPaceRate'"),
    '倍速必须在帧率之前输出');

  const zh = JSON.parse(read('_locales/zh_CN/messages.json'));
  const en = JSON.parse(read('_locales/en/messages.json'));
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort());
  for (const k of ['diagPaceSpeed', 'diagPaceSrcFps', 'diagPaceRender', 'diagPaceRenderHot']) {
    assert.ok(zh[k] && en[k], '语言包缺少 ' + k);
  }

  // 1.3.16 / P3：两条循环共用 _drawOnce，计时只需一处；两个回调都必须走它
  assert.equal((renderers.match(/_recordRenderCost\(performance\.now\(\) - t0\)/g) || []).length, 1,
    '计时统一在 _drawOnce，rVFC 与 rAF 回退共用');
  assert.equal((renderers.match(/this\._drawOnce\(true\)/g) || []).length, 3,
    'rVFC、rAF 回退与 2.2.7 的 mid 呈现拍都必须通过 _drawOnce 记账');
});

// ---------- 1.2.57：浏览器丢的帧不会进回调，只能问浏览器 ----------

test('1.2.57 行为：丢帧率按 getVideoPlaybackQuality 累计值求差，换源归零只重设基线', () => {
  const R = loadRenderRuntime();
  const fake = makePaceStub(R);
  Object.assign(fake, {
    _pqPrev: null, _dropFps: 0, _decodedFps: 0, _droppedTotal: 0, _decodedTotal: 0,
  });
  const sync = R.VideoRenderer.prototype._syncPlaybackQuality;

  let q = { totalVideoFrames: 1000, droppedVideoFrames: 100 };
  fake.video = { getVideoPlaybackQuality: () => q };

  sync.call(fake, 1000);
  assert.equal(fake._dropFps, 0, '第一次采样只记基线，不能拿历史累计值当速率');

  q = { totalVideoFrames: 1060, droppedVideoFrames: 115 };
  sync.call(fake, 1000);
  assert.equal(fake._decodedFps, 60, '1s 内解码 60 帧');
  assert.equal(fake._dropFps, 15, '1s 内丢 15 帧');
  assert.equal(fake._droppedTotal, 115);

  // 换源 / 重建解码器会把计数清零
  q = { totalVideoFrames: 3, droppedVideoFrames: 0 };
  sync.call(fake, 1000);
  assert.equal(fake._dropFps, 15, '归零时保留旧读数，不能用负数覆盖');
  assert.equal(fake._decodedFps, 60);

  // 从新基线继续
  q = { totalVideoFrames: 63, droppedVideoFrames: 10 };
  sync.call(fake, 1000);
  assert.equal(fake._decodedFps, 60);
  assert.equal(fake._dropFps, 10);

  // 不支持该 API 的环境不能抛
  fake.video = {};
  sync.call(fake, 1000);
  assert.equal(fake._dropFps, 10, '无 API 时保持原值，不影响渲染');
});

test('1.2.57 契约：诊断报出 dropFps/decodedFps，弹窗区分「浏览器丢」与「解码不足」', () => {
  const renderers = readRenderers();
  const d0 = renderers.indexOf('  readDiagnostics() {');
  const d1 = renderers.indexOf('  destroy() {', d0);
  const diagBlock = renderers.slice(d0, d1);
  for (const field of ['dropFps', 'decodedFps', 'droppedFrames', 'decodedFrames']) {
    assert.ok(new RegExp('\\b' + field + '\\b').test(diagBlock), '诊断字段缺失: ' + field);
  }
  assert.match(renderers, /this\._syncPlaybackQuality\(dt\);/,
    '必须真的在 1s 窗口里采样，否则字段永远是 0');

  const popup = read('src/popup/popup.js');
  assert.match(popup, /diagPaceDrop/);
  assert.match(popup, /diagPaceDecode/);
  // 丢帧必须排在跳帧原因之前输出：先解释「谁丢的」，再解释「我们跳了多少」
  assert.ok(popup.indexOf('diagPaceDrop') < popup.indexOf("add('diagSkip'"));

  const zh = JSON.parse(read('_locales/zh_CN/messages.json'));
  const en = JSON.parse(read('_locales/en/messages.json'));
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort());
  for (const k of ['diagPaceDrop', 'diagPaceDecode']) {
    assert.ok(zh[k] && en[k], '语言包缺少 ' + k);
  }
});

// ---------- 1.2.58：一次回调异常不该让整条帧链静默 ----------

test('1.2.58 行为：帧回调抛异常时仍会续订，异常只记账', () => {
  const R = loadRenderRuntime();
  const calls = [];
  const fake = {
    isRendering: true,
    destroyed: false,
    _isFramePending: false,
    _cbErrors: 0,
    _framesDrawn: 0,
    videoFrameCallbackId: 0,
    video: { requestVideoFrameCallback: (cb) => { calls.push(cb); return calls.length; } },
    _noteFrameMetadata: () => { throw new Error('boom'); },
    _renderFrame: () => true,
    _recordRenderCost: () => {},
    _noteCallbackError: R.VideoRenderer.prototype._noteCallbackError,
  };
  const origWarn = console.warn;
  console.warn = () => {};
  try {
    R.VideoRenderer.prototype._renderWithVideoFrameCallback.call(fake);
    assert.equal(calls.length, 1, '首次注册');
    calls[0](1000, {});
    assert.equal(fake._cbErrors, 1, '异常要记账');
    assert.equal(calls.length, 2, '异常后必须续订，否则渲染器永久静默');
    calls[1](1016, {});
    assert.equal(calls.length, 3);
  } finally {
    console.warn = origWarn;
  }
});

test('1.2.58 行为：_readLiveQuality 只读累计值，缺 API/抛错时返回 null', () => {
  const R = loadRenderRuntime();
  const readQ = R.VideoRenderer.prototype._readLiveQuality;
  assert.equal(readQ.call({ video: {} }), null, '没有 getVideoPlaybackQuality 时返回 null');
  assert.equal(readQ.call({
    video: { getVideoPlaybackQuality() { throw new Error('nope'); } },
  }), null, '抛错时必须吞掉，诊断不能把渲染搞崩');
  const live = readQ.call({
    video: { getVideoPlaybackQuality: () => ({ totalVideoFrames: 120, droppedVideoFrames: 3 }) },
  });
  assert.equal(live.total, 120);
  assert.equal(live.dropped, 3);
});

test('1.2.58 契约：续订写在 catch 之后，诊断能回答「谁没出帧」', () => {
  const renderers = readRenderers();
  // 续订必须在 catch 之后：写在 try 里/之前，一次异常就再也不执行
  const fnStart = renderers.indexOf('_renderWithVideoFrameCallback() {');
  assert.ok(fnStart > 0);
  const fn = renderers.slice(fnStart, fnStart + 2000);
  const catchAt = fn.indexOf('} catch (e) {');
  const renewAt = fn.indexOf('requestVideoFrameCallback(callback);', catchAt);
  assert.ok(catchAt > 0, '回调必须有 try/catch');
  assert.ok(renewAt > catchAt, 'rVFC 续订必须写在 catch 之后');
  assert.match(renderers, /_noteCallbackError\(e\)/);
  assert.match(renderers, /this\._cbErrors = \(this\._cbErrors \|\| 0\) \+ 1/);

  // 零回调时唯一还能说话的四个数
  const d0 = renderers.indexOf('  readDiagnostics() {');
  const d1 = renderers.indexOf('  destroy() {', d0);
  const diagBlock = renderers.slice(d0, d1);
  for (const field of ['readyState', 'currentTime', 'isRendering', 'liveDecoded', 'cbErrors']) {
    assert.ok(diagBlock.indexOf(field) >= 0, '诊断字段缺失: ' + field);
  }
  assert.match(renderers, /const live = typeof this\._readLiveQuality === 'function'/,
    '诊断必须独立采样，不能依赖 1s 回调窗口');

  const popup = read('src/popup/popup.js');
  for (const k of ['diagPaceIdleState', 'diagPaceIdleDecoded', 'diagPaceZeroDrawn']) {
    assert.ok(popup.indexOf(k) >= 0, '弹窗缺少 ' + k);
  }
  assert.match(popup, /v\.cbFrames/, '「未出帧」必须按回调数判定，不能按回调率');

  const zh = JSON.parse(read('_locales/zh_CN/messages.json'));
  const en = JSON.parse(read('_locales/en/messages.json'));
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort());
  for (const k of ['diagPaceIdleState', 'diagPaceIdleTime', 'diagPaceIdleDecoded',
    'diagPaceIdleStopped', 'diagPaceZeroDrawn', 'diagPaceCbErrors']) {
    assert.ok(zh[k] && en[k], '语言包缺少 ' + k);
  }
});

// ---------- 1.2.59：路径选择的价格标签 ----------

test('1.2.59 行为：uploadMB 按路径算 —— external 0，snapshot 画布尺寸，copy 源尺寸', () => {
  const R = loadRenderRuntime();
  const calc = R.VideoRenderer.prototype._estimateUploadMB;
  // _estimateUploadMB 经 _sourceSize 取尺寸（overlay 在场以它为准）——
  // 直接借真实原型方法，不在测试里手抄一份逻辑：抄一份就会与生产漂移，
  // 测试仍然绿而真实取值路径已经不同（这是「假对象」最典型的失真方式）。
  const mk = (over) => Object.assign(
    Object.create(R.VideoRenderer.prototype), over);

  // external 零拷贝：不传
  assert.equal(calc.call(mk({
    useExternalTexture: true,
    settings: { capturePath: 'auto' },
    video: { videoWidth: 3840, videoHeight: 2160 },
    hdrMode: 0,
  })), 0);

  // 4K 快照：纹理已是 3316x1866 rgba8 = 23.6MB
  const snap = calc.call(mk({
    useExternalTexture: false,
    settings: { capturePath: 'snapshot' },
    _autoSnapshot: false,
    video: { videoWidth: 3840, videoHeight: 2160 },
    hdrMode: 0,
    _getTargetSize: () => ({ width: 3316, height: 1866 }),
  }));
  assert.equal(snap, 23.6, '4K 快照传的是画布尺寸');

  // 4K 直拷：源尺寸 rgba16float = 63.3MB，是快照的 2.7 倍
  const copy = calc.call(mk({
    useExternalTexture: false,
    settings: { capturePath: 'copy' },
    _autoSnapshot: false,
    video: { videoWidth: 3840, videoHeight: 2160 },
    hdrMode: 1,
  }));
  assert.equal(copy, 63.3, '4K 直拷传源尺寸，16float 双倍');
  assert.ok(copy > snap * 2.5, '4K 下直拷的带宽必须显著高于快照');

  // 1080p SDR 直拷：7.9MB（MiB），这就是它平时便宜的原因
  assert.equal(calc.call(mk({
    useExternalTexture: false,
    settings: { capturePath: 'copy' },
    _autoSnapshot: false,
    video: { videoWidth: 1920, videoHeight: 1080 },
    hdrMode: 0,
  })), 7.9);

  // 尺寸缺失不能除零/NaN
  assert.equal(calc.call(mk({
    useExternalTexture: false, settings: { capturePath: 'copy' }, video: {}, hdrMode: 0,
  })), 0);
});

test('1.2.59 契约：取帧路径行必须报出 uploadMB，诊断字段不能漏', () => {
  const renderers = readRenderers();
  const d0 = renderers.indexOf('  readDiagnostics() {');
  const d1 = renderers.indexOf('  destroy() {', d0);
  assert.ok(renderers.slice(d0, d1).indexOf('uploadMB') >= 0, '诊断缺 uploadMB');

  const popup = read('src/popup/popup.js');
  assert.match(popup, /diagPathUpload/);
  // 上传量必须排在降级倒计时之前：先说价格，再说为什么换了路径
  assert.ok(popup.indexOf('diagPathUpload') < popup.indexOf('diagExternalRetry'));

  const zh = JSON.parse(read('_locales/zh_CN/messages.json'));
  const en = JSON.parse(read('_locales/en/messages.json'));
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort());
  assert.ok(zh.diagPathUpload && en.diagPathUpload);
});

// ---------- 1.2.60：管线是谁的，要能自证 ----------

test('1.2.60 契约：管线标注「媒体侧」，测试台自带同源对照读数', () => {
  const zh = JSON.parse(read('_locales/zh_CN/messages.json'));
  const en = JSON.parse(read('_locales/en/messages.json'));
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort());
  // 用户已经两次把管线延迟当成扩展开销，文案必须自己说明归属
  assert.match(zh.diagPaceProc.message, /媒体侧/);
  assert.match(en.diagPaceProc.message, /media/);

  // 测试台的 rVFC 与扩展并行（多播），读的是同一个 processingDuration，
  // 扩展开着关掉都能测 —— 这是唯一能把「固有延迟」和「我们造成的延迟」分开的办法
  const page = read('tools/local-video/index.html');
  assert.match(page, /function nativeSample/);
  assert.match(page, /processingDuration/);
  assert.match(page, /startSampling/);
  assert.match(page, /原生/);
  assert.match(page, /管线/);
});

// ---------- 1.2.61：管线均值必须能被「一个坏样本」洗干净 ----------

test('1.2.61 行为：procMs 只报 1s 窗口 —— 86s 的起播样本不会污染稳态读数', () => {
  const R = loadRenderRuntime();
  const fake = makePaceStub(R);
  Object.assign(fake, {
    _procWinSum: 0, _procWinCount: 0, _procWinMax: 0, _procMs: 0, _procMsMax: 0,
  });
  const note = R.VideoRenderer.prototype._noteFrameMetadata;
  const winMean = (f) => (f._procWinCount > 0 ? f._procWinSum / f._procWinCount : f._procMs);

  // 起播第一帧带一个 86 秒的极端样本（缓冲 / 解码器重建）
  note.call(fake, { presentedFrames: 1, processingDuration: 86000 }, 1000);
  assert.ok(winMean(fake) > 80000, '窗口里只有它，此时读数就是它');

  // 同一窗口内再来 45 帧稳态 0.2ms：均值仍被那一个样本主导
  let t = 1050;
  for (let i = 0; i < 45; i++) {
    note.call(fake, { presentedFrames: 2 + i, processingDuration: 0.2 }, t);
    t += 10;
  }
  assert.ok(winMean(fake) > 1000, '同窗口内不可能洗掉，实际 ' + winMean(fake).toFixed(1));

  // 跨过一个 1s 窗口边界：坏样本随旧窗口一起作废
  note.call(fake, { presentedFrames: 47, processingDuration: 0.2 }, 2100);
  assert.equal(fake._procWinCount, 0, '窗口已轮转');
  assert.ok(fake._procMs > 1000, '上一窗口的账留在 _procMs，不影响当前读数');

  // 之后 45 帧稳定 0.2ms
  t = 2110;
  for (let i = 0; i < 45; i++) {
    note.call(fake, { presentedFrames: 48 + i, processingDuration: 0.2 }, t);
    t += 10;
  }
  assert.equal(Math.round(winMean(fake) * 10) / 10, 0.2,
    '稳态必须回到 0.2，实际 ' + winMean(fake).toFixed(3));
  assert.equal(fake._procMsMax, 86000, '峰值留在上一窗口，供诊断解释均值曾被谁拉高');
  assert.ok(fake._procSum / fake._procCount > 500,
    '终身均值仍被污染 —— 正因如此才不能拿它下结论');
});

test('1.2.61 契约：峰值只在离群时出现，语言包与弹窗同步', () => {
  const renderers = readRenderers();
  assert.match(renderers, /_procWinSum \/ this\._procWinCount/);
  assert.ok(renderers.indexOf('procMsMax') > 0);
  assert.ok(renderers.indexOf('procSamples') > 0);
  // 终身均值不能再作为 procMs 的来源
  assert.ok(renderers.indexOf('this._procSum / this._procCount') < 0,
    'procMs 不能再用终身均值');

  const popup = read('src/popup/popup.js');
  assert.match(popup, /diagPaceProcMax/);
  assert.match(popup, /v\.procMsMax >= v\.procMs \* 8/, '峰值只在离群（≥8 倍）时显示');

  const zh = JSON.parse(read('_locales/zh_CN/messages.json'));
  const en = JSON.parse(read('_locales/en/messages.json'));
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort());
  assert.ok(zh.diagPaceProcMax && en.diagPaceProcMax);

  // 测试台页脚必须报采样帧数，否则 0.2ms 可能只是 n=1
  const page = read('tools/local-video/index.html');
  assert.match(page, /procN/);
});

// ---------- 1.2.64：补齐行由 GPU 实测，不再有常量 ----------

// float32 → float16 位模式（测试里要造 rgba16float 的回读数据）
function toHalf(v) {
  const f32 = new Float32Array([v]);
  const u32 = new Uint32Array(f32.buffer)[0];
  const sign = (u32 >>> 16) & 0x8000;
  let exp = ((u32 >>> 23) & 0xff) - 127 + 15;
  const frac = u32 & 0x7fffff;
  if (exp <= 0) return sign;
  if (exp >= 31) return sign | 0x7c00;
  return sign | (exp << 10) | (frac >>> 13);
}

test('1.2.64 行为：没有实测结果就一个像素都不裁，有结果才按行裁', () => {
  const R = loadRenderRuntime();
  const pad = R.VideoRenderer.prototype._externalPad;
  const mk = (o) => Object.assign({ useExternalTexture: true, probe: {} }, o);

  // 1.2.63 在这里返回「顶部裁 16」，而 16 只是个常量：换个源就可能裁错，
  // 而裁错的代价是整幅画面平移 + 纵向拉伸。未测到 → 不裁。
  const unknown = pad.call(mk({ video: { videoHeight: 1080 }, _srcH: 1080 }));
  assert.equal(unknown.top, 0, '未测到不得裁');
  assert.equal(unknown.topUV, 0);
  assert.equal(unknown.measured, false, '必须能区分「没裁」与「不该裁」');

  // 实测：1096 行纹理里顶部 16 行是补齐 → 采样窗 [16/1096, 1]
  const measured = pad.call(mk({
    video: { videoHeight: 1080 }, _srcH: 1080, _padUV: { top: 16 / 1088, bottom: 0 },
  }));
  assert.equal(measured.measured, true);
  assert.equal(measured.top, 16, '实测 16 行 → 显示也是 16 行');
  assert.equal(measured.bottom, 0);
  // texH 由「内容占可见高度」反推：1080 / (1 - 16/1088)
  assert.ok(Math.abs(measured.texH - 1096) <= 1, 'texH 反推值 ' + measured.texH);
  assert.ok(Math.abs(measured.topUV - 16 / 1088) < 1e-9);

  // 底部补齐同样支持
  const bottom = pad.call(mk({
    video: { videoHeight: 1080 }, _srcH: 1080, _padUV: { top: 0, bottom: 8 / 1088 },
  }));
  assert.equal(bottom.top, 0);
  assert.equal(bottom.bottom, 8);

  // 16 对齐的高度本来就没有补齐行：不裁，且算「已确认」
  for (const h of [720, 2160]) {
    const p = pad.call(mk({ video: { videoHeight: h }, _srcH: h, _padUV: { top: 0.5, bottom: 0 } }));
    assert.equal(p.top, 0, h + ' 不该被裁');
    assert.equal(p.measured, true, h + ' 属于「已确认无需裁」');
  }
  // 非 external 路径没有补齐行，更不该裁
  assert.equal(pad.call(mk({
    video: { videoHeight: 1080 }, useExternalTexture: false, _padUV: { top: 0.02, bottom: 0 },
  })).top, 0);
});

test('1.2.65 行为：补齐在哪一侧由像素决定，API 元数据不得抢答', () => {
  const R = loadRenderRuntime();
  const pad = R.VideoRenderer.prototype._externalPad;
  const mk = (o) => Object.assign({ useExternalTexture: true }, o);

  // B 站 1080p 的真实形态：coded 1088 / visible 1080 / visibleRect.top = 0，
  // 但补齐行落在**顶部**。Chrome 的 visibleRect 永远报 top=0 —— 它只说得出
  // 「多了 8 行」，说不出在哪头。1.2.64 据此裁底部，结果绿线留着、画面整体上移。
  const apiOnly = pad.call(mk({
    video: { videoHeight: 1080 },
    _srcH: 1080,
    probe: { padded: true, codedHeight: 1088, visibleHeight: 1080, visibleTop: 0 },
    _padProbeState: 'running',
  }));
  assert.equal(apiOnly.top, 0, 'API 说不出偏移在哪一侧，不许据此裁');
  assert.equal(apiOnly.measured, false, '未实测 = 未知，不是「无需裁」');

  // 实测说顶部 8 行 → 必须裁顶部，采样窗从 8/1088 开始
  const measured = pad.call(mk({
    video: { videoHeight: 1080 },
    _srcH: 1080,
    probe: { padded: true, codedHeight: 1088, visibleHeight: 1080, visibleTop: 0 },
    _padUV: { top: 8 / 1088, bottom: 0 },
    _padProbeState: 'done',
  }));
  assert.equal(measured.top, 8, '实测顶部 8 行就必须裁顶部');
  assert.equal(measured.bottom, 0);
  assert.equal(measured.texH, 1088);
  assert.ok(Math.abs(measured.topUV - 8 / 1088) < 1e-9);

  // 探针跑完、一行都没数到 → 这个源真的没有补齐行，可以报「已确认」
  const clean = pad.call(mk({
    video: { videoHeight: 1080 },
    _srcH: 1080,
    probe: { padded: true, codedHeight: 1088 },
    _padProbeState: 'done',
  }));
  assert.equal(clean.top + clean.bottom, 0);
  assert.equal(clean.measured, true);

  // 探针失败 → 仍然不裁，但必须报「未知」，不能冒充「确认无需裁」
  const failed = pad.call(mk({
    video: { videoHeight: 1080 }, _srcH: 1080, _padProbeState: 'failed',
  }));
  assert.equal(failed.top + failed.bottom, 0);
  assert.equal(failed.measured, false);
});

test('1.2.64 行为：_countGreenRows 只数「从边缘起连续、整行绿偏」的行', () => {
  const R = loadRenderRuntime();
  const count = R.VideoRenderer.prototype._countGreenRows;
  const W = 8;
  const H = 8;

  const build = (rows) => {
    const u16 = new Uint16Array(W * H * 4);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4;
        const px = rows[y] || [0.2, 0.4, 0.7];
        u16[i] = toHalf(px[0]);
        u16[i + 1] = toHalf(px[1]);
        u16[i + 2] = toHalf(px[2]);
        u16[i + 3] = toHalf(1);
      }
    }
    return u16;
  };

  // 顶部 3 行补齐，亮度各不相同（补齐行的亮度跟着最后一行画面走）
  assert.equal(count.call({}, build([[0, 0.2, 0], [0, 0.6, 0], [0, 0.03, 0], [0.3, 0.3, 0.3]]), W, H), 3);
  assert.equal(count.call({}, build([[0, 0.9, 0], [0.3, 0.3, 0.3]]), W, H), 1);
  assert.equal(count.call({}, build([[0.3, 0.3, 0.3]]), W, H), 0, '没有补齐行 → 0');

  // 一行里只要有一列不是绿的，这一行就不算 —— 防止把绿色画面当成补齐
  const oneOff = build([[0, 0.5, 0], [0, 0.5, 0], [0.9, 0.1, 0.1]]);
  assert.equal(count.call({}, oneOff, W, H), 2, '第三行是红色内容，必须停在那里');

  // 灰阶（R≈B≈G）不是补齐：色度没被清零时不会偏绿
  assert.equal(count.call({}, build([[0.5, 0.5, 0.5]]), W, H), 0);
});

test('1.2.64 契约：探针走共享离屏通路、有重试与不裁兜底，诊断与弹窗同步', () => {
  const renderers = readRenderers();

  // 常量必须已经消失 —— 它的存在本身就是「靠猜」的证据
  assert.ok(renderers.indexOf('EXT_PAD_TOP') < 0, '不许再留补齐行常量');
  // 探针要复用共享的离屏目标与串行锁，不能自己再建一套
  assert.match(renderers, /shared\.withProbeLock\(/);
  assert.match(renderers, /getProbeTargets\(\)/);
  assert.match(renderers, /getProbePipeline\(this\.useExternalTexture\)/);
  assert.match(renderers, /importExternalTexture\(\{ source: this\.video \}\)/);
  // 探针写 uniform 的下标必须与 UNIFORM_FIELDS 对得上
  const R = loadRenderRuntime();
  // 1.3.32：删掉四个 legacy 字段后，后续下标整体前移 4（24..27 → 20..23，36 → 32）。
  // 探针写 uniform 用的是 U.uvScaleX 这类名字，这里断下标记号是为了让字段增删
  // 必须显式改一次测试，而不是静默位移到别的字段上。
  assert.equal(R.U.uvScaleX, 20);
  assert.equal(R.U.uvScaleY, 21);
  assert.equal(R.U.uvOffsetX, 22);
  assert.equal(R.U.uvOffsetY, 23);
  assert.equal(R.U.outputGain, 32);
  // 1.3.32 回归：探针侧的 UF_* 也必须跟着字段表走。原来写死 24/25/26/27/36，
  // 删掉四个 legacy 字段后全部错位，而上面的 U.* 断言抓不到它。
  for (const [alias, field] of [
    ['UF_EXPOSURE', 'exposureMultiplier'], ['UF_SATURATION', 'saturation'],
    ['UF_SKIP_SATURATION', 'skipSaturation'], ['UF_UV_SCALE_X', 'uvScaleX'],
    ['UF_UV_SCALE_Y', 'uvScaleY'], ['UF_UV_OFFSET_X', 'uvOffsetX'],
    ['UF_UV_OFFSET_Y', 'uvOffsetY'], ['UF_OUTPUT_GAIN', 'outputGain'],
  ]) {
    assert.match(renderers, new RegExp('const ' + alias + ' = U\\.' + field + ';'));
    assert.doesNotMatch(renderers, new RegExp('const ' + alias + ' = \\d+;'));
  }
  // 失败要重试，最终失败也必须保持「不裁」
  assert.match(renderers, /_padProbeRetries <= 3/);
  assert.match(renderers, /this\._padUV = null;/);

  // 采样窗用 uv 表达，offset 一起乘 visScale（contain 留边时不多移）
  assert.match(renderers, /uvScaleY \*= visScale;/);
  assert.match(renderers, /uvOffsetY = uvOffsetY \* visScale \+ pad\.topUV;/);

  // ★ 1.2.65：探针「跑不起来」必须和「数到 0 行」分开 ——
  //   否则启动瞬间的一次失败（管线还没编译好）会把「没有补齐行」永久钉死。
  assert.match(renderers, /if \(!pipeline\) return null;/);
  assert.match(renderers, /res\.top != null && res\.bottom != null/);
  // 补齐在哪一侧不许再由解码器元数据决定（它恒报 visibleTop = 0）
  const padStart = renderers.indexOf('  _externalPad() {');
  const padFn = renderers.slice(padStart, renderers.indexOf('_maybeProbePad(', padStart));
  assert.ok(padFn.indexOf('probe.padded') < 0, '_externalPad 不许再读 probe.padded 决定裁哪侧');
  assert.ok(padFn.indexOf('this._padUV') >= 0, '_externalPad 必须用实测的 _padUV');

  const d0 = renderers.indexOf('  readDiagnostics() {');
  const d1 = renderers.indexOf('  destroy() {', d0);
  const diagBlock = renderers.slice(d0, d1);
  for (const f of ['extPadTop', 'extPadBottom', 'padProbe']) {
    assert.ok(diagBlock.indexOf(f) >= 0, '诊断缺 ' + f);
  }

  const popup = read('src/popup/popup.js');
  assert.match(popup, /diagPaddedProbing/);
  assert.match(popup, /diagPaddedProbeFail/);
  // 检出绿边的说明必须排在「无填充行 / 仅可见区」之前
  assert.ok(popup.indexOf('diagGreenFound') < popup.indexOf('diagEdgeMoot'));

  const zh = JSON.parse(read('_locales/zh_CN/messages.json'));
  const en = JSON.parse(read('_locales/en/messages.json'));
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort());
  for (const k of ['diagEdgeTop', 'diagEdgeBottom', 'diagPaddedProbing',
    'diagPaddedProbeFail', 'diagGreenFound', 'diagPaddedNoCropPath']) {
    assert.ok(zh[k] && en[k], '语言包缺少 ' + k);
  }
  assert.match(zh.diagEdgeTop.message, /GPU 实测/);
});

test('诊断面板：有补齐但探针没跑时，不能显示成「否」', () => {
  const src = read('src/popup/popup.js');
  const s = fnAt(src, 'diagFill');
  const e = fnAt(src, 'renderDiagnostics');
  const block = src.slice(s, e);

  const ctx = {
    EXT_VERSION: '1.3.32',
    lastConn: { state: 'ok', version: '1.3.32' },
    lastSave: { state: 'idle', text: '' },
    t: (k, f) => f,
    tf: (k, f, vars) => f.replace(/\{(\w+)\}/g, (m, x) => (vars && vars[x] !== undefined ? vars[x] : m)),
  };
  // buildDiagRows 与控件共用 resolveHdrSource；沙箱只抽了诊断块，要把它带进来。
  ctx.resolveHdrSource = loadPopupFn(popup, 'resolveHdrSource');
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(block + '\nthis.fn = buildDiagRows;', ctx);
  const row = () => {
    const m = {};
    for (const r of ctx.fn()) m[r.id] = r;
    return m.diagEdge.value;
  };

  const base = {
    path: 'snapshot', reason: 'padded', hdrMode: 0,
    padded: true, coded: '1920x1088', visible: '1920x1080',
    extPadTop: 0, extPadBottom: 0,
  };

  // 快照路径：_maybeProbePad 直接 return，状态停在 skip —— 补齐是真的
  ctx.lastDiag = { video: { ...base, padProbe: 'skip' } };
  let v = row();
  assert.match(v, /1920x1088 → 1920x1080/, '必须把 coded → visible 报出来');
  assert.match(v, /当前路径不做裁切/, 'skip 时必须说清「有补齐、只是不裁」');
  assert.ok(v !== '否', '不能把「没测」显示成「没有补齐」');

  // 探针跑完且一行都没数到：这才是真的不需要裁
  ctx.lastDiag = { video: { ...base, padProbe: 'done' } };
  assert.match(row(), /实测无需裁/);

  // 测量中 / 测失败 仍要有各自的话术
  ctx.lastDiag = { video: { ...base, padProbe: 'running' } };
  assert.match(row(), /测量中/);
  ctx.lastDiag = { video: { ...base, padProbe: 'failed' } };
  assert.match(row(), /未测到/);

  // 没有补齐的源（4K / 720p）必须老实说「否」
  ctx.lastDiag = { video: { ...base, padded: false, coded: '3840x2160', visible: '3840x2160', padProbe: 'skip' } };
  assert.match(row(), /^否/, '没有补齐必须明确以「否」开头');
});

test('缺陷审查修复：枚举白名单、诊断不谎报实测、按需启动不误报 WebGPU', () => {
  // 被篡改的 mappingMode 必须退回默认，不能让整条色调管线静默换曲线
  assert.equal(S.normalizeSettings({ mappingMode: 'foo' }).mappingMode, 'bt2446a');
  assert.equal(S.normalizeSettings({ mappingMode: 'BT2446A' }).mappingMode, 'bt2446a');
  assert.equal(S.normalizeSettings({ mappingMode: 'power' }).mappingMode, 'power');

  const popup = read('src/popup/popup.js');
  assert.match(popup, /v\.padded && v\.padProbe === 'done'/);
  // 检出绿边后会切到快照路径，「检出绿边」必须排在「无填充行」之前
  assert.ok(popup.indexOf('diagGreenFound') < popup.indexOf('diagEdgeMoot'));
  assert.match(popup, /if \(timedOut\) updateStatus\(status\);/);

  const controller = read('src/content/controller.js');
  // M-状态误报：有 WebGPU 时 pipelineError 必须优先于 _deviceLost，
  // 否则 rebuild 失败（两者同时置位）会被误报成「无 WebGPU」。
  assert.match(controller, /if \(!navigator\.gpu\) return detectBrowserFallback\(\)\.fallback \? STATUS\.FALLBACK_2D : STATUS\.NO_WEBGPU;/);
  assert.match(controller, /if \(this\._pipelineError\) return STATUS\.SHADER_ERROR;\s*\n\s*if \(this\._deviceLost\) return STATUS\.NO_WEBGPU;/);
  assert.match(controller, /this\._pipelineError = 'rebuild：'/,
    'rebuild 失败必须写入 _pipelineError，不能只置 _deviceLost');

  const renderers = readRenderers();
  // 换源先作废旧测量；路径切换必须重算采样窗；读回异常必须 unmap
  assert.match(renderers, /_maybeProbePad\(srcW, srcH\);\s*\n\s*const pad = this\._externalPad\(\);/);
  assert.match(renderers, /try \{ buffer\.unmap\(\); \} catch \{\}/);
  assert.match(renderers, /this\._rvfcBaseline = -1;/);
});

test('1.3.1：N 层合成的默认、范围、旧配置兼容与 uniform 映射', () => {
  assert.equal(S.DEFAULT_SETTINGS.dualLayer.layers, 1, '新装默认单层');
  assert.equal(S.GLOBAL_RECOMMENDED.dualLayer.layers, 2, '应用推荐仍是原来的 2 层');
  const normalized = (o) => S.normalizeSettings(o).dualLayer;
  assert.equal(normalized({ dualLayer: { enabled: true } }).layers, 2, '旧配置开 → 2 层');
  assert.equal(normalized({ dualLayer: { enabled: false } }).layers, 1, '旧配置关 → 1 层');
  assert.equal(normalized({ dualLayer: { enabled: false, layers: 4 } }).layers, 1, '关闭时恒为 1 层');
  assert.equal(normalized({ dualLayer: { enabled: true, layers: 99 } }).layers, 4, '上限 4 层');
  assert.equal(normalized({ dualLayer: { enabled: true, mode: 'zone', layers: 4 } }).layers, 2,
    'zone 旧分区模式只有两层');

  const R = loadRenderRuntime();
  const out = new Float32Array(R.UNIFORM_FLOATS);
  for (const [cfg, expected] of [[{ enabled: true, layers: 3 }, 3], [{ enabled: false, layers: 4 }, 1]]) {
    out.fill(0);
    const settings = S.normalizeSettings({ dualLayer: cfg });
    R.computeUniformData(settings, 1920, 1080, 1 / 1920, 1 / 1080, 0, null, out, {
      outputIsHDR: false, hdrMode: 0,
    });
    assert.equal(out[R.U.dualLayerCount], expected, '层数必须写进复用原占位槽的 uniform');
  }
  out.fill(0);
  // 未经 normalizeSettings 的旧配置（直接读 storage 的路径）也必须保持旧行为
  const legacy = S.normalizeSettings({});
  delete legacy.dualLayer.layers;
  legacy.dualLayer.enabled = true;
  R.computeUniformData(legacy, 1920, 1080, 1 / 1920, 1 / 1080, 0, null, out, {
    outputIsHDR: false, hdrMode: 0,
  });
  assert.equal(out[R.U.dualLayerCount], 2);
  assert.equal(out[R.U.dualLayerEnabled], 1);

  const shader = read('src/content/shaders.js');
  assert.match(shader, /fn cascadeExtraDetail\(/);
  // 1.3.6：视频与图片走同一份 cascadeExtraDetail —— 3/4 层是**全分辨率双边环**。
  // 半分辨率金字塔已整体移除：L1 双线性重建会在硬边处混色，暗侧拿到偏亮的 mid，
  // (luma - mid) 变成 -0.1 量级的暗带，即 3/4 层的虚影。
  assert.match(shader, /cascadeDetail = cascadeExtraDetail\(uv, origLuma, uniforms\.dualLayerCount, probeCenter\)/);
  assert.ok(!/pyramid/i.test(shader), 'shader 不许残留金字塔采样');
  assert.ok(!/makePyramidShader/.test(shader));
  // 3/4 层只叠窄带细节（0.25r），不再用更粗的 base 替换 fineBase ——
  // 替换式写法在硬边处就是宽幅亮/暗重影。
  assert.match(shader, /extra \+= \(luma - mid\) \* \$\{wgslNum\(DETAIL\.layer3Gain\)\};/);
  // 1.3.7：4 层是同一细部频段加倍；旧的 (mid - coarse)*0.32 在 3/6/8px 纹理上
  // 都是负贡献（4 层反而比 3 层柔），已删除。
  assert.match(shader, /extra \+= \(luma - mid\) \* \$\{wgslNum\(DETAIL\.layer4ExtraGain\)\};/);
  assert.ok(!/extra \+= \(mid - coarse\)/.test(shader), '4 层不再叠中细部频段');
  // 1.3.5：1/2/3/4 层统一 1.2.66 的 detail 参数 ——
  //   σ 0.10 / dSoft 0.12 / 斜率不封顶 / detail 参考处理后 color。
  //   层数只决定多叠几个带通频段，不再切换 detail 的参数。
  assert.ok(!shader.includes('let compat2'), '不再按层数切换 detail 参数');
  assert.match(shader, /let dSoft = \$\{wgslNum\(DETAIL\.softClip\)\} \* tanh\(d \/ \$\{wgslNum\(DETAIL\.softClip\)\}\);/);
  assert.ok(!shader.includes('1.6 * uniforms.dualLayerDetail'), '1.2 的斜率不封顶');
  assert.match(shader, /let inv = 1\.0 \/ \(2\.0 \* \$\{wgslNum\(DETAIL\.mainSigma\)\} \* \$\{wgslNum\(DETAIL\.mainSigma\)\}\);/);
  assert.match(shader, /let gain = max\(slope, 1\.0\) \* uniforms\.dualLayerDetail;/);
  assert.match(shader,
    /let detailSrc = select\(color, debandOnlyColor, uniforms\.dualLayerCount > 2\.5\);/);
  // 1.3.7：带通探针的 σ 要**比主 base 更窄**（0.05）。0.20 在中低对比边缘几乎
  // 不拒绝跨边邻居，窄带算子退化成 unsharp，边缘 2~4px 内留下 3.5% 的暗/亮带。
  assert.match(shader, /computeLocalBaseFromCenter\(uv, \$\{wgslNum\(DETAIL\.probeRadiusPx\)\} \/ max\(uniforms\.dualLayerRadius, 1\.0\), \$\{wgslNum\(DETAIL\.probeSigma\)\}, centerRGB, false\)/);
  assert.match(shader, /bt2446aByBase\(c, toneBase\)/);
  assert.match(shader, /applyOutputStage\(color, imgBase, imgOrigLuma, imgCascade\)/);
  // 保留位 5/6/7 曾在布局里但无 shader 声明。1.3.32 删除了金字塔占位。
  // 阶段 4：binding 5 现在声明为 prevFrameTexture（帧混合用），不再是空占位。
  assert.ok(/@binding\(5\)/.test(shader), 'binding 5 = prevFrameTexture（帧混合）');
  // 1.3.1：2/3/4 层共用同一个 base —— 层数不参与色调映射，只决定叠加几个带通频段
  // 1.3.24：base 改返回 BaseSample(luma, spread)，调用点取 .luma
  assert.match(shader, /let s = computeLocalBase\(uv, \$\{wgslNum\(DETAIL\.baseScale\)\}, \$\{wgslNum\(DETAIL\.mainSigma\)\}\);/);
  assert.match(shader, /dualBase = s\.luma;/);
  // 金字塔 pass 不再存在：渲染器不许再编码 / 准备金字塔，也不许把层数压回 2
  const renderers = readRenderers();
  assert.ok(!/_encodePyramid|_ensurePyramidResources|_pyramidReady/.test(renderers));
  const sharedRes = read('src/content/shared-resources.js');
  assert.ok(!/getPyramidPipeline|getPyramidLayout/.test(sharedRes));
  // 1.3.32：占位槽 5/6/7 与 dummy 纹理一起删除（金字塔 1.3.6 就没了，没人读它们）
  assert.ok(!/pyramid/i.test(sharedRes), 'shared 不应再残留金字塔占位');
  // 诊断必须能看出分层是否生效（2.2.21 起并入「生效环节」行）
  assert.match(renderers, /layersActive:/);
  const html = read('src/popup/popup.html');
  assert.equal((html.match(/id="dual-layer-count"/g) || []).length, 1);
  assert.equal((html.match(/id="diag-chain"/g) || []).length, 1, '生效环节行必须有 DOM 节点');
  assert.match(read('src/popup/popup.js'),
    /tr\('diagStageLayers', '分层合成 \{n\} 层'\), \{ n: cfg\.dualLayer\.layers \}/,
    '生效环节必须按配置层数报出分层合成');
});

test('回归：高级设置保存条吸顶，裁切框输入立即置脏', () => {
  const src = read('src/popup/popup.js');
  const inputStart = src.indexOf("el.cropTopPx.addEventListener('input'");
  const changeStart = src.indexOf("el.cropTopPx.addEventListener('change'", inputStart);
  const keyStart = src.indexOf("el.cropTopPx.addEventListener('keydown'", changeStart);
  assert.ok(inputStart > 0 && changeStart > inputStart && keyStart > changeStart,
    '裁切框必须有 input / change / keydown 三个监听');

  const inputBlock = src.slice(inputStart, changeStart);
  assert.match(inputBlock, /markDirty\(\)/, 'input 必须置脏，否则按钮停在 disabled 会吞掉点击');
  assert.doesNotMatch(inputBlock, /\bsave\(\)/, 'input 不直接写盘');

  const changeBlock = src.slice(changeStart, keyStart);
  assert.match(changeBlock, /clampByRange\('cropTopPx'/);
  assert.match(changeBlock, /\bsave\(\)/);

  const css = read('src/popup/popup.css');
  const barStart = css.indexOf('.advanced-save-bar {');
  const barBlock = css.slice(barStart, css.indexOf('}', barStart));
  assert.match(barBlock, /position:\s*sticky/, '保存条必须吸顶');
  assert.match(barBlock, /top:\s*var\(--sp-2\)/, '吸顶时与视口顶部留一点空隙');
  assert.match(barBlock, /z-index:\s*\d+/);
  assert.match(barBlock, /background:\s*var\(--bg-elevated\)/, '吸顶背景必须不透明');
});

test('回归 1.3.8：滑块松手即写盘，不依赖 popup 关闭兜底', () => {
  const src = read('src/popup/popup.js');

  // 所有 range 滑块：change（松手 / 键盘）时 flushSave
  const bindStart = src.indexOf(`document.querySelectorAll('input[type="range"]')`);
  assert.ok(bindStart > 0);
  const bind = src.slice(bindStart, bindStart + 700);
  assert.match(bind, /addEventListener\('change'/);
  assert.match(bind, /advancedDirty/);
  assert.match(bind, /flushSave\(\)/);

  // 拖动过程中仍然不写盘：层数 input handler 只标脏
  const dStart = src.indexOf("el.dualLayerCount.addEventListener('input'");
  const dEnd = src.indexOf("el.dualRadius.addEventListener('input'", dStart);
  const dBlock = src.slice(dStart, dEnd);
  assert.match(dBlock, /markDirty\(\)/);
  assert.doesNotMatch(dBlock, /\bsave\(\)|flushSave\(\)/);
});

test('回归 1.3.13：滑块不响应鼠标滚轮，滚轮只滚动页面', () => {
  const src = read('src/popup/popup.js');

  // 1.3.8 的滚轮调参已回退：长列表里划一下就改参数，且 change 会立即写盘
  assert.doesNotMatch(src, /setupWheelForRange/, '滚轮调节函数必须移除');
  assert.doesNotMatch(src, /addEventListener\('wheel'/, '不允许给控件挂 wheel 监听');
  assert.doesNotMatch(src, /deltaY/, '不允许读取滚轮增量改值');
  // 也不能用全局 wheel 拦截来"禁用"，那会把页面滚动一起吃掉
  assert.doesNotMatch(src, /wheel',[^)]*preventDefault/);

  // 但「松手即保存」必须保留，两者是独立的
  const bindStart = src.indexOf(`document.querySelectorAll('input[type="range"]')`);
  const bind = src.slice(bindStart, bindStart + 500);
  assert.match(bind, /addEventListener\('change'/);
  assert.match(bind, /flushSave\(\)/);
});

test('回归 1.3.9 / 1.3.25：3/4 层 detail 源取 deband 后、CAS 前，2 层保留 1.2 口径', () => {
  const shader = read('src/content/shaders.js');
  assert.match(shader,
    /let detailSrc = select\(color, debandOnlyColor, uniforms\.dualLayerCount > 2\.5\);/,
    '3/4 层必须绕过 CAS 但不能绕过 deband，否则去噪成果被高频差分搬回来');
  assert.match(shader, /var debandOnlyColor = rawColor;/);
  assert.match(shader, /debandOnlyColor = color;/, '必须在 deband 之后、CAS 之前保存');
  assert.match(shader, /origLuma = luminance\(detailSrc \* uniforms\.exposureMultiplier\);/);

  // 主 base 与窄带探针的 σ 口径，注释与代码必须一致（1.3.7 曾出现 0.20/0.05 漂移）
  assert.match(shader, /computeLocalBase\(uv, \$\{wgslNum\(DETAIL\.baseScale\)\}, \$\{wgslNum\(DETAIL\.mainSigma\)\}\)/);
  assert.match(shader, /computeLocalBaseFromCenter\(uv, \$\{wgslNum\(DETAIL\.probeRadiusPx\)\} \/ max\(uniforms\.dualLayerRadius, 1\.0\), \$\{wgslNum\(DETAIL\.probeSigma\)\}, centerRGB, false\)/);
  assert.ok(!/computeLocalBase\(uv, 0\.5,/.test(shader), '0.5r 低频探针已在 1.3.7 删除');

  // 1.3.26 / O1：detail 为 0 时跳过探针，但不能跳过末端的 clamp。
  // 用 != 0.0 保住负增益语义（> 0.0 会在负值时错误跳过）。
  assert.equal((shader.match(/dualLayerDetail != 0\.0/g) || []).length, 2,
    '视频与图片两条路径都要有 O1 守卫');
  assert.match(shader, /let targetL = clamp\(l \+ add, 0\.0, cap\);/,
    '末端 clamp 必须保留：HDR 画布 l > cap 时它仍会改像素');
});

test('回归 1.3.10：不支持页面仍加载设置并绑定控件', () => {
  const src = read('src/popup/popup.js');
  const start = src.indexOf('  async function init() {');
  assert.ok(start > 0);
  const init = src.slice(start, src.indexOf('\n  }', start) + 4);
  const load = init.indexOf('await loadSettings();');
  const setup = init.indexOf('setupListeners();');
  const guard = init.indexOf("tab.url.startsWith('chrome://')");
  // 1.3.12：setupListeners 必须排在 loadSettings 之前。
  // loadSettings 依赖 sendMessage，若该 Promise 不 settle，旧顺序会让
  // init 永久挂起、监听器永不绑定 —— 整页控件全死。
  assert.ok(setup > 0 && load > setup && guard > load,
    'setupListeners 必须先于 loadSettings 绑定，两者都在 chrome:// 检查之前执行');
});

test('回归 1.3.11：range 命中区至少 20px，轨道视觉仍为 4px', () => {
  const css = read('src/popup/popup.css');
  const m = css.match(/input\[type="range"\]\s*\{([\s\S]*?)\}/);
  assert.ok(m, 'range 基础样式必须存在');
  const h = m[1].match(/height:\s*(\d+)px/);
  assert.ok(h && Number(h[1]) >= 20,
    '滑块命中区至少 20px，否则鼠标偏几像素就点不到（表现为按钮没反应）');
  assert.match(m[1], /background:\s*transparent/, '命中区背景必须透明');
  assert.match(css, /::-webkit-slider-runnable-track\s*\{[\s\S]*?height:\s*4px/,
    '可视轨道仍保持 4px 细线');
  assert.match(css, /::-moz-range-track\s*\{[\s\S]*?height:\s*4px/);
});

test('回归 1.3.12：popup 初始化不会因 sendMessage 挂起而整页失效', () => {
  const src = read('src/popup/popup.js');

  // ① 读设置必须有超时，不能用裸 await
  const start = src.indexOf('async function loadSettings()');
  assert.ok(start > 0);
  const block = src.slice(start, src.indexOf('function hdrDisplayActive', start));
  assert.match(block, /Promise\.race\(/, 'loadSettings 必须用 Promise.race 加超时');
  assert.match(block, /setTimeout\(/, '超时兜底必须存在');
  assert.match(block, /读取设置超时/, '超时要给出可读原因，便于诊断');
  assert.doesNotMatch(block, /const response = await chrome\.runtime\.sendMessage\(\{ type: MESSAGE_TYPES\.GET_SETTINGS \}\);/,
    '不允许保留无超时的裸 await');

  // ② 监听器先绑、数据后拉
  const initStart = src.indexOf('  async function init() {');
  const init = src.slice(initStart, src.indexOf('\n  }', initStart) + 4);
  assert.ok(init.indexOf('setupListeners();') < init.indexOf('await loadSettings();'),
    'setupListeners 必须在 await loadSettings 之前');

  // ③ 写盘护栏初值为 true：加载完成前不许写盘，防止默认值覆盖真实配置
  assert.match(src, /let settingsLoadFailed = true;/, '加载未完成时必须默认禁止写盘');

  // ④ popup 自身版本显示在页脚（vX），用于区分「代码没生效」和「功能有问题」；
  //    2.2.21 精简诊断后不再单列「界面版本」行
  assert.match(src, /footerVersion: document\.getElementById\('footer-version'\)/);
  assert.match(src, /el\.footerVersion\.textContent = EXT_VERSION \? 'v' \+ EXT_VERSION : '';/);
  const html = read('src/popup/popup.html');
  assert.match(html, /id="footer-version"/, '页脚必须有版本号节点');
  assert.ok(!html.includes('diag-ui-version'), '界面版本行已移除');

  // ⑤ 加载期间锁交互：否则加载结果会覆盖用户刚拖的值（拖了又弹回）
  assert.match(src, /document\.body\.classList\.add\('booting'\)/);
  assert.match(src, /document\.body\.classList\.remove\('booting'\)/,
    'booting 必须在 finally 里解除，失败/超时都不能把界面锁死');
  const css = read('src/popup/popup.css');
  assert.match(css, /body\.booting \.app\s*\{[\s\S]*?pointer-events:\s*none/);
  // 加载期间若用户已经改过值，不许用磁盘值覆盖
  assert.match(src, /if \(_dirtyVersion !== dirtyAtStart\)/);
});

test('回归 1.3.14 / P0：detail 常数单一口径，UI 通带提示与实测一致', () => {
  const shader = read('src/content/shaders.js');

  // ① 影响画质的数值只在 DETAIL 定义一次，改动必须是有意为之
  const start = shader.indexOf('const DETAIL = Object.freeze({');
  assert.ok(start > 0, '必须有 DETAIL 单一口径');
  const block = shader.slice(start, shader.indexOf('});', start));
  const expected = {
    mainSigma: '0.10', probeSigma: '0.05', baseScale: '1.0', probeRadiusPx: '1.0',
    layer2ProbeScale: '0.5', layer2Gain: '0.25',
    softClip: '0.12',
    // 1.3.29：0.55/0.35 → 0.35/0.20。压缩源实测 3/4 层过冲（noise-ring 梯度
    //   ×3.34/×3.97），降增益是唯一有效的杠杆：平坦区 ×2.04→×1.60、
    //   块边界 ×1.85→×1.64。改这两个数会推翻全部实测判据，
    //   必须重跑 npm run noise 与 npm run band 后再动期望值。
    layer3Gain: '0.35', layer4ExtraGain: '0.20',
    // 1.3.24：base 的中心保底权重与极差门控
    baseCenterMix: '0.5', baseMixSpreadLo: '0.20', baseMixSpreadHi: '0.30',
  };
  for (const [key, value] of Object.entries(expected)) {
    assert.match(block, new RegExp(key + ':\\s*' + value.replace('.', '\\.') + '\\b'),
      key + ' 被改动会推翻现有全部实测判据');
  }

  // ② shader 必须真的走插值，不许在模板里重新写死数字（1.3.7 的 σ 漂移）
  assert.match(shader, /tanh\(d \/ \$\{wgslNum\(DETAIL\.softClip\)\}\)/);
  assert.match(shader, /computeLocalBaseFromCenter\(uv, \$\{wgslNum\(DETAIL\.layer2ProbeScale\)\}, \$\{wgslNum\(DETAIL\.probeSigma\)\}, centerRGB, false\)/);
  assert.match(shader, /computeLocalBaseFromCenter\(uv, \$\{wgslNum\(DETAIL\.probeRadiusPx\)\} \/ max\(uniforms\.dualLayerRadius, 1\.0\), \$\{wgslNum\(DETAIL\.probeSigma\)\}, centerRGB, false\)/);
  assert.match(shader, /computeLocalBase\(sampleUV, \$\{wgslNum\(DETAIL\.baseScale\)\}, \$\{wgslNum\(DETAIL\.mainSigma\)\}\)/);
  assert.match(shader, /extra \+= \(luma - mid\) \* \$\{wgslNum\(DETAIL\.layer3Gain\)\}/);
  assert.match(shader, /extra \+= \(luma - mid\) \* \$\{wgslNum\(DETAIL\.layer4ExtraGain\)\}/);

  // ③ UI 把 radius 翻译成通带：区间必须来自 1.3.23 扫频实测（npm run band），
  // 而不是核的理论响应 —— 1.3.14 的「T/r ∈ [3,15]」把区间放大了约十倍。
  const popup = read('src/popup/popup.js');
  assert.match(popup, /if \(el\.dualRadiusBand\)/, '拖动与加载回显都要刷新通带提示');
  const bandHint = loadPopupFn(popup, 'bandHint');
  assert.ok(bandHint, 'bandHint 必须存在且可在沙箱中执行');
  assert.equal(bandHint(12, 1), '分层合成关闭 · 无细节通带');
  // r=12 实测主瓣 10–16px（0.8r–1.3r），峰值 T≈r；r=4 实测 3–5px
  assert.match(bandHint(12, 2), /主要增强 10–16px/);
  assert.match(bandHint(4, 2), /主要增强 3–5px/);
  // 3/4 层探针是绝对 1 源像素，两个半径的实测贡献逐位相同（3–6px）
  assert.match(bandHint(12, 4), /3–6px/);
  assert.match(bandHint(4, 3), /3–6px/);
  // 上沿必须跟着半径线性走（1.3r），不能残留 1.3.14 的 15r 量级
  for (const r of [4, 12, 24, 32]) {
    for (const layers of [2, 3, 4]) {
      const s = bandHint(r, layers);
      const m = s.match(/主要增强 (\d+)–(\d+)px/);
      assert.ok(m, `缺少通带区间：${s}`);
      assert.equal(Number(m[1]), Math.round(r * 0.8));
      assert.equal(Number(m[2]), Math.round(r * 1.3));
      assert.ok(Number(m[2]) <= 2 * r, `上沿不该超过 2r：${s}`);
    }
  }
  const html = read('src/popup/popup.html');
  assert.match(html, /id="dual-radius-band"/);
  const staticBand = html.match(/id="dual-radius-band">([^<]*)</);
  assert.ok(staticBand, '半径说明里的默认通带文案必须放在 span 内');
  assert.equal(staticBand[1], bandHint(12, 2), 'popup.html 的静态默认值要与 bandHint(默认半径=12, 2 层) 逐字一致');
  assert.match(html, /源像素/, '旧文案误写为显示像素，实际按源像素采样');
  assert.match(html, /带通/, '必须说明核是带通的，否则用户会一直盲调细节增益');
});

test('回归 1.3.15：0.5r 中频探针为 2/3/4 层共用，层数严格单调', () => {
  const shader = read('src/content/shaders.js');
  const at = shader.indexOf('fn cascadeExtraDetail(');
  assert.ok(at > 0);
  const body = shader.slice(at, shader.indexOf('return extra;', at));

  // 探针分支必须是 layers > 1.5，不能写成 <2.5：
  // 只给 2 层加探针会让 2 层反超 3 层（r=12 实测 0.02928 > 0.02851）
  assert.match(body, /if \(layers > 1\.5\) \{[\s\S]*?DETAIL\.layer2ProbeScale[\s\S]*?DETAIL\.layer2Gain/);
  assert.doesNotMatch(body, /layers < 2\.5/, '0.5r 探针必须让 3/4 层也吃到');

  // 3/4 层在同一 0.5r 之上再叠 1 源像素细部，4 层再加倍
  assert.match(body, /if \(layers > 2\.5\) \{[\s\S]*?DETAIL\.probeRadiusPx/);
  assert.match(body, /if \(layers > 3\.5\)/);

  const html = read('src/popup/popup.html');
  assert.match(html, /0\.5r 中频探针/, '文案必须说明 2 层多了一档探针');
  assert.match(html, /3\/4 层各多 18 次/, '采样代价必须如实说明');
});

test('回归 1.3.16 行为：单次绘制闸去重，四处热路径优化结构保持', () => {
  // 行为验证：同帧内第二次触发必须被闸挡住，且事件重绘不进诊断计数
  const rs = readRenderers();
  const a = rs.indexOf('  _drawOnce(record = false) {');
  const b = rs.indexOf('  _requestRepaint() {', a);
  assert.ok(a > 0 && b > a);
  const block = rs.slice(a, b).replace('_drawOnce(record = false)', 'function _drawOnce(record = false)');
  const ctx = { performance, console };
  vm.createContext(ctx);
  vm.runInContext(block + `
    this.make = () => {
      const o = { destroyed: false, isRendering: true, _isFramePending: false,
        _framesDrawn: 0, _recordRenderCost() {},
        _renderFrame() { this.draws = (this.draws || 0) + 1; return true; } };
      o.once = _drawOnce.bind(o);
      return o;
    };`, ctx);
  const o = ctx.make();
  assert.equal(o.once(true), true);
  assert.equal(o.draws, 1);
  assert.equal(o._framesDrawn, 1);
  o._isFramePending = true;
  assert.equal(o.once(true), false, '同帧第二次触发必须被挡住');
  assert.equal(o.draws, 1);
  o._isFramePending = false;
  assert.equal(o.once(), true, '下一帧应正常绘制');
  assert.equal(o.draws, 2);
  assert.equal(o._framesDrawn, 1, '事件重绘不能污染 rVFC 诊断计数');

  const shared = read('src/content/shared-resources.js');
  // 1.3.32：占位 entries 已删；热路径不应该再有 createView() 这类逐次分配
  assert.ok(!/pyramid/i.test(shared), '占位槽 5/6/7 已删除');
  assert.doesNotMatch(shared, /createBindGroup\(\{[\s\S]{0,200}?createView\(\)/,
    '热路径不得再新建 view');

  const renderers = readRenderers();
  assert.match(renderers, /_drawOnce\(record = false\) \{/, 'P3: 必须有单次绘制闸');
  // 2.2.32：_onPlay/_onSeeked 增加 _rifeResumePending 标记（跨暂停状态作废），
  //   但事件处理器仍必须经 _requestRepaint 绘制闸，不得绕过。
  // 2026-12-21（暂停态 GPU 修复 P0-A/P0-B）：_onPlay 还要停暂停定格定时器、清压力/miss 决策窗口，
  //   因此放开中间步数上限（仍要求最终走 _requestRepaint）。
  assert.match(renderers, /this\._onPlay = \(\) => \{[\s\S]{0,400}?this\._requestRepaint\(\);/);
  assert.match(renderers, /this\._stopRifePausedKeepalive\(\);/);
  assert.match(renderers, /this\._resetRifeDecisionWindows\(\);/);
  assert.match(renderers, /this\._onEnded = \(\) => \{ this\._onPause\(\); \};/);
  assert.match(renderers, /this\._rifeResumePending = true;/);
  assert.doesNotMatch(renderers, /this\._on(Play|Pause|Seeked) = \(\) => this\._renderFrame\(\);/,
    'P3: 事件处理器不得绕过绘制闸');

  const sw = read('src/background/service-worker.js');
  assert.match(sw, /updateBadgeForActiveTab\(settings\);/, 'P4: 写盘后直接用已知 settings 刷 badge');
  assert.match(sw, /const settings = knownSettings \|\| await getSettingsQueued\(\);/);
  assert.match(sw, /if \(Date\.now\(\) - _lastBadgeSettingsAt < 1000\) return;/);

  const utils = read('src/content/utils.js');
  assert.match(utils, /const EMPTY_DUAL_LAYER = Object\.freeze\(\{\}\);/, 'P5: 共享空对象');
  assert.equal((utils.match(/settings\.dualLayer \|\| \{\}/g) || []).length, 0,
    'P5: 不得再有每帧空对象分配');
});

test('1.3.17 行为：暗部饱和度权重 0.25，映射曲线显示收敛值', () => {
  const shader = read('src/content/shaders.js');
  assert.match(shader, /let satW = mix\(0\.25, 1\.0, smoothstep\(0\.10, 0\.60, L\)\);/);
  assert.match(shader, /let satEff = 1\.0 \+ \(saturationFactor - 1\.0\) \* satW;/);

  const smoothstep = (a, b, x) => {
    const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
    return t * t * (3 - 2 * t);
  };
  const satEff = (L, s) => 1 + (s - 1) * (0.25 + 0.75 * smoothstep(0.10, 0.60, L));
  assert.ok(Math.abs(satEff(0.05, 1.10) - 1.025) < 1e-6, '暗部只保留 25% 提升');
  assert.ok(Math.abs(satEff(0.35, 1.10) - 1.0625) < 1e-6, '中调约 62.5%');
  assert.ok(Math.abs(satEff(0.70, 1.10) - 1.10) < 1e-6, '高光给满');
  assert.ok(satEff(0.05, 0.80) < 1.0 && satEff(0.05, 0.80) >= 0.95 - 1e-9,
    '调低饱和时暗部也降一部分，不能锚死在 1.0');

  const popup = read('src/popup/popup.js');
  assert.match(popup, /HdrToneMath\.resolveTargets\(cur\.bt2446a \|\| \{\}, hdrCanvas\)/,
    'M7: 必须显示反解后的收敛值，而非用户设定值');
  assert.match(popup, /diagCurve: document\.getElementById\('diag-curve'\)/);
  assert.match(read('src/popup/popup.html'), /id="diag-curve"/);
  const zh = JSON.parse(read('_locales/zh_CN/messages.json'));
  const en = JSON.parse(read('_locales/en/messages.json'));
  for (const k of ['diagCurve', 'diagCurveValue', 'diagCurvePower']) {
    assert.ok(zh[k] && en[k], '语言包缺少 ' + k);
  }
});

test('1.3.18 行为：LUT 幂采样 γ=1.4 暗部加密，查表端与生成端一致', () => {
  const tm = read('src/shared/tone-math.js');
  const shader = read('src/content/shaders.js');

  assert.match(tm, /const LUT_GAMMA = 1\.4;/, 'γ 必须是实测最优的 1.4');
  assert.match(tm, /const x = Math\.pow\(i \/ \(n - 1\), LUT_GAMMA\)/, '生成端必须幂采样');
  assert.match(tm, /return 'L' \+ DUAL_ROWS \+ '\|g' \+ LUT_GAMMA \+ '\|'/,
    '指纹必须含 γ，否则改 γ 不会重建 LUT');
  assert.match(tm, /LUT_GAMMA: LUT_GAMMA/, '必须导出给 shader 使用');

  assert.match(shader, /const LUT_GAMMA = \(typeof HdrToneMath !== 'undefined' && HdrToneMath\.LUT_GAMMA\) \|\| 1\.4/);
  assert.match(shader, /const LUT_INV_GAMMA = \(1 \/ LUT_GAMMA\)\.toFixed\(7\)/);
  // 1.3.20：lutU 从 JS 模板内联改为 WGSL 共用函数 lutIndex，与 M1 的 sdrSoftKnee 同构
  assert.match(shader, /const lutUFn = `/);
  assert.match(shader, /fn lutIndex\(x: f32\) -> f32 \{\s*return pow\(max\(x, 0\.0\), \$\{LUT_INV_GAMMA\}\);/);
  assert.match(shader, /\$\{lutUFn\}/, 'lutIndex 必须注入 commonFunctions');
  assert.ok(!/lutU\(/.test(shader), '不得残留 JS 模板辅助 lutU');
  const count = (shader.match(/let u = \(lutIndex\(/g) || []).length;
  assert.equal(count, 4, '四处 LUT 查表必须全部调用 lutIndex，漏一处就整条曲线错位');

  // 行为验证：暗部采样格数确实增加，生成与查表互为逆函数
  const gamma = 1.4;
  const darkCells = Math.round(Math.pow(0.1, 1 / gamma) * 255);
  const brightCells = Math.round((1 - Math.pow(0.9, 1 / gamma)) * 255);
  assert.ok(darkCells >= 45, '暗部 0~0.1 至少 45 格（原 26 格）');
  assert.ok(brightCells >= 15, '高光 0.9~1 仍保留至少 15 格，不能牺牲过多');
  const x = 0.07;
  const u = Math.pow(x, 1 / gamma);
  const back = Math.pow(u, gamma);
  assert.ok(Math.abs(back - x) < 1e-9, '生成端与查表端必须互逆');
});

test('1.3.19 行为：高光软膝 knee=0.93/0.08，三处消费点共用同一组常量', () => {
  const tm = read('src/shared/tone-math.js');
  const shader = read('src/content/shaders.js');

  assert.match(tm, /const SDR_KNEE = 0\.93;/);
  assert.match(tm, /const SDR_KNEE_WIDTH = 0\.08;/);
  assert.match(tm, /const x = \(out - SDR_KNEE\) \/ SDR_KNEE_WIDTH/);
  assert.match(tm, /SDR_KNEE: SDR_KNEE,[\s\S]{0,80}SDR_KNEE_WIDTH: SDR_KNEE_WIDTH/);

  assert.match(shader, /const SDR_KNEE = \(typeof HdrToneMath !== 'undefined' && HdrToneMath\.SDR_KNEE\) \|\| 0\.93/);
  assert.match(shader, /const SDR_KNEE_WIDTH = \(typeof HdrToneMath !== 'undefined' && HdrToneMath\.SDR_KNEE_WIDTH\) \|\| 0\.08/);
  assert.match(shader, /\$\{sdrKneeFn\}/, 'sdrKnee 函数必须注入 commonFunctions');
  const calls = (shader.match(/sdrSoftKnee\(/g) || []).length;
  assert.ok(calls >= 3, 'toneAt 与 compressSDRHeadroom 都必须调用共用软膝（含定义共 3 处）');
  assert.ok(!/let knee = 0\.95/.test(shader), '不得残留旧软膝常量');

  // 行为验证：末端斜率翻倍，白点几乎不变
  const knee = 0.93, width = 0.08;
  const kneeAt = (l) => l <= knee ? l : knee + width * ((l - knee) / width) / (1 + (l - knee) / width);
  const Lwhite = 1.25;
  const white = kneeAt(Lwhite);
  assert.ok(white >= 0.985 && Math.abs(white - 0.993) < 0.01, '白点必须守在 0.99 附近');
  const slopeNew = (kneeAt(Lwhite) - kneeAt(Lwhite - 1e-4)) / 1e-4;
  const oldKnee = (l) => l <= 0.95 ? l : 0.95 + 0.05 * ((l - 0.95) / 0.05) / (1 + (l - 0.95) / 0.05);
  const slopeOld = (oldKnee(Lwhite) - oldKnee(Lwhite - 1e-4)) / 1e-4;
  assert.ok(slopeNew > slopeOld * 1.8, '末端斜率至少翻倍');
});

test('1.3.21 行为：3/4 层探针为绝对 1 源像素，细纹理通带不随半径漂移', () => {
  const shader = read('src/content/shaders.js');
  assert.match(shader, /probeRadiusPx: 1\.0,/, '探针半径必须是绝对像素');
  assert.doesNotMatch(shader, /probeScale/, '旧的比例尺度必须彻底移除，防止两套口径并存');
  assert.match(shader, /\$\{wgslNum\(DETAIL\.probeRadiusPx\)\} \/ max\(uniforms\.dualLayerRadius, 1\.0\)/);

  // 行为：computeLocalBase 内部 r = max(radius,1) × radiusScale，
  // 代入 radiusScale = probeRadiusPx / max(radius,1) 后必须恒等于 probeRadiusPx。
  const probePx = 1.0;
  for (const radius of [1, 4, 6, 8, 12, 20]) {
    const scale = probePx / Math.max(radius, 1.0);
    const r = Math.max(radius, 1.0) * scale;
    assert.ok(Math.abs(r - probePx) < 1e-12, 'radius=' + radius + ' 时探针半径漂移到 ' + r);
  }

  // 细纹理通带由 1px 探针的环几何决定，与半径无关。
  // 1.3.23 扫频实测：3/4 层的贡献集中在 T=3–6px，r=12 与 r=4 的实测值逐位相同；
  // T=8 只剩 1.05。1.3.14 写的「3–15px」是核的理论上沿，实测上沿没有那么远。
  assert.equal(probePx, 1.0);
  const oldBandAt12 = [3, 15].map((k) => k * 0.25 * 12);
  assert.ok(oldBandAt12[0] > 3, '旧口径下沿必须高于 3px，否则这条回归没有意义');
  assert.ok(oldBandAt12[0] <= 9 + 1e-9, '旧口径下沿应约为 9px');

  // UI 必须说明细纹理通带与半径无关，且区间与扫频实测一致
  assert.match(read('src/popup/popup.js'), /3–6px 细节（不随半径变化）/);
  const html = read('src/popup/popup.html');
  assert.match(html, /不随「局部半径」缩放/);
  assert.match(html, /1 源像素/);
});

test('1.3.22 行为：高光软肩收敛为单一 C1 实现，HDR 源不再内联同形公式', () => {
  const shader = read('src/content/shaders.js');
  // 只看代码、不看注释：注释里会引用旧公式做对照，不能误判成「还留着两套实现」
  const code = shader.replace(/^\s*\/\/.*$/gm, '');

  // ---- 结构：只有一份软肩实现，两条路径都通过它 ----
  assert.match(shader, /const HDR_SRC_SDR_KNEE = 0\.8;/, 'HDR 源软肩膝点必须是具名常量');
  assert.match(shader, /const HDR_SRC_SDR_KNEE_WIDTH = 0\.2;/);
  assert.match(shader, /fn softShoulder\(t: f32, knee: f32, width: f32\) -> f32 \{/);
  assert.match(shader, /fn sdrSoftKnee\(t: f32\) -> f32 \{\s*return softShoulder\(t, \$\{wgslNum\(SDR_KNEE\)\}/);
  assert.match(shader, /fn displayPeakShoulder\(l: f32, peakRatio: f32\) -> f32 \{/);

  // 旧的逐通道内联肩部必须彻底消失：只要还留着 `0.8 + 0.2 *` 就说明有两套实现
  assert.doesNotMatch(code, /0\.8 \+ 0\.2 \*/, 'HDR 源不得再内联肩部公式');

  // ---- 行为：softShoulder 在膝点 C1 连续，渐近 knee+width，且单调 ----
  const knee = 0.8, width = 0.2;
  const f = (t) => (t <= knee || width <= 1e-6) ? t : knee + width * ((t - knee) / width) / (1 + (t - knee) / width);
  const h = 1e-4;
  const slopeLeft = (f(knee) - f(knee - h)) / h;
  const slopeRight = (f(knee + h) - f(knee)) / h;
  assert.ok(Math.abs(slopeLeft - 1) < 1e-3, '膝点左侧斜率必须为 1（原样通过）');
  assert.ok(Math.abs(slopeRight - 1) < 1e-2, '膝点右侧斜率必须连续，实测 ' + slopeRight.toFixed(4));

  // 旧实现拿 knee 当分母：x=(l-knee)/knee，斜率在膝点从 1 掉到 width/knee
  const legacy = (t) => t <= knee ? t : knee + width * ((t - knee) / knee) / (1 + (t - knee) / knee);
  const legacySlope = (legacy(knee + h) - legacy(knee)) / h;
  assert.ok(Math.abs(legacySlope - width / knee) < 1e-2, '旧实现斜率应为 0.25');
  assert.ok(legacySlope < 0.3, '旧实现的折点必须被这条回归抓住，否则断言没有意义');

  assert.ok(Math.abs(f(1e6) - (knee + width)) < 1e-6, '必须渐近 knee+width');
  let prev = -Infinity;
  for (let t = 0; t <= 5; t += 0.001) {
    const v = f(t);
    assert.ok(v >= prev - 1e-12, '软肩必须单调递增，t=' + t.toFixed(3));
    prev = v;
  }

  // ---- 行为：实测点对得上 —— l=1.105（244 nits / 220 参考白）走新式得 0.9208，
  //      旧式得 0.8552。这正是基线里 hdrsrc-sdr 档 +0.031 的来源。 ----
  const l = 1.105;
  assert.ok(Math.abs(f(l) - 0.9208) < 5e-4, '新式输出实测应约 0.921');
  assert.ok(Math.abs(legacy(l) - 0.8552) < 5e-4, '旧式输出实测应约 0.855');
  assert.ok(f(l) > legacy(l), 'C1 形式在高光段必然高于带折点的旧式');
});

test('1.3.22 行为：applyColorPipeline 不再保留未被读取的形参', () => {
  const shader = read('src/content/shaders.js');
  assert.match(shader, /fn applyColorPipeline\(color: vec3<f32>, toneBase: f32\) -> vec3<f32> \{/);

  // 行为：形参列表必须只有 color + toneBase 两个；历史上是四个，其中 coords/base 从未被读
  const sig = shader.match(/fn applyColorPipeline\(([^)]*)\)/);
  assert.ok(sig, '必须找得到签名');
  const params = sig[1].split(',').map((s) => s.trim()).filter(Boolean);
  assert.equal(params.length, 2, '形参个数必须是 2，实际 ' + params.length + '：' + sig[1]);

  // 行为：所有调用点都必须只传 2 个实参
  const calls = shader.match(/applyColorPipeline\((?!color:)[^;]*\)/g) || [];
  assert.ok(calls.length >= 2, '视频与图片两处调用都要在');
  for (const c of calls) {
    const inner = c.slice(c.indexOf('(') + 1, c.lastIndexOf(')'));
    const args = inner.split(',').map((s) => s.trim()).filter(Boolean);
    assert.equal(args.length, 2, '调用点实参个数必须是 2：' + c);
  }
  assert.doesNotMatch(shader, /applyColorPipeline\([^)]*position\.xy/, 'coords 实参必须已删除');
});

test('1.3.23 行为：扫频锁相在已知正弦上返回正确的基波与 RMS', () => {
  const src = read('tools/baseline.js');
  const at = src.indexOf('function lockStats(rgb, w, y0, y1, T) {');
  assert.ok(at > 0, '必须找得到 lockStats');
  const end = src.indexOf('\n}', at) + 2;
  const fnText = src.slice(at, end);
  assert.ok(fnText.length > 200 && fnText.length < 2000, '抽出的函数体长度异常：' + fnText.length);

  const vm2 = require('vm');
  const ctx = { Math };
  vm2.createContext(ctx);
  vm2.runInContext(fnText + '\nthis.fn = lockStats;', ctx);
  const lockStats = ctx.fn;

  // 构造一个 96×48 的纯正弦：0.5 + 0.1·sin(2πx/T)，沿 y 恒定
  const build = (T) => {
    const w = 96, h = 48;
    const a = new Float32Array(w * h * 3);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        a[(y * w + x) * 3] = 0.5 + 0.1 * Math.sin((2 * Math.PI * x) / T);
      }
    }
    return a;
  };

  for (const T of [3, 4, 5, 8, 12, 16]) {
    const [amp, rms] = lockStats(build(T), 96, 16, 32, T);
    assert.ok(Math.abs(amp - 0.1) < 2e-3, 'T=' + T + ' 基波应为 0.100，实测 ' + amp.toFixed(5));
    // 正弦的 RMS = 幅度/√2；测量窗是整数个周期，均值恰好为 0.5
    assert.ok(Math.abs(rms - 0.1 / Math.SQRT2) < 2e-3, 'T=' + T + ' RMS 应为 0.0707，实测 ' + rms.toFixed(5));
  }

  // 反例：平坦画面必须给出 0 —— 否则「塌陷」判据会把正常画面也标成异常
  const flat = new Float32Array(96 * 48 * 3).fill(0.5);
  const [fa, fr] = lockStats(flat, 96, 16, 32, 8);
  assert.ok(fa < 1e-6 && fr < 1e-6, '平坦画面必须读出 0，实测 ' + fa + ' / ' + fr);
});

test('1.3.23 行为：扫频周期表排除奈奎斯特退化点，曲线量程覆盖实测峰值', () => {
  const src = read('tools/baseline.js');

  // T=2 时 sin(πx) 在整数像素上恒为 0 —— 整条带是平的，测出来是垃圾数据
  assert.doesNotMatch(src, /const BAND_TS = \[2,/, '周期表不得含 T=2');
  assert.match(src, /const BAND_TS = \[3, 4, 5, 6, 8, 10, 12, 14, 16, 20, 24, 32, 48\];/);

  // 实测峰值 2.60（detail 0.5→1.0 的幅度比），量程必须留出余量，
  // 否则曲线会被画到框外 —— 这正是第一版图的缺陷
  const ym = src.match(/const yMax = ([\d.]+);/);
  assert.ok(ym, '必须找得到 yMax');
  assert.ok(parseFloat(ym[1]) >= 2.7, 'yMax 必须覆盖实测 2.60，实际 ' + ym[1]);

  // 图必须有 1.00 基准线：没有它，读者无法判断「1.2 算有效还是无效」
  assert.match(src, /1\.00 = 滑块无效/);
});

test('1.3.23 行为：压缩退化场景必须确定性，否则开/关对比毫无意义', () => {
  const src = read('tools/baseline.js');

  // 三个场景都在
  assert.match(src, /id: 'noise-flat'/);
  assert.match(src, /id: 'noise-block'/);
  assert.match(src, /id: 'noise-ring'/);

  // 振铃场景必须自带 roi：含硬边的测量窗会被 180 码值的阶跃淹没，
  // 第一版就是因此测出「比值全 1.0」的假结论
  const ringAt = src.indexOf("id: 'noise-ring'");
  const ringBlock = src.slice(ringAt, ringAt + 400);
  assert.match(ringBlock, /roi: \[34, 46, 16, 80\]/, '振铃场景必须有独立测量窗');

  // 噪声必须由坐标直接算出（无状态），且锁定同一个 hash 常量：
  // 换成 Math.random() 会让两次渲染的噪声不同，比值恒为 1
  assert.match(src, /x \* 374761393 \+ y \* 668265263/, '必须用坐标哈希，不能用 Math.random');
  assert.doesNotMatch(src, /Math\.random/, '不得出现 Math.random');
  assert.match(src, /\(n \^ \(n >> 16\)\) >>> 0/, '必须收成无符号 32 位');

  // 行为：照源码里的公式实现一遍，验证它确实是确定性的、且有足够的取值分布
  const vm2 = require('vm');
  const ctx = { Math };
  vm2.createContext(ctx);
  vm2.runInContext(
    'this.f = function (x, y) { var n = x * 374761393 + y * 668265263;' +
    ' n = (n ^ (n >> 13)) * 1274126177; n = (n ^ (n >> 16)) >>> 0;' +
    ' return 128 + (n / 4294967295 - 0.5) * 4; };',
    ctx
  );
  const f = ctx.f;
  assert.equal(f(37, 41), f(37, 41), '同一坐标必须给出同一个值');
  assert.notEqual(f(37, 41), f(38, 41), '相邻坐标必须不同，否则是一条平线');

  const vals = new Set();
  let mn = Infinity, mx = -Infinity;
  for (let y = 0; y < 96; y++) {
    for (let x = 0; x < 96; x++) {
      const v = f(x, y);
      vals.add(v.toFixed(6));
      if (v < mn) mn = v;
      if (v > mx) mx = v;
    }
  }
  // 32 位哈希投影到 9216 个坐标上会有极少量碰撞（实测 27 个，0.3%），
  // 这不是缺陷；要防的是「大面积为常数」那种周期塌陷
  assert.ok(vals.size > 9000, '不同取值应超过 9000 个，实际 ' + vals.size);
  assert.ok(mn >= 126 && mx <= 130, '值域必须是 128±2，实际 ' + mn.toFixed(3) + '~' + mx.toFixed(3));
});

test('1.3.23 行为：噪声判据只在真正放大时报警', () => {
  // 1.3.32：改用 baseline.js 导出的真实判据与真实预算。原先测试自己写了
  // `v => v > 2`，把 baseline 的预算改成 100 也照样绿灯。
  const { NOISE_SCENES, exceedsNoiseBudget } = require(path.join(ROOT, 'tools/baseline.js'));
  const flat = NOISE_SCENES.find((s) => s.id === 'noise-flat');
  assert.ok(flat && flat.budget, '缺少 noise-flat 的真实预算');
  assert.equal(exceedsNoiseBudget(flat.budget.rms - 0.01, 0, flat.budget), false, '预算内不报警');
  assert.equal(exceedsNoiseBudget(flat.budget.rms + 0.01, 0, flat.budget), true, '超 RMS 预算必须报警');
  assert.equal(exceedsNoiseBudget(0, 0, flat.budget), false, '无放大不报警');
  assert.equal(exceedsNoiseBudget(null, null, flat.budget), false, '无基准时不误报');
  // 实测数据点：r=12 的 3 层在平坦区是 5.38 倍，必须落在报警侧
  assert.equal(exceedsNoiseBudget(5.38, 0, flat.budget), true);
});

test('1.3.24 行为：base 保底权重按环样本极差门控，硬边不混、低对比纹理全混', () => {
  const shader = read('src/content/shaders.js');

  // base 与极差同源返回，两个实现都要改；只改一个会让 deband 开关改变行为
  assert.match(shader, /struct BaseSample \{\s*luma: f32,\s*spread: f32,?\s*\}/);
  assert.match(shader, /fn computeLocalBase\([^)]*\) -> BaseSample/);
  assert.match(shader, /fn baseFromRing12\([^)]*\) -> BaseSample/);

  // 极差必须取全部 9 个样本（含中心）——只统计被双边保留的那些，就看不见被拒掉的异侧，
  // 那正是门控要抓的东西
  const at = shader.indexOf('fn computeLocalBaseFromCenter(');
  const body = shader.slice(at, shader.indexOf('fn cascadeExtraDetail(', at));
  assert.match(body, /hi = max\([\s\S]{0,160}?Lc\);/);
  assert.match(body, /lo = min\([\s\S]{0,160}?Lc\);/);
  assert.match(body, /return BaseSample\(acc \/ wsum, hi - lo\);/);
  // 1.3.26 / O2：主 base 走薄包装且 wantSpread=true；探针传中心且 false
  assert.match(shader, /fn computeLocalBase\(uv: vec2<f32>, radiusScale: f32, sigma: f32\) -> BaseSample \{[\s\S]{0,200}?textureSampleBaseClampToEdge\([^)]*uv\)\.rgb, true\)/);
  assert.match(shader, /fn computeLocalBaseFromCenter\([^)]*centerRGB: vec3<f32>, wantSpread: bool\) -> BaseSample/);
  assert.match(body, /if \(wantSpread\) \{[\s\S]{0,240}?hi = max\([\s\S]{0,160}?lo = min\(/);
  // 探针本体不再自己采中心，中心由调用方采一次后传入
  const cascadeAt = shader.indexOf('fn cascadeExtraDetail(');
  const cascade = shader.slice(cascadeAt, shader.indexOf('const videoFragment', cascadeAt));
  assert.doesNotMatch(cascade, /textureSampleBaseClampToEdge/);

  // 混入源必须是 deband/CAS 之后的 color：用 rawColor 会把去噪成果倒回 base
  assert.match(shader, /dualBase = mix\(dualBase, luminance\(color\) \* uniforms\.exposureMultiplier, mixW\);/);
  assert.doesNotMatch(shader, /dualBase = mix\(dualBase, luminance\(rawColor\)/);

  // 3/4 层探针保持纯邻域平均 —— 它的 high-pass 全靠这个，不能被保底权重污染
  assert.match(shader, /computeLocalBaseFromCenter\(uv, \$\{wgslNum\(DETAIL\.layer2ProbeScale\)\}, \$\{wgslNum\(DETAIL\.probeSigma\)\}, centerRGB, false\)\.luma/);
  assert.match(shader, /computeLocalBaseFromCenter\(uv, \$\{wgslNum\(DETAIL\.probeRadiusPx\)\} \/ max\(uniforms\.dualLayerRadius, 1\.0\), \$\{wgslNum\(DETAIL\.probeSigma\)\}, centerRGB, false\)\.luma/);

  // 行为：复现 WGSL 的 smoothstep 门控，验证三类场景的权重
  const num = (k) => Number(shader.match(new RegExp(k + ': ([\\d.]+)'))[1]);
  const alpha = num('baseCenterMix');
  const e0 = num('baseMixSpreadLo');
  const e1 = num('baseMixSpreadHi');
  assert.ok(alpha > 0.3 && alpha <= 0.6, '保底权重应在 0.3~0.6，太小修不动塌陷');
  const smooth = (a, b, x) => {
    const t = Math.min(Math.max((x - a) / (b - a), 0), 1);
    return t * t * (3 - 2 * t);
  };
  const mixW = (spread) => alpha * (1 - smooth(e0, e1, spread));

  // hud-edge 40/220：极差 180 码值 → 一点都不许混，否则硬边跟着 deband 漂
  assert.equal(mixW(180 / 255), 0);
  // sat-bands 色带边界（绿 0.715 / 青 0.444）：极差 0.27 → 几乎不混（实测差 18 → 1.5 码值）
  assert.ok(mixW(0.27) < 0.12, '色带边界的残留权重应 < 0.12，否则边界会出现亮线');
  // mid-8px（±25 码值，环上极差约 50 码值）：必须拿到接近全量的保底
  assert.ok(mixW(50 / 255) > alpha * 0.95, '低对比纹理要吃到全量保底，否则塌陷修不回来');
  // 平坦区极差 0
  assert.equal(mixW(0), alpha);
});

test('1.3.27 / O5：1:1 时探针中心复用 rawColor，多点缩采样时仍单独采', () => {
  const shaders = read('src/content/shaders.js');

  // rawColor 必须是 var：帧混合路径需要重新赋值（阶段 4）
  assert.match(shaders, /var rawColor = sampleVideoBase\(uv, sampleRatio\);/);
  assert.doesNotMatch(shaders, /let rawColor = sampleVideoBase/);

  // 倍率必须先算出来
  const atRatio = shaders.indexOf('let sampleRatio = sampleScaleRatio();');
  const atColor = shaders.indexOf('var rawColor = sampleVideoBase(uv, sampleRatio);');
  assert.ok(atRatio > 0 && atColor > atRatio, 'sampleRatio 必须在 rawColor 之前求值');

  // 复用的前提：ratio<1.5 分支与探针中心是同一次点采样
  const baseFn = shaders.slice(shaders.indexOf('fn sampleVideoBase'),
    shaders.indexOf('fn sampleRingWithStats'));
  const branch = baseFn.slice(baseFn.indexOf('ratio < 1.5'), baseFn.indexOf('ratio < 2.5'));
  assert.match(branch, /return textureSampleBaseClampToEdge\(videoTexture, videoSampler, uv\)\.rgb;/,
    'ratio<1.5 分支必须是一次点采样，否则复用 rawColor 会改变探针中心');
  assert.equal((branch.match(/textureSampleBaseClampToEdge/g) || []).length, 1,
    '1:1 分支只能有 1 次采样');

  // 多点缩采样时 rawColor 是平均值，不能顶替点采样
  const probe = shaders.slice(shaders.indexOf('if (uniforms.dualLayerDetail != 0.0'),
    shaders.indexOf('color = applyColorPipeline(color, dualBase);'));
  assert.match(probe, /var probeCenter = rawColor;/);
  assert.match(probe,
    /if \(sampleRatio >= 1\.5\) \{\s*probeCenter = textureSampleBaseClampToEdge\(videoTexture, videoSampler, uv\)\.rgb;/,
    'ratio≥1.5 必须单独采一次点采样兜底');
});

test('1.3.27：每帧临时对象复用，且 destroy 释放自建的全部 GPU 资源', () => {
  const renderers = readRenderers();

  // 渲染描述符必须复用：内联字面量会让每帧多建 3 个对象，
  // 而 beginRenderPass 不保留引用，共享同一个是安全的
  // （图片渲染器只画一次，不在这条约束内 —— 所以只检查视频的 _renderFrame）
  const frameFn = renderers.slice(renderers.indexOf('  _renderFrame() {'),
    renderers.indexOf('  stopRendering() {'));
  assert.match(frameFn, /passDesc\.colorAttachments\[0\]\.view = textureView;/);
  assert.match(frameFn, /const renderPass = commandEncoder\.beginRenderPass\(passDesc\);/);
  assert.doesNotMatch(frameFn,
    /beginRenderPass\(\{\s*colorAttachments:[\s\S]{0,80}?view: textureView/,
    '每帧新建描述符字面量 —— 回归了');

  // _uniformExtra 的返回值没有跨帧持有者，可以复用；_getTargetSize 有，必须每次新建
  const extraFn = renderers.slice(renderers.indexOf('  _uniformExtra() {'),
    renderers.indexOf('  _updateUniformBuffer(force = false) {'));
  assert.match(extraFn, /const x = this\._uniformExtraOut \|\| \(this\._uniformExtraOut = \{\}\);/);
  assert.match(extraFn, /x\.sourceTexelWidth = srcW > 0 \? 1 \/ srcW : 0;/);
  assert.doesNotMatch(extraFn, /return \{/, '_uniformExtra 不应再返回字面量');
  // 反向：_getTargetSize 的返回值被测试与快照路径跨调用持有，不能复用
  const sizeFn = renderers.slice(renderers.indexOf('  _getTargetSize() {'),
    renderers.indexOf('  _requestRepaint() {'));
  assert.match(sizeFn, /return \{ width: srcW, height: srcH \};/,
    '_getTargetSize 必须每次新建 —— 调用方会持有上一个结果做对比');

  // 共享资源 destroy 必须覆盖自己创建的每个 GPU 对象
  const shared = read('src/content/shared-resources.js');
  const destroyFn = shared.slice(shared.indexOf('  destroy() {'),
    shared.indexOf('class SharedImageResources'));
  assert.match(destroyFn, /this\._probeTexture\?\.destroy\(\)/,
    '探测纹理由本类创建，destroy 里漏了就会在 device 重建时留下孤儿纹理');
  assert.match(destroyFn, /this\._probeReadback\?\.destroy\(\)/);
  assert.match(destroyFn, /this\.toneLut\?\.destroy\(\)/);
});

// ---------- 推荐输入：亮度回退与余量档位 ----------

test('推荐回退：显式输入优先，缺失时依次退回设置与默认值', () => {
  const base = S.normalizeSettings({ hdrPeakNits: 1400, sdrSliderPercent: 60 });

  // 两个都显式合法 → 全部采用，不触发任何回退
  const explicit = S.resolveRecommendation(base, 1000, 35);
  assert.equal(explicit.ok, true);
  assert.equal(explicit.luminance.source, 'explicit');
  assert.deepEqual(Array.from(explicit.luminance.fallbackFields), []);
  assert.equal(explicit.peak, 1000);
  assert.equal(explicit.sdrPercent, 35);
  assert.equal(explicit.nits, 220);

  // 只缺亮度 → 用设置里的 60%，峰值仍用显式值
  const pctFromSettings = S.resolveRecommendation(base, 1000);
  assert.equal(pctFromSettings.luminance.source, 'settings');
  assert.deepEqual(Array.from(pctFromSettings.luminance.fallbackFields), ['sdrPercent']);
  assert.equal(pctFromSettings.peak, 1000);
  assert.equal(pctFromSettings.sdrPercent, 60);
  assert.equal(pctFromSettings.nits, 320);

  // 两个都缺 → 全取设置值
  const fromSettings = S.resolveRecommendation(base);
  assert.equal(fromSettings.luminance.source, 'settings');
  assert.equal(fromSettings.peak, 1400);
  assert.equal(fromSettings.sdrPercent, 60);
  assert.equal(fromSettings.nits, 320);

  // 设置里也没有 → schema 默认 1000 / 35，结果必须与原推荐逻辑逐位一致
  const fallback = S.resolveRecommendation({});
  const original = S.recommendedTargets(1000, 35);
  assert.equal(fallback.luminance.source, 'default');
  assert.deepEqual(Array.from(fallback.luminance.fallbackFields), ['peakNits', 'sdrPercent']);
  for (const key of ['nits', 'headroom', 'available', 'targetWhite',
    'highlightCeiling', 'outputGain']) {
    assert.equal(fallback[key], original[key], key + ' 必须与原推荐逻辑一致');
  }
});

test('推荐回退：异常亮度 / 峰值被纠正，而不是让整份推荐失败', () => {
  const base = S.normalizeSettings({ hdrPeakNits: 1000, sdrSliderPercent: 35 });

  // 亮度侧的异常一律回退到设置里的 35，且不改变 ok
  for (const bad of [NaN, Infinity, -Infinity, '35', 35.5, -1, 101, null, undefined]) {
    const r = S.resolveRecommendation(base, 1000, bad);
    assert.equal(r.ok, true, String(bad) + ' 不应让推荐失败');
    assert.equal(r.sdrPercent, 35, String(bad) + ' 应回退到设置里的 35');
    assert.deepEqual(Array.from(r.luminance.fallbackFields), ['sdrPercent']);
  }

  // 峰值侧的异常同样回退：401 不是 50 的倍数，不得进入公式
  const badPeak = S.resolveRecommendation(base, 401, 35);
  assert.equal(badPeak.ok, true);
  assert.equal(badPeak.peak, 1000, '401 不是 step 的倍数，应回退到设置值');
  assert.equal(badPeak.luminance.source, 'settings');
  assert.deepEqual(Array.from(badPeak.luminance.fallbackFields), ['peakNits']);

  // 回退只发生在推荐层：严格校验函数 recommendedTargets 仍然拒绝非法输入
  assert.equal(S.recommendedTargets(401, 35).ok, false,
    'recommendedTargets 是表单校验层，不得放宽');
});

test('余量档位：阈值直接取推荐公式的断点，不是另立口径', () => {
  assert.equal(S.marginBandOf(0.5), 'tight');
  assert.equal(S.marginBandOf(1.049), 'tight');
  assert.equal(S.marginBandOf(1.05), 'limited');
  assert.equal(S.marginBandOf(1.399), 'limited');
  assert.equal(S.marginBandOf(1.4), 'ample');
  assert.equal(S.marginBandOf(9.09), 'ample');
  assert.equal(S.marginBandOf(NaN), 'tight', '非有限值按最保守档处理');

  // 档位必须能解释公式的实际行为，否则这层就是装饰
  const tight = S.recommendedTargets(400, 90);      // 参考白 440 → 余量 0.91
  assert.equal(S.marginBandOf(tight.headroom), 'tight');
  assert.equal(tight.outputGain, 1.0, '紧张档的增益必须已降到 1.00');

  const limited = S.recommendedTargets(400, 70);    // 参考白 360 → 余量 1.11
  assert.equal(S.marginBandOf(limited.headroom), 'limited');
  assert.equal(limited.tuned.targetWhite, true, '受限档的白点必须已被压');

  const ample = S.recommendedTargets(1000, 35);     // 余量 4.55
  assert.equal(S.marginBandOf(ample.headroom), 'ample');
  assert.equal(ample.tuned.targetWhite, false);
  assert.equal(ample.tuned.outputGain, false);
});

test('亮度只影响三项渲染量，不触碰源域的纹理参数', () => {
  const src = S.normalizeSettings({});
  // 峰值固定 400，只让参考白从 120 变到 440：
  //   暗屏余量 3.33 → 白点取满 1.40；亮屏余量 0.91 → 白点被压到 0.91
  const dim = S.computeRecommended(src, 400, 10);
  const bright = S.computeRecommended(src, 400, 90);
  assert.equal(dim.ok, true);
  assert.equal(bright.ok, true);
  assert.equal(dim.next.bt2446a.targetWhite, 1.4);
  assert.equal(bright.next.bt2446a.targetWhite, 1.0,
    '参考白升到 440 后白点必须被余量压到下限（available 的地板是 1.0）');

  // 这三项是亮度唯一的作用面
  assert.notEqual(dim.next.highlightCeiling, bright.next.highlightCeiling);
  assert.notEqual(dim.next.outputGain, bright.next.outputGain);

  // 纹理与取帧参数在源域工作，与屏幕绝对亮度没有物理关系，不得随亮度漂移
  for (const key of ['dualLayer', 'deband', 'sharpen']) {
    assert.deepEqual(dim.next[key], bright.next[key], key + ' 不应随亮度变化');
  }
  for (const key of ['mappingMode', 'capturePath', 'canvasMode', 'hdrSourceMode']) {
    assert.equal(dim.next[key], bright.next[key], key + ' 不应随亮度变化');
  }
});

test('应用推荐：亮度缺失时回退而不是整份失败', () => {
  const src = S.normalizeSettings({ hdrPeakNits: 1000, sdrSliderPercent: 35 });

  const fallback = S.computeRecommended(src);
  assert.equal(fallback.ok, true, '缺亮度不应让推荐整体失败');
  assert.equal(fallback.luminance.source, 'settings');

  // 显式给同样的值时，结果必须与回退一致（除时间戳外逐项相同）
  const explicit = S.computeRecommended(src, 1000, 35);
  assert.equal(explicit.luminance.source, 'explicit');
  for (const key of ['hdrPeakNits', 'sdrSliderPercent', 'highlightCeiling', 'outputGain']) {
    assert.equal(fallback.next[key], explicit.next[key], key + ' 回退与显式应同值');
  }
  assert.deepEqual(fallback.next.bt2446a, explicit.next.bt2446a);
  assert.equal(fallback.luminance.band, 'ample');
});

test('推荐弹窗：峰值必填，亮度留空按当前设置预览并标注来源', () => {
  const start = fnAt(popup, 'updateRecommendedPreview');
  const end = fnAt(popup, 'openRecommendedDialog');
  assert.ok(start > 0 && end > start);
  const block = popup.slice(start, end);

  // 只有峰值是硬性前提；不能退回「两个都必须填」的旧写法
  assert.match(block, /if \(!peakRaw\) \{/);
  assert.equal(/if \(!peakRaw \|\| !sdrRaw\)/.test(block), false,
    '亮度留空必须能预览，否则回退路径在界面上不可见');
  assert.match(block, /const sdrValue = sdrUsable \? sdrNumber : pctInSettings;/);
  assert.match(block, /settings\.sdrSliderPercent \?\? 35/,
    '回退值取当前设置，不是写死 35 —— 否则预览与真实设置不符');
  // 回退时必须说出来，静默替换会让用户以为填的值生效了
  assert.match(block, /recommendedSdrFallback/);
  assert.match(block, /HDRSettings\.marginBandOf\(plan\.headroom\)/);
});

// ---------- 数值校验：格式 / 类型 / 范围 / 步长（1.3.29 合并为单一实现） ----------

test('校验行为：输入解析只接受十进制整数文本，指数与十六进制算格式错误', () => {
  // 合法：可有符号、可有首尾空白
  for (const [input, want] of [['1000', 1000], [' 1000 ', 1000], ['+1000', 1000],
    ['-50', -50], ['0', 0]]) {
    assert.equal(S.parseIntInput(input), want, JSON.stringify(input));
  }
  // 非法：Number() 会放过前三个，但它们在滑杆上都不是有效表达 ——
  // 读数看着都是 1000，一个带指数、一个带十六进制、一个带被丢弃的小数位。
  for (const bad of ['1e3', '0x3E8', '1000.0', '', '  ', '12abc', '1,000',
    'Infinity', 'NaN', '--1', '1 000']) {
    assert.equal(S.parseIntInput(bad), null, JSON.stringify(bad) + ' 应判为格式错误');
  }
  // 类型化输入：整数直通，小数与特殊值拒绝
  assert.equal(S.parseIntInput(1000), 1000);
  assert.equal(S.parseIntInput(1000.5), null);
  assert.equal(S.parseIntInput(NaN), null);
  assert.equal(S.parseIntInput(Infinity), null);
  for (const bad of [null, undefined, {}, [], true]) {
    assert.equal(S.parseIntInput(bad), null, String(bad) + ' 不是数值输入');
  }
  // 超过 2^53 的整数在 Number 里会静默丢精度，必须拦在格式层
  assert.equal(S.parseIntInput('9007199254740993'), null);
});

test('校验行为：错误码与字段一一对应，判定顺序是类型 → 范围 → 步长', () => {
  const pick = (r) => ({ ok: r.ok, code: r.code, field: r.field });

  assert.deepEqual(pick(S.validatePeakNits(1000)), { ok: true, code: 'ok', field: null });
  assert.equal(S.validatePeakNits(1000).value, 1000);
  // 字符串即使内容是数字也算类型错误：这条被 resolveRecommendation 依赖，
  // 放宽会让 '1000' 混进 storage 路径。
  assert.deepEqual(pick(S.validatePeakNits('1000')), { ok: false, code: 'type', field: 'peakNits' });
  assert.deepEqual(pick(S.validatePeakNits(1000.5)), { ok: false, code: 'type', field: 'peakNits' });
  assert.deepEqual(pick(S.validatePeakNits(NaN)), { ok: false, code: 'type', field: 'peakNits' });
  assert.deepEqual(pick(S.validatePeakNits(399)), { ok: false, code: 'range', field: 'peakNits' });
  assert.deepEqual(pick(S.validatePeakNits(2001)), { ok: false, code: 'range', field: 'peakNits' });
  assert.deepEqual(pick(S.validatePeakNits(401)), { ok: false, code: 'step', field: 'peakNits' });

  assert.deepEqual(pick(S.validateSdrPercent(35)), { ok: true, code: 'ok', field: null });
  assert.deepEqual(pick(S.validateSdrPercent(35.5)), { ok: false, code: 'type', field: 'sdrPercent' });
  assert.deepEqual(pick(S.validateSdrPercent(-1)), { ok: false, code: 'range', field: 'sdrPercent' });
  assert.deepEqual(pick(S.validateSdrPercent(101)), { ok: false, code: 'range', field: 'sdrPercent' });

  // 边界值本身必须放行，否则「上下限」是假的
  assert.equal(S.validatePeakNits(400).ok, true);
  assert.equal(S.validatePeakNits(2000).ok, true);
  assert.equal(S.validateSdrPercent(0).ok, true);
  assert.equal(S.validateSdrPercent(100).ok, true);

  // reason 必须非空且指向同一个字段，否则 UI 只能显示空错误框
  const fail = S.validatePeakNits(401);
  assert.match(fail.reason, /50/);
  assert.match(S.validateSdrPercent(101).reason, /0–100/);
});

test('校验行为：推荐层的拒绝理由必须来自校验器，不能各写一份', () => {
  // 每个拒绝路径都对应一个校验器结论，文案逐字相同 —— 否则两边会各自漂移
  const cases = [
    [399, 35], [2001, 35], [401, 35], [1000, -1], [1000, 101],
  ];
  for (const [peak, pct] of cases) {
    const plan = S.recommendedTargets(peak, pct);
    assert.equal(plan.ok, false, peak + '/' + pct + ' 应被拒绝');
    const byPeak = S.validatePeakNits(peak);
    const byPct = S.validateSdrPercent(pct);
    const expected = !byPeak.ok ? byPeak.reason : byPct.reason;
    assert.equal(plan.reason, expected, '拒绝理由应与校验器逐字一致：' + peak + '/' + pct);
    assert.equal(plan.field, (!byPeak.ok ? byPeak.field : byPct.field));
    // 失败时不能漏出半成品数值，否则调用方会拿 null 去算 headroom
    for (const key of ['peak', 'sdrPercent', 'nits', 'headroom', 'available']) {
      assert.equal(plan[key], null, key + ' 在拒绝时应为 null');
    }
  }

  // 合法输入仍走原路径
  const ok = S.recommendedTargets(1000, 35);
  assert.equal(ok.ok, true);
  assert.equal(ok.nits, 220);
  assert.equal(ok.headroom, 1000 / 220);
});

test('校验行为：表单与应用同源，指数记法在两边都算格式错误', () => {
  const start = fnAt(popup, 'readRecommendedInputs');
  const end = fnAt(popup, 'showRecommendedErrors');
  assert.ok(start > 0 && end > start);
  const ctx = {
    HDRSettings: S,
    el: { recommendedPeak: { value: '' }, recommendedSdr: { value: '' } },
    t: (k, f) => f,
    tf: (k, f, vars) => String(f).replace(/\{(\w+)\}/g,
      (m, key) => (vars && vars[key] !== undefined ? vars[key] : m)),
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(popup.slice(start, end) + '\nthis.fn = readRecommendedInputs;', ctx);

  // '1e3' 数学上等于 1000，但不是滑杆能表达的值：以前 Number() 放过它，
  // 于是预览按 1000 算出一套参数、点应用却报错
  ctx.el.recommendedPeak.value = '1e3';
  ctx.el.recommendedSdr.value = '35';
  let r = ctx.fn();
  assert.equal(r.ok, false);
  assert.match(r.errors.peak, /整数/);

  ctx.el.recommendedPeak.value = '1000.0';
  assert.equal(ctx.fn().ok, false, '带小数点的整数同样不是有效输入');

  ctx.el.recommendedPeak.value = '0x3E8';
  assert.equal(ctx.fn().ok, false, '十六进制不是有效输入');

  // 正常文本仍通过，且返回的是数值 —— 下游拿它直接进公式
  ctx.el.recommendedPeak.value = ' 1000 ';
  r = ctx.fn();
  assert.equal(r.ok, true);
  assert.equal(r.peak, 1000);
  assert.equal(typeof r.peak, 'number');

  // 范围与步长的提示不能退化成「请输入整数」
  ctx.el.recommendedPeak.value = '399';
  assert.match(ctx.fn().errors.peak, /400/);
  ctx.el.recommendedPeak.value = '401';
  assert.match(ctx.fn().errors.peak, /50/);
});

test('夹紧行为：未知字段名退回 fallback，不静默放行', () => {
  // 字段名写错时以前原样返回 value，等于「悄悄没夹紧」；现在显式回退
  assert.equal(S.clampField('noSuchField', 123, 7), 7);
  assert.equal(S.clampField('hdrPeakNits', 999999, 1000), 2000);
  assert.equal(S.clampField('hdrPeakNits', -5, 1000), 400);
  assert.equal(S.clampField('hdrPeakNits', '1000', 1000), 1000, '字符串不参与夹紧');
  assert.equal(S.clampField('hdrPeakNits', NaN, 1000), 1000);
  assert.equal(S.clampField('hdrPeakNits', Infinity, 1000), 1000);
});

// ===== 1.3.30：界面文案的 i18n 护栏 =====
// 英文界面长期混着中文：新增的 HDR 源、输出、基础参数整段都没接 data-i18n，
// 用户看到「HDR source handling」下面是中文说明。下面三条把「漏接」「漏翻」
// 「强调标记写坏」都变成红灯，不再靠人眼扫 HTML。

test('P3-10 行为：界面里没有未接 i18n 的中文文案', () => {
  const html = read('src/popup/popup.html');
  const offenders = [];
  html.split('\n').forEach((line, i) => {
    if (!/[\u4e00-\u9fff]/.test(line)) return;
    if (line.includes('<!--') || line.includes('-->')) return;   // 注释不是文案
    if (line.includes('data-i18n')) return;
    if (/alt="卅月 HDR"/.test(line)) return;                      // 品牌名中英一致
    offenders.push((i + 1) + ': ' + line.trim().slice(0, 80));
  });
  assert.deepEqual(offenders, [], '这些行含中文但没有 data-i18n');
});

test('P3-11 行为：data-i18n 的每个键在中英两侧都存在且非空', () => {
  const html = read('src/popup/popup.html');
  const keys = [...html.matchAll(/data-i18n="([^"]+)"/g)].map((m) => m[1]);
  const zh = JSON.parse(read('_locales/zh_CN/messages.json'));
  const en = JSON.parse(read('_locales/en/messages.json'));
  const missing = [];
  for (const k of new Set(keys)) {
    if (!zh[k] || !zh[k].message) missing.push('zh_CN:' + k);
    if (!en[k] || !en[k].message) missing.push('en:' + k);
  }
  assert.deepEqual(missing, []);
  // 键数量掉下去通常意味着某次改动把整段属性删了
  assert.ok(keys.length >= 100, 'data-i18n 只有 ' + keys.length + ' 处，明显偏少');
});

test('P3-12 行为：文案里的 ** 强调标记必须成对', () => {
  // setI18nContent 按 ** 切分：奇数个会让尾段整段变粗体，且不报错
  const bad = [];
  for (const loc of ['zh_CN', 'en']) {
    const msgs = JSON.parse(read('_locales/' + loc + '/messages.json'));
    for (const [k, v] of Object.entries(msgs)) {
      const n = (String(v.message).match(/\*\*/g) || []).length;
      if (n % 2 === 1) bad.push(loc + ':' + k);
    }
  }
  assert.deepEqual(bad, []);
});

// ---------- M 系列：全量代码审查的中优先级 8 项 ----------

/** 按「签名 → 花括号配对」抽类方法，controller.js 的方法不是 function 声明，fnAt 不适用。 */
function extractMethod(src, signature) {
  const at = src.indexOf(signature);
  assert.ok(at >= 0, '测试锚点丢失：' + signature);
  let d = 0, end = -1;
  for (let i = src.indexOf('{', at); i < src.length; i++) {
    if (src[i] === '{') d++;
    else if (src[i] === '}' && --d === 0) { end = i + 1; break; }
  }
  assert.ok(end > at, '花括号配对失败：' + signature);
  return src.slice(at, end);
}

test('M-1：ImageRenderer 的 fetch 竞态不得吞掉新渲染请求', () => {
  const renderers = readRenderers();
  // 请求被 isFetching 挡住时必须记待渲染标记，而不是静默丢弃
  assert.match(renderers, /if \(this\.isFetching\) \{\s*\n\s*this\._pendingRender = true;\s*\n\s*return;\s*\n\s*\}/);
  // fetch 结束后补渲染；补渲染要在 failed/destroyed 时跳过，异步 rejection 要吞掉
  assert.match(renderers, /if \(this\._pendingRender\) \{\s*\n\s*this\._pendingRender = false;\s*\n\s*if \(!this\.failed && !this\.destroyed\) \{/);
  assert.match(renderers, /Promise\.resolve\(this\._render\(\)\)\.catch\(\(\) => \{\}\);/);
  // 构造函数初始化标记
  assert.match(renderers, /this\._pendingRender = false;\s*\n\s*this\.tier = null;/);
});

test('M-2 行为：诊断到达（主路径与晚到）都要刷新依赖 lastDiag 的读数', async () => {
  // 主路径：响应先于超时返回
  const main = makeFetchStatusContext(async () => ({ status: 'active', diag: { video: { hdrMode: 0 } } }));
  const calls = { sdr: 0, wp: 0, dual: 0 };
  main.ctx.settings = { hdrSourceMode: 'auto' };
  main.ctx.updateDualState = () => { calls.dual++; };
  main.ctx.updateSdrReadout = () => { calls.sdr++; };
  main.ctx.updateActualWhitePoint = () => { calls.wp++; };
  assert.equal(await main.ctx.api.fetchStatus(), 'active');
  assert.ok(calls.sdr >= 1 && calls.wp >= 1 && calls.dual >= 1,
    '主路径必须刷新 SDR/白点/分层: ' + JSON.stringify(calls));

  // 晚到：超时先发生，响应在 timedOut=true 之后才到
  let release = null;
  const late = makeFetchStatusContext(() => new Promise((res) => {
    release = () => res({ status: 'active', diag: { video: { hdrMode: 0 } } });
  }));
  const lateCalls = { sdr: 0, wp: 0, dual: 0 };
  late.ctx.settings = { hdrSourceMode: 'auto' };
  late.ctx.updateDualState = () => { lateCalls.dual++; };
  late.ctx.updateSdrReadout = () => { lateCalls.sdr++; };
  late.ctx.updateActualWhitePoint = () => { lateCalls.wp++; };
  const p = late.ctx.api.fetchStatus();
  await new Promise((r) => setTimeout(r, 60));  // STATUS_TIMEOUT_MS=30，让超时先赢
  release();
  assert.equal(await p, 'no_receiver');
  assert.deepEqual(late.statuses, ['no_receiver', 'active'], '晚到成功要纠正主状态');
  assert.ok(lateCalls.sdr >= 1 && lateCalls.wp >= 1 && lateCalls.dual >= 1,
    '晚到诊断同样必须刷新读数: ' + JSON.stringify(lateCalls));
});

test('M-3 行为：GET_SETTINGS 迟到响应不得覆盖往返期间到达的新设置', async () => {
  const content = read('src/content/controller.js');
  const block = [
    extractMethod(content, '  async loadSettings()'),
    extractMethod(content, '  onSettingsUpdated('),
  ].join('\n');

  let release = null;
  const ctx = {
    console,
    Promise,
    MESSAGE_TYPES: { GET_SETTINGS: 'GET_SETTINGS' },
    chrome: {
      runtime: {
        sendMessage: () => new Promise((res) => { release = () => res({ settings: { tag: 'stale' } }); }),
      },
    },
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  // 方法简写（async loadSettings() {...}）不是合法顶层语句，必须包进 class
  // 再从 prototype 上取回普通函数；调用时绑定到测试对象即可。
  vm.runInContext(
    'class T {\n' + block + '\n}\n' +
    'this.loadSettings = T.prototype.loadSettings;\n' +
    'this.onSettingsUpdated = T.prototype.onSettingsUpdated;',
    ctx
  );

  const c = {
    _settingsGeneration: 0,
    _settingsQueue: Promise.resolve(),
    settings: null,
    videoManager: null,
    imageManager: null,
    _doUpdateSettings(s) { this.settings = s; },  // 测试桩：真实实现会走 GPU 路径
  };
  c.loadSettings = ctx.loadSettings;
  c.onSettingsUpdated = ctx.onSettingsUpdated;

  const p = c.loadSettings();
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(release, '应已发出 GET_SETTINGS 并挂起');
  c.onSettingsUpdated({ tag: 'fresh' });          // 往返期间的 SETTINGS_UPDATED 广播
  release();
  await p;
  assert.equal(c.settings.tag, 'fresh', '迟到的旧响应不得覆盖新设置');
  assert.equal(c._settingsGeneration, 1, '广播应使代次 +1');

  // 对照：无并发时正常路径仍要把响应落到 this.settings 并通知 manager
  const ctx2 = {
    console,
    Promise,
    MESSAGE_TYPES: { GET_SETTINGS: 'GET_SETTINGS' },
    chrome: { runtime: { sendMessage: async () => ({ settings: { tag: 'direct' } }) } },
  };
  ctx2.globalThis = ctx2;
  vm.createContext(ctx2);
  vm.runInContext(
    'class T2 {\n' + block + '\n}\n' +
    'this.loadSettings = T2.prototype.loadSettings;',
    ctx2
  );
  const applied = [];
  const c2 = {
    _settingsGeneration: 0,
    _settingsQueue: Promise.resolve(),
    settings: null,
    videoManager: { updateSettings: (s) => applied.push('video:' + s.tag) },
    imageManager: { updateSettings: (s) => applied.push('image:' + s.tag) },
  };
  c2.loadSettings = ctx2.loadSettings;
  await c2.loadSettings();
  assert.equal(c2.settings.tag, 'direct');
  assert.deepEqual(applied, ['video:direct', 'image:direct']);
});

test('M-4：SW 必须在 settings-schema 之前加载 tone-math', () => {
  const a = sw.indexOf("importScripts('../shared/tone-math.js')");
  const b = sw.indexOf("importScripts('../shared/settings-schema.js')");
  assert.ok(a >= 0, 'SW 缺少 tone-math 的 importScripts，legacy 折算会走硬编码兜底');
  assert.ok(b > a, 'tone-math 必须先于 settings-schema（后者依赖 HdrToneMath）');
});

test('M-5 行为：rebuild 失败必须报 shader_error，不得谎报 no_webgpu', () => {
  const h = loadControllerHarness(async (adapter) => adapter);
  const c = new h.Ctrl();
  c.settings = { enabled: true };
  c._deviceLost = true;
  c._pipelineError = null;
  assert.equal(c.getStatus(), 'NO_WEBGPU', '纯 device lost（无 pipeline 错误）仍是无 WebGPU');
  c._pipelineError = 'rebuild：createShaderModule failed';
  assert.equal(c.getStatus(), 'SHADER_ERROR', '有 pipeline 错误时必须如实上报真实原因');
});

test('M-6 行为：baseline --threshold 非法必须非零退出；长度/噪声守卫存在', () => {
  const { spawnSync } = require('child_process');
  const r = spawnSync(process.execPath,
    [path.join(ROOT, 'tools/baseline.js'), '--threshold', 'abc'],
    { encoding: 'utf8' });
  assert.notEqual(r.status, 0, 'NaN 阈值会让所有比较恒 false，必须拦下');
  assert.match(String(r.stderr) + String(r.stdout), /threshold 需要一个 > 0 的有限数/);

  const baseline = read('tools/baseline.js');
  assert.match(baseline, /SIZE-MISMATCH/, 'raw16 长度不等必须显式报错，不能让 NaN 假绿');
  assert.match(baseline, /if \(!Number\.isFinite\(args\.threshold\) \|\| args\.threshold <= 0\)/);
  assert.match(baseline, /process\.exitCode = 1;\s*\n\s*\} else \{\s*\n\s*console\.log\('全部档位的 ÷off 都在预算内/,
    '噪声超预算必须设退出码，否则「越界即回归」只是注释');
});

test('M-7：GPU 工具链不得再用固定端口，且必须清理进程树与临时目录', () => {
  const harness = read('tools/lib/gpu-harness.js');
  assert.match(harness, /function freePort\(\)/);
  assert.match(harness, /opts\.port === undefined \? await freePort\(\) : opts\.port/);
  assert.doesNotMatch(harness, /94\d\d/, '不得再写死 9417~9421 调试端口');
  assert.match(harness, /taskkill/, 'Windows 必须用 taskkill 杀整棵进程树');
  assert.match(harness, /fs\.rmSync\(tmp, \{ recursive: true, force: true \}\)/,
    '临时目录（页面 + profile）必须清理');
  // 四个调用方不得再传固定端口
  for (const f of ['tools/baseline.js', 'tools/check-shader-parity.js',
    'tools/check-dual-output.js', 'tools/probe-knobs.js']) {
    const s = read(f);
    assert.doesNotMatch(s, /port:\s*PORT/, f + ' 不得传固定端口');
    assert.doesNotMatch(s, /const PORT = 94\d+;/, f + ' 不得再定义固定端口');
  }
});

test('M-8：parity 判据必须按 half ULP，不得回退到 8bit 码值容差', () => {
  const parity = read('tools/check-shader-parity.js');
  assert.match(parity, /Math\.floor\(Math\.log2\(ref\)\) - 10/, 'half 的 1 ULP 口径');
  assert.match(parity, /maxUlp <= 1/, '判定上限 1 ULP');
  assert.doesNotMatch(parity, /1 \/ 255/, '固定 1/255 容差会在暗部放过近百个 ULP');
});

// ---------- L 系列：全量审查的低优先级 5 项 ----------

test('L-1：canFuse 必须带缩采样门槛，ratio≥1.5 退回 9-tap base', () => {
  const shader = read('src/content/shaders.js');
  // 缩采样时 rawColor 是多点平均，baseFromRing12 拿它当中心与
  // computeLocalBase 的单点中心不再逐位等价 —— 「融合 = 原路径」被打破
  assert.match(shader, /let canFuse = FUSED_BASE_ENABLED && uniforms\.debandEnabled > 0\.5 &&\s*\n\s*hasRing12 > 0\.5 && abs\(uniforms\.dualLayerRadius - 12\.0\) < 0\.01 &&\s*\n\s*sampleRatio < 1\.5;/);
});

test('L-3 行为：presetByMode 非法键退回默认，合法键与迁移映射保留', () => {
  // 非法值不得透传（脏配置会让预设列表整体无高亮）。默认是 DEFAULT_SETTINGS
  // 里的 { power: 'standard', bt2446a: 'highDynamic' }（GLOBAL_RECOMMENDED 才是 vivid）。
  assert.equal(S.normalizeSettings({ presetByMode: { power: 'foo' } }).presetByMode.power, 'standard');
  assert.equal(S.normalizeSettings({ presetByMode: { bt2446a: 'nope' } }).presetByMode.bt2446a, 'highDynamic');
  // 合法键照常通过。逐字段比较：S 在 vm 沙箱里，对象跨 realm 不能 deepEqual
  const ok = S.normalizeSettings({ presetByMode: { power: 'softNatural', bt2446a: 'cinema' } }).presetByMode;
  assert.equal(ok.power, 'softNatural');
  assert.equal(ok.bt2446a, 'cinema');
  // 历史迁移映射保留：'standard' 是 power 侧的键误放进 bt2446a 槽 → clarity；
  // 'twoLayer' 已在 v14 删除 → highDynamic
  assert.equal(S.normalizeSettings({ presetByMode: { bt2446a: 'standard' } }).presetByMode.bt2446a, 'clarity');
  assert.equal(S.normalizeSettings({ presetByMode: { bt2446a: 'twoLayer' } }).presetByMode.bt2446a, 'highDynamic');
  // 非字符串（数字/对象）也不得透传
  assert.equal(S.normalizeSettings({ presetByMode: { power: 3 } }).presetByMode.power, 'standard');
});

test('L-4：perf 基线按 UNIFORM_FIELDS.length 写，不得硬编码 48', () => {
  const perf = read('tools/perf.js');
  assert.match(perf, /UNIFORM_FIELDS\.length \+ ' 字段纯写入（基线）'/);
  assert.match(perf, /for \(let k = 0; k < UNIFORM_FIELDS\.length; k\+\+\) out\[k\] = k \* 0\.5;/);
  assert.doesNotMatch(perf, /k < 48/, 'P3 删字段后 48 的越界写入被 Float32Array 静默丢弃');
});

test('L-5 行为：无视频诊断时「生效环节」不得按默认 auto 推断渲染路径', () => {
  const src = read('src/popup/popup.js');
  const s = fnAt(src, 'diagFill');
  const e = fnAt(src, 'renderDiagnostics');
  const block = src.slice(s, e);
  const ctx = {
    EXT_VERSION: '1.3.32',
    lastConn: { state: 'ok', version: '1.3.32' },
    lastDiag: null,
    lastSave: { state: 'idle', text: '' },
    settings: { hdrSourceMode: 'auto', deband: { enabled: false }, sharpen: { enabled: false } },
    t: (k, f) => f,
    tf: (k, f, vars) => f.replace(/\{(\w+)\}/g, (m, x) => (vars && vars[x] !== undefined ? vars[x] : m)),
  };
  ctx.resolveHdrSource = loadPopupFn(popup, 'resolveHdrSource');
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(block + '\nthis.fn = buildDiagRows;', ctx);
  const rows = () => {
    const map = {};
    for (const r of ctx.fn()) map[r.id] = r;
    return map;
  };

  // 无诊断（连接正常但本页无视频）：不得推断出「解码（PQ/HLG）」，
  // 与「本页无有效视频」自相矛盾
  let r = rows();
  assert.match(r.diagChain.value, /没有正在增强的视频/);
  assert.ok(!/解码（PQ\/HLG）/.test(r.diagChain.value), '无视频时不得推断渲染路径');
  assert.ok(!/分层合成未执行/.test(r.diagChain.value));

  // 连接超时同样不推断
  ctx.lastConn = { state: 'timeout', version: '' };
  r = rows();
  assert.match(r.diagChain.value, /没有正在增强的视频/);

  // 有视频诊断时仍输出真实环节链（不回归）
  ctx.lastDiag = {
    pipelineError: '',
    video: { path: 'snapshot', reason: 'user', hdrMode: 0, layers: 2, layersActive: 2, canvas: 'rgba16float' },
  };
  r = rows();
  assert.match(r.diagChain.value, /逆色调映射/);
  assert.ok(!/没有正在增强的视频/.test(r.diagChain.value));
});

test('L-5b：diagChainNoVideo 键在双语文案中成对存在', () => {
  const zh = JSON.parse(read('_locales/zh_CN/messages.json'));
  const en = JSON.parse(read('_locales/en/messages.json'));
  assert.ok(zh.diagChainNoVideo && zh.diagChainNoVideo.message, 'zh 缺 diagChainNoVideo');
  assert.ok(en.diagChainNoVideo && en.diagChainNoVideo.message, 'en 缺 diagChainNoVideo');
  assert.notEqual(zh.diagChainNoVideo.message, en.diagChainNoVideo.message, 'en/zh 不应是同一份文案');
});

// ============ 阶段 2：弱机自适应降档 ============
test('行为：自动降档链路存在——_checkAutoDegrade 在窗口 tick 调用 + _applyDegradeLevel 分级退让', () => {
  const renderersSrc = readRenderers();
  // 1s 窗口 tick 末尾调用 _checkAutoDegrade
  assert.match(renderersSrc, /this\._checkAutoDegrade\(t\);/, '窗口 tick 必须调用 _checkAutoDegrade');
  // _checkAutoDegrade / _applyDegradeLevel / _resetAutoDegrade 存在
  assert.match(renderersSrc, /_checkAutoDegrade\(t\) \{/, '_checkAutoDegrade 必须存在');
  assert.match(renderersSrc, /_applyDegradeLevel\(level\) \{/, '_applyDegradeLevel 必须存在');
  assert.match(renderersSrc, /_resetAutoDegrade\(\) \{/, '_resetAutoDegrade 必须存在');
  // 退让阶梯：renderScale 0.85→0.75→双层→deband→CAS
  assert.match(renderersSrc, /level >= 1.*renderScale.*0\.85/, 'level 1: renderScale 0.85');
  assert.match(renderersSrc, /level >= 2.*renderScale.*0\.75/, 'level 2: renderScale 0.75');
  assert.match(renderersSrc, /level >= 3.*dualLayer.*false/, 'level 3: 关双层');
  assert.match(renderersSrc, /level >= 4.*deband.*false/, 'level 4: 关 deband');
  assert.match(renderersSrc, /level >= 5.*sharpen.*false/, 'level 5: 关 CAS');
  // 迟滞：3 窗退、10 窗升、2s 冷却、5s 预热
  assert.match(renderersSrc, /autoDegradeOverBudget >= 3/, '3 窗超预算退让');
  assert.match(renderersSrc, /autoDegradeUnderBudget >= 10/, '10 窗低于预算回升');
  assert.match(renderersSrc, /2000/, '2s 冷却');
  assert.match(renderersSrc, /5000/, '5s 预热');
  // 不写存储：浅拷贝 settings 而非修改共享对象
  assert.match(renderersSrc, /_autoDegradeOriginalSettings/, '备份原 settings');
  assert.match(renderersSrc, /this\.settings = \{/, '浅拷贝 settings');
  // 设置项存在
  const schema = read('src/shared/settings-schema.js');
  assert.match(schema, /performance.*autoDegrade/, 'DEFAULT_SETTINGS 缺 performance.autoDegrade');
  // 诊断字段
  assert.match(renderersSrc, /autoDegrade.*this\._autoDegradeLevel/, '诊断缺 autoDegrade');
  // 换源/设置更新重置
  assert.match(renderersSrc, /_onSourceChanged\(\)[\s\S]{0,1000}?_resetAutoDegrade/, '换源未重置降档');
  assert.match(renderersSrc, /updateSettings\(settings\)[\s\S]{0,1000}?_resetAutoDegrade/, '设置更新未重置降档');
});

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

/** 构造 mock VideoRenderer 实例，仅含降档相关字段 + 被调用的 stub。 */
function makeMockRenderer() {
  const r = {
    settings: {
      renderScale: 1.0,
      dualLayer: { enabled: true },
      deband: { enabled: true },
      sharpen: { enabled: true },
      performance: { autoDegrade: true },
    },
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
  // _checkAutoDegrade 内部调用 this._applyDegradeLevel，mock 上需要挂
  r._applyDegradeLevel = function(level) {
    // 镜像真实逻辑：首次降档浅拷贝 settings，恢复时还原
    if (level > 0 && !this._autoDegradeOriginalSettings) {
      const s = this.settings;
      this._autoDegradeOriginalSettings = {
        renderScale: s.renderScale,
        dualLayer: { ...s.dualLayer },
        deband: { ...s.deband },
        sharpen: { ...s.sharpen },
      };
      this.settings = { ...s, dualLayer: { ...s.dualLayer }, deband: { ...s.deband }, sharpen: { ...s.sharpen } };
    }
    if (level === 0 && this._autoDegradeOriginalSettings) {
      const orig = this._autoDegradeOriginalSettings;
      this.settings = { ...this.settings, renderScale: orig.renderScale, dualLayer: { ...orig.dualLayer }, deband: { ...orig.deband }, sharpen: { ...orig.sharpen } };
      this._autoDegradeOriginalSettings = null;
      this._autoDegradeLevel = 0;
      this._updateCanvasSize();
      this._updateUniformBuffer(true);
      return;
    }
    const s = this.settings;
    if (level >= 1) s.renderScale = Math.min(s.renderScale, 0.85);
    if (level >= 2) s.renderScale = Math.min(s.renderScale, 0.75);
    if (level >= 3) s.dualLayer.enabled = false;
    if (level >= 4) s.deband.enabled = false;
    if (level >= 5) s.sharpen.enabled = false;
    this._autoDegradeLevel = level;
    this._updateCanvasSize();
    this._updateUniformBuffer(true);
  };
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
  const renderersSrc = readRenderers();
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
  const renderersSrc = readRenderers();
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
  const renderersSrc = readRenderers();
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
  const renderersSrc = readRenderers();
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
  const renderersSrc = readRenderers();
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
  const renderersSrc = readRenderers();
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

// ---------- 2.1 P0-2：枚举型画质选项的存储口径（下标数字） ----------

test('2.1 P0-2：缩放/色域/帧插值默认值为下标 0，normalize 只接受 0..N-1 整数', () => {
  const S = loadShared().HDRSettings;
  assert.equal(S.DEFAULT_SETTINGS.scaleAlgorithm, 0);
  assert.equal(S.DEFAULT_SETTINGS.gamutMapping, 0);
  assert.equal(S.DEFAULT_SETTINGS.frameInterpolation, 0);
  assert.equal(S.DEFAULT_SETTINGS.rifeQualityMode, '1080p', '2.2.28：三档画质档默认 1080p（1080p 基准 + 自适应升降）');
  assert.equal(S.DEFAULT_SETTINGS.rifeLinearFlow, false, '2.2.29：线性光 flow 估计默认关（行为与原版一致，A/B 由用户显式开启）');
  assert.equal(S.DEFAULT_SETTINGS.rifeMaxFps, 60);
  assert.deepEqual([...S.SCALE_ALGORITHMS], ['box', 'lanczos', 'bicubic']);
  assert.deepEqual([...S.GAMUT_MAPPINGS], ['off', 'clip', 'compress']);
  assert.deepEqual([...S.FRAME_INTERPOLATION_MODES], ['off', 'blend', 'rife']);
  assert.equal(S.RANGES.scaleAlgorithm.max, S.SCALE_ALGORITHMS.length - 1);
  assert.equal(S.RANGES.gamutMapping.max, S.GAMUT_MAPPINGS.length - 1);
  assert.equal(S.RANGES.frameInterpolation.max, S.FRAME_INTERPOLATION_MODES.length - 1);
  assert.equal(S.RANGES.rifeMaxFps.min, 30);
  assert.equal(S.RANGES.rifeMaxFps.max, 240, '2.2.15：手动上限扩到 240（覆盖 144/165/240Hz）');
  assert.equal(S.RANGES.rifeMaxFps.step, 5);
  assert.equal(S.DEFAULT_SETTINGS.rifeFollowRefresh, true, '2.2.15：默认跟随屏幕刷新率');
  assert.equal(S.normalizeSettings(Object.assign(S.deepClone(S.DEFAULT_SETTINGS), {
    rifeFollowRefresh: false,
  })).rifeFollowRefresh, false, '布尔白名单保留 false');
  assert.equal(S.normalizeSettings(Object.assign(S.deepClone(S.DEFAULT_SETTINGS), {
    rifeFollowRefresh: 'yes',
  })).rifeFollowRefresh, true, '非布尔值回落默认 true');

  // 合法下标必须保留 —— 此前 popup 写入字符串，被 normalize 丢弃导致功能不可达
  let n = S.normalizeSettings(Object.assign(S.deepClone(S.DEFAULT_SETTINGS), {
    scaleAlgorithm: 2, gamutMapping: 1, frameInterpolation: 2, rifeQualityMode: '720p',
  }));
  assert.equal(n.scaleAlgorithm, 2);
  assert.equal(n.gamutMapping, 1);
  assert.equal(n.frameInterpolation, 2);
  assert.equal(n.rifeQualityMode, '720p', 'rifeQualityMode=720p 应保留');

  // ★ 2.1：rifeMaxFps 越界夹紧（导入快照可能是任意值）
  n = S.normalizeSettings(Object.assign(S.deepClone(S.DEFAULT_SETTINGS), {
    rifeMaxFps: 500,
  }));
  assert.equal(n.rifeMaxFps, 240, 'rifeMaxFps 超上界夹到 240');
  n = S.normalizeSettings(Object.assign(S.deepClone(S.DEFAULT_SETTINGS), {
    rifeMaxFps: 10,
  }));
  assert.equal(n.rifeMaxFps, 30, 'rifeMaxFps 低于下界夹到 30');

  // ★ 2.2.8：rifeMultiplier 默认 2×，整数 2..4 夹紧
  assert.equal(S.DEFAULT_SETTINGS.rifeMultiplier, 2);
  assert.equal(S.RANGES.rifeMultiplier.min, 2);
  assert.equal(S.RANGES.rifeMultiplier.max, 4);
  assert.equal(S.RANGES.rifeMultiplier.step, 1);
  assert.equal(S.normalizeSettings(Object.assign(S.deepClone(S.DEFAULT_SETTINGS), {
    rifeMultiplier: 9,
  })).rifeMultiplier, 4, 'rifeMultiplier 超上界夹到 4');
  assert.equal(S.normalizeSettings(Object.assign(S.deepClone(S.DEFAULT_SETTINGS), {
    rifeMultiplier: 1,
  })).rifeMultiplier, 2, 'rifeMultiplier 低于下界夹到 2');
  assert.equal(S.normalizeSettings(Object.assign(S.deepClone(S.DEFAULT_SETTINGS), {
    rifeMultiplier: '3x',
  })).rifeMultiplier, 2, 'rifeMultiplier 非法值回落默认 2');

  // 旧 UI 口径的字符串 / 越界值一律回落默认 0，不允许脏值穿透
  n = S.normalizeSettings(Object.assign(S.deepClone(S.DEFAULT_SETTINGS), {
    scaleAlgorithm: 'lanczos', gamutMapping: 'clip', frameInterpolation: 'rife',
    rifeQualityMode: 'yes',
  }));
  assert.equal(n.scaleAlgorithm, 0);
  assert.equal(n.gamutMapping, 0);
  assert.equal(n.frameInterpolation, 0);
  assert.equal(n.rifeQualityMode, '1080p', 'rifeQualityMode 非法值回落默认（1080p）');

  // ★ 2.2.27→2.2.28：旧布尔 rifeDownscale 迁移 —— true→720p（锁 720p 省算力）、
  //   false→original（源分辨率）；新枚举值优先于旧键
  n = S.normalizeSettings({ rifeDownscale: true });
  assert.equal(n.rifeQualityMode, '720p', '旧 rifeDownscale=true 迁移为 720p');
  n = S.normalizeSettings({ rifeDownscale: false });
  assert.equal(n.rifeQualityMode, 'original', '旧 rifeDownscale=false 迁移为 original');
  n = S.normalizeSettings(Object.assign(S.deepClone(S.DEFAULT_SETTINGS), {
    rifeQualityMode: 'original', rifeDownscale: true,
  }));
  assert.equal(n.rifeQualityMode, 'original', '新枚举值优先于旧布尔');

  // ★ 2.2.29：线性光 flow 估计 —— 布尔白名单（true/false 保留，脏值回落默认）
  n = S.normalizeSettings(Object.assign(S.deepClone(S.DEFAULT_SETTINGS), {
    rifeLinearFlow: true,
  }));
  assert.equal(n.rifeLinearFlow, true, 'rifeLinearFlow=true 应保留');
  n = S.normalizeSettings(Object.assign(S.deepClone(S.DEFAULT_SETTINGS), {
    rifeLinearFlow: 'yes',
  }));
  assert.equal(n.rifeLinearFlow, false, 'rifeLinearFlow 非法值回落默认（false）');

  // ★ 2.2.29：v22→v23 迁移 —— 旧配置缺该键一律落默认 false（行为与原版一致）
  const migrated = S.migrateSettings({ _version: 22, frameInterpolation: 2 });
  assert.equal(migrated._version, 23);
  assert.equal(migrated.rifeLinearFlow, false, 'v22 迁移补默认 false');
  const migratedOn = S.migrateSettings({ _version: 22, frameInterpolation: 2, rifeLinearFlow: true });
  assert.equal(migratedOn.rifeLinearFlow, true, 'v22 已存 true 原样保留');

  n = S.normalizeSettings(Object.assign(S.deepClone(S.DEFAULT_SETTINGS), {
    scaleAlgorithm: 3, gamutMapping: -1, frameInterpolation: 1.5,
  }));
  assert.equal(n.scaleAlgorithm, 0);
  assert.equal(n.gamutMapping, 0);
  assert.equal(n.frameInterpolation, 0);
});

test('2.1 P0-2：popup 的枚举换算与 HTML option 顺序、schema 数组三者一致', () => {
  const S = loadShared().HDRSettings;
  const html = read('src/popup/popup.html');
  const opts = (id) => {
    const m = html.match(new RegExp('<select id="' + id + '"[\\s\\S]*?</select>'));
    assert.ok(m, 'popup.html 缺少 #' + id + ' 选择器');
    return [...m[0].matchAll(/<option value="([^"]+)"/g)].map((x) => x[1]);
  };
  assert.deepEqual(opts('scale-algorithm'), [...S.SCALE_ALGORITHMS],
    '缩放算法 option 顺序与 SCALE_ALGORITHMS 不一致（存储下标会错位）');
  assert.deepEqual(opts('gamut-mapping'), [...S.GAMUT_MAPPINGS],
    '色域映射 option 顺序与 GAMUT_MAPPINGS 不一致');
  assert.deepEqual(opts('frame-interpolation'), [...S.FRAME_INTERPOLATION_MODES],
    '帧插值 option 顺序与 FRAME_INTERPOLATION_MODES 不一致');

  const popupSrc = read('src/popup/popup.js');
  const enumIndex = loadPopupFn(popupSrc, 'enumIndex');
  const enumValue = loadPopupFn(popupSrc, 'enumValue');
  assert.equal(enumIndex(S.FRAME_INTERPOLATION_MODES, 'rife'), 2);
  assert.equal(enumIndex(S.FRAME_INTERPOLATION_MODES, '不存在'), 0, '未知值回落 0');
  assert.equal(enumValue(S.FRAME_INTERPOLATION_MODES, 2), 'rife');
  assert.equal(enumValue(S.FRAME_INTERPOLATION_MODES, 99), 'off', '越界回落首项');
});


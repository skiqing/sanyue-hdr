'use strict';
/**
 * 自动调参第一步（探测信号）测试：
 *   - classifySource 分型矩阵（settings-schema.js 纯函数，loadShared 直接执行）
 *   - resolutionTier / BITRATE_LOW_LINE 单一来源
 *   - utils.js 采集函数（readBitrateEvidence / collectAutoTuneEvidence，沙箱执行）
 *   - 链路锚点：core.js / service-worker.js 的 AUTO_TUNE_EVIDENCE，
 *     renderers.js 的稳定计时与幂等键
 *
 * 运行：node --test tools/test/*.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '../..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
// 阶段 1 拆分后按拼接口径读取（纯搬迁，锚点语义不变）
const readRenderers = () => read('src/content/video.js') + '\n' + read('src/content/image.js');

function loadShared() {
  const ctx = { console };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(read('src/shared/tone-math.js'), ctx);
  vm.runInContext(read('src/shared/settings-schema.js'), ctx);
  return ctx;
}

const ctx = loadShared();
const S = ctx.HDRSettings;

// ---------- 抽取 utils.js 顶层函数（花括号配对，与 settings.test.js 同款） ----------
function extractFn(src, name) {
  const at = src.indexOf(`function ${name}(`);
  if (at < 0) throw new Error(`测试锚点丢失：utils.js 里找不到 ${name}()（改名或挪位都会断）`);
  let depth = 0;
  let end = -1;
  for (let i = src.indexOf('{', at); i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) { end = i + 1; break; }
  }
  if (end < 0) throw new Error(`测试锚点损坏：${name}() 的函数体括号不配对`);
  return src.slice(at, end);
}

function loadUtilsFn(names, extraCtx) {
  const list = typeof names === 'string' ? [names] : names;
  // videoSrcKey 是 utils.js 的共享片源标识 helper（collectAutoTuneEvidence 也用它），
  // 任何抽取出来的函数都可能引用 —— 统一注入，避免单加函数名时漏注入 ReferenceError。
  if (!list.includes('videoSrcKey')) list.unshift('videoSrcKey');
  const sandbox = {
    console,
    URL,
    // collectAutoTuneEvidence 引用的模块级常量（utils.js 顶层）
    AUTO_TUNE_STABLE_MS: 10_000,
    // collectAutoTuneEvidence 走 HDRSettings（真实 schema）+ HDR_DISPLAY_AVAILABLE
    HDRSettings: S,
    HDR_DISPLAY_AVAILABLE: true,
    // readBitrateEvidence 走 location + performance
    location: { href: 'https://example.com/watch', origin: 'https://example.com' },
    performance: {
      now: () => 20_000,
      getEntriesByName: () => [],
    },
    ...extraCtx,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  // 一次加载多个函数：collectAutoTuneEvidence 内部调 readBitrateEvidence
  vm.runInContext(list.map((n) => extractFn(utilsSrc, n)).join('\n'), sandbox);
  return sandbox;
}

const utilsSrc = read('src/content/utils.js');
const core = read('src/content/core.js');
const sw = read('src/background/service-worker.js');
const renderers = readRenderers();
const popup = read('src/popup/popup.js');
const html = read('src/popup/popup.html');
const localeEn = read('_locales/en/messages.json');
const localeZh = read('_locales/zh_CN/messages.json');

// ---------- 分型矩阵 ----------
test('行为：分型：证据不足 / 非法输入一律 nominal', () => {
  // 不用 deepEqual：classifySource 跑在 loadShared 的 vm 上下文里，跨 realm
  // 对象原型不同，deepEqual 会因引用不等误报（结构其实相同）。
  const a = S.classifySource(null);
  assert.equal(a.id, 'nominal');
  assert.equal(a.bitrateKnown, false);
  assert.deepEqual([...a.reasons], ['证据不足']);
  const b = S.classifySource({});
  assert.equal(b.id, 'nominal');
  assert.equal(b.bitrateKnown, false);
  assert.equal(b.reasons.length, 0);
  const c = S.classifySource({ bitrate: null });
  assert.equal(c.id, 'nominal');
  assert.equal(c.bitrateKnown, false);
});

test('行为：分型：码率未知（MSE/跨源/失败）绝不判 lowBitrate —— 正向证据原则', () => {
  const cls = S.classifySource({
    resolutionTier: '1080p', transfer: 0, hdrDisplay: false,
    bitrate: null, peakMissing: false,
  });
  assert.equal(cls.id, 'nominal');
  assert.equal(cls.bitrateKnown, false);
});

test('行为：分型：实测低码率 → lowBitrate，证据链带档位与线值', () => {
  const cls = S.classifySource({
    resolutionTier: '1080p', transfer: 0, hdrDisplay: false,
    bitrate: { kbps: 2500, tier: '1080p', lineKbps: 4000, low: true },
    peakMissing: false,
  });
  assert.equal(cls.id, 'lowBitrate');
  assert.equal(cls.bitrateKnown, true);
  assert.equal(cls.reasons.length, 1);
  assert.match(cls.reasons[0], /2500 kbps < 低码线 4000 kbps（1080p 档）/);
});

test('行为：分型：实测高码率 → nominal，但 bitrateKnown 必须透出', () => {
  const cls = S.classifySource({
    resolutionTier: '1080p', transfer: 0, hdrDisplay: false,
    bitrate: { kbps: 8000, tier: '1080p', lineKbps: 4000, low: false },
    peakMissing: false,
  });
  assert.equal(cls.id, 'nominal');
  assert.equal(cls.bitrateKnown, true);
  assert.equal(cls.reasons.length, 0);
});

test('行为：分型：HDR 屏 + 峰值缺失 → hdrScreenMissingPeak', () => {
  const cls = S.classifySource({
    resolutionTier: '4k', transfer: 1, hdrDisplay: true,
    bitrate: null, peakMissing: true,
  });
  assert.equal(cls.id, 'hdrScreenMissingPeak');
  assert.equal(cls.bitrateKnown, false);
  assert.match(cls.reasons[0], /hdrPeakNits 缺失\/非法/);
});

test('行为：分型：低码率 + 峰值缺失并存 → lowBitrate 优先，两条证据都保留', () => {
  const cls = S.classifySource({
    resolutionTier: '1080p', transfer: 0, hdrDisplay: true,
    bitrate: { kbps: 2000, tier: '1080p', lineKbps: 4000, low: true },
    peakMissing: true,
  });
  assert.equal(cls.id, 'lowBitrate');
  assert.equal(cls.reasons.length, 2);
  assert.match(cls.reasons[1], /hdrPeakNits/);
});

test('行为：分型：HDR 屏但峰值已填 → 不触发修复', () => {
  const cls = S.classifySource({
    resolutionTier: '4k', transfer: 1, hdrDisplay: true,
    bitrate: null, peakMissing: false,
  });
  assert.equal(cls.id, 'nominal');
});

// ---------- 分辨率档 ----------
test('行为：分辨率档：按像素数分档，480p 与 720p 同档', () => {
  assert.equal(S.resolutionTier(640, 480), '720p');
  assert.equal(S.resolutionTier(1280, 720), '720p');
  assert.equal(S.resolutionTier(1920, 1080), '1080p');
  assert.equal(S.resolutionTier(2560, 1440), '1440p');
  assert.equal(S.resolutionTier(3840, 2160), '4k');
  assert.equal(S.resolutionTier(7680, 4320), '8k');
  assert.equal(S.resolutionTier(0, 0), '720p');
});

test('行为：低码率线：每档都有值且单调递增', () => {
  const line = S.BITRATE_LOW_LINE;
  const tiers = Object.keys(line);
  assert.ok(tiers.length >= 4, '档位表不完整');
  for (let i = 1; i < tiers.length; i++) {
    assert.ok(line[tiers[i]] > line[tiers[i - 1]],
      tiers[i] + ' 的低码线应高于 ' + tiers[i - 1]);
  }
});

// ---------- utils.js 采集函数（沙箱执行） ----------
test('行为：码率采集：同源直链有资源条目 → 产出证据', () => {
  const sb = loadUtilsFn('readBitrateEvidence', {
    performance: {
      now: () => 20_000,
      getEntriesByName: (name) => name === 'https://example.com/v.mp4'
        ? [{ startTime: 10_000, transferSize: 5_000_000 }] : [],
    },
  });
  const video = {
    currentSrc: 'v.mp4', videoWidth: 1920, videoHeight: 1080,
  };
  const ev = sb.readBitrateEvidence(video);
  assert.ok(ev, '同源条目应产出证据');
  assert.equal(ev.tier, '1080p');
  // 5MB ÷ 10s = 4Mbps，恰好压线：low 应为 false（< 是严格小于）
  assert.equal(ev.kbps, 4000);
  assert.equal(ev.low, false);
});

test('行为：码率采集：低于低码线 → low:true', () => {
  const sb = loadUtilsFn('readBitrateEvidence', {
    performance: {
      now: () => 20_000,
      getEntriesByName: () => [{ startTime: 10_000, transferSize: 2_000_000 }],
    },
  });
  const ev = sb.readBitrateEvidence({ currentSrc: 'v.mp4', videoWidth: 1920, videoHeight: 1080 });
  assert.equal(ev.low, true);
  assert.equal(ev.kbps, 1600);
});

test('行为：码率采集：blob:/data:/跨源/无条目/零字节 一律 null（未知，不冒充）', () => {
  const sb = loadUtilsFn('readBitrateEvidence', {
    performance: {
      now: () => 20_000,
      getEntriesByName: (name) => name === 'https://cdn.example.com/v.mp4'
        ? [{ startTime: 0, transferSize: 9_999_999 }] : [],
    },
  });
  assert.equal(sb.readBitrateEvidence({ currentSrc: 'blob:abc', videoWidth: 1920, videoHeight: 1080 }), null);
  assert.equal(sb.readBitrateEvidence({ currentSrc: 'data:video/mp4;base64,AAA', videoWidth: 1920, videoHeight: 1080 }), null);
  assert.equal(sb.readBitrateEvidence({ currentSrc: 'https://cdn.example.com/v.mp4', videoWidth: 1920, videoHeight: 1080 }), null);
  assert.equal(sb.readBitrateEvidence({ currentSrc: 'https://example.com/missing.mp4', videoWidth: 1920, videoHeight: 1080 }), null);
  assert.equal(sb.readBitrateEvidence({ currentSrc: 'https://example.com/zero.mp4', videoWidth: 1920, videoHeight: 1080 }), null);
});

test('行为：码率采集：URL 解析抛错 → null，不炸渲染循环', () => {
  const sb = loadUtilsFn('readBitrateEvidence', {
    performance: { now: () => 0, getEntriesByName: () => [{ startTime: 0, transferSize: 1 }] },
  });
  // 畸形 currentSrc 让 new URL() 抛错，走 catch 分支
  assert.equal(sb.readBitrateEvidence({ currentSrc: 'http://', videoWidth: 1920, videoHeight: 1080 }), null);
});

test('行为：证据包：peakMissing 按 settings 判（缺失/NaN/越界都算缺失）', () => {
  const sb = loadUtilsFn(['readBitrateEvidence', 'collectAutoTuneEvidence']);
  const mk = (settings) => sb.collectAutoTuneEvidence(
    { currentSrc: 'v.mp4', videoWidth: 3840, videoHeight: 2160 },
    { transfer: 1, visibleWidth: 3840, visibleHeight: 2160 },
    settings);
  assert.equal(mk({ hdrPeakNits: 1000 }).peakMissing, false);
  assert.equal(mk({ hdrPeakNits: 2000 }).peakMissing, false);
  assert.equal(mk({}).peakMissing, true);
  assert.equal(mk({ hdrPeakNits: NaN }).peakMissing, true);
  assert.equal(mk({ hdrPeakNits: 999_999 }).peakMissing, true);
});

test('行为：证据包：字段齐全，码率未知时透出 null 而不是编一个数', () => {
  const sb = loadUtilsFn(['readBitrateEvidence', 'collectAutoTuneEvidence']);
  const ev = sb.collectAutoTuneEvidence(
    { currentSrc: 'v.mp4', videoWidth: 1920, videoHeight: 1080 },
    { transfer: 2, visibleWidth: 1920, visibleHeight: 1080 },
    { hdrPeakNits: 1000 });
  assert.equal(ev.srcKey, 'v.mp4');
  assert.equal(ev.resolutionTier, '1080p');
  assert.equal(ev.transfer, 2);
  assert.equal(ev.hdrDisplay, true);
  assert.equal(ev.bitrate, null);
  assert.equal(ev.peakMissing, false);
  assert.equal(ev.stableForSec, 10);
});

// ---------- 链路锚点 ----------
test('链路：core.js 与 service-worker.js 都有 AUTO_TUNE_EVIDENCE', () => {
  assert.match(core, /AUTO_TUNE_EVIDENCE: 'AUTO_TUNE_EVIDENCE'/);
  assert.match(sw, /AUTO_TUNE_EVIDENCE: 'AUTO_TUNE_EVIDENCE'/);
  assert.match(sw, /case MESSAGE_TYPES\.AUTO_TUNE_EVIDENCE/);
});

test('链路：渲染器稳定计时 + 幂等键 + nominal 静默', () => {
  assert.match(renderers, /AUTO_TUNE_STABLE_MS/);
  assert.match(renderers, /_syncAutoTuneEvidence\(now, dt\)/);
  assert.match(renderers, /this\._syncAutoTuneEvidence\(t, dt\)/);
  assert.match(renderers, /this\._autoTuneSentSrcKey === srcKey/);
  // 换源重置（_onSourceChanged 里）
  assert.match(renderers, /this\._autoTuneStableMs = 0;\s*\n\s*this\._autoTuneSentSrcKey = null;/);
  // 正向证据原则：nominal 不发消息
  assert.match(renderers, /if \(cls\.id === 'nominal'\) return;/);
});

test('链路：采集函数都在 utils.js（content 侧），分型规则只在 schema', () => {
  assert.match(utilsSrc, /function readBitrateEvidence/);
  assert.match(utilsSrc, /function collectAutoTuneEvidence/);
  assert.match(utilsSrc, /AUTO_TUNE_STABLE_MS = 10_000/);
  // 分型不在 utils.js 重复实现
  assert.ok(!/function classifySource/.test(utilsSrc));
});

// ==================================================================
// 第二步：computeAutoTune 写映射 + 所有权账本 + v17 迁移
// ==================================================================

const lowEvidence = (kbps, tier, line) => ({
  srcKey: 'https://example.com/low.mp4',
  resolutionTier: tier || '1080p', transfer: 0, hdrDisplay: false,
  bitrate: { kbps, tier: tier || '1080p', lineKbps: line || 4000, low: kbps < (line || 4000) },
  peakMissing: false, stableForSec: 10,
});
const baseSettings = () => S.normalizeSettings(S.deepClone(S.DEFAULT_SETTINGS));

test('行为：computeAutoTune 低码率正证据 → 收紧 deband 阈值并记账', () => {
  // 3500/4000 = 0.875 → 0.012 × 0.875 = 0.0105（内插中段）
  const result = S.computeAutoTune(baseSettings(), lowEvidence(3500));
  assert.equal(result.ok, true);
  assert.equal(result.changed, true);
  assert.equal(result.next.deband.threshold, 0.0105);
  assert.deepEqual([...Object.keys(result.applied)], ['deband.threshold']);
  assert.equal(result.applied['deband.threshold'].value, 0.0105);
  assert.equal(result.applied['deband.threshold'].srcKey, 'https://example.com/low.mp4');
  assert.equal(result.previous['deband.threshold'], 0.012);
  assert.equal(result.next.autoTune.applied['deband.threshold'].value, 0.0105);
});

test('行为：阈值内插有下限 0.008（低码率封顶，不再收紧过头）', () => {
  const result = S.computeAutoTune(baseSettings(), lowEvidence(2000));
  assert.equal(result.next.deband.threshold, 0.008);
  const floor = S.computeAutoTune(baseSettings(), lowEvidence(10));
  assert.equal(floor.next.deband.threshold, 0.008);
});

test('行为：恰好压线 → 目标即默认值，不写盘', () => {
  const result = S.computeAutoTune(baseSettings(), lowEvidence(4000));
  assert.equal(result.changed, false);
});

test('行为：用户手调过 deband 阈值 → 免疫，跳过且不写盘', () => {
  const s = baseSettings();
  s.deband.threshold = 0.02;
  s.autoTune.userTouched['deband.threshold'] = true;
  const result = S.computeAutoTune(s, lowEvidence(3500));
  assert.equal(result.changed, false);
  assert.equal(result.skipped.length, 1);
  assert.match(result.skipped[0], /用户已手调/);
  assert.equal(s.deband.threshold, 0.02); // 入参未被改动（纯函数）
});

test('行为：自动写过、用户又改走 → userTouched 免疫（账本以传入为准）', () => {
  const s = baseSettings();
  s.autoTune.applied['deband.threshold'] = { value: 0.006, at: 1, srcKey: 'old' };
  s.deband.threshold = 0.02; // 用户改走了
  s.autoTune.userTouched['deband.threshold'] = true;
  const result = S.computeAutoTune(s, lowEvidence(3500));
  assert.equal(result.changed, false);
});

test('行为：deband 已关闭 → 阈值不起作用，跳过', () => {
  const s = baseSettings();
  s.deband.enabled = false;
  const result = S.computeAutoTune(s, lowEvidence(3500));
  assert.equal(result.changed, false);
  assert.match(result.skipped[0], /deband 已关闭/);
});

test('行为：同证据二次调用幂等（值已是目标 → 不重复写盘）', () => {
  const s = baseSettings();
  const first = S.computeAutoTune(s, lowEvidence(3500));
  const second = S.computeAutoTune(first.next, lowEvidence(3500));
  assert.equal(second.changed, false);
  assert.match(second.skipped[0], /已是目标值/);
});

test('行为：HDR 屏 + 峰值缺失 → 修复为 schema 默认 1000', () => {
  const s = baseSettings();
  delete s.hdrPeakNits;
  const result = S.computeAutoTune(s, {
    srcKey: 'x', resolutionTier: '4k', transfer: 1, hdrDisplay: true,
    bitrate: null, peakMissing: true, stableForSec: 10,
  });
  assert.equal(result.changed, true);
  assert.equal(result.next.hdrPeakNits, 1000);
  assert.equal(result.applied.hdrPeakNits.value, 1000);
  assert.equal(result.previous.hdrPeakNits, undefined);
});

test('行为：用户已填真实峰值（如 2000）→ 修复不触发', () => {
  const s = baseSettings();
  s.hdrPeakNits = 2000;
  const result = S.computeAutoTune(s, {
    srcKey: 'x', resolutionTier: '4k', transfer: 1, hdrDisplay: true,
    bitrate: null, peakMissing: false, stableForSec: 10,
  });
  assert.equal(result.changed, false);
});

test('行为：HDR 屏但峰值越界（999999）→ 仍算缺失并修复', () => {
  const s = baseSettings();
  s.hdrPeakNits = 999999;
  const result = S.computeAutoTune(s, {
    srcKey: 'x', resolutionTier: '4k', transfer: 1, hdrDisplay: true,
    bitrate: null, peakMissing: true, stableForSec: 10,
  });
  assert.equal(result.changed, true);
  assert.equal(result.next.hdrPeakNits, 1000);
});

test('行为：自动调参总开关关闭 → 一切动作停止', () => {
  const s = baseSettings();
  s.autoTune.enabled = false;
  const result = S.computeAutoTune(s, lowEvidence(3500));
  assert.equal(result.changed, false);
  assert.equal(result.reason, '自动调参已关闭');
});

test('行为：nominal 片源（MSE 码率未知）→ 无动作', () => {
  const result = S.computeAutoTune(baseSettings(), {
    srcKey: 'x', resolutionTier: '1080p', transfer: 0, hdrDisplay: false,
    bitrate: null, peakMissing: false, stableForSec: 10,
  });
  assert.equal(result.changed, false);
});

test('行为：写白名单外字段零改动（其余参数原样保留）', () => {
  const s = baseSettings();
  s.sharpen.enabled = true;
  s.dualLayer.detail = 1.3;
  const result = S.computeAutoTune(s, lowEvidence(3500));
  assert.equal(result.changed, true);
  assert.equal(result.next.sharpen.enabled, true);
  assert.equal(result.next.dualLayer.detail, 1.3);
  assert.equal(result.next.outputGain, s.outputGain);
  assert.equal(result.next.hdrPeakNits, s.hdrPeakNits);
});

test('行为：computeAutoTune 不改入参（纯函数）', () => {
  const s = baseSettings();
  const snapshot = S.deepClone(s);
  S.computeAutoTune(s, lowEvidence(3500));
  assert.deepEqual(s.deband, snapshot.deband);
  assert.deepEqual(s.autoTune, snapshot.autoTune);
});

// ---------- 账本归一化 ----------
test('行为：normalizeAutoTune 逐字段重建，非法账本从头来', () => {
  const clean = S.normalizeAutoTune(null);
  assert.equal(clean.enabled, true);
  assert.deepEqual([...Object.keys(clean.applied)], []);
  assert.deepEqual([...Object.keys(clean.previous)], []);
  assert.deepEqual([...Object.keys(clean.userTouched)], []);
  const dirty = S.normalizeAutoTune({
    version: 1, enabled: false,
    applied: { 'deband.threshold': { value: 'x', at: 1, srcKey: 's' }, hdrPeakNits: { value: 1, at: 'y', srcKey: 2 } },
    previous: { 'deband.threshold': NaN, hdrPeakNits: 1000 },
    userTouched: { 'deband.threshold': true, unknownField: true },
  });
  assert.equal(dirty.enabled, false);
  assert.deepEqual([...Object.keys(dirty.applied)], []); // value 非有限数 → 丢弃
  assert.deepEqual([...Object.keys(dirty.previous)], ['hdrPeakNits']);
  assert.equal(dirty.previous.hdrPeakNits, 1000);
  assert.deepEqual([...Object.keys(dirty.userTouched)], ['deband.threshold']); // 白名单外丢弃
  // srcKey 截断到 96（与 content 侧采集口径一致）
  const trunc = S.normalizeAutoTune({
    version: 1,
    applied: { hdrPeakNits: { value: 1, at: 1, srcKey: 'x'.repeat(200) } },
  });
  assert.equal(trunc.applied.hdrPeakNits.srcKey.length, 96);
});

test('行为：账本版本不匹配 → 全新账本（不继承旧所有权）', () => {
  const clean = S.normalizeAutoTune({ version: 99, enabled: false });
  assert.equal(clean.enabled, true);
});

// ---------- v17 迁移 ----------
test('行为：v16 → v19 依次初始化账本 + 补输出端缺省，不动任何参数', () => {
  const s = S.migrateSettings({ _version: 16, deband: { threshold: 0.02 }, hdrPeakNits: 2000 });
  assert.equal(s._version, 20);
  assert.equal(s.deband.threshold, 0.02); // 原样保留
  assert.equal(s.hdrPeakNits, 2000);
  assert.equal(s.autoTune.version, 2);   // v17 初始化账本，v2（D1 v2 + noise 迟滞状态）
  assert.equal(s.dither.enabled, true);  // v18：缺省补（不覆盖显式值）
  assert.equal(s.grain.enabled, false);
  assert.equal(s.autoTune.enabled, true);
  assert.deepEqual([...Object.keys(s.autoTune.applied)], []);
  // 幂等：再迁一次不炸不丢
  const s2 = S.migrateSettings(s);
  assert.equal(s2._version, 20);
  assert.equal(s2.autoTune.enabled, true);
});

test('行为：normalizeSettings 保留账本，白名单外键丢弃', () => {
  const raw = S.deepClone(S.DEFAULT_SETTINGS);
  raw.autoTune = S.normalizeAutoTune({
    version: 1, enabled: true,
    applied: { hdrPeakNits: { value: 1000, at: 5, srcKey: 's' } },
  });
  const norm = S.normalizeSettings(raw);
  assert.equal(norm.autoTune.applied.hdrPeakNits.value, 1000);
  assert.equal(norm.autoTune.applied.hdrPeakNits.srcKey, 's');
  // 无 autoTune 字段 → 全新账本
  const bare = S.normalizeSettings({ enabled: true });
  assert.equal(bare.autoTune.enabled, true);
  assert.deepEqual([...Object.keys(bare.autoTune.applied)], []);
});

// ---------- SW 链路锚点 ----------
test('行为：SW 用户改动检测 + 自动写盘路径', () => {
  assert.match(sw, /applyUserDiff/);
  assert.match(sw, /AUTO_TUNE_ACCESSORS/);
  assert.match(sw, /computeAutoTune\(current, evidence\)/);
  assert.match(sw, /persistSettings\(result\.next\)/);
  // 自动写盘不经过用户 diff（否则刚写的字段会被误判为用户改动而免疫）
  assert.match(sw, /case MESSAGE_TYPES\.AUTO_TUNE_EVIDENCE/);
  assert.match(sw, /_settingsChain\.then\(async \(\) => \{\n\s*const current = await getSettings\(\);/);
});

test('行为：popup 监听 storage.onChanged（陈旧副本防护）', () => {
  assert.match(popup, /chrome\.storage\.onChanged\.addListener/);
  assert.match(popup, /advancedDirty/);
  assert.match(popup, /参数已由自动调参更新/);
});

test('行为：诊断面板自动调参行（账本可见）', () => {
  assert.match(renderers, /collectAutoTuneEvidence/); // 采集仍在 content 侧
  const ctrl = read('src/content/controller.js');
  assert.match(ctrl, /autoTune: \(\(\) =>/);
  assert.match(popup, /diagAutoTune/);
});

// ---------- 改回默认归还所有权（端到端推演抓出的 bug 回归） ----------
test('行为：自动写过 → 用户改回默认 → applied 清除 → 下次低码率源重新收紧', () => {
  // A 源收紧
  let s = baseSettings();
  const a = S.computeAutoTune(s, lowEvidence(2000, '1080p', 4000));
  assert.equal(a.changed, true);
  s = a.next;
  assert.equal(s.deband.threshold, 0.008);
  assert.equal(s.autoTune.applied['deband.threshold'].value, 0.008);

  // 用户改回默认（SW applyUserDiff 语义：delete userTouched + delete applied）
  s.deband.threshold = 0.012;
  delete s.autoTune.userTouched['deband.threshold'];
  delete s.autoTune.applied['deband.threshold'];

  // 换到 D 源（低码率）→ 应重新收紧，而不是永久免疫
  const d = S.computeAutoTune(s, lowEvidence(1500, '1080p', 4000));
  assert.equal(d.changed, true);
  assert.equal(d.next.deband.threshold, 0.008); // 1500/4000 → 0.0045 → 下限 0.008
  assert.equal(d.applied['deband.threshold'].srcKey !== 'A', true);
});

test('行为：SW applyUserDiff 改回默认时清除 applied（锚点）', () => {
  assert.match(sw, /delete ledger\.applied\[key\];/);
});

// ---------- 缺口补齐：撤销按钮 + 总开关 + i18n ----------
test('行为：popup.html 有自动调参开关行与撤销按钮', () => {
  assert.match(html, /id="auto-tune-toggle"/);
  assert.match(html, /id="diag-auto-tune"/);
  assert.match(html, /id="diag-auto-tune-undo"/);
  assert.match(html, /data-i18n="diagAutoTuneMaster"/);
});

test('行为：el 映射覆盖三个新元素（此前 diagAutoTune 无映射，行从未渲染）', () => {
  assert.match(popup, /autoTuneToggle: document\.getElementById\('auto-tune-toggle'\)/);
  assert.match(popup, /diagAutoTune: document\.getElementById\('diag-auto-tune'\)/);
  assert.match(popup, /diagAutoTuneUndo: document\.getElementById\('diag-auto-tune-undo'\)/);
});

test('行为：撤销 = previous 写回 + applied 移除，走用户保存路径', () => {
  assert.match(popup, /async function undoAutoTune/);
  assert.match(popup, /const acc = HDRSettings\.AUTO_TUNE_ACCESSORS\[field\]/,
    '数值字段统一走 accessor（新增可写字段自动获得撤销能力）');
  assert.match(popup, /if \(field === 'denoise\.enabled'\)/, '布尔开关单独一条');
  assert.match(popup, /settings\.denoise\.enabled = target === true/, '开关撤销写回布尔值');
  assert.match(popup, /settings\.autoTune = \{ \.\.\.\(settings\.autoTune/);
  assert.match(popup, /applied: \{\}/);
  assert.match(popup, /el\.diagAutoTuneUndo\.addEventListener\('click'/);
});

test('行为：总开关以 storage 现值为准切换，失败回滚 UI', () => {
  assert.match(popup, /el\.autoTuneToggle\.addEventListener\('change'/);
  assert.match(popup, /chrome\.storage\.local\.get\('hdr_vision_global'\)/);
  assert.match(popup, /fresh\.autoTune = \{ \.\.\.fresh\.autoTune, enabled: want \}/);
  assert.match(popup, /el\.autoTuneToggle\.checked = !want/);
});

test('行为：loadSettings 同步总开关状态（成功与失败两路径）', () => {
  assert.match(popup, /el\.autoTuneToggle\.checked = !!settings\.autoTune\.enabled/);
  assert.match(popup, /el\.autoTuneToggle\.checked = true;/);
});

test('行为：renderDiagnostics 按账本切换撤销按钮可见性', () => {
  assert.match(popup, /el\.diagAutoTuneUndo\.classList\.toggle\('hidden', !lastAutoTuneApplied\)/);
});

test('行为：i18n 键进两个 locale 文件', () => {
  for (const key of ['diagAutoTuneMaster', 'diagAutoTune', 'diagAutoTuneOff', 'diagAutoTuneIdle', 'diagAutoTuneUndo']) {
    assert.match(localeEn, new RegExp('"' + key + '"'));
    assert.match(localeZh, new RegExp('"' + key + '"'));
  }
});

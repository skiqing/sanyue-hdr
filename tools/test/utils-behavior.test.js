'use strict';
// utils.js 纯函数的行为测试（补覆盖率短板：此前只有 computeUniformData 片段被 vm 跑过）。
//
// 为什么用源码抽取：utils.js 是 content script —— 顶层就有 navigator 探测、
// 无 module.exports，无法直接 require。抽取单函数进 vm 沙箱是项目既有口径
// （见 pre-denoise.test.js），行为断言与真实源码一一对应。
//
// 运行：node --test tools/test/*.test.js

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const test = require('node:test');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const utilsSrc = read('src/content/utils.js');
const shadersSrc = read('src/content/shaders.js');

// ---------- 加载 schema（真实模块，vm 隔离） ----------
const ctx = { console };
ctx.globalThis = ctx;
vm.createContext(ctx);
vm.runInContext(read('src/shared/tone-math.js'), ctx);
vm.runInContext(read('src/shared/settings-schema.js'), ctx);
const S = ctx.HDRSettings;

// ---------- UNIFORM_FIELDS 索引（与 shaders.js 单源一致） ----------
const fieldsMatch = shadersSrc.match(/const UNIFORM_FIELDS = \[([\s\S]*?)\];/);
assert.ok(fieldsMatch, 'UNIFORM_FIELDS 锚点丢失');
const FIELDS = fieldsMatch[1].match(/'([^']+)'/g).map((s) => s.slice(1, -1));
const U = Object.fromEntries(FIELDS.map((n, i) => [n, i]));

// ---------- 抽取 utils.js 顶层函数（花括号配对，与 pre-denoise 同口径） ----------
function loadUtilsFn(names, extraCtx) {
  const sandbox = {
    console, HDRSettings: S, U, URL,
    HDR_TRANSFER: { pq: 1, smpte2084: 1, hlg: 2, 'arib-std-b67': 2 },
    AUTO_TUNE_STABLE_MS: 10_000,
    nijiConfig: {
      selectors: [
        '[data-nijilucid-overlay-canvas-host] canvas',
        '[data-nijilucid-overlay-slot^="nijilucid-"] canvas',
      ],
    },
    toneCache: {},
    nijiSubscribers: new Set(), nijiCanvas: null, nijiLastCheck: 0, nijiTimer: null,
    containerPositionRefs: new WeakMap(),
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
// 源 URL / 同源判定
// ==================================================================
test('行为：isSameOriginUrl —— 同源放行、data/blob 放行、跨源拒绝、非法 URL 拒绝', () => {
  const sb = loadUtilsFn(['isSameOriginUrl'], {
    location: { href: 'https://site.example/watch', origin: 'https://site.example' },
  });
  assert.equal(sb.isSameOriginUrl('https://site.example/a.mp4'), true, '同源');
  assert.equal(sb.isSameOriginUrl('https://other.example/a.mp4'), false, '跨源');
  assert.equal(sb.isSameOriginUrl('data:video/mp4;base64,AAAA'), true, 'data: 一律放行');
  assert.equal(sb.isSameOriginUrl('blob:https://site.example/uuid'), true, 'blob: 一律放行');
  assert.equal(sb.isSameOriginUrl('https://'), false, '无主机 → 解析失败 → false');
  assert.equal(sb.isSameOriginUrl('not a url at all'), true, '相对路径按 base 解析 → 同源放行');
});

// ==================================================================
// HDR 模式解析
// ==================================================================
test('行为：resolveHDRMode —— off/sdr 压成 0、pq/hlg 固定、auto 跟随探测', () => {
  const sb = loadUtilsFn(['resolveHDRMode']);
  assert.equal(sb.resolveHDRMode({ hdrSourceMode: 'off' }, { transfer: 2 }), 0, 'off 不走专线');
  assert.equal(sb.resolveHDRMode({ hdrSourceMode: 'sdr' }, { transfer: 2 }), 0, 'sdr 不信任色彩标记但仍渲染');
  assert.equal(sb.resolveHDRMode({ hdrSourceMode: 'pq' }, {}), 1, 'pq 固定');
  assert.equal(sb.resolveHDRMode({ hdrSourceMode: 'hlg' }, {}), 2, 'hlg 固定');
  assert.equal(sb.resolveHDRMode({ hdrSourceMode: 'auto' }, { transfer: 2 }), 2, 'auto 跟随探测');
  assert.equal(sb.resolveHDRMode({ hdrSourceMode: 'auto' }, {}), 0, 'auto 无探测信号 → 0');
  assert.equal(sb.resolveHDRMode({}, { transfer: 1 }), 1, '缺省 auto');
});

// ==================================================================
// 源探测 probeSource
// ==================================================================
function makeVideo(overrides = {}) {
  return {
    videoWidth: 1920, videoHeight: 1080, readyState: 3,
    currentSrc: 'https://site.example/v.mp4', src: 'fallback.mp4',
    __hdrVisionProbe: undefined, ...overrides,
  };
}
function makeVideoFrame(overrides = {}) {
  return class VideoFrame {
    constructor(video) {
      Object.assign(this, {
        format: 'RGBA16F',
        colorSpace: { primaries: 'bt2020', transfer: 'smpte2084', fullRange: true },
        codedWidth: 1920, codedHeight: 1088,
        visibleRect: { width: 1920, height: 1080, top: 0 },
      }, overrides);
    }
    close() { this.closed = true; }
  };
}

test('行为：probeSource —— 未就绪返回空壳、就绪后采集色彩空间与补齐信息', () => {
  const sb = loadUtilsFn(['probeSource'], {
    VideoFrame: makeVideoFrame(),
    location: { href: 'https://site.example/x' },
  });
  const empty = sb.probeSource(null);
  assert.equal(empty.ok, false, 'null video → 空壳');
  assert.equal(empty.transfer, 0);

  const notReady = sb.probeSource(makeVideo({ readyState: 1 }));
  assert.equal(notReady.ok, false, 'readyState < 2 → 空壳');

  const v = makeVideo();
  const info = sb.probeSource(v);
  assert.equal(info.ok, true, '探测成功');
  assert.equal(info.transfer, 1, 'smpte2084 → PQ(1)');
  assert.equal(info.isHDR, true, 'transfer > 0 即 HDR');
  assert.equal(info.bt2020, true, 'primaries 含 2020');
  assert.equal(info.fullRange, true);
  assert.equal(info.codedHeight, 1088, '补齐到 16 倍数');
  assert.equal(info.visibleHeight, 1080, 'visibleRect 才是真画面');
  assert.equal(info.padded, true, '1088 > 1080 → padded');
  assert.equal(info.visibleTop, 0);
  assert.equal(v.__hdrVisionProbe, info, '成功结果缓存到 video 上');
  const again = sb.probeSource(v);
  assert.equal(again, info, '同 srcKey 命中缓存（不再 new VideoFrame）');
});

test('行为：probeSource —— 探测失败不缓存（瞬时故障不得被锁成永久 SDR）', () => {
  const sb = loadUtilsFn(['probeSource'], {
    VideoFrame: class {
      constructor() { throw new Error('decoder hiccup'); }
    },
  });
  const v = makeVideo();
  const info = sb.probeSource(v);
  assert.equal(info.ok, false, '失败 → ok:false');
  assert.match(info.error, /decoder hiccup/, '错误信息保留');
  assert.equal(v.__hdrVisionProbe, undefined, '失败不写缓存');
  const info2 = sb.probeSource(v);
  assert.equal(info2.ok, false, '下次仍重试（同一空壳）');
});

// ==================================================================
// 码率证据 / 自动调参采集
// ==================================================================
test('行为：readBitrateEvidence —— blob:/跨源/无条目一律 null（正向证据原则）', () => {
  const sb = loadUtilsFn(['readBitrateEvidence'], {
    location: { href: 'https://site.example/x' },
    performance: {
      now: () => 10_000,
      getEntriesByName: () => [],
    },
  });
  assert.equal(sb.readBitrateEvidence(makeVideo({ currentSrc: 'blob:https://site/x' })), null,
    'blob: 无资源条目');
  assert.equal(sb.readBitrateEvidence(makeVideo({ currentSrc: 'https://other.example/a.mp4' })), null,
    '跨源无 TAO');
  assert.equal(sb.readBitrateEvidence(makeVideo({ currentSrc: 'https://site.example/a.mp4' })), null,
    '同源但无条目（transferSize 非正数/缺失）');
});

test('行为：readBitrateEvidence —— 同源有条目时算出 kbps 并按档位判低码率', () => {
  const sb = loadUtilsFn(['readBitrateEvidence'], {
    location: { href: 'https://site.example/x', origin: 'https://site.example' },
    performance: {
      now: () => 11_000,
      getEntriesByName: () => [{
        transferSize: 4_000_000, startTime: 1_000,  // 32Mbit / 10s = 3200 kbps
      }],
    },
  });
  const ev = sb.readBitrateEvidence(makeVideo({ currentSrc: 'https://site.example/a.mp4' }));
  assert.equal(ev.kbps, 3200, '字节×8÷时长');
  assert.equal(ev.tier, '1080p', '1920×1080 档位');
  assert.equal(ev.lineKbps, S.BITRATE_LOW_LINE['1080p'], '档位线来自 schema 单源');
  assert.equal(ev.low, true, '3200 < 4000 低码线 → low');
});

test('行为：collectAutoTuneEvidence —— peak 缺失/越界都算缺失，证据包字段齐全', () => {
  const sb = loadUtilsFn(['collectAutoTuneEvidence', 'readBitrateEvidence', 'videoSrcKey'], {
    location: { href: 'https://site.example/x', origin: 'https://site.example' },
    performance: { now: () => 1, getEntriesByName: () => [] },
  });
  const probe = { transfer: 1, visibleWidth: 1920, visibleHeight: 1080 };
  // 越界值（如 999999）不能静默夹紧冒充已填
  const ev = sb.collectAutoTuneEvidence(makeVideo(), probe, { hdrPeakNits: 999999 });
  assert.equal(ev.peakMissing, true, '越界 → 物理事实缺失');
  assert.equal(ev.resolutionTier, '1080p');
  assert.equal(ev.transfer, 1);
  assert.equal(ev.stableForSec, 10, 'AUTO_TUNE_STABLE_MS / 1000');
  assert.equal(ev.bitrate, null, '无资源条目 → null');
  assert.equal(ev.srcKey, 'https://site.example/v.mp4', 'srcKey 与 videoSrcKey 同源');
  // 合法值 → 不缺失
  const ok = sb.collectAutoTuneEvidence(makeVideo(), probe,
    { hdrPeakNits: S.RANGES.hdrPeakNits.max });
  assert.equal(ok.peakMissing, false);
});

// ==================================================================
// 播放状态 / DRM / 污染
// ==================================================================
test('行为：shouldSkipHDRSource / videoSrcKey / isVideoPlaying', () => {
  const sb = loadUtilsFn(['shouldSkipHDRSource', 'videoSrcKey', 'isVideoPlaying']);
  assert.equal(sb.shouldSkipHDRSource({ hdrSourceMode: 'off' }), true, 'off 才跳过');
  assert.equal(sb.shouldSkipHDRSource({ hdrSourceMode: 'auto' }), false);
  assert.equal(sb.shouldSkipHDRSource({}), false, '缺省 auto 不跳过');

  assert.equal(sb.videoSrcKey({ currentSrc: 'https://a.example/x', src: 's' }), 'https://a.example/x',
    'currentSrc 优先');
  assert.equal(sb.videoSrcKey({ src: 's' }), 's', 'src 兜底');
  assert.equal(sb.videoSrcKey({}), '', '空 → 空串');
  const long = 'https://cdn.example/' + 'q'.repeat(200);
  assert.equal(sb.videoSrcKey({ src: long }).length, 96, '截断 96 字符（storage 载荷限额）');

  const playing = { paused: false, seeking: false, ended: false, readyState: 3, currentTime: 5 };
  assert.equal(sb.isVideoPlaying(playing), true, '五条件全满足');
  assert.equal(sb.isVideoPlaying({ ...playing, paused: true }), false, '暂停');
  assert.equal(sb.isVideoPlaying({ ...playing, seeking: true }), false, 'seek 中');
  assert.equal(sb.isVideoPlaying({ ...playing, ended: true }), false, '播完');
  assert.equal(sb.isVideoPlaying({ ...playing, readyState: 1 }), false, '未出帧');
  assert.equal(sb.isVideoPlaying({ ...playing, currentTime: 0 }), false, '未起播');
});

test('行为：isVideoPixelReadable —— 画布 1px 试读判污染，结论按 srcKey 缓存', () => {
  const mkCtx = (tainted) => ({
    drawImage() {},
    getImageData() { if (tainted) throw new Error('tainted canvas'); return { data: [] }; },
  });
  const sbClean = loadUtilsFn(['isVideoPixelReadable'], {
    document: { createElement: () => ({ getContext: () => mkCtx(false) }) },
  });
  const v = makeVideo();
  assert.equal(sbClean.isVideoPixelReadable(v), true, '可读');
  assert.equal(v.__hdrVisionReadable, true, '结论缓存');
  assert.equal(v.__hdrVisionReadableSrc, 'https://site.example/v.mp4', '键用完整 src 不截断');

  const sbTainted = loadUtilsFn(['isVideoPixelReadable'], {
    document: { createElement: () => ({ getContext: () => mkCtx(true) }) },
  });
  const vt = makeVideo();
  assert.equal(sbTainted.isVideoPixelReadable(vt), false, 'SecurityError → 不可读');
  assert.equal(sbTainted.isVideoPixelReadable(vt), false, '缓存命中不重试');

  // 未出帧时先放行（还没法判断）
  const sbEarly = loadUtilsFn(['isVideoPixelReadable'], {
    document: { createElement: () => { throw new Error('不应被调用'); } },
  });
  assert.equal(sbEarly.isVideoPixelReadable(makeVideo({ readyState: 1 })), true, '未就绪先放行');
});

test('行为：isTaintError / isDRMProtected', () => {
  const sb = loadUtilsFn(['isTaintError', 'isDRMProtected']);
  assert.equal(sb.isTaintError(new Error(' canvas is tainted ')), true, 'tainted');
  assert.equal(sb.isTaintError(new Error('Cross origin image ')), true, 'cross-origin');
  assert.equal(sb.isTaintError(new Error('some other failure')), false, '非污染错误');
  assert.equal(sb.isTaintError(null), false, 'null 安全');
  assert.equal(sb.isDRMProtected({ mediaKeys: {} }), true, 'mediaKeys 挂上即 DRM');
  assert.equal(sb.isDRMProtected({ webkitKeys: {} }), true, '旧 WebKit 键');
  assert.equal(sb.isDRMProtected({}), false, '无 keys');
  assert.equal(sb.isDRMProtected(null), false, 'null 安全');
});

// ==================================================================
// halfToFloat（校准探测回读）
// ==================================================================
test('行为：halfToFloat —— 常规值 / 规格化最小最大 / 特殊值', () => {
  const sb = loadUtilsFn(['halfToFloat']);
  assert.equal(sb.halfToFloat(0x3C00), 1.0, '1.0');
  assert.equal(sb.halfToFloat(0x4000), 2.0, '2.0');
  assert.equal(sb.halfToFloat(0x4900), 10.0, '10.0');
  assert.equal(sb.halfToFloat(0xC900), -10.0, '负数（符号位）');
  assert.equal(sb.halfToFloat(0x7BFF), 65504, '规格化最大值');
  assert.equal(sb.halfToFloat(0x0400), Math.pow(2, -14), '最小规格化指数');
  assert.equal(sb.halfToFloat(0x0001), Math.pow(2, -14) * (1 / 1024), '非规格化尾数');
  assert.equal(sb.halfToFloat(0x7C01), NaN, 'NaN');
  assert.equal(sb.halfToFloat(0x7C00), Infinity, '+Infinity');
  assert.equal(sb.halfToFloat(0xFC00), -Infinity, '-Infinity');
});

// ==================================================================
// niji overlay 轮询
// ==================================================================
test('行为：pollNijiLucid —— 500ms 节流、发现变化时通知订阅者、force 绕过节流', () => {
  const found = { width: 64, height: 64 };
  const sb = loadUtilsFn(['pollNijiLucid', 'findNijiLucidCanvas'], {
    document: { querySelector: () => found },
    performance: { now: () => 1_000 },
  });
  const notified = [];
  sb.nijiSubscribers.add((c) => notified.push(c));
  assert.equal(sb.pollNijiLucid(), found, '首次查询发现 canvas');
  assert.deepEqual(notified, [found], '发现变化广播一次');
  // 节流窗口内不重复查（querySelector 计数验证）
  let queries = 0;
  sb.document = { querySelector: () => { queries++; return found; } };
  assert.equal(sb.pollNijiLucid(), found, '节流内返回缓存值');
  assert.equal(queries, 0, '节流窗口内不再查询');
  sb.performance = { now: () => 2_000 };
  assert.equal(sb.pollNijiLucid(), found, '窗口外重新查询');
  assert.equal(queries, 1, '窗口外查询一次');
  // 无变化时不再广播
  notified.length = 0;
  sb.pollNijiLucid();
  assert.deepEqual(notified, [], '无变化不广播');
});

test('行为：startNijiPolling 幂等、stopNijiPolling 清理定时器', () => {
  const sb = loadUtilsFn(['startNijiPolling', 'stopNijiPolling', 'pollNijiLucid', 'findNijiLucidCanvas'], {
    document: { querySelector: () => null },
    performance: { now: () => 1 },
    setInterval: () => 'timer-id',
    clearInterval: (id) => { sb.cleared = id; },
  });
  sb.startNijiPolling();
  assert.equal(sb.nijiTimer, 'timer-id', '定时器已起');
  sb.startNijiPolling();
  assert.equal(sb.nijiTimer, 'timer-id', '重复 start 幂等（不叠定时器）');
  sb.stopNijiPolling();
  assert.equal(sb.nijiTimer, null, '定时器已清');
  assert.equal(sb.cleared, 'timer-id', '清理的是同一个 id');
  sb.stopNijiPolling();
  assert.equal(sb.nijiTimer, null, '重复 stop 不炸');
});

// ==================================================================
// 容器 position 引用计数
// ==================================================================
test('行为：acquire/releaseRelativeContainer —— 引用计数共享、归零还原 static', () => {
  const sb = loadUtilsFn(['acquireRelativeContainer', 'releaseRelativeContainer'], {
    window: { getComputedStyle: () => ({ position: 'static' }) },
  });
  const mkContainer = () => ({ style: { position: 'absolute' } });
  const c1 = mkContainer();
  assert.equal(sb.acquireRelativeContainer(c1), true, 'static 容器接管');
  assert.equal(c1.style.position, 'relative', '置 relative');
  assert.equal(sb.acquireRelativeContainer(c1), true, '二次 acquire 只计数');
  assert.equal(c1.style.position, 'relative', '仍 relative');
  sb.releaseRelativeContainer(c1);
  assert.equal(c1.style.position, 'relative', '计数未归零不还原');
  sb.releaseRelativeContainer(c1);
  assert.equal(c1.style.position, 'absolute', '归零还原原值');
  assert.equal(sb.containerPositionRefs.get(c1), undefined, 'WeakMap 条目清除');
  // 非 static 容器不接管
  const c2 = mkContainer();
  sb.window = { getComputedStyle: () => ({ position: 'fixed' }) };
  assert.equal(sb.acquireRelativeContainer(c2), false, 'fixed 不接管');
  assert.equal(c2.style.position, 'absolute', '样式未动');
  // null 安全
  assert.equal(sb.acquireRelativeContainer(null), false);
  sb.releaseRelativeContainer(null);
});

// ==================================================================
// clampUnit（合成 uniform 的最后防线）
// ==================================================================
test('行为：clampUnit —— 非有限走 fallback、域内透传、越界夹紧、未知字段走 fallback', () => {
  const sb = loadUtilsFn(['clampUnit']);
  const inRange = S.RANGES.exposure;
  assert.equal(sb.clampUnit('exposure', 0.5, 0), 0.5, '域内透传');
  assert.equal(sb.clampUnit('exposure', 999, 0), inRange.max, '越上界夹紧');
  assert.equal(sb.clampUnit('exposure', -999, 0), inRange.min, '越下界夹紧');
  assert.equal(sb.clampUnit('exposure', NaN, 0), 0, 'NaN → fallback');
  assert.equal(sb.clampUnit('exposure', 'abc', 0), 0, '非数字 → fallback');
  assert.equal(sb.clampUnit('exposure', undefined, 0), 0, 'undefined → fallback');
  // 未知字段名：返回 fallback（与其他 clamp 函数统一口径，不传脏值下游）
  assert.equal(sb.clampUnit('notARealField', 5, 7), 7, '未知字段 → fallback');
});

// ==================================================================
// resolveToneTargets（缓存 + 共享库兜底）
// ==================================================================
test('行为：resolveToneTargets —— 同参数命中缓存、共享库缺失走兜底', () => {
  const sb = loadUtilsFn(['resolveToneTargets']);
  const bt = { targetWhite: 1.2, targetMid: 0.5 };
  const r1 = sb.resolveToneTargets(bt, true);
  // 跨 realm 对象不能 deepEqual（vm 沙箱原型不同），逐字段断言
  assert.equal(r1.white, 1.2);
  assert.equal(r1.mid, 0.5);
  assert.equal(r1.lift, 0.78, '共享库缺失时的兜底解');
  const r2 = sb.resolveToneTargets(bt, true);
  assert.equal(r2, r1, '同 bt + 同目标 + 同画布 → 缓存命中（同对象）');
  const r3 = sb.resolveToneTargets({ targetWhite: 1.2, targetMid: 0.5 }, true);
  assert.notEqual(r3, r1, 'bt 对象不同 → 重新求解');
});

// ==================================================================
// computeUniformData 的关键分支（dualLayer 夹紧 / highlightCeiling 额度）
// ==================================================================
test('行为：computeUniformData —— dualLayer 层数夹紧 1~4、highlightCeiling 被 headroom 封顶', () => {
  const sb = loadUtilsFn(['clampUnit', 'resolveToneTargets', 'computeUniformData']);
  const base = S.deepClone(S.DEFAULT_SETTINGS);
  const out = new Float32Array(FIELDS.length);

  const s1 = S.deepClone(base);
  s1.dualLayer = { enabled: true, layers: 99 };
  sb.computeUniformData(s1, 96, 48, 1 / 96, 1 / 48, 0, null, out, {});
  assert.equal(out[U.dualLayerCount], 4, '99 → 夹到 4');
  assert.equal(out[U.dualLayerEnabled], 1.0, '层数 > 1 → 双层开');

  const s0 = S.deepClone(base);
  s0.dualLayer = { enabled: false, layers: 3 };
  sb.computeUniformData(s0, 96, 48, 1 / 96, 1 / 48, 0, null, out, {});
  assert.equal(out[U.dualLayerCount], 1, 'enabled=false → 单层');
  assert.equal(out[U.dualLayerEnabled], 0.0, '双层关');

  const legacy = S.deepClone(base);
  legacy.dualLayer = { enabled: true };  // 旧配置只有 enabled
  sb.computeUniformData(legacy, 96, 48, 1 / 96, 1 / 48, 0, null, out, {});
  assert.equal(out[U.dualLayerCount], 2, '缺 layers → enabled 推 2 层（1.2.66 行为）');

  // headroom = displayPeak / refWhiteNits：1000 nits 屏 + 35% 白点 → 4.55×
  const hi = S.deepClone(base);
  hi.highlightCeiling = 1.2;
  hi.hdrPeakNits = 1000;
  sb.computeUniformData(hi, 96, 48, 1 / 96, 1 / 48, 0, null, out, {});
  const sliderNits = S.sliderToNits(35);
  const expect = Math.min(1.2, Math.max(1.0, 1000 / Math.max(sliderNits, 1)));
  assert.ok(Math.abs(out[U.highlightCeiling] - expect) < 1e-6,
    '上限 = min(设定, max(1, headroom))，与 utils.js 同源公式');
});

// ==================================================================
// 视频盒子稳定化（2.1 修复：视频加载时页面向下跳动 / CLS）
// ==================================================================
test('行为：视频盒子稳定化 —— 16:9 占位 → 元数据修正真实比例 → 销毁释放', () => {
  const mk = (over = {}) => ({
    style: { aspectRatio: '' },
    attrs: over.attrs || new Set(),
    videoWidth: over.videoWidth, videoHeight: over.videoHeight,
    cssHeight: over.cssHeight || 'auto',
    hasAttribute: (n) => mkAttrs(over).has(n),
  });
  // hasAttribute 闭包按次读取 attrs（避免共享 Set 被用例间污染）
  function mkAttrs(over) { return over.attrs || new Set(); }
  const sb = loadUtilsFn(['stabilizeVideoAspect', 'correctVideoAspect', 'releaseVideoAspect'], {
    getComputedStyle: (el) => ({ height: el.cssHeight }),
    aspectStabilized: new WeakMap(),   // utils.js 模块级状态，抽取单函数时一并注入
  });

  // 1) 元数据未到：锁 16:9 占位，下方内容不再随 loadedmetadata 整体下跳
  const v = mk();
  assert.equal(sb.stabilizeVideoAspect(v, 16 / 9), true, '未干预过的视频应写入占位比例');
  assert.ok(Math.abs(parseFloat(v.style.aspectRatio) - 16 / 9) < 1e-9, '占位 = 16:9');

  // 2) 幂等：重复调用不重复写、不覆盖
  assert.equal(sb.stabilizeVideoAspect(v, 16 / 9), false, '已锁过不重复写');

  // 3) 有 width/height 属性：浏览器原生按属性占位，跳过
  const attrV = mk({ attrs: new Set(['width', 'height']) });
  assert.equal(sb.stabilizeVideoAspect(attrV, 16 / 9), false, '带属性跳过');
  assert.equal(attrV.style.aspectRatio, '', '未写入');

  // 4) 站点已固定高度：aspect-ratio 不参与排版，跳过
  const fixedV = mk({ cssHeight: '480px' });
  assert.equal(sb.stabilizeVideoAspect(fixedV, 16 / 9), false, '固定高度跳过');

  // 5) 元数据到达：真实比例覆盖占位（16:9 猜中则零变化，猜错不留误差）
  //    correctVideoAspect 读的是 videoWidth/videoHeight —— 必须先注入尺寸，
  //    否则它按「元数据未到」正确返回 false（此处曾漏赋值，测试自身漂移）。
  v.videoWidth = 1920; v.videoHeight = 1080;
  assert.equal(sb.correctVideoAspect(v), true, '元数据已到 → 修正');
  assert.equal(v.style.aspectRatio, '1.777778', '1920×1080 → 1.777778');
  const vertical = mk();
  sb.stabilizeVideoAspect(vertical, 16 / 9);
  vertical.videoWidth = 1080; vertical.videoHeight = 1920;
  sb.correctVideoAspect(vertical);
  assert.equal(vertical.style.aspectRatio, '0.562500', '竖屏 1080×1920 → 0.562500（toFixed(6)）');

  // 6) 元数据未到就 correct：不动作（等待 loadedmetadata）
  const early = mk();
  sb.stabilizeVideoAspect(early, 16 / 9);
  assert.equal(sb.correctVideoAspect(early), false, 'videoWidth=0 时不修正');

  // 7) 销毁：移除我们写入的比例，页面回到原生行为
  assert.equal(sb.releaseVideoAspect(v), true, '释放');
  assert.equal(v.style.aspectRatio, '', '内联比例已清除');

  // 8) 站点在我们之后覆写自己的比例：release 不清它的资产
  const siteV = mk();
  sb.stabilizeVideoAspect(siteV, 16 / 9);
  siteV.style.aspectRatio = '1.5';   // 站点 JS 后写
  assert.equal(sb.releaseVideoAspect(siteV), true, '仍记为我们干预过');
  assert.equal(siteV.style.aspectRatio, '1.5', '站点写的比例保留');
});

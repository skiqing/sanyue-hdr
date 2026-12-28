'use strict';
/**
 * 2.2.14（C3）：诊断补全护栏。
 *
 * 覆盖：
 *   - rife-rt.js：生产路径 submit 计数（pair 一对一次，多相位只加一次）+ 返回 stats
 *   - rife.js：调优来源（cache/fresh/disabled/timeout/fail/invalid）记录 + getRuntimeInfo
 *   - video.js：readDiagnostics().rife 新字段（adapter/features/tier/halfRate/duty/
 *     input/inputMs/inputCpuMs/submits/tune）；输入重采样 GPU 计时探针 + 占空比累加
 *   - popup：新字段渲染 + 两个 locale 文件的键齐全
 *
 * 运行：node --test tools/test/*.test.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const test = require('node:test');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const videoSrc = read('src/content/video.js');
const rifeSrc = read('src/content/rife.js');
const rifeRtSrc = read('src/content/rife-rt.js');
const popupSrc = read('src/popup/popup.js');
const localeZh = JSON.parse(read('_locales/zh_CN/messages.json'));
const localeEn = JSON.parse(read('_locales/en/messages.json'));

test('2.2.14（C3）rife-rt：submit 计数覆盖生产路径，多相位单 submit 只记一次', () => {
  const statsAt = rifeRtSrc.indexOf('const stats = { submits: 0, pairs: 0, phases: 0 };');
  assert.ok(statsAt > 0, 'createRT 需建立 stats 计数对象');
  assert.ok(rifeRtSrc.includes('setStatic, pollStatic, pollStaticRaw, stats, linearFlow, bufferBytes: bufferBytesTotal };'), 'rt 返回对象暴露 stats 与中间缓冲字节数');

  // recordMulti：唯一 submit 前计数一次，phases 按 ts.length 累计
  const rmAt = rifeRtSrc.indexOf('function recordMulti(a, b, ts, outTexs, timedSlot, tsEndTs) {');
  const rmBody = rifeRtSrc.slice(rmAt, rifeRtSrc.indexOf('\n  function runPairMulti(a, b, ts, outTexs)', rmAt));
  assert.equal((rmBody.match(/stats\.submits\+\+/g) || []).length, 1, 'recordMulti 只计一次 submit');
  assert.ok(rmBody.includes('stats.submits++; stats.pairs++; stats.phases += ts.length;'), 'multi：一 submit/一对/全相位');
  assert.ok(rmBody.indexOf('stats.submits++') < rmBody.indexOf('device.queue.submit([enc.finish()]);'),
    '计数在 submit 之前');
  assert.equal((rmBody.match(/device\.queue\.submit\(/g) || []).length, 1, 'recordMulti 单次 submit');

  // runPair：trunk+head 单 submit 同样计一次
  const rpAt = rifeRtSrc.indexOf('function runPair(a, b, t, outTex) {');
  const rpBody = rifeRtSrc.slice(rpAt, rifeRtSrc.indexOf('\n  // ★ 2.2.2：pass 级 GPU 计时', rpAt));
  assert.ok(rpBody.includes('stats.submits++; stats.pairs++; stats.phases++;'), 'runPair：一 submit/一对/一相位');

  // 计时提交统一入口：槽位忙时回退普通路径不计数；编码抛错归还槽位
  const tmAt = rifeRtSrc.indexOf('function timedMutation(fallback, prepare) {');
  assert.ok(tmAt > 0, '存在计时提交统一入口');
  const tmBody = rifeRtSrc.slice(tmAt, rifeRtSrc.indexOf('\n  // ★ 2.2.2：pass 级 GPU 计时', tmAt));
  assert.ok(tmBody.includes('slot.busy = true;') && tmBody.includes('slot.busy = false;'),
    '统一入口负责占位与异常归还');
  assert.ok(tmBody.indexOf('fallback();') < tmBody.indexOf('slot.busy = true;'),
    '无槽位先回退普通提交（不占位、不计数）');
  assert.ok(tmBody.includes('return { gpuMs: Promise.resolve(null) };'), '回退返回空计时');
  assert.ok(!tmBody.includes('stats.submits++'), '回退分支不重复计数');

  // runPairTimed：计时分支自 submit，补计数；回退分支走 runPair 不重复计
  const rptAt = rifeRtSrc.indexOf('function runPairTimed(a, b, t, outTex) {');
  assert.ok(rptAt > 0, '存在 runPairTimed');
  const rptBody = rifeRtSrc.slice(rptAt, rifeRtSrc.indexOf('\n  // ★ 2.2.8：多相位一次 trunk', rptAt));
  assert.ok(rptBody.includes('timedMutation(() => runPair(a, b, t, outTex),'), '回退走 runPair');
  assert.equal((rptBody.match(/stats\.submits\+\+/g) || []).length, 1, '计时分支只计一次 submit');
  assert.ok(rptBody.includes('stats.submits++; stats.pairs++; stats.phases++;'));
  const rptStats = rptBody.indexOf('stats.submits++');
  assert.ok(rptStats < rptBody.indexOf('device.queue.submit([enc.finish()]);'), '计数在 submit 之前');

  // runPairMultiTimed 的回退调 runPairMulti（不重复计）
  const rmtAt = rifeRtSrc.indexOf('function runPairMultiTimed(a, b, ts, outTexs) {');
  const rmtBody = rifeRtSrc.slice(rmtAt, rmtAt + 300);
  assert.ok(rmtBody.includes('() => runPairMulti(a, b, ts, outTexs)'), '回退走 runPairMulti');
  assert.ok(rmtBody.includes('recordMulti(a, b, ts, outTexs, slot, true)'), '计时分支复用 recordMulti');
  assert.equal((rmtBody.match(/stats\.submits\+\+/g) || []).length, 0, '多相位 timed 不在外层重复计数');

  // prepPair / runT（半速拆分回退路径）各自计数
  const ppAt = rifeRtSrc.indexOf('function prepPair(a, b) {');
  const ppBody = rifeRtSrc.slice(ppAt, rifeRtSrc.indexOf('\n  // head recording', ppAt));
  assert.ok(ppBody.includes('stats.submits++; stats.pairs++;'), 'prepPair 计 trunk submit');
  const rtAt = rifeRtSrc.indexOf('function runT(t, outTex) {');
  const rtBody = rifeRtSrc.slice(rtAt, rifeRtSrc.indexOf('\n  // half-speed path: prep pair', rtAt));
  assert.ok(rtBody.includes('stats.submits++; stats.phases++;'), 'runT 计 head submit');
});

// ---- rife.js 调优来源记录：VM 沙箱载入真实 rife.js ----
const TUNE_KEY = 'amd:rdna-2|96x96|80x45';
const TUNE_STORE_KEY = 'hdr_vision_rife_conv_tune';
const GOOD_TUNE = { v4: true, coc: 4, slab: 12, wgx: 16, ms: 0.1, s2: { v4: true, coc: 8, slab: 6, ms: 0.08 } };
const MANIFEST = {
  'block0.convblock.0.0.weight': { shape: [96, 96, 3, 3], offset: 0 },
  'block0.conv0.0.0.weight': { shape: [48, 6, 3, 3], offset: 0 },
};

function makeDevice() {
  return {
    features: new Set(['shader-f16', 'timestamp-query', 'subgroups']),
    __hdrAdapterInfo: { vendor: 'amd', architecture: 'rdna-2', device: '' },
    queue: { onSubmittedWorkDone: async () => {} },
  };
}

function makeRifeCtx({ entries, dataset, tuneImpl } = {}) {
  const data = entries ? { [TUNE_STORE_KEY]: { v: 3, entries } } : {};
  const ctx = {
    console: { info() {}, warn() {}, error() {}, log() {} },
    performance: { now: () => Date.now() },
    setTimeout,
    clearTimeout,
    document: { documentElement: { dataset: dataset || {} } },
    chrome: {
      runtime: { getURL: (p) => 'ext://' + p },
      storage: {
        local: {
          get: async (key) => (key in data ? { [key]: data[key] } : {}),
          set: async (obj) => { Object.assign(data, obj); },
        },
      },
    },
    fetch: async (url) => {
      const s = String(url);
      if (s.endsWith('.bin')) return { ok: true, arrayBuffer: async () => new ArrayBuffer(16) };
      if (s.endsWith('.json')) return { ok: true, json: async () => MANIFEST };
      return { ok: false };
    },
    tuneConvRB: tuneImpl || (() => Promise.resolve(GOOD_TUNE)),
    createRT: async () => ({ stats: { submits: 3, pairs: 3, phases: 6 }, destroy() {} }),
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(rifeSrc, ctx);
  return ctx;
}

test('2.2.14（C3）rife.js：调优来源记录 + getRuntimeInfo 返回 tune/stats', async () => {
  // 首次调优
  const c1 = makeRifeCtx();
  const d1 = makeDevice();
  await c1.HdrRife.ensureRT(d1, 1280, 720);
  let info = c1.HdrRife.getRuntimeInfo(d1, 1280, 720);
  assert.equal(info.tune && info.tune.status, 'fresh', '首次调优记 fresh');
  assert.ok(info.tune.desc.includes('v4 coc4/slab12'), '带参数描述');
  assert.ok(info.tune.ms >= 0 && info.tune.ms !== null, '带耗时');
  assert.deepEqual({ ...info.stats }, { submits: 3, pairs: 3, phases: 6 }, '透出 rt stats');

  // 持久化缓存命中
  const c2 = makeRifeCtx({ entries: { [TUNE_KEY]: { tune: GOOD_TUNE, at: 1, ms: 5000 } } });
  const d2 = makeDevice();
  await c2.HdrRife.ensureRT(d2, 1280, 720);
  info = c2.HdrRife.getRuntimeInfo(d2, 1280, 720);
  assert.equal(info.tune && info.tune.status, 'cache', '缓存命中记 cache');
  assert.equal(info.tune.ms, 0, '缓存命中零等待');

  // 禁用
  const c3 = makeRifeCtx({ dataset: { rifeTune: '0' } });
  const d3 = makeDevice();
  await c3.HdrRife.ensureRT(d3, 1280, 720);
  info = c3.HdrRife.getRuntimeInfo(d3, 1280, 720);
  assert.equal(info && info.tune && info.tune.status, 'disabled', 'dataset.rifeTune=0 记 disabled');

  // 调优抛错
  const c4 = makeRifeCtx({ tuneImpl: async () => { throw new Error('boom'); } });
  const d4 = makeDevice();
  const rt = await c4.HdrRife.ensureRT(d4, 1280, 720);
  assert.ok(rt, '调优失败仍返回 rt');
  info = c4.HdrRife.getRuntimeInfo(d4, 1280, 720);
  assert.equal(info && info.tune && info.tune.status, 'fail', '调优抛错记 fail');

  // 未知设备/未建 rt 不抛
  const infoNone = c4.HdrRife.getRuntimeInfo(makeDevice(), 640, 368);
  assert.deepEqual({ tune: infoNone.tune, stats: infoNone.stats }, { tune: null, stats: null });
});

test('2.2.14（C3）video：输入计时探针、占空比累加与重置/销毁锚点', () => {
  // 输入重采样 GPU 计时探针（timestamp-query）
  assert.ok(videoSrc.includes('_ensureRifeInputProbe() {'), '输入探针初始化方法');
  assert.ok(videoSrc.includes('_readRifeInputGpuTime() {'), '输入探针读回方法');
  assert.ok(/_rifeInProbeOn = true;/.test(videoSrc), '创建成功置探针开');
  assert.ok(/_rifeInTq = dev\.createQuerySet\(\{ type: 'timestamp', count: 2 \}\);/.test(videoSrc), '2 点时间戳');
  const drawAt = videoSrc.indexOf('_rifeInputDraw(pipeline, bindGroup, view) {');
  const drawBody = videoSrc.slice(drawAt, videoSrc.indexOf('\n  }', drawAt));
  assert.ok(drawBody.includes('beginningOfPassWriteIndex: 0'), 'ext 路径 pass 起始时间戳');
  assert.ok(drawBody.includes('endOfPassWriteIndex: 1'), '重采样结束时间戳');
  assert.ok(drawBody.includes('encoder.resolveQuerySet(this._rifeInTq, 0, 2, this._rifeInResolve, 0);'), '同 encoder 解析');
  assert.ok(drawBody.includes('if (probed) this._readRifeInputGpuTime();'), '读回不阻塞本帧');
  assert.ok(drawBody.includes("((this._rifeInDrawCount++ & 3) === 0)"), '每 4 帧采样一次');
  assert.ok(drawBody.includes('this._rifeInputSubmits = (this._rifeInputSubmits || 0) + 1;'), '输入 submit 计数');
  assert.ok(drawBody.includes('this._rifeInputFrames = (this._rifeInputFrames || 0) + 1;'), '输入帧计数');

  // 主线程取帧提交耗时窗口
  assert.ok(videoSrc.includes('const inputT0 = performance.now();'), '量取帧提交耗时');
  assert.ok(videoSrc.includes('this._rifeInputCpuTimes.push(performance.now() - inputT0);'), '记录 CPU 耗时');
  assert.ok(/if \(this\._rifeInputCpuTimes\.length > 16\) this\._rifeInputCpuTimes\.shift\(\);/.test(videoSrc),
    'CPU 耗时窗口 16 条');

  // 占空比累加：
  assert.ok(videoSrc.includes('const dutyNow = performance.now();'), '占空比时间戳');
  assert.ok(videoSrc.includes('this._rifeDutyPct = Math.round((this._rifeDutyBusy / this._rifeDutySpan) * 1000) / 10;'),
    '按忙时/跨度计算百分比');
  assert.ok(videoSrc.includes('if (dt > 0 && dt < 1000) {'), '忽略 >1s 暂停空档');
  assert.ok(videoSrc.includes('_resetRifeDuty() {'), '占空比清零方法');
  const resetAt = videoSrc.indexOf('_resetRifeState() {');
  const resetBody = videoSrc.slice(resetAt, videoSrc.indexOf('\n  }', resetAt));
  assert.ok(resetBody.includes('this._resetRifeDuty();'), '状态重置清占空比');
  assert.ok(resetBody.includes('this._rifeInTimes = [];'), '状态重置清输入耗时窗口');
  const tierAt = videoSrc.indexOf('_rifeOnTierChange(why) {');
  const tierBody = videoSrc.slice(tierAt, videoSrc.indexOf('\n  }', tierAt));
  assert.ok(tierBody.includes('this._resetRifeDuty();'), '换档清占空比窗口');

  // destroy 释放探针资源
  const destroyAt = videoSrc.indexOf('// ★ 2.2.14（C3）：输入计时探针资源');
  assert.ok(destroyAt > 0, 'destroy 清理段存在');
  const seg = videoSrc.slice(destroyAt, destroyAt + 1200);
  assert.ok(seg.includes('this._rifeInTq?.destroy()') && seg.includes('this._rifeInResolve?.destroy()')
    && seg.includes('this._rifeInBuf?.destroy()'), '释放 querySet / resolve / readback 缓冲');
});

test('2.2.14（C3）video：readDiagnostics().rife 字段补全（VM 行为）', () => {
  const start = videoSrc.indexOf('  readDiagnostics() {');
  const end = videoSrc.indexOf('  // ★ P2-11', start);
  const block = videoSrc.slice(start, end).replace('  readDiagnostics() {', '  function readDiagnostics() {');
  const ctx = {
    globalThis: null,
    HdrRife: {
      getRuntimeInfo: () => ({
        tune: { status: 'cache', desc: 'v4 coc4/slab12', ms: 0 },
        stats: { submits: 4, pairs: 4, phases: 8 },
      }),
    },
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(block + '\nthis.fn = readDiagnostics;', ctx);

  const features = new Set(['shader-f16', 'subgroups', 'timestamp-query']);
  const device = {
    features,
    __hdrAdapterInfo: {
      vendor: 'amd', architecture: 'rdna-2', device: 'RX 6800 XT',
      deviceType: 'discrete-gpu', description: 'AMD Radeon RX 6800 XT',
    },
  };
  const r = ctx.fn.call({
    settings: { frameInterpolation: 2, rifeMultiplier: 2, capturePath: 'auto' },
    probe: {},
    useExternalTexture: true,
    device,
    shared: { adapterInfo: device.__hdrAdapterInfo },
    hdrMode: 0,
    _rifeGpuTimes: [8, 9, 10, 11],
    _rifeTexW: 1280,
    _rifeTexH: 720,
    _rifeTierIdx: 1,
    _rifeHalfRate: true,
    _rifeDownscaleFactor: 2 / 3,
    _rifeInputPath: 'ext',
    _rifeInTimes: [0.2, 0.3],
    _rifeInputCpuTimes: [0.04, 0.06],
    _rifeInputSubmits: 60,
    _rifeInputFrames: 60,
    _rifeDutyPct: 23.4,
    _rifeEffMul: 2.5,
    _rifeOutFps: 60,
    _rifeMidTexs: [{}, {}],
  });
  const rf = r.rife;
  assert.equal(rf.mode, 'rife');
  assert.equal(rf.status, 'active');
  assert.equal(rf.adapter, 'AMD Radeon RX 6800 XT');
  assert.deepEqual(Array.from(rf.features), ['shader-f16', 'subgroups', 'timestamp-query']);
  assert.equal(rf.tier, 1);
  assert.equal(rf.halfRate, true);
  assert.equal(rf.duty, 23.4);
  assert.equal(rf.input, 'ext');
  assert.equal(rf.inputMs, 0.25, '输入 pass GPU 耗时均值 2 位小数');
  assert.equal(rf.inputCpuMs, 0.05, '主线程取帧耗时均值 3 位小数');
  assert.deepEqual(JSON.parse(JSON.stringify(rf.submits)), {
    rife: 4, pairs: 4, phases: 8, perPair: 1, input: 60, inputFrames: 60,
  });
  assert.deepEqual(JSON.parse(JSON.stringify(rf.tune)), { status: 'cache', desc: 'v4 coc4/slab12', ms: 0 });
  assert.equal(rf.gpuMs, 9.5);

  // 无 device / 无 HdrRife（旧脚本或最小上下文）不抛且字段为空
  delete ctx.HdrRife;
  const r2 = ctx.fn.call({
    settings: { frameInterpolation: 2 },
    probe: {},
    useExternalTexture: true,
    hdrMode: 0,
    _rifeGpuTimes: [],
  });
  assert.equal(r2.rife.mode, 'rife');
  assert.equal(r2.rife.status, 'warming');
  assert.equal(r2.rife.adapter, null);
  assert.deepEqual(Array.from(r2.rife.features), []);
  assert.equal(r2.rife.duty, null);
  assert.equal(r2.rife.inputMs, null);
  assert.equal(r2.rife.tune, null);
  assert.equal(r2.rife.submits.rife, null);
  assert.equal(r2.rife.submits.perPair, null);

  // ★ 2026-12-25（P1 遗留）：上限自动关闭 → status 'capped'（不再与 warming:false 自相矛盾）
  const r3 = ctx.fn.call({
    settings: { frameInterpolation: 2 },
    probe: {},
    useExternalTexture: true,
    hdrMode: 0,
    _rifeGpuTimes: [],
    _rifeFpsCapped: true,
    _rifeCapFps: 60,
  });
  assert.equal(r3.rife.status, 'capped');
  assert.equal(r3.rife.warming, false);
  assert.equal(r3.rife.capped, 60);
});

test('2.2.14（C3）_noteRifeGpuMs 占空比：窗口满 1s 计算忙时占比并滚动', () => {
  const s = videoSrc.indexOf('  _noteRifeGpuMs(gpuMs, pairWallMs) {');
  const e = videoSrc.indexOf('  _rifeOnTierChange(why) {', s);
  const block = videoSrc.slice(s, e).replace('  _noteRifeGpuMs(gpuMs, pairWallMs) {', '  function _noteRifeGpuMs(gpuMs, pairWallMs) {');
  let now = 0;
  const ctx = {
    performance: { now: () => now },
    document: { documentElement: { dataset: {} } },
    console: { info() {}, warn() {} },
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(block + '\nthis.fn = _noteRifeGpuMs;', ctx);
  const self = {
    _rifeGpuTimes: [], _rifeDutyAt: 0, _rifeDutyBusy: 0, _rifeDutySpan: 0, _rifeDutyPct: null,
    _srcFps: 30, _cbFps: 30, _rifeHalfRate: false, _rifeTierIdx: 0, _rifeDegraded: false,
    // ★ 2026-12-23（P0-A/B）：钩子注入（部分方法自足桩）
    _rifeDisplayHidden: () => false,
    _rifePresentStalled: () => false,
    _rifePlaybackRate: () => 1,
    _rifeWallSrcFps: () => 30,
  };
  const samples = [[1000, 10], [1400, 10], [1800, 10], [2200, 10]];
  for (const [t, ms] of samples) {
    now = t;
    ctx.fn.call(self, ms);
  }
  // dt: 400×3=1200ms 跨度，忙时 10+10+10=30ms → 2.5%
  assert.equal(self._rifeDutyPct, 2.5, '占空比 = 忙时 / 跨度');
  assert.equal(self._rifeDutySpan, 0, '窗口满后清零滚动');
  // 长空档（>1s，暂停）不累计
  now = 11120;
  ctx.fn.call(self, 5);
  now = 11120 + 500;
  ctx.fn.call(self, 5);
  assert.equal(self._rifeDutyPct, 2.5, '空档后重新起窗，不把暂停算进占空比');
  assert.equal(self._rifeDutySpan, 500, '新窗口跨度只算有效间隔');
  assert.equal(self._rifeDutyBusy, 5, '新窗口忙时只算新样本');
});

test('2.2.14（C3）popup + locale：新增诊断字段渲染与双语键齐全（2.2.21 精简后保留核心）', () => {
  const keys = [
    'diagRifeOut', 'diagRifeDuty', 'diagRifeInput',
    'diagRifeTier', 'diagRifeHalf', 'diagRifeDownscale',
  ];
  for (const k of keys) {
    assert.ok(localeZh[k] && localeZh[k].message, 'zh_CN 缺 ' + k);
    assert.ok(localeEn[k] && localeEn[k].message, 'en 缺 ' + k);
    assert.ok(popupSrc.includes("'" + k + "'"), 'popup 未使用 ' + k);
  }
  // 2.2.21：呈现帧率归「帧时序」、提交/调优属内部计数，不再占帧插值行
  for (const k of ['diagRifePresentFps', 'diagRifeSubmits',
    'diagRifeTuneCache', 'diagRifeTuneFresh', 'diagRifeTuneDisabled',
    'diagRifeTuneTimeout', 'diagRifeTuneFail', 'diagRifeTuneInvalid']) {
    assert.equal(localeZh[k], undefined, 'zh_CN 应移除冗余键 ' + k);
    assert.equal(localeEn[k], undefined, 'en 应移除冗余键 ' + k);
  }
  const at = popupSrc.indexOf('// ★ 2.2.14（C3）：诊断补全');
  assert.ok(at > 0, 'popup 渲染段存在');
  const seg = popupSrc.slice(at, at + 2200);
  for (const needle of [
    "tr('diagRifeOut'", "tr('diagRifeDuty'", "tr('diagRifeInput'",
    "tr('diagRifeTier'", 'rf.duty', 'rf.inputMs',
  ]) {
    assert.ok(seg.includes(needle), 'popup 渲染缺少 ' + needle);
  }
});

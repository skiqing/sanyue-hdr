'use strict';
/**
 * 2.2.21：诊断详情精简后的结构 / 展示位置 / 数据一致性护栏。
 *
 * 覆盖：
 *   - popup.html 的分组与行顺序 == buildDiagRows() 的行顺序（屏幕上有的，复制里也有）
 *   - 每个诊断行都有 DOM 节点与 el 映射，冗余行不再出现
 *   - 可读语义：path/reason/hdrMode/canvas 代码翻译、尺寸收敛、补齐/绿边合并
 *   - 帧时序/帧插值只保留核心字段（累计已画、呈现、提交/对、调优不再展示）
 *   - copyDiagnostics 输出带【分组】标题，与界面共用同一份行数据
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const test = require('node:test');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const popup = read('src/popup/popup.js');
const popupHtml = read('src/popup/popup.html');
const zh = JSON.parse(read('_locales/zh_CN/messages.json'));
const en = JSON.parse(read('_locales/en/messages.json'));

function fnAt(src, needle) {
  const at = src.indexOf(needle);
  assert.ok(at >= 0, '测试锚点丢失：找不到 ' + needle);
  return at;
}

function makeCtx(overrides) {
  const ctx = {
    EXT_VERSION: '2.2.21',
    lastConn: { state: 'ok', version: '2.2.21' },
    lastDiag: {
      videoTotal: 1,
      videoIndex: 1,
      pipelineError: '',
      gpu: { adapter: 'Test GPU', initialized: true, lost: false, pipelineError: '', hasVideoElement: true },
      video: {
        path: 'external', reason: 'zero-copy', uploadMB: 0,
        padded: false, padProbe: 'idle', coded: '', visible: '',
        greenRows: 0, manualCrop: 0, extPadTop: 0, extPadBottom: 0,
        hdrMode: 0, canvas: 'rgba16float',
        canvasSize: '1920x1080', srcSize: '1920x1080', displaySize: '1920x1080', dpr: 1, sizeCap: 1,
        framesDrawn: 120, cbFrames: 120, cbFps: 60, drawFps: 60, srcFps: 30, playbackRate: 1,
        presentedFrames: 120, paceGap: 0, paceDrift: 0, dropFps: 0, decodedFps: 0,
        paused: false, renderMs: 4.2, frameBudgetMs: 16.7, procMs: 5, procMsMax: 6,
        skips: {}, backoffInSec: 0, cbErrors: 0,
        rife: { mode: 'off' },
      },
      autoTune: { enabled: true, applied: {}, previous: {} },
    },
    settings: {
      hdrSourceMode: 'off',
      deband: { enabled: true },
      sharpen: { enabled: false },
      dualLayer: { layers: 2 },
      mappingMode: 'power',
    },
    t: (k, f) => (f == null ? '' : f),
    tf: (k, f, vars) => String(f == null ? '' : f)
      .replace(/\{(\w+)\}/g, (m, n) => (vars && vars[n] != null ? String(vars[n]) : m)),
  };
  Object.assign(ctx, overrides || {});
  ctx.resolveHdrSource = (diag, cfg) => {
    const mode = (cfg && cfg.hdrSourceMode) || 'auto';
    if (mode === 'off' || mode === 'sdr') return false;
    if (mode === 'pq' || mode === 'hlg') return true;
    return !!(diag && diag.video && diag.video.hdrMode > 0);
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  const s = fnAt(popup, 'function diagFill(');
  const e = fnAt(popup, 'function renderDiagnostics()');
  vm.runInContext(popup.slice(s, e) + '\nthis.fn = buildDiagRows; this.groups = diagGroupLabels;', ctx);
  return ctx;
}

function rowsMap(ctx) {
  const m = {};
  for (const r of ctx.fn()) m[r.id] = r;
  return m;
}

function video(ctx, patch) {
  Object.assign(ctx.lastDiag.video, patch);
}

test('2.2.21 结构：弹窗 DOM 的行顺序、分组顺序与 buildDiagRows() 完全一致', () => {
  const bodyStart = fnAt(popupHtml, 'id="diag-body"');
  const body = popupHtml.slice(bodyStart, popupHtml.indexOf('id="diag-copy"', bodyStart));
  // 行值节点（<b id="diag-xxx">）顺序 = 屏幕上的行顺序
  const domIds = [...body.matchAll(/<b id="(diag-[a-z-]+)">/g)].map((m) => m[1]);
  assert.deepEqual(domIds, [
    'diag-source', 'diag-gpu', 'diag-error',
    'diag-chain', 'diag-path', 'diag-size', 'diag-edge', 'diag-hdr', 'diag-curve',
    'diag-pace', 'diag-skip', 'diag-rife',
    'diag-auto-tune',
  ], '诊断行顺序固定为：运行环境 → 渲染管线 → 帧率与性能 → 自动调参');

  // 分组标题顺序
  const domGroups = [...body.matchAll(/class="diag-group-title" data-i18n="(diagGroup\w+)"/g)].map((m) => m[1]);
  assert.deepEqual(domGroups, ['diagGroupEnv', 'diagGroupPipeline', 'diagGroupPerf', 'diagGroupAutoTune']);

  // buildDiagRows 的行顺序必须与 DOM 一致（复制与展示同源）
  const ctx = makeCtx();
  ctx.lastDiag.pipelineError = 'boom'; // 让隐藏行也出现，验证其位置
  const rows = [...ctx.fn()];
  assert.deepEqual(rows.map((r) => r.id), [
    'diagSource', 'diagGpu', 'diagError',
    'diagChain', 'diagPath', 'diagSize', 'diagEdge', 'diagHdr', 'diagCurve',
    'diagPace', 'diagSkip', 'diagRife',
    'diagAutoTune',
  ]);
  const groupOrder = ['env', 'pipeline', 'perf', 'autotune'];
  let last = -1;
  for (const r of rows) {
    assert.ok(r.group, r.id + ' 必须归属某个分组');
    const idx = groupOrder.indexOf(r.group);
    assert.ok(idx >= last, r.id + ' 的分组顺序不得回退');
    last = idx;
  }
  assert.deepEqual([...rows.filter((r) => r.group === 'env').map((r) => r.id)],
    ['diagSource', 'diagGpu', 'diagError']);
  assert.deepEqual([...rows.filter((r) => r.group === 'pipeline').map((r) => r.id)],
    ['diagChain', 'diagPath', 'diagSize', 'diagEdge', 'diagHdr', 'diagCurve']);
  assert.deepEqual([...rows.filter((r) => r.group === 'perf').map((r) => r.id)],
    ['diagPace', 'diagSkip', 'diagRife']);
  assert.deepEqual([...rows.filter((r) => r.group === 'autotune').map((r) => r.id)],
    ['diagAutoTune']);

  // 每一行都有 el 映射（否则 renderDiagnostics 的 node 为空，屏幕上永远显示 —）
  for (const r of rows) {
    assert.ok(popup.includes("document.getElementById('" + r.id.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase()) + "')"),
      'el 缺少 ' + r.id + ' 的 DOM 映射');
  }
});

test('2.2.21 结构：冗余/无关行已移除，分组标题走双语键', () => {
  for (const id of ['diag-ui-version', 'diag-tab', 'diag-counts', 'diag-save',
    'diag-layers', 'diag-padded', 'diag-green']) {
    assert.ok(!popupHtml.includes('id="' + id + '"'), 'popup.html 不应再有 ' + id);
    assert.ok(!popup.includes("getElementById('" + id + "')"), 'popup.js 不应再映射 ' + id);
  }
  for (const k of ['diagGroupEnv', 'diagGroupPipeline', 'diagGroupPerf', 'diagGroupAutoTune',
    'diagEdge', 'diagPathExternal', 'diagPathCopy', 'diagPathSnapshot',
    'diagReasonUser', 'diagReasonPadded', 'diagReasonGreen', 'diagReasonManualCrop', 'diagReasonFallback',
    'diagHdrPq', 'diagHdrHlg', 'diagHdrSdr', 'diagCanvasHdr', 'diagCanvasSdr',
    'diagSizeNoMeasureValue', 'diagEdgeTop', 'diagEdgeBottom', 'diagEdgeMoot', 'diagEdgePending',
    'diagRifeDownscale',
    'diagStageInverse', 'diagStageDecode', 'diagStageDeband', 'diagStageSharpen',
    'diagStageLayers', 'diagStageKnee', 'diagStageShoulder', 'diagStageLayersSkipped']) {
    assert.ok(zh[k] && zh[k].message, 'zh_CN 缺 ' + k);
    assert.ok(en[k] && en[k].message, 'en 缺 ' + k);
    assert.notEqual(zh[k].message, en[k].message, k + ' 中英文案不应相同');
  }
  // 已移除行的文案键同步清掉，避免语言包背着死键
  for (const k of ['diagUiVersion', 'diagTab', 'diagCounts', 'diagSave', 'diagLayers',
    'diagPadded', 'diagGreen', 'diagRifePresentFps', 'diagRifeSubmits', 'diagRifeTuneCache']) {
    assert.equal(zh[k], undefined, 'zh_CN 应移除 ' + k);
    assert.equal(en[k], undefined, 'en 应移除 ' + k);
  }
});

test('2.2.21 语义：path/reason/hdrMode/canvas/尺寸都翻译成可读词', () => {
  const ctx = makeCtx();

  // 取帧路径：零拷贝不重复拼原因；快照 + 补齐拼接成人话
  let r = rowsMap(ctx);
  assert.equal(r.diagPath.value, '零拷贝');
  video(ctx, { path: 'snapshot', reason: 'padded' });
  assert.equal(rowsMap(ctx).diagPath.value, '2D 快照（解码补齐）');
  video(ctx, { path: 'copy', reason: 'user' });
  assert.equal(rowsMap(ctx).diagPath.value, 'GPU 直拷（手动设置）');
  video(ctx, { path: 'snapshot', reason: 'green-band', uploadMB: 24 });
  r = rowsMap(ctx);
  assert.match(r.diagPath.value, /^2D 快照（检测到绿边） · 上传 24MB\/帧$/);

  // HDR 路径：0/1/2 不再显示裸数字
  video(ctx, { hdrMode: 0, canvas: 'rgba16float' });
  assert.equal(rowsMap(ctx).diagHdr.value, 'SDR · 逆色调映射 · 16bit HDR 画布');
  video(ctx, { hdrMode: 1, canvas: 'rgba16float' });
  assert.equal(rowsMap(ctx).diagHdr.value, 'HDR 源（PQ） · 16bit HDR 画布');
  video(ctx, { hdrMode: 2, canvas: 'rgba8unorm' });
  assert.equal(rowsMap(ctx).diagHdr.value, 'HDR 源（HLG） · 8bit SDR 画布');
  video(ctx, { hdrMode: 0, canvas: 'bgra8unorm' });
  assert.match(rowsMap(ctx).diagHdr.value, /^SDR · 逆色调映射 · bgra8unorm$/,
    '未识别的画布格式回退原始值，不丢信息');

  // 画布尺寸：没收敛就不追加百分比；显示尺寸未测时不硬拼「显示 ?@1x」
  video(ctx, { hdrMode: 0, canvas: 'rgba16float', canvasSize: '1920x1080', srcSize: '1920x1080', displaySize: '1920x1080', dpr: 1, sizeCap: 1 });
  assert.equal(rowsMap(ctx).diagSize.value, '1920x1080 · 源 1920x1080 · 显示 1920x1080@1x');
  video(ctx, { sizeCap: 0.5, dpr: 1.5 });
  assert.equal(rowsMap(ctx).diagSize.value, '1920x1080 · 源 1920x1080 · 显示 1920x1080@1.5x · 收敛 50%');
  video(ctx, { displaySize: '', dpr: 1, sizeCap: 1 });
  assert.equal(rowsMap(ctx).diagSize.value, '1920x1080 · 源 1920x1080 · 显示尺寸未测');
});

test('2.2.21 语义：补齐/绿边合并为一行，各状态不丢语义', () => {
  const edge = (patch) => {
    const ctx = makeCtx();
    Object.assign(ctx.lastDiag.video, {
      path: 'external', reason: 'zero-copy', padded: false, padProbe: 'idle',
      coded: '', visible: '', greenRows: 0, manualCrop: 0, extPadTop: 0, extPadBottom: 0,
    }, patch);
    return rowsMap(ctx).diagEdge.value;
  };
  assert.equal(edge({ path: 'snapshot' }), '否 · 当前路径无填充行');
  assert.equal(edge({ path: 'copy' }), '否 · 当前路径无填充行');
  assert.equal(edge({ path: 'external', greenRows: null }), '否 · 绿边未检测');
  assert.equal(edge({ path: 'external', greenRows: 0 }), '否 · 绿边未检出（仅可见区）');
  assert.equal(edge({ path: 'external', greenRows: 8 }), '检出绿边 8px');
  assert.equal(edge({ path: 'snapshot', manualCrop: 16 }), '手工裁切 16px');
  assert.equal(edge({ extPadTop: 8, padded: true, padProbe: 'done' }), '补齐 · 顶部裁 8 行（GPU 实测）');
  assert.equal(edge({ extPadBottom: 4, padded: true, padProbe: 'done' }), '补齐 · 底部裁 4 行（GPU 实测）');
  assert.equal(edge({ padded: true, padProbe: 'running' }), '测量中…');
  assert.equal(edge({ padded: true, padProbe: 'failed' }), '未测到 · 未裁（保留原样）');
  assert.equal(edge({ padded: true, padProbe: 'done', coded: '1920x1088', visible: '1920x1080' }),
    '是 · 1920x1088 → 1920x1080 · 实测无需裁');
  assert.equal(edge({ path: 'snapshot', padded: true, padProbe: 'skip', coded: '1920x1088', visible: '1920x1080' }),
    '是 · 1920x1088 → 1920x1080 · 当前路径不做裁切');
});

test('2.2.21 精简：帧时序与帧插值只保留核心字段', () => {
  const ctx = makeCtx();
  let r = rowsMap(ctx);
  assert.equal(r.diagPace.value, '60.0 fps（源 30） · 单帧 4.2/16.7ms · 管线 5ms（媒体侧）');
  assert.ok(!/已画|呈现/.test(r.diagPace.value), '运行态不再堆累计已画/呈现计数');

  // 倍速仍在帧率之前；掉队/漏画/丢帧仍按原判据出现
  video(ctx, { playbackRate: 1.5, cbFps: 45, drawFps: 30, srcFps: 30, paceDrift: 2.5 });
  r = rowsMap(ctx);
  assert.match(r.diagPace.value, /^1\.5× · 回调 45\.0 · 实画 30\.0（源 30） · 掉队 2\.5 帧\/秒/);

  // 帧插值：核心字段在，内部计数（呈现/提交/调优）不再出现
  video(ctx, {
    rife: {
      mode: 'rife', status: 'active', gpuMs: 8.1, gpuMsMax: 12.3,
      effMul: 2, outFps: 60, presentFps: 59.5, duty: 42,
      input: 'ext', inputMs: 0.4, submits: { perPair: 2 }, tune: { status: 'cache' },
      tier: 1, halfRate: false, downscale: '720p',
    },
  });
  r = rowsMap(ctx);
  assert.equal(r.diagRife.value,
    '生效 · GPU 8.1ms（峰值 12.3ms） · 2× → 60fps · 占空 42% · 输入 ext 0.4ms · tier 1 · 输入降至 720p');
  assert.ok(!/呈现|提交|调优/.test(r.diagRife.value), '内部计数不应再占帧插值行');
});

test('2.2.21 一致性：copyDiagnostics 输出分组标题，顺序与界面相同', async () => {
  const at = fnAt(popup, 'async function copyDiagnostics() {');
  let depth = 0;
  let end = -1;
  for (let i = popup.indexOf('{', at); i < popup.length; i++) {
    if (popup[i] === '{') depth++;
    else if (popup[i] === '}' && --depth === 0) { end = i + 1; break; }
  }
  assert.ok(end > at, 'copyDiagnostics 函数体括号不配对');
  let copied = '';
  const ctx = {
    EXT_VERSION: '2.2.21',
    el: { diagCopy: { textContent: '' } },
    navigator: { clipboard: { writeText: async (text) => { copied = text; } } },
    setTimeout: () => 0,
    t: (k, f) => (f == null ? '' : f),
    tf: (k, f, vars) => String(f == null ? '' : f)
      .replace(/\{(\w+)\}/g, (m, n) => (vars && vars[n] != null ? String(vars[n]) : m)),
    buildDiagRows: () => [
      { id: 'diagSource', label: '连接状态', value: '脚本 2.2.21', group: 'env' },
      { id: 'diagGpu', label: 'GPU', value: '', group: 'env' },
      { id: 'diagChain', label: '生效环节', value: '逆色调映射 → 分层合成 2 层 → 画布软膝', group: 'pipeline' },
      { id: 'diagPace', label: '帧时序', value: '60.0 fps（源 30） · 单帧 4.2/16.7ms', group: 'perf' },
      { id: 'diagAutoTune', label: '最近写入', value: '开启 · 暂无写入记录', group: 'autotune' },
    ],
    diagGroupLabels: () => ({ env: '运行环境', pipeline: '渲染管线', perf: '帧率与性能', autotune: '自动调参' }),
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(popup.slice(at, end) + '\nthis.fn = copyDiagnostics;', ctx);
  await ctx.fn();
  assert.equal(copied, [
    'HDR Vision 2.2.21 诊断',
    '【运行环境】',
    '连接状态: 脚本 2.2.21',
    '【渲染管线】',
    '生效环节: 逆色调映射 → 分层合成 2 层 → 画布软膝',
    '【帧率与性能】',
    '帧时序: 60.0 fps（源 30） · 单帧 4.2/16.7ms',
    '【自动调参】',
    '最近写入: 开启 · 暂无写入记录',
  ].join('\n'), '复制文本必须带分组标题、跳过空值行，且与 buildDiagRows 同序');
  assert.equal(ctx.el.diagCopy.textContent, '已复制到剪贴板');
});

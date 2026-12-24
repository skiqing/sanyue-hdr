'use strict';
/**
 * 2026-12-22：扩展更新/重载后旧页面报
 *   `[HDR Vision] RIFE 初始化失败，30s 后重试（本窗口内用帧混合）: Extension context invalidated.`
 * 根因：旧 content script 的扩展上下文在扩展重载后永久失效，loadWeights 调
 *   chrome.runtime.getURL 抛 "Extension context invalidated."；ensureRT 把它
 *   当普通初始化失败处置 → 30s 退避重试、每轮再抛同一异常，页面长期停在帧混合。
 * 修复：识别上下文失效（错误文案或 chrome.runtime 不可用/id 为空）后置
 *   _ctxInvalidated，一次性停试并提示刷新；不再打印「初始化失败，30s 后重试」。
 *
 * 运行：node --test tools/test/rife-context-invalidated.test.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const test = require('node:test');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '..', '..');
const rifeSrc = fs.readFileSync(path.join(ROOT, 'src/content/rife.js'), 'utf8');

const MANIFEST = {
  'block0.convblock.0.0.weight': { shape: [96, 96, 3, 3], offset: 0 },
  'block0.conv0.0.0.weight': { shape: [48, 6, 3, 3], offset: 0 },
};

function makeCtx({ runtime, fetchImpl, nowRef } = {}) {
  const logs = [];
  const calls = { getURL: 0, fetch: 0 };
  const ctx = {
    console: {
      info: (...a) => logs.push(['info', a.map(String).join(' ')]),
      warn: (...a) => logs.push(['warn', a.map(String).join(' ')]),
      error: (...a) => logs.push(['error', a.map(String).join(' ')]),
      log: (...a) => logs.push(['log', a.map(String).join(' ')]),
    },
    performance: { now: () => (nowRef ? nowRef.t : 0) },
    setTimeout,
    clearTimeout,
    document: { documentElement: { dataset: {} } },
    chrome: {
      runtime: Object.assign({
        id: 'abcdef',
        getURL: (p) => { calls.getURL++; return 'ext://' + p; },
      }, runtime || {}),
    },
    fetch: async (url) => {
      calls.fetch++;
      if (fetchImpl) return fetchImpl(url);
      const s = String(url);
      if (s.endsWith('.bin')) return { ok: true, arrayBuffer: async () => new ArrayBuffer(16) };
      if (s.endsWith('.json')) return { ok: true, json: async () => MANIFEST };
      return { ok: false };
    },
    tuneConvRB: async () => ({ v4: true, coc: 4, slab: 12, wgx: 16, wgy: 8 }),
    createRT: async () => ({ __fake: true, destroy() {} }),
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(rifeSrc, ctx);
  return { HdrRife: ctx.HdrRife, logs, calls, hasLog: (kind, sub) => logs.some(([k, m]) => k === kind && m.includes(sub)) };
}

const DEVICE = {
  features: new Set(['shader-f16', 'timestamp-query', 'subgroups']),
  __hdrAdapterInfo: { vendor: 'amd', architecture: 'rdna-2', device: '' },
  queue: { onSubmittedWorkDone: async () => {} },
};

test('上下文失效（getURL 抛 Extension context invalidated）：一次性停试，不报「30s 后重试」', async () => {
  let now = 0;
  const clock = { get t() { return now; } };
  const h = makeCtx({
    nowRef: clock,
    runtime: {
      getURL: () => {
        h.calls.getURL++;
        throw new Error('Extension context invalidated.');
      },
    },
  });

  const rt = await h.HdrRife.ensureRT(DEVICE, 1920, 1088);
  assert.equal(rt, null, '上下文失效后 ensureRT 返回 null（页面保持帧混合/现有渲染）');
  assert.equal(h.hasLog('info', '扩展已更新或重载，旧页面停止初始化 RIFE'), true, '给出明确的一次性提示');
  assert.ok(h.hasLog('info', '刷新页面后恢复'), '提示用户刷新页面恢复');
  assert.equal(h.hasLog('warn', 'RIFE 初始化失败'), false, '不得再报成 RIFE 初始化故障');
  assert.equal(h.hasLog('warn', '30s 后重试'), false, '不得再承诺 30s 后重试');
  assert.equal(h.calls.getURL, 1);

  // 后续重试（30s 后 / 换分辨率 / prewarm）不再触碰扩展 API、不再刷日志
  now = 40000;
  await h.HdrRife.ensureRT(DEVICE, 1280, 720);
  await h.HdrRife.ensureRT(DEVICE, 1920, 1088);
  h.HdrRife.prewarm(DEVICE, 1920, 1088);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(h.calls.getURL, 1, '失效后永久停试（不随 30s 退避重试）');
  assert.equal(h.logs.filter(([, m]) => m.includes('扩展已更新或重载')).length, 1, '提示只打一次');

  // destroy 复位模块状态（对应测试/整页销毁重建），下次重新尝试
  h.HdrRife.destroy();
  await h.HdrRife.ensureRT(DEVICE, 1920, 1088);
  assert.equal(h.calls.getURL, 2, 'destroy 后状态复位可重新尝试');
});

test('runtime.id 变空（真实 Chrome 重载后形态）：即使错误文案不同也按上下文失效处理', async () => {
  const h = makeCtx({
    runtime: { id: '', getURL: () => { h.calls.getURL++; return 'ext://x'; } },
    fetchImpl: async () => ({ ok: false }),
  });
  const rt = await h.HdrRife.ensureRT(DEVICE, 1280, 720);
  assert.equal(rt, null);
  assert.equal(h.hasLog('info', '扩展已更新或重载，旧页面停止初始化 RIFE'), true);
  assert.equal(h.hasLog('warn', 'RIFE 初始化失败'), false);
  assert.equal(h.hasLog('warn', '30s 后重试'), false);
});

test('对照：普通初始化失败仍按原逻辑 30s 退避重试并告警（未误判为上下文失效）', async () => {
  let now = 1000;
  const clock = { get t() { return now; } };
  const h = makeCtx({
    nowRef: clock,
    fetchImpl: async () => ({ ok: false }),
  });
  const rt = await h.HdrRife.ensureRT(DEVICE, 1280, 720);
  assert.equal(rt, null);
  assert.equal(h.hasLog('warn', 'RIFE 初始化失败'), true, '真实初始化失败仍告警');
  assert.equal(h.hasLog('warn', '30s 后重试'), true, '真实失败保留 30s 退避提示');
  assert.equal(h.hasLog('info', '扩展已更新或重载'), false);
  const callsBefore = h.calls.fetch;
  now = 2000;
  await h.HdrRife.ensureRT(DEVICE, 1280, 720);
  assert.equal(h.calls.fetch, callsBefore, '退避窗口内不重试');
  now = 32000;
  await h.HdrRife.ensureRT(DEVICE, 1280, 720);
  assert.ok(h.calls.fetch > callsBefore, '退避窗口过后允许重试');
});

test('源码锚点：上下文失效判定与退避短路接线', () => {
  assert.ok(/function extensionContextGone\(\)/.test(rifeSrc), '存在上下文存活判定');
  assert.ok(/function isContextInvalidatedError\(e\)/.test(rifeSrc), '存在失效错误识别');
  assert.ok(/if \(_ctxInvalidated\) return true;/.test(rifeSrc), 'initBackedOff 对失效上下文永久返回 true');
  assert.ok(/_ctxInvalidated = true;/.test(rifeSrc), 'catch 分支置失效标记');
  assert.ok(/扩展已更新或重载，旧页面停止初始化 RIFE/.test(rifeSrc), '一次性提示文案');
  const catchAt = rifeSrc.indexOf('if (isContextInvalidatedError(e) || extensionContextGone()) {');
  const retryAt = rifeSrc.indexOf('_initFailedAt = performance.now();', catchAt);
  assert.ok(catchAt > 0 && retryAt > catchAt, '失效分支在普通失败退避之前返回');
});

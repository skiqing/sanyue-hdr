#!/usr/bin/env node
/**
 * 真机验收矩阵（中期项：真机验收矩阵）。
 *
 * 与 tools/lib/gpu-harness.js 的分工：
 *   - gpu-harness：无头 Chrome，做像素级渲染验证（不需要人看画面）
 *   - 本脚本：有头 Chrome + 加载扩展，做「真机行为」验收 —— 需要真实
 *     显示（HDR 检测）、真实扩展生命周期（内容脚本注入、iframe 接管）、
 *     以及人工可复核的截图取证。
 *
 * 流程：起本地视频服务 → 有头 Chrome 加载未打包扩展 → 逐场景
 *   导航 → 等待 → 页面内探针取数 → 截图取证 → 汇总 JSON/MD 报告。
 *
 * 资产：tools/local-video/assets/{sdr,hdr-pq,hdr-hlg}.mp4。缺资产时对应
 *   场景记 SKIP（不假绿，也不算失败）—— 真机 HDR 资产只在真机环境备齐。
 *
 * 用法：node tools/acceptance.js [--port 7317] [--chrome 路径]
 *   npm run test:acceptance
 */
'use strict';

const fs = require('fs');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SERVE = path.join(ROOT, 'tools', 'local-video', 'serve.js');
const ASSETS = path.join(ROOT, 'tools', 'local-video', 'assets');
const REPORTS = path.join(ROOT, 'tools', 'acceptance-reports');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ==================================================================
// 场景定义 —— 每个场景 = 一个页面 + 一组页面内判定标准。
// 判定标准写在场景页探针里（页面最清楚自己该是什么样），本脚本只取数汇总。
// ==================================================================
const SCENARIO_DEFS = [
  {
    id: 'A1-sdr',
    title: 'SDR 视频接管',
    url: '/scenarios/sdr.html',
    asset: 'sdr.mp4',
    waitMs: 12000,
    // 冷启动时扩展初始化（requestDevice + 着色器编译）可能晚于起播，
    // 轮询条件直接包含「接管完成」，避免起播后探针抢跑
    pollExpr: "(() => { const v = document.querySelector('video'); const o = v && v.parentElement && v.parentElement.querySelector('canvas'); return !!(v && !v.paused && v.readyState >= 3 && o); })()",
    checks: [
      { name: '扩展注入并接管（canvas 覆盖层出现）', expr: 'window.__acceptanceProbe()', want: (p) => p.overlay === true },
      { name: '视频正常播放', expr: 'window.__acceptanceProbe()', want: (p) => p.video.playing === true },
    ],
  },
  {
    id: 'A2-hdr-pq',
    title: 'HDR PQ（smpte2084）视频接管',
    url: '/scenarios/hdr-pq.html',
    asset: 'hdr-pq.mp4',
    waitMs: 12000,
    pollExpr: "(() => { const v = document.querySelector('video'); return !!(v && !v.paused && v.readyState >= 3); })()",
    checks: [
      { name: '扩展注入并接管', expr: 'window.__acceptanceProbe()', want: (p) => p.overlay === true },
      { name: '视频正常播放', expr: 'window.__acceptanceProbe()', want: (p) => p.video.playing === true },
    ],
  },
  {
    id: 'A3-hdr-hlg',
    title: 'HDR HLG（arib-std-b67）视频接管',
    url: '/scenarios/hdr-hlg.html',
    asset: 'hdr-hlg.mp4',
    waitMs: 12000,
    pollExpr: "(() => { const v = document.querySelector('video'); return !!(v && !v.paused && v.readyState >= 3); })()",
    checks: [
      { name: '扩展注入并接管', expr: 'window.__acceptanceProbe()', want: (p) => p.overlay === true },
      { name: '视频正常播放', expr: 'window.__acceptanceProbe()', want: (p) => p.video.playing === true },
    ],
  },
  {
    id: 'A4-iframe',
    title: 'iframe 内视频接管（all_frames 能力）',
    url: '/scenarios/iframe.html',
    asset: 'sdr.mp4',
    waitMs: 8000,
    pollExpr: "(() => { const f = document.querySelector('iframe'); const d = f && f.contentDocument; const v = d && d.querySelector('video'); return !!(v && !v.paused && v.readyState >= 3); })()",
    checks: [
      { name: 'iframe 内视频被接管（至少一个 overlay）', expr: 'window.__acceptanceProbe()', want: (p) => p.ok === true && p.admitted >= 1 },
    ],
  },
  {
    id: 'A5-budget',
    title: '多 iframe 全局显存预算（20 iframe 4K8 补齐源 > 512MB）',
    url: '/scenarios/multi-iframe.html?n=20',
    asset: 'sdr-4k8.mp4',
    waitMs: 25000,
    checks: [
      { name: '预算真在拦：部分接管（1 ≤ admitted < 40）', expr: 'window.__acceptanceProbe()', want: (p) => p.budgetEnforced === true },
    ],
  },
  // ★ 2.1 新增：lanczos-3 缩放验证
  {
    id: 'V1-lanczos',
    title: 'lanczos-3 缩放（SDR 4K → 1080p，scaleAlgorithm=1）',
    url: '/scenarios/sdr.html',
    asset: 'sdr.mp4',
    waitMs: 8000,
    settings: { scaleAlgorithm: 1 },
    pollExpr: "(() => { const v = document.querySelector('video'); return !!(v && !v.paused && v.readyState >= 3); })()",
    checks: [
      { name: '扩展注入并接管（lanczos 模式）', expr: 'window.__acceptanceProbe()', want: (p) => p.overlay === true },
      { name: '视频正常播放', expr: 'window.__acceptanceProbe()', want: (p) => p.video.playing === true },
      { name: '渲染无 console 错误', expr: 'window.__acceptanceProbe()', want: (p) => p.ok === true },
    ],
  },
  // ★ 2.1 新增：bicubic 缩放验证（V2 中 ARM 延迟项仍需人工，见 MANUAL_ITEMS）
  {
    id: 'V2-bicubic',
    title: 'bicubic 缩放（SDR 4K → 1080p，scaleAlgorithm=2）',
    url: '/scenarios/sdr.html',
    asset: 'sdr.mp4',
    waitMs: 8000,
    settings: { scaleAlgorithm: 2 },
    pollExpr: "(() => { const v = document.querySelector('video'); return !!(v && !v.paused && v.readyState >= 3); })()",
    checks: [
      { name: '扩展注入并接管（bicubic 模式）', expr: 'window.__acceptanceProbe()', want: (p) => p.overlay === true },
      { name: '视频正常播放', expr: 'window.__acceptanceProbe()', want: (p) => p.video.playing === true },
      { name: '渲染无 console 错误', expr: 'window.__acceptanceProbe()', want: (p) => p.ok === true },
    ],
  },
  // ★ 2.1 新增：gamut mapping clip 验证
  {
    id: 'V3-gamut-clip',
    title: '色域映射 clip（gamutMapping=1）',
    url: '/scenarios/gamut-test.html',
    asset: 'sdr.mp4',
    waitMs: 8000,
    settings: { gamutMapping: 1 },
    pollExpr: "(() => { const v = document.querySelector('video'); return !!(v && !v.paused && v.readyState >= 3); })()",
    checks: [
      { name: '扩展注入并接管', expr: 'window.__acceptanceProbe()', want: (p) => p.overlay === true },
      { name: '视频正常播放', expr: 'window.__acceptanceProbe()', want: (p) => p.video.playing === true },
      { name: '输出像素在目标色域内（max channel ≤ 1.0）', expr: 'window.__acceptanceProbe()', want: (p) => p.maxChannel <= 1.001 },
    ],
  },
  // ★ 2.1 新增：gamut mapping compress 验证
  {
    id: 'V4-gamut-compress',
    title: '色域映射 compress（gamutMapping=2）',
    url: '/scenarios/gamut-test.html',
    asset: 'sdr.mp4',
    waitMs: 8000,
    settings: { gamutMapping: 2 },
    pollExpr: "(() => { const v = document.querySelector('video'); return !!(v && !v.paused && v.readyState >= 3); })()",
    checks: [
      { name: '扩展注入并接管', expr: 'window.__acceptanceProbe()', want: (p) => p.overlay === true },
      { name: '视频正常播放', expr: 'window.__acceptanceProbe()', want: (p) => p.video.playing === true },
      { name: 'compress 后仍在目标色域内（max channel ≤ 1.0）', expr: 'window.__acceptanceProbe()', want: (p) => p.maxChannel <= 1.001 },
    ],
  },
  // ★ 2.1 新增：BT.2394 曲线切换验证
  {
    id: 'V5-bt2394',
    title: 'BT.2394 曲线切换（toneMappingCurve=bt2394）',
    url: '/scenarios/sdr.html',
    asset: 'sdr.mp4',
    waitMs: 8000,
    settings: { toneMappingCurve: 'bt2394' },
    pollExpr: "(() => { const v = document.querySelector('video'); return !!(v && !v.paused && v.readyState >= 3); })()",
    checks: [
      { name: '扩展注入并接管（BT.2394 曲线）', expr: 'window.__acceptanceProbe()', want: (p) => p.overlay === true },
      { name: '视频正常播放', expr: 'window.__acceptanceProbe()', want: (p) => p.video.playing === true },
    ],
  },
  // ★ 2.1 新增：ACES 曲线切换验证
  {
    id: 'V6-aces',
    title: 'ACES 曲线切换（toneMappingCurve=aces）',
    url: '/scenarios/sdr.html',
    asset: 'sdr.mp4',
    waitMs: 8000,
    settings: { toneMappingCurve: 'aces' },
    pollExpr: "(() => { const v = document.querySelector('video'); return !!(v && !v.paused && v.readyState >= 3); })()",
    checks: [
      { name: '扩展注入并接管（ACES 曲线）', expr: 'window.__acceptanceProbe()', want: (p) => p.overlay === true },
      { name: '视频正常播放', expr: 'window.__acceptanceProbe()', want: (p) => p.video.playing === true },
    ],
  },
  // ★ 2.1 新增：RIFE 帧插值端到端（sdr.mp4 = 1920×1080，高非 16 倍数，
  //   正好覆盖 16 补齐路径；生效日志是 console.info，由 nodeChecks 在 node 侧取证）
  {
    id: 'V10-rife',
    title: 'RIFE 帧插值（1080p 非 16 对齐补齐 + 生效日志）',
    url: '/scenarios/sdr.html',
    asset: 'sdr.mp4',
    waitMs: 15000,
    settings: { frameInterpolation: 2 },
    pollExpr: "(() => { const v = document.querySelector('video'); return !!(v && !v.paused && v.readyState >= 3); })()",
    checks: [
      { name: '扩展注入并接管（rife 模式）', expr: 'window.__acceptanceProbe()', want: (p) => p.overlay === true },
      { name: '视频正常播放', expr: 'window.__acceptanceProbe()', want: (p) => p.video.playing === true },
    ],
    // node 侧取证：console 全量消息在 node 侧，页面探针够不着
    nodeChecks: [
      {
        name: 'RIFE 生效日志出现（"RIFE 帧插值已生效"）',
        ok: (s) => s.consoleMessages.some((m) => m.text.includes('RIFE 帧插值已生效')),
        detail: (s) => 'console: ' + s.consoleMessages.filter((m) => m.text.includes('[HDR Vision]')).map((m) => m.type + ': ' + m.text).join(' | ') || '（无 [HDR Vision] 日志）',
      },
      {
        name: '无 GPU uncaptured error / console 错误',
        ok: (s) => s.consoleErrors.length === 0,
        detail: (s) => s.consoleErrors.slice(0, 3).join(' | '),
      },
    ],
  },
];

// 手动项：不自动执行，列进报告供真机人工复核（弹窗保存 / HDR 显示检测）
const MANUAL_ITEMS = [
  {
    id: 'A6-popup',
    title: '设置弹窗保存与回读',
    steps: [
      '打开扩展 popup，修改任一滑块（如 exposure）',
      '点保存，确认 badge/状态栏提示成功',
      '重开 popup 确认值已回读（不是回默认值）',
      '关闭页面重开，确认设置仍在（storage 落盘）',
    ],
  },
  {
    id: 'A7-hdr-display',
    title: 'HDR 显示检测（hdrDisplayQuery）',
    steps: [
      '在 HDR 显示器上打开任意页面，看 popup/诊断里的 HDR 显示探测结果',
      '确认探测为「HDR 可用」；切到 SDR 显示器重测应变为不可用',
      '对比：hdrSourceMode=auto 时 HDR 视频在 HDR 屏上走专线、SDR 屏上回退',
    ],
  },
  {
    id: 'V7-curve-switch',
    title: '三曲线运行时切换即时性',
    steps: [
      '播放 HDR PQ 片源，打开 popup 依次切换 BT.2446a / BT.2394 / ACES',
      '确认每次切换后 ≤2 帧生效（LUT 重建，无闪烁或长时间黑屏）',
      '确认切换后设置可回读、页面重开仍保留',
    ],
  },
  {
    id: 'V8-popup-collapse',
    title: '弹窗子域折叠交互',
    steps: [
      '打开 popup，逐个点击分组 chevron，确认旋转动画约 0.2s、内容正确展开/收起',
      '关闭并重开 popup，确认折叠状态持久化恢复',
    ],
  },
];

// ==================================================================
// Chrome 定位与 CDP 连接（有头模式 + 加载扩展）
// ==================================================================
function findChrome() {
  // 注意：系统版 Chrome ≥137 在 Windows 上已忽略 --load-extension（静默不加载扩展），
  // 验收必须用仍支持该开关的 Chrome for Testing / Chromium。
  const candidates = [
    process.env.CHROME_PATH,
    'D:/hdr-vision-1.6.0_20261207T000258/.tools/cft/chrome-win64/chrome.exe',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google/Chrome/Application/chrome.exe'),
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  ].filter(Boolean);
  for (const p of candidates) {
    try { if (fs.statSync(p).isFile()) return p; } catch { /* 继续找下一个 */ }
  }
  throw new Error('找不到 Chrome/Edge，可用 --chrome 或 CHROME_PATH 指定');
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

async function waitHttpOk(url, attempts = 40) {
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url);
      if (res.ok || res.status === 404) return true;
    } catch { /* 未就绪 */ }
    await sleep(300);
  }
  return false;
}

class CdpSession {
  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();
    this.consoleErrors = [];
    this.consoleMessages = [];   // 全量 console（含 info —— RIFE 生效日志是 info）
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        this.pending.get(msg.id)(msg);
        this.pending.delete(msg.id);
      }
      // 页面级 console 取证（内容脚本的 console 也走这里）
      if (msg.method === 'Runtime.consoleAPICalled') {
        const text = (msg.params.args || []).map((a) => a.value || a.description || '').join(' ');
        this.consoleMessages.push({ type: msg.params.type, text });
        if (msg.params.type === 'error') this.consoleErrors.push(text);
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params.exceptionDetails;
        const text = (d.exception || {}).description || JSON.stringify(d);
        this.consoleMessages.push({ type: 'error', text });
        this.consoleErrors.push(text);
      }
    });
  }

  static async connect(port) {
    const target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json();
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((res, rej) => {
      ws.addEventListener('open', res);
      ws.addEventListener('error', () => rej(new Error('CDP 连接失败')));
    });
    const session = new CdpSession(ws);
    await session.send('Page.enable');
    await session.send('Runtime.enable');
    return session;
  }

  send(method, params = {}) {
    const id = ++this.seq;
    return new Promise((res) => {
      this.pending.set(id, res);
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression, timeoutMs = 30000) {
    const r = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      timeout: timeoutMs,
    });
    if (r.result && r.result.exceptionDetails) {
      const d = r.result.exceptionDetails;
      throw new Error('页面异常: ' + (d.exception ? d.exception.description : JSON.stringify(d)));
    }
    // Runtime.evaluate 响应结构：{ id, result: { result: { value }, exceptionDetails? } }
    return r.result ? r.result.result.value : undefined;
  }

  async screenshot() {
    const r = await this.send('Page.captureScreenshot', { format: 'png' });
    return r.result && r.result.data;
  }

  close() { try { this.ws.close(); } catch { /* ignore */ } }
}

// ==================================================================
// 扩展 service worker 通道：CDP 主世界没有 chrome.storage，
// 写扩展设置必须借 SW 的执行上下文。
// ==================================================================
async function findExtensionServiceWorker(port) {
  for (let i = 0; i < 40; i++) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      const sw = targets.find((t) => t.type === 'service_worker' && t.url.includes('service-worker.js'));
      if (sw) return sw;
    } catch { /* 未就绪 */ }
    await sleep(300);
  }
  return null;
}

// hdrSourceMode 默认 'off'（HDR 原画直通，不接管）。验收 HDR 场景前
// 必须切成 'auto'，否则渲染器一建成就被 shouldSkipHDRSource 销毁。
async function setHDRSourceModeAuto(port) {
  const sw = await findExtensionServiceWorker(port);
  if (!sw) throw new Error('扩展 service worker 未就绪（扩展未加载？）');
  const ws = new WebSocket(sw.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.addEventListener('open', res);
    ws.addEventListener('error', () => rej(new Error('SW CDP 连接失败')));
  });
  const seq = { n: 0 };
  const send = (method, params = {}) => new Promise((res) => {
    const id = ++seq.n;
    const onMsg = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id === id) { ws.removeEventListener('message', onMsg); res(msg); }
    };
    ws.addEventListener('message', onMsg);
    ws.send(JSON.stringify({ id, method, params }));
  });
  await send('Runtime.enable');
  const r = await send('Runtime.evaluate', {
    expression: `(async () => {
      const key = 'hdr_vision_global';
      const got = await chrome.storage.local.get(key);
      const s = got[key];
      if (!s) {
        // 全新 profile：扩展还没写过默认设置。必须带 _version，
        // 否则 SW 的 getSettings 会走迁移路径把它整体重写成默认值（mode 回 off）。
        await chrome.storage.local.set({
          [key]: { _version: 19, hdrSourceMode: 'auto' },
        });
        return 'ok:auto(partial)';
      }
      s.hdrSourceMode = 'auto';
      await chrome.storage.local.set({ [key]: s });
      return 'ok:' + s.hdrSourceMode;
    })()`,
    awaitPromise: true,
    returnByValue: true,
  });
  ws.close();
  const value = r.result && r.result.result && r.result.result.value;
  if (typeof value !== 'string' || !value.startsWith('ok:')) {
    throw new Error('写入扩展设置失败: ' + JSON.stringify(value));
  }
  return value;
}

// ★ 2.1：通用设置写入（经 SW 写 chrome.storage.local，支持任意字段）
async function writeSettings(port, overrides) {
  const sw = await findExtensionServiceWorker(port);
  if (!sw) throw new Error('扩展 service worker 未就绪');
  const ws = new WebSocket(sw.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.addEventListener('open', res);
    ws.addEventListener('error', () => rej(new Error('SW CDP 连接失败')));
  });
  const seq = { n: 0 };
  const send = (method, params = {}) => new Promise((res) => {
    const id = ++seq.n;
    const onMsg = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id === id) { ws.removeEventListener('message', onMsg); res(msg); }
    };
    ws.addEventListener('message', onMsg);
    ws.send(JSON.stringify({ id, method, params }));
  });
  await send('Runtime.enable');
  const r = await send('Runtime.evaluate', {
    expression: `(async () => {
      const key = 'hdr_vision_global';
      const got = await chrome.storage.local.get(key);
      const s = Object.assign({}, got[key] || { _version: 19 }, ${JSON.stringify(overrides)});
      await chrome.storage.local.set({ [key]: s });
      return 'ok';
    })()`,
    awaitPromise: true,
    returnByValue: true,
  });
  ws.close();
  const value = r.result && r.result.result && r.result.result.value;
  if (value !== 'ok') throw new Error('写入扩展设置失败: ' + JSON.stringify(value));
}

// ==================================================================
// 本地视频服务（验收页必须走 http，file:// 下 canvas 会被判跨域污染）
// ==================================================================
function startServer(port) {
  const child = spawn(process.execPath, [SERVE], {
    env: { ...process.env, PORT: String(port) },
    stdio: 'ignore',
    windowsHide: true,
  });
  return { child, ready: waitHttpOk(`http://127.0.0.1:${port}/`) };
}

function killTree(child) {
  if (!child || !child.pid) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      child.kill('SIGKILL');
    }
  } catch { /* ignore */ }
}

// ==================================================================
// 报告
// ==================================================================
function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function writeReport(results, ts) {
  fs.mkdirSync(REPORTS, { recursive: true });
  const jsonPath = path.join(REPORTS, `acceptance-${ts}.json`);
  fs.writeFileSync(jsonPath, JSON.stringify({ generatedAt: new Date().toISOString(), results }, null, 2));

  const lines = [];
  lines.push('# 真机验收矩阵报告');
  lines.push('');
  lines.push(`生成时间：${new Date().toISOString()}`);
  lines.push('');
  const failed = results.filter((r) => r.status === 'fail');
  const skipped = results.filter((r) => r.status === 'skip');
  const executed = results.length - failed.length - skipped.length;
  lines.push(`结论：**${executed}/${results.length} 项执行且通过**` +
    (skipped.length ? `，${skipped.length} 项因资产缺失跳过` : '') +
    (failed.length ? `，${failed.length} 项失败` : '') +
    (executed === 0 ? '（本轮没有可执行项，请备齐视频资产后重跑）' : ''));
  lines.push('');
  for (const r of results) {
    lines.push(`## ${r.id} · ${r.title} — ${r.status.toUpperCase()}`);
    lines.push('');
    if (r.status === 'skip') {
      lines.push(`跳过原因：${r.skipReason}`);
      lines.push('');
      continue;
    }
    for (const c of r.checks) {
      lines.push(`- ${c.ok ? '✔' : '✖'} ${c.name}${c.detail ? ` —— ${c.detail}` : ''}`);
    }
    if (r.consoleErrors.length) {
      lines.push(`- 页面 console 错误 ${r.consoleErrors.length} 条：`);
      for (const e of r.consoleErrors.slice(0, 10)) lines.push(`  - ${e}`);
    } else {
      lines.push('- 页面 console 无错误');
    }
    if (r.screenshot) lines.push(`- 截图取证：${r.screenshot}`);
    lines.push('');
  }
  lines.push('## 手动项（本脚本不执行）');
  lines.push('');
  for (const m of MANUAL_ITEMS) {
    lines.push(`### ${m.id} · ${m.title}`);
    for (const s of m.steps) lines.push(`- ${s}`);
    lines.push('');
  }
  const mdPath = path.join(REPORTS, `acceptance-${ts}.md`);
  fs.writeFileSync(mdPath, lines.join('\n'));

  // 只保留最近 5 份报告，避免长期堆积
  const old = fs.readdirSync(REPORTS)
    .filter((f) => /^acceptance-\d{8}-\d{6}\.(json|md)$/.test(f))
    .sort()
    .slice(0, -10);
  for (const f of old) fs.rmSync(path.join(REPORTS, f), { force: true });

  return { jsonPath, mdPath };
}

// ==================================================================
// 主流程
// ==================================================================
async function main() {
  const args = process.argv.slice(2);
  const flag = (name, dflt) => {
    const i = args.indexOf(name);
    return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
  };
  const serverPort = Number(flag('--port', process.env.PORT || 7317));
  const chromePath = flag('--chrome', process.env.CHROME_PATH);

  console.log('== 真机验收矩阵 ==');
  console.log(`本地视频服务：http://127.0.0.1:${serverPort}`);

  const results = [];

  // 资产前置检查：全部缺资产时不必启动 Chrome，直接出 SKIP 报告
  // （真机 HDR 资产只在真机环境备齐，缺资产不算失败）。
  const runnable = [];
  const skippedDefs = [];
  for (const def of SCENARIO_DEFS) {
    if (def.asset === null || fs.existsSync(path.join(ASSETS, def.asset))) runnable.push(def);
    else skippedDefs.push(def);
  }
  for (const def of skippedDefs) {
    results.push({
      id: def.id, title: def.title, status: 'skip', checks: [],
      skipReason: `缺视频资产 tools/local-video/assets/${def.asset}`,
      consoleErrors: [], screenshot: null,
    });
    console.log(`[SKIP] ${def.id} —— 缺视频资产 tools/local-video/assets/${def.asset}`);
  }
  if (!runnable.length) {
    const { jsonPath, mdPath } = writeReport(results, stamp());
    console.log(`报告：${jsonPath}`);
    console.log(`报告：${mdPath}`);
    console.log(`全部 ${results.length} 项因资产缺失跳过`);
    process.exit(2);
  }

  // 视频服务
  const server = startServer(serverPort);
  if (!await server.ready) throw new Error('本地视频服务未就绪');
  console.log('视频服务就绪');

  // 有头 Chrome + 加载未打包扩展
  const port = await freePort();
  const extPath = ROOT;   // 源码根即扩展根（manifest.json 在此）
  const chrome = spawn(chromePath || findChrome(), [
    `--remote-debugging-port=${port}`,
    `--load-extension=${extPath}`,
    '--enable-unsafe-webgpu',
    '--use-angle=d3d11',
    '--no-first-run',
    '--no-default-browser-check',
    `--user-data-dir=${fs.mkdtempSync(path.join(require('os').tmpdir(), 'hdr-vision-acceptance'))}`,
    '--window-size=1280,800',
    'about:blank',
  ], { stdio: 'ignore' });
  console.log(`Chrome 已启动（有头，扩展目录 ${extPath}）`);

  let session;
  try {
    let ready = false;
    for (let i = 0; i < 40; i++) {
      try { await (await fetch(`http://127.0.0.1:${port}/json/version`)).json(); ready = true; break; }
      catch { await sleep(300); }
    }
    if (!ready) throw new Error('Chrome 调试端口未就绪');
    session = await CdpSession.connect(port);
    console.log('CDP 已连接');

    // HDR 场景前置：经扩展 SW 把 hdrSourceMode 置为 auto（默认 off = 原画直通）
    console.log('写入扩展设置 hdrSourceMode=auto …');
    const writeResult = await setHDRSourceModeAuto(port);
    console.log(`扩展设置已写入（${writeResult}）`);

    for (const def of runnable) {
      console.log(`[RUN ] ${def.id} · ${def.title}`);
      // ★ 2.1：场景级设置覆盖（scaleAlgorithm / gamutMapping / toneMappingCurve）
      if (def.settings) {
        console.log(`  写入场景设置 ${JSON.stringify(def.settings)} …`);
        await writeSettings(port, def.settings);
        await sleep(1500); // 等 SW 广播到 content script
      }
      const result = { id: def.id, title: def.title, status: 'fail', checks: [], skipReason: null, consoleErrors: [], screenshot: null };
      session.consoleErrors.length = 0;   // console 取证按场景隔离，避免跨场景累积
      await session.send('Page.navigate', { url: `http://127.0.0.1:${serverPort}${def.url}` });
      if (def.pollExpr) {
        // 资源竞争下视频起播时间不稳定：轮询到起播（或超时）再探针。
        const deadline = Date.now() + def.waitMs;
        for (;;) {
          const ready = await session.evaluate(def.pollExpr);
          if (ready || Date.now() > deadline) break;
          await sleep(1000);
        }
        // 起播后渲染器建 canvas 还需要一点时间，沉淀后再探针
        await sleep(1500);
      } else {
        await sleep(def.waitMs);
      }

      for (const check of def.checks) {
        try {
          // 渲染器建 canvas 有毫秒级延迟 + CPU 竞争下抖动 —— 失败重试 3 次再判负
          let value;
          let ok = false;
          for (let attempt = 0; attempt < 3 && !ok; attempt++) {
            value = await session.evaluate(check.expr);
            ok = !!check.want(value);
            if (!ok) await sleep(1500);
          }
          result.checks.push({
            name: check.name,
            ok,
            detail: ok ? '' : `探针返回 ${JSON.stringify(value)}`,
          });
        } catch (e) {
          result.checks.push({ name: check.name, ok: false, detail: '取数失败: ' + e.message });
        }
      }
      // node 侧取证（如 RIFE 生效的 console.info 日志 —— 页面探针够不着 console）
      for (const nc of def.nodeChecks || []) {
        try {
          const ok = !!nc.ok(session);
          result.checks.push({
            name: nc.name,
            ok,
            detail: ok ? '' : (nc.detail ? nc.detail(session) : ''),
          });
        } catch (e) {
          result.checks.push({ name: nc.name, ok: false, detail: 'node 取证失败: ' + e.message });
        }
      }
      result.consoleErrors = [...session.consoleErrors];   // 快照：活数组会被下场景重置
      const allOk = result.checks.length > 0 && result.checks.every((c) => c.ok) && result.consoleErrors.length === 0;
      result.status = allOk ? 'pass' : 'fail';

      try {
        const png = await session.screenshot();
        if (png) {
          const shotPath = path.join(REPORTS, `${def.id}-${stamp()}.png`);
          fs.mkdirSync(REPORTS, { recursive: true });
          fs.writeFileSync(shotPath, Buffer.from(png, 'base64'));
          result.screenshot = path.relative(ROOT, shotPath).replace(/\\/g, '/');
        }
      } catch { /* 截图失败不判场景失败，只取证缺失 */ }

      console.log(`[DONE] ${def.id} —— ${result.status}` +
        (result.screenshot ? `（截图 ${result.screenshot}）` : ''));
      results.push(result);
    }
  } finally {
    if (session) session.close();
    killTree(chrome);
    killTree(server.child);
    await sleep(500);
  }

  const { jsonPath, mdPath } = writeReport(results, stamp());
  console.log('');
  console.log(`报告：${jsonPath}`);
  console.log(`报告：${mdPath}`);
  const failed = results.filter((r) => r.status === 'fail');
  const skipped = results.filter((r) => r.status === 'skip');
  if (failed.length) {
    console.log(`失败 ${failed.length} 项：${failed.map((r) => r.id).join(', ')}`);
    process.exit(1);
  }
  if (skipped.length) {
    console.log(`通过 ${results.length - skipped.length}，跳过 ${skipped.length}（资产缺失）`);
    process.exit(2);
  }
  console.log(`全部 ${results.length} 项通过`);
  process.exit(0);
}

main().catch((e) => {
  console.error('验收脚本异常:', e.message);
  process.exit(1);
});

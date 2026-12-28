#!/usr/bin/env node
/**
 * WebGPU 渲染工具链的公共骨架。
 *
 * 抽出来之前，probe-knobs / check-dual-output / check-shader-parity 各自抄了一份
 * 「找 Chrome → 起无头 → CDP 连上 → Runtime.evaluate」的流程，改一处端口或参数
 * 就要改三处，而且很容易漂移。这里只负责三件事：
 *   1. findChrome()      定位可用的 Chrome/Edge
 *   2. extractShader()   从 shaders.js 里抽出着色器源码 + uniform 字段 + LUT
 *   3. runInChrome()     把一段 HTML 丢进无头 Chrome 执行，取回返回值
 * 场景怎么造、取哪些像素，仍由各工具自己决定。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const net = require('net');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google/Chrome/Application/chrome.exe'),
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  ].filter(Boolean);
  for (const p of candidates) {
    try { if (fs.statSync(p).isFile()) return p; } catch { /* 继续找下一个 */ }
  }
  throw new Error('找不到 Chrome/Edge，可用 CHROME_PATH 指定');
}

/**
 * 抽出 copy 着色器（videoShaderCodeCopy）与它依赖的常量。
 * 返回 { shader, fields, lut }：
 *   - shader: 完整 WGSL 源码
 *   - fields: uniform 字段名数组（顺序即下标）
 *   - lut:    256×6 的半精度 LUT（Uint16Array）
 * LUT 参数固定为 targetWhite 1.4 / targetMid 0.5 / saturation 1.1，
 * 与 probe-knobs 历史上的口径一致，保证两个工具的输出可以互相印证。
 * curveId 可选（'dual' | 'bt2394' | 'aces'），默认 'dual'（BT.2446a）。
 */
function extractShader(curveId) {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'content', 'shaders.js'), 'utf8');
  const start = src.indexOf('const UNIFORM_FIELDS = [');
  const imgIdx = src.indexOf('const imageShaderCode = `');
  const end = src.indexOf('\n`;', imgIdx) + 4;
  if (start < 0 || end < 4) throw new Error('未找到着色器定义');
  const ctx = { console };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'src', 'shared', 'tone-math.js'), 'utf8'), ctx);
  const cid = curveId || 'dual';
  vm.runInContext(
    src.slice(start, end) +
    '\nthis.out = { shader: videoShaderCodeCopy, fields: UNIFORM_FIELDS, ' +
    'lut: HdrToneMath.buildDualLut({ targetWhite: 1.4, targetMid: 0.5, saturation: 1.1 }, 256, ' + JSON.stringify(cid) + ') };',
    ctx
  );
  return ctx.out;
}

// M-端口：每次取空闲端口。固定端口被上次异常退出残留的 Chrome 占住时，
// 新进程会连到错误实例上，结果不可复现甚至假绿（check-wgsl 已先改，这里对齐）。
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

/**
 * 在无头 Chrome 里执行 pageHtml 中的 expression。
 * @param {string} pageHtml  完整 HTML（含 <script>）；给了 pageUrl 时可传空串
 * @param {string} expression  要 evaluate 的 JS 表达式，通常是 'window.__run()'
 * @param {{port?:number, warmupMs?:number, timeoutMs?:number, pageUrl?:string}} [opts]
 *   pageUrl：跳过本地临时文件，直接导航到给定 URL（画质基准用本地 HTTP 托管 PNG 与页面）
 * @returns {Promise<any>} expression 的返回值（returnByValue）
 */
async function runInChrome(pageHtml, expression, opts = {}) {
  const port = opts.port === undefined ? await freePort() : opts.port;
  const warmupMs = opts.warmupMs === undefined ? 2000 : opts.warmupMs;
  const timeoutMs = opts.timeoutMs || 120000;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hdrvision-gpu-'));
  let page = null;
  if (!opts.pageUrl) {
    page = path.join(tmp, 'page.html');
    fs.writeFileSync(page, pageHtml, 'utf8');
  }
  const pageUrl = opts.pageUrl || ('file:///' + page.replace(/\\/g, '/'));

  const chromePath = findChrome();
  const chrome = spawn(chromePath, [
    '--headless=new',
    '--remote-debugging-port=' + port,
    '--user-data-dir=' + path.join(tmp, 'profile'),
    '--enable-unsafe-webgpu',
    '--use-angle=d3d11',
    '--no-first-run',
    '--no-default-browser-check',
    'about:blank',
  ], { stdio: 'ignore' });

  let ws;
  try {
    let ready = false;
    for (let i = 0; i < 40; i++) {
      try { await (await fetch(`http://127.0.0.1:${port}/json/version`)).json(); ready = true; break; }
      catch { await sleep(300); }
    }
    if (!ready) throw new Error('Chrome 调试端口未就绪');
    const target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json();
    ws = new WebSocket(target.webSocketDebuggerUrl);
    let seq = 0;
    const pending = new Map();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    });
    await new Promise((res, rej) => {
      ws.addEventListener('open', res);
      ws.addEventListener('error', () => rej(new Error('CDP 连接失败')));
    });
    const send = (method, params = {}) => new Promise((res) => {
      const id = ++seq;
      pending.set(id, res);
      ws.send(JSON.stringify({ id, method, params }));
    });
    await send('Page.enable');
    await send('Page.navigate', { url: pageUrl });
    await sleep(warmupMs);
    const r = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      timeout: timeoutMs,
    });
    if (r.result && r.result.exceptionDetails) {
      const d = r.result.exceptionDetails;
      throw new Error('页面异常: ' + (d.exception ? d.exception.description : JSON.stringify(d)));
    }
    return r.result.result.value;
  } finally {
    try { ws && ws.close(); } catch { /* ignore */ }
    // M-清理：Windows 上 chrome.kill() 只杀父进程，渲染子进程会残留并占住
    // 调试端口，下一次运行可能连到错误实例。用 taskkill 杀整棵进程树。
    try {
      if (process.platform === 'win32' && chrome.pid) {
        spawn('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], { stdio: 'ignore' });
      } else {
        chrome.kill();
        setTimeout(() => { try { chrome.kill('SIGKILL'); } catch { /* ignore */ } }, 1500).unref();
      }
    } catch { /* ignore */ }
    await sleep(200);
    // M-清理：临时目录（page.html + profile）必须删除，否则每次运行泄漏磁盘。
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

module.exports = { ROOT, findChrome, extractShader, runInChrome, freePort, sleep };

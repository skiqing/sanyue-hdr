#!/usr/bin/env node
/**
 * 本地视频测试台的静态服务器。
 *
 * 为什么需要它：<all_urls> 不包含 file://，而且 file:// 页面里的 canvas 会被
 * 判为跨域污染，扩展读不到像素（见 src/content/utils.js 的 isVideoPixelReadable）。
 * 换成 http://127.0.0.1 之后两点都成立，扩展的行为与在线站点完全一致。
 *
 * 只绑 127.0.0.1，不对外网开放。支持 Range，否则 <video> 无法拖动进度。
 *
 * 用法：node tools/local-video/serve.js
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');

const PORT = Number(process.env.PORT) || 7317;
const HOST = '127.0.0.1';
// 用真实路径做边界检查：词法上的 path.resolve 挡不住指向目录外的符号链接 / junction。
const ROOT = fs.realpathSync(__dirname);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.mov': 'video/quicktime',
};

function rangeNotSatisfiable(res, size) {
  res.writeHead(416, { 'Content-Range': 'bytes */' + size });
  res.end();
}

// 文件在 stat 与 open 之间被删/换掉时，流的 error 必须被接住，否则整个测试台退出。
function pipeFile(res, file, options) {
  const stream = fs.createReadStream(file, options);
  stream.on('error', () => {
    if (!res.headersSent) res.writeHead(500);
    res.end();
  });
  stream.pipe(res);
}

function sendRange(req, res, file, size, type) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  // 多段、非法值、只有 "-" 都不是可解析的 Range，不能拿 m[1] 硬解。
  if (!m || (!m[1] && !m[2])) {
    rangeNotSatisfiable(res, size);
    return;
  }
  let start;
  let end;
  if (!m[1]) {
    // bytes=-N 的语义是「最后 N 字节」，不是「从 0 开始的 N 字节」。
    const suffix = Number(m[2]);
    if (!isFinite(suffix) || suffix <= 0) {
      rangeNotSatisfiable(res, size);
      return;
    }
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] ? Number(m[2]) : size - 1;
    if (!isFinite(start) || !isFinite(end) || start < 0 || start >= size) {
      rangeNotSatisfiable(res, size);
      return;
    }
    if (end >= size) end = size - 1;
  }
  if (start > end) {
    rangeNotSatisfiable(res, size);
    return;
  }
  res.writeHead(206, {
    'Content-Range': 'bytes ' + start + '-' + end + '/' + size,
    'Accept-Ranges': 'bytes',
    'Content-Length': end - start + 1,
    'Content-Type': type,
  });
  if (req.method === 'HEAD') res.end();
  else pipeFile(res, file, { start, end });
}

const server = http.createServer((req, res) => {
  let urlPath;
  try {
    urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
  } catch {
    // 孤立 %、非法转义：decodeURIComponent 会抛，不能让请求处理带着异常退出。
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('bad request');
    return;
  }
  // path.resolve 遇到 NUL 会同步抛 ERR_INVALID_ARG_VALUE。
  if (urlPath.indexOf('\0') !== -1) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('bad request');
    return;
  }
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const file = path.resolve(ROOT, rel);
  // 先做词法检查，再用 realpath 拦住符号链接 / junction 穿越。
  if (file !== ROOT && !file.startsWith(ROOT + path.sep)) {
    res.writeHead(403);
    res.end('forbidden');
    return;
  }
  fs.realpath(file, (realErr, real) => {
    if (realErr) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('not found: ' + rel);
      return;
    }
    if (real !== ROOT && !real.startsWith(ROOT + path.sep)) {
      res.writeHead(403);
      res.end('forbidden');
      return;
    }
    fs.stat(real, (err, st) => {
      if (err || !st.isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('not found: ' + rel);
        return;
      }
      const type = MIME[path.extname(real).toLowerCase()] || 'application/octet-stream';
      if (req.headers.range) sendRange(req, res, real, st.size, type);
      else {
        res.writeHead(200, {
          'Content-Type': type,
          'Content-Length': st.size,
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-store',
        });
        if (req.method === 'HEAD') res.end();
        else pipeFile(res, real);
      }
    });
  });
});

server.listen(PORT, HOST, () => {
  const url = 'http://' + HOST + ':' + PORT + '/';
  console.log('本地视频测试台已启动：' + url);
  console.log('拖入本地视频即可，扩展在 http://127.0.0.1 下与在线站点行为一致。');
  console.log('按 Ctrl+C 停止。');
  // 顺手打开默认浏览器；--no-open 可跳过（自动化里用）
  if (process.argv.indexOf('--no-open') < 0) {
    const opener = process.platform === 'win32'
      ? 'start "" "' + url + '"'
      : (process.platform === 'darwin' ? 'open "' + url + '"' : 'xdg-open "' + url + '"');
    try { exec(opener); } catch { /* 打不开不影响服务本身 */ }
  }
});

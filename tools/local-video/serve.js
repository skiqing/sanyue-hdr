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
const ROOT = __dirname;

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

function sendRange(req, res, file, size, type) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  let start = m[1] ? parseInt(m[1], 10) : 0;
  let end = m[2] ? parseInt(m[2], 10) : size - 1;
  if (!isFinite(start) || start < 0) start = 0;
  if (!isFinite(end) || end >= size) end = size - 1;
  if (start > end) {
    res.writeHead(416, { 'Content-Range': 'bytes */' + size });
    res.end();
    return;
  }
  res.writeHead(206, {
    'Content-Range': 'bytes ' + start + '-' + end + '/' + size,
    'Accept-Ranges': 'bytes',
    'Content-Length': end - start + 1,
    'Content-Type': type,
  });
  fs.createReadStream(file, { start, end }).pipe(res);
}

const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const file = path.resolve(ROOT, rel);
  // 目录穿越防护：只允许访问本目录
  if (file !== ROOT && !file.startsWith(ROOT + path.sep)) {
    res.writeHead(403);
    res.end('forbidden');
    return;
  }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('not found: ' + rel);
      return;
    }
    const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
    if (req.headers.range) sendRange(req, res, file, st.size, type);
    else {
      res.writeHead(200, {
        'Content-Type': type,
        'Content-Length': st.size,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
      });
      if (req.method === 'HEAD') res.end();
      else fs.createReadStream(file).pipe(res);
    }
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

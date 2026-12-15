'use strict';
// 阶段 1 拆分：renderers.js（141KB）→ base.js / video.js / image.js（纯搬迁，行为不变）。
// 边界（1-based 行号，Read/Grep 口径）：
//   base.js  = L1-10    头部 + scaleForSize（两类共用）
//   video.js = L11-2679 空行 + 视频常量（EXTERNAL_RETRY/PAD_PROBE/UF_/PACE）+ VideoRenderer
//   image.js = L2681-3258 空行 + ImageRenderer
// L2680/L3260 是单体时代的遗留分隔注释，拆分后失去意义，丢弃（不改任何代码行）。
// 校验：去掉纯空白行后，三文件的非空行序列必须与原文件完全一致（纯搬迁不变量）。
const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, '..', '..', 'src', 'content', 'renderers.js');
const lines = fs.readFileSync(FILE, 'utf8').split('\n');

const base = lines.slice(0, 10).join('\n');            // L1-10
const video = lines.slice(10, 2679).join('\n');        // L11-2679
const image = lines.slice(2680, 3258).join('\n');      // L2681-3258

const nonBlank = (s) => s.split('\n').filter((l) => l.trim() !== '').join('\n');
// 原文去掉被丢弃的两个遗留分隔注释后，非空行序列必须与三文件拼接一致
const stripped = lines
  .filter((l) => l !== '// ============ 视频管理器 ============' && l !== '// ============ 图片管理器 ============')
  .join('\n');
const originalTokens = nonBlank(stripped);
const splitTokens = nonBlank(base + '\n' + video + '\n' + image);
if (originalTokens !== splitTokens) {
  console.error('校验失败：拆分片段的非空行序列与原文不一致，中止');
  process.exit(1);
}

const out = (name, content) => {
  const p = path.join(path.dirname(FILE), name);
  fs.writeFileSync(p, content.endsWith('\n') ? content : content + '\n');
  console.log(`${name}: ${Buffer.byteLength(content)} B`);
};

out('base.js', base);
out('video.js', video);
out('image.js', image);
console.log('拆分完成，非空行逐字等价校验通过');

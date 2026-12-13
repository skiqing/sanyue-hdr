'use strict';
// M-4 / T-6：着色器常量的唯一读取入口。
//
// 旧做法是各工具用 indexOf / 正则从 shaders.js 文本里抠字段名与切片着色器源码，
// 改个换行、换个写法、把 `const UNIFORM_FIELDS` 挪个位置，工具就静默失配 ——
// 失配的方式还很温和（要么抛「未找到着色器定义」，要么更糟：切出来的片段仍然
// 像模像样，但少了一段）。1.3.29 之后下标整体位移那一次，就是工具跟着改错的。
//
// 这里把 shaders.js 真放进 VM 执行，取到的就是运行时真值（顶层 const 是词法绑定，
// 不会挂在 globalThis 上，所以要在同一上下文里显式导出）。
// 仅用于工具侧（parity / dual-output / probe-knobs / 测试），不进扩展运行时。

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '../..');

const EXPORT_NAMES = [
  'UNIFORM_FIELDS', 'U', 'UNIFORM_FLOATS',
  'LUT_SIZE', 'LUT_ROWS', 'LUT_GAMMA',
  'DETAIL', 'DETAIL_LAYER_COUNT',
  'videoShaderCode', 'videoShaderCodeCopy', 'imageShaderCode',
  'noiseProbeShaderCode', 'noiseProbeShaderCodeCopy',
  'HdrToneMath',
];

/**
 * 在 VM 里执行 shaders.js（连同它依赖的 tone-math），返回顶层常量。
 * 缺失的名字取 null —— 调用方可以据此判断某个常量在当前版本是否存在，
 * 而不是把「读不到」伪装成空数组继续跑。
 */
function loadShaderConstants() {
  const ctx = { console };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  for (const rel of ['src/shared/tone-math.js', 'src/content/shaders.js']) {
    const file = path.join(ROOT, rel);
    new vm.Script(fs.readFileSync(file, 'utf8'), { filename: file }).runInContext(ctx);
  }
  const lines = EXPORT_NAMES
    .map((n) => n + ': typeof ' + n + ' !== "undefined" ? ' + n + ' : null')
    .join(',');
  new vm.Script('this.__C = {' + lines + '};', { filename: 'shader-constants-export.js' })
    .runInContext(ctx);
  const out = ctx.__C;
  for (const name of ['UNIFORM_FIELDS', 'U', 'UNIFORM_FLOATS']) {
    if (out[name] == null) throw new Error('shaders.js 里读不到 ' + name + '（改名或改结构了）');
  }
  return out;
}

module.exports = { loadShaderConstants, ROOT };

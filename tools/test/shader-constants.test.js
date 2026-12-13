'use strict';
/**
 * 着色器常量的单一读取入口（1.6.5 / M-4 + T-6）。
 *
 * 历史：4 个工具各自用 `src.indexOf('const UNIFORM_FIELDS = [')` 切片取 shaders.js
 * 的源码片段再丢进 VM。改个换行、把常量挪个位置、加一段注释，切片就失配 ——
 * 而且失败方式很温和：要么抛「未找到着色器定义」，要么切出来的片段仍然像模像样，
 * 只是少了一段。1.3.32 删掉四个 legacy 字段导致下标整体位移那次，工具就是跟着错的。
 *
 * 现在只有 tools/lib/shader-constants.js 一处读取：把 shaders.js 整个放进 VM 执行，
 * 取运行时真值。这条测试守两件事：
 *   ① 读出来的是真值（与源码文本独立解析的结果逐项对齐）；
 *   ② 没有工具再偷偷自己切片。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const { loadShaderConstants } = require('../lib/shader-constants');

test('着色器常量 行为：UNIFORM_FIELDS 与源码文本独立解析的结果逐项一致', () => {
  const C = loadShaderConstants();
  // 独立解析：不复用 loader 的任何逻辑，直接从源码文本里抠引号名字
  const src = read('src/content/shaders.js');
  const at = src.indexOf('const UNIFORM_FIELDS = [');
  assert.ok(at > 0, '源码里找不到 UNIFORM_FIELDS 定义');
  const tail = src.slice(at, src.indexOf('];', at));
  const fromText = [...tail.matchAll(/'([^']+)'/g)].map((m) => m[1]);

  assert.deepEqual(Array.from(C.UNIFORM_FIELDS), fromText,
    'VM 取到的字段表与源码文本不一致 —— 说明加载方式没取到真值');
  assert.equal(C.UNIFORM_FLOATS, C.UNIFORM_FIELDS.length, 'UNIFORM_FLOATS 必须等于字段数');
  assert.equal(Object.keys(C.U).length, C.UNIFORM_FIELDS.length, 'U 映射必须覆盖每个字段');
  // 下标必须真的是位置映射，不是随手编的
  for (let i = 0; i < C.UNIFORM_FIELDS.length; i++) {
    assert.equal(C.U[C.UNIFORM_FIELDS[i]], i, 'U.' + C.UNIFORM_FIELDS[i] + ' 下标错位');
  }
});

test('着色器常量 行为：四个着色器源码与两条探针都在，且是可编译的非空文本', () => {
  const C = loadShaderConstants();
  for (const name of ['videoShaderCode', 'videoShaderCodeCopy', 'imageShaderCode',
    'noiseProbeShaderCode', 'noiseProbeShaderCodeCopy']) {
    assert.equal(typeof C[name], 'string', name + ' 没取到');
    assert.ok(C[name].length > 500, name + ' 长度异常（' + C[name].length + '），可能切空了');
    assert.match(C[name], /@fragment|@vertex/, name + ' 里没有入口点注解');
  }
  assert.notEqual(C.videoShaderCode, C.videoShaderCodeCopy,
    'video 与 copy 必须是两份不同的着色器（一份读 external，一份读 texture）');
});

test('着色器常量 行为：DETAIL / LUT 常量可取，LUT 行数覆盖 6 种组合', () => {
  const C = loadShaderConstants();
  assert.ok(C.LUT_SIZE > 0, 'LUT_SIZE 读取失败');
  assert.equal(C.LUT_ROWS, 6, 'LUT 6 行（0/1 单层 SDR/HDR，2/3 8bit 双层，4/5 16float 双层）都有消费者，少了就是回归');
  assert.ok(C.DETAIL && typeof C.DETAIL === 'object', 'DETAIL 读取失败');
  const lut = C.HdrToneMath.buildDualLut({ targetWhite: 1.4, targetMid: 0.5, saturation: 1.1 }, C.LUT_SIZE);
  assert.equal(lut.length, C.LUT_SIZE * C.LUT_ROWS, 'LUT 长度必须 = 尺寸 × 行数');
});

test('着色器常量：没有工具再自己切片 shaders.js（防漂移回潮）', () => {
  const tools = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const rel = dir + '/' + e.name;
      if (e.isDirectory()) walk(rel);
      else if (e.name.endsWith('.js') && !rel.startsWith('tools/test/')) tools.push(rel);
    }
  };
  walk('tools');
  // 注释里提到旧写法不算违规（gpu-harness 的注释就是在说「以前这么干」）
  const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const offenders = tools.filter((rel) => {
    const src = stripComments(read(rel));
    return /indexOf\('const UNIFORM_FIELDS/.test(src) ||
      /indexOf\('const imageShaderCode/.test(src);
  });
  assert.deepEqual(offenders, [],
    '这些工具又用源码切片取着色器了，改走 tools/lib/shader-constants.js：\n  ' + offenders.join('\n  '));
  // 反向确认：确实有工具在用统一入口（别把守卫写成永远为真）
  const users = tools.filter((rel) => /shader-constants/.test(read(rel)));
  assert.ok(users.length >= 4, '只有 ' + users.length + ' 个工具用统一入口，接线不完整');
});

'use strict';
/**
 * 语料准备纯函数单测（tools/quality/prepare.js）：对齐、MAD 计算、选段、切镜/静止排除、
 * 运动分档、ffmpeg select 表达式。ffmpeg 调用本身由真实运行验证（编排类工具）。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const P = require(path.resolve(__dirname, '..', 'quality', 'prepare.js'));

test('prepare：align16 补齐到 16 的倍数', () => {
  assert.equal(P.align16(1080), 1088);
  assert.equal(P.align16(720), 720);
  assert.equal(P.align16(1920), 1920);
  assert.equal(P.align16(1081), 1088);
});

test('prepare：computeMads 按帧字节求相邻帧平均绝对差', () => {
  const buf = Uint8Array.from([
    0, 0, 2, 2, 2, 2,
  ]);
  const mads = P.computeMads(buf, 2);
  assert.equal(mads.length, 3);
  assert.equal(mads[0], 0);
  assert.equal(mads[1], 2);
  assert.equal(mads[2], 0);
});

test('prepare：buildSelectExpr 按 ffmpeg 语义转义逗号', () => {
  assert.equal(P.buildSelectExpr([3, 5]), 'eq(n\\,3)+eq(n\\,5)');
});

test('prepare：motionBucket 阈值 low/med/high', () => {
  assert.equal(P.motionBucket(0.2), 'low');
  assert.equal(P.motionBucket(1.5), 'med');
  assert.equal(P.motionBucket(5.99), 'med');
  assert.equal(P.motionBucket(6), 'high');
});

test('prepare：pickRuns 等距选段、数量与帧范围正确', () => {
  const frameCount = 600;
  const mads = new Float64Array(frameCount).fill(5);
  const r = P.pickRuns(frameCount, mads, { runs: 5, runLen: 4, fps: 60 });
  assert.ok(r, '应能选满 5 段');
  assert.equal(r.runs.length, 5);
  assert.equal(r.pairs.length, 20);
  for (const run of r.runs) {
    const lastB = 2 * (run.startPair + run.pairs - 1) + 2;
    assert.ok(2 * run.startPair >= 30, '首帧需避开 0.5s 余量');
    assert.ok(lastB <= frameCount - 1 - 30, '末帧需避开 0.5s 余量');
  }
  for (let i = 1; i < r.runs.length; i++) {
    assert.ok(r.runs[i].startPair - r.runs[i - 1].startPair >= 4, '段之间不重叠');
  }
  assert.ok(r.pairs.every((p) => p.motionBucket === 'med'));
  assert.equal(r.pairs.filter((p) => p.seq === 0).length, 5);
});

test('prepare：pickRuns 切镜处的段不能入选', () => {
  const frameCount = 600;
  const mads = new Float64Array(frameCount).fill(5);
  mads[100] = 30; // 帧 99→100 切镜：涉及 pair k=49（帧 98,99,100）
  const r = P.pickRuns(frameCount, mads, { runs: 5, runLen: 4, fps: 60 });
  assert.ok(r);
  for (const run of r.runs) {
    const firstPair = run.startPair;
    const lastPair = run.startPair + run.pairs - 1;
    assert.ok(49 < firstPair || 49 > lastPair, '含切镜的 pair 不能被选中: ' + JSON.stringify(run));
  }
});

test('prepare：全静止源（重复帧）选不出合法段', () => {
  const frameCount = 600;
  const mads = new Float64Array(frameCount).fill(0.1);
  assert.equal(P.pickRuns(frameCount, mads, { runs: 1, runLen: 4, fps: 60 }), null);
});

test('prepare：源太短或合法段不足返回 null', () => {
  const mads = new Float64Array(60).fill(5);
  assert.equal(P.pickRuns(60, mads, { runs: 5, runLen: 4, fps: 60 }), null);
});

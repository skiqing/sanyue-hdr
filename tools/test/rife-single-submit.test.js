'use strict';
/**
 * 2.2.12（C1）：多相位生成合并为单次 submit。
 *
 * 旧 runPairMultiTimed 把 trunk、每个相位 head、query resolve 拆成
 * 2+N+1 次 submit（每 phase 之前还要重写共享 filmBuf 才能保证 FiLM(t)
 * 生效）。合并成同一 encoder 后必须同时满足：
 *   - trunk + 全部 head + resolve/copy 录进一个 encoder，只 submit 一次；
 *   - 各相位 FiLM 参数用独立缓冲（filmBufs[phase]）与对应绑定组，单次
 *     submit 内不同 t 不会互相覆盖；
 *   - 计时仍在 trunk 首 pass 写开始时间戳、最后一个 head 的 pass 写结束；
 *   - 单相位路径（runPair / runPairTimed）与逐 runT 路径保持原语义。
 *
 * 运行：node --test tools/test/*.test.js
 */
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '..', '..');
const rtSrc = fs.readFileSync(path.join(ROOT, 'src/content/rife-rt.js'), 'utf8');

function sliceBetween(src, startMarker, endMarker) {
  const a = src.indexOf(startMarker);
  assert.ok(a >= 0, 'missing marker: ' + startMarker);
  const b = src.indexOf(endMarker, a + startMarker.length);
  assert.ok(b > a, 'missing end marker: ' + endMarker);
  return src.slice(a, b);
}

const recordMulti = sliceBetween(rtSrc, 'function recordMulti(a, b, ts, outTexs, timedSlot, tsEndTs) {', 'function runPairMulti(a, b, ts, outTexs) {');
const runPairMulti = sliceBetween(rtSrc, 'function runPairMulti(a, b, ts, outTexs) {', 'function runPairMultiTimed(a, b, ts, outTexs) {');
const runPairMultiTimed = sliceBetween(rtSrc, 'function runPairMultiTimed(a, b, ts, outTexs) {', 'convFlush(); // all weight conversions leave in one submit');
const recordHead = sliceBetween(rtSrc, 'function recordHead(t, outTex, enc, tsEnd, phase = 0) {', 'function runT(t, outTex) {');

test('C1：recordMulti 在同一个 encoder 内录完 trunk + 全部 head + resolve，只 submit 一次', () => {
  const submits = recordMulti.match(/device\.queue\.submit\(/g) || [];
  assert.equal(submits.length, 1, 'recordMulti 必须恰好一次 submit');
  const encCount = recordMulti.match(/createCommandEncoder\(/g) || [];
  assert.equal(encCount.length, 1, '只创建一个 encoder');
  const encPos = recordMulti.indexOf('createCommandEncoder');
  const trunkPos = recordMulti.indexOf('recordTrunk(a, b, enc');
  const headPos = recordMulti.indexOf('recordHead(ts[i], outTexs[i], enc, end, i)');
  const submitPos = recordMulti.indexOf('device.queue.submit([enc.finish()])');
  assert.ok(encPos >= 0 && trunkPos > encPos && headPos > trunkPos && submitPos > headPos,
    '顺序必须是 trunk → 各相位 head → 单次 submit');
  // trunk 开始时间戳 + 最后一个 head 结束时间戳（同一 querySet 两个槽）
  assert.ok(recordMulti.includes('{ querySet: tqSet, idx: 0 }'), 'trunk 写开始时间戳');
  assert.ok(recordMulti.includes('{ querySet: tqSet, idx: 1 }'), '最后一个 head 写结束时间戳');
  assert.ok(recordMulti.includes("i === ts.length - 1"), '仅最后一个 head 带结束时间戳');
  // resolve + copy 与 compute 同 encoder
  assert.ok(recordMulti.indexOf('enc.resolveQuerySet(tqSet, 0, 2, tqResolve, 0)') > headPos);
  assert.ok(recordMulti.indexOf('enc.copyBufferToBuffer(tqResolve, 0, timedSlot.buf, 0, 16)') > headPos);
  // 相位索引传给 recordHead，保证各相位用各自 FiLM 槽位
  assert.ok(recordMulti.includes('recordHead(ts[i], outTexs[i], enc, end, i)'), 'head 必须带相位索引 i');
  // 超量保护
  assert.ok(recordMulti.includes('if (ts.length > MAXT) throw'), '相位数量不得超过 MAXT');
});

test('C1：runPairMulti 与 runPairMultiTimed 不再各自拆多次 submit', () => {
  assert.equal((runPairMulti.match(/device\.queue\.submit\(/g) || []).length, 0, 'runPairMulti 走 recordMulti，不自行 submit');
  assert.ok(runPairMulti.includes('recordMulti(a, b, ts, outTexs, null, false)'));
  assert.equal((runPairMultiTimed.match(/device\.queue\.submit\(/g) || []).length, 0, 'runPairMultiTimed 不自行 submit');
  assert.ok(runPairMultiTimed.includes('recordMulti(a, b, ts, outTexs, slot, true)'), '计时路径走同一单 submit');
  assert.ok(runPairMultiTimed.includes('() => runPairMulti(a, b, ts, outTexs)'), '无时间戳/无槽位时回退合并路径');
  assert.ok(!/createCommandEncoder\(\)[\s\S]*createCommandEncoder\(\)/.test(runPairMultiTimed), '不再多 encoder 分次录制');
});

test('C1：FiLM 参数按相位隔离（filmBufs[phase] + 对应绑定组），不再依赖 submit 间重写', () => {
  assert.ok(rtSrc.includes('const filmBufs = tfact ? Array.from({ length: MAXT }, () => buf(2 * C2)) : null;'),
    '每相位一份 FiLM 参数缓冲');
  assert.ok(rtSrc.includes('const bgB6s = [];'), '每相位一份 cb6 绑定组');
  assert.ok(rtSrc.includes('bgB6s.push(bg(pConvB6, [s2, cbWt, wbuf[bn], wbuf[an], d2, filmBufs[k]]));'),
    'cb6 绑定组按相位绑定各自 filmBufs[k]');
  assert.ok(rtSrc.includes('bgFilms = filmBufs.map'), '非 f16 standalone film pass 同样按相位隔离');
  // recordHead：签名带 phase，按相位写缓冲、按相位选绑定组
  assert.ok(recordHead.includes('phase = 0'), 'recordHead 默认相位 0（单相位调用兼容）');
  assert.ok(recordHead.includes('device.queue.writeBuffer(filmBufs[ph], 0, filmParams(t));'), '写入该相位的缓冲');
  assert.ok(recordHead.includes('filmTByPhase[ph] = t;'), '缓存按相位记录');
  assert.ok(recordHead.includes('bgFilms ? bgFilms[ph] : bgFilm'), 'film pass 绑定该相位缓冲');
  assert.ok(recordHead.includes('bgB6s.length ? bgB6s[ph] : bgB[6].g'), 'cb6 绑定该相位绑定组');
  // 旧的共享 filmBuf 写入路径必须消失（否则合并单 submit 后相位会被覆盖）
  assert.ok(!/writeBuffer\(filmBuf,/.test(rtSrc), '不得再写共享单缓冲 filmBuf');
  assert.ok(!/lastFilmT/.test(rtSrc), '旧的全局 lastFilmT 缓存已移除');
  // 单相位路径仍传默认 phase=0
  assert.ok(rtSrc.includes('recordHead(t, outTex, enc);'), 'runT/runPair 语义不变');
});

test('C1：单相位计时路径保持单 submit（回归锚点）', () => {
  const runPairTimed = sliceBetween(rtSrc, 'function runPairTimed(a, b, t, outTex) {', '// ★ 2.2.8：多相位一次 trunk');
  assert.equal((runPairTimed.match(/device\.queue\.submit\(/g) || []).length, 1, 'runPairTimed 仍只 submit 一次');
  assert.ok(runPairTimed.includes('recordTrunk(a, b, enc, { querySet: tqSet, idx: 0 })'));
  assert.ok(runPairTimed.includes('recordHead(t, outTex, enc, { querySet: tqSet, idx: 1 })'));
});

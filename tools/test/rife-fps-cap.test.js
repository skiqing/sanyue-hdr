'use strict';
/**
 * 2.2.4：RIFE 帧率上限自动关闭插帧。
 *
 * 需求：源帧率已经达到「RIFE 最高帧率」（默认 60fps）时自动关闭 RIFE 插帧。
 * 旧实现（2.1）只在 _maybeGenerateRifeMid 里 return：起播第一秒 _srcFps 为 0
 * 仍会先生成一帧 mid；命中上限后 mid 纹理残留在渲染路径里继续被当插值帧用
 * （画面冻结），在途 generateMid 回来还会把 mid 写回。
 *
 * 新行为（vm 沙箱真跑 _rifeFpsCapGate / _closeRifeForFpsCap / _resumeRifeFromFpsCap /
 * _estimateSrcFps）：
 *   - 用 _mediaDtMin 提前估帧率（起播几帧即可判 60fps，不必等 1s 窗口），
 *     ≥ 上限即关闭：清 mid/绑定组/prev、递增 _rifeEpoch 作废在途生成
 *   - 恢复只用 1s 窗口实测的 _srcFps，且必须持续 2s 低于上限-5：窗口内瞬时
 *     早估偏低（掉帧）不触发恢复，避免 60fps 源「关→开→关」抖动
 *   - 上限 30 / 测量空窗 / 上限设置缺失等边界
 *
 * 运行：node --test tools/test/*.test.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const test = require('node:test');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '..', '..');
const videoSrc = fs.readFileSync(path.join(ROOT, 'src/content/video.js'), 'utf8');

// 类方法抽取（花括号配对，锚定 2 空格缩进定义）
function extractMethod(src, name) {
  const anchor = `\n  ${name}(`;
  const at = src.indexOf(anchor);
  if (at < 0) throw new Error(`测试锚点丢失：找不到 ${name}() 的定义`);
  let depth = 0;
  let end = -1;
  for (let i = src.indexOf('{', at); i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) { end = i + 1; break; }
  }
  if (end < 0) throw new Error(`测试锚点损坏：${name}() 花括号不配对`);
  return src.slice(at + 1, end);
}

const methodDefs = ['_rifeFpsCapGate', '_closeRifeForFpsCap', '_resumeRifeFromFpsCap', '_estimateSrcFps',
  // ★ 2.2.15（P0）：跟随刷新率上限辅助
  '_rifeFollowRefresh', '_rifeFollowPending', '_rifeFollowWaiting', '_rifeEffectiveMaxFps',
  // ★ 2026-12-23（P0-A）：倍率播放壁钟源帧率口径
  '_rifeRateAwareEnabled', '_rifePlaybackRate', '_rifeWallSrcFps']
  .map((n) => extractMethod(videoSrc, n))
  .join(',\n');

const gateSrc = `
const methods = { ${methodDefs} };
globalThis.__makeSelf = (init) => {
  const self = Object.create(methods);
  Object.assign(self, init);
  return self;
};
`;

function makeSelf(overrides, logs) {
  const clock = { t: 1000 };
  const sandbox = {
    console: { info: (...a) => { if (logs) logs.push(a.join(' ')); }, warn() {}, error() {}, log() {} },
    Math,
    Number,
    performance: { now: () => clock.t },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(gateSrc, sandbox);
  const base = {
    settings: { rifeMaxFps: 60 },
    _srcFps: 0,
    _mediaDtMin: 0,
    _rifeFpsCapped: false,
    _rifeFpsCappedLogged: false,
    _rifeCapSticky: false,
    _rifeCapStickyLogged: false,
    _rifeCapFps: 0,
    _rifeCapLowSince: 0,
    _rifeCapLimit: 0,
    _rifeFollowWaitAt: 0,
    _presentFps: 0,
    _drawFpsNow: 0,            // ★ 2.2.36（P0-C）：实测绘制节拍（门禁恢复判据）
    _rifeMissWinTimes: [],     // ★ 2.2.36（P0-C）：3s miss 窗口（恢复要求为空）
    _rifeEpoch: 0,
    _rifeMidTex: 'mid-tex',
    _rifeMidW: 1280,
    _rifeMidH: 720,
    _rifeBindGroup: { bg: 1 },
    _rifeBindGroupTex: 'mid-tex',
    _rifeBindGroupTexW: 1280,
    _rifeBindGroupTexH: 720,
    _rifeHasPrev: true,
    _rifeActiveLogged: true,
    _rifeGpuTimes: [1.2, 1.3],
    _rifeHalfRate: true,
    _stepRifeTier: () => {},   // ★ 2.2.33：振荡锁死时降档（测试桩，不实际切档）
    __clock: clock,
  };
  return sandbox.__makeSelf(Object.assign(base, overrides || {}));
}

function runGate(self) {
  return self._rifeFpsCapGate();
}

test('_estimateSrcFps：窗口未刷新时用当前窗口最小 media 差值提前估帧率', () => {
  const s60 = makeSelf({ _srcFps: 0, _mediaDtMin: 1 / 60 });
  assert.equal(s60._estimateSrcFps(), 60, '起播 60fps（_srcFps 仍为 0）应估出 60');
  const s30 = makeSelf({ _srcFps: 0, _mediaDtMin: 1 / 30 });
  assert.equal(s30._estimateSrcFps(), 30);
  // 当前窗口还没采到差值 → 退回上一窗口的 _srcFps
  const stale = makeSelf({ _srcFps: 24, _mediaDtMin: 0 });
  assert.equal(stale._estimateSrcFps(), 24);
  // 完全没数据 → 0
  const none = makeSelf({ _srcFps: 0, _mediaDtMin: 0 });
  assert.equal(none._estimateSrcFps(), 0);
});

test('行为：60fps 源起播即自动关闭 RIFE（清 mid/绑定组/prev，作废在途生成）', () => {
  const logs = [];
  const self = makeSelf({ _srcFps: 0, _mediaDtMin: 1 / 60 }, logs);
  const capped = runGate(self);
  assert.equal(capped, true, '60fps ≥ 上限 60 → 禁止插帧');
  assert.equal(self._rifeFpsCapped, true);
  assert.equal(self._rifeCapFps, 60);
  assert.equal(self._rifeMidTex, null, '必须清掉已生成的 mid（否则渲染路径继续用旧 mid）');
  assert.equal(self._rifeBindGroup, null, '绑定组引用 mid view，必须一起作废');
  assert.equal(self._rifeBindGroupTex, null);
  assert.equal(self._rifeHasPrev, false, '恢复时从新的一对帧重新起算');
  assert.equal(self._rifeActiveLogged, false, '恢复后要能重新打「已生效」日志');
  assert.equal(self._rifeGpuTimes.length, 0, '旧 GPU 样本不带到恢复后');
  assert.equal(self._rifeHalfRate, false);
  assert.equal(self._rifeEpoch, 1, '代号递增：在途 generateMid 结果作废');
  assert.equal(self._rifeCapLowSince, 0);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /RIFE 已自动关闭：源帧率 60fps ≥ 上限 60fps/);
});

test('行为：已关闭时保持关闭，重复进入不再清状态/不再刷日志', () => {
  const logs = [];
  const self = makeSelf({ _srcFps: 0, _mediaDtMin: 1 / 60 }, logs);
  assert.equal(runGate(self), true);
  assert.equal(self._rifeEpoch, 1);
  assert.equal(logs.length, 1);
  // 下一帧再次进入：仍 capped，但 epoch 不重复递增、日志不重复
  self._rifeMidTex = 'should-stay-null';
  assert.equal(runGate(self), true);
  assert.equal(self._rifeEpoch, 1, '保持关闭的分支不重复作废');
  assert.equal(self._rifeMidTex, 'should-stay-null', '保持分支不重复清字段');
  assert.equal(logs.length, 1, '关闭日志只打一次');
});

test('行为：30fps 源不触发上限（正常插帧）', () => {
  const logs = [];
  const self = makeSelf({ _srcFps: 0, _mediaDtMin: 1 / 30 }, logs);
  assert.equal(runGate(self), false);
  assert.equal(self._rifeFpsCapped, false);
  assert.equal(self._rifeMidTex, 'mid-tex', '不应动 mid');
  assert.equal(self._rifeEpoch, 0, '不应作废在途生成');
  assert.equal(logs.length, 0);
});

test('行为：恢复需源帧率持续 2s 低于上限-5，且呈现节奏确认恢复（迟滞防抖）', () => {
  const logs = [];
  const self = makeSelf({ _srcFps: 0, _mediaDtMin: 1 / 60 }, logs);
  assert.equal(runGate(self), true);
  self._drawFpsNow = 60;   // ★ 2.2.36（P0-C）：RIFE 关闭后实测绘制节拍恢复到 60（替代 rAF 口径）

  // 1) 窗口内 min dt 偶发隔帧变成 1/30：_srcFps 仍是 60 —— 不得恢复
  //    （旧实现拿 _mediaDtMin 判恢复，会在这里恢复后 15ms 再关闭，画面抖动）
  self._mediaDtMin = 1 / 30;
  assert.equal(runGate(self), true, '窗口内瞬时早估偏小 → 保持关闭');
  assert.equal(self._rifeFpsCapped, true);

  // 2) 窗口实测 59fps：迟滞带内（>55）→ 保持关闭
  self._srcFps = 59;
  self._mediaDtMin = 1 / 59;
  assert.equal(runGate(self), true, '59fps 仍在迟滞带内');

  // 3) 窗口实测 30fps：开始计时，未满 2s 保持关闭
  self._srcFps = 30;
  self._mediaDtMin = 1 / 30;
  assert.equal(runGate(self), true, '偏低未满 2s → 保持关闭');
  self.__clock.t += 1000;
  assert.equal(runGate(self), true, '=1s 仍保持关闭');
  assert.equal(self._rifeFpsCapped, true);

  // 4) 中途回到 60fps（掉帧窗口过去）→ 迟滞计时清零
  self._srcFps = 60;
  self._mediaDtMin = 1 / 60;
  assert.equal(runGate(self), true);
  assert.equal(self._rifeCapStableSince, 0, '呈现节奏回落应清恢复计时');

  // 5) 再次 30fps 并持续 2s → 恢复
  self._srcFps = 30;
  self._mediaDtMin = 1 / 30;
  assert.equal(runGate(self), true);
  self.__clock.t += 2100;
  assert.equal(runGate(self), false, '持续 2s 明显低于上限 → 恢复插帧');
  assert.equal(self._rifeFpsCapped, false);
  assert.equal(self._rifeCapFps, 0);
  assert.equal(self._rifeFpsCappedLogged, false, '恢复后日志标志复位');
  assert.match(logs[logs.length - 1], /RIFE 恢复插帧：源帧率 30fps 低于上限 60fps/);

  // 6) 恢复后再遇 60fps → 再次关闭并再次打日志
  self._srcFps = 0;
  self._mediaDtMin = 1 / 60;
  const n = logs.length;
  assert.equal(runGate(self), true);
  assert.equal(logs.length, n + 1);
  assert.match(logs[logs.length - 1], /RIFE 已自动关闭：源帧率 60fps ≥ 上限 60fps/);
});

test('行为：绘制节拍未恢复（被 RIFE 负载压住）/miss 窗口未干净时不恢复 —— 防开/关振荡', () => {
  const logs = [];
  const self = makeSelf({ _srcFps: 0, _mediaDtMin: 1 / 60 }, logs);
  assert.equal(runGate(self), true);
  // 源帧率 30fps 持续偏低 5s（旧口径会恢复），但实测绘制节拍仍被压到 30fps
  self._srcFps = 30;
  self._mediaDtMin = 1 / 30;
  self._presentFps = 60;    // rAF 刷新率仍“看起来”是 60 —— 旧判据被它骗过
  self._drawFpsNow = 30;
  self.__clock.t += 5000;
  assert.equal(runGate(self), true, '绘制节拍 30 < 上限-5 → 即使源帧率持续偏低也不恢复');
  assert.equal(self._rifeFpsCapped, true, '保持关闭（源帧节奏稳定，好过开/关跳变）');
  // 绘制节拍恢复但 3s miss 窗口未干净 → 仍不恢复（miss 是「真信号」的另一半条件）
  self._drawFpsNow = 60;
  self._rifeMissWinTimes = [self.__clock.t - 500];
  assert.equal(runGate(self), true, 'miss 窗口非空 → 不恢复');
  self._rifeMissWinTimes = [];
  assert.equal(runGate(self), true, '刚恢复绘制节拍未满 2s → 保持关闭');
  self.__clock.t += 2100;
  assert.equal(runGate(self), false, '绘制节拍恢复 + miss 窗口干净 + 持续 2s → 恢复插帧');
  assert.equal(self._rifeFpsCapped, false);
});

test('行为：恢复后 4s 内反复命中上限 → 振荡锁死，_resetRifeState 解除', () => {
  const logs = [];
  const self = makeSelf({ _srcFps: 0, _mediaDtMin: 1 / 60 }, logs);
  // 第 1 次关闭 → 恢复（呈现 60fps；恢复计时从首次满足条件的调用起算）
  assert.equal(runGate(self), true);
  self._srcFps = 30;
  self._mediaDtMin = 1 / 30;
  self._drawFpsNow = 60;
  assert.equal(runGate(self), true, '恢复计时起点（未满 2s）');
  self.__clock.t += 2100;
  assert.equal(runGate(self), false, '第 1 次恢复');
  // 恢复后 1s 再次命中上限（第 1 个振荡周期，迟滞窗口升到 4s）
  self._srcFps = 0;
  self._mediaDtMin = 1 / 60;
  self.__clock.t += 1000;
  assert.equal(runGate(self), true);
  assert.equal(self._rifeCapStableMs, 4000, '振荡一次 → 恢复窗口升档');
  // 第 2 个振荡周期 → 锁死（恢复窗口已升档到 4s）
  self._srcFps = 30;
  self._mediaDtMin = 1 / 30;
  self._drawFpsNow = 60;
  assert.equal(runGate(self), true, '恢复计时起点（升档后未满 4s）');
  self.__clock.t += 4100;
  assert.equal(runGate(self), false, '第 2 次恢复');
  self._srcFps = 0;
  self._mediaDtMin = 1 / 60;
  self.__clock.t += 1000;
  assert.equal(runGate(self), true, '第 3 次关闭');
  assert.equal(self._rifeCapSticky, true, '反复振荡 → 锁死');
  assert.ok(logs.some((l) => /开\/关反复振荡/.test(l)), '振荡锁死应打日志（随后还有常规关闭日志）');
  // 锁死后即使源帧率/绘制节拍都满足恢复条件也不再恢复
  self._srcFps = 30;
  self._mediaDtMin = 1 / 30;
  self._drawFpsNow = 60;
  self.__clock.t += 10000;
  assert.equal(runGate(self), true, '锁死期间不恢复（保持稳定源帧节奏）');
  assert.equal(self._rifeFpsCapped, true);
  // 源码锚点：设置作废路径解除锁死
  assert.ok(videoSrc.includes('this._rifeCapSticky = false;'),
    '_resetRifeState 必须能解除振荡锁死');
});

test('行为：上限 30 时 30fps 关闭、24fps 正常、25fps 持续 2s 才恢复（边界）', () => {
  const logs = [];
  const s30 = makeSelf({ settings: { rifeMaxFps: 30 }, _mediaDtMin: 1 / 30 }, logs);
  assert.equal(runGate(s30), true, '30fps ≥ 上限 30 → 关闭');
  assert.equal(s30._rifeCapFps, 30);
  const s24 = makeSelf({ settings: { rifeMaxFps: 30 }, _mediaDtMin: 1 / 24 }, logs);
  assert.equal(runGate(s24), false, '24fps < 30 → 插入');
  // 25fps 恰在迟滞边界 25 → 需持续 2s 才恢复（实测绘制节拍 30fps 已恢复）
  s30._srcFps = 25;
  s30._mediaDtMin = 1 / 25;
  s30._drawFpsNow = 30;
  assert.equal(runGate(s30), true);
  s30.__clock.t += 2100;
  assert.equal(runGate(s30), false, '25fps ≤ 上限-5 持续 2s → 恢复');
  // 26fps（>25）保持关闭
  const s26 = makeSelf({ settings: { rifeMaxFps: 30 }, _rifeFpsCapped: true }, logs);
  s26._srcFps = 26;
  s26._mediaDtMin = 1 / 26;
  s26.__clock.t += 5000;
  assert.equal(runGate(s26), true, '26fps 仍在迟滞带内 → 保持关闭');
});

test('行为：测量空窗（帧率未知）不误判 —— 未关闭时不关，已关闭时不误恢复', () => {
  const logs = [];
  const waiting = makeSelf({ _srcFps: 0, _mediaDtMin: 0 }, logs);
  assert.equal(runGate(waiting), false, '还没测到帧率 → 不关（与旧口径一致）');
  assert.equal(waiting._rifeEpoch, 0);

  const capped = makeSelf({ _srcFps: 0, _mediaDtMin: 1 / 60 }, logs);
  assert.equal(runGate(capped), true);
  capped._mediaDtMin = 0;
  capped._srcFps = 0;
  capped.__clock.t += 5000;
  assert.equal(runGate(capped), true, '空窗期（_srcFps=0）保持关闭，不误恢复');
  assert.equal(capped._rifeFpsCapped, true);
});

test('行为：上限设置缺失/非法时关闭不生效，且能从关闭态恢复', () => {
  const logs = [];
  const noLimit = makeSelf({ settings: {}, _mediaDtMin: 1 / 60 }, logs);
  assert.equal(runGate(noLimit), false, '无上限设置 → 不关闭');
  assert.equal(noLimit._rifeMidTex, 'mid-tex');
  // 旧设置缺 rifeMaxFps 但已因旧判定关闭 → 立即恢复（无需等迟滞）
  const wasCapped = makeSelf({ settings: {}, _rifeFpsCapped: true, _rifeCapFps: 60 }, logs);
  assert.equal(runGate(wasCapped), false, '上限无效时应恢复插帧');
  assert.equal(wasCapped._rifeFpsCapped, false);
  assert.match(logs[logs.length - 1], /RIFE 恢复插帧/);
});

test('源码锚点：命中上限真正关闭而非只跳过；在途生成按代号丢弃；起播样本门槛', () => {
  // _maybeGenerateRifeMid 用闸门方法
  assert.ok(videoSrc.includes('if (this._rifeFpsCapGate()) return;'),
    '_maybeGenerateRifeMid 必须走 _rifeFpsCapGate');
  assert.ok(!videoSrc.includes('RIFE 跳过：源帧率'),
    '旧的「只跳过不关闭」日志应已移除');
  // 起播防误启动：样本不足 3 个时不生成（仅 rVFC 模式；rAF 回退没有 mediaTime）
  const genAt = videoSrc.indexOf('_maybeGenerateRifeMid() {');
  const genBody = videoSrc.slice(genAt, videoSrc.indexOf('\n  _createExternalBindGroup', genAt));
  const gateAt = genBody.indexOf('if (this._rifeFpsCapGate()) return;');
  const sampleAt = genBody.indexOf('if ((this._mediaSamples || 0) < 3');
  assert.ok(gateAt > 0 && sampleAt > gateAt, '必须先过帧率闸门，再检查 media 样本数（3 个）');
  assert.ok(genBody.includes('typeof this.video.requestVideoFrameCallback === \'function\''),
    '样本门槛只对 rVFC 模式生效（rAF 回退没有 mediaTime，不能卡死 RIFE）');
  // 采样：换算帧率处递增 _mediaSamples；换源/构造初始化
  const metaAt = videoSrc.indexOf('_noteFrameMetadata(meta, now) {');
  assert.ok(metaAt > 0, '找到 _noteFrameMetadata');
  assert.ok(/_mediaSamples = \(this\._mediaSamples \|\| 0\) \+ 1;/.test(videoSrc.slice(metaAt, metaAt + 4000)),
    '_noteFrameMetadata 必须累计有效 media 差值样本数');
  assert.ok(/_mediaSamples = 0;/.test(videoSrc), '构造初始化/换源重置 _mediaSamples');
  // 在途生成：调用前捕获代号，then 里比对
  const callAt = videoSrc.indexOf('generateMid(this.device, prevTex, currTex');
  assert.ok(callAt > 0, '找到 generateMid 调用');
  const seg = videoSrc.slice(callAt - 900, callAt + 1400);
  assert.match(seg, /const rifeEpoch = this\._rifeEpoch \|\| 0;/, '调用前捕获代号');
  assert.match(seg, /if \(\(this\._rifeEpoch \|\| 0\) !== rifeEpoch\) return;/, 'then 里丢弃过期结果');
  assert.ok(videoSrc.indexOf('const rifeEpoch = this._rifeEpoch || 0;') < callAt,
    '代号必须在调用前捕获');
  // 构造初始化 + 重置 + 诊断
  assert.ok(/this\._rifeCapFps = 0;/.test(videoSrc), '构造初始化 _rifeCapFps');
  assert.ok(/this\._rifeEpoch = 0;/.test(videoSrc), '构造初始化 _rifeEpoch');
  assert.ok(/this\._rifeCapLowSince = 0;/.test(videoSrc), '构造初始化 _rifeCapLowSince');
  const resetAt = videoSrc.indexOf('_resetRifeState() {');
  const resetBody = videoSrc.slice(resetAt, videoSrc.indexOf('\n  }', resetAt) + 4);
  assert.ok(/_rifeEpoch = \(this\._rifeEpoch \|\| 0\) \+ 1;/.test(resetBody),
    '_resetRifeState 递增代号（作废在途生成）');
  assert.ok(/_rifeCapFps = 0;/.test(resetBody), '_resetRifeState 清 _rifeCapFps');
  assert.ok(/_rifeCapLowSince = 0;/.test(resetBody), '_resetRifeState 清 _rifeCapLowSince');
  // 关闭动作清 mid（渲染侧只认 _rifeMidTex）
  const closeAt = videoSrc.indexOf('_closeRifeForFpsCap() {');
  const closeBody = videoSrc.slice(closeAt, videoSrc.indexOf('\n  }', closeAt) + 4);
  assert.ok(/_rifeMidTex = null;/.test(closeBody), '关闭必须清 mid（否则旧 mid 继续被渲染使用）');
  assert.ok(/_rifeBindGroup = null;/.test(closeBody), '关闭必须清绑定组');
  assert.ok(/_rifeBindGroupTex = null;/.test(closeBody));
  // 换源后旧片源帧率不再可信
  const srcAt = videoSrc.indexOf('_onSourceChanged() {');
  const srcBody = videoSrc.slice(srcAt, videoSrc.indexOf('\n  }', srcAt) + 4);
  assert.ok(/this\._srcFps = 0;/.test(srcBody), '_onSourceChanged 重置 _srcFps');
  assert.ok(/this\._mediaSamples = 0;/.test(srcBody), '_onSourceChanged 重置 _mediaSamples');
  // 诊断上报实测触发帧率（起播早判时 _srcFps 可能还是 0）
  assert.ok(videoSrc.includes('capped: this._rifeFpsCapped ? (this._rifeCapFps || this._srcFps) : null,'));
});

test('行为：_closeRifeForFpsCap 只清运行时状态，不碰纹理对象本身（HdrRife 复用 mid）', () => {
  const self = makeSelf();
  const before = self._rifeEpoch;
  self._closeRifeForFpsCap();
  assert.equal(self._rifeEpoch, before + 1);
  assert.equal(self._rifeMidTex, null);
  assert.equal(self._rifeMidW, 0);
  assert.equal(self._rifeMidH, 0);
  assert.equal(self._rifeBindGroupTexW, 0);
  assert.equal(self._rifeBindGroupTexH, 0);
  assert.equal(self._rifeHasPrev, false);
  assert.equal(self._rifeCapLowSince, 0);
  // 重复调用递增代号（幂等清理）
  self._closeRifeForFpsCap();
  assert.equal(self._rifeEpoch, before + 2);
});

test('2.2.15（P0）跟随刷新率：60fps 源在 120Hz 不关、在 60Hz 关；上限抬高立即恢复', () => {
  const logs = [];
  // 120Hz 屏 + 跟随：60fps 源 2× 可到 120 → 不关闭
  const s120 = makeSelf({ settings: { rifeMaxFps: 60, rifeFollowRefresh: true }, _mediaDtMin: 1 / 60, _presentFps: 120 }, logs);
  assert.equal(runGate(s120), false, '120Hz 跟随：上限 120 > 源 60 → 不关');
  assert.equal(s120._rifeFpsCapped, false);
  // 60Hz 屏 + 跟随：上限 60 → 60fps 源关闭
  const s60 = makeSelf({ settings: { rifeMaxFps: 60, rifeFollowRefresh: true }, _mediaDtMin: 1 / 60, _presentFps: 60 }, logs);
  assert.equal(runGate(s60), true, '60Hz 跟随：上限 60 ≤ 源 60 → 关闭');
  assert.equal(s60._rifeCapLimit, 60);
  // 窗口移到 120Hz 屏：上限抬到 120，源 60 明显低于 120-5 → 立即恢复（不等 2s）
  s60._srcFps = 60;
  s60._presentFps = 120;
  assert.equal(runGate(s60), false, '上限抬高后立即恢复');
  assert.equal(s60._rifeFpsCapped, false);
  assert.equal(s60._rifeCapLimit, 0);
  assert.match(logs[logs.length - 1], /低于上限 120fps/);
});

test('2.2.15（P0）跟随刷新率：呈现采样未就绪时暂不判定，超 1.2s 退回手动上限', () => {
  const logs = [];
  const s = makeSelf({ settings: { rifeMaxFps: 60, rifeFollowRefresh: true }, _mediaDtMin: 1 / 60, _presentFps: 0 }, logs);
  assert.equal(runGate(s), false, '尚未测到呈现帧率 → 不按手动 60 误关');
  assert.equal(s._rifeFpsCapped, false);
  s.__clock.t += 1300;
  assert.equal(runGate(s), true, '超时仍无采样 → 退回手动上限 60 → 关闭');
  assert.equal(s._rifeFpsCapped, true);
});

test('2.2.15（P0）手动模式（跟随关闭）行为不变：120Hz 屏 60fps 源仍按手动 60 关闭', () => {
  const self = makeSelf({ settings: { rifeMaxFps: 60, rifeFollowRefresh: false }, _mediaDtMin: 1 / 60, _presentFps: 120 });
  assert.equal(runGate(self), true);
  assert.equal(self._rifeCapLimit, 60);
});

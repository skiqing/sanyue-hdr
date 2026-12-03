#!/usr/bin/env node
/**
 * 基线目视验收报告。
 *
 * baseline.js 只负责「抓」和「比」，它给出的数字能证明「变了多少」，但证不了
 * 「变成什么样」—— 灰阶少 2 个码值、纹理振幅 +50%，这些差异该不该接受，得看图。
 *
 * 这个工具把多份基线拼成一份可读的报告：
 *   - 三联图：同一场景在不同版本下的像素放大（最近邻，不插值，看到的就是真实像素）
 *   - 差异图：逐像素差的增益可视化，正偏红负偏蓝，增益倍数标在图上
 *   - 曲线图：把一行像素拉成折线，微小的系统性偏移在折线上一眼就能看出来
 *   - 判据：每条都写明「凭什么算通过」，不通过的标红
 *
 *   node tools/verify-baseline.js --tags 1.3.17,1.3.19,1.3.22
 *   node tools/verify-baseline.js --tags 1.3.19,1.3.22 --out /tmp/r.html
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { encodePNG } = require('./lib/png');

const OUT_ROOT = path.join(__dirname, 'baseline');
const Q = 4096;
const W = 48;
const H = 48;

// gate 级判据失败必须影响退出码 —— 只把报告标红会让 check 链假绿。
// finding 级判据仍是提示，不阻断（见 verdicts() 的 level 约定）。
let FAILED_GATES = [];
function getFailedGates() { return FAILED_GATES.slice(); }

// 版本配色：起点灰、中间蓝、终点绿
const COLORS = ['#8b949e', '#58a6ff', '#3fb950', '#f0883e', '#d2a8ff'];

const GROUPS = [
  {
    id: 'm1',
    title: 'M1 · 高光层次',
    sub: '软膝 knee 0.95→0.93，宽度 0.05→0.08',
    profile: 'sdr-2l',
    scene: 'gray-steps',
    scale: 8,
    diff: ['1.3.17', '1.3.19'],
    why: '灰阶 16 级，右侧是最容易塌掉的高光段。M1 的目标不是「更亮」，是让最亮几级仍然分得开——软膝太陡会把它们压进同一两个码值。',
    focus: '看最右 4 级：如果两条线在末端并成一条，就是层次丢了。',
    chart: 'steps',
  },
  {
    id: 'm2',
    title: 'M2 · 暗部量化',
    sub: 'LUT 幂采样 γ=1.4（暗部采样点加密）',
    profile: 'sdr-2l',
    scene: 'shadow-ramp',
    scale: 8,
    diff: ['1.3.17', '1.3.19'],
    why: '0..48 的暗部渐变。LUT 采样密度直接决定这里会不会出色带：采样点稀疏时，相邻输入会落到同一个 LUT 格子里，输出变成台阶。',
    focus: '看有没有横向色带 / 台阶。曲线图里看折线是否被压成一段段水平线。',
    imageNote: '这三张图整体接近全黑是正常的——输入本身就只有 0..48（最亮约 19% 灰）。要看的不是亮度，是有没有一道道的横向台阶。',
    chart: 'ramp',
  },
  {
    id: 'probe2',
    title: '1.3.21 · 2 层对照组',
    sub: '1.3.19 → 1.3.22 应逐像素完全不变',
    profile: 'sdr-2l',
    scene: 'micro-3px',
    scale: 8,
    diff: ['1.3.19', '1.3.22'],
    why: '1.3.21 只改 3/4 层的探针半径，2 层的代码路径不该被碰到。这一组是自证：如果这里出现差异，说明改动溢出了作用域。注意归因区间是 1.3.19→1.3.22，把 M1/M2 排除在外。',
    focus: '三张图必须一模一样，差异图必须全黑。',
    chart: 'wave',
  },
  {
    id: 'probe4',
    title: '1.3.21 · 4 层微纹理（本次核心）',
    sub: '3px 正弦，探针从 0.25r 改为绝对 1 源像素',
    profile: 'sdr-4l',
    scene: 'micro-3px',
    scale: 8,
    diff: ['1.3.19', '1.3.22'],
    why: '改动前 4 层的振幅反而低于 2 层——层数拖到 4 却更糊，这是「调了没反应」的根源。1.3.21 把探针固定在 1 源像素，让 3/4 层真正吃到细纹理。',
    focus: '看条纹对比度是否肉眼可见地变强，且条纹位置不偏移（偏移=相位错位，会看成重影）。',
    chart: 'wave',
  },
  {
    id: 'probe8',
    title: '1.3.21 · 4 层 8px 纹理',
    sub: '副作用观察：更粗的纹理有没有被过度锐化',
    profile: 'sdr-4l',
    scene: 'mid-8px',
    scale: 8,
    diff: ['1.3.19', '1.3.22'],
    why: '1px 探针对 8px 纹理的作用是「让过渡更陡」，本身不是目标。这里要确认它只改陡度，没有在峰旁边造出反相的小峰（那就是振铃，画面上表现为白边黑边）。',
    focus: '看峰两侧有没有多余的极值点，波形是否仍然单调地上下。',
    chart: 'wave',
  },
  {
    id: 'edge',
    title: '边界检查 · 硬边',
    sub: 'detail 增强最容易留下暗带 / 亮边',
    profile: 'sdr-4l',
    scene: 'hud-edge',
    scale: 8,
    diff: ['1.3.19', '1.3.22'],
    why: '40/220 的阶跃边。detail 类算法在这里最容易产生过冲（亮侧变白）和下冲（暗侧发黑），表现为文字或血条外圈的一层光晕。',
    focus: '看边缘两侧的平台是否平整，有没有紧贴边缘的一行异常亮/暗。',
    chart: 'edge',
  },
];

// ---------------- 读取 ----------------

function readRaw(tag, name) {
  const b = fs.readFileSync(path.join(OUT_ROOT, tag, name + '.raw16'));
  const u16 = new Uint16Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
  const out = new Float32Array(u16.length);
  for (let i = 0; i < u16.length; i++) out[i] = u16[i] / Q;
  return out;
}

function readManifest(tag) {
  return JSON.parse(fs.readFileSync(path.join(OUT_ROOT, tag, 'manifest.json'), 'utf8'));
}

/** 取一行像素的亮度（三通道在灰阶场景里相同，直接取 R） */
function rowLuma(f, y, w) {
  const out = [];
  for (let x = 0; x < w; x++) out.push(f[(y * w + x) * 3]);
  return out;
}

const q8 = (v) => Math.round(Math.max(0, Math.min(1, v)) * 255);
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

// ---------------- 图像处理 ----------------

/** 最近邻放大（不带插值：放大后每个方块就是一个真实像素） */
function scaleImage(f, scale, w, h) {
  const ow = w * scale, oh = h * scale;
  const rgb = Buffer.alloc(ow * oh * 3);
  for (let y = 0; y < oh; y++) {
    const sy = (y / scale) | 0;
    for (let x = 0; x < ow; x++) {
      const sx = (x / scale) | 0;
      const si = (sy * w + sx) * 3;
      const o = (y * ow + x) * 3;
      rgb[o] = Math.round(clamp01(f[si]) * 255);
      rgb[o + 1] = Math.round(clamp01(f[si + 1]) * 255);
      rgb[o + 2] = Math.round(clamp01(f[si + 2]) * 255);
    }
  }
  return encodePNG(ow, oh, rgb);
}

/**
 * 差异图：正的差偏红，负的差偏蓝，零差异是中灰。
 * gain 由调用方按该图的最大差异算，保证最亮处接近饱和但不溢出。
 */
function diffImage(a, b, scale, gain, w, h) {
  const ow = w * scale, oh = h * scale;
  const rgb = Buffer.alloc(ow * oh * 3);
  const base = 0.10;
  for (let y = 0; y < oh; y++) {
    const sy = (y / scale) | 0;
    for (let x = 0; x < ow; x++) {
      const sx = (x / scale) | 0;
      const si = (sy * w + sx) * 3;
      const o = (y * ow + x) * 3;
      const d = (b[si] - a[si]) * gain;          // 灰度场景只看 R 通道
      rgb[o] = Math.round(clamp01(base + Math.max(d, 0)) * 255);
      rgb[o + 1] = Math.round(clamp01(base + Math.max(d, 0) * 0.15) * 255);
      rgb[o + 2] = Math.round(clamp01(base + Math.max(-d, 0)) * 255);
    }
  }
  return encodePNG(ow, oh, rgb);
}

// ---------------- 分析 ----------------

function maxAbsDiff(a, b) {
  let m = 0;
  for (let i = 0; i < a.length; i++) {
    const d = Math.abs(a[i] - b[i]);
    if (d > m) m = d;
  }
  return m;
}

/** 灰阶：每级中心取一个样，给出 16 级输出、8bit 值、相邻差 */
function analyzeSteps(tags, profile, scene, w) {
  const levels = {}, qs = {}, minD = {}, white = {}, mono = {};
  for (const t of tags) {
    const f = readRaw(t, profile + '__' + scene);
    const r = rowLuma(f, 24, w);
    const L = [];
    for (let lv = 0; lv < 16; lv++) L.push(r[lv * 3 + 1]);
    levels[t] = L;
    qs[t] = L.map(q8);
    const d = qs[t].slice(1).map((v, i) => v - qs[t][i]);
    minD[t] = Math.min.apply(null, d.slice(8));   // 最亮 8 级的相邻差
    white[t] = L[15];
    mono[t] = d.every((v) => v >= 0);
  }
  return { kind: 'steps', levels, qs, minD, white, mono };
}

function analyzeRamp(tags, profile, scene, w) {
  const qs = {}, uniq = {}, maxJump = {}, longest = {};
  for (const t of tags) {
    const f = readRaw(t, profile + '__' + scene);
    const r = rowLuma(f, 0, w);
    const q = r.map(q8);
    qs[t] = q;
    uniq[t] = new Set(q).size;
    let mj = 0, lg = 1, cur = 1;
    for (let i = 1; i < q.length; i++) {
      const d = Math.abs(q[i] - q[i - 1]);
      if (d > mj) mj = d;
      if (q[i] === q[i - 1]) { cur++; if (cur > lg) lg = cur; } else cur = 1;
    }
    maxJump[t] = mj;
    longest[t] = lg;
  }
  return { kind: 'ramp', qs, uniq, maxJump, longest };
}

function analyzeWave(tags, profile, scene, w) {
  const amp = {}, rms = {}, peaks = {}, rows = {};
  for (const t of tags) {
    const f = readRaw(t, profile + '__' + scene);
    const r = rowLuma(f, 24, w);
    rows[t] = r;
    const mx = Math.max.apply(null, r), mn = Math.min.apply(null, r);
    const mean = r.reduce((a, b) => a + b, 0) / r.length;
    amp[t] = mx - mn;
    rms[t] = Math.sqrt(r.reduce((a, b) => a + (b - mean) * (b - mean), 0) / r.length);
    const pk = [];
    for (let x = 1; x < w - 1; x++) if (r[x] > r[x - 1] && r[x] >= r[x + 1]) pk.push(x);
    peaks[t] = pk;
  }
  return { kind: 'wave', amp, rms, peaks, rows };
}

function analyzeEdge(tags, profile, scene, w) {
  const lo = {}, hi = {}, over = {}, rows = {};
  for (const t of tags) {
    const f = readRaw(t, profile + '__' + scene);
    const r = rowLuma(f, 24, w);
    rows[t] = r;
    const lowPlateau = r.slice(4, 20);      // 远离边缘
    const highPlateau = r.slice(28, 44);
    const std = (a) => {
      const m = a.reduce((x, y) => x + y, 0) / a.length;
      return Math.sqrt(a.reduce((x, y) => x + (y - m) * (y - m), 0) / a.length);
    };
    lo[t] = std(lowPlateau);
    hi[t] = std(highPlateau);
    // 过冲：暗侧不能低于平台最小值太多，亮侧不能高于平台最大值太多
    const loMin = Math.min.apply(null, lowPlateau), hiMax = Math.max.apply(null, highPlateau);
    over[t] = Math.max(Math.max(0, loMin - Math.min.apply(null, r)),
      Math.max(0, Math.max.apply(null, r) - hiMax));
  }
  return { kind: 'edge', lo, hi, over, rows };
}

const ANALYZERS = { steps: analyzeSteps, ramp: analyzeRamp, wave: analyzeWave, edge: analyzeEdge };

// ---------------- SVG 折线 ----------------

function lineSVG(series, opt) {
  const w = opt.w || 760, h = opt.h || 240;
  const L = 58, R = 18, T = 16, B = 38;
  const pw = w - L - R, ph = h - T - B;
  const n = series[0].data.length;
  const yMin = opt.yMin, yMax = opt.yMax;
  const X = (i) => L + (n <= 1 ? 0 : (i / (n - 1)) * pw);
  const Y = (v) => T + (1 - (v - yMin) / (yMax - yMin)) * ph;

  let s = '<svg viewBox="0 0 ' + w + ' ' + h + '" width="100%" preserveAspectRatio="xMidYMid meet" role="img">';
  s += '<rect x="0" y="0" width="' + w + '" height="' + h + '" fill="#0d1117"/>';

  // 零线（差值图专用）：比网格亮一档，用来看「偏向哪边」
  if (opt.zeroLine && yMin < 0 && yMax > 0) {
    const yz = Y(0);
    s += '<line x1="' + L + '" y1="' + yz.toFixed(1) + '" x2="' + (L + pw) + '" y2="' + yz.toFixed(1) + '" stroke="#484f58" stroke-width="1" stroke-dasharray="3 3"/>';
  }

  // 网格 + y 轴刻度
  const yTicks = opt.yTicks || 5;
  for (let i = 0; i <= yTicks; i++) {
    const v = yMin + (yMax - yMin) * (i / yTicks);
    const y = Y(v);
    s += '<line x1="' + L + '" y1="' + y.toFixed(1) + '" x2="' + (L + pw) + '" y2="' + y.toFixed(1) + '" stroke="#21262d" stroke-width="1"/>';
    s += '<text x="' + (L - 8) + '" y="' + (y + 4).toFixed(1) + '" fill="#8b949e" font-size="11" text-anchor="end" font-family="ui-monospace,Consolas,monospace">' + (opt.yFmt ? opt.yFmt(v) : v.toFixed(2)) + '</text>';
  }
  // x 轴刻度
  const step = opt.xStep || 8;
  for (let i = 0; i < n; i += step) {
    const x = X(i);
    s += '<line x1="' + x.toFixed(1) + '" y1="' + (T + ph) + '" x2="' + x.toFixed(1) + '" y2="' + (T + ph + 5) + '" stroke="#30363d" stroke-width="1"/>';
    s += '<text x="' + x.toFixed(1) + '" y="' + (T + ph + 20) + '" fill="#8b949e" font-size="11" text-anchor="middle" font-family="ui-monospace,Consolas,monospace">' + (opt.xFmt ? opt.xFmt(i) : i) + '</text>';
  }
  s += '<line x1="' + L + '" y1="' + (T + ph) + '" x2="' + (L + pw) + '" y2="' + (T + ph) + '" stroke="#30363d" stroke-width="1"/>';

  for (const se of series) {
    const pts = se.data.map((v, i) => X(i).toFixed(1) + ',' + Y(v).toFixed(1)).join(' ');
    s += '<polyline points="' + pts + '" fill="none" stroke="' + se.color + '" stroke-width="' + (se.width || 1.8) + '" stroke-linejoin="round"' + (se.dash ? ' stroke-dasharray="' + se.dash + '"' : '') + '/>';
  }

  if (opt.xLabel) s += '<text x="' + (L + pw / 2) + '" y="' + (h - 6) + '" fill="#8b949e" font-size="11" text-anchor="middle">' + opt.xLabel + '</text>';
  if (opt.yLabel) s += '<text x="14" y="' + (T + ph / 2) + '" fill="#8b949e" font-size="11" text-anchor="middle" transform="rotate(-90 14 ' + (T + ph / 2) + ')">' + opt.yLabel + '</text>';
  s += '</svg>';
  return s;
}

function legend(tags) {
  return '<div class="legend">' + tags.map((t, i) =>
    '<span><i style="background:' + COLORS[i % COLORS.length] + '"></i>' + esc(t) + '</span>').join('') + '</div>';
}

// ---------------- 判据 ----------------

/**
 * 判据分两类：
 *   gate    必须通过，不通过就是缺陷，参与组级红/绿
 *   finding 观察项，只陈述「测到了什么」，不做good/bad判断
 * 分开的原因：M2 的验收结论是「8bit 输出上测不到变化」，这是一个**正确但否定**
 * 的结果，不该被渲染成一个红色的叉——那会让人以为 M2 改坏了。
 */
function verdicts(group, m, tags, ctx) {
  // 归因区间的两端，而不是 tags 的两端 —— M1/M2 组两者相同，
  // 但 1.3.21 组必须是 1.3.19→1.3.22，不能把 M1/M2 的账算进去。
  const first = ctx.dFrom, last = ctx.dTo;
  const out = [];

  if (m.kind === 'steps') {
    out.push({
      level: 'gate',
      name: '灰阶单调（不出现亮度反转）',
      ok: tags.every((t) => m.mono[t]),
      detail: tags.map((t) => t + (m.mono[t] ? ' 单调' : ' 有反转')).join(' · '),
    });
    out.push({
      level: 'gate',
      name: '最亮 8 级相邻差 ≥ 5 个码值',
      ok: tags.every((t) => m.minD[t] >= 5),
      detail: tags.map((t) => t + ' 最小 ' + m.minD[t]).join(' · '),
    });
    out.push({
      level: 'gate',
      name: '白点 ≥ 0.985（高光不被压平）',
      ok: tags.every((t) => m.white[t] >= 0.985),
      detail: tags.map((t) => t + ' ' + m.white[t].toFixed(5)).join(' · '),
    });
    out.push({
      level: 'finding',
      name: 'M1 对高光层次的净影响',
      ok: m.minD[last] >= m.minD[first] && m.white[last] >= m.white[first] - 1e-4,
      detail: '最小相邻差 ' + m.minD[first] + ' → ' + m.minD[last] + ' 码值；白点 ' + m.white[first].toFixed(5) + ' → ' + m.white[last].toFixed(5) + '（' + ((m.white[last] / m.white[first] - 1) * 100).toFixed(3) + '%）',
    });
  }

  if (m.kind === 'ramp') {
    out.push({
      level: 'gate',
      name: '暗部不同码值 ≥ 45/48（没有塌成台阶）',
      ok: tags.every((t) => m.uniq[t] >= 45),
      detail: tags.map((t) => t + ' ' + m.uniq[t] + '/48').join(' · '),
    });
    out.push({
      level: 'gate',
      name: '最大相邻跳变 ≤ 6 码值（无色带边缘）',
      ok: tags.every((t) => m.maxJump[t] <= 6),
      detail: tags.map((t) => t + ' ' + m.maxJump[t]).join(' · '),
    });
    out.push({
      level: 'finding',
      name: 'M2 在 8bit 输出上测到的变化量',
      ok: ctx.dMax < 1 / 255,
      detail: '归因区间 ' + ctx.dFrom + '→' + ctx.dTo + ' 最大差 ' + ctx.dMax.toFixed(6) +
        '，相当于 ' + (ctx.dMax * 255).toFixed(3) + ' 个 8bit 码值。' +
        (ctx.dMax < 1 / 255 ? '低于 1 个码值 —— 8bit 显示端不可能看出来，收益只在 16bit 域存在。' : ''),
    });
  }

  if (m.kind === 'wave') {
    const samePeaks = JSON.stringify(m.peaks[first]) === JSON.stringify(m.peaks[last]);
    const sameCount = m.peaks[first].length === m.peaks[last].length;
    out.push({
      level: 'gate',
      name: '极值位置未偏移（无相位错位 / 重影）',
      ok: samePeaks,
      detail: samePeaks ? '峰位逐点一致：' + m.peaks[last].slice(0, 8).join(',') + '…' : '峰位不同：' + m.peaks[first].slice(0, 6).join(',') + ' vs ' + m.peaks[last].slice(0, 6).join(','),
    });
    out.push({
      level: 'gate',
      name: '极值个数不变（没有新增反相小峰 = 无振铃）',
      ok: sameCount,
      detail: '峰数 ' + m.peaks[first].length + ' → ' + m.peaks[last].length,
    });
    const r0 = m.rms[first], r1 = m.rms[last];
    out.push({
      level: 'gate',
      name: '振幅没有反向退化（越叠越糊是不能接受的回归）',
      ok: m.amp[last] >= m.amp[first] - 1e-4,
      detail: '振幅 ' + m.amp[first].toFixed(5) + ' → ' + m.amp[last].toFixed(5) + '（' + ((m.amp[last] / m.amp[first] - 1) * 100).toFixed(1) + '%）；RMS ' + r0.toFixed(5) + ' → ' + r1.toFixed(5),
    });
    if (ctx.dMax === 0) {
      out.push({
        level: 'finding',
        name: '与 ' + ctx.dFrom + ' 逐像素比对',
        ok: true,
        detail: '归因区间 ' + ctx.dFrom + '→' + ctx.dTo + ' 最大差 0.000000 —— 这条路径确实没有被改动碰到。',
      });
    } else {
      out.push({
        level: 'finding',
        name: '归因区间净差异',
        ok: true,
        detail: ctx.dFrom + '→' + ctx.dTo + ' 最大差 ' + ctx.dMax.toFixed(6) + '（' + (ctx.dMax * 255).toFixed(2) + ' 个 8bit 码值）',
      });
    }
  }

  if (m.kind === 'edge') {
    out.push({
      level: 'gate',
      name: '两侧平台平整（标准差 < 1e-3）',
      ok: tags.every((t) => m.lo[t] < 1e-3 && m.hi[t] < 1e-3),
      detail: tags.map((t) => t + ' 暗侧 ' + m.lo[t].toExponential(1) + ' / 亮侧 ' + m.hi[t].toExponential(1)).join(' · '),
    });
    out.push({
      level: 'gate',
      name: '无过冲 / 下冲（< 0.005）',
      ok: tags.every((t) => m.over[t] < 0.005),
      detail: tags.map((t) => t + ' ' + m.over[t].toFixed(5)).join(' · '),
    });
  }

  return out;
}

// ---------------- 报告 ----------------

function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

/**
 * 差值子图：所有版本减去基准版本。
 *
 * 为什么必须有：主图里三条线常常完全重合（尤其 M2 和 2 层对照组），后画的线
 * 会把前面的完全盖住，等于没画。差值图把 y 轴压到 ±最大差，重合的差异立刻
 * 变成可见的形状 —— 也能反过来证明「确实重合」。
 */
function deltaChart(baseTag, tags, dataOf, opt) {
  const base = dataOf[baseTag];
  if (!base) return '';
  const others = tags.filter((t) => t !== baseTag);
  const series = [];
  let mx = 0;
  for (const t of others) {
    const data = dataOf[t].map((v, i) => v - base[i]);
    for (const v of data) mx = Math.max(mx, Math.abs(v));
    series.push({
      label: t + ' − ' + baseTag,
      color: COLORS[tags.indexOf(t) % COLORS.length],
      data,
      width: 1.8,
    });
  }
  if (mx < 1e-9) {
    return '<p class="note">差值恒为 0 —— 与 ' + esc(baseTag) + ' 在 8bit 码值层面逐点完全一致。</p>';
  }
  const pad = mx * 1.3;
  return '<figure class="chart delta"><figcaption>相对 ' + esc(baseTag) + ' 的差值（y 轴 ±' + pad.toFixed(5) + '）</figcaption>' +
    lineSVG(series, {
      yMin: -pad, yMax: pad, yFmt: (v) => v.toFixed(4), zeroLine: true,
      xFmt: opt.xFmt, xStep: opt.xStep, yLabel: 'Δ', xLabel: opt.xLabel,
      w: opt.w, h: 200,
    }) + '</figure>';
}

function chartFor(group, m, tags, baseTag) {
  if (group.chart === 'steps') {
    const series = tags.map((t, i) => ({
      label: t, color: COLORS[i % COLORS.length], data: m.levels[t], width: i === tags.length - 1 ? 2.2 : 1.4,
    }));
    const zoom = tags.map((t, i) => ({
      label: t, color: COLORS[i % COLORS.length], data: m.levels[t].slice(10), width: i === tags.length - 1 ? 2.2 : 1.4,
    }));
    const zoomData = {};
    for (const t of tags) zoomData[t] = m.levels[t].slice(10);
    return '<div class="charts">' +
      '<figure class="chart"><figcaption>完整 16 级（0 → 1.0）</figcaption>' +
      lineSVG(series, { yMin: 0, yMax: 1.02, yFmt: (v) => v.toFixed(2), xFmt: (i) => 'L' + i, xStep: 2, yLabel: '输出', xLabel: '灰阶级' }) +
      '</figure>' +
      '<figure class="chart"><figcaption>放大最亮 6 级（L10–L15）</figcaption>' +
      lineSVG(zoom, { yMin: 0.66, yMax: 1.005, yFmt: (v) => v.toFixed(3), xFmt: (i) => 'L' + (i + 10), xStep: 1, xLabel: '灰阶级', yLabel: '输出' }) +
      '</figure>' +
      '</div>' +
      '<div class="charts one">' + deltaChart(baseTag, tags,
        Object.fromEntries(tags.map((t) => [t, m.levels[t]])),
        { xFmt: (i) => 'L' + i, xStep: 1, xLabel: '灰阶级' }) + '</div>';
  }
  if (group.chart === 'ramp') {
    const series = tags.map((t, i) => ({
      label: t, color: COLORS[i % COLORS.length], data: m.qs[t], width: i === tags.length - 1 ? 2.2 : 1.4,
    }));
    const head = {};
    for (const t of tags) head[t] = m.qs[t].slice(0, 16);
    const headSeries = tags.map((t, i) => ({
      label: t, color: COLORS[i % COLORS.length], data: head[t], width: i === tags.length - 1 ? 2.2 : 1.4,
    }));
    return '<div class="charts">' +
      '<figure class="chart"><figcaption>暗部渐变的 8bit 输出（0..48 输入）</figcaption>' +
      lineSVG(series, { yMin: 0, yMax: 58, yFmt: (v) => v.toFixed(0), xFmt: (i) => i, xStep: 4, yLabel: '8bit 码值', xLabel: '列' }) +
      '</figure>' +
      '<figure class="chart"><figcaption>前 16 列放大（台阶最容易藏在这里）</figcaption>' +
      lineSVG(headSeries, { yMin: 0, yMax: 22, yFmt: (v) => v.toFixed(0), xFmt: (i) => i, xStep: 1, yLabel: '8bit 码值', xLabel: '列' }) +
      '</figure>' +
      '</div>' +
      '<div class="charts one">' + deltaChart(baseTag, tags,
        Object.fromEntries(tags.map((t) => [t, m.qs[t]])),
        { xFmt: (i) => i, xStep: 4, xLabel: '列' }) + '</div>';
  }
  if (group.chart === 'wave') {
    const series = tags.map((t, i) => ({
      label: t, color: COLORS[i % COLORS.length], data: m.rows[t], width: i === tags.length - 1 ? 2.2 : 1.4,
    }));
    const all = m.rows[tags[0]];
    const mn = Math.min.apply(null, all), mx = Math.max.apply(null, all);
    const pad = (mx - mn) * 0.25 + 0.002;
    return '<figure class="chart"><figcaption>一行像素的波形（y=24）</figcaption>' +
      lineSVG(series, { yMin: mn - pad, yMax: mx + pad, yFmt: (v) => v.toFixed(3), xFmt: (i) => i, xStep: 4, yLabel: '输出', xLabel: '列' }) +
      '</figure>' +
      deltaChart(baseTag, tags, Object.fromEntries(tags.map((t) => [t, m.rows[t]])),
        { xFmt: (i) => i, xStep: 4, xLabel: '列' });
  }
  // edge
  const series = tags.map((t, i) => ({
    label: t, color: COLORS[i % COLORS.length], data: m.rows[t].slice(14, 34), width: i === tags.length - 1 ? 2.2 : 1.4,
  }));
  return '<figure class="chart"><figcaption>阶跃边剖面（x=14..33）</figcaption>' +
    lineSVG(series, { yMin: 0, yMax: 1, yFmt: (v) => v.toFixed(2), xFmt: (i) => i + 14, xStep: 2, yLabel: '输出', xLabel: '列' }) +
    '</figure>' +
    deltaChart(baseTag, tags, Object.fromEntries(tags.map((t) => [t, m.rows[t].slice(14, 34)])),
      { xFmt: (i) => i + 14, xStep: 2, xLabel: '列' });
}

function buildGroup(group, tags) {
  const analyzer = ANALYZERS[group.chart];
  const name = group.profile + '__' + group.scene;
  // L3：尺寸按组声明（默认 48×48）。往 GROUPS 加非 48 场景时必须写 w/h，
  // 否则 rowLuma 会静默读错行 —— 字节长度校验让这种错当场暴露而不是出假报告。
  const w = group.w || W;
  const h = group.h || H;
  for (const t of tags) {
    const b = fs.readFileSync(path.join(OUT_ROOT, t, name + '.raw16'));
    if (b.length !== w * h * 6) {
      throw new Error(name + ' @ ' + t + ' 尺寸不符：文件 ' + b.length / 6 + ' 像素，'
        + '本组按 ' + w + '×' + h + ' 读。往 GROUPS 加场景时记得写 w/h（tools/verify-baseline.js）');
    }
  }
  const m = analyzer(tags, group.profile, group.scene, w);

  // 归因区间：每组只比「本次改动涉及的版本」，不拿全部 tags 硬比，
  // 否则 M1/M2 的差异会被算进 1.3.21 的账上，看起来像改动溢出了作用域。
  const dFrom = (group.diff && group.diff[0]) || tags[0];
  const dTo = (group.diff && group.diff[1]) || tags[tags.length - 1];
  const dMax = maxAbsDiff(readRaw(dFrom, name), readRaw(dTo, name));

  const vd = verdicts(group, m, tags, { dMax, dFrom, dTo });
  const gates = vd.filter((v) => v.level !== 'finding');
  const allOk = gates.every((v) => v.ok);
  if (!allOk) {
    for (const v of gates.filter((x) => !x.ok)) {
      FAILED_GATES.push(group.id + ' / ' + (v.name || v.title || v.id || 'gate'));
    }
  }

  const imgs = {};
  for (const t of tags) imgs[t] = scaleImage(readRaw(t, name), group.scale, w, h);

  // 差异图分三档，避免把浮点噪声渲染成满屏红蓝：
  //   = 0        逐像素一致
  //   < 半个码值  数值给出，不画图（画出来会让 0.00004 看起来像大问题）
  //   >= 半个码值 画增益图
  let diffBlock;
  if (dMax === 0) {
    diffBlock = '<div class="nodiff">逐像素完全一致（最大差 0.000000）—— ' + esc(dFrom) + ' → ' + esc(dTo) + ' 这条路径确实没有被改动碰到。</div>';
  } else if (dMax < 1 / 510) {
    diffBlock = '<div class="nodiff tiny">差异低于半个 8bit 码值（最大 ' + dMax.toFixed(6) + ' ≈ ' +
      (dMax * 255).toFixed(3) + ' 个码值），画成增益图只会是满屏噪声，故不渲染。这个量级在 8bit 显示端不可分辨。</div>';
  } else {
    const gain = 0.85 / dMax;
    const dImg = diffImage(readRaw(dFrom, name), readRaw(dTo, name), group.scale, gain, w, h);
    diffBlock = '<figure class="diff"><img src="data:image/png;base64,' + dImg.toString('base64') + '" alt="差异图">' +
      '<figcaption>差异图：' + esc(dFrom) + ' → ' + esc(dTo) + '，增益 ×' + Math.round(gain) +
      '（最大差 ' + dMax.toFixed(5) + ' ≈ ' + (dMax * 255).toFixed(1) + ' 个 8bit 码值）。红=末版更高，蓝=末版更低，灰=无差异</figcaption></figure>';
  }

  const cards = tags.map((t, i) =>
    '<figure class="shot"><img src="data:image/png;base64,' + imgs[t].toString('base64') + '" alt="' + esc(t) + '">' +
    '<figcaption><i style="background:' + COLORS[i % COLORS.length] + '"></i>' + esc(t) + '</figcaption></figure>').join('');

  const table = '<table class="metrics"><thead><tr><th>指标</th>' + tags.map((t) => '<th>' + esc(t) + '</th>').join('') + '</tr></thead><tbody>' +
    metricRows(m, tags) + '</tbody></table>';

  return '<section id="' + group.id + '" class="' + (allOk ? 'ok' : 'bad') + '">' +
    '<header><h2>' + esc(group.title) + '<span class="badge">' + (allOk ? '通过' : '有问题') + '</span></h2>' +
    '<p class="sub">' + esc(group.sub) + '</p></header>' +
    '<p class="why">' + esc(group.why) + '</p>' +
    '<p class="focus">看什么：' + esc(group.focus) + '</p>' +
    '<div class="shots">' + cards + '</div>' +
    (group.imageNote ? '<p class="imgnote">' + esc(group.imageNote) + '</p>' : '') +
    '<div class="diffwrap">' + diffBlock + '</div>' +
    '<div class="charts-wrap">' + chartFor(group, m, tags, dFrom) + '</div>' +
    '<div class="legendrow">' + legend(tags) + '</div>' +
    '<h3>数值</h3>' + table +
    '<h3>判据</h3><ul class="verdicts">' +
    vd.map((v) => {
      const cls = v.level === 'finding' ? 'finding' : (v.ok ? 'pass' : 'fail');
      const mark = v.level === 'finding' ? '◆' : (v.ok ? '✓' : '✗');
      const kind = v.level === 'finding' ? '<em>观察</em>' : '';
      return '<li class="' + cls + '"><b>' + mark + '</b> <span class="vname">' + kind + esc(v.name) + '</span><span class="vdetail">' + esc(v.detail) + '</span></li>';
    }).join('') +
    '</ul></section>';
}

function metricRows(m, tags) {
  const row = (label, fn) => '<tr><td>' + esc(label) + '</td>' + tags.map((t) => '<td>' + esc(fn(t)) + '</td>').join('') + '</tr>';
  if (m.kind === 'steps') {
    let s = '';
    s += row('16 级 8bit 输出', (t) => m.qs[t].join(' '));
    s += row('最亮 8 级最小相邻差', (t) => m.minD[t] + ' 码值');
    s += row('白点（L15 输出）', (t) => m.white[t].toFixed(5));
    s += row('单调', (t) => (m.mono[t] ? '是' : '否'));
    return s;
  }
  if (m.kind === 'ramp') {
    let s = '';
    s += row('不同 8bit 码值', (t) => m.uniq[t] + ' / 48');
    s += row('最大相邻跳变', (t) => m.maxJump[t] + ' 码值');
    s += row('最长同值 run', (t) => m.longest[t] + ' 列');
    return s;
  }
  if (m.kind === 'wave') {
    let s = '';
    s += row('振幅（max−min）', (t) => m.amp[t].toFixed(5));
    s += row('RMS', (t) => m.rms[t].toFixed(5));
    s += row('峰位', (t) => m.peaks[t].slice(0, 10).join(',') + '…');
    return s;
  }
  let s = '';
  s += row('暗侧平台标准差', (t) => m.lo[t].toExponential(2));
  s += row('亮侧平台标准差', (t) => m.hi[t].toExponential(2));
  s += row('过冲量', (t) => m.over[t].toFixed(5));
  return s;
}

/** 所有版本都具备的「档位__场景」组合。旧目录场景/档位比新版本少，只比交集。 */
function commonNames(mans) {
  const sets = mans.map((m) => new Set(m.scenes.flatMap((s) => m.profiles.map((p) => p + '__' + s))));
  return [...sets[0]].filter((n) => sets.every((s) => s.has(n)));
}

function buildMatrix(tags) {
  const mans = tags.map(readManifest);
  const names = commonNames(mans);
  // 相邻版本对：作用域是「这一步改了什么」，不是「起点到终点一共差多少」。
  // 拿最早的版本当唯一基准会把历次改动全算到最后一步头上。
  const pairs = [];
  for (let i = 1; i < tags.length; i++) pairs.push([tags[i - 1], tags[i]]);
  let head = '<tr><th>场景 × 档位</th>' + pairs.map((p) => '<th>' + esc(p[0]) + ' → ' + esc(p[1]) + '</th>').join('') + '</tr>';
  let body = '';
  for (const n of names) {
    body += '<tr><td class="mono">' + esc(n) + '</td>';
    for (const p of pairs) {
      const d = maxAbsDiff(readRaw(p[0], n), readRaw(p[1], n));
      const cls = d === 0 ? 'zero' : d < 1e-4 ? 'tiny' : '';
      body += '<td class="mono ' + cls + '">' + d.toFixed(6) + '</td>';
    }
    body += '</tr>';
  }
  return '<table class="matrix"><thead>' + head + '</thead><tbody>' + body + '</tbody></table>';
}

function buildReport(tags) {
  FAILED_GATES = [];
  const mans = tags.map(readManifest);
  // 只保留归因区间两端都还在的组；被精简掉的历史对照组列出来，而不是静默消失。
  const usable = GROUPS.filter((g) => (g.diff || []).every((t) => tags.includes(t)));
  const skipped = GROUPS.filter((g) => !usable.includes(g));
  const groups = usable.map((g) => buildGroup(g, tags)).join('\n');
  const full = skipped.length === 0;
  const title = full ? 'M1 / M2 / 1.3.21 目视验收' : '相邻版本画质验收';
  const skippedNote = full ? '' :
    '<section class="bad"><header><h2>已跳过的历史对照组</h2><span class="badge">' + skipped.length + ' 组</span></header>' +
    '<p class="why">以下组依赖的基线目录已被精简，本次不参与渲染（定义仍保留在 <span class="mono">tools/verify-baseline.js</span> 的 GROUPS 里，恢复目录即可重新出现）：</p>' +
    '<ul class="fp">' + skipped.map((g) => '<li><b>' + esc(g.title) + '</b> 需要 ' + g.diff.map(esc).join(' 与 ') + '</li>').join('') + '</ul>' +
    '</section>';

  const fp = tags.map((t, i) => '<li><b>' + esc(t) + '</b> <span class="mono">' + esc(mans[i].shaderHash) + '</span> · ' + mans[i].createdAt + '</li>').join('');

  return '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>' + esc(title) + '</title>' +
    '<style>' + CSS + '</style></head><body>' +
    '<div class="wrap">' +
    '<h1>' + esc(title) + '</h1>' +
    '<p class="lead">同一组固定场景，三个版本的渲染结果并排。所有图都是最近邻放大 —— 看到的方块就是真实像素，没有任何插值。</p>' +
    '<p class="lead dim">图像一律 48×48 原尺寸放大 8 倍；差异图的增益倍数标在图下。基线由 baseline 工具回放对应版本的 shaders.js / tone-math.js 抓取，着色器指纹见文末。</p>' +
    '<nav class="toc">' + usable.map((g) => '<a href="#' + g.id + '">' + esc(g.title) + '</a>').join('') + '<a href="#matrix">完整差异矩阵</a></nav>' +
    skippedNote +
    groups +
    '<section id="matrix"><header><h2>完整差异矩阵<span class="badge neutral">全量</span></h2>' +
    '<p class="sub">' + new Set(commonNames(mans).map((n) => n.split('__')[0])).size + ' 档位 × ' +
    new Set(commonNames(mans).map((n) => n.split('__')[1])).size + ' 场景（各版本共有部分），逐像素最大绝对差（线性值，0~1 域）</p></header>' +
    '<p class="why">按相邻版本分列（' + tags.slice(1).map((t, i) => '<b>' + esc(tags[i]) + ' → ' + esc(t) + '</b>').join('、') + '），' +
    '每列只应出现「这一步改的东西」。任何超出改动范围的差异都是溢出信号：' +
    '比如只改 3/4 层探针时 sdr-2l 应全 0，只把限幅公式提取成函数时对应档位应全 0。</p>' +
    buildMatrix(tags) +
    '<p class="note">注：<span class="mono">0.000000</span> 表示逐像素完全相同（定点 1/4096 精度下无差）。</p>' +
    '</section>' +
    '<footer><h2>基线指纹</h2><ul class="fp">' + fp + '</ul>' +
    '<p class="note">生成时间 ' + new Date().toISOString().replace('T', ' ').slice(0, 19) + ' UTC</p></footer>' +
    '</div></body></html>';
}

const CSS = `
:root{color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;background:#0d1117;color:#c9d1d9;font:14px/1.65 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
.wrap{max-width:1240px;margin:0 auto;padding:32px 24px 80px}
h1{font-size:26px;margin:0 0 8px;letter-spacing:-.01em}
h2{font-size:18px;margin:0;display:flex;align-items:center;gap:10px}
h3{font-size:13px;text-transform:uppercase;letter-spacing:.06em;color:#8b949e;margin:26px 0 8px;font-weight:600}
.lead{color:#c9d1d9;margin:0 0 6px;max-width:900px}
.lead.dim{color:#8b949e;font-size:13px}
nav.toc{display:flex;flex-wrap:wrap;gap:8px;margin:20px 0 8px}
nav.toc a{color:#58a6ff;text-decoration:none;font-size:12.5px;border:1px solid #30363d;border-radius:999px;padding:4px 11px;background:#161b22}
nav.toc a:hover{border-color:#58a6ff}
section{border:1px solid #30363d;border-radius:12px;padding:22px 22px 26px;margin:22px 0;background:#0f1319}
section.ok{border-left:3px solid #238636}
section.bad{border-left:3px solid #d29922}
section header{margin-bottom:12px}
.sub{color:#8b949e;font-size:12.5px;margin:4px 0 0;font-family:ui-monospace,Consolas,monospace}
.badge{font-size:11px;font-weight:600;padding:2px 9px;border-radius:999px;letter-spacing:.02em}
section.ok .badge{background:rgba(35,134,54,.18);color:#3fb950;border:1px solid rgba(63,185,80,.35)}
section.bad .badge{background:rgba(210,153,34,.16);color:#d29922;border:1px solid rgba(210,153,34,.35)}
.badge.neutral{background:rgba(88,166,255,.14);color:#58a6ff;border:1px solid rgba(88,166,255,.3)}
.why{margin:10px 0 6px;color:#adbac7}
.focus{margin:0 0 18px;color:#8b949e;font-size:13px;padding-left:11px;border-left:2px solid #30363d}
.shots{display:grid;grid-template-columns:repeat(3,1fr);gap:14px}
.shot{margin:0;background:#000;border:1px solid #21262d;border-radius:8px;overflow:hidden}
.shot img{display:block;width:100%;height:auto;image-rendering:pixelated}
.shot figcaption{font:12px ui-monospace,Consolas,monospace;color:#8b949e;padding:7px 10px;background:#161b22;display:flex;align-items:center;gap:7px}
.shot figcaption i{width:9px;height:9px;border-radius:2px;display:inline-block}
.diffwrap{margin-top:16px}
figure.diff{margin:0;max-width:420px;background:#000;border:1px solid #21262d;border-radius:8px;overflow:hidden}
figure.diff img{display:block;width:100%;height:auto;image-rendering:pixelated}
figure.diff figcaption{font:11.5px ui-monospace,Consolas,monospace;color:#8b949e;padding:7px 10px;background:#161b22;line-height:1.5}
.nodiff{margin-top:16px;padding:12px 14px;border:1px dashed #238636;border-radius:8px;color:#3fb950;font-size:13px;background:rgba(35,134,54,.07)}
.nodiff.tiny{border-color:#484f58;color:#8b949e;background:rgba(139,148,158,.06)}
.imgnote{margin:10px 0 0;font-size:12.5px;color:#8b949e;padding-left:11px;border-left:2px solid #30363d}
.charts-wrap{margin-top:18px}
.charts{display:grid;grid-template-columns:1fr 1fr;gap:16px}
.charts.one{grid-template-columns:1fr;margin-top:14px}
figure.chart{margin:0}
figure.chart figcaption{font-size:12px;color:#8b949e;margin-bottom:4px;font-family:ui-monospace,Consolas,monospace}
figure.chart.delta{margin-top:14px}
.legendrow{margin-top:12px}
.legend{display:flex;gap:16px;flex-wrap:wrap;font:12px ui-monospace,Consolas,monospace;color:#8b949e}
.legend span{display:flex;align-items:center;gap:6px}
.legend i{width:16px;height:3px;border-radius:2px;display:inline-block}
table{width:100%;border-collapse:collapse;font-size:12.5px;margin-top:4px}
th,td{text-align:left;padding:7px 10px;border-bottom:1px solid #21262d;vertical-align:top}
th{color:#8b949e;font-weight:600;font-size:11.5px;text-transform:uppercase;letter-spacing:.04em}
td.mono,th.mono{font-family:ui-monospace,Consolas,monospace;font-size:11.5px;white-space:nowrap}
table.matrix td{font-size:11.5px}
table.metrics td{font-family:ui-monospace,Consolas,monospace;font-size:11.5px}
td.zero{color:#3fb950}
td.tiny{color:#8b949e}
ul.verdicts{list-style:none;margin:0;padding:0;display:grid;gap:7px}
ul.verdicts li{display:grid;grid-template-columns:22px 1fr;gap:2px 8px;padding:9px 12px;border-radius:7px;background:#161b22;font-size:13px;border:1px solid #21262d}
ul.verdicts li b{grid-column:1;grid-row:1;font-size:14px}
ul.verdicts li .vname{grid-column:2;grid-row:1}
ul.verdicts li .vname em{font-style:normal;font-size:10.5px;color:#58a6ff;border:1px solid rgba(88,166,255,.35);background:rgba(88,166,255,.1);border-radius:4px;padding:1px 5px;margin-right:7px;vertical-align:1px}
ul.verdicts li .vdetail{grid-column:2;grid-row:2;color:#8b949e;font:11.5px ui-monospace,Consolas,monospace}
ul.verdicts li.pass b{color:#3fb950}
ul.verdicts li.fail b{color:#f85149}
ul.verdicts li.fail{border-color:rgba(248,81,73,.4);background:rgba(248,81,73,.06)}
ul.verdicts li.finding{border-color:#30363d;background:#12171e}
ul.verdicts li.finding b{color:#58a6ff}
.note{color:#8b949e;font-size:12px;margin-top:12px}
footer{border-top:1px solid #21262d;margin-top:34px;padding-top:22px}
ul.fp{list-style:none;margin:8px 0;padding:0;font-size:12px;color:#8b949e;display:grid;gap:4px}
ul.fp b{color:#c9d1d9;font-family:ui-monospace,Consolas,monospace}
.mono{font-family:ui-monospace,Consolas,monospace}
@media(max-width:820px){.shots{grid-template-columns:1fr}.charts{grid-template-columns:1fr}}
`;

// ---------------- main ----------------

/** 磁盘上实际存在的基线目录，按版本升序。目录被精简过时，默认只比现存的部分。 */
function existingTags() {
  return fs.readdirSync(OUT_ROOT)
    .filter((d) => fs.existsSync(path.join(OUT_ROOT, d, 'manifest.json')))
    .sort();
}

/**
 * 从候选标签里挑出磁盘上真实可用的，并把被跳过的单独返回。
 *
 * 抽成纯函数是为了能测：verify 现在是 `npm run check` 的一环，这段逻辑一旦
 * 退回「缺目录就抛错」或「缺目录静默当可用」，前者让 check 直接崩，后者会让
 * 矩阵里出现空列却仍然是绿的 —— 两种都不该靠人肉跑一次才发现。
 *
 * @param {string[]} wanted 候选标签，顺序即矩阵列顺序
 * @param {(tag:string)=>boolean} [existsFn] 存在性判定，默认查 <OUT_ROOT>/<tag>/manifest.json
 */
function pickUsableTags(wanted, existsFn) {
  const has = existsFn || ((t) => fs.existsSync(path.join(OUT_ROOT, t, 'manifest.json')));
  const tags = [];
  const skipped = [];
  for (const t of wanted) (has(t) ? tags : skipped).push(t);
  return { tags, skipped };
}

function parseArgs(argv) {
  // 默认不写死版本：写死会让「删掉某个基线目录」直接变成一条启动即崩的错误。
  // 只有显式 --tags 才校验存在性，缺目录按跳过处理（见 main）。
  const a = { tags: null, out: '' };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--tags' && argv[i + 1]) a.tags = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (argv[i] === '--out' && argv[i + 1]) a.out = argv[++i];
  }
  return a;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const wanted = args.tags || existingTags();
  const { tags, skipped } = pickUsableTags(wanted);
  for (const t of skipped) {
    // 不抛错：精简过的基线目录不该让整个报告失效，但要明确告诉人少算了哪几版。
    console.warn('跳过不存在的基线: ' + t + '（目录已精简；需要时用 git 历史恢复该目录）');
  }
  if (tags.length < 2) {
    throw new Error('可用基线不足两个（现存: ' + (tags.join(', ') || '无') + '）；先跑 node tools/baseline.js --tag <版本>');
  }
  const html = buildReport(tags);
  const out = args.out || path.join(OUT_ROOT, 'report-' + tags[tags.length - 1] + '.html');
  fs.writeFileSync(out, html, 'utf8');
  const failedGates = getFailedGates();
  console.log('报告: ' + path.relative(process.cwd(), out) + '（' + (html.length / 1024).toFixed(0) + ' KB）');
  if (failedGates.length) {
    console.error('gate 未通过 ' + failedGates.length + ' 项：' + failedGates.join('；'));
    process.exitCode = 1;
  }
}

// 预期内的失败（基线不足、参数缺失）只印一行原因，不甩栈；栈留给真正的意外。
// require 时不执行：测试要能拿到 pickUsableTags / parseArgs 而不会顺手生成报告。
if (require.main === module) {
  try {
    main();
  } catch (e) {
    console.error('错误: ' + e.message);
    process.exit(1);
  }
}

module.exports = { pickUsableTags, parseArgs, existingTags, buildReport, getFailedGates, GROUPS, OUT_ROOT };

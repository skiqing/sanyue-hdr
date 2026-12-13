#!/usr/bin/env node
/**
 * 每帧 CPU 开销测量：把 uniform 组装放进真实 Chrome 里跑。
 *
 * 为什么不用 Node + vm：
 *   vm 沙箱里的 Math / isFinite 是宿主注入对象，每次调用都要跨 context，
 *   实测 Math.min 单次 0.35µs —— 比真实 V8 慢三个数量级，会把「18 次夹紧」
 *   这种真正只要几十纳秒的代码测成 12µs。这个工具因此只在 Chrome 里测。
 *
 * 测什么：
 *   - computeUniformData：每帧一次，画质管线的固定 CPU 成本
 *   - clampAt 全表：上面那份的主要构成（夹紧 17 个字段）
 *   - resolveToneTargets：目标白/中调反解（参数不变时命中缓存）
 *   - 数组写满全部 uniform 字段（UNIFORM_FIELDS.length）：纯存储基线，
 *     用来分辨「逻辑」与「赋值」
 *
 * 不测 GPU：WebGPU 的 timestamp-query 在多数桌面驱动上不可用，
 * 墙钟渲染计时受频率/温度影响，波动 >10%，不足以支撑 A/B 结论。
 * GPU 侧靠「每像素纹理采样次数」这个静态指标衡量（见 tools/perf.js --samples）。
 *
 * 用法：
 *   node tools/perf.js
 *   node tools/perf.js --samples     # 只打印采样预算表（不启动 Chrome）
 */
'use strict';

const { loadShaderConstants } = require('./lib/shader-constants');
const fs = require('fs');
const path = require('path');
const { ROOT, runInChrome } = require('./lib/gpu-harness');

const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

// ── 采样预算表（静态，不依赖浏览器）────────────────────────────────────────
// 这些数字来自 shaders.js 的实际采样点，改动着色器时必须同步更新；
// check-wgsl.js 之外没有别的地方能自动发现偏差，所以列在这里当文档用。
const SAMPLE_BUDGET = [
  ['中心采样 sampleVideoBase', 1, 'ratio<1.5 时 1 次；2×2 是 4；3×3 是 9'],
  ['deband 四环 r3/r8/r12/r28', 32, 'd3>0.9 早退时只付 r3 的 8 次'],
  ['CAS 8 邻域', 8, 'strength<0.01 时早退'],
  ['主 base 双边环', 0, 'r=12 且 deband 未早退时复用 r12 环；否则 9'],
  ['detail 探针（3/4 层）', 16, '两个 8-tap 环 + 中心 1；1.3.26 时中心各采一次，是 17'],
  ['LUT', 3, 'bt2446aByBase 1 + toneAt 斜率 2'],
  // 1.3.36：B1 前置去噪（deband 之前的 8 环彩色双边）。默认关 ——
  // 干净源零变化是底线，开启才付这 8 次。
  ['B1 前置去噪 8 环', 8, 'denoise.enabled 才付；开启时合计 60 → 68'],
];

function printSamples() {
  console.log('每像素纹理采样预算（SDR 源 + deband + CAS + 4 层 + r=12 + 1:1 + 前置去噪开）\n');
  let total = 0;
  for (const [name, n, note] of SAMPLE_BUDGET) {
    total += n;
    console.log(`   ${String(n).padStart(2)}  ${name.padEnd(26)} ${note}`);
  }
  console.log(`\n  合计 ${total} 次/像素（1.3.26 是 ${total + 1}；前置去噪默认关时是 ${total - 8}）`);
  console.log(`  detail=0 时探针整段跳过 → ${total - 16} 次`);
  console.log(`  deband 早退 + detail=0 → ${total - 16 - 24} 次`);
  console.log('\n  O5 只在缩放倍率 <1.5（1:1 或放大）时生效；画布收敛后倍率通常 ≥1.5，');
  console.log('  那时探针中心仍要单独采一次，采样数不变。');
  console.log('\n  渐近复杂度：Θ(W·H) 时间、Θ(1) 工作集。');
  console.log('  这些都是常数因子，不要当复杂度改进讲。');
}

// ── 浏览器内基准 ──────────────────────────────────────────────────────────
function buildPageHtml() {
  const files = [
    'src/shared/tone-math.js',
    'src/shared/settings-schema.js',
    'src/content/utils.js',
  ].map((f) => `<script>\n${read(f)}\n</script>`).join('\n');
  // M-4：字段表与下标从 tools/lib/shader-constants.js 取（VM 执行真值），
  // 不再切片源码 —— 旧写法依赖「这两个 const 恰好相邻、且那一行以换行结尾」。
  // 这里直接把 U 当数据注入，比在页面里再算一遍更不容易漂。
  const C = loadShaderConstants();
  const uniforms = 'const UNIFORM_FIELDS = ' + JSON.stringify(C.UNIFORM_FIELDS) + ';\n'
    + 'const U = ' + JSON.stringify(C.U) + ';\n';
  return `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body>
<script>${uniforms}</script>
${files}
</body></html>`;
}

const EXPRESSION = `(() => {
  const settings = {
    mappingMode: 'bt2446a',
    powerCurve: { exposure: 0, saturation: 1, peakBrightness: 10, brightnessThreshold: 0.75,
      maxBoost: 1.4, shadowThreshold: 0.15, shadowCrush: 0 },
    bt2446a: { exposure: 0, saturation: 1, targetWhite: 0.86, targetMid: 0.42 },
    deband: { enabled: true, threshold: 0.012 },
    sharpen: { enabled: true, strength: 0.5 },
    dualLayer: { enabled: true, layers: 4, detail: 1.0 },
    highlightCeiling: 1.2, outputGain: 1.0, hdrPeakNits: 1000, sdrSliderPercent: 35,
  };
  const extra = { outputIsHDR: false, outputLinear: false, hdrMode: 0, inputBT2020: false,
    sourceTexelWidth: 1/1920, sourceTexelHeight: 1/1080, lutReady: true };
  const uv = { scaleX: 1, scaleY: 1, offsetX: 0, offsetY: 0 };
  const out = new Float32Array(UNIFORM_FIELDS.length);

  // 1.3.26 及之前没有 CLAMP_KEYS / clampAt —— 探测式取用，同一个工具能跑两版做 A/B
  const KEYS = (typeof CLAMP_KEYS !== 'undefined') ? CLAMP_KEYS : [
    'exposure', 'saturation', 'peakBrightness', 'brightnessThreshold',
    'maxBoost', 'shadowThreshold', 'shadowCrush', 'debandThreshold',
    'sharpenStrength', 'sdrSliderPercent', 'hdrPeakNits', 'outputGain',
    'highlightCeiling', 'dualSplit', 'dualSoft', 'dualRadius', 'dualDetail',
  ];
  const hasClampAt = typeof clampAt === 'function';

  const cases = [
    ['computeUniformData 全量', 200000, (i) =>
      computeUniformData(settings, 2560, 1440, 1/2560, 1/1440, i % 1000, uv, out, extra)],
    hasClampAt
      ? ['clampAt 全表 17 项', 200000, () => {
          for (let k = 0; k < KEYS.length; k++) clampAt(k, 0.5, 0.5);
        }]
      : ['clampAt 全表 17 项', 200000, () => {}],
    ['clampUnit 按名 17 项', 200000, () => {
      for (let k = 0; k < KEYS.length; k++) clampUnit(KEYS[k], 0.5, 0.5);
    }],
    ['resolveToneTargets（命中）', 200000, () =>
      resolveToneTargets(settings.bt2446a, false)],
    // L-字段数：按 UNIFORM_FIELDS.length 写。原先硬编码 48，P3 删 4 个字段后
    // 只有 44，超出部分的写入被 Float32Array 静默丢弃，「基线」名不副实，
    // 「逻辑占比」也略有偏差。
    [UNIFORM_FIELDS.length + ' 字段纯写入（基线）', 200000, () => {
      for (let k = 0; k < UNIFORM_FIELDS.length; k++) out[k] = k * 0.5;
    }],
  ];

  const rows = [];
  for (const [name, n, fn] of cases) {
    for (let i = 0; i < Math.min(n, 30000); i++) fn(i);
    // 取三轮最小值：GC 与调度抖动只会让某轮变慢，最小值更接近稳态
    let best = Infinity;
    for (let round = 0; round < 3; round++) {
      const t0 = performance.now();
      for (let i = 0; i < n; i++) fn(i);
      const dt = performance.now() - t0;
      if (dt < best) best = dt;
    }
    rows.push([name, best / n * 1000]);
  }
  return rows;
})()`;

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--samples')) {
    printSamples();
    return;
  }

  console.log('启动 Chrome 测量每帧 CPU 开销（约 10 秒）…\n');
  const rows = await runInChrome(buildPageHtml(), EXPRESSION, { warmupMs: 1200 });
  if (!Array.isArray(rows)) throw new Error('测量未返回结果');

  const width = rows.reduce((m, [n]) => Math.max(m, n.length), 0);
  for (const [name, us] of rows) {
    console.log(`${name.padEnd(width)}  ${us.toFixed(3)} µs/帧   60fps 每秒 ${(us * 60 / 1000).toFixed(3)} ms`);
  }
  const full = rows.find((r) => r[0].startsWith('computeUniformData'));
  const baseline = rows.find((r) => r[0].includes('纯写入'));
  if (full && baseline) {
    console.log(`\nuniform 组装里「逻辑」占比：${((1 - baseline[1] / full[1]) * 100).toFixed(0)}%`);
  }
  console.log('\n提示：GPU 侧用 `node tools/perf.js --samples` 看每像素采样预算。');
}

main().catch((e) => {
  console.error('测量失败:', e && e.message ? e.message : e);
  process.exitCode = 1;
});

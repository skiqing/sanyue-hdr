'use strict';
// 32×32 周期蓝噪声 tile 生成器（void-and-cluster 简化版，周期边界）。
//
// 为什么用常量数组而不是纹理：蓝噪声 tile 是静态数据，绑进 bind group
// 意味着动 shared-resources 的两个 layout + renderers 的 7 处 bind group
// 创建点（probe/copy/main 全要改）。常量数组零布局手术，离散查表 +
// 采样网格连续滑动（fract 权重）同样有时变平滑性。
//
// 周期边界（torus）保证 tile 无缝平铺 —— 32px 周期的离散查表在画布上
// 重复 120 次（4K），无缝是硬要求。
//
// 算法（Georgiev & Fajardo void-and-cluster 的单交换简化）：
//   1. 白噪声初始化
//   2. 3×3 低通 → cluster = 局部极小（能量聚集），void = 局部极大（能量空洞）
//   3. 交换最暗 cluster 与最亮 void 的 dither 值 —— 能量下降
//   4. 重复至收敛
//
// 用法：node tools/lib/blue-noise.js [--size 32] [--iters 15] [--swaps 8]
//   输出 WGSL array 字面量文本（每行 8 值），直接粘进 shaders.js。

function mulberry32(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function generateBlueNoiseTile(size, iterations, swapsPerIter, seed) {
  const rand = mulberry32(seed);
  const N = size * size;
  const d = new Float32Array(N);
  for (let i = 0; i < N; i++) d[i] = rand();

  const idx = (x, y) => (((y % size) + size) % size) * size + (((x % size) + size) % size);

  for (let iter = 0; iter < iterations; iter++) {
    // 3×3 周期低通
    const c = new Float32Array(N);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        let sum = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            sum += d[idx(x + dx, y + dy)];
          }
        }
        c[idx(x, y)] = sum / 9;
      }
    }
    for (let swap = 0; swap < swapsPerIter; swap++) {
      let cluster = -1, voidP = -1;
      let clusterVal = Infinity, voidVal = -Infinity;
      for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
          const i = idx(x, y);
          const cv = c[i];
          let isCluster = true, isVoid = true;
          for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
              if (dx === 0 && dy === 0) continue;
              const n = c[idx(x + dx, y + dy)];
              if (n <= cv) isCluster = false;
              if (n >= cv) isVoid = false;
            }
          }
          if (isCluster && cv < clusterVal) { clusterVal = cv; cluster = i; }
          if (isVoid && cv > voidVal) { voidVal = cv; voidP = i; }
        }
      }
      if (cluster < 0 || voidP < 0 || cluster === voidP) break;
      const t = d[cluster]; d[cluster] = d[voidP]; d[voidP] = t;
    }
  }
  return d;
}

// 能量谱检查（低频能量占比应远低于白噪声 ~0.5）—— 冒烟不精确，
// 目的是防「生成器改坏了没人发现」。
function lowFreqRatio(tile, size) {
  let total = 0, low = 0;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const v = tile[y * size + x];
      total += v * v;
      // 水平相邻差分 ≈ 高频；相邻相似 = 低频
      const right = tile[y * size + ((x + 1) % size)];
      const down = tile[((y + 1) % size) * size + x];
      const diff = (v - right) * (v - right) + (v - down) * (v - down);
      if (diff < 0.02) low += v * v;
    }
  }
  return low / Math.max(total, 1e-9);
}

function wgslLiteral(tile, size, perLine) {
  const lines = [];
  for (let i = 0; i < tile.length; i += perLine) {
    lines.push('  ' + Array.from(tile.slice(i, i + perLine),
      (v) => v.toFixed(6)).join(', '));
  }
  return `const BLUE_NOISE_TILE: array<f32, ${tile.length}> = array<f32, ${tile.length}>(\n${lines.join(',\n')});\n`;
}

module.exports = { generateBlueNoiseTile, lowFreqRatio, wgslLiteral };

if (require.main === module) {
  const args = process.argv.slice(2);
  const opt = (name, dflt) => {
    const i = args.indexOf('--' + name);
    return i >= 0 ? parseFloat(args[i + 1]) : dflt;
  };
  const size = opt('size', 32);
  const iters = opt('iters', 15);
  const swaps = opt('swaps', 8);
  const seed = opt('seed', 42);
  const tile = generateBlueNoiseTile(size, iters, swaps, seed);
  const ratio = lowFreqRatio(tile, size);
  console.error(`lowFreqRatio=${ratio.toFixed(4)}（蓝噪声应 <0.2，白噪声 ~0.5）`);
  if (ratio > 0.25) {
    console.error('警告：低频能量偏高，tile 可能不可用');
    process.exitCode = 1;
  }
  process.stdout.write(wgslLiteral(tile, size, 8));
}

# 2.2.25 交接摘要（P4-A S3'：deconv v2 内核）

## 背景
- P4-A「head 卷积内核算力优化」立项后先做 S0 归因（AB 交错比值微基准），用户决定只批 S3'（deconv），cb 内核先不动。
- S0 结论：cb 浅层旋钮收益 ≤1.3% 或更慢；deconv 为最大可回收项，1×1 展开 + 全局 f32 vec4 权重 + WG 16×8 使 deconv 0.148 → 0.025ms/相位 @1440×1088（−83%），输出逐字节一致。

## 改动
- `src/content/rife-rt.js`
  - 新增 `wgslDeconvV2(CI, CO=5, IW, IH, OW, OH)`：1 像素/线程，4 个 tap 编译期展开（`kb=ky*4+kx`）；权重为预宽 f32 `array<vec4<f32>>`（`[ci][kb][2]`：vec4#0=co0..3，vec4#1=co4,0,0,0），全局广播读，无 shared/barrier；WG 16×8；累加序与旧内核一致。
  - 新增 `wgslPackDeconvW(CI, CO=5)`：一次性把 `block0.lastconv.weight`（f16 `[CI][5][16]`）打包为 `[ci][kb][2] vec4<f32>`（值 = `f32(f16(w))`，+49,152 B 常驻），走现有统一权重转换 encoder，提交后释放 f16 中间权重。
  - `createRT`：`deconvV2 = useF16 && direct` 才启用；非 f16 / buffer 输出回退旧 `wgslDeconv`；6 处 deconv 派发改走 `dvX = ceil(W8/16)`、`dvY = ceil(H8/8)`。
  - cb 内核、调优器、呈现/预热逻辑均未改动。
- `tools/test/rife-deconv.test.js`（新增 3 条）：两生成器行为 + 源码锚点。
- 版本 / 文档：`manifest.json`、`package.json` 2.2.24 → 2.2.25；`CHANGELOG.md` 新增 2.2.25 段；本文件。

## 验证（RX 6800 XT / RDNA2 / 12 线程）
- `verify-deconv-v2.js`：真实 `rt_v7s` 权重经 `WGSL_TO_F16`，64×64 / 1280×720 / 1440×1088 三形状新旧内核 flow+mask 全部 0 字节差异。
- `npm run lint` 0 错误；`npm test` 561/561。
- `check-rife-parity` 退出 0（PSNR=∞、static/refine/multi/determinism 逐位一致、显存 +0/+0）；`check-rife-tune` 退出 0（冷 7252ms / 热 686ms、max=0/255、差异字节 0/3,686,400、tuned 1.658ms vs 默认 4.442ms、探针 gpuMs 1.283ms）；`check-rife-contract` 全部 PASS；完整 `npm run check` 退出 0（`check-2.2.25.log`；texture 路径性能门禁首次 8.90ms 抖动超差，复跑 6.40ms/5.40ms 通过）。
- 阶段剖析同轮比值：旧 deconv/cb6 = 0.71/0.83 → 新 0.167/0.140（约 1/5）；连续吞吐中位 720p 1.592→1.400ms、1440×1088 2.392→2.083ms（同口径含时钟噪声）。
- 真机扩展 E2E 未复跑：原 CFT Chrome 目录已不存在，系统 Chrome 不支持 `--load-extension`；数值与生产路径由真 GPU 门禁覆盖。

## 发布
- zip：`D:/hdr-vision-1.6.0/02-releases/hdr-vision-2.2.25.zip`（30 文件，3,677,414 B），
  SHA256 `8020758FDA3B35B3DE920ACEE94CA415C9113E57A7BA38E304447AA17839A7DF`；
  `SHA256SUMS` 追加 2.2.25 行（25/25 `sha256sum -c` OK）。
- Git：main 提交 + tag `v2.2.25` 推送 origin；GitHub Release `v2.2.25` 附 zip。

## 未决 / 后续
- cb 深层重构（S1'）未启动，需用户另行决定；当前 head 卷积 profileT 口径 0.872 → 0.651ms（−25%），未达立项书 ≤0.55ms 目标。

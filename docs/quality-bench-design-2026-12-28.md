# 画质基准设计：30fps 抽取重建（v1）

日期：2026-12-28
范围：`tools/quality/` 离线画质基准 v1——把 60fps 真值抽成 30fps 输入，用生产 RIFE
（`rife-rt.js` + `rt_v7s.bin`，f16、sparse refine、t=0.5 单 mid）重建中间帧，与真值奇数帧
逐对比较。用于后续模型/损失/后处理改动的客观验收。
不测：调度（静态早退、切镜、seek）、外部纹理拷贝、画布合成、显示缩放——这些留给端到端验收。

## 1. 测试定义

- 真值序列 60fps CFR：`f[0], f[1], …`；输入 `A = f[2k]`、`B = f[2k+2]`（30fps）；RIFE 生成
  `M = mid(A, B; t=0.5)`，与 `G = f[2k+1]` 比较。
- 尺寸按生产规则对齐 16：1080p 输入纹理 1920×1088（底部 8 行补齐，取最后一行复制），指标只在
  有效区 1920×1080 计算；720p 为 1280×720。
- 局限：真值帧带相机快门运动模糊，测的是「对真实中间采样的预测能力」，不等同全部主观观感；
  因此同时保留时序指标与感知参考（LPIPS 离线，可选），后续用少量人工盲评校准。
- 语料**不入仓库**（版权/体积）：`bench/` 进 `.gitignore`，仓库只提交 manifest 生成脚本、
  基线 JSON 与设计/结果文档。

## 2. 语料设计（本地 `bench/quality/`）

| 类别（id） | 内容示例 | 主要考察 |
|---|---|---|
| 慢摇/手持（slow） | 风景慢移、轻微手持 | 低 flow 精度、颗粒保持 |
| 快摇/体育/赛车（fast） | 横摇、赛车/球类、遮挡 | 大位移、遮挡边界 |
| 人物特写（people） | 访谈、表情、发丝 | 局部运动、细节 |
| 动画/游戏（anim） | 锐利边缘、平涂色块 | 边缘振铃/涂抹 |
| 文字/UI/字幕（text） | 滚动字幕、屏幕录制 | 高频细节、文字清晰度 |
| 夜景/霓虹（night） | 低光噪声、霓虹 | 噪声放大与闪烁 |
| 水面/树叶（texture） | 高频随机运动 | 纹理保持、抖动 |
| 低码率流媒体（stream） | 上述片段 30fps 重编码 2–4 Mbps | 压缩伪影鲁棒性 |

- 源要求：1080p 60fps CFR、BT.709 SDR、高码率（≥15 Mbps）或无损中间片；不接受 VFR。
  720p 档用 1280×720 60fps 源（或同一 1080p 源另备 720p 版本）。
- 抽帧配方（全部片段统一，记录 ffmpeg 版本）：
  `scale=in_color_matrix=bt709:in_range=limited:out_color_matrix=bt709:out_range=full,format=rgb24`
  仅抽取需要的帧，不做整段转 PNG。
- 抽样：每片段取 5 段连续对，每段 4 个相邻对（共 20 对/片段），段起点在有效范围内等距分布；
  剔除首尾 0.5s；按低分辨率灰度 MAD 剔除切镜/闪白（阈值 22/255）与重复帧（MAD < 0.3）。
- 规模：
  - full：1080p 8 类 × 2 片段 × 20 对 = 320 对；720p 8 类 × 1 片段 × 12 对（3 段 × 4 对）= 96 对；
  - smoke：1080p/720p 各 8 类 × 1 片段 × 4 对 = 64 对；
  - 压缩输入变体（可选 `--compressed 2000,4000`）：把源按 30fps（偶数帧）重编码为 H.264 CBR
    2/4 Mbps 再解回 PNG 作为 A/B，GT 仍用原始 60fps 奇数帧；建议 4 类各 2 片段、每片段 8 对。
- 运动分层：每个对按 `mean(|A−G|+|B−G|)/2`（64×36 灰度）标 `low/med/high`
  （阈值 <1.5 / <6 / ≥6，写入 manifest，可调）；报告按运动档给分项，防止均值掩盖快运动回归。
- 留出集：20% 片段标 `holdout: true`，只在发布前跑，不用于日常调参。

## 3. 指标（逐对算，再聚合）

| 指标 | 定义 | 用途 |
|---|---|---|
| PSNR-Y ★ | 8bit RGB→BT.709 亮度 `Y' = 0.2126R+0.7152G+0.0722B`；`10·log10(255²/MSE_Y)`（MSE=0 记 99） | 主保真指标 |
| SSIM-Y ★ | 标准 11×11 高斯窗（σ=1.5，C1=6.5025、C2=58.5225），有效区内部统计 | 主结构指标 |
| HF-PSNR ★ | 高频 = `Y − Gaussian(Y, σ=1.5)`；对高频图算 PSNR（同 255 量程、0 记 99） | 防“高 PSNR 但更糊”（box AA 柔化/文字） |
| 时序误差 ★ | 相邻对：`mean(|(M_{k+1}−M_k) − (G_{k+1}−G_k)|)`（Y，仅同一连续段内） | 闪烁/呼吸 |
| p99 绝对误差 | 逐对 Y 误差直方图取 99 分位 | 尾部/局部灾难 |
| 最差对 PSNR | 全量对中最低 PSNR-Y | 极端回归 |
| LPIPS / DISTS | v2 可选（离线脚本；v1 不实现、不进门禁） | 感知参考 |
| GPU 耗时 | 每对 RIFE 生成墙钟（记录用） | 防「画质涨了但超预算」 |

基线参照每次一起算：`nearest`（直接 A）、`blend`（(A+B)/2）、`rife`。nearest/blend 只算
PSNR-Y 与 HF-PSNR，SSIM 只算 RIFE，控制耗时。

聚合：逐对 → 片段内对均值 → 类别均值 → 总体宏平均（类别等权）。时序误差同理。完整逐对数据
写入结果 JSON，便于定位。

## 4. 基线与门禁

- 基线文件：`tools/quality-baseline.json`（进仓库），内容：schema 版本、生成时间、权重
  sha256、ffmpeg/Chrome/GPU 信息、语料 manifest 摘要、overall / byCategory / byMotion /
  worstPairs 指标、阈值表。
- 门禁（`quality:check`，同机比较；阈值首轮基线后可按噪声校准）：
  - 总体 PSNR-Y 下降 > 0.10 dB FAIL；> 0.05 dB WARN
  - 总体 SSIM-Y 下降 > 0.002 FAIL
  - 总体 HF-PSNR 下降 > 0.15 dB FAIL；> 0.07 dB WARN
  - 时序误差上升 > 5% FAIL
  - 最差对 PSNR 下降 > 0.5 dB FAIL
  - 任一类 PSNR 均值下降 > 0.20 dB FAIL；> 0.10 dB WARN
- 缺语料/无 f16/无基线：明确打印 SKIP 并退出 0（不假绿：输出 `SKIP:` 前缀）；解析或运行异常
  退出非 0。
- 机器差异：结果 JSON 记录 `adapter.info`；同机门禁为主，跨机比较需先实测容差；基线要求同机
  连续两跑差 < 0.01 dB。

## 5. 实现结构

```
tools/quality/
  metrics.js     PSNR-Y / SSIM-Y / HF-PSNR / 时序误差 / 分位数（纯函数，Node 与页面共用）
  prepare.js     ffprobe 校验 → 低分辨率 MAD 选段 → ffmpeg 抽必要帧 → manifest（+可选压缩变体）
  bench.js       本地 HTTP 服务 + 无头 Chrome（gpu-harness）→ 页面内跑 rt_v7s → 聚合 JSON
  check.js       结果 JSON vs 基线，阈值判定（退出码）
  report.js      生成 Markdown 报表（分项表 + 最差对列表）
bench/quality/   语料与结果（.gitignore）
tools/quality-baseline.json
```

- 页面内流程（`bench.js` 注入）：本地 HTTP 托管 PNG 与页；`fetch PNG → createImageBitmap →
  getImageData → writeTexture`；按 16 对齐补底行；`createRT({textureInput:true,
  textureOutput:true, sparseRefine:true})`；逐对 `runPair(A,B,0.5,outTex)` →
  `copyTextureToBuffer`（f16：`bytesPerRow = texW*8`，16 对齐后天然满足 256）→ half 解码 →
  裁剪有效区 → 算指标。相邻对共享输入帧纹理（LRU）。`gpu-harness.runInChrome` 增加
  `pageUrl` 选项支持 HTTP 页面。
- 命令：
  - `npm run quality:prepare -- --id <id> --category <cat> --src <file> [--smoke] [--compressed 2000,4000]`
  - `npm run quality:smoke`（smoke 套件；`--variant clean|cbr2000|cbr4000`）
  - `npm run quality`（full 套件）
  - `npm run quality:check`（默认比对最近一次结果；`--result <file> --baseline <file>`）
  - `npm run quality:report -- --result <file>`
- 成果产物：`bench/quality/results/<timestamp>.json`（结果）、`*.md`（报表）；
  `--record-baseline` 才写 `tools/quality-baseline.json`（人工触发、单独提交）。

## 6. 风险与规避

| 风险 | 规避 |
|---|---|
| 真值快门模糊导致与主观不总一致 | 同时看 PSNR/SSIM、HF-PSNR、时序与离线 LPIPS；必要时人工盲评校准 |
| 解码/色彩口径漂移 | 固定 ffmpeg 配方与版本记录；同帧重建自检 PSNR=99 |
| GPU/f16 跨机差异 | 记录 adapter；同机门禁；基线双跑验噪声底 |
| 语料过拟合 | holdout 片段；类别宏平均；按运动分层 |
| 版权/体积 | 语料不入库；只提交 manifest/基线；源片用自有/CC0 |
| 只测模型漏产品路径 | 文档与结果 JSON 显式标注 scope=model；端到端另立方案 |
| 指标刷分（更糊反而 PSNR 高） | HF-PSNR 与尾部指标同看，不设单一指标 |

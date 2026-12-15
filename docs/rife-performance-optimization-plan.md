# RIFE 帧插值模型全维度性能优化方案

> 日期：2026-12-14 · 适用对象：RIFE v7-small（IFNet 主干 + FiLM 时间条件 + quarter-res refine 头）
> 部署形态三选一：A. PyTorch 训练/导出环境 · B. ONNX Runtime / TensorRT 服务端 · C. WebGPU 浏览器（本项目实际形态）

## 0. 基线口径（一切优化的对照锚点）

| 指标 | 数值 | 口径 |
|---|---|---|
| 模型规模 | 权重约 2.9MB（f16） | framegen v7-small |
| 真机帧时（6800 XT / 真 720p / unfused） | 中位 ≈ 21.5ms | submit→onSubmittedWorkDone 墙钟 |
| 瓶颈定性 | **dispatch 提交开销主导**（AMD），非 ALU | 融合实验反证：融合更慢且损坏内容 |
| 已有优化 | 真 720p 降采样 / 半速隔帧 / sparse refine / 方案 E submit 合并 / f16 storage / 绑定组缓存 | 见 handover-rife-tuning.md |
| 精度门禁 | check-rife-contract.js：纯色对 ±4、大色差凸包 ±6、渐变 meanAbsErr ≤ 12 | 数值契约 |

**总原则**：结构可行 ≠ 实现正确（融合 kernel 真机损坏 mid 的教训）。任何结构性改动必须走真机 A/B 逃逸阀（`data-rife-no-fuse` 同款机制）。

---

## 1. 推理阶段优化

### 1.1 量化（按位宽递进）

| 方案 | 预期提升 | 精度阈值 | 适用 |
|---|---|---|---|
| FP16（权重+激活） | tensor-core GPU 上 +30~60% | flow MAE < 0.05px，PSNR 降幅 < 0.1dB | A/B/C（C 已用 shader-f16） |
| INT8 权重量化（per-channel PTQ） | +30~80%（INT8 张量核心） | PSNR 降幅 ≤ 0.2dB，无重影 | 仅 B |
| INT4 weight-only（分组量化） | 显存带宽受限 GPU +10~25% | flow MaxErr < 0.1px，MOS 无感知差异 | 仅 B，慎用 |

落地步骤：
1. 校准集：目标内容域 500~1000 帧对（运动量分层采样），跑 PTQ 校准；
2. 量化后必须过 §5 数值契约 + 时序一致性，flow 场在高速运动段单独抽查；
3. WebGPU 侧（C）：**无 INT8/INT4 通路**（WGSL 无 int8 dot），量化到此为止 —— f16 storage + convert-once（f16×f32 无运算符重载，main 管线一次性转换已定型，勿在融合 kernel 里重复转换）。

### 1.2 算子融合

| 环境 | 手段 | 预期 | 结论 |
|---|---|---|---|
| PyTorch | `torch.compile`（默认模式融合 Conv+BN+Relu；`reduce-overhead` 启用 CUDA Graph） | 5~15%（消除 launch 开销） | RIFE 属小模型 dispatch 敏感，CUDA Graph 收益明确 |
| ONNX | `onnxruntime` 图优化 ORT_ENABLE_ALL + 常量折叠（FiLM 参数 t=0.5 时是常量） | 5~10% | 先导出再优化，勿手改图 |
| TensorRT | builder 期自动融合 + timing cache | 相对 eager FP32 整体 1.5~3× | 引擎只建一次 |
| **WebGPU（C）** | **已穷尽**：rc0+rc1 融合真机证伪（损坏 + 37.8ms vs 21.5ms）；cb6+cb7 张量超共享上限；mega-kernel 中间张量 0.9~1.7MB 不可行；仅保留方案 E（trunk+head 单 submit） | — | **勿重试融合**，任何新融合必须真机 A/B |

### 1.3 推理引擎加速（B 为主）

- ONNX Runtime：CUDA EP + TRT EP；**IO Binding 预分配** IO 张量，禁用每帧 alloc；
- TensorRT：`optimization_profiles` 固定 min/max 形状（w,h 范围），tactic 选择用 timing cache 固化；
- 批处理：RIFE 是**成对**推理（A,B→mid），批处理只适用于**多流并发**服务器 —— B=2~4 对/批摊薄 launch（+10~20%），代价显存 ×2/批；单流实时场景批处理不适用，改用流级流水线（见 1.4）。

### 1.4 流/队列策略

- CUDA 双流：帧 n+1 的 H2D 与帧 n 的 compute 重叠（H2D 占比高时 +10~25%）；
- WebGPU 侧等价物已具备：external texture 零拷贝（AVC 路径）+ 单 submit/帧；时间测量口径必须是 submit→`onSubmittedWorkDone` 墙钟（framegen 返回值不可信，P1-5 教训）。

---

## 2. 代码层面优化

### 2.1 CUDA 内核（PyTorch 侧）

- channels_last 内存格式（Ampere+ conv +10~20%）；
- 消除 GPU↔CPU 同步点：flow/mid 全程留显端，仅诊断读回；
- `reduce-overhead` 模式消除 Python launch 开销（对 dispatch 敏感的小模型收益最大）；
- 权重常驻显存，FiLM 参数按 t 增量写小缓冲。

### 2.2 内存复用与显存控制

- **固定缓冲池**：3~4 帧环形复用，禁每帧分配（WebGPU 侧 `ensureMidTex` + 退役队列已是此模式；教训：销毁 mid 必须等 `onSubmittedWorkDone` 静默，否则 use-after-destroy）；
- 显存预算公式（720p）：权重 2.9MB + quarter-res 特征 ≈ 8 blocks × 256ch × 320×180 × 2B ≈ 24MB + refine 头缓冲（rStat/rInd/rLists ≈ 1MB）+ 双份 prev/curr 纹理 → **约 30MB 量级**，换分辨率按像素数线性缩放；
- 测量法：服务端 `nvidia-smi` 采样；浏览器侧 Chrome `about:gpu` / 渲染进程 GPU 内存。

### 2.3 消除冗余计算

| 措施 | 预期 | 状态 |
|---|---|---|
| 静态场景早退：flow 统计证明画面静止 → 跳过 refine 链（rprep+6 dispatch） | 实测 -17%（6.60→5.50ms @720p，AMD RDNA2） | **已实现（2.2）**：`wgslFlowStat` 双指标探针 + 一帧延迟决策；跳过范围限定 sparse refine 链（synthesis 主干保留，因 refinement 才是可证安全跳过的部分） |
| 半速隔帧（奇数帧沿用上一 mid） | 摊销 2× | 已实现，勿清空 mid（闪耀教训） |
| uniform 去重写（`_uniformDataEquals`） | CPU 侧微优 | 已实现 |
| rifeMaxFps 特征复用 | 低价值 | 不做（成对输入天然复用难做） |

### 2.4 数据预处理流水线

- 零拷贝优先：external texture 直绑（AVC）；copy 路径用 sourceRect 底部拉伸补齐，**禁用纹理间 copy**（Chrome/Dawn 校验不一致，CopyDst 教训）；
- 诊断读回默认关闭（`rifeDump` 手动开关），避免每帧 mapAsync 阻塞；
- 色彩转换全程 GPU 内 RGBA f16，杜绝 CPU 往返。

---

## 3. 部署与运行环境优化

### 3.1 CUDA/cuDNN 匹配（仅 B）

- TensorRT 与 CUDA 小版本必须精确匹配（引擎构建期报错即不匹配），CI 锁定组合（如 TRT 8.6 + CUDA 12.1 + cuDNN 8.9）；
- cuDNN：构建期 benchmark 固化 conv 算法（3×3 优先 WINOGRAD），workspace 预分配；
- 引擎序列化落盘，启动零构建开销。

### 3.2 多卡并行（仅 B）

- **按流分配**：一 GPU 一视频流，线性扩展，无跨卡通信 —— RIFE 单流模型的标准答案；
- 拆分流水线（IFNet 在卡 0、synthesis 在卡 1）仅当单模型 compute > 跨卡传输成本时才划算，RIFE 不满足，**不推荐**；
- NCCL 批聚合仅用于离线批处理，不用于实时。

### 3.3 CPU fallback

- 实时优先序：RIFE(f16) → blend（零模型）→ off，已由运行时探针自适应（中位数 4 帧窗口，预算×0.8，先半速再降级）；
- 纯 CPU 路径：ORT CPU + AVX512-VNNI INT8，720p 约 50~100ms/帧 —— 仅适用于非实时预转码，**不做实时 CPU 插帧**；
- WebGPU 不可用 / 无 shader-f16：直接 blend（Chrome 121+ 特性探测已实现）。

---

## 4. 模型结构优化（不显著掉精度的裁剪）

| 措施 | 预期提升 | 精度阈值 | 适用 |
|---|---|---|---|
| cb6/cb7 通道 128→96 微调 | -15~25% | PSNR ≤ 0.2dB，MOS 无重影 | A/B（训练后剪枝微调） |
| 蒸馏（大 RIFE → 小 student） | ~2× | flow MAE < 0.03px | A/B |
| 注意力简化（仅 RIFE-HD 类大变体） | -20% | ≤ 0.1dB | v7-small 无注意力，**N/A** |
| 双层通道：低运动走 C=64 粗干 | 低运动场景 -30~40% | 运动段自动升回全通道，无感切换 | A/B/C（WebGPU 需双管线编译） |
| 分辨率自适应（真 720p factor = min(1280/w, 720/h)） | 1080p → 3.16× 像素下降 | 已实现并真机验证 | — |

落地步骤（以通道裁剪为例）：① 训练集上剪枝 + 3 epoch 微调 → ② 过数值契约 → ③ 真机 A/B（新旧权重双跑同场景）→ ④ 替换 vendored 权重并更新 THIRD_PARTY_NOTICES。

---

## 5. 验证测试方法（统一门禁）

1. **数值契约**（check-rife-contract.js 口径）：纯色小色差对 ±4；大色差凸包 ±6；渐变对 meanAbsErr ≤ 12；
2. **时序一致性**：
   - 对称一致性：mid(A,B) 与 mid(B,A) 逐像素差 < 阈值；
   - 闪烁测试：静态场景相邻 mid 帧 PSNR ≥ 40dB（防半速/早退引入跳变）；
   - 运动段抽查：无鬼影、无边缘拖影（MOS 5 分制 ≥ 4）；
3. **性能**：submit→done 墙钟中位数（4 帧滑窗），持续 30min 稳定无降级抖动；dispatch 计数（AMD 瓶颈指标）；
4. **基线回归**：默认档 frameInterpolation='off'，48 基线 `--check` 零差异不可破；
5. **A/B 逃逸阀**：所有结构性改动（融合/剪枝/新权重）真机双跑对照，结构可行 ≠ 实现正确。

## 6. 本项目（WebGPU 形态）剩余优化清单（按 ROI）

**dispatch 占比实测（tools/profile-rife.js，AMD RDNA2，resolution-scaling 口径）**：
640x352 → 3.10ms，1280x720 → 6.00ms，1920x1088 → 9.20ms（墙钟中位数）。
耗时增长远小于像素增长（720p/640p 耗时比 1.94 vs 像素比 4.1×；1088p/720p 为 1.53 vs 2.3×），
线性分解 T = D + A·P 得 dispatch/队列开销 D ≈ 2.2~3.5ms，**占 720p 帧时约 40~55%**
（绝对 ms 受机器/驱动影响不可跨机迁移，斜率结论可迁移；真机 6800 XT unfused 21.5ms 佐证同一定性）。

1. ~~静态场景早退~~ **已实现（2.2），实测收益 -17%**：探针 `wgslFlowStat` 统计 quarter-res flow
   中超 0.5px 的样本占比（相同帧噪声底 max≈0.55px/count 22/14400=0.15%；
   2px 运动 max≈1.30px/count 215/14400=1.49% → 1% 占比可分离），
   判静态后跳过 refine 链（rprep + rtiles + 4×indirect），mid 与全链最大差 4/255、均值 0.28。
   收益低于「砍 synthesis 主干」的预期（-40%），因为 sparse refine 在低运动内容下
   dispatch 数本就很低；若要进一步压，只剩降分辨率/降通道；
2. 双层通道（§4）—— 需双管线编译，工作量大，ROI 低于 1；
3. 融合/INT8/多卡 —— 环境不支持或已穷尽，**不做**；
4. 其余 launch 压缩空间已尽（方案 E / sparse / 半速均已落地）。

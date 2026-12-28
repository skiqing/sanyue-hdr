<h1 align="left">卅月 HDR <a href="#赞助"><img align="right" src="docs/sponsor.svg" alt="Sponsor · 赞赏" height="30"></a></h1>

> Unleash Double HDR in Your Browser. / Perfect HDR, Awakened in Your Browser.

一个基于 **WebGPU** 的 Chrome 扩展，实时提升网页视频与图片的 HDR 观感。所有处理均在本地 GPU 完成，不上传任何数据。

**永久免费使用**：全部功能开放，无付费墙、无订阅、无功能锁；赞赏完全自愿，不影响任何功能。版权归作者「卅月」所有；源代码以 MIT 许可发布（见 LICENSE），使用、修改、转载或分发时请保留署名「卅月」与版权/许可声明，详见「许可与版权」。

[项目主页](https://skiqing.github.io/sanyue-hdr/) · [问题反馈](https://github.com/skiqing/sanyue-hdr/issues)

---

## 功能

- **实时 HDR 增强**：用 WebGPU 在 GPU 上逐帧做色调映射，支持 BT.2446a、BT.2394、ACES 与自定义幂函数曲线
- **高精度缩放**（`scaleAlgorithm`）：缩放倍率 ≥2.5 时可选 lanczos-3（Mitchell-Netravali）或 bicubic（Catmull-Rom），默认 box 保持零差异
- **色域映射**（`gamutMapping`）：广色域源输出前收敛到目标色域，clip 等比缩放保色相、compress 软压缩更平滑；默认关闭
- **帧插值**（`frameInterpolation`）：帧混合（blend，仅低差异静态区做时域混合，运动/切镜/首帧逐像素取当前帧，避免 50/50 叠帧重影，且不触发 RIFE 生成）或 RIFE v7-small 神经插帧（rife，需 Chrome 121+ 的 `shader-f16`；核显/低功耗/超时自动降级）；RIFE 模式支持 2–4× 插帧倍率（`rifeMultiplier`）与输出帧率上限：默认跟随实测屏幕刷新率（`rifeFollowRefresh`，60Hz 屏仍为 60fps，120/144Hz 屏可到 120/144fps），关闭后用手动 `rifeMaxFps`（30–240，输出 = min(源帧率×倍率, 上限)）；按实测呈现节奏（rAF）自动跳过无法上屏的相位、把低于呈现帧率且不能整除的输出抬到能整除呈现帧率的最小整数分频（有效倍率上限 6×：120Hz 上 24fps×2/×3/×4 → 60/120/120fps，25fps → 60/120/120fps；144Hz 上 24fps×4=96 → 144fps（6×）、25fps×4=100 → 144fps（5.76×）；抬不上去时退回不高于原目标且能整除呈现的分频），消除 3:2 等周期性顿挫；输出槽位采用弹性队列跨源帧保留未消费 mid、静态画面不丢生成（全图挂起仅 `dataset.rifeStaticSkip='full'` 显式开启且跳帧复用槽位），避免 720p×2 回退重复源帧；呈现抽槽在同频时按一拍一槽整数节拍推进（避免 rAF 时间戳抖动让整拍提前跳过），生成提交延后到 rAF 呈现提交之后执行（不阻塞呈现 blit）；`dataset.rifeTickSnap='0'` / `dataset.rifeGenDefer='0'` 可分别回退；`dataset.rifePresentClamp='0'` 可关闭；支持播放倍速（输出目标按壁钟源帧率 = 媒体帧率 × `playbackRate` 计算，覆盖上限时自动关闭插帧，切倍率自动重排槽位窗口；1.25× 等非整数倍率按源帧实际到达间隔时基规划槽位（网格点贴近源帧边界时统一按真实源帧槽上屏、不丢边界点，B 站 29.97/29.984fps 等非整数源帧率 → 60fps 长时间也不掉槽），连续性重建后的首对给 2 槽启动提前量）；页面隐藏/最小化/遮挡时挂起生成与统计、恢复后 300ms 宽限内以实时源帧兜底不计缺席；seek/换源/预热就绪（warm→active）手接同样给 300ms 宽限（空槽只画实时源帧、不计 miss 与呈现压力），换源判定用完整 `currentSrc` 并监听 `emptied/loadstart` 即时重置（不截断 96 字符）；rAF 停摆重建后 2s 冷却窗内再次停摆进入停摆挂起态（冻结生成/呈现/窗口判定，不再反复清空重建），呈现拍连续稳定 500ms 后重建一次；`seeking`→`seeked` 期间冻结抽槽与生成（停在起拖时已上屏的一帧并钉住、200ms 低频重绘、在途旧位置生成立即作废，1.5s 未见 `seeked` 兜底解除），`seeked` 当拍同步作废旧位置槽位/prev/在途生成并复位媒体时间采样；mediaTime 帧间隔采样按已知帧间隔参考剔除小于 0.45× 的噪声差值（连续 3 帧才认作真实提帧），预热期即保持呈现循环采样呈现帧率（下四分位基准并剔除被启动卡顿拉长的间隔，避免误判低刷）；运行时逃逸阀：`dataset.rifeTimePlan='0'`（时基规划退回固定倍率相位规划）、`dataset.rifeTimeLead='0'`（关启动提前量）、`dataset.rifeRateAware='0'`（关倍率口径）、`dataset.rifeVisSuspend='0'`（关隐藏/停摆挂起）、`dataset.rifeCutGuard='0'`（关切镜检测）、`dataset.rifeCutGpu='0'`（切镜回退同步 CPU 检测）；默认关闭；GPU 设备申请与主着色器管线编译推迟到页面首个 `video` 可播（`readyState≥2` 且已有画面尺寸）之后，避免在站点取流/解码期抢 GPU 进程 / CPU 把首帧 `canplay` 拖过站点加载超时（如 B 站“播放遇到问题”）
- **双层合成**：把画面拆成低频 base 与高频 detail，压高光时不压平局部对比
- **HDR 源智能处理**：PQ / HLG HDR 视频可接管增强，也可原样跳过交给系统播放
- **去色带 / 锐化**：多尺度自适应 deband 与 CAS 锐化，两个独立开关，可同时开启
- **前置去噪（B1，默认关）**：在 deband 之前插入 8 环彩色双边滤波，幅度门控只压「环样本极差」落在噪声区间的平坦区交流 —— 硬边与真实细节不进滤波器，从源头掐掉 deband 在噪声上的伪影。强度 0~1 可调
- **感知驱动自动调参（D1 v2）**：32×32 tile 噪声探针（3×3 luma MAD，median + p90 双统计量）驱动的 `denoise.strength` 迟滞决策 —— 只收紧方向、连续 2 次低于阈值释放回默认、换源清零连击；用户手动关闭去噪时强度免疫（总开关不在自动调参白名单里）
- **取帧自适应**：支持 external 零拷贝、2D 快照（`snapshot`）与 `copy` 三条路径，按片源补齐行与兼容性自动收敛；HUD 密集的片源建议保持 2D 快照 —— external 的硬件色度上采样会在高对比边缘产生逐帧亮点闪耀
- **图片增强**：对网页中大尺寸图片应用相同效果
- **诊断面板**：按「运行环境 / 渲染管线 / 帧率与性能 / 自动调参」分组，只保留核心排障字段——连接状态、GPU、生效环节、取帧路径、画布尺寸、补齐与绿边、HDR 路径、映射曲线、帧时序、跳帧原因、帧插值；界面与「复制诊断」同源同序，自动调参行显示「源噪声 x（p90 y）→ 去噪 z」人话读数

## 技术原理

```
视频帧 → WebGPU external texture / 2D snapshot
       → 前置去噪（可选：8 环彩色双边 + 幅度门控）
       → 高精度缩放（可选：lanczos-3 / bicubic）
       → 色调映射（BT.2446a / BT.2394 / ACES / 幂函数）
       → 色域映射（可选：clip / compress）
       → 双层合成（可选）
       → 高光上限 / 整体强度
       → 16float HDR 画布或 8bit 画布输出
```

关键实现：

- `src/content/shaders.js` — WGSL 着色器：`commonFunctions` 一份共用逻辑，拼装出 video / copy / image 三个入口模板
- `src/content/tone-lut.js` — 色调映射 LUT 生成
- `src/shared/tone-math.js` — 与 shader 一致的目标白点/中调反解 + 曲线注册表（含 bt2394/aces）
- `src/content/video.js` / `image.js` / `base.js` — 视频/图片渲染器与公共骨架（1.6.0 的 `renderers.js` 已拆分）
- `src/content/rife-rt.js` / `rife.js` — RIFE v7-small WebGPU 推理运行时与集成层（权重在 `src/content/weights/`）
- `src/content/utils.js` — 采集与判据（`videoSrcKey` / `isVideoPlaying` / `NOISE_PROBE_TILE` 等公共口径）
- `src/shared/settings-schema.js` — 设置校验、范围与自动调参账本（`AUTO_TUNE_WRITABLE` 白名单）

## 安装

### 从源码安装（开发版）

1. 克隆仓库：
   ```bash
   git clone https://github.com/skiqing/sanyue-hdr.git
   cd sanyue-hdr
   ```
2. 打开 Chrome，进入 `chrome://extensions`
3. 打开右上角「开发者模式」
4. 点击「加载已解压的扩展程序」，选择本仓库根目录

**要求**：Chrome 116+（需要 WebGPU 支持）。

### 使用

- 点击工具栏图标打开弹窗，用顶部开关启用/禁用
- 用「应用推荐设置」一键配置，会先询问显示器峰值亮度与系统 SDR 亮度
- 高级设置里可精细调节曲线、白点、高光上限、双层、去色带、去噪强度等参数
- 「自动调参」开启后，高噪声片源会按噪声探针读数自动收紧去噪强度（只收紧、
  不会越调越糊）；诊断面板显示每次写入的读数与去向，可一键撤销

## 已知限制

- 不能解锁会员 HDR 流（服务端不下发，任何客户端渲染方案都无解）；
- 不能恢复 8bit 母带中不存在的真高光 —— 提升的是观感，不是真实亮度；
- 帧插值需要 Chrome 121+ 的 `shader-f16`；核显/低功耗 GPU、分辨率不满足
  16 对齐、GPU 耗时连续超阈值时会自动降级到帧混合或原帧输出；
- Firefox / Safari 无 WebGPU 时走 2D canvas + CSS filter 兜底（SDR 效果）；
- 移动端不做实时增强（功耗/热限制）；
- 本地文件不是目标场景（mpv + libplacebo 是更优解）。

## 开发

```bash
npm install        # 安装 eslint 等开发依赖
npm run check      # 完整门禁：check:node + WGSL 编译 + shader parity + 双输出 + HDR 色彩数值 + 旋钮实测 + 基线比对
npm run check:node # 纯 Node 子集（CI 用的就是这一条）：lint + 单元测试 + 验收报告
npm test           # 仅单元测试
npm run lint       # 仅 eslint
npm run pack       # 打商店包到 dist/hdr-vision-<version>.zip
npm run verify     # 生成跨版本目视验收报告（tools/baseline/report-*.html）
npm run baseline   # 抓一份当前画质基线（默认按 package.json 版本命名）
npm run baseline:check # 只比对当前基线，不重抓（check 链里跑的就是这一条）
npm run check:hdr  # HDR 色彩 GPU 数值门禁（PQ/HLG/软肩/BT.2020 线性域 OKLab 色域映射）
npm run band       # detail 频响扫频
npm run noise      # 压缩退化测量
npm run perf       # 在 Chrome 里实测单帧 CPU 耗时
npm run perf:samples # 同上，出一组重复采样
npm run perf:frames # 每帧 GPU 耗时采集（4K×画质矩阵，定标余量用）
npm run test:acceptance # 真机验收矩阵（有头 Chrome + 扩展加载 + 截图取证）
npm run coverage       # 覆盖率门禁（tools 单测口径，对 §6.1 门槛设防）
npm run rife:contract  # RIFE 帧插值数值契约（无头 Chrome 真跑 runtime）
npm run rife:tune      # RIFE 卷积内核自动调优门禁（首次调优/缓存命中/数值等价/吞吐）
npm run quality:prepare -- --id slow-01 --category slow --src clip.mp4 --smoke # 画质基准：抽帧准备语料
npm run quality:smoke  # 画质基准 smoke 套件（30fps 抽取重建；缺语料/无 f16 记 SKIP）
npm run quality        # 画质基准 full 套件
npm run quality:check  # 画质基准门禁：最新结果 vs tools/quality-baseline.json（缺基线记 SKIP）
npm run quality:report # 生成 Markdown 画质报表
```

`check` 与 `check:node` 的关系是**一条链加一个子集**：`check:node` 只装纯 Node 能跑的环节，CI（`.github/workflows/check.yml`）也只调它，两边共用同一份定义。往 `check` 里加环节时**必须同时加进 `check:node`**，否则本地绿、远端不查，两边就开始漂移。`check-wgsl` / `check-shader-parity` / `check-dual-output` / `check-hdr-color` / `probe-knobs` / `check-rife-contract` / `check-rife-parity` / `check-rife-tune` / `baseline` 需要真实 Chrome + WebGPU，刻意留在 `check` 里 —— 托管 runner 没有 GPU，放进去只会变成假红灯（`check-rife-contract` / `check-rife-tune` 无 f16 时记 SKIP 而非失败）。`check-coverage` 是纯 Node，同时进 `check` 与 `check:node`。

工具脚本都在 `tools/`：

| 脚本 | 用途 |
|---|---|
| `check-wgsl.js` | 真实编译 WGSL 着色器，捕获保留字等静默错误 |
| `check-shader-parity.js` | 用真实 WebGPU 对比视频/图片着色器输出一致性 |
| `check-dual-output.js` | 验证双层开关的高光亮度一致性 |
| `check-hdr-color.js` | HDR 色彩 GPU 数值门禁：PQ/HLG 解码与软肩、物理峰值限幅、BT.2020 线性域 OKLab 色域映射色相保持 |
| `probe-knobs.js` | 实测整体强度与细节增益的真实作用 |
| `baseline.js` | 抓/比对画质基线；`--band` 频响扫频、`--noise` 压缩退化、`--temporal` 时域实验 |
| `verify-baseline.js` | 生成跨版本目视验收报告（缺失的基线目录会跳过并在报告里点名） |
| `pack.js` | 打商店 zip；清单缺文件、`popup.html` 引用的资源不在包内都直接失败 |
| `perf.js` | 在 Chrome 里测单帧 CPU 耗时（`--samples` 出一组采样） |
| `perf-frames.js` | 每帧 GPU 耗时采集：4K×画质配置矩阵，submit→done 墙钟，产出定标数据 |
| `acceptance.js` | 真机验收矩阵：有头 Chrome 加载扩展跑场景页（SDR/HDR/iframe/预算/2.1 画质项），探针取数 + 截图取证，缺资产记 SKIP |
| `check-coverage.js` | 覆盖率门禁：tools 单测口径（编排类工具靠运行验证，排除），对设计门槛 50/52/24 设防 |
| `check-rife-contract.js` | RIFE 帧插值数值契约：无头 Chrome 真跑 framegen runtime，纯色对凸包 + 渐变对均值断言；无 f16 记 SKIP |
| `check-rife-parity.js` | RIFE texture 路径质量门禁：staticSkip/refine A/B 数值、时序对称性、静态 PSNR、慢运动闪烁检测、显存往返零增长、720p 全链/静态墙钟 CI 阈值；无 f16 记 SKIP |
| `check-rife-tune.js` | RIFE 自动调优 + GPU 探针门禁：真实 rife.js 走首次调优→持久化→二次命中缓存；调优 vs 默认内核逐像素等价（max ≤ 2/255）、吞吐不劣化；队列积压下探针 gpuMs 只含 RIFE 自身 pass；无 f16 记 SKIP |
| `profile-rife.js` | RIFE 帧时分解：GPU 忙时（pass 时间戳，requestDevice 申请 `timestamp-query`）/ 吞吐 / 墙钟三口径 + 逐 pass 分解；无时间戳设备只给吞吐/墙钟；`--check` CI 阈值（默认 7.0ms，`RIFE_PERF_MAX_MS` 可覆盖） |

`tools/local-video/` 是本地调试用的静态服务器与测试页（Windows 下双击 `start.cmd`）。

`tools/quality/` 是离线画质基准（30fps 抽取重建：生产 RIFE 单 mid vs 60fps 真值；指标 PSNR-Y / SSIM-Y / HF-PSNR / 时序误差，另带 nearest/blend 参照）。语料与结果放在 `bench/quality/`（版权/体积原因不入库），仓库只提交 `tools/quality-baseline.json`；口径与语料要求见 `docs/quality-bench-design-2026-12-28.md`。

## 目录结构

```
├── manifest.json          # 扩展清单（MV3）
├── src/
│   ├── background/        # service worker：设置读写与迁移
│   ├── content/           # 内容脚本：着色器、渲染器、管理器
│   ├── popup/             # 弹窗 UI 与逻辑
│   └── shared/            # 设置 schema 与色调数学（两端共用）
├── _locales/              # 中英本地化
├── icons/                 # 16/32/48/128 PNG 图标
├── docs/                  # GitHub Pages 项目主页
├── tools/                 # 验证脚本与测试
└── LICENSE                # MIT
```

## 隐私

完全本地运行，不收集、不上传任何数据。详见 [隐私政策](https://skiqing.github.io/sanyue-hdr/privacy-policy.html)。

## 许可与版权

Copyright © 2026 卅月 · 除本声明明确授予的权利外，保留所有权利。

- 本扩展源代码以 **MIT 许可**发布（全文见 `LICENSE`）：可自由使用、复制、修改、合并、发布、再许可及/或销售，但必须在所有副本中保留版权声明与许可声明。
- 任何复制、修改版或分发件都不得删除、遮蔽或篡改作者署名「卅月」、版权声明、MIT 许可声明及 `THIRD_PARTY_NOTICES.md`；不得声称原创，不得以原作者名义发布或推广。
- 「卅月 HDR」「HDR Vision」名称与图标仅指本仓库的官方发布，未经许可不得用于修改版或衍生产品的名称、图标与宣传。
- 「永久免费」指本仓库官方版本：全部功能开放、无付费墙、无订阅、无功能锁；赞赏完全自愿。
- 第三方组件按其各自许可证执行（见 `THIRD_PARTY_NOTICES.md`），本声明不改变其许可。
- 软件按「现状」提供，不附带任何明示或默示担保，详见 `LICENSE` 的免责声明。

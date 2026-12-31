# 更新日志

卅月 HDR（HDR Vision）的版本变更记录。版本号与 `manifest.json` 保持一致，
Git 标签格式为 `vX.Y.Z`，日期为 GMT+8。

条目按版本号倒序排列，只记录对使用者可感知的变更；内部重构不单独成条时
会并入所在版本。

---

## [2.2.45] — 2027-01-01

修正 HDR PQ/HLG 在 Chrome WebGPU 下的色彩解码链路（根治发灰发白、偏色与真 HDR 被误判为 SDR），
加入线性光域 OKLab 恒色相色域压缩，并修复 HDR 源选 RIFE 回退与纹理池稳定性问题。

### 修复

**HDR PQ/HLG 画面发灰发白、偏色与红块（采样输入域二次解码）**
- 真机标定（8 级已知尼特无损 PQ 条纹 + HLG 条纹实测拟合）确认：Chrome 的 `texture_external`
  与 `copyExternalImageToTexture` 对 PQ/HLG 返回的不是原始传输码值，而是
  `srgbEncode(M_2020→709 × 传输码值)`（色域矩阵乘在传输码域而非线性域）。
- 旧 `decodeHDRToLinear` 直接对采样值做 PQ/HLG EOTF，把约 45nit 的场景均值解成数百 nit 泛白、
  纯色亮度暴涨；`decodeHDRToLinear` 现先 `srgbDecodeSignedExt` 逆伽马，BT.2020 源在码域乘逆矩阵
  还原 PQ/HLG 码值，再 EOTF 转线性尼特并在线性域做 BT.2020→BT.709。PQ 与 HLG 输出一致性比值
  1.0023；标定条纹 10/50/100/203/500/1000nit 还原为 10/49/102/203/506/1010nit（误差约 2% 内）。

**真 HDR 被 auto 校准误判为 SDR**
- 原 `_calibrateHDRSource` 以「>20% 像素亮度 >1.6×参考白」判「HDR 标记与像素不符」并强制降 SDR；
  而真 HDR 高光超参考白本属常态（标准色域渐变卡实测 38%–44%，HDR10 片可达 97%），降 SDR 反而
  让 PQ 按 SDR 曲线解释严重失真。现已退役该亮度直方图自动降级及相关探针/重试定时器，auto 模式
  直接信任 `probe` 的 PQ/HLG 传输函数元数据；元数据本身标错的片源可显式选 `hdrSourceMode: 'sdr'`。

**HDR 源选 RIFE 未真正回退 blend 与 prev 纹理死锁**
- HDR 源选 RIFE 时有效插帧 uniform 回退为 `1`（运动自适应 blend），旧版只停生成、uniform 仍为 2，
  不满足 shader 混合条件而静默退回原帧率直通。
- 修复 `prevFrameTexture` 从未创建的创建顺序死锁（先拷当前帧作 prev 不闪黑，画完更新下一帧 prev），
  补齐 `RENDER_ATTACHMENT` 用途与 bindGroup 缓存失效、旧纹理延迟到队列静默后销毁。
- RIFE 初始化失败退避按 `(device, key)` 隔离（单个尺寸/预热失败不再拖累主尺寸和其他视频停 30s）；
  `_rtCache` 改真 LRU（容量 2→4，附 384MiB 缓冲显存预算护栏）；权重 fetch 增加在途 Promise 单飞。

**1D 色调 LUT 半精度进位 bug**
- 修 `tone-math.js` `toHalf`：尾数四舍五入进位原与指数按位 OR（不进位），奇数指数边界把约 0.5
  错编码成 0.25（LUT 亮度突然减半），改为加法合成。

### 改进

**线性光域 OKLab 恒色相色域映射（`gamutMapping` = `clip` / `compress`）**
- 开启后 BT.2020→BT.709 在软肩前用 `gamutConeMapLinear` 保留 HDR 亮度尺度，在线性光域按 OKLab
  恒明度/恒色相压缩超色域色度，不再提前 `max(lin, 0)` 逐通道砍负导致高饱和色偏色；BT.2020 纯蓝/
  纯绿/纯红色相误差由 19.0° / 10.1° / 5.0° 收敛到 ≤0.01°。`clip` 改为线性域色域映射而非编码域缩放。
- 出厂默认 `gamutMapping` 仍为 `off`（0），`off` 路径逐位不变；经真机 HDR 屏盲测验收（14 项 pass），
  广色域 HDR 源推荐在 popup 手动选用 `compress`（色彩自然、与原生 HDR 直通接近）。

### 内部与测试

- RIFE 输入与 mid 纹理统一由带租约 `LeaseTexturePool` 管理（refs + 外部引用双保护、`onSubmittedWorkDone`
  后销毁、40 张 / 512MiB / 12 空闲预算背压）；默认路径数值逐位不变（单测 13+ 用例与 3 路并发压测验证）。
- 新增离线画质基准工具链 `tools/quality/*` 与真原生 60fps 基线 `tools/quality-baseline.json`
  （12 个 1080p 真原生片段 48 对 smoke，RIFE PSNR-Y 35.3142dB vs blend 29.59dB；`quality:check` 可用）。
- 新增 HDR 色彩 GPU 数值门禁 `tools/check-hdr-color.js`（`check:hdr`，已接入 `npm run check`）、
  曲线 golden / f16 往返测试（5 用例）与 Chrome 采样域还原金标测试。

### 验证

- `npm test` 786/786（0 skipped）、`npm run lint` 0、覆盖率门禁 PASS、`npm run check` 整链全 PASS
  （`check:hdr` 达标、RIFE parity max=0.0/255、baseline 48 组最大差异 0.00000）；`npm run quality:check`
  12 PASS / 0 WARN / 0 FAIL。真机 HDR 屏验收 14 项 pass（M5 连跑 170s / 10 圈回跳零掉帧零警告）。

## [2.2.44] — 2026-12-28

提升 RIFE 输入质量并修复一处循环播放抖动：降采样档位的输入纹理改为盒式抗混叠，循环回跳后
背景/环境不再来回抖动。

### 修复

**循环回跳后背景抖动（RIFE 输入纹理池）**
- 根因：`source` 槽位引用「发布时的输入纹理」上屏，旧实现只有 prev/curr 两张乒乓。循环或拖动
  重建后待播队列变深（lead 残留，队深 ≥3 槽约 50ms），后续帧对的拷贝会覆盖仍在排队的源槽
  纹理，使该槽显示成 2 帧后的未来帧，呈现序列变成「前跳 2 帧 → 回退半帧」的来回振荡；画面
  主体（如居中车辆）变化占主导时不明显，背景/环境则表现为持续抖动。
- `video.js` 新增输入纹理池 `_rifeInPool`（`_createRifeInTex` / `_pickRifeInTex`）：
  `_maybeGenerateRifeMid` 拷贝前挑一张既不是 `prev`（下一代生成输入）、也未被待播 `source`
  槽位引用的纹理，不足以避让时按需扩容（上限 `_RIFE_IN_TEX_MAX = 6`）；`_ensureRifeTextures`
  首次建池、尺寸/档位重建时销毁旧池；销毁流程统一释放整个输入池。

**RIFE 输入降采样 box 抗混叠**
- 1.5×/2× 降采样档位原先对输入只做单次双线性采样（仅取约 2×2 源 texel），限带不足，
  源画面高频残留被 RIFE 放大成背景抖动与爬行噪点。
- `shaders.js` `RifeInputParams` 新增 `aaStepX/aaStepY`（仍 8×f32 = 32B）：`aa > 0` 时在目标
  像素足迹内取 2×2 四个双线性抽头求平均（等效 4×4 源 texel 盒式滤波），`= 0` 走原单次采样
  逐位不变；copy 变体改用显式 `textureSampleLevel(..., 0.0)` 避免分支内隐式导数 uniformity
  限制；external 路径保持 `textureSampleBaseClampToEdge`。
- `video.js` 新增 `_rifeInputAa(cw, ch, sx, sy)`，仅 `0 < factor < 1` 时返回
  `[0.25*sx/cw, 0.25*sy/ch]`（含纵向补齐 `sy`），1:1、上采样与非法尺寸返回 0；
  `_copyVideoToRifeTex` 两条路径写入 UBO `data[6..7]` 并纳入参数键控。
- 效果与成本：输入相对 16-tap 参考 +10–12dB；静态 UI 场景 mid PSNR 39.60 → 40.27（+0.67dB）；
  运动细节 +0.02–0.03dB（略软）；成本约 +2.5µs/帧（720p）、+2µs/帧（4K→1080p）。

### 测试

- 新增 `tools/test/rife-input-aa.test.js`（4 用例）：降采样步长计算、UBO 写入与键控、
  shader 四抽头与回退分支、两条拷贝路径传参。
- 新增 `tools/test/rife-input-pool.test.js`（5 用例）：池分配避让 prev 与待播源槽、按需扩容
  与上限、重建销毁旧池、无池回退旧行为、销毁清单覆盖整池。
- 同步锚点：`tools/test/rife-input-gpu.test.js`（6 → 8 字段、新签名、copy 表达式）、
  `tools/test/stage4-release.test.js`、`tools/test/rife-multivideo.test.js`。
- 真机验证（调试扩展，片源循环 4 圈/40s，队列深 3 槽的 631 对）：修复前 34s 内 38 次覆盖、
  37 个源槽显示未来帧；修复后 copy `srcRefs = 0`、源槽帧错配 0、池按需扩到 3 张。

### 验证

- `npm test` 736/736、`npm run lint` 0、`npm run check` 全 PASS（baseline 0/48 超阈，最大差异 0.00000）。

---

## [2.2.43] — 2026-12-28

修复 RIFE 输出画布的两处映射问题：1080p 补齐行源（coded 1088）的二次裁剪，以及降采样档位下
采样倍率按源尺寸计算导致的过度滤波。

### 修复

**RIFE 输出 UV 与补齐行（pad 双重裁剪）**
- `video.js` 在 `_updateCanvasSize` 应用 external 纹理补齐行修正之前，另存一份只含 object-fit
  的 `_uvParamsFit`；`_updateUniformBuffer` 在 RIFE 绑定 mid/源帧纹理时改用 `_uvParamsFit × kx/ky`，
  不再在已乘 `visScale`、加过 `topUV` 的 `_uvParams` 上叠乘。修复 1080p H.264（coded 1088，
  底部 8 行补齐）RIFE 路径底部约 8 行被二次裁掉、纵向拉伸约 0.75% 的问题；补齐行探针报 0 行
  或非 external 路径的行为不变。复用的 `_rifeUvOut` 避免每帧分配。

**采样倍率按绑定纹理 texel 计算**
- `shaders.js` 新增 uniform 字段 `boundTexelWidth/Height`（共 54 → 56），`sampleScaleRatio`
  在绑定纹理为 RIFE mid/源帧（`boundTexel* > 0`）时按其 texel 计算 tap 倍率，否则回退
  `sourceTexel*`；`utils.js` 写入新字段（默认 0），`video.js` 在 RIFE 生效时提供
  `1/_rifeTexW`、`1/_rifeTexH`。修复降采样档倍率虚高 `1/factor` 倍（4K→1080p 档真实 1.0 算成
  2.0、1080p→720p 档 1.0 算成 1.5），1:1 场景不再误套 2×2/3×3 滤波；deband / CAS 半径仍按
  `sourceTexel*` 计算，语义不变。

### 测试

- 新增 `tools/test/rife-output-canvas.test.js`（12 用例）：覆盖 RIFE 输出 UV 丢弃 pad 窗口、
  object-fit 参数保留、4K→1080p 与 1080p→720p 倍率 1.0、未启用/降级回退，以及 3 个 T1 补测
  （驱动真实 `_updateCanvasSize → _updateUniformBuffer` 链路：探针 0 行时新旧公式逐位相同、
  8 行补齐时 `_uvParamsFit` 先落盘且 scaleY 只乘 ky、顶行补齐不重复叠加 offsetY）。
- 同步字段数/锚点断言：`tools/test/settings.test.js`、`pre-denoise.test.js`、`stage4-release.test.js`、
  `tools/check-wgsl.js`。

### 调研与验收（未改线上逻辑）

- 叠化检测调研与 A/B：真实叠化段 RIFE mid 时间相位正确（w=0.50–0.55）、单层清晰无鬼影，
  优于线性混合的双重边；现有 64×36 读回数据的检测器无法区分雾/烟/隧道，精确率仅 2%–25%，
  且抑制 mid 无收益，结论为关闭 P1 叠化检测项。
- 真机验收（Chrome 159，旧版 `8daf432` vs 修复版）：4K→1080p（1080p 档）竖条梯度
  94.0/58.9 → 117.0/79.3（+24.5% / +34.6%），修复 2 生效；RIFE off 逐像素一致；
  T1 本机补齐行探针未测到绿色行（`uv scaleY=1`），修复 1 为 no-op，由 3 个 T1 单测覆盖；
  1080p→720p 的 1.5 边界旧版未落 2×2，无收益无回归。

### 验证

- `npm test` 727/727、`npm run lint` 0、`npm run check` 全 PASS（baseline 0/48 超阈、最大差异 0.00000）。
- 报告：`docs/rife-dissolve-detection-2026-12-28.md`、`docs/rife-dissolve-ab-2026-12-28.md`、
  `docs/rife-canvas-acceptance-2026-12-28.md`。

---

## [2.2.42] — 2026-12-27

修复 B 站“播放遇到问题”、首次播放/拖动进度条/起播时的抖动，以及腾讯视频切集、拖动、
后台切回时的异常。

### 修复

**首次播放抖动（时基规划边界丢槽）**
- 源帧率非整数倍（B 站 29.97/29.984fps 源 → 60fps 输出）时，网格相对真实帧时间戳每对漂移 ~0.033ms；
  旧 `_planRifePairByTime` 把边界切成 mid（`< tB - eps`）与源帧槽（`±tol`）两段，`tol < eps` 之间留有夹缝，
  约 0.3–0.7s 后必有网格点落进夹缝被静默吞掉：该对只剩 1 个槽位 → 呈现侧连续缺席 → 原画档停插帧
  （`starved`，保持到重置）/自适应档误降档重排。现在统一边界（过期点仅按 `g <= tA + 1e-9` 跳过，
  mid 取 `g < tB - tol`，源帧槽取 `g <= tB + tol`，允许偏早 ≤0.33ms），每个网格点必落进 mid 或源帧槽，
  槽率恒定 = 输出帧率，长跑不丢槽。

**拖动进度条与起播抖动**
- `seeking`→`seeked` 期间冻结抽槽与生成：停在“起拖时已上屏的一帧”（钉住 `_rifeSeekingTex`，200ms 低频重绘、
  不消费槽位、不计 miss），并递增 epoch 作废旧位置在途生成；连续 `seeking` 只刷新超时基准；
  1.5s 未见 `seeked` 自动解除兜底。`seeked` 当拍同步清旧位置槽位/prev/在途生成/切镜基准并复位媒体时间采样。
- 媒体时间帧间隔采样按已知参考剔除 < 0.45× 的噪声差值（连续 3 帧才认作真实提帧），参考跨窗口保留、
  无样本窗口不清零源帧率估计；`mediaTime` 前后跳变（seek/切镜）时不跨不连续点生成 mid。
- 预热期即保持呈现循环采样呈现帧率；warm→active 时清绘制节拍窗口并给 300ms 宽限
  （空槽只画实时源帧、不计 miss/呈现压力）；`_onPlay` 同样给 300ms 宽限并复位采样；
  宽限从首个新源帧起算满 300ms；目标重排不再重新发放启动 lead（启动提前量只由连续性重建/seek 发放）。
- 呈现帧率采样改用下四分位基准并剔除被启动卡顿拉长的间隔（样本 <10 且窗口跨度异常时推迟发布），
  起播瞬间页面卡顿不再被误判为 30fps（避免跟随刷新率时 RIFE 被自动关闭/目标重排反复重建）。

**B 站“播放遇到问题”（启动抢跑）**
- 页面出现 `<video>` 时不再立即申请 WebGPU 设备、编译主管线/预取取帧路径，改为等待页面首个视频真正可播
  （`readyState ≥ 2` 且已有画面尺寸）后再启动：捕获阶段监听 `loadeddata/canplay/playing/resize` + MutationObserver，
  媒体就绪后让出当前任务（`setTimeout(0)`）再启动，避免与站点取流/解码抢 GPU/CPU 把首个 `canplay` 拖过
  站点加载超时窗；无媒体页面不启动 GPU，`enhanceImages` 开启时 `<img>` 仍可触发启动；销毁/清理统一撤监听。

**腾讯视频四类异常**
- 换源（切集 / SPA 换片）：换源判定键改用完整 `currentSrc`（不再截断 96 字符）；监听 `emptied`/`loadstart`
  即时清旧源失败退避与 RIFE 连续性/决策窗口，并在 `_renderFrame` 早期先做换源探测；`readyState ≥ 2` 后
  全量重判（HDR/裁切/取帧路径）并给 300ms 宽限。
- 拖动：`_onSeeked` 清决策窗口并给 seek 专用 300ms 宽限（重建期只画实时源帧、不计 miss 与呈现压力），与 `_onPlay` 对齐。
- 起播：预热 warm→active 手接给 300ms 宽限并清掉预热前遗留的呈现压力计时。
- 后台 + 停摆：rAF 停摆重建后设 2s 冷却窗，窗内再次停摆判定为持续节流并进入停摆挂起态（冻结生成/呈现/窗口判定，
  不再每拍清空重建，日志只打一次），呈现拍连续稳定 500ms 后恢复重建一次；诊断新增 `rife.stallSuspended`。

### 重构

- RIFE 运行时去重与拆分（行为、数值与公共接口不变，WGSL 生成器逐字节未动）：`generateMid`/`generateMids`
  共用 GPU 完成回调与静态探针逻辑；抽出计时提交模板、静态统计读回与调优基准 helper；
  删除与 `_initFlights` 重复的同键单飞状态；`sanitizeConvTune` 按内核族拆分校验。

### 文档

- README「许可与版权」明确为 MIT 口径：源代码按 MIT 许可授予（可自由使用、修改、再分发及销售，须保留版权与许可声明），
  删除与 MIT 冲突的“禁止商业售卖/付费墙”表述；保留作者署名、「卅月 HDR」「HDR Vision」名称与图标、第三方组件
  许可边界与免责声明；全部运行时源码版权横幅与 `package.json` 的 `license: MIT` 同步。

### 验证

- `npm test` 715/715、`npm run lint` 0、`npm run check` 全 PASS（WGSL/契约/数值/调优逐字节 0 差异、
  频闪基线最大差异 0.00000）。
- 无头与真机验收：B 站首次播放/拖动/起播稳定、腾讯视频四类场景恢复；首次播放（冷调优）真机实测通过。

---

## [2.2.41] — 2026-12-25

修复 RIFE 插帧在运动物体、快切、快速摇镜、倍速播放与切换程序遮挡时的抖动/顿卡/误降档，
并降低暂停与不播放时的 GPU 占用。

### 修复

**RIFE 槽位与决策（抖动根因）**
- 源槽独立发布：先发布源帧与 mid 占位槽，再异步生成 mid，迟到结果回填占位，不再延迟/作废源帧上屏。
- miss 事件段驱动降档：仅连续 3 段以上容量缺口才降档，原画档槽位持续缺席单独处理；档位锁存后 60s 干净运行自动解锁，复现 miss 则永久禁止回升级。
- 预热 12s 超时自动降级；换设置/换源时全量重建 RIFE 状态并作废在途生成；稳态 5s 后后台预热下一档位内核。
- 新增绘制 trace（`_rifeDrawTrace`）与吞吐/占空比诊断，便于定位最后一公里抖动。

**暂停与不播放高占用**
- 暂停/结束/未就绪时不再续订 60Hz rAF，改为 200ms 定格看护；暂停冻结在最后 mid 不再黑屏，恢复首拍自动作废跨暂停状态。
- 暂停态的 5fps 定格节拍不再被识别为绘制压力（不触发误降档与后台调优风暴）。

**场景切换**
- 切镜判据加入亮度相关性并加 mediaTime 丢帧守卫，大幅运动/闪光/赛车画面不再误判为硬切（整片误报 194 → 16）。
- 切镜统计迁移到 WebGPU compute 异步读回（3 槽读回环、35ms 超时 fail-open），消除每 8 拍约 25–30ms 的主线程同步回读卡顿。

**调优与稳定性**
- 修复 1080p 主网格卷积内核调优结果（`wg16x4`）被白名单误判为 invalid 而静默回退默认内核的问题；调优无效时打印候选参数便于排查。
- 扩展上下文失效（Extension context invalidated）不再每 30s 重试刷日志，改为一次性提示刷新页面。

**倍速播放与遮挡**
- 输出目标/上限钳制/呈现压力/GPU 预算/断链阈值统一改用壁钟源帧率（媒体帧率 × 播放倍率），并监听 `ratechange` 自动重排槽位：
  0.5× 正确输出 30fps 不再大量 miss；1.5× 不再积压；2× 覆盖上限时自动关闭插帧；60fps 源 @0.5× 不再被误关。
- 浏览器丢帧时按实测源帧到达率自适应规划（整数倍率 + 输出留 3% 余量），恢复后自动回理论口径；源帧率窗口估计加丢帧保护。
- 呈现抽槽收紧同频/异频容差，避免输出 52–58fps 被提前按 60fps 抽槽导致欠产。
- 新增 `visibilitychange` 显式挂起/恢复状态机与 rAF 停摆看门狗：隐藏/最小化/遮挡期间冻结生成与决策窗口、不污染统计，恢复后 300ms 宽限实时源帧兜底不计 miss。

**1.25× 等非整数倍速时基规划**
- 每对源帧的槽位改由该对实际跨越的媒体时间（Δm）在输出网格上落点决定：跨 1 帧对与跨 2 帧对分别规划，总产出严格稳定，修复 1.25× 下孤立 miss 触发误降档的问题。
- 时基模式新增队列上限 6 槽、连续性重建后首对约 33ms 启动提前量（lead）；GPU 预算按本对壁钟跨度折算；
- 新增 `missLate` 观测：同一对仅一次迟到不计入 miss burst，连续空槽/连续迟到仍按容量缺席处理。
- 运行时逃逸阀：`dataset.rifeTimePlan='0'`、`dataset.rifeTimeLead='0'`、`dataset.rifeCutGpu='0'`、`dataset.rifeCutGuard='0'`、`dataset.rifeVisSuspend='0'`、`dataset.rifeRateAware='0'`。

### 验证
- `npm test` 680/680、`npm run lint` 0、`npm run check` 全 PASS（频闪对比最大差异 0.00000）。
- 真机探针（1080p30 / 60Hz）：1×/1.5×/0.5×/2×/1.25× 稳态 miss=0、tier 恒 0；1.25× trace 间隔 p50 17ms / p99 20ms；最小化 8s 恢复后 1s 内回 60fps、miss 不增。

---

## [2.2.32] — 2026-12-19

修复暂停后恢复播放时的拖影/黑屏。

### 根因
1. `_rifeFrameTexForDraw` 在暂停时返回 null 退回实时取帧路径 —— 暂停帧的 external texture 已失效（copy 路径也可能读到空帧），实测画出全黑（探针亮像素数 0）；恢复瞬间画面突变 = 感知上的拖影。
2. 暂停期间 presenter 的 rAF 循环完全停止（`&& !video.paused`），WebGPU 交换链无提交即被回收，即使有暂停重绘也只画一次，随后又黑。
3. 跨暂停状态作废只靠 rVFC `now` 差 >250ms，短暂停/时基跳变会漏判 → 拿暂停前旧 prev 插出新帧 = 双重曝光。

### 修复（`src/content/video.js`）
- `_rifeFrameTexForDraw` 暂停分支改为冻结在最后 mid（无 mid 则退回 prev 源帧），不再返回 null。
- `_rifePresentTick` 暂停时低频（200ms）定格重绘，阻止交换链回收；循环续订允许暂停态。
- `_onPause` 同步补一帧定格（不等 rAF），消除暂停瞬间闪黑。
- `_onPlay` / `_onSeeked` 置 `_rifeResumePending`，`_rifeOnSourceTick` 首拍据此无条件作废 prev/mid/slots（OR 原 250ms 兜底）。

### 验证
- `npm test` 561/561、`npm run lint` 0。
- 真机暂停/恢复探针（`pause-resume-probe.js`，移动方块素材）：暂停期间画面定格在暂停瞬间（亮像素 72、质心 28 恒定，无黑帧）；恢复后质心 28→30→31→…→50 连续平滑，无双块/无黑帧，拖影消除。

---

## [2.2.31] — 2026-12-19

修复 2.2.29 线性光 flow 引入的 RT 缓存 key 不对称（抖动仍存在）与 2.2.28 画质档空转档清空状态。

### 根因
1. **RT 缓存 key 不对称（2.2.29）**：`ensureRT` 写入 key 带 `:lin` 后缀（线性光开启时），但 `findReadyRT`（`isReady()` 的底层）与 `getRuntimeInfo` 仍用无后缀 key。线性光开启时 `isReady()` 找不到已建好的 `:lin` RT → 渲染侧永远停在 warming 分支不生成 mid → 退回实时源帧（25fps@60Hz 的 2:3 规律性抖动）。调优缓存 key 带 `|lin` 也导致同一网格被重复调优（实测出现两次「首次调优」）。
2. **1080p 档空转 -1 档（2.2.28）**：`_rifeFactorFor` 的 1080p 分支 `floorIdx = -1`，但 `idx=-1` 与 `idx=0` 系数相同（mult 同为 1）——0→-1 分辨率不变，却触发 `_rifeOnTierChange('up')` 清空 mid/槽位队列/carry，默认配置下每个会话启动都发生一次可见卡顿（日志「升回 720p/1080p」但输入未变）。
（上一轮 clamp 修复在 `_rifeFactorFor` 上采样，与本根因无关，故抖动未消。）

### 修复
- `src/content/rife.js`：新增 `rtCacheKey(w, h)` 统一入口（含 `:lin` 后缀），`findReadyRT` 与 `getRuntimeInfo` 改用同一 key。
- `src/content/video.js`：1080p 档 `floorIdx = 0`（下限收紧到基准档，不留空转 -1）。
- `tools/test/stage4-release.test.js`：新增两条锚点（key 同源 / floorIdx=0）。

### 验证
- `npm test` 561/561、`npm run lint` 0。
- 真机探针（CfT + WebGPU）：默认 1080p 档 720p 源 tier 稳定 0、无「输入升回」空转日志、状态 active；线性光开启（全新配置、先加载设置后播放）正常就绪 active（gpuMs ~18–21ms）。

---

## [2.2.30] — 2026-12-19

修复 1080p/720p 画质档对低于基准的源上采样导致运动物体剧烈抖动。

### 根因
2.2.28 把默认画质档从「自动」（720p 基准）改成「1080p」（1080p 基准）后，`_rifeFactorFor` 的 1080p 档对长边介于 1080 与 1920 之间的源（如 720p 1280×720、810p 1440×810）算出 `factor > 1` 的上采样系数：纹理放大到 1920×1088，但 `contentW/contentH` 仍按源尺寸填 1280×720 → padding 黑边 → RIFE 在带黑边纹理上估 flow → 运动物体剧烈抖动。720p 档对 540p 源（960×540）同样上采样 1.333。

### 修复（`src/content/video.js`）
基准系数 clamp 到 ≤1——源已低于基准档时直喂（factor=1），绝不上采样：
```js
// 1080p 档
baseFactor = Math.min(1, Math.min(1920 / w, 1080 / h));
// 720p 档
baseFactor = Math.min(1, Math.min(1280 / w, 720 / h));
```

### 验证
- `npm test` 561/561（新增 clamp 锚点）、`npm run lint` 0、`npm run check` 质量门禁全 PASS。
- CfT 真机 E2E：720p 源 @ 1080p 档 → 输入 1280×720（不再上采样）；1440p 源 @ 1080p 档 → 输入 1920×1088（正常降采样）；零错误。

---

## [2.2.29] — 2026-12-19

RIFE 线性光 flow 估计（opt-in，默认关）。

### 功能
设置中新增「线性光 flow 估计」复选框（仅 rife 模式可勾）。开启后 prep shader 在解码 sRGB → linear 光后再喂 trunk，修复 gamma 曲线对渐变/暗部区域运动「掰弯」导致的 flow 精度损失。flowout/refine 仍采样 sRGB 源纹理、mid 保持 sRGB 编码——主管线契约零改动。

### 实现
- 四个 prep 生成器（`wgslPrepFull/Quarter/FullTex/QuarterTex`）加 `lin` 参数：线性化点就是 prep shader 本身（WGSL_S2L 解码片段折进 prep，**零额外 pass**）。
- `createRT` 加 `linearFlow` option；RT/tune 缓存 key 按 flag 分叉（`:lin` / `|lin`）。
- schema v22→v23：`rifeLinearFlow` 默认 false；迁移缺键落 false。
- parity 新增静态锚点：静态对（flow=0）两模式 mid 逐位一致（max=0.0/255）。

### A/B 结论
合成渐变对 + p720-25 真实相邻帧上画质中性（RIFE v7-small flow 足够鲁棒，mid 差异 mean 0.0028）。功能保留、默认关——plumbing 全验证、理论正确、成本≈0，用户遇渐变素材可显式开启实测。

### 验证
`npm test` 561/561、`npm run lint` 0、`npm run check` 全 PASS；CfT 真机 E2E 三阶段 PASS（关→开→关，持久化回读一致，零错误）。

---

## [2.2.28] — 2026-12-19

RIFE 画质档更名与基准调整。

### 变更
- 「自动」→「1080p」：基准从 720p 改为 1080p（`min(1920/w, 1080/h)`，长边 >1080 触发），GPU 余量充足时逐级升回、不足时自动降档。
- 「流畅优先」→「720p」：语义不变（锁 720p 基准，只降不升）。
- 「原画」不变。档位顺序：原画 / 1080p / 720p，默认选中 1080p。
- settings 版本 21→22，迁移 `auto`→`1080p`、`smooth`→`720p`；旧布尔 `rifeDownscale:true`→`720p`。
- 诊断标签阈值重排（新增 1080p/540p 档）。

### 验证
`npm test` 561/561、`npm run lint` 0、`npm run check` exit 0；CfT 真机 E2E 用 2560×1440 素材跑通四阶段（原画 20.4ms / 720p 8.9ms / 1080p 19.0ms / v21 旧枚举迁移回读一致），零错误。

---

## [2.2.27] — 2026-12-19

RIFE 画质档三档位设置。

### 功能
将原有「RIFE 降至 720p（省算力）」布尔开关改为三档位下拉：「原画」「自动」「流畅优先」，默认选中「自动」。

| 档位 | RIFE 输入策略 |
|---|---|
| 原画 | 源分辨率直喂，不做降采样与自适应降档（半速应急保留） |
| 自动（默认） | 长边 >720 的源先降到 720p，GPU 余量充足时逐级升回、不足时自动降档 |
| 流畅优先 | 长边 >720 的源锁定 720p 且只降不升，预算击穿立刻降 |

### 实现
- schema `rifeQualityMode` 枚举 `original/auto/smooth`（默认 auto），版本 20→21 迁移（旧 `rifeDownscale:true`→smooth、false→original）。
- `tierIdx` 语义扩展：-1=原生（仅 auto 可达）、0=模式基准、1..3=降档。
- popup 选择器三 option + 推荐对话框附加项 + 成功提示；双语 locale 同步。

### 验证
`npm test` 561/561、`npm run lint` 0、`npm run check` exit 0（parity 48/48 零偏移）；真机 E2E 四阶段 PASS（旧布尔迁移端到端落 smooth + 持久化回读一致）。

---

## [2.2.26] — 2026-12-19

RIFE 自适应分辨率档 + 切镜保护。

### 功能
- **自适应质量档**：RIFE 输入按 GPU 余量在四档阶梯（`TIER_MULT=[1, 2/3, 1/2, 1/3]`）间双向升降，带回滞（升 3 决策窗口 / 降 2 窗口 / 严重超标立即降 / 换档 3s 冷却）。
- **切镜保护**：64×36 缩略图 MAD>20 且变化>0.35 双条件 AND 检测硬切，切镜帧跳过 RIFE 避免 ghosting。

### 实现
- `_rifeFactorFor` 抽取系数计算（`_ensureRifeTextures` 与档位预热共用，防分叉）。
- `_noteRifeGpuMs` 决策：严重超标（半速路 mid>limit×2）→ 立即降档；低帧率路超标 → 回滞降档；余量充足 → 升档（过冷却）。
- `_rifeOnTierChange` 跨档 prewarm 继承调优；`_rifeSceneCutCheck` 切镜检测。

### 验证
`npm test` 561/561、`npm run lint` 0、`npm run check` exit 0（parity 48/48 零偏移）；真机 E2E PASS（切镜命中、标签正确、零错误、GPU ~8ms tier0 不降档）。

---

## [2.2.25] — 2026-12-19

RIFE head 卷积内核算力优化（P4-A）第一步：重写 4×4 stride2 deconv 内核（`block0.lastconv`，96→5）。在保持输出逐位等价的前提下，1440×1088 实测该段约降至原来的 1/5（S0 归因：0.148 → 0.025ms/相位，−83%），对应 profileT 口径 head 卷积 0.872 → 0.651ms（−25%）；其余卷积层（cb0–cb7）内核未改动。

### 背景

- S0 归因（AB 交错比值口径，RX 6800 XT）显示：cb 内核的浅层旋钮（几何/权重预取/COC/film 拆分）收益 ≤1.3% 或更慢；deconv 才是 head 卷积中最大的可回收项（占 head 卷积 29%，旧内核每 FMA 一次标量 shared 权重读 + f16→f32 转换 + 运行期二重 tap 循环 + 64 线程小组）。
- 调整后实际方案只批 S3'（deconv），cb 先不动；P3-D（多相位融合）维持搁置。

### 改动（`src/content/rife-rt.js`）

- 新增 `wgslDeconvV2(CI, CO=5, IW, IH, OW, OH)`：
  - 1 像素/线程，4 个 tap 编译期展开（`kb = ky*4 + kx`，与旧内核同索引）；
  - 权重改为预先加宽为 f32 的全局 `array<vec4<f32>>`（布局 `[ci][kb][2]`：vec4#0 = co0..3，vec4#1 = co4,0,0,0），warp 内同地址广播，不再使用 shared / workgroupBarrier；
  - 工作组 16×8（128 线程）；累加顺序与旧内核完全一致（tap 按 ky,kx 升序、ci 最内层，`a0..a4 = bias[c]` 起步），输出 `textureStore` 同序。
- 新增 `wgslPackDeconvW(CI, CO=5)`：初始化时一次性把 `block0.lastconv.weight`（f16 `[CI][5][16]`）打包为 `[ci][kb][2] vec4<f32>`（值 = `f32(f16(w))`，逐位同值；+49,152 B 常驻显存），走现有统一权重转换 encoder，提交后释放 f16 中间权重。
- `createRT` 接线：`deconvV2 = useF16 && direct` 才启用（覆盖生产 tfact 路径与经典直连纹理路径）；非 f16 / buffer 输出回退旧 `wgslDeconv`；6 处 deconv 派发统一走 `dvX = ceil(W8/16)`、`dvY = ceil(H8/8)` 网格。
- `tools/test/rife-deconv.test.js`（新增 3 条）：`wgslDeconvV2` 行为（WG 16×8、绑定布局、4 tap 展开、边界条件、权重取址、累加序、CO≠5 报错）、`wgslPackDeconvW` 行为（索引映射/补零/越界保护）、源码锚点（启用条件、打包接线、回退保留、全部派发网格切换）。

### 验证（真 GPU：RX 6800 XT / RDNA2 / 12 线程）

- 逐字节等价：真实 `rt_v7s` 权重经 `WGSL_TO_F16`，64×64 / 1280×720 / 1440×1088 三形状新旧内核 flow+mask 全部 **0 字节差异**。
- `npm run lint` 0 错误；`npm test` **561/561**（原 558 + 新 3）。
- `check-rife-parity`：PSNR=∞、static/refine/multi/determinism 全部逐位一致，显存 +0/+0。
- `check-rife-tune`：冷启动 7252ms / 热启动 686ms，数值等价 max=0/255、差异字节 0/3,686,400；tuned 1.658ms vs 默认 4.442ms（−62.7%）。
- `check-rife-contract` 全部 PASS；完整 `npm run check` 退出 0（`check-2.2.25.log`；texture 路径性能门禁首次 8.90ms 抖动超差，复跑 6.40ms/5.40ms 通过）。
- 阶段剖析复测：同轮 deconv/cb6 比值由 0.71/0.83 降至 0.167/0.140（约 1/5）；连续吞吐中位 720p 1.592→1.400ms、1440×1088 2.392→2.083ms（同口径含时钟噪声，方向一致）。
- 真机扩展 E2E 本次未复跑（原 CFT Chrome 目录已不存在，系统 Chrome 不支持 `--load-extension`）；由真 GPU 门禁、parity/tune/契约检查覆盖数值与生产路径。

---

## [2.2.24] — 2026-12-18

重查首次调优「batch ≥10 卡顿回升」：把分批栅栏换成按核数封顶的滑动窗口并发编译，调优总时长从 ~7.7s 降到 ~6.2s 且全程无顿挫，同时修正 2.2.23 中对 batch 10 的误判（实测 10 路不卡，阈值在 ≥12 路）。

### 复查结论（12 线程 / RX 6800 XT 真机 + 隔离页对照）

- **阈值修正**：在同一批次实现下复测（每档多次）：batch 8 截图最大 140–152ms / rAF 50ms；batch 10 三次均 123–174ms / rAF 67ms（不卡顿，仅 CPU 峰值贴近满载 91–97%）；batch 12 稳定 499–502ms、batch 16 507ms、batch 24 1054–1102ms，并伴随 100–800ms 的 rAF 间隔。2.2.23 交接文档把 batch 10 与 12+ 合并描述为「回升到 700–1100ms」并不准确。
- **不是主线程同步阻塞**：隔离页实测每批 `batch.map` 同步段（createShaderModule + createComputePipelineAsync 调用）仅 1–5ms，rAF 最大间隔 17–20ms（batch 8~24 全部如此）；卡顿发生在真实扩展「实时渲染 + 截图」并行时，且只出现在主变体编译阶段，测量轮与 s2 编译/测量均无异常。
- **根因**：并发编译路数与整机线程余量失配。12 线程机上 ≥12 路同时编译把 CPU 推到饱和（`os.cpus` 采样 87–100%），渲染/合成/GPU 进程/截图被挤出时间片；分批栅栏又在批边界集中补发，截图落在边界附近即被拖住 0.4–1.1s。切换让出方式（rAF / setTimeout / 不让出）结果相同，排除 `yieldHost` 影响；持续滑动窗口 8 路（CPU 峰值 ~85%）全程无顿挫，12 路连续窗口复现 504ms 阻塞，10 路峰值 98.5% 余量过小，不作默认。

### 改动

- **`src/content/rife-rt.js`**：
  - 新增 `tuneCompileLimit(hardwareConcurrency)`：`max(2, min(8, floor(hc × 2/3)))`，按逻辑核数留出约 1/3 给渲染/合成/GPU 进程/视频解码（本机 12 线程 → 8 路）。
  - 用滑动窗口 `compilePipelines(items, gen)` 替换主变体与 s2 变体的分批栅栏：`Set` 维护在途编译（≤ 上限），`Promise.race` 任意一路完成即刻存入结果并补位下一路，每步 `yieldTask()` 让出；失败以 `firstErr` 上抛；`shouldStop` 在补位前返回 null；结束后校验无缺失管道。
  - `s2src` 提升为闭包变量并纳入 `releaseBuffers()`，由 `finally` 统一销毁（编译抛错也不泄漏）；移除 `TUNE_COMPILE_BATCH` 与 `yieldHost`。GPU 基准仍按 `TUNE_GPU_CHUNK_MS = 20` 分块并在块间让出。
- **测试**：`tools/test/rife-autotune.test.js` 新增 `tuneCompileLimit` 行为测试（核数 2/4/6/8/12/16/未知/非法/0），源码锚点升级为 2.2.24（滑动窗口补位、错误上抛、中止出口、完整性校验、s2src 统一释放、旧栅栏已移除）。
- **版本 / 文档**：`manifest.json`、`package.json` 2.2.23 → 2.2.24；本段；`docs/handover-2.2.24.md`（含 batch 10 误判更正）。

### 验证

- 真机 E2E（CFT Chrome + 未打包扩展 + 720p 25fps 播放 + 全程截图/CPU 采样）：调优 6164ms / 6166ms（2.2.23 为 7650–7794ms，原 batch 24 为 6600ms 但卡顿）；截图最大 130ms / 111ms，CPU 峰值 84.8% / 79.9%；调优结果不变（`v4 coc4/slab12 · wg16x8 · s2 v4 coc8/slab6`），无错误/异常。
- `check-rife-tune`：冷启动 6237ms、热启动 573ms、数值等价 max=0/255 mean=0.0000、tuned 1.5ms vs 默认 4.067ms、探针 gpuMs 1.304ms。
- 全量单测 **558/558**，ESLint 0 错误；`npm run check` 退出 0（`check-2.2.24.log`）。

---

## [2.2.23] — 2026-12-18

优化慢核显在首次自动调优阶段出现的约 5.4 秒顿挫：调优改为协作式分批/分块让出，初始化与实时呈现解耦，调优期间画面按实时源帧继续播放，不再停帧/掉帧。

### 改动

- **根因**：首次进入 RIFE 时 `tuneConvRB` 把 59 个 compute 内核变体一次性 `createComputePipelineAsync` 交给 Dawn 编译池（本机编译约 3.4s，越靠后的族越久），随后每个基准块一次提交约 200ms GPU 工作；同时 `_maybeGenerateRifeMid` 正在 `await ensureRT`，`_rifeBusy` 被占、`_rifeHasPrev=false`、无 mid 产出。真机 720p 复现：调优窗口 ~5.7–6.0s，期间 rAF 最大间隔 467ms、单次 `Page.captureScreenshot` 被卡 3090ms、掉帧 1→19、drawFps 降到 33–56，表现为约 5 秒的整机顿挫。
- **调优协作式让出（`src/content/rife-rt.js`）**：
  - 主变体编译按 `TUNE_COMPILE_BATCH = 8` 并发分批，批间 `yieldHost()`（以 `requestAnimationFrame` 为一拍，页面隐藏/无 rAF 时 40ms 兜底）；s2 变体每批 4 个同样让出。
  - GPU 基准单次 submit 预算由 200ms 降为 `TUNE_GPU_CHUNK_MS = 20`（按实测每变体耗时动态换算 1–16 个/块），每块后 `setTimeout(0)` 让出；墙钟回退路径每个变体后同样让出。
  - `shouldStop` 在编译批与测量块边界均会检查，中止后统一由 `finally` 释放缓冲区（`s2src` 单独释放）。
- **预热解耦（`src/content/rife.js` / `src/content/video.js`）**：
  - `HdrRife` 新增 `prewarm(device, w, h)` 与 `isReady(device, w, h)`：未就绪时后台单飞发起 `ensureRT`，不阻塞调用方；沿用失败退避与缓存。
  - `_maybeGenerateRifeMid` 在 `_ensureRifeTextures` 后加预热闸：未就绪只发起预热并立即返回（不占 `_rifeBusy`、不拷贝帧、不建 prev），`_rifePresentActive()` 返回 false，绘制退回实时源帧；就绪后从当前帧重建 prev，再正常生成 mid。重置呈现状态 / 帧率上限关闭 / 暂停 / 停止渲染均清除 `_rifeWarming`。
  - 默认调优等待上限 `CONV_TUNE_TIMEOUT_MS` 由 15s 调为 30s：分批让出使调优墙钟约增 1.3–1.4×（本机 720p ~5.5s → ~7.2–7.8s），给慢核显留出余量，避免优化后反而更容易超时回退默认内核；超时仍只作坏驱动兜底。
- **测试**：`tools/test/rife-autotune.test.js` 新增 3 条（预热单飞与 `ensureRT` 复用、无 shader-f16 不预热 / 调优失败回退默认内核 / 权重失败退避不重复、分批编译与预热闸源码锚点）；`tools/test/rife-presentation.test.js` 新增 1 条（预热期呈现关闭、绘制退回实时源帧、就绪恢复）并在重置用例断言 `_rifeWarming` 一并清除。

### 验证

- 全量单测 **557/557**，ESLint 0 错误；`npm run check` 通过（`check4.log`：`check-rife-tune` 冷启动 7780ms、热启动 569ms、数值等价 max=0/255 mean=0.0000、tuned 1.508ms vs default 4.092ms、GPU 探针 gpuMs=1.303ms；`check-rife-parity` 中位 6.00ms/6.00ms）。
- 真机 E2E（CFT Chrome + 未打包扩展 + 720p 25fps，`test-freeze.js`）：调优窗口 ~7.76s 期间 drawFps 稳定 24–27（与源一致、落回实时源帧），无异常日志，掉帧保持 4→4；截图最大 139ms（原 3090ms）、rAF 最大 200ms（原 467ms）；调优结果与改前一致（`v4 coc4/slab12 · wg16x8 · s2 v4 coc8/slab6 hoist all`），结束后正常进入插帧（drawFps 60）。

---

## [2.2.22] — 2026-12-18

修复「诊断详情」在带 iframe 的页面上拿不到数据的问题：页面只要存在广告 / 弹层等子 frame，弹窗诊断就会显示「本页无有效视频」与一排「—」。

### 改动

- **根因**：内容脚本按 `all_frames: true` 注入同页所有 frame，弹窗查询状态时 `tabs.sendMessage` 未指定 `frameId`，消息会广播到全部 frame、谁先回包谁生效。没有视频的 iframe 也会同步回一份空诊断并抢走首包——表现为首次打开（iframe 尚未加载）诊断正常，之后 iframe 出现就再也读不到数据。
- **分级应答（`src/content/controller.js`）**：`GET_STATUS` 改为按 frame 分层回包：
  - 顶层文档已接管视频 → 立即回包（0ms）；
  - 子 frame 已接管视频 → 延后 30ms 回包（视频在 iframe 内的页面仍能正常取到诊断，顶层也有视频时让顶层先赢）；
  - 顶层文档无视频 → 延后 80ms 兜底回「本页无有效视频」（留给接管视频的子 frame 抢答窗口，仍远小于弹窗 2s 超时）；
  - 子 frame 无视频 → 不应答并立即关闭消息通道（`handleMessage` 返回 `false`，`onMessage` 据此返回 `false`）。
- **测试**：`tools/test/settings.test.js` 新增 2 条 vm 行为回归用例（无视频子 frame 不回包 / 顶层无视频 80ms 兜底；有视频 frame 的 0ms 与 30ms 优先级）。

### 验证

- 全量单测 553/553，ESLint 0 错误；`npm run check` 通过（详见 `check-2.2.22.log`）。
- 真实 Chrome 加载扩展复现：含 iframe 的页面修复前诊断显示「本页无有效视频」、修复后正常显示完整 14 行；iframe 延迟加载（首开正常 → iframe 出现后失效）与视频位于 iframe 内两种场景均验证通过。

---

## [2.2.21] — 2026-12-17

精简弹窗「诊断详情」：移除冗余与无关信息，只保留核心排障字段，并按分组重新梳理展示位置；界面与「复制诊断」共用同一份数据与顺序。

### 改动

- **移除冗余 / 无关行**：界面版本（页脚已显示版本号 + 连接状态已报脚本版本）、诊断页面（标题/URL 与当前活动标签重复）、页面计数（状态栏已说明无视频 / DRM / 跨域）、最近保存（属保存控件的反馈，不是渲染诊断）、分层合成（与「生效环节」重复）；绿边检测与解码补齐合并为「补齐 / 绿边」一行。
- **重新分组与排序**：诊断块分为「运行环境 / 渲染管线 / 帧率与性能 / 自动调参」四组，弹窗 DOM 顺序与 `buildDiagRows()` 输出顺序一致；「生效环节」此前只进复制文本、界面缺 DOM 行，现已补齐节点，屏幕上与复制内容完全对齐。
- **可读化取值**：`hdrMode` 0/1/2 显示为「SDR · 逆色调映射 / HDR 源（PQ）/ HDR 源（HLG）」，画布格式显示为「16bit HDR 画布 / 8bit SDR 画布」；取帧 `path` / `reason` 代码翻译为「零拷贝 / GPU 直拷 / 2D 快照（手动设置 / 解码补齐 / 检测到绿边 / 手工裁切 / 自动回退）」；画布尺寸只在确实收敛时追加「收敛 N%」，映射曲线改用「白点 / 中调 / 抬升」文案；生效环节的阶段名接入双语。
- **帧时序精简**：去掉运行态的累计「已画」与「呈现」对照数字，保留倍速、fps（源帧率）、单帧耗时/预算、掉队/漏画、浏览器丢帧/解码不足与媒体侧管线延迟。
- **帧插值精简**：保留状态/降级原因、倍率→输出帧率、GPU 耗时（均值/峰值）、占空比、输入路径与耗时、tier/半速、降采样；去掉与帧时序重复的「呈现 fps」及内部计数「提交/对」「调优」。
- **自动调参**：分组标题下开关行标签改为「开关」，避免与组名重复；修复「撤销」按钮的 `hidden` 类未命中隐藏规则、无写入记录时仍显示的问题（`.diag-body .hidden`）。
- **复制诊断**：带【分组】标题输出，空值行跳过，与界面同源同序；同步清理 32+ 个不再使用的诊断文案键（zh_CN / en 各剩 382 键）。
- **测试**：新增 `tools/test/diagnostics-layout.test.js`（6 条：DOM 顺序与分组、冗余行移除、语义映射、补齐/绿边合并、帧时序/帧插值精简、复制文本结构），并更新受影响的旧锚点测试。

### 验证

- 全量单测 **551/551**，ESLint 0 错误；`npm run check` 通过（详见 `check-2.2.21.log`）。
- 无头 Chrome + mock 扩展 API 截取中/英文诊断面板，核对分组、换行与隐藏按钮状态（`diag-2.2.21-preview.png` / `diag-2.2.21-preview-en.png`）。

---

## [2.2.20] — 2026-12-17

加强插件内版权保护，并在插件内明确注明「永久免费使用」。

### 改动

- **弹窗首屏「永久免费使用」提示条（`popup.html` / `popup.css`）**：头部下方新增
  常驻胶囊提示「永久免费使用 · 全部功能开放，赞赏完全自愿」，避免把赞赏误解为
  付费或功能锁；文案随语言切换（`freeBanner`）。
- **页脚版权 / 许可行（`popup.html` / `popup.css` / `popup.js`）**：弹窗底部新增
  「版权所有 © 2026 卅月 · 卅月 HDR · 保留署名与许可声明」+「永久免费使用 ·
  赞赏完全自愿 · MIT 许可 · 版本号」；版本号由脚本从 `manifest` 注入，避免写死漂移。
- **赞赏弹层声明（`popup.html`）**：新增「永久免费使用 · 赞赏完全自愿，不影响任何
  功能」徽标与版权行；说明文案同步改写为「永久免费使用……完全自愿」。
- **源码版权横幅**：全部运行时源码文件（content / shared / background / popup
  的 JS、`popup.css`、`popup.html`）文件头统一添加
  `Copyright (c) 2026 卅月 · All Rights Reserved · MIT License` 横幅。
- **元数据与分发**：`manifest.json` 增加 `homepage_url`；`tools/pack.js`
  `RUNTIME_FILES` 纳入 `LICENSE`，扩展包随附 MIT 许可与版权声明。
- **文档同步**：README 开头与「许可与版权」段、项目主页 `docs/index.html`
  徽章 / 页脚 / 赞赏弹层同步注明永久免费与版权归属。
- **多语言与测试**：新增 `freeBanner` / `footerCopyright` / `footerFree` /
  `footerLicense` / `sponsorFree` / `sponsorCopyright` 6 个文案（zh_CN / en）；
  新增 `tools/test/copyright.test.js`（8 条）。

---

## [2.2.19] — 2026-12-17

插件弹窗（插件页面）新增赞助入口：右上角「♥ 赞赏」徽章 + 支付宝赞赏码弹层。

### 改动

- **弹窗右上角「♥ 赞赏」徽章（`popup.html` / `popup.css`）**：与项目主页同色的
  粉红渐变胶囊，常驻头部右侧；品牌区改为「名称 + 标语」两行，给徽章让位。
- **赞赏码弹层（`popup.html` / `popup.js`）**：点击徽章弹出，展示支付宝赞赏码
  （`src/popup/sponsor-alipay.png`，210×315 白底卡片）与扫码提示；支持点击遮罩、
  `Esc`、右上角 `×` 与底部「关闭」退出，`Tab` 焦点圈在弹层内；打开期间底层
  `.app` 置 `inert` 并锁定滚动，关闭后焦点归还徽章。文案与二维码 `alt` /
  关闭按钮 `aria-label` 随语言切换。
- **多语言与打包**：`sponsorBadge` 等 7 个文案进入 `zh_CN` / `en`；赞赏码图片
  加入 `tools/pack.js` `RUNTIME_FILES`，`popup.html` 本地资源引用检查自动通过。

### 测试

- 新增 `tools/test/popup-sponsor.test.js`（7 条）：徽章位置与可访问属性、弹层
  默认 hidden 与图片引用、`el` 映射、开合（`modal-open` / `inert` / 焦点归还）、
  遮罩 / `Esc` / `Tab` 绑定与 `applyI18n`、双语 7 键、PNG 签名与 2:3 比例及打包
  清单；全量单测 537/537 通过。

## [2.2.18] — 2026-12-16

慢 GPU 档位预算解耦 + 144Hz 屏 6× 对齐解锁（P3-C / P3-E）。

### 改动

- **档位预算不再封顶 16ms（P3-C，`video.js`）**：`_noteRifeGpuMs` 的全速上限/
  半速摊销/升档恢复阈值改按真实帧间隔 `budget * 0.8` 计算（旧
  `Math.min(16, budget * 0.8)`）。24/30fps 源的帧间隔是 33–42ms，封顶后「余量
  充足」阈值被压成 8ms，慢核显或 1080p 一旦降档就难以升回；30fps 源 16–26ms 的
  生成也会被误判超预算。60fps 源（budget 16.7ms → limit 13.3ms）口径不变。
- **6× 对齐解锁（P3-E，`video.js` / `rife-rt.js`）**：对齐抬升最大有效倍率
  5× → 6×，`_RIFE_MAX_PHASES` 与 rife-rt `MAXT` 5 → 6，mid 输出纹理
  （A/B 两组）各 6 张，弹性槽位队列上限 10 → 12。144Hz 屏上 24fps×4=96 对齐到
  144fps（6×）、25fps×4=100 对齐到 144fps（5.76×，分数倍率单对最坏 6 个内部
  相位，故相位上限取 6）；修复分数倍率（如 4.8×/5.76×）在相位上限不足时整对
  槽位被静默丢弃的问题。120Hz 原有 24fps→60/120/120fps 行为不变。

### 测试

- 新增 `tools/test/rife-presentation.test.js` 2 条（P3-C：30/24fps 12–15ms 升回、
  24fps 30ms 不降档、60fps 半速口径不变；P3-E：6×/5.76× 相位规划与 25 对 144 槽
  计数、A/B 组 6 张纹理选择与 6× 输出组源码锚点），更新 144Hz 对齐与弹性队列
  既有断言，单测 530/530 通过。`check-rife-parity` 多相位等价门禁由 3 相位扩到
  6 相位（覆盖 MAXT=6 / filmBufs[5] / bgB6s[5] / 第 6 张输出纹理），真 GPU
  `multi max=0.0/255 · timed max=0.0/255` 通过。

## [2.2.17] — 2026-12-16

优化 720p ×2 的残余帧间隔抖动：呈现抽槽节拍吸附 + 生成提交避让呈现 blit，并修复
回调重入可能引发的重复 rAF 链。

### 改动

- **呈现节拍吸附（P3-A，`video.js`）**：旧判定 `now + 0.5 < nextSlotAt` 只留 0.5ms
  提前量，rAF 时间戳 ±1–3ms 抖动会让提前到达的一拍整拍跳过，形成 33ms 长间隔 +
  紧接 16.7ms 的微顿。现在输出周期≈实测呈现周期（±8%）时按「一拍一槽」整数节拍
  推进（只看上次呈现相对间隔，不看绝对毫秒格点）；不同频时提前容差放宽到 0.45
  周期（仍保证两次绘制至少隔一个 rAF 步长，不会双画）；长间隔仍只记迟到不补画。
  `dataset.rifeTickSnap='0'` 可回退旧判定。
- **生成提交避让呈现（P3-B，`video.js`）**：rVFC 回调里同步 submit 的 trunk+heads
  （5–9ms GPU）会排在随后 rAF 的呈现 blit 之前，偶发拖长一帧。改为 rVFC 只记
  `_rifeGenPending`，rAF 呈现循环在本拍 `_rifePresentTick` 提交之后调用
  `_flushRifeGenPending()` 再提交生成；生成在途/非 RIFE 状态丢弃本次请求（与旧
  busy 行为一致）。`dataset.rifeGenDefer='0'` 可回退。
- **呈现循环防重入（`video.js`）**：回调执行期间 `_rifeRafId` 为 0，内部若再调
  `_ensureRifePresenter()`（如跟随采样等待分支）会重复起 rAF 链 → 每帧多拍抽槽；
  新增 `_rifeLoopRunning` 守卫，链只由本回调续订。

### 测试

- 新增 `tools/test/rife-presentation.test.js` 5 条（P3-A 同频整数拍/逃逸阀/异频
  容差/长间隔；P3-B 延后请求语义与 busy/非活跃丢弃；rAF 循环先画后生成；回调内
  重入不重复起链；源码锚点），单测 528/528 通过。
- 真扩展 720p 2×@60Hz 稳态 5s 探针（`pace-2217-diag.js`，含重入修复后）：
  A+B 默认 vs 双关（2.2.16 旧行为）帧间隔 p90 17.7–18.1ms → 16.8–17.1ms、p99
  18.3–19.5ms → 17.2–17.9ms、max 18.5–20.7ms → 17.2–20.2ms；回退重复帧 F=0/1/0、
  `lateSlots` 正常；显式 `rifeStaticSkip='full'` 回归 F=0。

## [2.2.16] — 2026-12-16

修复 720p ×2 插帧仍可见卡顿的两处槽位节奏缺陷：静态/大静态画面下周期性回退重复
源帧，以及跨源帧发布时丢弃未消费 mid 导致的相位跳变与偶发重复帧。

### 改动

- **静态全图挂起默认误启用（`rife.js`）**：旧实现无条件用静态判定武装
  `_fullStaticArmed`（`_noteFullStatic(skip)` 未校验模式），默认设置下静止或
  大静态区域画面也会进入「每 6 帧才生成一次」，而呈现侧仍按输出节拍抽槽 —— 槽位
  耗尽后每拍回退上一源帧，形成约每 0.25s 一次的周期性顿挫。现在仅
  `dataset.rifeStaticSkip='full'` 显式开启时才武装全图挂起，默认仍只保留单帧
  refine 静态早退（不丢生成、无顿挫）。
- **full 挂起期间保持槽位节奏（`video.js`）**：显式 full 模式下跳过的生成帧改为
  调用 `_reuseRifeSlotsForStatic()`，复用上一对 mid / 源帧纹理按当前相位规划补发
  槽位（仍每 6 帧生成一次刷新运动统计），不再让队列耗尽回退。
- **弹性槽位队列 + mid 输出双缓冲（`video.js`）**：发布新一对时保留全部未消费
  槽位（含 mid）而非只保留 source 槽，按 `_RIFE_SLOT_QUEUE_MAX=10` 限长，相位跨对
  连续、不再因新一对发布丢弃旧 mid 造成跳变或队列空窗；新一对生成前由
  `_pickRifeOutTexs()` 避开仍被待播槽位引用的 mid 纹理，必要时按需分配第二组
  4 张输出纹理（`_rifeOutTexs2`，仅发生 mid 跨对保留时占用，无冲突零额外显存），
  销毁/尺寸变化时一并延迟释放。
- **诊断**：无需新增字段；`rife.lateSlots` 与页面实测帧间隔可继续核对。

### 测试

- 新增 `tools/test/rife-presentation.test.js` 3 条（弹性槽位换组/无冲突零显存/
  两组冲突清队列；full 静态复用槽位与无 mid 时回退正常生成；源码锚点），单测 523/523 通过。
- 真扩展 720p 2×@60Hz 稳态 5s（AMD RDNA2，本地 24/25/30fps 素材）：回退重复帧
  F 由 251 / 2 / 80 → **0 / 0 / 0**，24fps 生成次数 22 → 122（全部源帧正常插帧），
  绘制 307 / 309 / 308 帧且每拍都有新内容（mid 245 / 283 / 154 张），
  `effMul` 2.5 / 2.4 / 2，`gpuMs` 9.0 / 9.1 / 5.0，errors/exceptions 0；
  显式 `dataset.rifeStaticSkip='full'` 下 30fps 跳过生成 40% 仍 F=0。

## [2.2.15] — 2026-12-16

RIFE 输出上限解耦（P0 + P1）：默认跟随实测屏幕刷新率，不再被固定 60fps 上限压住；
对齐抬升的有效倍率上限从 4× 放宽到 5×，120Hz 屏上 24/25fps 源也能对齐到 120fps，
并消除 120/144Hz 屏上 3×/4× 落在非整除分频（72/75/96/100）产生的周期性抖动。

### 改动

- **跟随屏幕刷新率（P0，`video.js`）**：新增设置 `rifeFollowRefresh`（默认 `true`）。
  有效帧率上限改由 `_rifeEffectiveMaxFps()` 给出：跟随时取实测呈现帧率（60Hz 屏
  仍为 60fps，120/144Hz 屏可达 120/144fps），采样未就绪前退回手动值兜底；关闭后
  使用手动 `rifeMaxFps`（范围扩到 30–240）。`_rifeFpsCapGate` 同步改走有效上限：
  60fps 源在 120Hz 屏上不再被旧默认 60 错误关闭；上限关闭期间跟随模式继续跑 rAF
  采样，呈现刷新率变化（上限抬高）时立即恢复插帧，不等 2s 迟滞；采样等待超过
  1.2s（后台无 rAF 等）退回手动上限，不永久停插帧。
- **对齐器放宽到 5× + 整除约束（P1，`video.js`）**：低侧对齐允许的有效倍率上限
  `4× → 5×`（每对最多 4 张 mid，复用现有输出纹理池）：120Hz 屏上 24fps×2/×3/×4
  → 60/120/120fps、25fps×2/×3/×4 → 60/120/120fps（4.8×）、30fps×3 → 120fps。
  跟随模式抬不上去时（如 144Hz 上 24fps×4=96 需 6×、25fps×4=100 需 5.76×）退回
  不高于原目标且能整除呈现的最大分频（96/100 → 72fps），避免 1.25/1.5 槽抖动；
  手动模式下限行为保持不变。
- **弹窗与文案**：帧插值板块新增「跟随屏幕刷新率」开关（默认开；开启时手动上限
  滑杆置灰并显示「自动（跟随刷新率）」），新增 `rifeFollowRefreshLabel/Desc`、
  `rifeFollowAutoValue` 双语键；README 帧插值条目同步。
- **诊断**：`readDiagnostics().rife` 已有 `presentFps/effMul/outFps/aligned/clamped`
  可直接核对跟随与对齐结果（无需新增字段）。

### 测试

- 新增 `tools/test/rife-presentation.test.js` 3 条（跟随刷新率 120Hz 60fps 源解锁
  120fps、24/25fps 对齐 5×/4.8×、144Hz 整除/回退、手动模式不变、呈现未就绪兜底、
  源码锚点）与 `tools/test/rife-fps-cap.test.js` 3 条（120Hz/60Hz 闸门、上限抬高
  立即恢复、采样等待超时退回手动、手动行为不变）；`settings.test.js` 更新上限
  240 / 默认 `rifeFollowRefresh=true` 与布尔白名单断言。单测 520/520 全过。

---

## [2.2.14] — 2026-12-16

RIFE 诊断补全（C3）：诊断面板「帧插值」一行现在直接给出适配器与能力、输入阶梯
/半速、GPU 占空比、输入重采样路径与每帧耗时、submit 次数、调优命中来源，用于
真机判断 GPU 利用率低到底卡在节拍（占空比）、输入拷贝还是调优回退。

### 诊断

- **设备与能力（`video.js` `readDiagnostics().rife`）**：新增 `adapter`（适配器描述，
  缺失时拼 vendor/architecture/device/deviceType）与 `features`（`shader-f16` /
  `subgroups` / `timestamp-query` 实际可用项）。
- **阶梯状态**：新增 `tier`（0/1/2 输入阶梯）与 `halfRate`（半速标志），降级/预热
  状态也带同一组补充字段。
- **占空比 `duty`**：按窗口累计 RIFE GPU 忙时（`_noteRifeGpuMs`）/窗口墙钟跨度，
  满 1s 输出百分比并滚动，窗口切换 >1s（暂停）自动忽略空档；换档/重置清空窗口。
- **输入取帧 `input` / `inputMs` / `inputCpuMs`**：`input` 仍为 `ext`/`copy`；
  `_rifeInputDraw` 每 4 帧用 timestamp-query 夹住重采样 pass 测 GPU 耗时（`inputMs`，
  设备不支持则 null）；主线程 `_copyVideoToRifeTex` 同步提交耗时进 16 条窗口
  （`inputCpuMs`）。探针资源 destroy 时释放。
- **submit 计数 `submits`**：`rife-rt.js` 生产生成路径（`recordMulti` / `runPair` /
  `runPairTimed` / `prepPair` / `runT`）累计 `{submits, pairs, phases}`，诊断给
  `rife/pairs/phases/perPair` 与输入 `input/inputFrames`（C1 合并单 submit 后
  `perPair` 应为 1）。
- **调优命中 `tune`**：`rife.js` 记录 `_tuneInfo`（`cache` 命中持久化缓存 / `fresh`
  首次调优 / `disabled` / `timeout` / `fail` / `invalid`，含参数描述与耗时），经
  `HdrRife.getRuntimeInfo(device, w, h)` 与 rt `stats` 一起透出诊断。
- **面板与本地化**：诊断行追加 `{mul}× → {fps}fps`、`呈现 {fps}fps`、`占空 {pct}%`、
  `输入 {path} {ms}ms`、`提交 {n}/对`、`tier/半速`、`调优 缓存/首次/禁用/超时/失败/无效`；
  新增 13 个键同步进 `zh_CN` / `en` locale（保留旧键与旧字段，旧内容脚本兼容）。

---

## [2.2.13] — 2026-12-16

RIFE 输入取帧去主线程 2D canvas（C2）：从 `<video>` 到 RIFE 输入纹理的转换改由
GPU 全屏三角重采样 pass 完成，不再经 `drawImage` 光栅化与 canvas 快照上传，也不
再有每帧的主线程像素缩放。

### 性能

- **GPU 重采样替代 canvas 中转（`shaders.js` `rifeInputShaderCode/Copy`）**：按内容
  区 `cw×ch` 归一 uv 并 clamp 到边缘，16 对齐补齐的行/列由 uv clamp 精确拉伸末行/
  末列（旧 canvas 路径的底部拷贝实测与末行最大差 217，新路径与末行完全一致）；
  `srcScale/srcOffset` 承接源可见区映射，external 补齐行裁切与主管线同口径。
- **两条输入路径（`video.js` `_copyVideoToRifeTex`）**：首选 `importExternalTexture`
  零拷贝源 → 重采样 pass；external 管线未就绪或 import 失败时退到 copy 路径
  （`copyExternalImageToTexture` 到源尺寸 staging 1:1 承接 + `texture_2d` 变体
  重采样），staging 按尺寸复用、旧纹理等队列静默后释放。参数 UBO 键控写入。
- **shared 按需编译（`shared-resources.js`）**：external / copy 两个精简 3 项绑定
  布局与管线，首次取帧触发异步编译（不阻塞主线程），单变体重试上限 2，销毁清理。
- **实测（同一帧重复 60 次，GPU 队列完成计时）**：720p 1:1 旧 canvas 0.62ms →
  external 0.24ms；1080p→720p 0.63 → 0.13ms；1440×1080→1440×1088 0.88 → 0.14ms，
  像素内容与旧 canvas 路径逐位一致（content max=0）。
- 诊断新增 `rife.input`（`ext` / `copy`），便于真机确认实际取帧路径。

### 兼容性 / 迁移

- 移除 RIFE 输入中转 canvas（`_rifeInputCanvasFor` / `_rifeInputCanvas*`）；旧两段式
  external copy（含底行拉伸拷贝）不再使用。真机重载扩展后即可生效。

---

## [2.2.12] — 2026-12-16

RIFE 多相位生成提交路径优化（GPU 占用/吞吐分析里的 C1）：把「一次 trunk + 每个
相位 head + 计时 resolve」从 2+N+1 次队列提交合并为**单次 submit**。

### 性能

- **多相位生成单次 submit（`rife-rt.js` `runPairMultiTimed` / `runPairMulti`）**：
  trunk 与全部相位 head 录进同一个 command encoder、一次 `queue.submit` 提交。
  2.5×/3×/4× 每对源帧的提交次数由 4–6 次降到 1 次，减少 Windows/D3D12 的
  提交边界与渲染进程↔GPU 进程往返，降低生成侧 CPU 占用与尾延迟。pass 级时间戳
  仍夹住 trunk 首 pass 与最后一个 head 的 pass，`gpuMs` 探针口径不变。
- **FiLM 参数按相位隔离**：每个相位持有独立参数缓冲 `filmBufs[phase]` 及对应
  绑定组（f16 融合 cb6 与非 f16 独立 film pass 两路），单次 submit 内各相位的
  `t` 互不覆盖；写入按 (相位, t) 缓存，不再依赖「每次 head 提交前重写共享
  `filmBuf`」的时序。
- 单相位路径（`runPair` / `runPairTimed` / `runT`）行为不变；数值门禁多相位等价
  `multi max=0.0/255 · timed max=0.0/255`，720p 性能回归与调优探针照常通过。

---

## [2.2.11] — 2026-12-16

修复帧混合（blend）重影与后台空跑：旧实现无条件把上一帧与当前帧 50/50 叠加，
镜头摇移/人物动作/字幕移动时整屏出现双影；且帧混合模式下仍会在后台执行完整
RIFE 生成，违背「零模型开销」。

### 性能与修复

- **运动自适应帧混合（`shaders.js` `videoFragment`）**：按逐像素前后帧差（RGB
  三通道最大绝对差）计算运动权重 `smoothstep(0.012, 0.05, diff)`：
  - 静态/低差异区域（diff → 0）：保留 `frameIndex`（默认 0.5）与上一帧混合，
    仅做轻量时域抑噪；
  - 运动边缘/镜头摇移/快速动作/切镜/首帧（diff ≥ 0.05）：权重取 1.0，只输出
    当前帧，彻底消除 50/50 交叉淡化造成的双影/重影；首帧也不再与未初始化的
    上一帧混黑；
  - 中间差异单调平滑过渡到当前帧，无突变闪烁。
- **帧混合不再后台生成 RIFE（`video.js` `_maybeGenerateRifeMid`）**：入口新增
  `frameInterpolation === 2` 守卫；blend(1)/off(0) 立即返回，不建 RIFE 纹理、
  不做拷贝与 trunk+head 推理，帧混合恢复为真正的零模型开销。
- 弹窗/中文/英文说明同步：blend 标注「运动/切镜区域自动取当前帧，避免叠帧重影」。

### 验收与工程

- 新增 `tools/test/frame-blend.test.js`（4 条）：着色器逐像素自适应公式与源码
  锚点、权重行为（静态 0.5 / 运动与首帧取当前帧 / 中间单调）、非 blend 模式
  不进入分支、帧混合不触发 RIFE 生成。单测 499/499 通过。
- 其余门禁（lint / wgsl / shader-parity / dual-output / probe-knobs /
  rife-contract / rife-parity / rife-tune / coverage / verify-baseline /
  baseline --check）全部通过；关闭帧插值（默认）基线仍为 0/48。

---

## [2.2.10] — 2026-12-16

修复 2× 档在 B 站等 24/25fps 源上的周期性顿挫：输出帧率低于实测呈现帧率且不能
整除呈现帧率时（24×2=48、25×2=50 在 60Hz 屏上），自动抬到不超过上限的最小整数
分频再呈现，让 2× 默认档在常见视频源上直接跑满 60fps 均匀节奏。

### 性能与修复

- **呈现节奏整数分频对齐（`_rifeUpdateTarget`）**：在 2.2.9 高侧钳制（输出高于
  呈现帧率 → 钳到呈现帧率）之后，补低侧对齐：当输出低于实测呈现帧率、且呈现帧率
  ÷ 输出不是整数（无法每帧均匀占整数个刷新周期）时，向上取「能整除呈现帧率、且
  ≤ `rifeMaxFps`、且有效倍率 ≤ 4×」的最小输出。典型结果：
  - 24fps × 2× 上限 60 @60Hz：48 → **60fps（mEff 2.5，每对 2 张 mid，槽位 2/3 交替）**
  - 25fps × 2× 上限 60 @60Hz：50 → **60fps（mEff 2.4，每对 2–3 张 mid）**
  - 30fps × 2× = 60、24fps × 2× 上限 30 = 30（整除）→ 保持原目标不动
  - 上限卡住（如 24fps×2 上限 50）或抬升需超过 4×（如 12fps×2 不会抬到 60）→
    保持原目标，上限优先
  - 新诊断字段 `rife.aligned` 标记是否发生分频对齐（与 `clamped` 高侧钳制区分）；
    `dataset.rifePresentClamp='0'` 同时关闭高侧钳制与低侧对齐，便于真机 A/B 对照
- **实测节奏（本地 720p，60Hz 无头 Chrome）**：
  - 24fps 2× 上限 60：修复前 48fps，逗留间隔呈 16.7×3 + 33.3ms 循环（4:5 抖动）；
    修复后稳态 60fps，全部间隔落在 16.4–16.9ms（p50 16.7ms），`effMul=2.5`、
    `aligned=true`，`gpuMs` 约 6.5–9.6ms/对
  - 25fps 2× 上限 60：修复前 50fps（5 帧占 6 拍，周期性 33ms 顿挫）；修复后稳态
    60fps，444 帧中 443 帧间隔 16.3–16.9ms，`effMul=2.4`，`gpuMs` 约 9.4–9.8ms/对
  - 30fps 2× 上限 60：行为不变（`effMul=2`、`aligned=false`、每拍 16.7ms 交替）
- **边界**：低侧对齐不改变高侧钳制、节流暂挂、源帧率达到上限自动关闭等既有路径；
  多相位生成/回退/逐位等价契约不变（`check-rife-parity` 仍为 0.0/255）。
- 倍率滑块说明文案同步（中/英）：补充「低于呈现帧率且不能整除时自动抬到最小整数
  分频」的说明。

### 验收与工程

- `tools/test/rife-presentation.test.js` 新增 1 条（2.2.10 目标）覆盖 24/25/30fps、
  整除保持、上限优先、120Hz、4× 上限、逃逸阀与 2.5× 相位序列，单测 495/495 通过。
- 其余门禁（lint / wgsl / shader-parity / dual-output / probe-knobs /
  rife-contract / rife-parity / rife-tune / coverage / verify-baseline /
  baseline --check）全部通过。

---

## [2.2.9] — 2026-12-16

按实际呈现节奏跳过无法上屏的相位，并补 HDR 主管线 GPU 计时归因：高倍率在低刷屏
上不再白算无法显示的中间帧，同时能看清「HDR 效果 vs RIFE」各自占多少 GPU。

### 新增

- **呈现节奏钳制（跳过无法上屏的相位）**：
  - 呈现循环每拍采样 rAF 间隔（最多 15 个）取中位数换算实测呈现帧率，吸附到常见
    标称刷新率（±3%，如 59.9fps → 60）；>120ms 的长间隔（后台节流/卡顿）丢弃
    窗口重采，避免误当低刷。
  - `_rifeUpdateTarget`：`outFps > 实测呈现帧率 × 1.03 + 0.5` 时钳到呈现帧率并
    重算 `mEff`，相位规划只保留能上屏的槽位。如 60Hz 屏上 30fps × 4× 上限 120
    → 有效 2× 单相位（不再生成 3 张 mid），输出仍稳 60fps。
  - 运行时逃逸阀 `document.documentElement.dataset.rifePresentClamp='0'` 可临时
    关闭钳制，用于真机 A/B 对照。
- **节流暂挂与自动恢复**：实测呈现帧率不高于源帧率（后台节流/低刷屏）时
  `_pauseRifeForPresent` 清空当前一对源帧与输出槽位、退回实时源帧；呈现循环
  保持运行继续采样，节奏恢复后下一轮自动解除。
- **HDR 主管线 GPU 计时（诊断归因）**：`_renderFrame` 用 `timestamp-query` 夹住
  render pass 起止，每 4 帧采样一次（`resolveQuerySet` + 读回，留最近 24 样本）；
  设备不支持或创建/读回失败时静默停用，不影响渲染。诊断顶部新增
  `mainGpuMs / mainGpuMsMax / mainGpuSamples`，`rife` 新增
  `presentFps / clamped / paused`；`destroy` 释放 querySet 与两个 buffer。

### 性能与修复

- 真机对比（720p，60Hz 屏，Chrome/AMD RDNA2）：HDR 主管线仅 0.3–0.4ms/帧，
  RIFE 每对 5–12ms；HDR 效果 + RIFE 同时开启时 RIFE 占总 GPU 耗时约 89%–94%，
  HDR 主管线因呈现帧率提高带来的增量占比 <6%。
- 跳过机制在 30fps × 4× 上限 120（60Hz 屏）下：RIFE 每秒耗时 369 → 177ms，
  总 GPU 占用 393 → 195 ms/s（约省 50%），`lateSlots` 203 → 2，screencast 60.0fps。
- 修复：呈现节奏波动导致 `mEff` 落在整数倍率边缘（如 1.997×）时相位规划多出
  无效相位的问题，改由标称刷新率吸附消除。

### 验收与工程

- `tools/test/rife-presentation.test.js` 新增 4 条（呈现节奏钳制与相位重算、
  暂挂/恢复、rAF 采样吸附、源码锚点），单测 494/494 通过。
- 真机 5 组对比诊断（HDR only / 2× / 4× 跳过开 / 4× 跳过关对照 / 24fps 4×）
  全部通过、零 GPU 报错/异常。
- 其余门禁（lint / wgsl / shader-parity / dual-output / probe-knobs /
  rife-contract / rife-tune / coverage / verify-baseline / baseline --check）
  全部通过；`check-rife-parity` 首跑遇共享 GPU 抖动（7.00ms 对 7.0ms 阈值），
  重跑 5.90ms 通过。

---

## [2.2.8] — 2026-12-16

整数倍率插帧 + 最高帧率上限：「倍率」决定每对源帧要插几步，`rifeMaxFps`
仍作输出帧率上限（`outFps = min(源帧率 × 倍率, 该值)`）；呈现调度改为按输出
周期抽槽，不再只靠源帧回调驱动。

### 新增

- **RIFE 插帧倍率（`rifeMultiplier`，2/3/4，默认 2）**：
  - 有效输出 `outFps = min(源帧率 × 倍率, rifeMaxFps)`，`mEff = outFps / 源帧率`
    （被上限钳制后可为小数，如 24fps × 3 = 60fps → 2.5×）。源帧率达到上限时
    仍由原上限闸门自动关闭插帧（保留原功能）。
  - 相位规划：每对源帧按 `1/mEff` 递推相位，落在 (0,1) 的相位各生成一张 mid，
    落在 1 的边界是源帧 B；余数 carry 跨 pair 延续，保证平均输出帧数 = outFps
    且相位均匀（2× → [.5, 源B]；3× → [.33, .67, 源B]；2.5× → 交替
    [.4, .8] / [.2, .6, 源B]）。
  - popup「帧插值」板块新增「RIFE 插帧倍率」滑块（关闭/非 rife 模式联动禁用），
    `rifeMaxFps` 文案更新为输出帧率上限口径；诊断 `rife` 新增
    `mul / effMul / outFps / phases / lateSlots`。
- **多相位一次生成（`rife-rt.js` / `rife.js`）**：新增 `runPairMulti` /
  `runPairMultiTimed`（trunk 与时间 t 无关，一次 trunk + 每相位一个 head）与
  `generateMids`；无多相位路径时回退 `prepPair + runT`，单相位回退 `runPair`。
- **抽槽呈现（`video.js`）**：RIFE 激活后由 rAF 按输出周期 `1000/outFps`
  消费输出槽位（相位 mid / 源帧 B / 上一对未消费的源帧槽），未到槽位不提交，
  描述符耗尽画延迟源帧兜底；落后超过 1.5 个周期对齐当前槽不补画；暂停/seek/
  切集产生 >250ms 间隙时整对作废重排。非整除节奏（如 24fps × 2 = 48fps 在
  60Hz 上）自然抽稀为 3:2 交错。

### 性能与修复

- 每渲染器自持 4 张 mid 输出纹理（`_rifeOutTexs`，首张沿用 `_rifeOutTex`）；
  源帧与各相位 mid 统一走 copy 布局绑定组并按纹理身份小缓存（≤8 项）；
  生成失败/降级/换源/停止/销毁路径同步清理槽位与多相位状态。
- GPU 探针 gpuMs 仍是「一对源帧整组输出」的总耗时，预算按源帧间隔口径比对
  （不按输出周期分摊，避免多相位被误判超预算而错误降级）。
- 修复：RIFE 生成失败时解除 prev 常驻（旧实现会一直画旧 prev 导致画面冻结）；
  降级/换源时重置呈现调度与延迟源帧绑定组。

### 验收与工程

- 新增/重写 `tools/test/rife-presentation.test.js`（10 条：目标表、相位规划、
  抽槽行为、纹理选择、rAF 续订、重置、源码锚点）；`rife-multivideo.test.js`
  补 `generateMids` 多相位与回退用例；`settings.test.js` 补倍率默认/范围/夹紧。
  单测 490/490 通过。
- `check-rife-parity` 新增多相位等价门禁：`runPairMulti` / `runPairMultiTimed`
  每个相位输出与单独 `prepPair + runT` 逐位一致（max = 0.0/255）。
- 真机诊断（本地 720p 30/24fps 8 场景 + B 站 24fps 4 场景 + popup 界面）
  全部通过、零 GPU 报错/异常：B 站 24fps 2×/上限 60 → 输出 48fps；3×/上限 60 →
  有效 2.5× 输出 60.0fps；2×/上限 30 → 输出 30fps。
- 其余门禁（lint / wgsl / shader-parity / dual-output / probe-knobs /
  rife-contract / rife-tune / coverage / verify-baseline / baseline --check）
  全部通过。

---

## [2.2.6] — 2026-12-15

真实站点验收修复：同一页面存在多个不同尺寸 `<video>`（主视频 + 预览/小窗，
B 站等站点常见）时，RIFE 全局单例运行时会互相替换/销毁对方的中间帧纹理，
Dawn 报「Destroyed texture used in a submit」风暴，10s 内超过 8 次后被熔断
回退帧混合。现改为多尺寸运行时缓存 + 每渲染器自持 mid 输出纹理。

### 修复

- **多视频/多尺寸 RIFE 共存（`rife.js` / `video.js`）**：
  - `HdrRife.ensureRT` 由全局唯一运行时改为按 `(device, 尺寸)` 缓存，最多同时
    保留 2 个实例（LRU，最旧实例等 `onSubmittedWorkDone` 队列静默后再销毁）；
    同键并发初始化按 flight 表单飞，不同尺寸可并行初始化且互不覆盖。
  - 中间帧输出纹理不再由 `HdrRife` 全局唯一 `_midTex` 复用：每个
    `VideoRenderer` 在 `_ensureRifeTextures` 自持 `_rifeOutTex`，经
    `generateMid(..., outTex)` 传入；未传时保持旧的 `ensureMidTex` 行为。
    `video.js` 尺寸变化/销毁时旧纹理等队列静默后统一释放，不再触发
    「Destroyed texture used in a submit」。
  - 新增回归单测 `tools/test/rife-multivideo.test.js`（6 条：双尺寸并存不互相
    销毁、同键单飞、LRU 淘汰、outTex 优先/回退、源码锚点）。
- **真实站点验收（B 站公开视频页 + 本地双视频回归）**：全新 profile 首次
  调优选 v4/s2 v4 → 生效；同 profile 热启动命中缓存；640×360 + 360×360 双视频
  同时插帧均生效、无 GPU uncaptured error/熔断；重载后 40×23 与 23×23 两个
  网格均命中缓存。15/15 PASS。

---

## [2.2.5] — 2026-12-15

RIFE conv0b（stride-2 3×3，48→96）内核 v4 优化：套用 convblock v4 的思路 ——
输入 tile 对齐到源偶数列并按 `vec2<f16>` 整对、行结构化装载，窗口每行 3 对，
权重改为 `array<vec4<f32>>` 全局预取（不依赖 subgroups）。输出与旧内核逐位
一致；720p 网格单 conv0b 0.317 → 0.081ms（约 -74%），门禁口径单 mid 吞吐
4.15 → 1.5ms（约 -64%）。

### 性能

- **conv0b v4 内核（`wgslConvRBs2V4`）**：
  - 输入 tile 起点左移到 2×ox0-2（对齐源偶数列），绑定 `array<vec2<f16>>`
    整对读取；行结构化 staging（线程固定 pair 列、按行循环）消除逐元素
    div/mod 与边界分支，列填充把 64 线程利用率提到 60/64。
  - 窗口每行 3 对 → 5 列 f32 寄存器；权重打包为 `array<vec4<f32>>`
    （布局同 `wgslPackW4V(C1, C2)`），按 `hoist` = all / ky / tap 三档预取，
    同地址按 L1 合并广播。
  - 每线程 2×2 输出 × COC 通道，累加顺序 (s, ci, ky, kx) 不变，与旧
    `wgslConvRBs2`（w4/f16）逐位一致：720p 0/345600、480p 0/155520、
    1088p 0/783360 字节差异。
  - 隔离微基准（GPU 时间戳，9 轮中位）：720p 0.317 → **0.081ms（-74%）**，
    480p 0.277 → 0.066ms（-76%），1088p 0.657 → 0.162ms（-75%；对比最优
    旧形状 coc16/w4 0.469ms 仍 -65%）。
- **调优器 s2 扫描**：新增 v4 变体族（coc8 slab6 all/ky/tap、coc16 ky、
  16×4 几何），传统 `{coc,w4}` 形状保留为兜底；s2 扫描补时钟预热 + 复测
  取 min（修复冷时钟下把 8×8/all 误判输给 16×4 的问题）。
- **生产接入**：`createRT` 在 `convTune.s2.v4` 时用 `wgslPackW4V(C1, C2)`
  打包 conv0b 权重并改用 `wgslConvRBs2V4`；网格按 tune 的 wgx/wgy/coc 计算；
  `rife.js` 校验 s2 v4 条目（shared 上限、wg 范围、hoist 取值），
  `CONV_TUNE_VERSION` 2→3 使旧缓存失效重调一次。

### 工程

- 单测 `tools/test/rife-autotune.test.js` 更新到 v3 缓存 / s2 v4 返回形状，
  新增「s2 v4 超 shared 丢弃 / wg/hoist 越界丢弃 / 旧 {coc,w4} 兼容」断言
  （该文件共 12 条）。
- 门禁 `check-rife-tune` 通过：冷启动 6.3s → 热启动 0.7s，mid 逐字节一致，
  720p 单 mid 吞吐 tuned 1.5ms vs default 4.15ms（-64%）。
- 微基准脚本与数据在工作区 `.workbuddy/conv-opt-s2/`（未入仓）。

---

## [2.2.4] — 2026-12-15

RIFE 帧率上限自动关闭插帧：源帧率达到「RIFE 最高帧率」（默认 60fps）时
真正关闭 RIFE 并退回原始帧渲染，而不是仅跳过生成。旧版命中上限后残留的
mid 仍被渲染路径继续当作插值帧使用（画面冻结），在途生成回来还会写回；
且起播第一秒帧率未知时仍会先生成 mid（首次会白跑一次数秒调优）。

### 修复

- **60fps 源自动关闭 RIFE 插帧**（`src/content/video.js`）：
  - 进入判定用当前窗口最小 mediaTime 差值提前估帧率（`_estimateSrcFps`），
    `≥ rifeMaxFps` 即关闭：`_closeRifeForFpsCap` 清 mid / 绑定组 / prev、
    递增 `_rifeEpoch` 使在途 `generateMid` 结果作废（`.then` 里比对）；
    渲染侧下一帧自然退回原帧。日志：
    `RIFE 已自动关闭：源帧率 60fps ≥ 上限 60fps（不插帧）`。
  - 起播先攒够 3 个 media 差值样本再启动 RIFE（`_mediaSamples`）：避免接管
    瞬间隔帧回调把 60fps 误判成 30fps 而白跑调优；60fps 源起播几帧即关闭，
    全程不触发调优，也不占用 RIFE runtime。
  - 恢复只看每 1s 窗口实测的 `_srcFps`，且须连续 2s 低于 `上限-5`（迟滞）：
    窗口内瞬时估计偏低或单个掉帧窗口不触发恢复，消除 60fps 源「关→开→关」
    的抖动；恢复日志 `RIFE 恢复插帧：源帧率 30fps 低于上限 60fps`。
  - 换源重置 `_srcFps` / `_mediaSamples`（新片源重新判定）；诊断
    `rife.capped` 上报触发关闭时的实测源帧率。

### 工程

- 新增单测 `tools/test/rife-fps-cap.test.js`（10 条：vm 沙箱真跑
  闸门/关闭/恢复方法，覆盖起播 60fps、30fps 不误伤、迟滞与 2s 持续恢复、
  上限 30 边界、测量空窗、上限缺失、源码锚点）。
- 真机验收（有头 Chrome + 未打包扩展，ffmpeg 由 sdr.mp4 生成
  1920×1080@60fps 测试素材，14/14 通过）：60fps 起播即关闭且不调优；
  30fps 正常插帧；同一 `<video>` 元素换源 30→60→30 关闭/恢复均生效。

---

## [2.2.3] — 2026-12-15

RIFE convblock 内核第二轮优化（路线图第 4 条）：新 v4 内核（对齐 pair
staging + vec4 权重预取 + 4 路展开）经自动调优接入生产。本机 80×45 网格
单 convblock 0.1837 → 0.1125ms（-39%），8 层合计省约 0.57ms/中间帧；
mid 输出与旧内核逐字节一致（0/3,686,400 字节差异）；门禁口径单 mid 吞吐
tuned 1.9ms vs 默认内核 4.3ms（约 -56%）。调优缓存版本升至 v2（旧条目
自动失效重调一次）。

### 性能

- **convblock v4 内核（`wgslConvRBV4`）**：微基准消融显示旧 tuned 内核里
  纯 FMA 只占约 1/3，tile staging/同步与权重加载才是大头（staging 约
  90µs）。v4 保留每线程 2×2 像素 × 4 输出通道与累加顺序（ci → ky → kx，
  逐位等价），三处改动：
  - 输入 tile 改为行结构化 staging：tile 起点左移 2 列对齐源偶数列，按
    `vec2<f16>` 整对读取（绑定 `array<vec2<f16>>`），消除逐元素除模与
    边界分支；列填充提高线程参与度；slab 整除 CI 时 staging 按 4 路展开
    （先发 4 个独立 load 再 store）。staging 耗时 90µs → 19µs 量级。
  - 权重 init 时打包为 `array<vec4<f32>>`（`wgslPackW4V`，值仍是
    f32(f16(w)) 逐位同值），内核一次 128-bit 读并把 9 个 tap 权重外提
    预取；同地址广播由 L1 合并，**不再依赖 subgroups 特性**。
  - 窗口按对齐 pair 读 3 对/行（原 2 对，前对 .y / 中对 .x、.y / 后对 .x）。
- 调优器 `tuneConvRB` 增补 v4 变体族（16×8/slab12、8×8/slab16、
  16×4/slab12，逐卡实测选择；结果形如 `{v4:true, coc:4, slab, wgx, wgy, s2}`）；
  `rife.js` 校验 v4 条目（shared 上限、co%4），`CONV_TUNE_VERSION` 1→2
  使旧缓存整体失效并重调一次。
- 调优测量稳健性：编译后先热身时钟，全部变体复测一轮取 min —— 单次
  30-dispatch 采样在时钟波动下曾让 16×8 / 8×8 排序翻转（二者实测仅差 ~2%）。

### 工程

- 单测 `tools/test/rife-autotune.test.js` 更新到 v2 缓存 / v4 返回形状，
  新增「v4 条目 shared 超限丢弃」「无 subgroups 设备保留 v4」「v1 缓存失效」
  3 条断言（该文件共 13 条）。
- 门禁 `check-rife-tune.js` 探针口径上限放宽为 tuned×2.5（积压 kernel
  是满负载 ALU，跑完可能降频；关键判据仍是 gpuMs ≪ 积压且墙钟包含积压）。
- 内核微基准（消融/候选对比/逐位比对）脚本与原始数据放在工作区
  `.workbuddy/conv-opt/`（未入仓）。

---

## [2.2.2] — 2026-12-15

RIFE 两项收尾：卷积内核自动调优接入生产（吞吐约 -40%，画质逐字节不变）；
GPU 耗时探针与性能剖析工具改用 pass 级时间戳（只量 RIFE 自身，真机日志与
档位判定不再被队列积压/同步往返污染）。

### 性能

- **卷积内核自动调优（convTune）接入生产**：`controller._requestDevice` 按
  适配器能力追加 `subgroups` 与 `timestamp-query`；`rife.js` 在 `ensureRT`
  创建 RT 前调用 `tuneConvRB`（实测 w4 / v2 / sg / 宽 workgroup / coc / slab
  变体），把最快配置传给 `createRT`。本机 RX 6800 XT 720p 单 mid 吞吐
  **4.2 → 2.5ms（约 -40%）**，输出与默认内核逐字节一致（3,686,400 字节 0 差异）。
- 调优结果按 `(vendor:architecture|模型通道|w16×h16)` 写入
  `chrome.storage.local`（最多保留 8 条，淘汰最旧）：首次约 5s，之后新会话
  命中缓存零等待（实测 5.5s → 0.7s）；缓存条目逐字段校验（shared 内存
  ≤16KB、coc 整除通道数、无 subgroups 设备自动降级 sg），坏条目丢弃重调。
- 调优失败/超时（默认 15s，`dataset.rifeTuneTimeout` 可覆盖）回退默认内核，
  不阻塞 RIFE 启动；`dataset.rifeTune='0'` 可禁用调优。
- **GPU 耗时探针口径修正**：`createRT` 新增 `runPairTimed` —— 与 `runPair`
  同一 submit，用 pass 级时间戳夹住 RIFE 自己的 compute pass（trunk 起 →
  head 止）随队列读回；`generateMid` 的 `done` 优先解析为时间戳差值，墙钟
  `onSubmittedWorkDone - t0` 仅作无时间戳/读回失败时兜底（`dataset.rifeGpuProbe='wall'`
  可强制旧口径对比）。旧探针把同帧主管线、输入中转、队列积压与同步唤醒往返
  都算进来（实测积压 20.43ms 时旧墙钟 29.2ms，新探针 2.105ms），会把正常的
  RIFE 误判超预算而假降档到 480p/360p 甚至帧混合。

### 工程

- 新增门禁 `tools/check-rife-tune.js`（`npm run rife:tune`，挂入 `check` 链）：
  无头 Chrome 加载真实 `rife.js` 验证「首次调优 → 持久化 → 二次命中缓存 →
  数值等价（max ≤ 2/255）→ 吞吐不劣化 → 积压下探针 gpuMs 只含 RIFE 自身
  （且 runPairTimed 输出与 runPair 逐像素一致）」。
- 新增单测 `tools/test/rife-autotune.test.js`（调优接线 10 条）与
  `tools/test/rife-timing.test.js`（探针口径 5 条：时间戳优先/回退墙钟/旧
  runtime/逃逸阀/源码锚点）。
- `tools/profile-rife.js` 重写口径：`requestDevice` 申请 `timestamp-query`
  （旧版没申请导致 `tsOK` 恒 false、一直走有缺陷的墙钟缩放法）；输出 GPU 忙时
  （pass 时间戳）/ 吞吐 / 墙钟三口径 + 逐 pass 分解，删掉「dispatch 提交开销
  主导」误判文案；`--check` 阈值优先用 GPU 忙时（无时间戳退回吞吐，默认 7.0ms）。
- `tuneConvRB` 增加 `shouldStop` 中止回调（chunk 边界检查、finally 释放缓冲）；
  顺手修正 `recordHead` 非 tfact 分支把 dispatch 记在已结束 pass 上的笔误
  （当前 tfact 权重不走该路径）；eslint 为 `tools/perf-retest/page*.js`
  （内联进页面的浏览器脚本）单独声明环境。

## [2.2.1] — 2026-12-15

弹窗信息架构微调：帧插值从折叠的高级设置里拎出来，紧跟「取帧方式」常驻显示。
仅界面位置变化，渲染与功能行为零改动（沿用 2.2.0 的 48 张基线）。

### 界面

- **帧插值升为常驻板块**：此前藏在高级设置面板深处（展开后还要滚过系统参考 /
  HDR 源 / 输出 / 基础参数 / 观感增强 / 色调曲线 / 画质增强才能看到）；现在位于
  「取帧方式」下方、高级设置按钮之前。帧插值模式（关闭 / 帧混合 / RIFE）、
  「RIFE 降至 720p」「RIFE 最高帧率」随板块一起拎出，标题复用「帧插值」。

### 工程

- 清除 `src/content/rife.js` 中 `ensureRT` 的未使用局部变量 `prevDevice`
  （2.2.0 遗留的 ESLint `no-unused-vars` 报错，死变量移除，无行为影响）。

## [2.2.0] — 2026-12-15

RIFE 帧插值的稳定性与性能收尾：真机暴露的三类故障（HDR 源色彩域错配、
分辨率切换残留、GPU 错误风暴刷屏）全部收口；静态场景整链早退 + 4K 输入
上限让插帧开销再降一档。画质默认档保持逐位零变化（48 张基线 0 差异）。

### 修复

- **HDR 源不再尝试 RIFE**：中间帧纹理是 SDR 内容而拷贝管线按 HDR 解码，
  颜色域错配会让插帧画面整体偏色；现在 HDR 源直接回退帧混合。
- 分辨率切换后 RIFE 中间帧纹理残留旧尺寸：纹理与运行实例改为按
  「设备 + 尺寸」键控，切换即重建；初始化失败不再把整个会话锁死
  （30s 退避后自动重试）。
- GPU 持续报未捕获错误（10s 内 >8 次）时自动暂停插帧并回退帧混合，
  恢复后重新探测 —— 不再每帧失败刷屏。
- 修复发布后真机假降级：`_srcFps` 每个 1s 窗口才刷新，RIFE 刚生效时恒为 0，
  旧逻辑拿 0 当 1fps 且「0 < 45 不适用半速」直接把正常生成降级到帧混合；
  现在帧率先用回调率兜底、测量未就绪时不决策，且低帧率源（<45fps）按真实
  帧间隔判定 —— 30fps 源 21ms 的生成装得进 33ms 帧间隔，不再误降级。
- 慢 GPU 自适应输入阶梯：生成耗时超帧预算时输入分辨率逐级下降
  （720p → 480p → 360p，像素数 44%/20%），最后一级仍装不进才降级到帧混合 ——
  30fps 源 720p 生成 53.8ms 的机器由此得到可用的 480p 插帧，而不是整段放弃；
  余量充足时逐级升回，换设置/换源自动复位。
- 修复降档后画面异常（宽高比失真）：480p 档纹理 16 对齐宽 864 而内容宽
  853，整幅拷贝把源图横向拉伸 1.25% baked 进纹理 —— 现在 external 拷贝
  落内容区（853×480），UV 按内容/纹理双轴修正，画面比例严格保持源宽高比。
- UV 修正改为每帧应用（不再挂在布局函数）：布局只在画布尺寸变化时重跑，
  tier 升降不触发 —— 旧实现 UV 停在旧档系数，升回 720p 后画面横向压缩
  + 偏移；现在 uniform 更新时按当前档位立即生效。
- 诊断增强：`dataset.rifeDump='1'` 转储同时输出 mid（红框）与 RIFE 输入
  纹理（蓝框），几何日志补源尺寸与 tier —— 定位「画面裁剪」在哪一级。
  输入纹理补 COPY_SRC usage（此前蓝框转储因缺它静默失败）。红蓝框
  左右并排（红靠右、蓝左移），不再互相遮挡。新增绿框：2D canvas 直绘
  video（绕开 WebGPU 拷贝路径）—— 定位「裁剪」是否在 GPU 拷贝层级。
- RIFE 输入拷贝改走 canvas 中转（真机取证：绿框完整而蓝框裁剪 ——
  WebGPU 的 video→texture 拷贝会应用视频裁剪元数据 cleanAperture，
  2D drawImage 不应用；中转 canvas 与用户所见逐像素一致，canvas 不可用
  时落回 video 直拷）。
- 静态场景早退改为迟滞进入（连续 2 帧静态判定才跳过 refine），
  消除静止片头误判导致的单帧闪动。

### 性能

- 静态场景早退扩展到稀疏 refine 整链跳过：静止内容生成开销再降
  （本机 720p 实测 48.4 → 4.9ms）。
- 静态运动探针每 2 帧采样一次，读回开销减半。
- 2K/4K 源强制 720p 插帧输入（此前关闭降采样时每帧 33MB 拷贝），
  `rifeDownscale` 开关只影响 1080p 档。
- 生成不再每帧等待 GPU 完成：提交与完成重叠，帧时探针改在完成回调记账。
- （可选）`data-rife-static-skip="full"` 静态全图挂起：连续 10 帧静止
  判定后整链跳过、沿用上一中间帧；内容动起来立即恢复。

### 工程

- 新增 texture 路径质量门禁 `tools/check-rife-parity.js`（A/B 数值、
  时序确定性、静态 PSNR、闪烁检测、显存往返、性能阈值）与
  `profile-rife.js --check` CI 阈值，纳入 `npm run check` 链。

## [2.1.0] — 2026-12-14

对标桌面播放器（mpv + libplacebo）的画质短板：缩放锐度、色域准确度、色调映射
可选性逐项补齐；新增可选帧插值。默认档全部保持逐位零变化（48 张基线 0 差异）。

### 新功能

- **高精度缩放**（`scaleAlgorithm`）：在缩放倍率 ≥2.5 时可选 `lanczos`
  （Mitchell-Netravali 3×3 权重，4K→1080p 高频细节保留更好）或 `bicubic`
  （Catmull-Rom 权重）；默认仍为 `box`。
- **色域映射**（`gamutMapping`）：BT.2020 等广色域源在输出前收敛到目标色域。
  `clip` 等比缩放保持色相，`compress` 软压缩让边界导数连续、过渡更平滑；
  默认关闭。
- **色调映射曲线族**（`toneMappingCurve`）：在既有 BT.2446a 之外新增
  `bt2394`（高光更保守）与 `aces`（filmic 响应）；默认仍为 BT.2446a。
  每种曲线有独立基线（`tools/baseline/curve-bt2394`、`curve-aces`）。
- **帧插值**（`frameInterpolation`）：`blend` 帧混合（零额外模型，开销最低）
  或 `rife` RIFE v7-small 神经插帧（WebGPU compute，模型约 2.8MB）。需要
  Chrome 121+ 的 `shader-f16`；核显/低功耗 GPU、分辨率不满足 16 对齐、
  GPU 耗时连续超「帧预算 × 0.8」（上限 16ms，先切半速隔帧生成、再降帧混合）
  时自动降级。默认关闭。

### 修复

- 缩放算法 / 色域映射 / 帧插值三个选择项在弹窗里改动后不生效：存储与渲染端
  统一为下标数字（0/1/2），弹窗只负责 option 字符串与下标换算。
- 帧插值关闭时，external 零拷贝路径在创建绑定组时绑定空的上一帧纹理，
  会导致该路径渲染失败；改为与其它路径一致的兜底纹理。
- RIFE 帧时探针改为按「提交 → GPU 完成」计时；此前读取的是不存在的返回值，
  自动降级永不触发。
- 帧插值输入与取帧路径解耦（直接从 `<video>` 取 prev/curr 双纹理乒乓），
  不再只在使用 2D 快照/直拷路径时可用；并修正 prev 与 curr 为同一帧的问题。

---

## [2.0.0] — 2026-12-13

产品定位转向「在线 SDR 观感增强」：把平台免费下发的 SDR 流重塑为类 HDR
会员级观感（暗部通透、对比立体、色彩饱满、高光保留）。真 HDR 片源只做
不破坏的保底路径。架构保持、渐进重构、能力叠加；默认档仍逐位零变化。

### 新功能

- **iframe 视频接管**（`manifest.all_frames`）：扩展接管主 frame 与 iframe
  内的视频；service worker 做跨 frame 全局显存预算协调（512MB 上限，
  申请/归还配额，渲染器销毁自动归还，中继故障回退本地预算）。
- **观感增强曲线族**（分段 PQ-delta 映射线，阶段 2 落地）：SDR 源在 PQ
  增量空间做 3 段线性映射（暗部提亮、纯黑锚定、≥40% 恒等），叠加环境
  亮度自适应与时间平滑迟滞；默认预设「会员级观感」开箱即用。

### 重构

- renderers.js（141KB）拆分为 video.js / image.js / base.js；popup 按
  功能域重组。纯搬迁，行为不变，48 张基线零差异。

---

## [1.6.0] — 2026-12-05

性能优化方案第一、二阶段落地：绿条检测不再阻塞主线程，三处重复开销消除，
新增弱机自适应降档。渲染主路径未动 —— 48 张基线 0 差异。

### 新功能

- **弱机自适应降档**（`performance.autoDegrade`，默认开）：按秒窗统计帧预算，
  超预算 60% 连续 3 窗降一档（renderScale 0.85 → 0.75 → 双通道关 →
  deband 关 → CAS 关），连续 10 窗预算富余 35% 升一档，2s 冷却防抖动，
  首次降档浅拷贝设置不污染用户配置；换源/改设置即复位。诊断面板有
  `autoDegrade` 读数。

### 性能

- **绿条检测延迟到空闲**（P1-1）：HDR 源（`hdrMode !== 0`）直接跳过绿条检测；
  SDR 源改为 `requestIdleCallback`（2s 超时兜底），不再与首帧渲染抢主线程。
- **srcKey 缓存**（P2-1）：视频源 key 只在换源时算一次，`_syncAutoTuneEvidence`
  / `_syncNoiseProbe` / `_syncSourceState` 三处共享。
- **resize 事件合并**（P2-2）：ResizeObserver 与 video resize handler 走
  `_resizePending` + 单 rAF 批处理，连续尺寸变化只触发一次 `_updateCanvasSize`。
- **SW 设置缓存**（P2-3）：service worker `getSettings()` 走内存缓存，
  `saveSettings` 与 `onChanged` 监听里失效，消除每条消息的 `chrome.storage` 读。

---

## [1.5.1] — 2026-12-05

1.5.0 的后续三项工程优化。渲染主路径未动 —— 48 张基线 0 差异。

### 工程

- **尺寸 helper 命名统一**：`_nijiSourceWH()` → `_sourceSize()`，返回
  `{width, height}` 与 `_getTargetSize` 同口径，三个消费者不再做 w↔width
  解构映射。
- **探针管线改异步编译**：校准/噪声两个探针 getter 抽出去重构建器
  `_buildProbePipeline`（`createPipelineCheckedAsync` + Promise 缓存 +
  一次重试额度，与主管线同纪律）—— setup 预建与 T+10s 首探都不再在
  渲染主线程同步编译。
- **p90 上界面**：诊断行带 p90 读数时显示「源噪声 x（p90 y）→ 去噪 z」，
  新增 locale 键 `denoiseAutoAppliedP90`（中英各一），无读数回退旧模板。

---

## [1.5.0] — 2026-12-05

画质能力两连发：**B1 前置去噪**（deband 之前的 8 环彩色双边 + 幅度门控）
与 **D1 v2 感知驱动调参**（噪声探针 → denoise.strength 迟滞决策），外加两轮
全量代码审查的收口修复。渲染主路径未动 —— 48 张基线 0 差异。

### 新功能

- **前置去噪（B1，默认关）**：在 deband 之前插入 8 环彩色双边滤波，
  幅度门控只压「环样本极差」落在噪声区间的平坦区交流 —— 硬边与真实细节
  不进滤波器，从源头掐掉 deband 在噪声上的伪影。强度 0~1，popup 分层控件
  可调，诊断面板有读数。
- **噪声探针（D1 v2 感知通道）**：32×32 tile、3×3 luma MAD 度量写入
  rgba16float 回读，median + p90 双统计量，5s 节流 + 迟滞状态（hi/lo 连击）。
  决策只用噪声分，MSE/跨源码率不可见的场景（v1 盲区）现在有独立信号。
- **自动调参 v2**：denoise.strength 进入可写白名单（只收紧方向），
  连续 2 次低于 lo 释放回默认；换源清零连击；用户手动关闭去噪时
  strength 免疫（总开关不在白名单，自动调参从不写它）。

### 修复

- **噪声探针此前在真机上从未成功过**：探针绑定组只给了 3 项而主 layout
  有 5 条，WebGPU 立即校验失败（`Number of entries (3) did not match the
  expected number of entries (5)`）后被 catch 成「单次失败」。补齐 3/4 槽位。
- **p90 死在诊断边界**：渲染器算好并上报的 p90 被 controller 按字段白名单
  丢弃 —— 而 median 与 p90 的差距正是「整帧均匀噪声」与「字幕/台标局部
  污染」的唯一区分手段。改为整体转发。
- **sampler 生命周期按规范纠正**：GPUSampler 没有 destroy()（实测
  Chrome/D3D11），此前的 try-destroy 是被 catch 吞掉的空转；改为置空引用，
  与 tone-lut.destroy() 既有范式一致。
- **滑块碰一下就改设置**、弹窗轮询乱序覆盖、HDR 源探测失败永久误判等
  —— 见 1.3.33 与本轮回归确认。

### 工程

- 三处重复收敛：`videoSrcKey()` / `isVideoPlaying()`（utils.js）、
  `_nijiSourceWH()`（renderers）；探针 tile 边长统一 `NOISE_PROBE_TILE`。
- 守卫测试：绑定组 5 条目、tile 常量 H/W 双锁、sampler.destroy 禁回退。

---

## [1.3.33] — 2026-12-03

本版是四轮全量代码审查的收口：**20 项缺陷修复**（高 1 + 中 4 + 低 6 之外，
还含第一轮的高/中 15 项与工具假绿治理）。渲染主路径未动 —— 探针 uniform
下标修复只影响诊断通道，48 张基线 0 差异。用户可感知的修复集中在三处：

### 修复

- **HDR 源不再被「一次瞬时探测失败」永久误判为 SDR**：探测结果此前无条件
  缓存，解码器抖一下失败，后续每次都读缓存失败结论，HDR 视频丢掉 PQ/HLG
  专线。现在失败不缓存，下次事件重试。
- **滑块不再「碰一下就改掉你的设置」**：目标白点（1.40）与高光上限（1.5）
  在 SDR 屏 / 余量不足时，弹窗会把显示值收敛（1.25 / 1.3）并写回存储 ——
  用户只是碰了一下滑块，原始设定就被永久覆盖，且读数显示「已收敛」掩盖
  了数据丢失。现在写回按存储域夹紧，渲染端照旧收敛，存储保存用户意图。
- **弹窗状态轮询不再乱序覆盖**：init 与轮询循环重叠发起的状态查询，晚到的
  旧响应会覆盖新状态。加请求代次守卫，旧响应/旧超时一律丢弃。
- **HDR 源切「跳过」时已有渲染器现在会销毁**：此前只对新建渲染器生效，
  正在增强的 HDR 视频切到跳过后仍被接管。
- **图片渲染器的 fetch 竞态**：新渲染请求被旧 fetch 失败吞掉后不再补渲染，
  表现为改了设置画面不动。
- **设置迁移的读改写脱离串行队列**：并发保存时后写的旧快照可覆盖新值。

### 工程

- **三处工具假绿治理**：`verify-baseline` 的 gate 失败不影响退出码；
  `probe-knobs` 探测失败仍退出 0；`baseline` 的噪声判据测试自写简化版
  判据（`v>2`）而生产代码是另一套 —— 现导出真实判据供测试用。
- **诊断面板**：分层控件按实测 `hdrMode` 解禁（此前 SDR 源 + auto 模式被
  误置灰，看起来像「改了没生效」）；面板四处自相矛盾文案与失败归因补齐。
- **死代码清理**：legacy 色调曲线与四个 uniform 字段、金字塔遗留的
  5/6/7 绑定与 1×1 dummy 纹理、两套重复的 Chrome 驱动（抽成共享样板）、
  「HDR 源是否接管」三处判据收敛为一处。
- `fetchStatus` 内 11 处重复的 typeof 判空收敛到函数入口（行为不变）。
- 全套 271 项测试通过，行为覆盖率护栏按整套件统计。

---

## [1.3.32] — 2026-12-02

本版**没有渲染改动**：着色器与画质管线与 1.3.31 相同，48 张基线 0 差异。变更集中在
界面文案与工程门禁 —— 前者让「看到闪烁该改哪个设置」有据可循，后者堵上两个会让
问题长期隐形的结构缺口。

### 界面

- **取帧提示补上「逐帧闪烁」**：默认 `capturePath` 是 `auto`，常规源直接走 external
  零拷贝，而那正是硬件色度上采样放大 4:2:0 误差、在高对比边缘产生逐帧亮点闪耀的
  路径。界面上唯一的提示此前只讲「顶部绿色横条」，用户看到闪烁时无从对应。
  现在症状写成「逐帧亮点闪烁（高对比边缘最明显）或顶部绿色横条」，键名随之从
  `capturePathGreenBandHint` 改为 `capturePathHint`。
- 快照说明、自动模式推荐语、推荐对话框共四处同步补上闪烁，避免只在主卡片说清楚、
  到弹窗又退回只说绿边。**纯文案**：默认值未改，渲染路径未动。

### 工程

- **门禁统一**：新增 `npm run check:node`（lint + test + verify），`npm run check`
  改为 `check:node` 加四个 GPU 环节，CI 只调 `check:node`。此前 CI 与本地 check
  是两份独立定义，往 check 里加环节时 CI 不会跟 —— `npm run verify` 启动即崩却
  一路绿灯，正是这个结构造成的。
- **行为覆盖率改按整套件统计**：此前只数 `settings.test.js`，`pack.test.js` 与
  `verify.test.js` 的用例完全在监管之外。现按 `tools/test/*.test.js` 全部统计，
  并加绝对数下限，删标题凑比例不再可行。全套 247 项通过。
- **README 补齐**：命令段从 4 个扩到 12 个 npm script；「四类验证脚本」换成 8 行
  工具表（用途 + 失败条件）；写清 `check` 与 `check:node` 的关系。新增 3 条文档
  护栏（script 必须出现在 README、`tools/` 脚本必须进表、表里不许有幽灵脚本）。
- **`ARCHIVE.md` 整篇重写**：原版是归档前快照，几次发版后版本号、测试数、基线张数、
  甚至「不删除任何文件」都与事实相反。新版只写流程与不变量，状态数字一律指向
  `manifest.json` / `current.json` / `INDEX.json`。
- `npm run verify` 的跳过逻辑补 3 条行为测试（缺失对照组跳过、矩阵取交集、
  只剩一个版本时明确报错）。

---

## [1.3.31] — 2026-12-02

本版**没有运行时改动**：`src/` 下的扩展代码与 1.3.30 逐字节相同（21 个商店包文件
忽略行尾后全部一致），48 张画质基线 0 差异。发版是为了让「版本号 = 源码树 = 归档
单元」重新对齐 —— `v1.3.30` 的 tag 停在 `3f7485d`，之后又落了 5 个提交。

### 工程

- **修复 `npm run verify`**：`tools/verify-baseline.js` 硬编码依赖已删除的
  `1.3.17` / `1.3.19` / `1.3.22` 三个基线目录，启动即抛「基线不存在」。现在缺失的
  对照组跳过并在报告里单列，差异矩阵按各版本场景的交集取值。
- **商店包改由仓库生成**：新增 `tools/pack.js` 与 `npm run pack`，包名跟随
  `manifest.version`；打包前校验清单文件存在、`popup.html` 引用的本地资源都在包内
  —— 商店包缺文件在本地看不出来，装上去才白屏。
- **测试**：版本一致性断言（`manifest` = `package` = `CHANGELOG`）、商店包清单
  5 条护栏、源码锚点助手 `fnAt`（函数改名会点名报错，而不是在空串上静默通过）。
- **CI**：`.github/workflows/check.yml` 跑纯 Node 门禁（lint + 测试 + verify），
  需要 GPU 的环节仍留在本地 `npm run check`。
- 删除 5 个过期画质基线目录（`1.3.17` / `1.3.19` / `1.3.21` / `1.3.22` /
  `1.3.24-preA`，共 245 个文件），`tools/baseline/` 从 4.9 MB 降到 2.8 MB。

---

## [1.3.30] — 2026-12-02

### 修复

- **英文界面补齐翻译**：HDR 源、输出、基础参数、画质增强几段共 59 条文案
  此前只有中文（`popup.html` 里 55 行没有 `data-i18n`），en 用户看到的是
  中英混排。现在中英各 264 条，键完全对齐。
- 文案里的强调不再依赖 HTML 的 `<b>`：语言文件用 `**…**` 标记，
  `applyI18n` 按分隔符切成文本节点与 `<b>`（不走 `innerHTML`）。
- 「局部半径」下的动态通带提示、「目标白点」的「（已收敛）」后缀也接了 i18n，
  这两个是 JS 生成的，之前切英文后仍显示中文。

### 测试

- 新增三条护栏：含中文的元素必须带 `data-i18n`、每个键在中英两侧都必须存在、
  `**` 必须成对（奇数个会把尾段整段变粗体且不报错）。行为测试 123/235 = 52.3%。

---

## [1.3.29] — 2026-12-01

### 变更

- **HDR 源接管时，去色带 / 锐化真正生效**（`src/content/shaders.js`）

  此前 HDR 源分支在解码后直接 `return`，两个开关对 HDR 源一行都不执行，
  而界面上「去色带」标着「推荐开启」—— 开关有、代码没有，属于静默失效。
  现在这两个空间算子放在**解码之前**、作用于 PQ/HLG 编码值：`applyDeband` /
  `applyCAS` 内部的邻域采样直接读原始纹理，只换中心值会造成「中心一个域、
  邻域另一个域」（实测暗部渐变两端被提亮 7.8 倍）。PQ / HLG 都是感知编码，
  与 SDR 源的 sRGB 编码域同构，`0.012` 的阈值在两边都约等于 3 个 8bit 码值。

  代价：HDR 源每像素多 40 次纹理采样（deband 32 + CAS 8），仅在开关打开时发生。

- **3/4 层细节增益下调**：`layer3Gain` 0.55 → 0.35、`layer4ExtraGain` 0.35 → 0.20

  压缩源实测（`npm run noise`，比值以 detail 增益 0 为 1.00）：

  | 场景 | 3 层 RMS | 4 层 RMS | 4 层梯度 |
  |---|---|---|---|
  | 平坦噪声 | ×1.60 → **×1.38** | ×2.04 → **×1.60** | ×1.50 → **×1.22** |
  | 8×8 块 | ×1.64 → **×1.44** | ×1.85 → **×1.64** | ×1.85 → **×1.48** |
  | 硬边振铃 | ×2.68 → **×2.42** | ×3.14 → **×2.68** | ×3.97 → **×3.34** |

  扫频（`npm run band`）里 3/4 层仍严格单调高于 2 层（T=4 时 2 层 1.124 /
  3 层 1.303 / 4 层 1.404），不是把功能关掉换指标。

- **CAS 软钳制上界不再硬编码 2.0**（`shaders.js` 的 `applyCAS`）

  1.3.28 把 SDR 源 + HDR 画布的 headroom 放到 4.55 后，高光会先在 CAS 这里
  被截到 2.0，等于白放一半。现在按 2×峰值余量放开（与 `displayPeakShoulder`
  的渐近线对齐）；HDR 源输入是编码值，仍按 2.0。

- **UI 不再让用户调死开关**：HDR 源接管时分层合成整块置灰并说明原因；
  去色带 / 锐化下方补一行「作用于解码前的编码值」；诊断面板新增「生效环节」
  一行，按真实路径列出（解码 → 去色带 → 锐化 → 峰值软肩）。

- 新增测试场景 `band-20`（20 码值跨 96px 的暗部渐变）、`hud-fine`（细线 HUD：
  2px 血条沿 / 1px 字块 / 差 32~8 码值的对比度阶梯）与两个 HDR 档位
  （`hdrsrc-sdr-db` / `hdrsrc-hdr-cas`），基线从 24 张增至 48 张。
  原来 6 个场景对 deband **完全测不出来**：色阶内部太平、边界太陡，
  `detailMask` 不是恒 0 就是恒 1，5/6 逐位相同。

- `npm run noise` 新增 `noise-hud`（1px 孤立亮线 + 两侧振铃）。实测它的过冲
  比 `noise-ring` **温和**（梯度 3 层 ×2.06 / 4 层 ×2.25，对照 ×3.00 / ×3.34）：
  环采样被孤立脉冲抬高 base，detail 的差分量反而被压缩 —— 大面积硬边才是最坏
  情形，而它不在真实 HUD 的常见形态里。`hud-fine` 的对比度阶梯还标出了
  `softClip = 0.12`（≈30 码值）的饱和拐点：差 140 的强边把 `layer3Gain` 从
  0.35 降到 0 后输出**逐位不变**，只有差 24 及以下才有响应。

### 已知限制

- **硬边振铃仍未压到 2× 以内**（3 层 ×3.00、4 层 ×3.34，÷d0 口径）。
  注意这两个数是相对 `d0`（detail 增益 0，base 低通仍在跑）算的，读数偏高；
  改用 `off`（双层全关）作分母后是 **3 层 ×2.42、4 层 ×2.69**，其余场景
  ÷off 在 1.2~1.6。真实结论是「base 的低通把振铃压掉一半，detail 又吃回去」，
  不是「detail 放大了 3.3 倍」——`npm run noise` 自 1.3.30 起同时打印两个口径。
  逐一试过：环样本极差门控（硬边附近软过渡带极差并不大，数值逐位未变）、
  按 deband 改动量逐像素择源（相邻像素口径跳变，平坦区 RMS ×1.60 → ×6.83）、
  2px 探针半径（振铃 ×4.00 / ×5.00，更差）。降增益是唯一有效杠杆，
  再降会让 3/4 层失去与 2 层的区分度。彻底解决需要时域降噪，实测同样不可行
  （帧间固定振铃时降噪 0%，代价是运动 1px 细线掉 36~57% 亮度）。

### 验证

- `npm run check` 全绿：lint、232 项测试、WGSL 校验、着色器一致性、48 张基线 0 差异
- `npm run noise`：见上表；`npm run band`：3/4 层单调性保持
- P1/P2 改动前后对比：原有 24 张里只有 `sdr-4l` 的 6 张变化（3/4 层增益），
  `sdr-2l` 与两个旧 HDR 档逐位不变 —— 确认改动没有外溢到 2 层与 SDR 路径
- 基线扩容本身不碰渲染：重抓后旧 42 张逐位相同，着色器指纹保持 `551b03ce1cdb52d6`

---

## [1.3.28] — 2026-12-01

### 变更

- **高光上限不再被 2.0× 硬编码截断**（`src/content/utils.js`、`src/shared/settings-schema.js`）

  生效上限原先写作 `min(设定值, clamp(峰值÷参考白, 1.0, 2.0))`，其中 `2.0`
  与显示器真实能力无关：1000 nits 屏配 35% 白点（参考白 220 nits）时物理余量
  本是 4.55×，却被腰斩到 2.0×。现改为 `min(设定值, 余量)`，上限完全由
  「HDR 源输出峰值 ÷ 系统参考白」决定。

  `RANGES.highlightCeiling.max` 随之由 `2.0` 放开到 `25`（= `hdrPeakNits.max`
  2000 ÷ 参考白下限 80）。该值只是存储域上界，写进 uniform 的仍是夹紧后的值，
  调高上限不会让画面冲出面板能力。

- **高光上限滑块按物理余量收窄行程**（`src/popup/popup.js`）

  上一项改动使滑块变成 1.00–25.00 共 2400 档，推荐值 1.20 落在最左 0.8%，
  鼠标几乎拖不准。现按 `max(2, ceil(余量×100)/100)` 收窄行程：1000 nits + 35%
  时推荐值位置由 0.8% 移到 5.6%；余量不足 2× 时保底 2.0，行程不会缩成短条。
  非有限或非正输入退回存储上界，避免产生 `NaN` 的 `max` 让滑块失效。

- **popup 额度读数与渲染端公式同源**（`src/popup/popup.js`）

  额度、SDR 提示两处同步新公式，避免界面报数与实际渲染不一致。

### 影响

`highlightCeiling` 是 `softCeilingScalar` 的渐近上界，不是亮度放大器。SDR 源
经 BT2446a 后 LUT 输出上限恰为 `targetWhite`，所以放开天花板只是让软压变松：

| targetWhite | 旧上限 2.0× | 新（余量 4.55×） | 上限 25× |
|---|---|---|---|
| 1.4（默认预设） | 1.3297 | **1.3783** | 1.3967 |
| 1.6 | 1.4512 | 1.5520 | 1.5926 |
| 2.0 | 1.6321 | 1.8713 | 1.9795 |

默认预设下最高光仅由 1.33× 白升至 1.38× 白（+3.7%），中间调 0.5 恒为 0.5000
——只动高光、不动中间调，符合设计语义。**真正卡住亮度的是 `targetWhite`
（BT2446a 的映射目标白），不是这个上限**；想进一步提高亮度需改曲线。

### 未变更

- 原生 HDR 源（PQ/HLG）路径不读取此值，仍走 `displayPeakShoulder` 按物理峰值限幅。
- 8bit 画布仍使用 `sdrSoftKnee`（0.93/0.08），高光上限不参与。
- 余量 < 1（峰值低于参考白）时仍退到 1.0，软肩早退，行为与旧版一致。

### 验证

221 项测试全绿（新增 3 项行为/边界用例）、ESLint 通过、WGSL 双管线编译成功、
shader parity 差 0、dual-output 三项 PASS、24 张画质基线最大差异 0.00000。

---

## [1.3.27] — 2026-12-01

### 性能

- **探针中心采样复用**：抽出 `sampleScaleRatio()`，在 1:1 或放大的绘制路径下
  探针中心直接复用 `rawColor`，每像素纹理采样由 61 降至 **60**。缩放路径
  （倍率 ≥ 1.5）仍单独采样兜底。
- **GPU 资源释放补齐**：`SharedVideoResources.destroy()` 补上 `pyramidDummy`
  的释放，此前该自建纹理在切换源时泄漏。
- **每帧对象复用**：renderPass 描述符与 `_uniformExtra` 的返回对象改为复用，
  每帧少建 4 个临时对象。

### 工具

- 新增 `tools/perf.js`（`npm run perf` / `perf:samples`），在真实 Chrome 内
  测量每帧 CPU 成本并打印采样预算表。**Node + `vm` 沙箱测微秒级代码会失真
  百倍**，此工具是为了取代那种测法。

### 记要

- 曾尝试把 `RANGES` 预解析成索引表（O4），实测整帧成本 0.166 → 0.164µs
  落在噪声内，已整体撤销，不留无收益的抽象。
- 输出与 1.3.26 逐位一致（扫频 / 噪声 / 24 张基线全 0 差异）。

---

## [1.3.26] — 2026-11-30

### 性能

- **`detail == 0` 时整段跳过 detail 探针**：用 `!= 0.0` 判断而非真假值，
  保留负增益语义。最坏路径采样 62 → 61，`detail=0` 档 43。
- **两个探针共享一次中心采样**，探针不再计算极差（`wantSpread=false`），
  省掉每探针 16 次 min/max。

### 记要

- 输出与 1.3.25 逐位一致，渐近复杂度不变（Θ(W·H) 时间、Θ(1) 工作集）——
  这里是常量因子优化，不是复杂度下降。

---

## [1.3.25] — 2026-11-30

### 修复

- **3/4 层 detail 把压缩噪声搬回画面**：`detailSrc` 在 3/4 层取的是去噪前的
  `rawColor`，而 base 探针始终采样原始纹理，两者相减的高频差分把 deband
  压掉的噪声完整带回来。改取 deband 之后、CAS 之前的 `debandOnlyColor`。

  实测 r=12 平坦区：3 层 RMS 0.00470 → **0.00111**（比值 6.76 → 1.60），
  4 层 0.00557 → **0.00142**（8.02 → 2.04）；梯度比 3.44/4.22 → 1.22/1.50。

  代价可忽略：24 张基线最大差异 0.00098（4 层 3px 微纹理，0.25 码值），
  `hud-edge` / `sat-bands` / `hdrsrc-*` 全 0。

---

## [1.3.24] — 2026-11-30

### 修复

- **base 色调映射在特定周期把纹理抹平**：8 点双边环在 `T/r ∈ [0.59,0.77]`
  与 `[1.44,3.29]` 时环采样把交流分量抵消成 0，导致 base 输出恒等于
  `LUT(base)`，纹理全靠 base 的交流分量带出，于是这些周期下画面发“塑料”。

  base 算完后混入中心亮度：`mix(base, centerL, 0.5 × 门控)`，给交流分量一个
  下限。base 自身传递最小值由 0.008 升至 **0.406**，所有周期 ≥ 0.40。

- **门控改用环样本极差**：硬边处双边已把 base 贴到中心，`|中心−base|` 只有
  0.04，等于不设防；改用 9 样本极差（含中心）后，40/220 硬边 0.706、
  色带边界 0.27、8px 纹理 0.196，窗口取 0.20–0.30 正好分开后两者。

- 中心亮度必须取 deband / CAS **之后**的 `color`；取 `rawColor` 等于把 deband
  压掉的噪声倒回 base（d0 噪声 0.00087 → 0.00406，4.7 倍）。

---

## [1.3.22] — 2026-11-30

合并 1.3.18–1.3.22 发版。

### 变更

- 高光软肩收敛为**单一实现** `softShoulder`（C1 连续、渐近 `knee + width`），
  删除 HDR 源路径内联的同形公式（那份在 0.8 处斜率从 1 直落 0.25）。
  参数仍按输入范围分档：SDR 路径 0.93/0.08，HDR 源 → SDR 画布 0.8/0.2。
- LUT 幂采样 γ = 1.4，暗部加密。
- 软膝 knee 0.95 → 0.93、宽度 0.05 → 0.08。
- 3/4 层探针改为绝对 1 源像素，r = 12 下微纹理 +45%。
- LUT 反解提取为 WGSL 共用函数 `lutIndex`，与软膝同构。
- **修正通带文案为扫频实测口径**：此前「2 层通带 T/r ∈ [3,15]、r=12 只看
  36~180px」的结论被推翻 —— r=12 的净效果峰值在 T = 10~16（0.8r~1.3r），
  T > 20 基本无效。UI 提示同步为 `0.8r–1.3r`，3/4 层「3–15px」改为「3–6px」。

### 工具

- 建立**画质基线**（`npm run baseline`，6 场景 × 4 档位），`npm run check`
  已含 `baseline --check`，任何画质偏移都会红灯。
- 新增 detail 频响扫频（`npm run band`）与压缩退化测量（`npm run noise`）。

---

## [1.2.61] — 2026-11-28

- 管线耗时均值改为窗口口径，4K / external 真机确认 0.2ms、单帧 0.3ms、零跳过。
- 修掉一个起播样本把 0.2ms 显示成 208ms 的误报（1s 窗口）。

## [1.2.57] — 2026-11-28

- 诊断补齐倍速、单帧耗时、浏览器侧丢帧三项读数。
- 1080p 2× 实测 60/60 满帧，单帧 0.4ms（2.4% 预算）。

## [1.2.50] — 2026-11-30

历史版本归档标签（原 `archive/1.2.50`），此后命名空间统一为 `vX.Y.Z`。
本条目仅为标签说明，无功能变更。

---

## 标签说明

- `vX.Y.Z` 为发布标签，内容均为 annotated tag，说明首行为「版本号：一句话摘要」。
- `HDR` 是早期误建的标签（指向 `3c09b83`，一次 settings 测试文件上传），
  与版本体系无关，保留但不再使用。

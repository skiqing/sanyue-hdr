/*! 卅月 HDR (HDR Vision) · Copyright (c) 2026 卅月 · Source licensed under MIT (see LICENSE) · Name and logo reserved · https://skiqing.github.io/sanyue-hdr/ */

// ★ 1.2.53：external 降级后的回切节奏。
//   一次瞬时异常（换源瞬间、驱动重建、跨进程解码抖动）不应该让整个会话永久走 copy ——
//   copy 每帧把整帧上传（1080p 8.3MB / 4K 33MB），成本比零拷贝高 30–50%。
//   60s 起，连续失败翻倍，最长 10 分钟；一旦成功画出一帧就把计数清零。
const EXTERNAL_RETRY_BASE_MS = 60000;
const EXTERNAL_RETRY_MAX_MS = 600000;

// ★ 1.2.64：补齐行改成 GPU 实测，不再用常量。
//   1.2.62 按 align16 推 8 行（裁完还剩半条），1.2.63 换成手工实测的 16 行 ——
//   两者都只对「被测过的那一种源」成立。换机器、换编码器、换平台，coded 高度
//   与 visibleRect 的偏移都可能不同，常量一定会错一次，而错一次的代价是整幅
//   画面平移 + 纵向拉伸（比顶部一条绿线严重得多）。
//   补齐行的物理特征很稳定：色度平面被清零 → 转 RGB 是纯绿，且整行均匀。
//   做法：把纹理首/尾各 32 行渲染到离屏目标读回来，数「整行绿偏」的行数。
//   探不到时一律不裁 —— 宁可留一条绿线，不可让画面错位。
// ★ 1.2.65：1.2.64 又把「解码器元数据」排在了实测前面，而它说不出偏移在哪一侧
//   （Chrome 的 visibleRect 恒为 top=0）。B 站 1080p 的补齐在顶部，于是底部被裁、
//   绿线留着、画面整体上移 8 行。顺序改回：像素实测 → 16 对齐推算 → 不裁。
const PAD_PROBE_COLS = 32;
const PAD_PROBE_ROWS = 32;
// uniform 数组下标：直接取 shaders.js 的 U.*，不再写死数字。
// 1.3.32 删掉四个 legacy 字段后，24..27 / 36 被其它字段占用；探针曾因此把
// UV 窗口写进 sharpen/outputIsHDR，整帧缩成 32×32 读，绿边检测上下双裁。
const UF_EXPOSURE = U.exposureMultiplier;
const UF_SATURATION = U.saturation;
const UF_SKIP_SATURATION = U.skipSaturation;
const UF_UV_SCALE_X = U.uvScaleX;
const UF_UV_SCALE_Y = U.uvScaleY;
const UF_UV_OFFSET_X = U.uvOffsetX;
const UF_UV_OFFSET_Y = U.uvOffsetY;
const UF_OUTPUT_GAIN = U.outputGain;

// ★ 1.2.54：落后速率的测量窗口。
//   太短时整数帧的抖动会被读成掉队（±1 帧 / 2s = ±0.5 帧/秒）；
//   太长则反应慢。2s 在 30fps 下有 60 帧样本，配合「连续两个窗口才成立」足够稳。
const PACE_WINDOW_MS = 2000;
// 超过这个间隔说明中间断过（暂停 / seek / 切标签页），窗口直接重开，
// 否则「暂停 10 分钟」会被算成一次巨大的追赶。
const PACE_WINDOW_MAX_GAP_MS = 6000;

// ★ P1-2：GPU 未捕获错误收口。RIFE 路径一旦出现持续的 validation error
//   （几何错配、悬垂视图等），渲染侧会每帧失败并刷屏 —— 与 P1-8「布局不匹配
//   废掉整个 command buffer」同类事故。10s 窗口内 >8 次即判定风暴，暂停 RIFE
//   生成（回退帧混合），错误恢复后由用户重新切模式或 5s 降级探测自愈。
//   按 device 隔离：换 device（驱动恢复）自然清零。
//   注意：状态挂在函数属性上（而不是顶层 const）—— 测试 harness 会在同一 vm
//   上下文里重复 eval 本文件，顶层 const 会触发重复声明 SyntaxError。
function _gpuErrorState(device) {
  const states = _gpuErrorState._states || (_gpuErrorState._states = new WeakMap());
  let st = states.get(device);
  if (!st) { st = { count: 0, t0: 0, storm: false }; states.set(device, st); }
  return st;
}
function _watchGpuErrors(device) {
  if (!device) return;
  const st = _gpuErrorState(device);
  if (st.watched) return;
  st.watched = true;
  try {
    device.addEventListener('uncapturederror', () => {
      const now = performance.now();
      if (!st.t0 || now - st.t0 > 10000) { st.t0 = now; st.count = 0; }
      st.count++;
      if (st.count > 8 && !st.storm) {
        st.storm = true;
        console.warn('[HDR Vision] GPU 未捕获错误连续出现（10s >8 次），暂停 RIFE 帧插值并回退帧混合');
      }
    });
  } catch { /* 旧实现不支持 addEventListener 时忽略 */ }
}
function _gpuErrorStorm(device) {
  if (!device) return false;
  const states = _gpuErrorState._states;
  const st = states && states.get(device);
  return !!(st && st.storm);
}
// ★ 2.2.9：常见标称呈现帧率 —— rAF 中位间隔换算后吸附到标称值（如 60Hz 屏
//   实测 59.9fps → 60），避免 mEff 落在整数边缘（1.997×）让相位规划漂出多余相位。
const _PRESENT_RATES = [24, 25, 30, 48, 50, 60, 72, 75, 90, 100, 120, 144, 165, 240];
// ★ 2.2.18（P3-E）：对齐抬升允许的最大有效倍率 5× → 6×。144Hz 屏 24fps×4=96
//   抬到 144（6×）、25fps×4=100 → 144（5.76×）；120Hz 原有 24fps×2/×3/×4 →
//   60/120/120（≤5×）不变。分数倍率（如 5.76×）单对最坏 ceil(mEff)-1 = 6 个
//   内部相位（相位落点可能整对不踩边界），故相位上限 = rife-rt MAXT = 6，
//   输出纹理组（A/B）各 6 张；`_planRifePair` 的 `phases.length < _RIFE_MAX_PHASES`。
const _RIFE_ALIGN_MAX_MUL = 6;
// ★ 2.2.18（P3-E）：每对最多 mid 相位（= rife-rt MAXT=6；整数 6× 实际用 5 个）
const _RIFE_MAX_PHASES = 6;
// ★ 2.2.16：弹性槽位队列上限（最多约两对的多相位槽位；远超正常 ±1 槽抖动缓冲）
// ★ 2.2.18（P3-E）：6× 一对 6–7 槽 → 上限 10 → 12，容得下两对（6+6）
const _RIFE_SLOT_QUEUE_MAX = 12;
// ★ 2.2.36（P0-A）：绘制 trace 环形缓冲上限（60fps × 10s，足够覆盖一次降档/预热窗口）
const _RIFE_DRAW_TRACE_MAX = 600;
// ★ 2.2.38（P1-D）：预热（内核调优）超时上限 —— 实测 1080p/720p/540p 调优 5.6–6.3s，
//   取 2 倍余量 12s；超时说明调优失败/设备错配，直接降级帧混合给出结论，
//   不再无限 30fps 兜底或 2s 冷却循环重试（原 8s 看门狗在真机负载下还会误报）。
const _RIFE_WARM_TIMEOUT_MS = 12000;
// ★ 2026-12-23（P0-A/B）：倍率播放与可见性挂起 ——
//   · 倍率播放：源帧到达节奏 = 媒体帧率 × playbackRate（壁钟源帧率），RIFE 的目标/上限/
//     呈现压力/GPU 预算统一按壁钟口径；非 1× 禁用半速（避免跳对破坏相位规划）；
//   · 可见性：整窗隐藏/最小化显式挂起（清连续性/决策窗口、停呈现循环，不暂停播放），
//     恢复重建并给 300ms 宽限（恢复瞬态空槽不计 miss）；
//   · rAF 停摆兜底：播放中呈现拍间隔 >500ms 视作一次停摆恢复（覆盖隐藏未触发事件）；
//   · 运行时逃逸阀：dataset.rifeRateAware='0'（旧倍速口径）、dataset.rifeVisSuspend='0'。
const _RIFE_PRESENT_STALL_MS = 500;
const _RIFE_RESUME_GRACE_MS = 300;
// ★ 2026-12-25（腾讯视频四类异常）：手接宽限 + 停摆去抖 ——
//   · seek/换源/预热就绪手接均给 300ms 宽限（空槽只画实时源帧、不计 miss 入健康窗口）；
//   · 停摆重建后 2s 冷却窗内再次停摆 → 判持续节流进入停摆挂起态（不再反复清空重建）；
//   · 挂起态下呈现拍连续稳定 500ms 才恢复重建一次。
const _RIFE_SEEK_GRACE_MS = 300;
const _RIFE_SWITCH_GRACE_MS = 300;
const _RIFE_STALL_COOLDOWN_MS = 2000;
const _RIFE_STALL_RECOVER_MS = 500;
// ★ 2026-12-25（seek/起播稳定性第二轮）：seeking 事件后迟迟没有 seeked 的兜底时限 ——
//   超过后视作 seek 已结束，解除画面冻结并重建（防站点 seek 中断导致 RIFE 永久冻结）。
const _RIFE_SEEK_STUCK_MS = 1500;
// ★ 2026-12-24：时基槽位规划（按源帧到达间隔 Δm 落媒体时间网格）——
//   一对源帧产出多少槽由本对跨度 Δm 决定：槽数 = Δm × outMediaFps（+ 网格边界），
//   与 rVFC 是否丢帧/跳帧无关；Δm 恒定时与 _planRifePair(mEff) 逐对同构。
//   逃逸阀 dataset.rifeTimePlan='0' 回退旧固定 mEff 规划（含丢帧 0.97 退让）。
const _RIFE_TIME_QUEUE_MAX = 6;        // 时基模式队列上限（可容纳 3–4 槽跳帧对 + 余槽）
const _RIFE_TIME_LEAD_SLOTS = 2;       // 重建后首批槽启动 lead（推后 2 个输出槽周期，约 33ms）
const _RIFE_TIME_MAX_SPAN = 0.5;       // 单对最大媒体跨度（秒）；超过按不连续重建
// ★ 2.2.44（循环回跳后背景抖动）：RIFE 输入纹理池上限 —— prev（下一代输入）+ 待在
//   队列里上屏的 source 槽位引用（时基队深最多 3 张）+ 少量余量，按需扩容；
//   正常浅队深仍只用初始 2 张。
const _RIFE_IN_TEX_MAX = 6;
// ★ 2.2.26：显式质量档阶梯（模块级 —— _stepRifeTier 与 _ensureRifeTextures 共用）。
//   Q0 画质基准实测 sharp 细节保留：基准档 0.63–0.69 / 720p 0.41–0.45 / 480p
//   0.28–0.48 / 360p 0.34–0.44；PSNR 因「模糊奖励」随降档反而升高，不能当判据。
//   基准档（原生 / 长边>1440 强制 720p / 降采样开关）之下逐级 720p → 480p → 360p。
const TIER_MULT = [1, 2 / 3, 1 / 2, 1 / 3];

// ★ 2026-12-23：切镜检测 GPU 异步化 —— 旧实现每源帧在主线程用 2D canvas
//   drawImage(1080p)+getImageData 同步回读 64×36 缩略图（微基准 p50 4.3ms /
//   p99 24–25ms），周期性拖慢主线程并把 rAF 节拍打成 25–30ms + 4–8ms 成对
//   （约 133ms 一次），快速摇镜时表现为 7.5Hz 周期性微顿。
//   新路径：compute shader 直接在 RIFE 输入纹理（prev/curr，rgba8unorm）上
//   按 64×36 网格 4×4 子采样，用原子累加把 mad / changed / 亮度相关统计写入
//   32 字节 storage buffer，再异步 mapAsync 读回；不碰主线程像素回读。
const _RIFE_CUT_WGSL = `
const CUT_W: u32 = 64u;
const CUT_H: u32 = 36u;

struct CutUbo {
  cw: f32,
  ch: f32,
  pad0: f32,
  pad1: f32,
};

@group(0) @binding(0) var prevTex: texture_2d<f32>;
@group(0) @binding(1) var currTex: texture_2d<f32>;
@group(0) @binding(2) var<uniform> ubo: CutUbo;
@group(0) @binding(3) var<storage, read_write> stats: array<atomic<u32>, 8>;

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let cx = gid.x;
  let cy = gid.y;
  if (cx >= CUT_W || cy >= CUT_H) { return; }
  let cw = ubo.cw;
  let ch = ubo.ch;
  let x0 = f32(cx) * cw / f32(CUT_W);
  let x1 = f32(cx + 1u) * cw / f32(CUT_W);
  let y0 = f32(cy) * ch / f32(CUT_H);
  let y1 = f32(cy + 1u) * ch / f32(CUT_H);
  var sa = vec3<f32>(0.0, 0.0, 0.0);
  var sb = vec3<f32>(0.0, 0.0, 0.0);
  let maxX = max(i32(cw) - 1, 0);
  let maxY = max(i32(ch) - 1, 0);
  for (var sy: i32 = 0; sy < 4; sy = sy + 1) {
    for (var sx: i32 = 0; sx < 4; sx = sx + 1) {
      let u = (f32(sx) + 0.5) / 4.0;
      let v = (f32(sy) + 0.5) / 4.0;
      let ix = clamp(i32(floor(x0 + (x1 - x0) * u)), 0, maxX);
      let iy = clamp(i32(floor(y0 + (y1 - y0) * v)), 0, maxY);
      let coord = vec2<i32>(ix, iy);
      sa = sa + textureLoad(prevTex, coord, 0).rgb;
      sb = sb + textureLoad(currTex, coord, 0).rgb;
    }
  }
  let a = sa * (255.0 / 16.0);
  let b = sb * (255.0 / 16.0);
  let d = (abs(b.x - a.x) + abs(b.y - a.y) + abs(b.z - a.z)) / 3.0;
  atomicAdd(&stats[0], u32(round(d * 16.0)));
  if (d > 30.0) { atomicAdd(&stats[1], 1u); }
  let ar = u32(round(a.x));
  let ag = u32(round(a.y));
  let ab = u32(round(a.z));
  let br = u32(round(b.x));
  let bg = u32(round(b.y));
  let bb = u32(round(b.z));
  let ya = (77u * ar + 150u * ag + 29u * ab) >> 8u;
  let yb = (77u * br + 150u * bg + 29u * bb) >> 8u;
  atomicAdd(&stats[2], ya);
  atomicAdd(&stats[3], yb);
  atomicAdd(&stats[4], ya * ya);
  atomicAdd(&stats[5], yb * yb);
  atomicAdd(&stats[6], ya * yb);
  atomicAdd(&stats[7], 1u);
}
`;
const _RIFE_CUT_GPU_TIMEOUT_MS = 35;

class VideoRenderer {
  constructor(shared, video, settings) {
    this.shared = shared;
    this.device = shared.device;
    _watchGpuErrors(this.device);
    this.video = video;
    this.settings = settings;
    this.canvas = null;
    this.context = null;
    this.uniformBuffer = null;
    this.canvasFormat = null;
    this.pipeline = null;
    this.container = null;
    this.resizeObserver = null;
    this.isRendering = false;
    this.videoFrameCallbackId = null;
    this.animationFrameId = null;
    this.lastUniformDataArray = new Float32Array(UNIFORM_FLOATS);
    this.lastUniformData = null;
    this.sourceIsHDR = false;
    this.probe = null;
    this.hdrMode = 0;
    this.failed = false;
    this.destroyed = false;
    this.tier = null;
    this._isFramePending = false;
    this._frameSeed = 0;
    this._hasRenderedOnce = false;
    // P2-6：失败时间窗与首帧退避状态（见 _noteRenderFailure）
    this._failureSince = 0;
    this._backoffUntil = 0;
    this._backoffCount = 0;
    // P2-12：隐藏原视频前记下站点自己的 opacity，恢复时写回原值。
    // 站点的「懒加载占位 / 淡入动画」可能会设 opacity:0，旧实现关扩展时
    // 一律写 '1'，会把本应隐藏的画面露出来。
    this._originalOpacity = null;
    this._opacitySaved = false;
    this._consecutiveFailures = 0;
    this._calibrated = false;
    this._calibrationFallback = false;
    // P1-3：探测被别的视频占用时不是「结论」，需要可退避重试；旧实现直接把
    // _calibrated 置死，导致页面里只有第一个视频能完成 HDR 标记校准。
    this._calibrationAttempts = 0;
    this._calibrationTimer = null;
    this._calibrationRetryMs = 400;
    this._probeUniform = null;
    this._loggedOnce = false;
    // P1-7：站点重建播放器 DOM 时会删掉扩展插入的 canvas，
    // 若不检查，原视频会一直保持 opacity:0，表现为整块黑屏。
    this._canvasWatchTimer = null;
    this._canvasMissingCount = 0;
    this._canvasWasMissing = false;
    this._positionAcquired = false;
    // P2-8：订阅全局 overlay 检测，不再每个 renderer 各自查 DOM
    this._onNiji = (found) => {
      if (this.destroyed || this.failed) return;
      this.nijiLucidCanvas = found;
      if (found && this.useExternalTexture) {
        this.useExternalTexture = false;
        this.bindGroupLayout = this.shared.getCopyLayout();
        this._configureCanvas();
        this._updateUniformBuffer(true);
        this._updateCanvasSize();
      }
    };
    nijiSubscribers.add(this._onNiji);

    this.videoTexture = null;
    this._videoTextureW = 0;
    this._videoTextureH = 0;
    this._videoTextureFormat = null;
    this._copyBindGroup = null;
    this._copyBindGroupTexture = null;
    this._copyFormatLocked = null;
    this._texUsesTarget = false;   // 纹理是否已是目标尺寸（快照/画布回退路径）
    // ★ 阶段 4：RIFE 中间帧纹理（frameInterpolation=2 时用）
    this._rifeMidTex = null;
    this._rifeMidW = 0;
    this._rifeMidH = 0;
    this._rifeBindGroup = null;
    this._rifeBindGroupTex = null; // 绑定组所属的 mid 纹理（身份变化即失效）
    this._rifeBindGroupTexW = 0;
    this._rifeBindGroupTexH = 0;
    // ★ 步骤 3e：帧时探针 —— RIFE GPU 时间超标时自动降级到帧混合
    this._rifeGpuTimes = [];      // 最近 N 次 RIFE GPU 耗时（ms）
    this._rifeDegraded = false;   // 已降级到 blend（不再尝试 RIFE）
    this._rifeDegradeReason = ''; // 降级原因（诊断面板用）
    this._rifeGpuChecked = false; // GPU 算力检测只跑一次
    this._rifeDegradeAt = 0;      // 降级时刻（恢复探测的冷却基准）
    this._rifeCorsBlocked = false; // 跨域污染：RIFE 输入拷贝永久失败（本视频元素生命周期内）
    this._rifeHdrLogged = false;   // HDR 源不支持 RIFE 的日志只打一次
    this._prevFrameTexture = null;
    this._prevFrameW = 0;
    this._prevFrameH = 0;
    this._prevFrameValid = false;  // prev 纹理内容是否已是最近一帧
    this._rifeHalfRate = false;    // 半速 RIFE：隔帧生成（dispatch 开销减半）
    this._rifeFrameIdx = 0;        // 半速门控的帧计数
    // ★ P1-6：RIFE 的 prev/curr 双纹理乒乓。与取帧方式解耦（external 路径没有
    //   videoTexture，也从 <video> 直接拷），并保证 prev 真的是上一帧而不是刚拷的当前帧。
    this._rifePrevTex = null;
    this._rifeCurrTex = null;
    // ★ 2.2.44：RIFE 输入纹理池（prev/curr 只是池中两员；按需扩容，见 _pickRifeInTex）
    this._rifeInPool = [];
    this._rifeOutTex = null;  // ★ 2.2.6：每渲染器自持的 mid 输出纹理（多视频并存互不销毁）
    this._rifeOutTexs = [];   // ★ 2.2.8：多相位 mid 输出纹理组（每对最多 _RIFE_MAX_PHASES 张，按倍率取用）
    // ★ 2.2.16：弹性槽位队列跨对保留未消费 mid 时，新一对生成需要另一组输出纹理，
    //   避免覆盖仍在排队的 mid（按需分配，未发生跨对 mid 时零额外显存）。
    this._rifeOutTexs2 = [];
    this._rifeTexW = 0;
    this._rifeTexH = 0;
    this._rifeHasPrev = false;
    this._rifeBusy = false;   // GPU 生成在途时跳过新一轮，避免纹理读写竞争
    // ★ 2.2.23：首次调优/建管预热中 —— 不占生成锁，呈现退回实时源帧路径
    this._rifeWarming = false;
    this._rifeFullStaticTick = 0; // 静态全图挂起模式的周期生成计数（每 6 帧刷新统计）
    this._rifeActiveLogged = false;   // 正向日志只打一次（降级后复位可再打）
    // ★ 2.1：源帧率达到 rifeMaxFps 后跳过插帧（60fps 无需插成 120fps）
    // ★ 2.2.4：命中上限时自动关闭 RIFE（清 mid 退回原帧渲染），见 _rifeFpsCapGate
    this._rifeFpsCapped = false;      // 当前是否因帧率上限关闭
    this._rifeFpsCappedLogged = false;// 关闭原因日志只打一次
    this._rifeCapFps = 0;             // 触发关闭时的实测源帧率（诊断用）
    this._rifeEpoch = 0;              // 生成代号：关闭/重置使在途 generateMid 结果作废
    this._rifeCapLowSince = 0;        // 关闭态下窗口帧率持续偏低的起始时刻（恢复迟滞）
    this._rifeCapLimit = 0;           // ★ 2.2.15：关闭时的有效上限（跟随刷新率后上限变化可立即恢复）
    // ★ 2.2.33：恢复迟滞升级 + 振荡锁死（弱 GPU 上 RIFE 负载把呈现压到源帧率时，
    //   闸门会在开/关间 ~3s 周期振荡，运动物体在源帧节奏与插值节奏间跳变 = 抖动）
    this._rifeCapStableSince = 0;     // 呈现节奏确认恢复后的持续计时起点
    this._rifeCapStableMs = 2000;     // 恢复所需持续时长（反复振荡时逐级拉长）
    this._rifeResumeAt = 0;           // 最近一次恢复插帧的时刻（振荡计数基准）
    this._rifeCapCycles = 0;          // 恢复后 4s 内再次命中上限的次数
    this._rifeCapSticky = false;      // 振荡锁死：保持关闭直到设置/状态作废
    this._rifeCapStickyLogged = false;// 振荡锁死日志只打一次
    this._rifePresPressSince = 0;     // 呈现压力持续计时（降档迟滞，_notePresentPressure）
    this._rifeFollowWaitAt = 0;       // ★ 2.2.15：跟随刷新率等待实测呈现帧率的起始时刻
    // ★ 2.2.7：60fps 呈现调度 —— 源帧 tick 画延迟一帧的源帧，rAF 在源帧中点画 mid。
    //   旧实现只在 rVFC 回调里画，30fps 源只能输出 30 次/秒（且每次都画上一对 mid，
    //   真实源帧反而被跳过）。现在两拍交替，30fps 源可真正输出 60 次/秒。
    this._rifeDrawKind = '';          // '' | 'source' | 'mid'（本次 _drawOnce 的类型）
    this._rifeTexActive = false;      // 本帧实际绑定了 RIFE 纹理（UV 修正用）
    this._rifeSrcTickAt = 0;          // 上一次源帧 tick 的时刻（rVFC now 时基，ms）
    this._rifeSrcTickSeq = 0;         // 源帧序号（在途 mid 完成时比对是否过期）
    this._rifeMidPending = false;     // 本轮 mid 已生成、待呈现
    this._rifeMidShown = false;       // 本轮 mid 是否已呈现
    this._rifeRafId = 0;              // 60Hz 呈现循环句柄
    this._rifeLoopRunning = false;    // ★ 2.2.17：循环回调执行中（防止重入重复起链）
    this._rifeSrcBindGroup = null;    // 延迟源帧（prevTex）绑定组独立缓存
    this._rifeSrcBindGroupTex = null;
    this._rifeSrcBindGroupW = 0;
    this._rifeSrcBindGroupH = 0;
    // ★ 2.2.8：倍率插帧 + 输出帧率上限（不参考显示器刷新率）。
    //   有效输出 = min(源帧率 × 倍率, rifeMaxFps)；每对源帧按相位规划生成若干 mid，
    //   呈现循环按输出周期抽槽（未到槽位的 rAF 拍不提交）。
    this._rifeOutFps = 0;             // 有效输出帧率（诊断/呈现用）
    this._rifeOutPeriod = 0;          // 输出槽位周期（ms）
    this._rifeEffMul = 1;             // 有效倍率 = outFps / srcFps（上限钳制后可为小数）
    this._rifeOutCarry = 0;           // 相位规划跨 pair 的余数（0..1）
    this._rifeSlots = [];             // 当前 pair 的输出槽位描述符队列 { kind, tex }
    this._rifeSlotIdx = 0;            // 下一个待消费的槽位
    this._rifePairReady = false;      // 当前 pair 的 mid 是否已发布
    this._rifePairTexB = null;        // 当前 pair 的源帧 B 纹理（source 槽位用）
    this._rifeMidTexs = [];           // 当前 pair 的各相位 mid 纹理
    this._rifeDrawTex = null;         // 本次 _drawOnce 实际绑定的 RIFE 纹理
    this._rifeNextSlotAt = 0;         // 下一个输出槽位的时刻（rAF ts 时基，ms）
    this._rifeSnapLastAt = 0;         // ★ 2.2.17：整数拍（snap）模式上次呈现时刻
    this._rifeGenPending = false;     // ★ 2.2.17：rVFC 记下的延后生成请求（P3-B）
    this._rifeLateSlots = 0;          // rAF 停顿/迟到槽位计数（★ 2.2.36 P0-C 起仅诊断，不参与决策）
    this._rifeWarmingAt = 0;         // ★ 2.2.35/2.2.38：预热计时起点（P1-D：仅等首轮调优，超时→degrade）
    // ★ 2.2.36（P0-A）：观测重建 —— 绘制 trace / miss / 节奏统计（决策与探针的唯一 ground truth）
    this._rifeDrawTrace = [];         // 环形 trace：{ t, k:0=src/1=mid, f:0=hold/1=真纹理, miss:0/1 }
    this._rifeDrawTraceIdx = 0;       // 环写下标（满 _RIFE_DRAW_TRACE_MAX 后覆盖最旧）
    this._rifeMissMid = 0;            // mid 槽缺席次数（队列空 / 占位未回填 → 兜底绘制）
    this._rifeMissSrc = 0;            // source 槽缺席次数（异常态，理想恒 0）
    this._rifeMissCut = 0;            // ★ 2.2.37：切镜占位 hold 次数（预期行为，不计容量缺席）
    this._rifeDrawTimes = [];         // 最近 60 次绘制时间戳（drawFps 窗口）
    this._rifeDrawMids = [];          // 与 _rifeDrawTimes 对齐：1=真 mid 绘制，0=非 mid/hold
    this._rifeLastShownTex = null;    // 上一已显示纹理（P0-B hold 基准；P0-A 仅记录）
    this._rifeSlotStarved = false;    // 槽位持续缺席 → 停插帧（P0-C：原画档出口，sticky 到 reset）
    this._rifeTierLatchedByMiss = false; // miss 驱动降档锁存（P0-C：锁存期禁止自动升档）
    // ★ 2.2.36（P0-C）：决策收敛 —— miss 窗口 + 一次性锁存 + 真实绘制节拍
    this._rifeMissWinTimes = [];      // 3s 滚动窗口内的「缺席事件段」时刻（≥3 判撑不住）
    this._rifeMissActed = false;      // 本窗口已触发过降档动作（防同一窗口重复动作）
    this._rifeMissAtHealth = 0;       // 上次健康检查时的 _rifeMissBurstCount 快照（算增量）
    // ★ 2.2.37：缺席按「事件段」计数 —— 连续缺席帧（空队列卡顿一次持续几十 ms）
    //   合并为 1 段；被正常绘制（命中/切镜 hold）隔开才算新的一段。单次卡顿突发
    //   不再误触发降档/starved（真机：L 一次 ~50ms 卡顿 3 连 miss 曾触发降档，
    //   K 6.5s 内 2 次孤立 miss 触发 starved）。持续撑不住 = 3s 内 ≥3 段。
    this._rifeMissBurstCount = 0;     // 缺席事件段累计计数（诊断 + 健康窗口增量）
    this._rifeDrawWasMiss = false;    // 上一次绘制是否是缺席（连续 miss 合并同一段）
    this._rifeCleanAt = 0;            // 最近一次进入「窗口干净」的时间（升档解锁 60s 计时基准）
    this._rifeTierUpTried = false;    // 已试过「解锁升档」（升后若再 miss → 本会话禁升）
    this._rifeTierUpBan = false;      // 本会话永久禁自动升档（升后再次 miss）
    this._drawTimes = [];             // 最近 60 次成功绘制时刻（真实绘制节拍）
    this._drawFpsNow = 0;             // 实测绘制帧率（_drawOnce 更新；门禁恢复/呈现压力判据）
    // 稳态标志：本区间（换档/关闭/复位以来）至少发布过一对槽位。首次建流/预热
    // 完成到首对发布之间的空队列不算 miss（启动抖动），避免误降档/误 starved。
    this._rifePairSeen = false;
    this._rifeSteadySince = 0;        // 本区间首对发布时刻（1s 稳态宽限期，吃掉建流 ramp）
    this._rifePairSeq = 0;            // ★ 2.2.36（P0-B）：pair 序号（槽位占位与生成结果的配对键）
    this._rifeBgCache = [];           // copy 布局绑定组小缓存（源/mid 纹理交替绑定）
    // ★ 2.2.9：按实际呈现节奏跳过无法上屏的相位 —— rAF 间隔中位数换算实测
    //   呈现帧率（60Hz 屏 ≈ 60fps）；有效输出高于它时钳到呈现帧率、只生成能
    //   显示的相位；呈现节奏低于源帧率时暂挂 RIFE 呈现，恢复后自动解除。
    this._presentTickAt = 0;          // 上一次 rAF 呈现拍的 ts（采样基准）
    this._presentDts = [];            // 最近若干 rAF 间隔（ms）
    this._presentFps = 0;             // 实测呈现帧率（0=未知）
    this._rifePresentClamped = false; // 有效输出被呈现帧率钳制（诊断）
    this._rifePresentAligned = false; // 有效输出抬高到呈现帧率分频以消除抖动（诊断）
    this._rifePresentPaused = false;  // 呈现帧率不足以插帧 → 暂挂 RIFE 呈现
    // ★ 2026-12-21（P0-B）：暂停定格改独立 200ms 定时器看护（停 60Hz rAF 空转）
    this._rifePausedTimer = 0;        // 暂停期定格重绘定时器句柄
    this._rifePausedDrawAt = 0;       // 暂停定格上次绘制时刻（ms）
    this._rifePausedDraws = 0;        // 暂停定格绘制累计（诊断）
    // ★ 2026-12-23（P0-A/B）：倍率口径 + 可见性挂起/停摆恢复状态
    this._rifeLoopTickAt = 0;         // 上一次 rAF 呈现拍时刻（停摆检测基准）
    this._rifeHiddenAt = 0;           // 最近一次隐藏挂起时刻（0=当前可见/未挂起）
    this._rifeStallAt = 0;            // 最近一次 rAF 停摆恢复时刻（诊断）
    this._rifeStallSuspended = false; // ★ 2026-12-25：持续停摆挂起态（不再反复清空重建，待呈现拍稳定）
    this._rifeStallHealthySince = 0;  // ★ 2026-12-25：停摆挂起态下连续稳定呈现拍的起点（0=尚未稳定）
    this._rifeStallSkips = 0;         // ★ 2026-12-25：停摆挂起期间被抑制的重建次数（诊断）
    this._rifeSeeking = false;        // ★ 2026-12-25：seek 进行中（seeking→seeked 之间冻结槽位/生成）
    this._rifeSeekingAt = 0;          // ★ 2026-12-25：seeking 事件时刻（超时兜底基准）
    this._rifeSeekingDrawAt = 0;      // ★ 2026-12-25：seek 冻结画面上次重绘时刻（200ms 节流）
    this._rifeSeekingTex = null;      // ★ 2026-12-26：seek 开始时钉住的冻结帧（实际已上屏的帧，防起拖跳帧）
    this._rifeResumeGraceUntil = 0;   // 恢复宽限截止（宽限内空槽不计 miss 事件）
    this._rifeRateTargetKey = '';     // 倍速目标日志去重键
    this._rifeActualSrcHeld = 0;      // ★ 2026-12-23（P0-A）：浏览器丢帧时采用的实测源帧到达率（0=用理论壁钟值）
    this._rifeActualSrcUpCount = 0;   // 实测到达率回升确认计数（连续 3 窗口才抬高）
    this._rifeRateChangeHandler = null;   // video ratechange 监听引用（停渲染对称移除）
    this._rifeVisibilityHandler = null;   // document visibilitychange 监听引用
    // ★ 2026-12-24：时基槽位规划状态（按源帧到达间隔 Δm 落媒体时间网格）
    this._rifePrevMt = -1;            // _rifePrevTex（A 帧）的媒体时间（秒）
    this._rifeOutAnchorMt = 0;        // 下一个未消费输出网格点（媒体时间；0=未锚定）
    this._rifeTimePlanActive = false; // 上一对是否用时基规划（诊断/队列/预算口径）
    this._rifeGenPairId = 0;          // 当前在途生成对应的 pairId
    this._rifeGenPairWallMs = 0;      // 本对壁钟跨度（ms，供 GPU 预算按跨度折算）
    this._rifeTimeLeadPending = true; // 下一次时基发布是否给予启动 lead
    this._rifeLeadUntil = 0;          // 启动 lead 截止时刻（ms；此前只画实时源帧）
    this._rifeLeadCount = 0;          // 启动 lead 次数（诊断）
    this._rifeMissLate = 0;           // 孤立生成迟到（占位未回填但生成在途；不计 miss burst）
    this._rifeLatePairId = 0;         // 连续迟到判定：当前 pair
    this._rifeLateCount = 0;          // 连续迟到判定：同对迟到槽数
    // ★ 2.2.9：HDR 主管线 pass 级 GPU 计时（诊断归因 HDR 效果 vs RIFE 各占多少）
    this._mainGpuTq = null;
    this._mainGpuResolve = null;
    this._mainGpuBuf = null;
    this._mainGpuOn = false;
    this._mainGpuTried = false;
    this._mainGpuPending = false;
    this._mainGpuDrawCount = 0;
    this._mainGpuTimes = [];
    // ★ 2.1→2.2.28：RIFE 输入实际系数（内容宽高 × factor = RIFE 纹理内容区；
    //   由画质档 original/1080p/720p + 自适应档位共同决定，见 _rifeFactorFor）
    this._rifeDownscaleFactor = 1;   // 内容宽高 × factor = RIFE 纹理内容区
    // ★ 2.2.13（C2）：RIFE 输入 GPU 重采样状态（参数缓冲 / 目标 view 缓存 / staging）
    this._rifeInUbo = null;
    this._rifeInUboKey = '';
    this._rifeInUboData = null;
    this._rifeInputViews = null;
    this._rifeStageTex = null;
    this._rifeStageView = null;
    this._rifeStageTexW = 0;
    this._rifeStageTexH = 0;
    this._rifeStageBind = null;
    this._rifeStageBindTex = null;
    this._rifeInputPath = '';       // 最近一次取帧实际走的路径（'ext' 零拷贝 / 'copy' staging；诊断）
    this._rifeTierIdx = 0;           // 慢 GPU 自适应质量档（0=基准档 1=720p 2=480p 3=360p）
    // ★ 2.2.36（P0-C）：首次建纹理前也按设置初始化（原画档 = 非自适应，防启动早期误降档）
    this._rifeTierAdaptive = (settings?.rifeQualityMode || '1080p') !== 'original';
    this._rifeTierUpStreak = 0;      // ★ 2.2.26：连续余量窗口计数（升档回滞）
    this._rifeTierDownStreak = 0;    // ★ 2.2.26：连续超标窗口计数（降档回滞）
    this._rifeTierCooldownUntil = 0; // ★ 2.2.26：换档后 3s 冷却截止（防 flap）
    this._rifePrewarmTierIdx = -1;   // ★ 2.2.40（P2-F）：已发起后台预 warm 的下一档索引（-1=未）
    this._rifeCutCount = 0;          // ★ 2.2.26：切镜保护命中次数（诊断）
    this._rifeCutPrev = null;        // ★ 2.2.26：上一源帧 64×36 灰度缩略图
    this._rifeCutPrevMt = -1;        // ★ 2026-12-22：上一缩略图对应的源帧 mediaTime（丢帧守卫）
    this._rifeSrcMt = -1;            // ★ 2026-12-22：当前源帧 tick 的 mediaTime（rVFC metadata）
    this._rifeCutCanvas = null;      // 缩略图 canvas（惰性创建）
    this._rifeCutCtx = null;
    this._rifeCutBlocked = false;    // 跨域污染等：永久停用切镜检测
    this._rifeCutTaintLogged = false;
    this._rifeCutLogged = false;     // 「检测到切镜」一次性日志
    // ★ 2026-12-23：切镜 GPU 异步检测资源（设备级管线 + 3 槽读回环），惰性初始化
    this._rifeCutGpu = null;
    this._rifeCutGpuInit = null;
    this._rifeCutGpuFailed = false;
    this._rifeCutUboData = null;
    this._rifeCutGpuSubmits = 0;
    this._rifeContentW = 0;         // 内容在纹理中的实际宽度（UV 修正用）
    this._rifeContentH = 0;         // 内容在纹理中的实际高度（UV 修正用）
    // ★ 2.2.14（C3）：诊断补全 —— 输入重采样 GPU 计时探针 / CPU 开销 / submit 计数 / 占空比
    this._rifeInTq = null;
    this._rifeInResolve = null;
    this._rifeInBuf = null;
    this._rifeInProbeTried = false;
    this._rifeInProbeOn = false;
    this._rifeInPending = false;
    this._rifeInDrawCount = 0;
    this._rifeInTimes = [];         // 最近若干次输入重采样 pass 的 GPU 耗时（ms）
    this._rifeInputFrames = 0;      // 输入取帧成功次数（含 ext / copy）
    this._rifeInputSubmits = 0;     // 输入重采样 submit 次数（每帧 1 次）
    this._rifeInputCpuTimes = [];   // 主线程 _copyVideoToRifeTex 耗时（ms，最近若干次）
    this._rifeDutyAt = 0;           // 占空比窗口：上一次 pair 完成时刻
    this._rifeDutyBusy = 0;         // 窗口内 RIFE GPU 忙时（ms）
    this._rifeDutySpan = 0;         // 窗口墙钟跨度（ms）
    this._rifeDutyPct = null;       // 最近一窗占空比（%）
    this._snapshotCanvas = null;
    this._snapshotCtx = null;
    this._loggedCanvasFallback = false;
    this._autoSnapshot = false;
    this._cropTopPx = 0;
    this._cropDetected = false;
    this._cropSrcKey = null;
    this._manualCrop = 0;
    this._greenDetectTimer = null;   // P1-1：延迟绿边检测的句柄（idle/setTimeout）
    this._resizePending = false;     // P2-2：resize 回调 rAF 合并标志
    this._srcKeyRaw = undefined;     // P2-1：srcKey 缓存——原始串（未截断），换源时重算
    this._srcKeyCache = undefined;   // P2-1：截断后的 srcKey，避免每帧 .slice(0,96) 分配
    // ★ 2026-12-25（腾讯视频问题 1）：换源事件标记 —— emptied/loadstart 或完整 currentSrc
    //   变化置位，等待 readyState≥2 的 _syncSourceState 做全量换源重判（_onSourceChanged）。
    this._srcEventChange = false;
    this._detectCanvas = null;
    this._detectCtx = null;
    this._uvParams = null;
    // ★ 2026-12-27（RIFE 输出画布修复 1）：不含 external 补齐行修正的 object-fit 参数。
    //   RIFE 纹理内容区只含可见帧（补齐行在输入拷贝已裁），输出端不能再叠 pad 窗口。
    this._uvParamsFit = null;
    this._rifeUvOut = null;
    // ★ 1.2.51：画布尺寸收敛的输入（显示尺寸 × DPR）与按需重绘句柄
    this._displaySize = null;
    this._devicePixelRatio = 1;
    this._sizeCap = 1;   // 上次算出的收敛系数（1 = 没有可省的，诊断自报）
    // ★ 1.2.53：external 降级的回切状态（0 = 不在等待重试）
    this._externalRetryAt = 0;
    this._externalRetryCount = 0;   // 连续失败次数，决定退避时长
    this._externalFails = 0;        // 累计降级次数（诊断）
    // ★ 1.2.53：时序记账。rVFC 的 metadata 一直白扔，导致「有没有丢帧 / 延迟多少」
    //   只能靠 rAF 侧推。这里只存标量，不分配对象，热路径成本可忽略。
    this._rvfcBaseline = -1;        // 第一次拿到的 presentedFrames（之后才算相对增量）
    this._rvfcPresented = 0;
    this._framesDrawn = 0;
    this._procSum = 0;              // processingDuration 累计（ms，媒体侧）
    this._procCount = 0;
    // ★ 1.2.61：procMs 原来是「自会话开始」的终身均值，一个启动期/卡顿期的
    //   大样本会永久污染它 —— 实测稳态 0.2ms 却报 208ms，差 1000 倍，
    //   差点被当成「4K 解码固有延迟」。改成和 renderMs 同款：1s 窗口均值
    //   + 窗口峰值。峰值单列，才能看出均值是被谁拉高的。
    this._procWinSum = 0;
    this._procWinCount = 0;
    this._procWinMax = 0;
    this._procMs = 0;               // 上一个完整窗口的均值
    this._procMsMax = 0;            // 上一个完整窗口的峰值
    this._drawFps = 0;              // 每秒「真的画出来」的帧数
    this._cbFps = 0;                // 每秒收到的帧回调数（= 源给我们多少机会）
    this._cbTotal = 0;
    this._fpsWindowStart = 0;
    this._fpsWindowCount = 0;
    // ★ 自动调参探测：换源后稳定播放 AUTO_TUNE_STABLE_MS 才采集一次证据。
    //   _autoTuneSentSrcKey 做幂等键（同一 srcKey 只发一次）；暂停/seek 重置计时。
    this._autoTuneStableMs = 0;
    this._autoTuneSentSrcKey = null;
    // ★ 1.3.35（D1 v2）：噪声探针。换源稳定 10s 后每 5s 采一次（32×32 tile 的
    //   median）。_noiseSrcKey 变化重置稳定计时与节流（v1 的证据只发一次，
    //   探针要周期性采，语义不同）；失败静默停用（_noiseProbeBroken），
    //   不影响渲染与 v1 链路。
    this._noiseStableMs = 0;
    this._noiseLastAt = 0;
    // 最近一次成功读数（score/srcKey/at）：只供诊断面板展示「源噪声 x → 去噪 y」，
    // 不进账本、不参与决策 —— 决策只用 SW 侧收到的消息。
    this._lastNoiseReadout = null;
    this._noiseSrcKey = null;
    this._noiseProbeBroken = false;
    this._noiseUniform = null;
    this._noiseWarned = false;
    // ★ 1.2.55：_renderFrame() 有七条提前返回路径，全都不留痕迹 —— 于是
    //   「少画了 195 帧」只能靠猜。逐条计数，跳帧原因才可归因。
    // ★ 面板口径：fail = 渲染抛异常的次数。原来这类失败只在 catch 里 warn 一次，
    //   跳帧原因里一条不留，面板只剩「退避 N」——原因被完全吞掉。
    this._skips = { dead: 0, backoff: 0, nodev: 0, nosize: 0, notready: 0, source: 0, error: 0, fail: 0 };
    this.renderError = '';
    this._winDrawn0 = 0;
    this._winPresented0 = 0;
    // ★ 1.2.54：落后速率。绝对差（presented - drawn）里含启动阶段漏画的固定
    //   偏移（readyState / canvas 未就位时会跳过几帧），它不增长；真正该报警的
    //   是「每秒少画多少帧」。所以另开一个 2s 窗口量速率差，并要求连续两个
    //   窗口都在掉队才算结论（见 _noteFrameMetadata）。
    this._paceWindowStart = 0;
    this._pacePresented0 = 0;
    this._paceDrawn0 = 0;
    this._paceCb0 = 0;
    this._paceDrift = 0;            // 帧/秒，>0 = 我们在掉队
    this._paceLast = null;          // 上一个窗口的瞬时值（用于「连续才算」）
    // ★ 1.2.56：倍速播放是常态。回调率 45 到底是「源 45fps」还是「30fps × 1.5」，
    //   只报一个 fps 永远分不清 —— 所以直接估源帧率，倍速则由 playbackRate 给。
    //   估法：相邻回调的 mediaTime 差值最小者就是 1/源帧率（丢帧只会让差值翻倍，
    //   不会变小），比「回调率 ÷ 倍速」稳，不受我们掉队影响。
    this._srcFps = 0;
    // ★ 2026-12-23（P0-A）：丢帧保护计数 —— 连续窗口最小 media 差值为稳定帧间隔
    //   整数倍（2–8×）时不立即改写源帧率，连续 3 窗口才认定源帧率真的变了。
    this._srcRateGuardCount = 0;
    this._mediaDtMin = 0;
    this._mediaDtRef = 0;             // ★ 2026-12-25：已知帧间隔参考（跨 1s 窗口保留，用于剔除噪声差值）
    this._dtSmallRejects = 0;         // ★ 2026-12-25：连续被剔除的过小差值计数（持续出现则接受为真实提帧）
    this._lastMediaTime = -1;
    // ★ 2.2.4：已采到的有效 mediaTime 差值个数（帧率上限起播判定用：样本
    //   不足时先不启动 RIFE，避免 60fps 源偶发隔帧被当成 30fps 白跑调优）
    this._mediaSamples = 0;
    // ★ 1.2.56：单帧提交耗时（CPU 侧，含 getCurrentTexture 的背压等待）。
    //   processingDuration 是媒体管线延迟，不是我们的开销：48ms 可能只是 2 帧在途，
    //   也可能是 GPU 队列被我们堵住。要分清只能自己掐表。
    this._renderMs = 0;             // 上一窗口均值
    this._renderMsMaxWin = 0;       // 上一窗口峰值
    this._renderMsSum = 0;
    this._renderMsCount = 0;
    this._renderMsMax = 0;
    // ★ 阶段 2：弱机自适应降档。_renderMs 窗口均值已有consumer：
    //   连续 3 窗超预算 60% → 退让（renderScale→双层→deband→CAS），
    //   连续 10 窗低于 35% → 回升。不写存储，仅会话内生效。
    this._autoDegradeLevel = 0;     // 0=无降档，1=renderScale 0.85，2=0.75，3=关双层，4=关deband，5=关CAS
    this._autoDegradeOverBudget = 0;  // 连续超预算窗口计数
    this._autoDegradeUnderBudget = 0; // 连续低于预算窗口计数
    this._autoDegradeLastActionAt = 0; // 上次退/升动作时间戳（2s 冷却）
    this._autoDegradeStartAt = 0;    // 起播时间戳（5s 预热）
    this._autoDegradeOriginalSettings = null; // 降档前的 settings 浅拷贝（恢复用）
    // ★ 1.2.57：浏览器侧丢帧。rVFC 只对「上屏了的帧」回调，被丢的帧不进回调，
    //   所以缺的那部分只能靠 getVideoPlaybackQuality() 的累计值求差。
    this._pqPrev = null;            // 上一次采样的 { total, dropped }
    this._dropFps = 0;              // 每秒丢弃（解码了但没上屏）
    this._decodedFps = 0;           // 每秒解码产出（低 = 解码器自己跳帧）
    this._droppedTotal = 0;
    this._decodedTotal = 0;
    this._srcW = 0;
    this._srcH = 0;
    this._repaintHandle = 0;
    this._dprQuery = null;
    this._onDprChange = null;
    this.nijiLucidCanvas = null;
    // ★ 默认走 import（Intel/NVIDIA 真零拷贝，AMD 无额外成本）
    this.useExternalTexture = true;
    this.bindGroupLayout = shared.getExternalLayout();

    // 1.3.16 / P3：统一走 _requestRepaint，由 _drawOnce 的闸去重。
    // 原来这四个 handler 直调 _renderFrame，绕过 _isFramePending。
    // ★ 2.2.32 修复：暂停/恢复/seek 必须标记「跨 discontinuity」——
    //   RIFE 的 prev/mid 是跨帧连续的，暂停前的旧帧与恢复后的新帧毫无相似性，
    //   若直接拿旧 prev 生成 mid 就是双重曝光（拖影）。旧实现只靠 rVFC now 差
    //   >250ms 判定，短暂停/时基跳变会漏判。这里显式打标，_rifeOnSourceTick
    //   首拍据此无条件作废在途对。
    this._onPlay = () => {
      this._rifeResumePending = true;   // 下一源帧 tick 作废跨暂停状态
      this._stopRifePausedKeepalive();  // ★ P0-B：恢复播放 → 停定格定时器
      this._resetRifeDecisionWindows(); // ★ P0-A：暂停/恢复 = 新基线，清压力/miss/节拍窗口
      this._resetMediaFpsSampling();    // ★ 2026-12-25：跨暂停 mediaTime 边界样本作废
      this._rifeResumeGraceUntil = this._rifeNowMs() + _RIFE_RESUME_GRACE_MS;
      this._requestRepaint();
    };
    // ★ 2.2.32 + P0-B：暂停时同步画一帧定格，之后由 200ms 定时器低频维持（不再 60Hz rAF）；
    //   P0-A：暂停/结束不是性能压力 —— 清决策窗口并刷新预热计时，停 rAF 呈现循环。
    this._onPause = () => {
      this._rifePausedDrawAt = 0;       // 允许定格首拍立即画
      this._resetRifeDecisionWindows();
      this._stopRifePresenter();
      this._requestRepaint();
      this._drawOnce();                 // 同步补一帧，不等 rAF
      this._startRifePausedKeepalive();
    };
    // ★ P0-B：视频自然结束同样进入定格空闲态（ended 不保证触发 pause 事件）
    this._onEnded = () => { this._onPause(); };
    // ★ 2026-12-25（seek 抖动）：seeking 先到 —— 立即冻结呈现/生成并清决策窗口。
    //   播放中拖动进度条期间不再继续播放/抽取旧位置槽位与生成跨 seek 的 mid。
    // ★ 2026-12-26（起拖更抖根因）：冻结基准必须是「此刻已上屏的帧」而不是 _rifeMidTex：
    //   _rifeMidTex 是最新完成生成的 mid，可能还在队列/lead 之后未上屏（或属于在途生成）。
    //   旧实现在 seeking 当拍 _requestRepaint -> _drawOnce 走 _rifeFrameTexForDraw 取
    //   _rifeMidTex，且冻结循环也优先 _rifeMidTex：起拖瞬间画面前跳一帧再冻住；拖动中
    //   在途生成 .then 还会改写 _rifeMidTex，200ms 重绘再次跳变。这里：
    //   ① 钉住 _rifeSeekingTex（播放中=最后实际绘制的帧；暂停中=暂停定格帧）；
    //   ② 递增 epoch 作废在途生成（旧位置的 mid 不再落地）；
    //   ③ 连续 seeking 事件只刷新超时基准，不重复清窗口/换钉帧；
    //   ④ 不再 _requestRepaint（画布上本来就是该帧，避免自由重绘取到 _rifeMidTex）。
    this._onSeeking = () => {
      const nowS = this._rifeNowMs();
      if (this._rifeSeeking) {
        this._rifeSeekingAt = nowS;   // 持续拖动：刷新超时基准，冻结帧/窗口保持不变
        return;
      }
      const pausedS = !this.video || this.video.paused || this.video.ended;
      const prevS = (this._rifeHasPrev && this._rifePrevTex) ? this._rifePrevTex : null;
      this._rifeSeekingTex = pausedS
        ? (typeof this._rifePausedFreezeTex === 'function'
          ? this._rifePausedFreezeTex() : (this._rifeMidTex || prevS))
        : (this._rifeLastShownTex || this._rifeMidTex || prevS);
      this._rifeSeeking = true;
      this._rifeSeekingAt = nowS;
      this._rifeSeekingDrawAt = 0;
      this._rifeResumePending = true;
      this._rifeEpoch = (this._rifeEpoch || 0) + 1;   // 作废在途生成（不写回 _rifeMidTex）
      this._rifeGenPending = false;
      this._resetRifeDecisionWindows();
      this._resetMediaFpsSampling();
    };
    this._onSeeked = () => {
      this._rifeSeeking = false;        // seek 完成：解除呈现/生成冻结
      this._rifeSeekingAt = 0;
      this._rifeSeekingDrawAt = 0;
      this._rifeSeekingTex = null;
      this._rifeResumePending = true;   // seek 同样是画面不连续
      // ★ 2026-12-25（腾讯视频问题 2）：seek 空档不是性能压力 —— 清决策窗口（与 _onPlay 对齐，
      //   避免拖动产生的一次性空档 miss 进入 3s 健康窗误降档），并给 seek 专用短宽限
      //   （重建期空槽只画实时源帧、不计 miss）。
      this._resetRifeDecisionWindows();
      this._rifeResumeGraceUntil = this._rifeNowMs() + _RIFE_SEEK_GRACE_MS;
      // ★ 2026-12-25（seek 抖动第二轮）：丢弃跨 seek 的 mediaTime 样本（下一帧只作基线），
      //   防止 seek 落点差值（尤其 <1 帧的小正差值）污染 _mediaDtMin → 源帧率估计飙升 1s。
      this._resetMediaFpsSampling();
      // 播放中 seek：立即作废旧位置槽位/prev/在途生成 —— 旧实现等下一源帧 tick 才重置，
      //   seeked 后到新帧到达的空窗里呈现循环继续抽取旧位置槽位（画面回跳/抖动）。
      //   暂停态 seek 保留定格纹理（否则暂停看护无图可重绘），等恢复播放首个 tick 重建。
      if (!this.video || (!this.video.paused && !this.video.ended)) {
        this._resetRifePairContinuity();
        this._rifeLeadUntil = 0;
        this._rifeNextSlotAt = 0;
        this._rifeSnapLastAt = 0;
      }
      this._requestRepaint();
    };
    // ★ 2026-12-25（腾讯视频问题 1）：换源事件（emptied/loadstart）立即轻量重置 ——
    //   预加载顺切/切集瞬间 readyState 可能 <2（_renderFrame 在 notready 早退，_syncSourceState
    //   不会执行）；事件先清旧源失败退避与 RIFE 连续性/决策窗口，并标记待全量换源重判。
    this._onSourceLoad = () => { this._noteSourceSwitch(); };
    this._onLoadedData = () => {
      // 新片源解码链是新的，一次失败不代表这条链仍不可用：立即给 external 一次机会
      // （_maybeRestoreExternal 会自己跳过「用户显式选了 copy/snapshot」的情况）
      if (this._externalRetryAt) this._externalRetryAt = Date.now();
      this._requestRepaint();
    };

    this._setup();
  }

  _setup() {
    const video = this.video;
    // P1-5：EME 受保护媒体（Widevine / PlayReady）drawImage 通常不抛 SecurityError，
    // 而是画成黑帧 —— 若照常接管，黑帧会盖在原视频上，用户看到整块黑屏。
    // 判定优先于 isVideoPixelReadable（后者对 DRM 会误判为可读）。
    if (isDRMProtected(video)) {
      this.drmProtected = true;
      this.sourceIsHDR = false;
      this.failed = true;
      return;
    }
    if (!isVideoPixelReadable(video)) {
      this.sourceIsHDR = false;
      this.tainted = true;
      this.failed = true;
      return;
    }
    // P1-5：有的播放器先播放、后建 MediaKeys，_setup 时 mediaKeys 还是 null。
    // encrypted 事件是「这段内容走 EME」的可靠信号，收到就交回原视频。
    this._onEncrypted = () => this._abortForDRM('encrypted 事件');
    try { video.addEventListener('encrypted', this._onEncrypted); } catch {}
    this.probe = probeSource(video);
    this.sourceIsHDR = this.probe.isHDR;
    // ★ 2.1：渲染器建好时元数据必然已到（准入要求 readyState ≥ 2），
    //   兜底把真实比例锁上 —— 覆盖 managers 扫描与激活之间的漏网情况
    correctVideoAspect(video);
    // ★ HDR 源不再一律跳过：auto 模式按探测到的传输函数走 PQ/HLG 解码专线
    this.hdrMode = resolveHDRMode(this.settings, this.probe);
    if (this.sourceIsHDR && this.hdrMode === 0 && shouldSkipHDRSource(this.settings)) {
      // L1：早退路径也要解绑 encrypted —— 否则播放器稍后建好 MediaKeys 时，
      // 迟到的 encrypted 会在一个 failed 且从未激活的渲染器上触发 _abortForDRM。
      // destroy() 对未 setup 的渲染器是安全的（全程 null 守卫），直接走它。
      this.destroy();
      this.failed = true;
      return;
    }

    // ★ 取帧方式 + 手动裁切：单点求解（_setup / updateSettings / 换源重检共用）
    const capture = this._resolveCaptureMode();
    this._cropTopPx = capture.cropTopPx;
    this._autoSnapshot = capture.autoSnapshot;
    this.useExternalTexture = capture.useExternal;
    this.bindGroupLayout = capture.useExternal
      ? this.shared.getExternalLayout()
      : this.shared.getCopyLayout();

    const container = video.parentElement || document.body;
    this.container = container;

    this.canvas = document.createElement('canvas');
    this.canvas.className = '__extension_hdrvideocanvas';
    Object.assign(this.canvas.style, {
      position: 'absolute',
      pointerEvents: 'none',
      // ★ 必须与同级弹幕/字幕层处于同一层级（0），靠 DOM 顺序压在原视频之上；
      //   若设成 1 会盖住播放器后插入的弹幕层（斗鱼/B站都会中招）
      zIndex: '0',
    });

    this._positionAcquired = acquireRelativeContainer(container);

    video.insertAdjacentElement('afterend', this.canvas);
    this.context = this.canvas.getContext('webgpu');
    if (!this.context) {
      this.failed = true;
      this._cleanupCanvas();
      return;
    }

    this._configureCanvas();
    if (!this.pipeline) {
      this.failed = true;
      this._cleanupCanvas();
      return;
    }

    this._createUniformBuffer();
    // ★ 1.3.35：探针管线在 setup 期预建 —— 构建走 createPipelineCheckedAsync
    //   （与主管线同口径），不在 setup 同步编译，也不留到 T+10s 首探在播放中的
    //   渲染主线程上首次编译。失败只是「本次无读数」，探针本体自己降级停用。
    if (this.settings?.autoTune?.enabled !== false) {
      try { void this.shared.getNoiseProbePipeline(this.useExternalTexture); } catch {}
    }
    this._updateCanvasSize();

    // P2-2：拖窗口时 ResizeObserver 可能连发几十次，rAF 合并到一帧只画一次
    const raf = typeof requestAnimationFrame === 'function'
      ? requestAnimationFrame : (fn) => setTimeout(fn, 0);
    this.resizeObserver = new ResizeObserver(() => {
      if (this._resizePending) return;
      this._resizePending = true;
      raf(() => {
        this._resizePending = false;
        if (!this.destroyed) this._updateCanvasSize();
      });
    });
    this.resizeObserver.observe(video);

    this._videoResizeHandler = () => {
      if (this._resizePending) return;
      this._resizePending = true;
      raf(() => {
        this._resizePending = false;
        if (!this.destroyed) this._updateCanvasSize();
      });
    };
    video.addEventListener('loadedmetadata', this._videoResizeHandler);
    video.addEventListener('resize', this._videoResizeHandler);
    // ★ 1.2.51：画布上限依赖 DPR，窗口拖到另一块屏（100% ↔ 150%）时要重算
    this._watchDevicePixelRatio();
  }

  _cleanupCanvas() {
    if (this.canvas && this.canvas.parentElement) {
      this.canvas.parentElement.removeChild(this.canvas);
    }
    this.canvas = null;
    if (this._positionAcquired) {
      releaseRelativeContainer(this.container);
      this._positionAcquired = false;
    }
  }

  _configureCanvas() {
    const wantHDR = HDR_DISPLAY_AVAILABLE && this.settings?.canvasMode !== 'sdr';
    if (wantHDR) {
      try {
        this.context.configure({
          device: this.device,
          format: 'rgba16float',
          toneMapping: { mode: 'extended' },
          alphaMode: 'premultiplied',
        });
        this.canvasFormat = 'rgba16float';
        this.pipeline = this.useExternalTexture
          ? this.shared.getExternalPipeline(this.canvasFormat)
          : this.shared.getCopyPipeline(this.canvasFormat);
        if (this.pipeline) {
          console.log('[HDR Vision] Video canvas configured as HDR (rgba16float + extended), path:', this.useExternalTexture ? 'external' : 'copy');
          return;
        }
      } catch (e) {
        console.warn('[HDR Vision] HDR configure failed, falling back to SDR:', e);
      }
    }

    try {
      const format = navigator.gpu.getPreferredCanvasFormat();
      this.context.configure({
        device: this.device,
        format: format,
        alphaMode: 'premultiplied',
      });
      this.canvasFormat = format;
      this.pipeline = this.useExternalTexture
        ? this.shared.getExternalPipeline(this.canvasFormat)
        : this.shared.getCopyPipeline(this.canvasFormat);
      console.log('[HDR Vision] Video canvas configured as SDR:', format, 'path:', this.useExternalTexture ? 'external' : 'copy');
    } catch (e) {
      console.error('[HDR Vision] Failed to configure canvas:', e);
      this.canvasFormat = null;
      this.pipeline = null;
    }
  }

  _createUniformBuffer() {
    // ★ 缓冲长度来自 UNIFORM_FIELDS 推导的 UNIFORM_BYTES，不写死字节数
    this.uniformBuffer = this.device.createBuffer({
      size: UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
  }

  // 源尺寸（nijiLucidCanvas 在场时 copy 路径拷的就是它 —— 以它为准，否则回退
  //   video 尺寸）。三处消费者（目标尺寸 / 画布尺寸 / 上传量估算）共用一份，
  //   避免「overlay 在场但某处仍按 video 尺寸算」这类只在一处发生的分叉。
  //   1.5.0：返回形状与 _getTargetSize 对齐（{width, height}）—— 两个尺寸
  //   helper 不再各用一套键名，调用点解构不再做 w↔width 映射。
  _sourceSize() {
    const n = this.nijiLucidCanvas;
    if (n) return { width: n.width, height: n.height };
    return { width: this.video?.videoWidth || 0, height: this.video?.videoHeight || 0 };
  }

  _getTargetSize() {
    const { width: srcW, height: srcH } = this._sourceSize();
    if (!srcW || !srcH) return { width: 0, height: 0 };

    // ★ 1.2.51：画布不必比「它在屏幕上实际占的像素」更大。
    //   旧实现只乘 renderScale：4K 源放进 720p 播放器仍然分配 4K 交换链、逐像素
    //   跑完整条色调链路（约 9 倍片元开销、rgb16float 交换链约 130MB），而多出来
    //   的细节在合成器那一步被一次双线性缩小时就已经丢了 —— 纯属白算。
    //   收敛规则：min(显示尺寸 × DPR)，只缩不放；单一系数，宽高比不会歪。
    //   画质靠 shader 的多点降采样（sampleVideoBase）保证，而不是靠超额分辨率。
    //   window.__hdrVisionSizeCap = false 可在控制台关掉，用于 A/B 对照。
    //   （页面控制台改不到隔离世界，改用 <html data-hdr-vision-size-cap="off">，见下）
    let cap = 1;
    const disp = this._displaySize;
    // A/B 逃生阀。内容脚本跑在隔离世界，页面控制台改 window.* 是改不到这里的，
    // 所以必须同时认一个「页面能写」的信号：<html data-hdr-vision-size-cap="off">。
    // 控制台里 `document.documentElement.dataset.hdrVisionSizeCap='off'` 再动一下窗口即可。
    const pageOff = typeof document !== 'undefined' && document.documentElement &&
      document.documentElement.getAttribute('data-hdr-vision-size-cap') === 'off';
    const capEnabled = !pageOff &&
      (typeof window === 'undefined' || window.__hdrVisionSizeCap !== false);
    // display 为 0 说明元素此刻不可见（display:none / 折叠）。这时不能收敛 ——
    // 否则会把画布压成 1×1，等它重新出现前都是糊的。
    if (disp && disp.width >= 2 && disp.height >= 2 && capEnabled) {
      const dpr = this._devicePixelRatio || 1;
      cap = Math.min(1, (disp.width * dpr) / srcW, (disp.height * dpr) / srcH);
    }

    const scale = scaleForSize(this.settings, srcW, srcH) * cap;
    this._sizeCap = cap;   // 诊断用：1 表示「显示所需像素已 ≥ 源」，无收敛空间

    if (scale >= 1.0) {
      return { width: srcW, height: srcH };
    }

    return {
      width: Math.max(1, Math.round(srcW * scale)),
      height: Math.max(1, Math.round(srcH * scale)),
    };
  }

  // external 纹理里的解码补齐行：1080p 的 coded 高度是 1088（16 对齐），
  // importExternalTexture 会把多出来的行一并给出，而这些行色度被清零 → 纯绿。
  // drawImage / VideoFrame 只暴露 visibleRect，看不到它们；API 也只说得出「多了几行」，
  // 说不出「在哪一侧」（Chrome 的 visibleRect 恒报 top = 0），所以只能由像素实测决定。
  // 顺序：16 对齐的可证明推算 → GPU 实测 → 探针确认 0 行 → 未知则不裁。
  _externalPad() {
    const h = this.video?.videoHeight || this._srcH || 0;
    const none = { texH: 0, top: 0, bottom: 0, topUV: 0, bottomUV: 0, measured: false };
    if (!this.useExternalTexture || !h) return none;

    // 1) 可见高已 16 对齐：编码器只会往上补到下一个 16 的倍数，而它自己就是倍数，
    //    所以 coded == visible，必定没有补齐行（4K / 720p 走这里）。
    //    放在实测之前是刻意的：它挡的是「上一支片子的 _padUV 还没清干净」这类脏数据。
    if (h % 16 === 0) return { texH: h, top: 0, bottom: 0, topUV: 0, bottomUV: 0, measured: true };

    // 2) GPU 实测（_padUV 由 _runPadProbe 写入，top/bottom 各自独立）
    const uv = this._padUV;
    if (uv && (uv.top > 0 || uv.bottom > 0)) {
      const visScale = Math.max(0.05, 1 - uv.top - uv.bottom);
      const texH = Math.round(h / visScale);
      const top = Math.round(uv.top * texH);
      return {
        texH,
        top,
        bottom: Math.max(0, texH - h - top),
        topUV: uv.top,
        bottomUV: uv.bottom,
        measured: true,
      };
    }
    // 3) 探针跑完且一行都没数到：这个源真的没有补齐行（HEVC / AV1 常见）
    if (this._padProbeState === 'done') {
      return { texH: h, top: 0, bottom: 0, topUV: 0, bottomUV: 0, measured: true };
    }
    // 4) 还没测完 / 测失败：不裁。宁可留一条绿线，也不要把画面整体挪 8 行。
    return { texH: h, top: 0, bottom: 0, topUV: 0, bottomUV: 0, measured: false };
  }

  // 探一次补齐行。只在「外部纹理 + 高度非 16 对齐」时可能发生，
  // 每次源尺寸变化跑一遍（32×32 像素 ×2），失败重试 3 次后放弃并保持不裁。
  _maybeProbePad(srcW, srcH) {
    const h = srcH || 0;
    if (!this.useExternalTexture || !h) return;
    if (h % 16 === 0) {
      this._padUV = null;
      this._padProbeKey = null;
      this._padProbeState = 'skip';
      return;
    }
    // 键里必须带源地址：同为 1080p 的两个片源，编码不同则补齐行数可能不同
    // （H.264 常见 16 行，HEVC 可能 0 行）。只按尺寸缓存会跨集沿用旧测量。
    const srcUrl = this.video?.currentSrc || this.video?.src || '';
    const key = srcUrl + '|' + srcW + 'x' + h;
    if (this._padProbeKey === key) return;
    this._padProbeKey = key;
    this._padProbeRetries = 0;
    this._padUV = null;                 // 源变了，上一份测量作废
    this._padProbeState = 'running';
    // 等解码器出第一帧：importExternalTexture 在没有可用帧时会抛，属于正常时序。
    this._schedulePadProbe(key, 60);
  }

  _schedulePadProbe(key, delay) {
    if (this._padProbeTimer) clearTimeout(this._padProbeTimer);
    this._padProbeTimer = setTimeout(() => {
      this._padProbeTimer = null;
      this._runPadProbe(key);
    }, delay);
  }

  async _runPadProbe(key) {
    if (this.destroyed || key !== this._padProbeKey) return;
    const shared = this.shared;
    if (!shared || shared._disposed || typeof shared.withProbeLock !== 'function') return;
    let top = 0;
    let bottom = 0;
    let ok = false;
    try {
      const res = await shared.withProbeLock(async () => ({
        top: await this._probePadStrip(1),
        bottom: await this._probePadStrip(-1),
      }));
      // null = 这次没跑起来（管线还在异步编译 / 纹理还没建好），
      // 与「跑起来了但一行绿都没数到」是两件事，不能都当 0。
      if (res && res.top != null && res.bottom != null) {
        top = res.top;
        bottom = res.bottom;
        ok = true;
        // 解码器说 coded 比可见高，像素却一行绿都数不到 —— 两边矛盾，按没测到处理。
        const apiPad = !!(this.probe?.padded && this.probe.codedHeight > this._srcH + 1);
        if (!top && !bottom && apiPad) ok = false;
      }
    } catch (e) {
      ok = false;
    }
    if (this.destroyed || key !== this._padProbeKey) return;
    if (!ok) {
      this._padProbeRetries = (this._padProbeRetries || 0) + 1;
      if (this._padProbeRetries <= 3) {
        this._schedulePadProbe(key, 400 * this._padProbeRetries);
        return;
      }
      this._padProbeState = 'failed';
      this._padUV = null;
      return;
    }
    // 整条探针都是绿 → 不可信（纯绿画面，或采样越界），退回不裁
    if (top >= PAD_PROBE_ROWS || bottom >= PAD_PROBE_ROWS ||
        top + bottom >= PAD_PROBE_ROWS) {
      top = 0;
      bottom = 0;
    }
    const h = this._srcH || this.video?.videoHeight || 1080;
    // 探针把 32 行铺在 32/texH0 的 uv 区间里 → 每行占 1/texH0。
    // texH0 只用来把「行」换算成 uv，纹理真实高度不需要知道。
    const texH0 = Math.max(16, Math.ceil(h / 16) * 16);
    const perRow = 1 / texH0;
    this._padUV = (top || bottom)
      ? { top: top * perRow, bottom: bottom * perRow }
      : null;
    this._padProbeState = 'done';
    this._padRows = { top, bottom };
    this._updateCanvasSize();
    this._updateUniformBuffer(true);
    this._requestRepaint();
  }

  // 渲染纹理首（dir>0）或尾（dir<0）32 行并读回，返回「从边缘起连续绿偏的行数」。
  // 跑不起来时返回 null（不是 0）—— 0 是「数过了，没有」，两者不能混。
  async _probePadStrip(dir) {
    const shared = this.shared;
    const pipeline = await shared.getProbePipeline(this.useExternalTexture);
    if (!pipeline) return null;
    const W = PAD_PROBE_COLS;
    const H = PAD_PROBE_ROWS;
    const { texture, buffer } = shared.getProbeTargets();
    if (!this._probeUniform) {
      this._probeUniform = this.device.createBuffer({
        size: UNIFORM_BYTES,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
    }
    const data = new Float32Array(UNIFORM_FLOATS);
    const lutReady = shared.toneLut.update(this.settings.bt2446a);
    computeUniformData(this.settings, W, H, 1 / W, 1 / H, 0, null, data, {
      outputIsHDR: true,
      hdrMode: this.hdrMode,
      inputBT2020: this.probe?.bt2020 === true,
      lutReady,
    });
    // 纯测量：去掉曝光 / 饱和度 / 整体增益，只看解码结果的色相
    data[UF_EXPOSURE] = 1.0;
    data[UF_SATURATION] = 1.0;
    data[UF_SKIP_SATURATION] = 1.0;
    data[UF_OUTPUT_GAIN] = 1.0;
    // uv 覆盖首（或尾）32 行：每行 1/texH0，行内整宽
    const h = this._srcH || this.video?.videoHeight || 1080;
    const texH0 = Math.max(16, Math.ceil(h / 16) * 16);
    data[UF_UV_SCALE_X] = 1.0;
    data[UF_UV_OFFSET_X] = 0.0;
    data[UF_UV_SCALE_Y] = dir * (H / texH0);
    data[UF_UV_OFFSET_Y] = dir > 0 ? 0.0 : 1.0;
    this.device.queue.writeBuffer(this._probeUniform, 0, data);

    let bindGroup;
    if (this.useExternalTexture) {
      const ext = this.device.importExternalTexture({ source: this.video });
      bindGroup = this.device.createBindGroup({
        layout: shared.getExternalLayout(),
        entries: [
          { binding: 0, resource: ext },
          { binding: 1, resource: shared.sampler },
          { binding: 2, resource: { buffer: this._probeUniform } },
          { binding: 3, resource: shared.toneLut.view },
          { binding: 4, resource: shared.toneLut.sampler },
          { binding: 5, resource: this._prevFrameView() || shared.toneLut.view },
        ],
      });
    } else {
      if (!this.videoTexture) return null;
      bindGroup = this.device.createBindGroup({
        layout: shared.getCopyLayout(),
        entries: [
          { binding: 0, resource: this.videoTexture.createView() },
          { binding: 1, resource: shared.sampler },
          { binding: 2, resource: { buffer: this._probeUniform } },
          { binding: 3, resource: shared.toneLut.view },
          { binding: 4, resource: shared.toneLut.sampler },
          { binding: 5, resource: this._prevFrameView() || shared.toneLut.view },
        ],
      });
    }

    const encoder = this.device.createCommandEncoder();
    const pass = encoder.beginRenderPass({
      colorAttachments: [{
        view: texture.createView(),
        loadOp: 'clear',
        storeOp: 'store',
        clearValue: { r: 0, g: 0, b: 0, a: 1 },
      }],
    });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindGroup);
    pass.draw(3);
    pass.end();
    encoder.copyTextureToBuffer(
      { texture },
      { buffer, bytesPerRow: W * 8, rowsPerImage: H },
      { width: W, height: H, depthOrArrayLayers: 1 }
    );
    this.device.queue.submit([encoder.finish()]);

    await buffer.mapAsync(GPUMapMode.READ);
    let u16;
    try {
      u16 = new Uint16Array(buffer.getMappedRange().slice(0));
    } finally {
      // 读回异常时也必须 unmap，否则缓冲永久 mapped，后续探测全部失败。
      try { buffer.unmap(); } catch {}
    }
    return this._countGreenRows(u16, W, H);
  }

  // 补齐行 = 色度平面被清零 → 转 RGB 是纯绿。判据用「色相 + 整行一致」，
  // 不用固定色值：补齐行的亮度会跟着最后一行画面走（有的很亮，有的接近黑），
  // 但 R/B 恒近 0、G 明显更高。整行 32 列都要满足，避免把绿色画面当成补齐。
  _countGreenRows(u16, W, H) {
    // R/B 必须几乎为 0（8bit 下 < 1），G 只要不为黑 —— 补齐行的亮度会跟最后一行
    // 画面走，从接近黑到很亮都可能，钉死色值必然漏判。
    const RB_MAX = 0.004;
    const G_MIN = 0.003;
    let n = 0;
    for (let y = 0; y < H; y++) {
      let all = true;
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4;
        const r = halfToFloat(u16[i]);
        const b = halfToFloat(u16[i + 2]);
        const g = halfToFloat(u16[i + 1]);
        if (!(r < RB_MAX && b < RB_MAX && g > G_MIN)) {
          all = false;
          break;
        }
      }
      if (!all) break;
      n++;
    }
    return n;
  }

  _updateCanvasSize() {
    const video = this.video;
    if (!this.canvas || !this.container) return;

    // P2-8：共享轮询结果，缺少 resize 时也能发现 overlay canvas
    this.nijiLucidCanvas = pollNijiLucid();

    const { width: srcW, height: srcH } = this._sourceSize();
    if (!srcW || !srcH) return;

    const videoRect = video.getBoundingClientRect();
    const containerRect = this.container.getBoundingClientRect();

    // ★ 边框会把内容盒往里推：直接用 rect 会整体偏移，表现为顶部/边缘露出一条原视频
    const borderX = video.clientLeft || 0;
    const borderY = video.clientTop || 0;
    const elemWidth = video.clientWidth || videoRect.width;
    const elemHeight = video.clientHeight || videoRect.height;

    let objectFit = 'contain';
    try { objectFit = getComputedStyle(video).objectFit || 'contain'; } catch {}

    const videoAspect = srcW / srcH;
    const elemAspect = elemWidth / elemHeight;

    let displayWidth = elemWidth;
    let displayHeight = elemHeight;
    let uvScaleX = 1;
    let uvScaleY = 1;
    let uvOffsetX = 0;
    let uvOffsetY = 0;

    if (videoAspect && isFinite(videoAspect)) {
      if (objectFit === 'cover') {
        // 画面被裁切填满元素：画布铺满，靠 UV 裁掉超出部分
        if (elemAspect > videoAspect) {
          uvScaleX = videoAspect / elemAspect;      // 左右被裁
          uvOffsetX = (1 - uvScaleX) / 2;
        } else {
          uvScaleY = elemAspect / videoAspect;      // 上下被裁
          uvOffsetY = (1 - uvScaleY) / 2;
        }
      } else if (objectFit === 'none') {
        displayWidth = srcW;
        displayHeight = srcH;
      } else if (objectFit === 'fill') {
        displayWidth = elemWidth;
        displayHeight = elemHeight;
      } else {
        // contain（默认）：等比缩放并居中
        if (elemAspect > videoAspect) {
          displayHeight = elemHeight;
          displayWidth = displayHeight * videoAspect;
        } else {
          displayWidth = elemWidth;
          displayHeight = displayWidth / videoAspect;
        }
      }
    }

    const offsetX = (elemWidth - displayWidth) / 2;
    const offsetY = (elemHeight - displayHeight) / 2;
    // 不取整：取整会在边缘和 fractional 布局之间留下 1px 缝隙（顶部瑕疵的常见来源）
    const left = videoRect.left + borderX - containerRect.left + offsetX;
    const top = videoRect.top + borderY - containerRect.top + offsetY;

    // ★ 2026-12-27（RIFE 输出画布修复 1）：先存一份只含 object-fit 的参数。
    //   RIFE 渲染绑定的 mid/源帧纹理内容区只有可见帧，补齐行在 _copyVideoToRifeTex
    //   已裁掉；输出端若再把下面 pad 修正叠加到 k 修正上，1080p external 源会被裁
    //   两次（visScale × ky），底部约 8 行被切 + 纵向拉长 ~0.75%。
    this._uvParamsFit = {
      scaleX: uvScaleX, scaleY: uvScaleY, offsetX: uvOffsetX, offsetY: uvOffsetY,
    };

    // ★ 1.2.64：只采可见区，全部用 uv 表达 —— 不依赖纹理真实高度。
    //   采样窗严格等于 [topUV, 1 - bottomUV]：既不缺行（绿线），也不越界（错位）。
    //   offset 要一起乘 visScale，否则 contain 留边时窗口会多移一点。
    // 换源先作废上一份实测，否则本次会用旧片子的裁切值套新片子。
    this._maybeProbePad(srcW, srcH);

    const pad = this._externalPad();
    if (pad.measured && (pad.topUV > 0 || pad.bottomUV > 0)) {
      const visScale = 1 - pad.topUV - pad.bottomUV;
      uvScaleY *= visScale;
      uvOffsetY = uvOffsetY * visScale + pad.topUV;
    }
    this._extPad = pad;

    const prevUV = this._uvParams;
    this._uvParams = { scaleX: uvScaleX, scaleY: uvScaleY, offsetX: uvOffsetX, offsetY: uvOffsetY };
    // ★ 2.2.0：RIFE mid 的 UV 修正（内容区/纹理双轴）不在这里乘 —— 布局函数
    //   只在画布尺寸变化时重跑，tier 升降不触发，UV 会停在旧档系数（升回 720p
    //   后仍按 480p 的 kx 采样 = 横向压缩 + 偏移）。修正移到 _updateUniformBuffer
    //   每帧应用，tier 一变立即生效。

    this.canvas.style.left = `${left.toFixed(2)}px`;
    this.canvas.style.top = `${top.toFixed(2)}px`;
    this.canvas.style.width = `${displayWidth.toFixed(2)}px`;
    this.canvas.style.height = `${displayHeight.toFixed(2)}px`;

    // ★ 1.2.51：把「画面实际占多少 CSS 像素」与当前 DPR 记下来，_getTargetSize
    //   据此给画布设上限。源尺寸也要记，shader 需要它算缩小倍率。
    this._displaySize = { width: displayWidth, height: displayHeight };
    this._devicePixelRatio = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
    this._srcW = srcW;
    this._srcH = srcH;

    const { width, height } = this._getTargetSize();
    if (width > 0 && height > 0 &&
        (this.canvas.width !== width || this.canvas.height !== height)) {
      this.canvas.width = width;
      this.canvas.height = height;
      this._configureCanvas();
      if (!this.pipeline) return;
      this._updateUniformBuffer(true);
      // ★ 1.2.51：画布尺寸现在随窗口/播放器大小变化（以前只在源尺寸变化时变）。
      //   暂停时 rVFC 不再回调，重建交换链后没人绘制 → 一块黑矩形。这里补一帧。
      this._requestRepaint();
    }

    // uv 变了但画布尺寸没变时 uniforms 不会自己更新 —— 绿边裁切正好属于这种
    // （源尺寸不变、路径不变，只是补上了补齐行）。
    if (this.pipeline && prevUV &&
        (prevUV.scaleX !== uvScaleX || prevUV.scaleY !== uvScaleY ||
         prevUV.offsetX !== uvOffsetX || prevUV.offsetY !== uvOffsetY)) {
      this._updateUniformBuffer(true);
      this._requestRepaint();
    }
  }

  updateSettings(settings) {
    // P0-3：取帧路径、手动裁切、渲染缩放、画布模式原本只在 _setup() 里读取，
    // 改动后必须重新应用，否则控件「能调但没反应」，要刷新页面才生效。
    const prev = this.settings || {};
    const canvasChanged = prev.canvasMode !== settings.canvasMode;
    const captureChanged =
      (prev.capturePath || 'auto') !== (settings.capturePath || 'auto');
    const cropChanged = Math.round(prev.cropTopPx || 0) !== Math.round(settings.cropTopPx || 0);
    const scaleChanged = prev.renderScale !== settings.renderScale;

    this.settings = settings;
    this.probe = probeSource(this.video);
    // ★ 2.2.39：RIFE 基线（画质档/上限/跟随/倍率/插帧）变化 → 作废全量状态
    if (prev.rifeQualityMode !== settings.rifeQualityMode || prev.rifeMaxFps !== settings.rifeMaxFps
      || prev.rifeFollowRefresh !== settings.rifeFollowRefresh || prev.rifeMultiplier !== settings.rifeMultiplier
      || prev.frameInterpolation !== settings.frameInterpolation) this._resetRifeState();
    this.sourceIsHDR = this.probe.isHDR;
    // 阶段 2：设置更新重置降档（用户改设置 = 新的手动基线）
    this._resetAutoDegrade();
    // ★ 2.2.29：线性光 flow 估计开关 → 同步 dataset 标志给 rife.js（RT 缓存 key
    //   与 shader 编译都按它分叉），变化即作废在途 RIFE 状态
    if (prev.rifeLinearFlow !== settings.rifeLinearFlow) this._resetRifeState();
    if (document?.documentElement) {
      document.documentElement.dataset.rifeLinearFlow = settings.rifeLinearFlow ? '1' : '';
    }
    const mode = settings.hdrSourceMode || 'auto';
    if (mode !== 'auto') this._calibrationFallback = false;
    const prevHdrMode = this.hdrMode;
    this.hdrMode = (mode === 'auto' && this._calibrationFallback)
      ? 0
      : resolveHDRMode(settings, this.probe);

    // 1.3.32：用户把 HDR 源处理改成「跳过」时，已经存在的渲染器必须交回管理器。
    // 只把 hdrMode 置 0 会让扩展继续用 SDR 路径处理 HDR 帧 —— 与用户选择相反。
    // destroy() 会经 onDestroyed 让 manager 移除条目并恢复原视频。
    if (this.sourceIsHDR && this.hdrMode === 0 && shouldSkipHDRSource(settings)) {
      this.destroy();
      return;
    }

    // P2-1：hdrMode 决定 copy 路径用 rgba16float 还是 rgba8unorm 承接。
    // 从「跳过」切到「接管 PQ」时若不解除格式锁，10bit 信号会被继续塞进
    // rgba8unorm → PQ 量化成 8bit，暗部出现明显色带。纹理本身会按新格式
    // 重建（_ensureVideoTexture 比对 _videoTextureFormat），这里只需解锁。
    if (prevHdrMode !== this.hdrMode) this._resetCopyTarget();

    if (captureChanged || cropChanged) {
      const capture = this._resolveCaptureMode();
      this._cropTopPx = capture.cropTopPx;
      this._autoSnapshot = capture.autoSnapshot;
      this._cropDetected = false;       // 让顶部绿条自动检测重新跑一遍
      this._cropSrcKey = null;
      this.useExternalTexture = capture.useExternal;
      this.bindGroupLayout = capture.useExternal
        ? this.shared.getExternalLayout()
        : this.shared.getCopyLayout();
      this._resetCopyTarget();
    }

    // 画布模式变化需要重新 configure（8bit ↔ 16float 是两种 swapchain）
    if (canvasChanged || captureChanged || cropChanged) {
      this._configureCanvas();
    }
    // 缩放 / 画布 / 取帧路径变化都要按新的目标尺寸重排 canvas
    if (scaleChanged || canvasChanged || captureChanged || cropChanged) {
      this._updateCanvasSize();
    }
    this._updateUniformBuffer(true);
    // ★ 1.2.51：暂停时 rVFC 不回调，改完参数必须主动补一帧，否则画面停在旧值
    this._requestRepaint();
  }

  _uniformExtra() {
    // ★ 1.2.51：源 texel。画布收敛到显示尺寸后，shader 靠它算缩小倍率，
    //   deband/CAS/双层的半径也统一用源像素表达（见 shaders.js）。
    let srcW = this._srcW || this.video?.videoWidth || 0;
    let srcH = this._srcH || this.video?.videoHeight || 0;
    // 快照/画布回退路径的纹理已经是目标尺寸，倍率要按它算，否则会二次模糊。
    // （external 与直拷路径的纹理就是源尺寸，走上面两个值。）
    if (this._texUsesTarget) {
      const t = this._getTargetSize();
      if (t.width > 0 && t.height > 0) { srcW = t.width; srcH = t.height; }
    }
    // 1.3.27：每帧一次，返回的对象只被 computeUniformData 立刻读一遍就丢，
    //   没有调用方跨帧持有它（_getTargetSize 的返回值不同，那个仍每次新建）。
    //   复用实例字段，省掉每帧一次 8 属性对象分配。
    const x = this._uniformExtraOut || (this._uniformExtraOut = {});
    x.outputIsHDR = this.canvasFormat === 'rgba16float';
    x.outputLinear = this.canvasFormat === 'rgba16float' &&
      this.settings?.canvasEncoding === 'linear';
    x.hdrMode = this.hdrMode;
    x.inputBT2020 = this.probe?.bt2020 === true;
    x.sourceTexelWidth = srcW > 0 ? 1 / srcW : 0;
    x.sourceTexelHeight = srcH > 0 ? 1 / srcH : 0;
    // ★ 2026-12-27（RIFE 输出画布修复 2）：绑定纹理是 RIFE mid/源帧（texW×texH）时，
    //   sampleScaleRatio 必须按它的 texel 算倍率。sourceTexel* 仍是源视频 texel
    //   （deband / CAS 半径的语义不变），这里另给一组绑定纹理 texel；0 = 未绑定，
    //   shader 回退 sourceTexel*（非 RIFE / 旧 harness 零初始化逐位不变）。
    const rifeBound = this.settings?.frameInterpolation >= 2 && !this._rifeDegraded
      && this._rifeTexActive && this._rifeTexW && this._rifeTexH;
    x.boundTexelWidth = rifeBound ? 1 / this._rifeTexW : 0;
    x.boundTexelHeight = rifeBound ? 1 / this._rifeTexH : 0;
    // ★ 阶段 4：帧混合位置（0=原帧, 0.5=中间帧）
    x.frameIndex = this.settings?.frameInterpolation > 0 ? 0.5 : 0.0;
    // 指纹不变时 update 是空操作；上传失败时置 useLUT=0，跳过色调映射避免黑屏
    x.lutReady = this.shared?.toneLut
      ? this.shared.toneLut.update(this.settings.bt2446a) : false;
    return x;
  }

  _updateUniformBuffer(force = false) {
    if (!this.device || !this.uniformBuffer || !this.canvas) return;
    if (!this.canvas.width || !this.canvas.height) return;
    const texelW = 1.0 / this.canvas.width;
    const texelH = 1.0 / this.canvas.height;
    const data = this.lastUniformDataArray;
    // ★ 2.2.0：RIFE mid 的 UV 修正在这里每帧应用（不在布局函数 —— tier 升降
    //   不触发布局重算，UV 会停在旧档系数：升回 720p 后仍按 480p 的 kx 采样，
    //   画面横向压缩 + 偏移。内容区拷贝（853×480）+ 双轴修正保证严格源比例。
    let uv = this._uvParams || null;
    if (uv && this.settings?.frameInterpolation >= 2 && !this._rifeDegraded
        && this._rifeTexActive && this._rifeTexW && this._rifeContentW) {
      // 2026-12-27：RIFE 纹理内容区已裁掉补齐行（_copyVideoToRifeTex），输出端只用
      // 不含 pad 的 _uvParamsFit —— 旧实现拿已乘 visScale / 加 topUV 的 _uvParams
      // 再乘 ky，1080p external 源被双裁（底部 ~8 行丢失 + 纵向拉长 ~0.75%）。
      const fit = this._uvParamsFit || uv;
      const kx = this._rifeContentW / this._rifeTexW;
      const ky = (this._rifeContentH || this.video.videoHeight) / this._rifeTexH;
      const out = this._rifeUvOut || (this._rifeUvOut = {
        scaleX: 1, scaleY: 1, offsetX: 0, offsetY: 0,
      });
      out.scaleX = fit.scaleX * kx;
      out.scaleY = fit.scaleY * ky;
      out.offsetX = fit.offsetX * kx;
      out.offsetY = fit.offsetY * ky;
      uv = out;
    }
    computeUniformData(
      this.settings,
      this.canvas.width,
      this.canvas.height,
      texelW,
      texelH,
      this._frameSeed,
      uv,
      data,
      this._uniformExtra()
    );
    if (!force && this.lastUniformData && this._uniformDataEquals(this.lastUniformData, data)) {
      return;
    }
    if (!this.lastUniformData) this.lastUniformData = new Float32Array(UNIFORM_FLOATS);
    this.lastUniformData.set(data);
    this.device.queue.writeBuffer(this.uniformBuffer, 0, data);
  }

  _uniformDataEquals(a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  // ★ 一次性校准：auto 模式下，如果「PQ/HLG 标记」与实际像素不符
  //   （解码后大面积超出 SDR 白点），自动回退到 SDR 处理，避免整屏发白/霓虹高光。
  //   P1-3：只有拿到结论才置 _calibrated；探测被占用（排队后仍取不到）时退避重试。
  async _calibrateHDRSource() {
    if (this._calibrated || this.destroyed) return;
    // 本来就不是 HDR / 用户显式指定了模式：无需探测，直接收敛
    if (this.hdrMode === 0 || (this.settings?.hdrSourceMode || 'auto') !== 'auto') {
      this._calibrated = true;
      return;
    }
    try {
      const stat = await this._probeFrameStats();
      if (this.destroyed || this.failed) return;
      if (!stat) {
        this._retryCalibration();
        return;
      }
      this._calibrated = true;
      if (stat.above > 0.20) {
        const pct = Math.round(stat.above * 100);
        this.hdrMode = 0;
        this._calibrationFallback = true;
        // P2-1：降级到 SDR 后 copy 纹理没必要继续占 16float（8bit 只需要一半显存），
        // 解锁让下一次取帧按 rgba8unorm 重建。
        this._resetCopyTarget();
        console.warn(
          '[HDR Vision] HDR 标记与像素不符：' + pct +
          '% 像素超出 SDR 白点 1.6 倍，已自动按 SDR 处理'
        );
        this._updateUniformBuffer(true);
        this._renderFrame();
      }
    } catch (e) {
      this._calibrated = true;
      console.warn('[HDR Vision] 校准探测失败:', e);
    }
  }

  // 探测没拿到结论（共享探测被占用 / 纹理未就绪 / 管线未编好）→ 退避重试。
  // 旧实现直接 return 且 _calibrated 已置死，页面里只有第一个视频能被校准。
  _retryCalibration() {
    if (this.destroyed || this._calibrated || this._calibrationTimer) return;
    this._calibrationAttempts++;
    if (this._calibrationAttempts > CALIBRATION_MAX_RETRIES) {
      this._calibrated = true;   // 放弃，避免留下无限定时器
      return;
    }
    const delay = this._calibrationRetryMs * this._calibrationAttempts;
    this._calibrationTimer = setTimeout(() => {
      this._calibrationTimer = null;
      this._calibrateHDRSource();
    }, delay);
  }

  // ★ P1-3：探测必须排队。_probeTexture / _probeReadback 是 shared 级单例，
  //   同时跑会互相覆盖；旧实现用 _probeBusy 直接丢弃后来者，等于放弃了其余视频的校准。
  _probeFrameStats() {
    if (!this.shared || typeof this.shared.withProbeLock !== 'function') return Promise.resolve(null);
    return this.shared.withProbeLock(() => this._probeFrameStatsLocked());
  }

  async _probeFrameStatsLocked() {
    if (this.destroyed || this.failed) return null;
    const shared = this.shared;
    if (!shared || shared._disposed) return null;
    const pipeline = await shared.getProbePipeline(this.useExternalTexture);
    if (!pipeline) return null;

    const W = NOISE_PROBE_TILE;   // 与 getProbeTargets() 的纹理尺寸同一常量
    const H = NOISE_PROBE_TILE;
    const { texture, buffer } = shared.getProbeTargets();
    try {
      if (!this._probeUniform) {
        this._probeUniform = this.device.createBuffer({
          size: UNIFORM_BYTES,
          usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        });
      }
      const data = new Float32Array(UNIFORM_FLOATS);
      const lutReady = this.shared.toneLut.update(this.settings.bt2446a);
      computeUniformData(this.settings, W, H, 1 / W, 1 / H, 0, null, data, {
        outputIsHDR: true,
        hdrMode: this.hdrMode,
        inputBT2020: this.probe?.bt2020 === true,
        lutReady,
      });
      // 纯测量：去掉曝光 / 饱和度 / 整体增益，只看解码结果
      data[0] = 1.0;
      data[1] = 1.0;
      data[3] = 1.0;
      data[36] = 1.0;
      this.device.queue.writeBuffer(this._probeUniform, 0, data);

      let bindGroup;
      if (this.useExternalTexture) {
        const ext = this.device.importExternalTexture({ source: this.video });
        bindGroup = this.device.createBindGroup({
          layout: shared.getExternalLayout(),
          entries: [
            { binding: 0, resource: ext },
            { binding: 1, resource: shared.sampler },
            { binding: 2, resource: { buffer: this._probeUniform } },
            { binding: 3, resource: shared.toneLut.view },
            { binding: 4, resource: shared.toneLut.sampler },
            { binding: 5, resource: this._prevFrameView() || shared.toneLut.view },
          ],
        });
      } else {
        if (!this.videoTexture) return null;
        bindGroup = this.device.createBindGroup({
          layout: shared.getCopyLayout(),
          entries: [
            { binding: 0, resource: this.videoTexture.createView() },
            { binding: 1, resource: shared.sampler },
            { binding: 2, resource: { buffer: this._probeUniform } },
            { binding: 3, resource: shared.toneLut.view },
            { binding: 4, resource: shared.toneLut.sampler },
            { binding: 5, resource: this._prevFrameView() || shared.toneLut.view },
          ],
        });
      }

      const encoder = this.device.createCommandEncoder();
      const pass = encoder.beginRenderPass({
        colorAttachments: [{
          view: texture.createView(),
          loadOp: 'clear',
          storeOp: 'store',
          clearValue: { r: 0, g: 0, b: 0, a: 1 },
        }],
      });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bindGroup);
      pass.draw(3);
      pass.end();
      encoder.copyTextureToBuffer(
        { texture },
        { buffer, bytesPerRow: W * 8, rowsPerImage: H },
        { width: W, height: H, depthOrArrayLayers: 1 }
      );
      this.device.queue.submit([encoder.finish()]);

      await buffer.mapAsync(GPUMapMode.READ);
      let u16;
      try {
        u16 = new Uint16Array(buffer.getMappedRange().slice(0));
      } finally {
        try { buffer.unmap(); } catch {}
      }

      let above = 0;
      let n = 0;
      for (let i = 0; i + 3 < u16.length; i += 4) {
        const l = 0.2126 * halfToFloat(u16[i]) +
                  0.7152 * halfToFloat(u16[i + 1]) +
                  0.0722 * halfToFloat(u16[i + 2]);
        if (l > 1.6) above++;
        n++;
      }
      return n ? { above: above / n } : null;
    } catch (e) {
      return null;   // 单次探测失败不致命，交给 _retryCalibration 决定是否重试
    }
  }

  // ★ P1-7 + 1.2.26：站点重建播放器 DOM 时可能删掉扩展插入的 canvas，
  //   也可能连 <video> 一起换掉（B 站换集/切 P 就是后者）。两种情况必须分开：
  //   - video 脱离文档 → 站点已弃用这个元素。直接 destroy 让 manager 清条目、
  //     重新扫描新 video；不再误报「画布被反复移除」。
  //   - video 还在、canvas 被删 → 先恢复原视频可见（否则 opacity:0 直接黑屏），
  //     再尝试插回；插回成功后重新隐藏。连续 3 次失败才放弃。
  _startCanvasWatch() {
    if (this._canvasWatchTimer) return;
    this._canvasWatchTimer = setInterval(() => {
      if (this.destroyed || !this.isRendering || !this.canvas || !this.video) return;

      if (!this.video.isConnected) {
        console.info('[HDR Vision] 视频元素已被站点替换，等待重新扫描');
        this.stopRendering();
        this.destroy();
        return;
      }

      if (this.canvas.isConnected) {
        this._canvasMissingCount = 0;
        if (this._canvasWasMissing && this._opacitySaved) this.video.style.opacity = '0';
        this._canvasWasMissing = false;
        return;
      }

      // 画布缺失的每一秒都让原视频可见，避免「视频隐藏了但增强没画」的黑屏
      if (!this._canvasWasMissing && this._opacitySaved) {
        this.video.style.opacity = this._originalOpacity;
      }
      this._canvasWasMissing = true;
      this._canvasMissingCount++;
      if (this._canvasMissingCount <= 2) {
        this.video.insertAdjacentElement('afterend', this.canvas);
        this._updateCanvasSize();
        // insertAdjacentElement 后 canvas 应已回到文档；立即恢复隐藏，避免闪一帧原画
        if (this.canvas.isConnected) {
          this._canvasMissingCount = 0;
          if (this._opacitySaved) this.video.style.opacity = '0';
          this._canvasWasMissing = false;
        }
      } else {
        console.warn('[HDR Vision] 增强画布被反复移除，已恢复原视频');
        this.stopRendering();  // stopRendering 会把 opacity 恢复为站点原值
      }
    }, 1000);
  }

  _stopCanvasWatch() {
    if (this._canvasWatchTimer) {
      clearInterval(this._canvasWatchTimer);
      this._canvasWatchTimer = null;
    }
  }

  // ★ 1.2.51：按需重绘。
  //   两个场景必须有它：
  //   1) 画布尺寸随窗口变化 → 交换链被重建，必须立刻画一帧，否则暂停时是一块黑；
  //   2) 暂停时改设置 → requestVideoFrameCallback 只有新帧上屏才回调，画面会停旧值。
  //   合并到一帧内只画一次：拖窗口时 ResizeObserver 可能连发几十次。
  // 1.3.16 / P3：rVFC 与事件重绘共用的单次绘制闸。
  // 原来 play/pause/seek/loadeddata 直调 _renderFrame，绕过 rVFC 里的
  // _isFramePending 判断，事件密集时同一帧会画多次。record 只在 rVFC 路径开，
  // 保证诊断里的 _framesDrawn / _recordRenderCost 口径与改前一致。
  _drawOnce(record = false) {
    if (this.destroyed || !this.isRendering || this._isFramePending) return false;
    this._isFramePending = true;
    const t0 = record ? performance.now() : 0;
    try {
      const drawn = this._renderFrame();
      if (drawn && record) {
        this._framesDrawn++;
        this._recordRenderCost(performance.now() - t0);
        // ★ 2.2.36（P0-C）：真实绘制节拍 —— 含 RIFE 槽位绘制与非 RIFE（rVFC 直接）绘制，
        //   门禁恢复 / 呈现压力用它做唯一「绘制是否跟上」的判据（替代 rAF 刷新率口径）
        if (typeof this._noteDrawCadence === 'function') this._noteDrawCadence();
      }
      return drawn;
    } finally {
      this._isFramePending = false;
    }
  }

  _requestRepaint() {
    if (this.destroyed || this.failed || !this.isRendering) return;
    if (this._repaintHandle) return;
    const schedule = typeof requestAnimationFrame === 'function'
      ? requestAnimationFrame
      : (fn) => setTimeout(fn, 16);
    this._repaintHandle = schedule(() => {
      this._repaintHandle = 0;
      this._drawOnce();
    });
  }

  // ★ 2.2.36（P0-C）：真实绘制节拍（最近 60 次成功绘制的实际帧率）。
  //   与 _presentFps（rAF 回调刷新率，60Hz 屏恒 60）不同：RIFE 槽位绘制 /
  //   rVFC 直接绘制都会计入，画布实际输出节奏掉下去（或暂停/降级改走源帧）时
  //   这个数会如实反映。
  _noteDrawCadence() {
    // ★ P0-A：暂停/结束定格重绘不计入真实绘制节拍（否则 5fps 会被压力判据误读）
    if (this.video && this._rifeMediaIdle()) return;
    // ★ 2026-12-23（P0-B）：隐藏/停摆期间的残余绘制同样不计入节拍（恢复窗口不被污染）
    if (this._rifeDisplayHidden() || this._rifePresentStalled(performance.now())) return;
    const now = performance.now();
    const arr = this._drawTimes || (this._drawTimes = []);
    arr.push(now);
    if (arr.length > 60) arr.shift();
    if (arr.length >= 2) {
      const span = arr[arr.length - 1] - arr[0];
      this._drawFpsNow = span > 0 ? Math.min(240, ((arr.length - 1) * 1000) / span) : 0;
    }
  }

  // ★ 1.2.51：DPR 变化（拖到另一块屏 / 系统缩放改了）不会触发 video 的 resize，
  //   但画布上限是按 DPR 算的，不重算就会一直用错的像素密度。
  //   matchMedia 的 resolution 查询命中一次即失效，所以每次变更后重新绑。
  _watchDevicePixelRatio() {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const bind = () => {
      try {
        const dpr = (window.devicePixelRatio || 1);
        this._dprQuery = window.matchMedia(`(resolution: ${dpr}dppx)`);
        if (this._dprQuery && typeof this._dprQuery.addEventListener === 'function') {
          this._dprQuery.addEventListener('change', this._onDprChange, { once: true });
        } else {
          this._dprQuery = null;
        }
      } catch { this._dprQuery = null; }
    };
    this._onDprChange = () => {
      bind();
      this._updateCanvasSize();
    };
    bind();
  }

  _unwatchDevicePixelRatio() {
    if (this._dprQuery && this._onDprChange &&
        typeof this._dprQuery.removeEventListener === 'function') {
      try { this._dprQuery.removeEventListener('change', this._onDprChange); } catch {}
    }
    this._dprQuery = null;
  }

  startRendering() {
    if (this.failed || this.destroyed) return;
    if (this.isRendering || !this.video || !this.canvas || !this.device) return;
    this.isRendering = true;
    this._startCanvasWatch();

    // P1-8：GPU 错误归属统一由 controller 的 device 级监听处理，避免误伤其他视频
    this._updateUniformBuffer(true);

    this._renderFrame();

    this.video.addEventListener('play', this._onPlay);
    this.video.addEventListener('pause', this._onPause);
    this.video.addEventListener('ended', this._onEnded);
    this.video.addEventListener('seeked', this._onSeeked);
    this.video.addEventListener('seeking', this._onSeeking);
    this.video.addEventListener('loadeddata', this._onLoadedData);
    // ★ 2026-12-25（腾讯视频问题 1）：换源即时感知（清旧源失败退避 + 标记全量重判）
    this.video.addEventListener('emptied', this._onSourceLoad);
    this.video.addEventListener('loadstart', this._onSourceLoad);
    // ★ 2026-12-23（P0-A/B）：倍速切换重新按新壁钟源帧率规划；页面隐藏/恢复显式挂起与重建
    this._rifeRateChangeHandler = () => this._onRateChange();
    this.video.addEventListener('ratechange', this._rifeRateChangeHandler);
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      this._rifeVisibilityHandler = () => this._onVisibilityChange();
      document.addEventListener('visibilitychange', this._rifeVisibilityHandler);
    }

    if ('requestVideoFrameCallback' in HTMLVideoElement.prototype) {
      this._renderWithVideoFrameCallback();
    } else {
      this._renderWithAnimationFrame();
    }
  }

  _renderWithVideoFrameCallback() {
    const callback = (now, metadata) => {
      // ★ 1.2.58：续订必须无条件执行。
      //   原来 `requestVideoFrameCallback(callback)` 写在回调最后一行，而
      //   _noteFrameMetadata / _renderFrame 都在它之前 —— 任何一次异常冒出来，
      //   这一行就再也执行不到，rVFC 链当场断掉，之后永不回调。
      //   外部表现恰好是 popup 的「未出帧」：回调 0、已画 0、跳帧原因全零 ——
      //   三个数互相「印证」成「什么都没发生」，把一次异常藏得干干净净。
      try {
        if (!this.isRendering || this.destroyed) return;
        // ★ 1.2.53：metadata 里的 presentedFrames / processingDuration 是浏览器免费
        //   给出的时序事实，用来区分「解码少给帧」和「我们少画帧」。
        this._noteFrameMetadata(metadata, now);
        // ★ 2.2.7：源帧 tick 只负责取当前帧并生成这一对的 mid。RIFE 激活时呈现
        //   交给 60Hz rAF 循环统一驱动（源帧/mid 交替 = 30fps 源输出 60fps）；
        //   未激活时保持旧路径，本次回调直接画一帧。
        this._rifeOnSourceTick(now);
        // ★ 2026-12-21（P0-A）：暂停/结束/未就绪 = 空闲态，rVFC 偶发回调（暂停 seek 等）
        //   也不推进 RIFE 状态、不记绘制节拍、不发起生成；重绘由 _onPause/_onSeeked 负责。
        if (!this._rifeMediaIdle()) {
          if (this._rifePresentActive()) {
            // ★ 2.2.17（P3-B）：生成提交延后到 rAF 循环本拍呈现绘制之后 ——
            //   rVFC 里同步 submit 的 trunk+heads（5–9ms GPU）会排在随后 rAF 的
            //   呈现 blit 前，偶发拖长一帧；dataset.rifeGenDefer='0' 回退直接提交。
            if (this._rifeGenDeferEnabled() && typeof requestAnimationFrame === 'function') {
              this._rifeGenPending = true;
            } else {
              this._maybeGenerateRifeMid();
            }
          } else {
            this._drawOnce(true);
            this._maybeGenerateRifeMid();
          }
        }
      } catch (e) {
        this._noteCallbackError(e);
      }
      if (!this.isRendering || this.destroyed) return;
      this.videoFrameCallbackId = this.video.requestVideoFrameCallback(callback);
    };
    this.videoFrameCallbackId = this.video.requestVideoFrameCallback(callback);
  }

  // 回调里的异常只记账，不再向上抛：抛出去断的是整条帧回调链，
  // 代价（永久静默）远大于收益（多一条控制台堆栈）。
  _noteCallbackError(e) {
    this._cbErrors = (this._cbErrors || 0) + 1;
    if (!this._loggedCbError) {
      this._loggedCbError = true;
      console.warn('[HDR Vision] 帧回调异常（已继续调度）:', e);
    }
  }

  _renderWithAnimationFrame() {
    const callback = (now) => {
      // ★ 1.2.58：与 rVFC 同因 —— 续订放在 try 之后无条件执行，
      //   一次异常不能让整条绘制循环停掉（rAF 断链后同样表现为「未出帧」）。
      try {
        if (!this.isRendering || this.destroyed) return;
        // ★ 1.2.55：必须与 rVFC 同序（先记账再画），否则采样口径差 1 帧，
        //   速率差会恒定偏 0.5 帧/秒，正好压在告警阈值上。
        this._noteFrameMetadata(null, now);
        if (!this._rifeMediaIdle()) {
          this._drawOnce(true);
          this._maybeGenerateRifeMid();
        } else if (!this._rifePausedDrawAt || now - this._rifePausedDrawAt >= 200) {
          // ★ 2026-12-21（P0-A）：暂停/结束 → 200ms 低频定格重绘（不计帧数/节拍），不生成
          this._rifePausedDrawAt = now;
          this._drawOnce(false);
        }
      } catch (e) {
        this._noteCallbackError(e);
      }
      if (!this.isRendering || this.destroyed) return;
      this.animationFrameId = requestAnimationFrame(callback);
    };
    this.animationFrameId = requestAnimationFrame(callback);
  }

  _ensureVideoTexture(w, h, format = 'rgba8unorm') {
    if (this.videoTexture && this._videoTextureW === w &&
        this._videoTextureH === h && this._videoTextureFormat === format) {
      return;
    }
    if (this.videoTexture) {
      try { this.videoTexture.destroy(); } catch {}
      this.videoTexture = null;
    }
    this._copyBindGroup = null;
    this._copyBindGroupTexture = null;
    this.videoTexture = this.device.createTexture({
      size: [w, h, 1],
      format,
      usage:
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_DST |
        GPUTextureUsage.RENDER_ATTACHMENT,
    });
    this._videoTextureW = w;
    this._videoTextureH = h;
    this._videoTextureFormat = format;
  }

  // ★ 阶段 4：上一帧纹理（帧混合的 prev 输入）。返回 true 表示新建/重建了纹理。
  _ensurePrevFrameTexture(w, h) {
    if (this._prevFrameTexture && this._prevFrameW === w && this._prevFrameH === h) return false;
    const old = this._prevFrameTexture;
    this._prevFrameTexture = null;
    if (old) {
      // 旧纹理可能仍被在途 submit 采样：等队列静默后再销毁
      const destroyOld = () => { try { old.destroy(); } catch {} };
      if (this.device.queue && this.device.queue.onSubmittedWorkDone) {
        this.device.queue.onSubmittedWorkDone().then(destroyOld).catch(destroyOld);
      } else destroyOld();
    }
    this._prevFrameTexture = this.device.createTexture({
      size: [w, h, 1],
      format: 'rgba16float',
      // RENDER_ATTACHMENT：copyExternalImageToTexture 目标纹理的规范要求用途
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST |
        (GPUTextureUsage.RENDER_ATTACHMENT || 0),
    });
    this._prevFrameW = w;
    this._prevFrameH = h;
    // copy 路径绑定组按 videoTexture 缓存，prev 纹理换新后必须让它重建（binding 5）
    this._copyBindGroup = null;
    this._copyBindGroupTexture = null;
    return true;
  }

  _prevFrameView() {
    if (!this._prevFrameTexture) return null;
    return this._prevFrameTexture.createView();
  }

  // ★ 阶段 4：把当前视频帧拷进 prevFrameTexture（帧混合用）
  _copyCurrentToPrevFrame() {
    if (!this.video || !this.video.videoWidth || !this.device) return;
    const w = this.video.videoWidth;
    const h = this.video.videoHeight;
    this._ensurePrevFrameTexture(w, h);
    if (!this._prevFrameTexture) return;
    try {
      this.device.queue.copyExternalImageToTexture(
        { source: this.video, flipY: false, premultipliedAlpha: false },
        { texture: this._prevFrameTexture, premultipliedAlpha: false },
        [w, h]
      );
    } catch (e) { /* 跨域等失败时静默降级 */ }
  }

  // ★ P1-6：RIFE 输入的 prev/curr 双纹理（乒乓），与取帧路径解耦。
  //   external 路径没有 videoTexture，这里统一从 <video> 直接拷当前帧。
  //   尺寸补齐到 16 的倍数（1080 → 1088）：RIFE 的 1/8 网络网格要求宽高
  //   都能被 16 整除，1080 % 16 = 8 —— 不补齐的话 1080p 视频永远静默不生成。
  // ★ 2.2.26：输入系数计算（_ensureRifeTextures 与档位预热共用）。
  //   基准档 = 原生；画质档决定基准（1080p 档 >1080 源 = 1080p、720p 档 >720 源
  //   = 720p、原画档 = 原生）；之后按 TIER_MULT 逐级降。
  // ★ 2.2.27→2.2.28：RIFE 输入画质档（rifeQualityMode）—— 系数计算的唯一入口，
  //   _ensureRifeTextures 与档位预热共用，防分叉。
  //   tierIdx 语义：-1 = 原生（仅 1080p 档且余量极大时可达）；0 = 模式基准
  //   （original=原生 / 1080p·720p 的超标源=真 1080p/720p）；1..3 = 降档。
  //   各档基准系数：original=1（不做降采样也不做自适应）；1080p 的
  //   >1080 源 = 真 1080p（fit 进 1920×1080）；720p 的 >720 源 = 真 720p。
  // ★ 2.2.40（P2-F）：tierIdxOverride 仅计算指定档位尺寸（预 warm 下一档用），
  //   不写回实例档位派生字段；缺省保持原行为（同时刷新 floor/adaptive）。
  _rifeFactorFor(w, h, tierIdxOverride) {
    const longEdge = Math.max(w, h);
    const mode = this.settings?.rifeQualityMode || '1080p';
    let baseFactor = 1;
    let floorIdx = 0;      // 档位下限：1080p=-1（可升回原生）、720p=0（锁基准档）、original=锁原生
    let adaptive = true;
    if (mode === 'original') {
      adaptive = false;    // 原画：分辨率锁原生，自适应降档整体停用（半速应急保留）
    } else if (mode === '1080p') {
      if (longEdge > 1080) {
        // ★ 2.2.30 修复：clamp ≤1 —— 长边介于 1080 与 1920 之间的源（如 720p
        //   1280×720、810p 1440×810）会被 min(1920/w,1080/h) 算出 >1 的上采样
        //   系数，纹理放大但 contentW/contentH 仍按源尺寸填 → padding 黑边污染
        //   flow 估计，运动物体剧烈抖动。源已低于 1080p 档基准时直喂（factor=1）。
        baseFactor = Math.min(1, Math.min(1920 / w, 1080 / h));
        // ★ 2.2.31 修复：floorIdx 不再给 -1 —— 多相位档 idx=-1 的 mult 与 idx=0
        //   同为 1（factor=baseFactor），0→-1 是分辨率不变的空转；却仍会调用
        //   _rifeOnTierChange('up') 清空 mid/槽位队列/carry → 默认配置（GPU 有余量）
        //   下每个会话都会来一次可见卡顿（日志「升回 720p/1080p」但输入没变）。
        //   1080p 档的下限就是基准档 0（要原生请选「原画」）。
        floorIdx = 0;
      }
    } else if (longEdge > 720) {
      // 同理：720p 档对 540p 源（960×540）也会上采样 1.333 —— clamp ≤1
      baseFactor = Math.min(1, Math.min(1280 / w, 720 / h));
      floorIdx = 0;
    }
    const override = typeof tierIdxOverride === 'number' && Number.isFinite(tierIdxOverride);
    if (!override) {
      this._rifeTierFloorIdx = floorIdx;
      this._rifeTierAdaptive = adaptive;
    }
    const idx = adaptive
      ? (override ? tierIdxOverride : (this._rifeTierIdx || 0))
      : 0;
    const mult = idx >= 0 ? TIER_MULT[Math.min(idx, TIER_MULT.length - 1)] : 1;
    const factor = baseFactor * mult;
    return {
      factor,
      texW: Math.ceil(w * factor / 16) * 16,
      texH: Math.ceil(h * factor / 16) * 16,
      contentW: factor < 1 ? Math.floor(w * factor) : w,
      contentH: factor < 1 ? Math.floor(h * factor) : h,
    };
  }

  // ★ 2.2.44：建一张 RIFE 输入纹理（rgba8unorm，16 对齐尺寸）。
  _createRifeInTex() {
    try {
      if (!this.device || typeof this.device.createTexture !== 'function') return null;
      return this.device.createTexture({
        size: [this._rifeTexW, this._rifeTexH, 1],
        format: 'rgba8unorm',
        // ★ 2.1 修复：同 mid 纹理 —— 补 RENDER_ATTACHMENT，兼容把 copy 目标
        //   与 attachment 引用合并校验的 Chrome/Dawn 版本
        // ★ 2.2.0：补 COPY_SRC —— 诊断转储（_dumpTex）要从输入纹理读回，
        //   缺它 copyTextureToBuffer 直接报 uncaptured error（蓝框转储静默失败）
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST |
          GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
      });
    } catch { return null; }
  }

  // ★ 2.2.44（循环回跳后背景抖动）：为当前帧挑一张「不在途」的输入纹理。
  //   根因：source 槽位引用发布时的输入纹理上屏；旧实现只有 prev/curr 两张乒乓，
  //   当待播队列深 ≥3 槽（lead/重建后常见，约 50ms 延迟）时，下一对/下下对的拷贝
  //   会在该槽位仍排队时覆盖这张纹理 —— 该槽实际显示成 2 帧后的未来帧，呈现序列
  //   变成「前跳 2 帧 → 回退半帧」的来回振荡（背景/环境明显抖动）。
  //   避让集合：prev（下一代生成的输入）+ 待播 source 槽位引用的纹理；池不够按需扩
  //   容到 _RIFE_IN_TEX_MAX。没有池（单测/旧 stub）时维持旧行为返回 _rifeCurrTex。
  _pickRifeInTex() {
    const pool = this._rifeInPool;
    if (!pool || !pool.length) return this._rifeCurrTex || null;
    const busy = new Set();
    if (this._rifePrevTex) busy.add(this._rifePrevTex);
    const slots = this._rifeSlots || [];
    for (let i = this._rifeSlotIdx || 0; i < slots.length; i++) {
      const d = slots[i];
      if (d && d.kind === 'source' && d.tex) busy.add(d.tex);
    }
    for (const t of pool) {
      if (t && !busy.has(t)) return t;
    }
    if (pool.length < _RIFE_IN_TEX_MAX) {
      const fresh = this._createRifeInTex();
      if (fresh) {
        pool.push(fresh);
        this._rifeInPool = pool;
        return fresh;
      }
    }
    // 兜底（理论到不了：池上限 ≥ prev + 最大在途源槽数）：复用非 prev 的任意一张
    for (const t of pool) {
      if (t && t !== this._rifePrevTex) return t;
    }
    return this._rifeCurrTex || null;
  }

  _ensureRifeTextures(w, h) {
    // ★ P1-6：RIFE 输入的 prev/curr 双纹理（乒乓），与取帧路径解耦。
    //   external 路径没有 videoTexture，这里统一从 <video> 直接拷当前帧。
    //   尺寸补齐到 16 的倍数（1080 → 1088）：RIFE 的 1/8 网络网格要求宽高
    //   都能被 16 整除，1080 % 16 = 8 —— 不补齐的话 1080p 视频永远静默不生成。
    // ★ 2.1：rifeDownscale 开启且长边 > 720 时把 RIFE 输入降到真 720p
    //   （1280×720，按短边算系数：16:9 源两轴同乘 2/3，其他比例 fit 进
    //   720p 框）。算力随像素数近似线性：1080p 实测均值 28ms（> 8ms 降级
    //   阈值），720p 像素数约为其 (720/1080)² ≈ 44%；GPU 耗时随像素超线性，
    //   实际耗时以真机降级链实测为准。主管线不受影响 —— mid 纹理上采样到
    //   画布时由主管线 shader 的 UV 完成（见 _uvParams 修正）。
    // ★ Phase 2（P2-4）：源长边 > 1440（2K/4K）一律降到 720p 输入 —— 4K 关闭
    //   降采样时每帧 33MB 外部拷贝（≈2GB/s 带宽）必然击穿预算并连锁降级。
    //   开关只影响 1080p 档（≤1440）：1080p 拷贝 8.3MB/帧尚可，开关交给用户。
    const f = this._rifeFactorFor(w, h);
    this._rifeDownscaleFactor = f.factor;
    const texW = f.texW;
    const texH = f.texH;
    // ★ 2.2.0：内容实际尺寸（拷贝落点 + UV 修正用）。降采样时 external 拷贝
    //   写 [contentW, contentH] 内容区而不是整幅纹理 —— 16 对齐留出的边距
    //   不进画面；非降采样时内容 = 源尺寸（高补齐行由两段式拷贝填充）。
    this._rifeContentW = f.contentW;
    this._rifeContentH = f.contentH;
    if (this._rifePrevTex && this._rifeCurrTex && this._rifeOutTex
        && this._rifeTexW === texW && this._rifeTexH === texH) return;
    // ★ 2.2.44：输入纹理改由池管理（见 _pickRifeInTex）。尺寸/档位变化重建时
    //   把旧池全部销毁；初始两张仍作 prev/curr。
    const oldPool = this._rifeInPool || [];
    for (const t of oldPool) { try { t.destroy(); } catch {} }
    if (this._rifePrevTex && !oldPool.includes(this._rifePrevTex)) {
      try { this._rifePrevTex.destroy(); } catch {}
    }
    if (this._rifeCurrTex && !oldPool.includes(this._rifeCurrTex)) {
      try { this._rifeCurrTex.destroy(); } catch {}
    }
    this._rifeInPool = [];
    this._rifeTexW = texW;
    this._rifeTexH = texH;
    this._rifePrevTex = this._createRifeInTex();
    this._rifeCurrTex = this._createRifeInTex();
    if (this._rifePrevTex) this._rifeInPool.push(this._rifePrevTex);
    if (this._rifeCurrTex) this._rifeInPool.push(this._rifeCurrTex);
    // ★ 2.2.6：mid 输出纹理改为每渲染器自持（经 generateMid/generateMids 的
    //   outTex 传入）。旧实现由 HdrRife 全局唯一 _midTex 复用：同一页面两个
    //   <video>（主视频 + 预览/小窗）尺寸不同时，后生成的一路把前一路仍在渲染
    //   采样的 mid 销毁，Dawn 报「Destroyed texture used in a submit」风暴。
    // ★ 2.2.8：一次分配 _RIFE_MAX_PHASES 张（2.2.18 起 6 张，覆盖 6× 及 5.76× 的 6 相位），
    //   首张仍写 _rifeOutTex（旧口径/诊断/销毁锚点沿用），其余放 _rifeOutTexs。
    const oldOut = this._rifeOutTex;
    const oldOuts = (this._rifeOutTexs && this._rifeOutTexs.length)
      ? this._rifeOutTexs.slice() : (oldOut ? [oldOut] : []);
    if (this._rifeOutTexs2 && this._rifeOutTexs2.length) {
      for (const t of this._rifeOutTexs2) oldOuts.push(t);
    }
    this._rifeOutTex = this.device.createTexture({
      size: [texW, texH, 1],
      // ★ 2.2.26：mid 输出改 rgba16float —— 8bit 舍入（±1 LSB）在渐变/暗部
      //   产生不可逆色带，dither 只能掩盖不能恢复；画布本身是 f16，采样零转换。
      format: 'rgba16float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST |
        GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT |
        GPUTextureUsage.COPY_SRC,
    });
    this._rifeOutTexs = [this._rifeOutTex];
    for (let i = 1; i < _RIFE_MAX_PHASES; i++) {
      this._rifeOutTexs.push(this.device.createTexture({
        size: [texW, texH, 1],
        format: 'rgba16float',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST |
          GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT |
          GPUTextureUsage.COPY_SRC,
      }));
    }
    // 旧纹理可能仍被在途 submit 采样：等队列静默再销毁
    if (oldOuts.length) {
      const releaseOld = () => { for (const t of oldOuts) { try { t.destroy(); } catch {} } };
      if (this.device.queue && this.device.queue.onSubmittedWorkDone) {
        this.device.queue.onSubmittedWorkDone().then(releaseOld).catch(releaseOld);
      } else releaseOld();
    }
    this._rifeMidTex = null;
    this._rifeMidW = 0;
    this._rifeMidH = 0;
    this._rifeBindGroup = null;
    this._rifeBindGroupTex = null;
    this._rifeBindGroupTexW = 0;
    this._rifeBindGroupTexH = 0;
    this._rifeSrcBindGroup = null;
    this._rifeSrcBindGroupTex = null;
    this._rifeSrcBindGroupW = 0;
    this._rifeSrcBindGroupH = 0;
    this._rifeBgCache = [];
    this._rifeMidTexs = [];
    this._rifeSlots = [];
    this._rifeSlotIdx = 0;
    this._rifePairReady = false;
    this._rifePairTexB = null;
    this._rifeDrawTex = null;
    this._rifeOutCarry = 0;
    this._rifeNextSlotAt = 0;
    this._rifeSnapLastAt = 0;
    this._rifeGenPending = false;
    this._rifeMidPending = false;
    this._rifeMidShown = false;
    this._rifeOutTexs2 = [];
    this._rifeTexW = texW;
    this._rifeTexH = texH;
    this._rifeHasPrev = false;   // 尺寸变化后上一帧失效
    this._rifeLastShownTex = null; // ★ 2.2.36（P0-B）：尺寸变化后旧纹理不能再 hold
    this._rifePairSeen = false;    // ★ 2.2.36（P0-C）：重建纹理后重新计稳态
    this._rifeSteadySince = 0;
    if (this._rifeCutGpu) this._rifeCutGpu.bindCache = [];   // ★ 2026-12-23：旧纹理 view 绑定作废
  }

  // 把 <video> 当前帧写进 RIFE 输入纹理。跨域等失败返回 false（本帧不生成）。
  // ★ 2.2.13（C2）：不再走主线程 2D canvas 中转（drawImage 光栅化 + canvas 快照上传）。
  //   改为 GPU 重采样 pass（rifeInputShaderCode / Copy）：
  //     1) 首选 external 零拷贝源 importExternalTexture（与主管线同源），线性采样
  //        按内容区 cw×ch 缩放到目标纹理；16 对齐补齐的行/列由 shader 的 uv clamp
  //        拉伸边缘像素（等价旧的「最后一行拉伸」，不会再留未初始化像素）；
  //     2) external 管线未就绪或 import 失败 → copy 路径：先 1:1
  //        copyExternalImageToTexture 到 staging 纹理（源尺寸），再用 copy 变体
  //        重采样到目标纹理。全程无 canvas、无主线程像素缩放。
  _copyVideoToRifeTex(tex, w, h) {
    if (!tex || !w || !h) return false;
    const device = this.device;
    const shared = this.shared;
    if (!device || !shared || !shared.sampler) return false;
    try {
      // 内容区：降采样时是 factor 缩放后的 cw×ch，其余列/行由 uv clamp 补齐
      const down = this._rifeDownscaleFactor < 1;
      const cw = down ? (this._rifeContentW || w) : w;
      const ch = down ? (this._rifeContentH || h) : h;
      const targetView = this._rifeInputView(tex);
      const ubo = this._ensureRifeInputUbo();
      if (!targetView || !ubo) return false;
      // 1) external 零拷贝源（与主管线同源：补齐行裁切口径一致）
      if (this.useExternalTexture) {
        const pipeline = shared.getRifeInputPipeline(true);
        if (pipeline) {
          let ext = null;
          try { ext = device.importExternalTexture({ source: this.video }); } catch { ext = null; }
          if (ext) {
            let sy = 1;
            let oy = 0;
            const pad = typeof this._externalPad === 'function' ? this._externalPad() : null;
            if (pad && pad.measured && (pad.topUV > 0 || pad.bottomUV > 0)) {
              sy = Math.max(0.01, 1 - pad.topUV - pad.bottomUV);
              oy = pad.topUV;
            }
            this._rifeInputWriteUbo(ubo, cw, ch, 1, sy, 0, oy, ...this._rifeInputAa(cw, ch, 1, sy));
            const bg = device.createBindGroup({
              layout: shared.getRifeInputLayout(true),
              entries: [
                { binding: 0, resource: ext },
                { binding: 1, resource: shared.sampler },
                { binding: 2, resource: { buffer: ubo } },
              ],
            });
            this._rifeInputDraw(pipeline, bg, targetView);
            this._rifeInputPath = 'ext';
            return true;
          }
        }
      }
      // 2) copy 路径：staging 1:1 承接当前帧，再按同一管线重采样
      const pipelineCopy = shared.getRifeInputPipeline(false);
      if (!pipelineCopy) return false;
      const stage = this._ensureRifeStage(w, h);
      if (!stage) return false;
      device.queue.copyExternalImageToTexture(
        { source: this.video, flipY: false, premultipliedAlpha: false },
        { texture: stage.tex, premultipliedAlpha: false },
        [w, h]
      );
      this._rifeInputWriteUbo(ubo, cw, ch, 1, 1, 0, 0, ...this._rifeInputAa(cw, ch, 1, 1));
      if (!this._rifeStageBind || this._rifeStageBindTex !== stage.tex) {
        this._rifeStageBind = device.createBindGroup({
          layout: shared.getRifeInputLayout(false),
          entries: [
            { binding: 0, resource: stage.view },
            { binding: 1, resource: shared.sampler },
            { binding: 2, resource: { buffer: ubo } },
          ],
        });
        this._rifeStageBindTex = stage.tex;
      }
      this._rifeInputDraw(pipelineCopy, this._rifeStageBind, targetView);
      this._rifeInputPath = 'copy';
      return true;
    } catch (e) {
      // ★ 跨域污染（SecurityError）：准入阶段已被 managers 拦下，这里只在
      //   「准入后污染」的罕见路径触发 —— 标记永久跳过，不再逐帧静默尝试。
      if (e && (e.name === 'SecurityError' || /tainted|cross-origin|Security/i.test(String(e.message || e)))) {
        if (!this._rifeCorsLogged) {
          this._rifeCorsLogged = true;
          console.info('[HDR Vision] RIFE 输入拷贝被跨域限制，该视频无法插帧');
        }
        this._rifeCorsBlocked = true;
      }
      return false;
    }
  }

  // RIFE 输入目标纹理的 view 缓存（WeakMap：纹理重建自动失效）
  _rifeInputView(tex) {
    if (!this._rifeInputViews) this._rifeInputViews = new WeakMap();
    let view = this._rifeInputViews.get(tex);
    if (!view) {
      try {
        view = tex.createView();
        this._rifeInputViews.set(tex, view);
      } catch { return null; }
    }
    return view;
  }

  // RIFE 输入重采样参数缓冲（content 尺寸 + 源 UV 变换，6 个 f32）
  _ensureRifeInputUbo() {
    if (this._rifeInUbo) return this._rifeInUbo;
    try {
      this._rifeInUbo = this.device.createBuffer({
        size: 32,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      this._rifeInUboKey = '';
      return this._rifeInUbo;
    } catch { return null; }
  }

  // ★ 2026-12-28：RIFE 输入降采样抗混叠（box）。目标像素在源空间覆盖 >1 texel
  //   的映射下，单次双线性会混叠高频（A/B：输入相对 16-tap 参考 PSNR 46dB，
  //   box 后 58dB）。降采样时返回 ±0.25 目标像素对应的源 UV 偏移（2×2 四抽头
  //   覆满目标像素足迹；2× 降采样时抽头恰落在 4 个源像素中心）；1:1/上采样
  //   返回 [0,0] → shader 走原单次采样，逐位不变。纵向 pad 的 sy 一并计入。
  _rifeInputAa(cw, ch, sx, sy) {
    if (!(this._rifeDownscaleFactor > 0 && this._rifeDownscaleFactor < 1)
        || !(cw > 0) || !(ch > 0)) return [0, 0];
    return [0.25 * sx / cw, 0.25 * sy / ch];
  }

  // 参数不变不重写（绝大多数帧 content/源映射不变）
  _rifeInputWriteUbo(ubo, cw, ch, sx, sy, ox, oy, ax = 0, ay = 0) {
    const key = cw + ',' + ch + ',' + sx + ',' + sy + ',' + ox + ',' + oy + ',' + ax + ',' + ay;
    if (key === this._rifeInUboKey) return;
    const data = this._rifeInUboData || (this._rifeInUboData = new Float32Array(8));
    data[0] = cw; data[1] = ch;
    data[2] = sx; data[3] = sy;
    data[4] = ox; data[5] = oy;
    data[6] = ax; data[7] = ay;
    this.device.queue.writeBuffer(ubo, 0, data);
    this._rifeInUboKey = key;
  }

  // 一次全屏三角重采样：源 → 目标 RIFE 输入纹理
  // ★ 2.2.14（C3）：每 4 帧用 timestamp-query 夹住重采样 pass 测 GPU 耗时
  //   （输入取帧每帧成本）；设备不支持或探测失败静默退回无探针编码，不影响取帧。
  _rifeInputDraw(pipeline, bindGroup, view) {
    const device = this.device;
    const wantProbe = this._ensureRifeInputProbe() && !this._rifeInPending
      && ((this._rifeInDrawCount++ & 3) === 0);
    const encode = (withProbe) => {
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginRenderPass({
        colorAttachments: [{
          view,
          loadOp: 'clear',
          storeOp: 'store',
          clearValue: { r: 0, g: 0, b: 0, a: 1 },
        }],
        ...(withProbe ? {
          timestampWrites: {
            querySet: this._rifeInTq,
            beginningOfPassWriteIndex: 0,
            endOfPassWriteIndex: 1,
          },
        } : {}),
      });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bindGroup);
      pass.draw(3);
      pass.end();
      if (withProbe) {
        encoder.resolveQuerySet(this._rifeInTq, 0, 2, this._rifeInResolve, 0);
        encoder.copyBufferToBuffer(this._rifeInResolve, 0, this._rifeInBuf, 0, 16);
      }
      return encoder;
    };
    let encoder = null;
    let probed = false;
    if (wantProbe) {
      try {
        encoder = encode(true);
        probed = true;
      } catch {
        this._rifeInProbeOn = false;   // 探测失败 → 停用，不影响正常取帧
        encoder = null;
      }
    }
    if (!encoder) encoder = encode(false);
    device.queue.submit([encoder.finish()]);
    this._rifeInputFrames = (this._rifeInputFrames || 0) + 1;
    this._rifeInputSubmits = (this._rifeInputSubmits || 0) + 1;
    if (probed) this._readRifeInputGpuTime();
  }

  // ★ 2.2.14（C3）：输入重采样 GPU 计时探针（同主管线 _ensureMainGpuProbe 口径）
  _ensureRifeInputProbe() {
    if (this._rifeInProbeOn) return true;
    if (this._rifeInProbeTried) return false;
    this._rifeInProbeTried = true;
    try {
      const dev = this.device;
      if (!dev || !dev.features || typeof dev.features.has !== 'function'
        || !dev.features.has('timestamp-query') || typeof dev.createQuerySet !== 'function') {
        return false;
      }
      const usage = (typeof GPUBufferUsage !== 'undefined' && GPUBufferUsage) || {};
      this._rifeInTq = dev.createQuerySet({ type: 'timestamp', count: 2 });
      this._rifeInResolve = dev.createBuffer({
        size: 16,
        usage: (usage.QUERY_RESOLVE | usage.COPY_SRC) || 0,
      });
      this._rifeInBuf = dev.createBuffer({
        size: 16,
        usage: (usage.COPY_DST | usage.MAP_READ) || 0,
      });
      this._rifeInProbeOn = true;
      return true;
    } catch { return false; }
  }

  _readRifeInputGpuTime() {
    const buf = this._rifeInBuf;
    if (!buf) return;
    this._rifeInPending = true;
    const readMode = (typeof GPUMapMode !== 'undefined' && GPUMapMode && GPUMapMode.READ)
      ? GPUMapMode.READ : 1;
    Promise.resolve(buf.mapAsync(readMode)).then(() => {
      let ms = null;
      try {
        const ts = new BigUint64Array(buf.getMappedRange().slice(0));
        ms = Number(ts[1] - ts[0]) / 1e6;
      } catch { ms = null; }
      try { buf.unmap(); } catch {}
      if (Number.isFinite(ms) && ms >= 0 && ms < 500) {
        const arr = this._rifeInTimes || (this._rifeInTimes = []);
        arr.push(ms);
        if (arr.length > 8) arr.shift();
      }
      this._rifeInPending = false;
    }).catch(() => {
      try { buf.unmap(); } catch {}
      this._rifeInPending = false;
    });
  }

  // 占空比窗口清零（切 tier/半速/重置后旧读数不再代表当前配置）
  _resetRifeDuty() {
    this._rifeDutyAt = 0;
    this._rifeDutyBusy = 0;
    this._rifeDutySpan = 0;
    this._rifeDutyPct = null;
  }

  // copy 路径 staging 纹理（源尺寸 1:1 承接 copyExternalImageToTexture）
  _ensureRifeStage(w, h) {
    if (this._rifeStageTex && this._rifeStageTexW === w && this._rifeStageTexH === h) {
      return { tex: this._rifeStageTex, view: this._rifeStageView };
    }
    try {
      const old = this._rifeStageTex;
      const tex = this.device.createTexture({
        size: [w, h, 1],
        format: 'rgba8unorm',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST |
          GPUTextureUsage.RENDER_ATTACHMENT,
      });
      this._rifeStageTex = tex;
      this._rifeStageView = tex.createView();
      this._rifeStageTexW = w;
      this._rifeStageTexH = h;
      this._rifeStageBind = null;
      this._rifeStageBindTex = null;
      if (old) {
        const release = () => { try { old.destroy(); } catch {} };
        if (this.device && this.device.queue && this.device.queue.onSubmittedWorkDone) {
          this.device.queue.onSubmittedWorkDone().then(release).catch(release);
        } else release();
      }
      return { tex, view: this._rifeStageView };
    } catch { return null; }
  }

  _swapRifeTextures() {
    const t = this._rifePrevTex;
    this._rifePrevTex = this._rifeCurrTex;
    this._rifeCurrTex = t;
    this._rifeHasPrev = true;
  }

  // ★ 2.2.4：源帧率估计。_srcFps 每个 1s 窗口才刷新，起播/换源头一秒为 0；
  //   用当前窗口已采到的最小 mediaTime 差值（与 _srcFps 同一公式）提前给出
  //   估计 —— 60fps 源起播几帧后就会被关闭，不必先启动 RIFE（首次还要白跑
  //   数秒调优）。还没有采样时退回上一个窗口的 _srcFps。
  _estimateSrcFps() {
    const prev = this._srcFps || 0;
    if (this._mediaDtMin > 0) {
      let est = Math.round(1 / this._mediaDtMin);
      if (est > 0 && est < 1000) {
        // ★ 2026-12-23（P0-A）：浏览器丢帧（倍率播放/解码跟不上）时窗口内最小
        //   media 差值变成 2/30、3/30…，直接换算会把源帧率误判成 15/10；
        //   若恰为稳定帧间隔整数倍（2–8×）则沿用上一稳定帧率。
        if (prev > 0 && est < prev) {
          const ratio = prev / est;
          const rk = Math.round(ratio);
          if (rk >= 2 && rk <= 8 && Math.abs(ratio - rk) <= 0.15) est = prev;
        }
        return est;
      }
    }
    return prev;
  }

  // ★ 2.2.8：有效输出目标（不参考显示器刷新率）。
  //   outFps = min(源帧率 × rifeMultiplier, rifeMaxFps)；mEff = outFps / 源帧率。
  //   源帧率达到 rifeMaxFps 时 _rifeFpsCapGate 已关闭插帧，这里 mEff<=1.02 时
  //   也返回 null（源帧率≈上限，插了没有收益）。mEff 变化时相位余数清零重排。
  // ★ 2.2.9：输出高于实测呈现帧率时钳到呈现帧率（60Hz 屏即 60fps），只生成
  //   能上屏的相位 —— 否则高倍率的 mid 算了也显示不出来（lateSlots 空涨）。
  _rifeUpdateTarget() {
    const rawMul = Number(this.settings?.rifeMultiplier);
    const mul = Number.isFinite(rawMul) && rawMul >= 1 ? Math.min(4, rawMul) : 2;
    const limit = this._rifeEffectiveMaxFps();
    // ★ 2026-12-23（P0-A）：源帧率改壁钟口径（媒体帧率 × playbackRate）——
    //   输出目标/上限钳制/对齐抬升/相位规划全部随之正确（0.5×→30fps、1.5×→60fps 均匀相位）。
    //   若浏览器丢帧导致实际回调率低于理论壁钟值，相位按实际到达率规划（每对多补 mid）
    //   以保持目标输出不变（_rifeActualSrcFps；无丢帧时与理论值一致）。
    const wallTheo = this._rifeWallSrcFps();
    // ★ 2026-12-24：时基规划可用时输出目标按理论壁钟源帧率规划（丢帧由时基网格
    //   按 Δm 自动补槽，不再用实测回调率退让 0.97）；媒体时间不可用/逃逸阀回退旧口径。
    const timeMode = (typeof this._rifeTimePlanAvailable === 'function' && this._rifeTimePlanAvailable());
    const src = timeMode ? wallTheo : this._rifeActualSrcFps(wallTheo);
    const rate = this._rifePlaybackRate();
    // 丢帧自适应（实测到达率低于理论壁钟值）时：mEff 保持整数倍率（每对槽数规整、
    //   多相位负载低），输出目标取 实际到达 × 倍率 × 0.97（3% 余量：过产由呈现侧
    //   自适应队列上限 3 槽吸收，欠产才是 miss 的根因）；恢复理论到达率后自动回常规。
    const adaptive = !timeMode && src > 0 && src < wallTheo - 0.01;
    let out = src > 0 ? (adaptive ? src * mul * 0.97 : src * mul) : 0;
    if (limit > 0 && out > limit) out = limit;
    // ★ 2.2.9：按实际呈现节奏跳过无法上屏的相位。
    //   present = rAF 间隔中位数换算的实测呈现帧率（_notePresentTick）。目标
    //   帧率超过呈现帧率（如 60Hz 屏上 90/120fps）时槽位根本来不及显示，直接
    //   把输出钳到呈现帧率，mEff 随之重算 —— 相位规划只保留能被呈现的槽位。
    //   dataset.rifePresentClamp='0' 是运行时逃逸阀（真机 A/B 对照用）。
    let presentClamped = false;
    let presentAligned = false;
    const present = this._presentFps || 0;
    let clampOff = false;
    try { clampOff = (document?.documentElement?.dataset?.rifePresentClamp || '') === '0'; } catch {}
    if (present >= 24 && out > present * 1.03 + 0.5 && !clampOff) {
      out = present;
      presentClamped = true;
    }
    // ★ 2.2.10：低于呈现帧率且不能整除呈现帧率的输出会在屏幕刷新上周期性重复
    //   （24fps×2=48、25fps×2=50 在 60Hz 上每 4/5 帧顿一下：3:2 抖动）。这里把
    //   目标抬到「≤ 上限且能整除呈现帧率」的最小整数分频（24×2 → 60fps/mEff=2.5，
    //   25×2 → 60fps/mEff=2.4）；受上限或倍率上限限制抬不上去时保持原目标。
    //   ★ 2.2.15（P1）：倍率上限 4× → 5×（120Hz 上 24×3/×4 → 120，25×3/×4 → 120
    //   需 4.8×），每对最多 4 张 mid 与现有 `_planRifePair`/`_rifeOutTexs` 一致；
    //   跟随刷新率且抬不上去（如 144Hz 上 24×4=96 需 6×）时退回不高于原目标、
    //   能整除呈现的最大分频（96 → 72），消除 1.25/1.5 槽抖动。
    //   逃逸阀与高侧钳制共用 dataset.rifePresentClamp='0'。
    if (!clampOff && present >= 24 && src > 0 && out > 0 && !presentClamped && !adaptive) {
      const cap = limit > 0 ? Math.min(limit, present) : present;
      if (cap > out + 0.01) {
        const ratio = present / out;
        const rk = Math.round(ratio);
        const even = rk >= 1 && Math.abs(ratio - rk) <= Math.max(0.02 * rk, 1e-3);
        if (!even) {
          let pick = 0;
          for (let k = 1; k <= 30; k++) {
            const cand = present / k;
            if (cand < out - 1e-6) break;
            if (cand > cap + 1e-6) continue;
            if (cand / src > _RIFE_ALIGN_MAX_MUL + 1e-6) continue;
            pick = cand;
          }
          if (pick > 0) {
            out = pick;
            presentAligned = true;
          } else if (this._rifeFollowRefresh()) {
            let fall = 0;
            for (let k = 1; k <= 30; k++) {
              const cand = present / k;
              if (cand > out + 1e-6) continue;
              if (cand <= src * 1.02 + 1e-6) break;
              if (cand / src > _RIFE_ALIGN_MAX_MUL + 1e-6) continue;
              fall = cand;
              break;
            }
            if (fall > 0) { out = fall; presentAligned = true; }
          }
        }
      }
    }
    const mEff = src > 0 ? (adaptive ? mul : out / src) : 0;
    if (!(src > 0) || !(mEff > 1.02)) {
      this._rifeOutFps = 0;
      this._rifeOutPeriod = 0;
      this._rifeEffMul = 1;
      this._rifePresentClamped = presentClamped;
      this._rifePresentAligned = false;
      this._rifeRateTargetKey = '';
      // 呈现帧率不高于源帧率（后台节流/低刷屏）：插帧没有可显示的槽位，
      //   暂挂 RIFE 呈现、退回实时源帧；呈现节奏恢复后下一轮自动解除。
      if (presentClamped) this._pauseRifeForPresent();
      return null;
    }
    if (this._rifePresentPaused) this._rifePresentPaused = false;   // 呈现节奏恢复
    if (Math.abs(mEff - (this._rifeEffMul || 1)) > 1e-3) {
      this._rifeOutCarry = 0;
      this._rifeSlots = [];
      this._rifeSlotIdx = 0;
      this._rifePairReady = false;
      this._rifeLastShownTex = null;   // ★ 2.2.36（P0-B）：重排后旧帧不再作为 hold 基准
      // ★ 2026-12-25（起播/seek 抖动）：目标重排 = 不连续点 —— 清空的队列由实时源帧宽限兜底
      //   不计 miss，避免重排瞬间被记账成缺席事件。
      // ★ 2026-12-26（起播刚开始更抖根因）：重排不再重置启动 lead —— 起播初期
      //   _srcFps/_presentFps 收敛可能连续触发 mEff 重排，每次都发 2 槽 live-source lead
      //   （24/30fps 实时源在 60Hz 上就是 3:2 顿挫）并推迟首批 mid 上屏。启动提前量只由
      //   连续性重建/seek（_resetRifeTimePlan）发放。
      this._rifeResumeGraceUntil = this._rifeNowMs() + _RIFE_RESUME_GRACE_MS;
    }
    this._rifeOutFps = out;
    this._rifeOutPeriod = 1000 / out;
    this._rifeEffMul = mEff;
    this._rifePresentClamped = presentClamped;
    this._rifePresentAligned = presentAligned;
    // ★ 2026-12-23（P0-A）：倍速口径诊断日志（仅在目标变化时打一次，1× 不打；
    //   壁钟源帧率已达上限时由 _rifeFpsCapGate 打关闭日志，这里不重复刷倍速目标）
    if (rate !== 1 && !(limit > 0 && wallTheo >= limit)) {
      const key = rate + '|' + Math.round(src * 10) + '|' + Math.round(out * 10) + '|' + Math.round(mEff * 100);
      if (this._rifeRateTargetKey !== key) {
        this._rifeRateTargetKey = key;
        const dropped = Math.abs(src - wallTheo) > 0.5;
        console.info('[HDR Vision] RIFE 倍速 ' + rate + '×：源 ' + Math.round(src) + 'fps'
          + (dropped ? '（实测；理论 ' + Math.round(wallTheo) + 'fps）' : '')
          + ' → 输出 ' + Math.round(out) + 'fps（有效倍率 ' + mEff.toFixed(2) + '×）');
      }
    } else {
      this._rifeRateTargetKey = '';
    }
    return { src, out, mEff, period: 1000 / out, mul, limit, presentFps: present, presentClamped, presentAligned };
  }

  // ★ 2.2.9：实测呈现节奏（rAF 间隔中位数 → 帧率）。呈现循环每拍调用；长间隔
  //   （后台节流/卡顿 >120ms）丢弃窗口重采，避免把暂停误当低刷新率。
  _notePresentTick(now, prevLoopAt) {
    // ★ 2026-12-23（P0-B）：隐藏期间不采样呈现节奏（恢复后重新起窗口）
    if (this._rifeDisplayHidden()) return;
    // ★ 2026-12-23（P0-B）：rAF 停摆（>500ms 无呈现拍）→ 一次隐藏式挂起清理 + 恢复宽限。
    //   仅当呈现循环本应运行时才判（预热/降级/关闭/暂停后的首拍不是停摆）。
    const prevLoop = (typeof prevLoopAt === 'number') ? prevLoopAt : (this._rifeLoopTickAt || 0);
    const followSamplingChk = this._rifeFpsCapped && this._rifeFollowRefresh()
      && Number(this.settings?.frameInterpolation) === 2;
    const expectLoop = this._rifePresentActive() || this._rifePresentPaused || followSamplingChk;
    if (expectLoop && !this._rifeMediaIdle() && prevLoop > 0
      && now - prevLoop > _RIFE_PRESENT_STALL_MS) {
      this._rifeHandleStall(now);
    }
    // ★ 2026-12-25（腾讯视频问题 4）：停摆挂起态 —— 只有呈现拍连续稳定（相邻拍间隔
    //   ≤500ms）累计满 _RIFE_STALL_RECOVER_MS 才重建一次；节流仍持续（每拍都 >500ms）时
    //   继续挂起，不反复清空/重建。
    if (this._rifeStallSuspended) {
      if (expectLoop && !this._rifeMediaIdle() && prevLoop > 0 && now > prevLoop
        && now - prevLoop <= _RIFE_PRESENT_STALL_MS) {
        if (!(this._rifeStallHealthySince > 0)) this._rifeStallHealthySince = now;
        if (now - this._rifeStallHealthySince >= _RIFE_STALL_RECOVER_MS) {
          this._rifeResumeFromStall(now);
        }
      } else {
        this._rifeStallHealthySince = 0;
      }
    }
    const prev = this._presentTickAt || 0;
    this._presentTickAt = now;
    if (!(prev > 0) || !(now > prev)) return;
    const dt = now - prev;
    if (dt > 120) { this._presentDts = []; return; }
    if (dt < 2) return;
    const buf = this._presentDts || (this._presentDts = []);
    buf.push(dt);
    if (buf.length > 15) buf.shift();
    if (buf.length < 5) return;
    const sorted = buf.slice().sort((a, b) => a - b);
    // ★ 2026-12-26（起播刚开始更抖根因）：呈现帧率原取中位数 —— 起播/换源瞬间页面
    //   布局、解码、管线初始化会让前几个 rAF 间隔被拉长（30–60ms）；5 个样本里只要 3 个
    //   被拉长，中位就落到 ~30ms → 吸附成 30fps。跟随刷新率时上限被压到 30：30fps 源
    //   直接命中 _rifeFpsCapGate 自动关闭并清预热；24/25fps 源目标被钳成 30/33fps →
    //   重排；随后采样窗口修回 60fps 又恢复重来 —— 起播前 0.2–0.5s 反复「关/重排→重建」。
    //   口径：先取下四分位 q1 作为「未被卡顿污染」的基准，再丢弃 > q1×1.5 的拉长样本
    //   （启动卡顿/偶发掉帧只会把间隔拉大），取保留样本的中位换算帧率；样本 <10 且
    //   窗口内 max 明显超出 q1 时先不发布，等攒够样本再定值。
    const q1 = sorted[Math.floor((sorted.length - 1) * 0.25)];
    if (!(q1 >= 2)) return;
    if (buf.length < 10 && sorted[sorted.length - 1] > q1 * 1.8) return;
    const good = [];
    for (const x of sorted) {
      if (x > q1 * 1.5) break;
      good.push(x);
    }
    const med = good[Math.floor((good.length - 1) * 0.5)];
    if (!(med >= 2)) return;
    let fps = Math.max(20, Math.min(360, 1000 / med));
    // 吸附到常见标称刷新率（±3%）：60Hz 屏实测中位 16.69ms → 59.9fps → 60fps
    for (const n of _PRESENT_RATES) {
      if (Math.abs(fps - n) <= n * 0.03) { fps = n; break; }
    }
    this._presentFps = fps;
    // ★ 2.2.36（P0-C）：每拍检查 miss 窗口（唯一降档触发信号）；呈现压力改用真实绘制节拍
    this._rifeNoteSlotHealth();
    this._notePresentPressure();
    // ★ 2.2.40（P2-F）：稳态 5s 无 miss → 后台预 warm 下一档网格（降档切换免调优空窗）
    this._maybePrewarmNextRifeTier();
  }

  // ★ 2026-12-21（P0-A）：媒体空闲判定 —— 暂停/结束/未就绪/停帧速率 0 都视为「不播放」。
  //   空闲不是性能压力：压力/健康/miss/预 warm/生成入口必须先过此门禁。
  _rifeMediaIdle() {
    const v = this.video;
    if (!v) return true;
    if (v.paused === true || v.ended === true) return true;
    if (typeof v.readyState === 'number' && v.readyState < 2) return true;
    if (typeof v.playbackRate === 'number' && v.playbackRate === 0) return true;
    return false;
  }

  // ★ 2026-12-25：兼容无 performance 的测试/嵌入环境的时间源（浏览器走 performance.now）
  _rifeNowMs() {
    try {
      if (typeof performance !== 'undefined' && performance && typeof performance.now === 'function') {
        return performance.now();
      }
    } catch { /* ignore */ }
    return Date.now();
  }

  // ★ 2026-12-25（seek 抖动第二轮）：seeking 冻结判定 —— 返回 true = 仍在 seek 中应返回；
  //   超过 _RIFE_SEEK_STUCK_MS 未见 seeked 则视作 seek 已中断/完成：解除冻结并重建。
  _rifeSeekBlocked(now) {
    if (!this._rifeSeeking) return false;
    const t = (typeof now === 'number' && now > 0) ? now : this._rifeNowMs();
    if (t - (this._rifeSeekingAt || 0) <= _RIFE_SEEK_STUCK_MS) return true;
    this._rifeSeeking = false;
    this._rifeSeekingAt = 0;
    this._rifeSeekingDrawAt = 0;
    this._rifeSeekingTex = null;
    this._rifeResumePending = true;
    this._rifeResumeGraceUntil = t + _RIFE_RESUME_GRACE_MS;
    return false;
  }

  // ★ 2026-12-25（seek/起播抖动）：媒体时间帧间隔采样复位 —— 换源/seek/恢复播放时
  //   首个新帧只作基线（_lastMediaTime=-1），并清空当前窗口最小差值/参考基准，
  //   避免跨不连续点的差值（seek 落点差、暂停边界）污染 _mediaDtMin → 源帧率估计失真。
  _resetMediaFpsSampling() {
    this._lastMediaTime = -1;
    this._mediaDtMin = 0;
    this._mediaDtRef = 0;
    this._dtSmallRejects = 0;
  }

  // ★ 2026-12-21（P0-A）：暂停/恢复转换清决策窗口（避免跨暂停旧窗口立即动作/污染节拍），
  //   并刷新预热计时起点（暂停跨 >12s 恢复首拍不误判「调优超时」）。
  _resetRifeDecisionWindows() {
    this._rifePresPressSince = 0;
    this._rifeMissWinTimes = [];
    this._rifeMissAtHealth = this._rifeMissBurstCount || 0;
    this._rifeMissActed = false;
    this._rifeDrawWasMiss = false;
    this._rifeDrawTimes = [];
    this._rifeDrawMids = [];
    this._rifeCleanAt = 0;
    this._drawTimes = [];
    this._drawFpsNow = 0;
    this._presentTickAt = 0;
    this._presentDts = [];
    if (this._rifeWarming) this._rifeWarmingAt = performance.now();
  }

  // ★ 2026-12-23（P0-A）：倍率播放口径 —— 源帧到达节奏 = 媒体帧率 × playbackRate（壁钟源帧率）。
  //   RIFE 输出目标/上限闸门/呈现压力/GPU 预算全部按壁钟源帧率计算。
  //   dataset.rifeRateAware='0' 是运行时逃逸阀（退回旧媒体帧率口径做真机/单测 A/B）。
  _rifeRateAwareEnabled() {
    try { return (document?.documentElement?.dataset?.rifeRateAware || '') !== '0'; } catch { return true; }
  }

  // ★ 2026-12-23（P0-B）：可见性挂起逃逸阀（'0' 时不按隐藏挂起、不做停摆恢复）。
  _rifeVisSuspendEnabled() {
    try { return (document?.documentElement?.dataset?.rifeVisSuspend || '') !== '0'; } catch { return true; }
  }

  // ★ 2026-12-24：时基槽位规划开关（'0' 回退固定 mEff + 丢帧 0.97 退让）。
  _rifeTimePlanEnabled() {
    try { return (document?.documentElement?.dataset?.rifeTimePlan || '') !== '0'; } catch { return true; }
  }

  // 媒体时间可用（本轮 tick 已取到非负媒体时间）时才启用时基；否则走固定规划回退。
  _rifeTimePlanAvailable() {
    if (typeof this._rifeTimePlanEnabled === 'function' && !this._rifeTimePlanEnabled()) return false;
    const mt = this._rifeSrcMt;
    return typeof mt === 'number' && mt >= 0;
  }

  // 播放倍率（非法/0 → 1；0 由 _rifeMediaIdle 处理）。夹到 0.05×–16× 防异常值爆炸。
  _rifePlaybackRate() {
    if (this._rifeRateAwareEnabled && !this._rifeRateAwareEnabled()) return 1;
    const r = Number(this.video && this.video.playbackRate);
    return Number.isFinite(r) && r > 0 ? Math.min(16, Math.max(0.05, r)) : 1;
  }

  // 壁钟源帧率（Hz）：每对源帧的理论到达率。0 = 媒体帧率未知。
  _rifeWallSrcFps() {
    const media = this._estimateSrcFps() || this._srcFps || 0;
    return media > 0 ? media * this._rifePlaybackRate() : 0;
  }

  // ★ 2026-12-23（P0-A）：实际源帧到达率 —— 倍率播放时若浏览器解码/呈现跟不上
  //   （rVFC 回调率 _cbFps 明显低于理论壁钟值），按实际每对到达率规划相位（增加每对
  //   mid 数）以保证输出目标不变、不出现持续性槽位缺席。无 rVFC / 数据不足 / 暂停后
  //   残余窗口（过低值）一律退回理论值；采用值带 6% 死区防每秒窗口噪声重排相位。
  _rifeActualSrcFps(theo) {
    if (!(theo > 0)) return 0;
    if (this._rifeRateAwareEnabled && !this._rifeRateAwareEnabled()) return theo;
    try {
      if (!this.video || typeof this.video.requestVideoFrameCallback !== 'function') return theo;
    } catch { return theo; }
    const cb = Number(this._cbFps) || 0;
    // 无采样窗口 / 暂停恢复等污染窗口（远低于理论）：不采用
    if (!(cb > 0) || cb < theo * 0.25) return theo;
    // 恢复正常（回到理论值附近）：回到理论口径（95% 阈值 + 连续确认，避免在边界反复切换）
    if (cb >= theo * 0.95) {
      this._rifeActualSrcHeld = 0;
      this._rifeActualSrcUpCount = 0;
      return theo;
    }
    const held = this._rifeActualSrcHeld || 0;
    if (!(held > 0)) {
      this._rifeActualSrcHeld = cb;     // 首次检测到丢帧：立即采用（防欠产）
      this._rifeActualSrcUpCount = 0;
      return cb;
    }
    // 继续走低立即跟随（防欠产 → 槽位缺席）；回升需连续 3 窗口确认
    // （防单窗口波动抬高 src 造成欠产；欠产会 miss，过产由自适应队列上限吸收）
    if (cb < held * 0.99) {
      this._rifeActualSrcHeld = cb;
      this._rifeActualSrcUpCount = 0;
      return cb;
    }
    if (cb > held * 1.12) {
      this._rifeActualSrcUpCount = (this._rifeActualSrcUpCount || 0) + 1;
      if (this._rifeActualSrcUpCount >= 3) {
        this._rifeActualSrcHeld = cb;
        this._rifeActualSrcUpCount = 0;
        return cb;
      }
      return held;
    }
    this._rifeActualSrcUpCount = 0;
    return held;
  }

  // 后台标签/最小化/整窗遮挡（Chrome 原生遮挡 → hidden）。部分遮挡无法用标准 API 判断。
  _rifeDisplayHidden() {
    if (this._rifeVisSuspendEnabled && !this._rifeVisSuspendEnabled()) return false;
    try {
      if (typeof document === 'undefined') return false;
      return document.hidden === true || document.visibilityState === 'hidden';
    } catch { return false; }
  }

  // visibility 仍 visible 但 rAF 停摆 >500ms（部分遮挡/节流兜底）。只在 RIFE 呈现循环
  //   本应运行时才算停摆（RIFE 已关闭/降级时循环本来就不跑，不能误报）。
  _rifePresentStalled(now) {
    if (this._rifeVisSuspendEnabled && !this._rifeVisSuspendEnabled()) return false;
    // ★ 2026-12-25（腾讯视频问题 4）：停摆挂起态视为停摆 —— 生成/呈现/窗口判定全部冻结
    //   （与隐藏挂起同口径），等呈现拍稳定后由 _rifeResumeFromStall 恢复
    if (this._rifeStallSuspended) return true;
    if (this._rifeMediaIdle() || this._rifeDisplayHidden()) return false;
    const last = this._rifeLoopTickAt || 0;
    if (!(last > 0)) return false;
    const followSampling = this._rifeFpsCapped && this._rifeFollowRefresh()
      && Number(this.settings?.frameInterpolation) === 2;
    if (!(this._rifePresentActive() || this._rifePresentPaused || followSampling)) return false;
    const t = (typeof now === 'number') ? now : performance.now();
    return t - last > _RIFE_PRESENT_STALL_MS;
  }

  // ★ 2026-12-23（P0-A/B）：清跨不连续的对状态（暂停/seek/倍率切换/隐藏恢复/停摆/源帧断链共用）。
  //   槽位/mid/prev/carry 全作废并递增 epoch（作废在途生成/切镜判定）。
  _resetRifePairContinuity() {
    this._rifeHasPrev = false;
    this._rifeLastShownTex = null;
    this._rifePairSeen = false;
    this._rifeSteadySince = 0;
    this._rifeMidTex = null;
    this._rifeMidTexs = [];
    this._rifeSlots = [];
    this._rifeSlotIdx = 0;
    this._rifePairReady = false;
    this._rifePairTexB = null;
    this._rifeMidPending = false;
    this._rifeMidShown = false;
    this._rifeOutCarry = 0;
    this._rifeNextSlotAt = 0;
    this._rifeSnapLastAt = 0;
    this._rifeGenPending = false;
    this._rifeActualSrcHeld = 0;   // 实测源帧到达率随不连续作废
    this._rifeActualSrcUpCount = 0;
    // ★ 2026-12-25（seek 抖动）：切镜缩略图基准随不连续作废（不拿 seek 前画面判断新落点切镜）
    this._rifeCutPrev = null;
    this._rifeCutPrevMt = -1;
    if (typeof this._resetRifeTimePlan === 'function') this._resetRifeTimePlan();     // ★ 2026-12-24：时基锚点/prevMt/lead/迟到判定作废
    this._rifeEpoch = (this._rifeEpoch || 0) + 1;
  }

  // ★ 2026-12-23（P0-B）：隐藏/停摆挂起 —— 清连续性/决策窗口、停 rAF；不暂停视频、
  //   不改 tier/latched/halfRate/starved（性能能力保留），预热计时刷新（隐藏期不计入 12s）。
  _rifeSuspendForHidden(opts) {
    if (this._rifeVisSuspendEnabled && !this._rifeVisSuspendEnabled()) return;
    const stall = !!(opts && opts.stall);
    const now = (opts && typeof opts.now === 'number' && opts.now > 0) ? opts.now : performance.now();
    if (stall) this._rifeStallAt = now;
    else this._rifeHiddenAt = now;
    this._rifeStallSuspended = false;   // ★ 2026-12-25：新挂起基线清停摆挂起态
    this._rifeStallHealthySince = 0;
    this._rifeSeeking = false;          // ★ 2026-12-25：隐藏/停摆挂起同时解除 seek 冻结
    this._rifeSeekingAt = 0;
    this._rifeSeekingDrawAt = 0;
    this._rifeSeekingTex = null;
    this._rifeResumePending = true;
    this._resetRifePairContinuity();
    this._resetRifeDecisionWindows();
    this._rifeSlots = [];
    this._rifePairSeen = false;
    this._rifeSteadySince = 0;
    if (this._rifeWarming) this._rifeWarmingAt = now;
    this._stopRifePresenter();
    if (!stall) {
      console.info('[HDR Vision] 页面隐藏：挂起 RIFE（暂停生成/呈现，保留播放）');
    }
  }

  // ★ 2026-12-23（P0-B）：切回可见 —— 按不连续重建；预热计时刷新并给 300ms 恢复宽限
  //   （宽限内空槽只画实时源帧，不计 miss）。不累加隐藏期缺席。
  _rifeResumeFromHidden() {
    if (this._rifeVisSuspendEnabled && !this._rifeVisSuspendEnabled()) return;
    const now = performance.now();
    this._rifeHiddenAt = 0;
    this._rifeStallSuspended = false;   // ★ 2026-12-25：可见性恢复即退出停摆挂起态
    this._rifeStallHealthySince = 0;
    this._rifeSeeking = false;
    this._rifeSeekingAt = 0;
    this._rifeSeekingDrawAt = 0;
    this._rifeSeekingTex = null;
    this._rifeResumePending = true;
    this._resetRifeDecisionWindows();
    if (this._rifeWarming) this._rifeWarmingAt = now;
    this._rifePairSeen = false;
    this._rifeSteadySince = 0;
    this._rifeResumeGraceUntil = now + _RIFE_RESUME_GRACE_MS;
    this._rifeLoopTickAt = now;   // 恢复首拍不被误判停摆
    if (!this._rifeMediaIdle() && this._rifePresentActive()) {
      this._ensureRifePresenter();
      this._requestRepaint();
    }
    console.info('[HDR Vision] 切回前台：重建 RIFE（源帧连续，不累加隐藏期缺席）');
  }

  // ★ 2026-12-23（P0-B）：rAF 停摆（>500ms 无呈现拍）恢复 —— 复用隐藏挂起清理进入
  //   恢复态；不置 hidden 标记，不打断视频播放。
  // ★ 2026-12-25（腾讯视频问题 4）：停摆去抖/冷却 —— 上次停摆重建后 _RIFE_STALL_COOLDOWN_MS
  //   内再次停摆，说明不是单次卡顿而是 rAF 被持续节流（后台 + 多任务抢占）：进入停摆挂起态
  //   （_rifeStallSuspended，_rifePresentStalled 恒真 → 生成/呈现/窗口判定全部冻结），
  //   不再每拍/每 2s 反复清空重建；待呈现拍连续稳定后由 _notePresentTick 调
  //   _rifeResumeFromStall 重建一次。
  _rifeHandleStall(now) {
    if (this._rifeVisSuspendEnabled && !this._rifeVisSuspendEnabled()) return;
    const t = (typeof now === 'number' && now > 0) ? now : this._rifeNowMs();
    const last = this._rifeStallAt || 0;
    if (this._rifeStallSuspended || (last > 0 && t - last < _RIFE_STALL_COOLDOWN_MS)) {
      if (!this._rifeStallSuspended) {
        this._rifeStallSuspended = true;
        this._rifeStallHealthySince = 0;
        this._rifeStallSkips = 0;
        console.info('[HDR Vision] RIFE 呈现持续停摆：进入停摆挂起（暂停重建，待呈现节拍恢复）');
      }
      this._rifeStallSkips = (this._rifeStallSkips || 0) + 1;
      return;
    }
    this._rifeStallSkips = 0;
    this._rifeStallHealthySince = 0;
    this._rifeSuspendForHidden({ stall: true, now: t });
    this._rifeResumePending = true;
    this._rifeResumeGraceUntil = t + _RIFE_RESUME_GRACE_MS;
    if (this._rifeWarming) this._rifeWarmingAt = t;
    this._rifeLoopTickAt = t;
    console.info('[HDR Vision] RIFE 呈现停摆（>' + _RIFE_PRESENT_STALL_MS
      + 'ms 无呈现拍）：重建插帧状态（不累计停摆期缺席）');
  }

  // ★ 2026-12-25（腾讯视频问题 4）：停摆挂起态恢复 —— 呈现拍已连续稳定 _RIFE_STALL_RECOVER_MS，
  //   重建一次插帧状态并给 300ms 恢复宽限；清停摆冷却基准，下次单次停摆可正常重建。
  _rifeResumeFromStall(now) {
    const t = (typeof now === 'number' && now > 0) ? now : this._rifeNowMs();
    this._rifeStallSuspended = false;
    this._rifeStallHealthySince = 0;
    this._rifeStallAt = 0;
    this._rifeResumePending = true;
    this._resetRifeDecisionWindows();
    if (typeof this._resetRifePairContinuity === 'function') this._resetRifePairContinuity();
    this._rifeResumeGraceUntil = t + _RIFE_RESUME_GRACE_MS;
    if (this._rifeWarming) this._rifeWarmingAt = t;
    this._rifeLoopTickAt = t;
    console.info('[HDR Vision] RIFE 呈现恢复稳定（' + _RIFE_STALL_RECOVER_MS
      + 'ms 无停摆）：重建插帧状态');
  }

  // ★ 2026-12-23（P0-A）：播放倍率切换 —— 解除旧上限锁存/清窗口与连续性，按新壁钟源帧率
  //   重排。不改 tier/latched/starved；半速在非 1× 禁用（回 1× 后由 gpu 预算重判）。
  _onRateChange() {
    if (this.destroyed) return;
    if (this._rifeRateAwareEnabled && !this._rifeRateAwareEnabled()) return;
    this._rifeResumePending = true;
    this._resetRifeDecisionWindows();
    this._resetRifePairContinuity();
    this._rifeFpsCapped = false;
    this._rifeFpsCappedLogged = false;
    this._rifeCapFps = 0;
    this._rifeCapCycles = 0;
    this._rifeCapStableSince = 0;
    this._rifeCapSticky = false;
    this._rifeCapStickyLogged = false;
    this._rifeCapLimit = 0;
    this._rifeCapStableMs = 2000;
    this._rifeHalfRate = false;
    this._rifeActiveLogged = false;
    this._rifeRateTargetKey = '';
    // 倍率切换 = 连续性的重建点，给 300ms 宽限避免重排空槽被记为 miss 事件
    this._rifeResumeGraceUntil = performance.now() + _RIFE_RESUME_GRACE_MS;
    if (!this._rifeMediaIdle() && !this._rifeDisplayHidden() && this._rifePresentActive()) {
      this._ensureRifePresenter();
    }
  }

  // ★ 2026-12-23（P0-B）：页面可见性事件 —— hidden 显式挂起，visible 重建。
  _onVisibilityChange() {
    if (this.destroyed || !this.isRendering) return;
    if (this._rifeVisSuspendEnabled && !this._rifeVisSuspendEnabled()) return;
    if (this._rifeDisplayHidden()) this._rifeSuspendForHidden();
    else this._rifeResumeFromHidden();
  }

  // ★ 2.2.36（P0-C）：画质档是否自适应（原画档 = 分辨率锁原生、不做降档）。
  //   双保险：_rifeTierAdaptive 由 _rifeFactorFor 计算，首次建纹理前也按设置判断，
  //   防止启动早期（未 ensure 纹理）把原画档当自适应档降档/加脏 tier 索引。
  _rifeAdaptiveMode() {
    if (this._rifeTierAdaptive === false) return false;
    return (this.settings?.rifeQualityMode || '1080p') !== 'original';
  }

  // ★ 2.2.36（P0-C）：槽位健康窗口 —— 3s 滚动窗口累计 _rifeMissMid 增量（miss 时刻表）。
  //   窗口内 ≥2 次缺席判「当前档撑不住」→ _rifeMissAction（自适应档降一档并锁存；
  //   原画档 starved 停插帧）。窗口干净（连续 3s 无 miss）→ 记 _rifeCleanAt（升档
  //   解锁 60s 计时基准）。同一窗口只动作一次（_rifeMissActed 锁），换档/关闭/复位清窗口。
  //   ★ 稳态门控：首次建流/预热/暂挂/降级/starved 期间（或本区间还没发布过槽位）
  //   的空队列 miss 不计入（启动空队列不是「生成迟到」）。
  _rifeNoteSlotHealth() {
    const nowBursts = this._rifeMissBurstCount || 0;
    const now = performance.now();
    // ★ P0-A：暂停/结束/未就绪 = 空闲态，不累计 miss 窗口、不动作（只同步快照）
    if (this._rifeMediaIdle()) {
      this._rifeMissAtHealth = nowBursts;
      return { count: 0, delta: 0, clean: false };
    }
    // ★ 2026-12-23（P0-B）：隐藏/停摆期间冻结 miss 窗口（恢复后不把旧窗口残留当新缺席）
    if (this._rifeDisplayHidden() || this._rifePresentStalled(now)) {
      this._rifeMissAtHealth = nowBursts;
      return { count: 0, delta: 0, clean: false };
    }
    // 稳态门控 + 1s 建流宽限期：预热/首对发布/重新建流前几拍的空队列与 mid 未及
    // 回填是 ramp 噪声（实测每次调优后 ~100ms 内有数个 miss），不计入降档窗口。
    if (!this._rifePairSeen || this._rifeWarming || this._rifePresentPaused
      || this._rifeDegraded || this._rifeSlotStarved
      || !(this._rifeSteadySince > 0) || now - this._rifeSteadySince < 1000) {
      this._rifeMissAtHealth = nowBursts;
      return { count: 0, delta: 0, clean: false };
    }
    const times = this._rifeMissWinTimes || (this._rifeMissWinTimes = []);
    while (times.length && now - times[0] > 3000) times.shift();
    const last = this._rifeMissAtHealth || 0;
    const delta = nowBursts >= last ? nowBursts - last : 0;
    this._rifeMissAtHealth = nowBursts;
    if (delta > 0) {
      for (let i = 0; i < delta; i++) times.push(now);
      this._rifeCleanAt = 0;
    } else if (!times.length && !this._rifeCleanAt) {
      this._rifeCleanAt = now;
    }
    const count = times.length;
    if (count >= 3 && !this._rifeMissActed) {
      this._rifeMissActed = true;
      this._rifeMissAction('槽位缺席事件 ' + count + ' 段（3s 内）');
    } else if (!count && this._rifeMissActed) {
      this._rifeMissActed = false;
    }
    return { count, delta, clean: count === 0 };
  }

  // ★ 2.2.36（P0-C）：统一降档动作 —— miss 窗口命中 / 绘制节拍不足都走这里。
  //   · 自适应档：降一档并置锁存 _rifeTierLatchedByMiss（锁存期禁止自动升档；
  //     解锁 = 连续 60s 无 miss 且 gpuMs 中位 < limit×0.35，见 _noteRifeGpuMs）；
  //     若本次会话已试过解锁升档（_rifeTierUpTried）→ 再 miss 则永久禁升（_rifeTierUpBan）。
  //   · 原画档（_rifeTierAdaptive === false，分辨率锁原生）：无降档空间，关闭插帧
  //     保持稳定源帧节奏（_rifeSlotStarved sticky 到 _resetRifeState）。
  _rifeMissAction(why) {
    if (this._rifeMediaIdle()) return;   // ★ P0-A：暂停/结束不是性能压力
    // ★ 2026-12-23（P0-B）：隐藏/停摆冻结态不动作
    if (this._rifeDisplayHidden() || this._rifePresentStalled(performance.now())) return;
    if (this._rifeDegraded || this._rifePresentPaused || this._rifeWarming) return;
    if (!this._rifeAdaptiveMode()) {
      if (this._rifeSlotStarved) return;
      this._rifeSlotStarved = true;
      this._closeRifeForFpsCap();   // 清 mid/槽位/prev/停呈现循环、作废在途生成
      console.info('[HDR Vision] RIFE 槽位持续缺席（' + why + '），原画档停止插帧保持源帧节奏；'
        + '切换 1080p 自适应/调整帧率上限后自动解除');
      return;
    }
    if (this._rifeSlotStarved) return;
    // ★ 2026-12-23（P0-A）：壁钟源帧率口径（倍率播放时预算/降档日志与目标输出对齐）
    const fps = this._rifeWallSrcFps() || 30;
    const gt = this._rifeGpuTimes || [];
    let mid = 0;
    if (gt.length) {
      const sorted = gt.slice().sort((a, b) => a - b);
      mid = sorted[sorted.length >> 1];
    }
    this._rifeTierLatchedByMiss = true;
    if (this._rifeTierUpTried) this._rifeTierUpBan = true;   // 升档后再次缺席 → 本会话禁升
    this._stepRifeTier(fps, 1000 / fps, mid, why);
  }

  // ★ 2.2.36（P0-C）：呈现压力降档 —— 用真实绘制节拍（_drawFpsNow）替代 rAF 口径
  //   presentFps（rAF 在 60Hz 屏恒 60，画布 30fps 复制时也不变 → 旧判据形同虚设）。
  //   drawFps < 目标（src×mul）×0.9 持续 1s 且 RIFE GPU 中位 >4ms → 走同一降档动作。
  _notePresentPressure() {
    // ★ P0-A：暂停/结束的定格节拍（~5fps）不是「绘制撑不住」，不得触发降档
    if (this._rifeMediaIdle()) { this._rifePresPressSince = 0; return; }
    // ★ 2026-12-23（P0-B）：隐藏/停摆期间冻结压力计时
    if (this._rifeDisplayHidden() || this._rifePresentStalled(performance.now())) {
      this._rifePresPressSince = 0;
      return;
    }
    if (!this._rifeAdaptiveMode()) { this._rifePresPressSince = 0; return; }
    if (this._rifeDegraded || this._rifePresentPaused || this._rifeWarming) return;
    if (this._rifeSlotStarved) { this._rifePresPressSince = 0; return; }
    // ★ 2026-12-25（腾讯视频问题 3/4）：seek/换源/恢复/预热就绪后的手接宽限内不判呈现压力
    //   （宽限内绘制节拍统计仍混有 30fps 预热/重建样本；同时清掉宽限前的陈旧计时起点，
    //   避免宽限一结束就拿旧起点立即触发降档）
    if (this._rifeNowMs() < (this._rifeResumeGraceUntil || 0)) {
      this._rifePresPressSince = 0;
      return;
    }
    // ★ 2026-12-23（P0-A）：目标改壁钟输出目标（已含倍率/上限/呈现钳制）；0 = 未规划，不判压力
    const target = this._rifeOutFps || 0;
    if (!(target > 0)) { this._rifePresPressSince = 0; return; }
    const drawFps = this._drawFpsNow || 0;
    // 启动期绘制节拍还未测出（<2 次成功绘制）：不判压力，避免误降档
    if (!(drawFps > 0) || drawFps >= target * 0.9) {
      this._rifePresPressSince = 0;
      return;
    }
    const gt = this._rifeGpuTimes || [];
    if (gt.length < 4) return;
    const sortedGt = gt.slice().sort((a, b) => a - b);
    const med = sortedGt[sortedGt.length >> 1];
    if (!(med > 4)) { this._rifePresPressSince = 0; return; }
    const now = performance.now();
    if (!this._rifePresPressSince) this._rifePresPressSince = now;
    // ★ 2.2.37：持续 2s 才动作 —— _drawFpsNow 是最近 60 次绘制（~1s）滑窗，
    //   单次瞬态卡顿（~100ms 主线程停顿）会让滑窗在随后 ~1s 都偏低，1s 门槛
    //   会被单次卡顿误触发降档（真机实测：绘制节拍 51fps 误降一档）。2s 要求
    //   至少两段连续节拍不足，才是真撑不住。
    if (now - this._rifePresPressSince >= 2000) {
      this._rifePresPressSince = 0;
      this._rifeMissAction('绘制节拍 ' + drawFps.toFixed(0) + 'fps 低于目标 ' + target.toFixed(0) + 'fps');
    }
  }

  // ★ 2.2.9：呈现帧率不足以插帧时暂挂 RIFE 呈现，清掉旧对（prev/slots/在途结果），
  //   渲染退回实时源帧。呈现循环保持运行以继续采样，节奏恢复由 _rifeUpdateTarget 解除。
  _pauseRifeForPresent() {
    if (this._rifePresentPaused) return;
    this._rifePresentPaused = true;
    this._rifePresentClamped = true;
    this._rifePresentAligned = false;
    this._rifeMidTex = null;
    this._rifeMidTexs = [];
    this._rifeSlots = [];
    this._rifeSlotIdx = 0;
    this._rifePairReady = false;
    this._rifePairTexB = null;
    this._rifeDrawTex = null;
    this._rifeOutCarry = 0;
    this._rifeHasPrev = false;      // 恢复后重新建立 prev，避免跨暂停重影
    this._rifeLastShownTex = null;  // ★ 2.2.36（P0-B）：暂挂后不再 hold 旧画面
    this._rifeWarming = false;
    this._rifeWarmingAt = 0;
    this._rifeSrcTickAt = 0;
    this._rifeNextSlotAt = 0;
    this._rifeSnapLastAt = 0;
    this._rifeGenPending = false;
    this._rifeEpoch = (this._rifeEpoch || 0) + 1;
    // ★ 2.2.36（P0-C）：暂挂 = 新基线，清 miss 窗口/动作锁（避免恢复后旧缺席立刻动作）
    this._rifeMissWinTimes = [];
    this._rifeMissAtHealth = this._rifeMissBurstCount || 0;
    this._rifeMissActed = false;
    this._rifeCleanAt = 0;
    this._rifeDrawWasMiss = false;
    this._rifePairSeen = false;
    this._rifeSteadySince = 0;
  }

  // ★ 2026-12-24：时基槽位规划 —— 按本对源帧实际媒体跨度 Δm = tB − tA 落均匀网格。
  //   输出时间轴是媒体时间上的均匀网格，槽间距 Pm = rate / out（媒体秒；等价
  //   outMedia = out/rate 帧/媒体秒）。落在 (tA, tB] 的每个网格点输出一个槽：
  //     · 网格点在 (tA, tB) 内 → mid 槽，phase = (g − tA) / Δm（相对 A→B 的插值位置）
  //     · 网格点命中 tB（±tol）→ source 槽（真实源帧 B，不依赖 GPU）
  //   Δm 恒定为 1/mediaFps 时与 _planRifePair(mEff) 逐对同构；Δm 变大（浏览器丢帧/
  //   busy 跳拍）时自动多补槽，平均槽率恒等于 out（壁钟），与 rVFC 丢帧无关。
  //   返回 null = 跨度异常/参数不可用，由调用方回退固定规划或按不连续重建。
  _planRifePairByTime(tA, tB, out, rate) {
    if (!(out > 0) || !(rate > 0)) return null;
    if (!(tA >= 0) || !(tB > tA)) return null;
    const span = tB - tA;
    if (!(span > 0) || span > _RIFE_TIME_MAX_SPAN) return null;
    const pm = rate / out;
    if (!(pm > 0)) return null;
    const tol = Math.max(1e-4, pm * 0.02);
    let g = this._rifeOutAnchorMt || 0;
    if (!(g > 0)) g = tA;
    // ★ 2026-12-26（首次播放 60fps 掉到 30fps → 缺席降档/原画档 starve，刷新重放才正常）：
    //   原实现把边界处网格点切成三段：mid 只收 g < tB - eps、source 只收 |g - tB| <= tol
    //   （tol ≈ 0.33ms < eps ≈ 0.67ms），夹在两者之间的网格点既不进 mid 也不进 source，
    //   被静默吞掉；且跳过起点用 tA + eps 也会吞掉紧随上一对边界的网格点。
    //   源帧率非整数倍（B 站 29.97/29.984fps 源 → 60fps 输出：每对 2.001 个槽位）时，
    //   网格与真实时间戳每对漂移 ~0.03ms，约 0.3–1s 后必有一个点落进夹缝 → 该对只剩
    //   1 个槽位 → 呈现侧每两拍缺席一拍（60fps 掉到 30fps 顿挫，3s 内 3 段缺席立刻
    //   触发自适应降档重调 6s / 原画档直接 starve 停插帧）。随后每档/每次启用复现，
    //   只有缓存调优后二次播放才「正常」。现在统一边界：past 仅跳过 g <= tA（浮点误差），
    //   g 落在 [tB - tol, tB + tol] 一律输出真实源帧 B 槽（偏差 ≤ tol ≈ 0.33ms），
    //   g 略晚于 tB 的点留给下一对作近 A 相位 mid —— 绝不丢网格点，槽率恒定 = out。
    let skipped = 0;
    while (g <= tA + 1e-9 && skipped++ < 64) g += pm;
    if (!(g > tA)) g = tA + pm;
    const entries = [];
    const phases = [];
    let guard = 0;
    while (g < tB - tol && guard++ < 32) {
      if (phases.length < _RIFE_MAX_PHASES) {
        const phase = (g - tA) / span;
        if (phase > 0 && phase < 1) {
          entries.push({ type: 'mid', idx: phases.length, phase });
          phases.push(phase);
        }
      }
      g += pm;
    }
    // 网格点命中 tB（±tol，含略早于 tB 的边界点）→ 用真实源帧 B 作槽；否则锚点留给下一对
    if (g <= tB + tol) {
      entries.push({ type: 'source' });
      g += pm;
    }
    // 极端低输出率：本对无网格点（entries 空）也返回对象，由调用方仅推进 prev
    return { entries, phases, carry: 0, span, nextAnchor: g, timeBase: true };
  }

  // ★ 2026-12-24：清时基锚点/prevMt/lead/迟到判定（连续性重建时调用）。
  _resetRifeTimePlan() {
    this._rifePrevMt = -1;
    this._rifeOutAnchorMt = 0;
    this._rifeGenPairId = 0;
    this._rifeGenPairWallMs = 0;
    this._rifeTimeLeadPending = true;
    this._rifeLeadUntil = 0;
    this._rifeLatePairId = 0;
    this._rifeLateCount = 0;
  }

  // ★ 2.2.8：一对源帧的输出槽位相位规划。相位从 carry 起按 d=1/mEff 递增，
  //   落在 (0,1) 的相位各生成一张 mid，落在 1 的边界是源帧 B（source 槽）。
  //   例：2× -> [mid .5, source]；3× -> [mid .333, mid .667, source]；
  //   2.5×（上限钳制）-> 交替 [mid .4, mid .8] / [mid .2, mid .6, source]。
  //   余数 carry 跨 pair 延续，保证平均输出帧数 = outFps 且相位均匀。
  _planRifePair(mEff) {
    const d = 1 / mEff;
    let p = this._rifeOutCarry || 0;
    if (p <= 1e-6) p += d;
    const entries = [];
    const phases = [];
    let guard = 0;
    while (p <= 1 + 1e-6 && guard++ < 8) {
      if (p >= 1 - 1e-6) {
        entries.push({ type: 'source' });
      } else if (phases.length < _RIFE_MAX_PHASES) {
        entries.push({ type: 'mid', idx: phases.length, phase: p });
        phases.push(p);
      }
      p += d;
    }
    let carry = p - 1;
    if (!(carry > 1e-6) || carry >= 1) carry = 0;
    if (!entries.length) { entries.push({ type: 'source' }); carry = 0; }
    return { entries, phases, carry };
  }

  // ★ 2.2.36（P0-B）：源槽独立发布 —— 每个新源帧（B = currTex）在「拷贝完成、
  //   发起 GPU 生成之前」就把本对槽位入队，源槽与 mid 生成彻底解耦：
  //     · source 条目 → { kind:'source', tex: currTex, pairId }（B 纹理按时上屏，不等 mid）
  //     · mid 条目    → { kind:'mid', tex: null, pairId, idx, phase } 占位
  //   这样 GPU 慢时 mid 没赶在槽位时刻前算完，源帧 B 仍按原节奏上屏；
  //   未回填的 mid 占位由呈现侧 hold 上一已显示帧（A,A,B 二拍），而不是画最新
  //   源帧 B（旧实现画 prevTex：swap 后它就是 B = 提前显示未来帧、下一槽再画 B
  //   = 跳进+冻结）。生成完成后用 _fillRifePairMids(pairId, mids) 迟到回填。
  //   上一对未消费的槽（含未回填占位）保留在前（≤ _RIFE_SLOT_QUEUE_MAX），
  //   时间轴连续不跳。返回本对 pairId。
  _publishRifePairSlots(plan, currTex, opts) {
    const pairId = (this._rifePairSeq = (this._rifePairSeq || 0) + 1);
    const cut = !!(opts && opts.cut);
    // ★ 2026-12-24：时基规划随发布提交锚点并标记模式（固定规划回退时清标记）
    if (plan && plan.timeBase) {
      this._rifeTimePlanActive = true;
      this._rifeOutAnchorMt = plan.nextAnchor;
    } else {
      this._rifeTimePlanActive = false;
    }
    this._rifeOutCarry = plan.carry;
    this._rifePairTexB = currTex;
    if (!this._rifePairSeen) this._rifeSteadySince = performance.now();
    this._rifePairSeen = true;   // ★ 2.2.36（P0-C）：本区间已有槽位发布 → 进入稳态
    const descs = plan.entries.map((e) => {
      if (e.type === 'source') return { kind: 'source', tex: currTex, pairId };
      const d = { kind: 'mid', tex: null, pairId, idx: e.idx, phase: e.phase };
      // ★ 2.2.37：切镜占位永不回填 —— 标 cut 让呈现侧按「有意 hold」处理，
      //   不计入容量缺席（否则每次切镜都触发降档/starved：真机素材 cutCount=3
      //   → 3 次降档 → 一路降到帧混合）
      if (cut) d.cut = true;
      return d;
    });
    // 弹性保留：未消费槽（旧 mid / 旧占位 / 旧源槽）在前，上限保护防积压。
    // ★ 2026-12-23（P0-A）：丢帧自适应（3% 余量过产）时上限收紧到 3 槽，避免积压
    //   带来 200ms 延迟；超出即丢最旧槽（呈现侧仍按 outPeriod 实时抽槽）。
    // ★ 2026-12-24：时基规划（跳帧对一次 3–4 槽 + 上一对余槽）队列上限 6 槽吸收突发；
    //   固定规划回退保持原自适应 3 槽 / 常规上限。
    const qMax = this._rifeTimePlanActive
      ? _RIFE_TIME_QUEUE_MAX
      : (((this._rifeActualSrcHeld || 0) > 0) ? 3 : _RIFE_SLOT_QUEUE_MAX);
    const carrySlots = [];
    if (this._rifeSlotIdx < this._rifeSlots.length) {
      const rest = this._rifeSlots.slice(this._rifeSlotIdx).filter(Boolean);
      const keep = Math.max(0, qMax - descs.length);
      for (const d of rest.slice(Math.max(0, rest.length - keep))) carrySlots.push(d);
    }
    this._rifeSlots = carrySlots.concat(descs);
    this._rifeSlotIdx = 0;
    this._rifePairReady = false;   // mid 尚未生成完成（占位未回填）
    this._rifeMidTexs = [];
    this._rifeMidPending = true;
    this._rifeMidShown = false;
    // ★ 2026-12-24：连续性重建后的首个时基对给启动 lead —— 推后 2 个输出槽周期再消费，
    //   让首批（可能是 3–4 张）mid 有生成提前量；稳态产出=消费，lead 不衰减。
    if (this._rifeTimePlanActive && this._rifeTimeLeadPending) {
      this._rifeTimeLeadPending = false;
      let leadOff = false;
      try { leadOff = (document?.documentElement?.dataset?.rifeTimeLead || '') === '0'; } catch {}
      if (!leadOff) {
        const pms = this._rifeOutPeriod || 16.67;
        this._rifeLeadUntil = performance.now() + _RIFE_TIME_LEAD_SLOTS * pms;
        this._rifeLeadCount = (this._rifeLeadCount || 0) + 1;
      }
    }
    return pairId;
  }

  // ★ 2.2.36（P0-B）：迟到回填 —— GPU 生成完成后按 pairId 找仍在队列中未消费的
  //   mid 占位，把对应相位纹理 mids[idx] 填进去。已被消费的占位不回填：该槽已经
  //   以 hold 兜底上屏（miss 已计数），结果不追着往画面上补、不污染下一对。
  //   返回回填数量（0 = 全部迟到/无占位）。
  _fillRifePairMids(pairId, mids) {
    let filled = 0;
    const slots = this._rifeSlots || [];
    for (let i = this._rifeSlotIdx || 0; i < slots.length; i++) {
      const d = slots[i];
      if (!d || d.kind !== 'mid' || d.pairId !== pairId || d.tex || d.cut) continue;
      const t = mids[d.idx];
      if (!t) continue;
      d.tex = t;
      filled++;
    }
    if (filled) this._rifePairReady = true;
    return filled;
  }

  // 关闭 RIFE 插帧：作废 mid / 绑定组 / prev 与在途生成，渲染侧下一帧自然
  //   退回原始帧。mid 纹理由渲染器自持（_rifeOutTex），这里只解除引用。
  _closeRifeForFpsCap() {
    this._rifeMidTex = null;
    this._rifeMidW = 0;
    this._rifeMidH = 0;
    this._rifeBindGroup = null;
    this._rifeBindGroupTex = null;
    this._rifeBindGroupTexW = 0;
    this._rifeBindGroupTexH = 0;
    this._rifeHasPrev = false;
    this._rifeWarming = false;
    this._rifeWarmingAt = 0;
    this._rifeActiveLogged = false;
    this._rifeGpuTimes = [];
    this._rifeHalfRate = false;
    this._rifeCapLowSince = 0;
    this._rifeCapLimit = 0;
    this._rifeFollowWaitAt = 0;
    this._rifeLastShownTex = null;   // ★ 2.2.36（P0-B）：关闭后不再 hold 旧画面
    // ★ 2.2.7：呈现调度与延迟源帧绑定组一并清掉（不能停在旧 prev/旧 mid 上）
    // ★ 2.2.8：多相位队列/纹理/相位余数/输出槽时钟一并作废
    this._rifeMidPending = false;
    this._rifeMidShown = false;
    this._rifeSrcTickAt = 0;
    this._rifeSrcTickSeq = (this._rifeSrcTickSeq || 0) + 1;
    this._rifeSrcBindGroup = null;
    this._rifeSrcBindGroupTex = null;
    this._rifeSrcBindGroupW = 0;
    this._rifeSrcBindGroupH = 0;
    this._rifeMidTexs = [];
    this._rifeSlots = [];
    this._rifeSlotIdx = 0;
    this._rifePairReady = false;
    this._rifePairTexB = null;
    this._rifeDrawTex = null;
    this._rifeOutCarry = 0;
    // ★ 2026-12-24：关闭/暂挂 = 新基线，时基锚点/prevMt/lead/迟到判定一并作废
    if (typeof this._resetRifeTimePlan === 'function') this._resetRifeTimePlan();
    this._rifeTimePlanActive = false;
    this._rifeNextSlotAt = 0;
    this._rifeSnapLastAt = 0;
    this._rifeGenPending = false;
    this._rifeOutFps = 0;
    this._rifeOutPeriod = 0;
    this._rifeEffMul = 1;
    this._rifePresentClamped = false;
    this._rifePresentAligned = false;
    this._rifePresentPaused = false;
    this._rifeBgCache = [];
    if (typeof this._stopRifePresenter === 'function') this._stopRifePresenter();
    // 代号递增：在途 generateMid 的 then 回调比对后丢弃结果（否则会把 mid
    //   写回，关闭后画面又跳回旧的插值帧）
    this._rifeEpoch = (this._rifeEpoch || 0) + 1;
    this._rifeCapStableSince = 0;   // ★ 2.2.33：恢复迟滞计时随关闭作废
    this._rifeResumeAt = 0;
    // ★ 2.2.36（P0-C）：关闭态 = 新基线，清 miss 窗口/动作锁（sticky/starved 标志不清）
    this._rifeMissWinTimes = [];
    this._rifeMissAtHealth = this._rifeMissBurstCount || 0;
    this._rifeMissActed = false;
    this._rifeCleanAt = 0;
    this._rifeDrawWasMiss = false;
    this._rifePairSeen = false;
    this._rifeSteadySince = 0;
  }

  // 从帧率上限关闭态恢复插帧（清迟滞计时/日志标志，再次命中上限会重新打日志）
  _resumeRifeFromFpsCap(fps, limit) {
    this._rifeFpsCapped = false;
    this._rifeFpsCappedLogged = false;
    this._rifeCapFps = 0;
    this._rifeCapLowSince = 0;
    this._rifeCapLimit = 0;
    this._rifeFollowWaitAt = 0;
    // ★ 2.2.33：恢复时刻留痕（入口分支据此计振荡）；呈现迟滞计时清零重计；
    //   锁死解除（上限抬高/设置无效等合法恢复路径走到这里时一并清掉）
    this._rifeResumeAt = performance.now();
    this._rifeCapStableSince = 0;
    this._rifeCapSticky = false;
    const rateR = (typeof this._rifePlaybackRate === 'function') ? this._rifePlaybackRate() : 1;
    const rateNoteR = rateR !== 1 && typeof fps === 'number' && fps > 0
      ? '（' + Math.round((fps / rateR) * 10) / 10 + 'fps × ' + rateR + '×）' : '';
    console.info('[HDR Vision] RIFE 恢复插帧：源帧率 ' + (fps || '未知')
      + 'fps' + rateNoteR + (limit > 0 ? ' 低于上限 ' + limit + 'fps' : '（上限设置无效）'));
  }

  // ★ 2.2.15（P0）：是否跟随实测呈现帧率作为 RIFE 上限/输出口径
  _rifeFollowRefresh() {
    return this.settings?.rifeFollowRefresh === true;
  }

  // 跟随刷新率但还没测到呈现帧率（rAF 采样不足 5 个间隔）：暂不能判定上限
  _rifeFollowPending() {
    return this._rifeFollowRefresh() && !((this._presentFps || 0) >= 24);
  }

  // 跟随刷新率且仍在等首次呈现采样（超过 1.2s 仍无 rAF 采样则放弃等待，
  //   退回手动上限兜底，避免后台标签页等无 rAF 场景永久不插帧）
  _rifeFollowWaiting() {
    if (!this._rifeFollowPending()) {
      this._rifeFollowWaitAt = 0;
      return false;
    }
    const now = performance.now();
    if (!this._rifeFollowWaitAt) this._rifeFollowWaitAt = now;
    return (now - this._rifeFollowWaitAt) < 1200;
  }

  // ★ 2.2.15（P0）：有效帧率上限。跟随刷新率取实测呈现帧率（采样未就绪时
  //   退回手动值兜底）；手动模式用 rifeMaxFps（缺失/非法 = 不限制）。
  _rifeEffectiveMaxFps() {
    const raw = Number(this.settings?.rifeMaxFps);
    const manual = Number.isFinite(raw) && raw > 0 ? raw : 0;
    if (this._rifeFollowRefresh()) {
      const present = this._presentFps || 0;
      if (present >= 24) return Math.min(240, present);
    }
    return manual;
  }

  // ★ 2.2.4：RIFE 帧率上限闸门 —— 源帧率达到「RIFE 最高帧率」（默认 60fps）
  //   时自动关闭插帧；恢复要求明显低于上限（迟滞 5fps）且持续 2s。
  //   进入用 _estimateSrcFps() 早判（起播几帧即可判 60fps）；恢复只用 1s 窗口
  //   实测的 _srcFps —— 窗口内 min dt 可能先因隔帧偏低、随后又收敛到 60，
  //   拿它判恢复会让 60fps 源在十几毫秒内「恢复→再关闭」抖动。
  //   ★ 2.2.15（P0）：上限改走 _rifeEffectiveMaxFps()（跟随刷新率/手动）；
  //   跟随采样未就绪时不判定；上限因呈现刷新率抬高时立即恢复。
  //   返回 true = 本帧禁止插帧（capped）。
  _rifeFpsCapGate() {
    if (this._rifeFollowWaiting()) return false;
    const limit = this._rifeEffectiveMaxFps();
    if (this._rifeFpsCapped) {
      if (limit <= 0) { // 上限设置缺失/非法 → 不限制，立即恢复
        this._resumeRifeFromFpsCap(0, 0);
        return false;
      }
      // ★ 2026-12-23（P0-A）：恢复判定同样用壁钟源帧率（媒体帧率 × 倍率）
      const stable = (this._srcFps || 0) * ((typeof this._rifePlaybackRate === 'function') ? this._rifePlaybackRate() : 1);
      // ★ 2.2.33：振荡锁死 —— 反复「恢复→又关闭」= 弱 GPU 撑不住当前负载，
      //   保持稳定的源帧节奏，好过 ~3s 周期的开/关跳变（运动物体抖动）。
      //   锁死期间不恢复（上限抬高等一切恢复路径都挡）；设置变更/状态作废
      //   （_resetRifeState）解除。上限设置缺失（limit<=0）等设置级异常仍立即恢复。
      if (this._rifeCapSticky) return true;
      // ★ 2.2.15：跟随刷新率时上限随呈现变化（移到 120Hz 屏/切显示模式）。
      //   上限抬高且实测源帧率已明显低于新上限 → 立即恢复，不等 2s 迟滞。
      //   注意：振荡场景里「抬高」是呈现从被压住的 30fps 恢复到 60fps 造成的
      //   假抬高 —— 若无锁死检查它会绕过迟滞直接恢复，重新点燃振荡。
      if (this._rifeCapLimit > 0 && limit > this._rifeCapLimit
        && stable > 0 && stable <= limit - 5) {
        this._resumeRifeFromFpsCap(stable, limit);
        return false;
      }
      // ★ 2.2.36（P0-C）：恢复条件用真信号 —— 实测绘制节拍（_drawFpsNow，非 rAF 刷新率）
      //   回到上限附近且 3s miss 窗口干净；否则 RIFE 负载仍压着呈现，恢复只会再关闭。
      const drawFps = this._drawFpsNow || 0;
      const missWin = (this._rifeMissWinTimes || []).length;
      if (stable > 0 && stable <= limit - 5 && drawFps >= limit - 5 && missWin === 0) {
        const now = performance.now();
        if (!this._rifeCapStableSince) this._rifeCapStableSince = now;
        // 持续满 _rifeCapStableMs 才恢复（反复振荡时该窗口被入口分支逐级拉长）
        if (now - this._rifeCapStableSince >= (this._rifeCapStableMs || 2000)) {
          this._resumeRifeFromFpsCap(stable, limit);
          return false;
        }
      } else {
        this._rifeCapStableSince = 0;
      }
      return true;
    }
    // ★ 2026-12-23（P0-A）：进入判定用壁钟源帧率（倍率播放时源帧到达节奏 = 媒体帧率 × 倍率；
    //   2×@60Hz → 60fps 自动关闭；60fps 源 @0.5× → 30fps 不关闭，正常插帧）
    const mediaSrc = this._estimateSrcFps() || 0;
    const rate = (typeof this._rifePlaybackRate === 'function') ? this._rifePlaybackRate() : 1;
    const est = mediaSrc > 0 ? mediaSrc * rate : 0;
    if (limit > 0 && est > 0 && est >= limit) {
      // ★ 2.2.33：振荡计数 —— 上次恢复后 4s 内再次命中上限 = 当前负载撑不住。
      //   第 2 次起进入锁死（恢复需等设置/状态作废解除）；超过 4s 属正常起伏，
      //   计数与迟滞窗口复位。
      const nowCap = performance.now();
      if (this._rifeResumeAt && nowCap - this._rifeResumeAt < 4000) {
        this._rifeCapCycles = (this._rifeCapCycles || 0) + 1;
        if (this._rifeCapCycles >= 2 && !this._rifeCapSticky) {
          this._rifeCapSticky = true;
          this._rifeCapStickyLogged = true;
          console.info('[HDR Vision] RIFE 开/关反复振荡（弱 GPU 撑不住当前负载），'
            + '锁定关闭保持稳定源帧节奏；调整画质档/帧率上限后自动解除');
          // ★ 2.2.33：振荡 = 当前分辨率撑不住，直接降一档给 RIFE 腾余量。
          //   sticky 保持关闭，降档在设置变更恢复插帧时生效（低分辨率 = 有余量 = 不再振荡）。
          this._stepRifeTier(est, 1000 / est, 0, '振荡锁死：降档腾余量');
        }
        this._rifeCapStableMs = Math.min(8000, (this._rifeCapStableMs || 2000) * 2);
      } else {
        this._rifeCapCycles = 0;
        this._rifeCapStableMs = 2000;
      }
      this._rifeCapFps = est;
      this._rifeFpsCapped = true;
      this._closeRifeForFpsCap();
      this._rifeCapLimit = limit;
      if (!this._rifeFpsCappedLogged) {
        this._rifeFpsCappedLogged = true;
        console.info('[HDR Vision] RIFE 已自动关闭：源帧率 ' + est + 'fps'
          + (rate !== 1 ? '（' + mediaSrc + 'fps × ' + rate + '×）' : ' ')
          + '≥ 上限 ' + limit + 'fps（不插帧）');
      }
      return true;
    }
    return false;
  }

  // ★ 2.2.7：RIFE 呈现是否处于可工作状态（HDR 源/降级/帧率上限关闭/风暴/跨域时
  //   都不能走 RIFE 纹理路径，渲染侧要退回实时取帧路径，否则会冻结在旧 prev 纹理上）
  _rifePresentActive() {
    return !this.destroyed && this.isRendering
      && this.settings?.frameInterpolation >= 2 && !this._rifeDegraded
      && !this._rifeFpsCapped && !this._rifePresentPaused && !this._rifeWarming
      && !this._rifeSlotStarved   // ★ 2.2.36（P0-C）：原画档槽位持续缺席 → 停插帧保源帧节奏
      && this.hdrMode <= 0 && !this._rifeCorsBlocked
      && !_gpuErrorStorm(this.device);
  }

  // ★ 2.2.8：本帧应绑定的 RIFE 纹理。
  //   呈现槽位通过 _rifeDrawTex 指定当前要画的源帧或某一相位的 mid；
  //   其它事件重绘（设置改动）沿用旧口径。
  // ★ 2.2.32 修复：暂停时【冻结在最后 mid】而不是退回实时取帧 ——
  //   暂停后 <video> 的 external texture 已失效（copy 路径也可能读到空帧），
  //   退回实时路径实测画出全黑（探针 n=0）；恢复瞬间再突然出现新画面 = 拖影。
  //   最后 mid 正是暂停瞬间的画面，暂停期间持续绑定它即可定格、无黑帧无残影。
  _rifeFrameTexForDraw() {
    if (!this._rifePresentActive()) return null;
    if (this._rifeDrawKind === 'mid') {
      return this._rifeDrawTex || this._rifeMidTex || null;
    }
    if (this._rifeDrawKind === 'source') {
      if (this._rifeDrawTex) return this._rifeDrawTex;
      return (this._rifeHasPrev && this._rifePrevTex) ? this._rifePrevTex : null;
    }
    if (this.video && this.video.paused) {
      // 暂停定格：优先最后 mid（= 暂停瞬间插值画面），没有则退回 prev 源帧。
      // 绝不返回 null 走实时路径 —— 暂停帧的 external texture 失效会画黑。
      // ★ 2026-12-26：seek 冻结中（拖动中途暂停）用钉住的已上屏帧，避免切回 mid 跳帧
      if (this._rifeSeeking && this._rifeSeekingTex) return this._rifeSeekingTex;
      return this._rifeMidTex || ((this._rifeHasPrev && this._rifePrevTex) ? this._rifePrevTex : null);
    }
    return this._rifeMidTex || this._rifeDrawTex || null;
  }

  // ★ 2.2.8：源帧 tick 调度。rVFC 在源帧上屏时回调（30fps 源 = 30 次/秒）：
  //   推进源帧序号、刷新有效输出目标（倍率 × 源帧率，受最高帧率上限钳制）、
  //   确保呈现循环在跑；相位规划与 mid 生成由随后的 _maybeGenerateRifeMid 完成。
  _rifeOnSourceTick(now) {
    // ★ P0-A：暂停/结束/未就绪时不推进源帧状态、不起呈现循环（恢复由 _onPlay 首拍重新进入）
    if (this._rifeMediaIdle()) return;
    // ★ 2026-12-23（P0-B）：页面隐藏期间不推进源帧状态/不发起生成
    if (this._rifeDisplayHidden()) return;
    // ★ 2026-12-25：seek 中冻结源帧处理；超时兜底解除（防站点 seek 中断永久冻结）
    if (this._rifeSeekBlocked(now)) return;
    // ★ 2026-12-22：本拍源帧身份（rVFC metadata.mediaTime）—— 切镜检测据此识别
    //   「源帧被跳过」（相邻缩略图不是相邻帧）而放弃硬切判定，防误判切镜。
    this._rifeSrcMt = (typeof this._lastMediaTime === 'number') ? this._lastMediaTime : -1;
    // ★ 2026-12-24：rVFC 不可用（rAF 回退路径）时用 video.currentTime 作媒体时间兜底
    if (!(this._rifeSrcMt >= 0)) {
      try {
        if (this.video && typeof this.video.currentTime === 'number' && this.video.currentTime >= 0) {
          this._rifeSrcMt = this.video.currentTime;
        }
      } catch { /* ignore */ }
    }
    if (!this._rifePresentActive()) {
      // ★ 2.2.15（P0）：跟随刷新率时即使 RIFE 因上限关闭也保持 rAF 采样 ——
      //   呈现刷新率变化（如窗口移到 120Hz 屏）时由 _rifeFpsCapGate 立即恢复
      if (this._rifeFpsCapped && this._rifeFollowRefresh()
        && Number(this.settings?.frameInterpolation) === 2) {
        this._ensureRifePresenter();
      } else if (this._rifeWarming && Number(this.settings?.frameInterpolation) >= 2) {
        // ★ 2026-12-25（起播抖动）：预热期保持呈现循环采样 —— _presentFps 在 warm→active
        //   首拍之前就已测准，避免 24/25fps 源先按未测准的呈现帧率规划 48/50fps、~80ms 后
        //   才发现 60Hz 需对齐到 60fps 而清空队列重排（起播第二段“顿一下”的根因之一）
        this._ensureRifePresenter();
      }
      return;
    }
    const t = (typeof now === 'number' && now > 0) ? now : performance.now();
    // ★ 2026-12-23（P0-B）：rAF 停摆（隐藏未触发事件/部分遮挡）由源帧 tick 触发恢复清理
    if (this._rifePresentStalled(t)) this._rifeHandleStall(t);
    const prevAt = this._rifeSrcTickAt;
    // ★ 2026-12-23（P0-A）：断链阈值随倍率缩放（低速 0.25× 源帧间隔 133ms 不误判断链）
    const rate = this._rifePlaybackRate();
    const breakMs = Math.max(250, 250 / rate);
    // ★ 2.2.32：_onPlay/_onSeeked 显式打标 OR 时基兜底 ——
    //   短暂停/时基跳变时 now 差可能很小，仅靠时间阈值会漏判跨暂停旧帧 →
    //   拿暂停前 prev 插出新帧 = 双重曝光拖影。标志由事件置位，首拍必清一次。
    if (this._rifeResumePending || (prevAt > 0 && t > prevAt && t - prevAt > breakMs)) {
      // 暂停/seek/切集/倍率切换/隐藏恢复/停摆：旧 prev/mid 与新帧不连续，整对作废重新起播
      //   （否则会把跨不连续的旧帧当 prev，插出一帧闪回/重影）
      this._rifeResumePending = false;
      this._resetRifePairContinuity();
      // ★ 2026-12-25：手接宽限从首个新源帧起算满 300ms（seek/恢复事件到首帧之间可能隔着
      //   解码/缓冲等待；旧实现的事件时刻起点会在重建刚开始时就已耗尽）
      const graceUntil = t + _RIFE_RESUME_GRACE_MS;
      if ((this._rifeResumeGraceUntil || 0) < graceUntil) this._rifeResumeGraceUntil = graceUntil;
    }
    this._rifeSrcTickAt = t;
    this._rifeSrcTickSeq = (this._rifeSrcTickSeq || 0) + 1;
    this._rifeMidPending = false;
    this._rifeMidShown = false;
    this._rifeUpdateTarget();
    if (this._rifePresentActive() && !this._rifeNextSlotAt) this._rifeNextSlotAt = t;
    this._ensureRifePresenter();   // 暂挂期间也保持 rAF 采样（呈现节奏恢复检测）
  }

  _ensureRifePresenter() {
    if (this._rifeRafId || this._rifeLoopRunning || typeof requestAnimationFrame !== 'function') return;
    const loop = (ts) => {
      this._rifeRafId = 0;
      if (this.destroyed || !this.isRendering) return;
      // ★ 2.2.17（P3-B）：回调执行期间 _rifeRafId 为 0，内部若再调
      //   _ensureRifePresenter（如 _maybeGenerateRifeMid 跟随等待分支）会重复起链
      //   → 每帧多拍抽槽；用 _rifeLoopRunning 阻止重入，链只由本回调续订。
      this._rifeLoopRunning = true;
      try {
        const now = (typeof ts === 'number') ? ts : performance.now();
        // ★ 2026-12-23（P0-B）：记录呈现拍时刻并把上一拍传给 _notePresentTick 做停摆检测
        const prevLoopAt = this._rifeLoopTickAt || 0;
        this._rifeLoopTickAt = now;
        this._notePresentTick(now, prevLoopAt);   // ★ 2.2.9：每拍采样呈现节奏（rAF 间隔）
        this._rifePresentTick(now);
        // ★ 2.2.17（P3-B）：本拍呈现提交已入队，再提交延后的生成（避免生成阻塞 blit）
        this._flushRifeGenPending();
        // 暂挂期间循环继续跑：只采样、不画，用来探测呈现节奏恢复；
        // ★ 2.2.15：跟随刷新率且因上限关闭时也继续采样（刷新率变化检测/自动恢复）
        const followSampling = this._rifeFpsCapped && this._rifeFollowRefresh()
          && Number(this.settings?.frameInterpolation) === 2;
        // ★ 2026-12-21（P0-B）：暂停/结束不再续订 rAF —— 定格交给独立 200ms 定时器看护
        //   （_startRifePausedKeepalive），停掉 60Hz 空转与采样；恢复由 _onPlay → 下一源帧
        //   tick → _ensureRifePresenter 重新起链。
        // ★ 2026-12-23（P0-B）：页面隐藏期间不续订（恢复由 visibilitychange 重建）
        // ★ 2026-12-25（起播抖动）：预热期也保持采样（只测呈现刷新率，不抽槽/不生成）→
        //   warm→active 首拍 _presentFps 已就绪
        const warmSampling = this._rifeWarming && Number(this.settings?.frameInterpolation) >= 2;
        if (!this._rifeMediaIdle() && !this._rifeDisplayHidden()
          && (this._rifePresentActive() || this._rifePresentPaused || followSampling || warmSampling)) {
          this._rifeRafId = requestAnimationFrame(loop);
        } else {
          // 呈现需求结束（预热/降级/关闭等）→ 清停摆基准，避免日后重启首拍误判停摆
          this._rifeLoopTickAt = 0;
        }
      } finally {
        this._rifeLoopRunning = false;
      }
    };
    this._rifeRafId = requestAnimationFrame(loop);
  }

  _stopRifePresenter() {
    if (this._rifeRafId && typeof cancelAnimationFrame === 'function') {
      try { cancelAnimationFrame(this._rifeRafId); } catch {}
    }
    this._rifeRafId = 0;
    // ★ 2026-12-23（P0-B）：显式停链后停摆基准归零 —— 预热/暂停/关闭等被动停链
    //   不是 rAF 停摆，重新起链首拍不得误判（伪停摆会清状态 + 刷日志）
    this._rifeLoopTickAt = 0;
  }

  // ★ 2026-12-21（P0-B）：暂停定格纹理 —— 最后 mid 优先，无 mid 退回 prev 源帧。
  _rifePausedFreezeTex() {
    if (this._rifeMidTex) return this._rifeMidTex;
    return (this._rifeHasPrev && this._rifePrevTex) ? this._rifePrevTex : null;
  }

  // ★ 2026-12-21（P0-B）：暂停定格看护 —— 独立 200ms 定时器（~5fps）替代 60Hz rAF 续订。
  //   只在暂停/结束、页面可见、RIFE 可用且有冻结纹理时重绘；不推进槽位/不采样/不计节拍与帧数。
  _rifePausedKeepaliveTick() {
    if (this.destroyed || !this.isRendering) return;
    const v = this.video;
    if (!v || (!v.paused && !v.ended)) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    if (!this._rifePresentActive()) return;
    const tex = (this._rifeSeeking && this._rifeSeekingTex)
      ? this._rifeSeekingTex : this._rifePausedFreezeTex();
    if (!tex) return;
    this._rifePausedDraws = (this._rifePausedDraws || 0) + 1;
    this._rifePausedDrawAt = performance.now();
    try {
      this._rifeDrawSlot({ kind: 'mid', tex, trace: false, stat: false, paused: true });
    } catch { /* 单帧失败不影响下一拍；交换链回收由后续拍继续兜底 */ }
  }

  _startRifePausedKeepalive() {
    if (this._rifePausedTimer || typeof setInterval !== 'function') return;
    if (this.destroyed || !this.isRendering) return;
    const v = this.video;
    if (!v || (!v.paused && !v.ended)) return;
    this._rifePausedTimer = setInterval(() => this._rifePausedKeepaliveTick(), 200);
  }

  _stopRifePausedKeepalive() {
    if (this._rifePausedTimer) {
      try { clearInterval(this._rifePausedTimer); } catch { /* ignore */ }
      this._rifePausedTimer = 0;
    }
    this._rifePausedDrawAt = 0;
  }

  // ★ 2.2.17（P3-A/P3-B）真机 A/B 逃逸阀：显式 '0' 回退 2.2.16 旧行为
  _rifeTickSnapEnabled() {
    try { return (document?.documentElement?.dataset?.rifeTickSnap || '') !== '0'; } catch { return true; }
  }
  _rifeGenDeferEnabled() {
    try { return (document?.documentElement?.dataset?.rifeGenDefer || '') !== '0'; } catch { return true; }
  }

  // ★ 2.2.17（P3-B）：消费 rVFC 记下的延后生成请求。生成在途时与旧行为一致
  //   丢弃本次（不排队陈旧画面）；非 RIFE 状态直接清请求。
  _flushRifeGenPending() {
    if (!this._rifeGenPending) return;
    // ★ 2026-12-23（P0-B）：空闲/隐藏/停摆/非呈现态不触发生成
    if (this._rifeMediaIdle() || this._rifeDisplayHidden()
      || this._rifePresentStalled(performance.now())
      || !this._rifePresentActive()) {
      this._rifeGenPending = false;
      return;
    }
    // ★ 2026-12-24：生成在途时保留请求、下一 rAF 重试（旧实现直接清请求丢本拍源帧；
    //   时基模式下跳拍会变大 Δm 并造成队列抽空 miss，重试可在 GPU 释放后立即补对）
    if (this._rifeBusy) return;
    this._rifeGenPending = false;
    this._maybeGenerateRifeMid();
  }

  // ★ 2.2.8：呈现调度与绑定组一起作废（开关切换 / 降级 / 换源 / 关闭）
  _resetRifePresentationState() {
    this._rifeWarming = false;
    this._rifeWarmingAt = 0;
    this._rifeLastShownTex = null;   // ★ 2.2.36（P0-B）：呈现状态作废 → 不留 hold 基准
    this._rifePairSeen = false;      // ★ 2.2.36（P0-C）：重新进入稳态前不计 miss
    this._rifeSteadySince = 0;
    this._rifeDrawKind = '';
    this._rifeTexActive = false;
    this._rifeMidPending = false;
    this._rifeMidShown = false;
    this._rifeSrcTickAt = 0;
    this._rifeSrcTickSeq = (this._rifeSrcTickSeq || 0) + 1;
    this._rifeSrcBindGroup = null;
    this._rifeSrcBindGroupTex = null;
    this._rifeSrcBindGroupW = 0;
    this._rifeSrcBindGroupH = 0;
    this._rifeMidTexs = [];
    this._rifeSlots = [];
    this._rifeSlotIdx = 0;
    this._rifePairReady = false;
    this._rifePairTexB = null;
    this._rifeDrawTex = null;
    this._rifeOutCarry = 0;
    // ★ 2026-12-24：关闭/暂挂 = 新基线，时基锚点/prevMt/lead/迟到判定一并作废
    if (typeof this._resetRifeTimePlan === 'function') this._resetRifeTimePlan();
    this._rifeTimePlanActive = false;
    this._rifeNextSlotAt = 0;
    this._rifeSnapLastAt = 0;
    this._rifeGenPending = false;
    this._rifeOutFps = 0;
    this._rifeOutPeriod = 0;
    this._rifeEffMul = 1;
    this._rifePresentClamped = false;
    this._rifePresentAligned = false;
    this._rifePresentPaused = false;
    this._rifePausedDrawAt = 0;     // ★ 2.2.39（P1-E）：暂停定格节流时刻随呈现状态作废
    this._rifeBgCache = [];
    this._rifeDrawMidCount = 0;   // ★ 2.2.35：绘制计数随呈现状态复位
    this._rifeDrawSrcCount = 0;
    this._rifeLoopTickAt = 0;     // ★ 2026-12-23（P0-B）：呈现循环已停，停摆基准复位
    this._stopRifePresenter();
  }

  // ★ 2.2.8：按输出周期抽槽呈现。rAF 只作驱动脉冲：未到输出槽位直接跳过本次提交
  //   （30fps × 2 = 60fps 时每拍一个槽；上限/高倍率不同步时自然抽稀）。
  //   每个槽位消费当前 pair 的一个描述符（mid 相位或源帧 B），没有就绪描述符时
  //   画延迟源帧兜底，避免冻结/错序。
  _rifePresentTick(ts) {
    if (!this._rifePresentActive() || !this.video) return;
    const now = (typeof ts === 'number') ? ts : performance.now();
    // ★ 2026-12-23（P0-B）：隐藏/停摆冻结呈现抽槽（不消耗槽位、不计 miss、不提交绘制）
    if (this._rifeDisplayHidden() || this._rifePresentStalled(now)) return;
    // ★ 2026-12-25（seek 抖动）：seek 进行中（seeking 已触发、seeked 未到）—— 冻结在 seek 前
    //   最后一帧（200ms 低频重绘防交换链回收），不消费槽位、不推进槽位节拍、不计 miss/节拍。
    //   旧实现在整个拖动过程中继续按 60Hz 抽旧位置槽位，seeked 后到新帧到达前还继续播旧槽。
    if (this._rifeSeeking) {
      if (!this._rifeSeekingDrawAt || now - this._rifeSeekingDrawAt >= 200) {
        // ★ 2026-12-26：优先用起拖时钉住的帧（_rifeSeekingTex = 已上屏帧），
        //   无钉帧才退回 lastShown/mid/prev（旧顺序先取 mid 会把未上屏的生成帧画出来）
        const tex = this._rifeSeekingTex || this._rifeLastShownTex || this._rifeMidTex
          || ((this._rifeHasPrev && this._rifePrevTex) ? this._rifePrevTex : null);
        if (tex) {
          this._rifeSeekingDrawAt = now;
          this._rifeDrawSlot({ kind: 'mid', tex, trace: false, stat: false, paused: true });
        }
      }
      return;
    }
    // ★ 2.2.32：暂停期间 WebGPU canvas 交换链内容会被浏览器回收（无提交即黑），
    //   必须持续重绘定格帧。这里只画最后 mid（_rifeFrameTexForDraw 的 paused 分支
    //   已保证），不推进槽位、不消耗 mid、不生成新帧 —— 画面停在暂停瞬间。
    if (this.video.paused || this.video.ended) {
      // 定格帧低频重绘（~5fps 足够阻止交换链回收），避免暂停时 60fps 空转；
      // ★ P0-B：暂停拍标 paused:true（不计节拍/帧数，不更新 hold 基准）
      if (!this._rifePausedDrawAt || now - this._rifePausedDrawAt >= 200) {
        const tex = this._rifePausedFreezeTex ? this._rifePausedFreezeTex() : (this._rifeMidTex || null);
        if (!tex) return;
        this._rifePausedDrawAt = now;
        this._rifeDrawSlot({ kind: 'mid', tex, trace: false, stat: false, paused: true });
      }
      return;
    }
    const period = this._rifeOutPeriod;
    if (!(period > 0)) {
      // 目标未就绪（源帧率估计为空）：每拍画延迟源帧兜底（不计入节奏窗口）
      this._rifeDrawSlot({ kind: 'source', tex: null, stat: false });
      return;
    }
    // ★ 2026-12-24：时基模式启动 lead —— 连续性重建后的首个对先播 2 个槽周期的实时
    //   源帧（占位不入队、不消耗队列），给首批（可能 3–4 张）mid 生成提前量；
    //   稳态产出=消费，lead 不衰减。trace 标 lead:1（stat:false 不计 drawFps）。
    if (this._rifeLeadUntil > 0) {
      if (now < this._rifeLeadUntil) {
        this._rifeDrawSlot({ kind: 'source', tex: null, lead: true, stat: false });
        return;
      }
      this._rifeLeadUntil = 0;
      this._rifeSnapLastAt = 0;
      this._rifeNextSlotAt = now;
    }
    // ★ 2.2.17（P3-A）：呈现节拍吸附。rAF 时间戳常见 ±1–3ms 抖动，旧判定只留
    //   0.5ms 提前量 —— 提前到达的拍会整拍跳过，形成 33ms 长间隔 + 紧接 16.7ms
    //   的微顿。输出周期≈实测呈现周期时按「一拍一槽」整数节拍推进（不看绝对毫秒
    //   格点）；不同频时提前容差放宽到 0.45 周期（仍保证两次绘制至少隔一个 rAF
    //   步长，不会双画）。dataset.rifeTickSnap='0' 可回退旧判定。
    const snapOn = (typeof this._rifeTickSnapEnabled === 'function') ? this._rifeTickSnapEnabled() : true;
    const pf = this._presentFps || 0;
    const presentPeriod = pf >= 24 ? 1000 / pf : 0;
    // ★ 2026-12-23（P0-A）：同频整数拍吸附只在输出周期与呈现周期实质相等时启用
    //   （原 8% 容差会把 55–59fps 的输出也按每 rAF 一拍消费 = 强跑 60fps → 槽位欠产 miss）
    const snap = snapOn && presentPeriod > 0
      && Math.abs(period - presentPeriod) <= Math.max(0.05, presentPeriod * 0.01);
    if (snap) {
      const last = this._rifeSnapLastAt || 0;
      if (!last) {
        this._rifeSnapLastAt = now;
      } else if (now - last > period * 1.5) {
        // 呈现掉拍（后台节流/长卡顿）：只记迟到，不补画积压
        this._rifeLateSlots = (this._rifeLateSlots || 0) + 1;
      }
      this._rifeSnapLastAt = now;
      this._rifeNextSlotAt = now + period;
    } else {
      this._rifeSnapLastAt = 0;
      if (!this._rifeNextSlotAt) this._rifeNextSlotAt = now;
      // ★ 2026-12-23（P0-A）：异频提前容差收紧 0.45→0.12 周期 —— 旧容差会让
      //   52–58fps 的输出被提前到每个 rAF 拍消费（约 60fps 抽槽）→ 槽位欠产 miss；
      //   收紧后按 nextSlotAt 格点真实抽槽（如 55fps 输出 1,1,…,休一拍）。
      const tol = snapOn ? Math.max(0.5, period * 0.12) : 0.5;
      if (now + tol < this._rifeNextSlotAt) return;
      if (now - this._rifeNextSlotAt > period * 1.5) {
        // 落后超过一个槽位（后台节流/卡顿恢复）：对齐当前槽，不补画积压
        this._rifeNextSlotAt = now;
        this._rifeLateSlots = (this._rifeLateSlots || 0) + 1;
      }
      this._rifeNextSlotAt += period;
    }
    const desc = (this._rifeSlotIdx < this._rifeSlots.length)
      ? this._rifeSlots[this._rifeSlotIdx++] : null;
    if (desc && desc.tex) {
      this._rifeDrawWasMiss = false;
      this._rifeLatePairId = 0;   // ★ 2026-12-24：上一槽正常 → 迟到连续计数复位
      this._rifeLateCount = 0;
      this._rifeDrawSlot(desc);
      return;
    }
    // ★ 2026-12-23（P0-B）：恢复宽限（隐藏/停摆恢复后 300ms）—— 空槽只画实时源帧兜底，
    //   不计 miss 事件/累计（trace 标 resume:1 供诊断），避免恢复瞬态污染健康窗口
    if (now < (this._rifeResumeGraceUntil || 0)) {
      this._rifeDrawWasMiss = false;
      this._rifeDrawSlot({ kind: 'source', tex: null, resume: true });
      return;
    }
    // ★ 2026-12-24（时基模式）：孤立生成迟到 vs 容量缺口 ——
    //   占位未回填，但该对生成仍在途（_rifeGenPairId 匹配且 busy）、同对首次迟到、
    //   且上一拍不是容量缺席 → 记 missLate（诊断，不计 miss burst），避免 1 拍 GPU
    //   迟到触发 tier 降档；同对连续 ≥2 拍迟到 / 队列空 / 非时基模式仍按容量 miss 计
    //   （持续慢 GPU 会被连续迟到 + 预算/duty 正常捕获）。
    let lateHit = false;
    if (desc && desc.kind === 'mid' && !desc.cut && !desc.tex
      && this._rifeTimePlanActive && !this._rifeDrawWasMiss
      && desc.pairId && desc.pairId === this._rifeGenPairId && this._rifeBusy) {
      if (this._rifeLatePairId === desc.pairId) {
        this._rifeLateCount = (this._rifeLateCount || 0) + 1;
      } else {
        this._rifeLatePairId = desc.pairId;
        this._rifeLateCount = 1;
      }
      if (this._rifeLateCount === 1) lateHit = true;
    }
    if (lateHit) {
      this._rifeMissLate = (this._rifeMissLate || 0) + 1;
      this._rifeLateSlots = (this._rifeLateSlots || 0) + 1;
      this._rifeDrawSlot({
        kind: 'source', tex: this._rifeLastShownTex || null,
        miss: 0, late: 1, slotKind: 'mid',
      });
      return;
    }
    // ★ 2.2.36（P0-A/P0-B）：miss 观测 + hold 兜底 ——
    //   · desc==null（队列空）或 mid 占位未回填（desc.kind==='mid' 且无 tex）→ mid 缺席；
    //     非 mid 描述符却无 tex（异常态）→ 单独计 _rifeMissSrc。
    //   · 缺席时 hold 上一已显示帧（_rifeLastShownTex）→ 干净 A,A,B 二拍；不再画
    //     _rifePrevTex（swap 后它就是最新源帧 B：提前显示未来帧 + 下一槽再画 B = 跳进+冻结）。
    //   ★ 2.2.37：切镜占位（desc.cut 且未回填）是「有意不跨切镜插值」的预期 hold，
    //     只计 _rifeMissCut（诊断），不算容量缺席 —— 不触发降档/starved。
    const expectKind = (desc && desc.kind === 'source') ? 'source' : 'mid';
    const cutHold = !!(desc && desc.kind === 'mid' && desc.cut && !desc.tex);
    if (cutHold) {
      this._rifeMissCut = (this._rifeMissCut || 0) + 1;
    } else if (expectKind === 'mid') {
      this._rifeMissMid = (this._rifeMissMid || 0) + 1;
    } else {
      this._rifeMissSrc = (this._rifeMissSrc || 0) + 1;
    }
    if (desc && !cutHold) this._rifeLateSlots = (this._rifeLateSlots || 0) + 1;
    if (cutHold) {
      this._rifeDrawWasMiss = false;   // 切镜 hold 是预期节拍，不延续容量缺席段
    } else {
      // ★ 2.2.37：连续缺席（同一段空队列/未回填）合并为 1 个事件段
      if (!this._rifeDrawWasMiss) {
        this._rifeMissBurstCount = (this._rifeMissBurstCount || 0) + 1;
      }
      this._rifeDrawWasMiss = true;
    }
    this._rifeDrawSlot({
      kind: 'source', tex: this._rifeLastShownTex || null,
      miss: cutHold ? 0 : 1, cut: cutHold ? 1 : 0, slotKind: expectKind,
    });
  }

  _rifeDrawSlot(desc) {
    const kind = (desc && desc.kind === 'mid') ? 'mid' : 'source';
    const pausedDraw = !!(desc && desc.paused);
    // ★ 2.2.35：绘制计数（诊断：mid 到底有没有上屏）—— 暂停定格看护不计入
    if (!pausedDraw) {
      if (kind === 'mid' && desc && desc.tex) this._rifeDrawMidCount = (this._rifeDrawMidCount || 0) + 1;
      else if (kind === 'source') this._rifeDrawSrcCount = (this._rifeDrawSrcCount || 0) + 1;
    }
    let tex = (desc && desc.tex) || null;
    if (kind === 'mid' && !tex) tex = this._rifeMidTex || null;
    if (kind === 'source' && !tex) tex = (this._rifeHasPrev && this._rifePrevTex) ? this._rifePrevTex : null;
    // ★ 2.2.36（P0-A）：观测重建 —— 每次绘制写 trace + 节奏窗口（唯一 ground truth）
    if (!pausedDraw && (!desc || desc.trace !== false)) this._recordRifeDraw(desc, kind);
    this._rifeDrawKind = kind;
    this._rifeDrawTex = tex;
    try {
      if (pausedDraw) {
        // ★ P0-B：暂停定格重绘不计帧数/耗时/节拍（record=false），不污染 drawFps 判据
        this._drawOnce(false);
      } else {
        this._drawOnce(true);
        this._rifeLastShownTex = tex || null;
      }
    } finally {
      this._rifeDrawKind = '';
      this._rifeDrawTex = null;
    }
  }

  // ★ 2.2.36（P0-A）：绘制 trace 与节奏统计（供状态诊断/探针，不参与任何决策）。
  //   trace 字段：t(ms) / k(0=source 槽、1=mid 槽，按本该出现的槽位类型记) /
  //   f(1=绘制了槽位自带真纹理、0=兜底 hold) / miss(1=槽位缺席)。
  _recordRifeDraw(desc, kind) {
    const now = (typeof performance !== 'undefined' && performance.now) ? performance.now() : 0;
    const slotKind = (desc && desc.slotKind) || kind;
    const k = slotKind === 'mid' ? 1 : 0;
    const f = (desc && desc.tex && !desc.miss && !desc.cut && !desc.late) ? 1 : 0;
    const miss = (desc && desc.miss) ? 1 : 0;
    const tr = this._rifeDrawTrace || (this._rifeDrawTrace = []);
    const entry = { t: Math.round(now), k, f, miss };
    if (desc && desc.cut) entry.cut = 1;   // ★ 2.2.37：切镜有意 hold（非容量缺席）
    if (desc && desc.resume) entry.resume = 1;   // ★ 2026-12-23：恢复宽限实时源帧兜底（不计缺席）
    if (desc && desc.late) entry.late = 1;       // ★ 2026-12-24：孤立生成迟到 hold（不计 burst）
    if (desc && desc.lead) entry.lead = 1;       // ★ 2026-12-24：时基启动 lead 实时源帧
    if (tr.length < _RIFE_DRAW_TRACE_MAX) {
      tr.push(entry);
    } else {
      const i = this._rifeDrawTraceIdx || 0;
      tr[i] = entry;
      this._rifeDrawTraceIdx = (i + 1) % _RIFE_DRAW_TRACE_MAX;
    }
    if (desc && desc.stat === false) return;
    const times = this._rifeDrawTimes || (this._rifeDrawTimes = []);
    const mids = this._rifeDrawMids || (this._rifeDrawMids = []);
    times.push(Math.round(now * 10) / 10);
    mids.push((k === 1 && f === 1) ? 1 : 0);
    if (times.length > 60) { times.shift(); mids.shift(); }
  }

  // ★ 2.2.36（P0-A）：最近 60 次绘制的实测节奏（drawFps）与真 mid 占比（midShare, %）
  _rifeDrawStats() {
    const times = this._rifeDrawTimes || [];
    const mids = this._rifeDrawMids || [];
    let drawFps = null;
    if (times.length >= 2) {
      const span = times[times.length - 1] - times[0];
      if (span > 0) drawFps = Math.round(((times.length - 1) * 1000 / span) * 10) / 10;
    }
    let midShare = null;
    if (mids.length) {
      let c = 0;
      for (let i = 0; i < mids.length; i++) c += mids[i];
      midShare = Math.round((c / mids.length) * 1000) / 10;
    }
    return { drawFps, midShare };
  }

  // ★ 2.2.36（P0-A）：trace 快照（环形缓冲按时间顺序展开；仅 dataset.rifeTrace='1' 随状态返回）
  _rifeTraceSnapshot() {
    const tr = this._rifeDrawTrace || [];
    if (tr.length < _RIFE_DRAW_TRACE_MAX) return tr.slice();
    const i = this._rifeDrawTraceIdx || 0;
    return tr.slice(i).concat(tr.slice(0, i));
  }

  _rifeTraceEnabled() {
    try { return document?.documentElement?.dataset?.rifeTrace === '1'; } catch { return false; }
  }

  // ★ 2.2.16：按需分配第二组 mid 输出纹理（_RIFE_MAX_PHASES 张，与 A 组同规格）。
  _ensureRifeOutSetB() {
    if (this._rifeOutTexs2 && this._rifeOutTexs2.length) return this._rifeOutTexs2;
    const texW = this._rifeTexW;
    const texH = this._rifeTexH;
    if (!this.device || !texW || !texH) return [];
    const arr = [];
    try {
      for (let i = 0; i < _RIFE_MAX_PHASES; i++) {
        arr.push(this.device.createTexture({
          size: [texW, texH, 1],
          format: 'rgba16float',
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST |
            GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT |
            GPUTextureUsage.COPY_SRC,
        }));
      }
    } catch {
      for (const t of arr) { try { t.destroy(); } catch {} }
      return [];
    }
    this._rifeOutTexs2 = arr;
    return arr;
  }

  // ★ 2.2.16：选本对生成要写入的 mid 输出组 —— 避开仍被待播槽位引用的纹理。
  _pickRifeOutTexs(n) {
    const A = this._rifeOutTexs || [];
    let B = this._rifeOutTexs2 || [];
    const inUse = new Set();
    if (this._rifeSlotIdx < this._rifeSlots.length) {
      for (const d of this._rifeSlots.slice(this._rifeSlotIdx)) {
        if (d && d.kind === 'mid' && d.tex) inUse.add(d.tex);
      }
    }
    const free = (arr) => arr.length >= n && !arr.some((t) => inUse.has(t));
    if (free(A)) return A.slice(0, n);
    if (!B.length) B = this._ensureRifeOutSetB();
    if (free(B)) return B.slice(0, n);
    // 两组都被排队中的槽位引用（长时间卡顿/严重积压）：丢弃旧待播队列后复用 A
    this._rifeSlots = [];
    this._rifeSlotIdx = 0;
    return A.slice(0, n);
  }

  // ★ 2.2.16：全图静态挂起（dataset.rifeStaticSkip='full' 显式开启）期间复用上一对
  //   mid / 源帧纹理按当前相位规划补发槽位，维持 60fps 槽位节奏；否则不生成会让
  //   队列耗尽 → 每拍回退源帧（周期性顿挫）。
  _reuseRifeSlotsForStatic() {
    if (!this._rifeHasPrev || !this._rifePrevTex || !(this._rifeEffMul > 1.02)) return false;
    const mids = this._rifeMidTexs || [];
    if (!mids.length || !this._rifeMidTex) return false;
    const plan = this._planRifePair(this._rifeEffMul);
    if (!plan.entries.length) return false;
    this._rifeOutCarry = plan.carry;
    const srcTex = this._rifePrevTex;
    const descs = plan.entries.map((e) => (e.type === 'source'
      ? { kind: 'source', tex: srcTex }
      : { kind: 'mid', tex: mids[e.idx % mids.length], phase: e.phase }));
    const carrySlots = [];
    if (this._rifeSlotIdx < this._rifeSlots.length) {
      const rest = this._rifeSlots.slice(this._rifeSlotIdx).filter((d) => d && d.tex);
      const keep = Math.max(0, _RIFE_SLOT_QUEUE_MAX - descs.length);
      for (const d of rest.slice(Math.max(0, rest.length - keep))) carrySlots.push(d);
    }
    this._rifeSlots = carrySlots.concat(descs);
    this._rifeSlotIdx = 0;
    this._rifePairReady = true;
    this._rifePairTexB = srcTex;
    if (!this._rifePairSeen) this._rifeSteadySince = performance.now();
    this._rifePairSeen = true;   // ★ 2.2.36（P0-C）：静态补发槽位同样进入稳态
    this._rifeMidPending = true;
    this._rifeMidShown = false;
    return true;
  }

  // ★ P1-6：与取帧方式无关的中间帧生成。
  //   每轮：<video> → curr，与上一帧 prev 生成 mid；成功后 prev↔curr 乒乓。
  //   首帧只建立 prev（否则 prev 与 curr 是同一帧，插值等于不动）。
  _maybeGenerateRifeMid() {
    // ★ 2.2.11：仅 rife 模式（frameInterpolation=2）生成；帧混合(1)/关闭(0)
    //   必须直接返回。旧实现漏了模式判断 —— 帧混合模式下仍在后台跑完整的
    //   trunk+head RIFE 生成（违背「零模型开销」且白占 GPU）。
    if (Number(this.settings?.frameInterpolation) !== 2) return;
    // ★ P0-A：暂停/结束/未就绪不生成不预热（rVFC 回退 rAF 路径也由此兜底）
    if (this._rifeMediaIdle()) return;
    // ★ 2026-12-23（P0-B）：隐藏/停摆期间不生成/不预热/不判调优超时
    if (this._rifeDisplayHidden() || this._rifePresentStalled(performance.now())) return;
    // ★ 2026-12-25（seek 抖动）：seek 进行中不生成/不建 prev/不预热调优
    if (this._rifeSeeking) return;
    // ★ 2.2.36（P0-C）：原画档槽位持续缺席 → 已停插帧保持源帧节奏（sticky 到 reset），
    //   不再生成/拷贝，直到切换画质档或调整帧率上限触发 _resetRifeState。
    if (this._rifeSlotStarved) return;
    // 一次性探测日志：真机/验收无从确认 RIFE 链路是否被触达（静默 return 多）
    if (!this._rifeProbeLogged) {
      this._rifeProbeLogged = true;
      console.info('[HDR Vision] RIFE 探测: frameInterpolation=' + this.settings?.frameInterpolation
        + ' hasRife=' + !!globalThis.HdrRife
        + ' busy=' + this._rifeBusy
        + ' size=' + this.video.videoWidth + 'x' + this.video.videoHeight
        + ' srcFps=' + this._srcFps);
    }
    // 上一轮的 GPU 生成未完成时跳过本轮，避免覆盖它正在读的 curr
    if (this._rifeBusy) return;
    // ★ 降级恢复探测：降级后不再永久放弃 —— 冷却 5s 后清标志试一轮，
    //   GPU 回到阈值内即恢复（散热/负载波动导致的假降级可自愈）。
    if (this._rifeDegraded) {
      if (performance.now() - this._rifeDegradeAt < 5000) return;
      this._rifeDegraded = false;
      this._rifeDegradeReason = '';
      this._rifeGpuTimes = [];
      this._rifeActiveLogged = false;
    }
    if (this._rifeCorsBlocked) return; // 跨域污染：准入后污染的罕见路径，永久跳过
    if (!globalThis.HdrRife) return;   // 脚本未就绪（理论上 manifest 顺序已保证）
    // ★ P0：HDR 源（PQ/HLG）不做 RIFE。mid 是 SDR 域（浏览器已色调映射的
    //   SDR 内容），而拷贝管线按 uniforms.hdrSourceMode 把它当 PQ/HLG 解码 ——
    //   插值帧亮度/饱和度错乱，且与原生帧交替出现造成闪烁。blend 在主管线内
    //   直接混合 prevFrameView，不经过 mid 纹理，没有传输函数问题。
    if (this.hdrMode > 0) {
      this._rifeMidTex = null;   // 防止残留 mid 被当 HDR 采样
      if (!this._rifeHdrLogged) {
        this._rifeHdrLogged = true;
        console.info('[HDR Vision] HDR 源不支持 RIFE 帧插值（mid 为 SDR 域），已自动回退为帧混合（blend）');
      }
      return;
    }
    // ★ P1-2：GPU 错误风暴（10s >8 次未捕获错误）→ 暂停 RIFE，回退帧混合
    if (_gpuErrorStorm(this.device)) {
      this._rifeMidTex = null;
      return;
    }
    // ★ Phase 2 可选：静态全图挂起（dataset.rifeStaticSkip='full'，默认关）。
    //   静止内容整链跳过生成、沿用上一 mid；每 6 帧仍生成一次刷新运动统计 ——
    //   探针只随生成跑，完全挂起会让运动检测永久失明（内容动起来卡在旧 mid）。
    //   进入判据（连续 10 次静态判定）在 rife.js 侧维护，退出立即。
    if (globalThis.HdrRife.isFullStatic && globalThis.HdrRife.isFullStatic()) {
      this._rifeFullStaticTick = (this._rifeFullStaticTick || 0) + 1;
      if (this._rifeFullStaticTick % 6 !== 0 && this._reuseRifeSlotsForStatic()) return;
    }
    // ★ 2.2.4：源帧率达到 rifeMaxFps 上限时【自动关闭 RIFE 插帧】（清 mid 并
    //   退回原帧渲染；明显低于上限才恢复）—— 旧实现只 return：起播第一秒
    //   _srcFps 为 0 仍会先生成一帧 mid，命中上限后 mid 又残留在渲染路径里
    //   继续被当插值帧用（画面冻结），在途生成回来还会写回。
    // ★ 2.2.15（P0）：跟随刷新率需先测到呈现帧率（rAF 5 个采样），未测到前
    //   不启动生成（避免按兜底上限误关 120Hz 上的 60fps 源或误触发首次调优）
    if (this._rifeFollowWaiting()) {
      this._ensureRifePresenter();
      return;
    }
    if (this._rifeFpsCapGate()) return;
    // ★ 2.2.4：起播先攒够 3 个 media 差值样本再启动 RIFE。首两帧若正好隔帧
    //   回调（接管瞬间/预热期常见），最小差值会成 1/30 而把 60fps 源误判成
    //   30fps —— 一旦开始生成就会白跑数秒首次调优。多等几帧（~0.1s）让
    //   最小差值收敛到 1/60，60fps 源即被上面的闸门直接关闭。
    //   仅 rVFC 模式生效：rAF 回退没有 mediaTime（永远攒不到样本），不能卡死。
    if ((this._mediaSamples || 0) < 3
      && typeof this.video.requestVideoFrameCallback === 'function') return;
    // ★ 2.1 半速门控：奇数帧不生成新 mid（沿用上一偶数帧的 mid 显示），
    //   RIFE dispatch 数量减半 —— AMD 驱动提交开销主导的场景（720x416 输入
    //   仍 20ms+）由此回到预算内，而不是直接放弃插值。
    this._rifeFrameIdx = (this._rifeFrameIdx + 1) & 0x7fff;
    // ★ 2026-12-23（P0-A）：非 1× 倍率禁用半速（跳对会破坏 1.5×/1.25× 的逐对相位规划）
    if (this._rifeHalfRate && this._rifePlaybackRate() === 1 && (this._rifeFrameIdx & 1)) {
      // 奇数帧不生成新 mid，也【不】清空 _rifeMidTex：渲染侧会沿用上一偶数帧
      // 的 mid（内容每 2 帧推进一次 = 平滑的半速输出）。清空会让渲染回退到
      // 外部原始帧 —— 插值帧与原始帧交替跳变，真机表现为画面闪耀。
      return;
    }
    const w = this.video.videoWidth;
    const h = this.video.videoHeight;
    if (!w || !h) return;
    // ★ 2.2.8：按倍率 + 最高帧率算有效输出目标，并按输出周期规划本对源帧的相位
    const target = this._rifeUpdateTarget();
    if (!target) return;
    // ★ 2026-12-24：优先时基规划（按本对实际媒体跨度 Δm 落网格）；媒体时间不可用/
    //   首对无 prev/逃逸阀时回退固定 mEff 规划。锚点在真正发布槽位时才推进。
    const mtNow = (typeof this._rifeSrcMt === 'number') ? this._rifeSrcMt : -1;
    const rateNow = this._rifePlaybackRate();
    let plan = null;
    let timePlan = false;
    if (this._rifeTimePlanAvailable() && this._rifePrevMt >= 0 && mtNow > this._rifePrevMt) {
      plan = this._planRifePairByTime(this._rifePrevMt, mtNow, target.out, rateNow);
      if (plan) timePlan = true;
    }
    if (!plan) {
      plan = this._planRifePair(target.mEff);
      if (!plan.phases.length) return;
    }
    // 16 对齐由 _ensureRifeTextures 补齐（1080 → 1088），不再因源高非
    // 16 倍数而静默放弃 —— 1080p 是最常见的分辨率，不该被无声吞掉。
    this._ensureRifeTextures(w, h);
    // ★ 2.2.23：初始化/首次调优越耦到后台 —— 未就绪只发起预热并立即返回（不占
    //   _rifeBusy、不拷贝帧、不建立 prev）：本帧起呈现退回实时源帧路径（正常主管线
    //   画当前帧），不再把旧 prev 冻在画面上数秒，也不与编译/基准抢生成锁。
    //   就绪后从当前帧重建 prev，下一帧生成首对 mid，避免用预热前的旧帧插值。
    if (typeof globalThis.HdrRife.prewarm === 'function') {
      const R = globalThis.HdrRife;
      const ready = typeof R.isReady === 'function'
        && R.isReady(this.device, this._rifeTexW, this._rifeTexH);
      if (!ready) {
        const nowW = performance.now();
        if (!this._rifeWarming) {
          this._rifeWarming = true;
          this._rifeWarmingAt = nowW;   // ★ 2.2.38（P1-D）：预热计时起点（仅等首轮调优）
          this._rifeEpoch = (this._rifeEpoch || 0) + 1;   // 作废在途生成
          this._rifeHasPrev = false;
          this._rifeLastShownTex = null;
          this._rifePairSeen = false;
          this._rifeSteadySince = 0;
          this._rifeMidTex = null;
          this._rifeMidTexs = [];
          this._rifeSlots = [];
          this._rifeSlotIdx = 0;
          this._rifePairReady = false;
          this._rifePairTexB = null;
          this._rifeOutCarry = 0;
          this._rifeGenPending = false;
        } else if (nowW - (this._rifeWarmingAt || 0) > _RIFE_WARM_TIMEOUT_MS) {
          // ★ 2.2.38（P1-D）：预热超时 → 直接降级帧混合，给出明确结论。
          //   旧 2.2.35 看门狗只清 warming 进 2s 冷却循环重试：isReady 永假时
          //   每轮照样 warming → 重新 6s 30fps 兜底，且清 warming 同 tick 又被
          //   !ready 分支置回 true（实测真机看门狗形同虚设）。12s 仍未就绪
          //   说明调优失败/设备错配，继续等只是无限 30fps 源帧兜底。
          const fpsW = this._rifeWallSrcFps() || this._cbFps || 0;
          const budgetW = fpsW > 0 ? 1000 / fpsW : 0;
          this._rifeDegrade(fpsW, budgetW, 0, '调优超时（>' + Math.round(_RIFE_WARM_TIMEOUT_MS / 1000)
            + 's 预热未就绪）');
          return;
        }
        R.prewarm(this.device, this._rifeTexW, this._rifeTexH);
        return;
      }
      if (this._rifeWarming) {
        this._rifeWarming = false;
        this._rifeWarmingAt = 0;
        this._rifeHasPrev = false;   // 预热期间画面已推进：从当前帧重新起 prev
        this._rifeLastShownTex = null;
        this._rifePairSeen = false;
        this._rifeSteadySince = 0;
        this._rifeSlots = [];
        this._rifeSlotIdx = 0;
        this._rifePairReady = false;
        // ★ 2026-12-25（腾讯视频问题 3）：warm→active 手接宽限 —— 首批 mid 生成 + 建 prev 的
        //   空槽只画实时源帧、不计 miss/迟到，避免起播时 0.1–0.3s 的顿挫与误降档
        this._rifeResumeGraceUntil = this._rifeNowMs() + _RIFE_RESUME_GRACE_MS;
        this._rifePresPressSince = 0;
        // ★ 2026-12-25（起播抖动第二轮）：清绘制节拍窗口 —— 预热期以 30fps 源帧绘制的样本
        //   不能带进 active 后的呈现压力判据（否则 drawFps 约 1s 才爬回 60fps，压在 2s 阈值边沿）
        this._drawTimes = [];
        this._drawFpsNow = 0;
      }
    }
    // ★ 2.2.14（C3）：量主线程取帧提交耗时（import/copy + submit，窗口最近 16 次）
    const inputT0 = performance.now();
    // ★ 2.2.44：从输入纹理池挑一张未被「prev / 待播 source 槽位」引用的纹理承接当前帧，
    //   避免队深 ≥3 槽时覆盖仍排队的源帧纹理（否则该槽显示未来帧 → 背景来回抖动）。
    const inTex = this._pickRifeInTex();
    if (inTex) this._rifeCurrTex = inTex;
    const copied = this._copyVideoToRifeTex(this._rifeCurrTex, w, h);
    if (!copied) return;
    this._rifeInputCpuTimes.push(performance.now() - inputT0);
    if (this._rifeInputCpuTimes.length > 16) this._rifeInputCpuTimes.shift();
    if (!this._rifeHasPrev) {
      this._swapRifeTextures();
      if (mtNow >= 0) this._rifePrevMt = mtNow;
      return;
    }
    // ★ 2026-12-25（seek 抖动第二轮）：时基不连续兜底 —— prev 与本帧媒体时间不连续
    //   （seek 后 rVFC 先于 seeked 到达 / 回退 / 跳跃超过单对上限）：不跨不连续生成 mid
    //   （旧 prev 与新 curr 插值 = 鬼影/错相位），当前帧直接成为新 prev 并给恢复宽限。
    if (mtNow >= 0 && this._rifePrevMt >= 0) {
      const jump = mtNow - this._rifePrevMt;
      if (!(jump > 0) || jump > _RIFE_TIME_MAX_SPAN) {
        this._resetRifePairContinuity();
        this._swapRifeTextures();   // 当前帧（_rifeCurrTex）成为新 prev，_rifeHasPrev = true
        this._rifePrevMt = mtNow;
        this._rifeResumeGraceUntil = this._rifeNowMs() + _RIFE_RESUME_GRACE_MS;
        return;
      }
    }
    // ★ 2.2.26：切镜保护 —— 跨场景硬切时 prev/curr 毫无相似性，RIFE mid 必然是
    //   「双重曝光」鬼影（Q0 基准实测：切镜对 ghostFrac 0.61 vs 正常 0.008，
    //   切镜 mid PSNR 9–11 vs 正常 24.95）。命中则本对不生成 mid：当前帧直接
    //   成为新场景的 prev，呈现侧自然回退真实源帧（零鬼影）。
    //   检测 = 64×36 灰度缩略图 MAD + 变化占比（drawImage 一次 + 9KB 回读，
    //   阈值取实测分离度中点：正常 max MAD 4.8 / 变化 8%，硬切 84 / 91%）。
    const prevTex = this._rifePrevTex;
    const currTex = this._rifeCurrTex;
    // ★ 2026-12-23：切镜判定优先走 GPU 异步（提交 compute + mapAsync 读回，不阻塞
    //   主线程）；管线未就绪/不可用/读回环满返回 null → 回退旧同步 CPU 检测。
    //   异步路径下本对先按正常流程发布槽位并发起生成，判定结论在回填 mid 前合并
    //   （切镜对丢弃 mid、占位标 cut；见下方生成结果 .then）。
    let cutVerdict = null;
    try { cutVerdict = this._rifeCutSubmitGpu(prevTex, currTex); } catch { cutVerdict = null; }
    if (!cutVerdict) {
    if (this._rifeSceneCutCheck()) {
      this._rifeCutCount = (this._rifeCutCount || 0) + 1;
      // ★ 2.2.36（P0-B）：切镜同样发本对槽位 —— 源槽带 B（新场景首帧）按时上屏，
      //   mid 占位永不回填 → 呈现侧 slot1 hold(上一帧 A) / slot2 B，天然「不跨切镜
      //   插帧」，不再因整对不发布而冻结/退回旧兜底。随后 swap：B 成为新场景 prev。
      this._publishRifePairSlots(plan, this._rifeCurrTex, { cut: true });
      this._rifeOutCarry = 0;
      this._swapRifeTextures();   // 当前帧成为新场景的 prev
      if (mtNow >= 0) this._rifePrevMt = mtNow;
      this._rifePairReady = false;
      if (!this._rifeCutLogged) {
        this._rifeCutLogged = true;
        console.info('[HDR Vision] RIFE 检测到场景切换，跳过本对插值（切镜不出 mid，避免鬼影）');
      }
      return;
    }
    }
    // ★ 2026-12-24：时基规划本对无 mid（极低输出率/整对只含源帧槽）：不发 GPU 生成，
    //   发布槽位（若有）并推进 prev/锚点。
    if (timePlan && !plan.phases.length) {
      if (plan.entries.length) this._publishRifePairSlots(plan, currTex);
      else { this._rifeTimePlanActive = true; this._rifeOutAnchorMt = plan.nextAnchor; }
      this._rifePairReady = true;
      this._rifeMidPending = false;
      this._swapRifeTextures();
      if (mtNow >= 0) this._rifePrevMt = mtNow;
      return;
    }
    const outTexs = this._pickRifeOutTexs(plan.phases.length);
    if (outTexs.length < plan.phases.length) return;
    // ★ 2.2.36（P0-B）：源槽独立发布 —— 先发本对槽位（source 带 B 纹理、mid 占位），
    //   再发起生成；mid 迟到只影响占位是否被回填，不再延迟/作废源帧 B 的上屏。
    const pairId = this._publishRifePairSlots(plan, currTex);
    // ★ 2026-12-24：记录本对在途生成身份与壁钟跨度（呈现侧区分「生成迟到」用；
    //   GPU 预算在时基模式按本对壁钟跨度折算，跳帧对 3–4 mid 不被 1 帧预算误判）。
    const genPairWall = (timePlan && plan.span > 0 && rateNow > 0)
      ? (plan.span / rateNow) * 1000 : 0;
    this._rifeGenPairId = pairId;
    this._rifeGenPairWallMs = genPairWall;
    // ★ 2.2.4：捕获生成代号 —— 在途期间被关闭/重置时丢弃结果
    const rifeEpoch = this._rifeEpoch || 0;
    this._rifeBusy = true;
    const gen = typeof globalThis.HdrRife.generateMids === 'function'
      ? globalThis.HdrRife.generateMids(this.device, prevTex, currTex, this._rifeTexW, this._rifeTexH, plan.phases, outTexs)
      : (plan.phases.length === 1
        ? globalThis.HdrRife.generateMid(this.device, prevTex, currTex, this._rifeTexW, this._rifeTexH, this._rifeOutTex)
        : null);
    if (!gen) { this._rifeBusy = false; return; }
    // ★ 2.2.36（P0-B）：测试钩子 —— dataset.rifeGenDelay=<ms> 人为延迟生成结果送达
    //   （默认关闭；供探针构造「mid 迟到」验证 hold 语义与 miss 观测，不影响正常播放）
    let genResult = gen;
    try {
      const delay = Number(document?.documentElement?.dataset?.rifeGenDelay);
      if (Number.isFinite(delay) && delay > 0) {
        const ms = Math.min(500, delay);
        genResult = gen.then((r) => new Promise((res) => setTimeout(() => res(r), ms)));
      }
    } catch { /* ignore */ }
    genResult
      .then((result) => {
        if (!result) { this._resetRifeTimePlan(); return; }
        const mids = result.mids || (result.mid ? [result.mid] : null);
        if (!mids || !mids.length) { this._resetRifeTimePlan(); return; }
        if ((this._rifeEpoch || 0) !== rifeEpoch) return; // 已关闭/重置：丢弃在途 mid
        this._rifeMidTex = mids[0];
        // ★ 2.1：mid 纹理是降采样后的尺寸（_rifeTexW/H），绑定组复用判据
        //   必须按它比对，否则切换开关后复用旧绑定组会尺寸不匹配。
        this._rifeMidW = this._rifeTexW;
        this._rifeMidH = this._rifeTexH;
        this._rifeMidTexs = mids;
        // ★ 2.2.36（P0-B）：迟到回填 —— 按 pairId 填仍在队列中的 mid 占位；已被消费
        //   的占位不回填（该槽已 hold 兜底上屏，miss 已计数）。不再用 srcSeq 作废
        //   整对结果：槽位已随源帧发布，源帧序号推进只代表期间丢了源帧（busy 挡住
        //   拷贝），本对纹理仍唯一且有效。
        this._fillRifePairMids(pairId, mids);
        // ★ 2.2.36（P0-B）：结果被采用才推进乒乓（prev=B，curr=A 作下一帧拷贝槽）。
        //   旧实现在 srcSeq 不匹配时也先 swap 再判过期 → prev 被未上屏的结果推进错位。
        this._swapRifeTextures();   // 当前帧成为下一轮的 prev
        if (mtNow >= 0) this._rifePrevMt = mtNow;   // ★ 2026-12-24：prev=B 的媒体时间
        // ★ 正向日志：RIFE 生效此前是静默的（只有降级才打 warn），真机无法确认
        //   「到底跑没跑」。首次生效打一条 info，恢复后（降级→再生效）再打一次。
        if (!this._rifeActiveLogged) {
          this._rifeActiveLogged = true;
          // ★ 真机诊断：RIFE 模式画面偏小/偏移时核对显示数学（画布/mid/UV）。
          console.info('[HDR Vision] RIFE 几何诊断: 画布 ' + this.canvas.width + 'x' + this.canvas.height
            + ' · 源 ' + this.video.videoWidth + 'x' + this.video.videoHeight
            + ' · mid ' + this._rifeMidW + 'x' + this._rifeMidH
            + ' · uv ' + JSON.stringify(this._uvParams || {})
            + ' · 降采样系数 ' + this._rifeDownscaleFactor.toFixed(4)
            + ' · tier ' + (this._rifeTierIdx || 0));
          console.info('[HDR Vision] RIFE 帧插值已生效（输入 ' + this._rifeTexW + 'x' + this._rifeTexH
            + (this._rifeDownscaleFactor < 1 ? ' · ' + this._rifeTierLabel() + ' 降采样' : ' · 原分辨率')
            + (this._rifeHalfRate ? ' · 半速' : '')
            + ' · srcFps ' + this._srcFps + '）');
        }
        // ★ P2-5：GPU 耗时探针挂在完成回调上（后台计时，不阻塞 busy 释放）；
        //   旧字段 result.gpuMs 仅作无 done 时的兜底。
        if (result.done) result.done.then((gpuMs) => this._noteRifeGpuMs(gpuMs, genPairWall)).catch(() => {});
        else this._noteRifeGpuMs(result.gpuMs || 0, genPairWall);
      })
      .catch((e) => {
        // ★ 2.2.7：生成失败要解除 prev 常驻 —— 否则 source tick 会一直画旧的
        //   prev 纹理（画面冻结）。下一帧只建 prev、重新尝试生成。
        this._rifeMidTex = null;
        this._rifeHasPrev = false;
        this._rifeMidPending = false;
        this._rifeMidShown = false;
        this._rifeMidTexs = [];
        this._rifeSlots = [];
        this._rifeSlotIdx = 0;
        this._rifePairReady = false;
        this._rifePairTexB = null;
        this._rifeOutCarry = 0;
        this._rifeLastShownTex = null;   // ★ 2.2.36（P0-B）：生成失败后不 hold 旧画面
        // ★ 2026-12-24：prev 链断裂 → 时基锚点/prevMt 一并作废，下一帧重建 prev
        this._resetRifeTimePlan();
        this._rifeTimePlanActive = false;
        // 静默吞错会让真机无从排查（纹理创建失败 / shader 编译错等都走这里）
        console.warn('[HDR Vision] RIFE 生成失败，降级到帧混合:',
          e && e.message ? e.message : String(e));
      })
      .finally(() => { this._rifeBusy = false; });
    // ★ 2026-12-23：GPU 异步切镜结论独立落地（不阻塞 mid 回填/上屏节奏）——
    //   读回约 9–10ms（一帧内），通常先于 mid 槽上屏把占位标 cut；若迟于回填，
    //   已回填未消费的 tex 会被撤回（_applyRifeCutVerdict）。
    if (cutVerdict) {
      cutVerdict.then((cv) => {
        if (!cv || !cv.cut) return;
        if ((this._rifeEpoch || 0) !== rifeEpoch) return;
        this._applyRifeCutVerdict(pairId);
      }).catch(() => {});
    }
  }

  // ★ P2-5：帧时探针窗口（由 generateMid 的完成回调喂入）。中位数抗毛刺 →
  //   半速（仅高帧率源）→ 降级，带恢复探测。
  _noteRifeGpuMs(gpuMs, pairWallMs) {
    if (!Number.isFinite(gpuMs) || gpuMs <= 0) return;   // 设备丢失等 → 丢弃本次读数
    // ★ 2026-12-23（P0-B）：隐藏/停摆期间冻结在途 GPU 回调的决策（不改档/不计占空比）
    if (this._rifeDisplayHidden() || this._rifePresentStalled(performance.now())) return;
    // ★ 2.2.14（C3）：占空比 = 窗口内 RIFE GPU 忙时 / 窗口墙钟（忽略 >1s 的暂停空档）
    const dutyNow = performance.now();
    if (this._rifeDutyAt > 0) {
      const dt = dutyNow - this._rifeDutyAt;
      if (dt > 0 && dt < 1000) {
        this._rifeDutySpan = (this._rifeDutySpan || 0) + dt;
        this._rifeDutyBusy = (this._rifeDutyBusy || 0) + gpuMs;
        if (this._rifeDutySpan >= 1000) {
          this._rifeDutyPct = Math.round((this._rifeDutyBusy / this._rifeDutySpan) * 1000) / 10;
          this._rifeDutySpan = 0;
          this._rifeDutyBusy = 0;
        }
      }
    }
    this._rifeDutyAt = dutyNow;
    this._rifeGpuTimes.push(gpuMs);
    if (this._rifeGpuTimes.length > 6) this._rifeGpuTimes.shift();
    if (this._rifeGpuTimes.length >= 4) {
      // ★ 中位数而非均值：AMD 驱动偶发单帧提交毛刺（13ms 里夹一帧 16ms）
      //   会把均值推过线造成假降级；中位数对单点抖动免疫。
      const sorted = [...this._rifeGpuTimes].sort((a, b) => a - b);
      const mid = sorted.length % 2
        ? sorted[(sorted.length - 1) >> 1]
        : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
      // ★ 2.2.0 修复（真机假降级）：_srcFps 每个 1s 窗口才刷新，RIFE 刚生效的
      //   首个窗口内恒为 0 —— 旧代码把它当 1fps（预算 1000ms）且「0 < 45 不适用
      //   半速」直接降级：21.1ms 的正常生成被误判（真机日志 srcFps 0 假降级）。
      //   帧率先用实测 media 差值，未出时用回调率兜底；两者都还没有时不决策。
      // ★ 2026-12-23（P0-A）：预算按壁钟源帧率（倍率播放 1.5× 间隔 22ms、0.5× 67ms）；
      //   非 1× 禁用半速（跳对会破坏动相位规划），过载走 2 窗口回滞降档。
      const rate = this._rifePlaybackRate();
      if (rate !== 1 && this._rifeHalfRate) {
        this._rifeHalfRate = false;
        this._rifeActiveLogged = false;
      }
      const fps = Math.max(1, this._rifeWallSrcFps() || this._cbFps || 0);
      if (fps > 0) {
        // ★ 2.2.8：gpuMs 是「一对源帧整组输出」的总耗时（多相位 = trunk + 各 head
        //   之和），生成节奏仍是每源帧一对 —— 所以预算按源帧间隔口径比对，
        //   不按输出周期分摊（否则 2×/3× 会被误判超预算而错误降级）。
        // ★ 2026-12-24：时基模式按本对壁钟跨度折算预算（跳帧对 Δm=2 帧、3–4 mid
        //   壁钟 53ms，预算相应放宽；正常对仍为源帧间隔），不低于名义源帧间隔。
        const budget = (pairWallMs > 0)
          ? Math.max(pairWallMs, 1000 / fps)
          : 1000 / fps;      // 帧间隔（60fps ≈ 16.7ms）
        // ★ 2.2.18（P3-C）：预算不再封顶 16ms —— 24/30fps 源帧间隔是 33–42ms，
        //   封顶后「余量充足」阈值 limit*0.5 被压成 8ms，慢核显/1080p 一旦降档
        //   就很难升回、30fps 源 16–26ms 的生成也会被误判超预算。直接按
        //   budget*0.8（留 20% 给主管线渲染）算全速上限/半速摊销/升档恢复。
        const limit = budget * 0.8;
        // ★ 2.2.36（P0-C）：决策收敛 —— 降档主信号是 miss 窗口（_rifeNoteSlotHealth
        //   3s ≥2 次 → _rifeMissAction），这里保留 gpuMs 预算保护（半速/严重超标），
        //   删掉 2.2.34/35 的 lateSlots 滑期窗口（那是 rAF 停顿口径，已退场）。
        if (mid > limit) {
          // ★ 半速档的预算是 2×limit：RIFE 仍每偶数帧生成一次（单次耗时不变，
          //   甚至因与主管线交错略涨），但奇数帧近乎免费 —— 摊到每帧的预算
          //   翻倍。全速超标的第一响应永远是「切半速」，只有连 2×limit 都超
          //   （半速也摊不平）才真降级。
          // ★ P1-1：半速只对高帧率源成立 —— 24/30fps 源隔帧生成会把有效更新率
          //   降到 12/15fps（比 blend 的 24/30fps 更卡）。dataset.rifeHalfRate='0'
          //   是运行时逃逸阀（对齐 data-rife-no-fuse）。
          let halfOff = false;
          try { halfOff = (document?.documentElement?.dataset?.rifeHalfRate || '') === '0'; } catch {}
          const canHalfRate = fps >= 45 && Math.abs(rate - 1) <= 0.01 && !halfOff;
          if (canHalfRate) {
            if (mid > limit * 2) {
              // 严重超标（半速摊销都装不下）：立即降档，不等回滞窗口
              // ★ 2.2.27：原画档不做分辨率降档（半速仍是第一响应）
              if (this._rifeTierAdaptive !== false) {
                this._rifeTierDownStreak = 0;
                this._stepRifeTier(fps, budget, mid, '半速摊销 ' + (limit * 2).toFixed(1) + 'ms');
                return;
              }
            }
            if (!this._rifeHalfRate) { // 全速超标但在半速摊销预算内 → 切半速
              this._rifeHalfRate = true;
              this._rifeGpuTimes = [];
              this._rifeActiveLogged = false;
              console.info('[HDR Vision] RIFE 接近预算上限，切换半速（隔帧生成，奇数帧沿用上一 mid）');
              return;
            }
          } else if (mid > budget) {
            // 低帧率源没有半速档：只有生成真的装不进帧间隔才动作。
            //   limit（16ms 上限的紧预算）是 60fps 口径，低帧率源按真实帧间隔判 ——
            //   30fps 源 21ms 生成完全装得进 33ms 帧间隔，保持全速。
            // ★ 2.2.26：这一路走 2 窗口回滞（单窗口毛刺不降档；mid > budget 已是
            //   帧间隔级超标，2 窗口足够稳）
            // ★ 2.2.27：原画档不做分辨率降档
            if (this._rifeTierAdaptive !== false) {
              this._stepRifeTierGuarded(fps, budget, mid,
                '帧间隔 ' + budget.toFixed(1) + 'ms（源帧率 ' + fps + 'fps 不适用半速）');
            }
            return;
          }
          // 低帧率源 mid 在 limit 与 budget 之间：装得进帧间隔，保持全速
        }
        // 余量充足：半速回全速；自适应档「解锁升档」—— ★ 2.2.36（P0-C）：
        //   - 锁存期（miss 降档后）禁止自动升档；
        //   - 解锁条件：连续 60s 无 miss（_rifeCleanAt 起算）且 gpuMs 中位
        //     < limit×0.35 → 允许升一档（一次只升一档）；升后若再 miss →
        //     _rifeTierUpBan 本会话永久禁升（不再 flap）；
        //   - 2.2.35 的 3 窗口 streak + 8s 干净窗 + 3s 冷却组合条件已删除。
        if (mid < limit * 0.5) {
          if (this._rifeHalfRate) {
            this._rifeHalfRate = false;
            this._rifeActiveLogged = false;
            console.info('[HDR Vision] RIFE 余量充足，恢复全速');
          }
          const nowUp = performance.now();
          const cleanFor = this._rifeCleanAt > 0 ? nowUp - this._rifeCleanAt : 0;
          // 原画档不做自动升档（自适应由 _rifeFactorFor 决定；未初始化时按设置兜底）
          const adaptiveUp = this._rifeTierAdaptive !== false
            && (this.settings?.rifeQualityMode || '1080p') !== 'original';
          if (adaptiveUp && !this._rifeTierUpBan
            && (this._rifeTierIdx || 0) > (this._rifeTierFloorIdx ?? 0)
            && cleanFor >= 60000 && mid < limit * 0.35) {
            this._rifeTierIdx = (this._rifeTierIdx || 0) - 1;
            this._rifeTierLatchedByMiss = false;
            this._rifeTierUpTried = true;
            this._rifeOnTierChange('up');
          }
        } else if (mid <= limit) {
          // 预算内但无余量：降档 streak 清零（既不升也不降的中间态）
          this._rifeTierDownStreak = 0;
        }
      }
      // fps===0：测量未就绪，攒着不决策（首个 1s 窗口后自动生效）
    }
  }

  // ★ 2.2.26：档位变更公共路径 —— 清决策状态、作废旧 mid、重置占空比窗口。
  //   why: 'up' | 'down'（日志与诊断用）
  _rifeOnTierChange(why) {
    this._rifeTierUpStreak = 0;
    this._rifeTierDownStreak = 0;
    this._rifeTierCooldownUntil = performance.now() + 3000;
    this._rifePrewarmTierIdx = -1;   // ★ 2.2.40（P2-F）：换档后下一档重新判定预 warm
    this._rifeGpuTimes = [];
    this._rifePresPressSince = 0;   // ★ 2.2.33：呈现压力计时随换档作废
    // ★ 2.2.36（P0-C）：换档 = 新基线 —— 清 miss 窗口/动作锁/绘制节奏窗口
    //   （累计 miss/drawMid/drawSrc 计数保留作诊断；latched/upTried/upBan 不在此清）
    this._rifeMissWinTimes = [];
    this._rifeMissAtHealth = this._rifeMissBurstCount || 0;
    this._rifeMissActed = false;
    this._rifeCleanAt = 0;
    this._rifeDrawWasMiss = false;   // ★ 2.2.37：换档后缺席段重新计
    this._rifeDrawTimes = [];
    this._rifeDrawMids = [];
    this._rifePairSeen = false;   // 换档后需重新发布一对才计 miss（调优空窗不算）
    this._rifeSteadySince = 0;
    this._resetRifeDuty();       // 换档后占空比窗口重新计
    this._rifeMidTex = null;      // 旧 mid 按旧尺寸采样，必须作废
    this._rifeMidTexs = [];
    this._rifeSlots = [];
    this._rifeSlotIdx = 0;
    this._rifePairReady = false;
    this._rifeLastShownTex = null;   // ★ 2.2.36（P0-B）：换档后旧档帧不作为 hold 基准
    this._rifeWarming = false;       // ★ 2.2.38（P1-D）：换档后预热状态/计时归零重来
    this._rifeWarmingAt = 0;
    this._rifeOutCarry = 0;
    this._rifeMidPending = false;
    this._rifeMidShown = false;
    this._rifeActiveLogged = false;
    console.info('[HDR Vision] RIFE 输入' + (why === 'up' ? '升回 ' : '降至 ')
      + this._rifeTierLabel()
      + (why === 'up' ? '' : (this._rifeTierDownWhy ? '（' + this._rifeTierDownWhy + '）' : '')));
    // ★ 2.2.26：跨档调优继承 —— 新网格的卷积调优（~6s）提前在后台预热，
    //   纹理切换时就绪；未就绪期间 _rifeWarming 闸退回实时源帧（不冻结）。
    //   失败/无 HdrRife 静默：预热是纯优化，缺失只是切档后现调一次。
    try {
      const R = globalThis.HdrRife;
      const v = this.video;
      if (R && typeof R.prewarm === 'function' && v && v.videoWidth && !this._rifeMediaIdle()) {
        const f = this._rifeFactorFor(v.videoWidth, v.videoHeight);
        if (f.texW > 0 && f.texH > 0 && !R.isReady(this.device, f.texW, f.texH)) {
          R.prewarm(this.device, f.texW, f.texH);
        }
      }
    } catch { /* 预热失败不影响主路径 */ }
  }

  // ★ 2.2.40（P2-F）：稳态后台预 warm 下一档网格 —— 弱 GPU 降档切换时新网格
  //   已调优就绪（isReady 命中，免 ~6s 首调空窗；目标切换兜底 ≤1s）。
  //   触发条件（全部满足）：
  //   - 自适应档（原画档不降档）且还有下一档（最后一级再降是 degrade，无网格可 warm）；
  //   - 稳态：已发布过槽位且 _rifeCleanAt 距今 ≥5s（连续 5s 无 miss 突发），
  //     抖动/切换期不白占 GPU；
  //   - RIFE 呈现正常：未降级/未暂挂/未预热/未被上限关闭/未 starved；
  //   - 每档只发起一次（_rifePrewarmTierIdx 记录，换档/复位清）：prewarm 内部
  //     单飞 + 失败退避，不重复调优不刷屏。
  //   纯优化：失败/无 HdrRife/已就绪/下一档与当前同尺寸时静默。
  _maybePrewarmNextRifeTier() {
    if (this._rifeMediaIdle()) return;   // ★ P0-A：暂停/结束不发起后台调优
    // ★ 2026-12-23（P0-B）：隐藏/停摆期间不发起新预热
    if (this._rifeDisplayHidden() || this._rifePresentStalled(performance.now())) return;
    if (!this._rifeAdaptiveMode()) return;
    if (this._rifeDegraded || this._rifePresentPaused || this._rifeWarming
      || this._rifeFpsCapped || this._rifeSlotStarved) return;
    if (!this._rifePairSeen || !this._rifeCleanAt) return;
    const idx = this._rifeTierIdx || 0;
    const next = idx + 1;
    if (next > TIER_MULT.length - 1) return;
    if (this._rifePrewarmTierIdx === next) return;
    const now = performance.now();
    if (now - this._rifeCleanAt < 5000) return;
    if (now - (this._rifeSteadySince || 0) < 5000) return;
    const v = this.video;
    if (!v || !(v.videoWidth > 0) || !(v.videoHeight > 0)) return;
    const R = globalThis.HdrRife;
    if (!R || typeof R.prewarm !== 'function') return;
    try {
      const cur = this._rifeFactorFor(v.videoWidth, v.videoHeight);
      const nf = this._rifeFactorFor(v.videoWidth, v.videoHeight, next);
      if (!(nf.texW > 0) || !(nf.texH > 0)) return;
      if (nf.texW === cur.texW && nf.texH === cur.texH) return;   // 下一档同尺寸：无需 warm
      if (typeof R.isReady === 'function' && R.isReady(this.device, nf.texW, nf.texH)) {
        this._rifePrewarmTierIdx = next;
        return;
      }
      this._rifePrewarmTierIdx = next;
      console.info('[HDR Vision] RIFE 预 warm 下一档网格（' + nf.texW + 'x' + nf.texH
        + '，降档切换免调优等待）');
      R.prewarm(this.device, nf.texW, nf.texH);
    } catch { /* 预热纯优化：失败不影响主路径 */ }
  }

  // ★ 2.2.26：当前档位的内容尺寸标签（诊断/日志用，按实际内容长边）
  _rifeTierLabel() {
    // ★ 2.2.27：按内容实际长边命名（原生 / 720p / 480p / 360p / 240p），
    //   不按 tier 索引映射 —— 索引映射在 tier≥1 时错位一档（2.2.26 遗留），
    //   且档位语义随画质档（原画/1080p/720p）变化时索引含义漂移。
    //   阈值依据各档内容的真实长边：原生 1440p=2560 / 1080p=1920 / 720p=1280 /
    //   540p=960 / 480p=853 / 360p=640 / 240p=426（2:1 余量防边界误判）。
    const le = Math.max(this._rifeContentW || 0, this._rifeContentH || 0);
    if (le === 0) return '—';
    if (le >= 2050) return '原分辨率';
    if (le >= 1400) return '1080p';
    if (le >= 1150) return '720p';
    if (le >= 900) return '540p';
    if (le >= 750) return '480p';
    if (le >= 550) return '360p';
    return '240p';
  }

  // ★ 2.2.0 / 2.2.26：慢 GPU 自适应输入阶梯。超预算时降一级
  //   （基准档 → 720p → 480p → 360p → 240p），最后一级仍装不进才真降级到
  //   帧混合 —— 慢机器得到可用插帧而不是整段放弃。变更统一走 _rifeOnTierChange。
  _stepRifeTier(fps, budget, mid, why) {
    // ★ 2.2.36（P0-C）：原画档（_rifeTierAdaptive === false）不做分辨率降档 ——
    //   入口直接 no-op，防 tier 索引被加脏（切到自适应档后误生效）。
    if (!this._rifeAdaptiveMode()) return;
    if ((this._rifeTierIdx || 0) >= TIER_MULT.length - 1) {
      this._rifeDegrade(fps, budget, mid, why);
      return;
    }
    this._rifeTierIdx = (this._rifeTierIdx || 0) + 1;
    this._rifeTierDownWhy = why || '';   // ★ 2.2.37：降档原因随日志输出（排障/验收）
    this._rifeTierLatchedByMiss = true;   // ★ 2.2.36（P0-C）：降档即锁存，禁止自动升档
    this._rifeOnTierChange('down');
  }

  // ★ 2.2.26：低帧率源降档入口（带 2 窗口回滞 + 冷却）。冷却期内不动档；
  //   连续 2 个超标窗口才真正降，防预算线附近单窗口毛刺 flap。
  _stepRifeTierGuarded(fps, budget, mid, why) {
    if (performance.now() < (this._rifeTierCooldownUntil || 0)) return;
    this._rifeTierDownStreak = (this._rifeTierDownStreak || 0) + 1;
    this._rifeTierUpStreak = 0;
    if (this._rifeTierDownStreak >= 2) this._stepRifeTier(fps, budget, mid, why);
  }

  // ★ 2026-12-23：切镜 GPU 异步检测 —— 可用条件（WebGPU 设备 + compute 管线 + 未被逃逸阀关闭）。
  _rifeCutGpuEnabled() {
    if (this._rifeCutBlocked || this._rifeCutGpuFailed) return false;
    try {
      const ds = document?.documentElement?.dataset || {};
      if (ds.rifeCutGuard === '0' || ds.rifeCutGpu === '0') return false;
    } catch { /* 非浏览器环境按可用处理 */ }
    const dev = this.device;
    if (!dev || typeof dev.createComputePipelineAsync !== 'function'
      || typeof dev.createBindGroup !== 'function'
      || typeof dev.createBuffer !== 'function') return false;
    return true;
  }

  // 惰性初始化切镜 compute 管线 + 读回环（异步编译，不阻塞主线程；未就绪时调用方走旧 CPU 路径）
  _initRifeCutGpu() {
    if (this._rifeCutGpuInit || this._rifeCutGpu || this._rifeCutGpuFailed) return;
    const dev = this.device;
    try {
      this._rifeCutGpuInit = (async () => {
        const module = dev.createShaderModule({ code: _RIFE_CUT_WGSL });
        const pipe = await dev.createComputePipelineAsync({
          layout: 'auto', compute: { module, entryPoint: 'main' },
        });
        const usage = (typeof GPUBufferUsage !== 'undefined' && GPUBufferUsage) || {};
        const ubo = dev.createBuffer({ size: 16, usage: (usage.UNIFORM | usage.COPY_DST) || 0 });
        const stats = dev.createBuffer({
          size: 32,
          usage: (usage.STORAGE | usage.COPY_SRC | usage.COPY_DST) || 0,
        });
        const slots = [];
        for (let i = 0; i < 3; i++) {
          slots.push({
            buf: dev.createBuffer({ size: 32, usage: (usage.COPY_DST | usage.MAP_READ) || 0 }),
            busy: false,
          });
        }
        const gpu = {
          dev, pipe, layout: pipe.getBindGroupLayout(0), ubo, stats, slots,
          uboKey: '', bindCache: [], submits: 0,
        };
        if (this.destroyed || this.device !== dev) {
          for (const b of [ubo, stats].concat(slots.map((s) => s.buf))) { try { b.destroy(); } catch {} }
          return;
        }
        this._rifeCutGpu = gpu;
      })().catch((e) => {
        this._rifeCutGpuFailed = true;
        this._rifeCutGpuInit = null;
        console.info('[HDR Vision] 切镜 GPU 检测初始化失败，回退 CPU 检测:',
          e && e.message ? e.message : String(e));
      });
    } catch {
      this._rifeCutGpuFailed = true;
    }
  }

  // 提交本对 (prev, curr) 的切镜统计（compute + 异步读回），返回 Promise<{cut}>。
  // 返回 null 表示 GPU 路径当前不可用（调用方回退旧 CPU 路径）。
  _rifeCutSubmitGpu(prevTex, currTex) {
    if (!prevTex || !currTex) return null;
    if (!this._rifeCutGpuEnabled()) return null;
    // 丢帧守卫 + mediaTime 基准推进（与 CPU 路径同口径，在提交时判定）
    const curMt = (typeof this._rifeSrcMt === 'number') ? this._rifeSrcMt : -1;
    const prevMt = (typeof this._rifeCutPrevMt === 'number') ? this._rifeCutPrevMt : -1;
    this._rifeCutPrevMt = curMt;
    if (prevMt < 0) return Promise.resolve({ cut: false });
    if (curMt >= 0 && prevMt >= 0) {
      const dt = curMt - prevMt;
      const expect = (this._mediaDtMin > 0 ? this._mediaDtMin : 1 / 30) * 1.6;
      if (dt > expect) return Promise.resolve({ cut: false });
    }
    const gpu = this._rifeCutGpu;
    if (!gpu) { this._initRifeCutGpu(); return null; }
    if (gpu.dev !== this.device) return null;
    try {
      const dev = gpu.dev;
      const cw = this._rifeContentW || (this.video && this.video.videoWidth) || 0;
      const ch = this._rifeContentH || (this.video && this.video.videoHeight) || 0;
      if (!(cw > 0) || !(ch > 0)) return null;
      const key = cw + 'x' + ch;
      if (gpu.uboKey !== key) {
        const data = this._rifeCutUboData || (this._rifeCutUboData = new Float32Array(4));
        data[0] = cw; data[1] = ch; data[2] = 1; data[3] = 0;
        dev.queue.writeBuffer(gpu.ubo, 0, data, 0, 4);
        gpu.uboKey = key;
      }
      let bind = null;
      for (const e of gpu.bindCache) {
        if (e.prev === prevTex && e.curr === currTex) { bind = e.bg; break; }
      }
      if (!bind) {
        const pv = this._rifeInputView(prevTex);
        const cv = this._rifeInputView(currTex);
        if (!pv || !cv) return null;
        bind = dev.createBindGroup({
          layout: gpu.layout,
          entries: [
            { binding: 0, resource: pv },
            { binding: 1, resource: cv },
            { binding: 2, resource: { buffer: gpu.ubo } },
            { binding: 3, resource: { buffer: gpu.stats } },
          ],
        });
        gpu.bindCache.push({ prev: prevTex, curr: currTex, bg: bind });
        if (gpu.bindCache.length > 4) gpu.bindCache.shift();
      }
      const slot = gpu.slots.find((s) => !s.busy);
      if (!slot) { this._rifeCutGpuNoSlot = (this._rifeCutGpuNoSlot || 0) + 1; return null; }   // 读回环满：本对跳过切镜判定（极罕见，不阻塞生成）
      slot.busy = true;
      const enc = dev.createCommandEncoder();
      enc.clearBuffer(gpu.stats, 0, 32);
      const pass = enc.beginComputePass();
      pass.setPipeline(gpu.pipe);
      pass.setBindGroup(0, bind);
      pass.dispatchWorkgroups(8, 5, 1);
      pass.end();
      enc.copyBufferToBuffer(gpu.stats, 0, slot.buf, 0, 32);
      dev.queue.submit([enc.finish()]);
      gpu.submits++;
      this._rifeCutGpuSubmits = (this._rifeCutGpuSubmits || 0) + 1;
      const mapMode = (typeof GPUMapMode !== 'undefined' && GPUMapMode && GPUMapMode.READ)
        ? GPUMapMode.READ : 1;
      const cutT0 = performance.now();
      const readP = Promise.resolve(slot.buf.mapAsync(mapMode)).then(() => {
        const cutMs = performance.now() - cutT0;
        this._rifeCutGpuLastMs = Math.round(cutMs * 10) / 10;
        if (!(this._rifeCutGpuMaxMs >= cutMs)) this._rifeCutGpuMaxMs = Math.round(cutMs * 10) / 10;
        let arr = null;
        try { arr = new Uint32Array(slot.buf.getMappedRange().slice(0)); } catch { arr = null; }
        try { slot.buf.unmap(); } catch {}
        slot.busy = false;
        return { cut: arr ? this._rifeCutVerdictFromStats(arr) : false };
      }).catch(() => {
        slot.busy = false;
        try { slot.buf.unmap(); } catch {}
        return { cut: false };
      });
      // 超时兜底：读回迟到/设备异常时不让 _rifeBusy 永久等待（fail-open 不判切镜）
      let timer = 0;
      const timeoutP = new Promise((resolve) => {
        timer = setTimeout(() => resolve({ cut: false, timeout: true }), _RIFE_CUT_GPU_TIMEOUT_MS);
      });
      return Promise.race([readP, timeoutP]).then((r) => {
        if (timer) clearTimeout(timer);
        return r;
      });
    } catch {
      return null;
    }
  }

  // GPU 统计缓冲（8×u32）→ 切镜判定（与 CPU 路径同阈值：基础 / 极强硬切）
  _rifeCutVerdictFromStats(stats) {
    const cnt = (stats && stats[7]) ? stats[7] : 64 * 36;
    if (!cnt) return false;
    const mad = ((stats[0] || 0) / 16) / cnt;
    const ratio = (stats[1] || 0) / cnt;
    const sa = stats[2] || 0;
    const sb = stats[3] || 0;
    const saa = stats[4] || 0;
    const sbb = stats[5] || 0;
    const sab = stats[6] || 0;
    const va = cnt * saa - sa * sa;
    const vb = cnt * sbb - sb * sb;
    const corr = (va > 0 && vb > 0) ? (cnt * sab - sa * sb) / Math.sqrt(va * vb) : 0;
    if (mad > 55 && ratio > 0.6 && corr < 0.7) return true;
    return mad > 30 && ratio > 0.5 && corr < 0.55;
  }

  // ★ 2026-12-23：异步切镜结论为真时落地 —— 把本对未消费的 mid 占位：
  //   · 未回填 → 标 cut（生成结果到达后 _fillRifePairMids 跳过它；呈现侧按有意
  //     hold 处理，不计容量缺席）；
  //   · 已回填但尚未轮到上屏 → 撤回 tex 并标 cut（避免切镜鬼影上屏）。
  //   若该 mid 槽已被呈现消费（读回极慢的极端情况），无法撤回 —— 记 cutLate
  //   诊断计数（该帧可能有 1 帧鬼影，但不再让正常对等待读回）。
  _applyRifeCutVerdict(pairId) {
    const slots = this._rifeSlots || [];
    let marked = 0;
    let lateConsumed = 0;
    for (let i = 0; i < slots.length; i++) {
      const d = slots[i];
      if (!d || d.kind !== 'mid' || d.pairId !== pairId) continue;
      const consumed = i < (this._rifeSlotIdx || 0);
      if (consumed) {
        if (d.tex) lateConsumed++;
        continue;
      }
      if (!d.cut) { d.cut = true; marked++; }
      if (d.tex) { d.tex = null; marked++; }
    }
    if (pairId === (this._rifePairSeq || 0)) {
      this._rifePairReady = false;
      this._rifeOutCarry = 0;
    }
    if (lateConsumed > 0) this._rifeCutLate = (this._rifeCutLate || 0) + lateConsumed;
    this._rifeCutCount = (this._rifeCutCount || 0) + 1;
    if (!this._rifeCutLogged) {
      this._rifeCutLogged = true;
      console.info('[HDR Vision] RIFE 检测到场景切换，跳过本对插值（切镜不出 mid，避免鬼影）');
    }
    return marked;
  }

  // ★ 2.2.26：切镜保护 —— prev/curr 缩略图比对（MAD + 变化占比 + 亮度结构相关性）。
  //   返回 true = 硬切镜：调用方跳过本对 mid 生成，当前帧直接成为新场景 prev。
  //   ★ 2026-12-22（附图素材 BV1tuxc6jEVe 00:57 大幅运动抖动）：旧判据「MAD>20 且
  //   变化占比>35%」在高速赛车/漂移/击中闪光场景大量误报（整片 194 次触发，绝大多数
  //   是同场景的镜头甩动/霓虹闪光/白闪，真实硬切仅寥寥数次）：误判后本对不生成 mid
  //   → 走 cutHold 重复上一帧再跳下一源帧，高速运动时表现为规律性顿卡/抖动。
  //   新判据（64×36 缩略图，实测 6 分半赛车合集 194→16 次，真实硬切全保留）：
  //     · 基础硬切：MAD > 30 且 变化占比 > 50% 且 亮度相关系数 < 0.55
  //       —— 闪光/整体提亮只抬高亮度均值，结构相关性仍高；快速甩镜多数像素
  //          仍与旧帧同构/同分布，相关性高 → 不误判。
  //     · 极强硬切：MAD > 55 且 变化占比 > 60% 且 相关 < 0.70（亮场↔暗场等巨变）。
  //     · 丢帧守卫：rVFC 源帧被跳过一次时缩略图跨了 2 帧（高速运动隔帧差异翻倍），
  //       依据 mediaTime 增量识别并放弃判定（只更新基准），不再误判切镜。
  //   逃逸阀 dataset.rifeCutGuard='0'；跨域污染（getImageData 抛 SecurityError）
  //   永久停用（与 RIFE 输入拷贝同口径，不逐帧重试）。
  _rifeSceneCutCheck() {
    this._rifeCutCpuCalls = (this._rifeCutCpuCalls || 0) + 1;
    if (this._rifeCutBlocked) return false;
    try {
      if ((document?.documentElement?.dataset?.rifeCutGuard || '') === '0') return false;
    } catch { return false; }
    const v = this.video;
    if (!v || !v.videoWidth || v.readyState < 2) return false;
    try {
      if (!this._rifeCutCanvas) {
        this._rifeCutCanvas = document.createElement('canvas');
        this._rifeCutCanvas.width = 64;
        this._rifeCutCanvas.height = 36;
        this._rifeCutCtx = this._rifeCutCanvas.getContext('2d', { willReadFrequently: true });
      }
      const ctx = this._rifeCutCtx;
      if (!ctx) return false;
      ctx.drawImage(v, 0, 0, 64, 36);
      const cur = ctx.getImageData(0, 0, 64, 36).data;
      const prev = this._rifeCutPrev;
      const curMt = (typeof this._rifeSrcMt === 'number') ? this._rifeSrcMt : -1;
      const prevMt = (typeof this._rifeCutPrevMt === 'number') ? this._rifeCutPrevMt : -1;
      this._rifeCutPrev = cur;        // 先存档：本帧成为下一轮的比对基准
      this._rifeCutPrevMt = curMt;
      if (!prev) return false;
      // 丢帧守卫：相邻缩略图跨了 >1 个源帧间隔 → 不是相邻帧可比，不能当硬切
      if (curMt >= 0 && prevMt >= 0) {
        const dt = curMt - prevMt;
        const expect = (this._mediaDtMin > 0 ? this._mediaDtMin : 1 / 30) * 1.6;
        if (dt > expect) return false;
      }
      let sum = 0;
      let changed = 0;
      let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
      for (let i = 0; i < cur.length; i += 4) {
        const r1 = prev[i], g1 = prev[i + 1], b1 = prev[i + 2];
        const r2 = cur[i], g2 = cur[i + 1], b2 = cur[i + 2];
        const d = (Math.abs(r2 - r1) + Math.abs(g2 - g1) + Math.abs(b2 - b1)) / 3;
        sum += d;
        if (d > 30) changed++;
        const ya = (77 * r1 + 150 * g1 + 29 * b1) >> 8;
        const yb = (77 * r2 + 150 * g2 + 29 * b2) >> 8;
        sa += ya; sb += yb;
        saa += ya * ya; sbb += yb * yb; sab += ya * yb;
      }
      const n = cur.length / 4;
      const mad = sum / n;
      const ratio = changed / n;
      const va = n * saa - sa * sa;
      const vb = n * sbb - sb * sb;
      const corr = (va > 0 && vb > 0)
        ? (n * sab - sa * sb) / Math.sqrt(va * vb)
        : 0;
      if (mad > 55 && ratio > 0.6 && corr < 0.7) return true;
      return mad > 30 && ratio > 0.5 && corr < 0.55;
    } catch (e) {
      if (!this._rifeCutTaintLogged) {
        this._rifeCutTaintLogged = true;
        this._rifeCutBlocked = true;
        console.info('[HDR Vision] 切镜缩略图回读失败（跨域污染？），切镜保护停用');
      }
      return false;
    }
  }

  // 降级公共路径（reason 已含数值明细，只补输入/降采样/半速上下文）
  _rifeDegrade(fps, budget, mid, reason) {
    this._rifeDegraded = true;
    this._rifeDegradeAt = performance.now();   // 恢复探测冷却基准
    this._rifeDegradeReason = reason;          // 诊断面板展示
    this._rifeMidTex = null;
    this._resetRifePresentationState();      // ★ 2.2.38（P1-D）：同时清 warming 与计时
    this._rifeActiveLogged = false;   // 恢复后可再打一次正向日志
    // ★ 2.2.38（P1-D）：预热超时没有 GPU 耗时样本（mid=0），日志按真实原因分口径，
    //   不再误报「GPU 耗时超标（中位 0.0ms）」。
    const timeout = String(reason || '').indexOf('调优超时') === 0;
    const ctx = ' · 输入 ' + this._rifeTexW + 'x' + this._rifeTexH
      + (this._rifeDownscaleFactor < 1 ? ' · ' + this._rifeTierLabel() + ' 降采样' : ' · 原分辨率')
      + (this._rifeHalfRate ? ' · 半速' : '')
      + ' · srcFps ' + fps + '），降级到帧混合';
    if (timeout) {
      console.warn('[HDR Vision] RIFE 预热未就绪（' + reason + ctx);
    } else {
      console.warn('[HDR Vision] RIFE GPU 耗时超标（中位 ' + mid.toFixed(1)
        + 'ms · ' + reason + ctx);
    }
  }

  _createExternalBindGroup() {
    const externalTexture = this.device.importExternalTexture({
      source: this.video,
    });
    return this.device.createBindGroup({
      layout: this.shared.getExternalLayout(),
      entries: [
        { binding: 0, resource: externalTexture },
        { binding: 1, resource: this.shared.sampler },
        { binding: 2, resource: { buffer: this.uniformBuffer } },
        { binding: 3, resource: this.shared.toneLut.view },
        { binding: 4, resource: this.shared.toneLut.sampler },
        { binding: 5, resource: this._prevFrameView() || this.shared.toneLut.view },
      ],
    });
  }

  // 检测源帧顶部的纯绿填充条（AV1/HEVC 解码器补齐常见），返回应裁掉的源像素行数。
  // 顶部按 1:1 采样、不缩放：整帧缩小会把十几行绿条插值抹平，这里只取顶部 96 行。
  _detectTopGreenBand() {
    const v = this.video;
    if (!v || v.readyState < 2 || !v.videoWidth || !v.videoHeight) return 0;
    try {
      const SAMPLE_H = Math.min(96, v.videoHeight);
      const W = 192;
      if (!this._detectCanvas) this._detectCanvas = document.createElement('canvas');
      if (!this._detectCtx) {
        this._detectCtx = this._detectCanvas.getContext('2d', { willReadFrequently: true });
      }
      if (this._detectCanvas.width !== W || this._detectCanvas.height !== SAMPLE_H) {
        this._detectCanvas.width = W;
        this._detectCanvas.height = SAMPLE_H;
      }
      this._detectCtx.drawImage(v, 0, 0, v.videoWidth, SAMPLE_H, 0, 0, W, SAMPLE_H);
      const d = this._detectCtx.getImageData(0, 0, W, SAMPLE_H).data;
      let rows = 0;
      // 判定用「累加和 × 阈值」，避免每行 3 次除法；40 行是上限，
      // 扫到第 41 行就可以停（再绿也会返回 0，继续扫描纯属浪费）
      const G_MIN = 140 * W, RB_MAX = 100 * W, GAP_MIN = 70 * W;
      for (let y = 0; y < SAMPLE_H && rows <= 40; y++) {
        let r = 0;
        let g = 0;
        let b = 0;
        let i = y * W * 4;
        for (let x = 0; x < W; x++, i += 4) {
          r += d[i]; g += d[i + 1]; b += d[i + 2];
        }
        if (!(g > G_MIN && r < RB_MAX && b < RB_MAX &&
              (g - Math.max(r, b)) > GAP_MIN)) break;
        rows++;
      }
      // 最多认 40 行；超过说明整段画面本来就偏绿，不做处理
      return rows <= 40 ? rows : 0;
    } catch (e) {
      return 0;
    }
  }

  // ★ P2-11：快照按「目标尺寸」绘制，而不是源尺寸。
  //   输出画布本来就是 renderScale / 7680 上限之后的尺寸，先画一张全分辨率
  //   2D 画布再上传纯属浪费：4K 每帧 33MB 的 CPU 画布 + 33MB 纹理上传，
  //   缩小到目标尺寸后只剩 8MB（1080p 目标）。GPU 采样本来就是双线性缩放，
  //   画质不变（renderScale = 1 时目标 = 源，行为与旧版完全一致）。
  _snapshotToCanvas() {
    const v = this.video;
    const w = v.videoWidth;
    const h = v.videoHeight;
    if (!w || !h) throw new Error('snapshot: video size is empty');
    const target = this._getTargetSize();
    // 目标尺寸算不出来（元数据缺失）时退回源尺寸，宁可多占一点都不取帧失败
    const tw = target.width > 0 ? target.width : w;
    const th = target.height > 0 ? target.height : h;
    if (!this._snapshotCanvas) {
      this._snapshotCanvas = document.createElement('canvas');
      this._snapshotCtx = this._snapshotCanvas.getContext('2d', { alpha: false, willReadFrequently: false });
      // ★ 1.2.51：画布收敛后 drawImage 的缩小倍率变大，默认的 low 只有一次双线性，
      //   会把字幕边缘糊成锯齿。snapshot 本来就不是默认路径，这里换高质量缩放。
      if (this._snapshotCtx) this._snapshotCtx.imageSmoothingQuality = 'high';
    }
    if (this._snapshotCanvas.width !== tw || this._snapshotCanvas.height !== th) {
      this._snapshotCanvas.width = tw;
      this._snapshotCanvas.height = th;
    }
    // 跨域/DRM 视频这里会抛 SecurityError，交给上层继续降级
    const cropTop = Math.min(this._cropTopPx || 0, Math.max(0, h - 16));
    if (cropTop > 0) {
      // ★ 源帧顶部带绿色填充条时（AV1/HEVC 解码器补齐），裁掉后再拉伸铺满
      this._snapshotCtx.drawImage(v, 0, cropTop, w, h - cropTop, 0, 0, tw, th);
    } else {
      this._snapshotCtx.drawImage(v, 0, 0, w, h, 0, 0, tw, th);
    }
    return { source: this._snapshotCanvas, w: tw, h: th };
  }

  // ★ 1.2.38：只读诊断快照。不触发渲染、不分配 GPU 对象，
  //   controller 汇总后随 GET_STATUS 回给 popup，让真机问题可自证。
  readDiagnostics() {
    const probe = this.probe || {};
    // ★ 1.2.58：零回调时唯一还能说话的三个数（解码累计、就绪、播放位置）
    //   诊断本身永远不能抛：这里找不到方法就当作「浏览器不提供」，退化成 0。
    const live = typeof this._readLiveQuality === 'function' ? this._readLiveQuality() : null;
    // ★ 1.2.62：补齐行是 external 独有的问题，probe 看不见（它只报 visibleRect），
    //   这里报「实际采样范围被收掉了多少行」，这样绿边有没有被处理掉可自证。
    const pad = typeof this._externalPad === 'function'
      ? this._externalPad()
      : { texH: 0, top: 0, bottom: 0 };
    const configured = this.settings?.capturePath || 'auto';
    let path = 'external';
    let reason = 'zero-copy';
    if (!this.useExternalTexture) {
      path = (this.settings?.capturePath === 'snapshot' || this._autoSnapshot) ? 'snapshot' : 'copy';
      if (configured === 'snapshot') reason = 'user';
      else if (this._autoSnapshot && probe.padded && this.hdrMode === 0) reason = 'padded';
      else if (this._cropTopPx > 0 && this._cropDetected && !this._manualCrop) reason = 'green-band';
      else if (this._manualCrop > 0) reason = 'manual-crop';
      else if (configured === 'copy') reason = 'user';
      else reason = 'fallback';
    }
    return {
      path,
      reason,
      configured,
      padded: !!probe.padded,
      coded: probe.codedWidth ? probe.codedWidth + 'x' + probe.codedHeight : '',
      visible: probe.visibleWidth ? probe.visibleWidth + 'x' + probe.visibleHeight : '',
      // external 补齐：实际被裁掉的源像素行数（0 = 没裁，配合 padProbe 区分「没裁」与「不该裁」）
      extPadTop: pad.top || 0,
      extPadBottom: pad.bottom || 0,
      padProbe: this._padProbeState || 'idle',
      greenRows: this._cropDetected ? (this._cropTopPx || 0) : null,
      // 报真正生效的裁切值：HDR 路径下设置里的 cropTopPx 并不生效。
      manualCrop: Math.round(this._manualCrop || 0),
      hdrMode: this.hdrMode,
      canvas: this.canvasFormat || '',
      // 1.3.2：分层合成的生效层数。配置值与生效值放在一起，
      //   「选了 3 层没变化」才分得清是没生效还是效果太弱。
      layers: Math.round(Number(this.settings?.dualLayer?.layers) || 1),
      layersActive: this.lastUniformDataArray
        ? Math.round(this.lastUniformDataArray[U.dualLayerCount])
        : Math.round(Number(this.settings?.dualLayer?.layers) || 1),
      // ★ 1.2.51：三个尺寸放在一起就能一眼看出「画布是不是白算了」——
      //   正常应该 canvasSize ≈ displaySize × DPR，明显大于 displaySize 就是没收敛。
      srcSize: this.video?.videoWidth ? `${this.video.videoWidth}x${this.video.videoHeight}` : '',
      canvasSize: this.canvas?.width ? `${this.canvas.width}x${this.canvas.height}` : '',
      displaySize: this._displaySize
        ? `${Math.round(this._displaySize.width)}x${Math.round(this._displaySize.height)}`
        : '',
      // 1.2.52：把「为什么没收敛」也报出来。只看 canvasSize 与 displaySize 的比值
      //   无法判断是代码没生效，还是 DPR 让显示所需像素超过了源尺寸。
      dpr: Math.round((this._devicePixelRatio || 1) * 100) / 100,
      sizeCap: Math.round((this._sizeCap || 1) * 1000) / 1000,
      // ★ 1.2.59：每帧 GPU 上传量。路径选择真正的价格标签 —— 4K 下
      //   copy 传源尺寸（66MB）、snapshot 传画布尺寸（24MB）、external 传 0。
      uploadMB: typeof this._estimateUploadMB === 'function' ? this._estimateUploadMB() : 0,
      // ★ 1.2.53：降级状态与回切倒计时（0 = 没在等重试）
      externalFails: this._externalFails || 0,
      retryInSec: this._externalRetryAt
        ? Math.max(0, Math.round((this._externalRetryAt - Date.now()) / 1000))
        : 0,
      // ★ 1.2.53：时序记账。drawn 与 presented 的差值才是「我们少画了几帧」；
      //   只看 fps 分不清是解码没给帧，还是我们没画。
      // ★ 1.2.54：差值只是累计口径（启动阶段 readyState 未就位会漏几帧，之后
      //   不再增长）。是否还在掉队要看 paceDrift —— 每秒少画几帧。
      drawFps: Math.round((this._drawFps || 0) * 10) / 10,   // 真的画出来多少
      cbFps: Math.round((this._cbFps || 0) * 10) / 10,       // 回调给了多少次机会
      framesDrawn: this._framesDrawn || 0,
      cbFrames: this._cbTotal || 0,
      presentedFrames: this._rvfcPresented || 0,             // 仅对照用（可能含重复上屏）
      paceGap: Math.max(0, (this._cbTotal || 0) - (this._framesDrawn || 0)),
      paceDrift: Math.round((this._paceDrift || 0) * 100) / 100,
      // 跳帧原因（累计）。全零 = 每个回调都画出来了。
      skips: { ...(this._skips || {}) },
      renderError: this.renderError || '',
      backoffInSec: this._backoffUntil
        ? Math.max(0, Math.round((this._backoffUntil - Date.now()) / 1000))
        : 0,
      // processingDuration 是「提交解码 → 可呈现」的管线耗时，不是每帧 CPU 成本；
      // 它是流水线深度指标（30fps 下 73ms ≈ 2 帧在途），别当成卡顿证据。
      // ★ 1.2.61：只报 1s 窗口均值 + 峰值。终身均值被一个启动样本污染后
      //   永远不会恢复，会把「沿用期的一次卡顿」显示成「每帧都这么慢」。
      // 只看当前窗口（实时），窗口空时退回上一个完整窗口；终身均值不参与。
      procMs: Math.round((this._procWinCount > 0
        ? this._procWinSum / this._procWinCount
        : (this._procMs || 0)) * 10) / 10,
      procMsMax: Math.round((this._procMsMax || 0) * 10) / 10,
      procSamples: this._procWinCount || 0,
      // ★ 1.2.56：倍速 / 源帧率 / 单帧耗时。有这三个数，「45 fps 正不正常」
      //   就不用再靠猜：应到帧率 = 源帧率 × 倍速，单帧耗时 vs 帧间隔才是余量。
      playbackRate: Math.round((this.video?.playbackRate || 1) * 100) / 100,
      srcFps: this._srcFps || 0,
      renderMs: Math.round((this._renderMs || 0) * 10) / 10,
      renderMsMax: Math.round((this._renderMsMaxWin || 0) * 10) / 10,
      // ★ 2.2.9：HDR 主管线 pass 的 GPU 耗时（timestamp-query 每 4 帧采样一次，
      //   用于归因「HDR 效果 vs RIFE」各自占多少；设备不支持时为 null）
      mainGpuMs: (this._mainGpuTimes && this._mainGpuTimes.length)
        ? Math.round((this._mainGpuTimes.reduce((a, b) => a + b, 0) / this._mainGpuTimes.length) * 10) / 10
        : null,
      mainGpuMsMax: (this._mainGpuTimes && this._mainGpuTimes.length)
        ? Math.round(Math.max(...this._mainGpuTimes) * 10) / 10
        : null,
      mainGpuSamples: (this._mainGpuTimes && this._mainGpuTimes.length) || 0,
      frameBudgetMs: this._cbFps > 0
        ? Math.round((1000 / this._cbFps) * 10) / 10
        : 0,
      // ★ 1.2.57：浏览器侧丢帧。dropFps>0 = 解码了没上屏；decodedFps 低于应到
      //   帧率 = 解码器自己跳帧。两者都解释「为什么回调率不到 源×倍速」。
      dropFps: Math.round((this._dropFps || 0) * 10) / 10,
      decodedFps: Math.round((this._decodedFps || 0) * 10) / 10,
      droppedFrames: this._droppedTotal || 0,
      decodedFrames: this._decodedTotal || 0,
      paused: !!this.video?.paused,
      // ★ 1.2.58：区分「视频在播但没帧」与「视频压根没开始播」。
      //   零回调时这三项是唯一的证词：解码累计在涨说明解出来了没上屏，
      //   就绪 <2 说明解码器还没出首帧，currentTime 不动说明根本没在播。
      readyState: this.video?.readyState || 0,
      currentTime: Math.round((this.video?.currentTime || 0) * 10) / 10,
      isRendering: !!this.isRendering,
      liveDecoded: live ? live.total : 0,
      liveDropped: live ? live.dropped : 0,
      cbErrors: this._cbErrors || 0,
      failed: !!this.failed,
      destroyed: !!this.destroyed,
      tainted: !!this.tainted,
      drm: !!this.drmProtected,
      // ★ 阶段 2：自动降档状态诊断
      autoDegrade: this._autoDegradeLevel > 0
        ? { level: this._autoDegradeLevel, renderScale: this.settings?.renderScale, dualLayer: this.settings?.dualLayer?.enabled, deband: this.settings?.deband?.enabled, sharpen: this.settings?.sharpen?.enabled }
        : null,
      // ★ 阶段 4：RIFE 帧插值生效状态（诊断面板直接看「生效/降级+原因/GPU耗时」）
      rife: (() => {
        const mode = Number(this.settings?.frameInterpolation) || 0;
        if (mode === 0) return { mode: 'off' };
        if (mode === 1) return { mode: 'blend' };
        // ★ 2.2.14（C3）：诊断补全 —— 适配器/特性、tier、占空比、输入路径与耗时、
        //   submit 计数、调优命中。VM 单测里 this 只有最小字段，全部防御式取值。
        const shared = this.shared || null;
        const dev = this.device || null;
        const devInfo = (dev && dev.__hdrAdapterInfo) || (shared && shared.adapterInfo) || null;
        const adapter = devInfo
          ? (devInfo.description || [devInfo.vendor, devInfo.architecture, devInfo.device]
            .filter(Boolean).join(' '))
          : '';
        const features = [];
        try {
          const fs = dev && dev.features;
          if (fs && typeof fs.has === 'function') {
            for (const name of ['shader-f16', 'subgroups', 'timestamp-query']) {
              if (fs.has(name)) features.push(name);
            }
          }
        } catch { /* ignore */ }
        const inTimes = this._rifeInTimes || [];
        const cpuTimes = this._rifeInputCpuTimes || [];
        const avgOf = (arr) => arr.reduce((a, b) => a + b, 0) / arr.length;
        const rtInfo = (() => {
          try {
            const R = globalThis.HdrRife;
            if (dev && R && typeof R.getRuntimeInfo === 'function') {
              return R.getRuntimeInfo(dev, this._rifeTexW, this._rifeTexH) || null;
            }
          } catch { /* ignore */ }
          return null;
        })();
        const st = rtInfo && rtInfo.stats;
        const ti = rtInfo && rtInfo.tune;
        // ★ 2.2.36（P0-A）：绘制节奏统计（trace 为观测 ground truth；纯 stub 上方法可能不存在）
        const ds = (typeof this._rifeDrawStats === 'function')
          ? this._rifeDrawStats()
          : { drawFps: null, midShare: null };
        const extra = {
          adapter: adapter || null,
          // ★ 2.2.36（P0-A）：miss / 绘制节奏 / 锁存诊断（替代画布读回，探针直接消费）
          miss: this._rifeMissMid || 0,
          missSrc: this._rifeMissSrc || 0,
          missCut: this._rifeMissCut || 0,
          missBurst: this._rifeMissBurstCount || 0,
          missWin: (this._rifeMissWinTimes || []).length,
          drawFps: ds.drawFps,
          midShare: ds.midShare,
          starved: !!this._rifeSlotStarved,
          latched: !!this._rifeTierLatchedByMiss,
          idle: (typeof this._rifeMediaIdle === 'function') ? this._rifeMediaIdle() : null,
          pausedDraws: this._rifePausedDraws || 0,
          // ★ 2026-12-23（P0-A/B）：倍率播放口径（壁钟源帧率）与可见性挂起/停摆诊断
          rate: (typeof this._rifePlaybackRate === 'function') ? this._rifePlaybackRate() : null,
          wallSrcFps: (typeof this._rifeWallSrcFps === 'function')
            ? Math.round((this._rifeWallSrcFps() || 0) * 10) / 10 : null,
          hidden: (typeof this._rifeDisplayHidden === 'function') ? this._rifeDisplayHidden() : null,
          stalled: (typeof this._rifePresentStalled === 'function' && typeof performance !== 'undefined')
            ? this._rifePresentStalled(performance.now()) : null,
          stallSuspended: !!this._rifeStallSuspended,   // ★ 2026-12-25：持续停摆挂起态（诊断）
          seeking: !!this._rifeSeeking,                 // ★ 2026-12-25：seek 冻结态（诊断）
          hiddenAt: this._rifeHiddenAt || 0,
          // ★ 2026-12-24：时基槽位规划诊断
          timePlan: !!this._rifeTimePlanActive,
          outMediaFps: (typeof this._rifePlaybackRate === 'function' && this._rifePlaybackRate() > 0
            && (this._rifeOutFps || 0) > 0)
            ? Math.round((this._rifeOutFps / this._rifePlaybackRate()) * 10) / 10 : null,
          prevMt: (typeof this._rifePrevMt === 'number' && this._rifePrevMt >= 0)
            ? Math.round(this._rifePrevMt * 1000) / 1000 : null,
          anchorMt: (this._rifeOutAnchorMt > 0) ? Math.round(this._rifeOutAnchorMt * 1000) / 1000 : null,
          missLate: this._rifeMissLate || 0,
          queueDepth: Math.max(0, ((this._rifeSlots || []).length) - (this._rifeSlotIdx || 0)),
          lead: this._rifeLeadCount || 0,
          leadActive: this._rifeLeadUntil > 0,
          trace: (ds && typeof this._rifeTraceEnabled === 'function' && this._rifeTraceEnabled())
            ? (typeof this._rifeTraceSnapshot === 'function' ? this._rifeTraceSnapshot() : [])
            : null,
          features,
          tier: this._rifeTierIdx || 0,
          // ★ 2.2.26：切镜保护命中次数（面板可观测该特性是否生效）
          cutCount: this._rifeCutCount || 0,
          // ★ 2026-12-23：切镜异步路径状态（1=GPU 就绪 / 0=初始化中 / -1=失败已回退 CPU）
          cutGpu: this._rifeCutGpu ? 1 : (this._rifeCutGpuFailed ? -1 : 0),
          cutGpuSubmits: this._rifeCutGpuSubmits || 0,
          cutGpuLastMs: this._rifeCutGpuLastMs || 0,
          cutGpuMaxMs: this._rifeCutGpuMaxMs || 0,
          cutGpuNoSlot: this._rifeCutGpuNoSlot || 0,
          cutCpuCalls: this._rifeCutCpuCalls || 0,
          cutLate: this._rifeCutLate || 0,
          halfRate: !!this._rifeHalfRate,
          duty: typeof this._rifeDutyPct === 'number' ? this._rifeDutyPct : null,
          input: this._rifeInputPath || null,
          inputMs: inTimes.length ? Math.round(avgOf(inTimes) * 100) / 100 : null,
          inputCpuMs: cpuTimes.length ? Math.round(avgOf(cpuTimes) * 1000) / 1000 : null,
          submits: {
            rife: st ? st.submits : null,
            pairs: st ? st.pairs : null,
            phases: st ? st.phases : null,
            perPair: st && st.pairs ? Math.round((st.submits / st.pairs) * 10) / 10 : null,
            input: this._rifeInputSubmits || 0,
            inputFrames: this._rifeInputFrames || 0,
          },
          tune: ti ? { status: ti.status, desc: ti.desc || '', ms: ti.ms == null ? null : ti.ms } : null,
        };
        if (this._rifeSlotStarved) {
          // ★ 2.2.36（P0-C）：原画档槽位持续缺席 → 停插帧保源帧节奏（sticky 至 reset）
          return { mode: 'rife', status: 'starved', reason: '槽位持续缺席（原画档停插帧，保持源帧节奏）', ...extra };
        }
        if (this._rifeDegraded) {
          return { mode: 'rife', status: 'degraded', reason: this._rifeDegradeReason || '未知', ...extra };
        }
        const times = this._rifeGpuTimes || [];
        return {
          mode: 'rife',
          // ★ 2026-12-25（P1 遗留）：上限自动关闭（源帧率 ≥ 上限不插帧）时 status 报 'capped'，
          //   不再误报 'warming'（同 payload 里 warming:false 自相矛盾；探针/门禁据 status
          //   判进场会空等 40s）。面板另有 capped 覆盖文案，优先级不变。
          status: this._rifeFpsCapped ? 'capped' : (times.length ? 'active' : 'warming'),
          ...extra,
          // ★ 2.1：帧率上限生效时诊断面板显示实测源帧率，便于确认跳过原因
          capped: this._rifeFpsCapped ? (this._rifeCapFps || this._srcFps) : null,
          // ★ 2.2.8：倍率 / 有效倍率 / 实际输出目标帧率 / 当前 pair 相位数 / 迟到槽
          mul: Number(this.settings?.rifeMultiplier) || 2,
          effMul: this._rifeEffMul ? Math.round(this._rifeEffMul * 100) / 100 : 1,
          outFps: this._rifeOutFps ? Math.round(this._rifeOutFps * 10) / 10 : null,
          phases: (this._rifeMidTexs && this._rifeMidTexs.length) || 0,
          lateSlots: this._rifeLateSlots || 0,
          // ★ 2.2.9：实测呈现帧率 / 输出是否被呈现帧率钳制 / 暂挂状态
          presentFps: this._presentFps ? Math.round(this._presentFps * 10) / 10 : null,
          clamped: !!this._rifePresentClamped,
          aligned: !!this._rifePresentAligned,
          paused: !!this._rifePresentPaused,
          // ★ 2.1：降采样生效时诊断面板标注输入分辨率，便于确认开关真的作用了
          // ★ 2.2.26：标签按档位内容尺寸（原分辨率/720p/480p/360p），不再写死 720p
          //   （typeof 防御：诊断提取块在纯对象 stub 上执行时方法不存在）
          downscale: this._rifeDownscaleFactor < 1
            ? (typeof this._rifeTierLabel === 'function' ? this._rifeTierLabel() : '720p')
            : null,
          gpuMs: times.length ? Math.round((times.reduce((a, b) => a + b, 0) / times.length) * 10) / 10 : null,
          gpuMsMax: times.length ? Math.round(Math.max(...times) * 10) / 10 : null,
          samples: times.length,
          // ★ 2.2.35：绘制计数（mid 上屏 vs 源帧兜底）
          drawMid: this._rifeDrawMidCount || 0,
          drawSrc: this._rifeDrawSrcCount || 0,
          // ★ 2.2.35：呈现门控诊断（哪个闸挡住了绘制）
          warming: !!this._rifeWarming,
          presentActive: (() => { try { return this._rifePresentActive(); } catch { return null; } })(),
        };
      })(),
    };
  }

  // ★ P2-11：本渲染器会占用的视频纹理字节数（用于 manager 侧预算准入）。
  //   external 路径的纹理由浏览器管理，不计入；快照按目标尺寸，直拷按源尺寸。
  estimateTextureBytes() {
    if (this.useExternalTexture) return 0;
    const bytesPerPixel = this.hdrMode > 0 ? 8 : 4;
    const wantSnapshot = this.settings?.capturePath === 'snapshot' || this._autoSnapshot === true;
    if (wantSnapshot) {
      const { width, height } = this._getTargetSize();
      if (width > 0 && height > 0) return width * height * bytesPerPixel;
    }
    const w = this.video?.videoWidth || 0;
    const h = this.video?.videoHeight || 0;
    return w * h * bytesPerPixel;
  }

  // ★ 1.2.59：每帧上传量（MB）。三条路径的 GPU 成本差异几乎全在这一个数上：
  //   external 零拷贝 = 0；snapshot 传的是「已缩到画布尺寸」的纹理；
  //   copy 传的是「源尺寸」纹理 —— 源远大于画布时，直拷反而最贵。
  //   4K 实测：snapshot 24MB/帧 → 管线 207ms；copy 66MB/帧 → 315ms。
  //   界面上只写「直拷纹理，不做 2D 快照」，听起来更直接，实际是 2.7 倍带宽。
  _estimateUploadMB() {
    if (this.useExternalTexture) return 0;
    const wantSnapshot = this.settings?.capturePath === 'snapshot' || this._autoSnapshot === true;
    if (wantSnapshot) {
      const { width, height } = this._getTargetSize();
      if (!(width > 0 && height > 0)) return 0;
      // 快照纹理固定 rgba8unorm（2D canvas 是 8bit）
      return Math.round((width * height * 4 / 1048576) * 10) / 10;
    }
    const { width: srcW, height: srcH } = this._sourceSize();
    if (!(srcW > 0 && srcH > 0)) return 0;
    const bytesPerPixel = this.hdrMode > 0 ? 8 : 4;
    return Math.round((srcW * srcH * bytesPerPixel / 1048576) * 10) / 10;
  }

  // ★ 阶段 4：RIFE 中间帧绑定组（binding 0 = rifeMidTex）
  _createRifeBindGroup() {
    if (!this._rifeMidTex) return null;
    const w = this._rifeMidW;
    const h = this._rifeMidH;
    if (!w || !h) return null;
    // 复用绑定组：尺寸与**纹理身份**都必须一致 —— 设备重建/尺寸变化后
    //   mid 是同尺寸的新纹理时，旧的 view 已悬垂（尺寸键单独判断不出来）。
    if (!this._rifeBindGroup || this._rifeBindGroupTex !== this._rifeMidTex ||
        this._rifeBindGroupTexW !== w || this._rifeBindGroupTexH !== h) {
      this._rifeBindGroup = this.device.createBindGroup({
        layout: this.shared.getCopyLayout(),
        entries: [
          { binding: 0, resource: this._rifeMidTex.createView() },
          { binding: 1, resource: this.shared.sampler },
          { binding: 2, resource: { buffer: this.uniformBuffer } },
          { binding: 3, resource: this.shared.toneLut.view },
          { binding: 4, resource: this.shared.toneLut.sampler },
          { binding: 5, resource: this._prevFrameView() || this.shared.toneLut.view },
        ],
      });
      this._rifeBindGroupTex = this._rifeMidTex;
      this._rifeBindGroupTexW = w;
      this._rifeBindGroupTexH = h;
    }
    return this._rifeBindGroup;
  }

  // ★ 2.2.7：延迟源帧绑定组；★ 2.2.8：接受任意 RIFE 纹理（源帧/多相位 mid），
  //   按纹理身份小缓存 —— 呈现槽位会在源帧与多张 mid 之间交替，单槽每帧重建。
  _createRifeSrcBindGroup(tex) {
    const t = tex || this._rifePrevTex;
    if (!t) return null;
    const w = this._rifeTexW;
    const h = this._rifeTexH;
    if (!w || !h) return null;
    if (!Array.isArray(this._rifeBgCache)) this._rifeBgCache = [];
    for (const e of this._rifeBgCache) {
      if (e.tex === t && e.w === w && e.h === h) return e.bg;
    }
    const bg = this.device.createBindGroup({
      layout: this.shared.getCopyLayout(),
      entries: [
        { binding: 0, resource: t.createView() },
        { binding: 1, resource: this.shared.sampler },
        { binding: 2, resource: { buffer: this.uniformBuffer } },
        { binding: 3, resource: this.shared.toneLut.view },
        { binding: 4, resource: this.shared.toneLut.sampler },
        { binding: 5, resource: this._prevFrameView() || this.shared.toneLut.view },
      ],
    });
    this._rifeBgCache.push({ tex: t, w, h, bg });
    if (this._rifeBgCache.length > 8) this._rifeBgCache.shift();
    this._rifeSrcBindGroup = bg;
    this._rifeSrcBindGroupTex = t;
    this._rifeSrcBindGroupW = w;
    this._rifeSrcBindGroupH = h;
    return bg;
  }

  // ★ 真机诊断：把任意纹理读回并贴成页面右下角 img（bpr 按 256 对齐，
  //   按行切片）。label 决定边框颜色：red = mid，blue = RIFE 输入。
  _dumpTex(tex, w, h, border) {
    if (!tex || !w || !h) return;
    const dw = w, dh = h;
    const bpr = Math.ceil(dw * 4 / 256) * 256;
    const staging = this.device.createBuffer({
      size: bpr * dh,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const enc = this.device.createCommandEncoder();
    enc.copyTextureToBuffer(
      { texture: tex },
      { buffer: staging, bytesPerRow: bpr },
      [dw, dh]
    );
    this.device.queue.submit([enc.finish()]);
    staging.mapAsync(GPUMapMode.READ).then(() => {
      const src = new Uint8Array(staging.getMappedRange().slice(0));
      staging.unmap(); staging.destroy();
      const rgba = new Uint8ClampedArray(dw * dh * 4);
      for (let y = 0; y < dh; y++) {
        rgba.set(src.subarray(y * bpr, y * bpr + dw * 4), y * dw * 4);
      }
      const cv = document.createElement('canvas');
      cv.width = dw; cv.height = dh;
      cv.getContext('2d').putImageData(new ImageData(rgba, dw, dh), 0, 0);
      const img = document.createElement('img');
      img.src = cv.toDataURL('image/png');
      // 红框（mid）靠右、蓝框（输入）在其左侧 —— 并排不重叠
      const side = border === 'red' ? 0 : 340;
      img.style.cssText = 'position:fixed;right:' + side + 'px;bottom:0;width:320px;border:2px solid ' + border + ';z-index:2147483647';
      document.body.appendChild(img);
      console.info('[HDR Vision] 纹理已转储（' + border + '框，尺寸 ' + dw + 'x' + dh + '）');
    }).catch(() => { try { staging.destroy(); } catch {} });
  }

  _createCopyBindGroup(kind) {
    const canvasSource = this.nijiLucidCanvas;
    let source;
    let srcW;
    let srcH;
    if (canvasSource) {
      source = canvasSource;
      srcW = canvasSource.width;
      srcH = canvasSource.height;
    } else if (kind === 'canvas') {
      const snap = this._snapshotToCanvas();
      source = snap.source;
      srcW = snap.w;
      srcH = snap.h;
    } else {
      source = this.video;
      srcW = this.video.videoWidth;
      srcH = this.video.videoHeight;
    }
    if (!srcW || !srcH) throw new Error('copy path: source size is empty');

    // HDR 源优先用 rgba16float 承接，保住 10bit 精度（避免 PQ 信号量化成 8bit 产生色带）
    const preferred = this.hdrMode > 0 ? 'rgba16float' : 'rgba8unorm';
    const formats = this._copyFormatLocked
      ? [this._copyFormatLocked]
      : (preferred === 'rgba8unorm' ? ['rgba8unorm'] : ['rgba16float', 'rgba8unorm']);

    let lastErr = null;
    for (const fmt of formats) {
      try {
        this._ensureVideoTexture(srcW, srcH, fmt);
        this.device.queue.copyExternalImageToTexture(
          { source, flipY: false, premultipliedAlpha: false },
          { texture: this.videoTexture, premultipliedAlpha: false },
          [srcW, srcH]
        );
        this._copyFormatLocked = fmt;
        // ★ 1.2.51：记住这张纹理是「已缩到目标尺寸的 2D 快照」还是「源尺寸直拷」。
        //   shader 的缩小倍率必须按纹理实际尺寸算，否则快照路径会被二次模糊。
        this._texUsesTarget = (kind === 'canvas' && !canvasSource);
        // ★ 纹理与 uniform 缓冲不变时复用绑定组，避免每帧新建 GPU 对象
        if (!this._copyBindGroup || this._copyBindGroupTexture !== this.videoTexture) {
          this._copyBindGroup = this.device.createBindGroup({
            layout: this.shared.getCopyLayout(),
            entries: [
              { binding: 0, resource: this.videoTexture.createView() },
              { binding: 1, resource: this.shared.sampler },
              { binding: 2, resource: { buffer: this.uniformBuffer } },
              { binding: 3, resource: this.shared.toneLut.view },
              { binding: 4, resource: this.shared.toneLut.sampler },
              { binding: 5, resource: this._prevFrameView() || this.shared.toneLut.view },
            ],
          });
          this._copyBindGroupTexture = this.videoTexture;
        }
        return this._copyBindGroup;
      } catch (e) {
        lastErr = e;
        if (this.videoTexture) {
          try { this.videoTexture.destroy(); } catch {}
          this.videoTexture = null;
          this._videoTextureW = 0;
          this._videoTextureH = 0;
          this._videoTextureFormat = null;
          this._copyBindGroup = null;
          this._copyBindGroupTexture = null;
        }
      }
    }
    throw lastErr || new Error('copy path failed');
  }

  _degradeToCopyPath(err) {
    if (!this.useExternalTexture) return;
    this.useExternalTexture = false;
    this.bindGroupLayout = this.shared.getCopyLayout();
    // ★ 1.2.53：一次异常只降级一段时间，不再永久。退避按连续失败次数翻倍。
    this._externalFails++;
    const wait = Math.min(
      EXTERNAL_RETRY_BASE_MS * Math.pow(2, this._externalRetryCount),
      EXTERNAL_RETRY_MAX_MS
    );
    this._externalRetryCount++;
    this._externalRetryAt = Date.now() + wait;
    console.warn(
      '[HDR Vision] importExternalTexture 失败，已降级到 copy 路径（' +
      Math.round(wait / 1000) + 's 后重试零拷贝）:',
      err && err.message ? err.message : err
    );
    this._configureCanvas();
    // 路径变了，补齐修正是否适用也变了：必须重算采样窗，不能只刷 uniform。
    this._updateCanvasSize();
  }

  // ★ 1.2.53：到点回切零拷贝。条件不满足时静默放弃，正常路径只多两次比较。
  //   三种情况不抢回：用户显式选了 copy/snapshot、源本身要求快照（补齐帧）、还没到点。
  _maybeRestoreExternal() {
    if (this.useExternalTexture) return false;
    if (!this._externalRetryAt || Date.now() < this._externalRetryAt) return false;
    // 到点先清标记：不管这次成不成，都不要每帧重复尝试
    this._externalRetryAt = 0;
    // 设备/上下文已失效时重配只会抛错，等渲染器自己重建
    if (!this.device || !this.context) return false;

    const configured = this.settings?.capturePath || 'auto';
    if (configured === 'copy' || configured === 'snapshot') return false;
    // 补齐帧走 external 会把填充行读进来（绿边），这种源本来就该留在 snapshot
    if (this._resolveCaptureMode().useExternal !== true) return false;

    this.useExternalTexture = true;
    this.bindGroupLayout = this.shared.getExternalLayout();
    this._resetCopyTarget();
    if (this.videoTexture) {
      try { this.videoTexture.destroy(); } catch {}
      this.videoTexture = null;
      this._videoTextureW = 0;
      this._videoTextureH = 0;
      this._videoTextureFormat = null;
    }
    this._configureCanvas();
    // 回切后 external 可能带补齐行，采样窗必须按新路径重算。
    this._updateCanvasSize();
    console.info('[HDR Vision] 重试零拷贝取帧（external）');
    return true;
  }

  // ★ 1.2.53：把 rVFC 的 metadata 记成几个标量。
  //   presentedFrames 是元素级累计值，必须记基线才能和「我们画了几帧」相比。
  _noteFrameMetadata(meta, now) {
    if (meta) {
      const presented = typeof meta.presentedFrames === 'number' ? meta.presentedFrames : 0;
      // ★ 1.2.54：基线取「首帧 - 1」，让第一帧也计入相对增量。
      //   否则每次会话都会少算 1 帧，presented 永远比 drawn 小 1，
      //   在速率差上表现为恒定的负偏置（30fps 下 -0.33 帧/秒）。
      if (this._rvfcBaseline < 0) this._rvfcBaseline = presented > 0 ? presented - 1 : 0;
      this._rvfcPresented = Math.max(0, presented - this._rvfcBaseline);

      const pd = meta.processingDuration;
      if (typeof pd === 'number' && isFinite(pd) && pd >= 0) {
        this._procSum += pd;
        this._procCount++;
        this._procWinSum += pd;
        this._procWinCount++;
        if (pd > this._procWinMax) this._procWinMax = pd;
      }

      // ★ 1.2.56：源帧率用 mediaTime 的最小正差值估 —— 我们的丢帧只会让差值变成
      //   2/fps、3/fps，最小值仍指向真实帧间隔；seek / 循环回绕会给出巨大跳变，
      //   直接丢掉。上限 250ms 排除 1~3fps 的幻灯片式内容。
      // ★ 2026-12-25（seek/起播抖动第二轮）：噪声差值剔除 —— seek 落点误差 / 时间戳精度 /
      //   重复回调会给出远小于一帧的正差值（如 0.002–0.012s）；min 口径会把它当帧间隔，
      //   源帧率瞬间虚高数倍 → 帧率上限误关闭 / RIFE 目标重排 → 拖动或起播后抖动 1s+。
      //   以已知帧间隔参考 ref（当前窗口最小值与上一窗口参考值取较小；参考跨窗口保留）
      //   为基准：d < 0.45×ref 先当噪声丢弃；连续 3 帧都这么小则视为源真实提帧（接受）。
      const mt = typeof meta.mediaTime === 'number' && isFinite(meta.mediaTime)
        ? meta.mediaTime : -1;
      if (mt >= 0) {
        if (this._lastMediaTime >= 0) {
          const d = mt - this._lastMediaTime;
          const ref = Math.min(
            this._mediaDtMin > 0 ? this._mediaDtMin : Infinity,
            this._mediaDtRef > 0 ? this._mediaDtRef : Infinity,
          );
          const tooSmall = Number.isFinite(ref) && d > 0.001 && d < ref * 0.45;
          if (tooSmall && (this._dtSmallRejects || 0) < 2) {
            this._dtSmallRejects = (this._dtSmallRejects || 0) + 1;
          } else if (d > 0.001 && d < 0.25) {
            this._dtSmallRejects = 0;
            this._mediaSamples = (this._mediaSamples || 0) + 1;
            if (!this._mediaDtMin || d < this._mediaDtMin) this._mediaDtMin = d;
          } else {
            this._dtSmallRejects = 0;
          }
        }
        this._lastMediaTime = mt;
      }
    }

    const t = typeof now === 'number' ? now : 0;
    if (t <= 0) return;

    // ★ 1.2.55：分母必须是「回调次数」，不是 presentedFrames。
    //   presented 可能包含非回调呈现（同一帧重复上屏、元素不可见期间的呈现），
    //   拿它当分母会凭空算出掉队 —— 上一版就是这么误报的。
    this._cbTotal++;
    if (!this._fpsWindowStart) {
      this._fpsWindowStart = t;
      this._fpsWindowCount = 0;
      this._winDrawn0 = this._framesDrawn || 0;
      this._winPresented0 = this._rvfcPresented;
    }
    this._fpsWindowCount++;
    const dt = t - this._fpsWindowStart;
    if (dt >= 1000) {
      this._syncPlaybackQuality(dt);
      this._syncAutoTuneEvidence(t, dt);
      this._syncNoiseProbe(t, dt);
      this._cbFps = (this._fpsWindowCount * 1000) / dt;
      this._drawFps = (((this._framesDrawn || 0) - this._winDrawn0) * 1000) / dt;
      // ★ 1.2.56 / 2026-12-23（P0-A）：源帧率按窗口内的最小媒体差值换算，过一个窗口重采；
      //   若新值明显偏低且恰为旧稳定值的整数倍（丢帧：2–8×），连续 3 窗口确认后才改，
      //   避免倍率播放丢帧时源帧率在 30↔15 间跳变导致 RIFE 目标反复重排。
      let srcFps = this._mediaDtMin > 0 ? Math.round(1 / this._mediaDtMin) : 0;
      // ★ 2026-12-25：本窗口没有有效样本（刚 seek/恢复重置了采样）→ 沿用上一稳定值，
      //   不能把 _srcFps 清零（清零会让目标/上限闸门失效 1s）
      if (!(srcFps > 0)) srcFps = this._srcFps || 0;
      if (srcFps > 0 && this._srcFps > 0 && srcFps < this._srcFps) {
        const ratio = this._srcFps / srcFps;
        const rk = Math.round(ratio);
        if (rk >= 2 && rk <= 8 && Math.abs(ratio - rk) <= 0.15) {
          this._srcRateGuardCount = (this._srcRateGuardCount || 0) + 1;
          if (this._srcRateGuardCount < 3) srcFps = this._srcFps;
        } else {
          this._srcRateGuardCount = 0;
        }
      } else {
        this._srcRateGuardCount = 0;
      }
      this._srcFps = srcFps;
      // ★ 2026-12-25：下一窗口的噪声剔除参考 = 稳定帧间隔（不用窗口最小差值：
      //   丢帧窗口的最小差值可能是 2–3 帧间隔，会把后续正常帧误当噪声）
      this._mediaDtRef = this._srcFps > 0 ? 1 / this._srcFps : (this._mediaDtMin || 0);
      this._dtSmallRejects = 0;
      this._mediaDtMin = 0;
      this._renderMs = this._renderMsCount > 0 ? this._renderMsSum / this._renderMsCount : 0;
      this._renderMsMaxWin = this._renderMsMax;
      this._renderMsSum = 0;
      this._renderMsCount = 0;
      this._renderMsMax = 0;
      // ★ 1.2.61：管线均值同样按窗口轮转，终身均值只留作兜底
      this._procMs = this._procWinCount > 0 ? this._procWinSum / this._procWinCount : 0;
      this._procMsMax = this._procWinMax;
      this._procWinSum = 0;
      this._procWinCount = 0;
      this._procWinMax = 0;
      this._fpsWindowStart = t;
      this._fpsWindowCount = 0;
      this._winDrawn0 = this._framesDrawn || 0;
      this._winPresented0 = this._rvfcPresented;
      // ★ 阶段 2：窗口均值算完后判定降档（5s 预热 + 预算 60%/35% 迟滞）
      this._checkAutoDegrade(t);
    }

    // ★ 1.2.54/1.2.55：落后速率（帧/秒）。口径是「回调数 − 实画数」：
    //   每次回调都是一次绘制机会，没画出来就是漏了一帧，与 presented 无关。
    if (!this._paceWindowStart) {
      this._beginPaceWindow(t);
      return;
    }
    const pdt = t - this._paceWindowStart;
    if (pdt >= PACE_WINDOW_MS) {
      if (pdt > PACE_WINDOW_MAX_GAP_MS) {
        this._paceLast = null;      // 中途断过，样本作废
        this._beginPaceWindow(t);
        return;
      }
      const dCb = this._cbTotal - this._paceCb0;
      const dDrawn = (this._framesDrawn || 0) - this._paceDrawn0;
      const inst = ((dCb - dDrawn) * 1000) / pdt;
      // ★ 只有连续两个窗口都在掉队才算数：取本窗口与上一窗口的较小值。
      //   单窗口 ±1 帧的整数抖动（0.5 帧/秒）因此不可能触发告警，
      //   而真掉队会在 2~4s 内稳定显现；一旦跟上又立刻归零。
      this._paceDrift = typeof this._paceLast === 'number'
        ? Math.min(inst, this._paceLast)
        : 0;
      this._paceLast = inst;
      this._beginPaceWindow(t);
    }
  }

  // 采样点固定在「本帧绘制之前」，两次采样之间的口径因此一致，
  // 不会因为我们自己少记了一帧而引入固定偏置。
  _beginPaceWindow(t) {
    this._paceWindowStart = t;
    this._pacePresented0 = this._rvfcPresented;   // 只用于诊断对照，不参与判定
    this._paceCb0 = this._cbTotal;
    this._paceDrawn0 = this._framesDrawn || 0;
  }

  // ★ 1.2.56：只统计真的画出来的帧。跳过路径通常 <0.05ms，混进来会把均值拉低，
  //   反而掩盖 GPU 背压（getCurrentTexture 在队列满时会等，这段等待必须算进去）。
  _recordRenderCost(ms) {
    if (!(ms >= 0)) return;
    this._renderMsSum += ms;
    this._renderMsCount++;
    if (ms > this._renderMsMax) this._renderMsMax = ms;
  }

  // ★ 阶段 2：弱机自适应降档判定。每个 1s 窗口算完后调用一次。
  //   预算 = 帧间隔（1000/cbFps）。超预算 60% 连续 3 窗 → 退让一级；
  //   低于 35% 连续 10 窗 → 回升一级。2s 冷却防抖，5s 预热跳过起播。
  _checkAutoDegrade(t) {
    // 开关：关掉即纯用户手动
    if (this.settings?.performance?.autoDegrade === false) return;
    // 首次调用记录起播时间
    if (!this._autoDegradeStartAt) this._autoDegradeStartAt = t;
    // 5s 预热：起播初期的管线编译/缓存预热不判死刑
    if (t - this._autoDegradeStartAt < 5000) return;
    // 预算：帧间隔（ms）。cbFps=0（还没收到回调）不判
    const budget = this._cbFps > 0 ? 1000 / this._cbFps : 0;
    if (budget <= 0 || this._renderMs <= 0) return;
    const now = Date.now();
    // 冷却：上次动作 2s 内不再动
    if (now - this._autoDegradeLastActionAt < 2000) return;

    if (this._renderMs > budget * 0.6) {
      this._autoDegradeOverBudget++;
      this._autoDegradeUnderBudget = 0;
      if (this._autoDegradeOverBudget >= 3 && this._autoDegradeLevel < 5) {
        this._autoDegradeLastActionAt = now;
        this._autoDegradeOverBudget = 0;
        this._applyDegradeLevel(this._autoDegradeLevel + 1);
      }
    } else if (this._renderMs < budget * 0.35) {
      this._autoDegradeUnderBudget++;
      this._autoDegradeOverBudget = 0;
      if (this._autoDegradeUnderBudget >= 10 && this._autoDegradeLevel > 0) {
        this._autoDegradeLastActionAt = now;
        this._autoDegradeUnderBudget = 0;
        this._applyDegradeLevel(this._autoDegradeLevel - 1);
      }
    } else {
      // 中间区间：两个计数都清零（避免边界抖动累积）
      this._autoDegradeOverBudget = 0;
      this._autoDegradeUnderBudget = 0;
    }
  }

  // ★ 阶段 2：应用/撤销降档。level 0 = 无降档（恢复用户原值）。
  //   首次降档时浅拷贝 settings（避免修改共享对象），降档字段改在拷贝上。
  //   改完触发 _updateCanvasSize + _updateUniformBuffer 让改动生效。
  _applyDegradeLevel(level) {
    // 首次降档：备份原 settings 并换成浅拷贝
    if (level > 0 && !this._autoDegradeOriginalSettings) {
      const s = this.settings;
      this._autoDegradeOriginalSettings = {
        renderScale: s.renderScale,
        dualLayer: { ...s.dualLayer },
        deband: { ...s.deband },
        sharpen: { ...s.sharpen },
      };
      // 浅拷贝 settings（嵌套对象也拷贝，避免修改共享引用）
      this.settings = {
        ...s,
        dualLayer: { ...s.dualLayer },
        deband: { ...s.deband },
        sharpen: { ...s.sharpen },
      };
    }
    // 恢复到 level 0：还原原 settings
    if (level === 0 && this._autoDegradeOriginalSettings) {
      const orig = this._autoDegradeOriginalSettings;
      const s = this.settings;
      this.settings = {
        ...s,
        renderScale: orig.renderScale,
        dualLayer: { ...orig.dualLayer },
        deband: { ...orig.deband },
        sharpen: { ...orig.sharpen },
      };
      this._autoDegradeOriginalSettings = null;
      this._autoDegradeLevel = 0;
      console.info('[HDR Vision] 自动降档恢复：renderScale=' + orig.renderScale
        + ' 双层=' + orig.dualLayer.enabled + ' deband=' + orig.deband.enabled
        + ' CAS=' + orig.sharpen.enabled);
      this._updateCanvasSize();
      this._updateUniformBuffer(true);
      return;
    }
    // 应用降档字段
    const s = this.settings;
    if (level >= 1) s.renderScale = Math.min(s.renderScale, 0.85);
    if (level >= 2) s.renderScale = Math.min(s.renderScale, 0.75);
    if (level >= 3) s.dualLayer.enabled = false;
    if (level >= 4) s.deband.enabled = false;
    if (level >= 5) s.sharpen.enabled = false;
    this._autoDegradeLevel = level;
    console.info('[HDR Vision] 自动降档 → level ' + level
      + '：renderScale=' + s.renderScale
      + ' 双层=' + s.dualLayer.enabled
      + ' deband=' + s.deband.enabled
      + ' CAS=' + s.sharpen.enabled);
    // 画布尺寸可能变（renderScale 变了）→ 重算 + uniform 刷新
    this._updateCanvasSize();
    this._updateUniformBuffer(true);
  }

  // ★ 2.1：RIFE 状态作废（降采样开关切换时）。与 _resetAutoDegrade 同口径：
  //   用户改设置 = 新的手动基线，降级结论不能跨设置沿用。
  _resetRifeState() {
    // ★ 2.2.39（P1-E）：状态卫生 —— 清全部「决策/呈现/窗口/诊断」状态（换源/换设置 =
    //   新基线）。刻意保留：资源引用（_rifePrevTex/_rifeCurrTex/_rifeOutTex*/
    //   _rifeTexW/H/_rifeInUbo/_rifeStage*/_rifeInputViews —— 复用纹理避免重建；
    //   _rifeMidTex 已置 null、_rifeInUboKey 清空强制重写参数）、在途生成标志
    //   _rifeBusy（由生成 promise 的 finally 复位；epoch++ 已在途结果作废）、
    //   单调 pair 键 _rifePairSeq（不复用旧编号），以及每元素寿期的一次性标记
    //   （_rifeCorsBlocked/_rifeGpuChecked/_rifeHdrLogged/_rifeProbeLogged/
    //   _rifeCutBlocked/_rifeCutTaintLogged/_rifeInProbeTried）。
    this._rifeDegraded = false;
    this._rifeDegradeReason = '';
    this._rifeDegradeAt = 0;         // ★ 2.2.39（P1-E）：降级时刻随状态作废（换源/换设置 = 新基线）
    this._rifeGpuTimes = [];
    this._rifeActiveLogged = false;
    this._rifeFpsCapped = false;
    this._rifeFpsCappedLogged = false;
    this._rifeCapFps = 0;
    this._rifeCapLowSince = 0;
    this._rifeCapLimit = 0;
    this._rifeFollowWaitAt = 0;
    // ★ 2.2.33：振荡锁死与迟滞升级随状态作废（换设置 = 新基线，可重新尝试插帧）
    this._rifeCapSticky = false;
    this._rifeCapStickyLogged = false;
    this._rifeCapCycles = 0;
    this._rifeCapStableMs = 2000;
    this._rifeCapStableSince = 0;
    this._rifeResumeAt = 0;
    this._rifePresPressSince = 0;
    this._rifeWarming = false;        // ★ 2.2.38（P1-D）：预热状态/计时随设置作废
    this._rifeWarmingAt = 0;
    // ★ 2.2.36（P0-C）：miss 窗口 / 锁存 / starved / 绘制节拍随状态作废（换设置 = 新基线）
    this._rifeMissWinTimes = [];
    this._rifeMissAtHealth = 0;
    this._rifeMissActed = false;
    this._rifeCleanAt = 0;
    this._rifeMissMid = 0;
    this._rifeMissSrc = 0;
    this._rifeMissCut = 0;
    this._rifeMissBurstCount = 0;
    this._rifeDrawWasMiss = false;
    this._rifeSlotStarved = false;
    this._rifeTierLatchedByMiss = false;
    this._rifeTierUpTried = false;
    this._rifeTierUpBan = false;
    this._rifeLateSlots = 0;
    this._rifeDrawTimes = [];
    this._rifeDrawMids = [];
    this._rifeDrawTrace = [];
    this._rifeDrawTraceIdx = 0;
    this._drawTimes = [];
    this._drawFpsNow = 0;
    // ★ 2.2.26：档位决策状态与切镜基准随状态作废（换设置 = 新基线）
    this._rifeTierUpStreak = 0;
    this._rifeTierDownStreak = 0;
    this._rifeTierCooldownUntil = 0;
    this._rifeTierDownWhy = '';      // ★ 2.2.39（P1-E）：上次降档原因（诊断）随状态清
    this._rifeTierFloorIdx = 0;      // 档位下限由 _rifeFactorFor 按画质档重算（重置期先归零）
    this._rifePrewarmTierIdx = -1;   // ★ 2.2.40（P2-F）：下一档预 warm 记录随 reset 作废
    this._rifeCutPrev = null;
    this._rifeCutPrevMt = -1;
    this._rifeSrcMt = -1;
    this._rifeCutLogged = false;
    this._rifeCutCount = 0;          // 诊断计数随状态重置（与 _rifeMissCut 同基线）
    this._rifeCutLate = 0;           // ★ 2026-12-23：切镜判定迟到（mid 已上屏）计数
    this._rifeCutGpuSubmits = 0;     // ★ 2026-12-23：GPU 切镜提交计数随状态重置
    if (this._rifeCutGpu) this._rifeCutGpu.bindCache = [];
    this._rifeResumePending = false;   // ★ 2.2.32：换设置=新基线，清跨暂停标志
    // ★ 2026-12-23（P0-A/B）：倍率/可见性挂起运行时状态随设置重置作废（新基线）
    this._rifeResumeGraceUntil = 0;
    this._rifeHiddenAt = 0;
    this._rifeStallAt = 0;
    this._rifeStallSuspended = false;   // ★ 2026-12-25：停摆挂起态随状态重置作废（新基线）
    this._rifeStallHealthySince = 0;
    this._rifeStallSkips = 0;
    this._rifeSeeking = false;          // ★ 2026-12-25：seek 冻结态随状态重置作废
    this._rifeSeekingAt = 0;
    this._rifeSeekingDrawAt = 0;
    this._rifeSeekingTex = null;
    this._mediaDtRef = 0;
    this._dtSmallRejects = 0;
    this._rifeLoopTickAt = 0;
    this._rifeRateTargetKey = '';
    this._rifeActualSrcHeld = 0;
    this._rifeActualSrcUpCount = 0;
    // ★ 2026-12-24：时基槽位规划状态/诊断随状态重置作废（新基线）
    if (typeof this._resetRifeTimePlan === 'function') this._resetRifeTimePlan();
    this._rifeTimePlanActive = false;
    this._rifeLeadCount = 0;
    this._rifeMissLate = 0;
    this._rifeLeadUntil = 0;
    // ★ 2.2.4：代号递增，作废在途 generateMid（旧 mid 尺寸/含义已变）
    this._rifeEpoch = (this._rifeEpoch || 0) + 1;
    this._rifeHalfRate = false;
    this._rifeTierIdx = 0;   // 档位（-1=原生 0=基准 1..3=降档）
    this._rifeFrameIdx = 0;
    this._rifeTierAdaptive = (this.settings?.rifeQualityMode || '1080p') !== 'original';
    this._rifePairSeen = false;
    this._rifeSteadySince = 0;
    this._rifeFullStaticTick = 0;
    this._rifeMidTex = null;
    this._rifeMidW = 0;
    this._rifeMidH = 0;
    // 绑定组引用的是 mid 的 view —— mid 作废时必须一起作废，否则悬垂
    this._rifeBindGroup = null;
    this._rifeBindGroupTex = null;
    this._rifeBindGroupTexW = 0;
    this._rifeBindGroupTexH = 0;
    this._rifeHasPrev = false;
    // ★ 2.2.7：呈现调度/延迟源帧绑定组随状态重置一起清
    this._resetRifePresentationState();
    // ★ 2.2.13（C2）：RIFE 输入改 GPU 重采样（无中转 canvas）—— 参数缓冲按
    //    content/源映射键控，重置时清键强制下一帧重写；无其它需作废的像素资源。
    this._rifeInUboKey = '';
    this._rifeInputPath = '';
    // ★ 2.2.14（C3）：诊断计数/占空比随状态重置（探针对象保留，避免在途 mapAsync 冲突）
    this._rifeInTimes = [];
    this._rifeInputFrames = 0;
    this._rifeInputSubmits = 0;
    this._rifeInputCpuTimes = [];
    this._rifeInDrawCount = 0;       // ★ 2.2.39（P1-E）：输入探针采样计数随状态重置
    this._resetRifeDuty();
  }

  // ★ 阶段 2：重置降档（换源 / 设置更新时调用）。恢复原值 + 清零计数。
  _resetAutoDegrade() {
    if (this._autoDegradeLevel > 0) {
      this._applyDegradeLevel(0);
    }
    this._autoDegradeOverBudget = 0;
    this._autoDegradeUnderBudget = 0;
    this._autoDegradeLastActionAt = 0;
    this._autoDegradeStartAt = 0;
  }

  // ★ 1.2.57：浏览器自己丢了多少帧 —— 这个数只有浏览器知道。
  //   rVFC 只在帧真正上屏时才回调，被丢掉的帧根本不会回调，所以从回调侧
  //   永远看不见它们：2× 播放 30fps 源应到 60/s，实测 45/s，缺的 15 帧
  //   只能从 getVideoPlaybackQuality() 里查。两种机制要分开看：
  //   - decodedFps 低了 → 解码器就没产出（跳帧解码，省 CPU）
  //   - dropFps 高了   → 产出了但没来得及上屏（合成/GPU 拥堵）
  _syncPlaybackQuality(dt) {
    const v = this.video;
    if (!v || typeof v.getVideoPlaybackQuality !== 'function' || !(dt > 0)) return;
    let q;
    try { q = v.getVideoPlaybackQuality(); } catch { return; }
    if (!q) return;
    const total = q.totalVideoFrames | 0;
    const dropped = q.droppedVideoFrames | 0;
    const prev = this._pqPrev;
    this._pqPrev = { total, dropped };
    // 第一次只记基线；换源会重建解码器、计数归零，增量变负时同样只重设基线
    if (!prev || total < prev.total || dropped < prev.dropped) return;
    this._dropFps = ((dropped - prev.dropped) * 1000) / dt;
    this._decodedFps = ((total - prev.total) * 1000) / dt;
    this._droppedTotal = dropped;
    this._decodedTotal = total;
  }

  // ★ 自动调参探测（§5 第一步）：换源后稳定播放 AUTO_TUNE_STABLE_MS 才采集一次。
  //   - 暂停 / seek / 未起播 → 计时清零（不算「稳定播放」）
  //   - 同一 srcKey 只发一次（_autoTuneSentSrcKey 幂等键）
  //   - classifySource 返回 nominal（证据不足，如 MSE 码率未知）→ 静默不发消息，
  //     正向证据原则：宁可漏判，不误伤
  //   - 写盘与参数修改都在 service worker 侧（第二步 computeAutoTune），
  //     content 只报证据，不改任何设置。
  _syncAutoTuneEvidence(now, dt) {
    if (this.settings?.autoTune?.enabled === false) return;
    const video = this.video;
    if (!video) return;
    if (!isVideoPlaying(video)) {
      this._autoTuneStableMs = 0;
      return;
    }
    this._autoTuneStableMs += dt;
    // P2-1：srcKey 内联缓存——currentSrc 身份未变就复用，避免每帧 .slice(0,96) 分配
    const _raw = video.currentSrc || video.src || '';
    if (this._srcKeyRaw !== _raw) { this._srcKeyRaw = _raw; this._srcKeyCache = _raw.slice(0, 96); }
    const srcKey = this._srcKeyCache;
    if (this._autoTuneSentSrcKey === srcKey) return;
    if (this._autoTuneStableMs < AUTO_TUNE_STABLE_MS) return;
    this._autoTuneSentSrcKey = srcKey;
    const evidence = collectAutoTuneEvidence(video, this.probe, this.settings);
    const cls = HDRSettings.classifySource(evidence);
    if (cls.id === 'nominal') return;
    try {
      const pending = chrome.runtime.sendMessage({
        type: MESSAGE_TYPES.AUTO_TUNE_EVIDENCE,
        data: { evidence, classification: cls },
      });
      // 无接收方 / 扩展重载属正常，吞掉不刷面板（与 SW 广播同款限频思路）
      if (pending && typeof pending.catch === 'function') pending.catch(() => {});
    } catch {}
  }

  // ★ 1.3.35（D1 v2）：噪声探针节流。与 v1 证据采集同一套播放判定（暂停/seek/
  //   未起播清零计时），但语义不同：探针周期性采（v1 每 srcKey 只发一次）。
  //   守卫顺序：总开关 → 结构性停用 → 播放 → 稳定窗口 → 节流。
  _syncNoiseProbe(now, dt) {
    if (this.settings?.autoTune?.enabled === false) return;
    if (this._noiseProbeBroken) return;
    const video = this.video;
    if (!video) return;
    if (!isVideoPlaying(video)) {
      this._noiseStableMs = 0;
      return;
    }
    this._noiseStableMs += dt;
    // P2-1：同 _syncAutoTuneEvidence 的内联缓存
    const _raw = video.currentSrc || video.src || '';
    if (this._srcKeyRaw !== _raw) { this._srcKeyRaw = _raw; this._srcKeyCache = _raw.slice(0, 96); }
    const srcKey = this._srcKeyCache;
    if (this._noiseSrcKey !== srcKey) {
      // 换源：稳定计时与节流一起重置 —— 新 srcKey 要重新等 10s，
      // 旧源的稳定秒数不能带过来（v1 证据路径没有这一步，探针要周期性采，语义不同）
      this._noiseSrcKey = srcKey;
      this._noiseStableMs = 0;
      this._noiseLastAt = 0;
      this._noiseWarned = false;
    }
    if (this._noiseStableMs < AUTO_TUNE_STABLE_MS) return;
    if (now - (this._noiseLastAt || 0) < NOISE_PROBE_INTERVAL_MS) return;
    // 后台标签页不探针：探针是唯一周期性 mapAsync 的任务，用户看不见的时候
    // 读回 GPU 没有意义。守卫放在节流之后、推进 _noiseLastAt 之前 ——
    // 后台的时间不计入「上次探测」，回到前台立刻补一次。
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    this._noiseLastAt = now;
    this._runNoiseProbe(srcKey);
  }

  // ★ 1.3.35（D1 v2）：跑一次探针（async，fire-and-forget）。整段在 withProbeLock
  //   里执行 —— 与校准探针共用 32×32 纹理与回读缓冲，串行化防互相覆盖。
  _runNoiseProbe(srcKey) {
    const shared = this.shared;
    if (!shared || typeof shared.withProbeLock !== 'function' || shared._disposed) return;
    shared.withProbeLock(() => this._probeNoiseScoreLocked(srcKey))
      .catch(() => { /* 排队异常不致命 */ });
  }

  // ★ 1.3.35（D1 v2）：探针本体 —— 32×32 tile 渲染 + 回读 + median/p90。
  //   metric 在 rgba16float 的 r 通道；整 tile 取 median（边缘/字幕只污染少数
  //   像素，中位数天然免疫）+ p90（诊断用，区分「整帧均匀噪声」与「局部污染」）。
  //   score 域 = 编码域 MAD × 255 ≈ 码值（干净源 0.5~1.5，低码率源 3~8）。
  //   任何一步失败都只是「本次无读数」：结构性失败置 _noiseProbeBroken 停用，
  //   瞬时失败（readback 抖动）只 warn 一次，不重试轰炸。
  async _probeNoiseScoreLocked(srcKey) {
    if (this.destroyed || this.failed) return;
    const shared = this.shared;
    if (!shared || shared._disposed) return;
    const pipeline = await shared.getNoiseProbePipeline(this.useExternalTexture);
    if (!pipeline) {
      this._noiseProbeBroken = true;   // 管线缺失 = 结构性失败，本页停用
      return;
    }
    const W = NOISE_PROBE_TILE;
    const H = NOISE_PROBE_TILE;
    const { texture, buffer } = shared.getProbeTargets();
    try {
      if (!this._noiseUniform) {
        this._noiseUniform = this.device.createBuffer({
          size: 16,
          usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        });
      }
      // 源 texel：噪声按像素尺度测，3×3 采样间距必须是 1 源 texel。
      // probe 优先（补齐帧的可见区域），videoWidth 兜底（probe 未就绪时）。
      const w = this.probe?.visibleWidth || this.video.videoWidth || 1;
      const h = this.probe?.visibleHeight || this.video.videoHeight || 1;
      const texel = new Float32Array(4);
      texel[0] = 1 / Math.max(w, 1);
      texel[1] = 1 / Math.max(h, 1);
      this.device.queue.writeBuffer(this._noiseUniform, 0, texel);

      let bindGroup;
      if (this.useExternalTexture) {
        const ext = this.device.importExternalTexture({ source: this.video });
        bindGroup = this.device.createBindGroup({
          layout: shared.getExternalLayout(),
          entries: [
            { binding: 0, resource: ext },
            { binding: 1, resource: shared.sampler },
            { binding: 2, resource: { buffer: this._noiseUniform } },
            // 3/4 是主 layout 的 LUT 槽位，探针 shader 不读它们 —— 但绑定组必须
            // 覆盖 layout 的全部条目。WebGPU 要求条目数严格相等，少给是**立即**
            // 校验失败（实测：Number of entries (3) did not match ... (5)），
            // 不是「缺省绑定可省略」。缺了这两项，探针从第一次起就永远不工作。
            { binding: 3, resource: shared.toneLut.view },
            { binding: 4, resource: shared.toneLut.sampler },
            { binding: 5, resource: this._prevFrameView() || shared.toneLut.view },
          ],
        });
      } else {
        if (!this.videoTexture) return;   // copy 纹理还没建起来，下次再说
        bindGroup = this.device.createBindGroup({
          layout: shared.getCopyLayout(),
          entries: [
            { binding: 0, resource: this.videoTexture.createView() },
            { binding: 1, resource: shared.sampler },
            { binding: 2, resource: { buffer: this._noiseUniform } },
            { binding: 3, resource: shared.toneLut.view },
            { binding: 4, resource: shared.toneLut.sampler },
            { binding: 5, resource: this._prevFrameView() || shared.toneLut.view },
          ],
        });
      }

      const encoder = this.device.createCommandEncoder();
      const pass = encoder.beginRenderPass({
        colorAttachments: [{
          view: texture.createView(),
          loadOp: 'clear',
          storeOp: 'store',
          clearValue: { r: 0, g: 0, b: 0, a: 1 },
        }],
      });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bindGroup);
      pass.draw(3);
      pass.end();
      encoder.copyTextureToBuffer(
        { texture },
        { buffer, bytesPerRow: W * 8, rowsPerImage: H },
        { width: W, height: H, depthOrArrayLayers: 1 }
      );
      this.device.queue.submit([encoder.finish()]);

      let u16;
      try {
        await buffer.mapAsync(GPUMapMode.READ);
        u16 = new Uint16Array(buffer.getMappedRange().slice(0));
      } finally {
        try { buffer.unmap(); } catch { /* 已 unmap 时忽略 */ }
      }

      // metric 在 r 通道（rgba16float，每像素 8 字节步进 4）
      const metrics = new Float64Array(W * H);
      let i = 0;
      for (let p = 0; p < W * H; p++) {
        metrics[p] = halfToFloat(u16[i]);
        i += 4;
      }
      metrics.sort();
      const n = metrics.length;
      const median = metrics[(n - 1) >> 1];
      const p90 = metrics[Math.min(n - 1, Math.ceil(n * 0.9) - 1)];
      const score = Math.round(median * 255 * 100) / 100;
      const p90Score = Math.round(p90 * 255 * 100) / 100;
      // 回读是 async —— 期间渲染器可能已被销毁（换集/切页）。销毁后不再发消息、
      // 不再写留档：否则诊断面板会从已死渲染器上读到悬空数字。
      if (this.destroyed) return;
      try {
        const pending = chrome.runtime.sendMessage({
          type: MESSAGE_TYPES.NOISE_SCORE,
          data: { srcKey, score, p90: p90Score },
        });
        // 无接收方 / 扩展重载属正常，吞掉不刷面板（与 v1 证据同款）
        if (pending && typeof pending.catch === 'function') pending.catch(() => {});
      } catch { /* chrome 不可用时静默 */ }
      // 读数留档（诊断面板用）：发送成功与否不影响记录 —— SW 没起来时
      // 面板至少能看到「探针跑过、读数多少」，排查面更大。
      this._lastNoiseReadout = { score, p90: p90Score, srcKey, at: Date.now() };
    } catch (e) {
      if (!this._noiseWarned) {
        this._noiseWarned = true;
        console.warn('[HDR Vision] 噪声探针单次失败（本 srcKey 内不再重试刷屏）:',
          e && e.message ? e.message : e);
      }
    }
  }

  // ★ 1.2.58：独立于回调链的活体采样。
  //   _syncPlaybackQuality 只在 1s 回调窗口里跑，而「零回调」时窗口永远不结束 ——
  //   恰恰是最需要知道「解码器还在出帧吗」的时候，那个数永远不更新。
  //   这里只读一次累计值，不做差、不改状态，供诊断使用。
  _readLiveQuality() {
    const v = this.video;
    if (!v || typeof v.getVideoPlaybackQuality !== 'function') return null;
    try {
      const q = v.getVideoPlaybackQuality();
      if (!q) return null;
      return { total: q.totalVideoFrames | 0, dropped: q.droppedVideoFrames | 0 };
    } catch { return null; }
  }

  // ★ 取帧方式的唯一求解点：设置 + 探测结果 + 手动裁切 + Niji 覆盖。
  //   _setup / updateSettings / _onSourceChanged 三处共用，避免条件各写一份后漂移。
  _resolveCaptureMode() {
    const capturePath = this.settings?.capturePath || 'auto';
    const manualCrop = Math.round(this.settings?.cropTopPx || 0);
    // 裁切只在 SDR 路径做：HDR 源要保持 external + 16float 的 10bit 精度
    const cropTopPx = (manualCrop > 0 && this.hdrMode === 0) ? manualCrop : 0;
    this._manualCrop = cropTopPx;

    let useExternal = !(capturePath === 'copy' || capturePath === 'snapshot' || cropTopPx > 0);
    let autoSnapshot = cropTopPx > 0;
    // ★ 自动模式：解码帧带补齐（AV1/HEVC 常见，1080→1088）时，external 纹理会把填充条读进来
    //   （顶部/底部一条绿边）。这种情况改用 2D 快照，由 Chrome 自己处理 visibleRect。
    if (capturePath === 'auto' && cropTopPx === 0 &&
        this.probe?.padded && this.hdrMode === 0) {
      useExternal = false;
      autoSnapshot = true;
      if (this.probe.codedWidth) {
        console.info(
          '[HDR Vision] 解码帧有补齐（' + this.probe.codedWidth + 'x' + this.probe.codedHeight +
          ' → 可见 ' + this.probe.visibleWidth + 'x' + this.probe.visibleHeight +
          '），自动改用 2D 快照取帧，避免填充条被读进来'
        );
      }
    }
    if (this.nijiLucidCanvas) useExternal = false;
    return { useExternal, autoSnapshot, cropTopPx };
  }

  // 取帧路径 / 格式变化后，旧的 copy 纹理格式与绑定组不再可信
  _resetCopyTarget() {
    this._copyBindGroup = null;
    this._copyBindGroupTexture = null;
    this._copyFormatLocked = null;
    this._texUsesTarget = false;
  }

  // ★ 2026-12-25（腾讯视频问题 1）：换源即时轻量重置 —— 换集/换片时不能等 readyState≥2 的
  //   _syncSourceState（预加载顺切瞬间 readyState 可能 <2，_renderFrame 在 notready/backoff 早退），
  //   也不能只比 currentSrc 前 96 字符（长 URL 前缀相同的换集/同 URL 重载会漏判）。
  //   本方法只做「新源 = 新基线」的轻量清理：清旧源失败退避/连续失败、作废 RIFE 连续性/决策
  //   窗口并给短宽限（新集首批重建空槽不计 miss）；HDR 标记/裁切/取帧路径的全量重判由
  //   _srcEventChange 标记驱动 _syncSourceState → _onSourceChanged（readyState≥2 后执行）。
  _noteSourceSwitch() {
    if (this.destroyed || this._srcEventChange) return;
    this._srcEventChange = true;
    this._rifeSeeking = false;          // ★ 2026-12-25：换源解除 seek 冻结（旧源的 seeking 不再延续）
    this._rifeSeekingAt = 0;
    this._rifeSeekingDrawAt = 0;
    this._rifeSeekingTex = null;
    this._resetFailureTracker();
    this._resetMediaFpsSampling();      // ★ 2026-12-25：新源首帧只作基线，旧源 mediaTime 样本作废
    this._rifeResumePending = true;
    this._resetRifeDecisionWindows();
    if (typeof this._resetRifePairContinuity === 'function') this._resetRifePairContinuity();
    this._rifeResumeGraceUntil = this._rifeNowMs() + _RIFE_SWITCH_GRACE_MS;
  }

  // 每帧完整 currentSrc 比对：捕获不经 emptied/loadstart 的 currentSrc 变化（含仅前缀不同的长 URL）。
  // 返回 true 表示本拍刚做了换源轻量重置。
  _maybeNoteSourceSwitch() {
    if (this._srcEventChange) return false;
    const v = this.video;
    if (!v || this._cropSrcKey === null) return false;
    const raw = v.currentSrc || v.src || '';
    if (raw && raw !== this._cropSrcKey) {
      this._noteSourceSwitch();
      return true;
    }
    return false;
  }

  // ★ P1-1：同一 <video> 元素换源（播放列表切集、SPA 换片）时重新判定。
  //   旧实现把 srcKey 比对写在 !_cropDetected 分支里，而进入条件本身已排除该分支，
  //   等于永不重检：上一集的裁切值会被套到新一集上，或新一集的绿边一直留着。
  _onSourceChanged() {
    this._srcEventChange = false;   // ★ 2026-12-25：全量换源重判已消费换源事件标记
    this._cropDetected = false;
    this._cropSrcKey = null;
    // P2-1：srcKey 缓存随换源重置
    this._srcKeyRaw = undefined;
    this._srcKeyCache = undefined;
    // P1-1：取消上一源尚未触发的延迟绿边检测
    if (this._greenDetectTimer) {
      const cancel = typeof cancelIdleCallback === 'function' ? cancelIdleCallback : clearTimeout;
      try { cancel(this._greenDetectTimer); } catch {}
      this._greenDetectTimer = null;
    }
    // P2-6：旧片源的失败与退避状态不适用于新片源
    this._resetFailureTracker();
    // presentedFrames 在新源从 0 重计；沿用旧基线会让对照值长期为 0。
    this._rvfcBaseline = -1;
    this._rvfcPresented = 0;
    this._cbTotal = 0;
    this._framesDrawn = 0;
    this._fpsWindowStart = 0;
    this._resetMediaFpsSampling(); // ★ 2026-12-25：新源 mediaTime 采样/帧间隔参考作废
    // 自动调参：旧源的稳定时长不适用于新源，重新计时
    this._autoTuneStableMs = 0;
    this._autoTuneSentSrcKey = null;
    // 阶段 2：换源重置降档（新源从头判定）
    this._resetAutoDegrade();
    // ★ 2.2.4：换源后旧片源的帧率不再可信，重新实测（否则旧集 60fps 会
    //   让新集在首窗口内被误关，旧集 30fps 会让新 60fps 集晚一秒才关）
    this._srcFps = 0;
    this._srcRateGuardCount = 0;
    this._mediaSamples = 0;
    // ★ 2.2.7/2.2.39（P1-E）：换源 = 新基线 —— 全量 RIFE 状态复位（旧实现只清
    //   prev/呈现层，tier 索引 / miss 锁存 / starved / 降级 / 判据窗口会跨源残留，
    //   新片源继承上一集的降档/停插帧/降级结论）。
    this._resetRifeState();
    // ★ 2026-12-25（腾讯视频问题 1）：换源全量重置后 = 新的不连续点，给短宽限并标记下一源帧
    //   重建连续性（新集首批空槽只画实时源帧、不计 miss 入健康窗口）
    this._rifeResumePending = true;
    this._rifeResumeGraceUntil = this._rifeNowMs() + _RIFE_SWITCH_GRACE_MS;
    this._stopRifePausedKeepalive();

    // 新片源的补齐情况 / HDR 标记可能与上一集不同
    this.probe = probeSource(this.video);
    this.sourceIsHDR = this.probe.isHDR;
    const prevHdrMode = this.hdrMode;
    this.hdrMode = resolveHDRMode(this.settings, this.probe);

    // 新片源需要重新校准（旧结论不适用于新源）
    this._calibrationFallback = false;
    this._calibrated = false;
    this._calibrationAttempts = 0;
    if (this._calibrationTimer) {
      clearTimeout(this._calibrationTimer);
      this._calibrationTimer = null;
    }

    if (this.sourceIsHDR && this.hdrMode === 0 && shouldSkipHDRSource(this.settings)) {
      // 新片源该跳过 → 交回 manager（destroy 会恢复原视频并清理条目）
      this.destroy();
      return;
    }

    const capture = this._resolveCaptureMode();
    this._cropTopPx = capture.cropTopPx;
    this._autoSnapshot = capture.autoSnapshot;
    if (capture.useExternal !== this.useExternalTexture || prevHdrMode !== this.hdrMode) {
      this.useExternalTexture = capture.useExternal;
      this.bindGroupLayout = capture.useExternal
        ? this.shared.getExternalLayout()
        : this.shared.getCopyLayout();
      this._resetCopyTarget();
      this._configureCanvas();
      this._updateCanvasSize();
    }
    this._updateUniformBuffer(true);
  }

  // P1-5：受保护内容一律不接管 —— 读帧只会得到黑帧，接管等于整块黑屏
  _abortForDRM(source) {
    if (this.destroyed) return;
    this.drmProtected = true;
    console.info('[HDR Vision] 检测到受保护内容（' + source + '），已停止增强并恢复原视频');
    this.destroy();
  }

  // ★ P1-1：绿边检测挪到 idle —— 不阻塞首帧渲染。
  //   HDR 源在 _syncSourceState 里已跳过（保 10bit external），这里再挡一次
  //   防模式中途切换。检测结果命中时切快照路径，后续帧自动走裁切分支。
  _scheduleGreenDetect() {
    if (this._greenDetectTimer) return;  // 已排程，不重复
    const run = () => {
      this._greenDetectTimer = null;
      if (this.destroyed || this.failed) return;
      if (this.hdrMode) return;  // 模式中途切到 HDR，放弃裁切
      const rows = this._detectTopGreenBand();
      if (rows > 0 && !this._manualCrop) {
        this._cropTopPx = rows;
        this._autoSnapshot = true;   // 裁切只在快照路径里做
        console.info('[HDR Vision] 顶部检出填充条，裁掉', rows, 'px');
        if (this.useExternalTexture) {
          this.useExternalTexture = false;
          this.bindGroupLayout = this.shared.getCopyLayout();
          this._configureCanvas();
          this._updateCanvasSize();
        }
      }
    };
    // requestIdleCallback 优先（浏览器空闲时执行），setTimeout 兜底（Node 测试环境）
    if (typeof requestIdleCallback === 'function') {
      this._greenDetectTimer = requestIdleCallback(run, { timeout: 2000 });
    } else {
      this._greenDetectTimer = setTimeout(run, 0);
    }
  }

  // ★ 每帧同步片源状态：换源重检（P1-1）+ 首次绿边检测。
  //   返回 false 表示 renderer 已因新片源该跳过而销毁，调用方应立即结束本帧。
  _syncSourceState() {
    // P2-1：同 _syncAutoTuneEvidence 的内联缓存（截断串仅用于存储/去重键）
    const _raw = this.video.currentSrc || this.video.src || '';
    if (this._srcKeyRaw !== _raw) { this._srcKeyRaw = _raw; this._srcKeyCache = _raw.slice(0, 96); }
    // ★ 2026-12-25（腾讯视频问题 1）：换源比较用完整 currentSrc（不截断 96）—— 长 URL 前 96
    //   字符相同的换集不再漏判；同时接受 emptied/loadstart/每帧比对置位的 _srcEventChange
    //   （同 URL 重载、预加载顺切、currentSrc 瞬时为空时也能触发全量重判）。
    const srcKey = _raw;
    if ((this._cropSrcKey !== null && srcKey && this._cropSrcKey !== srcKey) || this._srcEventChange) {
      this._onSourceChanged();
      if (this.destroyed || this.failed) return false;
    }
    if (!this._cropDetected && this.video.readyState >= 2) {
      this._cropDetected = true;
      this._cropSrcKey = srcKey;
      // HDR 源不裁切（保 10bit external 路径），跳过同步读回 ——
      // _resolveCaptureMode 已把 cropTopPx 归零，这里再省一次 getImageData。
      if (this.hdrMode) return true;
      // SDR：检测挪到 idle，不阻塞首帧渲染
      this._scheduleGreenDetect();
    }
    return true;
  }

  // P2-6：连续失败不再只按「帧数」判死刑。
  //   90 帧 @60fps = 1.5s，切分辨率 / seek / 解码器重建时太容易误杀。
  //   - 已经成功渲染过：管线本身是好的，只有连续失败且持续 >3s 才停；
  //   - 还没出首帧：按 0.5→1→2→4→8s 指数退避重试，最多 6 档，
  //     既不每帧空转 GPU，也不会因为初始化慢就永久 destroy。
  //   返回 false 表示 renderer 已 destroy，调用方应立即结束本帧。
  _noteRenderFailure() {
    const now = Date.now();
    if (!this._failureSince) this._failureSince = now;
    this._consecutiveFailures++;

    if (this._hasRenderedOnce) {
      if (this._consecutiveFailures >= MAX_CONSECUTIVE_FAILURES &&
          now - this._failureSince > FAILURE_WINDOW_MS) {
        console.warn('[HDR Vision] 渲染连续失败超过 ' + FAILURE_WINDOW_MS + 'ms，已停止该视频的增强');
        this.destroy();
        return false;
      }
      return true;
    }

    if (this._consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
      if (this._backoffCount >= MAX_STARTUP_BACKOFFS) {
        console.warn('[HDR Vision] 首帧前反复失败，已停止该视频的增强');
        this.destroy();
        return false;
      }
      const delay = Math.min(
        STARTUP_BACKOFF_MAX_MS,
        STARTUP_BACKOFF_BASE_MS * Math.pow(2, this._backoffCount)
      );
      this._backoffCount++;
      this._backoffUntil = now + delay;
      // 半开计数：退避后再攒 MAX/2 次才进下一档，避免每个失败帧都推高指数
      this._consecutiveFailures = Math.floor(MAX_CONSECUTIVE_FAILURES / 2);
      console.warn('[HDR Vision] 首帧渲染失败，退避 ' + delay + 'ms 后重试');
    }
    return true;
  }

  _resetFailureTracker() {
    this._consecutiveFailures = 0;
    this._failureSince = 0;
    this._backoffUntil = 0;
    this._backoffCount = 0;
    // 诊断口径：失败文本只描述「当前」的错误。成功画出一帧或换源后必须清掉，
    // 否则一次瞬时异常会永久挂在面板上，看起来像一直在报错。
    this.renderError = '';
  }

  // ★ 1.2.55：跳帧计数。返回 false 的每条路径都要留痕，否则「少画了 N 帧」
  //   只能靠猜。热路径上只有一次整数自增，可忽略。
  _skip(code) {
    const s = this._skips;
    if (s) s[code] = (s[code] || 0) + 1;
    return false;
  }

  // ★ 2.2.9：HDR 主管线 pass 级 GPU 计时（诊断归因：HDR 效果 vs RIFE 各占多少）。
  //   用 timestamp-query 夹住 render pass 起止，每 4 帧采样一次；设备不支持/
  //   创建失败时静默停用（不影响渲染）。
  _ensureMainGpuProbe() {
    if (this._mainGpuOn) return true;
    if (this._mainGpuTried) return false;
    this._mainGpuTried = true;
    try {
      const dev = this.device;
      if (!dev || !dev.features || typeof dev.features.has !== 'function'
        || !dev.features.has('timestamp-query') || typeof dev.createQuerySet !== 'function') {
        return false;
      }
      const usage = (typeof GPUBufferUsage !== 'undefined' && GPUBufferUsage) || {};
      const tq = dev.createQuerySet({ type: 'timestamp', count: 2 });
      const resolve = dev.createBuffer({
        size: 16,
        usage: (usage.QUERY_RESOLVE | usage.COPY_SRC) || 0,
      });
      const buf = dev.createBuffer({
        size: 16,
        usage: (usage.COPY_DST | usage.MAP_READ) || 0,
      });
      this._mainGpuTq = tq;
      this._mainGpuResolve = resolve;
      this._mainGpuBuf = buf;
      this._mainGpuOn = true;
      return true;
    } catch {
      return false;
    }
  }

  // 读回一次主管线 GPU 耗时（ns → ms）；在途读回未完成时由调用方跳过采样。
  _readMainGpuTime() {
    const buf = this._mainGpuBuf;
    if (!buf) return;
    this._mainGpuPending = true;
    const readMode = (typeof GPUMapMode !== 'undefined' && GPUMapMode && GPUMapMode.READ)
      ? GPUMapMode.READ : 1;
    Promise.resolve(buf.mapAsync(readMode)).then(() => {
      let ms = null;
      try {
        const ts = new BigUint64Array(buf.getMappedRange().slice(0));
        ms = Number(ts[1] - ts[0]) / 1e6;   // WebGPU 时间戳单位为 ns
      } catch { ms = null; }
      try { buf.unmap(); } catch {}
      if (Number.isFinite(ms) && ms >= 0) {
        const arr = this._mainGpuTimes || (this._mainGpuTimes = []);
        arr.push(ms);
        if (arr.length > 24) arr.shift();
      }
      this._mainGpuPending = false;
    }).catch(() => {
      try { buf.unmap(); } catch {}
      this._mainGpuPending = false;
    });
  }

  _renderFrame() {
    if (this.failed || this.destroyed) return this._skip('dead');
    // ★ 2026-12-25（腾讯视频问题 1）：完整 currentSrc 换源探测放在退避/notready 早退之前 ——
    //   旧集失败退避或新源加载期 readyState<2 时也能先做轻量换源重置（清退避/连续性）。
    this._maybeNoteSourceSwitch();
    // P2-6：退避窗口内不提交任何绘制（帧回调仍在跑，开销只有一次时间戳比较）
    if (this._backoffUntil && Date.now() < this._backoffUntil) return this._skip('backoff');
    // ★ 1.2.53：到点尝试回切零拷贝（未降级时只是一次布尔判断）
    this._maybeRestoreExternal();
    if (!this.video || !this.device || !this.context || !this.pipeline) return this._skip('nodev');
    if (!this.canvas || !this.canvas.width || !this.canvas.height) return this._skip('nosize');
    if (!this.video.videoWidth || !this.video.videoHeight) return this._skip('nosize');
    if (this.video.readyState < 2) return this._skip('notready');

    try {
      // ★ 种子服务输出端时变噪声（A1 抖动 / A2 颗粒的帧间游动；1.3.34 前是
      //   deband 预留槽位，着色器从未消费）。任一开启时每帧递增；全关时保持
      //   常量，让 uniform 比较得以命中去重。
      if (this.settings?.deband?.enabled || this.settings?.dither?.enabled
        || this.settings?.grain?.enabled) {
        this._frameSeed = (this._frameSeed + 1) % 1000;
      }
      // ★ 每个片源检测一次顶部绿条（源帧自带时裁掉）；换源必须重新判定（P1-1）
      if (!this._syncSourceState()) return this._skip('source');

      // 有效帧混合（含 HDR 源选 RIFE 时的 blend 回退）：确保 prevFrameTexture
      // 已建且尺寸匹配；首帧先拷当前帧作 prev，混合退化为恒等（不闪黑、不混黑），
      // 画完后再把本帧存为下一帧的 prev。
      const blendDraw = resolveFrameInterpolationMode(this.settings, this.hdrMode) === 1;
      if (blendDraw) {
        const prevFresh = this._ensurePrevFrameTexture(this.video.videoWidth, this.video.videoHeight);
        if (prevFresh || !this._prevFrameValid) {
          this._copyCurrentToPrevFrame();
          this._prevFrameValid = true;
        }
      } else {
        this._prevFrameValid = false;
      }

      // ★ 2.2.7：RIFE 呈现调度 —— source tick 画延迟一帧的源帧（prevTex），
      //   mid tick 画刚生成的 mid，两拍交替 = 30fps 源输出 60 次/秒。
      //   rVFC 回调时新帧刚到达、mid 还没生成，所以源帧延迟一帧显示。
      // ★ 2.2.8：源帧与各相位 mid 都是全画幅同尺寸纹理，统一走 copy 布局绑定组
      //   （按纹理身份小缓存，源/mid 交替绑定不重建）
      const rifeTex = this._rifeFrameTexForDraw();
      let bindGroup = null;
      this._rifeTexActive = false;
      if (rifeTex) {
        bindGroup = this._createRifeSrcBindGroup(rifeTex);
        if (bindGroup) {
          this._rifeTexActive = true;
        } else if (rifeTex === this._rifeMidTex) {
          this._rifeMidTex = null; // 绑定失败，下次重试
        }
      }
      // RIFE 激活时绑定组是 copy 布局（binding 0 = mid / 源帧纹理），必须先把
      //   UV 修正的开关定下来再更新 uniform（inactive 时退回 external/copy 路径）
      this._updateUniformBuffer();
      if (!bindGroup && this.useExternalTexture) {
        // ★ 路径 1：importExternalTexture（零拷贝，AVC 基本都走这条）
        try {
          bindGroup = this._createExternalBindGroup();
        } catch (e) {
          if (isTaintError(e)) {
            this.tainted = true;
            throw e;   // 污染是硬限制，往下两级也一样读不到
          }
          this._degradeToCopyPath(e);
          bindGroup = null;
        }
      }
      if (!bindGroup) {
        const wantSnapshot = this.settings?.capturePath === 'snapshot' || this._autoSnapshot === true;
        try {
          // ★ 路径 2：直接把 <video> 拷进纹理 / 或按设置走 2D 快照
          bindGroup = this._createCopyBindGroup(wantSnapshot ? 'canvas' : 'video');
        } catch (e1) {
          // ★ 路径 3：把当前帧画进 2D canvas 再上传 —— 所有编码/驱动都兼容
          bindGroup = this._createCopyBindGroup('canvas');
          if (!this._loggedCanvasFallback) {
            console.warn(
              '[HDR Vision] 直拷失败，改用 2D 快照路径:',
              e1 && e1.message ? e1.message : e1
            );
            this._loggedCanvasFallback = true;
          }
        }
      }

      const commandEncoder = this.device.createCommandEncoder();
      const textureView = this.context.getCurrentTexture().createView();
      // ★ 真机诊断：页面控制台设 document.documentElement.dataset.rifeDump='1'，
      //   下一帧把 mid + RIFE 输入纹理各贴一张图（右下红框 = mid，蓝框 = 输入）。
      //   输入完整 + mid 裁 → 模型/sparse 路径；输入也裁 → 拷贝源头。
      if (this._rifeMidTex && document?.documentElement?.dataset?.rifeDump === '1') {
        document.documentElement.dataset.rifeDump = '';
        try {
          this._dumpTex(this._rifeMidTex, this._rifeMidW, this._rifeMidH, 'red');
          if (this._rifeCurrTex) {
            this._dumpTex(this._rifeCurrTex, this._rifeTexW, this._rifeTexH, 'blue');
          }
          // ★ 绿框：2D canvas 直绘 video（绕开 WebGPU 拷贝路径）。
          //   绿框完整 → GPU 拷贝路径在裁（查 copyExternalImageToTexture）；
          //   绿框也裁 → video 帧源头就是裁的（编码器/站点层），与渲染代码无关。
          const vw = this.video.videoWidth, vh = this.video.videoHeight;
          if (vw && vh) {
            const gcv = document.createElement('canvas');
            gcv.width = vw; gcv.height = vh;
            gcv.getContext('2d').drawImage(this.video, 0, 0, vw, vh);
            const gim = document.createElement('img');
            gim.src = gcv.toDataURL('image/png');
            gim.style.cssText = 'position:fixed;right:680px;bottom:0;width:320px;border:2px solid green;z-index:2147483647';
            document.body.appendChild(gim);
            console.info('[HDR Vision] video 帧已转储（green框，原始 ' + vw + 'x' + vh + '）');
          }
        } catch (e) {
          console.warn('[HDR Vision] 转储失败:', e && e.message);
        }
      }
      // RIFE 生效时绑定组是 copy 布局（binding 0 = mid 纹理），管线必须同布局 ——
      // external 布局管线的 binding 0 是 texture_external，绑 mid 视图会报
      // 「Bind group layout does not match」并废掉整个 command buffer。
      const rifeActive = this.settings?.frameInterpolation >= 2 && this._rifeTexActive && !this._rifeDegraded;
      const pipeline = rifeActive
        ? this.shared.getCopyPipeline(this.canvasFormat)
        : this.pipeline;
      // 1.3.27：渲染描述符每帧复用，只换 view。beginRenderPass 读完立即取值，
      //   规范不保留引用（与 createBindGroup 同理），因此共享同一个对象是安全的。
      //   省掉每帧 3 个临时对象（colorAttachments 数组 + 附件 + clearValue）。
      let passDesc = this._passDesc;
      if (!passDesc) {
        passDesc = this._passDesc = {
          colorAttachments: [{
            view: null,
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: { r: 0, g: 0, b: 0, a: 1 },
          }],
        };
      }
      passDesc.colorAttachments[0].view = textureView;
      // ★ 2.2.9：主管线 pass 计时采样（每 4 帧一次；读回未完成时跳过采样）
      const mainGpuProbe = this._ensureMainGpuProbe() && !this._mainGpuPending
        && ((this._mainGpuDrawCount++ & 3) === 0);
      passDesc.timestampWrites = mainGpuProbe ? {
        querySet: this._mainGpuTq,
        beginningOfPassWriteIndex: 0,
        endOfPassWriteIndex: 1,
      } : undefined;
      const renderPass = commandEncoder.beginRenderPass(passDesc);
      renderPass.setPipeline(pipeline);
      renderPass.setBindGroup(0, bindGroup);
      renderPass.draw(3);
      renderPass.end();
      let mainGpuEncoded = false;
      if (mainGpuProbe) {
        try {
          commandEncoder.resolveQuerySet(this._mainGpuTq, 0, 2, this._mainGpuResolve, 0);
          commandEncoder.copyBufferToBuffer(this._mainGpuResolve, 0, this._mainGpuBuf, 0, 16);
          mainGpuEncoded = true;
        } catch {
          this._mainGpuOn = false;   // 探测失败 → 停用，不影响正常渲染
        }
      }
      this.device.queue.submit([commandEncoder.finish()]);
      if (mainGpuEncoded) this._readMainGpuTime();

      // ★ 阶段 4：帧混合 / RIFE —— 画完之后更新上一帧
      //（RIFE mid 生成已挪到源帧回调：_renderWithVideoFrameCallback /
      //  _renderWithAnimationFrame 每帧调用一次 _maybeGenerateRifeMid，
      //  60Hz 呈现拍的 _renderFrame 不再触发生成）
      if (blendDraw) {
        // 帧混合（含 HDR RIFE 回退 blend）：prevFrameTexture 在「画完之后」更新为当前帧
        this._copyCurrentToPrevFrame();
      }

      if (!this._hasRenderedOnce) {
        // P2-12：只记录一次，且必须在我们第一次改写之前
        if (!this._opacitySaved) {
          this._originalOpacity = this.video.style.opacity;
          this._opacitySaved = true;
        }
        this.video.style.opacity = '0';
        this._hasRenderedOnce = true;
        // ★ 首帧后做一次 HDR 标记校准（不阻塞渲染循环）
        if (this.hdrMode > 0) {
          setTimeout(() => this._calibrateHDRSource(), 600);
        }
      }

      this._resetFailureTracker();
      // ★ 1.2.53：零拷贝真的画出帧了，退避计数才算恢复 —— 不然下次瞬时异常
      //   会接着按旧的失败次数等更久（回切成功但立刻又失败时也不算恢复）。
      if (this.useExternalTexture && this._externalRetryCount > 0) {
        this._externalRetryCount = 0;
      }
      return true;
    } catch (e) {
      this._skip('fail');
      this.renderError = (e && e.message ? e.message : String(e)).slice(0, 200);
      if (!this._noteRenderFailure()) return this._skip('error');
      if (this.tainted || isTaintError(e)) {
        // 跨域污染：重试无意义，直接从画布撤掉、恢复原视频
        console.info('[HDR Vision] 视频受跨域限制，已停止处理该视频');
        this.tainted = true;
        this.destroy();
        return false;
      }
      if (!this._loggedOnce) {
        console.warn('[HDR Vision] Video render error:', e);
        this._loggedOnce = true;
      }
      return false;
    }
  }

  stopRendering() {
    this.isRendering = false;
    this._stopRifePresenter();
    this._stopRifePausedKeepalive();   // ★ P0-B：停渲染/销毁清暂停定格定时器
    this._rifeDrawKind = '';
    this._rifeDrawTex = null;
    this._rifeLastShownTex = null;   // ★ 2.2.36（P0-B）：停渲染后不留 hold 基准
    this._rifeMidPending = false;
    this._rifeMidShown = false;
    this._rifeSlots = [];
    this._rifeSlotIdx = 0;
    this._rifePairReady = false;
    this._rifeMidTexs = [];
    this._rifeNextSlotAt = 0;
    this._rifeSnapLastAt = 0;
    this._rifeGenPending = false;
    this._rifeOutCarry = 0;
    this._rifePresentPaused = false;
    this._rifeWarming = false;
    this._rifeWarmingAt = 0;
    this._rifePresentClamped = false;
    this._rifePresentAligned = false;
    this._presentDts = [];
    this._presentTickAt = 0;
    this._stopCanvasWatch();
    if (this.videoFrameCallbackId !== null && this.video) {
      try { this.video.cancelVideoFrameCallback(this.videoFrameCallbackId); } catch {}
      this.videoFrameCallbackId = null;
    }
    if (this.animationFrameId !== null) {
      cancelAnimationFrame(this.animationFrameId);
      this.animationFrameId = null;
    }
    this._isFramePending = false;
    // P1-8：device 级 uncapturederror 由 controller 统一处理，renderer 不再各自挂监听
    if (this.video) {
      this.video.removeEventListener('play', this._onPlay);
      this.video.removeEventListener('pause', this._onPause);
      this.video.removeEventListener('ended', this._onEnded);
      this.video.removeEventListener('seeked', this._onSeeked);
      this.video.removeEventListener('seeking', this._onSeeking);
      this.video.removeEventListener('loadeddata', this._onLoadedData);
      this.video.removeEventListener('emptied', this._onSourceLoad);
      this.video.removeEventListener('loadstart', this._onSourceLoad);
      if (this._rifeRateChangeHandler) {
        try { this.video.removeEventListener('ratechange', this._rifeRateChangeHandler); } catch {}
      }
      // P2-12：恢复站点原本的 opacity（没改过就不动，否则会抹掉站点的内联样式）
      if (this._opacitySaved) {
        this.video.style.opacity = this._originalOpacity;
        this._opacitySaved = false;
        this._originalOpacity = null;
      }
    }
    // ★ 2026-12-23（P0-B）：移出页面可见性监听并清倍率/可见性运行时状态
    if (this._rifeVisibilityHandler && typeof document !== 'undefined'
      && typeof document.removeEventListener === 'function') {
      try { document.removeEventListener('visibilitychange', this._rifeVisibilityHandler); } catch {}
    }
    this._rifeRateChangeHandler = null;
    this._rifeVisibilityHandler = null;
    this._rifeLoopTickAt = 0;
    this._rifeHiddenAt = 0;
    this._rifeStallAt = 0;
    this._rifeStallSuspended = false;   // ★ 2026-12-25：停渲染清停摆挂起态
    this._rifeStallHealthySince = 0;
    this._rifeStallSkips = 0;
    this._rifeSeeking = false;
    this._rifeSeekingAt = 0;
    this._rifeSeekingDrawAt = 0;
    this._rifeSeekingTex = null;
    this._mediaDtRef = 0;
    this._dtSmallRejects = 0;
    this._rifeResumeGraceUntil = 0;
    this._rifeRateTargetKey = '';
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.stopRendering();
    // 噪声读数留档随销毁清空 —— 诊断只读活动渲染器，悬空读数不该被带出来
    this._lastNoiseReadout = null;
    // 阶段 2：降档状态随销毁清空
    this._autoDegradeLevel = 0;
    this._autoDegradeOverBudget = 0;
    this._autoDegradeUnderBudget = 0;
    this._autoDegradeLastActionAt = 0;
    this._autoDegradeStartAt = 0;
    this._autoDegradeOriginalSettings = null;
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
    this._resizePending = false;   // P2-2：rAF 合并标志随销毁清空
    this._unwatchDevicePixelRatio();
    if (this._repaintHandle) {
      const cancel = typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame : clearTimeout;
      try { cancel(this._repaintHandle); } catch {}
      this._repaintHandle = 0;
    }
    // ★ 1.2.64：补齐行探针是延迟任务，销毁后不能再去碰 device
    if (this._padProbeTimer) {
      clearTimeout(this._padProbeTimer);
      this._padProbeTimer = null;
    }
    // P1-1：延迟绿边检测同理 —— 销毁后不再碰 video/canvas
    if (this._greenDetectTimer) {
      const cancel = typeof cancelIdleCallback === 'function' ? cancelIdleCallback : clearTimeout;
      try { cancel(this._greenDetectTimer); } catch {}
      this._greenDetectTimer = null;
    }
    if (this.video && this._videoResizeHandler) {
      this.video.removeEventListener('loadedmetadata', this._videoResizeHandler);
      this.video.removeEventListener('resize', this._videoResizeHandler);
      this._videoResizeHandler = null;
    }
    // ★ 2.1：移除我们写入的内联 aspect-ratio，页面回到原生排版行为
    //   （只删自己写的，站点原有的内联比例不受影响）
    releaseVideoAspect(this.video);
    // P1-5：迟到的 encrypted 事件不再回调（renderer 已销毁）
    if (this.video && this._onEncrypted) {
      try { this.video.removeEventListener('encrypted', this._onEncrypted); } catch {}
    }
    this._onEncrypted = null;
    if (this.videoTexture) {
      try { this.videoTexture.destroy(); } catch {}
      this.videoTexture = null;
    }
    if (this._prevFrameTexture) {
      try { this._prevFrameTexture.destroy(); } catch {}
      this._prevFrameTexture = null;
    }
    // ★ 2.2.6：RIFE 纹理清理 —— mid 输出纹理归渲染器自持；在途 generateMid
    //   可能仍引用它们，统一等队列静默再销毁（Dawn 不再报 Destroyed texture）。
    this._rifeMidTex = null;
    const rifeTexs = [this._rifeOutTex]
      .concat(this._rifeInPool || [this._rifePrevTex, this._rifeCurrTex])
      .concat((this._rifeOutTexs || []).slice(1))
      .concat(this._rifeOutTexs2 || [])
      .filter(Boolean);
    this._rifeOutTex = null;
    this._rifeOutTexs = [];
    this._rifeOutTexs2 = [];
    this._rifePrevTex = null;
    this._rifeCurrTex = null;
    this._rifeInPool = [];
    this._rifeMidTexs = [];
    this._rifeSlots = [];
    this._rifeLastShownTex = null;
    this._rifePairTexB = null;
    this._rifeBgCache = [];
    // ★ 2026-12-23：切镜 GPU 异步检测资源随渲染器释放
    if (this._rifeCutGpu) {
      const g = this._rifeCutGpu;
      this._rifeCutGpu = null;
      for (const b of [g.ubo, g.stats].concat((g.slots || []).map((sl) => sl.buf))) {
        try { b.destroy(); } catch {}
      }
    }
    this._rifeCutGpuInit = null;
    // ★ 2.2.13（C2）：RIFE 输入重采样资源（参数缓冲 / staging 纹理 / view 缓存）
    try { this._rifeInUbo?.destroy(); } catch {}
    try { this._rifeStageTex?.destroy(); } catch {}
    this._rifeInUbo = null;
    this._rifeStageTex = null;
    this._rifeStageView = null;
    this._rifeStageTexW = 0;
    this._rifeStageTexH = 0;
    this._rifeStageBind = null;
    this._rifeStageBindTex = null;
    this._rifeInputViews = null;
    // ★ 2.2.14（C3）：输入计时探针资源
    try { this._rifeInTq?.destroy(); } catch {}
    try { this._rifeInResolve?.destroy(); } catch {}
    try { this._rifeInBuf?.destroy(); } catch {}
    this._rifeInTq = null;
    this._rifeInResolve = null;
    this._rifeInBuf = null;
    this._rifeInProbeOn = false;
    this._rifeInTimes = [];
    const releaseRifeTexs = () => {
      for (const t of rifeTexs) { try { t.destroy(); } catch {} }
    };
    if (rifeTexs.length) {
      if (this.device && this.device.queue && this.device.queue.onSubmittedWorkDone) {
        this.device.queue.onSubmittedWorkDone().then(releaseRifeTexs).catch(releaseRifeTexs);
      } else releaseRifeTexs();
    }
    if (this.canvas && this.canvas.parentElement) {
      this.canvas.parentElement.removeChild(this.canvas);
    }
    this.canvas = null;
    this.context = null;
    this._snapshotCanvas = null;
    this._snapshotCtx = null;
    if (this._positionAcquired) {
      releaseRelativeContainer(this.container);
      this._positionAcquired = false;
    }
    if (this._onNiji) {
      nijiSubscribers.delete(this._onNiji);
      this._onNiji = null;
    }
    this.video = null;
    this.container = null;
    this.nijiLucidCanvas = null;
    this.lastUniformData = null;
    this.uniformBuffer = null;
    // P1-4：释放校准用 buffer 与绿条检测 canvas
    try { this._probeUniform?.destroy(); } catch {}
    this._probeUniform = null;
    // ★ 2.2.9：主管线计时探针资源随渲染器释放
    try { this._mainGpuTq?.destroy(); } catch {}
    try { this._mainGpuResolve?.destroy(); } catch {}
    try { this._mainGpuBuf?.destroy(); } catch {}
    this._mainGpuTq = null;
    this._mainGpuResolve = null;
    this._mainGpuBuf = null;
    this._mainGpuOn = false;
    this._mainGpuTimes = [];
    // 1.3.35：噪声探针的 uniform 同属每渲染器资源，与 _probeUniform 同口径释放
    try { this._noiseUniform?.destroy(); } catch {}
    this._noiseUniform = null;
    // P1-3：撤销尚未触发的校准重试，避免销毁后仍持有 video/device
    if (this._calibrationTimer) {
      clearTimeout(this._calibrationTimer);
      this._calibrationTimer = null;
    }
    this._detectCanvas = null;
    this._detectCtx = null;
    // P1-5：通知 manager 清条目，避免自毁后永久留在 renderers 里
    const cb = this.onDestroyed;
    this.onDestroyed = null;
    if (typeof cb === 'function') {
      try { cb(this); } catch (e) { console.warn('[HDR Vision] onDestroyed error:', e); }
    }
  }
}

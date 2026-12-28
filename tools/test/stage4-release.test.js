'use strict';
// 阶段 4 门禁：预设导出 → 导入往返一致性 + pack 打包验证
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..', '..');

// ============ 加载 settings-schema ============
const schemaSrc = fs.readFileSync(path.join(ROOT, 'src/shared/settings-schema.js'), 'utf8');
const schemaCtx = { console: { warn() {}, log() {}, error() {} } };
schemaCtx.globalThis = schemaCtx;
vm.createContext(schemaCtx);
vm.runInContext(schemaSrc + '\nthis.S = HDRSettings;', schemaCtx);
const S = schemaCtx.S;

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// ============ round-trip：export → normalize → import → deepEqual ============
test('round-trip：默认设置 export → normalize → import 结果一致', () => {
  // DEFAULT_SETTINGS.bt2446a 不含 perception（normalize 才补全），先 normalize original
  const original = S.normalizeSettings(S.deepClone(S.DEFAULT_SETTINGS));
  const exported = JSON.parse(JSON.stringify(original)); // 模拟 exportSettings（JSON.stringify）
  const imported = S.normalizeSettings(exported);        // 模拟 importSettings（normalizeSettings）
  // 逐字段比较（跨 realm 对象不能 deepEqual）
  assert.strictEqual(imported.enabled, original.enabled);
  assert.strictEqual(imported.mappingMode, original.mappingMode);
  assert.strictEqual(imported.renderScale, original.renderScale);
  assert.strictEqual(imported.sdrSliderPercent, original.sdrSliderPercent);
  assert.strictEqual(imported.hdrSourceMode, original.hdrSourceMode);
  assert.strictEqual(imported.hdrPeakNits, original.hdrPeakNits);
  assert.strictEqual(imported.canvasMode, original.canvasMode);
  assert.strictEqual(imported.canvasEncoding, original.canvasEncoding);
  assert.strictEqual(imported.highlightCeiling, original.highlightCeiling);
  assert.strictEqual(imported.outputGain, original.outputGain);
  assert.strictEqual(imported.cropTopPx, original.cropTopPx);
  // performance 组
  assert.strictEqual(imported.performance.autoDegrade, original.performance.autoDegrade);
  assert.strictEqual(imported.performance.memoryBudgetMB, original.performance.memoryBudgetMB);
  assert.strictEqual(imported.performance.force8kDownscale, original.performance.force8kDownscale);
  // bt2446a 组（含 perception 子组）
  assert.strictEqual(imported.bt2446a.exposure, original.bt2446a.exposure);
  assert.strictEqual(imported.bt2446a.saturation, original.bt2446a.saturation);
  assert.strictEqual(imported.bt2446a.perception.strength, original.bt2446a.perception.strength);
  assert.strictEqual(imported.bt2446a.perception.envBrightness, original.bt2446a.perception.envBrightness);
  // dualLayer / deband / sharpen / dither / grain / denoise
  assert.deepStrictEqual(imported.dualLayer, original.dualLayer);
  assert.deepStrictEqual(imported.deband, original.deband);
  assert.deepStrictEqual(imported.sharpen, original.sharpen);
  assert.deepStrictEqual(imported.dither, original.dither);
  assert.deepStrictEqual(imported.grain, original.grain);
  assert.deepStrictEqual(imported.denoise, original.denoise);
});

test('round-trip：修改后设置 export → normalize → import 保持修改值', () => {
  const modified = S.normalizeSettings(S.deepClone(S.DEFAULT_SETTINGS));
  modified.renderScale = 0.5;
  modified.performance.memoryBudgetMB = 512;
  modified.performance.force8kDownscale = true;
  modified.bt2446a.perception.strength = 0.35;
  modified.bt2446a.perception.envBrightness = 20;
  modified.dualLayer.enabled = true;
  modified.dualLayer.layers = 2;
  modified.deband.enabled = false;

  const exported = JSON.parse(JSON.stringify(modified));
  const imported = S.normalizeSettings(exported);

  assert.strictEqual(imported.renderScale, 0.5);
  assert.strictEqual(imported.performance.memoryBudgetMB, 512);
  assert.strictEqual(imported.performance.force8kDownscale, true);
  assert.strictEqual(imported.bt2446a.perception.strength, 0.35);
  assert.strictEqual(imported.bt2446a.perception.envBrightness, 20);
  assert.strictEqual(imported.dualLayer.enabled, true);
  assert.strictEqual(imported.dualLayer.layers, 2);
  assert.strictEqual(imported.deband.enabled, false);
});

test('round-trip：脏值导出 → normalize 夹紧回安全范围', () => {
  const dirty = {
    enabled: true,
    mappingMode: 'bt2446a',
    renderScale: 1e9,                    // 越界
    performance: { memoryBudgetMB: 999, force8kDownscale: 'yes' }, // 越界 + 类型错
    bt2446a: { perception: { strength: 'abc', envBrightness: 200 } }, // 非数值 + 越界
  };
  const imported = S.normalizeSettings(dirty);
  assert.strictEqual(imported.renderScale, 1.0, 'renderScale 夹紧到上界');
  assert.strictEqual(imported.performance.memoryBudgetMB, 512, 'memoryBudgetMB 夹紧到 512');
  assert.strictEqual(imported.performance.force8kDownscale, false, '非布尔回退 false');
  assert.strictEqual(imported.bt2446a.perception.strength, 0, '非数值回退 0');
  assert.strictEqual(imported.bt2446a.perception.envBrightness, 100, '越界夹紧到 100');
});

test('round-trip：部分字段导出 → normalize 补全缺失字段', () => {
  const partial = { enabled: true, mappingMode: 'bt2446a' };
  const imported = S.normalizeSettings(partial);
  // 缺失字段必须回退默认值（先 normalize DEFAULT_SETTINGS 获取补全后的默认值）
  const defaults = S.normalizeSettings(S.deepClone(S.DEFAULT_SETTINGS));
  assert.strictEqual(imported.renderScale, defaults.renderScale);
  assert.strictEqual(imported.performance.memoryBudgetMB, defaults.performance.memoryBudgetMB);
  assert.strictEqual(imported.bt2446a.perception.strength, defaults.bt2446a.perception.strength);
  assert.ok(imported.dualLayer, '缺失组必须补全');
  assert.ok(imported.deband, '缺失组必须补全');
});

// ============ pack.js：RUNTIME_FILES 完整性 ============
test('Phase 3：texture 路径质量门禁存在且已登记（README + 断言齐全）', () => {
  const gatePath = path.join(ROOT, 'tools', 'check-rife-parity.js');
  assert.ok(fs.existsSync(gatePath), 'check-rife-parity.js 必须存在');
  const gate = fs.readFileSync(gatePath, 'utf8');
  for (const anchor of [
    'staticSkip A/B', 'refine A/B', 'determinism', 'staticPsnr', 'flickerAlternations',
    'vramGrowthTex', 'perfFull720', 'setStatic(true)',
  ]) {
    assert.ok(gate.includes(anchor), `parity 门禁缺少断言锚点：${anchor}`);
  }
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  assert.ok(readme.includes('check-rife-parity.js'), 'README 工具表登记 parity 门禁');
  // 性能回归阈值接入 profile-rife --check
  const prof = fs.readFileSync(path.join(ROOT, 'tools', 'profile-rife.js'), 'utf8');
  assert.ok(prof.includes("--check") && prof.includes('RIFE_PERF_MAX_MS'), 'profile-rife --check CI 阈值');
});

test('pack：RUNTIME_FILES 包含所有 renderers 拆分后文件', () => {
  const { RUNTIME_FILES } = require('../pack.js');
  // renderers.js 已拆分为 base.js / video.js / image.js
  assert.ok(RUNTIME_FILES.includes('src/content/base.js'), 'base.js 在清单中');
  assert.ok(RUNTIME_FILES.includes('src/content/video.js'), 'video.js 在清单中');
  assert.ok(RUNTIME_FILES.includes('src/content/image.js'), 'image.js 在清单中');
  // tone-math.js（阶段 2 新增）
  assert.ok(RUNTIME_FILES.includes('src/shared/tone-math.js'), 'tone-math.js 在清单中');
  // 不再包含已删除的 renderers.js
  assert.ok(!RUNTIME_FILES.includes('src/content/renderers.js'), 'renderers.js 不应再在清单中');
});

test('pack：RUNTIME_FILES 所有文件在源码树中存在', () => {
  const { RUNTIME_FILES } = require('../pack.js');
  const absent = RUNTIME_FILES.filter((f) => !fs.existsSync(path.join(ROOT, f)));
  assert.deepStrictEqual(absent, [], '缺失文件: ' + absent.join(', '));
});

test('pack：popup.html 引用的本地资源都在 RUNTIME_FILES 中', () => {
  const { RUNTIME_FILES, checkPopupRefs } = require('../pack.js');
  // checkPopupRefs 不抛即通过
  assert.doesNotThrow(() => checkPopupRefs(ROOT, RUNTIME_FILES));
});

// ============ P1-5 / P1-6：RIFE 集成回归 ============
const readSrc = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('P2-5：RIFE 帧时探针后台计时（不再每帧 await GPU 完成串行化 busy）', () => {
  const src = readSrc('src/content/rife.js');
  const at = src.indexOf('function wallClockDone(device, t0)');
  assert.ok(at >= 0, 'rife.js 缺少共享完成回调 helper');
  const body = src.slice(at, src.indexOf('\nfunction destroy', at));
  assert.ok(!/await device\.queue\.onSubmittedWorkDone/.test(body),
    '不得每帧 await GPU 完成 —— await 把 busy 串行化到 GPU done，取消下一帧输入拷贝的重叠');
  assert.ok(/onSubmittedWorkDone\(\)/.test(body), '完成事件仍被订阅（后台记账）');
  assert.ok(/resolveGpuMs\(wall, timed\)\.then\(\(gpuMs\) =>/.test(body), 'done 回调由共享 helper 统一挂接');
  assert.ok(/performance\.now\(\) - t0/.test(body), '「提交→完成」墙钟在完成回调里取');
  assert.ok(body.includes('gpuMs'), '必须回传 gpuMs 给帧时探针');
  assert.ok(!/const timing = rt\.runT/.test(body), 'runT 返回 void，不能依赖它的返回值');
  assert.equal((body.match(/done: finishGpuDone\(rt, wallClockDone\(device, t0\), timed\)/g) || []).length, 2,
    '单相位与多相位共用同一后台计时路径');
});

test('2.1：帧时探针用中位数 + 降级后 5s 恢复探测（抗单帧毛刺）', () => {
  const src = readSrc('src/content/video.js');
  // 中位数替代均值：单帧提交毛刺（13ms 夹一帧 16ms）不再假降级
  assert.ok(/\.\.\.this\._rifeGpuTimes\]\.sort\(\(a, b\) => a - b\)/.test(src), '探针排序取中位');
  assert.ok(/const mid = sorted\.length % 2/.test(src), '奇偶长度取中位');
  assert.ok(!/this\._rifeGpuTimes\.reduce\(\(a, b\)/.test(src), '均值已移除');
  // 降级记时刻 + 恢复探测冷却
  assert.ok(/this\._rifeDegradeAt = performance\.now\(\)/.test(src), '降级记时刻');
  assert.ok(/performance\.now\(\) - this\._rifeDegradeAt < 5000/.test(src), '恢复探测冷却 5s');
  assert.ok(/this\._rifeDegraded = false;\n\s*this\._rifeDegradeReason = '';\n\s*this\._rifeGpuTimes = \[\];/.test(src), '恢复时清探针窗口');
  assert.ok(/this\._rifeDegradeAt = 0;/.test(src), '构造函数初始化降级时刻');
});

test('2.1：半速 RIFE —— 接近阈值先隔帧，仍超标才降级，余量足恢复全速', () => {
  const src = readSrc('src/content/video.js');
  // 半速门控：奇数帧不生成新 mid，但【不清空】mid（清空会让插值帧与原始帧
  // 交替出现 = 真机闪耀）。渲染侧沿用上一偶数帧的 mid。
  assert.ok(/this\._rifeFrameIdx = \(this\._rifeFrameIdx \+ 1\) & 0x7fff;/.test(src), '帧计数递增');
  const halfAt = src.indexOf('if (this._rifeHalfRate && this._rifePlaybackRate() === 1 && (this._rifeFrameIdx & 1)) {');
  assert.ok(halfAt >= 0, '奇数帧跳过生成');
  const halfBody = src.slice(halfAt, src.indexOf('\n    }', halfAt));
  assert.ok(halfBody.includes('return;'), '奇数帧直接返回');
  assert.ok(!halfBody.includes('_rifeMidTex = null'), '不得清空 mid（否则闪耀）');
  // 降级/半速判定：半速摊销预算 2×limit；半速只对 ≥45fps 源成立（低帧率源
  // 隔帧生成会把有效更新率降到 12/15fps，比 blend 更卡）。
  assert.ok(/if \(mid > limit \* 2\) \{/.test(src), '半速档摊销预算 2×limit');
  assert.ok(/const canHalfRate = fps >= 45 && Math\.abs\(rate - 1\) <= 0\.01 && !halfOff;/.test(src),
    '半速必须按源帧率+倍率门控');
  assert.ok(/} else if \(mid > budget\) \{/.test(src),
    '低帧率源按真实帧间隔判定（装得进不降级）');
  assert.ok(/dataset\?\.rifeHalfRate/.test(src), '半速运行时逃逸阀');
  assert.ok(/mid < limit \* 0\.5/.test(src), '全速恢复边界');
  assert.ok(/RIFE 接近预算上限，切换半速/.test(src), '半速日志');
  assert.ok(/RIFE 余量充足，恢复全速/.test(src), '全速恢复日志');
  // ★ 2.2.36（P0-C）：降档主信号改为 miss 窗口（_rifeNoteSlotHealth → _rifeMissAction）；
  //   2.2.34/35 的 lateDelta 滑期口径退场（rAF 停顿不是 mid 缺席）
  assert.ok(/if \(mid > limit\) \{/.test(src), '预算超标触发降级（半速/严重超标）');
  assert.ok(!src.includes('lateDelta'), '滑期 lateDelta 口径已删除');
  assert.ok(/_rifeNoteSlotHealth\(\)/.test(src) && /_rifeMissAction\(/.test(src),
    'miss 窗口驱动降档动作');
  // 状态作废时清半速标志
  assert.ok(/this\._rifeHalfRate = false;\n\s*this\._rifeTierIdx = 0;[\s\S]{0,60}this\._rifeFrameIdx = 0;/.test(src), '重置清半速');
  assert.ok(/this\._rifeHalfRate = false;/.test(src), '构造初始化');
});

test('2.2.0：帧率未测量不假降级；低帧率源按真实帧间隔判定', () => {
  const src = readSrc('src/content/video.js');
  // _srcFps 每 1s 窗口才刷新 —— RIFE 刚生效时恒为 0。旧代码拿 0 当 1fps
  // 且「0 < 45 不适用半速」直接降级（真机：21.1ms 正常生成被假降级）。
  assert.ok(/const fps = Math\.max\(1, this\._rifeWallSrcFps\(\) \|\| this\._cbFps \|\| 0\);/.test(src),
    '帧率先壁钟实测（倍率×媒体帧率）、未出用回调率兜底');
  assert.ok(/if \(fps > 0\) \{/.test(src), '帧率未就绪时不决策（攒着等首个窗口）');
  assert.ok(/1000 \/ fps/.test(src) && /pairWallMs/.test(src), '预算按真实帧间隔（时基模式按对壁钟跨度）');
  assert.ok(/this\._stepRifeTier\(fps, budget, mid,/.test(src), '超标走 tier 阶梯（最后一级才降级）');
  assert.ok(/源帧率 ' \+ fps \+ 'fps 不适用半速/.test(src), '低帧率降级原因带真实帧率');
  // 低帧率源 mid 在 limit 与 budget 之间 → 保持全速（没有对应断言锚点，
  // 由结构保证：canHalfRate 分支内无 degrade，else-if 只在 mid > budget 时降级）
  assert.ok(/装得进帧间隔，保持全速/.test(src), '低帧率装得进帧间隔的注释口径');
});

test('2.2.26→2.2.27：慢 GPU 自适应质量档（画质档定基准，档位回滞 + 冷却）', () => {
  const src = readSrc('src/content/video.js');
  assert.ok(/const TIER_MULT = \[1, 2 \/ 3, 1 \/ 2, 1 \/ 3\];/.test(src), '四级系数 720p/480p/360p/240p');
  assert.ok(/TIER_MULT\[Math\.min\(idx, TIER_MULT\.length - 1\)\]/.test(src),
    'tier 系数乘进输入尺寸（越界封顶；-1=原生不乘）');
  assert.ok(/_stepRifeTier\(fps, budget, mid,/.test(src), '超标走阶梯而非直接降级');
  assert.ok(/\(this\._rifeTierIdx \|\| 0\) >= TIER_MULT\.length - 1\) \{/.test(src), '最后一级才真降级');
  assert.ok(/this\._rifeTierIdx = \(this\._rifeTierIdx \|\| 0\) \+ 1;/.test(src), '降一级');
  assert.ok(/this\._rifeMidTex = null;[\s\S]{0,80}旧 mid/.test(src),
    '降级输入时作废旧 mid（按旧尺寸采样会错位）');
  assert.ok(/'升回 '/.test(src) && /_rifeOnTierChange\('up'\)/.test(src), '余量充足逐级升回');
  assert.ok(/this\._rifeTierIdx = 0;/.test(src), 'tier 参与重置（换设置/换源）');
  // ★ 2.2.26 回滞与冷却 → ★ 2.2.36（P0-C）改为 miss 锁存 + 60s 干净解锁
  assert.ok(/cleanFor >= 60000 && mid < limit \* 0\.35/.test(src),
    '升档解锁需连续 60s 无 miss 且 gpuMs < limit×0.35');
  assert.ok(/_rifeTierLatchedByMiss = true/.test(src), '降档锁存禁止自动升档');
  assert.ok(/_rifeTierUpBan/.test(src), '升后再次 miss → 本会话永久禁升');
  assert.ok(/this\._rifeTierCooldownUntil = performance\.now\(\) \+ 3000;/.test(src), '换档后 3s 冷却');
  assert.ok(/_rifeTierDownStreak >= 2/.test(src), '低帧率降档需连续 2 个超标窗口');
  assert.ok(/_rifeOnTierChange\(/.test(src), '档位变更走公共路径（预热 + 状态作废）');
  assert.ok(/R\.prewarm\(this\.device, f\.texW, f\.texH\)/.test(src), '切档后台预热新网格（跨档调优继承）');
  // ★ 2.2.32 暂停/恢复拖影修复锚点
  assert.ok(/this\._rifeResumePending = true;/.test(src), 'play/seek 显式标记跨暂停不连续');
  assert.ok(/this\._rifeResumePending \|\| \(prevAt > 0/.test(src),
    'gap 检测用标志 OR 时间阈值兜底（短暂停也必清跨帧状态）');
  assert.ok(/this\._rifePausedDrawAt = now;/.test(src), '暂停期低频定格重绘节流');
  assert.ok(/return this\._rifeMidTex \|\| \(\(this\._rifeHasPrev/.test(src),
    '暂停绘制冻结在最后 mid（不走实时路径画黑帧）');
});

test('2.2.0：tier 降档画面异常 —— 拷贝落内容区 + UV 修正每帧应用', () => {
  const src = readSrc('src/content/video.js');
  // 480p 档 texW=864 而内容宽 853：整幅拷贝把源图横向拉伸 1.25% baked 进
  // 纹理。修复：external 拷贝落内容区（经 canvas 中转 —— WebGPU video 直拷
  // 会应用 cleanAperture 裁剪元数据，2D drawImage 不应用，真机绿框完整
  // 蓝框裁剪即此因）；UV 双轴修正必须每帧应用（布局函数只在画布尺寸变化
  // 时重跑，tier 升降不触发 —— 旧实现 UV 停在旧档系数，升回 720p 后画面
  // 横向压缩 + 偏移）。
  assert.ok(/this\._rifeContentW = f\.contentW;/.test(src)
    && /contentW: factor < 1 \? Math\.floor\(w \* factor\) : w,/.test(src),
    '内容宽按 factor 计算（_rifeFactorFor 统一产出）');
  assert.ok(/const cw = down \? \(this\._rifeContentW \|\| w\) : w;/.test(src)
    && /const ch = down \? \(this\._rifeContentH \|\| h\) : h;/.test(src)
    && /this\._rifeInputWriteUbo\(ubo, cw, ch,/.test(src),
    '降采样重采样按内容区 cw/ch（不是整幅纹理）');
  assert.ok(/let uv = this\._uvParams \|\| null;/.test(src), 'uniform 更新取基础 UV');
  assert.ok(/if \(uv && this\.settings\?\.frameInterpolation >= 2 && !this\._rifeDegraded/.test(src),
    'RIFE 生效且未降级才修正');
  assert.ok(/const kx = this\._rifeContentW \/ this\._rifeTexW;/.test(src), 'x 轴修正 kx');
  assert.ok(/const ky = \(this\._rifeContentH \|\| this\.video\.videoHeight\) \/ this\._rifeTexH;/.test(src),
    'y 轴修正 ky');
  assert.ok(/out\.scaleX = fit\.scaleX \* kx;/.test(src) && /out\.scaleY = fit\.scaleY \* ky;/.test(src),
    '双轴 scale 修正（基于 _uvParamsFit，不含 external pad）');
  assert.ok(/out\.offsetX = fit\.offsetX \* kx;/.test(src) && /out\.offsetY = fit\.offsetY \* ky;/.test(src),
    '双轴 offset 修正');
  assert.ok(/uv = this\._uvParams \|\| null;/.test(src) && /computeUniformData\(\s*this\.settings,\s*this\.canvas\.width,[\s\S]{0,200}uv,/.test(src),
    '修正后的 uv 传给 computeUniformData');
  assert.ok(/tier 升降不触发/.test(src), '注释口径：布局不重跑的问题');
});

test('P1-6：RIFE 输入用 prev/curr 双纹理乒乓，不依赖 videoTexture', () => {
  const src = readSrc('src/content/video.js');
  assert.ok(src.includes('_ensureRifeTextures'), '缺少 RIFE 双纹理初始化');
  const at = src.indexOf('_maybeGenerateRifeMid() {');
  assert.ok(at >= 0, '缺少 RIFE 生成入口');
  const body = src.slice(at, src.indexOf('\n  _createExternalBindGroup', at));
  assert.ok(body.includes('_rifePrevTex') && body.includes('_rifeCurrTex'), '必须用 prev/curr 双纹理');
  assert.ok(body.includes('_rifeHasPrev'), '首帧必须只建立 prev（否则 prev 与 curr 是同一帧）');
  assert.ok(body.includes('_rifeBusy'), '必须有在途守卫，避免覆盖 GPU 正在读的纹理');
  assert.ok(body.includes('_swapRifeTextures'), '成功后必须乒乓交换 prev/curr');

  // RIFE 分支不得再以取帧路径的 videoTexture 为前置条件
  const renderAt = src.indexOf('// ★ 阶段 4：帧混合 / RIFE');
  assert.ok(renderAt >= 0, '找不到渲染后的帧插值分支');
  const renderBody = src.slice(renderAt, renderAt + 1200);
  assert.ok(!renderBody.includes('this.videoTexture'), 'RIFE 分支不得依赖 videoTexture');
});

test('P1-6 回归：external 绑定组 binding 5 有兜底纹理（帧插值关闭时不绑 null）', () => {
  const src = readSrc('src/content/video.js');
  const at = src.indexOf('_createExternalBindGroup() {');
  assert.ok(at >= 0, '缺少 _createExternalBindGroup');
  const body = src.slice(at, src.indexOf('\n  }', at) + 3);
  assert.ok(/binding: 5[^\n]*\|\|[^\n]*toneLut\.view/.test(body),
    'binding 5 必须写 this._prevFrameView() || this.shared.toneLut.view');
});

test('P1-8 回归：copy 绑定组 binding 5 有兜底纹理（2D 快照路径崩溃根因）', () => {
  // 真机取证：解码帧补齐到 1088 时走 copy 路径，binding 5 绑 null 直接
  // createBindGroup 崩溃 → 校验错误超限 → 渲染循环死掉，RIFE 永不启动。
  const src = readSrc('src/content/video.js');
  const at = src.indexOf('_createCopyBindGroup(');
  assert.ok(at >= 0, '缺少 _createCopyBindGroup');
  const body = src.slice(at, src.indexOf('\n  }', at) + 3);
  assert.ok(/binding: 5[^\n]*\|\|[^\n]*toneLut\.view/.test(body),
    'copy 路径 binding 5 必须写 this._prevFrameView() || this.shared.toneLut.view');
});

test('P1-8 回归：RIFE 生效时主管线改用 copy 布局管线（external 布局 Draw 必失败）', () => {
  // 真机取证：external 路径渲染器的管线是 external 布局（binding 0 = texture_external），
  //   而 RIFE 绑定组是 copy 布局（binding 0 = mid 纹理）—— Draw 报
  //   「Bind group layout does not match」并废掉整个 command buffer，连锁出
  //   uncaptured error 风暴。修复：RIFE 生效时逐帧选 copy 管线。
  const src = readSrc('src/content/video.js');
  // 渲染路径的 commandEncoder 是文件里最后一个（前面还有探针/快照路径）
  const at = src.lastIndexOf('const commandEncoder = this.device.createCommandEncoder();');
  assert.ok(at >= 0, '缺少渲染 commandEncoder');
  const seg = src.slice(at, at + 4000);
  assert.ok(/rifeActive[\s\S]{0,200}getCopyPipeline\(this\.canvasFormat\)/.test(seg),
    'RIFE 生效时必须选 this.shared.getCopyPipeline(this.canvasFormat)');
  assert.ok(/renderPass\.setPipeline\(pipeline\)/.test(seg),
    '渲染必须用选出的 pipeline（不是固定 this.pipeline）');
});

test('P1-8 回归：RIFE 16 对齐补齐（1080p 不再静默不生成）', () => {
  // 1920×1080 高非 16 倍数：旧代码静默 return，1080p 永不生效。
  //   修复：纹理补齐到 ceil(h/16)*16，底部经 external copy 的 sourceRect
  //   拉伸最后一行补齐（纹理间 copy 在不同 Chrome/Dawn 版本校验不一致）。
  const src = readSrc('src/content/video.js');
  const at = src.indexOf('_rifeFactorFor(w, h, tierIdxOverride) {');
  assert.ok(at >= 0, '缺少 _rifeFactorFor');
  const body = src.slice(at, src.indexOf('\n  }', at) + 3);
  // 2.1：系数 factor 参与补齐（rifeDownscale 时纹理尺寸是 内容×factor 再补齐）
  assert.ok(/Math\.ceil\(w \* factor \/ 16\) \* 16/.test(body)
    && /Math\.ceil\(h \* factor \/ 16\) \* 16/.test(body),
    'RIFE 纹理必须按 内容×factor 补齐到 16 的倍数');
  // ★ 2.2.13（C2）：底部补齐改由 GPU 重采样 shader 的 uv clamp 拉伸边缘像素
  //   （取代旧的 external copy sourceRect 两段式拷贝）
  const shaderSrc = readSrc('src/content/shaders.js');
  assert.ok(shaderSrc.includes('clamp(vec2<f32>(position.x / rifeParams.contentX, position.y / rifeParams.contentY), vec2<f32>(0.0), vec2<f32>(1.0))'),
    '补齐行/列由重采样 shader 的 uv clamp 拉伸边缘像素');
  const copyFn = src.indexOf('_copyVideoToRifeTex(tex, w, h) {');
  assert.ok(copyFn >= 0 && !/copyTextureToTexture/.test(src.slice(copyFn, src.indexOf('\n  }', copyFn))),
    'RIFE 取帧不得用 copyTextureToTexture（版本校验不一致）');
  assert.ok(!/w % 16 !== 0 \|\| h % 16 !== 0/.test(src),
    '不得因源高非 16 倍数而静默放弃');
});

test('跨域视频：RIFE 输入拷贝失败标记永久跳过 + 准入消息含帧插值说明', () => {
  const src = readSrc('src/content/video.js');
  // _copyVideoToRifeTex 的 catch 区分跨域污染（SecurityError）→ 标记
  // _rifeCorsBlocked，不再逐帧静默尝试；其余失败照旧返回 false。
  const copyFn = src.indexOf('_copyVideoToRifeTex(tex, w, h) {');
  const copyBody = src.slice(copyFn, src.indexOf('\n  }', copyFn));
  assert.ok(/catch \(e\)/.test(copyBody), 'catch 必须带异常对象（区分污染）');
  assert.ok(/_rifeCorsBlocked = true/.test(copyBody), 'SecurityError → 永久跳过标记');
  assert.ok(/_rifeCorsLogged/.test(copyBody), '污染日志一次性');
  // _maybeGenerateRifeMid 入口短路（全 src 锚点 —— 函数体内嵌套大括号不可靠切片）
  assert.ok(/if \(this\._rifeCorsBlocked\) return;/.test(src), '入口短路');
  // 构造函数声明
  assert.ok(/this\._rifeCorsBlocked = false/.test(src), '标志初始化');
  // managers 准入消息明确说明 RIFE 一并跳过
  const mgrSrc = fs.readFileSync(path.join(ROOT, 'src/content/managers.js'), 'utf8');
  assert.match(mgrSrc, /已跳过增强（含 RIFE 帧插值）/, '跨域跳过消息含帧插值说明');
  assert.match(mgrSrc, /DRM 保护（EME），浏览器不允许读帧，已跳过增强（含 RIFE 帧插值）/, 'DRM 同口径');
});

// ============ Phase 1 稳定性回归（P0/P1） ============
test('P0：HDR 源不做 RIFE（mid 是 8bit SDR，按 PQ 解码会错色/闪烁）', () => {
  const src = readSrc('src/content/video.js');
  const at = src.indexOf('_maybeGenerateRifeMid() {');
  assert.ok(at >= 0, '缺少 RIFE 生成入口');
  const body = src.slice(at, src.indexOf('\n  _createExternalBindGroup', at));
  assert.ok(/if \(this\.hdrMode > 0\) \{/.test(body), '必须按 hdrMode 门控 RIFE');
  const gate = body.slice(body.indexOf('if (this.hdrMode > 0) {'));
  const gateBody = gate.slice(0, gate.indexOf('\n    }'));
  assert.ok(gateBody.includes('this._rifeMidTex = null'), '门控时必须清掉残留 mid（防按 HDR 采样）');
  assert.ok(/HDR 源不支持 RIFE 帧插值/.test(gateBody), '一次性说明日志');
  assert.ok(/this\._rifeHdrLogged = false;/.test(src), '日志标志初始化');
});

test('P0：ensureRT 按 device+尺寸键控、失败退避、权重缓存、await 在 try 内', () => {
  const src = readSrc('src/content/rife.js');
  assert.ok(/let _rtKey = ''/.test(src) && /let _rtDevice = null/.test(src),
    'rt 必须同时按尺寸与 device 键控（分辨率/设备切换都要重建）');
  assert.ok(/for \(const f of _initFlights\) \{[\s\S]{0,160}if \(f\.device === device && f\.key === key\)/.test(src), '同键单飞（_initFlights 唯一事实源）');
  assert.ok(/const INIT_RETRY_MS = 30000;/.test(src) && /_initBackoff/.test(src)
    && /initBackedOff\(key, device\)/.test(src), '失败退避 30s 且按尺寸键隔离');
  assert.ok(/_weightCache\.bin/.test(src), '权重必须缓存（重建不重新 fetch 2.9MB）');
  // await ensureRT 必须在 try 内 —— 否则初始化失败会变成未捕获异常/永久 rejected
  const at = src.indexOf('async function generateMid');
  const body = src.slice(at, src.indexOf('\nfunction destroy', at));
  assert.ok(body.indexOf('try {') < body.indexOf('await ensureRT'), 'ensureRT 必须在 try 内');
  // 旧实例在新实例建成后、队列静默后释放
  assert.ok(/onSubmittedWorkDone\(\)\.then\(release\)/.test(src), '旧 rt 延迟释放');
  // mid 纹理也要按 device 键控
  assert.ok(/_midTexDevice === device/.test(src), 'mid 纹理按 device 键控');
});

test('P1-4：RIFE 绑定组缓存按纹理身份失效 + 重置清缓存', () => {
  const src = readSrc('src/content/video.js');
  assert.ok(/this\._rifeBindGroupTex !== this\._rifeMidTex/.test(src), '缓存键含纹理身份');
  assert.ok(/this\._rifeBindGroupTex = this\._rifeMidTex;/.test(src), '写入纹理身份');
  const at = src.indexOf('_resetRifeState() {');
  const body = src.slice(at, src.indexOf('\n  }', at) + 3);
  assert.ok(/this\._rifeBindGroup = null;/.test(body), '重置必须清绑定组');
  assert.ok(/this\._rifeBindGroupTex = null;/.test(body), '重置必须清纹理身份');
});

test('P1-5：mid 转储 bytesPerRow 对齐 256（否则静默失败）', () => {
  const src = readSrc('src/content/video.js');
  assert.ok(/const bpr = Math\.ceil\(dw \* 4 \/ 256\) \* 256;/.test(src), 'bpr 必须是 256 倍数');
  assert.ok(/bytesPerRow: bpr/.test(src), 'copyTextureToBuffer 用对齐后的 bpr');
  assert.ok(/rgba\.set\(src\.subarray\(y \* bpr, y \* bpr \+ dw \* 4\)/.test(src), '按行切片还原紧密缓冲');
});

test('2.2.0：rifeDump 转储 mid + 输入双图（定位裁剪层级）', () => {
  const src = readSrc('src/content/video.js');
  assert.ok(/this\._dumpTex\(this\._rifeMidTex, this\._rifeMidW, this\._rifeMidH, 'red'\);/.test(src),
    'mid 红框转储');
  assert.ok(/this\._dumpTex\(this\._rifeCurrTex, this\._rifeTexW, this\._rifeTexH, 'blue'\);/.test(src),
    '输入蓝框转储（输入也裁 → 拷贝源头；输入完整 mid 裁 → 模型路径）');
  assert.ok(/GPUTextureUsage\.TEXTURE_BINDING \| GPUTextureUsage\.COPY_DST \|\s*\n\s*GPUTextureUsage\.RENDER_ATTACHMENT \| GPUTextureUsage\.COPY_SRC/.test(src),
    '输入纹理带 COPY_SRC（诊断转储 copyTextureToBuffer 需要）');
  assert.ok(/border:2px solid ' \+ border/.test(src), '边框色参数化');
  assert.ok(/const side = border === 'red' \? 0 : 340;/.test(src),
    '红蓝框左右并排（red 靠右、blue 左移 340px）');
  assert.ok(/gcv\.getContext\('2d'\)\.drawImage\(this\.video, 0, 0, vw, vh\)/.test(src),
    '绿框 = 2D canvas 直绘 video（绕开 WebGPU 拷贝路径，定位裁剪源头）');
  assert.ok(/源 ' \+ this\.video\.videoWidth \+ 'x' \+ this\.video\.videoHeight/.test(src),
    '几何日志带源尺寸（诊断缺省 datum）');
});

test('2.2.13（C2）：RIFE 输入拷贝改 GPU 重采样（去 2D canvas 中转）', () => {
  const src = readSrc('src/content/video.js');
  const shaderSrc = readSrc('src/content/shaders.js');
  // 不再有中转 canvas / drawImage / canvas 快照
  assert.ok(!/_rifeInputCanvas/.test(src), '不得残留 canvas 中转');
  assert.ok(!/getContext\('2d'\)\.drawImage\(this\.video, 0, 0, cw, ch\)/.test(src), '不得再 2D drawImage 缩放');
  const at = src.indexOf('_copyVideoToRifeTex(tex, w, h) {');
  assert.ok(at >= 0, '缺少 _copyVideoToRifeTex');
  const body = src.slice(at, src.indexOf('\n  }', at));
  // 首选 external 零拷贝源（与主管线同源，避开 video 直拷的 cleanAperture 裁剪）
  assert.ok(body.includes('shared.getRifeInputPipeline(true)'), '首选 external 重采样管线');
  assert.ok(body.includes('device.importExternalTexture({ source: this.video })'), 'external 零拷贝源');
  assert.ok(/shared\.getRifeInputLayout\(true\)/.test(body), 'external 参数绑定组');
  assert.ok(body.includes('_externalPad()'), '补齐行裁切取实测 pad 口径');
  // copy 路径兜底：staging 1:1 拷贝 + copy 变体重采样（不再有 canvas）
  assert.ok(body.includes('shared.getRifeInputPipeline(false)'), 'copy 变体兜底管线');
  assert.ok(body.includes('this._ensureRifeStage(w, h)'), 'staging 纹理按源尺寸');
  assert.ok(/\{ texture: stage\.tex, premultipliedAlpha: false \},\s*\[w, h\]/.test(body), 'staging 1:1 拷贝当前帧');
  assert.ok(/this\._rifeInputDraw\(pipeline, bg, targetView\)/.test(body), 'external 走统一重采样绘制');
  assert.ok(/this\._rifeInputDraw\(pipelineCopy, this\._rifeStageBind, targetView\)/.test(body), 'copy 走统一重采样绘制');
  // 重采样 shader 两变体
  assert.ok(shaderSrc.includes("const rifeInputShaderCode = rifeInputShaderBody(\n  'texture_external',\n  'textureSampleBaseClampToEdge(rifeSourceTexture, rifeSourceSampler, srcUv)'"),
    'external 变体用 texture_external + textureSampleBaseClampToEdge');
  assert.ok(shaderSrc.includes("const rifeInputShaderCopy = rifeInputShaderBody(\n  'texture_2d<f32>',\n  'textureSampleLevel(rifeSourceTexture, rifeSourceSampler, srcUv, 0.0)'"),
    'copy 变体用 texture_2d + textureSampleLevel（显式 LOD）');
  assert.ok(!/drawImage\(this\.video/.test(body), '输入拷贝路径无 drawImage');
});

test('P1-2：GPU 错误风暴收口（10s >8 次 → 暂停 RIFE）', () => {
  const src = readSrc('src/content/video.js');
  assert.ok(/st\.count > 8 && !st\.storm/.test(src), '10s 窗口 >8 次判定风暴');
  assert.ok(/_watchGpuErrors\(this\.device\)/.test(src), '构造时挂监听');
  assert.ok(/addEventListener\('uncapturederror'/.test(src), '监听 uncapturederror');
  // 状态挂函数属性：测试 harness 会重复 eval 同一上下文，顶层 const 会冲突
  assert.ok(/_gpuErrorState\._states \|\| \(_gpuErrorState\._states = new WeakMap\(\)\)/.test(src),
    '状态必须挂在函数属性上（避免重复声明）');
  const at = src.indexOf('_maybeGenerateRifeMid() {');
  const body = src.slice(at, src.indexOf('\n  _createExternalBindGroup', at));
  assert.ok(/_gpuErrorStorm\(this\.device\)/.test(body), '生成入口必须检查风暴标志');
});

test('P1-3：静态早退进入需连续 2 次判定（防 refine 开关颤振）', () => {
  const src = readSrc('src/content/rife-rt.js');
  assert.ok(/let prevStatic = false, staticStreak = 0;/.test(src), '迟滞状态');
  assert.ok(/staticStreak\+\+; if \(staticStreak >= 2\) prevStatic = true;/.test(src), '连续 2 次才进入');
  assert.ok(/staticStreak = 0; prevStatic = false;/.test(src), '运动立即退出');
});

// ============ 静态场景早退（refine 链跳过） ============
test('静态早退：stat 探针的缓冲区用法合法（MAP_READ 不与 STORAGE 混用）', () => {
  const src = readSrc('src/content/rife-rt.js');
  // WebGPU 规范：MAP_READ 只能与 COPY_DST 组合 —— 读回必须走独立 staging
  const at = src.indexOf('const statBuf =');
  assert.ok(at >= 0, '缺少 stat 缓冲区');
  const seg = src.slice(at, at + 800);
  assert.ok(/bufBytes\(8, GPUBufferUsage\.STORAGE_BINDING\)/.test(seg),
    'statBuf 必须是 8 字节（2 个 u32 槽：max + count），且不含 MAP_READ');
  assert.ok(!/STORAGE_BINDING \| GPUBufferUsage\.MAP_READ/.test(seg), '不得混用 STORAGE 与 MAP_READ');
  assert.ok(/usage: GPUBufferUsage\.MAP_READ \| GPUBufferUsage\.COPY_DST/.test(seg),
    'staging 只带 MAP_READ | COPY_DST');
  // 读回副本与 stat 清零同属本帧 submit（不额外增加提交）
  assert.ok(/enc\.clearBuffer\(statBuf\)/.test(src), 'stat 每 mid 清零');
  assert.ok(/enc\.copyBufferToBuffer\(statBuf, 0, statStage, 0, 8\)/.test(src),
    'stat 副本随同一 submit 出队');
});

test('静态早退：判据用超阈样本占比，不是单点 max（噪声底不可分）', () => {
  const src = readSrc('src/content/rife-rt.js');
  assert.ok(/const STATIC_SHARE = 0\.01/.test(src), '占比阈值常量');
  // 相同帧实测 max≈0.55px、运动帧≈1.30px —— 单看 max 无法分离
  assert.ok(/cnt <= Math\.max\(4, \(W8 \* H8\) \* STATIC_SHARE\)/.test(src),
    '判据 = 超阈样本数 ≤ max(4, 像素数×占比)');
  assert.ok(/atomicMax\(&stat\[0\], bitcast<u32>\(mag\)\)/.test(src), 'max 仅作诊断');
  assert.ok(/atomicAdd\(&stat\[1\], 1u\)/.test(src), 'count 是主判据');
  // WGSL 不允许 `let a = x, b = y;`（曾因此编译失败）
  assert.ok(!/let \w+ = [^;]+, \w+ = [^;]+;/.test(src.slice(src.indexOf('function wgslFlowStat'), src.indexOf('function wgslFlowStat') + 1200)),
    'WGSL let 声明必须逐条写');
});

test('静态早退：仅 sparse+direct+refine 生效，非 sparse 不跳（防陈旧残差）', () => {
  const src = readSrc('src/content/rife-rt.js');
  assert.ok(/staticSkip = true, staticThr = 0\.5/.test(src), '默认开启，阈值 0.5px');
  assert.ok(/direct && staticSkip && refi && sparseRefine/.test(src),
    '探针只在 direct+sparse+refine 组合构建');
  assert.ok(/refi && !\(prevStatic && rSparse\)/.test(src),
    '跳过门控要求 rSparse（非 sparse 的 rResT 不清零，会折入陈旧残差）');
});

test('静态早退：探针每 2 帧采样（full 模式每次），决策由 rife.js 回灌', () => {
  const src = readSrc('src/content/rife.js');
  const at = src.indexOf('function wallClockDone(device, t0)');
  assert.ok(at >= 0, '缺少共享完成回调 helper');
  const body = src.slice(at, src.indexOf('\nasync function generateMid', at));
  assert.ok(/rt\.pollStatic\(\)/.test(body), '读回 flow 统计');
  assert.ok(/rt\.setStatic\(skip\)/.test(body),
    '统计武装下一 mid（一帧延迟），并受 dataset 逃逸阀约束');
  assert.ok(/_staticProbeTick\+\+ & 1/.test(body), '默认每 2 帧采样一次（静态场景持久，延迟无感）');
  assert.ok(/_fullStaticMode\(\)/.test(body), 'full 模式每次采样（挂起期间退出要快）');
  assert.ok(body.indexOf('onSubmittedWorkDone') < body.indexOf('pollStatic'),
    '读回挂在完成回调上（mapAsync 自带队列同步）');
  assert.equal((src.match(/done: finishGpuDone\(rt, wallClockDone\(device, t0\), timed\)/g) || []).length, 2,
    '单相位与多相位生成共用同一完成回调');
});

test('P2-4→2.2.28：画质档决定基准系数（1080p 档 >1080 源基准 1080p、720p 档锁 720p，原画直喂）', () => {
  const src = readSrc('src/content/video.js');
  // 2.2.26：系数计算抽成 _rifeFactorFor（自适应质量档与基准档共用），
  //   2.2.27：再按画质档（rifeQualityMode）分基准 —— _ensureRifeTextures 委托它
  const at = src.indexOf('_rifeFactorFor(w, h, tierIdxOverride) {');
  assert.ok(at >= 0, '缺少 _rifeFactorFor');
  const body = src.slice(at, src.indexOf('\n  }', at) + 3);
  assert.ok(/rifeQualityMode \|\| '1080p'/.test(body), '画质档枚举（缺省 1080p）');
  assert.ok(/mode === 'original'/.test(body), '原画档：不做降采样');
  assert.ok(/mode === '1080p'/.test(body) && /longEdge > 1080/.test(body),
    '1080p 档：>1080 源基准降采样');
  assert.ok(/Math\.min\(1920 \/ w, 1080 \/ h\)/.test(body), '1080p 档目标真 1080p（fit 进 1920×1080）');
  assert.ok(/else if \(longEdge > 720\)/.test(body),
    '720p 档（else 分支）：>720 源基准降采样');
  assert.ok(/Math\.min\(1280 \/ w, 720 \/ h\)/.test(body), '720p 档目标真 720p（fit 进 1280×720）');
  // ★ 2.2.30 修复锚点：基准系数必须 clamp ≤1 —— 长边介于基准与框之间的源
  //   （如 720p 源在 1080p 档）会被 min(w框/w, h框/h) 算出 >1 的上采样，纹理
  //   放大但 contentW/contentH 仍按源尺寸填 → padding 黑边污染 flow → 抖动
  assert.ok(/Math\.min\(1, Math\.min\(1920 \/ w, 1080 \/ h\)\)/.test(body),
    '1080p 档基准系数 clamp ≤1（防 720p/810p 源上采样）');
  assert.ok(/Math\.min\(1, Math\.min\(1280 \/ w, 720 \/ h\)\)/.test(body),
    '720p 档基准系数 clamp ≤1（防 540p 源上采样）');
  // ★ 2.2.31 修复锚点：1080p 档 floorIdx=0（不得留 -1）—— idx=-1 与 0 系数相同
  //   是空转档，0→-1 会触发 _rifeOnTierChange 清空 mid/槽位 → 无谓卡顿
  assert.ok(/floorIdx = 0;\s*\n\s*\}\s*\n\s*\}\s*else if \(longEdge > 720\)/.test(body),
    '1080p 档下限收紧到基准档 0（不留空转 -1 触发状态清空）');
  assert.ok(/TIER_MULT\[Math\.min\(idx, TIER_MULT\.length - 1\)\]/.test(body),
    '2.2.26/27：质量档系数叠乘在基准档之上（自适应档继承基准降采样）');
  const ensureAt = src.indexOf('_ensureRifeTextures(w, h) {');
  assert.ok(ensureAt >= 0 && /const f = this\._rifeFactorFor\(w, h\);/.test(
    src.slice(ensureAt, src.indexOf('\n  }', ensureAt))),
    '_ensureRifeTextures 必须委托 _rifeFactorFor（防两处系数计算分叉）');
});

test('2.2.29：线性光 flow 估计（#2-B）—— prep shader 按 flag 解码，选项全链路贯通', () => {
  const rtSrc = readSrc('src/content/rife-rt.js');
  // s2l 解码函数（分段 sRGB 曲线）+ 四个 prep 生成器都带 lin 参数
  assert.ok(/fn s2l\(c: vec3<f32>\) -> vec3<f32>/.test(rtSrc), 's2l 解码函数存在');
  assert.ok(/pow\(\(c \+ vec3<f32>\(0\.055\)\) \/ vec3<f32>\(1\.055\), vec3<f32>\(2\.4\)\)/.test(rtSrc),
    's2l 用标准 sRGB→linear 曲线（gamma 2.4 段）');
  for (const fn of ['wgslPrepFull', 'wgslPrepQuarter', 'wgslPrepFullTex', 'wgslPrepQuarterTex', 'wgslPrepQuarterTex6']) {
    assert.ok(new RegExp('function ' + fn + '\\([^)]*lin').test(rtSrc), fn + ' 带 lin 参数');
    assert.ok(new RegExp(fn + '\\([^)]*linearFlow').test(rtSrc) || /linearFlow/.test(rtSrc),
      fn + ' 接线处存在');
  }
  // flag on 时 emit s2l、off 时不 emit（shader 文本分叉 → 管线隔离）
  assert.ok(/\$\{lin \? WGSL_S2L : ''\}/.test(rtSrc), 'lin 片段按 flag emit');
  assert.ok(/let d0 = s2l\(c0\); let d1 = s2l\(c1\)/.test(rtSrc), 'RGB 平面解码点（timestep 不碰）');
  // createRT option + 返回暴露 + rife.js 读 dataset 标志并扩 RT/tune 缓存 key
  assert.ok(/linearFlow = false \}\)/.test(rtSrc), 'createRT linearFlow option（默认关）');
  assert.ok(/pollStaticRaw, stats, linearFlow/.test(rtSrc), 'linearFlow 暴露给诊断');
  const rifeSrc = readSrc('src/content/rife.js');
  assert.ok(/dataset\?\.rifeLinearFlow/.test(rifeSrc) || /dataset\.rifeLinearFlow/.test(rifeSrc),
    'rife.js 读 dataset.rifeLinearFlow 标志');
  assert.ok(/\+ \(lin \? ':lin' : ''\)/.test(rifeSrc), 'RT 缓存 key 按 flag 分叉');
  // ★ 2.2.31 修复锚点：RT 缓存 key 必须同源 —— findReadyRT(isReady)/getRuntimeInfo
  //   也要带 ':lin' 后缀（旧实现仍用无后缀 key → isReady 永远 false → RIFE 停在
  //   warming 不生成 → 退回实时源帧出现规律性抖动）
  assert.ok(/function rtCacheKey\(w, h\)/.test(rifeSrc), 'RT 缓存 key 统一入口存在');
  assert.ok(/const key = rtCacheKey\(w, h\);/.test(rifeSrc), 'findReadyRT 用统一 key（不丢 :lin 后缀）');
  const frAt = rifeSrc.indexOf('function findReadyRT(');
  assert.ok(frAt >= 0 && /const key = rtCacheKey\(w, h\);/.test(rifeSrc.slice(frAt, frAt + 300)),
    'findReadyRT 与 ensureRT 同 key 口径');
  const grAt = rifeSrc.indexOf('function getRuntimeInfo(');
  assert.ok(grAt >= 0 && /const key = rtCacheKey\(w, h\);/.test(rifeSrc.slice(grAt, grAt + 800)),
    'getRuntimeInfo 与 ensureRT 同 key 口径');
  assert.ok(/\(lin \? '\|lin' : ''\)/.test(rifeSrc), 'tune 缓存 key 按 flag 分叉');
  assert.ok(/linearFlow: lin/.test(rifeSrc), 'createRT 收到 linearFlow');
  // video.js：设置同步 dataset 标志 + 变化作废在途状态
  const vSrc = readSrc('src/content/video.js');
  assert.ok(/dataset\.rifeLinearFlow = settings\.rifeLinearFlow \? '1' : ''/.test(vSrc),
    'updateSettings 同步 dataset 标志');
  assert.ok(/prev\.rifeLinearFlow !== settings\.rifeLinearFlow\) this\._resetRifeState/.test(vSrc),
    '开关变化作废在途 RIFE 状态（新 shader 管线生效）');
});

test('Phase 2 可选：静态全图挂起（10 次迟滞进入 + 每 6 帧刷新统计）', () => {
  const rifeSrc = readSrc('src/content/rife.js');
  assert.ok(/const FULL_STATIC_VERDICTS = 10/.test(rifeSrc), '进入需连续 10 次静态判定');
  assert.ok(/_fullStaticStreak/.test(rifeSrc) && /_fullStaticArmed = true/.test(rifeSrc),
    '计数达标才挂起');
  assert.ok(/isFullStatic/.test(rifeSrc) && /globalThis\.HdrRife = \{[^}]*isFullStatic/.test(rifeSrc),
    'isFullStatic 暴露给 video.js');
  const src = readSrc('src/content/video.js');
  const at = src.indexOf('_maybeGenerateRifeMid() {');
  const body = src.slice(at, src.indexOf('\n  _createExternalBindGroup', at));
  assert.ok(/globalThis\.HdrRife\.isFullStatic/.test(body), '生成入口挂起门控');
  assert.ok(/% 6 !== 0/.test(body), '每 6 帧仍生成一次（刷新运动统计，防永久卡死）');
  assert.ok(/this\._rifeFullStaticTick = 0/.test(src), '计数初始化/重置');
});

test('P2-5：帧时探针窗口抽成 _noteRifeGpuMs，由 done 回调喂入', () => {
  const src = readSrc('src/content/video.js');
  assert.ok(/_noteRifeGpuMs\(gpuMs, pairWallMs\)/.test(src), '探针窗口独立成方法');
  assert.ok(/result\.done\.then\(\(gpuMs\) => this\._noteRifeGpuMs\(gpuMs, genPairWall\)\)/.test(src),
    'GPU 耗时由完成回调喂入（不阻塞 busy 释放）');
  assert.ok(/Number\.isFinite\(gpuMs\)/.test(src), '设备丢失（null 读数）要丢弃');
});

// ============ 执行 ============
(async () => {
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log(`✔ ${t.name}`);
    } catch (e) {
      failed++;
      console.error(`✖ ${t.name}\n  ${e.message}`);
    }
  }
  console.log(`\n${tests.length - failed}/${tests.length} 通过`);
  process.exit(failed ? 1 : 0);
})();

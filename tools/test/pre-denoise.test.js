'use strict';
// 1.3.35：B1 前置去噪 —— 源码锚点 + 行为测试
//
// 覆盖：
//   - uniform 2 新字段进单源模板（UNIFORM_FIELDS，48 → 50）
//   - applyPreDenoise 只在 video 模板（图片路径不接）
//   - 插入点在 deband 之前（SDR 路径 + HDR 分支共用单点）
//   - 域一致性：环采样走 sampleRingWithStats（读 videoTexture，1.3.29 约定）
//   - 早退守卫（enabled > 0.5 && strength >= 0.01，与 CAS 同构）
//   - 幅度门控常量（DETAIL.denoiseGuardLo/Hi/Sigma/RadiusPx 插值进模板）
//   - debandOnlyColor 随 B1 更新（deband 关闭时 detail 参考源拿到去噪值）
//   - schema：默认值 / RANGES / v19 迁移 / normalize clamp
//   - computeUniformData 填充 2 字段（真实函数跑 vm）
//   - 基线 harness 天然旁路（BASE 不含新字段 —— 零初始化 uniform）

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const test = require('node:test');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const shaders = read('src/content/shaders.js');
const utilsSrc = read('src/content/utils.js');
const schemaSrc = read('src/shared/settings-schema.js');
const baselineSrc = read('tools/baseline.js');

// ---------- 加载 schema（真实模块，vm 隔离） ----------
const ctx = { console };
ctx.globalThis = ctx;
vm.createContext(ctx);
vm.runInContext(read('src/shared/tone-math.js'), ctx);
vm.runInContext(schemaSrc, ctx);
const S = ctx.HDRSettings;

// ---------- UNIFORM_FIELDS 索引（文本提取，与 shaders.js 单源一致） ----------
const fieldsMatch = shaders.match(/const UNIFORM_FIELDS = \[([\s\S]*?)\];/);
assert.ok(fieldsMatch, 'UNIFORM_FIELDS 锚点丢失');
const FIELDS = fieldsMatch[1].match(/'([^']+)'/g).map((s) => s.slice(1, -1));
const U = Object.fromEntries(FIELDS.map((n, i) => [n, i]));

// ---------- 抽取 utils.js 顶层函数（花括号配对） ----------
function loadUtilsFn(names, extraCtx) {
  const sandbox = { console, HDRSettings: S, ...extraCtx };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  for (const name of names) {
    const at = utilsSrc.indexOf(`function ${name}(`);
    if (at < 0) throw new Error(`测试锚点丢失：utils.js 里找不到 ${name}()`);
    let depth = 0;
    let end = -1;
    for (let i = utilsSrc.indexOf('{', at); i < utilsSrc.length; i++) {
      if (utilsSrc[i] === '{') depth++;
      else if (utilsSrc[i] === '}' && --depth === 0) { end = i + 1; break; }
    }
    vm.runInContext(utilsSrc.slice(at, end), sandbox);
  }
  return sandbox;
}

// ==================================================================
// uniform 字段
// ==================================================================
test('行为：UNIFORM_FIELDS 含 2 个新字段（denoiseEnabled/denoiseStrength）', () => {
  for (const f of ['denoiseEnabled', 'denoiseStrength']) {
    assert.ok(FIELDS.includes(f), `缺字段 ${f}`);
  }
  assert.equal(FIELDS.length, 56, '48 -> 50 -> 51 -> 52 -> 54 -> 56 (boundTexel fields)');
});

test('行为：applyPreDenoise 只在 video 模板（图片路径不接）', () => {
  // 定义 1 次 + fragmentMain 调用 1 次；image 模板区（文件尾部）不得出现
  assert.equal((shaders.match(/applyPreDenoise/g) || []).length, 2,
    '定义 + 调用各一次');
  const imageAt = shaders.indexOf('const imageShaderCode = `');
  assert.ok(imageAt > 0, 'image 模板锚点丢失');
  assert.doesNotMatch(shaders.slice(imageAt), /applyPreDenoise/,
    '图片 shader 不含去噪（一次性渲染，无噪声场景）');
});

// ==================================================================
// 插入点与域一致性
// ==================================================================
test('行为：插入点在 deband 之前 —— SDR 路径与 HDR 分支共用单点', () => {
  const b1At = shaders.indexOf('uniforms.denoiseEnabled > 0.5 && uniforms.denoiseStrength >= 0.01');
  assert.ok(b1At > 0, 'B1 守卫锚点丢失');
  const hdrBranchAt = shaders.indexOf('if (uniforms.hdrSourceMode > 0.5) {');
  assert.ok(hdrBranchAt > b1At, 'B1 必须在 HDR 分支之前（hdrIn = color 拿到去噪值）');
  // SDR 的 deband 块在 HDR 分支之后（文件里第一个 deband 块属于 HDR 分支）
  const sdrDebandAt = shaders.indexOf('if (uniforms.debandEnabled > 0.5) {', hdrBranchAt);
  assert.ok(sdrDebandAt > b1At, 'B1 必须在 SDR deband 之前');
  // 调用点紧跟守卫（同一 if 块内）
  const callAt = shaders.indexOf('color = applyPreDenoise(uv, color);', b1At);
  assert.ok(callAt > 0 && callAt < sdrDebandAt, '调用在守卫块内、deband 之前');
});

test('行为：域一致性 —— 环采样走 sampleRingWithStats（读 videoTexture）', () => {
  // 1.3.29 约定：B1 的环读原始纹理、center 用调用方传入值，全程编码域。
  // 与 deband 同口径 —— applyPreDenoise 必须复用 sampleRingWithStats，
  // 不得自己另写一套采样（另写必然漂移成「中心一个域、邻域另一个域」）。
  const fnAt = shaders.indexOf('fn applyPreDenoise(');
  assert.ok(fnAt > 0, 'applyPreDenoise 定义锚点丢失');
  const fnEnd = shaders.indexOf('\n}\n', fnAt);
  const fnBody = shaders.slice(fnAt, fnEnd);
  assert.match(fnBody, /sampleRingWithStats\(uv,/,
    '必须复用 sampleRingWithStats（与 deband 同域口径）');
  assert.doesNotMatch(fnBody, /textureSampleBaseClampToEdge/,
    '不得绕开 sampleRingWithStats 直接采样（域口径漂移源）');
  assert.match(fnBody, /uniforms\.denoiseStrength/,
    '强度从 uniform 来（不硬编码）');
});

test('行为：早退守卫 —— enabled > 0.5 && strength >= 0.01（与 CAS 同构）', () => {
  const guard = 'uniforms.denoiseEnabled > 0.5 && uniforms.denoiseStrength >= 0.01';
  assert.ok(shaders.includes(guard), '守卫表达式锚点丢失');
  // enabled=0 或 strength<0.01 时整段跳过 —— 默认配置（denoise 关）零采样
  assert.match(shaders, /if \(uniforms\.denoiseEnabled > 0\.5 && uniforms\.denoiseStrength >= 0\.01\) \{[\s\S]*?color = applyPreDenoise/,
    '守卫与调用同块（uniform 分支，整 draw 控制流一致）');
});

test('行为：幅度门控 —— 方差带门控 + σ 取小值（DETAIL 单源插值）', () => {
  // 门控上下界与 σ 必须从 DETAIL 插值（与 deband 阈值同口径，防注释/代码漂移）
  const fnAt = shaders.indexOf('fn applyPreDenoise(');
  const fnEnd = shaders.indexOf('\n}\n', fnAt);
  const fnBody = shaders.slice(fnAt, fnEnd);
  assert.match(fnBody, /smoothstep\(\$\{wgslNum\(DETAIL\.denoiseGuardLo\)\}, \$\{wgslNum\(DETAIL\.denoiseGuardHi\)\}/,
    '门控上下界来自 DETAIL 单源');
  assert.match(fnBody, /2\.0 \* \$\{wgslNum\(DETAIL\.denoiseSigma\)\} \* \$\{wgslNum\(DETAIL\.denoiseSigma\)\}/,
    'σ 来自 DETAIL 单源（≈2 码值，只压白噪高频）');
  assert.match(fnBody, /sampleRingWithStats\(uv, \$\{wgslNum\(DETAIL\.denoiseRadiusPx\)\}\)/,
    '环半径来自 DETAIL（固定 1 源 texel）');
  // DETAIL 常量区数值锚点（初版，真机校准后只降不升）
  assert.match(schemaSrc, /denoiseStrength: \{ min: 0, max: 1, step: 0.01 \}/,
    'RANGES.denoiseStrength 域');
  const detAt = shaders.indexOf('const DETAIL = Object.freeze({');
  const detBlock = shaders.slice(detAt, shaders.indexOf('});', detAt));
  assert.match(detBlock, /denoiseGuardLo: 0\.05/);
  assert.match(detBlock, /denoiseGuardHi: 0\.12/);
  assert.match(detBlock, /denoiseSigma: 0\.008/);
  assert.match(detBlock, /denoiseRadiusPx: 1\.0/);
});

test('行为：环权重全灭时回退到 center —— 孤立细线不被拉黑', () => {
  const fnAt = shaders.indexOf('fn applyPreDenoise(');
  const fnEnd = shaders.indexOf('\n}\n', fnAt);
  const fnBody = shaders.slice(fnAt, fnEnd);
  // 场景：1px 亮线 / HUD 文字边缘 —— 中心是离群点，8 个环样本彼此一致
  // → ring.variance ≈ 0（门控全额放行），但每个 d 都大到 exp() 下溢为 0
  // → acc=0 且 wSum=0，acc/max(wSum,1e-6)=0 → mix 把像素按 strength 拉黑。
  // 修法：把 center 本身以 1e-6 权重锚进分子分母。
  assert.match(fnBody, /var wSum = 1e-6;/, '分母不能从 0 起（下溢即 0/0）');
  assert.match(fnBody, /var acc = centerColor \* 1e-6;/, '分子要带同一个 center 锚点');
  assert.doesNotMatch(fnBody, /max\(wSum, 1e-6\)/,
    'max(wSum,1e-6) 只能防除零，防不了「分子也是 0」—— 必须换成 center 锚点');
});

test('行为：debandOnlyColor 随 B1 更新 —— deband 关闭时 detail 参考源拿到去噪值', () => {
  // §2.3：debandOnlyColor = B1→deband 后的值。B1 块内同步更新，
  // deband 块开启时会覆盖为 debanded.color（口径不变）。
  const b1At = shaders.indexOf('if (uniforms.denoiseEnabled > 0.5 && uniforms.denoiseStrength >= 0.01) {');
  const blockEnd = shaders.indexOf('\n}\n', b1At);
  const b1Block = shaders.slice(b1At, blockEnd);
  assert.match(b1Block, /debandOnlyColor = color;/,
    'B1 块内同步 debandOnlyColor（3/4 层 detail 正向受益）');
});

// ==================================================================
// computeUniformData 写入（真实函数跑 vm）
// ==================================================================
test('行为：computeUniformData 填充 denoise 两字段（默认/开/关三态）', () => {
  // toneCache 是 utils.js 模块级缓存（resolveToneTargets 读写它），桩即可
  const sandbox = loadUtilsFn(['clampUnit', 'resolveToneTargets', 'computeUniformData'], {
    toneCache: {},
    U,
  });
  const out = new Float32Array(FIELDS.length);
  sandbox.computeUniformData(S.deepClone(S.DEFAULT_SETTINGS), 96, 48, 1 / 96, 1 / 48, 0, null, out, {});
  assert.equal(out[U.denoiseEnabled], 0.0, '默认配置 → 关（默认关是底线）');
  assert.ok(Math.abs(out[U.denoiseStrength] - 0.6) < 1e-6, '默认强度 0.6（Float32 精度）');
  // 开启 + 自定义强度
  const on = S.deepClone(S.DEFAULT_SETTINGS);
  on.denoise.enabled = true;
  on.denoise.strength = 0.8;
  sandbox.computeUniformData(on, 96, 48, 1 / 96, 1 / 48, 0, null, out, {});
  assert.equal(out[U.denoiseEnabled], 1.0, '开启 → 1.0');
  assert.ok(Math.abs(out[U.denoiseStrength] - 0.8) < 1e-6, '强度透传（Float32 精度）');
  // 关闭（显式关，强度保持 0.8）
  const off = S.deepClone(S.DEFAULT_SETTINGS);
  off.denoise.enabled = false;
  off.denoise.strength = 0.8;
  sandbox.computeUniformData(off, 96, 48, 1 / 96, 1 / 48, 0, null, out, {});
  assert.equal(out[U.denoiseEnabled], 0.0, '关闭 → 0.0（shader 守卫跳过，零采样）');
  assert.ok(Math.abs(out[U.denoiseStrength] - 0.8) < 1e-6, '强度仍透传（enabled=0 时无消费者）');
  // 旧配置无 denoise 段（computeUniformData 直收原始 settings 的防御路径）
  const legacy = S.deepClone(S.DEFAULT_SETTINGS);
  delete legacy.denoise;
  sandbox.computeUniformData(legacy, 96, 48, 1 / 96, 1 / 48, 0, null, out, {});
  assert.equal(out[U.denoiseEnabled], 0.0, '缺 denoise 段 → 关（可选链防御）');
  assert.ok(Math.abs(out[U.denoiseStrength] - 0.6) < 1e-6, '缺 denoise 段 → 强度默认 0.6');
});

// ==================================================================
// schema：默认值 / RANGES / v19 迁移 / normalize
// ==================================================================
test('行为：schema 默认 denoise 关 + 强度 0.6（噪声 vs 颗粒不可分，底线）', () => {
  assert.equal(S.DEFAULT_SETTINGS.denoise.enabled, false);
  assert.equal(S.DEFAULT_SETTINGS.denoise.strength, 0.6);
  assert.equal(S.RANGES.denoiseStrength.min, 0);
  assert.equal(S.RANGES.denoiseStrength.max, 1);
  assert.equal(S.RANGES.denoiseStrength.step, 0.01);
});

test('行为：v19 迁移只补缺省，不动既有参数', () => {
  // v18 直跳：补缺省
  const s = S.migrateSettings({ _version: 18, deband: { threshold: 0.02 } });
  assert.equal(s._version, 23);
  assert.equal(s.denoise.enabled, false, '缺省补默认（关）');
  assert.equal(s.denoise.strength, 0.6, '缺省补默认（0.6）');
  assert.equal(s.deband.threshold, 0.02, '既有参数不动');
  // 显式存过的值原样保留
  const s2 = S.migrateSettings({ _version: 18, denoise: { enabled: true, strength: 0.3 } });
  assert.equal(s2.denoise.enabled, true, '显式值保留');
  assert.equal(s2.denoise.strength, 0.3);
  // 坏值修复：enabled 非布尔 / strength 非法 → 补默认（不是猜值）
  const s3 = S.migrateSettings({ _version: 18, denoise: { enabled: 'yes', strength: 'x' } });
  assert.equal(s3.denoise.enabled, false);
  assert.equal(s3.denoise.strength, 0.6);
  // 幂等：再迁一次不炸不丢
  const s4 = S.migrateSettings(s3);
  assert.equal(s4._version, 23);
  assert.equal(s4.denoise.enabled, false);
  assert.equal(s4.denoise.strength, 0.6);
});

test('行为：normalizeSettings 白名单 clamp（越界/坏对象/坏类型）', () => {
  // 越界 → clamp 到 RANGES
  const a = S.normalizeSettings({ denoise: { enabled: true, strength: 5 } });
  assert.equal(a.denoise.strength, 1, '5 → clamp 1');
  const b = S.normalizeSettings({ denoise: { enabled: true, strength: -1 } });
  assert.equal(b.denoise.strength, 0, '-1 → clamp 0');
  // 坏对象整体忽略（保留默认）
  const c = S.normalizeSettings({ denoise: 'on' });
  assert.equal(c.denoise.enabled, false);
  assert.equal(c.denoise.strength, 0.6);
  // enabled 非布尔忽略、strength 字符串数字也忽略（clampField 不接受字符串）
  const d = S.normalizeSettings({ denoise: { enabled: 1, strength: '0.8' } });
  assert.equal(d.denoise.enabled, false, 'enabled=1（非布尔）忽略');
  assert.equal(d.denoise.strength, 0.6, 'strength 字符串忽略');
  // 正常值透传
  const e = S.normalizeSettings({ denoise: { enabled: true, strength: 0.45 } });
  assert.equal(e.denoise.enabled, true);
  assert.equal(e.denoise.strength, 0.45);
});

// ==================================================================
// 基线旁路（红线 §5：B1 是管线级改动，开启时基线必然红）
// ==================================================================
test('行为：基线 harness 天然旁路 —— BASE 不含 denoise 字段（零初始化）', () => {
  // tools/baseline.js 的页面侧 BASE 只写白名单键；新字段不在其中 →
  // uniform 零初始化 → denoiseEnabled=0 → shader 守卫跳过。
  // 采集/校验 48 张噪声场景图在 B1 旁路下必须保持 0.00000。
  const baseAt = baselineSrc.indexOf('const BASE = {');
  assert.ok(baseAt > 0, 'BASE 锚点丢失');
  const baseBlock = baselineSrc.slice(baseAt, baselineSrc.indexOf('};', baseAt));
  assert.doesNotMatch(baseBlock, /denoise/, 'BASE 不得含 denoise 字段（旁路红线）');
  // 且 BASE 不得被改成显式旁路开关 —— 旁路必须来自「字段缺失」而不是
  // 一个会被误打开的 flag（开启 B1 时基线必然红，不许动阈值迁就）
  assert.doesNotMatch(baseBlock, /denoiseEnabled.*1/, 'BASE 不得显式打开 denoise');
});

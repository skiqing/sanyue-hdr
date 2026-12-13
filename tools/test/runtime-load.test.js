'use strict';
/**
 * 实机加载验证的自动化代理（1.6.9）。
 *
 * 1.6.5 ~ 1.6.8 连续四个版本改变了**加载形态**（内容脚本 10 份合 1 份、
 * all_frames 打开、renderers 拆文件），但没有一条用例回答过同一个问题：
 * 「把 zip 解压装进浏览器、刷新页面之后，这些东西到底还会不会动？」
 *
 * 真机验证清单有五项，本文件的五条用例就是它们的离线代理 —— 不是把清单抄一遍，
 * 而是每一条都对准「该项在真机上失败时的具体形态」：
 *
 *   ① popup 打开是空白 / 控件停在默认值   → 从产物树按 popup.html 的 <script src>
 *      顺序真跑一遍，断言控件拿到的是共享 schema 归一后的值；
 *   ② 页面视频没被增强                    → 整份 content.js 真跑一遍，断言它真的
 *      走到了 requestAdapter，并且 bundle 里的函数仍是严格函数；
 *   ③ 聚合站 iframe 里的视频没反应        → 以子 frame 身份跑同一份 bundle，
 *      断言「先要名额、再申请 device」，且产物 manifest 三个 iframe 开关都在；
 *   ④ 诊断里看不到名额状态                → 让 popup 吃一个 denied 的 GET_STATUS，
 *      断言那一行真的显示「3/3 · 未增强」；
 *   ⑤ popup 显示的是广告 iframe 的结论    → 让 mock 只对 frameId 0 给出主 frame
 *      的答案、对不带 frameId 的请求给出 iframe 的答案，断言主状态取的是前者。
 *
 * 差别在哪：build.test.js 断言的是「产物字节对不对」，frame-budget.test.js 断言
 * 的是「某个方法写对没」，这里断言的是「跑起来的结果」。三者互不替代 —— ④ 就是
 * 在这一层被抓住的：add('diagFrameSlot') 与 i18n 都齐了，但 popup.html 里根本
 * 没有承载它的节点，真机上这一行只会静默消失。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const vm = require('vm');

const { runContent, builtTree, ROOT } = require('./lib/content-harness.js');
const { runPopup } = require('./lib/popup-harness.js');

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const zh = JSON.parse(read('_locales/zh_CN/messages.json'));

/** 共享 schema 的运行时真值（不在测试里抄一份范围表）。 */
const SCHEMA = (() => {
  const ctx = { console };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(read('src/shared/tone-math.js'), ctx);
  vm.runInContext(read('src/shared/settings-schema.js'), ctx);
  return ctx.HDRSettings;
})();

// ============ ① popup 能打开且控件有值 ============

test('实机① 行为：popup 按产物树的脚本顺序真跑一遍，控件回填为共享 schema 归一后的值', async () => {
  const r = await runPopup({
    settings: {
      enabled: false,
      sdrSliderPercent: 61,
      performance: { iframeEnhance: false },
      // 默认映射曲线是 bt2446a，曝光滑杆读的是这一组（powerCurve 那组不生效）
      bt2446a: { exposure: 0.37 },
    },
  });

  assert.deepEqual(r.loadErrors, [], '按 popup.html 的 <script src> 顺序加载就失败了 —— 真机表现就是白屏');
  assert.deepEqual(r.calls.errors, [], 'popup 运行期报错：' + r.calls.errors.join(' | '));

  // 三个脚本必须在：两份 shared 是双副本（既进 content.js、又被 popup 直接引用），
  // 少了任何一份，popup 会在 normalize / DEFAULT_SETTINGS 那里直接 ReferenceError
  for (const name of ['settings-schema.js', 'tone-math.js', 'popup.js']) {
    assert.ok(r.scripts.some((s) => path.basename(s) === name), '产物树的 popup.html 没有引用 ' + name);
  }

  // 控件有值：默认值不是「控件是空的」，而是能读到设置里的真实数字/布尔
  assert.equal(r.get('hdr-toggle').checked, false, '总开关没有回填');
  assert.equal(r.get('sdr-slider').value, '61', 'SDR 亮度滑杆没有回填');
  assert.equal(r.get('iframe-enhance-toggle').checked, false, 'iframe 增强开关没有回填');
  assert.equal(String(r.get('exposure').value), '0.37', '曝光滑杆没有回填');

  // 滑杆的 min/max 由共享 RANGES 生成（HTML 里不写死），这是「双副本真的被用到」的证据：
  // 如果 popup 读的是自己那份副本或读不到，range 会停在 HTML 的默认值上
  const sdRange = SCHEMA.RANGES.sdrSliderPercent;
  assert.equal(Number(r.get('sdr-slider').min), sdRange.min, 'SDR 滑杆 min 不是来自共享 RANGES');
  assert.equal(Number(r.get('sdr-slider').max), sdRange.max, 'SDR 滑杆 max 不是来自共享 RANGES');

  // 初始化收尾：booting 必须被摘掉，否则真机上整页不可点（1.3.12 的老问题）
  assert.equal(r.body.classList.contains('booting'), false, 'init 没有解锁界面');
});

test('实机① 行为：越界的存量设置会被共享 normalize 夹回范围（读不到 schema 就会原样显示）', async () => {
  const r = await runPopup({ settings: { sdrSliderPercent: 9999 } });
  const shown = Number(r.get('sdr-slider').value);
  assert.ok(shown < 9999, '9999 被原样搬到界面上了 —— popup 没有走共享 normalize');
  assert.ok(shown > 0, '夹紧方向不对：应该夹到区间上界而不是 0');
});

// ============ ② 页面视频能增强 ============

test('实机② 行为：整份 content.js 在页面里能起来，并真的走到申请 GPU', async () => {
  const r = await runContent({});
  assert.equal(r.loadError, null, 'content.js 在页面里加载即抛错：' + (r.loadError && r.loadError.message));
  assert.equal(typeof r.sandbox.HDRV, 'object',
    'HDRV 没建立 —— assertContentDependencies 判了依赖缺失，真机上等于整页不工作');
  assert.deepEqual(r.calls.errors, [], '内容脚本报错：' + r.calls.errors.join(' | '));

  // 「页面视频能增强」在离线环境能验到的最远处：device 申请真的发起了。
  // requestAdapter 之前的所有环节（设置加载 → 开关 → 有没有媒体 → 名额门）只要
  // 错一个，这里就是 0。
  assert.ok(r.calls.adapter >= 1, '没有任何 requestAdapter 调用 —— 页面上的视频不会进入渲染路径');
  assert.deepEqual(r.calls.order.filter((x) => x === 'adapter').length >= 1, true);
});

test('实机② 行为：bundle 里的函数是严格函数（拼接后掉回 sloppy 会在这里露馅）', async () => {
  const r = await runContent({});
  const fn = r.sandbox.HDRV.clampUnit;
  assert.equal(typeof fn, 'function', 'clampUnit 不在 HDRV 上，取不到严格模式样本');

  // 严格函数访问 .caller 抛 TypeError；sloppy 函数返回 null。
  // 文本断言（build.test.js 那条）只能证明「第一行有指令」，
  // 这条证明的是「指令真的生效了」—— 10 段拼接后 9 段掉回 sloppy 正是这么发现的。
  // 跨 realm：VM 里抛的 TypeError 不是宿主 TypeError 的实例，按 name 判定
  assert.throws(() => { fn.caller; }, (e) => e && e.name === 'TypeError',
    'bundle 里的函数还能读 .caller —— 严格模式没生效，this 绑定与隐式全局都会悄悄漂移');
});

// ============ ③ iframe 内视频被增强 ============

test('实机③ 接线：产物 manifest 允许注入 about:blank / srcdoc 的 iframe', () => {
  const { dir } = builtTree();
  const built = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  const cs = built.content_scripts[0];
  assert.equal(cs.all_frames, true, '产物 manifest 没开 all_frames');
  assert.equal(cs.match_about_blank, true, 'about:blank iframe 里的播放器会漏（大量播放器用这招）');
  assert.equal(cs.match_origin_as_fallback, true, 'srcdoc / data: 起始的 iframe 会漏');
});

test('实机③ 行为：以子 frame 身份跑同一份 bundle，先要名额、拿到后才申请 device', async () => {
  const r = await runContent({ subFrame: true });
  assert.equal(r.loadError, null);
  assert.ok(r.calls.slotRequest >= 1, '子 frame 没有向 SW 申请名额 —— 要么早退了，要么没走到 GPU 初始化');
  assert.ok(r.calls.adapter >= 1, '子 frame 拿到了名额却没申请 device —— iframe 里的视频仍然不会被增强');

  // 顺序：名额在先。反了就是「先申请 320MB 再问能不能用」
  const slotAt = r.calls.order.indexOf('slot');
  const adapterAt = r.calls.order.indexOf('adapter');
  assert.ok(slotAt >= 0 && adapterAt >= 0 && slotAt < adapterAt,
    '名额门必须在 device 申请之前，实际顺序：' + r.calls.order.join(' → '));
});

test('实机③ 行为：名额已满时子 frame 安静降级（不申请 device），修掉 3.2GB 的来源', async () => {
  const r = await runContent({ subFrame: true, grantSlot: false });
  assert.ok(r.calls.slotRequest >= 1, '被拒前至少要问一次');
  assert.equal(r.calls.adapter, 0, '名额被拒却仍申请了 device —— 这就是同页 10 个 iframe 各占 320MB 的由来');
});

test('实机③ 行为：设置里关掉 iframe 增强后，子 frame 既不占名额也不申请 device', async () => {
  const r = await runContent({ subFrame: true, iframeEnhance: false });
  assert.equal(r.calls.slotRequest, 0, '开关关闭仍在申请名额，开关等于摆设');
  assert.equal(r.calls.adapter, 0);
});

// ============ ④ 多 iframe 页面诊断显示名额状态 ============

test('实机④ 行为：名额已满时诊断行显示「已用 3/3 · 未增强」，且该行是可见的', async () => {
  const r = await runPopup({
    status: {
      status: 'inactive',
      v: '1.6.8',
      diag: {
        video: { w: 640, h: 360 },
        frameSlot: { state: 'denied', used: 3, limit: 3 },
      },
    },
  });

  const node = r.get('diag-frame-slot');
  assert.ok(node, 'popup.html 里没有承载「Frame 名额」的节点 —— add(\'diagFrameSlot\') 的值会被静默丢掉');

  assert.match(node.textContent, /3\/3/, '诊断没有显示 3/3：' + JSON.stringify(node.textContent));
  assert.match(node.textContent, /未增强/, '诊断没有说清「没增强」：' + JSON.stringify(node.textContent));

  const row = r.get('diag-frame-slot-row');
  assert.ok(row, '缺行容器，无法在旧脚本（不返回 frameSlot）时整行隐藏');
  assert.equal(row.classList.contains('hidden'), false, '名额行被当成空行藏起来了');
});

test('实机④ 行为：主 frame 显示「不占名额」，而不是把 0/3 当成异常', async () => {
  const r = await runPopup({
    status: { status: 'active', v: '1.6.8', diag: { video: { w: 1920, h: 1080 }, frameSlot: { state: 'top', limit: 3 } } },
  });
  const node = r.get('diag-frame-slot');
  assert.ok(node, 'popup.html 里没有承载「Frame 名额」的节点');
  assert.match(node.textContent, /主 frame/, '主 frame 文案不对：' + JSON.stringify(node.textContent));
});

test('实机④ 行为：旧内容脚本不返回 frameSlot 时整行隐藏（不显示 0/0 的假状态）', async () => {
  const r = await runPopup({
    status: { status: 'active', v: '1.6.6', diag: { video: { w: 1920, h: 1080 } } },
  });
  const row = r.get('diag-frame-slot-row');
  assert.ok(row, '缺行容器');
  assert.equal(row.classList.contains('hidden'), true, '旧脚本下名额行仍可见，会显示成 0/0');
});

test('实机④ 行为：诊断的每一行都必须真的落到节点上（frameSlot 那类缺陷的通用守卫）', async () => {
  const popupSrc = read('src/popup/popup.js');

  // el 映射：`    diagCounts: document.getElementById('diag-counts'),`
  const elMap = new Map();
  for (const m of popupSrc.matchAll(/^\s{4}(\w+): document\.getElementById\('([^']+)'\)/gm)) {
    elMap.set(m[1], m[2]);
  }

  // buildDiagRows 里所有 add('行名') —— 行名就是 renderDiagnostics 拿去查 el 的键。
  // 名单从源码派生，不手抄：加一行诊断就自动进守卫。
  // 只认诊断行（行名统一 diag 前缀）：classList.add('active') 这类同名调用会被
  // \badd\(' 一起抓到，反而把守卫变成噪声
  const rowIds = [...new Set([...popupSrc.matchAll(/\badd\('(diag[A-Za-z0-9_]*)'/g)].map((m) => m[1]))];
  assert.ok(rowIds.length >= 15,
    '只解析到 ' + rowIds.length + ' 行诊断，守卫会空转（add() 的写法变了就来改这里）');

  const r = await runPopup({
    status: {
      status: 'active',
      v: '1.6.8',
      diag: {
        video: { w: 1920, h: 1080 },
        frameSlot: { state: 'denied', used: 3, limit: 3 },
        counts: { videos: 1, hdr: 1, crossOrigin: 0, drm: 0, codecFailed: 0 },
      },
    },
  });

  // ① el 里没有键 → renderDiagnostics 的 `const node = el[row.id]` 拿到 undefined，
  //    `if (node)` 把整行的值静默丢掉。1.6.7 的 frameSlot 就是这么消失的。
  const noEl = rowIds.filter((id) => !elMap.has(id));
  assert.deepEqual(noEl, [],
    '这些诊断行在 el 里没有引用，值会被 renderDiagnostics 静默丢掉：' + noEl.join(', '));

  // ② el 指向的 id 在 popup.html 里不存在 → el 是 null，同样静默跳过。
  const noNode = rowIds
    .filter((id) => elMap.has(id))
    .filter((id) => !r.els.has(elMap.get(id)));
  assert.deepEqual(noNode, [],
    'el 指向的节点在 popup.html 里不存在：'
    + noNode.map((id) => id + ' → ' + elMap.get(id)).join(', '));

  // ③ 真跑之后，有值的行必须真的写进节点文本（不是留个「—」）
  // 这两行是本次修复的两个实例：缺节点时它们永远留着占位符「—」
  const filled = ['diagChain', 'diagFrameSlot', 'diagCounts'].filter((id) => {
    const node = r.els.get(elMap.get(id));
    return node && node.textContent && node.textContent !== '—';
  });
  assert.deepEqual(filled, ['diagChain', 'diagFrameSlot', 'diagCounts'],
    '诊断行有值却没写进节点：' + rowIds.map((id) => id + '=' + (r.els.get(elMap.get(id)) || {}).textContent).join(' | '));
});

// ============ ⑤ popup 主状态指向主 frame ============
test('实机⑤ 行为：GET_STATUS 只问 frameId 0，主状态取主 frame 的答案', async () => {
  const mainAnswer = {
    status: 'active',
    v: '1.6.8',
    diag: { video: { w: 1920, h: 1080 }, frameSlot: { state: 'top', limit: 3 } },
  };
  // 广告 iframe 的答案：本页「无有效视频」。不带 frameId 时 Chrome 取第一个应答，
  // 就会把这个当成整页结论。
  const adFrameAnswer = {
    status: 'inactive',
    v: '1.6.8',
    diag: { video: null, frameSlot: { state: 'denied', used: 3, limit: 3 } },
  };

  const r = await runPopup({
    statusByFrame: ({ options }) => (options && options.frameId === 0 ? mainAnswer : adFrameAnswer),
  });

  const first = r.calls.tabMessages[0];
  assert.ok(first, 'popup 没有向内容脚本要状态');
  assert.equal(first.msg.type, 'GET_STATUS');
  // 跨 realm 的对象不能 deepStrictEqual（原型不同），按 JSON 归一比较
  assert.equal(JSON.stringify(first.options), JSON.stringify({ frameId: 0 }),
    'GET_STATUS 没带 frameId 0：all_frames 之后 Chrome 取第一个应答，广告 iframe 会抢先');

  assert.equal(r.get('status-text').textContent, zh.hdrActive.message,
    '主状态显示的不是主 frame 的结论');
});

test('实机⑤ 行为：主 frame 不回包时实话报「未响应」，而不是显示成「本页无视频」', async () => {
  const r = await runPopup({ tabMessageThrows: true });
  const text = r.get('status-text').textContent;
  assert.notEqual(text, '', '状态栏空白');
  assert.equal(text, zh.staleContentScript.message, '孤儿脚本/不回包应显示「请刷新页面」，实际：' + text);
});

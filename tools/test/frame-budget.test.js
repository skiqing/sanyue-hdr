'use strict';
/**
 * E-1（1.6.7）：iframe 增强与同页显存名额。
 *
 * 这一版把 manifest 的 all_frames 打开，同时引入「同页最多 3 个 frame 申请
 * 显存」的准入。两者**必须同进同出**：只开 all_frames 不接准入，10 个 iframe
 * 各自申请 320MB，理论峰值 3.2GB —— 正是这次要修的问题，而不是修完之后的样子。
 * 所以本文件第一条用例守的就是这个配对关系，而不是单独检查两个配置项。
 *
 * 分三层测：
 *   ① 纯函数（frame-budget.js）：名额表怎么涨、怎么回收、怎么释放；
 *   ② 接线（manifest / SW / popup / controller / schema / i18n）：静态断言；
 *   ③ 行为（controller._acquireFrameSlot）：真在 mock 上跑，覆盖
 *      granted / denied / fail-open / 开关关闭 四条分支 ——
 *      「被拒了却照样启动 GPU」是这类功能最典型的失效方式。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// 与内容脚本同一个文件、同一个 VM 口径：测的就是会被打进 content.js 的那份。
// 注意顶层 const 是词法绑定、不挂 globalThis，所以要在同一上下文里再 run 一段
// 显式导出（1.6.5 做 shader-constants 时踩过同一个坑）。
const budget = (() => {
  const ctx = { console };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(read('src/shared/frame-budget.js') + '\nthis.__budget = HDRFrameBudget;', ctx);
  return ctx.__budget;
})();
const {
  FRAME_SLOT_LIMIT,
  FRAME_SLOT_LEASE_MS,
  FRAME_SLOT_RENEW_MS,
  pruneFrameSlots,
  decideFrameAdmission,
  releaseFrameSlot,
  releaseFrameTab,
} = budget;

const T0 = 1_700_000_000_000;

// ============ ① 纯函数 ============

test('E-1 名额：上限是 3，租约 60s、心跳 20s（1:3 的余量，后台定时器节流也不误回收）', () => {
  assert.equal(FRAME_SLOT_LIMIT, 3);
  assert.equal(FRAME_SLOT_LEASE_MS, 60_000);
  assert.equal(FRAME_SLOT_RENEW_MS, 20_000);
  assert.ok(FRAME_SLOT_LEASE_MS >= FRAME_SLOT_RENEW_MS * 2,
    '租约必须 ≥ 2 倍心跳：后台标签页的 setInterval 会被节流到 1/min');
});

test('E-1 名额：子 frame 依次拿到 3 个，第 4 个被拒且带持有者明细', () => {
  let reg = {};
  for (const frameId of [11, 12, 13]) {
    const r = decideFrameAdmission(reg, { tabId: 7, frameId, now: T0 });
    assert.equal(r.granted, true, 'frame ' + frameId + ' 应拿到名额');
    assert.equal(r.reason, 'new');
    reg = r.registry;
  }
  const denied = decideFrameAdmission(reg, { tabId: 7, frameId: 14, now: T0 });
  assert.equal(denied.granted, false, '第 4 个必须被拒（否则上限形同虚设）');
  assert.equal(denied.reason, 'full');
  assert.equal(denied.used, 3);
  // 跨 realm 数组不能 deepStrictEqual（原型不同），用 JSON 归一
  assert.equal(JSON.stringify(denied.holders.map((h) => h.frameId).sort()), JSON.stringify([11, 12, 13]),
    '被拒时必须回传持有者，否则诊断只能说「没增强」');
});

test('E-1 名额：上限按 tab 隔离（一个页面占满不影响另一个页面）', () => {
  let reg = {};
  for (const frameId of [11, 12, 13]) {
    reg = decideFrameAdmission(reg, { tabId: 1, frameId, now: T0 }).registry;
  }
  const other = decideFrameAdmission(reg, { tabId: 2, frameId: 21, now: T0 });
  assert.equal(other.granted, true, 'tab 2 不该被 tab 1 的占用影响');
  assert.equal(other.used, 1);
});

test('E-1 名额：同一 frame 重复申请 = 续约，不二次占位', () => {
  let reg = decideFrameAdmission({}, { tabId: 7, frameId: 11, now: T0 }).registry;
  const again = decideFrameAdmission(reg, { tabId: 7, frameId: 11, now: T0 + 20_000 });
  assert.equal(again.granted, true);
  assert.equal(again.reason, 'renew');
  assert.equal(again.used, 1, '重复申请不能涨名额');
  assert.equal(again.registry['7']['11'].lastSeen, T0 + 20_000, '续约要更新 lastSeen');
});

test('E-1 名额：租约过期自动回收，新 frame 能接手', () => {
  let reg = decideFrameAdmission({}, { tabId: 7, frameId: 11, now: T0 }).registry;
  // 租约内：还占着
  assert.equal(decideFrameAdmission(reg, { tabId: 7, frameId: 12, now: T0 + 59_000 }).granted, true);
  reg = decideFrameAdmission(reg, { tabId: 7, frameId: 12, now: T0 + 59_000 }).registry;
  reg = decideFrameAdmission(reg, { tabId: 7, frameId: 13, now: T0 + 59_000 }).registry;
  // 第 4 个在租约内被拒
  assert.equal(decideFrameAdmission(reg, { tabId: 7, frameId: 14, now: T0 + 59_000 }).granted, false);
  // 到期后 frame 11 被回收 → 让出名额
  const later = decideFrameAdmission(reg, { tabId: 7, frameId: 14, now: T0 + 61_000 });
  assert.equal(later.granted, true, '过期条目必须被回收（否则名额永久泄漏）');
  assert.equal(later.registry['7']['11'], undefined, '过期条目要真的从表里消失');
});

test('E-1 名额：主 frame 无条件准予（页面本体不能被 iframe 挤掉）', () => {
  let reg = {};
  for (const frameId of [11, 12, 13]) {
    reg = decideFrameAdmission(reg, { tabId: 7, frameId, now: T0 }).registry;
  }
  const top = decideFrameAdmission(reg, { tabId: 7, frameId: 0, now: T0 });
  assert.equal(top.granted, true, '主 frame 满了也要准予');
  assert.equal(top.reason, 'top');
});

test('E-1 名额：拿不到 tabId 时 fail-open（名额是性能保护，不是安全边界）', () => {
  const r = decideFrameAdmission({}, { tabId: null, frameId: 5, now: T0 });
  assert.equal(r.granted, true);
  assert.equal(r.reason, 'no-tab');
  assert.equal(JSON.stringify(r.registry), '{}', '不记账');
});

test('E-1 名额：release 精确释放一个 frame，releaseTab 清空整页', () => {
  let reg = {};
  for (const frameId of [11, 12]) {
    reg = decideFrameAdmission(reg, { tabId: 7, frameId, now: T0 }).registry;
  }
  const afterRelease = releaseFrameSlot(reg, 7, 11);
  assert.equal(afterRelease['7']['11'], undefined);
  assert.ok(afterRelease['7']['12'], '只释放指定 frame，别误伤同页其他 frame');
  assert.ok(reg['7']['11'], 'releaseFrameSlot 不能就地修改入参');

  const cleared = releaseFrameTab(afterRelease, 7);
  assert.equal(JSON.stringify(cleared), '{}', '关标签要把整页清空（tabId 会被复用）');
  assert.ok(afterRelease['7'], 'releaseFrameTab 也不能就地修改入参');
});

test('E-1 名额：prune 不修改入参（SW 把它当纯快照存）', () => {
  const reg = { 7: { 11: { priority: 1, grantedAt: T0, lastSeen: T0 }, 12: { priority: 2, grantedAt: T0, lastSeen: T0 } } };
  const snapshot = JSON.parse(JSON.stringify(reg));
  const pruned = pruneFrameSlots(reg, T0 + 120_000);
  assert.equal(JSON.stringify(reg), JSON.stringify(snapshot), 'prune 必须无副作用');
  assert.equal(JSON.stringify(pruned), '{}', '两个都过期 → 整页清空');
});

test('E-1 名额：主 frame 有条目时不受租约回收（后台定时器被节流也不误杀）', () => {
  const reg = { 7: { 0: { priority: -1, grantedAt: T0, lastSeen: T0 } } };
  const pruned = pruneFrameSlots(reg, T0 + 10 * FRAME_SLOT_LEASE_MS);
  assert.ok(pruned['7'] && pruned['7']['0'], '主 frame 不该因「忘了续约」被回收');
});

// ============ ② 接线 ============

test('E-1 接线：all_frames 与名额准入必须同进同出（只开一半就是 3.2GB 的由来）', () => {
  const manifest = JSON.parse(read('manifest.json'));
  const cs = manifest.content_scripts[0];
  const sw = read('src/background/service-worker.js');

  if (cs.all_frames) {
    // about:blank / srcdoc 是播放器重灾区，缺这两个开关等于漏掉一大半
    assert.equal(cs.match_about_blank, true,
      'all_frames 开了却不加 match_about_blank：about:blank / srcdoc 里的播放器直接漏');
    assert.equal(cs.match_origin_as_fallback, true,
      '缺 match_origin_as_fallback：srcdoc / data: 起始的 iframe 漏');
    assert.ok(cs.js.includes('src/shared/frame-budget.js'),
      'all_frames 开了但内容脚本没带 frame-budget.js');
    assert.match(sw, /decideFrameAdmission/,
      'all_frames 开了但 SW 没接准入 —— 每个 iframe 会各自申请 320MB');
    assert.match(sw, /FRAME_SLOT_REQUEST/,
      'SW 没有名额消息处理');
  } else {
    // 灰度回退是合法状态：准入代码留着、all_frames 关着不会生效
    assert.ok(true);
  }
});

test('E-1 接线：popup 的 GET_STATUS 必须只问主 frame（否则广告 iframe 先答就误报「本页无视频」）', () => {
  const popup = read('src/popup/popup.js');
  assert.match(popup, /sendMessage\(\s*tab\.id,\s*\{ type: MESSAGE_TYPES\.GET_STATUS \},\s*\{ frameId: 0 \}/,
    'GET_STATUS 没有指定 frameId 0：all_frames 之后 Chrome 取第一个应答');
  // 广播侧早在 1.4 就改成了全 frame，这里只确认它没被改回 frameId: 0
  assert.doesNotMatch(read('src/background/service-worker.js'),
    /SETTINGS_UPDATED[\s\S]{0,200}\{ frameId: 0 \}/,
    '设置广播只发主 frame 的话，iframe 里的渲染器收不到更新');
});

test('E-1 接线：SW 有回收路径（关标签 / 顶层导航）', () => {
  const sw = read('src/background/service-worker.js');
  assert.match(sw, /chrome\.tabs\.onRemoved\.addListener/,
    '没有 onRemoved：关掉的标签会永久占着名额（tabId 还会被复用）');
  assert.match(sw, /releaseFrameTab\(_frameRegistry, tabId\)/,
    'onRemoved / onUpdated 里没有真正清表');
  assert.match(sw, /changeInfo\.status === 'loading'/,
    '顶层导航的判定必须看 status=loading：SPA 的 pushState 也带 url 但没有 status');
  assert.match(sw, /chrome\.storage\.session/,
    '名额表没有持久化：MV3 的 SW 被回收后，正在渲染的 frame 不会重新申请，上限失效');
});

test('E-1 接线：controller 先要名额再申请 device（顺序不能反）', () => {
  const src = read('src/content/controller.js');
  const start = src.indexOf('  async _startGpu() {');
  assert.ok(start > 0, '找不到 _startGpu');
  const end = src.indexOf('\n  }', start);
  const body = src.slice(start, end);
  const gate = body.indexOf('await this._acquireFrameSlot()');
  const device = body.indexOf('this._requestDevice()');
  assert.ok(gate > 0, '_startGpu 里没有名额门');
  assert.ok(device > 0, '_startGpu 里找不到 _requestDevice');
  assert.ok(gate < device, '名额门必须在申请 device 之前 —— 反了就等于没拦');
  // 名额门要放在 _gpuStarting = true 之后：await 会打开并发窗口，
  // 而 _startGpu 的幂等完全依赖这个标志
  assert.ok(body.indexOf('this._gpuStarting = true') < gate,
    '名额门不能放在 _gpuStarting 之前（await 会让两次 requestDevice 互相覆盖）');
});

test('E-1 接线：schema 保留 performance.iframeEnhance（F9 的教训：白名单漏了就等于恒开）', () => {
  const ctx = { console };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(read('src/shared/tone-math.js'), ctx);
  vm.runInContext(read('src/shared/settings-schema.js'), ctx);
  const S = ctx.HDRSettings;

  assert.equal(S.normalizeSettings({}).performance.iframeEnhance, true, '缺省开启');
  assert.equal(S.normalizeSettings({ performance: { iframeEnhance: false } }).performance.iframeEnhance,
    false, 'false 必须被保留（否则开关关不掉）');
  // 脏值不接收
  assert.equal(S.normalizeSettings({ performance: { iframeEnhance: 'no' } }).performance.iframeEnhance, true);
  assert.equal(S.normalizeSettings({ performance: { iframeEnhance: 0 } }).performance.iframeEnhance, true);
  // 幂等
  const once = S.normalizeSettings({ performance: { iframeEnhance: false } });
  assert.equal(S.normalizeSettings(once).performance.iframeEnhance, false);
  // 与 autoDegrade 互不影响
  const both = S.normalizeSettings({ performance: { autoDegrade: false, iframeEnhance: false } });
  assert.equal(both.performance.autoDegrade, false);
  assert.equal(both.performance.iframeEnhance, false);
});

test('E-1 接线：popup 有开关、诊断有行、双语文案成对', () => {
  const html = read('src/popup/popup.html');
  assert.match(html, /id="iframe-enhance-toggle"/, 'popup.html 缺 iframe 增强开关');
  assert.match(html, /data-i18n="iframeEnhance"/, '开关标签要走 i18n');

  const popup = read('src/popup/popup.js');
  assert.match(popup, /iframeEnhanceToggle: document\.getElementById\('iframe-enhance-toggle'\)/);
  assert.match(popup, /el\.iframeEnhanceToggle\.checked = settings\.performance\?\.iframeEnhance !== false/,
    '回填要按「缺省 = 开」处理旧配置');
  assert.match(popup, /iframeEnhance: el\.iframeEnhanceToggle\.checked/,
    '控件改动必须写回 settings.performance.iframeEnhance');
  assert.match(popup, /add\('diagFrameSlot'/, '诊断面板没有 Frame 名额一行');
  assert.match(popup, /diagFrameSlotDenied/, '诊断没有「名额已满」这个状态');

  const zh = JSON.parse(read('_locales/zh_CN/messages.json'));
  const en = JSON.parse(read('_locales/en/messages.json'));
  for (const key of ['iframeEnhance', 'iframeEnhanceDesc', 'diagFrameSlot',
    'diagFrameSlotTop', 'diagFrameSlotGranted', 'diagFrameSlotDenied',
    'diagFrameSlotDisabled', 'diagFrameSlotUnsupported']) {
    assert.ok(zh[key] && zh[key].message, 'zh_CN 缺 ' + key);
    assert.ok(en[key] && en[key].message, 'en 缺 ' + key);
    assert.notEqual(zh[key].message, en[key].message, key + ' 中英不应同文');
  }
  // 中文里的占位符要与代码传入的一致，否则 diagFill 会留下字面量 {used}
  assert.match(zh.diagFrameSlotDenied.message, /\{used\}.*\{limit\}/, '占位符与 diagFill 参数不匹配');
});

// ============ ③ controller 行为 ============

/** 从 controller.js 取一个方法体（缩进 2 空格、可带 async），按括号配对截取。 */
function methodOf(src, name) {
  let at = src.indexOf('  async ' + name + '(');
  if (at < 0) at = src.indexOf('  ' + name + '(');
  assert.ok(at > 0, '找不到方法 ' + name);
  let depth = 0;
  for (let i = src.indexOf('{', at); i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(at, i + 1);
  }
  throw new Error(name + ' 括号不配对');
}

const CONTROLLER = read('src/content/controller.js');

function makeSandbox(opts = {}) {
  const calls = { send: 0, retry: 0, renew: 0, warned: 0, gpu: 0 };
  const sandbox = {
    console,
    Promise,
    setTimeout,
    clearTimeout,
    MESSAGE_TYPES: { FRAME_SLOT_REQUEST: 'FRAME_SLOT_REQUEST' },
    FRAME_SLOT_LIMIT: 3,
    FRAME_SLOT_RENEW_MS: 20_000,
    chrome: {
      runtime: {
        sendMessage: async () => {
          calls.send++;
          if (opts.throwOnSend) throw new Error('Extension context invalidated');
          return opts.response === undefined ? { granted: true, used: 1, limit: 3 } : opts.response;
        },
      },
    },
    debugWarn: () => { calls.warned++; },
    document: { querySelectorAll: () => opts.videos || [] },
  };
  // 主 frame：window.top === window；子 frame：top 指向另一个对象
  if (opts.topFrame) {
    const w = {};
    w.top = w;
    sandbox.window = w;
  } else {
    sandbox.window = {};
  }
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  // 取出来的是 class 方法声明（`  _isSubFrame() {...}`），不能当语句跑；
  // 塞进对象字面量就成合法的简写方法，且 this 仍由调用方给。
  vm.runInContext(
    'this.api = {\n' +
    methodOf(CONTROLLER, '_isSubFrame') + ',\n' +
    methodOf(CONTROLLER, '_framePriority') + ',\n' +
    methodOf(CONTROLLER, '_acquireFrameSlot') + ',\n' +
    '};',
    sandbox
  );
  return { api: sandbox.api, calls, sandbox };
}

function makeCtrl(api, opts = {}) {
  const ctrl = {
    // 沙箱里的真方法挂到 this 上：_acquireFrameSlot 内部会调 this._isSubFrame()
    _isSubFrame: api._isSubFrame,
    _framePriority: api._framePriority,
    settings: { enabled: true, performance: { iframeEnhance: true } },
    _frameSlot: 'unknown',
    _frameSlotUsed: 0,
    _frameSlotLimit: 0,
    _frameSlotHolders: null,
    _frameSlotPending: null,
    _frameSlotRetryTimer: null,
    _frameSlotRetryCount: 0,
    _destroyed: false,
    _scheduleFrameSlotRetry() { this.retryCount = (this.retryCount || 0) + 1; },
    _startFrameSlotRenew() { this.renewCount = (this.renewCount || 0) + 1; },
  };
  return Object.assign(ctrl, opts);
}

test('E-1 行为：子 frame 拿到名额 → 状态 granted、启动续约、不再重复申请', async () => {
  const { api, calls } = makeSandbox({ response: { granted: true, used: 1, limit: 3 } });
  const ctrl = makeCtrl(api);
  assert.equal(await api._acquireFrameSlot.call(ctrl), true);
  assert.equal(ctrl._frameSlot, 'granted');
  assert.equal(ctrl._frameSlotUsed, 1);
  assert.equal(ctrl._frameSlotLimit, 3);
  assert.equal(ctrl.renewCount, 1, '拿到名额后必须起心跳');

  // 第二次调用：短路，不再发消息（渲染器恢复时 _startGpu 会被反复调用）
  assert.equal(await api._acquireFrameSlot.call(ctrl), true);
  assert.equal(calls.send, 1, '已 granted 时不该再发消息');
});

test('E-1 行为：名额已满 → 返回 false（调用方据此不启动 GPU），并安排重试', async () => {
  const { api } = makeSandbox({
    response: { granted: false, reason: 'full', used: 3, limit: 3, holders: [{ frameId: 11, priority: 0 }] },
  });
  const ctrl = makeCtrl(api);
  assert.equal(await api._acquireFrameSlot.call(ctrl), false,
    '被拒必须返回 false —— 返回 true 就等于照样申请了 320MB');
  assert.equal(ctrl._frameSlot, 'denied');
  assert.equal(ctrl._frameSlotHolders.length, 1, '诊断要能说出谁占着');
  assert.equal(ctrl.retryCount, 1, '被拒要安排重试（名额释放后能自动恢复）');
  assert.equal(ctrl.renewCount || 0, 0, '没拿到名额不该起心跳');
});

test('E-1 行为：SW 不可达 → fail-open（true），状态记 unsupported', async () => {
  const { api, calls } = makeSandbox({ throwOnSend: true });
  const ctrl = makeCtrl(api);
  assert.equal(await api._acquireFrameSlot.call(ctrl), true,
    '一条消息没送到就让整页不增强，用户只会觉得扩展坏了');
  assert.equal(ctrl._frameSlot, 'unsupported');
  assert.ok(calls.warned > 0, 'fail-open 也要留痕（否则永远不知道走的这条分支）');
});

test('E-1 行为：设置里关掉 iframe 增强 → 不发消息、返回 false', async () => {
  const { api, calls } = makeSandbox();
  const ctrl = makeCtrl(api, { settings: { enabled: true, performance: { iframeEnhance: false } } });
  assert.equal(await api._acquireFrameSlot.call(ctrl), false);
  assert.equal(ctrl._frameSlot, 'disabled');
  assert.equal(calls.send, 0, '关了就不该去问 SW（否则开关只是摆设）');
});

test('E-1 行为：主 frame 直接准予、不占名额、不发消息', async () => {
  const { api, calls } = makeSandbox({ topFrame: true });
  const ctrl = makeCtrl(api);
  assert.equal(await api._acquireFrameSlot.call(ctrl), true);
  assert.equal(ctrl._frameSlot, 'top');
  assert.equal(ctrl._frameSlotLimit, 3, '诊断要能显示同页上限');
  assert.equal(calls.send, 0);
});

test('E-1 行为：优先级按解码尺寸算（大画面=0，有画面=1，只有图片=2）', () => {
  const { api } = makeSandbox({ videos: [{ videoWidth: 1920, videoHeight: 1080 }] });
  assert.equal(api._framePriority(), 0);
  const small = makeSandbox({ videos: [{ videoWidth: 320, videoHeight: 180 }] });
  assert.equal(small.api._framePriority(), 1);
  const none = makeSandbox({ videos: [{ videoWidth: 0, videoHeight: 0, clientWidth: 0, clientHeight: 0 }] });
  assert.equal(none.api._framePriority(), 2);
});

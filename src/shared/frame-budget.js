'use strict';
// E-1（1.6.7）：同页（tab）内容脚本的显存名额仲裁。
//
// 为什么需要它：manifest 打开 all_frames 之后，每个 iframe 都会跑一份内容脚本。
// 每个 frame 各自申请自己的纹理预算（VIDEO_TEXTURE_BUDGET_BYTES = 320MB），
// 10 个 iframe 的理论峰值就是 3.2GB。而这些 frame 里绝大多数是广告、统计、
// 嵌入卡片，根本没有需要增强的媒体。
//
// 所以准入分两层：
//   ① 没媒体的 frame 根本不申请（controller._pageNeedsGpu 决定），
//      这一条挡掉绝大多数 iframe，也是「纯广告 iframe 零显存开销」的全部依据；
//   ② 有媒体但同页已满额时安静降级：不申请 device、不编译管线、不扫描 DOM，
//      等名额释放后再试（controller 侧 15s 轮询，2 分钟封顶）。
//
// 为什么放在 shared：service worker 与内容脚本必须用同一份判定。这个项目已经
// 吃过「两套同构实现各自漂移」的亏（VideoRenderer/ImageRenderer 的 uniformBuffer
// 两边同样地漏了 destroy，活过了整个 1.6.x），所以宁可多一个文件，也不写两份。
//
// 纯函数 + 显式入参（now / tabId / frameId）是为了可测：SW 的时间与消息来源
// 都在测试里显式给定，不依赖真实 chrome API。

const FRAME_SLOT_LIMIT = 3;
// 租约：持有名额的 frame 每 FRAME_SLOT_RENEW_MS 续约一次，超过租约没动静就回收。
// 没有它，崩溃/被丢弃的 frame（导航、oom、脚本注入失败）会永久占着名额 ——
// 这是「名额表只增不减」的经典泄漏。
const FRAME_SLOT_LEASE_MS = 60000;
const FRAME_SLOT_RENEW_MS = 20000;

function _frameSlotTabKey(tabId) {
  return String(tabId);
}

/**
 * 回收租约过期的条目。返回新 registry，不修改入参（测试里会断言这一点）。
 *
 * 主 frame（frameId 0）不受租约约束：它的内容脚本与页面同生命周期，没有
 * 「忘了续约」的场景，却会因为定时器被节流（后台标签页 setInterval 降到
 * 1/min）而被误回收 —— 一旦回收，页面重启申请时会发现名额被自己人占着。
 */
function pruneFrameSlots(registry, now, leaseMs) {
  const lease = typeof leaseMs === 'number' ? leaseMs : FRAME_SLOT_LEASE_MS;
  const at = typeof now === 'number' ? now : Date.now();
  const out = {};
  for (const tabKey of Object.keys(registry || {})) {
    const frames = registry[tabKey];
    if (!frames || typeof frames !== 'object') continue;
    const kept = {};
    for (const frameKey of Object.keys(frames)) {
      const entry = frames[frameKey];
      if (!entry || typeof entry !== 'object') continue;
      const isTop = frameKey === '0';
      const fresh = typeof entry.lastSeen === 'number' && at - entry.lastSeen <= lease;
      if (isTop || fresh) kept[frameKey] = entry;
    }
    if (Object.keys(kept).length) out[tabKey] = kept;
  }
  return out;
}

/**
 * 申请或续约。同一个 frame 重复申请等于续约，不会二次占名额 ——
 * 重试与心跳走的是同一条消息，少一个消息类型就少一处漏接。
 *
 * @param {object} registry 现有名额表
 * @param {{tabId?: number, frameId?: number, priority?: number, now?: number}} req
 * @returns {{granted: boolean, registry: object, reason: string, used: number, holders?: Array}}
 *   reason: 'no-tab' | 'renew' | 'top' | 'new' | 'full'
 */
function decideFrameAdmission(registry, req) {
  const now = req && typeof req.now === 'number' ? req.now : Date.now();
  const pruned = pruneFrameSlots(registry, now);
  const tabId = req ? req.tabId : null;
  const frameId = req && typeof req.frameId === 'number' ? req.frameId : 0;
  const priority = req && typeof req.priority === 'number' ? req.priority : 2;

  // 拿不到 tabId（消息不来自某个标签页的 frame）→ 不记账，直接准予。
  // fail-open 是有意的：名额是性能保护，不是安全边界。因为一条消息的
  // 元数据异常就让整页不增强，用户只会觉得扩展坏了。
  if (tabId == null) {
    return { granted: true, registry: pruned, reason: 'no-tab', used: 0 };
  }

  const tabKey = _frameSlotTabKey(tabId);
  const frames = pruned[tabKey] || {};

  const existing = frames[String(frameId)];
  if (existing) {
    frames[String(frameId)] = { ...existing, lastSeen: now };
    pruned[tabKey] = frames;
    return { granted: true, registry: pruned, reason: 'renew', used: Object.keys(frames).length };
  }

  // 主 frame 无条件准予，并且**占一个名额**：它渲染的是页面本体，被 iframe
  // 挤掉会变成「整个页面不增强、某个广告位却在增强」，比少一个名额难解释得多。
  if (frameId === 0) {
    frames['0'] = { priority: -1, grantedAt: now, lastSeen: now };
    pruned[tabKey] = frames;
    return { granted: true, registry: pruned, reason: 'top', used: Object.keys(frames).length };
  }

  const used = Object.keys(frames).length;
  if (used >= FRAME_SLOT_LIMIT) {
    return {
      granted: false,
      registry: pruned,
      reason: 'full',
      used,
      // 诊断用：谁占着名额。没有这几个数字，「iframe 没增强」只能靠猜。
      holders: Object.keys(frames).map((k) => ({
        frameId: Number(k),
        priority: frames[k] && frames[k].priority,
      })),
    };
  }

  frames[String(frameId)] = { priority, grantedAt: now, lastSeen: now };
  pruned[tabKey] = frames;
  return { granted: true, registry: pruned, reason: 'new', used: used + 1 };
}

// 注意：priority 只记录，不参与抢占。让一个优先级更高的新 frame 踢掉正在
// 渲染的旧 frame，画面会当场变回原样（用户看到的是「增强突然失效」），
// 而收益仅是「第 4 个 iframe 也能增强」。先到先得 + 名额释放后重试更稳。
// priority 留给诊断：真机上出现「该增强的没增强」时，能看出当时是谁占着。

/** 精确释放一个 frame 的名额。 */
function releaseFrameSlot(registry, tabId, frameId) {
  if (tabId == null) return registry || {};
  const tabKey = _frameSlotTabKey(tabId);
  const frames = registry && registry[tabKey];
  if (!frames) return registry || {};
  const next = { ...registry, [tabKey]: { ...frames } };
  delete next[tabKey][String(frameId)];
  if (!Object.keys(next[tabKey]).length) delete next[tabKey];
  return next;
}

/** 整个 tab 清空（标签页关闭 / 顶层导航）。 */
function releaseFrameTab(registry, tabId) {
  if (tabId == null) return registry || {};
  const next = { ...(registry || {}) };
  delete next[_frameSlotTabKey(tabId)];
  return next;
}

if (typeof globalThis !== 'undefined') {
  globalThis.HDRFrameBudget = Object.freeze({
    FRAME_SLOT_LIMIT,
    FRAME_SLOT_LEASE_MS,
    FRAME_SLOT_RENEW_MS,
    pruneFrameSlots,
    decideFrameAdmission,
    releaseFrameSlot,
    releaseFrameTab,
  });
}

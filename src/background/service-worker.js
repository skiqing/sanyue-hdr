// Phase 0 / P0-2：默认值、预设、版本号、迁移逻辑只在 settings-schema.js 定义一份。
// M-SW tone-math：settings-schema 的 legacy 字段折算（resolveTargets）依赖
// HdrToneMath。SW 不加载它时走硬编码兜底，同一份旧配置在 SW 与弹窗/渲染端
// 算出不同的目标中调，迁移结果与设计口径不一致。
importScripts('../shared/tone-math.js');
importScripts('../shared/settings-schema.js');
const {
  CURRENT_SETTINGS_VERSION,
  DEFAULT_SETTINGS,
  deepMerge,
  migrateSettings,
  normalizeSettings,
  applySettingsPatch,
  computeAutoTune,
  normalizeAutoTune,
  AUTO_TUNE_WRITABLE,
  AUTO_TUNE_ACCESSORS,
} = globalThis.HDRSettings;

const MESSAGE_TYPES = {
  GET_SETTINGS: 'GET_SETTINGS',
  SET_SETTINGS: 'SET_SETTINGS',
  SETTINGS_UPDATED: 'SETTINGS_UPDATED',
  // 自动调参：content 上报的片源证据（换源 + 10s 稳定后一次性发送）
  AUTO_TUNE_EVIDENCE: 'AUTO_TUNE_EVIDENCE',
  // D1 v2：content 上报的噪声探针读数（稳定 10s 后每 5s 一次）
  NOISE_SCORE: 'NOISE_SCORE',
};

const STORAGE_KEY = 'hdr_vision_global';

// 迁移逻辑统一在 settings-schema.js；这里只负责读写 storage 与广播。
// P2-3：内存缓存 —— getSettings() 每次都 chrome.storage.local.get 是纯浪费
//   （5s 噪声探针每条消息都读一遍）。缓存以 saveSettings / onChanged 为失效点。
let _settingsCache = null;

async function getSettings() {
  if (_settingsCache) return _settingsCache;
  const result = await chrome.storage.local.get(STORAGE_KEY);
  const stored = result[STORAGE_KEY];

  if (stored && stored._version !== CURRENT_SETTINGS_VERSION) {
    console.log('[HDR Vision] Migrating settings', stored._version, '->', CURRENT_SETTINGS_VERSION);
    const migrated = migrateSettings(stored);
    if (typeof stored.enabled === 'boolean') migrated.enabled = stored.enabled;
    await chrome.storage.local.set({ [STORAGE_KEY]: migrated });
    // P2-10：所有出口都过一次 normalize，保证 deband/sharpen 等不变量成立
    _settingsCache = normalizeSettings(deepMerge(DEFAULT_SETTINGS, migrated));
    return _settingsCache;
  }

  if (stored) _settingsCache = normalizeSettings(deepMerge(DEFAULT_SETTINGS, stored));
  else _settingsCache = normalizeSettings(DEFAULT_SETTINGS);
  return _settingsCache;
}

async function saveSettings(settings) {
  await chrome.storage.local.set({ [STORAGE_KEY]: settings });
  _settingsCache = null;   // P2-3：写盘后缓存失效，下次读回 storage
}

// P2-8：MV3 的 onMessage 对每个消息独立调用 handleMessage，两个 SET_SETTINGS
// 可能并发执行。这里把「写盘 + 广播」整体排队，保证到达顺序与落盘顺序一致；
// 读取也要等队列排空，避免读到旧值后广播出去。
let _settingsChain = Promise.resolve();

// 1.3.32：getSettings() 在版本不匹配时会写回迁移结果。这个读改写必须和
// SET_SETTINGS 互斥，否则升级后并发保存会被旧配置的迁移结果整体覆盖。
// 把整个读操作作为队列里的一个 job，返回它的结果，同时让后续写等待它。
function getSettingsQueued() {
  const job = _settingsChain.then(() => getSettings());
  _settingsChain = job.catch(() => {});
  return job;
}

// 1.3.16 / P4：SET_SETTINGS 写盘后已经持有 settings，直接用它刷 badge。
// 同一次写入还会触发 storage.onChanged，1 秒窗口内跳过，避免第二次
// tabs.query + getSettings。外部改 storage 仍由 onChanged 正常处理。
let _lastBadgeSettingsAt = 0;

// D1 v2：噪声调参日志去重键。探针每 5s 一条，死区里结果完全一样 —— 同一状态
// 只打一行，避免控制台刷屏（状态变了才再打）。
let _lastNoiseLogKey = '';

// 自动调参第二步（§4.2）：用户改动检测。popup 是唯一 UI 写入口（整包 SET_SETTINGS），
// 这里与 storage 现值逐字段 diff，把自动调参可写字段的变化记入 userTouched
// （免疫）；用户改回默认值则移除记录，重新获得所有权。账本以 storage 现值为准，
// popup 内存里的副本（可能已陈旧）不参与判定。
async function applyUserDiff(incoming) {
  const current = await getSettings();
  const ledger = normalizeAutoTune(current.autoTune);
  let touched = false;
  for (const key of AUTO_TUNE_WRITABLE) {
    const acc = AUTO_TUNE_ACCESSORS[key];
    const before = acc.get(current);
    const after = acc.get(incoming);
    if (after === undefined || before === after) continue; // 缺字段不当作用户改动
    touched = true;
    if (after === acc.def()) {
      // 改回默认 = 归还所有权：userTouched 与 applied 一起清，只删 userTouched
      // 不够 —— applied 里还留着上次自动写的值，autoTuneOwns 会走
      // 「现值 ≠ 我们写的值」分支，把改回默认误判成用户改动而永久免疫。
      delete ledger.userTouched[key];
      delete ledger.applied[key];
    } else {
      ledger.userTouched[key] = true;
    }
  }
  // D1 v2：用户关掉 denoise 总开关 → strength 免疫（明确意图，D1 不得重新启用）。
  // denoise.enabled 是布尔开关，不在数值白名单里（applyUserDiff 的 acc 口径是数值），
  // 所以这里单独检测开关跳变。免疫沿用 v1 口径：永久生效，直到用户把 strength
  // 改回默认值。
  const denoiseBefore = !!(current.denoise && current.denoise.enabled);
  const denoiseAfter = !!(incoming.denoise && incoming.denoise.enabled);
  if (denoiseBefore === true && denoiseAfter === false) {
    ledger.userTouched['denoise.strength'] = true;
    touched = true;
  }
  if (denoiseBefore !== denoiseAfter) {
    // 任一方向的跳变都是「用户对总开关表态」：D1 不再自动开，也不再自动关。
    // 只在关的方向记不够 —— 用户手动开后遇到干净源，会被自动关掉。
    ledger.userTouched['denoise.enabled'] = true;
    touched = true;
  }
  if (touched) incoming.autoTune = ledger;
}

// 写盘 + badge + 广播的共用尾部（用户保存与自动调参写盘都走这里）
// ★ 1.6.2（F4）：唯一写盘出口统一归一化 —— 落盘、badge 与广播必须是同一份
//   干净配置。旧实现把 SET_SETTINGS 收到的对象原样写进 storage：越界值 / 缺失
//   字段会落盘，而广播先于读取路径的 normalize 发出，content script 先拿到脏值。
async function persistSettings(raw) {
  const settings = normalizeSettings(raw);
  await saveSettings(settings);
  _lastBadgeSettingsAt = Date.now();
  updateBadgeForActiveTab(settings);
  await notifyContentScripts(settings);
  // 1.6.3（C）：把真正落盘的那份回给 popup —— 它要拿这个当下一轮的 diff 基准，
  // 而不是拿本地拼出来的期望值（否则基准会与磁盘漂移）。
  return settings;
}

function enqueueSettingsUpdate(settings, patch) {
  const job = _settingsChain.then(async () => {
    // 1.6.3（A+C）：带补丁时按「磁盘现值 + 用户改动叶子」合并。整包写入会把
    // 自动调参刚写、用户从未触碰的字段盖回旧快照值；合并后 applyUserDiff 看到
    // 的差异也只剩用户真正改过的字段，不会再被误记成 userTouched。
    let incoming = settings;
    if (patch && typeof patch === 'object' && Object.keys(patch).length) {
      incoming = applySettingsPatch(await getSettings(), patch);
      if (settings && settings._version) incoming._version = settings._version;
    }
    // 先归一化再 diff：applyUserDiff 的所有权判定必须基于与落盘一致的最终值，
    // 否则用户传入的越界值会先被记成 userTouched，随后又被夹紧（永久免疫）。
    const safe = normalizeSettings(incoming);
    await applyUserDiff(safe);
    return persistSettings(safe);
  });
  // 一次失败不能让后续消息永远排不上队
  _settingsChain = job.catch(() => {});
  return job;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // P0-4：任何异常都必须回传，否则 popup 只能等 2 秒超时并把失败误判为成功。
  handleMessage(message, sender)
    .then((response) => sendResponse(response))
    .catch((e) => {
      console.error('[HDR Vision] handleMessage failed:', e);
      sendResponse({ error: String(e && e.message ? e.message : e) });
    });
  return true;
});

async function handleMessage(message, sender) {
  const { type, data } = message;
  switch (type) {
    case MESSAGE_TYPES.GET_SETTINGS:
      // P2-8 / 1.3.32：读（含必要的迁移写回）整体入队，与并发写互斥
      return { settings: await getSettingsQueued() };
    case MESSAGE_TYPES.SET_SETTINGS: {
      const { settings, patch } = data || {};
      if (!settings && !patch) return { error: 'Settings are required' };
      // 确保保存时带上版本号
      if (settings && typeof settings === 'object') settings._version = CURRENT_SETTINGS_VERSION;
      // 1.6.3（C）：回传真正落盘的那份，popup 用它重置 diff 基准
      const saved = await enqueueSettingsUpdate(settings, patch);
      return { success: true, settings: saved };
    }
    case MESSAGE_TYPES.AUTO_TUNE_EVIDENCE: {
      // 自动调参第二步（§5）：读现值 → computeAutoTune（所有权判定）→ 写盘 → 广播。
      // 读 + 算 + 写整体进队列，与用户保存互斥：证据若基于旧配置算出结果，
      // 不加互斥会直接覆盖用户刚保存的参数。
      const { evidence } = data || {};
      if (!evidence || typeof evidence !== 'object') return { error: 'Evidence is required' };
      const job = _settingsChain.then(async () => {
        const current = await getSettings();
        const result = computeAutoTune(current, evidence);
        console.info('[HDR Vision] 自动调参: ' + result.classification.id
          + (result.warnings.length ? ' — ' + result.warnings.join('; ') : '')
          + (result.skipped.length ? '（跳过: ' + result.skipped.join('; ') + '）' : ''));
        if (result.ok && result.changed && result.next) {
          await persistSettings(result.next);
        }
        return result;
      });
      _settingsChain = job.catch(() => {});
      return { success: true };
    }
    case MESSAGE_TYPES.NOISE_SCORE: {
      // D1 v2 第三步：读数 → computeAutoTune（迟滞 + 所有权）→ 写盘 → 广播。
      // 读 + 算 + 写整体进队列，与用户保存互斥（同 AUTO_TUNE_EVIDENCE 口径）。
      const { srcKey, score, p90 } = data || {};
      // 输入校验：探针每 5s 一条消息，脏读数（NaN / 越界 / 非字符串源）会污染
      // 迟滞状态并触发无意义写盘。score 域是码值（0~255），超出即视为坏消息。
      if (typeof srcKey !== 'string' || !srcKey) {
        return { error: 'Noise score is required' };
      }
      if (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > 255) {
        return { error: 'Noise score is required' };
      }
      const p90Safe = (typeof p90 === 'number' && Number.isFinite(p90)) ? p90 : undefined;
      const job = _settingsChain.then(async () => {
        const current = await getSettings();
        const result = computeAutoTune(current, {}, { srcKey, score, p90: p90Safe });
        // 只在「真的写了」或「有告警」时打日志：死区是常态，每 5s 打一行会把
        // 控制台刷满，真正的问题（写盘失败 / 免疫）反而看不见。
        const logKey = srcKey + '|' + (result.changed ? 'C' : 'N') + '|' + result.warnings.join(';');
        if (result.changed || result.warnings.length) {
          if (logKey !== _lastNoiseLogKey) {
            _lastNoiseLogKey = logKey;
            console.info('[HDR Vision] 噪声调参: ' + result.warnings.join('; ')
              + '（读数 ' + score + (p90Safe !== undefined ? ' / p90 ' + p90Safe : '') + '）');
          }
        }
        if (result.ok && result.changed && result.next) {
          await persistSettings(result.next);
        }
        return result;
      });
      _settingsChain = job.catch(() => {});
      return { success: true };
    }
    default:
      return { error: 'Unknown message type' };
  }
}

// P1-5：失败计数限频，避免每个无接收方的标签都刷一条日志
let _notifyFailCount = 0;
async function notifyContentScripts(settings) {
  try {
    const tabs = await chrome.tabs.query({});
    for (const tab of tabs) {
      if (tab.id == null) continue;
      // P1-5：内容脚本只注入 http/https 页面，跳过 chrome:// / about: 等无接收方的标签
      if (tab.url && !/^https?:\/\//i.test(tab.url)) continue;
      // ★ fire-and-forget：不 await，不阻塞
      // ★ frameId: 0 只发主 frame，避免 iframe 挂起
      chrome.tabs.sendMessage(
        tab.id,
        {
          type: MESSAGE_TYPES.SETTINGS_UPDATED,
          data: { settings },
        },
        { frameId: 0 }
      ).catch(() => {
        // "no receiver" 属正常（页面无内容脚本），仅限频记录以保留可观测性
        _notifyFailCount++;
        if (_notifyFailCount <= 3 || _notifyFailCount % 50 === 0) {
          console.warn('[HDR Vision] settings 广播无接收方（累计 ' + _notifyFailCount + ' 次）');
        }
      });
    }
  } catch (e) {
    console.error('Error notifying content scripts:', e);
  }
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes[STORAGE_KEY]) return;
  _settingsCache = null;   // P2-3：外部改 storage → 缓存失效，下次读回 storage
  if (Date.now() - _lastBadgeSettingsAt < 1000) return;
  updateBadgeForActiveTab();
});

chrome.tabs.onActivated.addListener(() => updateBadgeForActiveTab());
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url) updateBadgeForActiveTab();
});

async function updateBadgeForActiveTab(knownSettings) {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) return;
    const settings = knownSettings || await getSettingsQueued();
    if (settings.enabled) {
      await chrome.action.setBadgeText({ text: '', tabId: tab.id });
    } else {
      await chrome.action.setBadgeText({ text: 'OFF', tabId: tab.id });
      await chrome.action.setBadgeBackgroundColor({ color: '#6b7280', tabId: tab.id });
    }
  } catch (e) {
    // L5：不再空吞 —— action API 失败（标签页刚关闭、扩展重载中）会静默停更
    // badge，排查时毫无线索。badge 是辅助信息，不升级为错误。
    console.warn('[HDR Vision] badge 更新失败:', e && e.message ? e.message : e);
  }
}

updateBadgeForActiveTab();
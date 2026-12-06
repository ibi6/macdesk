'use strict';

const ISLAND_MODULE_META = [
  { id: 'media',   label: '音乐',     tab: 'media', defaultEnabled: true,  defaultDisplay: 'compact' },
  { id: 'timer',   label: '计时',     tab: 'focus', defaultEnabled: true,  defaultDisplay: 'compact' },
  { id: 'notif',   label: '通知',     tab: 'notif', defaultEnabled: true,  defaultDisplay: 'compact' },
  { id: 'shelf',   label: '暂存架',   tab: 'shelf', defaultEnabled: true,  defaultDisplay: 'expanded' },
  { id: 'note',    label: '速记',     tab: 'focus', defaultEnabled: true,  defaultDisplay: 'expanded' },
  { id: 'aiQuota', label: 'AI 额度',  tab: 'ai',    defaultEnabled: false, defaultDisplay: 'compact' },
  { id: 'quick',   label: '快捷操作', tab: 'quick', defaultEnabled: true,  defaultDisplay: 'expanded' },
];

const ISLAND_MODULE_IDS = ISLAND_MODULE_META.map((m) => m.id);
const ISLAND_MODULE_MAP = Object.fromEntries(ISLAND_MODULE_META.map((m) => [m.id, m]));

const QUICK_ACTION_META = [
  { id: 'screenSwitch', label: '切换屏幕', color: 'c-blue' },
  { id: 'pad',          label: '启动台',   color: 'c-blue' },
  { id: 'color',        label: '屏幕取色', color: 'c-purple' },
  { id: 'awake',        label: '屏幕常亮', color: 'c-amber' },
  { id: 'ns',           label: '护眼夜览', color: 'c-indigo' },
  { id: 'dnd',          label: '勿扰模式', color: 'c-indigo' },
  { id: 'desk',         label: '桌面图标', color: 'c-mint' },
  { id: 'theme',        label: '切换外观', color: 'c-blue' },
  { id: 'lock',         label: '锁定屏幕', color: 'c-red' },
];

const QUICK_ACTION_IDS = QUICK_ACTION_META.map((a) => a.id);

const IMPORTANT_APP_PRESETS = [
  { label: '微信', aliases: ['微信', 'wechat', 'weixin'] },
  { label: 'QQ', aliases: ['qq', 'tim'] },
  { label: '飞书', aliases: ['飞书', 'feishu', 'lark'] },
  { label: '钉钉', aliases: ['钉钉', 'dingtalk'] },
  { label: '企业微信', aliases: ['企业微信', 'wxwork', 'wecom'] },
  { label: 'Teams', aliases: ['teams', 'msteams'] },
  { label: 'Outlook', aliases: ['outlook', 'mail', '邮件'] },
  { label: 'Slack', aliases: ['slack'] },
  { label: 'Telegram', aliases: ['telegram'] },
  { label: 'Discord', aliases: ['discord'] },
];

function normalizeOrder(rawOrder, allIds) {
  const seen = new Set();
  const out = [];
  if (Array.isArray(rawOrder)) {
    for (const id of rawOrder) {
      if (allIds.includes(id) && !seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
  }
  for (const id of allIds) {
    if (!seen.has(id)) out.push(id);
  }
  return out;
}

function normalizeIslandConfig(rawIsland) {
  const src = (rawIsland && typeof rawIsland === 'object') ? rawIsland : {};
  const rawMods = (src.modules && typeof src.modules === 'object') ? src.modules : {};
  const modules = {};
  for (const meta of ISLAND_MODULE_META) {
    const cur = (rawMods[meta.id] && typeof rawMods[meta.id] === 'object') ? rawMods[meta.id] : {};
    const enabled = typeof cur.enabled === 'boolean' ? cur.enabled : meta.defaultEnabled;
    const display = cur.display === 'compact' || cur.display === 'expanded' ? cur.display : meta.defaultDisplay;
    modules[meta.id] = { enabled, display };
  }

  const order = normalizeOrder(src.order, ISLAND_MODULE_IDS);

  const rawAi = (src.ai && typeof src.ai === 'object') ? src.ai : {};
  const lowThreshold = Math.max(5, Math.min(80, Math.round(Number(rawAi.lowThreshold ?? 20) || 20)));
  const rawSrc = String(rawAi.source || '').trim().toLowerCase();
  const source = (rawSrc === 'auto' || rawSrc === 'claude-code' || rawSrc === 'codex') ? rawSrc : 'auto';
  const ai = {
    source,
    statusFile: typeof rawAi.statusFile === 'string' ? rawAi.statusFile.trim() : '',
    codexRoot: typeof rawAi.codexRoot === 'string' ? rawAi.codexRoot.trim() : '',
    lowAlert: rawAi.lowAlert !== false,
    lowThreshold,
  };

  const rawImp = (src.importantDot && typeof src.importantDot === 'object') ? src.importantDot : {};
  const apps = Array.isArray(rawImp.apps)
    ? [...new Set(rawImp.apps.map((s) => String(s || '').trim()).filter(Boolean))]
    : ['微信', 'QQ'];
  const importantDot = {
    enabled: Boolean(rawImp.enabled),
    apps,
  };

  const rawQa = (src.quickActions && typeof src.quickActions === 'object') ? src.quickActions : {};
  const qaOrder = normalizeOrder(rawQa.order, QUICK_ACTION_IDS);
  const qaHidden = Array.isArray(rawQa.hidden)
    ? [...new Set(rawQa.hidden.filter((id) => QUICK_ACTION_IDS.includes(id)))]
    : [];

  return {
    enabled: src.enabled !== false,
    placement: (src.placement === 'below' || src.placement === 'notch' || src.placement === 'split') ? src.placement : 'split',
    takeoverOsd: src.takeoverOsd !== false,
    collapseWhenAllOff: src.collapseWhenAllOff !== false,
    notifBadge: src.notifBadge !== false,
    note: typeof src.note === 'string' ? src.note : '',
    order,
    modules,
    ai,
    importantDot,
    quickActions: {
      order: qaOrder,
      hidden: qaHidden,
    },
  };
}

function areAllModulesOff(rawIsland) {
  const ic = normalizeIslandConfig(rawIsland);
  return ISLAND_MODULE_IDS.every((id) => !ic.modules[id].enabled);
}

function isIslandVisibleByConfig(rawIsland) {
  const ic = normalizeIslandConfig(rawIsland);
  if (!ic.enabled) return false;
  if (ic.collapseWhenAllOff && areAllModulesOff(ic)) return false;
  return true;
}

/**
 * Returns ordered visible expanded tabs derived from the 7 modules & priority order.
 * Note: `timer` and `note` share the `focus` panel (`计时` / `速记` / `专注`),
 * and appear at the earliest position of whichever of the two comes first in `order`.
 */
function getVisibleTabs(rawIsland) {
  const ic = normalizeIslandConfig(rawIsland);
  const tabs = [];
  const seen = new Set();
  for (const id of ic.order) {
    if (!ic.modules[id].enabled) continue;
    const meta = ISLAND_MODULE_MAP[id];
    if (!meta || seen.has(meta.tab)) continue;
    seen.add(meta.tab);
    let label = meta.label;
    if (meta.tab === 'media') label = '媒体';
    else if (meta.tab === 'quick') label = '快捷';
    else if (meta.tab === 'focus') {
      const hasTimer = ic.modules.timer.enabled;
      const hasNote = ic.modules.note.enabled;
      label = (hasTimer && hasNote) ? '专注' : (hasTimer ? '计时' : '速记');
    }
    tabs.push({ id: meta.tab, label });
  }
  return tabs;
}

function getVisibleQuickActions(rawIsland) {
  const ic = normalizeIslandConfig(rawIsland);
  const hiddenSet = new Set(ic.quickActions.hidden || []);
  return ic.quickActions.order.filter((id) => !hiddenSet.has(id));
}

function formatNetSpeedShort(bps) {
  if (!bps || bps < 1024) return `${Math.max(0, Math.round(bps || 0))}B`;
  if (bps < 1048576) return `${(bps / 1024).toFixed(bps < 10240 ? 1 : 0)}K`;
  return `${(bps / 1048576).toFixed(1)}M`;
}

/**
 * Resolves what the collapsed Dynamic Island pill should display based strictly on:
 * 1) module enabled state,
 * 2) module display mode (`compact` vs `expanded`),
 * 3) user priority order (`ic.order`).
 *
 * Returns `{ slot: string, width: number, data?: object }`.
 */
function resolveCompactSlot(rawIsland, runtimeState) {
  const ic = normalizeIslandConfig(rawIsland);
  const st = runtimeState || {};
  const m = st.media || {};
  const t = st.timer || {};
  const priv = st.privacy || { mic: [], cam: [] };
  const hasCam = (priv.cam || []).length > 0;
  const hasMic = (priv.mic || []).length > 0;
  const rx = st.audio ? (st.audio.rxBps || 0) : 0;
  const shelfCount = Array.isArray(st.shelf) ? st.shelf.length : Math.max(0, Number(st.shelfCount) || 0);
  const noteText = typeof st.note === 'string' ? st.note.trim() : '';
  const aiQuota = st.aiQuota || null;

  for (const id of ic.order) {
    const mod = ic.modules[id];
    if (!mod || !mod.enabled || mod.display !== 'compact') continue;

    if (id === 'media' && m.active && m.title) {
      return { slot: 'media', width: 244, tab: 'media' };
    }
    if (id === 'timer' && t.running) {
      return { slot: 'timer', width: 174, tab: 'focus' };
    }
    if (id === 'aiQuota') {
      const text = (aiQuota && aiQuota.compactText) ? aiQuota.compactText : '暂无数据';
      const isLow = Boolean(aiQuota && aiQuota.isLow);
      const hasData = Boolean(aiQuota && aiQuota.hasData);
      const expired = Boolean(aiQuota && aiQuota.status === 'expired');
      return {
        slot: 'aiQuota',
        width: hasData ? 196 : 162,
        tab: 'ai',
        text,
        isLow,
        hasData,
        expired,
        source: (aiQuota && aiQuota.source) || ic.ai.source || 'auto',
      };
    }
    if (id === 'notif') {
      if (hasCam || hasMic) {
        return { slot: 'privacy', width: 174, tab: 'notif' };
      }
      if (ic.notifBadge && !st.notifDnd && (st.notifUnread || 0) > 0) {
        return { slot: 'notif', width: 168, tab: 'notif', count: st.notifUnread };
      }
    }
    if (id === 'shelf' && shelfCount > 0) {
      return { slot: 'shelf', width: 174, tab: 'shelf', count: shelfCount };
    }
    if (id === 'note' && noteText) {
      const firstLine = noteText.split(/\r?\n/)[0].trim().slice(0, 18);
      if (firstLine) return { slot: 'note', width: 190, tab: 'focus', text: firstLine };
    }
    if (id === 'quick') {
      if (st.keepAwake) return { slot: 'keepAwake', width: 162, tab: 'quick', text: '常亮中' };
      if (rx >= 262144) return { slot: 'net', width: 166, tab: 'quick', text: `↓${formatNetSpeedShort(rx)}` };
    }
  }

  return { slot: 'idle', width: 136, tab: '' };
}

function expandAppNeedles(apps) {
  const needles = [];
  for (const raw of apps || []) {
    const s = String(raw || '').trim().toLowerCase();
    if (!s) continue;
    needles.push(s);
    for (const p of IMPORTANT_APP_PRESETS) {
      if (p.label.toLowerCase() === s || p.aliases.includes(s)) {
        for (const a of p.aliases) needles.push(a);
      }
    }
  }
  return [...new Set(needles)];
}

function matchesImportantApps(notifItem, apps) {
  if (!notifItem || !Array.isArray(apps) || apps.length === 0) return false;
  const needles = expandAppNeedles(apps);
  if (!needles.length) return false;
  const hay = [
    notifItem.app || '',
    notifItem.primaryId || '',
    notifItem.title || '',
  ].join(' ').toLowerCase();
  return needles.some((n) => {
    if (n.length <= 2) {
      // Short tokens like "qq" should match app name directly or word boundary to avoid noise
      const appLow = String(notifItem.app || '').toLowerCase();
      if (appLow === n || appLow.includes(n)) return true;
      return new RegExp(`(^|[^a-z0-9])${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`).test(hay);
    }
    return hay.includes(n);
  });
}

function createImportantDotTracker() {
  const pending = new Map(); // id -> { id, app, title, time }

  function recordNewItems(items, islandCfg, notifDnd = false) {
    const ic = normalizeIslandConfig(islandCfg);
    if (!ic.importantDot.enabled || notifDnd) return false;
    let added = false;
    for (const item of items || []) {
      if (!item || item.id === undefined || item.id === null) continue;
      if (matchesImportantApps(item, ic.importantDot.apps)) {
        const key = String(item.id);
        if (!pending.has(key)) {
          pending.set(key, {
            id: item.id,
            app: item.app || '通知',
            title: item.title || '',
            time: item.time || Date.now(),
          });
          while (pending.size > 50) {
            const oldestKey = pending.keys().next().value;
            if (oldestKey === undefined) break;
            pending.delete(oldestKey);
          }
          added = true;
        }
      }
    }
    return added;
  }

  function dismiss(id) {
    if (id === undefined || id === null) return false;
    return pending.delete(String(id));
  }

  function clear() {
    const had = pending.size > 0;
    pending.clear();
    return had;
  }

  function getState(islandCfg, notifDnd = false) {
    const ic = normalizeIslandConfig(islandCfg);
    const active = Boolean(ic.importantDot.enabled && !notifDnd && pending.size > 0);
    const items = [...pending.values()].sort((a, b) => (b.time || 0) - (a.time || 0));
    const apps = [...new Set(items.map((x) => x.app))];
    return {
      active,
      count: active ? items.length : 0,
      apps: active ? apps : [],
      latest: active ? items[0] : null,
    };
  }

  return { recordNewItems, dismiss, clear, getState };
}

module.exports = {
  ISLAND_MODULE_META,
  ISLAND_MODULE_IDS,
  QUICK_ACTION_META,
  QUICK_ACTION_IDS,
  IMPORTANT_APP_PRESETS,
  normalizeIslandConfig,
  areAllModulesOff,
  isIslandVisibleByConfig,
  getVisibleTabs,
  getVisibleQuickActions,
  resolveCompactSlot,
  matchesImportantApps,
  createImportantDotTracker,
};

'use strict';
const fs = require('fs');
const path = require('path');
let electronApp = null;
try { ({ app: electronApp } = require('electron')); } catch (e) {}

const DEFAULTS = {
  version: 2,
  firstRun: true,
  theme: 'auto', // auto | light | dark  (MacDesk UI only)
  brandStyle: 'clean', // clean (纯净原创无苹果标) | classic (经典苹果生态风格)
  launchAtLogin: false,
  dock: {
    enabled: true,
    iconSize: 50,
    magnify: true,
    magnifySize: 84,
    hoverStyle: 'wave',   // wave | lift | pop | none
    magnifyRange: 1.95,   // 1.0 .. 3.2 (wave spread width)
    magnifySpeed: 18,     // 8 .. 32 (animation follow speed)
    iconGap: 8,           // 2 .. 16 px
    bottomOffset: 6,      // 0 .. 18 px
    bounce: true,
    showPreview: true,
    showTooltip: true,
    opacity: 76,
    hideMode: 'never', // never (常驻显示) | dodge (智能避让：桌面常驻，最大化/遮挡时自动隐藏) | always (始终自动隐藏)
    autoHide: false,
    reserve: true,
    adaptiveBackdrop: true, // 常驻预留模式下，主屏有最大化窗口时平滑展开为全宽毛玻璃底栏消除壁纸露边
    showRunning: true,
    plate: false,
    showDownloads: true,
    showSettings: true,
  },
  menubar: {
    enabled: true,
    logoStyle: 'macdesk', // macdesk | sparkle | command | classic | custom
    customLogo: '',       // optional data URL (PNG/SVG) for custom top-left logo
    customLogoMono: false,
    blur: true,
    reserve: true,
    adaptiveBackdrop: true,
    showDate: true,
    showWeek: true,
    showSeconds: false,
    hour24: true,
    showBattery: true,
    showStats: true,
    showNetSpeed: true,
    collapsed: false,
  },
  taskbar: { mode: 'normal' }, // normal | hidden | autohide
  tray: { viewMode: 'list' }, // list | grid
  launchpad: { hotkey: 'Alt+F1', hideAppNames: false },
  stageWall: {
    enabled: true,
    hotkey: 'Alt+Space', // Alt+Space | Alt+W | F3 | Control+Alt+Space | none
    defaultMode: 'spatial', // spatial | focus | strip
    columns: 4, // 2 | 3 | 4
    showInMenuBar: true,
    showProxyInMenuBar: true,
    proxyControllerUrl: '', // auto-detect FlClash / Clash Verge / Mihomo when empty
    proxySecret: '',
  },
  calendar: { showLunar: false },
  osd: {
    enabled: true,
    replaceNative: true,
    volumeStep: 2,
    soundFeedback: false,
  },
  notifications: {
    enabled: true,
    dnd: false,
    islandAlert: true,
    suppressNativeToast: true,
  },
  aiQuota: {
    enabled: true,
    showInMenuBar: true,
    showUsedPct: true,
    source: 'auto', // auto (Claude + Codex + 中转站) | claude-code | codex
    statusFile: '',
    codexRoot: '',
    dailyBudgetUsd: 0,
    lowAlert: true,
    lowThreshold: 20,
    refreshSec: 60,
    relays: [],
  },
  island: {
    enabled: true,
    placement: 'split', // split (分翼悬浮零冲突) | below (顶栏下方) | notch (MacBook 无缝刘海)
    takeoverOsd: true,
    collapseWhenAllOff: true,
    notifBadge: true,
    note: '',
    order: ['media', 'timer', 'notif', 'shelf', 'note', 'aiQuota', 'quick'],
    modules: {
      media: { enabled: true, display: 'compact' },
      timer: { enabled: true, display: 'compact' },
      notif: { enabled: true, display: 'compact' },
      shelf: { enabled: true, display: 'expanded' },
      note: { enabled: true, display: 'expanded' },
      aiQuota: { enabled: false, display: 'compact' },
      quick: { enabled: true, display: 'expanded' },
    },
    ai: {
      source: 'auto', // auto (自动检测 Claude Code / Codex CLI) | claude-code | codex
      statusFile: '',
      codexRoot: '',
      lowAlert: true,
      lowThreshold: 20,
    },
    importantDot: {
      enabled: false,
      apps: ['微信', 'QQ'],
    },
    quickActions: {
      order: ['screenSwitch', 'pad', 'color', 'awake', 'ns', 'dnd', 'desk', 'theme', 'lock'],
      hidden: [],
    },
  },
  windowSnap: { enabled: true },
  nightShift: { enabled: false, warmth: 45, autoSchedule: false },
  dynamicWallpaper: { enabled: false, dayId: 'sonoma-horizon', nightId: 'sequoia-twilight' },
  liveWallpaper: {
    enabled: false,
    activeId: '',
    activeFile: '',
    fit: 'cover', // cover | contain | fill
    displayMode: 'primary', // primary | all | span
    muted: true,
    volume: 0,
    speedPct: 100,
    mirror: '',
    pauseOnFullscreen: true,
    pauseOnMaximized: true,
    pauseOnBattery: true,
    slideshowEnabled: false,
    slideshowMinutes: 30,
    dayNightEnabled: false,
    dayId: 'alpine-mist',
    nightId: 'aurora-valley',
    dayNightSyncTheme: true,
    customItems: [],
  },
  widgets: {
    enabled: true,
    items: null, // auto-migrated to ordered widget instances on first load
    clock: true,
    calendar: true,
    stats: true,
    note: true,
    noteText: '',
    x: null,
    y: null,
  },
  hotCorners: {
    enabled: true,
    topLeft: 'none',
    topRight: 'none',
    bottomLeft: 'launchpad',
    bottomRight: 'desktop',
  },
  keys: {
    winKeyAction: 'none', // none | powermenu | launchpad
    interceptWinA: false,
  },
  logging: {
    debug: false,
  },
  updates: {
    autoCheck: true,
    skippedVersion: '',
    mirror: '',
  },
  pins: null, // filled on first run
  original: null, // snapshot of system state before MacDesk changed anything
};

let file;
let origFile;
let data;

function deepMerge(base, over) {
  if (Array.isArray(base) || typeof base !== 'object' || base === null) return over === undefined ? base : over;
  const out = { ...base };
  for (const k of Object.keys(over || {})) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    out[k] = (k in base) && base[k] && typeof base[k] === 'object' && !Array.isArray(base[k])
      ? deepMerge(base[k], over[k]) : over[k];
  }
  return out;
}

function load(overrideUserDataDir = '') {
  const ud = overrideUserDataDir || (electronApp ? electronApp.getPath('userData') : '');
  if (!ud) throw new Error('config.load() requires Electron app or overrideUserDataDir');
  file = path.join(ud, 'config.json');
  origFile = path.join(ud, 'original.json');
  const tryRead = (f) => {
    const parsed = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('bad config');
    return parsed;
  };
  let parsed = null;
  try {
    parsed = tryRead(file);
  } catch (e) {
    // Corrupted / half-written config (e.g. power loss): keep a copy and fall back to the last good backup
    if (fs.existsSync(file)) {
      try { fs.copyFileSync(file, `${file}.corrupt-${Date.now()}`); } catch (e2) {}
    }
    try { parsed = tryRead(`${file}.bak`); } catch (e3) { parsed = null; }
  }
  const prevVersion = parsed ? (Number(parsed.version) || 1) : DEFAULTS.version;
  data = parsed ? deepMerge(DEFAULTS, parsed) : JSON.parse(JSON.stringify(DEFAULTS));
  // v1 -> v2 migration: preserve legacy explicit Claude Code statusFile behavior while defaulting fresh installs to `auto`
  if (parsed && prevVersion < 2) {
    const hadExplicitAiSource = Boolean(parsed.island && parsed.island.ai && parsed.island.ai.source);
    const hadLegacyClaudeFile = Boolean(parsed.island && parsed.island.ai && parsed.island.ai.statusFile);
    if (!hadExplicitAiSource && hadLegacyClaudeFile) {
      data.island.ai.source = 'claude-code';
    }
    data.version = 2;
  }
  // Migrate legacy island.ai settings into independent top-level aiQuota component config
  if (parsed && !parsed.aiQuota && parsed.island && parsed.island.ai) {
    const leg = parsed.island.ai;
    if (leg.source) data.aiQuota.source = leg.source;
    if (leg.statusFile) data.aiQuota.statusFile = leg.statusFile;
    if (leg.codexRoot) data.aiQuota.codexRoot = leg.codexRoot;
    if (typeof leg.lowAlert === 'boolean') data.aiQuota.lowAlert = leg.lowAlert;
    if (typeof leg.lowThreshold === 'number') data.aiQuota.lowThreshold = leg.lowThreshold;
  }
  // Keep AI Quota out of Dynamic Island (moved to dedicated MenuBar + Popover + Desktop Widget component)
  if (parsed && parsed.island && parsed.island.modules && parsed.island.modules.aiQuota && parsed.island.modules.aiQuota.enabled) {
    data.island.modules.aiQuota.enabled = false;
  }
  // One-time upgrade for existing users who had Win key mapped to Launchpad -> switch to compact Power Menu
  if (parsed && !data.winMenuMigrated && data.keys && data.keys.winKeyAction === 'launchpad') {
    data.keys.winKeyAction = 'powermenu';
    data.winMenuMigrated = true;
  }
  // Migrate legacy dock.autoHide into explicit dock.hideMode without unexpectedly hiding a visible Dock
  if (parsed && data.dock) {
    const rawDock = (parsed.dock && typeof parsed.dock === 'object') ? parsed.dock : {};
    if (!rawDock.hideMode) {
      data.dock.hideMode = rawDock.autoHide ? 'always' : 'never';
    }
    if (data.dock.hideMode === 'always') data.dock.autoHide = true;
    else if (data.dock.hideMode === 'dodge' || data.dock.hideMode === 'never') data.dock.autoHide = false;
  }
  // Dedicated write-once original.json survives config resets/corruption so "Restore Windows Defaults" always works
  try {
    if (fs.existsSync(origFile)) {
      const orig = tryRead(origFile);
      if (orig) data.original = orig;
    } else if (data.original && typeof data.original === 'object') {
      saveOriginal(data.original);
    }
  } catch (e) {}
  return data;
}

function saveOriginal(orig) {
  if (!orig || typeof orig !== 'object' || !origFile) return;
  try {
    if (fs.existsSync(origFile)) return; // write-once
    fs.mkdirSync(path.dirname(origFile), { recursive: true });
    const tmp = `${origFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(orig, null, 2), 'utf8');
    try { fs.renameSync(tmp, origFile); } catch (e) { fs.writeFileSync(origFile, JSON.stringify(orig, null, 2), 'utf8'); }
  } catch (e) {}
}

let saveTimer = null;
function save(now = false) {
  const write = () => {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const json = JSON.stringify(data, null, 2);
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, json, 'utf8');
      // Keep the previous good file as .bak, then atomically swap in the new one
      try { if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.bak`); } catch (e) {}
      try {
        fs.renameSync(tmp, file);
      } catch (e) {
        // e.g. antivirus briefly locking config.json: fall back to a direct write
        fs.writeFileSync(file, json, 'utf8');
        try { fs.unlinkSync(tmp); } catch (e2) {}
      }
    } catch (e) { console.error('config save failed', e); }
  };
  clearTimeout(saveTimer);
  if (now) write(); else saveTimer = setTimeout(write, 300);
}

function get() { return data; }

const BAD_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
/** Patch by dotted path, e.g. set('dock.iconSize', 56) */
function set(key, value) {
  const parts = String(key).split('.');
  if (parts.some((p) => BAD_KEYS.has(p) || p === '')) return;
  let o = data;
  for (let i = 0; i < parts.length - 1; i++) {
    if (typeof o[parts[i]] !== 'object' || o[parts[i]] === null) o[parts[i]] = {};
    o = o[parts[i]];
  }
  o[parts[parts.length - 1]] = value;
  save();
}

module.exports = { load, save, saveOriginal, get, set, DEFAULTS, mergeDefaults: deepMerge };

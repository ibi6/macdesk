'use strict';
const path = require('path');
const fs = require('fs');
const os = require('os');
const https = require('https');
const { pathToFileURL } = require('url');
const { spawn, execFile } = require('child_process');
const {
  app, BrowserWindow, ipcMain, screen, Menu, Tray, nativeTheme, session,
  nativeImage, shell, dialog, globalShortcut, powerMonitor, clipboard, powerSaveBlocker, desktopCapturer,
} = require('electron');

const native = require('./native');
const config = require('./config');
const icons = require('./icons');
const sys = require('./system');
const keyhook = require('./keyhook');
const sysctrl = require('./sysctrl');
const traybridge = require('./traybridge');
const notifications = require('./notifications');
const islandModel = require('./island-model');
const { createAiQuotaTracker } = require('./ai-quota');
const dockMetrics = require('./dock-metrics');
const logger = require('./logger');
const { createPerfGuard } = require('./perf-guard');
const updaterMod = require('./updater');
const liveWallpaperMod = require('./live-wallpaper');
const stageModel = require('./stage-model');
const { createProxyMonitor } = require('./proxy-monitor');

// Ultra-lean & 180Hz-silky profile (2 Electron processes total via --in-process-gpu + shared renderer + V8 96MB cap)
if (!process.argv.includes('--hw-accel')) {
  app.disableHardwareAcceleration();
  // Prevent Chromium 139+ Windows DirectComposition software-mode swapchain stalls on transparent layered windows
  app.commandLine.appendSwitch('disable-direct-composition');
  app.commandLine.appendSwitch('in-process-gpu');
}
app.commandLine.appendSwitch('renderer-process-limit', '1');
app.commandLine.appendSwitch('process-per-site');
app.commandLine.appendSwitch('disable-site-isolation-trials');
// 160MB ceiling keeps shared renderer (Dock + Launchpad + Settings + previews) stutter-free while triggering proactive old-space GC
app.commandLine.appendSwitch('js-flags', '--max-old-space-size=160 --expose-gc');
// Keep tiny disk cache (2MB) so V8 bytecode caching accelerates repeat launches without disk bloat
app.commandLine.appendSwitch('disk-cache-size', '2097152');
app.commandLine.appendSwitch('media-cache-size', '1');
app.commandLine.appendSwitch('disable-gpu-shader-disk-cache');
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-component-update');
app.commandLine.appendSwitch('disable-sync');
app.commandLine.appendSwitch('disable-extensions');
app.commandLine.appendSwitch('disable-spell-checking');
app.commandLine.appendSwitch('disable-breakpad');
app.commandLine.appendSwitch('disable-crash-reporter');
app.commandLine.appendSwitch('no-pings');
app.commandLine.appendSwitch('disable-domain-reliability');
// Keep Chromium native occlusion & background throttling intact for popovers/settings
// (only the 3 live shell bars use SHELL_WEB_PREFS with backgroundThrottling: false!)
// Run Chromium network service inside the Browser process (MacDesk only loads local file:// UI; saves 1 process / ~11MB)
app.commandLine.appendSwitch('enable-features', 'NetworkServiceInProcess2');
app.commandLine.appendSwitch('disable-features', 'SpareRendererForSitePerProcess,BackForwardCache,Translate,OptimizationHints,MediaRouter,AudioServiceOutOfProcess');

// Single instance lock (with brief retry on --macdesk-relaunch so rapid restarts never race & vanish!)
const isRelaunchArg = process.argv.includes('--macdesk-relaunch');
function acquireSingleInstanceLock() {
  if (app.requestSingleInstanceLock()) return true;
  if (!isRelaunchArg) return false;
  try {
    const waitBuf = new Int32Array(new SharedArrayBuffer(4));
    for (let i = 0; i < 24; i++) {
      Atomics.wait(waitBuf, 0, 0, 100);
      if (app.requestSingleInstanceLock()) return true;
    }
  } catch (e) {}
  return false;
}
if (!acquireSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

app.on('window-all-closed', (e) => e.preventDefault());

const perfGuard = createPerfGuard({
  intervalMs: 2000,
  stallThresholdMs: 650,
  slowPhaseMs: 250,
  resumeGraceMs: 8000,
  modalGraceMs: 900,
  onStall: (info) => {
    logger.throttled('main-loop-stall', 5000, 'warn', 'perf', 'main event loop stalled', info);
  },
  onSlowPhase: (info) => {
    logger.throttled(`slow-phase:${info.phase}`, 5000, 'warn', 'perf', 'slow main phase', info);
  },
  onOsPressure: (info) => {
    logger.throttled('os-page-fault', 15000, 'debug', 'perf', 'os memory-pressure page-in', info);
  },
});

const modalDialog = {
  showMessageBox: (...args) => perfGuard.withModal('dialog', () => dialog.showMessageBox(...args)),
  showOpenDialog: (...args) => perfGuard.withModal('dialog', () => dialog.showOpenDialog(...args)),
  showSaveDialog: (...args) => perfGuard.withModal('dialog', () => dialog.showSaveDialog(...args)),
};

function popupNativeMenu(menu, opts = {}, kind = 'menu') {
  if (!menu) return;
  const tok = perfGuard.beginModal(kind);
  let closed = false;
  const finish = () => {
    if (closed) return;
    closed = true;
    perfGuard.endModal(tok);
  };
  try { menu.once('menu-will-close', finish); } catch (e) {}
  const userCb = typeof opts.callback === 'function' ? opts.callback : null;
  menu.popup({
    ...opts,
    callback: () => {
      finish();
      if (userCb) {
        try { userCb(); } catch (e) {}
      }
    },
  });
}

function attachWindowModalHooks(win) {
  if (!win || win.isDestroyed() || typeof win.hookWindowMessage !== 'function') return;
  const WM_ENTERMENULOOP = 0x0211;
  const WM_EXITMENULOOP = 0x0212;
  const WM_ENTERSIZEMOVE = 0x0231;
  const WM_EXITSIZEMOVE = 0x0232;
  let menuTok = 0;
  let inMoveSize = false;
  try {
    win.hookWindowMessage(WM_ENTERSIZEMOVE, () => {
      inMoveSize = true;
      perfGuard.setMoveSize(true);
    });
    win.hookWindowMessage(WM_EXITSIZEMOVE, () => {
      if (inMoveSize) {
        inMoveSize = false;
        perfGuard.setMoveSize(false);
      }
    });
    win.hookWindowMessage(WM_ENTERMENULOOP, () => {
      if (!menuTok) menuTok = perfGuard.beginModal('win32-menu');
    });
    win.hookWindowMessage(WM_EXITMENULOOP, () => {
      if (menuTok) {
        const t = menuTok;
        menuTok = 0;
        perfGuard.endModal(t);
      }
    });
    win.once('closed', () => {
      if (inMoveSize) {
        inMoveSize = false;
        perfGuard.setMoveSize(false);
      }
      if (menuTok) {
        const t = menuTok;
        menuTok = 0;
        perfGuard.endModal(t);
      }
    });
  } catch (e) {}
}

let cfg = null;
let aiQuota = null;
let updater = null;
let liveWall = null;
const importantDotTracker = islandModel.createImportantDotTracker();
let tray = null;
let dockWin = null;
let menubarWin = null;
let islandWin = null;
let widgetsWin = null;
let osdWin = null;
let osdShowSeq = 0;
let osdIgnoreTimer = null;
let osdTopTimer = null;
let switcherWin = null;
let timerWin = null;
let colorPickerWin = null;
let colorPickerTimer = null;
let controlCenterWin = null;
let soundPopWin = null;
let calendarWin = null;
let downloadsWin = null;
let launchpadWin = null;
let stageWallWin = null;
let stageWallOpen = false;
let stageWallFirstSyncLogged = false;
let lastStageWallToggle = 0;
let registeredStageWallHotkey = '';
const stageSavedPlacements = new Map(); // hwnd -> original pre-Stage desktop placement
let stageDockedHwnds = [];              // real HWNDs currently floating live in front of Stage
let stageDockGen = 0;
const stageActivityTracker = stageModel.createWindowActivityTracker();
const proxyMonitor = createProxyMonitor();
let latestStageDownload = null;
let latestStageDownloadAt = 0;
let powerMenuWin = null;
let settingsWin = null;
let widgetGalleryWin = null;
let trayPopWin = null;
let notifPopWin = null;
let aiQuotaPopWin = null;
let dockPreviewWin = null;
let dockPreviewHovered = false;
let dockPreviewHideTimer = null;
let dockPreviewReqSeq = 0;
let lastDockPreviewUid = '';
let lastDockPreviewSig = '';
const dockLaunchCooldown = new Map();
const pinMatchCache = new WeakMap();
const pinCustomIconCache = new WeakMap();
let lastTrayCount = 0;
let trayMenuState = null; // keeps trayPopWin open behind native right-click context menu!

let lastDockCursorX = -9999;
let lastDockCursorY = -9999;
let prevAudioSnapshot = null;
let hotCornerHold = { id: null, since: 0, fired: false };
let keepAwakeId = null;
let lastTimerToggle = 0;
let lastDynamicPeriod = null;
let lastNightShiftAuto = null;
let systemPaused = false;
const pomo = { mode: 'focus', total: 25 * 60, remaining: 25 * 60, running: false, completed: 0, interval: null };

let lastNonSelfHwnd = 0;
let lastActiveAppName = '访达';
let lastDockPayloadHash = '';
let lastMenuBarHash = '';
let lastIslandHash = '';
let lastWidgetsHash = '';
let islandCfgVersion = 1;
let registeredLaunchpadHotkey = '';
let dockHitRect = null;
let dockMouseInside = false;
let dockInAura = false;
let dockIgnoringMouse = true;
let menubarIgnoringMouse = false;
function setMenuBarPassThrough(ignore) {
  const want = Boolean(ignore);
  if (want === menubarIgnoringMouse) return;
  menubarIgnoringMouse = want;
  if (menubarWin && !menubarWin.isDestroyed()) {
    try { menubarWin.setIgnoreMouseEvents(want); } catch (e) {}
  }
}
let islandHitRect = null;
let islandMouseInside = false;
let islandIgnoringMouse = true;
let islandHoverTimer = null;
let islandAimSince = 0;
let islandAimDelay = 95;
let islandLastOpenSentAt = 0;
let islandSuppressUntil = 0;
let islandLocked = false;
let islandShelf = [];
let targetIslandPhys = null;
let cachedIslandBounds = null;
let cachedDockBounds = null;
let cachedPrimaryDisp = null;
let cachedPrimaryDispAt = 0;
let cachedPrimaryMonInfo = null;
let cachedPrimaryMonInfoAt = 0;
let prevBatSnapshot = null;
let prevNetOnline = null;
let dockAutoShown = true;
let dockDodgedByWindow = false;
let primaryHasMaximized = false;
let dockHideTimer = null;
let dockMenuOpen = false;
let dockMenuOpenAt = 0;
let fullscreenActive = false;
let fullscreenHwnd = 0;
let fullscreenGeneration = 0;
let appBarFullscreenHint = false;
let fullscreenBaselineWorkRect = null;
let fullscreenCheckTrigger = null;
let fullscreenCheckTimer = null;
function scheduleImmediateFullscreenCheck() {
  if (fullscreenCheckTimer || !fullscreenCheckTrigger) return;
  fullscreenCheckTimer = setTimeout(() => {
    fullscreenCheckTimer = null;
    try { if (fullscreenCheckTrigger) fullscreenCheckTrigger(); } catch (e) {}
  }, 20);
}
function attachAppBarCallbackHook(win) {
  if (!win || win.isDestroyed() || typeof win.hookWindowMessage !== 'function') return;
  try {
    win.hookWindowMessage(native.APPBAR_CALLBACK_MSG, (wParamBuf, lParamBuf) => {
      perfGuard.runPhase('appBarMsg', () => {
        try {
          const wParam = wParamBuf.length >= 8 ? Number(wParamBuf.readBigUInt64LE(0)) : wParamBuf.readUInt32LE(0);
          const lParam = lParamBuf.length >= 8 ? Number(lParamBuf.readBigUInt64LE(0)) : lParamBuf.readUInt32LE(0);
          if (wParam === native.ABN_FULLSCREENAPP) {
            // Stage Wall covers the primary monitor; ignore Windows Explorer's shell fullscreen flip while Stage is open!
            if (stageWallOpen) return;
            const nextHint = lParam !== 0;
            if (nextHint !== appBarFullscreenHint) {
              appBarFullscreenHint = nextHint;
              logger.info('fullscreen', 'ABN_FULLSCREENAPP', { open: nextHint });
            }
            scheduleImmediateFullscreenCheck();
          } else if (wParam === native.ABN_POSCHANGED && !fullscreenActive && !stageWallOpen) {
            setTimeout(() => { if (!fullscreenActive) layoutShellWindows(); }, 80);
          }
        } catch (e) {}
      });
    });
  } catch (e) {
    logger.warn('fullscreen', 'hookWindowMessage failed', { message: e && e.message });
  }
}
let taskbarPeeked = false;
let lastCCToggle = 0;
let lastSoundToggle = 0;
let lastCalToggle = 0;
let lastDLToggle = 0;
let lastTrayPopToggle = 0;
let lastNotifToggle = 0;
let lastAiQuotaToggle = 0;
let lastLaunchpadToggle = 0;
let lastPowerMenuToggle = 0;
let launchpadPicking = false;
let lastTrayHwnd = 0;
let lastTopBarKey = '';
let lastBottomBarKey = '';
let targetMenuBarPhys = null;
let targetMenuBarDipY = null;
let targetMenuBarDipH = 28;
let menuBarSnapTimer = null;
let targetDockPhys = null;
let targetDockDipY = null;
let targetDockDipH = 166;
let dockSnapTimer = null;
let dockNudging = false;
let dockSurfaceNudgeTimer = null;
let dockBootTimers = [];
let appBarEchoUntil = 0;
let menubarReady = false;
let dockReady = false;
let bootStageDone = false;
let bootStageTrigger = null;
const bootStartedAt = Date.now();
let lastDockStateServedAt = 0;
let cachedRecycleCount = 0;
let lastRecycleQuery = 0;
let inLayout = false;
let isCleaningUp = false;

// Fully async via persistent sysctrl ThreadPool — eliminates 40-76ms synchronous SHQueryRecycleBinW main-thread freezes!
function getRecycleCount(force = false) {
  const now = Date.now();
  const live = typeof sysctrl.peekRecycle === 'function' ? sysctrl.peekRecycle() : cachedRecycleCount;
  cachedRecycleCount = live;
  if (force || now - lastRecycleQuery > 15000) {
    lastRecycleQuery = now;
    if (typeof sysctrl.queryRecycle === 'function') {
      sysctrl.queryRecycle((n) => {
        cachedRecycleCount = n;
        pushDockUpdate(false);
      });
    }
  }
  return cachedRecycleCount;
}

const PRELOAD = path.join(__dirname, 'preload.js');
const GITHUB_REPO_URL = 'https://github.com/ibi6/macdesk';
const GITHUB_RELEASES_URL = 'https://github.com/ibi6/macdesk/releases/latest';
const GITHUB_ISSUES_URL = 'https://github.com/ibi6/macdesk/issues';
const LEAN_WEB_PREFS = {
  preload: PRELOAD,
  contextIsolation: true,
  nodeIntegration: false,
  spellcheck: false,
  enableWebSQL: false,
  v8CacheOptions: 'code',
  backgroundThrottling: true,
};
const SHELL_WEB_PREFS = {
  ...LEAN_WEB_PREFS,
  backgroundThrottling: false,
};

function reapHiddenPopovers() {
  let reaped = 0;
  const slots = [
    ['controlCenterWin', () => controlCenterWin, () => { controlCenterWin = null; }],
    ['soundPopWin', () => soundPopWin, () => { soundPopWin = null; }],
    ['calendarWin', () => calendarWin, () => { calendarWin = null; }],
    ['downloadsWin', () => downloadsWin, () => { downloadsWin = null; }],
    ['launchpadWin', () => launchpadWin, () => { launchpadWin = null; }],
    ['stageWallWin', () => stageWallWin, () => { stageWallWin = null; }],
    ['powerMenuWin', () => powerMenuWin, () => { powerMenuWin = null; }],
    ['trayPopWin', () => trayPopWin, () => { trayPopWin = null; }],
    ['notifPopWin', () => notifPopWin, () => { notifPopWin = null; }],
    ['aiQuotaPopWin', () => aiQuotaPopWin, () => { aiQuotaPopWin = null; }],
    ['dockPreviewWin', () => dockPreviewWin, () => { dockPreviewWin = null; }],
    ['timerWin', () => timerWin, () => { timerWin = null; }],
    ['switcherWin', () => switcherWin, () => { switcherWin = null; }],
    ['osdWin', () => osdWin, () => { osdWin = null; }],
    ['widgetGalleryWin', () => widgetGalleryWin, () => { widgetGalleryWin = null; }],
  ];
  for (const [, getWin, clearWin] of slots) {
    const w = getWin();
    if (!w) continue;
    if (w.isDestroyed()) { clearWin(); continue; }
    if (!w.isVisible() && !w._pendingShow) {
      if (w._reapTimer) { clearTimeout(w._reapTimer); w._reapTimer = null; }
      try { w.destroy(); } catch (e) {}
      clearWin();
      reaped++;
    }
  }
  return reaped;
}

let memTrimTimer = null;
// Zero-UX-loss memory hygiene:
//   - Active desktop use (deep = false): light JS GC only — NEVER evict Electron working set so Dock/Island stay 0ms instant!
//   - Screen locked / suspended (deep = true): also reap idle hidden popovers, clear cold caches & trim working-set pages while user is away!
function trimAllMemory(deep = false) {
  return perfGuard.runPhase(deep ? 'trimAllMemory.deep' : 'trimAllMemory.light', () => {
    try {
      const hostWin = [menubarWin, dockWin, islandWin, widgetsWin].find((w) => w && !w.isDestroyed());
      if (hostWin) {
        try { hostWin.webContents.send('app:purge-mem'); } catch (e) {}
      }
      // Run stop-the-world V8 GC ONLY on explicit/idle deep trims (never during active popover closes!)
      if (deep && typeof global.gc === 'function') global.gc();
      if (deep) {
        try { reapHiddenPopovers(); } catch (e) {}
        try { lpWallCache = { key: '', dataUrl: '' }; } catch (e) {}
        try { session.defaultSession.clearCache().catch(() => {}); } catch (e) {}
        try { sysctrl.trimMemory(true); } catch (e) {}
        try { winThumbCache.clear(); } catch (e) {}
        try { native.pruneNativeCaches(); } catch (e) {}
        // Only trim renderer/child processes (never K32EmptyWorkingSet on the Browser main process,
        // which evicts hot Electron UI code pages and causes 2,500-5,900 page faults on next popover open!)
        try {
          for (const m of app.getAppMetrics()) {
            if (m && m.pid && m.pid !== process.pid) native.trimProcessMemory(m.pid);
          }
        } catch (e) {}
      }
    } catch (e) {}
  });
}
function scheduleMemoryTrim(delayMs = 600, deep = false) {
  clearTimeout(memTrimTimer);
  memTrimTimer = setTimeout(() => trimAllMemory(Boolean(deep)), delayMs);
}

// ---------- Crash Guard: tell the sysctrl helper what to undo if Electron is killed / crashes ----------
let lastGuardJson = '';
function updateCrashGuard() {
  try {
    if (!cfg || typeof sysctrl.setGuard !== 'function') return;
    const mode = cfg.taskbar && cfg.taskbar.mode;
    const guard = sys.buildCrashGuardPayload({
      mode,
      resetGamma: Boolean((cfg.nightShift && cfg.nightShift.enabled) || native.getSoftBrightness() < 100),
      appbars: typeof native.appBarList === 'function' ? native.appBarList() : [],
      fallbackOrig: cfg.original || null,
    });
    const json = JSON.stringify(guard);
    if (json === lastGuardJson) return;
    lastGuardJson = json;
    sysctrl.setGuard(guard);
  } catch (e) {}
}

async function confirmEmptyTrash() {
  const n = cachedRecycleCount || await native.recycleBinCountAsync();
  if (!n) return false;
  const res = await modalDialog.showMessageBox(settingsWin || undefined, {
    type: 'warning',
    title: '清空废纸篓',
    message: `确定要永久删除废纸篓中的 ${n} 个项目吗？`,
    detail: '此操作无法撤销。',
    buttons: ['清空废纸篓', '取消'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  });
  if (res.response !== 0) return false;
  executeCommand('empty-trash');
  return true;
}

// ---------- Shared renderer crash recovery (all UI windows share ONE renderer process) ----------
let rendererCrashTimes = [];
let rendererRecoverTimer = null;
function recoverFromRendererCrash() {
  rendererRecoverTimer = null;
  if (isCleaningUp) return;
  const now = Date.now();
  rendererCrashTimes = rendererCrashTimes.filter((t) => now - t < 60000);
  if (rendererCrashTimes.length > 3) {
    // Crash loop: give the user their native taskbar back instead of an invisible shell
    try { native.appBarRemoveAll(); } catch (e) {}
    try { native.setTaskbarVisible(true); } catch (e) {}
    for (const w of [dockWin, menubarWin, islandWin, widgetsWin]) {
      if (w && !w.isDestroyed()) { try { w.hide(); } catch (e) {} }
    }
    updateCrashGuard();
    return;
  }
  // Never let a dead Dock swallow clicks with a stale hit-rect
  dockHitRect = null;
  islandHitRect = null;
  dockMouseInside = false;
  islandMouseInside = false;
  if (dockWin && !dockWin.isDestroyed()) { dockIgnoringMouse = true; dockWin.setIgnoreMouseEvents(true); }
  if (islandWin && !islandWin.isDestroyed()) { islandIgnoringMouse = true; islandWin.setIgnoreMouseEvents(true); }
  lastDockPayloadHash = '';
  lastMenuBarHash = '';
  lastIslandHash = '';
  lastWidgetsHash = '';
  const shellWins = new Set([dockWin, menubarWin, islandWin, widgetsWin].filter(Boolean));
  for (const w of BrowserWindow.getAllWindows()) {
    if (w.isDestroyed()) continue;
    let crashed = false;
    try { crashed = w.webContents.isCrashed(); } catch (e) { crashed = true; }
    if (!crashed) continue;
    if (shellWins.has(w)) {
      try {
        w.webContents.reload();
      } catch (e) {
        if (w === dockWin) { try { dockWin.destroy(); } catch (e2) {} dockWin = null; createDock(); }
        else if (w === menubarWin) { try { menubarWin.destroy(); } catch (e2) {} menubarWin = null; createMenuBar(); }
      }
    } else {
      // Popovers / settings: drop them, they are recreated on next open
      try { w.destroy(); } catch (e) {}
    }
  }
  if (!dockWin || dockWin.isDestroyed()) createDock();
  if (!menubarWin || menubarWin.isDestroyed()) createMenuBar();
  setTimeout(() => {
    layoutShellWindows();
    if (dockWin && !dockWin.isDestroyed() && cfg && cfg.dock.enabled && !isDockAutoHidingNow()) {
      dockAutoShown = true;
      try { dockWin.webContents.send('dock:visibility', true); } catch (e) {}
    }
    pushDockUpdate(true);
    pushMenuBarUpdate();
    pushIslandUpdate();
    pushWidgetsUpdate();
    scheduleDockBootCheck();
  }, 1000);
}
app.on('render-process-gone', (_e, _wc, details) => {
  invalidateSelfPids();
  if (isCleaningUp || !details || details.reason === 'clean-exit') return;
  logger.error('renderer', 'render-process-gone', { reason: details.reason, exitCode: details.exitCode });
  console.error('Renderer gone:', details.reason, details.exitCode);
  // One shared-renderer crash fires this once per window: count it as a single crash
  const now = Date.now();
  if (!rendererCrashTimes.length || now - rendererCrashTimes[rendererCrashTimes.length - 1] > 3000) {
    rendererCrashTimes.push(now);
  }
  clearTimeout(rendererRecoverTimer);
  rendererRecoverTimer = setTimeout(recoverFromRendererCrash, 400);
});
app.on('child-process-gone', (_e, details) => {
  if (isCleaningUp || !details || details.reason === 'clean-exit') return;
  logger.warn('process', 'child-process-gone', { type: details.type, reason: details.reason, exitCode: details.exitCode, name: details.name || '' });
});

// Local-only UI: never navigate away or open new windows from renderer content
// Watchdog: Chromium occasionally misses the death of the shared renderer (no render-process-gone),
// leaving a frozen, click-swallowing shell. Ping it; force a crash+reload, then relaunch as last resort.
let rendererMissed = 0;
let rendererPingBusy = false;
function rendererWatchdog() {
  if (systemPaused || isCleaningUp || rendererPingBusy) return;
  if (!perfGuard.canRunWatchdog({ paused: systemPaused, fullscreenActive })) return;
  // Cold-boot grace period so slow disk/AV warm-up never causes a spurious renderer kill
  if (Date.now() - bootStartedAt < 8000) return;
  const candidates = [
    ['dock', dockWin],
    ['menubar', menubarWin],
    ['island', islandWin],
    ['widgets', widgetsWin],
  ];
  const picked = candidates.find(([, x]) => (
    x && !x.isDestroyed() && x.isVisible() && x.webContents && !x.webContents.isLoading() && !x.webContents.isCrashed()
  ));
  if (!picked) return;
  const [targetName, w] = picked;
  rendererPingBusy = true;
  const PING_TIMEOUT_MS = 4200;
  const pingToken = perfGuard.beginWatchdogPing();
  let done = false;
  let pingTimer = null;
  const finish = (ok, fromTimeout = false) => {
    if (done) return;
    done = true;
    clearTimeout(pingTimer);
    rendererPingBusy = false;
    if (ok) {
      rendererMissed = 0;
      // Self-heal missing dockHitRect if Dock is visible and responsive (e.g. after transient reload/display switch)
      if (!fullscreenActive && cfg && cfg.dock && cfg.dock.enabled && !isDockAutoHidingNow()
        && dockReady && dockWin && !dockWin.isDestroyed() && dockWin.isVisible() && !dockHitRect) {
        try { dockWin.webContents.send('dock:visibility', true); } catch (e) {}
        pushDockUpdate(true);
      }
      return;
    }
    if (fromTimeout) {
      const ignoreReason = perfGuard.shouldIgnoreWatchdogTimeout(pingToken, PING_TIMEOUT_MS);
      if (ignoreReason) return;
    }
    if (!w || w.isDestroyed() || !w.isVisible() || fullscreenActive) return;
    rendererMissed++;
    const perfSnap = perfGuard.getSnapshot();
    logger.warn('watchdog', 'renderer watchdog missed ping', {
      missed: rendererMissed,
      target: targetName,
      visible: w.isVisible(),
      loading: Boolean(w.webContents && w.webContents.isLoading()),
      lastIpc: perfSnap.lastIpc || '',
      lastPhase: perfSnap.lastPhase || '',
      lastSlowPhase: perfSnap.lastSlowPhase || '',
      lastSlowMs: perfSnap.lastSlowMs || 0,
      lastCpuMs: perfSnap.lastCpuMs || 0,
      wins: BrowserWindow.getAllWindows().length,
    });
    // On even 1 real renderer-only miss, release click-through immediately so a stalled renderer NEVER freezes desktop clicks!
    try {
      if (dockWin && !dockWin.isDestroyed() && !dockIgnoringMouse) {
        dockIgnoringMouse = true;
        dockWin.setIgnoreMouseEvents(true);
      }
      if (islandWin && !islandWin.isDestroyed() && !islandIgnoringMouse) {
        islandIgnoringMouse = true;
        islandWin.setIgnoreMouseEvents(true);
      }
      setMenuBarPassThrough(false);
    } catch (e) {}
    if (rendererMissed === 3) {
      try { w.webContents.forcefullyCrashRenderer(); } catch (e) {}
      clearTimeout(rendererRecoverTimer);
      rendererRecoverTimer = setTimeout(recoverFromRendererCrash, 1200);
    } else if (rendererMissed >= 5) {
      rendererMissed = 0;
      relaunchCleanly();
    }
  };
  pingTimer = setTimeout(() => finish(false, true), PING_TIMEOUT_MS);
  if (pingTimer.unref) pingTimer.unref();
  w.webContents.executeJavaScript('1', false).then(() => finish(true, false), () => finish(false, false));
}

// Local-only UI: never navigate away or open new windows from renderer content
app.on('web-contents-created', (_e, wc) => {
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('will-navigate', (ev, url) => { if (!/^file:/i.test(url)) ev.preventDefault(); });
  wc.on('console-message', (ev) => {
    try {
      if (!ev || typeof ev !== 'object') return;
      const rawLevel = ev.level;
      const msg = String(ev.message || '').slice(0, 320);
      const lineNo = ev.lineNumber || 0;
      const src = String(ev.sourceId || '');
      const isErr = rawLevel === 'error' || rawLevel === 3;
      const isWarn = rawLevel === 'warning' || rawLevel === 2;
      if (!isErr && !isWarn) return;
      const base = src ? path.basename(src.replace(/^file:\/+/i, '')) : 'renderer';
      logger.throttled(
        `rend:${base}:${lineNo}:${msg.slice(0, 48)}`,
        5000,
        isErr ? 'error' : 'warn',
        `ui:${base}`,
        msg,
        lineNo ? { line: lineNo } : undefined
      );
    } catch (e) {}
  });
});
function capturePageSafe(wc, rect, timeoutMs = 450) {
  if (!wc || wc.isDestroyed()) return Promise.resolve(null);
  return new Promise((resolve) => {
    let settled = false;
    const t = setTimeout(() => {
      if (!settled) { settled = true; resolve(null); }
    }, timeoutMs);
    if (t.unref) t.unref();
    Promise.resolve(wc.capturePage(rect)).then((img) => {
      if (!settled) { settled = true; clearTimeout(t); resolve(img); }
    }).catch(() => {
      if (!settled) { settled = true; clearTimeout(t); resolve(null); }
    });
  });
}

// Bounded rate-limited window snap helper: prevents move/resize <-> SetWindowPos feedback storms on fractional DPI!
function createBoundedSnapper(fn, delayMs = 110) {
  let timer = null;
  let winStart = 0;
  let count = 0;
  let cooldownUntil = 0;
  return () => {
    const now = Date.now();
    if (timer || now < cooldownUntil) return;
    if (!winStart || now - winStart > 2000) {
      winStart = now;
      count = 0;
    }
    if (count >= 5) {
      cooldownUntil = now + 2500;
      count = 0;
      return;
    }
    timer = setTimeout(() => {
      timer = null;
      count++;
      try { fn(); } catch (e) {}
    }, delayMs);
  };
}

function showLayeredWindowCleanly(win, level, kind = '') {
  if (!win || win.isDestroyed()) return false;
  if (fullscreenActive && (win === dockWin || win === menubarWin || win === islandWin)) return false;
  if (stageWallOpen && (win === dockWin || win === menubarWin || win === islandWin)) return false;
  try { win.setContentProtection(false); } catch (e) {}
  const wasVisible = win.isVisible();
  if (!wasVisible) {
    if (kind === 'dock' && dockIgnoringMouse) {
      dockIgnoringMouse = false;
      try { win.setIgnoreMouseEvents(false); } catch (e) {}
    } else if (kind === 'island' && islandIgnoringMouse) {
      islandIgnoringMouse = false;
      try { win.setIgnoreMouseEvents(false); } catch (e) {}
    }
    try { win.showInactive(); } catch (e) {}
    try { win.webContents.invalidate(); } catch (e) {}
    if (kind === 'dock') {
      setTimeout(() => {
        if (dockWin && !dockWin.isDestroyed() && !dockMouseInside && !dockIgnoringMouse) {
          dockIgnoringMouse = true;
          try { dockWin.setIgnoreMouseEvents(true); } catch (e) {}
        }
      }, 56);
    } else if (kind === 'island') {
      setTimeout(() => {
        if (islandWin && !islandWin.isDestroyed() && !islandMouseInside && !islandIgnoringMouse) {
          islandIgnoringMouse = true;
          try { islandWin.setIgnoreMouseEvents(true); } catch (e) {}
        }
      }, 56);
    }
  }
  if (level) {
    try { win.setAlwaysOnTop(true, level); } catch (e) {}
  }
  native.keepOnTop(native.hwndOf(win));
  return !wasVisible;
}

function bindTransparentAlpha(win) {
  if (!win || win.isDestroyed()) return win;
  const apply = () => {
    if (!win || win.isDestroyed()) return;
    try {
      // Workaround for Electron/Chromium --process-per-site where secondary transparent windows
      // sharing a renderer process lose SK_ColorTRANSPARENT until backgroundColor is toggled.
      win.setBackgroundColor('#01000000');
      win.setBackgroundColor('#00000000');
    } catch (e) {}
  };
  // Lightweight single-pass self-heal (runs at most once per page load; never stalls every show!)
  let verifyTimer = null;
  let alphaVerified = false;
  const scheduleVerify = () => {
    if (alphaVerified) return;
    if (verifyTimer) clearTimeout(verifyTimer);
    verifyTimer = setTimeout(async () => {
      verifyTimer = null;
      if (!win || win.isDestroyed() || !win.isVisible()) return;
      alphaVerified = true;
      try {
        const img = await capturePageSafe(win.webContents, { x: 0, y: 0, width: 1, height: 1 }, 450);
        const px = img ? img.toBitmap() : null;
        if (px && px.length && px[3] > 40) {
          apply();
          win.webContents.invalidate();
        }
      } catch (e) {}
    }, 520);
  };
  win.webContents.on('did-finish-load', () => { alphaVerified = false; apply(); if (!win.isDestroyed() && win.isVisible()) scheduleVerify(); });
  win.once('ready-to-show', apply);
  win.on('show', () => { apply(); if (!alphaVerified) scheduleVerify(); });
  win.on('closed', () => { if (verifyTimer) { clearTimeout(verifyTimer); verifyTimer = null; } });
  return win;
}
const UI_ROUTES = {
  'menubar.html': 'shell/menubar.html',
  'dock.html': 'shell/dock.html',
  'island.html': 'shell/island.html',
  'widgets.html': 'shell/widgets.html',
  'control-center.html': 'popovers/control-center.html',
  'sound.html': 'popovers/sound.html',
  'notifications.html': 'popovers/notifications.html',
  'ai-quota-pop.html': 'popovers/ai-quota-pop.html',
  'calendar.html': 'popovers/calendar.html',
  'timer.html': 'popovers/timer.html',
  'traypop.html': 'popovers/traypop.html',
  'downloads.html': 'popovers/downloads.html',
  'dock-preview.html': 'popovers/dock-preview.html',
  'power-menu.html': 'popovers/power-menu.html',
  'launchpad.html': 'overlays/launchpad.html',
  'stage-wall.html': 'overlays/stage-wall.html',
  'switcher.html': 'overlays/switcher.html',
  'colorpicker.html': 'overlays/colorpicker.html',
  'osd.html': 'overlays/osd.html',
  'widget-gallery.html': 'overlays/widget-gallery.html',
  'settings.html': 'settings/settings.html',
};
const UI = (name) => path.join(__dirname, '..', 'ui', UI_ROUTES[name] || name);

// Built-in exe alias matching so UWP / stub launchers (calc, wt, ms-settings) never duplicate in Dock
const BUILTIN_MATCH_EXES = {
  'calc.exe': ['calc.exe', 'calculator.exe', 'calculatorapp.exe'],
  'wt.exe': ['wt.exe', 'windowsterminal.exe', 'powershell.exe', 'pwsh.exe'],
  'powershell.exe': ['powershell.exe', 'pwsh.exe', 'windowsterminal.exe', 'wt.exe'],
  'ms-settings:': ['systemsettings.exe'],
};

let cachedSelfPids = new Set([process.pid]);
let knownExtraSelfPids = new Set();
let cachedSelfPidsAt = 0;
function invalidateSelfPids() { cachedSelfPidsAt = 0; }
function selfPids() {
  const now = Date.now();
  // Pure in-process Browser + Renderer PID lookup (zero synchronous Chromium app.getAppMetrics() cross-process IPC!).
  // Extra utility/GPU PIDs are opportunistically merged by the 5-minute maintLoop health snapshot.
  if (cachedSelfPidsAt && now - cachedSelfPidsAt < 60000) return cachedSelfPids;
  const s = new Set([process.pid, ...knownExtraSelfPids]);
  try {
    for (const w of BrowserWindow.getAllWindows()) {
      if (w && !w.isDestroyed() && w.webContents && typeof w.webContents.getOSProcessId === 'function') {
        const p = w.webContents.getOSProcessId();
        if (p > 0) s.add(p);
      }
    }
  } catch (e) {}
  cachedSelfPids = s;
  cachedSelfPidsAt = now;
  return s;
}
app.on('browser-window-created', (_e, win) => {
  invalidateSelfPids();
  attachWindowModalHooks(win);
});
app.on('child-process-gone', invalidateSelfPids);

function effectiveAudioState(raw) {
  const s = raw || sysctrl.peek() || { volume: 50, muted: false, brightness: -1, briMode: 'none', rxBps: 0, txBps: 0 };
  if (typeof s.brightness === 'number' && s.brightness >= 0 && s.briMode !== 'none') return s;
  return { ...s, brightness: native.getSoftBrightness(), briMode: 'gamma' };
}

function isDark() {
  if (!cfg) return nativeTheme.shouldUseDarkColors;
  if (cfg.theme === 'dark') return true;
  if (cfg.theme === 'light') return false;
  return nativeTheme.shouldUseDarkColors;
}

function broadcast(channel, payload) {
  if (channel === 'theme:update') {
    const bg = payload ? '#1c1c1e' : '#f5f5f7';
    if (settingsWin && !settingsWin.isDestroyed()) { try { settingsWin.setBackgroundColor(bg); } catch (e) {} }
    if (widgetGalleryWin && !widgetGalleryWin.isDestroyed()) { try { widgetGalleryWin.setBackgroundColor(bg); } catch (e) {} }
  }
  for (const w of [dockWin, menubarWin, islandWin, widgetsWin, osdWin, switcherWin, timerWin, controlCenterWin, soundPopWin, calendarWin, downloadsWin, launchpadWin, stageWallWin, powerMenuWin, settingsWin, widgetGalleryWin, trayPopWin, notifPopWin, aiQuotaPopWin, dockPreviewWin]) {
    if (w && !w.isDestroyed()) {
      try { w.webContents.send(channel, payload); } catch (e) {}
    }
  }
}

function friendlyAppName(exePath, title, cls) {
  if (cls === 'Progman' || cls === 'WorkerW') return '访达';
  if (!exePath) return title ? title.slice(0, 22) : '访达';
  const base = path.basename(exePath, path.extname(exePath)).toLowerCase();
  const map = {
    explorer: '访达',
    msedge: 'Microsoft Edge',
    chrome: 'Google Chrome',
    firefox: 'Firefox',
    code: 'Visual Studio Code',
    windowsterminal: '终端',
    wt: '终端',
    powershell: 'PowerShell',
    pwsh: 'PowerShell',
    cmd: '命令提示符',
    notepad: '记事本',
    'notepad++': 'Notepad++',
    wechat: '微信',
    weixin: '微信',
    qq: 'QQ',
    dingtalk: '钉钉',
    feishu: '飞书',
    lark: '飞书',
    calc: '计算器',
    calculator: '计算器',
    calculatorapp: '计算器',
    mspaint: '画图',
    taskmgr: '任务管理器',
    systemsettings: '系统设置',
  };
  if (map[base]) return map[base];
  const cached = icons.peek(exePath);
  if (cached && cached.name) return cached.name.slice(0, 24);
  return path.basename(exePath, path.extname(exePath));
}

function createTrayIcon() {
  const pngPath = path.join(__dirname, '..', 'assets', 'macdesk.png');
  try {
    if (fs.existsSync(pngPath)) {
      const img = nativeImage.createFromBuffer(fs.readFileSync(pngPath));
      if (!img.isEmpty()) return img;
    }
  } catch (e) {}
  const sz = 32;
  const buf = Buffer.alloc(sz * sz * 4);
  for (let y = 0; y < sz; y++) {
    for (let x = 0; x < sz; x++) {
      const idx = (y * sz + x) * 4;
      const nx = (x - 15.5) / 14;
      const ny = (y - 15.5) / 14;
      const d = Math.pow(Math.abs(nx), 3.6) + Math.pow(Math.abs(ny), 3.6);
      if (d <= 1.0) {
        buf[idx] = 250; buf[idx + 1] = 140; buf[idx + 2] = 20; buf[idx + 3] = 255;
      }
    }
  }
  return nativeImage.createFromBitmap(buf, { width: sz, height: sz });
}

function invalidateDisplayCache() {
  cachedPrimaryDisp = null;
  cachedPrimaryDispAt = 0;
  cachedPrimaryMonInfo = null;
  cachedPrimaryMonInfoAt = 0;
}

function primaryDisplay() {
  const now = Date.now();
  if (cachedPrimaryDisp && now - cachedPrimaryDispAt < 15000) return cachedPrimaryDisp;
  cachedPrimaryDisp = screen.getPrimaryDisplay();
  cachedPrimaryDispAt = now;
  return cachedPrimaryDisp;
}

function getCursorDip(dispObj) {
  const b = dispObj && dispObj.bounds;
  const sf = (dispObj && dispObj.scaleFactor) || 1;
  if (b && b.x === 0 && b.y === 0 && typeof native.getCursorPos === 'function') {
    const raw = native.getCursorPos();
    if (raw) {
      return { x: Math.round(raw.x / sf), y: Math.round(raw.y / sf) };
    }
  }
  return screen.getCursorScreenPoint();
}

function getIslandConfig() {
  return islandModel.normalizeIslandConfig(cfg && cfg.island);
}

function isIslandEffectivelyEnabled() {
  return islandModel.isIslandVisibleByConfig(cfg && cfg.island);
}

function syncAiQuotaTracker() {
  if (!aiQuota) return;
  const aq = (cfg && cfg.aiQuota) || {};
  const aiOn = Boolean(aq.enabled !== false);
  aiQuota.configure(aiOn, aq);
}

function buildMenuBarStageWall() {
  const sw = (cfg && cfg.stageWall) || {};
  return {
    enabled: sw.enabled !== false,
    showInMenuBar: sw.showInMenuBar !== false,
    showProxyInMenuBar: sw.showProxyInMenuBar !== false,
    hotkey: sw.hotkey || 'Alt+Space',
  };
}

function syncProxyMonitorConfig() {
  const sw = (cfg && cfg.stageWall) || {};
  proxyMonitor.configure({
    controllerUrl: sw.proxyControllerUrl || '',
    secret: sw.proxySecret || '',
  });
}

function buildMenuBarAiQuota() {
  const aq = (cfg && cfg.aiQuota) || {};
  const enabled = Boolean(aq.enabled !== false);
  const showInMenuBar = enabled && aq.showInMenuBar !== false;
  if (!showInMenuBar) {
    return { enabled, showInMenuBar: false, showUsedPct: aq.showUsedPct !== false, menuBarItems: [], hasData: false, isLow: false };
  }
  const snap = aiQuota ? aiQuota.getSnapshot() : null;
  return {
    enabled,
    showInMenuBar: true,
    showUsedPct: aq.showUsedPct !== false,
    menuBarItems: (snap && Array.isArray(snap.menuBarItems)) ? snap.menuBarItems : [],
    hasData: Boolean(snap && snap.hasData),
    isLow: Boolean(snap && snap.isLow),
    sourceLabel: (snap && snap.sourceLabel) || '',
  };
}

function buildAiQuotaPopPayload() {
  return {
    themeDark: isDark(),
    cfg: (cfg && cfg.aiQuota) || {},
    snapshot: aiQuota ? aiQuota.getSnapshot() : null,
  };
}

function pushAiQuotaPopUpdate() {
  if (!aiQuotaPopWin || aiQuotaPopWin.isDestroyed() || !aiQuotaPopWin.isVisible()) return;
  try { aiQuotaPopWin.webContents.send('aiQuota:update', buildAiQuotaPopPayload()); } catch (e) {}
}

function islandPlacement() {
  const pl = cfg && cfg.island && (cfg.island.placement || (cfg.island.style === 'pill' ? 'split' : 'split'));
  return (pl === 'below' || pl === 'notch' || pl === 'split') ? pl : 'split';
}

function isSplitMenuBar() {
  return Boolean(cfg && cfg.menubar && cfg.menubar.enabled && isIslandEffectivelyEnabled() && islandPlacement() === 'split');
}

function applyMenuBarBlur() {
  if (!menubarWin || menubarWin.isDestroyed()) return;
  const hwnd = native.hwndOf(menubarWin);
  // In Split-Wing mode, keep center transparent gap 100% crystal-clear (disable rectangular window DWM blur!)
  const useBlur = Boolean(cfg.menubar.blur) && !isSplitMenuBar();
  native.setBlur(hwnd, useBlur ? 3 : 0, 0);
}

function effectiveTaskbarVisible() {
  return taskbarPeeked || cfg.taskbar.mode === 'normal';
}

function effectiveDockHideMode() {
  return dockMetrics.effectiveDockHideMode(cfg && cfg.dock);
}

function isDockAutoHidingNow() {
  const mode = effectiveDockHideMode();
  if (mode === 'always') return true;
  if (mode === 'dodge') return Boolean(dockDodgedByWindow);
  return false;
}

function isDockVisuallyShownNow() {
  if (!cfg || !cfg.dock || !cfg.dock.enabled || fullscreenActive || stageWallOpen) return false;
  return !isDockAutoHidingNow() || dockAutoShown;
}

let lastDockBackdropSent = null;
function isAdaptiveMaximizedTopBar() {
  return Boolean(primaryHasMaximized && isSplitMenuBar() && (!cfg || !cfg.menubar || cfg.menubar.adaptiveBackdrop !== false));
}

function isAdaptiveMaximizedDock() {
  return Boolean(
    primaryHasMaximized
    && cfg && cfg.dock && cfg.dock.enabled
    && effectiveDockHideMode() === 'never'
    && cfg.dock.reserve
    && cfg.dock.adaptiveBackdrop !== false
    && !effectiveTaskbarVisible()
    && cfg.taskbar && cfg.taskbar.mode === 'hidden'
  );
}

function pushDockBackdropState(force = false) {
  if (!dockWin || dockWin.isDestroyed()) return;
  const next = isAdaptiveMaximizedDock();
  if (!force && next === lastDockBackdropSent) return;
  lastDockBackdropSent = next;
  try { dockWin.webContents.send('dock:maximized', next); } catch (e) {}
}

function applyPrimaryWindowCoverage(nextMax, nextOverlapsDock) {
  const wantMax = Boolean(nextMax);
  const wantOverlap = Boolean(nextOverlapsDock);
  const maxChanged = wantMax !== primaryHasMaximized;
  const overlapChanged = wantOverlap !== dockDodgedByWindow;
  primaryHasMaximized = wantMax;
  dockDodgedByWindow = wantOverlap;

  if (maxChanged && !fullscreenActive && !stageWallOpen) {
    if (isSplitMenuBar()) {
      pushMenuBarUpdate(false);
      pushIslandUpdate(false);
    }
    pushDockBackdropState(false);
  }

  if (overlapChanged && cfg && cfg.dock && cfg.dock.enabled && effectiveDockHideMode() === 'dodge'
    && !fullscreenActive && !stageWallOpen && dockWin && !dockWin.isDestroyed()) {
    if (wantOverlap) {
      const dlOpen = downloadsWin && !downloadsWin.isDestroyed() && downloadsWin.isVisible();
      const pvOpen = dockPreviewWin && !dockPreviewWin.isDestroyed() && dockPreviewWin.isVisible();
      if (!dockMouseInside && !dockMenuOpen && !dockPreviewHovered && !dlOpen && !pvOpen) {
        clearTimeout(dockHideTimer);
        dockHideTimer = null;
        dockAutoShown = false;
        dockInAura = false;
        if (!dockIgnoringMouse) {
          dockIgnoringMouse = true;
          try { dockWin.setIgnoreMouseEvents(true); } catch (e) {}
        }
        try {
          dockWin.webContents.send('dock:cursor', { inside: false, aura: false, prox: 0 });
          dockWin.webContents.send('dock:visibility', false);
        } catch (e) {}
      }
    } else {
      clearTimeout(dockHideTimer);
      dockHideTimer = null;
      if (!dockAutoShown) {
        dockAutoShown = true;
        try { dockWin.webContents.send('dock:visibility', true); } catch (e) {}
        pushDockUpdate(true);
      }
    }
  }
}

function syncForegroundMaximizedState(hwnd, cls, monInfo) {
  if (!cfg || fullscreenActive || stageWallOpen) return;
  const needTopMax = isSplitMenuBar() && (!cfg.menubar || cfg.menubar.adaptiveBackdrop !== false);
  const needDockBackdrop = Boolean(
    cfg.dock && cfg.dock.enabled
    && effectiveDockHideMode() === 'never'
    && cfg.dock.reserve
    && cfg.dock.adaptiveBackdrop !== false
    && !effectiveTaskbarVisible()
    && cfg.taskbar && cfg.taskbar.mode === 'hidden'
  );
  const needMax = needTopMax || needDockBackdrop;
  const needDodge = Boolean(cfg.dock && cfg.dock.enabled && effectiveDockHideMode() === 'dodge');
  if (!needMax && !needDodge) {
    if (primaryHasMaximized || dockDodgedByWindow) applyPrimaryWindowCoverage(false, false);
    else pushDockBackdropState(false);
    return;
  }
  if (!hwnd || !native.fn.IsWindow(hwnd) || !native.fn.IsWindowVisible(hwnd) || native.fn.IsIconic(hwnd)
    || cls === 'WorkerW' || cls === 'Progman' || cls === 'Shell_TrayWnd' || cls === 'Shell_SecondaryTrayWnd') {
    applyPrimaryWindowCoverage(false, false);
    return;
  }
  const mi = monInfo || native.getPrimaryMonitorInfo();
  if (!mi || !mi.monitor || !native.isWindowOnPrimaryMonitor(hwnd, mi)) {
    applyPrimaryWindowCoverage(false, false);
    return;
  }
  // Pure 1-syscall in-kernel check on the active foreground window ONLY (0 EnumWindows, 0 DWM ALPC, 0 background/cloaked false triggers!)
  let isZoomed = false;
  try { isZoomed = Boolean(native.fn.IsZoomed(hwnd)); } catch (e) {}
  if (isZoomed) {
    applyPrimaryWindowCoverage(needMax, needDodge);
    return;
  }
  if (!needDodge) {
    applyPrimaryWindowCoverage(false, false);
    return;
  }
  const rc = native.windowRect(hwnd);
  if (!rc) {
    applyPrimaryWindowCoverage(false, false);
    return;
  }
  const disp = primaryDisplay();
  const sf = disp.scaleFactor || 1;
  const topBarPhysH = Math.round((isSplitMenuBar() ? 36 : 28) * sf);
  const bottomOff = Math.max(0, Math.min(20, Number((cfg.dock && cfg.dock.bottomOffset) ?? 6)));
  const dockShelfPhysH = Math.round(((cfg.dock && cfg.dock.iconSize ? cfg.dock.iconSize : 50) + 24 + bottomOff) * sf);
  const wb = cachedDockBounds;
  const dockSpan = (dockHitRect && wb)
    ? { left: Math.round((wb.x + dockHitRect.left) * sf), right: Math.round((wb.x + dockHitRect.right) * sf) }
    : null;
  const cov = dockMetrics.evaluateWindowCoverage({
    rect: rc,
    isZoomed: false,
    monRect: mi.monitor,
    topBarH: topBarPhysH,
    dockShelfZoneH: dockShelfPhysH,
    dockSpan,
  });
  applyPrimaryWindowCoverage(needMax ? cov.touchesTopMaximized : false, cov.overlapsDock);
}

function refreshPrimaryWindowCoverage(monInfo) {
  const targetHwnd = lastNonSelfHwnd || 0;
  const targetCls = targetHwnd ? native.getClass(targetHwnd) : '';
  syncForegroundMaximizedState(targetHwnd, targetCls, monInfo);
}

function currentDockWinHeight() {
  return dockMetrics.computeDockWinHeight(cfg && cfg.dock);
}

function nudgeDockSurface() {
  if (!dockWin || dockWin.isDestroyed() || !targetDockPhys || targetDockDipY === null || !cfg || !cfg.dock.enabled || fullscreenActive) return;
  const fsGen = fullscreenGeneration;
  const disp = primaryDisplay();
  const b = disp.bounds;
  const dockWinH = targetDockDipH || currentDockWinHeight();
  const dockY = targetDockDipY;
  const hwnd = native.hwndOf(dockWin);
  clearTimeout(dockSurfaceNudgeTimer);
  dockNudging = true;
  try {
    if (!dockWin.isVisible()) dockWin.showInactive();
    // 1px transparent top-headroom nudge keeps the bottom edge pixel-locked (dockY+1 + dockWinH-1 === dockY + dockWinH)
    // while forcing a real Win32 WM_SIZE + Chromium software UpdateLayeredWindow surface commit on DWM!
    dockWin.setBounds({ x: b.x, y: dockY + 1, width: b.width, height: dockWinH - 1 });
  } catch (e) {}
  dockSurfaceNudgeTimer = setTimeout(() => {
    dockSurfaceNudgeTimer = null;
    try {
      if (fsGen === fullscreenGeneration && dockWin && !dockWin.isDestroyed() && targetDockPhys && cfg && cfg.dock.enabled && !fullscreenActive) {
        dockWin.setBounds({ x: b.x, y: dockY, width: b.width, height: dockWinH });
        dockWin.setAlwaysOnTop(true, 'pop-up-menu');
        native.keepOnTop(hwnd);
        native.setExactBounds(hwnd, targetDockPhys.x, targetDockPhys.y, targetDockPhys.w, targetDockPhys.h);
        try { dockWin.webContents.invalidate(); } catch (e) {}
      }
    } catch (e) {}
    dockNudging = false;
  }, 36);
}

async function verifyDockVisible(forceNudge = false) {
  if (systemPaused || fullscreenActive || !cfg || !cfg.dock.enabled || !dockReady) return;
  if (!dockWin || dockWin.isDestroyed() || !targetDockPhys) return;
  const fsGen = fullscreenGeneration;
  const hwnd = native.hwndOf(dockWin);
  if (cfg.taskbar && cfg.taskbar.mode === 'hidden' && !taskbarPeeked && native.isTaskbarVisible()) {
    native.setTaskbarVisible(false);
  }
  const needsHeal = !dockWin.isVisible() || native.isIconic(hwnd) || await native.isWindowBuriedAsync(hwnd);
  if (fullscreenActive || fsGen !== fullscreenGeneration || !dockWin || dockWin.isDestroyed()) return;
  if (needsHeal) {
    if (fullscreenActive || fsGen !== fullscreenGeneration) return;
    showLayeredWindowCleanly(dockWin, 'pop-up-menu', 'dock');
    native.setExactBounds(hwnd, targetDockPhys.x, targetDockPhys.y, targetDockPhys.w, targetDockPhys.h);
    if (!isDockAutoHidingNow()) {
      dockAutoShown = true;
      try { dockWin.webContents.send('dock:visibility', true); } catch (e) {}
    }
    pushDockUpdate(true);
    nudgeDockSurface();
    return;
  }
  if (!isDockAutoHidingNow()) {
    let blankSurface = false;
    try {
      const wb = dockWin.getBounds();
      const cw = Math.min(260, Math.max(40, wb.width));
      const ch = Math.min(76, Math.max(24, wb.height));
      const cx = Math.max(0, Math.round((wb.width - cw) / 2));
      const cy = Math.max(0, wb.height - ch - 2);
      const img = await capturePageSafe(dockWin.webContents, { x: cx, y: cy, width: cw, height: ch }, 450);
      if (fullscreenActive || fsGen !== fullscreenGeneration || !dockWin || dockWin.isDestroyed()) return;
      if (img) {
        const bmp = img.toBitmap();
        let lit = 0;
        for (let i = 3; i < bmp.length; i += 4) {
          if (bmp[i] > 18) { lit++; if (lit >= 60) break; }
        }
        blankSurface = lit < 60;
      }
    } catch (e) {}
    if (fullscreenActive || fsGen !== fullscreenGeneration || !dockWin || dockWin.isDestroyed()) return;
    if (blankSurface) {
      dockAutoShown = true;
      try {
        dockWin.setBackgroundColor('#01000000');
        dockWin.setBackgroundColor('#00000000');
        dockWin.webContents.send('dock:visibility', true);
      } catch (e) {}
      pushDockUpdate(true);
      nudgeDockSurface();
      return;
    }
  }
  if (forceNudge && !fullscreenActive && fsGen === fullscreenGeneration) {
    nudgeDockSurface();
  }
}

function scheduleDockBootCheck() {
  for (const t of dockBootTimers) clearTimeout(t);
  dockBootTimers = [
    setTimeout(() => { verifyDockVisible(true).catch(() => {}); }, 420),
    setTimeout(() => { verifyDockVisible(false).catch(() => {}); }, 1500),
  ];
}

let layoutPending = false;
function layoutShellWindows() {
  // Synchronous re-entrancy guard only — never starve markDockReady() for 120ms behind menubar!
  if (inLayout) { layoutPending = true; return; }
  inLayout = true;
  try {
    perfGuard.runPhase('layoutShellWindows', () => {
    const disp = primaryDisplay();
    const b = disp.bounds;
    const wa = disp.workArea;
    const sf = disp.scaleFactor || 1;

    // 1. Top Menu Bar (28px classic bar, or 36px Split-Wing floating capsules zero-conflict with Dynamic Island!)
    const shellHidden = Boolean(fullscreenActive || stageWallOpen);
    if (menubarWin && !menubarWin.isDestroyed()) {
      const hwnd = native.hwndOf(menubarWin);
      if (cfg.menubar.enabled && !shellHidden) {
        const mbH = isSplitMenuBar() ? 36 : 28;
        targetMenuBarDipY = b.y;
        targetMenuBarDipH = mbH;
        targetMenuBarPhys = {
          x: Math.round(b.x * sf),
          y: Math.round(b.y * sf),
          w: Math.round(b.width * sf),
          h: Math.round(mbH * sf),
        };

        if (menubarReady) {
          if (!menubarWin.isVisible()) menubarWin.showInactive();
          if (cfg.menubar.reserve) {
            const rect = {
              left: targetMenuBarPhys.x,
              top: targetMenuBarPhys.y,
              right: targetMenuBarPhys.x + targetMenuBarPhys.w,
              bottom: targetMenuBarPhys.y + targetMenuBarPhys.h,
            };
            const key = `${hwnd}:${rect.left},${rect.top},${rect.right},${rect.bottom}`;
            if (key !== lastTopBarKey) {
              lastTopBarKey = key;
              appBarEchoUntil = Date.now() + 900;
              cachedPrimaryMonInfo = null;
              const abGen = fullscreenGeneration;
              native.appBarSet(hwnd, 1, rect, () => {
                if (abGen === fullscreenGeneration && menubarWin && !menubarWin.isDestroyed() && targetMenuBarPhys && cfg.menubar.enabled && !fullscreenActive && !stageWallOpen) {
                  const mh = native.hwndOf(menubarWin);
                  native.keepOnTop(mh);
                  native.setExactBounds(mh, targetMenuBarPhys.x, targetMenuBarPhys.y, targetMenuBarPhys.w, targetMenuBarPhys.h);
                }
              });
            }
          } else if (lastTopBarKey) {
            lastTopBarKey = '';
            appBarEchoUntil = Date.now() + 900;
            cachedPrimaryMonInfo = null;
            fullscreenBaselineWorkRect = null;
            native.appBarRemove(hwnd);
          }

          // Skip Electron setBounds when mbH < 40 (Windows SM_CYMINTRACK clamps it to 39px & triggers resize bounce);
          // native.setExactBounds runs off-thread via SWP_NOSENDCHANGING | SWP_ASYNCWINDOWPOS to pin exact 28px/36px cleanly!
          menubarWin.setAlwaysOnTop(true, 'pop-up-menu');
          native.keepOnTop(hwnd);
          native.setExactBounds(hwnd, targetMenuBarPhys.x, targetMenuBarPhys.y, targetMenuBarPhys.w, targetMenuBarPhys.h);
          applyMenuBarBlur();

          // Re-enforce after debounced AppBar & Windows SPI_SETWORKAREA settle so Chromium never shoves MenuBar down to y=28
          clearTimeout(menuBarSnapTimer);
          const mbSnapGen = fullscreenGeneration;
          menuBarSnapTimer = setTimeout(() => {
            if (mbSnapGen === fullscreenGeneration && menubarWin && !menubarWin.isDestroyed() && targetMenuBarPhys && cfg.menubar.enabled && !fullscreenActive && !stageWallOpen) {
              const mh = native.hwndOf(menubarWin);
              native.keepOnTop(mh);
              native.setExactBounds(mh, targetMenuBarPhys.x, targetMenuBarPhys.y, targetMenuBarPhys.w, targetMenuBarPhys.h);
            }
          }, 420);
        }
      } else {
        targetMenuBarPhys = null;
        clearTimeout(menuBarSnapTimer);
        menuBarSnapTimer = null;
        // Keep AppBar registered during fullscreen or Stage Wall (prevents workArea jump/reflow
        // AND keeps receiving ABN_FULLSCREENAPP exit notifications!). Only unregister when disabled/reserve turned off.
        if (!stageWallOpen) {
          if (!fullscreenActive && lastTopBarKey) {
            lastTopBarKey = '';
            appBarEchoUntil = Date.now() + 900;
            cachedPrimaryMonInfo = null;
            fullscreenBaselineWorkRect = null;
            native.appBarRemove(hwnd);
          }
        }
        if (menubarWin.isVisible()) menubarWin.hide();
      }
    }

    // 2. Bottom Dock (dynamic headroom sized to actual iconSize/magnifySize/bottomOffset to trim software framebuffer RAM!)
    if (dockWin && !dockWin.isDestroyed()) {
      const hwnd = native.hwndOf(dockWin);
      const dockWinH = currentDockWinHeight();
      if (cfg.dock.enabled && !shellHidden) {
        const tbVisible = effectiveTaskbarVisible();
        const bottomY = tbVisible ? Math.min(b.y + b.height, wa.y + wa.height) : (b.y + b.height);
        const dockY = Math.max(b.y, Math.min(b.y + b.height - dockWinH, bottomY - dockWinH));
        targetDockDipY = dockY;
        targetDockDipH = dockWinH;
        targetDockPhys = {
          x: Math.round(b.x * sf),
          y: Math.round(dockY * sf),
          w: Math.round(b.width * sf),
          h: Math.round(dockWinH * sf),
        };

        // Never register AppBar or pin bounds on a still-hidden Dock HWND; show FIRST once dockReady!
        if (dockReady) {
          const shownNow = showLayeredWindowCleanly(dockWin, 'pop-up-menu', 'dock');

          const shouldReserve = dockMetrics.shouldReserveDockWorkArea({
            dockCfg: cfg.dock,
            taskbarVisible: tbVisible,
            taskbarMode: cfg.taskbar.mode,
          });
          if (shouldReserve) {
            const bottomOff = Math.max(0, Math.min(20, Number(cfg.dock.bottomOffset ?? 6)));
            const reserveH = Math.round(((cfg.dock.iconSize || 50) + 21 + bottomOff) * sf);
            const rect = {
              left: Math.round(b.x * sf),
              top: Math.round((b.y + b.height) * sf) - reserveH,
              right: Math.round((b.x + b.width) * sf),
              bottom: Math.round((b.y + b.height) * sf),
            };
            const key = `${hwnd}:${rect.left},${rect.top},${rect.right},${rect.bottom}`;
            if (key !== lastBottomBarKey) {
              lastBottomBarKey = key;
              appBarEchoUntil = Date.now() + 900;
              cachedPrimaryMonInfo = null;
              const abDockGen = fullscreenGeneration;
              native.appBarSet(hwnd, 3, rect, () => {
                if (abDockGen === fullscreenGeneration && dockWin && !dockWin.isDestroyed() && targetDockPhys && cfg.dock.enabled && !fullscreenActive && !stageWallOpen && !dockNudging) {
                  const dh = native.hwndOf(dockWin);
                  showLayeredWindowCleanly(dockWin, 'pop-up-menu', 'dock');
                  native.setExactBounds(dh, targetDockPhys.x, targetDockPhys.y, targetDockPhys.w, targetDockPhys.h);
                  cachedDockBounds = { x: b.x, y: dockY, width: b.width, height: dockWinH };
                }
              });
            }
          } else if (lastBottomBarKey) {
            lastBottomBarKey = '';
            appBarEchoUntil = Date.now() + 900;
            cachedPrimaryMonInfo = null;
            fullscreenBaselineWorkRect = null;
            native.appBarRemove(hwnd);
          }

          // Pin Dock with raw Win32 SetWindowPos AFTER show + appBarSet so Windows SPI_SETWORKAREA
          // NEVER shoves or buries the Dock out of the bottom reserved zone!
          cachedDockBounds = { x: b.x, y: dockY, width: b.width, height: dockWinH };
          const curDockB = dockWin.getBounds();
          if (Math.abs(curDockB.x - cachedDockBounds.x) > 1 || Math.abs(curDockB.y - cachedDockBounds.y) > 1
            || Math.abs(curDockB.width - cachedDockBounds.width) > 1 || Math.abs(curDockB.height - cachedDockBounds.height) > 1) {
            dockWin.setBounds(cachedDockBounds);
          }
          if (shownNow || !native.isTopMost(hwnd)) {
            dockWin.setAlwaysOnTop(true, 'pop-up-menu');
          }
          native.keepOnTop(hwnd);
          native.setExactBounds(hwnd, targetDockPhys.x, targetDockPhys.y, targetDockPhys.w, targetDockPhys.h);
          if (shownNow) {
            scheduleDockBootCheck();
          } else if (!dockMouseInside && !dockIgnoringMouse) {
            dockIgnoringMouse = true;
            dockWin.setIgnoreMouseEvents(true);
          }

          // Re-enforce Z-order & exact bottom pin after debounced AppBar & Windows SPI_SETWORKAREA settle
          clearTimeout(dockSnapTimer);
          const dockSnapGen = fullscreenGeneration;
          dockSnapTimer = setTimeout(() => {
            if (dockSnapGen === fullscreenGeneration && dockWin && !dockWin.isDestroyed() && targetDockPhys && cfg.dock.enabled && !fullscreenActive && !stageWallOpen && !dockNudging) {
              const dh = native.hwndOf(dockWin);
              showLayeredWindowCleanly(dockWin, 'pop-up-menu', 'dock');
              native.setExactBounds(dh, targetDockPhys.x, targetDockPhys.y, targetDockPhys.w, targetDockPhys.h);
              cachedDockBounds = { x: b.x, y: dockY, width: b.width, height: dockWinH };
            }
          }, 460);

          if (!isDockAutoHidingNow()) {
            clearTimeout(dockHideTimer);
            dockHideTimer = null;
            dockAutoShown = true;
            try { dockWin.webContents.send('dock:visibility', true); } catch (e) {}
          } else if (!dockAutoShown) {
            if (!dockIgnoringMouse) {
              dockIgnoringMouse = true;
              try { dockWin.setIgnoreMouseEvents(true); } catch (e) {}
            }
            try { dockWin.webContents.send('dock:visibility', false); } catch (e) {}
          }
          pushDockBackdropState(true);
        }
      } else {
        targetDockPhys = null;
        clearTimeout(dockSnapTimer);
        dockSnapTimer = null;
        clearTimeout(dockSurfaceNudgeTimer);
        dockSurfaceNudgeTimer = null;
        dockNudging = false;
        clearTimeout(dockHideTimer);
        dockHideTimer = null;
        for (const t of dockBootTimers) clearTimeout(t);
        dockBootTimers = [];
        const wasHovering = dockMouseInside || dockInAura;
        dockMouseInside = false;
        dockInAura = false;
        lastDockCursorX = -9999;
        lastDockCursorY = -9999;
        if (wasHovering) {
          try { dockWin.webContents.send('dock:cursor', { inside: false, aura: false, prox: 0 }); } catch (e) {}
        }
        if (!dockIgnoringMouse) {
          dockIgnoringMouse = true;
          try { dockWin.setIgnoreMouseEvents(true); } catch (e) {}
        }
        // Keep Dock AppBar registered during fullscreen or Stage Wall so workArea stays stable!
        if (!stageWallOpen) {
          if (!fullscreenActive && lastBottomBarKey) {
            lastBottomBarKey = '';
            appBarEchoUntil = Date.now() + 900;
            cachedPrimaryMonInfo = null;
            fullscreenBaselineWorkRect = null;
            native.appBarRemove(hwnd);
          }
        }
        hideDockPreview(true);
        if (downloadsWin && !downloadsWin.isDestroyed() && downloadsWin.isVisible()) downloadsWin.hide();
        if (dockWin.isVisible()) dockWin.hide();
      }
    }

    // 3 & 4. Stagger Desktop Widgets & Dynamic Island after MenuBar+Dock first paint on cold boot!
    if (bootStageDone) {
      syncWidgetsWindow();
      syncIslandWindow();
    }
    });
  } finally {
    inLayout = false;
    if (layoutPending) {
      layoutPending = false;
      setImmediate(layoutShellWindows);
    }
  }
  updateCrashGuard();
}

function cleanMediaWindowTitle(rawTitle, exeBase) {
  let t = String(rawTitle || '').trim();
  if (!t) return { title: '', artist: '' };
  t = t
    .replace(/\s*[-—–|·]\s*(Microsoft[\u200b\s]*Edge|Google\s*Chrome|Mozilla\s*Firefox|Brave|Opera|Vivaldi|Arc)(\s*[-—–]\s*.*)?$/i, '')
    .replace(/\s*[-—–_]\s*(哔哩哔哩_?bilibili|哔哩哔哩|bilibili|抖音|Douyin|YouTube|网易云音乐|QQ音乐|酷狗音乐|酷我音乐|汽水音乐|PotPlayer|VLC\s*media\s*player|foobar2000|MusicBee|Spotify).*$/i, '')
    .replace(/^【播放中】\s*/, '')
    .trim();
  const isMusicApp = /^(cloudmusic|qqmusic|kugou|kwmusic|kuwomusic|soda|sodamusic|qishui|foobar2000|musicbee|yesplaymusic|lx-music-desktop|spotify)$/i.test(exeBase || '');
  if (isMusicApp) {
    const parts = t.split(/\s+[-—–]\s+/);
    if (parts.length >= 2 && parts[0].trim() && parts[1].trim()) {
      return { title: parts[0].trim(), artist: parts.slice(1).join(' · ').trim() };
    }
  }
  return { title: t, artist: '' };
}

let lastAppWindows = [];
let lastAppWindowsAt = 0;
let audioTitleCache = { pid: 0, exe: '', title: '', at: 0 };

function resolveEffectiveMedia() {
  const smtc = sysctrl.peekMedia() || { active: false, playing: false, title: '', artist: '', app: '', art: '', pos: 0, dur: 0, canSeek: false, posAt: 0, sessions: [] };
  const aa = typeof sysctrl.peekAudioActive === 'function' ? sysctrl.peekAudioActive() : null;
  if (smtc.active && smtc.playing && smtc.title) {
    return { ...smtc, peak: (aa && aa.active) ? (aa.peak || 35) : 35, isFallback: false };
  }
  // CoreAudio live-peak fallback: detects Chinese desktop players (网易云/QQ音乐/酷狗/汽水/PotPlayer/抖音) even when SMTC is unavailable!
  if (aa && aa.active && aa.pid) {
    const exeBase = aa.exe ? path.basename(aa.exe, path.extname(aa.exe)).toLowerCase() : '';
    const now = Date.now();
    let winTitle = '';
    if (audioTitleCache.pid === aa.pid && audioTitleCache.exe === (aa.exe || '') && (now - audioTitleCache.at) < 3000) {
      winTitle = audioTitleCache.title;
    } else {
      try {
        // Fast path ONLY: reuse Dock's async app-window snapshot (ZERO blocking cross-process GetWindowTextW on main thread!)
        if (lastAppWindows.length && (now - lastAppWindowsAt) < 12000) {
          const np = aa.exe ? normalizePath(aa.exe) : '';
          const byPid = lastAppWindows.find((w) => w.pid === aa.pid && w.title);
          const byExe = (!byPid && np) ? lastAppWindows.find((w) => w.path && normalizePath(w.path) === np && w.title) : null;
          if (byPid) winTitle = byPid.title;
          else if (byExe) winTitle = byExe.title;
        }
      } catch (e) {}
      audioTitleCache = { pid: aa.pid, exe: aa.exe || '', title: winTitle, at: now };
    }
    const parsed = cleanMediaWindowTitle(winTitle, exeBase);
    const cachedIc = aa.exe ? icons.peek(aa.exe) : null;
    if (aa.exe && !cachedIc) icons.get(aa.exe).catch(() => {});
    const title = parsed.title || aa.name || exeBase || '正在播放音频';
    return {
      active: true,
      playing: true,
      title,
      artist: parsed.artist || aa.name || '',
      app: aa.exe ? path.basename(aa.exe) : (aa.name || ''),
      exe: aa.exe || '',
      pid: aa.pid,
      art: (cachedIc && cachedIc.icon) ? cachedIc.icon : '',
      pos: 0,
      dur: 0,
      canSeek: false,
      posAt: 0,
      sessions: smtc.sessions || [],
      peak: aa.peak || 40,
      isFallback: true,
    };
  }
  return { ...smtc, peak: 0, isFallback: false };
}

function islandStatePayload(includeExpanded = true) {
  const ic = getIslandConfig();
  const privacy = typeof sysctrl.peekPrivacy === 'function' ? sysctrl.peekPrivacy() : { mic: [], cam: [] };
  const notifDnd = Boolean(cfg && cfg.notifications && cfg.notifications.dnd);
  const impDot = importantDotTracker.getState(ic, notifDnd);
  const base = {
    placement: islandPlacement(),
    hasMaximized: isAdaptiveMaximizedTopBar(),
    themeDark: isDark(),
    islandCfg: ic,
    visibleTabs: islandModel.getVisibleTabs(ic).filter((t) => t.id !== 'ai'),
    visibleQuickActions: islandModel.getVisibleQuickActions(ic),
    media: resolveEffectiveMedia(),
    privacy,
    timer: { running: pomo.running, remaining: pomo.remaining, total: pomo.total, mode: pomo.mode, completed: pomo.completed },
    keepAwake: isKeepAwakeOn(),
    notifDnd,
    notifUnread: notifications.getUnreadCount(),
    notifSyncEnabled: notifications.isEnabled(),
    importantDot: impDot,
    aiQuota: null,
    note: ic.note,
    shelfCount: islandShelf.length,
    audio: effectiveAudioState(sysctrl.peek()),
  };
  if (!includeExpanded) return base;
  return {
    ...base,
    desktopIcons: native.desktopIconsVisible(),
    nightShift: (cfg && cfg.nightShift) || { enabled: false, warmth: 45 },
    notifs: decorateNotifItems(notifications.getVisibleItems().slice(0, 12)),
    stats: sys.getSystemStats(),
    shelf: islandShelf,
  };
}

function mediaDigest(m) {
  if (!m) return '';
  return `${m.active ? 1 : 0}|${m.playing ? 1 : 0}|${m.title || ''}|${m.artist || ''}|${m.app || ''}|${m.art ? m.art.length : 0}|${Math.round(m.pos || 0)}|${Math.round(m.dur || 0)}|${(m.sessions || []).length}|${m.isFallback ? 1 : 0}`;
}

function pushIslandUpdate(force = false) {
  if (!islandWin || islandWin.isDestroyed() || !islandWin.isVisible()) return;
  perfGuard.runPhase('pushIsland', () => {
  const isExp = Boolean(islandHitRect && islandHitRect.expanded);
  const full = isExp || force;
  const p = islandStatePayload(full);
  const rx = (p.audio && p.audio.rxBps) || 0;
  const aiSig = p.aiQuota
    ? [
      p.aiQuota.revision,
      p.aiQuota.source,
      p.aiQuota.status,
      p.aiQuota.hasData,
      p.aiQuota.compactText,
      p.aiQuota.model,
      p.aiQuota.planType,
      p.aiQuota.updatedAtMs,
      p.aiQuota.isLow,
      p.aiQuota.contextWindow && p.aiQuota.contextWindow.remainingPct,
      p.aiQuota.diagnostics && p.aiQuota.diagnostics.code,
      (p.aiQuota.windows || []).map((w) => [w.id, w.remainingPct, w.resetsAtMs, w.expired]),
    ]
    : null;
  const hash = full
    ? JSON.stringify([
      1, islandCfgVersion, p.placement, p.hasMaximized ? 1 : 0, p.themeDark, p.desktopIcons, mediaDigest(p.media), p.privacy,
      p.timer, p.keepAwake, p.nightShift, p.notifDnd, p.notifUnread, p.notifSyncEnabled,
      p.importantDot, aiSig,
      p.notifs.map((n) => n.id), p.note.length,
      p.audio && [p.audio.volume, p.audio.muted, p.audio.brightness, Math.round(rx / 1024), Math.round(((p.audio && p.audio.txBps) || 0) / 1024)],
      p.stats && [p.stats.cpu, p.stats.mem, p.stats.battery && p.stats.battery.percent, p.stats.battery && p.stats.battery.charging],
      p.shelf.map((f) => [f.path, f.thumb ? 1 : 0]),
    ])
    : JSON.stringify([
      0, islandCfgVersion, p.placement, p.hasMaximized ? 1 : 0, p.themeDark, mediaDigest(p.media), p.privacy,
      p.timer.running ? p.timer : [0, p.timer.mode],
      p.keepAwake, p.notifDnd, p.notifUnread, p.importantDot, aiSig, p.shelfCount, p.note.slice(0, 24),
      p.audio && [p.audio.volume, p.audio.muted, rx >= 262144 ? Math.round(rx / 16384) : 0],
    ]);
  if (!force && hash === lastIslandHash) return;
  lastIslandHash = hash;
  try { islandWin.webContents.send('island:update', p); } catch (e) {}
  });
}

function syncIslandWindow() {
  const islandEnabled = isIslandEffectivelyEnabled();
  const shouldShow = Boolean(islandEnabled && !fullscreenActive && !stageWallOpen);
  if (!shouldShow) {
    targetIslandPhys = null;
    if (!islandEnabled) {
      islandHitRect = null;
      islandMouseInside = false;
      islandLocked = false;
      islandIgnoringMouse = true;
      setMenuBarPassThrough(false);
      if (islandWin && !islandWin.isDestroyed()) {
        islandWin.destroy();
        islandWin = null;
        scheduleMemoryTrim(500, false);
      }
      return;
    }
    if (islandWin && !islandWin.isDestroyed()) {
      const wasHovering = islandMouseInside || islandLocked;
      islandMouseInside = false;
      islandLocked = false;
      islandAimSince = 0;
      setMenuBarPassThrough(false);
      if (!islandIgnoringMouse) {
        islandIgnoringMouse = true;
        try { islandWin.setIgnoreMouseEvents(true); } catch (e) {}
      }
      if (wasHovering) {
        try { islandWin.webContents.send('island:hover', { inside: false }); } catch (e) {}
      }
      if (islandWin.isVisible()) islandWin.hide();
    }
    return;
  }
  const disp = primaryDisplay();
  const b = disp.bounds;
  const sf = disp.scaleFactor || 1;
  const pl = islandPlacement();
  const iw = 548, ih = 272;
  const ix = Math.round(b.x + (b.width - iw) / 2);
  const iy = (pl === 'below' && cfg.menubar && cfg.menubar.enabled) ? (b.y + 30) : b.y;
  cachedIslandBounds = { x: ix, y: iy, width: iw, height: ih };
  targetIslandPhys = { x: Math.round(ix * sf), y: Math.round(iy * sf), w: Math.round(iw * sf), h: Math.round(ih * sf) };

  if (!islandWin || islandWin.isDestroyed()) {
    islandWin = bindTransparentAlpha(new BrowserWindow({
      x: ix, y: iy, width: iw, height: ih,
      frame: false, transparent: true, thickFrame: false,
      resizable: false, movable: false, minimizable: false, maximizable: false,
      skipTaskbar: true, alwaysOnTop: true, hasShadow: false, show: false,
      webPreferences: SHELL_WEB_PREFS,
    }));
    try { islandWin.setContentProtection(false); } catch (e) {}
    islandWin.loadFile(UI('island.html'));
    islandIgnoringMouse = false;
    const snapIsland = createBoundedSnapper(() => {
      if (fullscreenActive || !targetIslandPhys || !islandWin || islandWin.isDestroyed() || !islandWin.isVisible()) return;
      const cur = islandWin.getBounds();
      const wantY = Math.round(targetIslandPhys.y / (primaryDisplay().scaleFactor || 1));
      if (Math.abs(cur.y - wantY) > 1) {
        native.setExactBounds(native.hwndOf(islandWin), targetIslandPhys.x, targetIslandPhys.y, targetIslandPhys.w, targetIslandPhys.h);
      }
    });
    islandWin.on('move', snapIsland);
    islandWin.webContents.once('did-finish-load', () => {
      if (!islandWin || islandWin.isDestroyed() || fullscreenActive || !targetIslandPhys) return;
      const curDisp = primaryDisplay();
      const cb = curDisp.bounds;
      const cpl = islandPlacement();
      const cix = Math.round(cb.x + (cb.width - iw) / 2);
      const ciy = (cpl === 'below' && cfg.menubar && cfg.menubar.enabled) ? (cb.y + 30) : cb.y;
      islandWin.setBounds({ x: cix, y: ciy, width: iw, height: ih });
      islandWin.showInactive();
      islandWin.setAlwaysOnTop(true, 'screen-saver');
      native.keepOnTop(native.hwndOf(islandWin));
      native.setExactBounds(native.hwndOf(islandWin), targetIslandPhys.x, targetIslandPhys.y, targetIslandPhys.w, targetIslandPhys.h);
      islandWin.setIgnoreMouseEvents(true);
      islandIgnoringMouse = true;
      pushIslandUpdate(true);
    });
    islandWin.on('closed', () => { islandWin = null; });
  } else {
    const wasVisible = islandWin.isVisible();
    const curIb = islandWin.getBounds();
    if (Math.abs(curIb.x - ix) > 1 || Math.abs(curIb.y - iy) > 1 || Math.abs(curIb.width - iw) > 1 || Math.abs(curIb.height - ih) > 1) {
      islandWin.setBounds({ x: ix, y: iy, width: iw, height: ih });
    }
    if (!wasVisible) {
      // Temporarily clear WS_EX_TRANSPARENT before showInactive() so software-composited DWM commits cleanly!
      if (islandIgnoringMouse) {
        islandIgnoringMouse = false;
        try { islandWin.setIgnoreMouseEvents(false); } catch (e) {}
      }
      islandWin.showInactive();
      setTimeout(() => {
        if (islandWin && !islandWin.isDestroyed() && !islandMouseInside && !islandIgnoringMouse) {
          islandIgnoringMouse = true;
          try { islandWin.setIgnoreMouseEvents(true); } catch (e) {}
        }
      }, 48);
    }
    const islandHwnd = native.hwndOf(islandWin);
    if (!wasVisible || !native.isTopMost(islandHwnd)) {
      islandWin.setAlwaysOnTop(true, 'screen-saver');
    }
    native.keepOnTop(islandHwnd);
    native.setExactBounds(islandHwnd, targetIslandPhys.x, targetIslandPhys.y, targetIslandPhys.w, targetIslandPhys.h);
    if (!wasVisible) {
      try { islandWin.webContents.invalidate(); } catch (e) {}
    }
    pushIslandUpdate(true);
  }
}

function ensureWidgetItems() {
  if (!cfg) return [];
  if (!cfg.widgets) cfg.widgets = { enabled: true, items: [] };
  if (!Array.isArray(cfg.widgets.items)) {
    const w = cfg.widgets;
    const list = [];
    if (w.clock !== false) list.push({ id: 'w-clock', type: 'clock', size: 'sm' });
    if (w.calendar !== false) list.push({ id: 'w-calendar', type: 'calendar', size: 'sm' });
    if (w.stats !== false) list.push({ id: 'w-stats', type: 'stats', size: 'wide' });
    if (w.note !== false) list.push({ id: 'w-note', type: 'note', size: 'wide', title: '备忘录', text: typeof w.noteText === 'string' ? w.noteText : '' });
    config.set('widgets.items', list);
  }
  return cfg.widgets.items;
}

const CITY_COORDS = {
  '北京': [39.9042, 116.4074], '上海': [31.2304, 121.4737], '广州': [23.1291, 113.2644], '深圳': [22.5431, 114.0579],
  '杭州': [30.2741, 120.1551], '成都': [30.5728, 104.0668], '重庆': [29.4316, 106.9123], '武汉': [30.5928, 114.3055],
  '南京': [32.0603, 118.7969], '西安': [34.3416, 108.9398], '苏州': [31.2989, 120.5853], '天津': [39.3434, 117.3616],
  '长沙': [28.2282, 112.9388], '郑州': [34.7466, 113.6253], '青岛': [36.0671, 120.3826], '大连': [38.914, 121.6147],
  '厦门': [24.4798, 118.0894], '沈阳': [41.8057, 123.4315], '哈尔滨': [45.8038, 126.535], '济南': [36.6512, 117.1201],
  '福州': [26.0745, 119.2965], '合肥': [31.8206, 117.2272], '昆明': [25.0389, 102.7183], '长春': [43.8171, 125.3235],
  '香港': [22.3193, 114.1694], '台北': [25.033, 121.5654], '澳门': [22.1987, 113.5439], '宁波': [29.8683, 121.544],
  '无锡': [31.4912, 120.3119], '东莞': [23.0207, 113.7518],
};
const weatherCache = new Map();

function httpsGetJson(url, timeoutMs = 4200) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { timeout: timeoutMs, headers: { 'User-Agent': 'MacDesk/1.0' } }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
      });
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.on('error', reject);
  });
}

function wmoWeatherInfo(code, isDay) {
  const c = Number(code) || 0;
  if (c === 0) return { label: isDay ? '晴朗' : '晴夜', kind: isDay ? 'clear-day' : 'clear-night' };
  if (c <= 2) return { label: '多云', kind: isDay ? 'partly-day' : 'partly-night' };
  if (c === 3) return { label: '阴天', kind: 'cloudy' };
  if (c === 45 || c === 48) return { label: '有雾', kind: 'cloudy' };
  if (c >= 51 && c <= 67) return { label: c >= 63 ? '中大雨' : '小雨', kind: 'rain' };
  if (c >= 71 && c <= 77) return { label: '降雪', kind: 'snow' };
  if (c >= 80 && c <= 82) return { label: '阵雨', kind: 'rain' };
  if (c >= 95) return { label: '雷阵雨', kind: 'storm' };
  return { label: '多云', kind: isDay ? 'partly-day' : 'partly-night' };
}

function wttrWeatherKind(code, isDay) {
  const c = Number(code) || 113;
  if (c === 113) return isDay ? 'clear-day' : 'clear-night';
  if (c === 116) return isDay ? 'partly-day' : 'partly-night';
  if (c === 119 || c === 122 || c === 143 || c === 248 || c === 260) return 'cloudy';
  if (c >= 386) return 'storm';
  if (c >= 323 && c <= 371) return 'snow';
  if (c >= 176) return 'rain';
  return isDay ? 'partly-day' : 'partly-night';
}

async function fetchWidgetWeather(rawCity, force = false) {
  const city = String(rawCity || '北京').trim() || '北京';
  const key = city.toLowerCase();
  const cached = weatherCache.get(key);
  if (!force && cached && Date.now() - cached.at < 20 * 60 * 1000) return cached.data;

  // Source 1: Open-Meteo (fast, accurate WMO codes + instant 30-city coordinate lookup)
  try {
    let lat, lon, displayName = city;
    const cleanCity = city.replace(/市$/, '');
    if (CITY_COORDS[cleanCity]) {
      [lat, lon] = CITY_COORDS[cleanCity];
      displayName = cleanCity;
    } else {
      const geo = await httpsGetJson(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city)}&count=1&language=zh&format=json`, 3200);
      const hit = geo && geo.results && geo.results[0];
      if (!hit) throw new Error('no-geo');
      lat = hit.latitude; lon = hit.longitude; displayName = hit.name || city;
    }
    const fc = await httpsGetJson(`https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,apparent_temperature,weather_code,is_day&daily=temperature_2m_max,temperature_2m_min&timezone=auto&forecast_days=1`, 3200);
    const cur = fc && fc.current;
    if (cur) {
      const isDay = cur.is_day !== 0;
      const info = wmoWeatherInfo(cur.weather_code, isDay);
      const data = {
        ok: true, city: displayName,
        temp: Math.round(cur.temperature_2m),
        feels: Math.round(cur.apparent_temperature),
        high: fc.daily && fc.daily.temperature_2m_max ? Math.round(fc.daily.temperature_2m_max[0]) : null,
        low: fc.daily && fc.daily.temperature_2m_min ? Math.round(fc.daily.temperature_2m_min[0]) : null,
        label: info.label, kind: info.kind, isDay,
      };
      dockMetrics.pruneTtlMap(weatherCache, 60 * 60 * 1000, 24);
      weatherCache.set(key, { at: Date.now(), data });
      return data;
    }
  } catch (e) {}

  // Source 2: wttr.in fallback (great backup when Open-Meteo is unreachable on some Chinese ISPs)
  try {
    const wt = await httpsGetJson(`https://wttr.in/${encodeURIComponent(city)}?format=j1&lang=zh`, 3500);
    const cur = wt && wt.current_condition && wt.current_condition[0];
    if (cur) {
      const h = new Date().getHours();
      const isDay = h >= 6 && h < 19;
      const desc = (cur.lang_zh && cur.lang_zh[0] && cur.lang_zh[0].value) || (cur.weatherDesc && cur.weatherDesc[0] && cur.weatherDesc[0].value) || '多云';
      const w0 = wt.weather && wt.weather[0];
      const data = {
        ok: true, city: city.replace(/市$/, ''),
        temp: Math.round(Number(cur.temp_C)),
        feels: Math.round(Number(cur.FeelsLikeC || cur.temp_C)),
        high: w0 ? Math.round(Number(w0.maxtempC)) : null,
        low: w0 ? Math.round(Number(w0.mintempC)) : null,
        label: String(desc).trim().slice(0, 6),
        kind: wttrWeatherKind(cur.weatherCode, isDay),
        isDay,
      };
      dockMetrics.pruneTtlMap(weatherCache, 60 * 60 * 1000, 24);
      weatherCache.set(key, { at: Date.now(), data });
      return data;
    }
  } catch (e) {}

  return { ok: false, city, error: '点击重试' };
}

function openWidgetGallery() {
  if (widgetGalleryWin && !widgetGalleryWin.isDestroyed()) {
    if (widgetGalleryWin.isMinimized()) widgetGalleryWin.restore();
    widgetGalleryWin.show();
    widgetGalleryWin.focus();
    return;
  }
  const b = primaryDisplay().bounds;
  const w = 820, h = 580;
  const x = Math.round(b.x + (b.width - w) / 2);
  const y = Math.round(b.y + Math.max(46, (b.height - h) / 2));
  widgetGalleryWin = new BrowserWindow({
    x, y, width: w, height: h,
    title: '添加桌面小组件',
    icon: createTrayIcon(),
    frame: false,
    transparent: false,
    backgroundColor: isDark() ? '#1c1c1e' : '#f5f5f7',
    resizable: false,
    hasShadow: true,
    autoHideMenuBar: true,
    show: false,
    webPreferences: LEAN_WEB_PREFS,
  });
  widgetGalleryWin.loadFile(UI('widget-gallery.html'));
  widgetGalleryWin.once('ready-to-show', () => {
    if (widgetGalleryWin && !widgetGalleryWin.isDestroyed()) {
      widgetGalleryWin.show();
      widgetGalleryWin.focus();
    }
  });
  widgetGalleryWin.on('closed', () => { widgetGalleryWin = null; scheduleMemoryTrim(500); });
}

function syncWidgetsWindow() {
  const wcfg = cfg && cfg.widgets;
  const items = ensureWidgetItems();
  const anyWidget = wcfg && wcfg.enabled && items.length > 0;
  if (!anyWidget) {
    if (widgetsWin && !widgetsWin.isDestroyed()) { widgetsWin.close(); widgetsWin = null; scheduleMemoryTrim(500, false); }
    return;
  }
  const b = primaryDisplay().bounds;
  const defX = b.x + b.width - 364;
  const defY = b.y + 38;
  const wx = typeof wcfg.x === 'number'
    ? Math.max(b.x + 6, Math.min(b.x + b.width - 360, Math.round(wcfg.x)))
    : defX;
  const wy = typeof wcfg.y === 'number'
    ? Math.max(b.y + 30, Math.min(b.y + b.height - 200, Math.round(wcfg.y)))
    : defY;
  if (!widgetsWin || widgetsWin.isDestroyed()) {
    widgetsWin = bindTransparentAlpha(new BrowserWindow({
      x: wx, y: wy, width: 360, height: 560,
      frame: false, transparent: true, thickFrame: false,
      resizable: false, movable: false, minimizable: false, maximizable: false,
      skipTaskbar: true, hasShadow: false, show: false,
      webPreferences: LEAN_WEB_PREFS,
    }));
    widgetsWin.loadFile(UI('widgets.html'));
    widgetsWin.webContents.once('did-finish-load', () => {
      if (!widgetsWin || widgetsWin.isDestroyed()) return;
      widgetsWin.showInactive();
      native.sendToBottom(native.hwndOf(widgetsWin));
      pushWidgetsUpdate(true);
    });
    widgetsWin.on('focus', () => { if (widgetsWin && !widgetsWin.isDestroyed()) native.sendToBottom(native.hwndOf(widgetsWin)); });
    widgetsWin.on('blur', () => { if (widgetsWin && !widgetsWin.isDestroyed()) native.sendToBottom(native.hwndOf(widgetsWin)); });
    widgetsWin.on('closed', () => { widgetsWin = null; });
  } else {
    const cur = widgetsWin.getBounds();
    widgetsWin.setBounds({ x: wx, y: wy, width: 360, height: cur.height });
    if (!widgetsWin.isVisible()) widgetsWin.showInactive();
    native.sendToBottom(native.hwndOf(widgetsWin));
    pushWidgetsUpdate();
  }
}

function pushWidgetsUpdate(force = false) {
  if (!widgetsWin || widgetsWin.isDestroyed()) return;
  if (!force && (!cfg || !cfg.widgets || !cfg.widgets.enabled || !widgetsWin.isVisible())) return;
  perfGuard.runPhase('pushWidgets', () => {
  const b = primaryDisplay().bounds;
  const items = ensureWidgetItems();
  const hasStats = items.some((x) => x.type === 'stats');
  const hasMedia = items.some((x) => x.type === 'media');
  const hasAiQuota = items.some((x) => x.type === 'ai-quota');
  const stats = hasStats ? sys.getSystemStats() : null;
  const audio = hasStats ? sysctrl.peek() : null;
  const media = hasMedia ? resolveEffectiveMedia() : null;
  const aiSnap = hasAiQuota && aiQuota ? aiQuota.getSnapshot() : null;
  const aiCfg = hasAiQuota ? ((cfg && cfg.aiQuota) || {}) : null;
  const maxH = Math.max(320, b.height - 134);
  const dark = isDark();
  const hash = JSON.stringify([
    cfg.widgets, items, maxH, dark,
    stats && [stats.cpu, stats.mem, stats.memUsedGB, stats.battery && stats.battery.percent, stats.battery && stats.battery.charging],
    audio && [audio.volume, audio.muted],
    hasMedia ? mediaDigest(media) : '',
    hasAiQuota ? [aiSnap && aiSnap.revision, aiSnap && aiSnap.updatedAtMs, aiCfg && aiCfg.showUsedPct, aiCfg && aiCfg.enabled] : '',
  ]);
  if (!force && hash === lastWidgetsHash) return;
  lastWidgetsHash = hash;
  widgetsWin.webContents.send('widgets:update', {
    cfg: cfg.widgets,
    items,
    maxH,
    themeDark: dark,
    stats,
    audio,
    media,
    aiQuota: aiSnap,
    aiQuotaCfg: aiCfg,
  });
  });
}

function showOsdToast(text, icon = 'check', duration = 1400) {
  showOsdPayload({ kind: 'toast', text, icon, duration, themeDark: isDark() });
}

function playVolumeFeedbackPip(vol) {
  if (!cfg || !cfg.osd || !cfg.osd.soundFeedback) return;
  if (menubarWin && !menubarWin.isDestroyed()) {
    try { menubarWin.webContents.send('audio:feedbackPip', { volume: vol }); } catch (e) {}
  }
}

let lastVolOsdKey = '';
let lastVolOsdAt = 0;

function showOsd(kind, value, muted = false, extra = {}) {
  const ccOpen = controlCenterWin && !controlCenterWin.isDestroyed() && controlCenterWin.isVisible();
  const spOpen = soundPopWin && !soundPopWin.isDestroyed() && soundPopWin.isVisible();
  if ((ccOpen || spOpen) && !extra.forceShow) return;
  const ic = cfg && cfg.island;
  const islandTakesOver = isIslandEffectivelyEnabled() && ic && ic.takeoverOsd !== false && !fullscreenActive && islandWin && !islandWin.isDestroyed() && islandWin.isVisible();
  if (!islandTakesOver && (!cfg || !cfg.osd || !cfg.osd.enabled) && !extra.forceShow) return;
  const curAudio = sysctrl.peek() || {};
  const deviceName = extra.deviceName || curAudio.deviceName || '';
  if (kind === 'volume') {
    const now = Date.now();
    const vKey = `${Math.round(Number(value) || 0)}|${muted ? 1 : 0}|${deviceName}`;
    if (!extra.allowDup && vKey === lastVolOsdKey && (now - lastVolOsdAt) < 320) return;
    lastVolOsdKey = vKey;
    lastVolOsdAt = now;
  }
  const media = kind === 'volume' || kind === 'media' ? resolveEffectiveMedia() : null;
  if (kind === 'volume' && extra.playPip && !muted && value > 0) playVolumeFeedbackPip(value);
  showOsdPayload({
    kind,
    value,
    muted,
    deviceName,
    media,
    mediaAction: extra.mediaAction || '',
    duration: extra.duration,
    themeDark: isDark(),
  });
}

function showOsdPayload(payload) {
  // Route Live Activities cleanly into Dynamic Island when enabled & not in fullscreen!
  const ic = cfg && cfg.island;
  if (isIslandEffectivelyEnabled() && ic && ic.takeoverOsd !== false && !fullscreenActive && islandWin && !islandWin.isDestroyed() && islandWin.isVisible()) {
    const ih = native.hwndOf(islandWin);
    native.isWindowBuriedAsync(ih).then((buried) => {
      if (buried && !fullscreenActive && islandWin && !islandWin.isDestroyed() && islandWin.isVisible()) {
        islandWin.setAlwaysOnTop(true, 'screen-saver');
        native.keepOnTop(ih);
      }
    }).catch(() => {});
    islandWin.webContents.send('island:activity', payload);
    return;
  }
  const disp = primaryDisplay();
  const b = disp.bounds;
  const wa = disp.workArea;
  const sf = disp.scaleFactor || 1;
  const hasRichMedia = Boolean(
    (payload.kind === 'volume' || payload.kind === 'media')
    && payload.media && payload.media.active && payload.media.title
  );
  const w = hasRichMedia ? 384 : 216;
  const h = hasRichMedia ? 172 : 216;
  const x = Math.round(b.x + (b.width - w) / 2);
  const bottomBase = (!fullscreenActive && effectiveTaskbarVisible())
    ? Math.min(b.y + b.height, wa.y + wa.height)
    : (b.y + b.height);
  const bottomOff = Math.max(0, Math.min(20, Number((cfg && cfg.dock && cfg.dock.bottomOffset) ?? 6)));
  const dockClear = isDockVisuallyShownNow()
    ? ((cfg.dock.iconSize || 50) + 46 + bottomOff)
    : 56;
  const y = Math.max(b.y + 44, Math.round(bottomBase - dockClear - h));
  const interactive = !fullscreenActive && (payload.kind === 'volume' || payload.kind === 'media');
  const seq = ++osdShowSeq;
  const phys = { x: Math.round(x * sf), y: Math.round(y * sf), w: Math.round(w * sf), h: Math.round(h * sf) };

  osdWin = ensureWindow(osdWin, () => {
    const win = new BrowserWindow({
      x, y, width: w, height: h,
      frame: false, transparent: true, thickFrame: false,
      resizable: true, movable: false, focusable: false,
      skipTaskbar: true, alwaysOnTop: true, hasShadow: false, show: false,
      webPreferences: LEAN_WEB_PREFS,
    });
    win.loadFile(UI('osd.html'));
    // Defer setIgnoreMouseEvents(true) until AFTER first visible showInactive() so
    // Windows WS_EX_LAYERED | WS_EX_TRANSPARENT never prevents initial UpdateLayeredWindow commit!
    return win;
  }, (win) => {
    clearTimeout(osdIgnoreTimer);
    clearTimeout(osdTopTimer);
    const wasVisible = win.isVisible();
    const hwnd = native.hwndOf(win);
    if (!wasVisible && !interactive) {
      try { win.setIgnoreMouseEvents(false); } catch (e) {}
    }
    win.setBounds({ x, y, width: w, height: h });
    native.setExactBounds(hwnd, phys.x, phys.y, phys.w, phys.h);
    win.setAlwaysOnTop(true, 'screen-saver');
    if (!wasVisible) win.showInactive();
    native.keepOnTop(hwnd);
    win.webContents.send('osd:show', { ...payload, seq, interactive, hasRichMedia });
    try { win.webContents.invalidate(); } catch (e) {}
    if (!wasVisible && !interactive) {
      osdIgnoreTimer = setTimeout(() => {
        if (osdWin && !osdWin.isDestroyed() && osdShowSeq === seq) {
          try { osdWin.setIgnoreMouseEvents(true); } catch (e) {}
        }
      }, 36);
    } else {
      try { win.setIgnoreMouseEvents(!interactive); } catch (e) {}
    }
    // Re-assert HWND_TOPMOST after DWM commits so borderless fullscreen players never cover the OSD
    osdTopTimer = setTimeout(() => {
      if (osdWin && !osdWin.isDestroyed() && osdWin.isVisible() && osdShowSeq === seq) {
        const oh = native.hwndOf(osdWin);
        osdWin.setAlwaysOnTop(true, 'screen-saver');
        native.keepOnTop(oh);
        native.setExactBounds(oh, phys.x, phys.y, phys.w, phys.h);
        try { osdWin.webContents.invalidate(); } catch (e) {}
      }
    }, 45);
  }, 35000);
}

// ---------- Pixel-Flush Multi-Monitor Window Snapping (Rectangle / macOS Sequoia Tiling) ----------
function displayForWindow(hwnd) {
  try {
    const rc = native.windowRect(hwnd);
    if (rc && rc.right > rc.left && rc.bottom > rc.top) {
      const dip = screen.screenToDipRect(null, {
        x: rc.left, y: rc.top, width: rc.right - rc.left, height: rc.bottom - rc.top,
      });
      const hit = screen.getDisplayMatching(dip);
      if (hit) return hit;
    }
  } catch (e) {}
  return primaryDisplay();
}

function snapActiveWindow(layout) {
  if (!lastNonSelfHwnd) return false;
  const disp = displayForWindow(lastNonSelfHwnd);
  const sf = disp.scaleFactor || 1;
  const wa = disp.workArea;
  const gap = 6;
  const wx = Math.round((wa.x + gap) * sf);
  const wy = Math.round((wa.y + gap) * sf);
  const ww = Math.round((wa.width - gap * 2) * sf);
  const wh = Math.round((wa.height - gap * 2) * sf);
  const halfW = Math.floor((ww - gap * sf) / 2);
  const halfH = Math.floor((wh - gap * sf) / 2);
  const thirdW = Math.floor((ww - gap * 2 * sf) / 3);
  const g = Math.round(gap * sf);

  let rect = null;
  switch (layout) {
    case 'left': rect = { x: wx, y: wy, width: halfW, height: wh }; break;
    case 'right': rect = { x: wx + halfW + g, y: wy, width: ww - halfW - g, height: wh }; break;
    case 'top': rect = { x: wx, y: wy, width: ww, height: halfH }; break;
    case 'bottom': rect = { x: wx, y: wy + halfH + g, width: ww, height: wh - halfH - g }; break;
    case 'top-left': rect = { x: wx, y: wy, width: halfW, height: halfH }; break;
    case 'top-right': rect = { x: wx + halfW + g, y: wy, width: ww - halfW - g, height: halfH }; break;
    case 'bottom-left': rect = { x: wx, y: wy + halfH + g, width: halfW, height: wh - halfH - g }; break;
    case 'bottom-right': rect = { x: wx + halfW + g, y: wy + halfH + g, width: ww - halfW - g, height: wh - halfH - g }; break;
    case 'left-third': rect = { x: wx, y: wy, width: thirdW, height: wh }; break;
    case 'center-third': rect = { x: wx + thirdW + g, y: wy, width: thirdW, height: wh }; break;
    case 'right-third': rect = { x: wx + (thirdW + g) * 2, y: wy, width: ww - (thirdW + g) * 2, height: wh }; break;
    case 'center': {
      const cw = Math.round(ww * 0.76);
      const ch = Math.round(wh * 0.82);
      rect = { x: wx + Math.round((ww - cw) / 2), y: wy + Math.round((wh - ch) / 2), width: cw, height: ch };
      break;
    }
    case 'maximize': rect = { x: wx, y: wy, width: ww, height: wh }; break;
  }
  if (!rect) return false;
  native.forceForeground(lastNonSelfHwnd);
  return native.snapWindow(lastNonSelfHwnd, rect);
}

function pinActiveWindowTop() {
  if (!lastNonSelfHwnd) return false;
  const pinned = native.toggleWindowPinTop(lastNonSelfHwnd);
  if (pinned !== null) {
    showOsdToast(pinned ? '窗口已置顶' : '已取消置顶', 'pin', 1200);
  }
  return Boolean(pinned);
}

// ---------- Amphetamine / Keep-Awake (Prevent Display Sleep) ----------
function isKeepAwakeOn() {
  return keepAwakeId !== null && powerSaveBlocker.isStarted(keepAwakeId);
}

function toggleKeepAwake() {
  if (isKeepAwakeOn()) {
    powerSaveBlocker.stop(keepAwakeId);
    keepAwakeId = null;
    showOsdToast('屏幕常亮已关闭', 'coffee', 1300);
  } else {
    keepAwakeId = powerSaveBlocker.start('prevent-display-sleep');
    showOsdToast('屏幕常亮已开启', 'coffee', 1300);
  }
  pushMenuBarUpdate();
  pushIslandUpdate();
  return isKeepAwakeOn();
}

// ---------- macOS App Switcher (Alt + `) ----------
function toggleSwitcher() {
  if (switcherWin && !switcherWin.isDestroyed() && switcherWin.isVisible()) {
    switcherWin.webContents.send('switcher:next');
    return;
  }
  const wins = native.listAppWindows(selfPids());
  const missingIconKeys = [];
  const apps = wins.map((w) => {
    const cached = w.path ? icons.peek(w.path) : null;
    if (w.path && !cached) missingIconKeys.push(w.path);
    return {
      hwnd: w.hwnd,
      path: w.path || '',
      name: friendlyAppName(w.path, w.title, w.cls),
      title: w.title,
      minimized: w.minimized,
      icon: cached ? cached.icon : null,
    };
  });
  const b = primaryDisplay().bounds;
  const w = Math.min(b.width - 80, Math.max(480, apps.length * 94 + 80));
  const h = 236;
  const x = Math.round(b.x + (b.width - w) / 2);
  const y = Math.round(b.y + (b.height - h) / 2);

  switcherWin = ensureWindow(switcherWin, () => {
    const win = new BrowserWindow({
      x, y, width: w, height: h,
      frame: false, transparent: true, thickFrame: false,
      resizable: false, movable: false, skipTaskbar: true,
      alwaysOnTop: true, hasShadow: false, show: false,
      webPreferences: LEAN_WEB_PREFS,
    });
    win.loadFile(UI('switcher.html'));
    win.on('blur', () => { if (win && !win.isDestroyed() && win.isVisible()) win.hide(); });
    return win;
  }, (win) => {
    win.setBounds({ x, y, width: w, height: h });
    win.setAlwaysOnTop(true, 'screen-saver');
    win.show();
    win.focus();
    win.webContents.send('switcher:open', { apps, themeDark: isDark() });
    if (missingIconKeys.length) {
      icons.getMany([...new Set(missingIconKeys)]).then((res) => {
        if (!switcherWin || switcherWin.isDestroyed() || !res) return;
        const map = {};
        const uniq = [...new Set(missingIconKeys)];
        uniq.forEach((k, i) => { if (res[i] && res[i].icon) map[k] = res[i].icon; });
        if (Object.keys(map).length) switcherWin.webContents.send('switcher:icons', map);
      }).catch(() => {});
    }
  }, 35000);
}

// ---------- Pomodoro Focus Timer ----------
function timerSnapshot(justFinished = false) {
  return {
    mode: pomo.mode, total: pomo.total, remaining: pomo.remaining,
    running: pomo.running, completed: pomo.completed, themeDark: isDark(), justFinished,
  };
}

function broadcastTimer(justFinished = false) {
  const snap = timerSnapshot(justFinished);
  if (timerWin && !timerWin.isDestroyed()) timerWin.webContents.send('timer:update', snap);
  // Menubar is always alive: it plays the finish chime even after the timer popover was reaped
  if (justFinished && menubarWin && !menubarWin.isDestroyed()) menubarWin.webContents.send('timer:update', snap);
  pushMenuBarUpdate();
  pushIslandUpdate();
}

function controlTimer(act, payload) {
  if (act === 'preset' && payload) {
    clearInterval(pomo.interval);
    pomo.running = false;
    pomo.mode = payload.mode === 'break' ? 'break' : 'focus';
    pomo.total = Math.max(60, (Number(payload.minutes) || 25) * 60);
    pomo.remaining = pomo.total;
    broadcastTimer(false);
  } else if (act === 'reset') {
    clearInterval(pomo.interval);
    pomo.running = false;
    pomo.remaining = pomo.total;
    broadcastTimer(false);
  } else if (act === 'toggle') {
    if (pomo.running) {
      clearInterval(pomo.interval);
      pomo.running = false;
      broadcastTimer(false);
    } else {
      if (pomo.remaining <= 0) pomo.remaining = pomo.total;
      pomo.running = true;
      clearInterval(pomo.interval);
      pomo.interval = setInterval(() => {
        if (!pomo.running) return;
        pomo.remaining--;
        if (pomo.remaining <= 0) {
          clearInterval(pomo.interval);
          pomo.running = false;
          pomo.remaining = 0;
          if (pomo.mode === 'focus') pomo.completed++;
          showOsdToast(pomo.mode === 'focus' ? '专注完成 · 休息一下吧' : '休息结束 · 继续加油', 'check', 2600);
          broadcastTimer(true);
        } else {
          broadcastTimer(false);
        }
      }, 1000);
      broadcastTimer(false);
    }
  }
  return timerSnapshot(false);
}

function toggleTimer(anchorRightX) {
  const now = Date.now();
  if (now - lastTimerToggle < 220) return;
  lastTimerToggle = now;
  if (wasBlurHiddenRecently(timerWin)) return;
  if (timerWin && !timerWin.isDestroyed() && timerWin.isVisible()) {
    timerWin.hide();
    return;
  }
  const b = primaryDisplay().bounds;
  const topY = b.y + (isSplitMenuBar() ? 40 : 34);
  const w = 296, h = 304;
  let x = anchorRightX ? b.x + anchorRightX - w : b.x + b.width - w - 10;
  x = Math.max(b.x + 8, Math.min(b.x + b.width - w - 8, x));

  timerWin = ensureWindow(timerWin, () => {
    const win = new BrowserWindow({
      x: Math.round(x), y: topY, width: w, height: h,
      frame: false, transparent: true, thickFrame: false,
      resizable: false, movable: false, skipTaskbar: true,
      alwaysOnTop: true, hasShadow: false, show: false,
      webPreferences: LEAN_WEB_PREFS,
    });
    win.loadFile(UI('timer.html'));
    return bindBlurDismiss(win);
  }, (win) => {
    win.setBounds({ x: Math.round(x), y: topY, width: w, height: h });
    win.setAlwaysOnTop(true, 'screen-saver');
    win.show();
    win.focus();
    win.webContents.send('timer:update', timerSnapshot(false));
  }, 45000, 'timer');
}

// ---------- Screen Color Picker Loupe (Alt + Shift + C) ----------
function stopColorPicker() {
  clearInterval(colorPickerTimer);
  colorPickerTimer = null;
  if (colorPickerWin && !colorPickerWin.isDestroyed()) {
    colorPickerWin.close();
    colorPickerWin = null;
  }
}

let colorPickerStarting = false;
async function startColorPicker() {
  if (colorPickerStarting) return;
  if (colorPickerWin && !colorPickerWin.isDestroyed()) { stopColorPicker(); return; }
  colorPickerStarting = true;
  try { await openColorPickerWindow(); } finally { colorPickerStarting = false; }
}

async function openColorPickerWindow() {
  const curPt = screen.getCursorScreenPoint();
  const disp = screen.getDisplayNearestPoint(curPt) || primaryDisplay();
  const b = disp.bounds;
  const sf = disp.scaleFactor || 1;
  let dataUrl = null;
  try {
    const capPromise = desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: Math.round(b.width * sf), height: Math.round(b.height * sf) },
    });
    const sources = await Promise.race([
      capPromise,
      new Promise((resolve) => setTimeout(() => resolve([]), 900)),
    ]);
    const matched = (sources || []).find((s) => s.display_id === String(disp.id)) || (sources && sources[0]);
    if (matched && matched.thumbnail && !matched.thumbnail.isEmpty()) {
      // Lossless PNG guarantees bit-exact RGB/HEX sampling from the frozen loupe canvas!
      dataUrl = matched.thumbnail.toDataURL();
    }
  } catch (e) {}

  colorPickerWin = bindTransparentAlpha(new BrowserWindow({
    x: b.x, y: b.y, width: b.width, height: b.height,
    frame: false, transparent: true, thickFrame: false,
    resizable: false, movable: false, skipTaskbar: true,
    alwaysOnTop: true, hasShadow: false, show: false,
    webPreferences: LEAN_WEB_PREFS,
  }));
  colorPickerWin.loadFile(UI('colorpicker.html'));
  colorPickerWin.webContents.once('did-finish-load', () => {
    if (!colorPickerWin || colorPickerWin.isDestroyed()) return;
    colorPickerWin.setAlwaysOnTop(true, 'screen-saver');
    const pt0 = screen.getCursorScreenPoint();
    colorPickerWin.webContents.send('colorpicker:init', {
      dataUrl,
      width: b.width,
      height: b.height,
      initX: pt0.x - b.x,
      initY: pt0.y - b.y,
    });
    colorPickerWin.show();
    colorPickerWin.focus();
    if (!dataUrl) {
      colorPickerTimer = setInterval(() => {
        if (!colorPickerWin || colorPickerWin.isDestroyed()) return stopColorPicker();
        const pt = screen.getCursorScreenPoint();
        const col = native.sampleScreenColor(pt.x * sf, pt.y * sf);
        if (col) {
          colorPickerWin.webContents.send('colorpicker:sample', { ...col, x: pt.x - b.x, y: pt.y - b.y });
        }
      }, 30);
    }
  });
  colorPickerWin.on('blur', stopColorPicker);
  colorPickerWin.on('closed', () => {
    clearInterval(colorPickerTimer);
    colorPickerTimer = null;
    colorPickerWin = null;
    scheduleMemoryTrim(300, false);
  });
}

// ---------- Hardware Night Shift (Gamma LUT) ----------
function applyNightShiftState(enabled, warmth, showToast = false) {
  const w = Math.max(10, Math.min(95, Number(warmth) || 45));
  config.set('nightShift.enabled', Boolean(enabled));
  config.set('nightShift.warmth', w);
  native.applyNightShift(Boolean(enabled), w);
  if (showToast) showOsdToast(enabled ? `护眼夜览已开启 (${w}%)` : '护眼夜览已关闭', 'bri', 1300);
  broadcast('config:update', cfg);
  pushIslandUpdate();
  return { enabled: Boolean(enabled), warmth: w };
}

function checkNightShiftSchedule() {
  if (!cfg || !cfg.nightShift || !cfg.nightShift.autoSchedule) return;
  const h = new Date().getHours();
  const shouldOn = h >= 21 || h < 7;
  if (lastNightShiftAuto === shouldOn) return;
  lastNightShiftAuto = shouldOn;
  applyNightShiftState(shouldOn, cfg.nightShift.warmth || 45, false);
}

// ---------- Dynamic Day / Night Wallpaper Schedule ----------
async function checkDynamicWallpaper(force = false) {
  if (!cfg || !cfg.dynamicWallpaper || !cfg.dynamicWallpaper.enabled) return;
  const h = new Date().getHours();
  const isDay = h >= 7 && h < 19;
  const period = isDay ? 'day' : 'night';
  if (!force && period === lastDynamicPeriod) return;
  lastDynamicPeriod = period;
  const targetDark = !isDay;
  await sys.setWindowsDarkMode(targetDark);
  if (!(cfg.liveWallpaper && cfg.liveWallpaper.enabled)) {
    const wpId = isDay ? (cfg.dynamicWallpaper.dayId || 'sonoma-horizon') : (cfg.dynamicWallpaper.nightId || 'sequoia-twilight');
    const wpDir = path.join(app.getPath('userData'), 'wallpapers');
    const wpPng = path.join(wpDir, `${wpId}.png`);
    const wpJpg = path.join(wpDir, `${wpId}.jpg`);
    const wpFile = fs.existsSync(wpPng) ? wpPng : (fs.existsSync(wpJpg) ? wpJpg : '');
    if (wpFile) {
      lpWallCache = { key: '', dataUrl: '' };
      native.setWallpaper(wpFile);
    }
  }
  broadcast('theme:update', isDark());
  applyMenuBarBlur();
  pushDockUpdate(true);
  pushMenuBarUpdate();
}

// ---------- Built-in HD Live Video Wallpaper Controller ----------
function getPrimaryPhysRectForLiveWall() {
  try {
    const mi = native.getPrimaryMonitorInfo();
    if (mi && mi.monitor) {
      return {
        x: mi.monitor.left,
        y: mi.monitor.top,
        width: Math.max(64, mi.monitor.right - mi.monitor.left),
        height: Math.max(64, mi.monitor.bottom - mi.monitor.top),
      };
    }
  } catch (e) {}
  const d = primaryDisplay();
  const sf = (d && d.scaleFactor) || 1;
  return {
    x: Math.round(((d && d.bounds && d.bounds.x) || 0) * sf),
    y: Math.round(((d && d.bounds && d.bounds.y) || 0) * sf),
    width: Math.max(64, Math.round(((d && d.bounds && d.bounds.width) || 1920) * sf)),
    height: Math.max(64, Math.round(((d && d.bounds && d.bounds.height) || 1080) * sf)),
  };
}

function getLiveWallPlayOpts() {
  const lw = (cfg && cfg.liveWallpaper) || {};
  return {
    fit: lw.fit || 'cover',
    displayMode: lw.displayMode || 'primary',
    muted: lw.muted !== false,
    volume: Number(lw.volume) || 0,
    speedPct: Number(lw.speedPct) || 100,
    mirror: String(lw.mirror || ''),
  };
}

function getAllDisplayPhysRectsForLiveWall() {
  const prim = getPrimaryPhysRectForLiveWall();
  try {
    const displays = screen.getAllDisplays();
    if (!Array.isArray(displays) || displays.length <= 1) return [prim];
    const primDisp = screen.getPrimaryDisplay();
    const primId = primDisp && primDisp.id;
    const toPhys = (d) => {
      try {
        if (typeof screen.dipToScreenRect === 'function') {
          const r = screen.dipToScreenRect(null, d.bounds);
          if (r && r.width >= 64 && r.height >= 64) {
            return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) };
          }
        }
      } catch (e) {}
      const sf = (d && d.scaleFactor) || 1;
      return {
        x: Math.round(((d && d.bounds && d.bounds.x) || 0) * sf),
        y: Math.round(((d && d.bounds && d.bounds.y) || 0) * sf),
        width: Math.max(64, Math.round(((d && d.bounds && d.bounds.width) || 1920) * sf)),
        height: Math.max(64, Math.round(((d && d.bounds && d.bounds.height) || 1080) * sf)),
      };
    };
    const others = displays.filter((d) => d && d.id !== primId).map(toPhys);
    return [prim, ...others];
  } catch (e) {
    return [prim];
  }
}

function getTargetRectsForLiveWall(mode) {
  const m = liveWallpaperMod.normalizeDisplayMode(mode || (cfg && cfg.liveWallpaper && cfg.liveWallpaper.displayMode));
  const all = getAllDisplayPhysRectsForLiveWall();
  if (m === 'all') return all;
  if (m === 'span' && all.length > 1) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const r of all) {
      if (r.x < minX) minX = r.x;
      if (r.y < minY) minY = r.y;
      if (r.x + r.width > maxX) maxX = r.x + r.width;
      if (r.y + r.height > maxY) maxY = r.y + r.height;
    }
    if (Number.isFinite(minX) && maxX > minX && maxY > minY) {
      return [{ x: minX, y: minY, width: maxX - minX, height: maxY - minY }];
    }
  }
  return [all[0]];
}

let liveWallSlideshowTimer = null;
let lastLiveWallDayNightPeriod = '';

function syncLiveWallpaperSlideshow() {
  if (liveWallSlideshowTimer) {
    clearInterval(liveWallSlideshowTimer);
    liveWallSlideshowTimer = null;
  }
  const lw = cfg && cfg.liveWallpaper;
  if (!lw || !lw.slideshowEnabled || lw.dayNightEnabled) return;
  const mins = Math.max(5, Math.min(240, Number(lw.slideshowMinutes) || 30));
  liveWallSlideshowTimer = setInterval(() => {
    if (isCleaningUp || systemPaused || fullscreenActive) return;
    if (!cfg || !cfg.liveWallpaper || !cfg.liveWallpaper.enabled || !cfg.liveWallpaper.slideshowEnabled) return;
    switchToNextLiveWallpaper(true);
  }, mins * 60000);
  if (liveWallSlideshowTimer && typeof liveWallSlideshowTimer.unref === 'function') liveWallSlideshowTimer.unref();
}

function applyResolvedLiveWallpaperItem(item, opts = {}) {
  if (!liveWall || !item || !item.filePath || !fs.existsSync(item.filePath)) {
    return { ok: false, error: '视频文件不存在或尚未缓存' };
  }
  const res = liveWall.playFile({
    ...getLiveWallPlayOpts(),
    ...opts,
    id: item.id,
    name: item.name,
    filePath: item.filePath,
    thumbPath: item.thumbPath || '',
  });
  if (res && res.ok) {
    config.set('liveWallpaper.enabled', true);
    config.set('liveWallpaper.activeId', item.id);
    config.set('liveWallpaper.activeFile', item.filePath);
    syncLiveWallpaperPolicies();
    syncLiveWallpaperSlideshow();
    lpWallCache = { key: '', dataUrl: '' };
    setTimeout(prewarmLaunchpadWallSlice, 500);
    broadcast('config:update', cfg);
  }
  return res;
}

function switchToNextLiveWallpaper(silent = false) {
  if (!liveWall) return { ok: false, error: '动态壁纸模块未就绪' };
  const customItems = (cfg && cfg.liveWallpaper && cfg.liveWallpaper.customItems) || [];
  const curId = (liveWall.getState().activeId) || (cfg && cfg.liveWallpaper && cfg.liveWallpaper.activeId) || '';
  const next = liveWall.pickNextPlayable(customItems, curId);
  if (!next) {
    if (!silent) showOsdToast('暂无已缓存或导入的动态壁纸', 'warn', 2200);
    return { ok: false, error: '请先缓存至少 1 个高清动态壁纸或导入本地视频' };
  }
  const res = applyResolvedLiveWallpaperItem(next);
  if (res && res.ok && !silent) {
    showOsdToast(`动态壁纸 · ${next.name}`, 'check', 1800);
  }
  return { ...res, item: next };
}

async function checkLiveWallpaperDayNight(force = false) {
  if (isCleaningUp || !liveWall || !cfg || !cfg.liveWallpaper || !cfg.liveWallpaper.dayNightEnabled) return;
  const lw = cfg.liveWallpaper;
  const h = new Date().getHours();
  const isDay = h >= 7 && h < 19;
  const period = isDay ? 'day' : 'night';
  const targetId = isDay ? (lw.dayId || 'alpine-mist') : (lw.nightId || 'aurora-valley');
  const curId = (liveWall.getState().activeId) || lw.activeId || '';
  if (!force && period === lastLiveWallDayNightPeriod && liveWall.getState().active && curId === targetId) return;
  lastLiveWallDayNightPeriod = period;

  const customItems = lw.customItems || [];
  const item = liveWall.resolveWallpaperById(targetId, customItems);
  if (item && item.cached && fs.existsSync(item.filePath)) {
    applyResolvedLiveWallpaperItem(item, { clearManualPause: force });
  }
  if (lw.dayNightSyncTheme !== false) {
    try {
      await sys.setWindowsDarkMode(!isDay);
      broadcast('theme:update', isDark());
      applyMenuBarBlur();
      pushDockUpdate(true);
      pushMenuBarUpdate();
    } catch (e) {}
  }
}

function importLocalLiveWallpaperPaths(filePaths) {
  if (!liveWall) return { ok: false, error: '动态壁纸模块未就绪' };
  const existing = Array.isArray(cfg.liveWallpaper && cfg.liveWallpaper.customItems)
    ? cfg.liveWallpaper.customItems
    : [];
  const { items, added } = liveWall.mergeCustomPaths(filePaths, existing);
  if (!added.length) return { ok: false, error: '所选文件不是受支持的视频格式（支持 MP4 / MOV / WMV / MKV 等）' };
  config.set('liveWallpaper.customItems', items);
  broadcast('config:update', cfg);
  const first = added[0];
  const playRes = applyResolvedLiveWallpaperItem(first);
  return { ok: true, added, applied: Boolean(playRes && playRes.ok), error: (playRes && playRes.error) || '' };
}

function buildLiveWallpaperSubmenu() {
  const st = liveWall ? liveWall.getState() : { active: false, paused: false };
  const isManual = Boolean(st.active && Array.isArray(st.pauseReasons) && st.pauseReasons.includes('manual'));
  return {
    label: st.active ? `动态壁纸 · ${st.paused ? '已暂停' : '运行中'}` : '高清动态壁纸',
    submenu: [
      {
        label: isManual ? '继续播放动态壁纸' : '暂停动态壁纸',
        enabled: Boolean(st.active),
        click: () => {
          if (!liveWall || !liveWall.getState().active) return;
          liveWall.setPauseReason('manual', !isManual);
          showOsdToast(!isManual ? '动态壁纸已暂停' : '动态壁纸已继续播放', 'check', 1400);
        },
      },
      {
        label: '切换下一张动态壁纸',
        click: () => { switchToNextLiveWallpaper(false); },
      },
      {
        label: '停止动态壁纸（恢复静态桌面）',
        enabled: Boolean(st.active),
        click: () => {
          stopLiveWallpaperAndPersist();
          lpWallCache = { key: '', dataUrl: '' };
          setTimeout(prewarmLaunchpadWallSlice, 400);
          showOsdToast('已停止动态壁纸', 'check', 1500);
        },
      },
      { type: 'separator' },
      { label: '打开高清动态壁纸库…', click: () => openSettings('wallpapers') },
    ],
  };
}

function effectiveWallpaperImagePath() {
  try {
    if (liveWall) {
      const st = liveWall.getState();
      if (st && st.active && st.activeThumb && fs.existsSync(st.activeThumb)) {
        return st.activeThumb;
      }
    }
  } catch (e) {}
  return native.getWallpaper();
}

function isOnBatteryForLiveWall() {
  try {
    if (powerMonitor && typeof powerMonitor.isOnBatteryPower === 'function') {
      return Boolean(powerMonitor.isOnBatteryPower());
    }
  } catch (e) {}
  try {
    const b = native.getBatteryStatus();
    if (b && b.hasBattery) return !b.charging;
  } catch (e) {}
  return false;
}

function syncLiveWallpaperPolicies() {
  if (!liveWall) return;
  const lw = (cfg && cfg.liveWallpaper) || {};
  liveWall.updateSettings(getLiveWallPlayOpts());
  liveWall.setPauseReason('fullscreen', Boolean(fullscreenActive) && lw.pauseOnFullscreen !== false);
  liveWall.setPauseReason('battery', isOnBatteryForLiveWall() && lw.pauseOnBattery !== false);
  if (lw.pauseOnMaximized === false) {
    liveWall.setPauseReason('maximized', false);
  }
}

function syncLiveWallpaperMaximizedPause(hwnd, cls, monInfo) {
  if (!liveWall) return;
  const st = liveWall.getState();
  if (!st || !st.active) return;
  const lw = (cfg && cfg.liveWallpaper) || {};
  if (lw.pauseOnMaximized === false) {
    liveWall.setPauseReason('maximized', false);
    return;
  }
  if (!hwnd || cls === 'WorkerW' || cls === 'Progman' || cls === 'Shell_TrayWnd' || cls === 'Shell_SecondaryTrayWnd') {
    liveWall.setPauseReason('maximized', false);
    return;
  }
  let zoomed = false;
  try {
    zoomed = Boolean(native.fn.IsZoomed(hwnd)) && native.isWindowOnPrimaryMonitor(hwnd, monInfo);
  } catch (e) {}
  liveWall.setPauseReason('maximized', zoomed);
}

function stopLiveWallpaperAndPersist() {
  if (liveWallSlideshowTimer) {
    clearInterval(liveWallSlideshowTimer);
    liveWallSlideshowTimer = null;
  }
  if (liveWall) liveWall.stop(false);
  if (cfg && cfg.liveWallpaper && cfg.liveWallpaper.enabled) {
    config.set('liveWallpaper.enabled', false);
    broadcast('config:update', cfg);
  }
}

function restoreSavedLiveWallpaper() {
  if (isCleaningUp || !liveWall || !cfg || !cfg.liveWallpaper) return;
  const lw = cfg.liveWallpaper;
  if (lw.dayNightEnabled) {
    checkLiveWallpaperDayNight(true).catch(() => {});
    return;
  }
  if (!lw.enabled) return;
  const id = String(lw.activeId || '');
  let filePath = String(lw.activeFile || '');
  let thumbPath = '';
  let name = '';

  const builtin = id ? liveWall.getCatalogItem(id) : null;
  if (builtin) {
    if (!filePath || !fs.existsSync(filePath)) filePath = liveWall.getCachedVideoPath(builtin.id);
    thumbPath = liveWall.getThumbPathForBuiltin(builtin.id);
    name = builtin.name;
  } else {
    const custom = Array.isArray(lw.customItems) ? lw.customItems.find((x) => x && x.id === id) : null;
    if (custom) {
      if (!filePath || !fs.existsSync(filePath)) filePath = String(custom.filePath || '');
      thumbPath = String(custom.thumbPath || '');
      name = String(custom.name || '');
    }
  }

  if (!filePath || !fs.existsSync(filePath)) {
    config.set('liveWallpaper.enabled', false);
    return;
  }
  const r = liveWall.playFile({
    ...getLiveWallPlayOpts(),
    id,
    name,
    filePath,
    thumbPath: thumbPath && fs.existsSync(thumbPath) ? thumbPath : '',
  });
  if (r && r.ok) {
    syncLiveWallpaperPolicies();
    syncLiveWallpaperSlideshow();
    lpWallCache = { key: '', dataUrl: '' };
    setTimeout(prewarmLaunchpadWallSlice, 1200);
  }
}

// ---------- Hot Corners Engine ----------
function runHotCornerAction(action) {
  switch (action) {
    case 'launchpad': toggleLaunchpad(); break;
    case 'stagewall': toggleStageWall(); break;
    case 'desktop': native.winKey('D'); break;
    case 'taskview': native.winKey(native.VK.TAB); break;
    case 'controlcenter': toggleControlCenter(); break;
    case 'lock': executeCommand('lock'); break;
  }
}

function checkHotCorners(pt, disp) {
  if (!cfg || !cfg.hotCorners || !cfg.hotCorners.enabled || fullscreenActive) {
    hotCornerHold = { id: null, since: 0, fired: false };
    return;
  }
  const hc = cfg.hotCorners;
  const tol = 6;
  let corner = null;
  if (pt.x <= disp.x + tol && pt.y <= disp.y + tol) corner = 'topLeft';
  else if (pt.x >= disp.x + disp.width - 1 - tol && pt.y <= disp.y + tol) corner = 'topRight';
  else if (pt.x <= disp.x + tol && pt.y >= disp.y + disp.height - 1 - tol) corner = 'bottomLeft';
  else if (pt.x >= disp.x + disp.width - 1 - tol && pt.y >= disp.y + disp.height - 1 - tol) corner = 'bottomRight';

  if (corner) {
    const action = hc[corner];
    if (!action || action === 'none') return;
    if (hotCornerHold.id !== corner) {
      hotCornerHold = { id: corner, since: Date.now(), fired: false };
    } else if (!hotCornerHold.fired && Date.now() - hotCornerHold.since >= 220) {
      hotCornerHold.fired = true;
      runHotCornerAction(action);
    }
  } else if (hotCornerHold.id) {
    // Re-arm only after moving > 52px away from all corners
    const farX = pt.x > disp.x + 52 && pt.x < disp.x + disp.width - 52;
    const farY = pt.y > disp.y + 52 && pt.y < disp.y + disp.height - 52;
    if (farX || farY) hotCornerHold = { id: null, since: 0, fired: false };
  }
}

// ---------- Core Shell Windows (created at boot) ----------
function createMenuBar() {
  const b = primaryDisplay().bounds;
  menubarReady = false;
  menubarWin = bindTransparentAlpha(new BrowserWindow({
    x: b.x, y: b.y, width: b.width, height: 36,
    minHeight: 24, maxHeight: 40, thickFrame: false,
    frame: false, transparent: true, resizable: false, movable: false,
    minimizable: false, maximizable: false, skipTaskbar: true,
    alwaysOnTop: true, hasShadow: false, show: false,
    webPreferences: SHELL_WEB_PREFS,
  }));
  try { menubarWin.setContentProtection(false); } catch (e) {}
  attachAppBarCallbackHook(menubarWin);
  menubarWin.loadFile(UI('menubar.html'));
  const snapMenuBar = createBoundedSnapper(() => {
    if (fullscreenActive || !targetMenuBarPhys || targetMenuBarDipY === null || !menubarWin || menubarWin.isDestroyed() || !menubarWin.isVisible()) return;
    const cur = menubarWin.getBounds();
    if (Math.abs(cur.y - targetMenuBarDipY) > 1 || Math.abs(cur.height - targetMenuBarDipH) > 1) {
      native.setExactBounds(native.hwndOf(menubarWin), targetMenuBarPhys.x, targetMenuBarPhys.y, targetMenuBarPhys.w, targetMenuBarPhys.h);
    }
  });
  menubarWin.on('move', snapMenuBar);
  menubarWin.on('resize', snapMenuBar);
  // Guarantee clicking MenuBar NEVER covers Dynamic Island Z-order!
  menubarWin.on('focus', () => {
    if (!fullscreenActive && islandWin && !islandWin.isDestroyed() && islandWin.isVisible()) {
      islandWin.setAlwaysOnTop(true, 'screen-saver');
      native.keepOnTop(native.hwndOf(islandWin));
    }
  });
  const markMenuBarReady = () => {
    if (menubarReady) return;
    menubarReady = true;
    layoutShellWindows();
    if (menubarReady && dockReady && bootStageTrigger) bootStageTrigger();
  };
  menubarWin.once('ready-to-show', markMenuBarReady);
  menubarWin.webContents.once('did-finish-load', markMenuBarReady);
  setTimeout(markMenuBarReady, 450);
}

function createDock() {
  const b = primaryDisplay().bounds;
  const initDockH = currentDockWinHeight();
  targetDockDipH = initDockH;
  dockReady = false;
  dockIgnoringMouse = false;
  dockWin = bindTransparentAlpha(new BrowserWindow({
    x: b.x, y: b.y + b.height - initDockH, width: b.width, height: initDockH,
    frame: false, transparent: true, thickFrame: false, resizable: false, movable: false,
    minimizable: false, maximizable: false, skipTaskbar: true,
    alwaysOnTop: true, hasShadow: false, show: false,
    webPreferences: SHELL_WEB_PREFS,
  }));
  try { dockWin.setContentProtection(false); } catch (e) {}
  attachAppBarCallbackHook(dockWin);
  dockWin.loadFile(UI('dock.html'));
  // Self-recover if the Dock renderer ever stalls so mouse clicks near bottom edge never freeze!
  // (Shared renderer crashes are handled atomically by app.on('render-process-gone') -> recoverFromRendererCrash)
  dockWin.on('unresponsive', () => {
    logger.warn('dock', 'dock window unresponsive');
    dockMouseInside = false;
    dockInAura = false;
    dockHitRect = null;
    lastDockCursorX = -9999;
    lastDockCursorY = -9999;
    dockIgnoringMouse = true;
    try { if (dockWin && !dockWin.isDestroyed()) dockWin.setIgnoreMouseEvents(true); } catch (e) {}
    try { if (dockWin && !dockWin.isDestroyed()) dockWin.webContents.invalidate(); } catch (e) {}
    rendererWatchdog();
  });
  // Defer setIgnoreMouseEvents(true) until AFTER first visible show in layoutShellWindows() so
  // Windows WS_EX_LAYERED | WS_EX_TRANSPARENT never prevents initial UpdateLayeredWindow commit!
  // Guard: if Windows SPI_SETWORKAREA ever shoves Dock upward out of the bottom edge, snap it right back!
  const snapDock = createBoundedSnapper(() => {
    if (fullscreenActive || dockNudging || !targetDockPhys || targetDockDipY === null || !dockWin || dockWin.isDestroyed() || !dockWin.isVisible()) return;
    const cur = dockWin.getBounds();
    if (Math.abs(cur.y - targetDockDipY) > 2) {
      native.setExactBounds(native.hwndOf(dockWin), targetDockPhys.x, targetDockPhys.y, targetDockPhys.w, targetDockPhys.h);
      cachedDockBounds = { x: primaryDisplay().bounds.x, y: targetDockDipY, width: primaryDisplay().bounds.width, height: targetDockDipH || currentDockWinHeight() };
    }
  });
  dockWin.on('move', snapDock);
  const markDockReady = () => {
    if (dockReady) return;
    dockReady = true;
    layoutShellWindows();
    if (dockWin && !dockWin.isDestroyed()) {
      if (!isDockAutoHidingNow()) {
        dockAutoShown = true;
        try { dockWin.webContents.send('dock:visibility', true); } catch (e) {}
      } else {
        dockAutoShown = false;
        try { dockWin.webContents.send('dock:visibility', false); } catch (e) {}
      }
      if (Date.now() - lastDockStateServedAt > 150) pushDockUpdate(true);
      scheduleDockBootCheck();
    }
    if (menubarReady && dockReady && bootStageTrigger) bootStageTrigger();
  };
  dockWin.webContents.once('did-finish-load', markDockReady);
  dockWin.once('ready-to-show', markDockReady);
  // Failsafe: never stay hidden if Chromium --process-per-site delays ready-to-show on a transparent window
  setTimeout(markDockReady, 450);
}

function notifyMenuBarPopover(id, open) {
  if (menubarWin && !menubarWin.isDestroyed()) {
    try { menubarWin.webContents.send('menubar:popover', { id, open: Boolean(open) }); } catch (e) {}
  }
}

function bindBlurDismiss(win, guardFn = null) {
  win.on('blur', () => {
    if (guardFn && !guardFn()) return;
    if (win && !win.isDestroyed() && win.isVisible()) {
      win._blurHiddenAt = Date.now();
      win.hide();
    }
  });
  return win;
}

function wasBlurHiddenRecently(win, ms = 280) {
  if (!win || win.isDestroyed() || !win._blurHiddenAt) return false;
  if (Date.now() - win._blurHiddenAt < ms) {
    win._blurHiddenAt = 0;
    return true;
  }
  return false;
}

function cancelPendingShow(win) {
  if (win && !win.isDestroyed()) win._pendingShow = null;
}

// ---------- Warm Popover Windows (tiered 35s/45s warm TTL: 0ms back-to-back reopen, rapid RAM release when idle!) ----------
function ensureWindow(current, createFn, onReadyShow, reapMs = 45000, menuBarKey = '') {
  const effectiveReapMs = reapMs > 0 ? Math.min(Math.max(reapMs, 25000), 90000) : 0;
  if (current && !current.isDestroyed()) {
    if (current._reapTimer) { clearTimeout(current._reapTimer); current._reapTimer = null; }
    if (current._loaded) {
      onReadyShow(current);
    } else {
      // Window still loading from first open: replace pending callback instead of showing blank/dropped IPC!
      current._pendingShow = onReadyShow;
    }
    return current;
  }
  const win = bindTransparentAlpha(createFn());
  win._loaded = false;
  win._pendingShow = onReadyShow;
  if (menuBarKey) {
    win.on('show', () => notifyMenuBarPopover(menuBarKey, true));
    win.on('hide', () => notifyMenuBarPopover(menuBarKey, false));
    win.on('closed', () => notifyMenuBarPopover(menuBarKey, false));
  }
  if (effectiveReapMs > 0) {
    win.on('hide', () => {
      if (win._reapTimer) clearTimeout(win._reapTimer);
      win._reapTimer = setTimeout(() => {
        if (!win.isDestroyed() && !win.isVisible()) {
          win.destroy();
          // Light JS GC only (NEVER K32EmptyWorkingSet during active use -> eliminates post-popover page-fault stutter!)
          if (!dockMouseInside && !islandMouseInside && !dockInAura) {
            scheduleMemoryTrim(650, false);
          }
        }
      }, effectiveReapMs);
    });
    win.on('show', () => {
      if (win._reapTimer) { clearTimeout(win._reapTimer); win._reapTimer = null; }
      if (win._shownOnce) {
        try { win.webContents.send('popover:animate'); } catch (e) {}
      }
      win._shownOnce = true;
    });
    win.on('closed', () => {
      if (win._reapTimer) { clearTimeout(win._reapTimer); win._reapTimer = null; }
    });
  }
  // Wait for did-finish-load so renderer IPC listeners are guaranteed registered on first open
  win.webContents.once('did-finish-load', () => {
    if (win.isDestroyed()) return;
    win._loaded = true;
    const cb = win._pendingShow;
    win._pendingShow = null;
    if (cb) {
      cb(win);
    } else if (effectiveReapMs > 0 && !win.isVisible()) {
      // If first show was cancelled mid-load (e.g. swept off Dock preview), arm reap timer so the hidden window never leaks!
      if (win._reapTimer) clearTimeout(win._reapTimer);
      win._reapTimer = setTimeout(() => {
        if (!win.isDestroyed() && !win.isVisible()) {
          win.destroy();
          if (!dockMouseInside && !islandMouseInside && !dockInAura) scheduleMemoryTrim(650, false);
        }
      }, effectiveReapMs);
    }
  });
  return win;
}

function toggleControlCenter(anchorRightX) {
  const now = Date.now();
  if (now - lastCCToggle < 220) return;
  lastCCToggle = now;
  if (wasBlurHiddenRecently(controlCenterWin)) return;
  if (controlCenterWin && !controlCenterWin.isDestroyed() && controlCenterWin.isVisible()) {
    controlCenterWin.hide();
    return;
  }
  const b = primaryDisplay().bounds;
  const topY = b.y + (isSplitMenuBar() ? 40 : 34);
  const w = 340, h = Math.min(726, Math.max(360, b.height - topY - 12));
  let x = anchorRightX ? b.x + anchorRightX - w : b.x + b.width - w - 10;
  x = Math.max(b.x + 8, Math.min(b.x + b.width - w - 8, x));

  controlCenterWin = ensureWindow(controlCenterWin, () => {
    const win = new BrowserWindow({
      x: Math.round(x), y: topY, width: w, height: h,
      frame: false, transparent: true, thickFrame: false,
      resizable: false, movable: false, skipTaskbar: true,
      alwaysOnTop: true, hasShadow: false, show: false,
      webPreferences: LEAN_WEB_PREFS,
    });
    win.loadFile(UI('control-center.html'));
    return bindBlurDismiss(win);
  }, (win) => {
    win.setBounds({ x: Math.round(x), y: topY, width: w, height: h });
    win.setAlwaysOnTop(true, 'screen-saver');
    win.show();
    win.focus();
  }, 45000, 'cc');
}

function toggleSoundPop(anchorRightX) {
  const now = Date.now();
  if (now - lastSoundToggle < 220) return;
  lastSoundToggle = now;
  if (wasBlurHiddenRecently(soundPopWin)) return;
  if (soundPopWin && !soundPopWin.isDestroyed() && soundPopWin.isVisible()) {
    soundPopWin.hide();
    return;
  }
  const b = primaryDisplay().bounds;
  const topY = b.y + (isSplitMenuBar() ? 40 : 34);
  const w = 332, h = 390;
  let x = anchorRightX ? b.x + anchorRightX - w + 28 : b.x + b.width - w - 60;
  x = Math.max(b.x + 8, Math.min(b.x + b.width - w - 8, x));

  soundPopWin = ensureWindow(soundPopWin, () => {
    const win = new BrowserWindow({
      x: Math.round(x), y: topY, width: w, height: h,
      frame: false, transparent: true, thickFrame: false,
      resizable: false, movable: false, skipTaskbar: true,
      alwaysOnTop: true, hasShadow: false, show: false,
      webPreferences: LEAN_WEB_PREFS,
    });
    win.loadFile(UI('sound.html'));
    return bindBlurDismiss(win);
  }, (win) => {
    win.setBounds({ x: Math.round(x), y: topY, width: w, height: Math.min(b.height - topY - 24, win.getBounds().height || h) });
    win.setAlwaysOnTop(true, 'screen-saver');
    win.show();
    win.focus();
    win.webContents.send('sound:open', { themeDark: isDark() });
  }, 45000, 'sound');
}

function enrichTrayItems(list) {
  const missing = [];
  const enriched = (list || []).map((it) => {
    let icon = it.icon || '';
    // Upgrade blurry 16px or missing live tray icons with our crisp high-DPI icon-extractor cache!
    if (it.path && (!icon || it.iconSmall)) {
      const cached = icons.peek(it.path);
      if (cached && cached.icon) icon = cached.icon;
      else missing.push(it.path);
    }
    return { ...it, icon };
  });
  if (missing.length) {
    icons.getMany([...new Set(missing)]).catch(() => {});
  }
  enriched.sort((a, b) => {
    if (Boolean(a.hasWindow) !== Boolean(b.hasWindow)) return a.hasWindow ? -1 : 1;
    return String(a.title || '').localeCompare(String(b.title || ''), 'zh-CN');
  });
  return enriched;
}

function endTrayMenuWatch(restoreFocus = false) {
  const st = trayMenuState;
  trayMenuState = null;
  if (st && st.timer) clearInterval(st.timer);
  if (trayPopWin && !trayPopWin.isDestroyed()) {
    try { trayPopWin.webContents.send('tray:menuState', { open: false }); } catch (e) {}
    if (restoreFocus && trayPopWin.isVisible()) {
      trayPopWin.setAlwaysOnTop(true, 'screen-saver');
      trayPopWin.focus();
    }
  }
}

function startTrayMenuWatch(targetPid, itemHwnd, preClickFgHwnd, preVisibleHwnds = null) {
  if (trayMenuState && trayMenuState.timer) clearInterval(trayMenuState.timer);
  const initBtn = native.pollMouseButtons(); // prime & clear latched GetAsyncKeyState bit 0
  const st = {
    pid: Number(targetPid) || 0,
    itemHwnd: Number(itemHwnd) || 0,
    preFg: Number(preClickFgHwnd) || 0,
    preVisible: preVisibleHwnds instanceof Set ? preVisibleHwnds : new Set(),
    startedAt: Date.now(),
    seenMenu: false,
    closedAt: 0,
    lastMenus: [],
    prevMouseDown: initBtn.down,
    outsideClickAt: 0,
    outsideClickInPop: null,
    wasOutsideClick: false,
    timer: null,
  };
  trayMenuState = st;

  const ptInDipRect = (pt, r, pad = 10) => Boolean(r) && pt.x >= r.x - pad && pt.x <= r.x + r.width + pad && pt.y >= r.y - pad && pt.y <= r.y + r.height + pad;
  const ptInAnyPhysRect = (physPt, menus, pad = 12) => Boolean(physPt && menus && menus.length) && menus.some((m) => {
    const rc = m && m.rect;
    return Boolean(rc)
      && physPt.x >= rc.left - pad && physPt.x <= rc.right + pad
      && physPt.y >= rc.top - pad && physPt.y <= rc.bottom + pad;
  });

  st.timer = setInterval(() => {
    if (trayMenuState !== st) { clearInterval(st.timer); return; }
    if (!trayPopWin || trayPopWin.isDestroyed() || !trayPopWin.isVisible()) {
      endTrayMenuWatch(false);
      return;
    }
    const now = Date.now();
    const elapsed = now - st.startedAt;
    const disp = primaryDisplay();
    const sf = disp.scaleFactor || 1;

    const pt = screen.getCursorScreenPoint();
    let physPt = { x: Math.round(pt.x * sf), y: Math.round(pt.y * sf) };
    try { physPt = screen.dipToScreenPoint(pt); } catch (e) {}

    const btn = native.pollMouseButtons();
    const freshClick = elapsed > 180 && ((btn.down && !st.prevMouseDown) || (btn.pressed && !st.prevMouseDown));
    st.prevMouseDown = btn.down;

    // Collect all open Win32 #32768 menus (including cascading submenus) or newly opened custom popup menus
    let activeMenus = native.getNativePopupMenus();
    if (!activeMenus.length && st.pid) {
      const visWins = native.listVisiblePidWindows(st.pid);
      activeMenus = visWins.filter((w) => {
        if (st.preVisible.has(w.hwnd)) return false;
        const ww = w.rect.right - w.rect.left;
        const hh = w.rect.bottom - w.rect.top;
        return ww >= 50 * sf && ww < 620 * sf && hh >= 28 * sf && hh < 760 * sf;
      });
    }

    if (activeMenus.length) {
      st.seenMenu = true;
      st.closedAt = 0;
      st.lastMenus = activeMenus;

      if (freshClick) {
        const inMenu = ptInAnyPhysRect(physPt, activeMenus, 10);
        if (!inMenu) {
          st.outsideClickAt = now;
          st.wasOutsideClick = true;
          st.outsideClickInPop = ptInDipRect(pt, trayPopWin.getBounds(), 4);
        }
      }
      // Fail-safe: if user clicked outside the menu and 70ms later a stubborn menu STILL hasn't closed, dismiss it!
      if (st.outsideClickAt && (now - st.outsideClickAt >= 70)) {
        st.outsideClickAt = 0;
        native.dismissNativeMenus(activeMenus, st.itemHwnd);
      }
      return;
    }

    // No menu currently visible
    if (!st.seenMenu && elapsed < 650) return;
    if (st.seenMenu) {
      if (!st.closedAt) { st.closedAt = now; return; }
      if (now - st.closedAt < 60) return; // tiny debounce for submenu transition
    }

    // Menu has closed: decide cleanly whether to hide or keep trayPopWin open
    if (st.wasOutsideClick && st.outsideClickInPop === false) {
      endTrayMenuWatch(false);
      if (trayPopWin && !trayPopWin.isDestroyed() && trayPopWin.isVisible()) trayPopWin.hide();
      return;
    }

    const fg = native.foreground();
    const self = selfPids();
    const newAppOpened = Boolean(
      fg && fg.visible && fg.hwnd && fg.hwnd !== st.preFg
      && !self.has(fg.pid) && !self.has(fg.realPid)
      && fg.cls !== 'Shell_TrayWnd' && fg.cls !== 'Shell_SecondaryTrayWnd'
      && fg.cls !== 'Progman' && fg.cls !== 'WorkerW'
      && fg.rect && (fg.rect.right - fg.rect.left) >= 260 * sf && (fg.rect.bottom - fg.rect.top) >= 140 * sf
    );
    if (newAppOpened) {
      endTrayMenuWatch(false);
      if (trayPopWin && !trayPopWin.isDestroyed() && trayPopWin.isVisible()) trayPopWin.hide();
      return;
    }

    const inPop = ptInDipRect(pt, trayPopWin.getBounds(), 6);
    const inLastMenu = ptInAnyPhysRect(physPt, st.lastMenus, 16);

    if (inPop || (st.seenMenu && inLastMenu && !st.wasOutsideClick)) {
      // User dismissed with Esc, clicked blank area inside popover, or clicked an in-menu toggle/quit action:
      // keep Running Apps open, restore topmost + focus, and refresh list!
      endTrayMenuWatch(true);
      setTimeout(() => {
        if (trayPopWin && !trayPopWin.isDestroyed() && trayPopWin.isVisible()) {
          trayPopWin.webContents.send('tray:open', {
            themeDark: isDark(),
            viewMode: (cfg && cfg.tray && cfg.tray.viewMode) || 'list',
          });
        }
      }, 280);
    } else {
      // User clicked outside both popover and context menu -> dismiss cleanly
      endTrayMenuWatch(false);
      if (trayPopWin && !trayPopWin.isDestroyed() && trayPopWin.isVisible()) trayPopWin.hide();
    }
  }, 40);
}

function toggleTrayPop(anchorRightX) {
  const now = Date.now();
  if (now - lastTrayPopToggle < 220) return;
  lastTrayPopToggle = now;
  if (wasBlurHiddenRecently(trayPopWin)) return;
  if (trayPopWin && !trayPopWin.isDestroyed() && trayPopWin.isVisible()) {
    endTrayMenuWatch(false);
    trayPopWin.hide();
    return;
  }
  const b = primaryDisplay().bounds;
  const topY = b.y + (isSplitMenuBar() ? 40 : 34);
  const w = 368, h = 280;
  let x = anchorRightX ? b.x + anchorRightX - w / 2 : b.x + b.width - w - 120;
  x = Math.max(b.x + 8, Math.min(b.x + b.width - w - 8, x));
  const cachedItems = enrichTrayItems(traybridge.peekTrayIcons().items);
  const viewMode = (cfg && cfg.tray && cfg.tray.viewMode) || 'list';

  trayPopWin = ensureWindow(trayPopWin, () => {
    const win = new BrowserWindow({
      x: Math.round(x), y: topY, width: w, height: h,
      frame: false, transparent: true, thickFrame: false,
      resizable: false, movable: false, skipTaskbar: true,
      alwaysOnTop: true, hasShadow: false, show: false,
      webPreferences: LEAN_WEB_PREFS,
    });
    win.loadFile(UI('traypop.html'));
    bindBlurDismiss(win, () => !trayMenuState); // Never auto-collapse while native right-click context menu is active!
    win.on('focus', () => {
      if (trayMenuState && Date.now() - trayMenuState.startedAt > 200) {
        const st = trayMenuState;
        const stuck = native.getNativePopupMenus();
        const toDismiss = stuck.length ? stuck : (st.lastMenus || []);
        if (toDismiss.length) native.dismissNativeMenus(toDismiss, st.itemHwnd);
        endTrayMenuWatch(false);
        win.setAlwaysOnTop(true, 'screen-saver');
      }
    });
    win.on('hide', () => endTrayMenuWatch(false));
    win.on('closed', () => endTrayMenuWatch(false));
    return win;
  }, (win) => {
    win.setBounds({ x: Math.round(x), y: topY, width: w, height: win.getBounds().height || h });
    win.setAlwaysOnTop(true, 'screen-saver');
    win.show();
    win.focus();
    win.webContents.send('tray:open', { themeDark: isDark(), viewMode, cachedItems });
  }, 45000, 'tray');
}

// ---------- Dock Live Window Preview Popover (macOS Expose / HyperDock style) ----------
// Uses out-of-process sysctrl.captureThumbs (Win32 PrintWindow PW_RENDERFULLCONTENT on a dedicated
// background worker thread) instead of Electron desktopCapturer.getSources() — eliminates 3-8s
// Chromium UI/Viz main-thread stalls when hovering Dock icons!
const winThumbCache = new Map(); // hwnd -> { at, url }
const THUMB_TTL_MS = 4500;
let thumbCaptureInFlight = null;
let lastThumbCaptureAt = 0;
async function captureWindowThumbs(windows) {
  const nonMin = (windows || []).filter((w) => w && !w.minimized && w.hwnd);
  if (!nonMin.length) return {};
  const now = Date.now();
  const out = {};
  const need = [];
  for (const w of nonMin) {
    const hit = winThumbCache.get(String(w.hwnd));
    if (hit && now - hit.at < THUMB_TTL_MS) out[String(w.hwnd)] = hit.url;
    else need.push(w);
  }
  if (!need.length) return out;
  if (typeof sysctrl.captureThumbs !== 'function') return out;
  // Single-flight + short cooldown coalesces rapid sweeps across running Dock icons
  if (!thumbCaptureInFlight && (now - lastThumbCaptureAt >= 180)) {
    lastThumbCaptureAt = now;
    const reqHwnds = need.slice(0, 4).map((w) => w.hwnd);
    thumbCaptureInFlight = sysctrl.captureThumbs(reqHwnds, { width: 256, height: 160, timeoutMs: 900 })
      .then((thumbs) => {
        if (thumbs && typeof thumbs === 'object') {
          const ts = Date.now();
          dockMetrics.pruneTtlMap(winThumbCache, THUMB_TTL_MS * 2, 24, ts);
          for (const [k, url] of Object.entries(thumbs)) {
            if (typeof url === 'string' && url.startsWith('data:image/')) {
              winThumbCache.set(String(k), { at: ts, url });
            }
          }
          dockMetrics.pruneTtlMap(winThumbCache, THUMB_TTL_MS * 2, 24, ts);
        }
        return thumbs || {};
      })
      .catch(() => ({}))
      .finally(() => { thumbCaptureInFlight = null; });
  }
  try {
    if (thumbCaptureInFlight) await thumbCaptureInFlight;
    const ts = Date.now();
    for (const w of need) {
      const k = String(w.hwnd);
      const hit = winThumbCache.get(k);
      if (hit && ts - hit.at < THUMB_TTL_MS) out[k] = hit.url;
    }
  } catch (e) {}
  return out;
}

function hideDockPreview(immediate = false) {
  clearTimeout(dockPreviewHideTimer);
  const doHide = () => {
    const hadPreview = Boolean(lastDockPreviewUid || (dockPreviewWin && !dockPreviewWin.isDestroyed() && (dockPreviewWin.isVisible() || dockPreviewWin._pendingShow)));
    lastDockPreviewUid = '';
    lastDockPreviewSig = '';
    cancelPendingShow(dockPreviewWin);
    if (dockPreviewWin && !dockPreviewWin.isDestroyed()) {
      if (dockPreviewWin.isVisible()) dockPreviewWin.hide();
      if (hadPreview) {
        try { dockPreviewWin.webContents.send('dockPreview:closed'); } catch (e) {}
      }
    }
    if (hadPreview && dockWin && !dockWin.isDestroyed()) {
      try { dockWin.webContents.send('dockPreview:closed'); } catch (e) {}
    }
  };
  if (immediate) {
    dockPreviewHovered = false;
    doHide();
    return;
  }
  dockPreviewHideTimer = setTimeout(() => {
    if (dockPreviewHovered) return;
    doHide();
  }, 210);
}

function showDockPreview(info) {
  if (!info || !Array.isArray(info.windows) || !info.windows.length || fullscreenActive) {
    hideDockPreview(true);
    return;
  }
  clearTimeout(dockPreviewHideTimer);
  const activeHwndNow = info.activeHwnd || lastNonSelfHwnd;
  const sig = `${info.uid || ''}|${activeHwndNow}|${info.windows.map((ww) => `${ww.hwnd}:${ww.minimized ? 1 : 0}:${(ww.title || '').slice(0, 32)}`).join(',')}`;
  if (dockPreviewWin && !dockPreviewWin.isDestroyed() && dockPreviewWin.isVisible() && lastDockPreviewUid && info.uid && lastDockPreviewUid === info.uid && sig === lastDockPreviewSig) {
    // Re-entered the exact unchanged icon whose preview card is already visible: cancel pending hide with zero DOM flicker!
    return;
  }
  lastDockPreviewUid = info.uid || '';
  lastDockPreviewSig = sig;
  const disp = primaryDisplay();
  const b = disp.bounds;
  const wa = disp.workArea;
  const count = Math.min(4, Math.max(1, info.windows.length));
  const w = Math.min(b.width - 28, Math.max(296, count * 214 + 60));
  const h = 226;
  const bottomBase = effectiveTaskbarVisible() ? Math.min(b.y + b.height, wa.y + wa.height) : (b.y + b.height);
  const bottomOff = Math.max(0, Math.min(20, Number((cfg && cfg.dock && cfg.dock.bottomOffset) ?? 6)));
  const usesMag = Boolean(cfg && cfg.dock && cfg.dock.magnify && (cfg.dock.hoverStyle === 'wave' || cfg.dock.hoverStyle === 'pop'));
  const dockTopClear = usesMag
    ? Math.max((cfg.dock.iconSize || 50) + 26 + bottomOff, (cfg.dock.magnifySize || 84) + 18 + bottomOff)
    : ((cfg && cfg.dock && cfg.dock.iconSize) || 50) + 26 + bottomOff;
  const y = Math.max(b.y + 42, Math.round(bottomBase - dockTopClear - h + 6));
  let x = info.anchorX ? b.x + info.anchorX - w / 2 : b.x + (b.width - w) / 2;
  x = Math.max(b.x + 12, Math.min(b.x + b.width - w - 12, Math.round(x)));

  const seq = ++dockPreviewReqSeq;
  const payload = {
    uid: info.uid,
    kind: info.kind,
    name: info.name,
    icon: info.icon || null,
    path: info.path || '',
    raw: info.raw || null,
    windows: info.windows.map((ww) => {
      const hit = winThumbCache.get(String(ww.hwnd));
      return { ...ww, thumb: (hit && Date.now() - hit.at < THUMB_TTL_MS) ? hit.url : null };
    }),
    activeHwnd: info.activeHwnd || lastNonSelfHwnd,
    themeDark: isDark(),
  };

  dockPreviewWin = ensureWindow(dockPreviewWin, () => {
    const win = new BrowserWindow({
      x, y, width: w, height: h,
      frame: false, transparent: true, thickFrame: false,
      resizable: false, movable: false, focusable: false,
      skipTaskbar: true, alwaysOnTop: true, hasShadow: false, show: false,
      webPreferences: LEAN_WEB_PREFS,
    });
    win.loadFile(UI('dock-preview.html'));
    win.on('closed', () => {
      winThumbCache.clear();
      lastDockPreviewUid = '';
      lastDockPreviewSig = '';
      dockPreviewHovered = false;
    });
    return win;
  }, (win) => {
    const wasVis = win.isVisible();
    const curB = win.getBounds();
    if (!curB || curB.x !== x || curB.y !== y || curB.width !== w || curB.height !== h) {
      win.setBounds({ x, y, width: w, height: h });
    }
    if (!wasVis) {
      win.setAlwaysOnTop(true, 'screen-saver');
      win.showInactive();
    }
    win.webContents.send('dockPreview:show', payload);
    captureWindowThumbs(info.windows).then((thumbs) => {
      if (seq !== dockPreviewReqSeq) return;
      if (!dockPreviewWin || dockPreviewWin.isDestroyed() || !dockPreviewWin.isVisible()) return;
      if (Object.keys(thumbs).length) dockPreviewWin.webContents.send('dockPreview:thumbs', thumbs);
    }).catch(() => {});
  }, 35000);
}

function toggleCalendar(anchorRightX) {
  const now = Date.now();
  if (now - lastCalToggle < 220) return;
  lastCalToggle = now;
  if (wasBlurHiddenRecently(calendarWin)) return;
  if (calendarWin && !calendarWin.isDestroyed() && calendarWin.isVisible()) {
    calendarWin.hide();
    return;
  }
  const b = primaryDisplay().bounds;
  const topY = b.y + (isSplitMenuBar() ? 40 : 34);
  const w = 324;
  const h = (cfg && cfg.calendar && cfg.calendar.showLunar) ? 454 : 398;
  let x = anchorRightX ? b.x + anchorRightX - w : b.x + b.width - w - 10;
  x = Math.max(b.x + 8, Math.min(b.x + b.width - w - 8, x));

  calendarWin = ensureWindow(calendarWin, () => {
    const win = new BrowserWindow({
      x: Math.round(x), y: topY, width: w, height: h,
      frame: false, transparent: true, thickFrame: false,
      resizable: false, movable: false, skipTaskbar: true,
      alwaysOnTop: true, hasShadow: false, show: false,
      webPreferences: LEAN_WEB_PREFS,
    });
    win.loadFile(UI('calendar.html'));
    return bindBlurDismiss(win);
  }, (win) => {
    win.setBounds({ x: Math.round(x), y: topY, width: w, height: h });
    win.setAlwaysOnTop(true, 'screen-saver');
    win.show();
    win.focus();
    win.webContents.send('calendar:open', {
      themeDark: isDark(),
      showLunar: Boolean(cfg && cfg.calendar && cfg.calendar.showLunar),
    });
  }, 45000, 'calendar');
}

function toggleDownloadsStack(anchorCenterX) {
  const now = Date.now();
  if (now - lastDLToggle < 220) return;
  lastDLToggle = now;
  if (wasBlurHiddenRecently(downloadsWin)) return;
  if (downloadsWin && !downloadsWin.isDestroyed() && downloadsWin.isVisible()) {
    downloadsWin.hide();
    return;
  }
  const disp = primaryDisplay();
  const b = disp.bounds;
  const wa = disp.workArea;
  const w = 380, h = 378;
  const bottomBase = effectiveTaskbarVisible() ? Math.min(b.y + b.height, wa.y + wa.height) : (b.y + b.height);
  const bottomOff = Math.max(0, Math.min(20, Number((cfg && cfg.dock && cfg.dock.bottomOffset) ?? 6)));
  const usesMag = Boolean(cfg && cfg.dock && cfg.dock.magnify && (cfg.dock.hoverStyle === 'wave' || cfg.dock.hoverStyle === 'pop'));
  const dockTopClear = usesMag
    ? Math.max((cfg.dock.iconSize || 50) + 32 + bottomOff, (cfg.dock.magnifySize || 84) + 18 + bottomOff)
    : ((cfg && cfg.dock && cfg.dock.iconSize) || 50) + 32 + bottomOff;
  const y = Math.max(b.y + 34, Math.round(bottomBase - dockTopClear - h));
  let x = anchorCenterX ? b.x + anchorCenterX - w / 2 : b.x + b.width - w - 20;
  x = Math.max(b.x + 10, Math.min(b.x + b.width - w - 10, x));

  downloadsWin = ensureWindow(downloadsWin, () => {
    const win = new BrowserWindow({
      x: Math.round(x), y, width: w, height: h,
      frame: false, transparent: true, thickFrame: false,
      resizable: false, movable: false, skipTaskbar: true,
      alwaysOnTop: true, hasShadow: false, show: false,
      webPreferences: LEAN_WEB_PREFS,
    });
    win.loadFile(UI('downloads.html'));
    return bindBlurDismiss(win);
  }, (win) => {
    win.setBounds({ x: Math.round(x), y, width: w, height: h });
    win.setAlwaysOnTop(true, 'screen-saver');
    win.show();
    win.focus();
  }, 45000);
}

// Pre-cropped 420px Launchpad wallpaper slice cache with async disk persistence (~0.5ms repeat boot vs 2300ms 4K decode!)
let lpWallCache = { key: '', dataUrl: '' };
let lpWallBusy = false;

function lpWallDiskCachePath() {
  try { return path.join(app.getPath('userData'), 'lp-wall-slice.json'); } catch (e) { return ''; }
}

async function computeLaunchpadWallSliceAsync(wpPath, screenW, screenH, panelX, panelY, panelW, panelH) {
  if (!wpPath || lpWallBusy) return lpWallCache.dataUrl || '';
  lpWallBusy = true;
  try {
    const st = await fs.promises.stat(wpPath).catch(() => null);
    if (!st || !st.isFile() || st.size > 14 * 1024 * 1024) return '';
    const key = `${wpPath}|${st.mtimeMs}|${screenW}x${screenH}|${panelX},${panelY},${panelW}x${panelH}`;
    if (lpWallCache.key === key && lpWallCache.dataUrl) return lpWallCache.dataUrl;
    // Fast async disk cache check (<1ms, avoids decoding 4K PNG/JPG on repeat boots!)
    const diskPath = lpWallDiskCachePath();
    if (diskPath) {
      try {
        const raw = await fs.promises.readFile(diskPath, 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && parsed.key === key && typeof parsed.dataUrl === 'string' && parsed.dataUrl.startsWith('data:image/')) {
          lpWallCache = { key, dataUrl: parsed.dataUrl };
          return parsed.dataUrl;
        }
      } catch (e) {}
    }
    const buf = await fs.promises.readFile(wpPath);
    const dataUrl = perfGuard.runPhase('getLaunchpadWallSlice', () => {
      const img = nativeImage.createFromBuffer(buf);
      if (img.isEmpty()) return '';
      const sz = img.getSize();
      if (!sz.width || !sz.height) return '';
      const scale = Math.max(screenW / sz.width, screenH / sz.height);
      const dispW = sz.width * scale;
      const dispH = sz.height * scale;
      const offX = (dispW - screenW) / 2;
      const offY = (dispH - screenH) / 2;
      const sx = Math.max(0, Math.min(sz.width - 2, Math.round((panelX + offX) / scale)));
      const sy = Math.max(0, Math.min(sz.height - 2, Math.round((panelY + offY) / scale)));
      const sw = Math.max(2, Math.min(sz.width - sx, Math.round(panelW / scale)));
      const sh = Math.max(2, Math.min(sz.height - sy, Math.round(panelH / scale)));
      const cropped = img.crop({ x: sx, y: sy, width: sw, height: sh }).resize({ width: 420 });
      return 'data:image/jpeg;base64,' + cropped.toJPEG(82).toString('base64');
    });
    if (dataUrl) {
      lpWallCache = { key, dataUrl };
      if (diskPath) {
        fs.promises.writeFile(diskPath, JSON.stringify({ key, dataUrl }), 'utf8').catch(() => {});
      }
    }
    return dataUrl;
  } catch (e) {
    return '';
  } finally {
    lpWallBusy = false;
  }
}

function getLaunchpadWallSlice(wpPath, screenW, screenH, panelX, panelY, panelW, panelH) {
  if (!wpPath) return '';
  if (lpWallCache.dataUrl && lpWallCache.key.startsWith(`${wpPath}|`)) {
    return lpWallCache.dataUrl;
  }
  computeLaunchpadWallSliceAsync(wpPath, screenW, screenH, panelX, panelY, panelW, panelH).catch(() => {});
  return '';
}

function prewarmLaunchpadWallSlice() {
  try {
    const disp = primaryDisplay();
    const b = disp.bounds;
    const wa = disp.workArea;
    const wpPath = effectiveWallpaperImagePath();
    if (!wpPath) return;
    const pad = 26;
    const panelW = Math.min(784, Math.max(580, b.width - 80));
    const panelH = Math.min(454, Math.max(360, b.height - 170));
    const w = panelW + pad * 2;
    const h = panelH + pad * 2;
    const x = Math.round(b.x + (b.width - w) / 2);
    const bottomBase = effectiveTaskbarVisible() ? Math.min(b.y + b.height, wa.y + wa.height) : (b.y + b.height);
    const bottomOff = Math.max(0, Math.min(20, Number((cfg && cfg.dock && cfg.dock.bottomOffset) ?? 6)));
    const dockReserve = isDockVisuallyShownNow() ? ((cfg.dock.iconSize || 50) + 28 + bottomOff) : 18;
    const y = Math.max(b.y + 40, Math.round(bottomBase - dockReserve - panelH - pad - 10));
    computeLaunchpadWallSliceAsync(wpPath, b.width, b.height, (x + pad) - b.x, (y + pad) - b.y, panelW, panelH).catch(() => {});
  } catch (e) {}
}

function toggleLaunchpad() {
  const now = Date.now();
  if (now - lastLaunchpadToggle < 240) return;
  lastLaunchpadToggle = now;
  if (wasBlurHiddenRecently(launchpadWin)) return;
  if (launchpadWin && !launchpadWin.isDestroyed() && launchpadWin.isVisible()) {
    launchpadWin.hide();
    return;
  }
  const disp = primaryDisplay();
  const b = disp.bounds;
  const wa = disp.workArea;
  const wpPath = effectiveWallpaperImagePath();

  // Floating macOS Tahoe Liquid-Glass Popover Launchpad positioned cleanly above the Dock
  const pad = 26;
  const panelW = Math.min(784, Math.max(580, b.width - 80));
  const panelH = Math.min(454, Math.max(360, b.height - 170));
  const w = panelW + pad * 2;
  const h = panelH + pad * 2;
  const x = Math.round(b.x + (b.width - w) / 2);
  const bottomBase = effectiveTaskbarVisible() ? Math.min(b.y + b.height, wa.y + wa.height) : (b.y + b.height);
  const bottomOff = Math.max(0, Math.min(20, Number((cfg && cfg.dock && cfg.dock.bottomOffset) ?? 6)));
  const dockReserve = isDockVisuallyShownNow() ? ((cfg.dock.iconSize || 50) + 28 + bottomOff) : 18;
  const y = Math.max(b.y + 40, Math.round(bottomBase - dockReserve - panelH - pad - 10));
  const panelX = (x + pad) - b.x;
  const panelY = (y + pad) - b.y;
  const wallSlice = getLaunchpadWallSlice(wpPath, b.width, b.height, panelX, panelY, panelW, panelH);

  const payload = {
    wallpaperSlice: wallSlice,
    wallpaperUrl: wallSlice ? '' : (wpPath && fs.existsSync(wpPath) ? pathToFileURL(wpPath).href : ''),
    themeDark: isDark(),
    hideAppNames: Boolean(cfg && cfg.launchpad && cfg.launchpad.hideAppNames),
    screenW: b.width,
    screenH: b.height,
    panelX,
    panelY,
    panelW,
    panelH,
  };

  launchpadWin = ensureWindow(launchpadWin, () => {
    const win = new BrowserWindow({
      x, y, width: w, height: h,
      frame: false, transparent: true, thickFrame: false,
      resizable: false, movable: false, skipTaskbar: true,
      alwaysOnTop: true, hasShadow: false, show: false,
      webPreferences: LEAN_WEB_PREFS,
    });
    win.loadFile(UI('launchpad.html'));
    return bindBlurDismiss(win, () => !launchpadPicking);
  }, (win) => {
    win.setBounds({ x, y, width: w, height: h });
    win.setAlwaysOnTop(true, 'screen-saver');
    win.show();
    native.forceForeground(native.hwndOf(win));
    win.focus();
    win.webContents.send('launchpad:open', payload);
  }, 35000);
}

// ---------- Spatial Mission Control / Stage Wall (Interactive In-Stage Live Cockpit) ----------
function hideAllPopoversForStageWall() {
  for (const w of [controlCenterWin, soundPopWin, calendarWin, downloadsWin, launchpadWin, powerMenuWin, trayPopWin, notifPopWin, aiQuotaPopWin, dockPreviewWin, switcherWin]) {
    if (w && !w.isDestroyed() && w.isVisible()) {
      try { w.hide(); } catch (e) {}
    }
  }
}

function restoreAllStageDockedWindows(skipMinimizeHwnd = 0) {
  stageDockGen++;
  try { native.invalidateStageDock(); } catch (e) {}
  stageDockedHwnds = [];
  if (!stageSavedPlacements.size) return 0;
  const placements = [...stageSavedPlacements.values()];
  stageSavedPlacements.clear();
  try {
    return native.restoreWindowPlacements(placements, skipMinimizeHwnd);
  } catch (e) {
    return 0;
  }
}

function closeStageWall(opts = {}) {
  const wasOpen = stageWallOpen;
  stageWallOpen = false;
  restoreAllStageDockedWindows(opts && opts.skipMinimizeHwnd ? opts.skipMinimizeHwnd : 0);
  if (!fullscreenActive) appBarFullscreenHint = false;
  if (stageWallWin && !stageWallWin.isDestroyed()) {
    try { native.clearDwmThumbnails(native.hwndOf(stageWallWin)); } catch (e) {}
    try { stageWallWin.webContents.send('stage:close'); } catch (e) {}
    if (stageWallWin.isVisible()) {
      try { stageWallWin.hide(); } catch (e) {}
    }
  }
  notifyMenuBarPopover('stage', false);
  if (wasOpen && !isCleaningUp) {
    layoutShellWindows();
    pushMenuBarUpdate(true);
    pushDockUpdate(true);
  }
}

async function buildStageWallPayload(overrideMode = '') {
  const sw = (cfg && cfg.stageWall) || {};
  const rawWins = await native.listAppWindowsAsync(selfPids());
  const missingIconKeys = new Set();
  const enriched = stageActivityTracker.observe(rawWins, lastNonSelfHwnd).map((w) => {
    const cachedIc = w.path ? icons.peek(w.path) : null;
    if (w.path && !cachedIc) missingIconKeys.add(w.path);
    const rc = !w.minimized ? native.windowRect(w.hwnd) : null;
    const winW = rc ? Math.max(100, rc.right - rc.left) : 1280;
    const winH = rc ? Math.max(80, rc.bottom - rc.top) : 800;
    return {
      ...w,
      name: friendlyAppName(w.path, w.title, w.cls),
      icon: cachedIc ? cachedIc.icon : null,
      isTopMost: native.isTopMost(w.hwnd),
      winW,
      winH,
    };
  });
  if (missingIconKeys.size > 0) {
    icons.getMany([...missingIconKeys]).catch(() => {});
  }
  const thumbs = {};
  for (const w of enriched) {
    const hit = winThumbCache.get(String(w.hwnd));
    if (hit && hit.url) thumbs[String(w.hwnd)] = hit.url;
  }
  const now = Date.now();
  if (!latestStageDownloadAt || (now - latestStageDownloadAt) > 12000) {
    latestStageDownloadAt = now;
    try {
      const dl = await sys.getRecentDownloads(1);
      latestStageDownload = (dl && Array.isArray(dl.items) && dl.items[0]) ? dl.items[0] : null;
    } catch (e) {}
  }
  const proxy = await proxyMonitor.poll(false).catch(() => proxyMonitor.peek());
  const wpPath = effectiveWallpaperImagePath();
  return {
    mode: overrideMode || sw.defaultMode || 'spatial',
    columns: Math.max(2, Math.min(4, Number(sw.columns) || 4)),
    themeDark: isDark(),
    wallpaperUrl: wpPath && fs.existsSync(wpPath) ? pathToFileURL(wpPath).href : '',
    windows: enriched,
    thumbs,
    stats: sys.getSystemStats(),
    aiQuota: buildMenuBarAiQuota(),
    proxy,
    latestDownload: latestStageDownload,
  };
}

function presentStageWallWindow(win, b, payload) {
  if (!win || win.isDestroyed() || isCleaningUp) return;
  stageWallOpen = true;
  stageWallFirstSyncLogged = false;
  stageDockedHwnds = [];
  stageDockGen++;
  hideAllPopoversForStageWall();
  layoutShellWindows();
  const disp = primaryDisplay();
  const sf = disp.scaleFactor || 1;
  const h = native.hwndOf(win);
  // Apply WS_EX_LAYERED + LWA_ALPHA=254 so Chromium/Electron windows behind Stage Wall NEVER get
  // occluded by NativeWindowOcclusionTrackerWin and keep streaming live 60fps frames into DWM!
  native.enableNonOccludingLayered(h, 254);
  // Keep Stage Wall in NORMAL Z-order (never HWND_TOPMOST!) so live docked real apps, their popups,
  // WeChat image viewers, AND MacDesk's volume OSD float cleanly in front of Stage Wall!
  win.setAlwaysOnTop(false);
  win.setBounds({ x: b.x, y: b.y, width: b.width, height: b.height });
  win.show();
  native.setExactBounds(h, Math.round(b.x * sf), Math.round(b.y * sf), Math.round(b.width * sf), Math.round(b.height * sf));
  native.forceForeground(h);
  win.focus();
  win.webContents.send('stage:open', payload);
  notifyMenuBarPopover('stage', true);
}

async function toggleStageWall(overrideMode = '') {
  if (cfg && cfg.stageWall && cfg.stageWall.enabled === false) return;
  const now = Date.now();
  if (now - lastStageWallToggle < 240) return;
  lastStageWallToggle = now;
  if (stageWallOpen || (stageWallWin && !stageWallWin.isDestroyed() && stageWallWin.isVisible())) {
    closeStageWall();
    return;
  }
  const disp = primaryDisplay();
  const b = disp.bounds;
  const payload = await buildStageWallPayload(overrideMode);
  if (isCleaningUp) return;

  // Manage stageWallWin directly (NEVER via bindTransparentAlpha/ensureWindow!) so transparent:false
  // stays pristine for hardware DwmRegisterThumbnail compositing with WS_EX_LAYERED LWA_ALPHA=254!
  if (stageWallWin && !stageWallWin.isDestroyed()) {
    if (stageWallWin._reapTimer) { clearTimeout(stageWallWin._reapTimer); stageWallWin._reapTimer = null; }
    if (stageWallWin._loaded) {
      presentStageWallWindow(stageWallWin, b, payload);
    } else {
      stageWallWin._pendingOpen = () => presentStageWallWindow(stageWallWin, b, payload);
    }
    return;
  }
  const win = new BrowserWindow({
    x: b.x, y: b.y, width: b.width, height: b.height,
    frame: false, transparent: false, backgroundColor: '#090b12',
    thickFrame: false, resizable: false, movable: false, fullscreenable: false,
    skipTaskbar: true, alwaysOnTop: false, hasShadow: false, show: false,
    webPreferences: LEAN_WEB_PREFS,
  });
  stageWallWin = win;
  win._loaded = false;
  win._pendingOpen = () => presentStageWallWindow(win, b, payload);
  win.loadFile(UI('stage-wall.html'));
  win.webContents.once('did-finish-load', () => {
    if (win.isDestroyed()) return;
    win._loaded = true;
    const cb = win._pendingOpen;
    win._pendingOpen = null;
    if (cb) cb();
  });
  const keepStageBehindDocked = () => {
    if (stageWallOpen && stageDockedHwnds.length > 0 && !win.isDestroyed()) {
      native.placeWindowBehind(native.hwndOf(win), stageDockedHwnds);
    }
  };
  win.on('focus', keepStageBehindDocked);
  if (typeof win.hookWindowMessage === 'function') {
    try {
      // WM_MOUSEACTIVATE (0x0021): fires on EVERY click on Stage Top HUD / Rail even if Stage already had focus!
      win.hookWindowMessage(0x0021, () => {
        if (stageWallOpen && stageDockedHwnds.length > 0) {
          setImmediate(keepStageBehindDocked);
        }
      });
    } catch (e) {}
  }
  win.on('hide', () => {
    restoreAllStageDockedWindows();
    try { native.clearDwmThumbnails(native.hwndOf(win)); } catch (e) {}
    try { if (!win.isDestroyed()) win.webContents.send('stage:close'); } catch (e) {}
    if (stageWallOpen) {
      stageWallOpen = false;
      notifyMenuBarPopover('stage', false);
      if (!isCleaningUp) {
        layoutShellWindows();
        pushMenuBarUpdate(true);
        pushDockUpdate(true);
      }
    }
    if (win._reapTimer) clearTimeout(win._reapTimer);
    win._reapTimer = setTimeout(() => {
      if (!win.isDestroyed() && !win.isVisible()) {
        win.destroy();
        if (stageWallWin === win) stageWallWin = null;
      }
    }, 60000);
  });
  win.on('closed', () => {
    restoreAllStageDockedWindows();
    try { native.clearDwmThumbnails(native.hwndOf(win)); } catch (e) {}
    if (stageWallWin === win) stageWallWin = null;
    if (stageWallOpen) {
      stageWallOpen = false;
      notifyMenuBarPopover('stage', false);
      if (!isCleaningUp) layoutShellWindows();
    }
  });
}

function togglePowerMenu() {
  const now = Date.now();
  if (now - lastPowerMenuToggle < 220) return;
  lastPowerMenuToggle = now;
  if (wasBlurHiddenRecently(powerMenuWin)) return;
  if (powerMenuWin && !powerMenuWin.isDestroyed() && powerMenuWin.isVisible()) {
    powerMenuWin.hide();
    return;
  }
  const disp = primaryDisplay();
  const b = disp.bounds;
  const wa = disp.workArea;
  const w = 332, h = 377;
  const bottomBase = effectiveTaskbarVisible() ? Math.min(b.y + b.height, wa.y + wa.height) : (b.y + b.height);
  const bottomOff = Math.max(0, Math.min(20, Number((cfg && cfg.dock && cfg.dock.bottomOffset) ?? 6)));
  const dockClear = isDockVisuallyShownNow()
    ? ((cfg.dock.iconSize || 50) + 28 + bottomOff)
    : 16;
  const x = Math.round(b.x + (b.width - w) / 2);
  const y = Math.max(b.y + 42, Math.round(bottomBase - dockClear - h));
  const payload = {
    themeDark: isDark(),
    username: process.env.USERNAME || 'User',
    battery: native.getBatteryStatus(),
    notifCount: notifications.getVisibleItems().length,
  };

  powerMenuWin = ensureWindow(powerMenuWin, () => {
    const win = new BrowserWindow({
      x, y, width: w, height: h,
      frame: false, transparent: true, thickFrame: false,
      resizable: false, movable: false, skipTaskbar: true,
      alwaysOnTop: true, hasShadow: false, show: false,
      webPreferences: LEAN_WEB_PREFS,
    });
    win.loadFile(UI('power-menu.html'));
    return bindBlurDismiss(win);
  }, (win) => {
    const curH = Math.min(460, Math.max(240, win.getBounds().height || h));
    const curY = Math.max(b.y + 42, Math.round(bottomBase - dockClear - curH));
    win.setBounds({ x, y: curY, width: w, height: curH });
    win.setAlwaysOnTop(true, 'screen-saver');
    win.show();
    native.forceForeground(native.hwndOf(win));
    win.focus();
    win.webContents.send('power:open', payload);
  }, 45000);
}

function decorateNotifItems(items) {
  return (items || []).map((it) => ({
    ...it,
    imageUrl: (it.image && fs.existsSync(it.image)) ? pathToFileURL(it.image).href : '',
  }));
}

async function toggleNotifPop(anchorRightX) {
  const now = Date.now();
  if (now - lastNotifToggle < 220) return;
  lastNotifToggle = now;
  if (wasBlurHiddenRecently(notifPopWin)) return;
  if (notifPopWin && !notifPopWin.isDestroyed() && notifPopWin.isVisible()) {
    notifPopWin.hide();
    return;
  }
  if (notifications.isEnabled()) {
    await notifications.pollAsync(true);
    notifications.markRead();
  }
  importantDotTracker.clear();
  pushMenuBarUpdate();
  pushIslandUpdate();

  const b = primaryDisplay().bounds;
  const topY = b.y + (isSplitMenuBar() ? 40 : 34);
  const w = 368, h = 340;
  let x = anchorRightX ? b.x + anchorRightX - w + 18 : b.x + b.width - w - 12;
  x = Math.max(b.x + 8, Math.min(b.x + b.width - w - 8, x));
  const payload = {
    themeDark: isDark(),
    enabled: notifications.isEnabled(),
    dnd: Boolean(cfg && cfg.notifications && cfg.notifications.dnd),
    items: decorateNotifItems(notifications.getVisibleItems()),
  };

  notifPopWin = ensureWindow(notifPopWin, () => {
    const win = new BrowserWindow({
      x: Math.round(x), y: topY, width: w, height: h,
      frame: false, transparent: true, thickFrame: false,
      resizable: false, movable: false, skipTaskbar: true,
      alwaysOnTop: true, hasShadow: false, show: false,
      webPreferences: LEAN_WEB_PREFS,
    });
    win.loadFile(UI('notifications.html'));
    return bindBlurDismiss(win);
  }, (win) => {
    win.setBounds({ x: Math.round(x), y: topY, width: w, height: Math.min(504, Math.max(176, win.getBounds().height || h)) });
    win.setAlwaysOnTop(true, 'screen-saver');
    win.show();
    win.focus();
    win.webContents.send('notif:open', payload);
  }, 45000, 'notif');
}

function toggleAiQuotaPop(anchorRightX) {
  const now = Date.now();
  if (now - lastAiQuotaToggle < 220) return;
  lastAiQuotaToggle = now;
  if (wasBlurHiddenRecently(aiQuotaPopWin)) return;
  if (aiQuotaPopWin && !aiQuotaPopWin.isDestroyed() && aiQuotaPopWin.isVisible()) {
    aiQuotaPopWin.hide();
    return;
  }
  if (aiQuota && aiQuota.isEnabled()) {
    aiQuota.pollAllAsync(false).then(() => {
      pushAiQuotaPopUpdate();
      pushMenuBarUpdate();
      pushWidgetsUpdate();
    }).catch(() => {});
  }
  const b = primaryDisplay().bounds;
  const topY = b.y + (isSplitMenuBar() ? 40 : 34);
  const w = 688, h = 486;
  let x = anchorRightX ? b.x + anchorRightX - w + 40 : b.x + b.width - w - 16;
  x = Math.max(b.x + 8, Math.min(b.x + b.width - w - 8, x));
  const payload = buildAiQuotaPopPayload();
  aiQuotaPopWin = ensureWindow(aiQuotaPopWin, () => {
    const win = new BrowserWindow({
      x: Math.round(x), y: topY, width: w, height: h,
      frame: false, transparent: true, thickFrame: false,
      resizable: false, movable: false, skipTaskbar: true,
      alwaysOnTop: true, hasShadow: false, show: false,
      webPreferences: LEAN_WEB_PREFS,
    });
    win.loadFile(UI('ai-quota-pop.html'));
    return bindBlurDismiss(win);
  }, (win) => {
    win.setBounds({ x: Math.round(x), y: topY, width: w, height: h });
    win.setAlwaysOnTop(true, 'screen-saver');
    win.show();
    win.focus();
    win.webContents.send('aiQuota:open', payload);
  }, 45000, 'aiquota');
}

function openSettings(tab) {
  if (settingsWin && !settingsWin.isDestroyed()) {
    if (settingsWin.isMinimized()) settingsWin.restore();
    settingsWin.show();
    settingsWin.focus();
    if (tab) settingsWin.webContents.send('settings:tab', tab);
    return;
  }
  settingsWin = new BrowserWindow({
    width: 960, height: 650, minWidth: 820, minHeight: 540,
    title: 'MacDesk 偏好设置',
    icon: createTrayIcon(),
    frame: false,
    transparent: false,
    backgroundColor: isDark() ? '#1c1c1e' : '#f5f5f7',
    hasShadow: true,
    autoHideMenuBar: true,
    show: false,
    webPreferences: LEAN_WEB_PREFS,
  });
  settingsWin.loadFile(UI('settings.html'));
  settingsWin.once('ready-to-show', () => {
    settingsWin.show();
    if (tab) settingsWin.webContents.send('settings:tab', tab);
    pushDockUpdate(true);
  });
  settingsWin.on('maximize', () => { if (settingsWin && !settingsWin.isDestroyed()) settingsWin.webContents.executeJavaScript('document.body.classList.add("maximized")').catch(() => {}); });
  settingsWin.on('unmaximize', () => { if (settingsWin && !settingsWin.isDestroyed()) settingsWin.webContents.executeJavaScript('document.body.classList.remove("maximized")').catch(() => {}); });
  settingsWin.on('closed', () => { settingsWin = null; pushDockUpdate(true); scheduleMemoryTrim(500, false); });
}

// ---------- Dock State Builder ----------
function normalizePath(p) {
  return p ? path.normalize(p).toLowerCase() : '';
}

function pinMatchSet(p) {
  if (p && typeof p === 'object') {
    const sig = `${p.path || ''}|${p.uri || ''}|${p.appId || ''}|${p.name || ''}|${Array.isArray(p.matchExes) ? p.matchExes.join(',') : ''}`;
    const cached = pinMatchCache.get(p);
    if (cached && cached.sig === sig) return cached.set;
    const set = new Set();
    if (Array.isArray(p.matchExes)) for (const m of p.matchExes) set.add(m.toLowerCase());
    if (p.path) {
      const base = path.basename(p.path).toLowerCase();
      set.add(base);
      for (const alias of BUILTIN_MATCH_EXES[base] || []) set.add(alias);
    }
    if (p.uri && BUILTIN_MATCH_EXES[p.uri]) {
      for (const alias of BUILTIN_MATCH_EXES[p.uri]) set.add(alias);
    }
    if (p.appId) {
      // Match Start-Menu / UWP / Squirrel AppUserModelIDs (e.g. WorkBuddy.WorkBuddy -> workbuddy.exe)
      const cleaned = String(p.appId).replace(/_[a-z0-9]{13}!.*$/i, '');
      const tokens = cleaned.split(/[.!\\/\s]+/).map((t) => t.toLowerCase()).filter((t) => t.length >= 3 && t !== 'app' && t !== 'microsoft' && t !== 'windows' && t !== 'com' && t !== 'exe');
      for (const tok of tokens) set.add(tok.endsWith('.exe') ? tok : `${tok}.exe`);
    }
    if (!p.path && p.name) {
      const slug = String(p.name).trim().toLowerCase().replace(/\s+/g, '');
      if (slug.length >= 3 && /^[a-z0-9_-]+$/.test(slug)) set.add(`${slug}.exe`);
    }
    pinMatchCache.set(p, { sig, set });
    return set;
  }
  return new Set();
}

function buildDockPayload(prefetchedWins = null) {
  const wins = Array.isArray(prefetchedWins) ? prefetchedWins : native.listAppWindows(selfPids());
  lastAppWindows = wins;
  lastAppWindowsAt = Date.now();
  const pins = cfg.pins || [];

  const finderWins = [];
  const byPath = new Map();
  for (const w of wins) {
    if (w.cls === 'CabinetWClass') {
      finderWins.push({ hwnd: w.hwnd, title: w.title, minimized: w.minimized });
      continue;
    }
    if (!w.path) continue;
    const np = normalizePath(w.path);
    if (path.basename(np) === 'explorer.exe') continue;
    if (!byPath.has(np)) byPath.set(np, []);
    byPath.get(np).push({ hwnd: w.hwnd, title: w.title, minimized: w.minimized });
  }

  const matchedPaths = new Set();
  const missingIcons = new Set();

  const pinned = pins.map((p) => {
    const np = normalizePath(p.path);
    const matchSet = pinMatchSet(p);
    let pWins = [];
    if (np && byPath.has(np)) {
      pWins = pWins.concat(byPath.get(np));
      matchedPaths.add(np);
    }
    for (const [rp, rlist] of byPath.entries()) {
      if (matchedPaths.has(rp)) continue;
      if (matchSet.has(path.basename(rp))) {
        pWins = pWins.concat(rlist);
        matchedPaths.add(rp);
      }
    }
    let customIc = null;
    if (p.customIcon) {
      const ck = `${p.customIcon}|${p.customIconAt || 1}`;
      const prevIc = pinCustomIconCache.get(p);
      if (!prevIc || prevIc.ck !== ck) {
        const href = fs.existsSync(p.customIcon) ? (pathToFileURL(p.customIcon).href + '?v=' + (p.customIconAt || 1)) : null;
        pinCustomIconCache.set(p, { ck, href });
        customIc = href;
      } else {
        customIc = prevIc.href;
      }
    }
    const ikey = p.iconKey || p.path;
    const cached = (!customIc && ikey) ? icons.peek(ikey) : null;
    if (!customIc && ikey && !cached) missingIcons.add(ikey);
    return { ...p, icon: customIc || (cached ? cached.icon : null), windows: pWins };
  });

  const running = [];
  if (cfg.dock.showRunning !== false) {
    for (const [rp, rlist] of byPath.entries()) {
      if (matchedPaths.has(rp)) continue;
      const cached = icons.peek(rp);
      if (!cached) missingIcons.add(rp);
      running.push({
        key: rp,
        path: rp,
        name: friendlyAppName(rp, rlist[0] && rlist[0].title),
        icon: cached ? cached.icon : null,
        windows: rlist,
      });
    }
  }

  if (missingIcons.size > 0) {
    icons.getMany([...missingIcons]).then((res) => {
      if (Array.isArray(res) && res.some((r) => r && r.icon)) pushDockUpdate(true);
    }).catch(() => {});
  }

  return {
    cfg: cfg.dock,
    themeDark: isDark(),
    fullWidthBackdrop: isAdaptiveMaximizedDock(),
    pinned,
    running,
    finderRunning: finderWins.length > 0,
    finderActive: finderWins.some((w) => w.hwnd === lastNonSelfHwnd),
    finderWindows: finderWins,
    settingsOpen: Boolean(settingsWin && !settingsWin.isDestroyed() && settingsWin.isVisible()),
    recycleCount: getRecycleCount(false),
    activeHwnd: lastNonSelfHwnd,
  };
}

let dockUpdateInFlight = false;
let dockUpdateQueued = false;
let dockUpdateQueuedForce = false;
function pushDockUpdate(force = false) {
  if (!dockWin || dockWin.isDestroyed()) return;
  if (!force && (!cfg || !cfg.dock.enabled || !dockWin.isVisible() || (isDockAutoHidingNow() && !dockAutoShown))) return;
  if (dockUpdateInFlight) {
    dockUpdateQueued = true;
    if (force) dockUpdateQueuedForce = true;
    return;
  }
  dockUpdateInFlight = true;
  const exclude = selfPids();
  native.listAppWindowsAsync(exclude).then((wins) => {
    if (!dockWin || dockWin.isDestroyed()) return;
    if (!force && (!cfg || !cfg.dock.enabled || !dockWin.isVisible() || (isDockAutoHidingNow() && !dockAutoShown))) return;
    perfGuard.runPhase('pushDockUpdate', () => {
      const payload = buildDockPayload(wins);
      const winSig = (arr) => (arr || []).map((w) => [w.hwnd, w.minimized ? 1 : 0, (w.title || '').slice(0, 40)]);
      const hash = JSON.stringify({
        p: payload.pinned.map((x) => [x.id, x.name, x.icon, winSig(x.windows), x.windows.some((w) => w.hwnd === payload.activeHwnd)]),
        r: payload.running.map((x) => [x.key, x.name, x.icon, winSig(x.windows)]),
        f: [payload.finderRunning, payload.finderActive, winSig(payload.finderWindows), payload.settingsOpen],
        rb: payload.recycleCount,
        a: payload.activeHwnd,
        c: payload.cfg,
        d: payload.themeDark,
        m: payload.fullWidthBackdrop ? 1 : 0,
      });
      if (force || hash !== lastDockPayloadHash) {
        lastDockPayloadHash = hash;
        dockWin.webContents.send('dock:update', payload);
      }
    });
  }).catch(() => {}).finally(() => {
    dockUpdateInFlight = false;
    if (dockUpdateQueued) {
      const nextForce = dockUpdateQueuedForce;
      dockUpdateQueued = false;
      dockUpdateQueuedForce = false;
      pushDockUpdate(nextForce);
    }
  });
}

function pushMenuBarUpdate(force = false) {
  if (!menubarWin || menubarWin.isDestroyed()) return;
  if (!force && (!cfg || !cfg.menubar.enabled || !menubarWin.isVisible())) return;
  perfGuard.runPhase('pushMenuBar', () => {
  const payload = {
    cfg: cfg.menubar,
    brandStyle: cfg.brandStyle || 'clean',
    splitBar: isSplitMenuBar(),
    hasMaximized: isAdaptiveMaximizedTopBar(),
    themeDark: isDark(),
    activeApp: lastActiveAppName,
    stats: sys.getSystemStats(),
    audio: sysctrl.peek(),
    trayCount: lastTrayCount,
    notifUnread: notifications.getUnreadCount(),
    notifDnd: Boolean(cfg && cfg.notifications && cfg.notifications.dnd),
    keepAwake: isKeepAwakeOn(),
    timer: { running: pomo.running, remaining: pomo.remaining, mode: pomo.mode },
    aiQuota: buildMenuBarAiQuota(),
    proxy: proxyMonitor.peek(),
    stageWall: buildMenuBarStageWall(),
  };
  const hash = JSON.stringify(payload);
  if (!force && hash === lastMenuBarHash) return;
  lastMenuBarHash = hash;
  menubarWin.webContents.send('menubar:update', payload);
  });
}

let shellRecoverTimer = null;
function triggerShellRecovery() {
  const wasPaused = systemPaused;
  systemPaused = false;
  if (wasPaused) logger.info('power', 'shell resumed');
  perfGuard.markResume(8000);
  clearTimeout(shellRecoverTimer);
  shellRecoverTimer = setTimeout(() => {
    shellRecoverTimer = null;
    if (isCleaningUp) return;
    try {
      if (cfg && cfg.taskbar && !taskbarPeeked) sys.applyTaskbarMode(cfg.taskbar.mode);
      if (cfg && cfg.nightShift && cfg.nightShift.enabled) native.applyNightShift(true, cfg.nightShift.warmth || 45);
      sysctrl.refreshDisplays().catch(() => {});
      syncAudioOsdSuppression();
      syncNativeToastSuppression();
      lastTopBarKey = '';
      lastBottomBarKey = '';
      layoutShellWindows();
      applyMenuBarBlur();
      pushDockUpdate(true);
      pushMenuBarUpdate();
      scheduleDockBootCheck();
      if (liveWall) {
        liveWall.setPauseReason('system', false);
        liveWall.reattach();
        liveWall.updateBounds();
      }
    } catch (e) {}
  }, 180);
}

// ---------- Main-Process 125Hz Bulletproof Cursor Driver for Dock, MenuBar Gap & Dynamic Island ----------
function startDockCursorLoop() {
  let prevPtX = -99999;
  let prevPtY = -99999;
  let stillCount = 0;

  const step = () => {
    if (isCleaningUp) return;
    // Auto-heal stuck systemPaused (Windows Modern Standby / missed unlock-screen events!)
    if (systemPaused) {
      try {
        const ptChk = screen.getCursorScreenPoint();
        if (prevPtX !== -99999 && (ptChk.x !== prevPtX || ptChk.y !== prevPtY)) {
          triggerShellRecovery();
        } else {
          prevPtX = ptChk.x;
          prevPtY = ptChk.y;
          setTimeout(step, 500);
          return;
        }
      } catch (e) {
        setTimeout(step, 500);
        return;
      }
    }
    let fast = false;
    let inActiveZone = false;
    const now = Date.now();
    try {
      perfGuard.runPhase('cursorLoop', () => {
      const dispObj = primaryDisplay();
      const pt = getCursorDip(dispObj);
      const disp = dispObj.bounds;
      const wa = dispObj.workArea;
      const prevX = prevPtX;
      const prevY = prevPtY;
      const moved = pt.x !== prevPtX || pt.y !== prevPtY;
      prevPtX = pt.x;
      prevPtY = pt.y;
      if (moved) stillCount = 0;
      else stillCount = Math.min(60, stillCount + 1);

      // Hot corners work even when the Dock is disabled / hidden (paused while Stage Wall is open)
      if (cfg && cfg.hotCorners && cfg.hotCorners.enabled && !fullscreenActive && !stageWallOpen) {
        checkHotCorners(pt, disp);
      }

      if (cfg && cfg.dock.enabled && !fullscreenActive && !stageWallOpen && dockWin && !dockWin.isDestroyed() && dockWin.isVisible()) {
        const wb = cachedDockBounds || dockWin.getBounds();
        const nearBottom = pt.x >= wb.x && pt.x <= wb.x + wb.width && pt.y >= wb.y - 120 && pt.y <= wb.y + wb.height + 24;
        if (nearBottom) inActiveZone = true;
        if (nearBottom && stillCount < 10) fast = true;

        // 1) Auto-hide / Smart-Dodge edge reveal & hide (works in BOTH normal & hidden taskbar modes!)
        const dockHidingNow = isDockAutoHidingNow();
        if (dockHidingNow) {
          const tbVisible = effectiveTaskbarVisible();
          const edgeY = tbVisible ? Math.min(disp.y + disp.height, wa.y + wa.height) : (disp.y + disp.height);
          const inX = pt.x >= disp.x + 40 && pt.x <= disp.x + disp.width - 40;
          if (!dockAutoShown) {
            if (inX && pt.y >= edgeY - 6 && pt.y <= edgeY + 12) {
              clearTimeout(dockHideTimer);
              dockHideTimer = null;
              dockAutoShown = true;
              dockWin.webContents.send('dock:visibility', true);
              pushDockUpdate(true);
            }
          } else {
            const keepZone = (cfg.dock.iconSize || 50) + 84;
            const dlOpen = downloadsWin && !downloadsWin.isDestroyed() && downloadsWin.isVisible();
            const pvOpen = dockPreviewWin && !dockPreviewWin.isDestroyed() && dockPreviewWin.isVisible();
            const inKeepX = pt.x >= disp.x && pt.x <= disp.x + disp.width;
            if (!dockMenuOpen && !dlOpen && !pvOpen && (!inKeepX || pt.y < edgeY - keepZone)) {
              if (!dockHideTimer) {
                dockHideTimer = setTimeout(() => {
                  dockHideTimer = null;
                  if (!cfg || !isDockAutoHidingNow() || dockMenuOpen || dockPreviewHovered || dockMouseInside) return;
                  const dlStillOpen = downloadsWin && !downloadsWin.isDestroyed() && downloadsWin.isVisible();
                  const pvStillOpen = dockPreviewWin && !dockPreviewWin.isDestroyed() && dockPreviewWin.isVisible();
                  if (dlStillOpen || pvStillOpen) return;
                  dockAutoShown = false;
                  dockMouseInside = false;
                  if (!dockIgnoringMouse) {
                    dockIgnoringMouse = true;
                    dockWin.setIgnoreMouseEvents(true);
                  }
                  if (dockWin && !dockWin.isDestroyed()) {
                    dockInAura = false;
                    dockWin.webContents.send('dock:cursor', { inside: false, aura: false, prox: 0 });
                    dockWin.webContents.send('dock:visibility', false);
                  }
                }, 260);
              }
            } else {
              clearTimeout(dockHideTimer);
              dockHideTimer = null;
            }
          }
        }

        // 2) Tight, exact pill hit-test (never swallows clicks above/beside Dock + buried Z-order self-heal!)
        const localX = pt.x - wb.x;
        const localY = pt.y - wb.y;
        const dockVisibleNow = !dockHidingNow || dockAutoShown;
        const hr = dockHitRect || (dockVisibleNow
          ? {
            left: Math.round(wb.width * 0.2),
            right: Math.round(wb.width * 0.8),
            top: Math.max(0, wb.height - 80),
            bottom: wb.height,
            magTop: Math.max(0, wb.height - 110),
            magPadX: cfg.dock.magnify ? 48 : 4,
            usesMag: Boolean(cfg.dock.magnify),
          }
          : null);
        const usesMag = hr && hr.usesMag !== undefined
          ? Boolean(hr.usesMag)
          : Boolean(cfg.dock.magnify && (cfg.dock.hoverStyle === 'wave' || cfg.dock.hoverStyle === 'pop'));
        const padX = dockMouseInside ? (hr && typeof hr.magPadX === 'number' ? hr.magPadX : (usesMag ? 48 : 4)) : 4;
        const topEdge = hr
          ? (dockMouseInside ? Math.min(hr.top, hr.magTop) - (usesMag ? 6 : 4) : hr.top - 4)
          : 0;
        const hit = Boolean(hr) && dockVisibleNow
          && localX >= hr.left - padX && localX <= hr.right + padX
          && localY >= topEdge && localY <= hr.bottom + 8;

        if (dockMenuOpen && dockMenuOpenAt && now - dockMenuOpenAt > 30000) {
          dockMenuOpen = false;
        }
        if (hit !== !dockIgnoringMouse) {
          dockIgnoringMouse = !hit;
          dockWin.setIgnoreMouseEvents(dockIgnoringMouse);
        }

        if (hit) {
          if (stillCount < 8) fast = true;
          const dxMove = Math.abs(localX - lastDockCursorX);
          const dyMove = Math.abs(localY - lastDockCursorY);
          if (!dockMouseInside || dxMove >= 1.5 || dyMove >= 1.5) {
            dockMouseInside = true;
            dockInAura = true;
            lastDockCursorX = localX;
            lastDockCursorY = localY;
            dockWin.webContents.send('dock:cursor', { inside: true, aura: true, x: localX, y: localY, prox: 1 });
          }
        } else {
          // Soft Proximity Aura (+72px above, +64px sides) ONLY in wave/pop magnification modes!
          let prox = 0;
          if (usesMag && hr && dockVisibleNow && localY <= hr.bottom + 14) {
            const dy = Math.max(0, topEdge - localY);
            const dx = localX < hr.left - padX
              ? (hr.left - padX - localX)
              : (localX > hr.right + padX ? (localX - (hr.right + padX)) : 0);
            if (dy < 72 && dx < 64) {
              const dist = Math.hypot(dx / 64, dy / 72);
              if (dist < 1) {
                const u = 1 - dist;
                prox = u * u * (3 - 2 * u); // cubic smoothstep [0..1]
              }
            }
          }
          if (prox > 0.015) {
            if (stillCount < 8) fast = true;
            const dxMove = Math.abs(localX - lastDockCursorX);
            const dyMove = Math.abs(localY - lastDockCursorY);
            if (dockMouseInside || !dockInAura || dxMove >= 1.5 || dyMove >= 1.5) {
              dockMouseInside = false;
              dockInAura = true;
              lastDockCursorX = localX;
              lastDockCursorY = localY;
              dockWin.webContents.send('dock:cursor', { inside: false, aura: true, x: localX, y: localY, prox: +prox.toFixed(3) });
            }
          } else if (dockMouseInside || dockInAura) {
            dockMouseInside = false;
            dockInAura = false;
            lastDockCursorX = -9999;
            lastDockCursorY = -9999;
            dockWin.webContents.send('dock:cursor', { inside: false, aura: false, prox: 0 });
          }
        }
      }

      // 3) Dynamic Island bulletproof hit-testing + continuous dwell watchdog + Split-Wing MenuBar pass-through!
      let inIslandZoneForMenuBar = false;
      if (isIslandEffectivelyEnabled() && !fullscreenActive && islandWin && !islandWin.isDestroyed() && islandWin.isVisible()) {
        const ib = cachedIslandBounds || islandWin.getBounds();
        const lx = pt.x - ib.x;
        const ly = pt.y - ib.y;
        const hr = islandHitRect || { left: 196, right: 352, top: 0, bottom: 38, expanded: false };
        const nearTopCorridor = lx >= 90 && lx <= ib.width - 90 && ly >= -4 && ly <= 58;
        const leftBtnDown = !trayMenuState && (islandMouseInside || islandLocked || (nearTopCorridor && stillCount < 8))
          ? Boolean(native.fn.GetAsyncKeyState(0x01) & 0x8000)
          : false;
        const dragCatch = !hr.expanded && leftBtnDown && nearTopCorridor;
        const padX = hr.expanded ? 20 : 12;
        const padB = hr.expanded ? 22 : 12;
        const inHitBox = lx >= hr.left - padX && lx <= hr.right + padX && ly >= Math.max(-4, hr.top - 4) && ly <= hr.bottom + padB;
        const keepInteractive = inHitBox || dragCatch || (hr.expanded && (islandLocked || (leftBtnDown && islandMouseInside)));
        inIslandZoneForMenuBar = isSplitMenuBar() && (keepInteractive || (lx >= 70 && lx <= ib.width - 70 && ly >= -4 && ly <= 42));

        // Ensure Split-Wing MenuBar NEVER steals hover/clicks in the center Dynamic Island zone!
        setMenuBarPassThrough(inIslandZoneForMenuBar);

        if (keepInteractive || nearTopCorridor || (islandAimSince > 0 && !hr.expanded)) {
          inActiveZone = true;
          if (stillCount < 10 || (islandAimSince > 0 && !hr.expanded)) fast = true;
        }

        if (keepInteractive !== !islandIgnoringMouse) {
          islandIgnoringMouse = !keepInteractive;
          islandWin.setIgnoreMouseEvents(islandIgnoringMouse);
        }

        const stepDist = moved ? Math.hypot(pt.x - prevX, pt.y - prevY) : 0;

        // Continuous Dwell Watchdog: NEVER gets stuck after dragCatch, Live Activity, or explicit collapse!
        if (inHitBox && !hr.expanded && !leftBtnDown && now >= islandSuppressUntil) {
          if (islandAimSince === 0) {
            islandAimSince = now;
            islandAimDelay = stepDist > 42 ? 210 : 95;
            islandMouseInside = true;
            // 0ms immediate magnetic breath (peek)!
            islandWin.webContents.send('island:hover', { inside: true, openNow: false, dragging: false });
          } else if (now - islandAimSince >= islandAimDelay && now - islandLastOpenSentAt >= 360) {
            islandLastOpenSentAt = now;
            islandWin.webContents.send('island:hover', { inside: true, openNow: true, dragging: false });
          }
        } else {
          islandAimSince = 0;
          if (keepInteractive && !islandMouseInside) {
            islandMouseInside = true;
            islandWin.webContents.send('island:hover', { inside: true, openNow: false, dragging: dragCatch });
          } else if (!keepInteractive && islandMouseInside) {
            islandMouseInside = false;
            clearTimeout(islandHoverTimer);
            islandWin.webContents.send('island:hover', { inside: false });
          }
        }
      } else {
        setMenuBarPassThrough(false);
        islandAimSince = 0;
        islandMouseInside = false;
      }
      });
    } catch (e) {
    } finally {
      if (!isCleaningUp) {
        // Low-wakeup adaptive cadence: 12ms (~83Hz) actively gliding near Dock/Island (interpolated at 180Hz in renderer!),
        // 32ms moving elsewhere, 64ms brief pause, 120ms deep idle away from bars -> zero system-wide timer pressure!
        const deepIdle = stillCount >= 24 && !inActiveZone && !hotCornerHold.id;
        const nextMs = fast ? 12 : (deepIdle ? 120 : (stillCount >= 8 ? 64 : 32));
        setTimeout(step, nextMs);
      }
    }
  };
  step();
}

// ---------- Active Window, Fullscreen & Periodic Loops (low-CPU change-driven!) ----------
function startLoops() {
  startDockCursorLoop();

  // Active foreground & accurate fullscreen check (280ms + instant ABN_FULLSCREENAPP wakeups)
  let lastFgHwnd = 0;
  let lastFgCls = '';
  let fgTick = 0;
  let lastTaskbarHideAt = 0;
  let lastTaskbarHideHwnd = 0;
  let fullscreenExitStreak = 0;
  const applyFullscreenTransition = (isFs, hwnd, meta = null) => {
    const want = Boolean(isFs);
    if (want) {
      fullscreenExitStreak = 0;
      if (hwnd) fullscreenHwnd = hwnd;
    }
    if (want === fullscreenActive) return;
    fullscreenGeneration++;
    fullscreenActive = want;
    fullscreenHwnd = want ? (hwnd || fullscreenHwnd || 0) : 0;
    fullscreenExitStreak = 0;
    logger.info('fullscreen', want ? 'enter' : 'exit', {
      hwnd: fullscreenHwnd,
      appBarHint: appBarFullscreenHint,
      ...(meta ? { exe: meta.exeName || '', cls: meta.cls || '', isZoomed: Boolean(meta.isZoomed), rect: meta.rect } : {}),
    });
    if (!want) {
      // Refresh maximized/dock-overlap state BEFORE re-showing shell bars so exiting F11 onto a maximized browser never flashes Dock!
      refreshPrimaryWindowCoverage(currentPrimaryMonitorRects());
      if (isDockAutoHidingNow()) dockAutoShown = false;
    }
    layoutShellWindows();
    if (!want) {
      pushMenuBarUpdate(false);
      pushIslandUpdate(false);
      pushDockBackdropState(true);
    }
    if (liveWall) {
      const pauseFs = !cfg || !cfg.liveWallpaper || cfg.liveWallpaper.pauseOnFullscreen !== false;
      liveWall.setPauseReason('fullscreen', want && pauseFs);
    }
    if (!want && cfg && cfg.dock && cfg.dock.enabled) {
      const exitGen = fullscreenGeneration;
      setTimeout(() => {
        if (exitGen === fullscreenGeneration && !fullscreenActive) verifyDockVisible(false).catch(() => {});
      }, 180);
    }
  };
  const currentPrimaryMonitorRects = () => {
    const now = Date.now();
    if (cachedPrimaryMonInfo && now - cachedPrimaryMonInfoAt < 2500) return cachedPrimaryMonInfo;
    const monInfo = native.getPrimaryMonitorInfo();
    if (monInfo) {
      cachedPrimaryMonInfo = monInfo;
      cachedPrimaryMonInfoAt = now;
      if (!fullscreenActive) {
        fullscreenBaselineWorkRect = { ...monInfo.work };
      }
      return monInfo;
    }
    const disp = primaryDisplay();
    const sf = disp.scaleFactor || 1;
    const fallback = {
      hMonitor: 0,
      monitor: {
        left: Math.round(disp.bounds.x * sf),
        top: Math.round(disp.bounds.y * sf),
        right: Math.round((disp.bounds.x + disp.bounds.width) * sf),
        bottom: Math.round((disp.bounds.y + disp.bounds.height) * sf),
      },
      work: {
        left: Math.round(disp.workArea.x * sf),
        top: Math.round(disp.workArea.y * sf),
        right: Math.round((disp.workArea.x + disp.workArea.width) * sf),
        bottom: Math.round((disp.workArea.y + disp.workArea.height) * sf),
      },
    };
    cachedPrimaryMonInfo = fallback;
    cachedPrimaryMonInfoAt = now;
    if (!fullscreenActive) {
      fullscreenBaselineWorkRect = { ...fallback.work };
    }
    return fallback;
  };
  const resolveFullscreenState = (fgHwnd, monInfo, fgExe = '') => perfGuard.runPhase('resolveFullscreenState', () => {
    const self = selfPids();
    const opts = {
      monitorInfo: monInfo,
      exeName: fgExe,
      prevFullscreenHwnd: fullscreenHwnd,
      baselineWorkRect: fullscreenBaselineWorkRect,
      appBarFullscreenHint,
      excludePids: self,
    };
    // 1) Check foreground HWND + owner/ancestor chain (catches Douyin/CEF owned fullscreen & toolbar popups!)
    if (fgHwnd) {
      const fgHit = native.inspectFullscreenCandidate(fgHwnd, monInfo.monitor, opts);
      if (fgHit) {
        applyFullscreenTransition(true, fgHit.hwnd, fgHit);
        return true;
      }
    }
    // 2) If already in fullscreen, verify the confirmed fullscreen window before exiting!
    //    Protects against transient IME, tooltips, volume popups, or clicking a secondary monitor.
    if (fullscreenActive && fullscreenHwnd) {
      const prevHit = native.inspectFullscreenCandidate(fullscreenHwnd, monInfo.monitor, { ...opts, exeName: '' });
      if (prevHit) {
        const fgOnPrimary = fgHwnd ? native.isWindowOnPrimaryMonitor(fgHwnd, monInfo) : false;
        const fgIsSelf = fgHwnd ? self.has(native.getPid(fgHwnd)) : false;
        if (!fgOnPrimary || fgIsSelf) {
          fullscreenExitStreak = 0;
          return true;
        }
        // Check if foreground is only a small floating popup/IME/overlay on top of the fullscreen video
        const fgRc = fgHwnd ? native.windowRect(fgHwnd) : null;
        const monW = monInfo.monitor.right - monInfo.monitor.left;
        const monH = monInfo.monitor.bottom - monInfo.monitor.top;
        const isSmallOverlay = Boolean(fgRc)
          && ((fgRc.right - fgRc.left) < monW * 0.55 || (fgRc.bottom - fgRc.top) < monH * 0.45);
        if (isSmallOverlay) {
          fullscreenExitStreak = 0;
          return true;
        }
        // Real substantial non-fullscreen window appeared in front on primary monitor -> confirm exit cleanly
        if (appBarFullscreenHint && fullscreenExitStreak < 2) {
          fullscreenExitStreak++;
          return true;
        }
        applyFullscreenTransition(false, 0);
        return false;
      }
    }
    // 3) If Explorer's ABN_FULLSCREENAPP is active, scan top-level primary Z-order for the fullscreen app
    if (appBarFullscreenHint) {
      const zHit = native.findFullscreenWindowOnPrimary(self, monInfo, { ...opts, exeName: '' });
      if (zHit) {
        applyFullscreenTransition(true, zHit.hwnd, zHit);
        return true;
      }
    }
    if (fullscreenActive) {
      applyFullscreenTransition(false, 0);
    }
    return false;
  });
  fullscreenCheckTrigger = () => {
    if (systemPaused || stageWallOpen) return;
    const rawHwnd = native.foregroundHwnd();
    const monInfo = currentPrimaryMonitorRects();
    resolveFullscreenState(rawHwnd, monInfo, '');
  };
  setInterval(() => {
    if (systemPaused || stageWallOpen) return;
    perfGuard.runPhase('fgLoop', () => {
    fgTick++;
    const rawHwnd = native.foregroundHwnd();
    if (!rawHwnd) return;
    const hwndChanged = rawHwnd !== lastFgHwnd;
    const monInfo = currentPrimaryMonitorRects();

    // Fast path: unchanged non-self HWND checks fullscreen every 280ms; full foreground refresh every ~10s!
    if (!hwndChanged && fgTick % 36 !== 0) {
      if (lastFgHwnd && lastFgCls !== 'WorkerW' && lastFgCls !== 'Progman') {
        resolveFullscreenState(rawHwnd, monInfo, '');
      }
      if (!fullscreenActive) syncForegroundMaximizedState(lastFgHwnd, lastFgCls, monInfo);
      syncLiveWallpaperMaximizedPause(lastFgHwnd, lastFgCls, monInfo);
      return;
    }

    const fg = native.foreground();
    if (!fg) return;
    const self = selfPids();
    if (self.has(fg.pid) || self.has(fg.realPid)) {
      // If MacDesk itself briefly took focus while an app was fullscreen, verify that app is still fullscreen
      if (fullscreenActive) resolveFullscreenState(0, monInfo, '');
      return;
    }
    lastFgHwnd = fg.hwnd;
    lastFgCls = fg.cls || '';

    // Ignore taskbar / tray popups when updating active app name
    if (fg.cls !== 'Shell_TrayWnd' && fg.cls !== 'Shell_SecondaryTrayWnd' && fg.cls !== 'NotifyIconOverflowWindow') {
      const prevNonSelf = lastNonSelfHwnd;
      lastNonSelfHwnd = fg.hwnd;
      const appName = friendlyAppName(fg.path, fg.title, fg.cls);
      if (appName !== lastActiveAppName) {
        lastActiveAppName = appName;
        pushMenuBarUpdate();
      }
      // Instant Dock active-dot update when switching apps (faster UX with lower background polling!)
      if (hwndChanged && prevNonSelf !== lastNonSelfHwnd && !fullscreenActive) {
        pushDockUpdate(false);
      }
    }

    // Evaluate fullscreen FIRST before any taskbar hide or Z-order touch so a hidden Dock is NEVER resurrected!
    const fgExe = fg.path ? path.basename(fg.path).toLowerCase() : '';
    const isFs = resolveFullscreenState(fg.hwnd, monInfo, fgExe);
    if (!isFs && !fullscreenActive) syncForegroundMaximizedState(fg.hwnd, fg.cls, monInfo);
    syncLiveWallpaperMaximizedPause(fg.hwnd, fg.cls, monInfo);

    // Edge-triggered hidden taskbar re-hide with 1.5s cooldown so Explorer's async visibility transition NEVER loops!
    if (cfg && cfg.taskbar.mode === 'hidden' && !taskbarPeeked) {
      const isWinShellOverlay = fgExe === 'startmenuexperiencehost.exe'
        || fgExe === 'searchapp.exe'
        || fgExe === 'searchhost.exe'
        || fgExe === 'shellexperiencehost.exe'
        || fg.cls === 'Shell_TrayWnd'
        || fg.cls === 'NotifyIconOverflowWindow';
      if (!isWinShellOverlay && native.isTaskbarVisible()) {
        const nowHide = Date.now();
        const curTrayH = native.fn.FindWindowW('Shell_TrayWnd', null);
        if (curTrayH !== lastTaskbarHideHwnd || (nowHide - lastTaskbarHideAt) >= 1500) {
          lastTaskbarHideAt = nowHide;
          lastTaskbarHideHwnd = curTrayH;
          native.setTaskbarVisible(false);
          if (!isFs && !fullscreenActive && cfg.dock.enabled && dockWin && !dockWin.isDestroyed()) {
            native.keepOnTop(native.hwndOf(dockWin));
          }
        }
      }
    }

    if (!isFs && !fullscreenActive && (fg.cls === 'WorkerW' || fg.cls === 'Progman')) {
      // Win+D (Show Desktop) pushes top-level windows behind WorkerW; keep MenuBar & Dock floating cleanly & Widgets visible!
      if (cfg.menubar.enabled && menubarWin && !menubarWin.isDestroyed()) native.keepOnTop(native.hwndOf(menubarWin));
      if (isIslandEffectivelyEnabled() && islandWin && !islandWin.isDestroyed()) native.keepOnTop(native.hwndOf(islandWin));
      if (cfg.dock.enabled && dockWin && !dockWin.isDestroyed()) native.keepOnTop(native.hwndOf(dockWin));
      if (widgetsWin && !widgetsWin.isDestroyed()) native.sendToBottom(native.hwndOf(widgetsWin));
    }
    });
  }, 280);

  // Async visibility/Z-order self-heal (zero synchronous DWM ALPC on main thread!)
  let dockHealInFlight = false;
  const selfHealShellBarAsync = async (win, targetPhys, level, isDock = false, healGen = fullscreenGeneration) => {
    if (!win || win.isDestroyed() || !targetPhys) return;
    if (isDock && dockNudging) return;
    const hwnd = native.hwndOf(win);
    const buried = !win.isVisible() || await native.isWindowBuriedAsync(hwnd);
    if (healGen !== fullscreenGeneration || systemPaused || fullscreenActive || stageWallOpen) return;
    if (!win || win.isDestroyed() || !targetPhys) return;
    if (isDock && dockNudging) return;
    if (buried) {
      const kind = isDock ? 'dock' : (win === islandWin ? 'island' : '');
      showLayeredWindowCleanly(win, level, kind);
      native.setExactBounds(hwnd, targetPhys.x, targetPhys.y, targetPhys.w, targetPhys.h);
      if (win === menubarWin && isIslandEffectivelyEnabled() && islandWin && !islandWin.isDestroyed() && islandWin.isVisible()) {
        // Always re-raise Dynamic Island right after MenuBar so MenuBar NEVER jumps above Island!
        native.keepOnTop(native.hwndOf(islandWin));
      }
      if (isDock && cfg && !isDockAutoHidingNow()) {
        dockAutoShown = true;
        try { win.webContents.send('dock:visibility', true); } catch (e) {}
        if (!dockMouseInside) nudgeDockSurface();
      }
      try { win.webContents.invalidate(); } catch (e) {}
      return;
    }
    const rc = native.windowRect(hwnd);
    const tol = isDock ? 2 : 1;
    if (rc && (Math.abs(rc.top - targetPhys.y) > tol || Math.abs((rc.bottom - rc.top) - targetPhys.h) > tol)) {
      native.setExactBounds(hwnd, targetPhys.x, targetPhys.y, targetPhys.w, targetPhys.h);
      if (win === dockWin) cachedDockBounds = dockWin.getBounds();
      else if (win === islandWin) cachedIslandBounds = islandWin.getBounds();
    }
  };

  // Refresh Dock running apps + icons (3000ms; foreground switches already update instantaneously!)
  // & self-heal visibility/Z-order (6000ms, fully async + skipped during active hover!)
  let dockHealTick = 0;
  setInterval(() => {
    if (systemPaused || fullscreenActive || stageWallOpen) return;
    dockHealTick++;
    pushDockUpdate(false);
    if (dockHealTick % 2 === 0 && !dockMouseInside && !islandMouseInside && !dockHealInFlight) {
      perfGuard.runPhase('dockHealLoop', () => {
        dockHealInFlight = true;
        const healGen = fullscreenGeneration;
        const tasks = [];
        if (cfg && cfg.menubar.enabled && menubarReady) tasks.push(selfHealShellBarAsync(menubarWin, targetMenuBarPhys, 'pop-up-menu', false, healGen));
        if (cfg && cfg.dock.enabled && dockReady) tasks.push(selfHealShellBarAsync(dockWin, targetDockPhys, 'pop-up-menu', true, healGen));
        if (isIslandEffectivelyEnabled()) tasks.push(selfHealShellBarAsync(islandWin, targetIslandPhys, 'screen-saver', false, healGen));
        Promise.all(tasks).catch(() => {}).finally(() => { dockHealInFlight = false; });
      });
    }
  }, 3000);

  // Refresh Menu Bar stats, Widgets rings, sync external volume/brightness HUD & explorer restart recovery (2000ms)
  let tickCount = 0;
  setInterval(() => {
    perfGuard.onHeartbeat({
      paused: systemPaused,
      fullscreenActive,
      inColdBoot: (Date.now() - bootStartedAt) <= 6000,
      wins: BrowserWindow.getAllWindows().length,
    });
    if (systemPaused) return;
    perfGuard.runPhase('statsLoop', () => {
    tickCount++;
    if (tickCount % 2 === 0) {
      sysctrl.getState().then((st) => {
        perfGuard.runPhase('sysctrlStatePost', () => {
          if (prevAudioSnapshot && st) {
            // Fallback sync if CoreAudio callback ever missed an external volume/mute change + external brightness changes!
            if (st.volume !== prevAudioSnapshot.volume || Boolean(st.muted) !== Boolean(prevAudioSnapshot.muted)) {
              pushMenuBarUpdate();
              pushIslandUpdate();
              pushAudioVolToPopovers(st);
              showOsd('volume', st.volume, Boolean(st.muted), { deviceName: st.deviceName, playPip: true });
            } else if (st.brightness >= 0 && prevAudioSnapshot.brightness >= 0 && st.brightness !== prevAudioSnapshot.brightness) {
              showOsd('brightness', st.brightness, false);
            }
          }
          prevAudioSnapshot = st ? { ...st } : prevAudioSnapshot;
        });
      }).catch(() => {});
    }
    if (tickCount % 8 === 0 && cfg && cfg.stageWall && cfg.stageWall.showProxyInMenuBar !== false) {
      proxyMonitor.poll(false).then(() => pushMenuBarUpdate()).catch(() => {});
    }
    if (!fullscreenActive) {
      pushMenuBarUpdate();
      pushWidgetsUpdate();
      pushIslandUpdate();
      // Live battery & network transition activities for Dynamic Island (zero extra polling!)
      try {
        const st = sys.getSystemStats();
        if (st && st.battery && st.battery.hasBattery) {
          const b = st.battery;
          if (prevBatSnapshot) {
            if (b.charging !== prevBatSnapshot.charging) {
              showOsdPayload({
                kind: 'battery',
                charging: b.charging,
                value: b.percent,
                text: b.charging ? '正在充电' : '使用电池供电',
                duration: 2400,
                themeDark: isDark(),
              });
            } else if (b.charging && b.percent >= 100 && prevBatSnapshot.percent < 100) {
              showOsdPayload({ kind: 'battery', charging: true, value: 100, text: '电池已充满', duration: 2600, themeDark: isDark() });
            } else if (!b.charging && b.percent <= 20 && !prevBatSnapshot.lowWarned) {
              prevBatSnapshot.lowWarned = true;
              showOsdPayload({ kind: 'battery', charging: false, low: true, value: b.percent, text: '电量较低', duration: 3400, themeDark: isDark() });
            }
          }
          prevBatSnapshot = {
            charging: b.charging,
            percent: b.percent,
            lowWarned: prevBatSnapshot ? (b.percent > 24 ? false : Boolean(prevBatSnapshot.lowWarned || (!b.charging && b.percent <= 20))) : (!b.charging && b.percent <= 20),
          };
        }
        if (st && st.network) {
          const onl = Boolean(st.network.online);
          if (prevNetOnline !== null && onl !== prevNetOnline) {
            showOsdToast(onl ? '网络已恢复连接' : '网络连接已断开', onl ? 'wifi' : 'wifiOff', onl ? 2200 : 3000);
          }
          prevNetOnline = onl;
        }
      } catch (e) {}
    }
    // Live Windows 10 Notification sync (0.05ms idle mtime check + async snapshot copy -> 0ms main-thread stall!)
    if (!cfg || !cfg.notifications || cfg.notifications.enabled !== false) {
      notifications.pollAsync(false).then((nr) => {
        if (!nr || !nr.changed) return;
        perfGuard.runPhase('notifPost', () => {
          const notifPopVisible = Boolean(notifPopWin && !notifPopWin.isDestroyed() && notifPopWin.isVisible());
          const dndOn = Boolean(cfg && cfg.notifications && cfg.notifications.dnd);
          if (nr.newItems.length && (!cfg || !cfg.notifications || cfg.notifications.suppressNativeToast !== false)) {
            try { if (typeof sysctrl.suppressToastNow === 'function') sysctrl.suppressToastNow(); } catch (e) {}
          }
          if (!notifPopVisible && nr.newItems.length) {
            importantDotTracker.recordNewItems(nr.newItems, cfg && cfg.island, dndOn);
          }
          pushMenuBarUpdate();
          pushIslandUpdate();
          if (notifPopVisible) {
            notifications.markRead();
            importantDotTracker.clear();
            notifPopWin.webContents.send('notif:open', {
              themeDark: isDark(),
              enabled: notifications.isEnabled(),
              dnd: dndOn,
              items: decorateNotifItems(nr.items),
            });
          } else if (nr.newItems.length && !dndOn && (!cfg || !cfg.notifications || cfg.notifications.islandAlert !== false)) {
            const newest = nr.newItems[0];
            showOsdPayload({
              kind: 'toast',
              icon: 'notif',
              text: `${newest.app} · ${newest.title}`,
              subText: newest.body || '',
              notifItem: newest,
              duration: 3800,
              themeDark: isDark(),
            });
          }
        });
      }).catch(() => {});
    }
    const curTray = native.fn.FindWindowW('Shell_TrayWnd', null);
    if (curTray && lastTrayHwnd && curTray !== lastTrayHwnd) {
      logger.warn('shell', 'explorer taskbar restarted', { prevHwnd: lastTrayHwnd, curHwnd: curTray });
      // Windows Explorer restarted: re-apply taskbar mode, re-register AppBars & re-attach native OSD/Toast hooks!
      appBarFullscreenHint = false;
      fullscreenBaselineWorkRect = null;
      lastTopBarKey = '';
      lastBottomBarKey = '';
      if (typeof native.resetAppBars === 'function') native.resetAppBars();
      sys.applyTaskbarMode(cfg.taskbar.mode);
      layoutShellWindows();
      syncAudioOsdSuppression();
      syncNativeToastSuppression();
      syncKeyHook();
    }
    if (curTray) lastTrayHwnd = curTray;
    updateCrashGuard();
    if (tickCount % 3 === 0) rendererWatchdog();
    });
  }, 2000);
}

// ---------- App Launching & Commands ----------
function launchAppItem(item) {
  if (!item) return;
  if (item.uri) { shell.openExternal(item.uri).catch(() => {}); return; }
  if (item.lnkPath && fs.existsSync(item.lnkPath) && item.args) {
    shell.openPath(item.lnkPath).catch(() => {});
    return;
  }
  if (item.appId && (!item.path || path.basename(item.path).toLowerCase() === 'calc.exe')) {
    spawn('explorer.exe', [`shell:AppsFolder\\${item.appId}`], { detached: true, windowsHide: true }).unref();
    return;
  }
  if (item.path && fs.existsSync(item.path)) { shell.openPath(item.path).catch(() => {}); return; }
  if (item.appId) {
    spawn('explorer.exe', [`shell:AppsFolder\\${item.appId}`], { detached: true, windowsHide: true }).unref();
    return;
  }
  if (item.path) shell.openPath(item.path).catch(() => {});
}

function sendShortcutToActive(...vks) {
  if (lastNonSelfHwnd) {
    native.forceForeground(lastNonSelfHwnd);
    setTimeout(() => native.sendKeys(...vks), 60);
  }
}

function toggleTaskbarPeek() {
  if (cfg.taskbar.mode === 'hidden') {
    taskbarPeeked = !taskbarPeeked;
    native.setTaskbarVisible(taskbarPeeked);
    if (taskbarPeeked) native.setTaskbarAutoHide(false);
    else native.setTaskbarAutoHide(true);
    layoutShellWindows();
  } else if (cfg.taskbar.mode === 'normal') {
    config.set('taskbar.mode', 'hidden');
    taskbarPeeked = false;
    sys.applyTaskbarMode('hidden');
    layoutShellWindows();
    broadcast('config:update', cfg);
  } else {
    config.set('taskbar.mode', 'normal');
    taskbarPeeked = false;
    sys.applyTaskbarMode('normal');
    layoutShellWindows();
    broadcast('config:update', cfg);
  }
}

async function confirmPowerAction(label, args) {
  const res = await modalDialog.showMessageBox(settingsWin || undefined, {
    type: 'question',
    buttons: [`确定${label}`, '取消'],
    defaultId: 1,
    cancelId: 1,
    title: `MacDesk — ${label}`,
    message: `确定要立即${label}这台电脑吗？`,
    detail: '请确认已保存所有未保存的工作内容。',
  });
  if (res.response === 0) execFile('shutdown.exe', args);
}

async function executeCommand(cmdId) {
  switch (cmdId) {
    case 'settings': openSettings('overview'); break;
    case 'launchpad': toggleLaunchpad(); break;
    case 'stagewall': toggleStageWall(); break;
    case 'switcher': toggleSwitcher(); break;
    case 'timer': toggleTimer(); break;
    case 'colorpicker': startColorPicker(); break;
    case 'keepawake': toggleKeepAwake(); break;
    case 'pintop': pinActiveWindowTop(); break;
    case 'snap-left': snapActiveWindow('left'); break;
    case 'snap-right': snapActiveWindow('right'); break;
    case 'snap-center': snapActiveWindow('center'); break;
    case 'snap-max': snapActiveWindow('maximize'); break;
    case 'toggle-taskbar': toggleTaskbarPeek(); break;
    case 'toggle-dark': {
      const t = await sys.getWindowsTheme();
      await sys.setWindowsDarkMode(!t.dark);
      broadcast('theme:update', isDark());
      applyMenuBarBlur();
      pushMenuBarUpdate();
      pushDockUpdate(true);
      break;
    }
    case 'toggle-icons': native.setDesktopIcons(!native.desktopIconsVisible()); break;
    case 'lock': native.fn.LockWorkStation(); break;
    case 'sleep': native.sleep(); break;
    case 'empty-trash': native.emptyRecycleBin(); setTimeout(() => { getRecycleCount(true); pushDockUpdate(true); }, 400); break;
    case 'taskmgr': spawn('taskmgr.exe', [], { detached: true }).unref(); break;
    case 'nightshift': {
      const cur = (cfg && cfg.nightShift) || { enabled: false, warmth: 45 };
      applyNightShiftState(!cur.enabled, cur.warmth || 45, true);
      break;
    }
    case 'downloads': shell.openPath(app.getPath('downloads')); break;
    case 'control': spawn('control.exe', [], { detached: true }).unref(); break;
    case 'display-switch': {
      const sysRoot = process.env.SystemRoot || 'C:\\Windows';
      const exe = path.join(sysRoot, 'System32', 'DisplaySwitch.exe');
      try {
        spawn(fs.existsSync(exe) ? exe : 'DisplaySwitch.exe', [], { detached: true, windowsHide: false }).unref();
      } catch (e) {}
      break;
    }
    case 'restore-default': {
      taskbarPeeked = false;
      stopLiveWallpaperAndPersist();
      await sys.restoreOriginalState(cfg.original);
      sys.syncSessionAfterRestoreOriginal(cfg.original);
      config.set('taskbar.mode', cfg.original && cfg.original.taskbarAutoHide ? 'autohide' : 'normal');
      config.set('keys.winKeyAction', 'none');
      config.set('keys.interceptWinA', false);
      syncKeyHook();
      layoutShellWindows();
      broadcast('theme:update', isDark());
      broadcast('config:update', cfg);
      break;
    }
  }
}

// ---------- Native Menus ----------
function showMenuBarPopup(menuId, x, y) {
  let template = [];
  if (menuId === 'brand' || menuId === 'apple') {
    const isClassic = cfg && cfg.brandStyle === 'classic';
    template = [
      { label: isClassic ? '关于本机 (MacDesk)' : '关于 MacDesk', click: () => openSettings('about') },
      { label: '检查更新…', click: () => { openSettings('about'); runUpdateCheckInteractive(); } },
      { label: 'GitHub 开源主页 (github.com/ibi6/macdesk)', click: () => shell.openExternal(GITHUB_REPO_URL) },
      { type: 'separator' },
      { label: isClassic ? '系统设置…' : '偏好设置…', click: () => openSettings('overview') },
      { label: 'AI 额度监控…', click: () => openSettings('aiquota') },
      buildLiveWallpaperSubmenu(),
      { label: '生态增强工具…', click: () => openSettings('ecosystem') },
      { label: '导出故障诊断报告…', click: () => { exportDiagnosticsReport().catch(() => {}); } },
      { type: 'separator' },
      { label: 'Windows 系统设置', click: () => shell.openExternal('ms-settings:') },
      { label: isClassic ? '强制退出… (任务管理器)' : '任务管理器', click: () => executeCommand('taskmgr') },
      { type: 'separator' },
      { label: '锁定屏幕', click: () => executeCommand('lock') },
      { label: '睡眠', click: () => executeCommand('sleep') },
      { label: '重新启动…', click: () => confirmPowerAction('重新启动', ['/r', '/t', '0']) },
      { label: '关机…', click: () => confirmPowerAction('关机', ['/s', '/t', '0']) },
      { type: 'separator' },
      { label: '显示 / 隐藏 Windows 任务栏 (Alt+T)', click: () => toggleTaskbarPeek() },
      { label: '重新启动 MacDesk', click: () => relaunchCleanly() },
      { label: '退出 MacDesk (自动恢复任务栏)', click: () => quitCleanly() },
    ];
  } else if (menuId === 'app') {
    template = [
      { label: `当前应用：${lastActiveAppName}`, enabled: false },
      { type: 'separator' },
      { label: '最小化当前窗口', click: () => lastNonSelfHwnd && native.minimize(lastNonSelfHwnd) },
      { label: '最大化 / 还原', click: () => lastNonSelfHwnd && native.toggleMaximize(lastNonSelfHwnd) },
      { type: 'separator' },
      { label: `关闭 ${lastActiveAppName}`, click: () => lastNonSelfHwnd && native.closeWindow(lastNonSelfHwnd) },
    ];
  } else if (menuId === 'file') {
    template = [
      { label: '新建窗口 (Ctrl+N)', click: () => sendShortcutToActive(native.VK.CONTROL, 'N'.charCodeAt(0)) },
      { label: '新建标签页 (Ctrl+T)', click: () => sendShortcutToActive(native.VK.CONTROL, 'T'.charCodeAt(0)) },
      { label: '打开… (Ctrl+O)', click: () => sendShortcutToActive(native.VK.CONTROL, 'O'.charCodeAt(0)) },
      { label: '保存 (Ctrl+S)', click: () => sendShortcutToActive(native.VK.CONTROL, 'S'.charCodeAt(0)) },
      { type: 'separator' },
      { label: '关闭标签页 (Ctrl+W)', click: () => sendShortcutToActive(native.VK.CONTROL, 'W'.charCodeAt(0)) },
      { label: '关闭窗口 (Alt+F4)', click: () => lastNonSelfHwnd && native.closeWindow(lastNonSelfHwnd) },
    ];
  } else if (menuId === 'edit') {
    template = [
      { label: '撤销 (Ctrl+Z)', click: () => sendShortcutToActive(native.VK.CONTROL, 'Z'.charCodeAt(0)) },
      { label: '重做 (Ctrl+Y)', click: () => sendShortcutToActive(native.VK.CONTROL, 'Y'.charCodeAt(0)) },
      { type: 'separator' },
      { label: '剪切 (Ctrl+X)', click: () => sendShortcutToActive(native.VK.CONTROL, 'X'.charCodeAt(0)) },
      { label: '拷贝 (Ctrl+C)', click: () => sendShortcutToActive(native.VK.CONTROL, 'C'.charCodeAt(0)) },
      { label: '粘贴 (Ctrl+V)', click: () => sendShortcutToActive(native.VK.CONTROL, 'V'.charCodeAt(0)) },
      { label: '全选 (Ctrl+A)', click: () => sendShortcutToActive(native.VK.CONTROL, 'A'.charCodeAt(0)) },
      { type: 'separator' },
      { label: '查找 (Ctrl+F)', click: () => sendShortcutToActive(native.VK.CONTROL, 'F'.charCodeAt(0)) },
    ];
  } else if (menuId === 'view') {
    template = [
      { label: '切换深色 / 浅色模式', click: () => executeCommand('toggle-dark') },
      { label: '隐藏 / 显示桌面图标', click: () => executeCommand('toggle-icons') },
      { label: '显示 / 隐藏 Windows 任务栏 (Alt+T)', click: () => toggleTaskbarPeek() },
      { type: 'separator' },
      { label: '刷新当前应用 (F5)', click: () => sendShortcutToActive(0x74) },
      { label: '切换全屏 (F11)', click: () => sendShortcutToActive(0x7a) },
    ];
  } else if (menuId === 'window') {
    template = [
      { label: '最小化', click: () => lastNonSelfHwnd && native.minimize(lastNonSelfHwnd) },
      { label: '缩放 / 最大化 (Ctrl+Alt+Enter)', click: () => snapActiveWindow('maximize') },
      { label: '居中黄金比例 (Ctrl+Alt+C)', click: () => snapActiveWindow('center') },
      { label: '切换窗口置顶 (Ctrl+Alt+T)', click: () => pinActiveWindowTop() },
      { type: 'separator' },
      { label: '左半屏 (Ctrl+Alt+←)', click: () => snapActiveWindow('left') },
      { label: '右半屏 (Ctrl+Alt+→)', click: () => snapActiveWindow('right') },
      { label: '上半屏 (Ctrl+Alt+↑)', click: () => snapActiveWindow('top') },
      { label: '下半屏 (Ctrl+Alt+↓)', click: () => snapActiveWindow('bottom') },
      {
        label: '更多分屏布局',
        submenu: [
          { label: '左上四分屏', click: () => snapActiveWindow('top-left') },
          { label: '右上四分屏', click: () => snapActiveWindow('top-right') },
          { label: '左下四分屏', click: () => snapActiveWindow('bottom-left') },
          { label: '右下四分屏', click: () => snapActiveWindow('bottom-right') },
          { type: 'separator' },
          { label: '左 1/3 分屏', click: () => snapActiveWindow('left-third') },
          { label: '中 1/3 分屏', click: () => snapActiveWindow('center-third') },
          { label: '右 1/3 分屏', click: () => snapActiveWindow('right-third') },
        ],
      },
      { type: 'separator' },
      { label: '空间指挥台 (多窗实时墙)', click: () => toggleStageWall() },
      { label: '应用切换器 (Alt+`)', click: () => toggleSwitcher() },
      { label: '任务视图 (Win+Tab)', click: () => native.winKey(native.VK.TAB) },
      { label: '显示桌面 (Win+D)', click: () => native.winKey('D') },
    ];
  } else if (menuId === 'help') {
    template = [
      { label: '启动台 (Alt+F1)', click: () => toggleLaunchpad() },
      { type: 'separator' },
      { label: 'MacDesk 偏好设置', click: () => openSettings('overview') },
      { label: '推荐的开源生态工具', click: () => openSettings('ecosystem') },
      { type: 'separator' },
      { label: 'GitHub 开源主页 (github.com/ibi6/macdesk)', click: () => shell.openExternal(GITHUB_REPO_URL) },
      { label: '检查更新 (GitHub Releases)', click: () => shell.openExternal(GITHUB_RELEASES_URL) },
      { label: '反馈问题 / 提交建议 (Issues)', click: () => shell.openExternal(GITHUB_ISSUES_URL) },
    ];
  }

  return new Promise((resolve) => {
    popupNativeMenu(Menu.buildFromTemplate(template), { window: menubarWin, x, y, callback: () => resolve(true) }, `menubar:${menuId}`);
  });
}

function showDockContextMenu({ kind, raw }) {
  const tpl = [];
  if (kind === 'finder') {
    tpl.push(
      { label: '打开文件资源管理器', click: () => spawn('explorer.exe', [], { detached: true }).unref() },
      { label: '打开桌面文件夹', click: () => shell.openPath(app.getPath('desktop')) },
      { label: '打开下载文件夹', click: () => shell.openPath(app.getPath('downloads')) },
      { label: '打开文档文件夹', click: () => shell.openPath(app.getPath('documents')) },
    );
  } else if (kind === 'launchpad') {
    tpl.push(
      { label: '打开启动台 (Alt+F1)', click: () => toggleLaunchpad() },
    );
  } else if (kind === 'macdesk') {
    tpl.push(
      { label: '打开 MacDesk 偏好设置…', click: () => openSettings('overview') },
      { label: '快捷控制中心', click: () => toggleControlCenter() },
      { label: '通知中心', click: () => toggleNotifPop() },
      { label: '电源与快捷菜单 (Win)', click: () => togglePowerMenu() },
      { type: 'separator' },
      { label: '运行中的应用（后台托盘）', click: () => toggleTrayPop() },
      { label: '声音与独立混音器', click: () => toggleSoundPop() },
      buildLiveWallpaperSubmenu(),
      { label: 'GitHub 开源主页', click: () => shell.openExternal(GITHUB_REPO_URL) },
      { type: 'separator' },
      { label: '显示 / 隐藏 Windows 任务栏 (Alt+T)', click: () => toggleTaskbarPeek() },
      { label: '重新启动 MacDesk', click: () => relaunchCleanly() },
      { label: '退出 MacDesk (自动恢复任务栏)', click: () => quitCleanly() },
    );
  } else if (kind === 'downloads') {
    tpl.push({ label: '在资源管理器中打开“下载”', click: () => shell.openPath(app.getPath('downloads')) });
  } else if (kind === 'trash') {
    tpl.push(
      { label: '打开废纸篓', click: () => spawn('explorer.exe', ['shell:RecycleBinFolder'], { detached: true }).unref() },
      { label: '清空废纸篓…', click: () => confirmEmptyTrash() },
    );
  } else if (kind === 'bar') {
    tpl.push(
      { label: '添加固定程序到程序坞…', click: () => openSettings('dock') },
      { type: 'separator' },
      {
        label: cfg.dock.magnify ? '关闭悬停放大动效' : '开启悬停放大动效',
        click: () => {
          const nextMag = !cfg.dock.magnify;
          config.set('dock.magnify', nextMag);
          config.set('dock.hoverStyle', nextMag ? 'wave' : 'lift');
          layoutShellWindows();
          pushDockUpdate(true);
          broadcast('config:update', cfg);
        },
      },
      {
        label: '程序坞显示方式',
        submenu: [
          {
            label: '常驻显示（推荐 · 最大化自动全宽贴合）',
            type: 'radio',
            checked: effectiveDockHideMode() === 'never',
            click: () => {
              config.set('dock.hideMode', 'never');
              config.set('dock.autoHide', false);
              dockDodgedByWindow = false;
              refreshPrimaryWindowCoverage(native.getPrimaryMonitorInfo());
              layoutShellWindows();
              pushDockUpdate(true);
              pushDockBackdropState(true);
              broadcast('config:update', cfg);
            },
          },
          {
            label: '智能避让（桌面常驻 · 窗口最大化自动隐藏）',
            type: 'radio',
            checked: effectiveDockHideMode() === 'dodge',
            click: () => {
              config.set('dock.hideMode', 'dodge');
              config.set('dock.autoHide', false);
              refreshPrimaryWindowCoverage(native.getPrimaryMonitorInfo());
              layoutShellWindows();
              pushDockUpdate(true);
              pushDockBackdropState(true);
              broadcast('config:update', cfg);
            },
          },
          {
            label: '始终自动隐藏',
            type: 'radio',
            checked: effectiveDockHideMode() === 'always',
            click: () => {
              config.set('dock.hideMode', 'always');
              config.set('dock.autoHide', true);
              dockAutoShown = false;
              layoutShellWindows();
              pushDockUpdate(true);
              pushDockBackdropState(true);
              broadcast('config:update', cfg);
            },
          },
        ],
      },
      { label: '切换深色 / 浅色模式', click: () => executeCommand('toggle-dark') },
    );
  } else if (raw) {
    const wins = raw.windows || [];
    if (wins.length > 0) {
      for (const w of wins.slice(0, 6)) {
        tpl.push({ label: (w.title || raw.name).slice(0, 36), click: () => native.forceForeground(w.hwnd) });
      }
      tpl.push({ type: 'separator' });
    }
    tpl.push({ label: '打开新窗口', click: () => launchAppItem(raw) });
    if (raw.path && fs.existsSync(raw.path)) {
      tpl.push({ label: '在资源管理器中显示', click: () => shell.showItemInFolder(raw.path) });
    }
    if (kind === 'pinned') {
      tpl.push({ label: '从程序坞中移除', click: () => unpinDockItem(raw.id) });
    } else if (kind === 'running' && raw.path) {
      tpl.push({ label: '在程序坞中保留 (固定)', click: () => pinFileToDock(raw.path, raw.name) });
    }
    if (wins.length > 0) {
      tpl.push({ type: 'separator' });
      tpl.push({
        label: wins.length > 1 ? `关闭全部窗口 (${wins.length})` : '退出应用',
        click: () => { for (const w of wins) native.closeWindow(w.hwnd); },
      });
    }
  }
  tpl.push({ type: 'separator' }, { label: '程序坞偏好设置…', click: () => openSettings('dock') });
  dockMenuOpen = true;
  dockMenuOpenAt = Date.now();
  popupNativeMenu(Menu.buildFromTemplate(tpl), { window: dockWin, callback: () => { dockMenuOpen = false; } }, `dock:${kind || 'item'}`);
}

// ---------- Pin Operations ----------
function pinFileToDock(filePath, customName) {
  if (!filePath) return null;
  let target = filePath;
  let lnkPath = null;
  let args = '';
  let iconKey = filePath;
  let rawBase = path.basename(filePath, path.extname(filePath));
  if (/\.lnk$/i.test(filePath)) {
    lnkPath = filePath;
    try {
      const sc = shell.readShortcutLink(filePath);
      if (sc && sc.target) target = sc.target;
      if (sc && sc.args) args = sc.args;
      iconKey = (sc && sc.icon) ? sc.icon : (args ? filePath : target);
    } catch (e) {}
  } else {
    iconKey = target;
  }
  const name = customName || (friendlyAppName(target, rawBase) || rawBase);
  const pins = cfg.pins || [];
  const norm = normalizePath(target);
  const normLnk = lnkPath ? normalizePath(lnkPath) : '';
  if (pins.some((p) => (args && normLnk ? normalizePath(p.lnkPath) === normLnk : (!p.args && normalizePath(p.path) === norm)))) {
    return null;
  }
  const item = {
    id: 'pin-' + Date.now() + '-' + Math.floor(Math.random() * 999),
    name,
    path: target,
    lnkPath,
    args: args || undefined,
    iconKey,
  };
  pins.push(item);
  config.set('pins', pins);
  pushDockUpdate(true);
  broadcast('config:update', cfg);
  return item;
}

function pinAppToDock(appItem) {
  if (!appItem) return null;
  const pins = cfg.pins || [];
  if (pins.some((p) => (p.appId && p.appId === appItem.appId) || (p.path && appItem.path && normalizePath(p.path) === normalizePath(appItem.path)))) {
    return null;
  }
  const item = {
    id: 'pin-' + Date.now() + '-' + Math.floor(Math.random() * 999),
    name: appItem.name,
    path: appItem.path || null,
    appId: appItem.appId || null,
    iconKey: appItem.iconKey || appItem.path,
  };
  pins.push(item);
  config.set('pins', pins);
  pushDockUpdate(true);
  broadcast('config:update', cfg);
  return item;
}

function removeOwnedPinIcon(iconPath) {
  if (!iconPath || typeof iconPath !== 'string') return;
  try {
    const dir = path.join(app.getPath('userData'), 'pin-icons');
    if (path.resolve(iconPath).startsWith(path.resolve(dir) + path.sep) && fs.existsSync(iconPath)) {
      fs.unlinkSync(iconPath);
    }
  } catch (e) {}
}

function unpinDockItem(id) {
  const removed = (cfg.pins || []).find((p) => p.id === id);
  if (removed && removed.customIcon) removeOwnedPinIcon(removed.customIcon);
  config.set('pins', (cfg.pins || []).filter((p) => p.id !== id));
  pushDockUpdate(true);
  broadcast('config:update', cfg);
}

// ---------- System Tray ----------
function setupTray(allowRetry = true) {
  if (tray && !tray.isDestroyed()) return true;
  try {
    tray = new Tray(createTrayIcon());
    tray.setToolTip('MacDesk - 点击打开偏好设置');
    let trayMenuTok = 0;
    const trayContextMenu = Menu.buildFromTemplate([
      { label: '打开 MacDesk 偏好设置', click: () => openSettings('overview') },
      { type: 'separator' },
      { label: '启动台 (Alt+F1)', click: () => toggleLaunchpad() },
      { label: '空间指挥台 · 多窗实时墙', click: () => toggleStageWall() },
      { label: '添加桌面小组件…', click: () => openWidgetGallery() },
      { label: '应用切换器 (Alt+`)', click: () => toggleSwitcher() },
      {
        label: '动态壁纸快捷控制',
        submenu: [
          {
            label: '暂停 / 继续动态壁纸',
            click: () => {
              if (!liveWall || !liveWall.getState().active) { openSettings('wallpapers'); return; }
              const st = liveWall.getState();
              const isMan = Array.isArray(st.pauseReasons) && st.pauseReasons.includes('manual');
              liveWall.setPauseReason('manual', !isMan);
              showOsdToast(!isMan ? '动态壁纸已暂停' : '动态壁纸已继续播放', 'check', 1400);
            },
          },
          { label: '切换下一张动态壁纸', click: () => { switchToNextLiveWallpaper(false); } },
          {
            label: '停止动态壁纸（恢复静态桌面）',
            click: () => {
              stopLiveWallpaperAndPersist();
              lpWallCache = { key: '', dataUrl: '' };
              setTimeout(prewarmLaunchpadWallSlice, 400);
              showOsdToast('已停止动态壁纸', 'check', 1500);
            },
          },
          { type: 'separator' },
          { label: '打开高清动态壁纸库…', click: () => openSettings('wallpapers') },
        ],
      },
      { label: '显示 / 隐藏 Windows 任务栏 (Alt+T)', click: () => toggleTaskbarPeek() },
      { type: 'separator' },
      { label: '切换深色 / 浅色模式', click: () => executeCommand('toggle-dark') },
      { label: '隐藏 / 显示桌面图标', click: () => executeCommand('toggle-icons') },
      { label: '恢复 Windows 原生任务栏', click: () => { taskbarPeeked = false; config.set('taskbar.mode', 'normal'); sys.applyTaskbarMode('normal'); layoutShellWindows(); } },
      { label: '检查更新…', click: () => { openSettings('about'); runUpdateCheckInteractive(); } },
      { label: '关于 MacDesk', click: () => openSettings('about') },
      { label: '打开运行日志目录', click: () => { const d = logger.getLogDir(); if (d) shell.openPath(d).catch(() => {}); } },
      { type: 'separator' },
      { label: 'GitHub 开源主页 (github.com/ibi6/macdesk)', click: () => shell.openExternal(GITHUB_REPO_URL) },
      { label: '重新启动 MacDesk', click: () => relaunchCleanly() },
      { label: '退出 MacDesk (自动恢复任务栏)', click: () => quitCleanly() },
    ]);
    trayContextMenu.on('menu-will-show', () => {
      if (!trayMenuTok) trayMenuTok = perfGuard.beginModal('tray-menu');
    });
    trayContextMenu.on('menu-will-close', () => {
      if (trayMenuTok) {
        const t = trayMenuTok;
        trayMenuTok = 0;
        perfGuard.endModal(t);
      }
    });
    // Use explicit right-click handler so perfGuard.beginModal('tray-menu') ALWAYS brackets
    // Win32 TrackPopupMenu BEFORE Electron's native message loop blocks (eliminates false stall logs!).
    tray.on('right-click', () => {
      if (!tray || tray.isDestroyed()) return;
      if (!trayMenuTok) trayMenuTok = perfGuard.beginModal('tray-menu');
      try {
        tray.popUpContextMenu(trayContextMenu);
      } finally {
        if (trayMenuTok) {
          const t = trayMenuTok;
          trayMenuTok = 0;
          perfGuard.endModal(t);
        }
      }
    });
    tray.on('click', () => openSettings('overview'));
    tray.on('double-click', () => openSettings('overview'));
    return true;
  } catch (e) {
    logger.warn('tray', 'setupTray failed', { message: e && e.message, allowRetry });
    tray = null;
    if (allowRetry && !isCleaningUp) {
      setTimeout(() => { if (!isCleaningUp) setupTray(false); }, 900);
    }
    return false;
  }
}

let hwVolQueue = Promise.resolve();
function handleHardwareVolKey(kind, fine) {
  const step = fine ? 1 : Math.max(1, Math.min(10, Number(cfg && cfg.osd && cfg.osd.volumeStep) || 2));
  hwVolQueue = hwVolQueue.then(async () => {
    const raw = kind === 'mute'
      ? await sysctrl.toggleMute()
      : await sysctrl.stepVolume(kind === 'up' ? step : -step);
    const s = effectiveAudioState(raw);
    prevAudioSnapshot = { ...s };
    pushMenuBarUpdate();
    pushIslandUpdate();
    pushAudioVolToPopovers(s);
    showOsd('volume', s.volume, s.muted, { deviceName: s.deviceName, playPip: true, forceShow: true });
  }).catch(() => {});
}

let mediaKeyTimer = null;
function handleHardwareMediaKey(act) {
  clearTimeout(mediaKeyTimer);
  mediaKeyTimer = setTimeout(() => {
    sysctrl.refreshMedia();
    setTimeout(() => {
      const m = resolveEffectiveMedia();
      const s = sysctrl.peek() || { volume: 50, muted: false, deviceName: '' };
      if (m && m.active && m.title) {
        showOsd('media', s.volume, s.muted, { mediaAction: act, deviceName: s.deviceName, duration: 1900, forceShow: true });
      } else {
        const txt = act === 'next' ? '下一曲' : (act === 'prev' ? '上一曲' : '播放 / 暂停');
        showOsdToast(txt, 'media', 1200);
      }
      pushIslandUpdate();
    }, 150);
  }, 140);
}

function pushAudioVolToPopovers(s) {
  if (!s) return;
  const payload = { volume: s.volume, muted: Boolean(s.muted), deviceName: s.deviceName || '' };
  if (soundPopWin && !soundPopWin.isDestroyed() && soundPopWin.isVisible()) {
    try { soundPopWin.webContents.send('audio:volUpdate', payload); } catch (e) {}
  }
  if (controlCenterWin && !controlCenterWin.isDestroyed() && controlCenterWin.isVisible()) {
    try { controlCenterWin.webContents.send('audio:volUpdate', payload); } catch (e) {}
  }
}

function syncAudioOsdSuppression() {
  const hideNative = Boolean(!cfg || !cfg.osd || cfg.osd.replaceNative !== false);
  sysctrl.setHideNativeOsd(hideNative);
}

function syncNativeToastSuppression() {
  const notifOn = Boolean(!cfg || !cfg.notifications || cfg.notifications.enabled !== false);
  const suppress = Boolean(notifOn && (!cfg || !cfg.notifications || cfg.notifications.suppressNativeToast !== false));
  if (typeof sysctrl.setHideNativeToast === 'function') {
    sysctrl.setHideNativeToast(suppress);
  }
}

function syncKeyHook() {
  if (!cfg) return;
  const keys = cfg.keys || {};
  const replaceNative = !cfg.osd || cfg.osd.replaceNative !== false;
  const flags = {
    winTap: keys.winKeyAction === 'powermenu' || keys.winKeyAction === 'launchpad',
    winS: false,
    winA: Boolean(keys.interceptWinA),
    volKeys: replaceNative,
    mediaObserve: replaceNative,
  };
  const cbs = {
    onWinTap: () => {
      const act = cfg && cfg.keys && cfg.keys.winKeyAction;
      if (act === 'powermenu') togglePowerMenu();
      else if (act === 'launchpad') toggleLaunchpad();
    },
    onWinA: () => toggleControlCenter(),
    onVolKey: (kind, fine) => handleHardwareVolKey(kind, fine),
    onMediaKey: (act) => handleHardwareMediaKey(act),
  };
  if (keyhook.isRunning()) keyhook.update(flags);
  else keyhook.start(flags, cbs);
}

function applyLaunchpadHotkey() {
  if (registeredLaunchpadHotkey) {
    try { globalShortcut.unregister(registeredLaunchpadHotkey); } catch (e) {}
    registeredLaunchpadHotkey = '';
  }
  const hk = (cfg && cfg.launchpad && cfg.launchpad.hotkey) || 'Alt+F1';
  if (!hk || hk === 'none') return;
  try {
    if (globalShortcut.register(hk, toggleLaunchpad)) registeredLaunchpadHotkey = hk;
  } catch (e) {}
}

function applyStageWallHotkey() {
  if (registeredStageWallHotkey) {
    try { globalShortcut.unregister(registeredStageWallHotkey); } catch (e) {}
    registeredStageWallHotkey = '';
  }
  const sw = (cfg && cfg.stageWall) || {};
  if (sw.enabled === false) return;
  const hk = sw.hotkey || 'Alt+Space';
  if (!hk || hk === 'none') return;
  // Never steal Launchpad's explicitly assigned shortcut
  if (registeredLaunchpadHotkey && hk.toLowerCase() === registeredLaunchpadHotkey.toLowerCase()) return;
  try {
    if (globalShortcut.register(hk, () => toggleStageWall())) registeredStageWallHotkey = hk;
  } catch (e) {}
}

function buildHealthSnapshot() {
  let browserKB = 0, rendererKB = 0, gpuKB = 0, totalKB = 0;
  try {
    for (const m of app.getAppMetrics()) {
      const ws = Number(m && m.memory && m.memory.workingSetSize) || 0;
      totalKB += ws;
      if (m.type === 'Browser') browserKB += ws;
      else if (m.type === 'Tab') rendererKB += ws;
      else if (m.type === 'GPU') gpuKB += ws;
    }
  } catch (e) {}
  const allWins = BrowserWindow.getAllWindows().filter((w) => w && !w.isDestroyed());
  const toMB = (kb) => Math.round((kb / 1024) * 10) / 10;
  return {
    dock: Boolean(dockWin && !dockWin.isDestroyed() && cfg && cfg.dock.enabled),
    menubar: Boolean(menubarWin && !menubarWin.isDestroyed() && cfg && cfg.menubar.enabled),
    island: Boolean(islandWin && !islandWin.isDestroyed() && isIslandEffectivelyEnabled()),
    widgets: Boolean(widgetsWin && !widgetsWin.isDestroyed() && cfg && cfg.widgets && cfg.widgets.enabled),
    sysctrl: Boolean(sysctrl.peek()),
    keyhook: Boolean(keyhook && typeof keyhook.isRunning === 'function' && keyhook.isRunning()),
    snapshot: Boolean(cfg && cfg.original),
    version: app.getVersion(),
    windowCount: allWins.length,
    visibleWindowCount: allWins.filter((w) => w.isVisible()).length,
    memory: {
      browserMB: toMB(browserKB),
      rendererMB: toMB(rendererKB),
      gpuMB: toMB(gpuKB),
      totalElectronMB: toMB(totalKB),
    },
  };
}

function runUpdateCheckInteractive() {
  if (!updater) return Promise.resolve(null);
  const u = (cfg && cfg.updates) || {};
  return updater.checkForUpdates({
    silent: false,
    skippedVersion: u.skippedVersion || '',
    mirror: u.mirror || '',
  }).catch(() => null);
}

async function exportDiagnosticsReport() {
  const now = new Date();
  const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}-${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}`;
  const defaultPath = path.join(app.getPath('desktop'), `MacDesk-Diagnostic-${stamp}.txt`);
  const res = await modalDialog.showSaveDialog(settingsWin || undefined, {
    title: '导出 MacDesk 故障诊断报告（已自动隐藏密钥）',
    defaultPath,
    filters: [{ name: '诊断报告文本', extensions: ['txt'] }],
  });
  if (res.canceled || !res.filePath) return { ok: false };
  try {
    logger.flushSync();
    const logData = logger.readRecent({ limit: 300, level: 'all' });
    const disp = primaryDisplay();
    const report = updaterMod.buildDiagnosticsReport({
      appVersion: app.getVersion(),
      isPackaged: Boolean(app.isPackaged),
      electron: process.versions.electron || '',
      node: process.versions.node || '',
      chrome: process.versions.chrome || '',
      display: disp ? `${disp.bounds.width}x${disp.bounds.height}@${disp.scaleFactor}` : '',
      health: buildHealthSnapshot(),
      config: cfg,
      logs: (logData && Array.isArray(logData.lines)) ? logData.lines : [],
    });
    fs.writeFileSync(res.filePath, report, 'utf8');
    shell.showItemInFolder(res.filePath);
    return { ok: true, path: res.filePath };
  } catch (e) {
    return { ok: false, error: (e && e.message) || '写入诊断报告失败' };
  }
}

// ---------- IPC Handlers ----------
let ipcTelemetryInstalled = false;
function installIpcTelemetry() {
  if (ipcTelemetryInstalled) return;
  ipcTelemetryInstalled = true;
  const origHandle = ipcMain.handle.bind(ipcMain);
  const origOn = ipcMain.on.bind(ipcMain);
  const HIGH_FREQ_CHANNELS = new Set(['dock:hitRect', 'island:hitRect', 'dock:cursor']);
  ipcMain.handle = (channel, listener) => origHandle(channel, (...args) => {
    perfGuard.setLastIpc(channel);
    return listener(...args);
  });
  ipcMain.on = (channel, listener) => origOn(channel, (...args) => {
    if (!HIGH_FREQ_CHANNELS.has(channel)) perfGuard.setLastIpc(channel);
    return listener(...args);
  });
}

function setupIpc() {
  installIpcTelemetry();
  ipcMain.handle('config:get', () => cfg);
  const LAYOUT_KEYS = new Set([
    'dock.enabled', 'dock.hideMode', 'dock.autoHide', 'dock.reserve', 'dock.iconSize', 'dock.bottomOffset',
    'dock.magnify', 'dock.magnifySize', 'dock.hoverStyle',
    'menubar.enabled', 'menubar.reserve', 'menubar.blur',
    'island', 'island.enabled', 'island.placement', 'island.style', 'island.collapseWhenAllOff', 'island.modules',
    'widgets.enabled', 'taskbar.mode',
  ]);
  ipcMain.handle('config:set', (_e, key, value) => {
    config.set(key, value);
    if (key === 'dock.hideMode') {
      config.set('dock.autoHide', value === 'always');
      if (value === 'always') {
        dockAutoShown = false;
      } else if (value === 'never') {
        dockDodgedByWindow = false;
        dockAutoShown = true;
      }
      refreshPrimaryWindowCoverage(native.getPrimaryMonitorInfo());
      pushDockBackdropState(true);
    } else if (key === 'dock.autoHide') {
      config.set('dock.hideMode', value ? 'always' : 'never');
      if (value) dockAutoShown = false;
      else { dockDodgedByWindow = false; dockAutoShown = true; }
      refreshPrimaryWindowCoverage(native.getPrimaryMonitorInfo());
      pushDockBackdropState(true);
    } else if (key === 'dock.adaptiveBackdrop' || key === 'dock.reserve' || key === 'taskbar.mode') {
      refreshPrimaryWindowCoverage(native.getPrimaryMonitorInfo());
      pushDockBackdropState(true);
    } else if (key === 'menubar.adaptiveBackdrop') {
      refreshPrimaryWindowCoverage(native.getPrimaryMonitorInfo());
      pushIslandUpdate(true);
    }
    if (key === 'brandStyle') {
      const curLogo = (cfg.menubar && cfg.menubar.logoStyle) || 'macdesk';
      if (value === 'classic' && curLogo !== 'custom') config.set('menubar.logoStyle', 'classic');
      else if (value === 'clean' && curLogo === 'classic') config.set('menubar.logoStyle', 'macdesk');
    } else if (key === 'menubar.logoStyle') {
      if (value === 'classic') config.set('brandStyle', 'classic');
      else if (value === 'macdesk' || value === 'sparkle' || value === 'command') config.set('brandStyle', 'clean');
    }
    if (key.startsWith('keys.') || key.startsWith('osd.')) {
      syncAudioOsdSuppression();
      syncKeyHook();
    }
    if (key === 'launchpad.hotkey') {
      applyLaunchpadHotkey();
      applyStageWallHotkey();
    }
    if (key === 'stageWall' || key.startsWith('stageWall.')) {
      syncProxyMonitorConfig();
      applyStageWallHotkey();
      if (key === 'stageWall.proxyControllerUrl' || key === 'stageWall.proxySecret' || key === 'stageWall.showProxyInMenuBar') {
        proxyMonitor.poll(true).then(() => pushMenuBarUpdate(true)).catch(() => {});
      } else {
        pushMenuBarUpdate(true);
      }
    }
    if (key.startsWith('dynamicWallpaper.')) checkDynamicWallpaper(true);
    if (key === 'liveWallpaper' || key.startsWith('liveWallpaper.')) {
      if (key === 'liveWallpaper.dayNightEnabled' && value) config.set('liveWallpaper.slideshowEnabled', false);
      if (key === 'liveWallpaper.slideshowEnabled' && value) config.set('liveWallpaper.dayNightEnabled', false);
      syncLiveWallpaperPolicies();
      syncLiveWallpaperSlideshow();
      if (key === 'liveWallpaper.dayNightEnabled' || key === 'liveWallpaper.dayId' || key === 'liveWallpaper.nightId' || key === 'liveWallpaper.dayNightSyncTheme') {
        lastLiveWallDayNightPeriod = '';
        checkLiveWallpaperDayNight(true).catch(() => {});
      }
    }
    if (key === 'nightShift.autoSchedule') { lastNightShiftAuto = null; checkNightShiftSchedule(); }
    if (key === 'island' || key.startsWith('island.')) {
      islandCfgVersion++;
    }
    if (key === 'aiQuota' || key.startsWith('aiQuota.')) {
      syncAiQuotaTracker();
      pushMenuBarUpdate(true);
      pushWidgetsUpdate(true);
      pushAiQuotaPopUpdate();
    }
    if (LAYOUT_KEYS.has(key) || key.startsWith('island.modules.')) layoutShellWindows();
    if (key === 'theme') {
      broadcast('theme:update', isDark());
      applyMenuBarBlur();
    }
    if (key === 'notifications' || key.startsWith('notifications.')) {
      syncNativeToastSuppression();
    }
    if (key === 'notifications.enabled' || key === 'notifications') {
      const notifOn = Boolean(!cfg.notifications || cfg.notifications.enabled !== false);
      notifications.setEnabled(notifOn);
      if (!notifOn) importantDotTracker.clear();
      if (notifOn) {
        notifications.pollAsync(true).then(() => {
          pushMenuBarUpdate(true);
          pushIslandUpdate(true);
          if (notifPopWin && !notifPopWin.isDestroyed() && notifPopWin.isVisible()) {
            notifPopWin.webContents.send('notif:open', {
              themeDark: isDark(),
              enabled: true,
              dnd: Boolean(cfg && cfg.notifications && cfg.notifications.dnd),
              items: decorateNotifItems(notifications.getVisibleItems()),
            });
          }
        }).catch(() => {});
      } else if (notifPopWin && !notifPopWin.isDestroyed() && notifPopWin.isVisible()) {
        notifPopWin.webContents.send('notif:open', {
          themeDark: isDark(),
          enabled: false,
          dnd: Boolean(cfg && cfg.notifications && cfg.notifications.dnd),
          items: [],
        });
      }
    }
    if (key.startsWith('dock.') || key === 'theme') pushDockUpdate(true);
    if (key === 'brandStyle' || key.startsWith('menubar.') || key === 'island' || key.startsWith('island.') || key.startsWith('notifications.') || key === 'theme') pushMenuBarUpdate(true);
    if (key === 'island' || key.startsWith('island.') || key.startsWith('notifications.')) pushIslandUpdate(true);
    if (key.startsWith('widgets.')) pushWidgetsUpdate(true);
    broadcast('config:update', cfg);
    return cfg;
  });

  ipcMain.handle('menubar:pickLogo', async () => {
    const res = await modalDialog.showOpenDialog(settingsWin || undefined, {
      title: '选择顶部菜单栏自定义徽标图片',
      filters: [{ name: '图标 / 图片', extensions: ['png', 'svg', 'ico', 'jpg', 'jpeg', 'webp'] }],
      properties: ['openFile'],
    });
    if (res.canceled || !res.filePaths || !res.filePaths[0]) return null;
    const fp = res.filePaths[0];
    try {
      let dataUrl = '';
      if (/\.svg$/i.test(fp)) {
        const raw = fs.readFileSync(fp);
        if (raw.length > 131072) return { error: 'SVG 文件过大（需小于 128KB）' };
        dataUrl = 'data:image/svg+xml;base64,' + raw.toString('base64');
      } else {
        const img = nativeImage.createFromPath(fp);
        if (img.isEmpty()) return { error: '无法解析该图片文件' };
        const sz = img.getSize();
        const scaled = (sz.width > 48 || sz.height > 48)
          ? img.resize(sz.width >= sz.height ? { width: 48 } : { height: 48 })
          : img;
        dataUrl = scaled.toDataURL();
      }
      config.set('menubar.customLogo', dataUrl);
      config.set('menubar.logoStyle', 'custom');
      pushMenuBarUpdate(true);
      broadcast('config:update', cfg);
      return { ok: true, dataUrl };
    } catch (e) {
      return { error: '读取自定义徽标失败' };
    }
  });

  ipcMain.handle('menubar:clearLogo', () => {
    config.set('menubar.customLogo', '');
    config.set('menubar.logoStyle', cfg.brandStyle === 'classic' ? 'classic' : 'macdesk');
    pushMenuBarUpdate(true);
    broadcast('config:update', cfg);
    return { ok: true };
  });

  ipcMain.handle('preset:apply', async (_e, name) => {
    taskbarPeeked = false;
    if (name === 'immersive') {
      config.set('dock.enabled', true);
      config.set('dock.hideMode', 'never');
      config.set('dock.autoHide', false);
      config.set('dock.reserve', true);
      config.set('dock.adaptiveBackdrop', true);
      config.set('dock.magnify', true);
      config.set('dock.hoverStyle', 'wave');
      config.set('menubar.enabled', true);
      config.set('menubar.blur', true);
      config.set('menubar.reserve', true);
      config.set('menubar.adaptiveBackdrop', true);
      config.set('taskbar.mode', 'hidden');
      sys.applyTaskbarMode('hidden');
      native.setDesktopIcons(false);
    } else if (name === 'balanced') {
      config.set('dock.enabled', true);
      config.set('dock.hideMode', 'never');
      config.set('dock.autoHide', false);
      config.set('dock.reserve', false);
      config.set('dock.adaptiveBackdrop', true);
      config.set('dock.magnify', true);
      config.set('dock.hoverStyle', 'wave');
      config.set('menubar.enabled', true);
      config.set('menubar.blur', true);
      config.set('menubar.reserve', true);
      config.set('menubar.adaptiveBackdrop', true);
      config.set('taskbar.mode', 'normal');
      sys.applyTaskbarMode('normal');
      native.setDesktopIcons(true);
    }
    refreshPrimaryWindowCoverage(native.getPrimaryMonitorInfo());
    pushDockBackdropState(true);
    layoutShellWindows();
    pushDockUpdate(true);
    pushMenuBarUpdate();
    broadcast('config:update', cfg);
    return true;
  });

  ipcMain.handle('system:restoreOriginal', async () => { await executeCommand('restore-default'); return true; });
  ipcMain.handle('win:openSettings', (_e, tab) => openSettings(tab));
  ipcMain.handle('shell:openExternal', (_e, url) => {
    if (typeof url !== 'string' || !/^(https?:|mailto:|ms-settings:)/i.test(url)) return false;
    return shell.openExternal(url);
  });
  ipcMain.handle('shell:openPath', (_e, p) => shell.openPath(p));
  ipcMain.handle('shell:showInFolder', (_e, p) => { if (p) shell.showItemInFolder(p); });
  ipcMain.handle('app:relaunch', () => relaunchCleanly());
  ipcMain.handle('app:quit', () => quitCleanly());

  ipcMain.on('win:setIgnoreMouse', (e, ignore, forward) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    if (win && !win.isDestroyed()) win.setIgnoreMouseEvents(Boolean(ignore), { forward: Boolean(forward) });
  });
  ipcMain.on('dock:hitRect', (_e, rect) => { dockHitRect = rect || null; });
  ipcMain.on('win:hideMe', (e) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    if (win === stageWallWin) { closeStageWall(); return; }
    if (win && !win.isDestroyed()) win.hide();
  });
  ipcMain.on('osd:hide', (_e, seq) => {
    if (typeof seq === 'number' && seq !== osdShowSeq) return;
    if (osdWin && !osdWin.isDestroyed() && osdWin.isVisible()) osdWin.hide();
  });
  ipcMain.on('win:control', (e, act) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    if (!win || win.isDestroyed()) return;
    if (act === 'close') win.close();
    else if (act === 'minimize') win.minimize();
    else if (act === 'maximize') { if (win.isMaximized()) win.unmaximize(); else win.maximize(); }
  });
  ipcMain.on('win:resizeMe', (e, w, h) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    if (win && !win.isDestroyed()) {
      const b = win.getBounds();
      const nw = Math.round(w);
      const nh = Math.round(h);
      if (win === powerMenuWin) {
        const minY = primaryDisplay().bounds.y + 42;
        const ny = Math.max(minY, b.y + b.height - nh);
        win.setBounds({ x: b.x, y: ny, width: nw, height: nh });
      } else {
        win.setBounds({ x: b.x, y: b.y, width: nw, height: nh });
      }
    }
  });

  // Dock IPC
  ipcMain.handle('dock:state', async () => {
    lastDockStateServedAt = Date.now();
    const wins = await native.listAppWindowsAsync(selfPids());
    return buildDockPayload(wins);
  });
  ipcMain.handle('dock:click', (_e, item, newWindow) => {
    if (!item) return;
    const wins = (item.windows || []).filter((w) => w && w.hwnd && native.fn.IsWindow(w.hwnd));
    if (newWindow || wins.length === 0) {
      if (!newWindow) {
        const key = String(item.id || item.path || item.appId || item.uri || item.name || '').toLowerCase();
        const now = Date.now();
        if (key) {
          const prev = dockLaunchCooldown.get(key) || 0;
          if (now - prev < 550) return;
          dockLaunchCooldown.set(key, now);
          if (dockLaunchCooldown.size > 32) {
            for (const [k, ts] of dockLaunchCooldown.entries()) {
              if (now - ts > 3000) dockLaunchCooldown.delete(k);
            }
          }
        }
      }
      launchAppItem(item);
      return;
    }
    const activeIdx = wins.findIndex((w) => w.hwnd === lastNonSelfHwnd);
    if (activeIdx >= 0 && !native.isIconic(wins[activeIdx].hwnd)) {
      if (wins.length === 1) native.minimize(wins[0].hwnd);
      else native.forceForeground(wins[(activeIdx + 1) % wins.length].hwnd);
    } else {
      const firstVisible = wins.find((w) => !native.isIconic(w.hwnd)) || wins[0];
      native.forceForeground(firstVisible.hwnd);
    }
    setTimeout(() => pushDockUpdate(true), 120);
  });
  ipcMain.handle('dock:cycleWindow', (_e, item, delta = 1) => {
    const wins = ((item && item.windows) || []).filter((w) => w && w.hwnd && native.fn.IsWindow(w.hwnd));
    if (!wins.length) return false;
    const activeIdx = wins.findIndex((w) => w.hwnd === lastNonSelfHwnd);
    const step = delta >= 0 ? 1 : -1;
    const nextIdx = activeIdx >= 0 ? (activeIdx + step + wins.length) % wins.length : 0;
    return native.forceForeground(wins[nextIdx].hwnd);
  });
  ipcMain.handle('dock:contextMenu', (_e, info) => showDockContextMenu(info));
  ipcMain.handle('dock:pinFile', (_e, fp) => pinFileToDock(fp));
  ipcMain.handle('dock:trashFile', async (_e, fp) => {
    if (!fp) return false;
    try {
      await shell.trashItem(fp);
      setTimeout(() => { getRecycleCount(true); pushDockUpdate(true); }, 300);
      return true;
    } catch (e) { return false; }
  });
  ipcMain.handle('dock:pinApp', (_e, appItem) => pinAppToDock(appItem));
  ipcMain.handle('dock:unpin', (_e, id) => unpinDockItem(id));
  ipcMain.handle('dock:updatePin', (_e, id, patch) => {
    const pins = cfg.pins || [];
    const hit = pins.find((p) => p.id === id);
    if (!hit || !patch || typeof patch !== 'object') return null;
    if (typeof patch.name === 'string' && patch.name.trim()) hit.name = patch.name.trim().slice(0, 36);
    if (patch.resetIcon) {
      if (hit.customIcon) removeOwnedPinIcon(hit.customIcon);
      delete hit.customIcon;
      delete hit.customIconAt;
    }
    config.set('pins', pins);
    pushDockUpdate(true);
    broadcast('config:update', cfg);
    return hit;
  });
  ipcMain.handle('dock:pickCustomIcon', async (_e, id) => {
    const pins = cfg.pins || [];
    const hit = pins.find((p) => p.id === id);
    if (!hit) return null;
    const res = await modalDialog.showOpenDialog(settingsWin || undefined, {
      title: `为「${hit.name}」选择自定义图标`,
      properties: ['openFile'],
      filters: [{ name: '图片与图标', extensions: ['png', 'ico', 'jpg', 'jpeg', 'webp', 'svg'] }],
    });
    if (res.canceled || !res.filePaths[0]) return null;
    try {
      const src = res.filePaths[0];
      const ext = path.extname(src).toLowerCase() || '.png';
      const dir = path.join(app.getPath('userData'), 'pin-icons');
      fs.mkdirSync(dir, { recursive: true });
      const prevIcon = hit.customIcon;
      let dest = path.join(dir, `${hit.id}${ext}`);
      if (ext === '.svg') {
        fs.copyFileSync(src, dest);
      } else {
        const img = nativeImage.createFromPath(src);
        if (!img.isEmpty()) {
          const sz = img.getSize();
          const maxDim = 128;
          const scaled = (sz.width > maxDim || sz.height > maxDim)
            ? img.resize(sz.width >= sz.height ? { width: maxDim, quality: 'best' } : { height: maxDim, quality: 'best' })
            : img;
          dest = path.join(dir, `${hit.id}.png`);
          fs.writeFileSync(dest, scaled.toPNG());
        } else {
          fs.copyFileSync(src, dest);
        }
      }
      if (prevIcon && prevIcon !== dest && prevIcon.startsWith(dir)) {
        try { fs.unlinkSync(prevIcon); } catch (e) {}
      }
      hit.customIcon = dest;
      hit.customIconAt = Date.now();
      config.set('pins', pins);
      pushDockUpdate(true);
      broadcast('config:update', cfg);
      return hit;
    } catch (e) {
      return null;
    }
  });
  ipcMain.handle('dock:discoverPins', () => {
    const discovered = sys.discoverDefaultPins();
    let added = 0;
    for (const d of discovered) {
      if (pinAppToDock(d)) added++;
    }
    return { added };
  });
  ipcMain.handle('dock:reorder', (_e, ids) => {
    const map = new Map((cfg.pins || []).map((p) => [p.id, p]));
    const next = ids.map((id) => map.get(id)).filter(Boolean);
    for (const p of cfg.pins || []) if (!ids.includes(p.id)) next.push(p);
    config.set('pins', next);
    pushDockUpdate(true);
    broadcast('config:update', cfg);
    return next;
  });
  ipcMain.handle('dock:pickFile', async () => {
    launchpadPicking = true;
    try {
      const parent = (launchpadWin && !launchpadWin.isDestroyed() && launchpadWin.isVisible())
        ? launchpadWin
        : (settingsWin || undefined);
      const res = await modalDialog.showOpenDialog(parent, {
        title: '选择要添加的程序或快捷方式',
        properties: ['openFile'],
        filters: [{ name: '应用程序与快捷方式', extensions: ['exe', 'lnk', 'bat', 'cmd'] }, { name: '所有文件', extensions: ['*'] }],
      });
      if (res.canceled || !res.filePaths[0]) return null;
      return pinFileToDock(res.filePaths[0]);
    } finally {
      launchpadPicking = false;
      if (launchpadWin && !launchpadWin.isDestroyed() && launchpadWin.isVisible()) launchpadWin.focus();
    }
  });
  ipcMain.handle('dock:toggleDownloads', (_e, anchorX) => toggleDownloadsStack(anchorX));
  ipcMain.handle('dock:emptyTrash', () => confirmEmptyTrash());
  ipcMain.handle('dock:openTrash', () => spawn('explorer.exe', ['shell:RecycleBinFolder'], { detached: true }).unref());
  ipcMain.handle('dock:openFinder', async (_e, newWindow) => {
    if (newWindow) { spawn('explorer.exe', [], { detached: true }).unref(); return; }
    const wins = (await native.listAppWindowsAsync(selfPids())).filter((w) => w.cls === 'CabinetWClass');
    if (wins.length === 0) { spawn('explorer.exe', [], { detached: true }).unref(); return; }
    const activeIdx = wins.findIndex((w) => w.hwnd === lastNonSelfHwnd);
    if (activeIdx >= 0 && !native.isIconic(wins[activeIdx].hwnd)) {
      if (wins.length === 1) native.minimize(wins[0].hwnd);
      else native.forceForeground(wins[(activeIdx + 1) % wins.length].hwnd);
    } else {
      native.forceForeground(wins[0].hwnd);
    }
    setTimeout(() => pushDockUpdate(true), 120);
  });
  ipcMain.on('dock:previewShow', (_e, info) => showDockPreview(info));
  ipcMain.on('dock:previewHide', (_e, immediate) => hideDockPreview(Boolean(immediate)));
  ipcMain.on('dock:previewHover', (_e, inside) => {
    dockPreviewHovered = Boolean(inside);
    if (dockPreviewHovered) clearTimeout(dockPreviewHideTimer);
    else hideDockPreview(false);
  });
  ipcMain.handle('dock:previewAction', (_e, act, payload) => {
    if (!payload) return false;
    if (act === 'focus') {
      hideDockPreview(true);
      return native.forceForeground(payload.hwnd);
    }
    if (act === 'minimize') {
      native.minimize(payload.hwnd);
      setTimeout(() => pushDockUpdate(true), 160);
      return true;
    }
    if (act === 'close') {
      native.closeWindow(payload.hwnd);
      winThumbCache.delete(String(payload.hwnd));
      setTimeout(() => pushDockUpdate(true), 240);
      return true;
    }
    if (act === 'closeAll') {
      hideDockPreview(true);
      for (const h of payload.hwnds || []) {
        native.closeWindow(h);
        winThumbCache.delete(String(h));
      }
      setTimeout(() => pushDockUpdate(true), 260);
      return true;
    }
    if (act === 'new') {
      hideDockPreview(true);
      if (payload.kind === 'finder') { spawn('explorer.exe', [], { detached: true }).unref(); return true; }
      launchAppItem(payload.raw);
      return true;
    }
    if (act === 'pin') {
      const ok = pinFileToDock(payload.path, payload.name);
      if (ok) showOsdToast(`已固定 “${ok.name}” 到程序坞`, 'check', 1300);
      return Boolean(ok);
    }
    return false;
  });
  ipcMain.handle('win:toggleLaunchpad', () => toggleLaunchpad());

  // Menu Bar, Calendar, Control Center & Native Volume/Brightness IPC
  ipcMain.handle('menubar:state', () => ({
    cfg: cfg.menubar, brandStyle: cfg.brandStyle || 'clean', splitBar: isSplitMenuBar(), themeDark: isDark(), activeApp: lastActiveAppName, stats: sys.getSystemStats(),
    audio: sysctrl.peek(), trayCount: lastTrayCount,
    notifUnread: notifications.getUnreadCount(),
    notifDnd: Boolean(cfg && cfg.notifications && cfg.notifications.dnd),
    keepAwake: isKeepAwakeOn(),
    timer: { running: pomo.running, remaining: pomo.remaining, mode: pomo.mode },
    aiQuota: buildMenuBarAiQuota(),
    proxy: proxyMonitor.peek(),
    stageWall: buildMenuBarStageWall(),
  }));
  ipcMain.handle('menubar:popup', (_e, id, x, y) => showMenuBarPopup(id, x, y));
  ipcMain.handle('win:toggleControlCenter', (_e, anchorRightX) => toggleControlCenter(anchorRightX));
  ipcMain.handle('win:toggleSoundPop', (_e, anchorRightX) => toggleSoundPop(anchorRightX));
  ipcMain.handle('win:toggleCalendar', (_e, anchorRightX) => toggleCalendar(anchorRightX));
  ipcMain.handle('win:toggleTrayPop', (_e, anchorRightX) => toggleTrayPop(anchorRightX));
  ipcMain.handle('win:toggleNotifPop', (_e, anchorRightX) => toggleNotifPop(anchorRightX));
  ipcMain.handle('win:toggleAiQuotaPop', (_e, anchorRightX) => toggleAiQuotaPop(anchorRightX));
  ipcMain.handle('notif:list', async () => {
    if (notifications.isEnabled()) {
      await notifications.pollAsync(true);
      notifications.markRead();
    }
    importantDotTracker.clear();
    pushMenuBarUpdate();
    pushIslandUpdate();
    return {
      items: decorateNotifItems(notifications.getVisibleItems()),
      enabled: notifications.isEnabled(),
      dnd: Boolean(cfg && cfg.notifications && cfg.notifications.dnd),
      themeDark: isDark(),
    };
  });
  ipcMain.handle('notif:dismiss', (_e, id) => {
    const items = notifications.dismiss(id);
    importantDotTracker.dismiss(id);
    pushMenuBarUpdate();
    pushIslandUpdate();
    return { items: decorateNotifItems(items) };
  });
  ipcMain.handle('notif:clear', () => {
    notifications.clearAll();
    importantDotTracker.clear();
    pushMenuBarUpdate();
    pushIslandUpdate();
    return { items: [] };
  });
  ipcMain.handle('notif:open', async (_e, item) => {
    if (notifPopWin && !notifPopWin.isDestroyed()) notifPopWin.hide();
    if (!item) return false;
    notifications.dismiss(item.id);
    importantDotTracker.dismiss(item.id);
    pushMenuBarUpdate();
    pushIslandUpdate();
    if (item.launch && /^[a-z][a-z0-9+.-]*:/i.test(item.launch)) {
      shell.openExternal(item.launch).catch(() => {});
      return true;
    }
    if (item.primaryId && item.primaryId.includes('!')) {
      spawn('explorer.exe', [`shell:AppsFolder\\${item.primaryId}`], { detached: true, windowsHide: true }).unref();
      return true;
    }
    // Fallback: bring matching running app window to front (e.g. QQ / WeChat)
    const wins = await native.listAppWindowsAsync(selfPids());
    const appLow = String(item.app || '').toLowerCase();
    const match = wins.find((w) => {
      const fn = friendlyAppName(w.path, w.title, w.cls).toLowerCase();
      return fn.includes(appLow) || (w.path && path.basename(w.path).toLowerCase().includes(appLow));
    });
    if (match) { native.forceForeground(match.hwnd); return true; }
    return false;
  });
  ipcMain.handle('tray:list', async () => {
    const raw = await traybridge.listTrayIcons(process.pid);
    const items = enrichTrayItems(raw);
    if (items.length !== lastTrayCount) {
      lastTrayCount = items.length;
      pushMenuBarUpdate();
    }
    return { items, themeDark: isDark(), viewMode: (cfg && cfg.tray && cfg.tray.viewMode) || 'list' };
  });
  ipcMain.handle('tray:click', async (_e, item, kind) => {
    const disp = primaryDisplay();
    const sf = disp.scaleFactor || 1;
    const pt = screen.getCursorScreenPoint();
    let physPt = { x: Math.round(pt.x * sf), y: Math.round(pt.y * sf) };
    try { physPt = screen.dipToScreenPoint(pt); } catch (e) {}
    if (kind === 'right') {
      // Keep trayPopWin OPEN behind the app's native right-click menu (just like Windows '^' flyout)!
      const fgBefore = native.foreground();
      const preFg = (fgBefore && !selfPids().has(fgBefore.pid)) ? fgBefore.hwnd : lastNonSelfHwnd;
      const preVis = new Set(native.listVisiblePidWindows(item && item.pid).map((w) => w.hwnd));
      startTrayMenuWatch(item && item.pid, item && item.hwnd, preFg, preVis);
      if (trayPopWin && !trayPopWin.isDestroyed() && trayPopWin.isVisible()) {
        // Drop from screen-saver topmost so BOTH Win32 #32768 and custom menus ALWAYS render in front of trayPopWin
        trayPopWin.setAlwaysOnTop(false);
        trayPopWin.webContents.send('tray:menuState', { open: true, key: `${item.hwnd}:${item.uID}` });
      }
      // MSDN KB135788: Hand off foreground directly from foreground Electron process BEFORE traybridge posts right-click,
      // otherwise TrackPopupMenu won't auto-dismiss when clicking empty space outside the menu!
      await native.handoffForegroundToTrayOwner(item && item.hwnd, item && item.pid);
      await new Promise((r) => setTimeout(r, 25));
      const res = await traybridge.clickTrayIcon(item, 'right', physPt.x, physPt.y);
      if (res && res.uipi) {
        endTrayMenuWatch(true);
        showOsdToast('该程序以管理员运行，系统限制无法直接弹出菜单', 'lock', 2000);
      }
      return res;
    }
    endTrayMenuWatch(false);
    if (trayPopWin && !trayPopWin.isDestroyed()) trayPopWin.hide();
    // Wait briefly so trayPopWin releases focus before target app opens its window!
    await new Promise((r) => setTimeout(r, 45));
    const res = await traybridge.clickTrayIcon(item, kind || 'left', physPt.x, physPt.y);
    // If UIPI blocked PostMessage to an elevated Admin app on left-click, activate via its executable cleanly!
    if (res && res.uipi && item && item.path && fs.existsSync(item.path)) {
      shell.openPath(item.path).catch(() => {});
    }
    return res;
  });
  ipcMain.handle('tray:close', async (_e, pid, force) => {
    const res = await traybridge.closeTrayApp(pid, Boolean(force));
    setTimeout(async () => {
      const raw = await traybridge.listTrayIcons(process.pid);
      lastTrayCount = (raw || []).length;
      pushMenuBarUpdate();
    }, 500);
    return res;
  });
  ipcMain.handle('win:toggleTimer', (_e, anchorRightX) => toggleTimer(anchorRightX));
  ipcMain.handle('win:togglePowerMenu', () => togglePowerMenu());
  ipcMain.handle('power:action', (_e, act) => {
    if (powerMenuWin && !powerMenuWin.isDestroyed()) powerMenuWin.hide();
    if (act === 'lock') return executeCommand('lock');
    if (act === 'sleep') return executeCommand('sleep');
    if (act === 'restart') { execFile('shutdown.exe', ['/r', '/t', '0']); return true; }
    if (act === 'shutdown') { execFile('shutdown.exe', ['/s', '/t', '0']); return true; }
    if (act === 'signout') { execFile('shutdown.exe', ['/l']); return true; }
    if (act === 'explorer') { spawn('explorer.exe', [], { detached: true }).unref(); return true; }
    if (act === 'winsettings') { shell.openExternal('ms-settings:').catch(() => {}); return true; }
    if (act === 'taskmgr') return executeCommand('taskmgr');
    if (act === 'controlcenter') { setTimeout(() => toggleControlCenter(), 40); return true; }
    if (act === 'notifications') { setTimeout(() => toggleNotifPop(), 40); return true; }
    if (act === 'settings') { openSettings('overview'); return true; }
    if (act === 'launchpad') { setTimeout(() => toggleLaunchpad(), 40); return true; }
    if (act === 'taskbar') { toggleTaskbarPeek(); return true; }
    if (act === 'relaunch') { relaunchCleanly(); return true; }
    if (act === 'quit') { quitCleanly(); return true; }
    return false;
  });
  ipcMain.handle('win:toggleSwitcher', () => toggleSwitcher());
  ipcMain.handle('win:toggleStageWall', (_e, mode) => toggleStageWall(mode || ''));
  ipcMain.handle('stage:getState', async () => buildStageWallPayload());
  ipcMain.handle('stage:syncThumbs', async (_e, slots, clipRect) => {
    if (!stageWallWin || stageWallWin.isDestroyed() || !stageWallWin.isVisible()) {
      return { activeHwnds: [], failedHwnds: [], sourceSizes: {} };
    }
    const dockedSet = new Set(stageDockedHwnds);
    const filteredSlots = (slots || []).filter((s) => s && !dockedSet.has(Number(s.hwnd) || 0));
    const res = await native.syncDwmThumbnailsAsync(native.hwndOf(stageWallWin), filteredSlots, clipRect || null);
    if (!stageWallFirstSyncLogged && !res.queued) {
      stageWallFirstSyncLogged = true;
      logger.info('stage', 'dwm thumbs synced', {
        requested: filteredSlots.length,
        active: (res.activeHwnds || []).length,
        failed: (res.failedHwnds || []).length,
      });
    }
    // Live capture fallback for any non-minimized window whose DWM thumbnail failed
    if (res && Array.isArray(res.failedHwnds) && res.failedHwnds.length && typeof sysctrl.captureThumbs === 'function') {
      const fb = await sysctrl.captureThumbs(res.failedHwnds.slice(0, 4), { width: 480, height: 300, timeoutMs: 850 }).catch(() => ({}));
      if (fb && Object.keys(fb).length) res.fallbackThumbs = fb;
    }
    return res;
  });
  ipcMain.handle('stage:clearThumbs', async () => {
    if (!stageWallWin || stageWallWin.isDestroyed()) return 0;
    return native.clearDwmThumbnails(native.hwndOf(stageWallWin));
  });
  ipcMain.handle('stage:dockWindows', async (_e, specs, focusHwnd = 0, prefillText = '') => {
    if (!stageWallOpen || !stageWallWin || stageWallWin.isDestroyed() || !stageWallWin.isVisible()) {
      return { dockedHwnds: [], failedHwnds: [] };
    }
    const disp = primaryDisplay();
    const sf = disp.scaleFactor || 1;
    const wb = stageWallWin.getBounds();
    const physSpecs = [];
    for (const sp of specs || []) {
      const h = Number(sp && sp.hwnd) || 0;
      const r = sp && sp.rect;
      if (!h || !r || !native.fn.IsWindow(h)) continue;
      if (!stageSavedPlacements.has(h)) {
        const snap = native.captureWindowPlacement(h);
        if (snap) stageSavedPlacements.set(h, snap);
      }
      const dipRect = {
        x: Math.round(wb.x + Number(r.left || 0)),
        y: Math.round(wb.y + Number(r.top || 0)),
        width: Math.max(220, Math.round(Number(r.width || 0))),
        height: Math.max(160, Math.round(Number(r.height || 0))),
      };
      let phys = null;
      try {
        if (typeof screen.dipToScreenRect === 'function') phys = screen.dipToScreenRect(stageWallWin, dipRect);
      } catch (e) {}
      if (!phys || phys.width < 120 || phys.height < 100) {
        phys = {
          x: Math.round(dipRect.x * sf),
          y: Math.round(dipRect.y * sf),
          width: Math.round(dipRect.width * sf),
          height: Math.round(dipRect.height * sf),
        };
      }
      physSpecs.push({ hwnd: h, rect: phys });
    }
    if (!physSpecs.length) return { dockedHwnds: [], failedHwnds: [] };

    const gen = ++stageDockGen;
    const dockEpoch = native.invalidateStageDock();
    stageDockedHwnds = physSpecs.map((x) => x.hwnd);
    const txt = String(prefillText || '').trim();
    if (txt) {
      try { clipboard.writeText(txt); } catch (e) {}
    }
    const stageH = native.hwndOf(stageWallWin);
    const res = await native.dockWindowsInStage(stageH, physSpecs, Number(focusHwnd) || 0, dockEpoch);
    if (gen !== stageDockGen || !stageWallOpen || (res && res.cancelled)) {
      return { dockedHwnds: [], failedHwnds: [], cancelled: true };
    }
    stageDockedHwnds = Array.isArray(res.dockedHwnds) ? res.dockedHwnds.slice() : [];
    if (txt && stageDockedHwnds.length) {
      showOsdToast('已复制内容，在窗口内 Ctrl+V 即可发送', 'check', 1800);
    }
    return res;
  });
  ipcMain.handle('stage:undockWindows', async () => {
    stageDockGen++;
    try { native.invalidateStageDock(); } catch (e) {}
    stageDockedHwnds = [];
    if (stageWallOpen && stageWallWin && !stageWallWin.isDestroyed() && stageWallWin.isVisible()) {
      const stageH = native.hwndOf(stageWallWin);
      native.forceForeground(stageH);
      stageWallWin.focus();
    }
    return true;
  });
  ipcMain.handle('stage:focusWindow', (_e, hwnd, prefillText = '') => {
    const h = Number(hwnd) || 0;
    const txt = String(prefillText || '').trim();
    closeStageWall({ skipMinimizeHwnd: h });
    if (txt) {
      try { clipboard.writeText(txt); } catch (e) {}
    }
    if (h && native.fn.IsWindow(h)) {
      setTimeout(() => {
        if (native.fn.IsWindow(h)) native.forceForeground(h);
        if (txt) showOsdToast('已复制指令并切换至独立真窗（Ctrl+V 粘贴）', 'check', 1800);
        pushDockUpdate(true);
      }, 65);
      return true;
    }
    return false;
  });
  ipcMain.handle('stage:windowAction', (_e, act, hwnd) => {
    const h = Number(hwnd) || 0;
    if (!h || !native.fn.IsWindow(h)) return false;
    if (act === 'minimize') {
      stageDockedHwnds = stageDockedHwnds.filter((x) => x !== h);
      native.minimize(h);
      setTimeout(() => pushDockUpdate(true), 160);
      return true;
    }
    if (act === 'close') {
      stageDockedHwnds = stageDockedHwnds.filter((x) => x !== h);
      stageSavedPlacements.delete(h);
      native.closeWindow(h);
      winThumbCache.delete(String(h));
      setTimeout(() => pushDockUpdate(true), 240);
      return true;
    }
    if (act === 'pinTop') {
      const pinned = native.toggleWindowPinTop(h);
      if (pinned !== null) showOsdToast(pinned ? '窗口已置顶' : '已取消置顶', 'pin', 1200);
      return Boolean(pinned);
    }
    return false;
  });
  ipcMain.handle('proxy:getState', async (_e, force) => {
    syncProxyMonitorConfig();
    const st = await proxyMonitor.poll(Boolean(force));
    pushMenuBarUpdate();
    return st;
  });
  ipcMain.handle('proxy:setMode', async (_e, mode) => {
    syncProxyMonitorConfig();
    const res = await proxyMonitor.setMode(mode);
    pushMenuBarUpdate(true);
    if (res && res.ok) {
      showOsdToast(`代理模式已切换为「${res.state.modeLabel || mode}」`, 'check', 1400);
    }
    return res;
  });
  ipcMain.handle('proxy:testDelay', async () => {
    syncProxyMonitorConfig();
    const res = await proxyMonitor.testDelay();
    pushMenuBarUpdate(true);
    return res;
  });
  ipcMain.handle('win:startColorPicker', () => startColorPicker());
  ipcMain.handle('system:toggleKeepAwake', () => toggleKeepAwake());
  ipcMain.handle('system:setNightShift', (_e, enabled, warmth) => applyNightShiftState(enabled, warmth, false));
  ipcMain.handle('window:snap', (_e, layout) => snapActiveWindow(layout));
  ipcMain.handle('window:pinTop', () => pinActiveWindowTop());
  ipcMain.handle('switcher:action', (_e, act, hwnd) => {
    if (act === 'focus') {
      if (switcherWin && !switcherWin.isDestroyed()) switcherWin.hide();
      native.forceForeground(hwnd);
    } else if (act === 'close') {
      native.closeWindow(hwnd);
    } else if (act === 'minimize') {
      native.minimize(hwnd);
    }
    return true;
  });
  ipcMain.handle('timer:control', (_e, act, payload) => controlTimer(act, payload));
  ipcMain.on('colorpicker:commit', async (_e, val) => {
    stopColorPicker();
    if (val) {
      await Promise.resolve(clipboard.writeText(val));
      showOsdToast(`已复制色值 ${val}`, 'color', 1500);
    }
  });
  async function enrichAudioDetail(raw) {
    const data = raw || { volume: 50, muted: false, defaultId: '', defaultName: '扬声器', devices: [], sessions: [] };
    const missing = [];
    const sessions = (data.sessions || []).map((s) => {
      let icon = null;
      if (s.exePath) {
        const cached = icons.peek(s.exePath);
        if (cached && cached.icon) icon = cached.icon;
        else missing.push(s.exePath);
      }
      return { ...s, icon };
    });
    if (missing.length) {
      const uniq = [...new Set(missing)];
      icons.getMany(uniq).then((res) => {
        if (!soundPopWin || soundPopWin.isDestroyed() || !res) return;
        const map = {};
        uniq.forEach((k, i) => { if (res[i] && res[i].icon) map[k] = res[i].icon; });
        if (Object.keys(map).length) soundPopWin.webContents.send('sound:icons', map);
      }).catch(() => {});
    }
    return {
      ...data,
      sessions,
      media: resolveEffectiveMedia(),
      soundFeedback: Boolean(cfg && cfg.osd && cfg.osd.soundFeedback),
      replaceNative: Boolean(!cfg || !cfg.osd || cfg.osd.replaceNative !== false),
      themeDark: isDark(),
    };
  }

  ipcMain.handle('audio:detail', async () => enrichAudioDetail(await sysctrl.listAudio()));
  ipcMain.handle('audio:setDevice', async (_e, id) => {
    const res = await sysctrl.setOutputDevice(id);
    pushMenuBarUpdate();
    pushIslandUpdate();
    return enrichAudioDetail(res);
  });
  ipcMain.handle('audio:setAppVolume', async (_e, key, pct) => enrichAudioDetail(await sysctrl.setAppVolume(key, pct)));
  ipcMain.handle('audio:setAppMute', async (_e, key, muted) => enrichAudioDetail(await sysctrl.setAppMute(key, muted)));
  ipcMain.handle('osd:demoVolume', async () => {
    const s = effectiveAudioState(await sysctrl.getState());
    showOsd('volume', s.volume, s.muted, { deviceName: s.deviceName, playPip: true, forceShow: true });
    return true;
  });

  ipcMain.handle('sysctrl:get', async () => effectiveAudioState(await sysctrl.getState()));
  ipcMain.handle('sysctrl:setVolume', async (_e, v) => {
    const s = effectiveAudioState(await sysctrl.setVolume(v));
    prevAudioSnapshot = { ...s };
    pushMenuBarUpdate();
    pushIslandUpdate();
    pushAudioVolToPopovers(s);
    showOsd('volume', s.volume, s.muted, { deviceName: s.deviceName });
    return s;
  });
  ipcMain.handle('sysctrl:toggleMute', async () => {
    const s = effectiveAudioState(await sysctrl.toggleMute());
    prevAudioSnapshot = { ...s };
    pushMenuBarUpdate();
    pushIslandUpdate();
    pushAudioVolToPopovers(s);
    showOsd('volume', s.volume, s.muted, { deviceName: s.deviceName });
    return s;
  });
  ipcMain.handle('sysctrl:setBrightness', async (_e, b) => {
    const pct = Math.max(0, Math.min(100, Math.round(Number(b) || 0)));
    const cur = sysctrl.peek();
    let s;
    if (cur && cur.briMode && cur.briMode !== 'none') {
      // Real hardware DDC/CI (external monitor) and/or WMI (laptop panel)
      s = effectiveAudioState(await sysctrl.setBrightness(pct));
    } else {
      // Fallback: unified hardware Gamma LUT brightness fused cleanly with Night Shift!
      native.setSoftBrightness(Math.max(15, pct));
      s = effectiveAudioState(cur);
    }
    prevAudioSnapshot = { ...s };
    showOsd('brightness', s.brightness, false);
    return s;
  });

  // Dynamic Island IPC
  ipcMain.handle('island:state', () => islandStatePayload(true));
  ipcMain.on('island:hitRect', (_e, rect) => {
    const prevExp = Boolean(islandHitRect && islandHitRect.expanded);
    islandHitRect = rect || null;
    if (!prevExp && rect && rect.expanded) {
      pushIslandUpdate(true);
    } else if (prevExp && rect && !rect.expanded) {
      islandAimSince = 0;
      if (rect.closedExplicitly) islandSuppressUntil = Date.now() + 450;
    }
  });
  ipcMain.on('island:setLocked', (_e, locked) => { islandLocked = Boolean(locked); });
  ipcMain.on('island:focusWindow', () => {
    if (islandWin && !islandWin.isDestroyed()) {
      islandWin.setIgnoreMouseEvents(false);
      islandIgnoringMouse = false;
      islandWin.focus();
    }
  });
  ipcMain.handle('island:media', (_e, act) => {
    const m = sysctrl.peekMedia();
    if (m && m.active && sysctrl.mediaCommand(act)) return true;
    if (act === 'prev') native.sendKeys(native.VK.MEDIA_PREV);
    else if (act === 'next') native.sendKeys(native.VK.MEDIA_NEXT);
    else if (act === 'playpause') native.sendKeys(native.VK.MEDIA_PLAY_PAUSE);
    return true;
  });
  ipcMain.handle('island:mediaSeek', (_e, sec) => {
    return typeof sysctrl.seekMedia === 'function' ? sysctrl.seekMedia(sec) : false;
  });
  ipcMain.handle('island:mediaSelect', (_e, appId) => {
    return typeof sysctrl.selectMediaSession === 'function' ? sysctrl.selectMediaSession(appId) : false;
  });
  ipcMain.handle('island:focusMedia', async () => {
    const m = resolveEffectiveMedia();
    if (!m || !m.active) return false;
    if (m.pid) {
      const pidWins = native.listVisiblePidWindows(m.pid);
      if (pidWins.length) { native.forceForeground(pidWins[0].hwnd); return true; }
    }
    const wins = await native.listAppWindowsAsync(selfPids());
    const needle = String(m.exe || m.app || '').toLowerCase();
    const baseNeedle = needle ? path.basename(needle, path.extname(needle)) : '';
    const hit = wins.find((w) => {
      if (!w.path) return false;
      const b = path.basename(w.path, path.extname(w.path)).toLowerCase();
      return (baseNeedle && (b === baseNeedle || baseNeedle.includes(b) || b.includes(baseNeedle)))
        || (m.title && w.title && w.title.toLowerCase().includes(m.title.toLowerCase().slice(0, 12)));
    });
    if (hit) { native.forceForeground(hit.hwnd); return true; }
    return false;
  });
  const addPathsToShelf = (paths) => {
    for (const p of paths || []) {
      if (!p || islandShelf.some((x) => x.path === p)) continue;
      let isDir = false;
      let size = 0;
      let thumb = '';
      try {
        const st = fs.statSync(p);
        isDir = st.isDirectory();
        size = isDir ? 0 : st.size;
        if (!isDir && /\.(png|jpg|jpeg|webp|bmp|gif)$/i.test(p) && size > 0 && size < 15 * 1024 * 1024) {
          try {
            const img = nativeImage.createFromPath(p);
            if (!img.isEmpty()) {
              const sz = img.getSize();
              const maxThumb = 96;
              const resized = (sz.width > maxThumb || sz.height > maxThumb)
                ? img.resize(sz.width >= sz.height ? { width: maxThumb } : { height: maxThumb })
                : img;
              thumb = 'data:image/jpeg;base64,' + resized.toJPEG(78).toString('base64');
            }
          } catch (thumbErr) {}
        }
      } catch (e) {}
      islandShelf.unshift({ name: path.basename(p), path: p, isDir, size, thumb });
    }
    islandShelf = islandShelf.slice(0, 16);
    pushIslandUpdate(true);
    return islandShelf;
  };
  ipcMain.handle('island:shelfAdd', (_e, paths) => addPathsToShelf(paths));
  ipcMain.handle('island:shelfPick', async () => {
    islandLocked = true;
    try {
      const res = await modalDialog.showOpenDialog(islandWin || undefined, {
        title: '添加文件到灵动岛暂存架',
        properties: ['openFile', 'multiSelections'],
      });
      if (!res.canceled && res.filePaths && res.filePaths.length) return addPathsToShelf(res.filePaths);
      return islandShelf;
    } finally {
      islandLocked = false;
    }
  });
  let cachedDefaultDragIcon = null;
  ipcMain.on('island:shelfDrag', (e, filePath) => {
    if (!filePath || !fs.existsSync(filePath)) return;
    // Win32 OLE DoDragDrop runs a synchronous modal message loop inside startDrag() — bracket with perfGuard!
    const dragTok = perfGuard.beginModal('drag');
    try {
      let dragIcon = null;
      if (/\.(png|jpg|jpeg|bmp|webp)$/i.test(filePath)) {
        const img = nativeImage.createFromPath(filePath);
        if (!img.isEmpty()) dragIcon = img.resize({ width: 48, height: 48 });
      }
      if (!dragIcon) {
        const cached = icons.peek(filePath);
        if (cached && cached.icon && cached.icon.startsWith('file:')) {
          const p = decodeURIComponent(cached.icon.replace(/^file:\/\/\//i, '').split('?')[0]);
          if (fs.existsSync(p)) {
            const img = nativeImage.createFromPath(p);
            if (!img.isEmpty()) dragIcon = img.resize({ width: 40, height: 40 });
          }
        }
      }
      if (!dragIcon) {
        if (!cachedDefaultDragIcon) cachedDefaultDragIcon = createTrayIcon().resize({ width: 32, height: 32 });
        dragIcon = cachedDefaultDragIcon;
      }
      e.sender.startDrag({ file: filePath, icon: dragIcon });
    } catch (err) {
    } finally {
      perfGuard.endModal(dragTok);
    }
  });
  ipcMain.handle('island:shelfRemove', (_e, idx) => {
    if (typeof idx === 'number' && idx >= 0 && idx < islandShelf.length) islandShelf.splice(idx, 1);
    pushIslandUpdate(true);
    return islandShelf;
  });
  ipcMain.handle('island:shelfClear', () => {
    islandShelf = [];
    pushIslandUpdate(true);
    return islandShelf;
  });
  ipcMain.handle('island:shelfCopyPath', async (_e, p) => {
    if (p) {
      await Promise.resolve(clipboard.writeText(p));
      showOsdToast('已复制文件路径', 'check', 1200);
    }
    return true;
  });
  ipcMain.handle('island:setNote', (_e, text) => {
    config.set('island.note', String(text || '').slice(0, 2000));
    pushIslandUpdate();
    return true;
  });
  ipcMain.handle('island:toggleDnd', () => {
    const next = !(cfg && cfg.notifications && cfg.notifications.dnd);
    config.set('notifications.dnd', next);
    pushMenuBarUpdate();
    pushIslandUpdate(true);
    broadcast('config:update', cfg);
    showOsdToast(next ? '勿扰模式已开启' : '勿扰模式已关闭', 'notif', 1300);
    return next;
  });
  ipcMain.handle('island:demo', () => {
    showOsdToast('灵动岛运行正常', 'check', 1800);
    return true;
  });
  ipcMain.handle('island:clearImportantDot', () => {
    importantDotTracker.clear();
    pushIslandUpdate(true);
    return true;
  });
  ipcMain.handle('aiQuota:refresh', async () => {
    if (!aiQuota) return null;
    if (!aiQuota.isEnabled()) return aiQuota.getSnapshot();
    const snap = await aiQuota.pollAllAsync(true);
    pushMenuBarUpdate(true);
    pushWidgetsUpdate(true);
    pushAiQuotaPopUpdate();
    return snap;
  });
  ipcMain.handle('aiQuota:diagnose', () => {
    if (!aiQuota) return null;
    return aiQuota.diagnose();
  });
  ipcMain.handle('aiQuota:testRelay', async (_e, relayCfg) => {
    if (!aiQuota) return { ok: false, error: 'AI 额度模块未就绪' };
    return aiQuota.testRelay(relayCfg);
  });
  ipcMain.handle('aiQuota:claudeStatus', () => {
    if (!aiQuota) return null;
    return aiQuota.getClaudeTeeStatus();
  });
  ipcMain.handle('aiQuota:claudeInstall', () => {
    if (!aiQuota) return { ok: false, error: 'AI 额度模块未就绪' };
    const res = aiQuota.installClaudeTee();
    if (res && res.ok) {
      if (aiQuota.isEnabled()) aiQuota.poll(true);
      pushMenuBarUpdate(true);
      pushWidgetsUpdate(true);
      pushAiQuotaPopUpdate();
    }
    return res;
  });
  ipcMain.handle('aiQuota:claudeUninstall', () => {
    if (!aiQuota) return { ok: false, error: 'AI 额度模块未就绪' };
    const res = aiQuota.uninstallClaudeTee();
    if (res && res.ok) {
      if (aiQuota.isEnabled()) aiQuota.poll(true);
      pushMenuBarUpdate(true);
      pushWidgetsUpdate(true);
      pushAiQuotaPopUpdate();
    }
    return res;
  });
  ipcMain.handle('aiQuota:claudeRestore', () => {
    if (!aiQuota) return { ok: false, error: 'AI 额度模块未就绪' };
    const res = aiQuota.restoreClaudeStatusLine();
    if (res && res.ok) {
      if (aiQuota.isEnabled()) aiQuota.poll(true);
      pushMenuBarUpdate(true);
      pushWidgetsUpdate(true);
      pushAiQuotaPopUpdate();
    }
    return res;
  });
  ipcMain.handle('aiQuota:pickFile', async () => {
    islandLocked = true;
    try {
      const parent = (settingsWin && !settingsWin.isDestroyed() && settingsWin.isVisible())
        ? settingsWin
        : undefined;
      const res = await modalDialog.showOpenDialog(parent, {
        title: '选择 Claude Code 状态栏 JSON 文件',
        properties: ['openFile'],
        filters: [{ name: 'JSON 数据文件', extensions: ['json'] }, { name: '所有文件', extensions: ['*'] }],
      });
      if (res.canceled || !res.filePaths || !res.filePaths[0]) return { ok: false };
      config.set('aiQuota.statusFile', res.filePaths[0]);
      config.save(true);
      syncAiQuotaTracker();
      pushMenuBarUpdate(true);
      pushWidgetsUpdate(true);
      pushAiQuotaPopUpdate();
      broadcast('config:update', cfg);
      return { ok: true, file: res.filePaths[0], snapshot: aiQuota ? aiQuota.getSnapshot() : null };
    } finally {
      islandLocked = false;
    }
  });
  ipcMain.handle('aiQuota:getSetup', () => {
    const targetPath = aiQuota ? aiQuota.getDefaultSyncTarget() : path.join(app.getPath('userData'), 'ai-quota.json');
    const st = aiQuota ? aiQuota.getClaudeTeeStatus() : null;
    const nodeArg = st && st.nodeBin ? `"${st.nodeBin.replace(/\\/g, '/')}"` : 'node';
    const scriptPath = (st && st.teeScriptPath) ? st.teeScriptPath : path.join(path.dirname(targetPath), 'macdesk-statusline-tee.js');
    const snippet = JSON.stringify({
      statusLine: {
        type: 'command',
        command: `${nodeArg} "${scriptPath.replace(/\\/g, '/')}"`,
      },
    }, null, 2);
    return { targetPath, scriptPath, snippet, status: st };
  });
  ipcMain.handle('aiQuota:ingest', (_e, data, hintSource) => {
    if (!aiQuota || !aiQuota.isEnabled()) return null;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    try {
      if (JSON.stringify(data).length > 512 * 1024) return null;
    } catch (e) { return null; }
    const snap = aiQuota.ingest(data, typeof hintSource === 'string' ? hintSource : '');
    pushMenuBarUpdate(true);
    pushWidgetsUpdate(true);
    pushAiQuotaPopUpdate();
    return snap;
  });

  // Desktop Widgets IPC (with full custom add / edit / reorder / photo / weather support)
  ipcMain.handle('widgets:state', () => {
    const b = primaryDisplay().bounds;
    return {
      cfg: cfg.widgets,
      items: ensureWidgetItems(),
      maxH: Math.max(320, b.height - 134),
      themeDark: isDark(),
      stats: sys.getSystemStats(),
      audio: sysctrl.peek(),
      media: resolveEffectiveMedia(),
      aiQuota: aiQuota ? aiQuota.getSnapshot() : null,
      aiQuotaCfg: (cfg && cfg.aiQuota) || {},
    };
  });
  ipcMain.handle('widgets:openGallery', () => { openWidgetGallery(); return true; });
  ipcMain.handle('widgets:add', (_e, spec) => {
    if (!spec || !spec.type) return null;
    const SMALL_WIDGET_TYPES = new Set(['clock', 'calendar', 'weather', 'countdown']);
    const list = ensureWidgetItems();
    const resolvedSize = spec.size ? (spec.size === 'sm' ? 'sm' : 'wide') : (SMALL_WIDGET_TYPES.has(spec.type) ? 'sm' : 'wide');
    const item = {
      ...spec,
      id: 'w-' + Date.now() + '-' + Math.floor(Math.random() * 999),
      size: resolvedSize,
    };
    list.push(item);
    config.set('widgets.enabled', true);
    config.set('widgets.items', list);
    config.save(true);
    syncWidgetsWindow();
    broadcast('config:update', cfg);
    showOsdToast('已添加到桌面小组件', 'check', 1300);
    return item;
  });
  ipcMain.handle('widgets:updateItem', (_e, id, patch) => {
    const list = ensureWidgetItems();
    const target = list.find((x) => x.id === id);
    if (!target || !patch || typeof patch !== 'object') return false;
    Object.assign(target, patch);
    config.set('widgets.items', list);
    pushWidgetsUpdate();
    broadcast('config:update', cfg);
    return true;
  });
  ipcMain.handle('widgets:remove', (_e, id) => {
    const list = ensureWidgetItems().filter((x) => x.id !== id);
    config.set('widgets.items', list);
    config.save(true);
    syncWidgetsWindow();
    broadcast('config:update', cfg);
    return list;
  });
  ipcMain.handle('widgets:moveItem', (_e, id, delta) => {
    const list = ensureWidgetItems();
    const idx = list.findIndex((x) => x.id === id);
    const next = idx + (delta > 0 ? 1 : -1);
    if (idx < 0 || next < 0 || next >= list.length) return list;
    const [it] = list.splice(idx, 1);
    list.splice(next, 0, it);
    config.set('widgets.items', list);
    config.save(true);
    pushWidgetsUpdate();
    broadcast('config:update', cfg);
    return list;
  });
  ipcMain.handle('widgets:pickImage', async () => {
    const parent = (widgetGalleryWin && !widgetGalleryWin.isDestroyed() && widgetGalleryWin.isVisible())
      ? widgetGalleryWin
      : (settingsWin || undefined);
    const res = await modalDialog.showOpenDialog(parent, {
      title: '选择桌面相框图片',
      properties: ['openFile'],
      filters: [{ name: '图片文件', extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp', 'gif'] }],
    });
    if (res.canceled || !res.filePaths[0]) return { ok: false };
    try {
      const src = res.filePaths[0];
      const img = nativeImage.createFromPath(src);
      if (img.isEmpty()) return { ok: false, error: '无法读取图片' };
      const sz = img.getSize();
      const maxDim = 760;
      const resized = (sz.width > maxDim || sz.height > maxDim)
        ? img.resize(sz.width >= sz.height ? { width: maxDim } : { height: maxDim })
        : img;
      const dir = path.join(app.getPath('userData'), 'widget-photos');
      fs.mkdirSync(dir, { recursive: true });
      const outPath = path.join(dir, `photo-${Date.now()}.jpg`);
      fs.writeFileSync(outPath, resized.toJPEG(88));
      return { ok: true, fileUrl: pathToFileURL(outPath).href, name: path.basename(src, path.extname(src)) };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });
  ipcMain.handle('widgets:weather', (_e, city, force) => fetchWidgetWeather(city, Boolean(force)));
  ipcMain.handle('widgets:contextMenu', (_e, editing) => {
    if (!widgetsWin || widgetsWin.isDestroyed()) return false;
    const tpl = [
      { label: '添加桌面小组件…', click: () => openWidgetGallery() },
      { label: editing ? '退出编辑模式' : '编辑小组件（排序 / 删除）', click: () => widgetsWin && !widgetsWin.isDestroyed() && widgetsWin.webContents.executeJavaScript('toggleEditMode()').catch(() => {}) },
      { type: 'separator' },
      { label: '复位到右上角', click: () => { config.set('widgets.x', null); config.set('widgets.y', null); syncWidgetsWindow(); } },
      { label: '小组件偏好设置…', click: () => openSettings('extras') },
    ];
    popupNativeMenu(Menu.buildFromTemplate(tpl), { window: widgetsWin }, 'widgets:context');
    return true;
  });
  ipcMain.on('widgets:move', (_e, dx, dy) => {
    if (!widgetsWin || widgetsWin.isDestroyed()) return;
    const cur = widgetsWin.getBounds();
    const b = primaryDisplay().bounds;
    const nx = Math.max(b.x + 6, Math.min(b.x + b.width - cur.width - 6, cur.x + Math.round(dx)));
    const ny = Math.max(b.y + 30, Math.min(b.y + b.height - 160, cur.y + Math.round(dy)));
    widgetsWin.setBounds({ x: nx, y: ny, width: cur.width, height: cur.height });
    native.sendToBottom(native.hwndOf(widgetsWin));
  });
  ipcMain.on('widgets:savePos', () => {
    if (!widgetsWin || widgetsWin.isDestroyed()) return;
    const cur = widgetsWin.getBounds();
    config.set('widgets.x', cur.x);
    config.set('widgets.y', cur.y);
  });
  ipcMain.handle('widgets:resetPos', () => {
    config.set('widgets.x', null);
    config.set('widgets.y', null);
    syncWidgetsWindow();
    return true;
  });
  ipcMain.handle('config:export', async () => {
    const d = new Date();
    const p2 = (n) => String(n).padStart(2, '0');
    const res = await modalDialog.showSaveDialog(settingsWin || undefined, {
      title: '导出 MacDesk 配置备份',
      defaultPath: `MacDesk-backup-${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}.json`,
      filters: [{ name: 'JSON 配置文件', extensions: ['json'] }],
    });
    if (res.canceled || !res.filePath) return { ok: false };
    const { original, ...exportable } = cfg;
    fs.writeFileSync(res.filePath, JSON.stringify(exportable, null, 2), 'utf8');
    return { ok: true, path: res.filePath };
  });
  ipcMain.handle('config:import', async () => {
    const res = await modalDialog.showOpenDialog(settingsWin || undefined, {
      title: '导入 MacDesk 配置备份',
      properties: ['openFile'],
      filters: [{ name: 'JSON 配置文件', extensions: ['json'] }],
    });
    if (res.canceled || !res.filePaths[0]) return { ok: false };
    try {
      const parsed = JSON.parse(fs.readFileSync(res.filePaths[0], 'utf8'));
      if (!parsed || typeof parsed !== 'object') return { ok: false, error: '无效的配置文件格式' };
      delete parsed.original;
      for (const [k, v] of Object.entries(parsed)) {
        if (!Object.prototype.hasOwnProperty.call(config.DEFAULTS, k)) continue;
        const def = config.DEFAULTS[k];
        if (def && typeof def === 'object' && !Array.isArray(def)) {
          if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
          config.set(k, config.mergeDefaults(def, config.mergeDefaults(cfg[k], v)));
        } else if (k === 'pins') {
          if (Array.isArray(v)) config.set(k, v.filter((p) => p && typeof p === 'object' && p.id));
        } else if (def === null || typeof v === typeof def) {
          config.set(k, v);
        }
      }
      config.save(true);
      const notifOn = Boolean(!cfg.notifications || cfg.notifications.enabled !== false);
      notifications.setEnabled(notifOn);
      if (!notifOn) importantDotTracker.clear();
      if (notifOn) notifications.pollAsync(true).then(() => { pushMenuBarUpdate(); pushIslandUpdate(true); }).catch(() => {});
      islandCfgVersion++;
      syncAiQuotaTracker();
      sys.applyTaskbarMode(cfg.taskbar.mode);
      if (cfg.nightShift) native.applyNightShift(Boolean(cfg.nightShift.enabled), cfg.nightShift.warmth || 45);
      syncAudioOsdSuppression();
      syncNativeToastSuppression();
      syncKeyHook();
      layoutShellWindows();
      broadcast('theme:update', isDark());
      broadcast('config:update', cfg);
      pushDockUpdate(true);
      pushMenuBarUpdate(true);
      pushWidgetsUpdate(true);
      pushAiQuotaPopUpdate();
      pushIslandUpdate(true);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });
  ipcMain.handle('menubar:action', (_e, action) => {
    if (action === 'taskmgr') return executeCommand('taskmgr');
    if (action === 'network') return shell.openExternal('ms-settings:network');
    if (action === 'bluetooth') return shell.openExternal('ms-settings:bluetooth');
    if (action === 'sound') return shell.openExternal('ms-settings:sound');
    if (action === 'power') return shell.openExternal('ms-settings:powersleep');
    if (action === 'media:mute') return handleHardwareVolKey('mute', false);
    if (action === 'media:voldown') return handleHardwareVolKey('down', false);
    if (action === 'media:volup') return handleHardwareVolKey('up', false);
    if (action === 'media:prev' || action === 'media:playpause' || action === 'media:next') {
      const sub = action.slice(6);
      const m = sysctrl.peekMedia();
      if (m && m.active && sysctrl.mediaCommand(sub)) return true;
      if (sub === 'prev') return native.sendKeys(native.VK.MEDIA_PREV);
      if (sub === 'next') return native.sendKeys(native.VK.MEDIA_NEXT);
      return native.sendKeys(native.VK.MEDIA_PLAY_PAUSE);
    }
  });

  // Launchpad & Downloads
  ipcMain.handle('apps:catalog', async (_e, force) => {
    const startApps = (await icons.loadCatalog(Boolean(force))) || [];
    const seen = new Set(startApps.map((a) => a.name.toLowerCase()));
    const merged = [...startApps];
    // Include custom/portable Dock pinned apps so Launchpad can always find them
    for (const p of cfg.pins || []) {
      if (!p || !p.name || seen.has(p.name.toLowerCase())) continue;
      seen.add(p.name.toLowerCase());
      merged.push({ name: p.name, appId: p.appId || null, path: p.path || null, uri: p.uri || null, iconKey: p.iconKey || p.path });
    }
    return merged;
  });
  ipcMain.handle('apps:icons', (_e, keys) => icons.getMany(keys || []));
  ipcMain.handle('apps:launch', (_e, appItem) => launchAppItem(appItem));
  ipcMain.handle('launchpad:contextMenu', (_e, appItem) => new Promise((resolve) => {
    if (!appItem || !launchpadWin || launchpadWin.isDestroyed()) return resolve(null);
    const pins = cfg.pins || [];
    const matchedPin = pins.find((p) => (appItem.appId && p.appId === appItem.appId) || (appItem.path && p.path && normalizePath(p.path) === normalizePath(appItem.path)));
    const hasExe = Boolean(appItem.path && fs.existsSync(appItem.path));
    launchpadPicking = true;
    let chosen = null;
    const tpl = [
      {
        label: `打开 “${appItem.name || '应用'}”`,
        click: () => {
          chosen = { action: 'launch' };
          if (launchpadWin && !launchpadWin.isDestroyed()) launchpadWin.hide();
          launchAppItem(appItem);
        },
      },
    ];
    if (hasExe) {
      tpl.push({
        label: '以管理员身份运行',
        click: () => {
          chosen = { action: 'admin' };
          if (launchpadWin && !launchpadWin.isDestroyed()) launchpadWin.hide();
          const escaped = appItem.path.replace(/'/g, "''");
          spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', `Start-Process -FilePath '${escaped}' -Verb RunAs`], { detached: true, windowsHide: true }).unref();
        },
      });
    }
    tpl.push({ type: 'separator' });
    if (matchedPin) {
      tpl.push({
        label: '从程序坞中移除',
        click: () => { unpinDockItem(matchedPin.id); chosen = { action: 'unpin', name: appItem.name }; },
      });
    } else {
      tpl.push({
        label: '固定到程序坞',
        click: () => { const ok = pinAppToDock(appItem); chosen = { action: ok ? 'pin' : 'exists', name: appItem.name }; },
      });
    }
    if (hasExe) {
      tpl.push({
        label: '在资源管理器中显示',
        click: () => {
          chosen = { action: 'reveal' };
          if (launchpadWin && !launchpadWin.isDestroyed()) launchpadWin.hide();
          shell.showItemInFolder(appItem.path);
        },
      });
    }
    popupNativeMenu(Menu.buildFromTemplate(tpl), {
      window: launchpadWin,
      callback: () => {
        launchpadPicking = false;
        setTimeout(() => resolve(chosen), 20);
      },
    }, 'launchpad:context');
  }));
  ipcMain.handle('cmd:run', (_e, id) => executeCommand(id));
  ipcMain.handle('downloads:list', async () => ({ ...(await sys.getRecentDownloads(16)), themeDark: isDark() }));

  // System tweaks & Wallpapers & Ecosystem
  ipcMain.handle('system:state', async () => {
    const [winTheme, audio] = await Promise.all([sys.getWindowsTheme(), sysctrl.getState()]);
    return {
      themeDark: isDark(),
      winDark: winTheme.dark,
      transparency: winTheme.transparency,
      desktopIcons: native.desktopIconsVisible(),
      taskbarMode: cfg.taskbar.mode,
      keepAwake: isKeepAwakeOn(),
      nightShift: cfg.nightShift || { enabled: false, warmth: 45, autoSchedule: false },
      stats: sys.getSystemStats(),
      audio: effectiveAudioState(audio),
    };
  });
  ipcMain.handle('system:health', () => buildHealthSnapshot());
  ipcMain.handle('logs:get', (_e, query) => logger.readRecent(query || {}));
  ipcMain.handle('logs:openDir', async () => {
    const dir = logger.getLogDir();
    if (!dir) return { ok: false };
    try {
      await shell.openPath(dir);
      return { ok: true, dir };
    } catch (e) {
      return { ok: false, error: e && e.message };
    }
  });
  ipcMain.handle('logs:openFile', async () => {
    const f = logger.getLogFile();
    if (!f) return { ok: false };
    logger.flushSync();
    try {
      await shell.openPath(f);
      return { ok: true, file: f };
    } catch (e) {
      return { ok: false, error: e && e.message };
    }
  });
  ipcMain.handle('logs:clear', () => {
    const stats = logger.clear();
    return { ok: true, ...stats };
  });
  ipcMain.handle('logs:setDebug', (_e, on) => {
    const enabled = Boolean(on);
    config.set('logging.debug', enabled);
    logger.setDebug(enabled);
    logger.info('logger', enabled ? 'debug logging enabled' : 'debug logging disabled');
    return { ok: true, debug: enabled };
  });

  // Software updates, About & Diagnostics IPC
  ipcMain.handle('update:state', () => (updater ? updater.getState() : null));
  ipcMain.handle('update:check', async (_e, opts = {}) => {
    if (!updater) return null;
    const u = (cfg && cfg.updates) || {};
    return updater.checkForUpdates({
      silent: Boolean(opts && opts.silent),
      skippedVersion: u.skippedVersion || '',
      mirror: typeof (opts && opts.mirror) === 'string' ? opts.mirror : (u.mirror || ''),
    });
  });
  ipcMain.handle('update:download', async (_e, opts = {}) => {
    if (!updater) return null;
    const u = (cfg && cfg.updates) || {};
    return updater.downloadUpdate({
      assetName: opts && opts.assetName,
      mirror: typeof (opts && opts.mirror) === 'string' ? opts.mirror : (u.mirror || ''),
    });
  });
  ipcMain.handle('update:cancel', () => (updater ? updater.cancelDownload() : false));
  ipcMain.handle('update:skip', (_e, ver) => {
    const clean = String(ver || '').trim().replace(/^v/i, '');
    config.set('updates.skippedVersion', clean);
    config.save(true);
    broadcast('config:update', cfg);
    return { ok: true, skippedVersion: clean };
  });
  ipcMain.handle('update:install', async () => {
    if (!updater) return { ok: false, error: '更新模块未就绪' };
    const st = updater.getState();
    const fp = st && st.downloadedFile;
    if (!fp || !fs.existsSync(fp)) {
      return { ok: false, error: '未找到已下载的安装文件，请重新下载' };
    }
    if (st.downloadedAssetKind === 'portable' || /\.zip$/i.test(fp)) {
      shell.showItemInFolder(fp);
      showOsdToast('已定位便携版压缩包，解压替换即可更新', 'check', 2400);
      return { ok: true, mode: 'portable', file: fp };
    }
    try {
      logger.info('updater', 'launching downloaded installer', { file: fp, version: st.latestVersion });
      const errMsg = await shell.openPath(fp);
      if (errMsg) return { ok: false, error: errMsg };
      setTimeout(() => { quitCleanly(); }, 500);
      return { ok: true, mode: 'setup', file: fp };
    } catch (e) {
      return { ok: false, error: (e && e.message) || '启动安装程序失败' };
    }
  });
  ipcMain.handle('app:aboutInfo', () => {
    const disp = primaryDisplay();
    return {
      version: app.getVersion(),
      isPackaged: Boolean(app.isPackaged),
      electron: process.versions.electron || '',
      node: process.versions.node || '',
      chrome: process.versions.chrome || '',
      arch: process.arch,
      osRelease: `${os.type()} ${os.release()}`,
      cpus: os.cpus().length,
      ramGB: Math.round(os.totalmem() / 1073741824),
      display: disp ? `${disp.bounds.width}x${disp.bounds.height} @ ${disp.scaleFactor}x` : '',
      userDataDir: app.getPath('userData'),
      downloadsDir: app.getPath('downloads'),
      logDir: logger.getLogDir() || '',
      repoUrl: GITHUB_REPO_URL,
      releasesUrl: GITHUB_RELEASES_URL,
      issuesUrl: GITHUB_ISSUES_URL,
    };
  });
  ipcMain.handle('app:openUserDataDir', async () => {
    const dir = app.getPath('userData');
    await shell.openPath(dir);
    return { ok: true, dir };
  });
  ipcMain.handle('app:openDownloadsDir', async () => {
    const dir = app.getPath('downloads');
    await shell.openPath(dir);
    return { ok: true, dir };
  });
  ipcMain.handle('app:exportDiagnostics', () => exportDiagnosticsReport());
  ipcMain.handle('system:trimMemory', async () => {
    const before = buildHealthSnapshot();
    const reapedWindows = reapHiddenPopovers();
    trimAllMemory(false);
    try { lpWallCache = { key: '', dataUrl: '' }; } catch (e) {}
    try { await session.defaultSession.clearCache(); } catch (e) {}
    try { sysctrl.trimMemory(true); } catch (e) {}
    try { native.pruneNativeCaches(); } catch (e) {}
    try { winThumbCache.clear(); } catch (e) {}
    try { dockMetrics.pruneTtlMap(weatherCache, 60 * 60 * 1000, 24); } catch (e) {}
    try { native.trimProcessMemory(0); } catch (e) {}
    await new Promise((resolve) => setTimeout(resolve, 160));
    const after = buildHealthSnapshot();
    return {
      ok: true,
      reapedWindows,
      beforeMB: before.memory.totalElectronMB,
      afterMB: after.memory.totalElectronMB,
      health: after,
    };
  });
  ipcMain.handle('system:createShortcut', (_e, target) => {
    try {
      const destDir = target === 'startmenu'
        ? path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs')
        : app.getPath('desktop');
      const lnkPath = path.join(destDir, 'MacDesk.lnk');
      let opts;
      if (app.isPackaged) {
        opts = {
          target: process.execPath,
          args: '',
          cwd: path.dirname(process.execPath),
          icon: process.execPath,
          iconIndex: 0,
          description: 'MacDesk — 轻量级液态玻璃桌面外壳与效率套件',
        };
      } else {
        const appDir = path.resolve(__dirname, '..');
        const iconPath = path.join(appDir, 'assets', 'macdesk.ico');
        const quoted = /\s/.test(appDir) ? `"${appDir}"` : appDir;
        opts = {
          target: process.execPath,
          args: quoted,
          cwd: appDir,
          icon: fs.existsSync(iconPath) ? iconPath : process.execPath,
          iconIndex: 0,
          description: 'MacDesk — 轻量级液态玻璃桌面外壳与效率套件',
        };
      }
      const ok = shell.writeShortcutLink(lnkPath, 'create', opts);
      return { ok, path: lnkPath };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });
  ipcMain.handle('system:setDarkMode', async (_e, dark) => {
    await sys.setWindowsDarkMode(Boolean(dark));
    broadcast('theme:update', isDark());
    applyMenuBarBlur();
    pushMenuBarUpdate();
    pushDockUpdate(true);
    return true;
  });
  ipcMain.handle('system:setDesktopIcons', (_e, visible) => { native.setDesktopIcons(Boolean(visible)); setTimeout(() => pushIslandUpdate(true), 120); return true; });
  ipcMain.handle('system:setTransparency', async (_e, on) => { await sys.setWindowsTransparency(Boolean(on)); return true; });
  ipcMain.handle('system:setTaskbarMode', (_e, mode) => {
    taskbarPeeked = false;
    config.set('taskbar.mode', mode);
    sys.applyTaskbarMode(mode);
    layoutShellWindows();
    broadcast('config:update', cfg);
    return true;
  });
  ipcMain.handle('system:setLaunchAtLogin', (_e, on) => {
    config.set('launchAtLogin', Boolean(on));
    try {
      if (app.isPackaged) {
        app.setLoginItemSettings({ openAtLogin: Boolean(on), path: process.execPath, args: [] });
      } else {
        const appDir = path.resolve(__dirname, '..');
        const quoted = /\s/.test(appDir) ? `"${appDir}"` : appDir;
        app.setLoginItemSettings({ openAtLogin: Boolean(on), path: process.execPath, args: [quoted] });
      }
    } catch (e) {}
    return true;
  });

  ipcMain.handle('wallpaper:saveAndApply', async (_e, id, dataUrl, apply = true) => {
    const safeId = String(id || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48);
    if (!safeId || typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) return { ok: false };
    if (apply !== false) stopLiveWallpaperAndPersist();
    lpWallCache = { key: '', dataUrl: '' };
    const r = await sys.saveAndApplyWallpaper(safeId, dataUrl, apply !== false);
    if (apply !== false && r && r.ok) setTimeout(prewarmLaunchpadWallSlice, 600);
    return r;
  });
  ipcMain.handle('wallpaper:pick', async () => {
    const res = await modalDialog.showOpenDialog(settingsWin || undefined, {
      title: '选择本地图片作为桌面壁纸',
      properties: ['openFile'],
      filters: [{ name: '图片文件', extensions: ['png', 'jpg', 'jpeg', 'bmp', 'webp'] }],
    });
    if (res.canceled || !res.filePaths[0]) return { ok: false };
    stopLiveWallpaperAndPersist();
    lpWallCache = { key: '', dataUrl: '' };
    const ok = native.setWallpaper(res.filePaths[0]);
    if (ok) setTimeout(prewarmLaunchpadWallSlice, 600);
    return { ok, file: res.filePaths[0] };
  });
  ipcMain.handle('wallpaper:restore', () => {
    stopLiveWallpaperAndPersist();
    const orig = cfg.original && cfg.original.wallpaper;
    if (!orig || !fs.existsSync(orig)) return { ok: false };
    lpWallCache = { key: '', dataUrl: '' };
    return { ok: native.setWallpaper(orig) };
  });

  // Live video wallpaper IPC (built-in HD on-demand cache + local MP4/MOV/WMV/AVI/MKV import)
  ipcMain.handle('livewall:catalog', () => {
    if (!liveWall) return { builtin: [], custom: [], cacheDir: '', cachedCount: 0, totalCacheBytes: 0, state: {} };
    const customItems = (cfg && cfg.liveWallpaper && cfg.liveWallpaper.customItems) || [];
    return liveWall.getCatalogWithStatus(customItems);
  });
  ipcMain.handle('livewall:downloadBuiltin', async (_e, id) => {
    if (!liveWall) return { ok: false, error: '动态壁纸模块未就绪' };
    return liveWall.downloadBuiltin(String(id || ''), { mirror: (cfg && cfg.liveWallpaper && cfg.liveWallpaper.mirror) || '' });
  });
  ipcMain.handle('livewall:applyBuiltin', async (_e, id) => {
    if (!liveWall) return { ok: false, error: '动态壁纸模块未就绪' };
    const res = await liveWall.applyBuiltin(String(id || ''), getLiveWallPlayOpts());
    if (res && res.ok && res.state) {
      config.set('liveWallpaper.enabled', true);
      config.set('liveWallpaper.activeId', res.state.activeId);
      config.set('liveWallpaper.activeFile', res.state.activeFile);
      syncLiveWallpaperPolicies();
      syncLiveWallpaperSlideshow();
      lpWallCache = { key: '', dataUrl: '' };
      setTimeout(prewarmLaunchpadWallSlice, 500);
      broadcast('config:update', cfg);
    }
    return res;
  });
  ipcMain.handle('livewall:cancelDownload', () => {
    if (!liveWall) return { ok: true };
    return liveWall.cancelDownload(false);
  });
  ipcMain.handle('livewall:importLocal', async () => {
    if (!liveWall) return { ok: false, error: '动态壁纸模块未就绪' };
    const res = await modalDialog.showOpenDialog(settingsWin || undefined, {
      title: '导入本地高清动态壁纸视频（支持 MP4 / MOV / WMV / MKV 等）',
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: '高清视频壁纸', extensions: ['mp4', 'mov', 'wmv', 'avi', 'm4v', 'mkv', 'webm'] },
        { name: '所有文件', extensions: ['*'] },
      ],
    });
    if (res.canceled || !res.filePaths || !res.filePaths.length) return { ok: false, canceled: true };
    return importLocalLiveWallpaperPaths(res.filePaths);
  });
  ipcMain.handle('livewall:importPaths', (_e, paths) => {
    return importLocalLiveWallpaperPaths(Array.isArray(paths) ? paths : []);
  });
  ipcMain.handle('livewall:next', () => switchToNextLiveWallpaper(false));
  ipcMain.handle('livewall:displayCount', () => {
    try { return Math.max(1, screen.getAllDisplays().length); } catch (e) { return 1; }
  });
  ipcMain.handle('livewall:prepareDayNight', async (_e, dayId, nightId) => {
    if (!liveWall) return { ok: false, error: '动态壁纸模块未就绪' };
    const mirror = (cfg && cfg.liveWallpaper && cfg.liveWallpaper.mirror) || '';
    const customItems = (cfg && cfg.liveWallpaper && cfg.liveWallpaper.customItems) || [];
    const ids = [...new Set([String(dayId || ''), String(nightId || '')].filter(Boolean))];
    for (const id of ids) {
      if (liveWall.getCatalogItem(id)) {
        const dl = await liveWall.downloadBuiltin(id, { mirror });
        if (!dl || !dl.ok) return { ok: false, error: (dl && dl.error) || `准备壁纸 ${id} 失败`, cancelled: Boolean(dl && dl.cancelled) };
      } else {
        const resolved = liveWall.resolveWallpaperById(id, customItems);
        if (!resolved || !resolved.cached) return { ok: false, error: '所选本地视频文件不存在，请重新选择' };
      }
    }
    config.set('liveWallpaper.dayId', String(dayId || 'alpine-mist'));
    config.set('liveWallpaper.nightId', String(nightId || 'aurora-valley'));
    config.set('liveWallpaper.slideshowEnabled', false);
    config.set('liveWallpaper.dayNightEnabled', true);
    lastLiveWallDayNightPeriod = '';
    await checkLiveWallpaperDayNight(true);
    broadcast('config:update', cfg);
    return { ok: true };
  });
  ipcMain.handle('livewall:applyCustom', (_e, id) => {
    if (!liveWall) return { ok: false, error: '动态壁纸模块未就绪' };
    const list = (cfg && cfg.liveWallpaper && cfg.liveWallpaper.customItems) || [];
    const item = list.find((x) => x && x.id === id);
    if (!item) return { ok: false, error: '未找到该本地视频壁纸' };
    const res = liveWall.playFile({
      ...getLiveWallPlayOpts(),
      id: item.id,
      name: item.name,
      filePath: item.filePath,
      thumbPath: item.thumbPath || '',
    });
    if (res && res.ok) {
      config.set('liveWallpaper.enabled', true);
      config.set('liveWallpaper.activeId', item.id);
      config.set('liveWallpaper.activeFile', item.filePath);
      syncLiveWallpaperPolicies();
      lpWallCache = { key: '', dataUrl: '' };
      setTimeout(prewarmLaunchpadWallSlice, 500);
      broadcast('config:update', cfg);
    }
    return res;
  });
  ipcMain.handle('livewall:removeCustom', (_e, id) => {
    if (!liveWall) return { ok: false };
    const list = Array.isArray(cfg.liveWallpaper && cfg.liveWallpaper.customItems)
      ? cfg.liveWallpaper.customItems
      : [];
    const next = list.filter((x) => x && x.id !== id);
    if (cfg.liveWallpaper && cfg.liveWallpaper.activeId === id) {
      stopLiveWallpaperAndPersist();
      config.set('liveWallpaper.activeId', '');
      config.set('liveWallpaper.activeFile', '');
    }
    liveWall.removeCustomThumb(id);
    config.set('liveWallpaper.customItems', next);
    broadcast('config:update', cfg);
    return { ok: true };
  });
  ipcMain.handle('livewall:saveCustomThumb', (_e, id, dataUrl) => {
    if (!liveWall) return { ok: false };
    const thumbPath = liveWall.saveCustomThumb(id, dataUrl);
    if (!thumbPath) return { ok: false };
    const list = Array.isArray(cfg.liveWallpaper && cfg.liveWallpaper.customItems)
      ? [...cfg.liveWallpaper.customItems]
      : [];
    const idx = list.findIndex((x) => x && x.id === id);
    if (idx >= 0) {
      list[idx] = { ...list[idx], thumbPath };
      config.set('liveWallpaper.customItems', list);
    }
    return { ok: true, thumbPath };
  });
  ipcMain.handle('livewall:stop', () => {
    stopLiveWallpaperAndPersist();
    lpWallCache = { key: '', dataUrl: '' };
    setTimeout(prewarmLaunchpadWallSlice, 400);
    return { ok: true };
  });
  ipcMain.handle('livewall:togglePause', () => {
    if (!liveWall) return { ok: false };
    const st = liveWall.getState();
    if (!st.active) return { ok: false };
    const isManualPaused = Array.isArray(st.pauseReasons) && st.pauseReasons.includes('manual');
    liveWall.setPauseReason('manual', !isManualPaused);
    return { ok: true, paused: !isManualPaused };
  });
  ipcMain.handle('livewall:deleteCache', (_e, id) => {
    if (!liveWall) return { ok: false };
    if (cfg.liveWallpaper && cfg.liveWallpaper.activeId === id) {
      config.set('liveWallpaper.enabled', false);
      config.set('liveWallpaper.activeId', '');
      config.set('liveWallpaper.activeFile', '');
      broadcast('config:update', cfg);
    }
    return liveWall.deleteCached(id);
  });
  ipcMain.handle('livewall:clearCache', () => {
    if (!liveWall) return { ok: false };
    if (cfg.liveWallpaper && cfg.liveWallpaper.activeId && liveWall.getCatalogItem(cfg.liveWallpaper.activeId)) {
      config.set('liveWallpaper.enabled', false);
      config.set('liveWallpaper.activeId', '');
      config.set('liveWallpaper.activeFile', '');
      broadcast('config:update', cfg);
    }
    return liveWall.clearAllCache();
  });
  ipcMain.handle('livewall:openCacheDir', () => {
    if (!liveWall) return false;
    try { shell.openPath(liveWall.getCacheDir()); return true; } catch (e) { return false; }
  });
  ipcMain.handle('livewall:reattach', () => {
    if (!liveWall) return { ok: false };
    liveWall.reattach();
    liveWall.updateBounds();
    return { ok: true };
  });

  ipcMain.handle('ecosystem:meta', () => ({ tools: sys.ECOSYSTEM_TOOLS }));
  ipcMain.handle('ecosystem:list', async () => ({ tools: sys.ECOSYSTEM_TOOLS, installed: await sys.checkInstalledTools() }));
  ipcMain.handle('ecosystem:install', (_e, id) => sys.installTool(id, (chunk) => {
    if (settingsWin && !settingsWin.isDestroyed()) settingsWin.webContents.send('ecosystem:log', chunk);
  }));
  ipcMain.handle('icons:clearCache', () => { icons.clearCache(); pushDockUpdate(true); return true; });
}

// ---------- Clean Exit Guarantee ----------
function cleanupSystem(isRelaunch = false) {
  if (isCleaningUp) return;
  isCleaningUp = true;
  const keepTaskbar = isRelaunch === true;
  try { if (keepAwakeId !== null && powerSaveBlocker.isStarted(keepAwakeId)) powerSaveBlocker.stop(keepAwakeId); } catch (e) {}
  try { native.restoreGammaRamp(); } catch (e) {}
  try { stopColorPicker(); } catch (e) {}
  try { keyhook.stop(); } catch (e) {}
  try { traybridge.stop(); } catch (e) {}
  try { sysctrl.setHideNativeOsd(false); } catch (e) {}
  try { if (typeof sysctrl.setHideNativeToast === 'function') sysctrl.setHideNativeToast(false); } catch (e) {}
  try { sysctrl.stop(); } catch (e) {}
  try { if (aiQuota) aiQuota.stop(); } catch (e) {}
  try { if (typeof perfGuard.stop === 'function') perfGuard.stop(); } catch (e) {}
  try { if (updater) updater.cancelDownload(); } catch (e) {}
  try { if (liveWallSlideshowTimer) { clearInterval(liveWallSlideshowTimer); liveWallSlideshowTimer = null; } } catch (e) {}
  try { if (liveWall) liveWall.destroy(); } catch (e) {}
  try { notifications.cleanupSnapshots(); } catch (e) {}
  try { restoreAllStageDockedWindows(); } catch (e) {}
  try { native.clearAllDwmThumbnails(); } catch (e) {}
  try { globalShortcut.unregisterAll(); } catch (e) {}
  try { native.appBarRemoveAll(true); } catch (e) {}
  try {
    // On relaunch, skip flashing Shell_TrayWnd back on only to re-hide it 200ms later (avoids Explorer AppBar/Z-order race).
    // On actual quit / SIGINT / before-quit, always restore pre-session Windows taskbar & desktop icons!
    if (!keepTaskbar) {
      sys.restoreSessionTaskbar(cfg && cfg.original);
    }
    if (!keepTaskbar && cfg && cfg.original && cfg.original.desktopIcons !== false && !native.desktopIconsVisible()) {
      native.setDesktopIcons(true);
    }
  } catch (e) {}
  try { config.save(true); } catch (e) {}
  try {
    logger.info('main', isRelaunch ? 'relaunch cleanup complete' : 'quit cleanup complete');
    logger.flushSync();
  } catch (e) {}
}

let isExiting = false;
async function quitCleanly() {
  if (isExiting) return;
  isExiting = true;
  cleanupSystem(false);
  try { await native.flushNativeOps(350); } catch (e) {}
  try { app.releaseSingleInstanceLock(); } catch (e) {}
  app.exit(0);
}

async function relaunchCleanly() {
  if (isExiting) return;
  isExiting = true;
  cleanupSystem(true);
  try { await native.flushNativeOps(350); } catch (e) {}
  // Release Chromium single-instance lock BEFORE spawning the successor so it NEVER loses the lock race & exits!
  try { app.releaseSingleInstanceLock(); } catch (e) {}
  const cleanArgs = sys.buildRelaunchTaskbarArgs(process.argv.slice(1));
  app.relaunch({ args: cleanArgs });
  app.exit(0);
}

process.on('SIGINT', quitCleanly);
process.on('SIGTERM', quitCleanly);
process.on('uncaughtException', (err) => {
  logger.fatal('main', 'uncaughtException', err);
  console.error('Uncaught exception:', err);
});
process.on('unhandledRejection', (err) => {
  logger.error('main', 'unhandledRejection', err);
  console.error('Unhandled rejection:', err);
});

app.on('second-instance', () => {
  // Re-clicking MacDesk shortcut heals any hidden/buried shell bars AND brings up Settings
  try {
    layoutShellWindows();
    pushMenuBarUpdate(true);
    pushDockUpdate(true);
    verifyDockVisible(false).catch(() => {});
  } catch (e) {}
  openSettings('overview');
});
app.on('before-quit', (e) => {
  if (!isExiting) {
    e.preventDefault();
    quitCleanly();
  }
});

// ---------- Boot (Parallel native helper startup + zero-blocking MenuBar/Dock first paint) ----------
app.whenReady().then(async () => {
  logger.init(app.getPath('userData'), { debug: false });
  logger.hookConsole();
  if (typeof native.setDiagnosticHandler === 'function') {
    native.setDiagnosticHandler((kind, detail) => {
      logger.throttled(`native:${kind}`, 5000, 'warn', 'native', kind, detail);
    });
  }
  cfg = config.load();
  logger.setDebug(Boolean(cfg.logging && cfg.logging.debug));
  const bootDisp = primaryDisplay();
  logger.info('main', 'boot start', {
    version: app.getVersion(),
    pid: process.pid,
    electron: process.versions.electron,
    node: process.versions.node,
    hwAccel: process.argv.includes('--hw-accel'),
    display: bootDisp ? `${bootDisp.bounds.width}x${bootDisp.bounds.height}@${bootDisp.scaleFactor}` : 'unknown',
    taskbar: cfg.taskbar && cfg.taskbar.mode,
    dock: {
      enabled: cfg.dock && cfg.dock.enabled,
      hideMode: effectiveDockHideMode(),
      reserve: cfg.dock && cfg.dock.reserve,
      adaptiveBackdrop: !cfg.dock || cfg.dock.adaptiveBackdrop !== false,
      autoHide: cfg.dock && cfg.dock.autoHide,
    },
    menubar: {
      enabled: cfg.menubar && cfg.menubar.enabled,
      reserve: cfg.menubar && cfg.menubar.reserve,
      adaptiveBackdrop: !cfg.menubar || cfg.menubar.adaptiveBackdrop !== false,
    },
    island: { enabled: isIslandEffectivelyEnabled(), placement: islandPlacement() },
    osdReplace: Boolean(!cfg.osd || cfg.osd.replaceNative !== false),
    winKey: cfg.keys && cfg.keys.winKeyAction,
  });
  if (typeof sys.setPhaseRunner === 'function') {
    sys.setPhaseRunner((name, fn) => perfGuard.runPhase(name, fn));
  }
  notifications.init({
    enabled: Boolean(!cfg.notifications || cfg.notifications.enabled !== false),
    runPhase: (name, fn) => perfGuard.runPhase(name, fn),
  });
  updater = updaterMod.createUpdater({
    currentVersion: app.getVersion(),
    getDownloadDir: () => app.getPath('downloads'),
    onState: (st) => broadcast('update:state', st),
  });
  liveWall = liveWallpaperMod.createLiveWallpaperManager({
    getUserDataDir: () => app.getPath('userData'),
    getPrimaryPhysBounds: getPrimaryPhysRectForLiveWall,
    getTargetRects: getTargetRectsForLiveWall,
    onStateChange: (st) => broadcast('livewall:state', st),
    onDownloadChange: (dl) => broadcast('livewall:download', dl),
    onError: (friendly) => {
      if (friendly) showOsdToast(friendly, 'warn', 3400);
    },
    logger,
  });
  aiQuota = createAiQuotaTracker({
    userDataDir: app.getPath('userData'),
    pollIntervalMs: 8000,
    runPhase: (name, fn) => perfGuard.runPhase(name, fn),
    onUpdate: () => {
      pushMenuBarUpdate();
      pushWidgetsUpdate();
      pushAiQuotaPopUpdate();
    },
    onLowQuota: (alert, snap) => {
      const srcName = (alert && alert.sourceLabel) || (snap && snap.sourceLabel) || 'AI';
      showOsdPayload({
        kind: 'toast',
        icon: 'ai',
        text: alert.text,
        subText: `${srcName} 额度/余额偏低，本周期仅提醒一次`,
        duration: 4200,
        themeDark: isDark(),
      });
    },
  });
  syncAiQuotaTracker();
  icons.init();

  // Record current Windows taskbar state BEFORE MacDesk applies any taskbar mode for this session
  await sys.captureSessionTaskbar(sys.parseInheritedTaskbarArgs(process.argv));

  let needSave = false;
  if (!cfg.original) {
    cfg.original = await sys.captureOriginalState();
    config.saveOriginal(cfg.original);
  }
  if (!Array.isArray(cfg.pins)) {
    cfg.pins = sys.discoverDefaultPins();
    needSave = true;
  }
  const showWelcome = Boolean(cfg.firstRun);
  if (cfg.firstRun) {
    cfg.firstRun = false;
    needSave = true;
  }
  if (needSave) config.save(true);

  // 1. Register IPC and start loading MenuBar & Dock IMMEDIATELY (highest priority visual elements!)
  setupIpc();
  createMenuBar();
  createDock();

  // 2. Initialize Tray BEFORE hiding taskbar so Shell_NotifyIconW never races ShowWindow(SW_HIDE)/SHAppBarMessage!
  setImmediate(() => {
    if (isCleaningUp) return;
    setupTray(true);
    lastTrayHwnd = native.fn.FindWindowW('Shell_TrayWnd', null);
    // Defer taskbar mode hide/autohide slightly so Tray & initial BrowserWindow setup finish before touching explorer.exe!
    setTimeout(() => {
      if (isCleaningUp || !cfg) return;
      try { sys.applyTaskbarMode(cfg.taskbar.mode); } catch (e) {}
    }, 180);
    sysctrl.start(
      () => perfGuard.runPhase('sysctrl:state', () => { pushMenuBarUpdate(); pushIslandUpdate(); }),
      () => perfGuard.runPhase('sysctrl:media', () => { pushIslandUpdate(); pushWidgetsUpdate(); }),
      (ev) => perfGuard.runPhase('sysctrl:vol', () => {
        const s = effectiveAudioState(sysctrl.peek());
        prevAudioSnapshot = { ...s };
        pushMenuBarUpdate();
        pushIslandUpdate();
        pushAudioVolToPopovers(ev);
        if (!ev.isSelf) {
          showOsd('volume', ev.volume, ev.muted, { deviceName: ev.deviceName, playPip: true });
        }
      }),
      (deviceName) => perfGuard.runPhase('sysctrl:dev', () => {
        pushMenuBarUpdate();
        pushIslandUpdate();
        if (soundPopWin && !soundPopWin.isDestroyed() && soundPopWin.isVisible()) {
          soundPopWin.webContents.send('sound:open', { themeDark: isDark() });
        }
        showOsdToast(`输出设备 · ${deviceName}`, 'audio', 1800);
      }),
      (aux) => perfGuard.runPhase('sysctrl:aux', () => {
        if (aux && aux.type === 'osdLog') {
          logger.throttled('osd:helper', 2000, 'info', 'osd', String(aux.detail || ''));
          return;
        }
        pushIslandUpdate();
        if (aux && aux.type === 'privacy' && aux.data) {
          const cams = aux.data.cam || [];
          const mics = aux.data.mic || [];
          if (cams.length) showOsdToast(`摄像头使用中 · ${cams[0]}`, 'cam', 2200);
          else if (mics.length) showOsdToast(`麦克风使用中 · ${mics[0]}`, 'mic', 2000);
        }
      })
    );
    syncAudioOsdSuppression();
    syncNativeToastSuppression();
    updateCrashGuard();
    sysctrl.getState().then((s) => { prevAudioSnapshot = s ? { ...s } : null; }).catch(() => {});
    syncKeyHook();
  });

  // 3. As soon as MenuBar + Dock finish first load (or 240ms max), start background loops & secondary surfaces!
  let bootStageTimer = null;
  const finishBootStage = () => {
    if (bootStageDone) return;
    bootStageDone = true;
    bootStageTrigger = null;
    if (bootStageTimer) { clearTimeout(bootStageTimer); bootStageTimer = null; }
    startLoops();
    syncIslandWindow();
    getRecycleCount(true);
    logger.info('main', 'boot shell ready', { elapsedMs: Date.now() - bootStartedAt });
    setTimeout(() => {
      syncWidgetsWindow();
    }, 180);
  };
  bootStageTrigger = finishBootStage;
  bootStageTimer = setTimeout(finishBootStage, 240);

  // 24/7 Resilience: pause polling while OS is locked/suspended, and trim cold working-set pages ONLY while user is away!
  const pauseShell = () => {
    if (systemPaused) return;
    systemPaused = true;
    logger.info('power', 'shell paused (suspend/lock)');
    if (liveWall) liveWall.setPauseReason('system', true);
    scheduleMemoryTrim(800, true);
  };
  powerMonitor.on('suspend', pauseShell);
  powerMonitor.on('lock-screen', pauseShell);
  powerMonitor.on('resume', triggerShellRecovery);
  powerMonitor.on('unlock-screen', triggerShellRecovery);
  const refreshBatteryOnPowerChange = () => {
    try { if (typeof native.refreshBatteryStatusAsync === 'function') native.refreshBatteryStatusAsync(); } catch (e) {}
    try { syncLiveWallpaperPolicies(); } catch (e) {}
  };
  powerMonitor.on('on-ac', refreshBatteryOnPowerChange);
  powerMonitor.on('on-battery', refreshBatteryOnPowerChange);

  // Global hotkeys
  applyLaunchpadHotkey();
  applyStageWallHotkey();
  syncProxyMonitorConfig();
  setTimeout(() => { proxyMonitor.poll(true).then(() => pushMenuBarUpdate()).catch(() => {}); }, 2200);
  try { globalShortcut.register('Alt+`', toggleSwitcher); } catch (e) {}
  try { globalShortcut.register('Alt+Shift+C', startColorPicker); } catch (e) {}
  try { globalShortcut.register('Alt+T', toggleTaskbarPeek); } catch (e) {}
  if (!cfg.windowSnap || cfg.windowSnap.enabled !== false) {
    try { globalShortcut.register('Control+Alt+Left', () => snapActiveWindow('left')); } catch (e) {}
    try { globalShortcut.register('Control+Alt+Right', () => snapActiveWindow('right')); } catch (e) {}
    try { globalShortcut.register('Control+Alt+Up', () => snapActiveWindow('top')); } catch (e) {}
    try { globalShortcut.register('Control+Alt+Down', () => snapActiveWindow('bottom')); } catch (e) {}
    try { globalShortcut.register('Control+Alt+C', () => snapActiveWindow('center')); } catch (e) {}
    try { globalShortcut.register('Control+Alt+Return', () => snapActiveWindow('maximize')); } catch (e) {}
    try { globalShortcut.register('Control+Alt+T', pinActiveWindowTop); } catch (e) {}
  }
  // Apply hardware Night Shift LUT if enabled & schedule checks
  if (cfg.nightShift && cfg.nightShift.enabled) native.applyNightShift(true, cfg.nightShift.warmth || 45);
  checkNightShiftSchedule();
  // Warm tray & notification baseline post-boot (0ms impact on initial MenuBar/Dock paint)
  setTimeout(() => {
    if (!notifications.isEnabled()) return;
    notifications.pollAsync(true).then((nr) => { if (nr && nr.changed) pushIslandUpdate(); }).catch(() => {});
  }, 1800);
  setTimeout(() => {
    if (!aiQuota || !aiQuota.isEnabled()) return;
    aiQuota.pollAllAsync(true).then(() => {
      pushMenuBarUpdate();
      pushWidgetsUpdate();
      pushAiQuotaPopUpdate();
    }).catch(() => {});
  }, 1600);
  setTimeout(async () => {
    try {
      const raw = await traybridge.listTrayIcons(process.pid);
      enrichTrayItems(raw);
      lastTrayCount = (raw || []).length;
      pushMenuBarUpdate();
    } catch (e) {}
  }, 3200);
  setTimeout(() => checkDynamicWallpaper(false).catch(() => {}), 2800);
  setTimeout(() => restoreSavedLiveWallpaper(), 900);
  // Pre-warm tiny 18KB Launchpad wallpaper slice off the critical path so first Launchpad open has 0ms 4K-decode stutter!
  setTimeout(prewarmLaunchpadWallSlice, 4600);
  // Trim cold .NET startup/WMI/SMTC pages out of macdesk-sysctrl.exe once boot initialization settles (Electron stays 100% hot!)
  setTimeout(() => { try { sysctrl.trimMemory(); } catch (e) {} }, 15000);
  // Silent low-priority update check 14s after boot (zero boot impact; never pops intrusive dialogs!)
  setTimeout(() => {
    if (isCleaningUp || !updater || !cfg || (cfg.updates && cfg.updates.autoCheck === false)) return;
    const u = cfg.updates || {};
    updater.checkForUpdates({
      silent: true,
      skippedVersion: u.skippedVersion || '',
      mirror: u.mirror || '',
    }).then((st) => {
      if (st && st.status === 'available' && st.latestVersion) {
        logger.info('updater', 'new version available', { latest: st.latestVersion, current: st.currentVersion });
        showOsdToast(`MacDesk v${st.latestVersion} 已发布，可在「关于与更新」一键下载`, 'check', 3400);
      }
    }).catch(() => {});
  }, 14000);
  // Periodic cache hygiene (5 min) & background helper maintenance (10 min) — never evicts active Electron working set!
  let maintTick = 0;
  setInterval(() => {
    if (systemPaused) return;
    perfGuard.runPhase('maintLoop', () => {
    maintTick++;
    try { native.pruneNativeCaches(); } catch (e) {}
    try { dockMetrics.pruneTtlMap(winThumbCache, THUMB_TTL_MS * 2, 24); } catch (e) {}
    try { dockMetrics.pruneTtlMap(weatherCache, 60 * 60 * 1000, 24); } catch (e) {}
    try {
      let bKB = 0, rKB = 0, tKB = 0;
      const metricPids = new Set();
      for (const m of app.getAppMetrics()) {
        if (m && m.pid) metricPids.add(m.pid);
        const ws = Number(m && m.memory && m.memory.workingSetSize) || 0;
        tKB += ws;
        if (m.type === 'Browser') bKB += ws;
        else if (m.type === 'Tab') rKB += ws;
      }
      knownExtraSelfPids = metricPids;
      logger.info('health', 'periodic snapshot', {
        totalMB: Math.round((tKB / 1024) * 10) / 10,
        browserMB: Math.round((bKB / 1024) * 10) / 10,
        rendererMB: Math.round((rKB / 1024) * 10) / 10,
        wins: BrowserWindow.getAllWindows().length,
        stuckShell: typeof native.getStuckShellCount === 'function' ? native.getStuckShellCount() : 0,
        stuckDwm: typeof native.getStuckDwmCount === 'function' ? native.getStuckDwmCount() : 0,
      });
    } catch (e) {}
    if (maintTick % 2 === 0) {
      checkDynamicWallpaper(false).catch(() => {});
      checkLiveWallpaperDayNight(false).catch(() => {});
      checkNightShiftSchedule();
      try { sysctrl.trimMemory(); } catch (e) {}
      try { if (liveWall) liveWall.trimMemory(); } catch (e) {}
    }
    });
  }, 300000);

  screen.on('display-metrics-changed', (_e, _disp, changed) => {
    perfGuard.runPhase('displayMetrics', () => {
      invalidateDisplayCache();
      // Ignore our own AppBar workArea echo right after appBarSet / appBarRemove
      if ((inLayout || Date.now() < appBarEchoUntil) && Array.isArray(changed) && changed.length === 1 && changed[0] === 'workArea') return;
      if (Array.isArray(changed) && changed.some((c) => c === 'bounds' || c === 'scaleFactor' || c === 'rotation')) {
        lastTopBarKey = '';
        lastBottomBarKey = '';
        fullscreenBaselineWorkRect = null;
      }
      layoutShellWindows();
      if (liveWall) liveWall.updateBounds();
    });
  });
  screen.on('display-added', () => {
    invalidateDisplayCache();
    lastTopBarKey = '';
    lastBottomBarKey = '';
    fullscreenBaselineWorkRect = null;
    layoutShellWindows();
    if (liveWall) liveWall.updateBounds();
    sysctrl.refreshDisplays().catch(() => {});
  });
  screen.on('display-removed', () => {
    invalidateDisplayCache();
    lastTopBarKey = '';
    lastBottomBarKey = '';
    fullscreenBaselineWorkRect = null;
    layoutShellWindows();
    if (liveWall) liveWall.updateBounds();
    sysctrl.refreshDisplays().catch(() => {});
  });
  let themeSyncTimer = null;
  nativeTheme.on('updated', () => {
    sys.invalidateThemeCache();
    broadcast('theme:update', isDark());
    clearTimeout(themeSyncTimer);
    themeSyncTimer = setTimeout(() => {
      themeSyncTimer = null;
      if (isCleaningUp) return;
      perfGuard.runPhase('themeSync', () => {
        applyMenuBarBlur();
        pushDockUpdate(true);
        pushMenuBarUpdate();
      });
    }, 140);
  });

  // Fast zero-PowerShell startup: read disk-cached catalog AFTER initial paint settles;
  // only refresh via PowerShell Get-StartApps if catalog.json is missing or older than 6 hours!
  setTimeout(async () => {
    try {
      const cached = await icons.loadCatalog(false);
      if (cached && cached.length) icons.getMany(cached.slice(0, 21).map((a) => a.iconKey));
    } catch (e) {}
  }, 2500);
  setTimeout(() => {
    if (!icons.isCatalogFresh(6 * 60 * 60 * 1000)) {
      icons.loadCatalog(true).catch(() => {});
    }
  }, 18000);

  if (showWelcome || process.argv.includes('--settings')) {
    openSettings('overview');
  }
});

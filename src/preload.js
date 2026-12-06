'use strict';
const { contextBridge, ipcRenderer, webUtils, webFrame } = require('electron');

// Allow main process memory trimmer to flush Blink decoded image cache + V8 heap inside the shared renderer
ipcRenderer.on('app:purge-mem', () => {
  // Never call webFrame.clearCache() — keep Dock icons, fonts & CSS decoded hot in Blink memory!
  try { if (typeof globalThis.gc === 'function') globalThis.gc(); } catch (e) {}
});

// Replay entrance spring animation cleanly whenever a warm cached popover re-opens
ipcRenderer.on('popover:animate', () => {
  try {
    const el = document.body && document.body.firstElementChild;
    if (!el) return;
    const anim = getComputedStyle(el).animationName;
    if (!anim || anim === 'none') return;
    el.style.animation = 'none';
    void el.offsetWidth;
    el.style.animation = '';
  } catch (e) {}
});

function on(channel, handler) {
  const fn = (_e, ...args) => handler(...args);
  ipcRenderer.on(channel, fn);
  return () => ipcRenderer.removeListener(channel, fn);
}

contextBridge.exposeInMainWorld('macdesk', {
  // General config & theme
  getConfig: () => ipcRenderer.invoke('config:get'),
  setConfig: (key, value) => ipcRenderer.invoke('config:set', key, value),
  applyPreset: (name) => ipcRenderer.invoke('preset:apply', name),
  restoreOriginal: () => ipcRenderer.invoke('system:restoreOriginal'),
  openSettings: (tab) => ipcRenderer.invoke('win:openSettings', tab),
  openExternal: (url) => ipcRenderer.invoke('shell:openExternal', url),
  openPath: (p) => ipcRenderer.invoke('shell:openPath', p),
  showInFolder: (p) => ipcRenderer.invoke('shell:showInFolder', p),
  relaunch: () => ipcRenderer.invoke('app:relaunch'),
  quit: () => ipcRenderer.invoke('app:quit'),

  // Window interaction helpers
  setIgnoreMouse: (ignore, forward = true) => ipcRenderer.send('win:setIgnoreMouse', ignore, forward),
  setDockRect: (rect) => ipcRenderer.send('dock:hitRect', rect),
  hideMe: () => ipcRenderer.send('win:hideMe'),
  hideOsd: (seq) => ipcRenderer.send('osd:hide', seq),
  winControl: (act) => ipcRenderer.send('win:control', act),
  resizeMe: (w, h) => ipcRenderer.send('win:resizeMe', w, h),
  getPathForFile: (file) => {
    try { return webUtils.getPathForFile(file); } catch (e) { return ''; }
  },

  // Dock APIs
  getDockState: () => ipcRenderer.invoke('dock:state'),
  dockClick: (item, newWindow = false) => ipcRenderer.invoke('dock:click', item, newWindow),
  dockCycleWindow: (item, delta = 1) => ipcRenderer.invoke('dock:cycleWindow', item, delta),
  dockContextMenu: (item) => ipcRenderer.invoke('dock:contextMenu', item),
  dockPinFile: (filePath) => ipcRenderer.invoke('dock:pinFile', filePath),
  dockTrashFile: (filePath) => ipcRenderer.invoke('dock:trashFile', filePath),
  dockPinApp: (appItem) => ipcRenderer.invoke('dock:pinApp', appItem),
  dockUnpin: (id) => ipcRenderer.invoke('dock:unpin', id),
  dockUpdatePin: (id, patch) => ipcRenderer.invoke('dock:updatePin', id, patch),
  dockPickCustomIcon: (id) => ipcRenderer.invoke('dock:pickCustomIcon', id),
  dockDiscoverPins: () => ipcRenderer.invoke('dock:discoverPins'),
  dockReorder: (ids) => ipcRenderer.invoke('dock:reorder', ids),
  dockPickFileToPin: () => ipcRenderer.invoke('dock:pickFile'),
  dockToggleDownloads: (anchorX) => ipcRenderer.invoke('dock:toggleDownloads', anchorX),
  dockEmptyTrash: () => ipcRenderer.invoke('dock:emptyTrash'),
  dockOpenTrash: () => ipcRenderer.invoke('dock:openTrash'),
  dockOpenFinder: (newWindow = false) => ipcRenderer.invoke('dock:openFinder', newWindow),
  dockPreviewShow: (info) => ipcRenderer.send('dock:previewShow', info),
  dockPreviewHide: (immediate = false) => ipcRenderer.send('dock:previewHide', Boolean(immediate)),
  dockPreviewHover: (inside) => ipcRenderer.send('dock:previewHover', Boolean(inside)),
  dockPreviewAction: (act, payload) => ipcRenderer.invoke('dock:previewAction', act, payload),
  openLaunchpad: () => ipcRenderer.invoke('win:toggleLaunchpad'),

  // Menu bar, Calendar & Control center (Real CoreAudio + Brightness)
  getMenuBarState: () => ipcRenderer.invoke('menubar:state'),
  menuBarAction: (action, payload) => ipcRenderer.invoke('menubar:action', action, payload),
  pickMenuBarLogo: () => ipcRenderer.invoke('menubar:pickLogo'),
  clearMenuBarLogo: () => ipcRenderer.invoke('menubar:clearLogo'),
  toggleControlCenter: (anchorX) => ipcRenderer.invoke('win:toggleControlCenter', anchorX),
  toggleSoundPop: (anchorX) => ipcRenderer.invoke('win:toggleSoundPop', anchorX),
  toggleCalendar: (anchorX) => ipcRenderer.invoke('win:toggleCalendar', anchorX),
  toggleTrayPop: (anchorX) => ipcRenderer.invoke('win:toggleTrayPop', anchorX),
  toggleNotifPop: (anchorX) => ipcRenderer.invoke('win:toggleNotifPop', anchorX),
  toggleAiQuotaPop: (anchorX) => ipcRenderer.invoke('win:toggleAiQuotaPop', anchorX),
  notifList: () => ipcRenderer.invoke('notif:list'),
  notifDismiss: (id) => ipcRenderer.invoke('notif:dismiss', id),
  notifClear: () => ipcRenderer.invoke('notif:clear'),
  notifOpen: (item) => ipcRenderer.invoke('notif:open', item),
  trayList: () => ipcRenderer.invoke('tray:list'),
  trayClick: (item, kind) => ipcRenderer.invoke('tray:click', item, kind),
  trayCloseApp: (pid, force = false) => ipcRenderer.invoke('tray:close', pid, Boolean(force)),
  toggleTimer: (anchorX) => ipcRenderer.invoke('win:toggleTimer', anchorX),
  togglePowerMenu: () => ipcRenderer.invoke('win:togglePowerMenu'),
  powerAction: (act) => ipcRenderer.invoke('power:action', act),
  toggleSwitcher: () => ipcRenderer.invoke('win:toggleSwitcher'),
  startColorPicker: () => ipcRenderer.invoke('win:startColorPicker'),
  toggleKeepAwake: () => ipcRenderer.invoke('system:toggleKeepAwake'),
  setNightShift: (enabled, warmth) => ipcRenderer.invoke('system:setNightShift', enabled, warmth),
  snapWindow: (layout) => ipcRenderer.invoke('window:snap', layout),
  pinActiveWindow: () => ipcRenderer.invoke('window:pinTop'),
  showAppMenu: (menuId, x, y) => ipcRenderer.invoke('menubar:popup', menuId, x, y),
  sysCtrlGet: () => ipcRenderer.invoke('sysctrl:get'),
  sysCtrlSetVolume: (v) => ipcRenderer.invoke('sysctrl:setVolume', v),
  sysCtrlToggleMute: () => ipcRenderer.invoke('sysctrl:toggleMute'),
  sysCtrlSetBrightness: (b) => ipcRenderer.invoke('sysctrl:setBrightness', b),
  audioGetDetail: () => ipcRenderer.invoke('audio:detail'),
  audioSetDevice: (id) => ipcRenderer.invoke('audio:setDevice', id),
  audioSetAppVolume: (key, pct) => ipcRenderer.invoke('audio:setAppVolume', key, pct),
  audioSetAppMute: (key, muted) => ipcRenderer.invoke('audio:setAppMute', key, muted),
  osdDemoVolume: () => ipcRenderer.invoke('osd:demoVolume'),

  // Dynamic Island (灵动岛)
  getIslandState: () => ipcRenderer.invoke('island:state'),
  islandMedia: (act) => ipcRenderer.invoke('island:media', act),
  islandMediaSeek: (sec) => ipcRenderer.invoke('island:mediaSeek', sec),
  islandMediaSelect: (appId) => ipcRenderer.invoke('island:mediaSelect', appId),
  islandFocusMedia: () => ipcRenderer.invoke('island:focusMedia'),
  islandSetHitRect: (rect) => ipcRenderer.send('island:hitRect', rect),
  islandSetLocked: (locked) => ipcRenderer.send('island:setLocked', Boolean(locked)),
  islandFocusWindow: () => ipcRenderer.send('island:focusWindow'),
  islandShelfAdd: (paths) => ipcRenderer.invoke('island:shelfAdd', paths),
  islandShelfPick: () => ipcRenderer.invoke('island:shelfPick'),
  islandShelfDrag: (filePath) => ipcRenderer.send('island:shelfDrag', filePath),
  islandShelfRemove: (idx) => ipcRenderer.invoke('island:shelfRemove', idx),
  islandShelfClear: () => ipcRenderer.invoke('island:shelfClear'),
  islandShelfCopyPath: (p) => ipcRenderer.invoke('island:shelfCopyPath', p),
  islandSetNote: (text) => ipcRenderer.invoke('island:setNote', text),
  islandToggleDnd: () => ipcRenderer.invoke('island:toggleDnd'),
  islandDemoActivity: () => ipcRenderer.invoke('island:demo'),
  islandClearImportantDot: () => ipcRenderer.invoke('island:clearImportantDot'),
  aiQuotaRefresh: () => ipcRenderer.invoke('aiQuota:refresh'),
  aiQuotaDiagnose: () => ipcRenderer.invoke('aiQuota:diagnose'),
  aiQuotaTestRelay: (relayCfg) => ipcRenderer.invoke('aiQuota:testRelay', relayCfg),
  aiQuotaClaudeStatus: () => ipcRenderer.invoke('aiQuota:claudeStatus'),
  aiQuotaClaudeInstall: () => ipcRenderer.invoke('aiQuota:claudeInstall'),
  aiQuotaClaudeUninstall: () => ipcRenderer.invoke('aiQuota:claudeUninstall'),
  aiQuotaClaudeRestore: () => ipcRenderer.invoke('aiQuota:claudeRestore'),
  aiQuotaPickFile: () => ipcRenderer.invoke('aiQuota:pickFile'),
  aiQuotaGetSetup: () => ipcRenderer.invoke('aiQuota:getSetup'),
  aiQuotaIngest: (data, hintSource) => ipcRenderer.invoke('aiQuota:ingest', data, hintSource),

  // Desktop Widgets, Switcher, Timer & Color Picker
  getWidgetsState: () => ipcRenderer.invoke('widgets:state'),
  widgetsMove: (dx, dy) => ipcRenderer.send('widgets:move', dx, dy),
  widgetsSavePos: () => ipcRenderer.send('widgets:savePos'),
  widgetsResetPos: () => ipcRenderer.invoke('widgets:resetPos'),
  widgetsOpenGallery: () => ipcRenderer.invoke('widgets:openGallery'),
  widgetsAdd: (spec) => ipcRenderer.invoke('widgets:add', spec),
  widgetsUpdateItem: (id, patch) => ipcRenderer.invoke('widgets:updateItem', id, patch),
  widgetsRemove: (id) => ipcRenderer.invoke('widgets:remove', id),
  widgetsMoveItem: (id, delta) => ipcRenderer.invoke('widgets:moveItem', id, delta),
  widgetsPickImage: () => ipcRenderer.invoke('widgets:pickImage'),
  widgetsFetchWeather: (city, force) => ipcRenderer.invoke('widgets:weather', city, force),
  widgetsContextMenu: (editing) => ipcRenderer.invoke('widgets:contextMenu', editing),
  switcherAction: (act, hwnd) => ipcRenderer.invoke('switcher:action', act, hwnd),
  timerControl: (act, payload) => ipcRenderer.invoke('timer:control', act, payload),
  colorPickCommit: (hex) => ipcRenderer.send('colorpicker:commit', hex),
  exportConfig: () => ipcRenderer.invoke('config:export'),
  importConfig: () => ipcRenderer.invoke('config:import'),

  // Launchpad & Downloads
  getCatalog: (force) => ipcRenderer.invoke('apps:catalog', force),
  getIcons: (keys) => ipcRenderer.invoke('apps:icons', keys),
  launchApp: (appItem) => ipcRenderer.invoke('apps:launch', appItem),
  launchpadContextMenu: (appItem) => ipcRenderer.invoke('launchpad:contextMenu', appItem),
  runCommand: (cmdId) => ipcRenderer.invoke('cmd:run', cmdId),
  getDownloads: () => ipcRenderer.invoke('downloads:list'),

  // System tweaks & Wallpapers & Ecosystem
  getSystemState: () => ipcRenderer.invoke('system:state'),
  setDarkMode: (dark) => ipcRenderer.invoke('system:setDarkMode', dark),
  setDesktopIcons: (visible) => ipcRenderer.invoke('system:setDesktopIcons', visible),
  setTransparency: (on) => ipcRenderer.invoke('system:setTransparency', on),
  setTaskbarMode: (mode) => ipcRenderer.invoke('system:setTaskbarMode', mode),
  setLaunchAtLogin: (on) => ipcRenderer.invoke('system:setLaunchAtLogin', on),
  saveAndApplyWallpaper: (id, dataUrl, apply = true) => ipcRenderer.invoke('wallpaper:saveAndApply', id, dataUrl, apply),
  pickWallpaper: () => ipcRenderer.invoke('wallpaper:pick'),
  restoreWallpaper: () => ipcRenderer.invoke('wallpaper:restore'),
  getEcosystemMeta: () => ipcRenderer.invoke('ecosystem:meta'),
  getEcosystemTools: () => ipcRenderer.invoke('ecosystem:list'),
  installEcosystemTool: (id) => ipcRenderer.invoke('ecosystem:install', id),
  clearIconCache: () => ipcRenderer.invoke('icons:clearCache'),
  createShortcut: (target) => ipcRenderer.invoke('system:createShortcut', target),
  getHealth: () => ipcRenderer.invoke('system:health'),
  trimMemoryNow: () => ipcRenderer.invoke('system:trimMemory'),
  getLogs: (query) => ipcRenderer.invoke('logs:get', query),
  openLogsDir: () => ipcRenderer.invoke('logs:openDir'),
  openLogFile: () => ipcRenderer.invoke('logs:openFile'),
  clearLogs: () => ipcRenderer.invoke('logs:clear'),
  setLogDebug: (on) => ipcRenderer.invoke('logs:setDebug', on),

  // Software updates, About & Diagnostics
  updateGetState: () => ipcRenderer.invoke('update:state'),
  updateCheck: (opts) => ipcRenderer.invoke('update:check', opts),
  updateDownload: (opts) => ipcRenderer.invoke('update:download', opts),
  updateCancel: () => ipcRenderer.invoke('update:cancel'),
  updateInstall: () => ipcRenderer.invoke('update:install'),
  updateSkip: (ver) => ipcRenderer.invoke('update:skip', ver),
  getAboutInfo: () => ipcRenderer.invoke('app:aboutInfo'),
  openUserDataDir: () => ipcRenderer.invoke('app:openUserDataDir'),
  openDownloadsDir: () => ipcRenderer.invoke('app:openDownloadsDir'),
  exportDiagnostics: () => ipcRenderer.invoke('app:exportDiagnostics'),

  // Subscriptions
  onDockUpdate: (cb) => on('dock:update', cb),
  onDockCursor: (cb) => on('dock:cursor', cb),
  onDockVisibility: (cb) => on('dock:visibility', cb),
  onDockPreviewShow: (cb) => on('dockPreview:show', cb),
  onDockPreviewThumbs: (cb) => on('dockPreview:thumbs', cb),
  onDockPreviewClosed: (cb) => on('dockPreview:closed', cb),
  onMenuBarUpdate: (cb) => on('menubar:update', cb),
  onMenuBarPopover: (cb) => on('menubar:popover', cb),
  onConfigUpdate: (cb) => on('config:update', cb),
  onThemeUpdate: (cb) => on('theme:update', cb),
  onLaunchpadOpen: (cb) => on('launchpad:open', cb),
  onPowerMenuOpen: (cb) => on('power:open', cb),
  onSwitcherOpen: (cb) => on('switcher:open', cb),
  onSwitcherNext: (cb) => on('switcher:next', cb),
  onSwitcherIcons: (cb) => on('switcher:icons', cb),
  onTimerUpdate: (cb) => on('timer:update', cb),
  onColorInit: (cb) => on('colorpicker:init', cb),
  onColorSample: (cb) => on('colorpicker:sample', cb),
  onWidgetsUpdate: (cb) => on('widgets:update', cb),
  onIslandUpdate: (cb) => on('island:update', cb),
  onIslandActivity: (cb) => on('island:activity', cb),
  onIslandHover: (cb) => on('island:hover', cb),
  onOsdShow: (cb) => on('osd:show', cb),
  onEcosystemLog: (cb) => on('ecosystem:log', cb),
  onSettingsTab: (cb) => on('settings:tab', cb),
  onTrayOpen: (cb) => on('tray:open', cb),
  onTrayMenuState: (cb) => on('tray:menuState', cb),
  onNotifOpen: (cb) => on('notif:open', cb),
  onAiQuotaOpen: (cb) => on('aiQuota:open', cb),
  onAiQuotaUpdate: (cb) => on('aiQuota:update', cb),
  onCalendarOpen: (cb) => on('calendar:open', cb),
  onSoundOpen: (cb) => on('sound:open', cb),
  onSoundIcons: (cb) => on('sound:icons', cb),
  onAudioVolUpdate: (cb) => on('audio:volUpdate', cb),
  onSoundFeedback: (cb) => on('audio:feedbackPip', cb),
  onUpdateState: (cb) => on('update:state', cb),
});

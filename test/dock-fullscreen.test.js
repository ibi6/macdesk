'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  evaluateFullscreenState,
  isRectSmallerThanMonitor,
  APPBAR_CALLBACK_MSG,
  ABN_POSCHANGED,
  ABN_FULLSCREENAPP,
} = require('../src/native');
const {
  effectiveDockHideMode,
  shouldReserveDockWorkArea,
  evaluateWindowCoverage,
} = require('../src/dock-metrics');
const configMod = require('../src/config');

const WS_CAPTION = 0x00c00000;
const WS_THICKFRAME = 0x00040000;
const WS_POPUP = 0x80000000;
const WS_EX_TRANSPARENT = 0x00000020;
const WS_EX_TOOLWINDOW = 0x00000080;
const WS_EX_LAYERED = 0x00080000;
const WS_EX_NOACTIVATE = 0x08000000;

const MON_1080P = { left: 0, top: 0, right: 1920, bottom: 1080 };
const WORK_WITH_BARS = { left: 0, top: 36, right: 1920, bottom: 1032 };
const WORK_FULL = { left: 0, top: 0, right: 1920, bottom: 1080 };

test('fullscreen detection hides Dock for Chrome/Edge/Bilibili/Electron F11 & video even with WS_CAPTION | WS_THICKFRAME | IsZoomed', () => {
  // Chrome/Edge/Bilibili fullscreen covering entire monitor over reserved MenuBar/Taskbar workArea
  assert.equal(evaluateFullscreenState({
    hwnd: 1001,
    cls: 'Chrome_WidgetWin_1',
    exeName: 'msedge.exe',
    style: WS_CAPTION | WS_THICKFRAME,
    exStyle: 0,
    isZoomed: true,
    rect: MON_1080P,
    rawRect: MON_1080P,
    monRect: MON_1080P,
    workRect: WORK_WITH_BARS,
    qunsState: 5,
  }), true);

  // Borderless fullscreen game when workRect === monRect
  assert.equal(evaluateFullscreenState({
    hwnd: 1002,
    cls: 'UnityWndClass',
    exeName: 'game.exe',
    style: WS_POPUP,
    exStyle: 0,
    isZoomed: false,
    rect: MON_1080P,
    rawRect: MON_1080P,
    monRect: MON_1080P,
    workRect: WORK_FULL,
    qunsState: 5,
  }), true);

  // Flush F11 window without Windows maximized resize-border overhang when workRect === monRect
  assert.equal(evaluateFullscreenState({
    hwnd: 1003,
    cls: 'Chrome_WidgetWin_1',
    exeName: 'chrome.exe',
    style: WS_CAPTION | WS_THICKFRAME,
    exStyle: 0,
    isZoomed: true,
    rect: MON_1080P,
    rawRect: MON_1080P,
    monRect: MON_1080P,
    workRect: WORK_FULL,
    qunsState: 5,
  }), true);
});

test('fullscreen detection NEVER hides Dock for normal maximized windows or secondary-monitor fullscreen', () => {
  // Normal maximized app stops at workArea (below MenuBar / above taskbar)
  assert.equal(evaluateFullscreenState({
    hwnd: 2001,
    cls: 'Chrome_WidgetWin_1',
    exeName: 'chrome.exe',
    style: WS_CAPTION | WS_THICKFRAME,
    exStyle: 0,
    isZoomed: true,
    rect: WORK_WITH_BARS,
    rawRect: { left: -8, top: 28, right: 1928, bottom: 1040 },
    monRect: MON_1080P,
    workRect: WORK_WITH_BARS,
    qunsState: 5,
  }), false);

  // Normal maximized app when workRect === monRect (has standard Win10 8px invisible resize border overhang)
  assert.equal(evaluateFullscreenState({
    hwnd: 2002,
    cls: 'CabinetWClass',
    exeName: 'explorer.exe',
    style: WS_CAPTION | WS_THICKFRAME,
    exStyle: 0,
    isZoomed: true,
    rect: MON_1080P,
    rawRect: { left: -8, top: -8, right: 1928, bottom: 1088 },
    monRect: MON_1080P,
    workRect: WORK_FULL,
    qunsState: 5,
  }), false);

  // Fullscreen game on secondary monitor must NOT hide primary monitor Dock even when QUNS === 3
  assert.equal(evaluateFullscreenState({
    hwnd: 2003,
    cls: 'UnrealWindow',
    exeName: 'game.exe',
    style: WS_POPUP,
    exStyle: 0,
    isZoomed: false,
    rect: { left: 1920, top: 0, right: 3840, bottom: 1080 },
    rawRect: { left: 1920, top: 0, right: 3840, bottom: 1080 },
    monRect: MON_1080P,
    workRect: WORK_WITH_BARS,
    qunsState: 3,
  }), false);
});

test('screen-recording transparent borders, layered overlays, and recorder QUNS never hide the Dock', () => {
  // Full-screen click-through red recording border (OBS / EV / Bandicam / ShareX / WeChat / QQ)
  assert.equal(evaluateFullscreenState({
    hwnd: 3001,
    cls: 'Qt5152QWindowToolSaveBits',
    exeName: 'evcapture.exe',
    style: WS_POPUP,
    exStyle: WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW,
    isZoomed: false,
    rect: MON_1080P,
    rawRect: MON_1080P,
    monRect: MON_1080P,
    workRect: WORK_WITH_BARS,
    qunsState: 3,
  }), false);

  // Windows Snipping Tool / Game Bar / NVIDIA Overlay covering full screen
  for (const exeName of ['SnippingTool.exe', 'ScreenClippingHost.exe', 'GameBar.exe', 'NVIDIA Overlay.exe']) {
    assert.equal(evaluateFullscreenState({
      hwnd: 3002,
      cls: 'OverlayWnd',
      exeName,
      style: WS_POPUP,
      exStyle: WS_EX_LAYERED,
      isZoomed: false,
      rect: MON_1080P,
      rawRect: MON_1080P,
      monRect: MON_1080P,
      workRect: WORK_WITH_BARS,
      qunsState: 4,
    }), false, `${exeName} overlay must not hide Dock`);
  }

  // Non-fullscreen app while screen recorder sets QUNS = 3
  assert.equal(evaluateFullscreenState({
    hwnd: 3003,
    cls: 'Notepad',
    exeName: 'notepad.exe',
    style: WS_POPUP,
    exStyle: 0,
    isZoomed: false,
    rect: { left: 100, top: 100, right: 1200, bottom: 800 },
    monRect: MON_1080P,
    workRect: WORK_WITH_BARS,
    qunsState: 3,
  }), false);

  // Layered non-activating HUD overlay
  assert.equal(evaluateFullscreenState({
    hwnd: 3004,
    cls: 'CustomHudClass',
    exeName: 'obs64.exe',
    style: WS_POPUP,
    exStyle: WS_EX_LAYERED | WS_EX_NOACTIVATE,
    isZoomed: false,
    rect: MON_1080P,
    monRect: MON_1080P,
    workRect: WORK_WITH_BARS,
    qunsState: 3,
  }), false);

  // Desktop and taskbar classes must never trigger fullscreen
  for (const cls of ['Progman', 'WorkerW', 'Shell_TrayWnd']) {
    assert.equal(evaluateFullscreenState({
      hwnd: 3005,
      cls,
      exeName: 'explorer.exe',
      style: WS_POPUP,
      exStyle: 0,
      isZoomed: false,
      rect: MON_1080P,
      monRect: MON_1080P,
      workRect: WORK_WITH_BARS,
      qunsState: 3,
    }), false);
  }
});

test('evaluateFullscreenState defers Shell QUNS query unless full-monitor fallback truly needs it', () => {
  let calls = 0;
  const lazyQuns = () => { calls++; return 3; };

  // Normal window on desktop -> must NOT call QUNS
  assert.equal(evaluateFullscreenState({
    hwnd: 4001,
    cls: 'Chrome_WidgetWin_1',
    exeName: 'chrome.exe',
    style: WS_CAPTION | WS_THICKFRAME,
    exStyle: 0,
    isZoomed: true,
    rect: WORK_WITH_BARS,
    monRect: MON_1080P,
    workRect: WORK_WITH_BARS,
    qunsState: lazyQuns,
  }), false);
  assert.equal(calls, 0);

  // Fullscreen over reserved workArea -> must NOT call QUNS
  assert.equal(evaluateFullscreenState({
    hwnd: 4002,
    cls: 'Chrome_WidgetWin_1',
    exeName: 'chrome.exe',
    style: WS_CAPTION | WS_THICKFRAME,
    exStyle: 0,
    isZoomed: true,
    rect: MON_1080P,
    monRect: MON_1080P,
    workRect: WORK_WITH_BARS,
    qunsState: lazyQuns,
  }), true);
  assert.equal(calls, 0);

  // Ambiguous fallback (workRect === monRect + WS_CAPTION + WS_THICKFRAME + IsZoomed) -> calls QUNS once
  assert.equal(evaluateFullscreenState({
    hwnd: 4003,
    cls: 'Chrome_WidgetWin_1',
    exeName: 'chrome.exe',
    style: WS_CAPTION | WS_THICKFRAME,
    exStyle: 0,
    isZoomed: true,
    rect: MON_1080P,
    rawRect: { left: -8, top: -8, right: 1928, bottom: 1088 },
    monRect: MON_1080P,
    workRect: WORK_FULL,
    qunsState: lazyQuns,
  }), true);
  assert.equal(calls, 1);
});

test('Douyin/Electron/CEF fullscreen stays locked across workArea shifts via prevFullscreenHwnd, baselineWorkRect, ABN_FULLSCREENAPP, and QUNS_BUSY(2)', () => {
  const douyinBase = {
    hwnd: 5001,
    cls: 'Chrome_WidgetWin_1',
    exeName: 'douyin.exe',
    style: WS_CAPTION | WS_THICKFRAME,
    exStyle: 0,
    isZoomed: true,
    rect: MON_1080P,
    rawRect: { left: -8, top: -8, right: 1928, bottom: 1088 },
    monRect: MON_1080P,
    onPrimaryMonitor: true,
    qunsState: 5,
  };

  // Initial detection with reserved bars active
  assert.equal(evaluateFullscreenState({ ...douyinBase, workRect: WORK_WITH_BARS }), true);

  // Even if Explorer transiently expands workRect to WORK_FULL while fullscreen, same-HWND hysteresis holds
  assert.equal(evaluateFullscreenState({
    ...douyinBase,
    workRect: WORK_FULL,
    prevFullscreenHwnd: 5001,
  }), true);

  // Frozen pre-fullscreen baselineWorkRect also holds even if workRect becomes WORK_FULL
  assert.equal(evaluateFullscreenState({
    ...douyinBase,
    workRect: WORK_FULL,
    baselineWorkRect: WORK_WITH_BARS,
  }), true);

  // When NOT fullscreen and user disables reserve (baselineWorkRect === WORK_FULL), normal maximized stays false
  assert.equal(evaluateFullscreenState({
    ...douyinBase,
    workRect: WORK_FULL,
    baselineWorkRect: WORK_FULL,
  }), false);

  // Official Explorer ABN_FULLSCREENAPP hint + primary-monitor coverage -> true even with 8px overhang
  assert.equal(evaluateFullscreenState({
    ...douyinBase,
    workRect: WORK_FULL,
    appBarFullscreenHint: true,
  }), true);

  // QUNS_BUSY (2), QUNS_RUNNING_D3D_FULL_SCREEN (3), QUNS_PRESENTATION_MODE (4) all match primary coverage
  for (const q of [2, 3, 4]) {
    assert.equal(evaluateFullscreenState({
      ...douyinBase,
      workRect: WORK_FULL,
      qunsState: q,
    }), true, `QUNS=${q} should recognize fullscreen`);
  }

  // Once Douyin leaves fullscreen (restores to workArea or normal window), prevFullscreenHwnd & hint release immediately
  assert.equal(evaluateFullscreenState({
    ...douyinBase,
    rect: WORK_WITH_BARS,
    workRect: WORK_WITH_BARS,
    prevFullscreenHwnd: 5001,
    appBarFullscreenHint: true,
    qunsState: 2,
  }), false);
});

test('ABN_FULLSCREENAPP hint and QUNS_BUSY still reject secondary monitors, non-covering windows, and recorder overlays', () => {
  // Secondary monitor flag explicitly false -> NEVER hide primary monitor Dock
  assert.equal(evaluateFullscreenState({
    hwnd: 6001,
    cls: 'Chrome_WidgetWin_1',
    exeName: 'douyin.exe',
    style: WS_POPUP,
    exStyle: 0,
    isZoomed: false,
    rect: MON_1080P,
    monRect: MON_1080P,
    workRect: WORK_WITH_BARS,
    onPrimaryMonitor: false,
    appBarFullscreenHint: true,
    prevFullscreenHwnd: 6001,
    qunsState: 2,
  }), false);

  // Screen-recorder overlay with ABN_FULLSCREENAPP still rejected
  assert.equal(evaluateFullscreenState({
    hwnd: 6002,
    cls: 'OverlayWnd',
    exeName: 'obs64.exe',
    style: WS_POPUP,
    exStyle: WS_EX_LAYERED | WS_EX_TOOLWINDOW,
    isZoomed: false,
    rect: MON_1080P,
    monRect: MON_1080P,
    workRect: WORK_WITH_BARS,
    onPrimaryMonitor: true,
    appBarFullscreenHint: true,
    qunsState: 2,
  }), false);

  assert.equal(isRectSmallerThanMonitor(WORK_WITH_BARS, MON_1080P), true);
  assert.equal(isRectSmallerThanMonitor(WORK_FULL, MON_1080P), false);
  assert.equal(APPBAR_CALLBACK_MSG, 0x0400 + 0x4d44);
  assert.equal(ABN_POSCHANGED, 1);
  assert.equal(ABN_FULLSCREENAPP, 2);
});

test('static regression guard: keepOnTop never resurrects hidden windows and main.js preserves AppBar during fullscreen', () => {
  const nativeSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'native.js'), 'utf8');
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');

  const keepIdx = nativeSrc.indexOf('function keepOnTop(');
  assert.ok(keepIdx >= 0, 'keepOnTop must exist in src/native.js');
  const keepBody = nativeSrc.slice(keepIdx, nativeSrc.indexOf('\nfunction isIconic(', keepIdx));
  assert.ok(keepBody.includes('IsWindowVisible(hwnd)'), 'keepOnTop must guard on IsWindowVisible(hwnd)');
  assert.equal(keepBody.includes('SWP_SHOWWINDOW'), false, 'keepOnTop must NEVER pass SWP_SHOWWINDOW');
  assert.equal(keepBody.includes('ShowWindowAsync'), false, 'keepOnTop must NEVER call ShowWindowAsync');

  assert.ok(mainSrc.includes('win.hookWindowMessage(native.APPBAR_CALLBACK_MSG'), 'main.js must hook APPBAR_CALLBACK_MSG');
  assert.ok(mainSrc.includes('attachAppBarCallbackHook(menubarWin)'), 'menubarWin must attach AppBar callback hook');
  assert.ok(mainSrc.includes('attachAppBarCallbackHook(dockWin)'), 'dockWin must attach AppBar callback hook');
  assert.ok(mainSrc.includes('if (!fullscreenActive && lastTopBarKey)'), 'MenuBar AppBar must remain registered during fullscreen');
  assert.ok(mainSrc.includes('if (!fullscreenActive && lastBottomBarKey)'), 'Dock AppBar must remain registered during fullscreen');
  assert.ok(mainSrc.includes('if (fullscreenActive && (win === dockWin || win === menubarWin || win === islandWin)) return false;'),
    'showLayeredWindowCleanly must hard-refuse showing shell bars during fullscreen');
});

test('Smart Dock dodge & adaptive Split-Wing backdrop evaluate maximized and overlapping windows accurately', () => {
  // 1) effectiveDockHideMode & shouldReserveDockWorkArea
  assert.equal(effectiveDockHideMode({ hideMode: 'dodge', autoHide: false }), 'dodge');
  assert.equal(effectiveDockHideMode({ hideMode: 'never', autoHide: false }), 'never');
  assert.equal(effectiveDockHideMode({ hideMode: 'always', autoHide: true }), 'always');
  assert.equal(effectiveDockHideMode({ autoHide: true }), 'always');
  assert.equal(effectiveDockHideMode({ autoHide: false }), 'never');

  assert.equal(shouldReserveDockWorkArea({
    dockCfg: { enabled: true, hideMode: 'dodge', reserve: true },
    taskbarVisible: false,
    taskbarMode: 'hidden',
  }), false, 'Smart dodge mode must NOT reserve bottom AppBar so maximized browsers fill to 1080px');
  assert.equal(shouldReserveDockWorkArea({
    dockCfg: { enabled: true, hideMode: 'always', reserve: true },
    taskbarVisible: false,
    taskbarMode: 'hidden',
  }), false);
  assert.equal(shouldReserveDockWorkArea({
    dockCfg: { enabled: true, hideMode: 'never', reserve: true },
    taskbarVisible: false,
    taskbarMode: 'hidden',
  }), true);

  // 2) Maximized browser (Edge/Chrome) triggers BOTH adaptive top backdrop & Smart Dock dodge
  assert.deepEqual(evaluateWindowCoverage({
    rect: { left: -8, top: 28, right: 1928, bottom: 1088 },
    isZoomed: true,
    monRect: MON_1080P,
    topBarH: 36,
    dockShelfZoneH: 80,
  }), { touchesTopMaximized: true, overlapsDock: true });

  // 3) Borderless pseudo-maximized window flush below 36px MenuBar triggers BOTH
  assert.deepEqual(evaluateWindowCoverage({
    rect: { left: 0, top: 36, right: 1920, bottom: 1080 },
    isZoomed: false,
    monRect: MON_1080P,
    topBarH: 36,
    dockShelfZoneH: 80,
  }), { touchesTopMaximized: true, overlapsDock: true });

  // 4) Normal floating window above Dock -> neither maximized backdrop nor Dock dodge
  assert.deepEqual(evaluateWindowCoverage({
    rect: { left: 260, top: 120, right: 1460, bottom: 880 },
    isZoomed: false,
    monRect: MON_1080P,
    topBarH: 36,
    dockShelfZoneH: 80,
    dockSpan: { left: 480, right: 1440 },
  }), { touchesTopMaximized: false, overlapsDock: false });

  // 5) Floating window dragged down into bottom Dock shelf -> Dock dodges, Split-Wing stays floating
  assert.deepEqual(evaluateWindowCoverage({
    rect: { left: 520, top: 240, right: 1320, bottom: 1055 },
    isZoomed: false,
    monRect: MON_1080P,
    topBarH: 36,
    dockShelfZoneH: 80,
    dockSpan: { left: 480, right: 1440 },
  }), { touchesTopMaximized: false, overlapsDock: true });

  // 6) Floating window at far-left edge outside Dock horizontal span -> Dock stays visible
  assert.deepEqual(evaluateWindowCoverage({
    rect: { left: 20, top: 240, right: 440, bottom: 1055 },
    isZoomed: false,
    monRect: MON_1080P,
    topBarH: 36,
    dockShelfZoneH: 80,
    dockSpan: { left: 480, right: 1440 },
  }), { touchesTopMaximized: false, overlapsDock: false });

  // 7) Tiny toast / helper window -> ignored
  assert.deepEqual(evaluateWindowCoverage({
    rect: { left: 860, top: 960, right: 980, bottom: 1040 },
    isZoomed: false,
    monRect: MON_1080P,
    topBarH: 36,
    dockShelfZoneH: 80,
  }), { touchesTopMaximized: false, overlapsDock: false });
});

test('config migration preserves always-visible Dock with adaptive full-width backdrop while supporting dodge/always modes', () => {
  assert.equal(configMod.DEFAULTS.dock.hideMode, 'never');
  assert.equal(configMod.DEFAULTS.dock.reserve, true);
  assert.equal(configMod.DEFAULTS.dock.adaptiveBackdrop, true);
  assert.equal(configMod.DEFAULTS.menubar.adaptiveBackdrop, true);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'macdesk-smartdock-'));
  try {
    // Legacy v1.2.0 config with autoHide: false, reserve: true -> keeps Dock visible ('never') + adaptive full-width backdrop ON
    fs.writeFileSync(path.join(tmpDir, 'config.json'), JSON.stringify({
      version: 2,
      dock: { enabled: true, autoHide: false, reserve: true },
    }), 'utf8');
    const c1 = configMod.load(tmpDir);
    assert.equal(c1.dock.hideMode, 'never');
    assert.equal(c1.dock.autoHide, false);
    assert.equal(c1.dock.adaptiveBackdrop, true);
    assert.equal(c1.menubar.adaptiveBackdrop, true);

    // Legacy config with autoHide: true -> migrates cleanly to hideMode: 'always'
    fs.writeFileSync(path.join(tmpDir, 'config.json'), JSON.stringify({
      version: 2,
      dock: { enabled: true, autoHide: true, reserve: false },
    }), 'utf8');
    const c2 = configMod.load(tmpDir);
    assert.equal(c2.dock.hideMode, 'always');
    assert.equal(c2.dock.autoHide, true);

    // Explicit hideMode: 'dodge' -> preserved across reloads!
    fs.writeFileSync(path.join(tmpDir, 'config.json'), JSON.stringify({
      version: 2,
      dock: { enabled: true, hideMode: 'dodge', autoHide: false, reserve: true },
    }), 'utf8');
    const c3 = configMod.load(tmpDir);
    assert.equal(c3.dock.hideMode, 'dodge');
    assert.equal(c3.dock.autoHide, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // Static UI wiring guard
  const mbHtml = fs.readFileSync(path.join(__dirname, '..', 'ui', 'shell', 'menubar.html'), 'utf8');
  const mbJs = fs.readFileSync(path.join(__dirname, '..', 'ui', 'shell', 'menubar.js'), 'utf8');
  const dockHtml = fs.readFileSync(path.join(__dirname, '..', 'ui', 'shell', 'dock.html'), 'utf8');
  const dockJs = fs.readFileSync(path.join(__dirname, '..', 'ui', 'shell', 'dock.js'), 'utf8');
  const islHtml = fs.readFileSync(path.join(__dirname, '..', 'ui', 'shell', 'island.html'), 'utf8');
  const setHtml = fs.readFileSync(path.join(__dirname, '..', 'ui', 'settings', 'settings.html'), 'utf8');
  const setJs = fs.readFileSync(path.join(__dirname, '..', 'ui', 'settings', 'settings.js'), 'utf8');
  assert.ok(mbHtml.includes('html.split-bar.split-max #menubar'), 'menubar.html must define adaptive maximized backdrop CSS');
  assert.ok(mbJs.includes("classList.toggle('split-max'"), 'menubar.js must toggle split-max class');
  assert.ok(dockHtml.includes('id="dock-backdrop"'), 'dock.html must define full-width adaptive backdrop element');
  assert.ok(dockHtml.includes('html.dock-max #dock-backdrop'), 'dock.html must style adaptive full-width Dock backdrop');
  assert.ok(dockJs.includes("classList.toggle('dock-max'"), 'dock.js must toggle dock-max class');
  assert.ok(islHtml.includes('#island-shell.over-maximized'), 'island.html must soften compact shadow over maximized windows');
  assert.ok(setHtml.includes('id="seg-dock-hidemode"'), 'settings.html must expose 3-way Dock hide mode selector');
  assert.ok(setHtml.includes('id="chk-dock-adaptive"'), 'settings.html must expose adaptive full-width Dock backdrop toggle');
  assert.ok(setHtml.includes('id="chk-mb-adaptive"'), 'settings.html must expose adaptive Split-Wing backdrop toggle');
  assert.ok(setJs.includes("setConfig('dock.hideMode'"), 'settings.js must persist dock.hideMode');
});

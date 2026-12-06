'use strict';
const fs = require('node:fs');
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

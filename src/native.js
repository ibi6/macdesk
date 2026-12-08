'use strict';
// Win32 bindings via koffi. All Win32 BOOL types use int32 (exact 4-byte Win32 ABI).
const koffi = require('koffi');
const { evaluateWindowCoverage } = require('./dock-metrics');

const user32 = koffi.load('user32.dll');
const gdi32 = koffi.load('gdi32.dll');
const kernel32 = koffi.load('kernel32.dll');
const dwmapi = koffi.load('dwmapi.dll');
const shell32 = koffi.load('shell32.dll');
const powrprof = koffi.load('powrprof.dll');

const RECT = koffi.struct('MD_RECT', { left: 'int32', top: 'int32', right: 'int32', bottom: 'int32' });
const POINT = koffi.struct('MD_POINT', { x: 'int32', y: 'int32' });
const MONITORINFO = koffi.struct('MD_MONITORINFO', {
  cbSize: 'uint32', rcMonitor: RECT, rcWork: RECT, dwFlags: 'uint32',
});
const APPBARDATA = koffi.struct('MD_APPBARDATA', {
  cbSize: 'uint32', hWnd: 'intptr', uCallbackMessage: 'uint32', uEdge: 'uint32', rc: RECT, lParam: 'intptr',
});
const SHQUERYRBINFO = koffi.struct('MD_SHQUERYRBINFO', { cbSize: 'uint32', i64Size: 'int64', i64NumItems: 'int64' });
const ACCENT_POLICY = koffi.struct('MD_ACCENT_POLICY', {
  AccentState: 'int32', AccentFlags: 'int32', GradientColor: 'uint32', AnimationId: 'int32',
});
const WCADATA = koffi.struct('MD_WCADATA', { Attrib: 'int32', pvData: 'MD_ACCENT_POLICY *', cbData: 'uintptr' });
const SYSTEM_POWER_STATUS = koffi.struct('MD_SYSTEM_POWER_STATUS', {
  ACLineStatus: 'uint8', BatteryFlag: 'uint8', BatteryLifePercent: 'uint8', SystemStatusFlag: 'uint8',
  BatteryLifeTime: 'uint32', BatteryFullLifeTime: 'uint32',
});

const EnumWindowsProc = koffi.proto('int32 __stdcall MD_EnumWindowsProc(intptr hwnd, intptr lParam)');

const fn = {
  EnumWindows: user32.func('int32 __stdcall EnumWindows(MD_EnumWindowsProc *cb, intptr lParam)'),
  IsWindow: user32.func('int32 __stdcall IsWindow(intptr hwnd)'),
  IsWindowVisible: user32.func('int32 __stdcall IsWindowVisible(intptr hwnd)'),
  IsHungAppWindow: user32.func('int32 __stdcall IsHungAppWindow(intptr hwnd)'),
  IsIconic: user32.func('int32 __stdcall IsIconic(intptr hwnd)'),
  IsZoomed: user32.func('int32 __stdcall IsZoomed(intptr hwnd)'),
  GetWindowTextW: user32.func('int32 __stdcall GetWindowTextW(intptr hwnd, void *buf, int32 max)'),
  GetWindowTextLengthW: user32.func('int32 __stdcall GetWindowTextLengthW(intptr hwnd)'),
  GetClassNameW: user32.func('int32 __stdcall GetClassNameW(intptr hwnd, void *buf, int32 max)'),
  GetWindowThreadProcessId: user32.func('uint32 __stdcall GetWindowThreadProcessId(intptr hwnd, void *pid)'),
  GetWindowLongPtrW: user32.func('intptr __stdcall GetWindowLongPtrW(intptr hwnd, int32 idx)'),
  SetWindowLongPtrW: user32.func('intptr __stdcall SetWindowLongPtrW(intptr hwnd, int32 idx, intptr val)'),
  SetLayeredWindowAttributes: user32.func('int32 __stdcall SetLayeredWindowAttributes(intptr hwnd, uint32 crKey, uint8 bAlpha, uint32 dwFlags)'),
  GetDC: user32.func('intptr __stdcall GetDC(intptr hwnd)'),
  ReleaseDC: user32.func('int32 __stdcall ReleaseDC(intptr hwnd, intptr hdc)'),
  GetClipboardSequenceNumber: user32.func('uint32 __stdcall GetClipboardSequenceNumber()'),
  GetPixel: gdi32.func('uint32 __stdcall GetPixel(intptr hdc, int32 x, int32 y)'),
  GetDeviceGammaRamp: gdi32.func('int32 __stdcall GetDeviceGammaRamp(intptr hdc, void *ramp)'),
  SetDeviceGammaRamp: gdi32.func('int32 __stdcall SetDeviceGammaRamp(intptr hdc, void *ramp)'),
  GetWindow: user32.func('intptr __stdcall GetWindow(intptr hwnd, uint32 cmd)'),
  GetAncestor: user32.func('intptr __stdcall GetAncestor(intptr hwnd, uint32 flags)'),
  GetForegroundWindow: user32.func('intptr __stdcall GetForegroundWindow()'),
  SetForegroundWindow: user32.func('int32 __stdcall SetForegroundWindow(intptr hwnd)'),
  AllowSetForegroundWindow: user32.func('int32 __stdcall AllowSetForegroundWindow(uint32 pid)'),
  GetAsyncKeyState: user32.func('int16 __stdcall GetAsyncKeyState(int32 vKey)'),
  BringWindowToTop: user32.func('int32 __stdcall BringWindowToTop(intptr hwnd)'),
  SwitchToThisWindow: user32.func('void __stdcall SwitchToThisWindow(intptr hwnd, int32 altTab)'),
  ShowWindow: user32.func('int32 __stdcall ShowWindow(intptr hwnd, int32 cmd)'),
  ShowWindowAsync: user32.func('int32 __stdcall ShowWindowAsync(intptr hwnd, int32 cmd)'),
  SetWindowPos: user32.func('int32 __stdcall SetWindowPos(intptr hwnd, intptr after, int32 x, int32 y, int32 cx, int32 cy, uint32 flags)'),
  GetWindowRect: user32.func('int32 __stdcall GetWindowRect(intptr hwnd, _Out_ MD_RECT *rc)'),
  GetWindowPlacement: user32.func('int32 __stdcall GetWindowPlacement(intptr hwnd, void *lpwndpl)'),
  GetCursorPos: user32.func('int32 __stdcall GetCursorPos(void *pt)'),
  MonitorFromPoint: user32.func('intptr __stdcall MonitorFromPoint(MD_POINT pt, uint32 flags)'),
  MonitorFromWindow: user32.func('intptr __stdcall MonitorFromWindow(intptr hwnd, uint32 flags)'),
  GetMonitorInfoW: user32.func('int32 __stdcall GetMonitorInfoW(intptr hMon, _Inout_ MD_MONITORINFO *lpmi)'),
  PostMessageW: user32.func('int32 __stdcall PostMessageW(intptr hwnd, uint32 msg, uintptr w, intptr l)'),
  SendMessageW: user32.func('intptr __stdcall SendMessageW(intptr hwnd, uint32 msg, uintptr w, intptr l)'),
  SendMessageTimeoutW: user32.func('intptr __stdcall SendMessageTimeoutW(intptr hwnd, uint32 msg, uintptr w, str16 l, uint32 flags, uint32 timeout, void *result)'),
  SendMessageTimeoutW_int: user32.func('__stdcall', 'SendMessageTimeoutW', 'intptr', ['intptr', 'uint32', 'uintptr', 'intptr', 'uint32', 'uint32', 'void *']),
  FindWindowW: user32.func('intptr __stdcall FindWindowW(str16 cls, str16 title)'),
  FindWindowExW: user32.func('intptr __stdcall FindWindowExW(intptr parent, intptr after, str16 cls, str16 title)'),
  keybd_event: user32.func('void __stdcall keybd_event(uint8 vk, uint8 scan, uint32 flags, uintptr extra)'),
  AttachThreadInput: user32.func('int32 __stdcall AttachThreadInput(uint32 a, uint32 b, int32 attach)'),
  LockWorkStation: user32.func('int32 __stdcall LockWorkStation()'),
  SystemParametersInfoW_str: user32.func('__stdcall', 'SystemParametersInfoW', 'int32', ['uint32', 'uint32', 'str16', 'uint32']),
  SystemParametersInfoW_buf: user32.func('__stdcall', 'SystemParametersInfoW', 'int32', ['uint32', 'uint32', 'void *', 'uint32']),
  SetWindowCompositionAttribute: user32.func('int32 __stdcall SetWindowCompositionAttribute(intptr hwnd, MD_WCADATA *data)'),
  GetCurrentThreadId: kernel32.func('uint32 __stdcall GetCurrentThreadId()'),
  GetCurrentProcess: kernel32.func('intptr __stdcall GetCurrentProcess()'),
  K32EmptyWorkingSet: kernel32.func('int32 __stdcall K32EmptyWorkingSet(intptr hProc)'),
  OpenProcess: kernel32.func('intptr __stdcall OpenProcess(uint32 access, int32 inherit, uint32 pid)'),
  CloseHandle: kernel32.func('int32 __stdcall CloseHandle(intptr h)'),
  QueryFullProcessImageNameW: kernel32.func('int32 __stdcall QueryFullProcessImageNameW(intptr h, uint32 flags, void *buf, void *size)'),
  GetSystemPowerStatus: kernel32.func('int32 __stdcall GetSystemPowerStatus(_Out_ MD_SYSTEM_POWER_STATUS *sps)'),
  GetSystemPowerStatus_buf: kernel32.func('__stdcall', 'GetSystemPowerStatus', 'int32', ['void *']),
  DwmGetWindowAttribute: dwmapi.func('int32 __stdcall DwmGetWindowAttribute(intptr hwnd, uint32 attr, void *buf, uint32 size)'),
  DwmSetWindowAttribute: dwmapi.func('int32 __stdcall DwmSetWindowAttribute(intptr hwnd, uint32 attr, void *buf, uint32 size)'),
  DwmRegisterThumbnail: dwmapi.func('int32 __stdcall DwmRegisterThumbnail(intptr hwndDest, intptr hwndSrc, _Out_ intptr *phThumbnailId)'),
  DwmUnregisterThumbnail: dwmapi.func('int32 __stdcall DwmUnregisterThumbnail(intptr hThumbnailId)'),
  DwmQueryThumbnailSourceSize: dwmapi.func('int32 __stdcall DwmQueryThumbnailSourceSize(intptr hThumbnail, void *pSize)'),
  DwmUpdateThumbnailProperties: dwmapi.func('int32 __stdcall DwmUpdateThumbnailProperties(intptr hThumbnailId, void *pProperties)'),
  SHAppBarMessage: shell32.func('uintptr __stdcall SHAppBarMessage(uint32 msg, _Inout_ MD_APPBARDATA *data)'),
  SHQueryRecycleBinW: shell32.func('int32 __stdcall SHQueryRecycleBinW(str16 root, _Inout_ MD_SHQUERYRBINFO *info)'),
  SHEmptyRecycleBinW: shell32.func('int32 __stdcall SHEmptyRecycleBinW(intptr hwnd, str16 root, uint32 flags)'),
  SHQueryUserNotificationState: shell32.func('int32 __stdcall SHQueryUserNotificationState(void *state)'),
  SetSuspendState: powrprof.func('bool __stdcall SetSuspendState(bool hibernate, bool force, bool disableWake)'),
};

const GW_OWNER = 4;
const GA_ROOT = 2;
const GA_ROOTOWNER = 3;
const GWL_STYLE = -16;
const GWL_EXSTYLE = -20;
const WS_CAPTION = 0x00c00000;
const WS_THICKFRAME = 0x00040000;
const WS_EX_TOPMOST = 0x00000008;
const WS_EX_TRANSPARENT = 0x00000020;
const WS_EX_TOOLWINDOW = 0x80;
const WS_EX_APPWINDOW = 0x40000;
const WS_EX_LAYERED = 0x00080000;
const WS_EX_NOACTIVATE = 0x08000000;
const MONITOR_DEFAULTTOPRIMARY = 1;
const MONITOR_DEFAULTTONEAREST = 2;
const DWMWA_EXTENDED_FRAME_BOUNDS = 9;
const DWMWA_CLOAKED = 14;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const WM_NULL = 0x00;
const WM_ACTIVATE = 0x06;
const WM_KILLFOCUS = 0x08;
const WM_CLOSE = 0x10;
const WM_CANCELMODE = 0x1f;
const WM_KEYDOWN = 0x100;
const WM_KEYUP = 0x101;
const WM_COMMAND = 0x111;
const WM_SYSCOMMAND = 0x112;
const MN_CANCELMENUS = 0x01e6;
const SC_MINIMIZE = 0xf020;
const SC_MAXIMIZE = 0xf030;
const SC_RESTORE = 0xf120;
const SW_HIDE = 0;
const SW_SHOWNOACTIVATE = 4;
const SW_SHOW = 5;
const SW_RESTORE = 9;

const textBuf = Buffer.alloc(1024);
const u32Buf = Buffer.alloc(4);
const rectBuf = Buffer.alloc(16);
const pathBuf = Buffer.alloc(2048);
const pathSzBuf = Buffer.alloc(4);
const qunsAsyncBuf = Buffer.alloc(4);
const batteryAsyncBuf = Buffer.alloc(12);
const cursorPtBuf = Buffer.alloc(8);

function getCursorPos() {
  try {
    if (!fn.GetCursorPos(cursorPtBuf)) return null;
    return { x: cursorPtBuf.readInt32LE(0), y: cursorPtBuf.readInt32LE(4) };
  } catch (e) {
    return null;
  }
}

// Persistent single EnumWindows trampoline (eliminates per-call native callback alloc/free churn!)
let activeEnumSink = null;
const enumCbPtr = koffi.register((hwnd) => {
  if (activeEnumSink) activeEnumSink.push(hwnd);
  return 1;
}, koffi.pointer(EnumWindowsProc));

function collectTopLevelHwnds() {
  const hwnds = [];
  const prev = activeEnumSink;
  activeEnumSink = hwnds;
  try {
    fn.EnumWindows(enumCbPtr, 0);
  } catch (e) {
  } finally {
    activeEnumSink = prev;
  }
  return hwnds;
}

// Off-thread Koffi async helpers with strict timeout guard:
// On Windows x64, synchronous Koffi calls switch RSP onto Koffi's heap-allocated sync_stack
// (outside the OS thread stack). Any Win32 call that can trigger KiUserCallbackDispatcher ->
// Electron's WndProc -> V8/JS on the main UI thread (SetWindowPos, ShowWindow, SHAppBarMessage,
// SetWindowCompositionAttribute, DwmSetWindowAttribute, SendMessageTimeout, SystemParametersInfo,
// SetForegroundWindow, GetWindowText on own HWNDs) MUST run off-thread via Koffi .async() so
// Electron's WndProc ALWAYS executes on the real OS thread stack (zero 0xc000041d / 0xc0000005 crashes!).
// Timeout protection guarantees a hung Explorer or third-party app can NEVER deadlock uiQueue/shellQueue!
function callAsync(koffiFn, ...args) {
  return callAsyncTimeout(koffiFn, 1600, ...args);
}
function callAsyncTimeout(koffiFn, timeoutMs, ...args) {
  return new Promise((resolve) => {
    let settled = false;
    const t = setTimeout(() => {
      if (!settled) { settled = true; resolve(0); }
    }, timeoutMs);
    if (t.unref) t.unref();
    try {
      koffiFn.async(...args, (err, res) => {
        if (!settled) {
          settled = true;
          clearTimeout(t);
          resolve(err ? 0 : res);
        }
      });
    } catch (e) {
      if (!settled) {
        settled = true;
        clearTimeout(t);
        resolve(0);
      }
    }
  });
}

let stuckShellCalls = 0;
let diagnosticHandler = null;
function setDiagnosticHandler(fnHandler) {
  diagnosticHandler = typeof fnHandler === 'function' ? fnHandler : null;
}
function getStuckShellCount() {
  return stuckShellCalls;
}
function callShellAsync(koffiFn, timeoutMs, ...args) {
  // Protect Node/Electron's 4-thread libuv pool: never stack more than 2 hung Shell calls!
  if (stuckShellCalls >= 2) {
    if (diagnosticHandler) try { diagnosticHandler('shell-circuit-open', { stuckShellCalls }); } catch (e) {}
    return Promise.resolve(0);
  }
  return new Promise((resolve) => {
    let settled = false;
    let countedStuck = false;
    const t = setTimeout(() => {
      if (!settled) {
        settled = true;
        countedStuck = true;
        stuckShellCalls++;
        if (diagnosticHandler) try { diagnosticHandler('shell-timeout', { timeoutMs, stuckShellCalls }); } catch (e) {}
        resolve(0);
      }
    }, timeoutMs);
    if (t.unref) t.unref();
    try {
      koffiFn.async(...args, (err, res) => {
        if (countedStuck) {
          countedStuck = false;
          stuckShellCalls = Math.max(0, stuckShellCalls - 1);
        }
        if (!settled) {
          settled = true;
          clearTimeout(t);
          resolve(err ? 0 : res);
        }
      });
    } catch (e) {
      if (countedStuck) {
        countedStuck = false;
        stuckShellCalls = Math.max(0, stuckShellCalls - 1);
      }
      if (!settled) {
        settled = true;
        clearTimeout(t);
        resolve(0);
      }
    }
  });
}

let uiQueue = Promise.resolve();
let uiQueueDepth = 0;
function enqueueUiOp(task) {
  // Backpressure cap: never allow an unbounded backlog under extreme event storms
  if (uiQueueDepth > 48) return uiQueue;
  uiQueueDepth++;
  uiQueue = uiQueue.then(task, task).catch(() => {}).finally(() => { uiQueueDepth = Math.max(0, uiQueueDepth - 1); });
  return uiQueue;
}

let shellQueue = Promise.resolve();
let shellQueueDepth = 0;
function enqueueShellOp(task) {
  if (shellQueueDepth > 32) return shellQueue;
  shellQueueDepth++;
  shellQueue = shellQueue.then(task, task).catch(() => {}).finally(() => { shellQueueDepth = Math.max(0, shellQueueDepth - 1); });
  return shellQueue;
}

function flushNativeOps(timeoutMs = 450) {
  try { flushPendingShellOps(); } catch (e) {}
  return Promise.race([
    Promise.all([uiQueue, shellQueue]),
    new Promise((r) => setTimeout(r, timeoutMs)),
  ]);
}

function getText(hwnd) {
  if (!hwnd || getPid(hwnd) === process.pid) return '';
  if (fn.IsHungAppWindow(hwnd)) return '';
  const n = fn.GetWindowTextW(hwnd, textBuf, 511);
  return n > 0 ? textBuf.toString('utf16le', 0, n * 2) : '';
}

function getClass(hwnd) {
  const n = fn.GetClassNameW(hwnd, textBuf, 255);
  return n > 0 ? textBuf.toString('utf16le', 0, n * 2) : '';
}

function getPid(hwnd) {
  fn.GetWindowThreadProcessId(hwnd, u32Buf);
  return u32Buf.readUInt32LE(0);
}

const hwndCloakCache = new Map();
let stuckDwmCalls = 0;
function getStuckDwmCount() {
  return stuckDwmCalls;
}

function isCloaked(hwnd) {
  if (fn.DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, u32Buf, 4) !== 0) return false;
  const cloaked = u32Buf.readUInt32LE(0) !== 0;
  if (hwndCloakCache.size > 500) hwndCloakCache.clear();
  hwndCloakCache.set(hwnd, cloaked);
  return cloaked;
}

// Non-blocking DWMWA_CLOAKED query via Koffi .async() with per-call buffer + circuit breaker:
// when dwm.exe stalls on GPU wake/mode switch/UAC, main event loop spends 0ms blocked and libuv keeps 3 free threads.
function isCloakedAsync(hwnd, timeoutMs = 350) {
  if (!hwnd) return Promise.resolve(false);
  if (stuckDwmCalls >= 1) {
    return Promise.resolve(Boolean(hwndCloakCache.get(hwnd)));
  }
  const buf = Buffer.allocUnsafe(4);
  return new Promise((resolve) => {
    let settled = false;
    let countedStuck = false;
    const t = setTimeout(() => {
      if (!settled) {
        settled = true;
        countedStuck = true;
        stuckDwmCalls++;
        if (diagnosticHandler) try { diagnosticHandler('dwm-timeout', { timeoutMs, stuckDwmCalls }); } catch (e) {}
        resolve(Boolean(hwndCloakCache.get(hwnd)));
      }
    }, timeoutMs);
    if (t.unref) t.unref();
    try {
      fn.DwmGetWindowAttribute.async(hwnd, DWMWA_CLOAKED, buf, 4, (err, hr) => {
        if (countedStuck) {
          countedStuck = false;
          stuckDwmCalls = Math.max(0, stuckDwmCalls - 1);
        }
        const cloaked = !err && hr === 0 ? (buf.readUInt32LE(0) !== 0) : false;
        if (!err && hr === 0) {
          if (hwndCloakCache.size > 500) hwndCloakCache.clear();
          hwndCloakCache.set(hwnd, cloaked);
        }
        if (!settled) {
          settled = true;
          clearTimeout(t);
          resolve(cloaked);
        }
      });
    } catch (e) {
      if (countedStuck) {
        countedStuck = false;
        stuckDwmCalls = Math.max(0, stuckDwmCalls - 1);
      }
      if (!settled) {
        settled = true;
        clearTimeout(t);
        resolve(Boolean(hwndCloakCache.get(hwnd)));
      }
    }
  });
}

function extendedBounds(hwnd) {
  if (fn.DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, rectBuf, 16) === 0) {
    return {
      left: rectBuf.readInt32LE(0),
      top: rectBuf.readInt32LE(4),
      right: rectBuf.readInt32LE(8),
      bottom: rectBuf.readInt32LE(12),
    };
  }
  return windowRect(hwnd);
}

// TTL-bounded PID -> exePath cache so Windows PID reuse never poisons Dock app identity
const pathCache = new Map();
function getProcessPath(pid) {
  if (!pid) return '';
  const now = Date.now();
  const hit = pathCache.get(pid);
  if (hit && (now - hit.t) < (hit.p ? 45000 : 4000)) return hit.p;
  let p = '';
  const h = fn.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (h) {
    pathSzBuf.writeUInt32LE(1000, 0);
    if (fn.QueryFullProcessImageNameW(h, 0, pathBuf, pathSzBuf)) {
      p = pathBuf.toString('utf16le', 0, pathSzBuf.readUInt32LE(0) * 2);
    }
    fn.CloseHandle(h);
  }
  if (pathCache.size > 1500) pathCache.clear();
  pathCache.set(pid, { p, t: now });
  return p;
}

// Remember resolved real exe path for UWP ApplicationFrameWindow hwnds so minimizing never drops identity
const uwpHwndPathCache = new Map();

function pruneNativeCaches(now = Date.now()) {
  let pathRemoved = 0;
  let uwpRemoved = 0;
  for (const [pid, entry] of pathCache.entries()) {
    const ttl = entry && entry.p ? 60000 : 8000;
    if (!entry || (now - entry.t) >= ttl) {
      pathCache.delete(pid);
      pathRemoved++;
    }
  }
  for (const hwnd of uwpHwndPathCache.keys()) {
    try {
      if (!fn.IsWindow(hwnd)) {
        uwpHwndPathCache.delete(hwnd);
        uwpRemoved++;
      }
    } catch (e) {
      uwpHwndPathCache.delete(hwnd);
      uwpRemoved++;
    }
  }
  for (const hwnd of lastBlurState.keys()) {
    try { if (!fn.IsWindow(hwnd)) lastBlurState.delete(hwnd); } catch (e) { lastBlurState.delete(hwnd); }
  }
  for (const hwnd of lastTopMostAt.keys()) {
    try { if (!fn.IsWindow(hwnd)) lastTopMostAt.delete(hwnd); } catch (e) { lastTopMostAt.delete(hwnd); }
  }
  for (const hwnd of hwndCloakCache.keys()) {
    try { if (!fn.IsWindow(hwnd)) hwndCloakCache.delete(hwnd); } catch (e) { hwndCloakCache.delete(hwnd); }
  }
  return { pathRemoved, uwpRemoved };
}

function resolveWindowPath(hwnd, cls, pid) {
  if (cls === 'ApplicationFrameWindow') {
    const core = fn.FindWindowExW(hwnd, 0, 'Windows.UI.Core.CoreWindow', null);
    if (core) {
      const realPid = getPid(core);
      const realPath = getProcessPath(realPid);
      if (realPath) {
        if (uwpHwndPathCache.size > 500) uwpHwndPathCache.clear();
        uwpHwndPathCache.set(hwnd, realPath);
        return { pid: realPid, path: realPath };
      }
    }
    if (uwpHwndPathCache.has(hwnd)) {
      return { pid, path: uwpHwndPathCache.get(hwnd) };
    }
  }
  return { pid, path: getProcessPath(pid) };
}

const IGNORED_CLASSES = new Set([
  'Progman', 'WorkerW', 'Shell_TrayWnd', 'Shell_SecondaryTrayWnd', 'Windows.UI.Core.CoreWindow',
  'NotifyIconOverflowWindow', 'TaskManagerWindow_', 'MultitaskingViewFrame', 'ForegroundStaging',
  'TaskListThumbnailWnd', 'Shell_InputSwitchTopLevelWindow', 'EdgeUiInputTopWndClass',
  'NativeHWNDHost', 'ImmersiveLauncher', 'Windows.UI.Composition.DesktopWindowContentBridge',
]);

const IGNORED_EXES = new Set([
  'textinputhost.exe', 'searchapp.exe', 'searchui.exe', 'searchhost.exe',
  'startmenuexperiencehost.exe', 'shellexperiencehost.exe', 'lockapp.exe',
  'screenclippinghost.exe', 'systemsettingsbroker.exe', 'pickerhost.exe',
  'widgets.exe', 'nvidia share.exe', 'nvidia overlay.exe', 'applicationframehost.exe',
]);

/** Pure in-kernel top-level candidate scan (zero cross-process DWM ALPC). */
function collectAppWindowCandidates(excludePids = new Set()) {
  const hwnds = collectTopLevelHwnds();
  const out = [];
  for (const hwnd of hwnds) {
    try {
      if (!fn.IsWindowVisible(hwnd)) continue;
      // Check PID BEFORE GetWindowTextLengthW so we NEVER send synchronous WM_GETTEXTLENGTH to our own Electron HWNDs!
      const rawPid = getPid(hwnd);
      if (!rawPid || rawPid === process.pid || excludePids.has(rawPid)) continue;
      if (fn.GetWindow(hwnd, GW_OWNER)) continue;
      const ex = Number(fn.GetWindowLongPtrW(hwnd, GWL_EXSTYLE));
      if ((ex & WS_EX_TOOLWINDOW) && !(ex & WS_EX_APPWINDOW)) continue;
      if ((ex & WS_EX_NOACTIVATE) && !(ex & WS_EX_APPWINDOW)) continue;
      const cls = getClass(hwnd);
      if (IGNORED_CLASSES.has(cls)) continue;
      const minimized = Boolean(fn.IsIconic(hwnd));
      if (!minimized) {
        // Fast in-kernel GetWindowRect size check (zero cross-process DWM ALPC!)
        const rc = windowRect(hwnd);
        if (!rc || (rc.right - rc.left) < 40 || (rc.bottom - rc.top) < 30) continue;
      }
      if (fn.GetWindowTextLengthW(hwnd) === 0) continue;
      const resolved = resolveWindowPath(hwnd, cls, rawPid);
      if (excludePids.has(resolved.pid)) continue;
      const base = resolved.path ? resolved.path.split('\\').pop().toLowerCase() : '';
      if (base && IGNORED_EXES.has(base)) continue;
      out.push({ hwnd, pid: resolved.pid, title: getText(hwnd), cls, path: resolved.path, minimized });
    } catch (e) { /* ignore single window errors */ }
  }
  return out;
}

/** Enumerate real user-facing top-level app windows in Z-order (topmost first). */
function listAppWindows(excludePids = new Set()) {
  const candidates = collectAppWindowCandidates(excludePids);
  const out = [];
  for (const w of candidates) {
    try {
      if (isCloaked(w.hwnd)) continue;
      out.push(w);
    } catch (e) { /* ignore single window errors */ }
  }
  return out;
}

/** Non-blocking app window enumeration: pure in-kernel candidate filter + off-thread DWMWA_CLOAKED checks. */
async function listAppWindowsAsync(excludePids = new Set(), dwmTimeoutMs = 350) {
  const candidates = collectAppWindowCandidates(excludePids);
  const out = [];
  for (const w of candidates) {
    try {
      if (await isCloakedAsync(w.hwnd, dwmTimeoutMs)) continue;
      out.push(w);
    } catch (e) { /* ignore single window errors */ }
  }
  return out;
}

function windowRect(hwnd) {
  const rc = {};
  if (!fn.GetWindowRect(hwnd, rc)) return null;
  return rc;
}

function foregroundHwnd() {
  return fn.GetForegroundWindow() || 0;
}

function foreground() {
  const hwnd = fn.GetForegroundWindow();
  if (!hwnd) return null;
  const rawPid = getPid(hwnd);
  const cls = getClass(hwnd);
  // Never call GetWindowTextW on our own process HWNDs via sync Koffi (triggers synchronous WM_GETTEXT WndProc!)
  if (rawPid === process.pid) {
    return {
      hwnd, pid: rawPid, realPid: rawPid, cls, path: '', title: '',
      rect: null, visible: Boolean(fn.IsWindowVisible(hwnd)),
    };
  }
  const resolved = resolveWindowPath(hwnd, cls, rawPid);
  // Pure in-kernel windowRect avoids synchronous DWM ALPC stalls on every foreground switch!
  return {
    hwnd, pid: rawPid, realPid: resolved.pid, cls, path: resolved.path, title: getText(hwnd),
    rect: windowRect(hwnd), visible: Boolean(fn.IsWindowVisible(hwnd)),
  };
}

function forceForeground(hwnd) {
  if (!hwnd || !fn.IsWindow(hwnd)) return false;
  if (fn.IsIconic(hwnd)) fn.ShowWindowAsync(hwnd, SW_RESTORE);
  // Shield against frozen/hung third-party apps so clicking them never stalls MacDesk's UI queue
  if (fn.IsHungAppWindow(hwnd)) {
    fn.ShowWindowAsync(hwnd, SW_SHOW);
    return true;
  }
  enqueueUiOp(async () => {
    if (!fn.IsWindow(hwnd) || fn.IsHungAppWindow(hwnd)) return;
    await callAsyncTimeout(fn.AllowSetForegroundWindow, 600, 0xffffffff);
    await callAsyncTimeout(fn.SetForegroundWindow, 800, hwnd);
    if (fn.GetForegroundWindow() === hwnd) return;
    await callAsyncTimeout(fn.BringWindowToTop, 600, hwnd);
    await callAsyncTimeout(fn.SetForegroundWindow, 800, hwnd);
    if (fn.GetForegroundWindow() !== hwnd && !fn.IsHungAppWindow(hwnd)) {
      // Release Windows foreground lock via harmless Alt keyup pulse + SwitchToThisWindow
      fn.keybd_event(0x12, 0, 2, 0);
      await callAsyncTimeout(fn.SwitchToThisWindow, 800, hwnd, 1);
    }
  });
  return true;
}

const minimize = (h) => fn.PostMessageW(h, WM_SYSCOMMAND, SC_MINIMIZE, 0);
const closeWindow = (h) => fn.PostMessageW(h, WM_CLOSE, 0, 0);
function toggleMaximize(h) {
  fn.PostMessageW(h, WM_SYSCOMMAND, fn.IsZoomed(h) ? SC_RESTORE : SC_MAXIMIZE, 0);
}

// ---------- keyboard helpers ----------
const VK = {
  LWIN: 0x5b, SHIFT: 0x10, CONTROL: 0x11, MENU: 0x12, TAB: 0x09, LEFT: 0x25, RIGHT: 0x27, UP: 0x26, DOWN: 0x28,
  VOLUME_MUTE: 0xad, VOLUME_DOWN: 0xae, VOLUME_UP: 0xaf, MEDIA_PLAY_PAUSE: 0xb3, MEDIA_NEXT: 0xb0, MEDIA_PREV: 0xb1,
};
function sendKeys(...vks) {
  for (const k of vks) fn.keybd_event(k, 0, 0, 0);
  for (const k of [...vks].reverse()) fn.keybd_event(k, 0, 2, 0);
}
const winKey = (ch) => sendKeys(VK.LWIN, typeof ch === 'string' ? ch.toUpperCase().charCodeAt(0) : ch);

// ---------- AppBar (reserve screen space, debounced & serialized off-thread -> zero AppHangXProcB1 deadlock!) ----------
const ABM_NEW = 0, ABM_REMOVE = 1, ABM_QUERYPOS = 2, ABM_SETPOS = 3, ABM_GETSTATE = 4, ABM_SETSTATE = 10;
const APPBAR_CALLBACK_MSG = 0x0400 + 0x4d44;
const ABN_POSCHANGED = 1;
const ABN_FULLSCREENAPP = 2;
const appBars = new Set();
const registeredAppBars = new Set();
const inFlightAppBars = new Set();
const pendingAppBarOps = new Map(); // hwnd -> { kind: 'set'|'remove', edge, rect, onDone, timer }

function abd(hwnd) {
  return {
    cbSize: koffi.sizeof(APPBARDATA), hWnd: hwnd, uCallbackMessage: APPBAR_CALLBACK_MSG, uEdge: 0,
    rc: { left: 0, top: 0, right: 0, bottom: 0 }, lParam: 0,
  };
}

function dispatchAppBarOp(hwnd, op) {
  if (!op) return;
  if (op.kind === 'set') {
    inFlightAppBars.add(hwnd);
    enqueueShellOp(async () => {
      try {
        if (!appBars.has(hwnd) || !fn.IsWindow(hwnd)) return;
        const d = abd(hwnd);
        if (!registeredAppBars.has(hwnd)) {
          await callShellAsync(fn.SHAppBarMessage, 1600, ABM_NEW, d);
          registeredAppBars.add(hwnd);
        }
        const h = op.rect.bottom - op.rect.top;
        d.uEdge = op.edge;
        d.rc = { ...op.rect };
        await callShellAsync(fn.SHAppBarMessage, 1600, ABM_QUERYPOS, d);
        if (op.edge === 1) d.rc.bottom = d.rc.top + h; else d.rc.top = d.rc.bottom - h;
        await callShellAsync(fn.SHAppBarMessage, 1600, ABM_SETPOS, d);
        if (typeof op.onDone === 'function') {
          // Run onDone asynchronously after yielding so follow-up Shell ops never collide with Main UI Thread Win32 calls!
          const cb = op.onDone;
          setTimeout(() => { try { cb(); } catch (e) {} }, 32);
        }
      } finally {
        inFlightAppBars.delete(hwnd);
      }
    });
  } else if (op.kind === 'remove') {
    enqueueShellOp(async () => {
      if (!registeredAppBars.has(hwnd) && !inFlightAppBars.has(hwnd)) return;
      registeredAppBars.delete(hwnd);
      await callShellAsync(fn.SHAppBarMessage, 1600, ABM_REMOVE, abd(hwnd));
    });
  }
}

function appBarSet(hwnd, edge, rect, onDone) {
  if (!hwnd) return rect;
  const targetRect = { ...rect };
  appBars.add(hwnd);
  const prev = pendingAppBarOps.get(hwnd);
  if (prev && prev.timer) clearTimeout(prev.timer);
  // Debounce by 220ms so layoutShellWindows / BrowserWindow creation / Tray creation ALWAYS finish
  // before SHAppBarMessage touches explorer.exe (prevents AppHangXProcB1 ImmersiveShellBroker deadlock!).
  const entry = { kind: 'set', edge, rect: targetRect, onDone, timer: null };
  entry.timer = setTimeout(() => {
    if (pendingAppBarOps.get(hwnd) !== entry) return;
    pendingAppBarOps.delete(hwnd);
    dispatchAppBarOp(hwnd, entry);
  }, 220);
  pendingAppBarOps.set(hwnd, entry);
  return targetRect;
}

function appBarRemove(hwnd, immediate = false) {
  const prev = pendingAppBarOps.get(hwnd);
  if (prev && prev.timer) clearTimeout(prev.timer);
  pendingAppBarOps.delete(hwnd);
  const hadLogical = appBars.delete(hwnd);
  if (!hadLogical && !registeredAppBars.has(hwnd) && !inFlightAppBars.has(hwnd)) return;
  if (!registeredAppBars.has(hwnd) && !inFlightAppBars.has(hwnd)) return;
  const entry = { kind: 'remove', timer: null };
  if (immediate) {
    dispatchAppBarOp(hwnd, entry);
    return;
  }
  entry.timer = setTimeout(() => {
    if (pendingAppBarOps.get(hwnd) !== entry) return;
    pendingAppBarOps.delete(hwnd);
    dispatchAppBarOp(hwnd, entry);
  }, 140);
  pendingAppBarOps.set(hwnd, entry);
}

function appBarRemoveAll(immediate = false) {
  const all = new Set([...appBars, ...registeredAppBars, ...pendingAppBarOps.keys()]);
  for (const h of all) appBarRemove(h, immediate);
}

// Explorer restarted: its AppBar registry is gone, so force ABM_NEW again on next appBarSet
function resetAppBars() {
  for (const op of pendingAppBarOps.values()) {
    if (op && op.timer) clearTimeout(op.timer);
  }
  pendingAppBarOps.clear();
  appBars.clear();
  enqueueShellOp(async () => { registeredAppBars.clear(); });
}
function appBarList() { return [...new Set([...appBars, ...registeredAppBars])].map((h) => Number(h)).filter((h) => h > 0); }

// ---------- Taskbar ----------
let cachedTaskbarAutoHide = null;
let pendingTaskbarAutoHide = null; // { want: boolean, timer }

function flushPendingShellOps() {
  for (const [hwnd, op] of [...pendingAppBarOps.entries()]) {
    if (op && op.timer) clearTimeout(op.timer);
    pendingAppBarOps.delete(hwnd);
    if (op && op.kind === 'remove') dispatchAppBarOp(hwnd, op);
  }
  if (pendingTaskbarAutoHide) {
    const p = pendingTaskbarAutoHide;
    pendingTaskbarAutoHide = null;
    if (p.timer) clearTimeout(p.timer);
    dispatchTaskbarAutoHide(p.want);
  }
}

function dispatchTaskbarAutoHide(want) {
  enqueueShellOp(async () => {
    const t = fn.FindWindowW('Shell_TrayWnd', null);
    if (!t) return;
    // Skip Explorer ABM_SETSTATE broadcast if Windows taskbar is already in the desired state!
    const curState = Number(await callShellAsync(fn.SHAppBarMessage, 1600, ABM_GETSTATE, abd(t)));
    cachedTaskbarAutoHide = (curState & 1) === 1;
    if (cachedTaskbarAutoHide === want) return;
    const d = abd(t);
    d.lParam = want ? 1 : 2; // ABS_AUTOHIDE : ABS_ALWAYSONTOP
    await callShellAsync(fn.SHAppBarMessage, 1600, ABM_SETSTATE, d);
    cachedTaskbarAutoHide = want;
  });
}

function trayWindows() {
  const list = [];
  const main = fn.FindWindowW('Shell_TrayWnd', null);
  if (main) list.push(main);
  let w = 0;
  while ((w = fn.FindWindowExW(0, w, 'Shell_SecondaryTrayWnd', null))) list.push(w);
  return list;
}
function getTaskbarAutoHide() {
  if (typeof cachedTaskbarAutoHide === 'boolean') return cachedTaskbarAutoHide;
  const t = fn.FindWindowW('Shell_TrayWnd', null);
  if (!t) return false;
  const d = abd(t);
  cachedTaskbarAutoHide = (Number(fn.SHAppBarMessage(ABM_GETSTATE, d)) & 1) === 1;
  return cachedTaskbarAutoHide;
}
async function getTaskbarAutoHideAsync() {
  const t = fn.FindWindowW('Shell_TrayWnd', null);
  if (!t) return false;
  const d = abd(t);
  const res = await callShellAsync(fn.SHAppBarMessage, 1200, ABM_GETSTATE, d);
  cachedTaskbarAutoHide = (Number(res) & 1) === 1;
  return cachedTaskbarAutoHide;
}
function setTaskbarAutoHide(on, immediate = false) {
  const want = Boolean(on);
  cachedTaskbarAutoHide = want;
  if (pendingTaskbarAutoHide && pendingTaskbarAutoHide.timer) {
    clearTimeout(pendingTaskbarAutoHide.timer);
  }
  pendingTaskbarAutoHide = null;
  if (immediate) {
    dispatchTaskbarAutoHide(want);
    return;
  }
  const entry = { want, timer: null };
  entry.timer = setTimeout(() => {
    if (pendingTaskbarAutoHide !== entry) return;
    pendingTaskbarAutoHide = null;
    dispatchTaskbarAutoHide(want);
  }, 160);
  pendingTaskbarAutoHide = entry;
}
function setTaskbarVisible(v) {
  const want = Boolean(v);
  for (const t of trayWindows()) {
    if (Boolean(fn.IsWindowVisible(t)) !== want) {
      fn.ShowWindowAsync(t, want ? SW_SHOWNOACTIVATE : SW_HIDE);
    }
  }
  const start = fn.FindWindowW('Button', 'Start') || fn.FindWindowW('Button', '开始');
  if (start && Boolean(fn.IsWindowVisible(start)) !== want) {
    fn.ShowWindowAsync(start, want ? SW_SHOWNOACTIVATE : SW_HIDE);
  }
}
function hasTaskbarWindow() {
  return Boolean(fn.FindWindowW('Shell_TrayWnd', null));
}
function isTaskbarVisible() {
  const t = fn.FindWindowW('Shell_TrayWnd', null);
  return !!t && Boolean(fn.IsWindowVisible(t));
}
function taskbarRect() {
  const t = fn.FindWindowW('Shell_TrayWnd', null);
  return t ? windowRect(t) : null;
}

// ---------- Desktop icons ----------
function findDefView() {
  const progman = fn.FindWindowW('Progman', null);
  let dv = progman ? fn.FindWindowExW(progman, 0, 'SHELLDLL_DefView', null) : 0;
  if (!dv) {
    let w = 0;
    while ((w = fn.FindWindowExW(0, w, 'WorkerW', null))) {
      dv = fn.FindWindowExW(w, 0, 'SHELLDLL_DefView', null);
      if (dv) break;
    }
  }
  return dv;
}
function desktopIconsVisible() {
  const dv = findDefView();
  if (!dv) return true;
  const lv = fn.FindWindowExW(dv, 0, 'SysListView32', null);
  return lv ? Boolean(fn.IsWindowVisible(lv)) : true;
}
function setDesktopIcons(visible) {
  if (desktopIconsVisible() === visible) return;
  const dv = findDefView();
  if (dv) enqueueShellOp(() => callAsync(fn.SendMessageTimeoutW_int, dv, WM_COMMAND, 0x7402, 0, 0x0002, 300, null));
}

// ---------- Theme / wallpaper ----------
function broadcastSetting(area) {
  enqueueShellOp(() => callAsync(fn.SendMessageTimeoutW, 0xffff, 0x001a, 0, area, 0x0002, 200, null));
}
function setWallpaper(file) {
  if (!file) return false;
  enqueueShellOp(() => callAsync(fn.SystemParametersInfoW_str, 0x0014, 0, file, 0x01 | 0x02));
  return true;
}
function getWallpaper() {
  const b = Buffer.alloc(1040);
  if (!fn.SystemParametersInfoW_buf(0x0073, 520, b, 0)) return '';
  const s = b.toString('utf16le');
  const i = s.indexOf('\0');
  return i >= 0 ? s.slice(0, i) : s;
}

// ---------- Blur behind (Win10 accent policy, deduplicated + off-thread -> zero uxtheme/DWM churn!) ----------
const lastBlurState = new Map();
function setBlur(hwnd, mode, tint = 0x00000000) {
  if (!hwnd) return false;
  const sig = `${mode}:${tint}`;
  if (lastBlurState.get(hwnd) === sig) return true;
  lastBlurState.set(hwnd, sig);
  // mode: 0 off, 3 classic DWM Gaussian blur (zero drag lag on Win10!), 4 acrylic
  const data = {
    Attrib: 19,
    pvData: { AccentState: mode, AccentFlags: mode === 4 ? 2 : 0, GradientColor: tint, AnimationId: 0 },
    cbData: koffi.sizeof(ACCENT_POLICY),
  };
  enqueueUiOp(() => callAsync(fn.SetWindowCompositionAttribute, hwnd, data));
  return true;
}

function setDarkTitleBar(hwnd, dark) {
  if (!hwnd) return;
  const b = Buffer.alloc(4);
  b.writeInt32LE(dark ? 1 : 0, 0);
  enqueueUiOp(async () => {
    const r = await callAsync(fn.DwmSetWindowAttribute, hwnd, 20, b, 4);
    if (r !== 0) await callAsync(fn.DwmSetWindowAttribute, hwnd, 19, b, 4);
  });
}

// Non-blocking cached battery reader: GetSystemPowerStatus queries the laptop ACPI EC driver
// synchronously (3-16ms+ normally, and can stall under EC contention). Refresh off-thread via Koffi .async()!
let cachedBattery = undefined;
let cachedBatteryAt = 0;
let batteryNativeBusy = false;
const BATTERY_CACHE_TTL_MS = 15000;

function decodeBatteryBuf(buf) {
  const acLine = buf[0];
  const flag = buf[1];
  const pct = buf[2];
  if (flag === 128 || pct === 255) return { hasBattery: false };
  return {
    hasBattery: true,
    percent: Math.min(100, Math.max(0, pct)),
    charging: acLine === 1 || (flag & 8) !== 0,
  };
}

function refreshBatteryStatusAsync() {
  if (batteryNativeBusy) return false;
  batteryNativeBusy = true;
  try {
    fn.GetSystemPowerStatus_buf.async(batteryAsyncBuf, (err, ok) => {
      batteryNativeBusy = false;
      cachedBatteryAt = Date.now();
      if (!err && ok) {
        cachedBattery = decodeBatteryBuf(batteryAsyncBuf);
      }
    });
    return true;
  } catch (e) {
    batteryNativeBusy = false;
    cachedBatteryAt = Date.now();
    return false;
  }
}

function getBatteryStatus(forceSync = false) {
  const now = Date.now();
  if (forceSync || cachedBattery === undefined) {
    try {
      const ok = fn.GetSystemPowerStatus_buf(batteryAsyncBuf);
      cachedBatteryAt = now;
      cachedBattery = ok ? decodeBatteryBuf(batteryAsyncBuf) : null;
      return cachedBattery;
    } catch (e) {
      cachedBatteryAt = now;
      cachedBattery = null;
      return null;
    }
  }
  if (!batteryNativeBusy && (now - cachedBatteryAt) >= BATTERY_CACHE_TTL_MS) {
    refreshBatteryStatusAsync();
  }
  return cachedBattery;
}

const FULLSCREEN_IGNORED_CLASSES = new Set([
  'Progman', 'WorkerW', 'Shell_TrayWnd', 'Shell_SecondaryTrayWnd',
  'NotifyIconOverflowWindow', 'TopLevelWindowForOverflowXamlIsland',
  'Windows.UI.Core.CoreWindow', 'EdgeUiInputTopWndClass', 'ImmersiveLauncher',
  'ApplicationManager_DesktopShellWindow', 'ForegroundStaging',
  'Xaml_WindowedPopupClass', 'NarratorHelperWindow', 'ScreenClippingHost',
  'SnippingToolOverlay', 'MultitaskingViewFrame',
]);

// Screen-recorder / capture / HUD overlay executables that draw borders or HUDs across the screen
// and MUST NOT trigger fullscreen mode (otherwise Dock disappears when screen recording starts!).
const RECORDER_HUD_EXES = new Set([
  'snippingtool.exe', 'screenclippinghost.exe', 'gamebar.exe', 'xboxgamebar.exe',
  'nvidia share.exe', 'nvidia overlay.exe', 'evcapture.exe', 'evcapture64.exe',
  'bandicam.exe', 'bdcam.exe', 'sharex.exe', 'screentogif.exe', 'ocam.exe',
  'apowerrec.exe', 'kkcapture.exe', 'captura.exe', 'screenrec.exe', 'camrecorder.exe',
  'obs64.exe', 'obs32.exe', 'loom.exe', 'wechataux.exe',
]);

const ALWAYS_OVERLAY_EXES = new Set([
  'snippingtool.exe', 'screenclippinghost.exe', 'gamebar.exe', 'xboxgamebar.exe',
  'nvidia share.exe', 'nvidia overlay.exe',
]);

function getPrimaryMonitorInfo() {
  try {
    const hMon = fn.MonitorFromPoint({ x: 0, y: 0 }, MONITOR_DEFAULTTOPRIMARY);
    if (!hMon) return null;
    const mi = {
      cbSize: koffi.sizeof(MONITORINFO),
      rcMonitor: { left: 0, top: 0, right: 0, bottom: 0 },
      rcWork: { left: 0, top: 0, right: 0, bottom: 0 },
      dwFlags: 0,
    };
    if (!fn.GetMonitorInfoW(hMon, mi)) return null;
    return {
      hMonitor: Number(hMon),
      monitor: { ...mi.rcMonitor },
      work: { ...mi.rcWork },
    };
  } catch (e) {
    return null;
  }
}

function isRectSmallerThanMonitor(work, mon) {
  return Boolean(work && mon) && (
    (work.top - mon.top) >= 8
    || (mon.bottom - work.bottom) >= 8
    || (work.left - mon.left) >= 8
    || (mon.right - work.right) >= 8
  );
}

/**
 * Pure fullscreen evaluator (exported for unit tests).
 * - Reliably catches F11 / HTML5 video / Electron / CEF (Douyin, Bilibili, Chrome, Edge) / VLC / game fullscreen
 *   even when WS_CAPTION | WS_THICKFRAME | IsZoomed stay set.
 * - Never false-triggers on normal maximized windows or secondary-monitor fullscreen.
 * - Never hides Dock on screen-recording borders/HUD overlays or recorder QUNS without real primary-monitor coverage.
 */
function evaluateFullscreenState(input) {
  if (!input || !input.hwnd || !input.rect || !input.monRect) return false;
  if (input.onPrimaryMonitor === false) return false;
  const cls = String(input.cls || '');
  if (IGNORED_CLASSES.has(cls) || FULLSCREEN_IGNORED_CLASSES.has(cls)) return false;

  const style = Number(input.style) || 0;
  const exStyle = Number(input.exStyle) || 0;
  const exe = String(input.exeName || '').toLowerCase();

  // Reject click-through & layered tool/no-activate overlays (screen-recording borders, region frames, HUDs)
  if ((exStyle & WS_EX_TRANSPARENT) !== 0) return false;
  if ((exStyle & WS_EX_LAYERED) !== 0 && ((exStyle & WS_EX_TOOLWINDOW) !== 0 || (exStyle & WS_EX_NOACTIVATE) !== 0)) {
    return false;
  }
  if (ALWAYS_OVERLAY_EXES.has(exe)) return false;
  if (RECORDER_HUD_EXES.has(exe) && ((exStyle & WS_EX_LAYERED) !== 0 || (exStyle & WS_EX_TOOLWINDOW) !== 0 || (exStyle & WS_EX_NOACTIVATE) !== 0)) {
    return false;
  }

  const rect = input.rect;
  const mon = input.monRect;
  const tol = 4;
  // Require actual primary-monitor coverage BEFORE checking Shell/QUNS signals!
  const coversMonitor = rect.left <= mon.left + tol
    && rect.top <= mon.top + tol
    && rect.right >= mon.right - tol
    && rect.bottom >= mon.bottom - tol;
  if (!coversMonitor) return false;

  // 1) Official Windows Explorer AppBar fullscreen signal + primary monitor coverage
  if (input.appBarFullscreenHint === true) return true;

  // 2) Hysteresis: once THIS exact HWND is confirmed fullscreen on primary monitor, keep it fullscreen
  //    for as long as it continues covering monRect (immune to transient workArea/AppBar changes!).
  if (input.prevFullscreenHwnd && Number(input.prevFullscreenHwnd) === Number(input.hwnd)) return true;

  // 3) If any edge of the primary monitor is reserved (Windows taskbar, MenuBar AppBar, Dock AppBar, or
  //    baseline pre-fullscreen workRect), normal maximized windows stop at workRect and NEVER cover monRect.
  if (isRectSmallerThanMonitor(input.workRect, mon) || isRectSmallerThanMonitor(input.baselineWorkRect, mon)) {
    return true;
  }

  // 4) Fallback when workRect === monRect (e.g. taskbar hidden + all AppBar reserves off):
  //    distinguish genuine fullscreen from a normal maximized window.
  const hasCaption = (style & WS_CAPTION) === WS_CAPTION;
  const hasThickFrame = (style & WS_THICKFRAME) !== 0;
  const isZoomed = Boolean(input.isZoomed);
  if (!hasCaption || !hasThickFrame || !isZoomed) return true;

  // QUNS 2 = QUNS_BUSY (fullscreen app), 3 = QUNS_RUNNING_D3D_FULL_SCREEN, 4 = QUNS_PRESENTATION_MODE
  const quns = Number(typeof input.qunsState === 'function' ? input.qunsState() : input.qunsState) || 0;
  if (quns === 2 || quns === 3 || quns === 4) return true;

  // Normal maximized WS_THICKFRAME windows on Win10/11 overhang monRect by ~7-8px invisible resize border,
  // whereas F11/fullscreen apps sit flush with monRect.
  const rawRect = input.rawRect || null;
  if (rawRect) {
    const flush = Math.abs(rawRect.left - mon.left) <= 3
      && Math.abs(rawRect.top - mon.top) <= 3
      && Math.abs(rawRect.right - mon.right) <= 3
      && Math.abs(rawRect.bottom - mon.bottom) <= 3;
    if (flush) return true;
  }
  return false;
}

// 100% non-blocking cached QUNS reader: NEVER invokes synchronous SHQueryUserNotificationState
// (which calls Explorer's ImmersiveShellBroker via COM) on Electron's Main UI Thread!
let cachedQunsVal = 0;
let cachedQunsAt = 0;
let qunsNativeBusy = false;
function queryUserNotificationState() {
  const now = Date.now();
  if (!qunsNativeBusy && stuckShellCalls < 2 && (!cachedQunsAt || now - cachedQunsAt >= 600)) {
    qunsNativeBusy = true;
    try {
      fn.SHQueryUserNotificationState.async(qunsAsyncBuf, (err, hr) => {
        qunsNativeBusy = false;
        cachedQunsAt = Date.now();
        if (!err && hr === 0) {
          cachedQunsVal = qunsAsyncBuf.readInt32LE(0);
        }
      });
    } catch (e) {
      qunsNativeBusy = false;
      cachedQunsAt = now;
    }
  }
  return cachedQunsVal;
}

function resolveExeBaseFast(hwnd, fallbackExe = '') {
  if (fallbackExe) return String(fallbackExe).toLowerCase();
  try {
    const pid = getPid(hwnd);
    const p = pid ? getProcessPath(pid) : '';
    if (!p) return '';
    const idx = Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/'));
    return idx >= 0 ? p.slice(idx + 1).toLowerCase() : p.toLowerCase();
  } catch (e) {
    return '';
  }
}

function isWindowOnPrimaryMonitor(hwnd, monInfo) {
  if (!hwnd || !monInfo || !monInfo.hMonitor) return true;
  try {
    const hWinMon = Number(fn.MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST));
    return !hWinMon || hWinMon === Number(monInfo.hMonitor);
  } catch (e) {
    return true;
  }
}

function collectFullscreenCandidateChain(hwnd) {
  const out = [];
  const seen = new Set();
  const add = (h) => {
    const n = Number(h) || 0;
    if (!n || seen.has(n)) return;
    seen.add(n);
    out.push(n);
  };
  add(hwnd);
  try {
    const own = fn.GetWindow(hwnd, GW_OWNER);
    add(own);
    if (own) add(fn.GetWindow(own, GW_OWNER));
  } catch (e) {}
  try { add(fn.GetAncestor(hwnd, GA_ROOTOWNER)); } catch (e) {}
  try { add(fn.GetAncestor(hwnd, GA_ROOT)); } catch (e) {}
  return out;
}

function inspectSingleFullscreenHwnd(hwnd, monRect, workRect, monInfo, opts = {}) {
  if (!hwnd || !fn.IsWindow(hwnd)) return null;
  if (!fn.IsWindowVisible(hwnd) || fn.IsIconic(hwnd)) return null;
  if (opts.excludePids && opts.excludePids.has(getPid(hwnd))) return null;

  // Fast in-kernel style & GetWindowRect pre-filter BEFORE any cross-process DWM IPC!
  const exStyle = Number(fn.GetWindowLongPtrW(hwnd, GWL_EXSTYLE));
  if ((exStyle & WS_EX_TRANSPARENT) !== 0) return null;
  if ((exStyle & WS_EX_LAYERED) !== 0 && ((exStyle & WS_EX_TOOLWINDOW) !== 0 || (exStyle & WS_EX_NOACTIVATE) !== 0)) {
    return null;
  }
  const rawRect = windowRect(hwnd);
  if (!rawRect) return null;
  // Tight +12px pre-filter (extendedBounds is always inside rawRect and fullscreen requires <= +4px):
  // immediately rejects normal maximized windows below the 28px+ MenuBar with 0 DWM ALPC calls!
  if (rawRect.left > monRect.left + 12 || rawRect.top > monRect.top + 12
    || rawRect.right < monRect.right - 12 || rawRect.bottom < monRect.bottom - 12) {
    return null;
  }
  const onPrimaryMonitor = isWindowOnPrimaryMonitor(hwnd, monInfo);
  if (!onPrimaryMonitor) return null;

  const cls = getClass(hwnd);
  if (IGNORED_CLASSES.has(cls) || FULLSCREEN_IGNORED_CLASSES.has(cls)) return null;
  if (isCloaked(hwnd)) return null;

  const rect = extendedBounds(hwnd);
  if (!rect) return null;
  const style = Number(fn.GetWindowLongPtrW(hwnd, GWL_STYLE));
  const isZoomed = Boolean(fn.IsZoomed(hwnd));
  const exeName = resolveExeBaseFast(hwnd, opts.exeName || '');

  const ok = evaluateFullscreenState({
    hwnd,
    cls,
    exeName,
    style,
    exStyle,
    isZoomed,
    rect,
    rawRect,
    monRect,
    workRect,
    baselineWorkRect: opts.baselineWorkRect || null,
    appBarFullscreenHint: Boolean(opts.appBarFullscreenHint),
    onPrimaryMonitor,
    qunsState: queryUserNotificationState,
    prevFullscreenHwnd: opts.prevFullscreenHwnd || 0,
  });
  if (!ok) return null;
  return { hwnd, cls, exeName, style, exStyle, isZoomed, rect, rawRect };
}

/**
 * Inspect foreground HWND + its owner/ancestor chain (catches CEF/Electron/Douyin owned fullscreen popups & toolbars!).
 * Returns matched candidate metadata object or null.
 */
function inspectFullscreenCandidate(hwnd, screenRect, opts = {}) {
  if (!hwnd || !fn.IsWindow(hwnd)) return null;
  const monInfo = opts.monitorInfo || getPrimaryMonitorInfo();
  const monRect = (monInfo && monInfo.monitor) || screenRect;
  const workRect = (monInfo && monInfo.work) || opts.workRect || null;
  if (!monRect) return null;

  const chain = collectFullscreenCandidateChain(hwnd);
  for (let i = 0; i < chain.length; i++) {
    const cand = chain[i];
    const hit = inspectSingleFullscreenHwnd(cand, monRect, workRect, monInfo, {
      ...opts,
      exeName: i === 0 ? (opts.exeName || '') : '',
    });
    if (hit) return hit;
  }
  return null;
}

/**
 * Scan visible top-level Z-order on primary monitor for an active fullscreen window behind transient popups/IME
 * or when ABN_FULLSCREENAPP fired while foreground briefly shifted. Stops at the first real non-fullscreen window
 * covering the primary monitor so normal apps in front immediately release fullscreen mode!
 */
function findFullscreenWindowOnPrimary(excludePids, monInfo, opts = {}) {
  const mi = monInfo || getPrimaryMonitorInfo();
  const monRect = mi && mi.monitor;
  if (!monRect) return null;
  const workRect = (mi && mi.work) || null;
  const hwnds = collectTopLevelHwnds();
  for (const hwnd of hwnds) {
    try {
      if (!fn.IsWindowVisible(hwnd) || fn.IsIconic(hwnd)) continue;
      const pid = getPid(hwnd);
      if (!pid || pid === process.pid || (excludePids && excludePids.has(pid))) continue;
      const exStyle = Number(fn.GetWindowLongPtrW(hwnd, GWL_EXSTYLE));
      if ((exStyle & WS_EX_TRANSPARENT) !== 0) continue;
      if ((exStyle & WS_EX_LAYERED) !== 0 && ((exStyle & WS_EX_TOOLWINDOW) !== 0 || (exStyle & WS_EX_NOACTIVATE) !== 0)) continue;
      const cls = getClass(hwnd);
      if (IGNORED_CLASSES.has(cls) || FULLSCREEN_IGNORED_CLASSES.has(cls)) continue;
      if (!isWindowOnPrimaryMonitor(hwnd, mi)) continue;
      if (isCloaked(hwnd)) continue;

      const hit = inspectSingleFullscreenHwnd(hwnd, monRect, workRect, mi, { ...opts, excludePids });
      if (hit) return hit;

      // Stop walking behind a substantial normal app window on the primary monitor (user switched to a normal window!)
      if ((exStyle & WS_EX_TOOLWINDOW) === 0 && (exStyle & WS_EX_NOACTIVATE) === 0) {
        const rc = windowRect(hwnd);
        if (rc && (rc.right - rc.left) >= 320 && (rc.bottom - rc.top) >= 220) {
          return null;
        }
      }
    } catch (e) {}
  }
  return null;
}

/**
 * Pure in-kernel primary-monitor window coverage scan (0 synchronous DWM ALPC calls!):
 * Detects whether any visible, non-minimized app window in front of the desktop is maximized
 * (for adaptive Split-Wing MenuBar backdrop) or overlaps the bottom Dock shelf (for Smart Dock dodge).
 */
function inspectPrimaryWindowCoverage(excludePids, monInfo, opts = {}) {
  const mi = monInfo || getPrimaryMonitorInfo();
  const monRect = mi && mi.monitor;
  if (!monRect) return { hasMaximized: false, overlapsDock: false };
  const topBarH = Number(opts.topBarH) || 36;
  const dockShelfZoneH = Number(opts.dockShelfZoneH) || 78;
  const dockSpan = opts.dockSpan || null;

  let hasMaximized = false;
  let overlapsDock = false;
  const hwnds = collectTopLevelHwnds();
  for (let i = 0; i < hwnds.length; i++) {
    const hwnd = hwnds[i];
    try {
      if (!fn.IsWindowVisible(hwnd) || fn.IsIconic(hwnd)) continue;
      const cls = getClass(hwnd);
      // Stop walking once we reach Desktop (WorkerW / Progman): Win+D pushes windows behind Desktop!
      if (cls === 'WorkerW' || cls === 'Progman') break;
      if (IGNORED_CLASSES.has(cls) || FULLSCREEN_IGNORED_CLASSES.has(cls)) continue;

      const pid = getPid(hwnd);
      if (!pid || pid === process.pid || (excludePids && excludePids.has(pid))) continue;

      const exStyle = Number(fn.GetWindowLongPtrW(hwnd, GWL_EXSTYLE));
      if ((exStyle & (WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE)) !== 0) continue;
      if (hwndCloakCache.get(hwnd) === true) continue;
      if (!isWindowOnPrimaryMonitor(hwnd, mi)) continue;

      const rc = windowRect(hwnd);
      if (!rc) continue;
      const isZoomed = Boolean(fn.IsZoomed(hwnd));
      const res = evaluateWindowCoverage({
        rect: rc,
        isZoomed,
        monRect,
        topBarH,
        dockShelfZoneH,
        dockSpan,
      });
      if (res.touchesTopMaximized) hasMaximized = true;
      if (res.overlapsDock) overlapsDock = true;
      if (hasMaximized && overlapsDock) break;
    } catch (e) {}
  }
  return { hasMaximized, overlapsDock };
}

/**
 * Accurate fullscreen detection that catches F11/video/game/Electron/CEF fullscreen, never false-triggers on
 * normal maximized windows, and never hides Dock on screen-recording overlays.
 */
function isWindowFullscreen(hwnd, screenRect, opts = {}) {
  return Boolean(inspectFullscreenCandidate(hwnd, screenRect, opts));
}

// ---------- Recycle bin ----------
function recycleBinCount() {
  const info = { cbSize: koffi.sizeof(SHQUERYRBINFO), i64Size: 0, i64NumItems: 0 };
  try {
    if (fn.SHQueryRecycleBinW(null, info) !== 0) return 0;
    return Number(info.i64NumItems);
  } catch (e) { return 0; }
}
async function recycleBinCountAsync() {
  const info = { cbSize: koffi.sizeof(SHQUERYRBINFO), i64Size: 0, i64NumItems: 0 };
  try {
    const hr = await callAsyncTimeout(fn.SHQueryRecycleBinW, 600, null, info);
    if (hr !== 0) return 0;
    return Number(info.i64NumItems);
  } catch (e) { return 0; }
}
function emptyRecycleBin() {
  enqueueShellOp(() => callAsync(fn.SHEmptyRecycleBinW, 0, null, 0x00000001 /* SHERB_NOCONFIRMATION */));
  return 0;
}

function sleep() { return fn.SetSuspendState(false, false, false); }

function hwndOf(win) {
  const b = win.getNativeWindowHandle();
  return Number(b.length >= 8 ? b.readBigUInt64LE(0) : b.readUInt32LE(0));
}

// Bypass Win32 SM_CYMINTRACK (~39px) so slim bars like the 28px/36px macOS menu bar size cleanly.
// Executed off-thread via Koffi .async() + SWP_ASYNCWINDOWPOS so Electron's WndProc ALWAYS runs
// on the real OS thread stack (prevents 0xc000041d / 0xc0000005 crash!).
const pendingBounds = new Map();
function setExactBounds(hwnd, x, y, w, h) {
  if (!hwnd) return false;
  const rx = Math.round(x), ry = Math.round(y), rw = Math.round(w), rh = Math.round(h);
  // Fast in-kernel skip when window already matches target physical rect -> eliminates redundant SetWindowPos & DWM commits!
  const cur = windowRect(hwnd);
  if (cur && Math.abs(cur.left - rx) <= 1 && Math.abs(cur.top - ry) <= 1
    && Math.abs((cur.right - cur.left) - rw) <= 1 && Math.abs((cur.bottom - cur.top) - rh) <= 1) {
    return true;
  }
  const alreadyQueued = pendingBounds.has(hwnd);
  pendingBounds.set(hwnd, { x: rx, y: ry, w: rw, h: rh });
  if (!alreadyQueued) {
    enqueueUiOp(async () => {
      const b = pendingBounds.get(hwnd);
      pendingBounds.delete(hwnd);
      if (!b || !fn.IsWindow(hwnd)) return;
      const SWP_NOZORDER = 0x0004, SWP_NOACTIVATE = 0x0010, SWP_NOSENDCHANGING = 0x0400, SWP_ASYNCWINDOWPOS = 0x4000;
      await callAsync(fn.SetWindowPos, hwnd, 0, b.x, b.y, b.w, b.h,
        SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOSENDCHANGING | SWP_ASYNCWINDOWPOS);
    });
  }
  return true;
}

// Re-assert HWND_TOPMOST on ALREADY-VISIBLE windows without activating.
// NEVER calls ShowWindowAsync / SWP_SHOWWINDOW so hidden shell bars (e.g. during fullscreen) can NEVER be resurrected!
const pendingTopMost = new Set();
const lastTopMostAt = new Map();
function keepOnTop(hwnd, force = false) {
  if (!hwnd || !fn.IsWindow(hwnd)) return false;
  if (!fn.IsWindowVisible(hwnd) || fn.IsIconic(hwnd)) return false;
  const now = Date.now();
  if (!force && isTopMost(hwnd) && (now - (lastTopMostAt.get(hwnd) || 0)) < 1200) {
    return true;
  }
  if (pendingTopMost.has(hwnd)) return true;
  pendingTopMost.add(hwnd);
  lastTopMostAt.set(hwnd, now);
  const HWND_TOPMOST = -1;
  const SWP_NOSIZE = 0x0001, SWP_NOMOVE = 0x0002, SWP_NOACTIVATE = 0x0010, SWP_ASYNCWINDOWPOS = 0x4000;
  enqueueUiOp(async () => {
    pendingTopMost.delete(hwnd);
    if (!fn.IsWindow(hwnd) || !fn.IsWindowVisible(hwnd) || fn.IsIconic(hwnd)) return;
    await callAsyncTimeout(fn.SetWindowPos, 900, hwnd, HWND_TOPMOST, 0, 0, 0, 0,
      SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS);
  });
  return true;
}

function isIconic(hwnd) {
  if (!hwnd) return false;
  try { return Boolean(fn.IsIconic(hwnd)); } catch (e) { return false; }
}

function isTopMost(hwnd) {
  if (!hwnd) return false;
  try { return (Number(fn.GetWindowLongPtrW(hwnd, GWL_EXSTYLE)) & 0x00000008) !== 0; } catch (e) { return false; }
}

/**
 * Returns true if a shell bar (Dock / MenuBar / Island) lost WS_EX_TOPMOST or got pushed
 * behind WorkerW / Progman / any normal non-topmost app window (e.g. after Win+D or UAC).
 */
function collectBurialCandidates(hwnd) {
  if (!hwnd || !fn.IsWindow(hwnd)) return { immediate: false, candidates: [] };
  if (!fn.IsWindowVisible(hwnd) || fn.IsIconic(hwnd)) return { immediate: true, candidates: [] };
  const ex = Number(fn.GetWindowLongPtrW(hwnd, GWL_EXSTYLE));
  if ((ex & WS_EX_TOPMOST) === 0) return { immediate: true, candidates: [] };
  const candidates = [];
  let prev = fn.GetWindow(hwnd, 3); // GW_HWNDPREV: walk up Z-order toward front
  let steps = 0;
  let visibleSeen = 0;
  // Allow up to 256 total HWNDs (Win10 often has 40+ hidden IME/system HWNDs at top of Z-order!)
  while (prev && steps < 256 && visibleSeen < 32) {
    steps++;
    if (fn.IsWindowVisible(prev)) {
      const pex = Number(fn.GetWindowLongPtrW(prev, GWL_EXSTYLE));
      // Skip click-through / layered HUD overlays BEFORE DWM isCloaked() / getClass() IPC
      // so screen recording & OSD overlays never waste DWM RPCs or trigger Z-order fights!
      const isOverlay = (pex & WS_EX_TRANSPARENT) !== 0
        || ((pex & WS_EX_LAYERED) !== 0 && ((pex & WS_EX_TOOLWINDOW) !== 0 || (pex & WS_EX_NOACTIVATE) !== 0));
      if (!isOverlay) {
        // Check fast in-kernel rect + class BEFORE cross-process DwmGetWindowAttribute(DWMWA_CLOAKED) ALPC!
        const cls = getClass(prev);
        const isDesk = cls === 'WorkerW' || cls === 'Progman';
        const rc = isDesk ? null : windowRect(prev);
        const substantial = isDesk || Boolean(rc && (rc.right - rc.left) > 4 && (rc.bottom - rc.top) > 4);
        if (substantial) {
          visibleSeen++;
          // Only non-topmost or desktop windows above a topmost bar can actually bury it:
          // skips 100% of DWM ALPC calls for sibling topmost bars/popups!
          if (isDesk || (pex & WS_EX_TOPMOST) === 0) {
            candidates.push(prev);
          }
        }
      }
    }
    prev = fn.GetWindow(prev, 3);
  }
  return { immediate: false, candidates };
}

function isWindowBuried(hwnd) {
  if (!hwnd || !fn.IsWindow(hwnd)) return false;
  try {
    if (!fn.IsWindowVisible(hwnd) || fn.IsIconic(hwnd)) return true;
    const ex = Number(fn.GetWindowLongPtrW(hwnd, GWL_EXSTYLE));
    if ((ex & WS_EX_TOPMOST) === 0) return true;
    let prev = fn.GetWindow(hwnd, 3); // GW_HWNDPREV: walk up Z-order toward front
    let steps = 0;
    let visibleSeen = 0;
    while (prev && steps < 256 && visibleSeen < 32) {
      steps++;
      if (fn.IsWindowVisible(prev)) {
        const pex = Number(fn.GetWindowLongPtrW(prev, GWL_EXSTYLE));
        const isOverlay = (pex & WS_EX_TRANSPARENT) !== 0
          || ((pex & WS_EX_LAYERED) !== 0 && ((pex & WS_EX_TOOLWINDOW) !== 0 || (pex & WS_EX_NOACTIVATE) !== 0));
        if (!isOverlay) {
          const cls = getClass(prev);
          const isDesk = cls === 'WorkerW' || cls === 'Progman';
          const rc = isDesk ? null : windowRect(prev);
          const substantial = isDesk || Boolean(rc && (rc.right - rc.left) > 4 && (rc.bottom - rc.top) > 4);
          if (substantial) {
            const wouldBury = isDesk || (pex & WS_EX_TOPMOST) === 0;
            if (!wouldBury) {
              visibleSeen++;
            } else if (!isCloaked(prev)) {
              return true;
            }
          }
        }
      }
      prev = fn.GetWindow(prev, 3);
    }
  } catch (e) {}
  return false;
}

/**
 * Non-blocking burial check for periodic dockHealLoop: pure in-kernel walk in 99.99% of ticks
 * (0 DWM calls!), and off-thread isCloakedAsync() whenever a non-topmost/desktop candidate appears.
 */
async function isWindowBuriedAsync(hwnd) {
  if (!hwnd || !fn.IsWindow(hwnd)) return false;
  try {
    const { immediate, candidates } = collectBurialCandidates(hwnd);
    if (immediate) return true;
    for (let i = 0; i < candidates.length; i++) {
      const cloaked = await isCloakedAsync(candidates[i], 250);
      if (!cloaked) return true;
    }
  } catch (e) {}
  return false;
}

// Keep Desktop Widgets naturally behind regular app windows (coalesced per HWND).
const pendingBottom = new Set();
function sendToBottom(hwnd) {
  if (!hwnd) return false;
  if (fn.IsIconic(hwnd)) fn.ShowWindowAsync(hwnd, SW_SHOWNOACTIVATE);
  if (pendingBottom.has(hwnd)) return true;
  pendingBottom.add(hwnd);
  const HWND_BOTTOM = 1;
  const SWP_NOSIZE = 0x0001, SWP_NOMOVE = 0x0002, SWP_NOACTIVATE = 0x0010, SWP_ASYNCWINDOWPOS = 0x4000;
  enqueueUiOp(async () => {
    pendingBottom.delete(hwnd);
    if (!fn.IsWindow(hwnd)) return;
    await callAsyncTimeout(fn.SetWindowPos, 900, hwnd, HWND_BOTTOM, 0, 0, 0, 0,
      SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS);
  });
  return true;
}

// Pixel-flush Window Snapping (compensates for Win10 invisible DWM resize borders!)
function snapWindow(hwnd, targetRect) {
  if (!hwnd || !fn.IsWindow(hwnd) || !targetRect) return false;
  if (fn.IsIconic(hwnd) || fn.IsZoomed(hwnd)) fn.ShowWindowAsync(hwnd, SW_RESTORE);
  const wr = windowRect(hwnd);
  const er = extendedBounds(hwnd);
  let padL = 0, padT = 0, padR = 0, padB = 0;
  if (wr && er) {
    padL = er.left - wr.left;
    padT = er.top - wr.top;
    padR = wr.right - er.right;
    padB = wr.bottom - er.bottom;
  }
  const x = Math.round(targetRect.x - padL);
  const y = Math.round(targetRect.y - padT);
  const w = Math.round(targetRect.width + padL + padR);
  const h = Math.round(targetRect.height + padT + padB);
  const SWP_NOZORDER = 0x0004, SWP_NOACTIVATE = 0x0010, SWP_ASYNCWINDOWPOS = 0x4000;
  enqueueUiOp(() => callAsync(fn.SetWindowPos, hwnd, 0, x, y, w, h, SWP_NOZORDER | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS));
  return true;
}

// Toggle Always-On-Top for any external Windows app (returns new pinned boolean).
function toggleWindowPinTop(hwnd) {
  if (!hwnd || !fn.IsWindow(hwnd)) return null;
  const WS_EX_TOPMOST = 0x00000008;
  const ex = Number(fn.GetWindowLongPtrW(hwnd, GWL_EXSTYLE));
  const nextPin = (ex & WS_EX_TOPMOST) === 0;
  const insertAfter = nextPin ? -1 : -2; // HWND_TOPMOST : HWND_NOTOPMOST
  const SWP_NOSIZE = 0x0001, SWP_NOMOVE = 0x0002, SWP_NOACTIVATE = 0x0010, SWP_ASYNCWINDOWPOS = 0x4000;
  enqueueUiOp(() => callAsync(fn.SetWindowPos, hwnd, insertAfter, 0, 0, 0, 0,
    SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS));
  return nextPin;
}

// Sample exact RGB hex color under physical screen coordinate (x, y) via GDI GetPixel.
function sampleScreenColor(physX, physY) {
  const hdc = fn.GetDC(0);
  if (!hdc) return null;
  try {
    const cr = fn.GetPixel(hdc, Math.round(physX), Math.round(physY));
    if (cr === 0xffffffff) return null;
    const r = cr & 0xff;
    const g = (cr >> 8) & 0xff;
    const b = (cr >> 16) & 0xff;
    const hex = '#' + [r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('').toUpperCase();
    return { r, g, b, hex };
  } finally {
    fn.ReleaseDC(0, hdc);
  }
}

// ---------- Hardware Night Shift + Software Brightness Unified Gamma LUT ----------
let savedGammaRamp = null;
const lutState = { nightShift: false, warmth: 45, softBrightness: 100 };
const lutRampBuf = Buffer.alloc(256 * 3 * 2);

function snapshotGammaRamp() {
  if (savedGammaRamp) return true;
  const hdc = fn.GetDC(0);
  if (!hdc) return false;
  try {
    const buf = Buffer.alloc(256 * 3 * 2);
    if (fn.GetDeviceGammaRamp(hdc, buf)) {
      savedGammaRamp = buf;
      return true;
    }
    return false;
  } finally {
    fn.ReleaseDC(0, hdc);
  }
}

function flushDisplayLut() {
  if (!lutState.nightShift && lutState.softBrightness >= 100) {
    return restoreGammaRamp();
  }
  snapshotGammaRamp();
  const t = lutState.nightShift ? (Math.max(0, Math.min(100, Number(lutState.warmth) || 0)) / 100) : 0;
  // Soft brightness scales safely between 0.30 and 1.00 (never black-screens the user!)
  const bPct = Math.max(15, Math.min(100, Number(lutState.softBrightness) || 100));
  const bScale = bPct >= 100 ? 1.0 : (0.30 + 0.70 * ((bPct - 15) / 85));
  const multR = 1.0 * bScale;
  const multG = (1.0 - 0.24 * t) * bScale;
  const multB = (1.0 - 0.58 * t) * bScale;
  for (let i = 0; i < 256; i++) {
    const baseR = savedGammaRamp ? savedGammaRamp.readUInt16LE(i * 2) : (i * 257);
    const baseG = savedGammaRamp ? savedGammaRamp.readUInt16LE((256 + i) * 2) : (i * 257);
    const baseB = savedGammaRamp ? savedGammaRamp.readUInt16LE((512 + i) * 2) : (i * 257);
    lutRampBuf.writeUInt16LE(Math.min(65535, Math.round(baseR * multR)), i * 2);
    lutRampBuf.writeUInt16LE(Math.min(65535, Math.round(baseG * multG)), (256 + i) * 2);
    lutRampBuf.writeUInt16LE(Math.min(65535, Math.round(baseB * multB)), (512 + i) * 2);
  }
  const hdc = fn.GetDC(0);
  if (!hdc) return false;
  try {
    return Boolean(fn.SetDeviceGammaRamp(hdc, lutRampBuf));
  } finally {
    fn.ReleaseDC(0, hdc);
  }
}

function applyNightShift(enabled, warmth = 45) {
  lutState.nightShift = Boolean(enabled);
  lutState.warmth = Math.max(0, Math.min(100, Number(warmth) || 0));
  return flushDisplayLut();
}

function setSoftBrightness(pct) {
  lutState.softBrightness = Math.max(15, Math.min(100, Math.round(Number(pct) || 100)));
  return flushDisplayLut();
}

function getSoftBrightness() {
  return lutState.softBrightness;
}

function restoreGammaRamp() {
  lutState.nightShift = false;
  lutState.softBrightness = 100;
  if (!savedGammaRamp) return true;
  const hdc = fn.GetDC(0);
  if (!hdc) return false;
  try {
    return Boolean(fn.SetDeviceGammaRamp(hdc, savedGammaRamp));
  } finally {
    fn.ReleaseDC(0, hdc);
  }
}

function getClipboardSeq() {
  try { return fn.GetClipboardSequenceNumber(); } catch (e) { return -1; }
}

/** Gently trim unused working-set pages back to Windows (zero behavior impact, major RAM drop). */
function trimProcessMemory(pid = 0) {
  try {
    if (!pid || pid === process.pid) {
      return Boolean(fn.K32EmptyWorkingSet(fn.GetCurrentProcess()));
    }
    const h = fn.OpenProcess(0x1100, 0, pid); // PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SET_QUOTA
    if (!h) return false;
    try { return Boolean(fn.K32EmptyWorkingSet(h)); } finally { fn.CloseHandle(h); }
  } catch (e) { return false; }
}

function getNativePopupMenus() {
  const hwnds = collectTopLevelHwnds();
  const out = [];
  const seen = new Set();
  for (const hwnd of hwnds) {
    try {
      if (!fn.IsWindowVisible(hwnd)) continue;
      if (getClass(hwnd) === '#32768') {
        const rect = windowRect(hwnd);
        if (rect && rect.right > rect.left && rect.bottom > rect.top && !seen.has(hwnd)) {
          seen.add(hwnd);
          out.push({ hwnd, rect, cls: '#32768' });
        }
      }
    } catch (e) {}
  }
  return out;
}

function getNativePopupMenuRect() {
  const list = getNativePopupMenus();
  return list.length ? list[0].rect : null;
}

function pollMouseButtons() {
  try {
    const l = fn.GetAsyncKeyState(0x01);
    const r = fn.GetAsyncKeyState(0x02);
    const m = fn.GetAsyncKeyState(0x04);
    const down = Boolean((l & 0x8000) || (r & 0x8000) || (m & 0x8000));
    const pressed = Boolean((l & 0x0001) || (r & 0x0001) || (m & 0x0001));
    return { down, pressed };
  } catch (e) { return { down: false, pressed: false }; }
}

/**
 * MSDN KB135788: Must be called from the CURRENT foreground process (Electron main)
 * BEFORE sending WM_RBUTTONUP to a tray icon owner, otherwise Windows' TrackPopupMenu
 * will NOT auto-dismiss when clicking empty space outside the menu!
 */
function handoffForegroundToTrayOwner(hwnd, pid) {
  const p = Number(pid) >>> 0;
  const h = Number(hwnd) || 0;
  return enqueueUiOp(async () => {
    try { await callAsync(fn.AllowSetForegroundWindow, 0xffffffff); } catch (e) {} // ASFW_ANY
    if (p) {
      try { await callAsync(fn.AllowSetForegroundWindow, p); } catch (e) {}
    }
    if (h && fn.IsWindow(h)) {
      try { return Boolean(await callAsync(fn.SetForegroundWindow, h)); } catch (e) {}
    }
    return false;
  });
}

/** Fail-safe dismissal for stubborn Win32 #32768 or custom popup menus when clicking outside. */
function dismissNativeMenus(menus = [], ownerHwnd = 0) {
  const owners = new Set();
  const oh = Number(ownerHwnd) || 0;
  if (oh && fn.IsWindow(oh)) owners.add(oh);
  for (const m of menus || []) {
    const h = Number(m && m.hwnd) || 0;
    if (!h || !fn.IsWindow(h)) continue;
    try {
      const own = fn.GetWindow(h, GW_OWNER);
      if (own && fn.IsWindow(own)) owners.add(own);
    } catch (e) {}
    try {
      if (m.cls === '#32768') {
        fn.PostMessageW(h, MN_CANCELMENUS, 0, 0);
        fn.PostMessageW(h, WM_CANCELMODE, 0, 0);
      } else {
        fn.PostMessageW(h, WM_CANCELMODE, 0, 0);
        fn.PostMessageW(h, WM_ACTIVATE, 0, 0);
        fn.PostMessageW(h, WM_KILLFOCUS, 0, 0);
        fn.PostMessageW(h, WM_KEYDOWN, 0x1b, 0);
        fn.PostMessageW(h, WM_KEYUP, 0x1b, 0);
      }
    } catch (e) {}
  }
  for (const own of owners) {
    try {
      fn.PostMessageW(own, WM_CANCELMODE, 0, 0);
      fn.PostMessageW(own, WM_NULL, 0, 0);
    } catch (e) {}
  }
}

function listVisiblePidWindows(targetPid) {
  const pid = Number(targetPid) || 0;
  if (!pid) return [];
  const hwnds = collectTopLevelHwnds();
  const out = [];
  for (const hwnd of hwnds) {
    try {
      if (!fn.IsWindowVisible(hwnd)) continue;
      if (fn.IsIconic(hwnd)) continue;
      if (getPid(hwnd) !== pid) continue;
      // Fast in-kernel rect check BEFORE cross-process DwmGetWindowAttribute(DWMWA_CLOAKED) ALPC!
      const rect = windowRect(hwnd);
      if (!rect || rect.right <= rect.left || rect.bottom <= rect.top) continue;
      if (isCloaked(hwnd)) continue;
      out.push({ hwnd, rect, cls: getClass(hwnd) });
    } catch (e) {}
  }
  return out;
}

// ---------- Real-Window Batch Tiling & Live 60fps DWM GPU Thumbnails (Stage Wall) ----------
const DWM_TNP_RECTDESTINATION = 0x00000001;
const DWM_TNP_RECTSOURCE = 0x00000002;
const DWM_TNP_OPACITY = 0x00000004;
const DWM_TNP_VISIBLE = 0x00000008;
const DWM_TNP_SOURCECLIENTAREAONLY = 0x00000010;

/**
 * Pack Win32 DWM_THUMBNAIL_PROPERTIES with exact #pragma pack(1) 45-byte ABI layout:
 * dwFlags(0..3), rcDestination(4..19), rcSource(20..35), opacity(36), fVisible(37..40), fSourceClientAreaOnly(41..44).
 */
function buildDwmThumbPropsBuffer(opts = {}) {
  const buf = Buffer.alloc(45);
  let flags = DWM_TNP_OPACITY | DWM_TNP_VISIBLE | DWM_TNP_SOURCECLIENTAREAONLY;
  if (opts.dest) {
    flags |= DWM_TNP_RECTDESTINATION;
    buf.writeInt32LE(Math.round(opts.dest.left || 0), 4);
    buf.writeInt32LE(Math.round(opts.dest.top || 0), 8);
    buf.writeInt32LE(Math.round(opts.dest.right || 0), 12);
    buf.writeInt32LE(Math.round(opts.dest.bottom || 0), 16);
  }
  if (opts.src) {
    flags |= DWM_TNP_RECTSOURCE;
    buf.writeInt32LE(Math.round(opts.src.left || 0), 20);
    buf.writeInt32LE(Math.round(opts.src.top || 0), 24);
    buf.writeInt32LE(Math.round(opts.src.right || 0), 28);
    buf.writeInt32LE(Math.round(opts.src.bottom || 0), 32);
  }
  const op = Math.max(0, Math.min(255, opts.opacity == null ? 255 : Math.round(opts.opacity)));
  buf.writeUInt32LE(flags, 0);
  buf.writeUInt8(op, 36);
  buf.writeInt32LE(opts.visible === false ? 0 : 1, 37);
  buf.writeInt32LE(opts.clientOnly ? 1 : 0, 41);
  return buf;
}

/**
 * Fit source window (srcW x srcH) inside destRect preserving aspect ratio, with optional scroll clipRect
 * that proportionally crops rcSource so DWM thumbnails never bleed past a scroll viewport!
 */
function fitThumbRect(destRect, srcW, srcH, clipRect = null) {
  if (!destRect || !(srcW > 0) || !(srcH > 0)) return null;
  const dw = Math.round(destRect.right - destRect.left);
  const dh = Math.round(destRect.bottom - destRect.top);
  if (dw < 4 || dh < 4) return null;
  const scale = Math.min(dw / srcW, dh / srcH);
  const fw = Math.max(1, Math.round(srcW * scale));
  const fh = Math.max(1, Math.round(srcH * scale));
  const fl = Math.round(destRect.left) + Math.floor((dw - fw) / 2);
  const ft = Math.round(destRect.top) + Math.floor((dh - fh) / 2);
  const fr = fl + fw;
  const fb = ft + fh;
  if (!clipRect) {
    return {
      dest: { left: fl, top: ft, right: fr, bottom: fb },
      src: { left: 0, top: 0, right: Math.round(srcW), bottom: Math.round(srcH) },
      clipped: false,
    };
  }
  const cl = Math.max(fl, Math.round(clipRect.left));
  const ct = Math.max(ft, Math.round(clipRect.top));
  const cr = Math.min(fr, Math.round(clipRect.right));
  const cb = Math.min(fb, Math.round(clipRect.bottom));
  if (cr - cl < 4 || cb - ct < 4) return null;
  const sl = Math.max(0, Math.min(srcW, Math.round(((cl - fl) / fw) * srcW)));
  const st = Math.max(0, Math.min(srcH, Math.round(((ct - ft) / fh) * srcH)));
  const sr = Math.max(sl + 1, Math.min(srcW, Math.round(((cr - fl) / fw) * srcW)));
  const sb = Math.max(st + 1, Math.min(srcH, Math.round(((cb - ft) / fh) * srcH)));
  return {
    dest: { left: cl, top: ct, right: cr, bottom: cb },
    src: { left: sl, top: st, right: sr, bottom: sb },
    clipped: cl !== fl || ct !== ft || cr !== fr || cb !== fb,
  };
}

/**
 * Mark a non-transparent Win32 window with WS_EX_LAYERED + LWA_ALPHA (e.g. 254/255 = 99.6% opaque):
 * Chromium's NativeWindowOcclusionTrackerWin explicitly ignores WS_EX_LAYERED windows, so Chrome /
 * Edge / Antigravity / Claude / VS Code / FlClash behind Stage Wall NEVER get occluded & keep
 * streaming live 60fps frames into DwmRegisterThumbnail!
 */
function enableNonOccludingLayered(hwnd, alpha = 254) {
  const h = Number(hwnd) || 0;
  if (!h || !fn.IsWindow(h)) return false;
  try {
    const cur = Number(fn.GetWindowLongPtrW(h, GWL_EXSTYLE));
    if ((cur & WS_EX_LAYERED) === 0) {
      fn.SetWindowLongPtrW(h, GWL_EXSTYLE, cur | WS_EX_LAYERED);
    }
    const a = Math.max(200, Math.min(254, Math.round(Number(alpha) || 254)));
    return Boolean(fn.SetLayeredWindowAttributes(h, 0, a, 0x02 /* LWA_ALPHA */));
  } catch (e) {
    return false;
  }
}

// Per-destination-HWND live DWM thumbnail registry with coalescing async updates & generation cancellation
const dwmThumbSessions = new Map(); // destHwnd -> Map(srcHwnd -> hThumb)
const dwmThumbSyncState = new Map(); // destHwnd -> { running, pending }
const dwmThumbGen = new Map(); // destHwnd -> monotonic generation (incremented on clear/supersede)

function nextDwmThumbGen(dest) {
  const n = (dwmThumbGen.get(dest) || 0) + 1;
  dwmThumbGen.set(dest, n);
  return n;
}

async function runDwmThumbSyncNow(destHwnd, slots, clipRect, myGen) {
  const dest = Number(destHwnd) || 0;
  if (!dest || !fn.IsWindow(dest)) {
    await clearDwmThumbnails(dest);
    return { activeHwnds: [], failedHwnds: [], stale: true };
  }
  if (myGen !== (dwmThumbGen.get(dest) || 0)) {
    return { activeHwnds: [], failedHwnds: [], stale: true };
  }
  if (stuckDwmCalls >= 1) {
    return { activeHwnds: [], failedHwnds: (slots || []).map((s) => Number(s && s.hwnd) || 0).filter(Boolean) };
  }
  let map = dwmThumbSessions.get(dest);
  if (!map) {
    map = new Map();
    dwmThumbSessions.set(dest, map);
  }
  const desired = new Map();
  for (const s of slots || []) {
    const candHwnd = Number(s && s.hwnd) || 0;
    if (!candHwnd || candHwnd === dest) continue;
    if (!fn.IsWindow(candHwnd) || !fn.IsWindowVisible(candHwnd) || fn.IsIconic(candHwnd)) continue;
    if (getPid(candHwnd) === process.pid) continue;
    desired.set(candHwnd, s);
  }
  // Unregister any thumbnail no longer needed
  for (const [staleHwnd, hThumb] of [...map.entries()]) {
    if (myGen !== (dwmThumbGen.get(dest) || 0)) {
      return { activeHwnds: [], failedHwnds: [], stale: true };
    }
    if (!desired.has(staleHwnd)) {
      map.delete(staleHwnd);
      try { await callAsyncTimeout(fn.DwmUnregisterThumbnail, 350, hThumb); } catch (e) {}
    }
  }
  const activeHwnds = [];
  const failedHwnds = [];
  const sourceSizes = {};
  for (const [targetHwnd, slot] of desired.entries()) {
    if (myGen !== (dwmThumbGen.get(dest) || 0)) {
      return { activeHwnds: [], failedHwnds: [], stale: true };
    }
    try {
      let hThumb = map.get(targetHwnd) || 0;
      if (!hThumb) {
        const outHandle = [0];
        const hrReg = await callAsyncTimeout(fn.DwmRegisterThumbnail, 400, dest, targetHwnd, outHandle);
        if (hrReg !== 0 || !outHandle[0]) {
          failedHwnds.push(targetHwnd);
          continue;
        }
        hThumb = outHandle[0];
        // If clearDwmThumbnails ran while DwmRegisterThumbnail was in flight, immediately unregister to prevent leaks!
        if (myGen !== (dwmThumbGen.get(dest) || 0)) {
          try { await callAsyncTimeout(fn.DwmUnregisterThumbnail, 350, hThumb); } catch (e) {}
          return { activeHwnds: [], failedHwnds: [], stale: true };
        }
        map.set(targetHwnd, hThumb);
      }
      const szBuf = Buffer.allocUnsafe(8);
      const hrSz = await callAsyncTimeout(fn.DwmQueryThumbnailSourceSize, 350, hThumb, szBuf);
      if (myGen !== (dwmThumbGen.get(dest) || 0)) {
        return { activeHwnds: [], failedHwnds: [], stale: true };
      }
      const srcW = hrSz === 0 ? szBuf.readInt32LE(0) : 0;
      const srcH = hrSz === 0 ? szBuf.readInt32LE(4) : 0;
      if (srcW < 4 || srcH < 4) {
        failedHwnds.push(targetHwnd);
        const hideBuf = buildDwmThumbPropsBuffer({ visible: false, opacity: 0 });
        await callAsyncTimeout(fn.DwmUpdateThumbnailProperties, 350, hThumb, hideBuf);
        continue;
      }
      sourceSizes[String(targetHwnd)] = { w: srcW, h: srcH };
      const fitted = fitThumbRect(slot, srcW, srcH, clipRect || null);
      if (!fitted) {
        const hideBuf = buildDwmThumbPropsBuffer({ visible: false, opacity: 0 });
        await callAsyncTimeout(fn.DwmUpdateThumbnailProperties, 350, hThumb, hideBuf);
        continue;
      }
      const propsBuf = buildDwmThumbPropsBuffer({
        dest: fitted.dest,
        src: fitted.src,
        opacity: slot.opacity == null ? 255 : slot.opacity,
        visible: true,
        clientOnly: false,
      });
      const hrUpd = await callAsyncTimeout(fn.DwmUpdateThumbnailProperties, 350, hThumb, propsBuf);
      if (hrUpd === 0) activeHwnds.push(targetHwnd);
      else failedHwnds.push(targetHwnd);
    } catch (e) {
      failedHwnds.push(targetHwnd);
    }
  }
  return { activeHwnds, failedHwnds, sourceSizes, stale: myGen !== (dwmThumbGen.get(dest) || 0) };
}

function syncDwmThumbnailsAsync(destHwnd, slots = [], clipRect = null) {
  const dest = Number(destHwnd) || 0;
  if (!dest) return Promise.resolve({ activeHwnds: [], failedHwnds: [] });
  const myGen = nextDwmThumbGen(dest);
  let st = dwmThumbSyncState.get(dest);
  if (!st) {
    st = { running: false, pending: null };
    dwmThumbSyncState.set(dest, st);
  }
  if (st.running) {
    st.pending = { slots, clipRect, gen: myGen };
    return Promise.resolve({ queued: true, activeHwnds: [], failedHwnds: [] });
  }
  st.running = true;
  return (async () => {
    let lastRes = { activeHwnds: [], failedHwnds: [] };
    try {
      lastRes = await runDwmThumbSyncNow(dest, slots, clipRect, myGen);
      while (st.pending) {
        const next = st.pending;
        st.pending = null;
        lastRes = await runDwmThumbSyncNow(dest, next.slots, next.clipRect, next.gen);
      }
    } finally {
      st.running = false;
    }
    return lastRes;
  })();
}

async function clearDwmThumbnails(destHwnd) {
  const dest = Number(destHwnd) || 0;
  if (!dest) return 0;
  // Bump generation FIRST so any in-flight runDwmThumbSyncNow aborts immediately & unregisters new handles!
  nextDwmThumbGen(dest);
  const st = dwmThumbSyncState.get(dest);
  if (st) st.pending = null;
  const map = dwmThumbSessions.get(dest);
  if (!map) return 0;
  dwmThumbSessions.delete(dest);
  let count = 0;
  for (const hThumb of map.values()) {
    try { await callAsyncTimeout(fn.DwmUnregisterThumbnail, 350, hThumb); count++; } catch (e) {}
  }
  return count;
}

function clearAllDwmThumbnails() {
  const tasks = [];
  for (const dest of [...dwmThumbSessions.keys()]) {
    tasks.push(clearDwmThumbnails(dest));
  }
  return Promise.all(tasks);
}

// ---------- In-Stage Interactive Window Docking, Z-Order Layering & Restore ----------
let stageDockEpoch = 0;
function invalidateStageDock() {
  stageDockEpoch++;
  return stageDockEpoch;
}
function getStageDockEpoch() {
  return stageDockEpoch;
}

/**
 * Snapshot a window's full desktop placement (including true rcNormalPosition via GetWindowPlacement)
 * before docking it into a Stage Workspace slot so multi-monitor / maximized / topmost state restores cleanly.
 */
function captureWindowPlacement(hwnd) {
  const h = Number(hwnd) || 0;
  if (!h || !fn.IsWindow(h)) return null;
  const rect = windowRect(h);
  let normalRect = null;
  try {
    const wpBuf = Buffer.alloc(44);
    wpBuf.writeUInt32LE(44, 0);
    if (fn.GetWindowPlacement(h, wpBuf)) {
      const nl = wpBuf.readInt32LE(28);
      const nt = wpBuf.readInt32LE(32);
      const nr = wpBuf.readInt32LE(36);
      const nb = wpBuf.readInt32LE(40);
      if ((nr - nl) >= 120 && (nb - nt) >= 80 && nl > -16000 && nt > -16000) {
        normalRect = { x: nl, y: nt, width: nr - nl, height: nb - nt };
      }
    }
  } catch (e) {}
  if (!rect && !normalRect) return null;
  const fallbackRect = rect || { left: normalRect.x, top: normalRect.y, right: normalRect.x + normalRect.width, bottom: normalRect.y + normalRect.height };
  return {
    hwnd: h,
    x: fallbackRect.left,
    y: fallbackRect.top,
    width: Math.max(160, fallbackRect.right - fallbackRect.left),
    height: Math.max(120, fallbackRect.bottom - fallbackRect.top),
    normalRect,
    wasMaximized: Boolean(fn.IsZoomed(h)),
    wasMinimized: Boolean(fn.IsIconic(h)),
    wasTopMost: isTopMost(h),
  };
}

/**
 * Find the deepest (lowest in Z-order) window among frontHwnds so placing backHwnd
 * right behind it guarantees ALL docked real windows stay visible above backHwnd!
 */
function findLowestZWindow(frontHwnds = []) {
  const validList = (Array.isArray(frontHwnds) ? frontHwnds : [frontHwnds])
    .map((x) => Number(x) || 0)
    .filter((h) => h && fn.IsWindow(h) && fn.IsWindowVisible(h));
  if (!validList.length) return 0;
  if (validList.length === 1) return validList[0];
  const frontSet = new Set(validList);
  let lowest = validList[validList.length - 1];
  try {
    let cur = Number(fn.GetWindow(validList[0], 0)) || 0; // GW_HWNDFIRST
    let steps = 0;
    while (cur && steps++ < 400) {
      if (frontSet.has(cur)) lowest = cur;
      cur = Number(fn.GetWindow(cur, 2)) || 0; // GW_HWNDNEXT
    }
  } catch (e) {}
  return lowest;
}

/**
 * Place backHwnd (e.g. stageWallWin) directly behind ALL frontHwnds in normal Z-order
 * so the docked real windows AND all their child popups/menus/image viewers float
 * naturally IN FRONT OF stageWallWin while stageWallWin covers inactive desktop apps!
 */
function placeWindowBehind(backHwnd, frontHwnds = []) {
  const back = Number(backHwnd) || 0;
  if (!back || !fn.IsWindow(back)) return false;
  const fronts = (Array.isArray(frontHwnds) ? frontHwnds : [frontHwnds])
    .map((x) => Number(x) || 0)
    .filter((h) => h && h !== back && fn.IsWindow(h) && fn.IsWindowVisible(h));
  if (!fronts.length) return false;
  const SWP_NOSIZE = 0x0001, SWP_NOMOVE = 0x0002, SWP_NOACTIVATE = 0x0010, SWP_ASYNCWINDOWPOS = 0x4000;
  enqueueUiOp(async () => {
    if (!fn.IsWindow(back)) return;
    const anchor = findLowestZWindow(fronts);
    if (!anchor || anchor === back || !fn.IsWindow(anchor)) return;
    await callAsyncTimeout(fn.SetWindowPos, 500, back, anchor, 0, 0, 0, 0,
      SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS);
  });
  return true;
}

/**
 * Dock one or more REAL native windows into exact physical Stage slot rectangles right above stageHwnd
 * so the user operates them directly inside the Stage Workspace! Returns { dockedHwnds, failedHwnds }.
 */
async function dockWindowsInStage(stageHwnd, specs = [], focusHwnd = 0, expectedEpoch = null) {
  const stage = Number(stageHwnd) || 0;
  const myEpoch = expectedEpoch == null ? stageDockEpoch : Number(expectedEpoch);
  const valid = [];
  for (const sp of specs || []) {
    const hwnd = Number(sp && sp.hwnd) || 0;
    const rect = sp && sp.rect;
    if (!hwnd || !rect || !fn.IsWindow(hwnd)) continue;
    if (getPid(hwnd) === process.pid) continue;
    valid.push({ hwnd, rect });
  }
  if (!valid.length) return { dockedHwnds: [], failedHwnds: [] };

  let needsRestoreBeat = false;
  for (const restoreCand of valid) {
    if (fn.IsIconic(restoreCand.hwnd) || fn.IsZoomed(restoreCand.hwnd)) {
      fn.ShowWindowAsync(restoreCand.hwnd, SW_RESTORE);
      needsRestoreBeat = true;
    }
  }

  const dockedHwnds = [];
  const failedHwnds = [];
  const SWP_NOZORDER = 0x0004, SWP_NOACTIVATE = 0x0010, SWP_NOSIZE = 0x0001, SWP_NOMOVE = 0x0002, SWP_ASYNCWINDOWPOS = 0x4000;
  const HWND_NOTOPMOST = -2;

  await enqueueUiOp(async () => {
    if (myEpoch !== stageDockEpoch) return;
    if (needsRestoreBeat) await new Promise((r) => setTimeout(r, 70));
    if (myEpoch !== stageDockEpoch) return;
    // Ensure stageWallWin is normal Z-order (HWND_NOTOPMOST) so real windows & popups float above it!
    if (stage && fn.IsWindow(stage)) {
      await callAsyncTimeout(fn.SetWindowPos, 500, stage, HWND_NOTOPMOST, 0, 0, 0, 0,
        SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS);
    }

    for (const dockItem of valid) {
      if (myEpoch !== stageDockEpoch) return;
      if (!fn.IsWindow(dockItem.hwnd)) {
        failedHwnds.push(dockItem.hwnd);
        continue;
      }
      const wr = windowRect(dockItem.hwnd);
      let padL = 0, padT = 0, padR = 0, padB = 0;
      if (wr && stuckDwmCalls < 1) {
        const er = extendedBounds(dockItem.hwnd);
        if (er && Math.abs(er.left - wr.left) <= 24 && Math.abs(wr.right - er.right) <= 24) {
          padL = Math.max(0, er.left - wr.left);
          padT = Math.max(0, er.top - wr.top);
          padR = Math.max(0, wr.right - er.right);
          padB = Math.max(0, wr.bottom - er.bottom);
        }
      }
      const x = Math.round(dockItem.rect.x - padL);
      const y = Math.round(dockItem.rect.y - padT);
      const w = Math.max(220, Math.round(dockItem.rect.width + padL + padR));
      const h = Math.max(160, Math.round(dockItem.rect.height + padT + padB));
      const ok = await callAsyncTimeout(fn.SetWindowPos, 650, dockItem.hwnd, 0, x, y, w, h,
        SWP_NOZORDER | SWP_NOACTIVATE);
      if (ok) dockedHwnds.push(dockItem.hwnd);
      else failedHwnds.push(dockItem.hwnd);
    }

    if (myEpoch !== stageDockEpoch) return;
    // Bring docked real windows in front, then tuck stageWallWin right behind the lowest docked window
    for (let i = dockedHwnds.length - 1; i >= 0; i--) {
      const raiseH = dockedHwnds[i];
      if (!fn.IsWindow(raiseH) || fn.IsHungAppWindow(raiseH)) continue;
      await callAsyncTimeout(fn.BringWindowToTop, 450, raiseH);
    }
    const primary = (focusHwnd && dockedHwnds.includes(Number(focusHwnd))) ? Number(focusHwnd) : dockedHwnds[0];
    if (primary && fn.IsWindow(primary) && !fn.IsHungAppWindow(primary)) {
      await callAsyncTimeout(fn.AllowSetForegroundWindow, 450, 0xffffffff);
      await callAsyncTimeout(fn.SetForegroundWindow, 600, primary);
    }
    if (stage && fn.IsWindow(stage) && dockedHwnds.length) {
      const anchor = findLowestZWindow(dockedHwnds);
      if (anchor && anchor !== stage && fn.IsWindow(anchor)) {
        await callAsyncTimeout(fn.SetWindowPos, 500, stage, anchor, 0, 0, 0, 0,
          SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS);
      }
    }
  });

  return { dockedHwnds, failedHwnds, cancelled: myEpoch !== stageDockEpoch };
}

/**
 * Restore windows previously docked inside Stage back to their exact original desktop positions,
 * monitor/normal bounds, maximized/minimized state, and topmost Z-order flag.
 */
function restoreWindowPlacements(placements = [], skipMinimizeHwnd = 0) {
  const skipH = Number(skipMinimizeHwnd) || 0;
  const list = (Array.isArray(placements) ? placements : []).filter((p) => p && p.hwnd && fn.IsWindow(p.hwnd));
  if (!list.length) return 0;
  const SWP_NOZORDER = 0x0004, SWP_NOACTIVATE = 0x0010, SWP_NOSIZE = 0x0001, SWP_NOMOVE = 0x0002, SWP_ASYNCWINDOWPOS = 0x4000;
  const HWND_TOPMOST = -1, HWND_NOTOPMOST = -2;
  const SW_MAXIMIZE = 3;
  enqueueUiOp(async () => {
    for (const p of list) {
      if (!fn.IsWindow(p.hwnd)) continue;
      // Restore normal bounds first (preserves original monitor & un-maximized size even for maximized windows!)
      const nr = p.normalRect || (p.x > -16000 && p.y > -16000 ? { x: p.x, y: p.y, width: p.width, height: p.height } : null);
      if (p.wasMinimized && Number(p.hwnd) !== skipH) {
        if (nr) {
          await callAsyncTimeout(fn.SetWindowPos, 500, p.hwnd, 0,
            Math.round(nr.x), Math.round(nr.y), Math.max(160, Math.round(nr.width)), Math.max(120, Math.round(nr.height)),
            SWP_NOZORDER | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS);
        }
        fn.PostMessageW(p.hwnd, WM_SYSCOMMAND, SC_MINIMIZE, 0);
        continue;
      }
      if (nr) {
        await callAsyncTimeout(fn.SetWindowPos, 600, p.hwnd, 0,
          Math.round(nr.x), Math.round(nr.y), Math.max(160, Math.round(nr.width)), Math.max(120, Math.round(nr.height)),
          SWP_NOZORDER | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS);
      }
      if (p.wasMaximized) {
        fn.ShowWindowAsync(p.hwnd, SW_MAXIMIZE);
      }
      // Restore original topmost state cleanly
      if (typeof p.wasTopMost === 'boolean') {
        const curTop = isTopMost(p.hwnd);
        if (curTop !== p.wasTopMost) {
          await callAsyncTimeout(fn.SetWindowPos, 450, p.hwnd, p.wasTopMost ? HWND_TOPMOST : HWND_NOTOPMOST, 0, 0, 0, 0,
            SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS);
        }
      }
    }
  });
  return list.length;
}

/**
 * Tile multiple real native Windows apps cleanly across physical workArea rects
 * (with Win10/11 DWM invisible-border compensation, restore from minimized/maximized, and zero overlay occlusion!).
 */
function tileWindows(specs = []) {
  const valid = [];
  for (const sp of specs || []) {
    const hwnd = Number(sp && sp.hwnd) || 0;
    const rect = sp && sp.rect;
    if (!hwnd || !rect || !fn.IsWindow(hwnd)) continue;
    if (getPid(hwnd) === process.pid) continue;
    valid.push({ hwnd, rect });
  }
  if (!valid.length) return 0;
  for (const item of valid) {
    if (fn.IsIconic(item.hwnd) || fn.IsZoomed(item.hwnd)) {
      fn.ShowWindowAsync(item.hwnd, SW_RESTORE);
    }
  }
  const SWP_NOZORDER = 0x0004, SWP_NOACTIVATE = 0x0010, SWP_ASYNCWINDOWPOS = 0x4000;
  enqueueUiOp(async () => {
    // Allow restored windows a short beat so DWM reports accurate restored frame bounds
    await new Promise((r) => setTimeout(r, 45));
    for (const item of valid) {
      if (!fn.IsWindow(item.hwnd)) continue;
      const wr = windowRect(item.hwnd);
      let padL = 0, padT = 0, padR = 0, padB = 0;
      if (wr && stuckDwmCalls < 1) {
        const er = extendedBounds(item.hwnd);
        if (er && Math.abs(er.left - wr.left) <= 24 && Math.abs(wr.right - er.right) <= 24) {
          padL = Math.max(0, er.left - wr.left);
          padT = Math.max(0, er.top - wr.top);
          padR = Math.max(0, wr.right - er.right);
          padB = Math.max(0, wr.bottom - er.bottom);
        }
      }
      const x = Math.round(item.rect.x - padL);
      const y = Math.round(item.rect.y - padT);
      const w = Math.max(160, Math.round(item.rect.width + padL + padR));
      const h = Math.max(120, Math.round(item.rect.height + padT + padB));
      await callAsyncTimeout(fn.SetWindowPos, 700, item.hwnd, 0, x, y, w, h,
        SWP_NOZORDER | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS);
    }
    // Raise tiled windows in reverse order so item[0] (primary) sits focused at the very top
    for (let i = valid.length - 1; i >= 0; i--) {
      const h = valid[i].hwnd;
      if (!fn.IsWindow(h) || fn.IsHungAppWindow(h)) continue;
      await callAsyncTimeout(fn.BringWindowToTop, 450, h);
    }
    if (valid[0] && fn.IsWindow(valid[0].hwnd) && !fn.IsHungAppWindow(valid[0].hwnd)) {
      await callAsyncTimeout(fn.AllowSetForegroundWindow, 450, 0xffffffff);
      await callAsyncTimeout(fn.SetForegroundWindow, 600, valid[0].hwnd);
    }
  });
  return valid.length;
}

module.exports = {
  fn, VK, getPid, listAppWindows, listAppWindowsAsync, isCloakedAsync, foregroundHwnd, foreground, forceForeground, minimize, closeWindow, toggleMaximize, windowRect,
  extendedBounds, getProcessPath, getClass, sendKeys, winKey, appBarSet, appBarRemove, appBarRemoveAll, resetAppBars, appBarList,
  getTaskbarAutoHide, getTaskbarAutoHideAsync, setTaskbarAutoHide, setTaskbarVisible, isTaskbarVisible, hasTaskbarWindow, taskbarRect,
  desktopIconsVisible, setDesktopIcons, broadcastSetting, setWallpaper, getWallpaper, setBlur, setDarkTitleBar,
  getBatteryStatus, refreshBatteryStatusAsync, getPrimaryMonitorInfo, isRectSmallerThanMonitor, evaluateFullscreenState,
  inspectFullscreenCandidate, findFullscreenWindowOnPrimary, isWindowFullscreen, isWindowOnPrimaryMonitor, inspectPrimaryWindowCoverage,
  APPBAR_CALLBACK_MSG, ABN_POSCHANGED, ABN_FULLSCREENAPP,
  getNativePopupMenuRect, getNativePopupMenus, pollMouseButtons,
  handoffForegroundToTrayOwner, dismissNativeMenus, listVisiblePidWindows, flushNativeOps,
  recycleBinCount, recycleBinCountAsync, emptyRecycleBin, sleep, hwndOf, setExactBounds, keepOnTop, isIconic, isTopMost, isWindowBuried, isWindowBuriedAsync, getCursorPos, sendToBottom,
  snapWindow, tileWindows, captureWindowPlacement, placeWindowBehind, dockWindowsInStage, restoreWindowPlacements, invalidateStageDock, getStageDockEpoch, toggleWindowPinTop, sampleScreenColor, applyNightShift, setSoftBrightness, getSoftBrightness,
  restoreGammaRamp, getClipboardSeq, trimProcessMemory, pruneNativeCaches, queryUserNotificationState,
  buildDwmThumbPropsBuffer, fitThumbRect, enableNonOccludingLayered, syncDwmThumbnailsAsync, clearDwmThumbnails, clearAllDwmThumbnails,
  setDiagnosticHandler, getStuckShellCount, getStuckDwmCount, SW_RESTORE, SW_SHOW,
};

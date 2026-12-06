'use strict';
const os = require('os');
const fs = require('fs');
const path = require('path');
const { execFile, spawn } = require('child_process');
const { app } = require('electron');
const native = require('./native');

const PERSONALIZE_KEY = 'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize';

function regReadDword(key, name) {
  return new Promise((resolve) => {
    execFile('reg.exe', ['query', key, '/v', name], { windowsHide: true, timeout: 5000 }, (err, stdout) => {
      if (err || !stdout) return resolve(null);
      const m = /REG_DWORD\s+0x([0-9a-f]+)/i.exec(stdout);
      resolve(m ? parseInt(m[1], 16) : null);
    });
  });
}

function regWriteDword(key, name, val) {
  return new Promise((resolve) => {
    execFile('reg.exe', ['add', key, '/v', name, '/t', 'REG_DWORD', '/d', String(val ? 1 : 0), '/f'],
      { windowsHide: true, timeout: 5000 }, (err) => resolve(!err));
  });
}

let cachedWinTheme = null;
let cachedWinThemeAt = 0;
let themeInFlight = null;

function invalidateThemeCache() {
  cachedWinTheme = null;
  cachedWinThemeAt = 0;
}

// Single reg.exe call + 15s TTL cache + single-flight dedup (eliminates duplicate reg.exe spawns!)
async function getWindowsTheme(force = false) {
  const now = Date.now();
  if (!force && cachedWinTheme && now - cachedWinThemeAt < 15000) return cachedWinTheme;
  if (!force && themeInFlight) return themeInFlight;
  const req = new Promise((resolve) => {
    execFile('reg.exe', ['query', PERSONALIZE_KEY], { windowsHide: true, timeout: 5000 }, (err, stdout) => {
      if (err || !stdout) return resolve({ dark: false, appsLight: true, sysLight: true, transparency: true });
      const readVal = (name) => {
        const re = new RegExp(name + '\\s+REG_DWORD\\s+0x([0-9a-f]+)', 'i');
        const m = re.exec(stdout);
        return m ? parseInt(m[1], 16) : null;
      };
      const appsLight = readVal('AppsUseLightTheme');
      const sysLight = readVal('SystemUsesLightTheme');
      const transparency = readVal('EnableTransparency');
      resolve({
        dark: appsLight === 0,
        appsLight: appsLight !== 0,
        sysLight: sysLight !== 0,
        transparency: transparency !== 0,
      });
    });
  });
  themeInFlight = req;
  const res = await req;
  if (themeInFlight === req) themeInFlight = null;
  cachedWinTheme = res;
  cachedWinThemeAt = Date.now();
  return res;
}

async function setWindowsDarkMode(dark) {
  const v = dark ? 0 : 1;
  await regWriteDword(PERSONALIZE_KEY, 'AppsUseLightTheme', v);
  await regWriteDword(PERSONALIZE_KEY, 'SystemUsesLightTheme', v);
  invalidateThemeCache();
  native.broadcastSetting('ImmersiveColorSet');
}

async function setWindowsTransparency(on) {
  await regWriteDword(PERSONALIZE_KEY, 'EnableTransparency', on ? 1 : 0);
  invalidateThemeCache();
  native.broadcastSetting('ImmersiveColorSet');
}

// ---------- CPU / RAM / Network / Battery telemetry ----------
let prevCpu = null;
function sampleCpu() {
  const cpus = os.cpus();
  let idle = 0, total = 0;
  for (const c of cpus) {
    idle += c.times.idle;
    total += c.times.user + c.times.nice + c.times.sys + c.times.irq + c.times.idle;
  }
  let pct = 0;
  if (prevCpu && total > prevCpu.total) {
    pct = Math.round((1 - (idle - prevCpu.idle) / (total - prevCpu.total)) * 100);
  }
  prevCpu = { idle, total };
  return Math.max(0, Math.min(100, pct));
}

const VIRTUAL_NET = /(vethernet|wsl|vmware|virtualbox|vbox|loopback|hyper-v|tap-|tun|wireguard|tailscale|zerotier|docker|clash|mihomo|sing-box|teredo|isatap)/i;

function getNetworkStatus() {
  const nets = os.networkInterfaces();
  let wifi = false, eth = false;
  for (const [name, list] of Object.entries(nets)) {
    if (VIRTUAL_NET.test(name)) continue;
    for (const a of list || []) {
      if (a.internal || a.family !== 'IPv4' || a.address.startsWith('169.254.')) continue;
      if (/wi-?fi|wlan|wireless|无线/i.test(name)) wifi = true;
      else eth = true;
    }
  }
  return { online: wifi || eth, type: wifi ? 'wifi' : (eth ? 'ethernet' : 'offline') };
}

// Shared 900ms telemetry snapshot so MenuBar, Widgets & Control Center all read accurate CPU% without stepping on prevCpu!
let cachedStats = null;
let cachedStatsAt = 0;
let cachedNet = { online: true, type: 'ethernet' };
let cachedNetAt = 0;
let phaseRunnerFn = null;

function setPhaseRunner(fn) {
  phaseRunnerFn = typeof fn === 'function' ? fn : null;
}

function getSystemStats(force = false) {
  const now = Date.now();
  if (!force && cachedStats && now - cachedStatsAt < 900) return cachedStats;
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const memPct = Math.round(((totalMem - freeMem) / totalMem) * 100);
  if (force || now - cachedNetAt >= 20000) {
    cachedNet = phaseRunnerFn ? phaseRunnerFn('netInterfaces', getNetworkStatus) : getNetworkStatus();
    cachedNetAt = now;
  }
  cachedStats = {
    cpu: sampleCpu(),
    mem: memPct,
    memUsedGB: ((totalMem - freeMem) / 1073741824).toFixed(1),
    memTotalGB: (totalMem / 1073741824).toFixed(0),
    battery: native.getBatteryStatus(),
    network: cachedNet,
  };
  cachedStatsAt = now;
  return cachedStats;
}

// ---------- Taskbar mode, Session state & Original state snapshot ----------
function parseInheritedTaskbarArgs(argv = process.argv) {
  const args = Array.isArray(argv) ? argv : [];
  if (!args.includes('--macdesk-relaunch')) return {};
  let inheritedAutoHide;
  let inheritedVisible;
  for (const a of args) {
    if (typeof a !== 'string') continue;
    if (a.startsWith('--macdesk-session-autohide=')) {
      const v = a.slice('--macdesk-session-autohide='.length);
      if (v === '1' || v === 'true') inheritedAutoHide = true;
      else if (v === '0' || v === 'false') inheritedAutoHide = false;
    } else if (a.startsWith('--macdesk-session-visible=')) {
      const v = a.slice('--macdesk-session-visible='.length);
      if (v === '1' || v === 'true') inheritedVisible = true;
      else if (v === '0' || v === 'false') inheritedVisible = false;
    }
  }
  return { inheritedAutoHide, inheritedVisible };
}

function createTaskbarSessionController(opts = {}) {
  const nativeApi = opts.nativeApi || native;
  let sessionState = null;
  let touched = false;

  function readLiveVisible() {
    if (typeof nativeApi.hasTaskbarWindow === 'function' && !nativeApi.hasTaskbarWindow()) {
      return true;
    }
    return typeof nativeApi.isTaskbarVisible === 'function' ? Boolean(nativeApi.isTaskbarVisible()) : true;
  }

  async function captureSessionTaskbar(capOpts = {}) {
    if (sessionState && !capOpts.force) return { ...sessionState };
    const autoHide = typeof capOpts.inheritedAutoHide === 'boolean'
      ? capOpts.inheritedAutoHide
      : Boolean(await nativeApi.getTaskbarAutoHideAsync());
    const visible = typeof capOpts.inheritedVisible === 'boolean'
      ? capOpts.inheritedVisible
      : readLiveVisible();
    sessionState = { autoHide, visible };
    return { ...sessionState };
  }

  function ensureCapturedSync() {
    if (sessionState) return sessionState;
    if (typeof nativeApi.getTaskbarAutoHide === 'function') {
      sessionState = {
        autoHide: Boolean(nativeApi.getTaskbarAutoHide()),
        visible: readLiveVisible(),
      };
    }
    return sessionState;
  }

  function getSessionTaskbar() {
    return sessionState ? { ...sessionState } : null;
  }

  function applyTaskbarMode(mode) {
    ensureCapturedSync();
    touched = true;
    if (mode === 'hidden') {
      nativeApi.setTaskbarVisible(false);
      nativeApi.setTaskbarAutoHide(true);
    } else if (mode === 'autohide') {
      nativeApi.setTaskbarVisible(true);
      nativeApi.setTaskbarAutoHide(true);
    } else {
      nativeApi.setTaskbarVisible(true);
      nativeApi.setTaskbarAutoHide(false);
    }
  }

  function restoreSessionTaskbar(fallbackOrig = null, immediate = true) {
    const snap = sessionState || (fallbackOrig ? {
      autoHide: Boolean(fallbackOrig.taskbarAutoHide),
      visible: fallbackOrig.taskbarVisible !== false,
    } : null);
    if (!snap) {
      if (touched) {
        nativeApi.setTaskbarVisible(true);
        nativeApi.setTaskbarAutoHide(false, immediate);
      }
      return false;
    }
    nativeApi.setTaskbarVisible(snap.visible !== false);
    nativeApi.setTaskbarAutoHide(Boolean(snap.autoHide), immediate);
    return true;
  }

  function syncSessionAfterRestoreOriginal(orig) {
    sessionState = {
      autoHide: Boolean(orig && orig.taskbarAutoHide),
      visible: orig ? orig.taskbarVisible !== false : true,
    };
    return { ...sessionState };
  }

  function buildCrashGuardPayload({ mode, resetGamma = false, appbars = [], fallbackOrig = null } = {}) {
    const snap = sessionState || (fallbackOrig ? {
      autoHide: Boolean(fallbackOrig.taskbarAutoHide),
      visible: fallbackOrig.taskbarVisible !== false,
    } : null);
    const autoHide = snap ? (snap.autoHide ? 1 : 0) : (mode && mode !== 'normal' ? 0 : null);
    const showTaskbar = Boolean(mode === 'hidden' || (snap ? snap.visible !== false : false));
    return {
      showTaskbar,
      autoHide,
      resetGamma: Boolean(resetGamma),
      appbars: Array.isArray(appbars) ? appbars : [],
    };
  }

  function buildRelaunchTaskbarArgs(baseArgs = []) {
    const clean = (Array.isArray(baseArgs) ? baseArgs : []).filter((a) => (
      typeof a === 'string'
      && a !== '--macdesk-relaunch'
      && !a.startsWith('--macdesk-session-autohide=')
      && !a.startsWith('--macdesk-session-visible=')
    ));
    clean.push('--macdesk-relaunch');
    if (sessionState) {
      clean.push(`--macdesk-session-autohide=${sessionState.autoHide ? 1 : 0}`);
      clean.push(`--macdesk-session-visible=${sessionState.visible !== false ? 1 : 0}`);
    }
    return clean;
  }

  return {
    captureSessionTaskbar,
    getSessionTaskbar,
    applyTaskbarMode,
    restoreSessionTaskbar,
    syncSessionAfterRestoreOriginal,
    buildCrashGuardPayload,
    buildRelaunchTaskbarArgs,
  };
}

const defaultTaskbarSession = createTaskbarSessionController();

async function captureOriginalState() {
  const [theme, taskbarAutoHide] = await Promise.all([getWindowsTheme(), native.getTaskbarAutoHideAsync()]);
  return {
    taskbarAutoHide,
    taskbarVisible: native.isTaskbarVisible(),
    desktopIcons: native.desktopIconsVisible(),
    wallpaper: native.getWallpaper(),
    appsLight: theme.appsLight,
    sysLight: theme.sysLight,
    transparency: theme.transparency,
  };
}

function applyTaskbarMode(mode) {
  return defaultTaskbarSession.applyTaskbarMode(mode);
}

async function restoreOriginalState(orig) {
  native.appBarRemoveAll(true);
  native.setTaskbarVisible(true);
  if (!orig) {
    native.setTaskbarAutoHide(false, true);
    native.setDesktopIcons(true);
    return;
  }
  native.setTaskbarAutoHide(Boolean(orig.taskbarAutoHide), true);
  native.setDesktopIcons(orig.desktopIcons !== false);
  if (orig.wallpaper && fs.existsSync(orig.wallpaper)) {
    native.setWallpaper(orig.wallpaper);
  }
  await regWriteDword(PERSONALIZE_KEY, 'AppsUseLightTheme', orig.appsLight ? 1 : 0);
  await regWriteDword(PERSONALIZE_KEY, 'SystemUsesLightTheme', orig.sysLight ? 1 : 0);
  await regWriteDword(PERSONALIZE_KEY, 'EnableTransparency', orig.transparency ? 1 : 0);
  invalidateThemeCache();
  native.broadcastSetting('ImmersiveColorSet');
}

// ---------- Default Dock pins discovery ----------
function discoverDefaultPins() {
  const winDir = process.env.SystemRoot || 'C:\\Windows';
  const pf = process.env.ProgramFiles || 'C:\\Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const localApp = process.env.LOCALAPPDATA || '';
  const candidates = [
    {
      name: 'Microsoft Edge',
      paths: [
        path.join(pf86, 'Microsoft\\Edge\\Application\\msedge.exe'),
        path.join(pf, 'Microsoft\\Edge\\Application\\msedge.exe'),
      ],
    },
    {
      name: 'Google Chrome',
      paths: [
        path.join(pf, 'Google\\Chrome\\Application\\chrome.exe'),
        path.join(pf86, 'Google\\Chrome\\Application\\chrome.exe'),
        path.join(localApp, 'Google\\Chrome\\Application\\chrome.exe'),
      ],
    },
    {
      name: 'Visual Studio Code',
      paths: [
        path.join(localApp, 'Programs\\Microsoft VS Code\\Code.exe'),
        path.join(pf, 'Microsoft VS Code\\Code.exe'),
      ],
    },
    {
      name: '微信',
      paths: [
        path.join(pf, 'Tencent\\WeChat\\WeChat.exe'),
        path.join(pf86, 'Tencent\\WeChat\\WeChat.exe'),
        'D:\\Program Files\\Tencent\\WeChat\\WeChat.exe',
      ],
    },
    {
      name: '终端',
      matchExes: ['wt.exe', 'windowsterminal.exe', 'powershell.exe', 'pwsh.exe', 'cmd.exe'],
      paths: [
        path.join(localApp, 'Microsoft\\WindowsApps\\wt.exe'),
        path.join(winDir, 'System32\\WindowsPowerShell\\v1.0\\powershell.exe'),
      ],
    },
    {
      name: '记事本',
      matchExes: ['notepad.exe'],
      paths: [path.join(winDir, 'notepad.exe')],
    },
    {
      name: '计算器',
      appId: 'Microsoft.WindowsCalculator_8wekyb3d8bbwe!App',
      matchExes: ['calc.exe', 'calculator.exe', 'calculatorapp.exe'],
      paths: [path.join(winDir, 'System32\\calc.exe')],
    },
    {
      name: '画图',
      matchExes: ['mspaint.exe'],
      paths: [path.join(winDir, 'System32\\mspaint.exe')],
    },
    {
      name: '系统设置',
      uri: 'ms-settings:',
      matchExes: ['systemsettings.exe'],
      iconKey: 'shell:AppsFolder\\windows.immersivecontrolpanel_cw5n1h2txyewy!microsoft.windows.immersivecontrolpanel',
      paths: [],
    },
  ];

  const pins = [];
  for (const c of candidates) {
    if (c.uri) {
      pins.push({ id: 'pin-' + pins.length, name: c.name, uri: c.uri, iconKey: c.iconKey, matchExes: c.matchExes || [] });
      continue;
    }
    const found = c.paths.find((p) => p && fs.existsSync(p));
    if (found) {
      pins.push({
        id: 'pin-' + pins.length,
        name: c.name,
        path: found,
        appId: c.appId || null,
        matchExes: c.matchExes || [],
        iconKey: c.appId ? 'shell:AppsFolder\\' + c.appId : found,
      });
    }
  }
  return pins;
}

// ---------- Wallpaper storage ----------
function wallpaperDir() {
  const d = path.join(app.getPath('userData'), 'wallpapers');
  fs.mkdirSync(d, { recursive: true });
  return d;
}

async function saveAndApplyWallpaper(id, dataUrl, apply = true) {
  const safeId = String(id || 'wallpaper').replace(/[^a-zA-Z0-9._-]/g, '_');
  const isJpeg = /^data:image\/jpe?g;base64,/i.test(dataUrl);
  const base64 = String(dataUrl || '').replace(/^data:image\/[a-z0-9.+-]+;base64,/i, '');
  const file = path.join(wallpaperDir(), `${safeId}.${isJpeg ? 'jpg' : 'png'}`);
  await fs.promises.writeFile(file, Buffer.from(base64, 'base64'));
  const ok = apply ? native.setWallpaper(file) : true;
  return { ok, file };
}

// ---------- Recent Downloads for Dock Stack (fully async, zero main-thread stutter, handles >260 files) ----------
async function getRecentDownloads(limit = 16) {
  const dir = app.getPath('downloads');
  try {
    const rawEntries = await fs.promises.readdir(dir, { withFileTypes: true });
    const filtered = rawEntries.filter((e) => !e.name.startsWith('.') && e.name.toLowerCase() !== 'desktop.ini');
    const items = new Array(filtered.length);
    let cursor = 0;
    const workerCount = Math.min(12, Math.max(1, filtered.length));
    await Promise.all(Array.from({ length: workerCount }, async () => {
      while (cursor < filtered.length) {
        const idx = cursor++;
        const e = filtered[idx];
        const full = path.join(dir, e.name);
        let mtime = 0, size = 0;
        try {
          const st = await fs.promises.stat(full);
          mtime = st.mtimeMs;
          size = st.size;
        } catch (err) {}
        items[idx] = { name: e.name, path: full, isDir: e.isDirectory(), mtime, size };
      }
    }));
    items.sort((a, b) => b.mtime - a.mtime);
    return { dir, items: items.slice(0, limit) };
  } catch (e) {
    return { dir, items: [] };
  }
}

// ---------- Mature Ecosystem Companion Tools (verified winget IDs) ----------
const ECOSYSTEM_TOOLS = [
  {
    id: 'CharlesMilette.TranslucentTB',
    name: 'TranslucentTB',
    category: '任务栏透明',
    desc: '经典开源工具，可将 Windows 任务栏设为完全透明、亚克力磨砂或动态自适应。',
    url: 'https://github.com/TranslucentTB/TranslucentTB',
  },
  {
    id: 'QL-Win.QuickLook',
    name: 'QuickLook',
    category: '空格预览',
    desc: '还原 macOS 最受欢迎的空格键预览：在资源管理器选中图片、PDF、视频、代码按空格即看。',
    url: 'https://github.com/QL-Win/QuickLook',
  },
  {
    id: 'Flow-Launcher.Flow-Launcher',
    name: 'Flow Launcher',
    category: '增强启动器',
    desc: '类 Alfred/Raycast 的开源效率启动器，支持 Everything 毫秒级全盘文件搜索和丰富插件。',
    url: 'https://www.flowlauncher.com/',
  },
  {
    id: 'Microsoft.PowerToys',
    name: 'Microsoft PowerToys',
    category: '效率套件',
    desc: '微软官方工具箱，包含 FancyZones 智能分屏、取色器、批量重命名与置顶窗口。',
    url: 'https://github.com/microsoft/PowerToys',
  },
  {
    id: 'rocksdanister.LivelyWallpaper',
    name: 'Lively Wallpaper',
    category: '动态壁纸',
    desc: '开源免费的动态壁纸引擎，支持 macOS 航拍风景视频与交互式网页壁纸，全屏自动暂停省资源。',
    url: 'https://github.com/rocksdanister/lively',
  },
  {
    id: 'RamenSoftware.Windhawk',
    name: 'Windhawk',
    category: '深度定制',
    desc: 'Windows 界面定制模块市场，支持任务栏样式、开始菜单美化、窗口圆角等海量开源 Mod。',
    url: 'https://windhawk.net/',
  },
  {
    id: 'File-New-Project.EarTrumpet',
    name: 'EarTrumpet',
    category: '音频控制',
    desc: '比原生更优雅的托盘音量面板，支持独立调节每个应用的音量与快速切换输出设备。',
    url: 'https://github.com/File-New-Project/EarTrumpet',
  },
];

let cachedInstalledTools = null;
let cachedInstalledToolsAt = 0;
let toolsCheckInFlight = null;

function checkInstalledTools(force = false) {
  const now = Date.now();
  if (!force && cachedInstalledTools && now - cachedInstalledToolsAt < 30000) {
    return Promise.resolve(cachedInstalledTools);
  }
  if (!force && toolsCheckInFlight) return toolsCheckInFlight;
  const req = new Promise((resolve) => {
    execFile('winget', ['list', '--accept-source-agreements'], { windowsHide: true, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8', timeout: 30000 },
      (err, stdout) => {
        const text = (stdout || '').toLowerCase();
        const res = {};
        for (const t of ECOSYSTEM_TOOLS) {
          res[t.id] = !err && (text.includes(t.id.toLowerCase()) || text.includes(t.name.toLowerCase()));
        }
        if (!err) {
          cachedInstalledTools = res;
          cachedInstalledToolsAt = Date.now();
        }
        if (toolsCheckInFlight === req) toolsCheckInFlight = null;
        resolve(res);
      });
  });
  toolsCheckInFlight = req;
  return req;
}

function installTool(id, onLog) {
  return new Promise((resolve) => {
    const allowed = ECOSYSTEM_TOOLS.find((t) => t.id === id);
    if (!allowed) return resolve({ ok: false, error: '未知工具 ID' });
    const child = spawn('winget', [
      'install', '--id', allowed.id, '-e',
      '--accept-source-agreements', '--accept-package-agreements', '--disable-interactivity',
    ], { windowsHide: true });
    child.stdout.on('data', (d) => onLog && onLog(d.toString('utf8')));
    child.stderr.on('data', (d) => onLog && onLog(d.toString('utf8')));
    child.on('error', (e) => resolve({ ok: false, error: e.message }));
    child.on('close', (code) => {
      cachedInstalledTools = null;
      cachedInstalledToolsAt = 0;
      resolve({ ok: code === 0, code });
    });
  });
}

module.exports = {
  getWindowsTheme, invalidateThemeCache, setWindowsDarkMode, setWindowsTransparency,
  getSystemStats, setPhaseRunner, captureOriginalState, applyTaskbarMode, restoreOriginalState,
  captureSessionTaskbar: defaultTaskbarSession.captureSessionTaskbar,
  getSessionTaskbar: defaultTaskbarSession.getSessionTaskbar,
  restoreSessionTaskbar: defaultTaskbarSession.restoreSessionTaskbar,
  syncSessionAfterRestoreOriginal: defaultTaskbarSession.syncSessionAfterRestoreOriginal,
  buildCrashGuardPayload: defaultTaskbarSession.buildCrashGuardPayload,
  buildRelaunchTaskbarArgs: defaultTaskbarSession.buildRelaunchTaskbarArgs,
  parseInheritedTaskbarArgs,
  createTaskbarSessionController,
  discoverDefaultPins, saveAndApplyWallpaper, getRecentDownloads,
  ECOSYSTEM_TOOLS, checkInstalledTools, installTool,
};

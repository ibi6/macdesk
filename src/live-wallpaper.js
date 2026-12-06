'use strict';
// Built-in HD Live Video Wallpaper manager:
// - Curated Mixkit Free License 1080p widescreen looping MP4 catalog (on-demand resumable HTTP Range download + cache)
// - Optional download acceleration mirror prefix
// - Multi-monitor display modes (primary | all | span)
// - Local video import & drag-and-drop (MP4 / MOV / WMV / AVI / M4V / MKV / WebM)
// - Slideshow playlist rotation & Day/Night dynamic video switching helpers
// - Hardware-accelerated native WPF WorkerW helper (macdesk-livewall-<hash>.exe) with Win10 + Win11 24H2 support,
//   reference-counted auto-pause (fullscreen / sleep / maximized / battery / manual), and stdin-EOF crash guard.
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');
const helperPaths = require('./helper-paths');

const CS_SRC = path.join(__dirname, 'native-helpers', 'livewall.cs');
const DEFAULT_ASSETS_DIR = path.join(__dirname, '..', 'assets', 'live-wallpapers');
const WIN_ROOT = process.env.SystemRoot || 'C:\\Windows';
const CSC_PATHS = [
  path.join(WIN_ROOT, 'Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe'),
  path.join(WIN_ROOT, 'Microsoft.NET\\Framework\\v4.0.30319\\csc.exe'),
];

const DEFAULT_UA = 'MacDesk-LiveWallpaper/1.1';
const MAX_REDIRECTS = 6;
const DOWNLOAD_TIMEOUT_MS = 25000;
const MIN_VALID_VIDEO_BYTES = 64 * 1024;
const COMPILE_RETRY_MS = 5 * 60 * 1000;
const SUPPORTED_VIDEO_EXTS = new Set(['.mp4', '.mov', '.wmv', '.avi', '.m4v', '.mkv', '.webm']);

const LIVE_WALLPAPER_CATALOG = [
  {
    id: 'aurora-valley',
    name: '极夜极光 · 山谷星夜',
    tag: '极光暗黑',
    mode: 'dark',
    resolution: '1920×1080',
    quality: '1080P HD',
    fps: 30,
    durationSec: 12,
    sizeBytes: 42121011,
    url: 'https://assets.mixkit.co/videos/4033/4033-1080.mp4',
    license: 'Mixkit Free License',
    sourceLabel: 'Mixkit 免版权高清',
  },
  {
    id: 'alpine-mist',
    name: '雪峰云雾 · 阿尔卑斯',
    tag: '雪山航拍',
    mode: 'light',
    resolution: '1920×1080',
    quality: '1080P HD',
    fps: 30,
    durationSec: 16,
    sizeBytes: 48318382,
    url: 'https://assets.mixkit.co/videos/4396/4396-1080.mp4',
    license: 'Mixkit Free License',
    sourceLabel: 'Mixkit 免版权高清',
  },
  {
    id: 'palm-sunset',
    name: '海岸晚霞 · 棕榈落日',
    tag: '浪漫日落',
    mode: 'dark',
    resolution: '1920×1080',
    quality: '1080P HD',
    fps: 24,
    durationSec: 14,
    sizeBytes: 39111885,
    url: 'https://assets.mixkit.co/videos/2168/2168-1080.mp4',
    license: 'Mixkit Free License',
    sourceLabel: 'Mixkit 免版权高清',
  },
  {
    id: 'sequoia-forest',
    name: '静谧杉林 · 晨光微风',
    tag: '治愈自然',
    mode: 'light',
    resolution: '1920×1080',
    quality: '1080P HD',
    fps: 24,
    durationSec: 24,
    sizeBytes: 73714893,
    url: 'https://assets.mixkit.co/videos/50847/50847-1080.mp4',
    license: 'Mixkit Free License',
    sourceLabel: 'Mixkit 免版权高清',
  },
  {
    id: 'milky-way',
    name: '深空银河 · 璀璨星海',
    tag: '宇宙星空',
    mode: 'dark',
    resolution: '1920×1080',
    quality: '1080P HD',
    fps: 30,
    durationSec: 30,
    sizeBytes: 86717235,
    url: 'https://assets.mixkit.co/videos/1610/1610-1080.mp4',
    license: 'Mixkit Free License',
    sourceLabel: 'Mixkit 免版权高清',
  },
  {
    id: 'rainy-window',
    name: '雨夜窗影 · 暖光微醺',
    tag: '氛围雨景',
    mode: 'dark',
    resolution: '1920×1080',
    quality: '1080P HD',
    fps: 25,
    durationSec: 22,
    sizeBytes: 73505178,
    url: 'https://assets.mixkit.co/videos/2846/2846-1080.mp4',
    license: 'Mixkit Free License',
    sourceLabel: 'Mixkit 免版权高清',
  },
  {
    id: 'dolomites-clouds',
    name: '云海山峦 · 多洛米蒂',
    tag: '史诗风景',
    mode: 'light',
    resolution: '1920×1080',
    quality: '1080P HD',
    fps: 30,
    durationSec: 16,
    sizeBytes: 48234496,
    url: 'https://assets.mixkit.co/videos/4132/4132-1080.mp4',
    license: 'Mixkit Free License',
    sourceLabel: 'Mixkit 免版权高清',
  },
  {
    id: 'ocean-gold',
    name: '海面落日 · 鎏金余晖',
    tag: '温暖海景',
    mode: 'light',
    resolution: '1920×1080',
    quality: '1080P HD',
    fps: 30,
    durationSec: 9,
    sizeBytes: 30303846,
    url: 'https://assets.mixkit.co/videos/4119/4119-1080.mp4',
    license: 'Mixkit Free License',
    sourceLabel: 'Mixkit 免版权高清',
  },
  {
    id: 'swiss-alps',
    name: '瑞士雪峰 · 云影延时',
    tag: '纯净雪景',
    mode: 'light',
    resolution: '1920×1080',
    quality: '1080P HD',
    fps: 30,
    durationSec: 14,
    sizeBytes: 41943040,
    url: 'https://assets.mixkit.co/videos/4283/4283-1080.mp4',
    license: 'Mixkit Free License',
    sourceLabel: 'Mixkit 免版权高清',
  },
  {
    id: 'aurora-ribbons',
    name: '翡翠极光 · 天幕流光',
    tag: '梦幻极光',
    mode: 'dark',
    resolution: '1920×1080',
    quality: '1080P HD',
    fps: 30,
    durationSec: 7,
    sizeBytes: 31666995,
    url: 'https://assets.mixkit.co/videos/4038/4038-1080.mp4',
    license: 'Mixkit Free License',
    sourceLabel: 'Mixkit 免版权高清',
  },
];

function sanitizeId(raw) {
  return String(raw || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
}

function normalizeFit(fit) {
  const s = String(fit || '').toLowerCase();
  if (s === 'contain' || s === 'fill') return s;
  return 'cover';
}

function normalizeDisplayMode(mode) {
  const s = String(mode || '').toLowerCase();
  if (s === 'all' || s === 'span') return s;
  return 'primary';
}

function normalizeMirrorPrefix(raw) {
  const s = String(raw || '').trim();
  if (!s || !/^https?:\/\//i.test(s)) return '';
  return s.endsWith('/') ? s : (s + '/');
}

function applyMirrorPrefix(url, mirrorPrefix) {
  const pref = normalizeMirrorPrefix(mirrorPrefix);
  if (!pref || !url) return url;
  if (!/^https?:\/\//i.test(url)) return url;
  return pref + url;
}

function clampVolume(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, Math.round(n)));
}

function clampSpeedPct(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 100;
  return Math.max(25, Math.min(200, Math.round(n)));
}

function isSupportedVideoPath(filePath) {
  if (!filePath || typeof filePath !== 'string') return false;
  const ext = path.extname(filePath).toLowerCase();
  return SUPPORTED_VIDEO_EXTS.has(ext);
}

function formatRectsSpec(rects) {
  const list = (Array.isArray(rects) ? rects : [])
    .map((r) => ({
      x: Math.round(Number(r && r.x) || 0),
      y: Math.round(Number(r && r.y) || 0),
      width: Math.max(64, Math.round(Number(r && r.width) || 0)),
      height: Math.max(64, Math.round(Number(r && r.height) || 0)),
    }))
    .filter((r) => r.width >= 64 && r.height >= 64)
    .slice(0, 8);
  if (!list.length) return '0,0,1920,1080';
  return list.map((r) => `${r.x},${r.y},${r.width},${r.height}`).join(';');
}

function parseContentRangeTotal(headerVal) {
  const m = String(headerVal || '').match(/bytes\s+\d+-\d+\/(\d+)/i);
  return m ? Number(m[1]) : 0;
}

function createLiveWallpaperManager(deps = {}) {
  const fsApi = deps.fs || fs;
  const spawnFn = deps.spawn || spawn;
  const execFileSyncFn = deps.execFileSync || execFileSync;
  const helperPathsApi = deps.helperPaths || helperPaths;
  const cscPaths = deps.cscPaths || CSC_PATHS;
  const csSrc = deps.csSrc || CS_SRC;
  const assetsDir = deps.assetsDir || DEFAULT_ASSETS_DIR;
  const catalog = Array.isArray(deps.catalog) ? deps.catalog : LIVE_WALLPAPER_CATALOG;
  const httpMod = deps.http || http;
  const httpsMod = deps.https || https;
  const now = deps.now || (() => Date.now());
  const setTimer = deps.setTimeout || setTimeout;
  const clearTimer = deps.clearTimeout || clearTimeout;
  const getUserDataDir = deps.getUserDataDir || (() => '');
  const getPrimaryPhysBounds = deps.getPrimaryPhysBounds || (() => ({ x: 0, y: 0, width: 1920, height: 1080 }));
  const getTargetRects = typeof deps.getTargetRects === 'function'
    ? deps.getTargetRects
    : ((_mode) => [getPrimaryPhysBounds()]);
  const onStateChange = typeof deps.onStateChange === 'function' ? deps.onStateChange : (() => {});
  const onDownloadChange = typeof deps.onDownloadChange === 'function' ? deps.onDownloadChange : (() => {});
  const onError = typeof deps.onError === 'function' ? deps.onError : (() => {});
  const logger = deps.logger || null;
  const silent = Boolean(deps.silent);

  let cachedExe = null;
  let compileCooldownUntil = 0;

  let proc = null;
  let procReady = false;
  let stdoutBuf = '';
  let pendingQueue = [];
  let respawnTimer = null;
  let crashTimes = [];
  let stoppingProc = false;
  let destroyed = false;

  let active = false;
  let activeId = '';
  let activeFile = '';
  let activeThumb = '';
  let activeName = '';
  let attachMode = '';
  let naturalWidth = 0;
  let naturalHeight = 0;
  let durationMs = 0;
  let slotCount = 1;
  let lastError = '';

  let playOpts = {
    fit: 'cover',
    displayMode: 'primary',
    muted: true,
    volume: 0,
    speedPct: 100,
    mirror: '',
  };

  const pauseReasons = new Set();
  let helperPaused = false;

  // Active download state
  let dlJob = null;
  let downloadState = {
    status: 'idle', // idle | downloading | ready | error
    id: '',
    name: '',
    receivedBytes: 0,
    totalBytes: 0,
    percent: 0,
    speedBps: 0,
    etaSec: 0,
    resumedFrom: 0,
    error: '',
  };

  function log(level, msg, data) {
    if (logger && typeof logger[level] === 'function') {
      try { logger[level]('livewall', msg, data); } catch (e) {}
    } else if (!silent && level === 'error') {
      console.error('[livewall]', msg, data || '');
    }
  }

  function getCacheDir() {
    const ud = getUserDataDir();
    if (!ud) throw new Error('liveWallpaper: userDataDir unavailable');
    const dir = path.join(ud, 'live-wallpapers');
    fsApi.mkdirSync(dir, { recursive: true });
    return dir;
  }

  function getCachedVideoPath(id) {
    const safe = sanitizeId(id);
    if (!safe) return '';
    return path.join(getCacheDir(), `${safe}.mp4`);
  }

  function getThumbPathForBuiltin(id) {
    const safe = sanitizeId(id);
    if (!safe) return '';
    return path.join(assetsDir, `${safe}.jpg`);
  }

  function isCachedFileValid(filePath) {
    try {
      if (!filePath || !fsApi.existsSync(filePath)) return false;
      const st = fsApi.statSync(filePath);
      return st.isFile() && st.size >= MIN_VALID_VIDEO_BYTES;
    } catch (e) {
      return false;
    }
  }

  function getPartFileSize(destFile) {
    try {
      const part = `${destFile}.part`;
      if (part && fsApi.existsSync(part)) {
        const st = fsApi.statSync(part);
        if (st.isFile() && st.size > 0) return st.size;
      }
    } catch (e) {}
    return 0;
  }

  function getCatalogItem(id) {
    return catalog.find((x) => x.id === id) || null;
  }

  function ensureBinary() {
    if (cachedExe && fsApi.existsSync(cachedExe)) return cachedExe;
    const t = now();
    if (compileCooldownUntil && t < compileCooldownUntil) return null;
    try {
      const srcBuf = fsApi.readFileSync(csSrc);
      const hash = crypto.createHash('sha1').update(srcBuf).digest('hex').slice(0, 8);
      const exeName = `macdesk-livewall-${hash}.exe`;

      const existing = helperPathsApi.findExistingHelper(exeName);
      if (existing) {
        cachedExe = existing;
        compileCooldownUntil = 0;
        const keepName = path.basename(existing);
        const ct = setTimer(() => helperPathsApi.cleanupOldHelpers(/^macdesk-livewall.*\.exe$/i, keepName), 4000);
        if (ct && typeof ct.unref === 'function') ct.unref();
        return existing;
      }

      const csc = cscPaths.find((p) => fsApi.existsSync(p));
      if (!csc) {
        log('error', 'csc.exe not found');
        compileCooldownUntil = now() + COMPILE_RETRY_MS;
        return null;
      }

      const fwDir = path.dirname(csc);
      const wpfDir = path.join(fwDir, 'WPF');
      const wpfRefs = [
        path.join(wpfDir, 'PresentationCore.dll'),
        path.join(wpfDir, 'PresentationFramework.dll'),
        path.join(wpfDir, 'WindowsBase.dll'),
        path.join(fwDir, 'System.Xaml.dll'),
      ];
      if (!wpfRefs.every((p) => fsApi.existsSync(p))) {
        log('error', 'WPF reference assemblies not found', { wpfDir });
        compileCooldownUntil = now() + COMPILE_RETRY_MS;
        return null;
      }

      const outDir = helperPathsApi.getWritableBinDir();
      fsApi.mkdirSync(outDir, { recursive: true });
      const exePath = path.join(outDir, exeName);
      const srcForCsc = helperPathsApi.getCompilableSource(csSrc);
      const args = [
        '/nologo', '/optimize+', '/target:exe',
        ...wpfRefs.map((r) => `/r:${r}`),
        `/out:${exePath}`, srcForCsc,
      ];
      execFileSyncFn(csc, args, { windowsHide: true, timeout: 30000 });
      helperPathsApi.cleanupOldHelpers(/^macdesk-livewall.*\.exe$/i, exeName);
      if (fsApi.existsSync(exePath)) {
        cachedExe = exePath;
        compileCooldownUntil = 0;
        return exePath;
      }
      compileCooldownUntil = now() + COMPILE_RETRY_MS;
      return null;
    } catch (e) {
      log('error', 'failed to compile livewall helper', { error: e && e.message });
      compileCooldownUntil = now() + COMPILE_RETRY_MS;
      return null;
    }
  }

  function emitState() {
    onStateChange(getState());
  }

  function emitDownload() {
    onDownloadChange({ ...downloadState });
  }

  function getState() {
    return {
      active,
      paused: active && pauseReasons.size > 0,
      pauseReasons: [...pauseReasons],
      activeId,
      activeFile,
      activeThumb,
      activeName,
      attachMode,
      naturalWidth,
      naturalHeight,
      durationMs,
      slotCount,
      lastError,
      fit: playOpts.fit,
      displayMode: playOpts.displayMode,
      muted: playOpts.muted,
      volume: playOpts.volume,
      speedPct: playOpts.speedPct,
      download: { ...downloadState },
    };
  }

  function getCatalogWithStatus(customItems = []) {
    let cacheDir = '';
    try { cacheDir = getCacheDir(); } catch (e) {}
    let totalCacheBytes = 0;
    let cachedCount = 0;

    const builtin = catalog.map((item) => {
      const file = cacheDir ? path.join(cacheDir, `${item.id}.mp4`) : '';
      let cached = false;
      let cachedSizeBytes = 0;
      let partBytes = 0;
      try {
        if (file && fsApi.existsSync(file)) {
          const st = fsApi.statSync(file);
          if (st.isFile() && st.size >= MIN_VALID_VIDEO_BYTES) {
            cached = true;
            cachedSizeBytes = st.size;
            totalCacheBytes += st.size;
            cachedCount++;
          }
        }
        if (!cached && file) {
          partBytes = getPartFileSize(file);
        }
      } catch (e) {}
      const thumbPath = getThumbPathForBuiltin(item.id);
      return {
        ...item,
        kind: 'builtin',
        cached,
        cachedSizeBytes,
        partBytes,
        localFile: cached ? file : '',
        thumbPath: fsApi.existsSync(thumbPath) ? thumbPath : '',
        active: active && activeId === item.id,
      };
    });

    const custom = (Array.isArray(customItems) ? customItems : []).map((c) => {
      const exists = Boolean(c && c.filePath && fsApi.existsSync(c.filePath));
      let sizeBytes = Number(c && c.sizeBytes) || 0;
      if (exists && !sizeBytes) {
        try { sizeBytes = fsApi.statSync(c.filePath).size; } catch (e) {}
      }
      const thumbPath = (c && c.thumbPath && fsApi.existsSync(c.thumbPath)) ? c.thumbPath : '';
      return {
        id: String((c && c.id) || ''),
        name: String((c && c.name) || path.basename(String((c && c.filePath) || '')) || '本地视频'),
        tag: '本地导入',
        mode: 'dark',
        kind: 'custom',
        filePath: String((c && c.filePath) || ''),
        exists,
        cached: exists,
        sizeBytes,
        thumbPath,
        addedAt: Number(c && c.addedAt) || 0,
        active: active && activeId === String((c && c.id) || ''),
      };
    }).filter((x) => x.id && x.filePath);

    return {
      builtin,
      custom,
      cacheDir,
      cachedCount,
      totalCacheBytes,
      state: getState(),
    };
  }

  function resolveWallpaperById(id, customItems = []) {
    const safe = String(id || '').trim();
    if (!safe) return null;
    const b = getCatalogItem(safe);
    if (b) {
      const file = getCachedVideoPath(b.id);
      const thumb = getThumbPathForBuiltin(b.id);
      return {
        id: b.id,
        name: b.name,
        kind: 'builtin',
        filePath: file,
        cached: isCachedFileValid(file),
        thumbPath: fsApi.existsSync(thumb) ? thumb : '',
      };
    }
    const c = (Array.isArray(customItems) ? customItems : []).find((x) => x && x.id === safe);
    if (c && c.filePath) {
      const exists = fsApi.existsSync(c.filePath);
      return {
        id: c.id,
        name: c.name || path.basename(c.filePath),
        kind: 'custom',
        filePath: c.filePath,
        cached: exists,
        thumbPath: (c.thumbPath && fsApi.existsSync(c.thumbPath)) ? c.thumbPath : '',
      };
    }
    return null;
  }

  function getPlayableItems(customItems = []) {
    const out = [];
    for (const item of catalog) {
      let file = '';
      try { file = getCachedVideoPath(item.id); } catch (e) {}
      if (isCachedFileValid(file)) {
        const thumb = getThumbPathForBuiltin(item.id);
        out.push({
          id: item.id,
          name: item.name,
          kind: 'builtin',
          filePath: file,
          thumbPath: fsApi.existsSync(thumb) ? thumb : '',
        });
      }
    }
    for (const c of (Array.isArray(customItems) ? customItems : [])) {
      if (!c || !c.id || !c.filePath || !fsApi.existsSync(c.filePath)) continue;
      out.push({
        id: c.id,
        name: c.name || path.basename(c.filePath),
        kind: 'custom',
        filePath: c.filePath,
        thumbPath: (c.thumbPath && fsApi.existsSync(c.thumbPath)) ? c.thumbPath : '',
      });
    }
    return out;
  }

  function pickNextPlayable(customItems = [], currentId = activeId) {
    const list = getPlayableItems(customItems);
    if (!list.length) return null;
    if (list.length === 1) return list[0];
    const idx = list.findIndex((x) => x.id === currentId);
    return list[(idx >= 0 ? idx + 1 : 0) % list.length];
  }

  function sendRaw(line) {
    if (!proc || !proc.stdin || proc.stdin.destroyed) return false;
    try {
      proc.stdin.write(line + '\n');
      return true;
    } catch (e) {
      return false;
    }
  }

  function sendOrQueue(line) {
    if (proc && procReady) {
      sendRaw(line);
    } else {
      pendingQueue.push(line);
    }
  }

  function syncPauseToHelper() {
    if (!active || !proc || !procReady) return;
    const wantPaused = pauseReasons.size > 0;
    if (wantPaused === helperPaused) return;
    helperPaused = wantPaused;
    sendRaw(wantPaused ? 'PAUSE' : 'RESUME');
  }

  function currentRectsSpec(explicitRects = null) {
    const rects = Array.isArray(explicitRects) && explicitRects.length
      ? explicitRects
      : getTargetRects(playOpts.displayMode);
    return formatRectsSpec(rects);
  }

  function buildLoadCommand(filePath) {
    const rectsSpec = currentRectsSpec();
    const b64 = Buffer.from(String(filePath), 'utf8').toString('base64');
    return `LOAD ${playOpts.fit} ${playOpts.volume} ${playOpts.muted ? 1 : 0} ${playOpts.speedPct} ${rectsSpec} ${b64}`;
  }

  function handleHelperLine(rawLine) {
    const line = String(rawLine || '').trim();
    if (!line) return;
    const sp = line.indexOf(' ');
    const cmd = (sp < 0 ? line : line.slice(0, sp)).toUpperCase();
    const rest = sp < 0 ? '' : line.slice(sp + 1).trim();

    if (cmd === 'HELLO') {
      procReady = true;
      const queued = pendingQueue.splice(0);
      for (const q of queued) sendRaw(q);
      return;
    }
    if (cmd === 'ATTACHED') {
      attachMode = rest || 'workerw';
      log('info', 'attached to desktop host', { mode: attachMode });
      emitState();
      return;
    }
    if (cmd === 'READY') {
      const parts = rest.split(/\s+/);
      naturalWidth = Number(parts[0]) || 0;
      naturalHeight = Number(parts[1]) || 0;
      durationMs = Number(parts[2]) || 0;
      slotCount = Math.max(1, Number(parts[3]) || 1);
      lastError = '';
      helperPaused = false;
      if (pauseReasons.size > 0) {
        helperPaused = true;
        sendRaw('PAUSE');
      }
      log('info', 'live wallpaper ready', { id: activeId, width: naturalWidth, height: naturalHeight, durationMs, slotCount });
      emitState();
      return;
    }
    if (cmd === 'PAUSED') {
      helperPaused = true;
      emitState();
      return;
    }
    if (cmd === 'RESUMED') {
      helperPaused = false;
      emitState();
      return;
    }
    if (cmd === 'STOPPED') {
      helperPaused = false;
      emitState();
      return;
    }
    if (cmd === 'ERROR') {
      const friendly = formatHelperError(rest);
      lastError = friendly;
      active = false;
      helperPaused = false;
      log('warn', 'live wallpaper error', { raw: rest, file: activeFile });
      onError(friendly, rest);
      emitState();
    }
  }

  function formatHelperError(raw) {
    const s = String(raw || '').trim();
    if (s === 'file_not_found') return '视频文件不存在，可能已被移动或删除';
    if (s === 'desktop_host_not_found') return '未能定位 Windows 桌面层（WorkerW），请确认资源管理器正在运行';
    if (/0xC00D|codec|decode|format|unsupported/i.test(s)) {
      return '系统解码器无法播放该视频格式，推荐使用 H.264 编码的 MP4 视频';
    }
    return s ? `动态壁纸播放失败：${s}` : '动态壁纸播放失败，请检查视频文件是否完整';
  }

  function spawnHelper() {
    if (destroyed) return false;
    if (proc && !proc.killed) return true;
    const exe = ensureBinary();
    if (!exe) {
      lastError = '无法初始化动态壁纸渲染组件（缺少 .NET Framework 4.x 或编译失败）';
      onError(lastError, 'compile_failed');
      emitState();
      return false;
    }
    stoppingProc = false;
    procReady = false;
    stdoutBuf = '';
    const child = spawnFn(exe, ['--ppid', String(process.pid)], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    proc = child;
    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      let idx;
      while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, idx);
        stdoutBuf = stdoutBuf.slice(idx + 1);
        handleHelperLine(line);
      }
    });
    child.on('error', (err) => {
      log('error', 'helper spawn error', { error: err && err.message });
    });
    child.on('exit', (code) => {
      if (proc !== child) return;
      proc = null;
      procReady = false;
      helperPaused = false;
      pendingQueue = [];
      if (stoppingProc || destroyed || !active || !activeFile) return;

      const t = now();
      crashTimes = crashTimes.filter((x) => t - x < 60000);
      crashTimes.push(t);
      if (crashTimes.length > 4) {
        log('error', 'helper crashed repeatedly, disabling live wallpaper', { code });
        active = false;
        lastError = '动态壁纸渲染进程异常退出次数过多，已自动停止';
        onError(lastError, 'crash_loop');
        emitState();
        return;
      }
      const delay = Math.min(8000, 800 * Math.pow(2, crashTimes.length - 1));
      log('warn', 'helper exited unexpectedly, scheduling respawn', { code, delay });
      clearTimer(respawnTimer);
      respawnTimer = setTimer(() => {
        respawnTimer = null;
        if (destroyed || !active || !activeFile || !fsApi.existsSync(activeFile)) return;
        if (spawnHelper()) {
          sendOrQueue(buildLoadCommand(activeFile));
        }
      }, delay);
      if (respawnTimer && typeof respawnTimer.unref === 'function') respawnTimer.unref();
    });
    return true;
  }

  function playFile(meta = {}) {
    const filePath = String(meta.filePath || '').trim();
    if (!filePath || !fsApi.existsSync(filePath)) {
      lastError = '视频文件不存在，请重新下载或选择文件';
      emitState();
      return { ok: false, error: lastError };
    }
    if (!isSupportedVideoPath(filePath)) {
      lastError = '不支持的视频格式，请选择 MP4 / MOV / WMV / AVI / MKV 文件';
      emitState();
      return { ok: false, error: lastError };
    }

    if (meta.fit !== undefined) playOpts.fit = normalizeFit(meta.fit);
    if (meta.displayMode !== undefined) playOpts.displayMode = normalizeDisplayMode(meta.displayMode);
    if (meta.muted !== undefined) playOpts.muted = Boolean(meta.muted);
    if (meta.volume !== undefined) playOpts.volume = clampVolume(meta.volume);
    if (meta.speedPct !== undefined) playOpts.speedPct = clampSpeedPct(meta.speedPct);
    if (meta.mirror !== undefined) playOpts.mirror = normalizeMirrorPrefix(meta.mirror);

    if (meta.clearManualPause !== false) {
      pauseReasons.delete('manual');
    }

    clearTimer(respawnTimer);
    respawnTimer = null;

    active = true;
    activeId = String(meta.id || '');
    activeFile = filePath;
    activeThumb = String(meta.thumbPath || '');
    activeName = String(meta.name || path.basename(filePath));
    lastError = '';
    naturalWidth = 0;
    naturalHeight = 0;
    durationMs = 0;

    if (!spawnHelper()) {
      active = false;
      return { ok: false, error: lastError || '动态壁纸引擎启动失败' };
    }
    pendingQueue = pendingQueue.filter((cmd) => !cmd.startsWith('LOAD '));
    sendOrQueue(buildLoadCommand(filePath));
    emitState();
    return { ok: true, state: getState() };
  }

  function stop(keepProcess = false) {
    clearTimer(respawnTimer);
    respawnTimer = null;
    const wasActive = active;
    active = false;
    activeId = '';
    activeFile = '';
    activeThumb = '';
    activeName = '';
    naturalWidth = 0;
    naturalHeight = 0;
    durationMs = 0;
    slotCount = 1;
    helperPaused = false;
    pauseReasons.delete('manual');

    if (proc) {
      if (keepProcess) {
        sendRaw('STOP');
      } else {
        stoppingProc = true;
        const p = proc;
        proc = null;
        procReady = false;
        pendingQueue = [];
        try {
          if (p.stdin && !p.stdin.destroyed) {
            p.stdin.write('QUIT\n');
            p.stdin.end();
          }
        } catch (e) {}
        const killT = setTimer(() => {
          try { if (!p.killed) p.kill(); } catch (e) {}
        }, 900);
        if (killT && typeof killT.unref === 'function') killT.unref();
      }
    }
    if (wasActive) emitState();
    return { ok: true };
  }

  function setPauseReason(reason, shouldPause) {
    const key = String(reason || '').trim();
    if (!key) return;
    const before = pauseReasons.size;
    if (shouldPause) pauseReasons.add(key);
    else pauseReasons.delete(key);
    if ((before === 0) !== (pauseReasons.size === 0)) {
      syncPauseToHelper();
      if (active) emitState();
    }
  }

  function updateSettings(patch = {}) {
    if (!patch || typeof patch !== 'object') return getState();
    if (patch.fit !== undefined) {
      playOpts.fit = normalizeFit(patch.fit);
      if (active) sendOrQueue(`FIT ${playOpts.fit}`);
    }
    if (patch.displayMode !== undefined) {
      const nextMode = normalizeDisplayMode(patch.displayMode);
      const changed = nextMode !== playOpts.displayMode;
      playOpts.displayMode = nextMode;
      if (active && changed) {
        sendOrQueue(`BOUNDS ${currentRectsSpec()}`);
      }
    }
    if (patch.muted !== undefined || patch.volume !== undefined) {
      if (patch.muted !== undefined) playOpts.muted = Boolean(patch.muted);
      if (patch.volume !== undefined) playOpts.volume = clampVolume(patch.volume);
      if (active) sendOrQueue(`VOLUME ${playOpts.volume} ${playOpts.muted ? 1 : 0}`);
    }
    if (patch.speedPct !== undefined) {
      playOpts.speedPct = clampSpeedPct(patch.speedPct);
      if (active) sendOrQueue(`SPEED ${playOpts.speedPct}`);
    }
    if (patch.mirror !== undefined) {
      playOpts.mirror = normalizeMirrorPrefix(patch.mirror);
    }
    emitState();
    return getState();
  }

  function updateBounds(explicitRects = null) {
    if (!active || !proc) return;
    const spec = currentRectsSpec(explicitRects);
    sendOrQueue(`BOUNDS ${spec}`);
  }

  function reattach() {
    if (!active || !proc) return;
    sendOrQueue('REATTACH');
  }

  function trimMemory() {
    if (proc && procReady) sendRaw('TRIM');
  }

  function cancelDownload(keepPart = false) {
    if (!dlJob) return { ok: true };
    const job = dlJob;
    dlJob = null;
    job.cancelled = true;
    try { if (job.req) job.req.destroy(); } catch (e) {}
    try { if (job.stream) job.stream.destroy(); } catch (e) {}
    if (!keepPart) {
      try { if (job.partFile && fsApi.existsSync(job.partFile)) fsApi.unlinkSync(job.partFile); } catch (e) {}
    }
    downloadState = {
      status: 'idle',
      id: '',
      name: '',
      receivedBytes: 0,
      totalBytes: 0,
      percent: 0,
      speedBps: 0,
      etaSec: 0,
      resumedFrom: 0,
      error: '',
    };
    emitDownload();
    return { ok: true };
  }

  function downloadBuiltin(id, opts = {}) {
    const item = getCatalogItem(id);
    if (!item) return Promise.resolve({ ok: false, error: '未找到该内置动态壁纸' });

    const destFile = getCachedVideoPath(item.id);
    if (isCachedFileValid(destFile)) {
      return Promise.resolve({ ok: true, file: destFile, cached: true, item });
    }

    if (dlJob) {
      if (dlJob.id === item.id && dlJob.promise) return dlJob.promise;
      cancelDownload(true);
    }

    const partFile = `${destFile}.part`;
    const mirror = opts.mirror !== undefined ? normalizeMirrorPrefix(opts.mirror) : playOpts.mirror;
    const targetUrl = applyMirrorPrefix(item.url, mirror);
    let initialOffset = getPartFileSize(destFile);
    if (item.sizeBytes > 0 && initialOffset >= item.sizeBytes) {
      // Stale oversized part: start fresh
      try { fsApi.unlinkSync(partFile); } catch (e) {}
      initialOffset = 0;
    }

    downloadState = {
      status: 'downloading',
      id: item.id,
      name: item.name,
      receivedBytes: initialOffset,
      totalBytes: item.sizeBytes || 0,
      percent: (item.sizeBytes > 0 && initialOffset > 0) ? Math.min(99, (initialOffset / item.sizeBytes) * 100) : 0,
      speedBps: 0,
      etaSec: 0,
      resumedFrom: initialOffset,
      error: '',
    };
    emitDownload();

    const job = { id: item.id, req: null, stream: null, partFile, cancelled: false, promise: null };
    dlJob = job;

    const cleanupPart = () => {
      try { if (fsApi.existsSync(partFile)) fsApi.unlinkSync(partFile); } catch (e) {}
    };

    job.promise = new Promise((resolve) => {
      let finished = false;
      const done = (result) => {
        if (finished) return;
        finished = true;
        if (dlJob === job) dlJob = null;
        resolve(result);
      };

      const fail = (errMsg, removePart = false) => {
        try { if (job.stream) job.stream.destroy(); } catch (e) {}
        if (removePart) cleanupPart();
        if (!job.cancelled) {
          downloadState = {
            ...downloadState,
            status: 'error',
            error: errMsg || '下载失败，请检查网络后重试（支持断点续传）',
          };
          emitDownload();
        }
        done({ ok: false, error: errMsg || '下载失败' });
      };

      const startRequest = (urlStr, redirectsLeft, resumeFrom, allowRangeRetry) => {
        if (job.cancelled) return done({ ok: false, cancelled: true });
        let parsed;
        try {
          parsed = new URL(urlStr);
        } catch (e) {
          return fail('无效的视频下载地址', true);
        }
        const mod = parsed.protocol === 'http:' ? httpMod : httpsMod;
        const headers = {
          'User-Agent': DEFAULT_UA,
          Accept: 'video/mp4,video/*,*/*',
        };
        if (resumeFrom > 0) {
          headers.Range = `bytes=${resumeFrom}-`;
        }

        const req = mod.request(parsed, {
          method: 'GET',
          timeout: DOWNLOAD_TIMEOUT_MS,
          headers,
        }, (res) => {
          const code = res.statusCode || 0;
          if (code >= 300 && code < 400 && res.headers.location && redirectsLeft > 0) {
            res.resume();
            const nextUrl = new URL(res.headers.location, parsed).href;
            startRequest(nextUrl, redirectsLeft - 1, resumeFrom, allowRangeRetry);
            return;
          }
          if (code === 416 && resumeFrom > 0 && allowRangeRetry) {
            // Range out of bounds: wipe stale .part and cleanly retry from 0
            res.resume();
            cleanupPart();
            startRequest(targetUrl, MAX_REDIRECTS, 0, false);
            return;
          }
          if (code !== 200 && code !== 206) {
            res.resume();
            return fail(`下载服务器返回 HTTP ${code}`, code === 404 || code === 403);
          }
          const ctype = String(res.headers['content-type'] || '').toLowerCase();
          if (ctype.includes('text/html') || ctype.includes('application/xml')) {
            res.resume();
            return fail('视频源暂时不可用（返回了非视频响应）', true);
          }

          const isPartial = code === 206 && resumeFrom > 0;
          const baseOffset = isPartial ? resumeFrom : 0;
          const contentLen = Number(res.headers['content-length']) || 0;
          const rangeTotal = isPartial ? parseContentRangeTotal(res.headers['content-range']) : 0;
          const total = rangeTotal || (contentLen > 0 ? baseOffset + contentLen : (item.sizeBytes || 0));

          let received = baseOffset;
          let sessionBytes = 0;
          const startedAt = now();
          let lastEmit = 0;

          const out = fsApi.createWriteStream(partFile, { flags: isPartial ? 'a' : 'w' });
          job.stream = out;

          out.on('error', (err) => fail(`写入缓存文件失败：${err.message}`, false));
          res.on('error', (err) => fail(`下载中断：${err.message}（可点击继续断点续传）`, false));
          res.on('data', (chunk) => {
            if (job.cancelled) return;
            received += chunk.length;
            sessionBytes += chunk.length;
            const t = now();
            if (t - lastEmit >= 120 || (total > 0 && received >= total)) {
              lastEmit = t;
              const elapsedSec = Math.max(0.1, (t - startedAt) / 1000);
              const speedBps = Math.round(sessionBytes / elapsedSec);
              const percent = total > 0 ? Math.min(99.9, (received / total) * 100) : 0;
              const etaSec = (total > 0 && speedBps > 0) ? Math.max(1, Math.round((total - received) / speedBps)) : 0;
              downloadState = {
                status: 'downloading',
                id: item.id,
                name: item.name,
                receivedBytes: received,
                totalBytes: total,
                percent,
                speedBps,
                etaSec,
                resumedFrom: baseOffset,
                error: '',
              };
              emitDownload();
            }
          });
          res.pipe(out);
          out.on('finish', () => {
            if (job.cancelled) {
              return done({ ok: false, cancelled: true });
            }
            try {
              const st = fsApi.statSync(partFile);
              if (st.size < MIN_VALID_VIDEO_BYTES || (total > 0 && st.size < total * 0.98)) {
                return fail('下载尚未完成，请再次点击继续断点续传', false);
              }
              if (fsApi.existsSync(destFile)) fsApi.unlinkSync(destFile);
              fsApi.renameSync(partFile, destFile);
            } catch (err) {
              return fail(`保存缓存失败：${err.message}`, false);
            }
            downloadState = {
              status: 'ready',
              id: item.id,
              name: item.name,
              receivedBytes: received,
              totalBytes: total || received,
              percent: 100,
              speedBps: 0,
              etaSec: 0,
              resumedFrom: baseOffset,
              error: '',
            };
            emitDownload();
            done({ ok: true, file: destFile, cached: false, resumedFrom: baseOffset, item });
          });
        });

        job.req = req;
        req.on('timeout', () => {
          req.destroy();
          fail('视频下载连接超时，再次点击将从断点继续下载', false);
        });
        req.on('error', (err) => {
          if (!job.cancelled) fail(`网络连接失败：${err.message}（再次点击可断点续传）`, false);
        });
        req.end();
      };

      startRequest(targetUrl, MAX_REDIRECTS, initialOffset, true);
    });

    return job.promise;
  }

  async function applyBuiltin(id, opts = {}) {
    const item = getCatalogItem(id);
    if (!item) return { ok: false, error: '未找到该内置动态壁纸' };
    const dl = await downloadBuiltin(item.id, { mirror: opts.mirror });
    if (!dl || !dl.ok) return dl || { ok: false, error: '下载失败' };
    const thumbPath = getThumbPathForBuiltin(item.id);
    return playFile({
      ...opts,
      id: item.id,
      name: item.name,
      filePath: dl.file,
      thumbPath: fsApi.existsSync(thumbPath) ? thumbPath : '',
    });
  }

  function deleteCached(id) {
    const safe = sanitizeId(id);
    if (!safe) return { ok: false };
    const file = getCachedVideoPath(safe);
    if (active && activeId === safe) {
      stop(false);
    }
    if (dlJob && dlJob.id === safe) {
      cancelDownload(false);
    }
    let removed = false;
    try {
      if (fsApi.existsSync(file)) { fsApi.unlinkSync(file); removed = true; }
      if (fsApi.existsSync(`${file}.part`)) { fsApi.unlinkSync(`${file}.part`); removed = true; }
    } catch (e) {
      return { ok: false, error: e.message };
    }
    return { ok: true, removed };
  }

  function clearAllCache() {
    if (active && getCatalogItem(activeId)) {
      stop(false);
    }
    cancelDownload(false);
    let freedBytes = 0;
    let removedCount = 0;
    try {
      const dir = getCacheDir();
      for (const f of fsApi.readdirSync(dir)) {
        if (!/\.(mp4|part)$/i.test(f)) continue;
        const full = path.join(dir, f);
        try {
          const st = fsApi.statSync(full);
          fsApi.unlinkSync(full);
          freedBytes += st.size;
          removedCount++;
        } catch (e) {}
      }
    } catch (e) {}
    return { ok: true, removedCount, freedBytes };
  }

  function saveCustomThumb(customId, dataUrl) {
    const safe = sanitizeId(customId);
    if (!safe || typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) return '';
    try {
      const base64 = dataUrl.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, '');
      const thumbPath = path.join(getCacheDir(), `thumb-${safe}.jpg`);
      fsApi.writeFileSync(thumbPath, Buffer.from(base64, 'base64'));
      return thumbPath;
    } catch (e) {
      return '';
    }
  }

  function removeCustomThumb(customId) {
    const safe = sanitizeId(customId);
    if (!safe) return;
    try {
      const thumbPath = path.join(getCacheDir(), `thumb-${safe}.jpg`);
      if (fsApi.existsSync(thumbPath)) fsApi.unlinkSync(thumbPath);
    } catch (e) {}
  }

  function createCustomEntry(filePath) {
    const full = String(filePath || '').trim();
    if (!full || !fsApi.existsSync(full) || !isSupportedVideoPath(full)) return null;
    let sizeBytes = 0;
    try { sizeBytes = fsApi.statSync(full).size; } catch (e) {}
    const hash = crypto.createHash('sha1').update(full.toLowerCase()).digest('hex').slice(0, 10);
    const id = `custom-${hash}`;
    const baseName = path.basename(full, path.extname(full)).slice(0, 48) || '本地动态壁纸';
    return {
      id,
      name: baseName,
      filePath: full,
      thumbPath: '',
      sizeBytes,
      addedAt: now(),
    };
  }

  function mergeCustomPaths(filePaths, existingItems = []) {
    const next = Array.isArray(existingItems) ? [...existingItems] : [];
    const added = [];
    for (const fp of (Array.isArray(filePaths) ? filePaths : [])) {
      const entry = createCustomEntry(fp);
      if (!entry) continue;
      const idx = next.findIndex((x) => x && (x.id === entry.id || String(x.filePath || '').toLowerCase() === entry.filePath.toLowerCase()));
      if (idx >= 0) {
        next[idx] = { ...next[idx], sizeBytes: entry.sizeBytes, addedAt: entry.addedAt };
        added.push(next[idx]);
      } else {
        next.unshift(entry);
        added.push(entry);
      }
    }
    return { items: next.slice(0, 60), added };
  }

  function destroy() {
    destroyed = true;
    cancelDownload(false);
    stop(false);
  }

  return {
    catalog,
    ensureBinary,
    getCacheDir,
    getCachedVideoPath,
    getThumbPathForBuiltin,
    getCatalogItem,
    getCatalogWithStatus,
    resolveWallpaperById,
    getPlayableItems,
    pickNextPlayable,
    getState,
    downloadBuiltin,
    cancelDownload,
    applyBuiltin,
    playFile,
    stop,
    setPauseReason,
    updateSettings,
    updateBounds,
    reattach,
    trimMemory,
    deleteCached,
    clearAllCache,
    saveCustomThumb,
    removeCustomThumb,
    createCustomEntry,
    mergeCustomPaths,
    destroy,
  };
}

const defaultBuilder = createLiveWallpaperManager({ silent: true });

module.exports = {
  LIVE_WALLPAPER_CATALOG,
  SUPPORTED_VIDEO_EXTS,
  isSupportedVideoPath,
  normalizeFit,
  normalizeDisplayMode,
  normalizeMirrorPrefix,
  applyMirrorPrefix,
  clampVolume,
  clampSpeedPct,
  formatRectsSpec,
  createLiveWallpaperManager,
  ensureBinary: () => defaultBuilder.ensureBinary(),
};

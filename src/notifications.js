'use strict';
// Real Windows 10 Toast Notification Reader (zero deps, zero extra processes, zero WPN lock contention!)
// Reads %LOCALAPPDATA%\Microsoft\Windows\Notifications\wpndatabase.db via built-in C:\Windows\System32\winsqlite3.dll
// using an mtime-gated read-only snapshot copy -> 0% idle CPU and instant real-time notification sync.
const fs = require('fs');
const os = require('os');
const path = require('path');
const koffi = require('koffi');

let sql = null;
let sfn = null;

function ensureSqlite() {
  if (sfn) return sfn;
  const dll = 'C:\\Windows\\System32\\winsqlite3.dll';
  if (!fs.existsSync(dll)) return null;
  try {
    sql = koffi.load(dll);
    sfn = {
      open: sql.func('int __stdcall sqlite3_open_v2(const char *filename, _Out_ void **ppDb, int flags, const char *zVfs)'),
      exec: sql.func('int __stdcall sqlite3_exec(void *db, const char *sql, void *cb, void *arg, void **errmsg)'),
      prepare: sql.func('int __stdcall sqlite3_prepare_v2(void *db, const char *zSql, int nByte, _Out_ void **ppStmt, void **pzTail)'),
      step: sql.func('int __stdcall sqlite3_step(void *stmt)'),
      text: sql.func('const char * __stdcall sqlite3_column_text(void *stmt, int iCol)'),
      int64: sql.func('int64 __stdcall sqlite3_column_int64(void *stmt, int iCol)'),
      finalize: sql.func('int __stdcall sqlite3_finalize(void *stmt)'),
      close: sql.func('int __stdcall sqlite3_close(void *db)'),
    };
    return sfn;
  } catch (e) {
    console.error('notifications: winsqlite3 init failed:', e.message);
    return null;
  }
}

const DEFAULT_WPN_DIR = path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'Windows', 'Notifications');
const DEFAULT_WPN_DB = path.join(DEFAULT_WPN_DIR, 'wpndatabase.db');
const DEFAULT_SNAP_DIR = path.join(os.tmpdir(), 'macdesk-wpn-snap');
const SNAP_SUFFIXES = ['', '-wal', '-shm', '-journal'];

function decodeXmlEntities(s) {
  return String(s || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, n) => {
      const code = Number(n);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/[\u2007\u034f\u200b\u200c\u200d\ufeff]+/g, ' ')
    .replace(/\s+\n/g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

function friendlyNotifApp(primaryId) {
  const raw = String(primaryId || '').trim();
  if (!raw) return '系统通知';
  const low = raw.toLowerCase();
  const map = [
    ['qq', 'QQ'],
    ['tencent.wechat', '微信'],
    ['wechat', '微信'],
    ['weixin', '微信'],
    ['screensketch', '截图与草图'],
    ['microsoftedge', 'Microsoft Edge'],
    ['msedge', 'Microsoft Edge'],
    ['chrome', 'Google Chrome'],
    ['firefox', 'Firefox'],
    ['dingtalk', '钉钉'],
    ['feishu', '飞书'],
    ['lark', '飞书'],
    ['cloudmusic', '网易云音乐'],
    ['steam', 'Steam'],
    ['securityhealth', 'Windows 安全中心'],
    ['windows.defender', 'Windows 安全中心'],
    ['systemsettings', '系统设置'],
    ['windows.systemtoast.security', 'Windows 安全'],
    ['windows.systemtoast.bth', '蓝牙'],
    ['windows.systemtoast.autoplay', '自动播放'],
    ['windows.systemtoast.print', '打印机'],
    ['windows.systemtoast.nfp', '系统通知'],
    ['windows.systemtoast', 'Windows 系统'],
    ['outlook', 'Outlook'],
    ['mail', '邮件'],
    ['teams', 'Teams'],
    ['vscode', 'VS Code'],
    ['visual studio code', 'VS Code'],
    ['douyin', '抖音'],
    ['bilibili', '哔哩哔哩'],
  ];
  for (const [k, v] of map) {
    if (low === k || low.includes(k)) return v;
  }
  // Extract readable basename from exe path or AUMID
  if (raw.includes('\\')) {
    return path.basename(raw, path.extname(raw));
  }
  const clean = raw.replace(/_[a-z0-9]{13}!.*$/i, '').replace(/^Microsoft\./i, '').replace(/^Windows\./i, '');
  return clean.slice(0, 24) || '应用通知';
}

function parseToastXml(xml, fsApi = fs) {
  const raw = String(xml || '');
  const texts = [];
  const textRe = /<text(?:\s[^>]*)?>([\s\S]*?)<\/text>/gi;
  let m;
  while ((m = textRe.exec(raw))) {
    const val = decodeXmlEntities(m[1]);
    if (val) texts.push(val);
  }
  let image = '';
  // Prefer appLogoOverride (chat avatar / app icon), fallback to hero image
  const imgLogo = /<image[^>]*placement=["']appLogoOverride["'][^>]*src=["']([^"']+)["']/i.exec(raw)
    || /<image[^>]*src=["']([^"']+)["'][^>]*placement=["']appLogoOverride["']/i.exec(raw);
  const imgAny = imgLogo || /<image[^>]*src=["']([^"']+)["']/i.exec(raw);
  if (imgAny && imgAny[1]) {
    const src = decodeXmlEntities(imgAny[1]).replace(/^file:\/\/\//i, '');
    if (src && fsApi.existsSync(src)) image = src;
  }

  let launch = '';
  let activationType = '';
  const toastTag = /<toast\b([^>]*)>/i.exec(raw);
  if (toastTag && toastTag[1]) {
    const lm = /\blaunch=["']([^"']*)["']/i.exec(toastTag[1]);
    if (lm && lm[1]) launch = decodeXmlEntities(lm[1]);
    const am = /\bactivationType=["']([^"']*)["']/i.exec(toastTag[1]);
    if (am && am[1]) activationType = decodeXmlEntities(am[1]).toLowerCase();
  }

  return {
    title: texts[0] || '',
    body: texts.slice(1).join('\n').trim(),
    image,
    launch,
    activationType,
  };
}

function filetimeToMs(ft) {
  const n = Number(ft);
  if (!Number.isFinite(n) || n <= 0) return Date.now();
  const ms = Math.round(n / 10000 - 11644473600000);
  return ms > 946684800000 && ms < 4102444800000 ? ms : Date.now();
}

function createNotificationReader(opts = {}) {
  const wpnDb = opts.wpnDbPath || DEFAULT_WPN_DB;
  const snapDir = opts.snapDir || DEFAULT_SNAP_DIR;
  const fsApi = opts.fsApi || fs;
  const loadSqlite = opts.sqliteLoader || ensureSqlite;
  const onSourceRead = typeof opts.onSourceRead === 'function' ? opts.onSourceRead : null;
  const onAfterCopy = typeof opts.onAfterCopy === 'function' ? opts.onAfterCopy : null;

  let enabled = opts.enabled !== false;
  let generation = 0;
  let lastMtimeKey = '';
  let cachedItems = [];
  let highWaterId = 0;
  let initialized = false;
  const dismissedIds = new Set();
  let unreadCount = 0;
  let activePoll = null;
  let activePollGen = -1;

  function emptyResult() {
    return { changed: false, newItems: [], items: [], unreadCount: 0 };
  }

  function cleanupSnapshots() {
    for (const suf of SNAP_SUFFIXES) {
      try { fsApi.unlinkSync(path.join(snapDir, 'wpn.db' + suf)); } catch (e) {}
    }
    try {
      if (fsApi.existsSync(snapDir)) {
        const entries = fsApi.readdirSync(snapDir);
        for (const entry of entries) {
          if (/^wpn\.db(?:-(?:wal|shm|journal))?$/i.test(entry)) {
            try { fsApi.unlinkSync(path.join(snapDir, entry)); } catch (e) {}
          }
        }
        if (fsApi.readdirSync(snapDir).length === 0) {
          try { fsApi.rmdirSync(snapDir); } catch (e) {}
        }
      }
    } catch (e) {}
  }

  async function cleanupSnapshotsAsync() {
    await Promise.all(SNAP_SUFFIXES.map((suf) =>
      fsApi.promises.unlink(path.join(snapDir, 'wpn.db' + suf)).catch(() => {})
    ));
    try {
      const entries = await fsApi.promises.readdir(snapDir);
      await Promise.all(entries.map((entry) => (
        /^wpn\.db(?:-(?:wal|shm|journal))?$/i.test(entry)
          ? fsApi.promises.unlink(path.join(snapDir, entry)).catch(() => {})
          : Promise.resolve()
      )));
      const remaining = await fsApi.promises.readdir(snapDir);
      if (remaining.length === 0) {
        await fsApi.promises.rmdir(snapDir).catch(() => {});
      }
    } catch (e) {}
  }

  function querySnapshotFile(snapBase, limit = 32) {
    const api = loadSqlite();
    if (!api) return [];
    const pDb = [null];
    if (api.open(snapBase, pDb, 1 /* SQLITE_OPEN_READONLY */, null) !== 0 || !pDb[0]) return [];
    const items = [];
    const pStmt = [null];
    try {
      const sqlQuery = `SELECT n.Id, n.ArrivalTime, h.PrimaryId, CAST(n.Payload AS TEXT)
        FROM Notification n
        LEFT JOIN NotificationHandler h ON n.HandlerId = h.RecordId
        WHERE n.Type = 'toast'
        ORDER BY n.ArrivalTime DESC
        LIMIT ${Math.max(1, Math.min(60, Number(limit) || 32))}`;
      if (api.prepare(pDb[0], sqlQuery, -1, pStmt, null) === 0 && pStmt[0]) {
        while (api.step(pStmt[0]) === 100) {
          const id = Number(api.int64(pStmt[0], 0));
          const arrMs = filetimeToMs(api.int64(pStmt[0], 1));
          const primaryId = String(api.text(pStmt[0], 2) || '');
          const xml = String(api.text(pStmt[0], 3) || '');
          const parsed = parseToastXml(xml, fsApi);
          if (!parsed.title && !parsed.body) continue;
          items.push({
            id,
            time: arrMs,
            primaryId,
            app: friendlyNotifApp(primaryId),
            title: parsed.title || friendlyNotifApp(primaryId),
            body: parsed.body,
            image: parsed.image,
            launch: parsed.launch,
            activationType: parsed.activationType,
          });
        }
      }
    } finally {
      if (pStmt[0]) try { api.finalize(pStmt[0]); } catch (e) {}
      try { api.close(pDb[0]); } catch (e) {}
    }
    return items;
  }

  function readSnapshot(limit = 32) {
    const api = loadSqlite();
    if (!api) return [];
    if (onSourceRead) onSourceRead('access', wpnDb);
    if (!fsApi.existsSync(wpnDb)) return [];
    const snapBase = path.join(snapDir, 'wpn.db');
    try {
      fsApi.mkdirSync(snapDir, { recursive: true });
      for (const suf of ['', '-wal', '-shm']) {
        const src = wpnDb + suf;
        const dst = snapBase + suf;
        if (fsApi.existsSync(src)) {
          if (onSourceRead && suf === '') onSourceRead('copy', src);
          fsApi.copyFileSync(src, dst);
        } else if (fsApi.existsSync(dst)) {
          try { fsApi.unlinkSync(dst); } catch (e) {}
        }
      }
      return querySnapshotFile(snapBase, limit);
    } catch (e) {
      return cachedItems;
    } finally {
      cleanupSnapshots();
    }
  }

  async function readSnapshotAsync(limit = 32, reqGen = generation) {
    const api = loadSqlite();
    if (!api) return { aborted: false, items: [] };
    if (onSourceRead) onSourceRead('access', wpnDb);
    try {
      await fsApi.promises.access(wpnDb);
    } catch (e) {
      return { aborted: false, items: [] };
    }
    const snapBase = path.join(snapDir, 'wpn.db');
    try {
      await fsApi.promises.mkdir(snapDir, { recursive: true });
      await Promise.all(['', '-wal', '-shm'].map(async (suf) => {
        const src = wpnDb + suf;
        const dst = snapBase + suf;
        try {
          if (onSourceRead && suf === '') onSourceRead('copy', src);
          await fsApi.promises.copyFile(src, dst);
        } catch (e) {
          if (e && e.code === 'ENOENT') {
            await fsApi.promises.unlink(dst).catch(() => {});
          } else {
            throw e;
          }
        }
      }));
      if (onAfterCopy) {
        await onAfterCopy(snapBase);
      }
      if (!enabled || reqGen !== generation) {
        return { aborted: true, items: [] };
      }
      const items = querySnapshotFile(snapBase, limit);
      if (!enabled || reqGen !== generation) {
        return { aborted: true, items: [] };
      }
      return { aborted: false, items };
    } catch (e) {
      if (!enabled || reqGen !== generation) {
        return { aborted: true, items: [] };
      }
      return { aborted: false, items: cachedItems };
    } finally {
      await cleanupSnapshotsAsync();
    }
  }

  function getWpnMtimeKey() {
    try {
      if (onSourceRead) onSourceRead('stat', wpnDb);
      const s1 = fsApi.existsSync(wpnDb) ? fsApi.statSync(wpnDb).mtimeMs : 0;
      if (!s1) return '';
      const wal = wpnDb + '-wal';
      const s2 = fsApi.existsSync(wal) ? fsApi.statSync(wal).mtimeMs : 0;
      return `${s1}|${s2}`;
    } catch (e) {
      return '';
    }
  }

  function getVisibleItems() {
    if (!enabled) return [];
    return cachedItems.filter((it) => !dismissedIds.has(it.id));
  }

  function applyFreshItems(fresh) {
    const newItems = [];
    if (!initialized) {
      initialized = true;
      highWaterId = fresh.reduce((mx, it) => Math.max(mx, it.id || 0), 0);
    } else {
      for (const it of fresh) {
        if (it.id > highWaterId && !dismissedIds.has(it.id)) {
          newItems.push(it);
        }
      }
      if (newItems.length) {
        highWaterId = Math.max(highWaterId, ...newItems.map((x) => x.id));
        unreadCount = Math.min(99, unreadCount + newItems.length);
      }
    }
    cachedItems = fresh;
    return { changed: true, newItems, items: getVisibleItems(), unreadCount };
  }

  /**
   * Poll Windows Notification DB (fast 0.05ms mtime check; only reads SQLite when WPN wrote changes).
   * Returns { changed, newItems, items, unreadCount }.
   */
  function poll(force = false) {
    if (!enabled) return emptyResult();
    const key = getWpnMtimeKey();
    if (!key) return { changed: false, newItems: [], items: getVisibleItems(), unreadCount };
    if (!force && initialized && key === lastMtimeKey) {
      return { changed: false, newItems: [], items: getVisibleItems(), unreadCount };
    }
    const reqGen = generation;
    const fresh = readSnapshot(36);
    if (!enabled || reqGen !== generation) {
      cleanupSnapshots();
      return emptyResult();
    }
    lastMtimeKey = key;
    return applyFreshItems(fresh);
  }

  async function pollAsync(force = false) {
    if (!enabled) return emptyResult();
    if (activePoll) {
      if (activePollGen === generation) return activePoll;
      try { await activePoll; } catch (e) {}
      if (!enabled) return emptyResult();
    }
    const key = getWpnMtimeKey();
    if (!key) return { changed: false, newItems: [], items: getVisibleItems(), unreadCount };
    if (!force && initialized && key === lastMtimeKey) {
      return { changed: false, newItems: [], items: getVisibleItems(), unreadCount };
    }
    const reqGen = generation;
    activePollGen = reqGen;
    const run = readSnapshotAsync(36, reqGen)
      .then((res) => {
        if (!enabled || reqGen !== generation || !res || res.aborted) {
          cleanupSnapshots();
          return emptyResult();
        }
        lastMtimeKey = key;
        return applyFreshItems(res.items);
      })
      .catch(() => (enabled && reqGen === generation
        ? { changed: false, newItems: [], items: getVisibleItems(), unreadCount }
        : emptyResult()))
      .finally(() => {
        if (activePoll === run) {
          activePoll = null;
          activePollGen = -1;
        }
      });
    activePoll = run;
    return run;
  }

  function setEnabled(on) {
    const next = Boolean(on);
    if (!next) {
      generation++;
      enabled = false;
      cachedItems = [];
      unreadCount = 0;
      lastMtimeKey = '';
      initialized = false;
      cleanupSnapshots();
      return false;
    }
    if (!enabled) {
      generation++;
      enabled = true;
      lastMtimeKey = '';
      initialized = false;
    }
    return true;
  }

  function init(initOpts = {}) {
    // Always purge leftover snapshots from any previous abnormal exit before starting
    cleanupSnapshots();
    if (initOpts && initOpts.enabled !== undefined) {
      setEnabled(initOpts.enabled);
    }
    return enabled;
  }

  function isEnabled() {
    return enabled;
  }

  function getUnreadCount() {
    return enabled ? unreadCount : 0;
  }

  function markRead() {
    unreadCount = 0;
  }

  function dismiss(id) {
    const n = Number(id);
    if (Number.isFinite(n)) dismissedIds.add(n);
    if (unreadCount > 0) unreadCount = Math.max(0, Math.min(unreadCount, getVisibleItems().length));
    return getVisibleItems();
  }

  function clearAll() {
    for (const it of cachedItems) dismissedIds.add(it.id);
    unreadCount = 0;
    return [];
  }

  return {
    init,
    setEnabled,
    isEnabled,
    cleanupSnapshots,
    cleanupSnapshotsAsync,
    poll,
    pollAsync,
    getVisibleItems,
    getUnreadCount,
    markRead,
    dismiss,
    clearAll,
  };
}

const defaultReader = createNotificationReader();

module.exports = {
  ...defaultReader,
  createNotificationReader,
  ensureSqlite,
};

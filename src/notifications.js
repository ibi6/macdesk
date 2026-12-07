'use strict';
// Real Windows 10/11 Toast Notification Reader (zero deps, zero extra processes, zero WPN lock contention!)
// Reads %LOCALAPPDATA%\Microsoft\Windows\Notifications\wpndatabase.db via built-in winsqlite3.dll
// using an async mtime+size+WAL-frame probe and sequential private snapshot copy -> 0% idle CPU and reliable sync.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { fileURLToPath } = require('url');
const koffi = require('koffi');

let sql = null;
let sfn = null;
let sqliteFailUntil = 0;
const SQLITE_RETRY_MS = 5 * 60 * 1000;

function ensureSqlite() {
  if (sfn) return sfn;
  const now = Date.now();
  if (sqliteFailUntil && now < sqliteFailUntil) return null;
  const winRoot = process.env.SystemRoot || 'C:\\Windows';
  const dll = path.join(winRoot, 'System32', 'winsqlite3.dll');
  if (!fs.existsSync(dll)) {
    sqliteFailUntil = now + SQLITE_RETRY_MS;
    return null;
  }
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
    sqliteFailUntil = now + SQLITE_RETRY_MS;
    console.error('notifications: winsqlite3 init failed:', e.message);
    return null;
  }
}

const DEFAULT_WPN_DIR = path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'Windows', 'Notifications');
const DEFAULT_WPN_DB = path.join(DEFAULT_WPN_DIR, 'wpndatabase.db');
const DEFAULT_SNAP_DIR = path.join(os.tmpdir(), 'macdesk-wpn-snap');
const SNAP_SUFFIXES = ['', '-wal', '-shm', '-journal'];
const SNAP_FILE_RE = /^wpn(?:-[\w-]+)?\.db(?:-(?:wal|shm|journal))?$/i;

function safeCodePoint(code) {
  return Number.isInteger(code) && code >= 0 && code <= 0x10FFFF ? String.fromCodePoint(code) : '';
}

function decodeXmlEntities(s) {
  return String(s || '')
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => safeCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, n) => safeCodePoint(parseInt(n, 10)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/[\u2007\u034f\u200b\u200c\u200d\ufeff]+/g, ' ')
    .replace(/\s+\n/g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

const FRIENDLY_APP_MAP = [
  ['qqmusic', 'QQ 音乐'],
  ['qqbrowser', 'QQ 浏览器'],
  ['qqpcmgr', '腾讯电脑管家'],
  ['tencent.qq', 'QQ'],
  ['tencent.tim', 'TIM'],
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

function friendlyNotifApp(primaryId) {
  const raw = String(primaryId || '').trim();
  if (!raw) return '系统通知';
  const low = raw.toLowerCase();
  for (const [k, v] of FRIENDLY_APP_MAP) {
    if (low === k || low.includes(k)) return v;
  }
  if (/(^|[\\/.!_\s-])qq(\.exe|nt)?($|[\\/.!_\s-])/i.test(low)) return 'QQ';
  // Extract readable basename from exe path or AUMID
  if (raw.includes('\\')) {
    return path.basename(raw, path.extname(raw));
  }
  const clean = raw.replace(/_[a-z0-9]{13}!.*$/i, '').replace(/^Microsoft\./i, '').replace(/^Windows\./i, '');
  return clean.slice(0, 24) || '应用通知';
}

function resolveLocalImagePath(rawSrc) {
  const decoded = decodeXmlEntities(rawSrc);
  if (!decoded || /^(https?:|ms-appx:|ms-appdata:|ms-resource:|data:)/i.test(decoded)) return '';
  if (/^file:/i.test(decoded)) {
    try {
      return fileURLToPath(decoded);
    } catch (e) {
      const stripped = decoded.replace(/^file:\/\/\//i, '');
      try { return decodeURIComponent(stripped); } catch (e2) { return stripped; }
    }
  }
  return decoded;
}

function parseToastXml(xml, fsApi = fs, opts = null) {
  const raw = String(xml || '');
  const texts = [];
  const textRe = /<text(?:\s[^>]*)?>([\s\S]*?)<\/text>/gi;
  let m;
  while ((m = textRe.exec(raw))) {
    const val = decodeXmlEntities(m[1]);
    if (val) texts.push(val);
  }
  let image = '';
  const skipImageCheck = Boolean(opts && opts.skipImageCheck);
  // Prefer appLogoOverride (chat avatar / app icon), fallback to hero image
  const imgLogo = /<image[^>]*placement=["']appLogoOverride["'][^>]*src=["']([^"']+)["']/i.exec(raw)
    || /<image[^>]*src=["']([^"']+)["'][^>]*placement=["']appLogoOverride["']/i.exec(raw);
  const imgAny = imgLogo || /<image[^>]*src=["']([^"']+)["']/i.exec(raw);
  if (imgAny && imgAny[1]) {
    const localPath = resolveLocalImagePath(imgAny[1]);
    if (localPath) {
      if (skipImageCheck) {
        image = localPath;
      } else {
        try { if (fsApi.existsSync(localPath)) image = localPath; } catch (e) {}
      }
    }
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
  let runPhaseFn = typeof opts.runPhase === 'function' ? opts.runPhase : null;

  let enabled = opts.enabled !== false;
  let generation = 0;
  let snapSeq = 0;
  let lastMtimeKey = '';
  let cachedItems = [];
  let highWaterId = 0;
  let highWaterTime = 0;
  let initialized = false;
  const dismissedIds = new Set();
  let unreadCount = 0;
  let activePoll = null;
  let activePollGen = -1;

  function emptyResult() {
    return { changed: false, newItems: [], items: [], unreadCount: 0 };
  }

  function cleanupSnapBaseSync(snapBase) {
    if (!snapBase) return;
    for (const suf of SNAP_SUFFIXES) {
      try { fsApi.unlinkSync(snapBase + suf); } catch (e) {}
    }
    try {
      if (fsApi.existsSync(snapDir) && fsApi.readdirSync(snapDir).length === 0) {
        fsApi.rmdirSync(snapDir);
      }
    } catch (e) {}
  }

  async function cleanupSnapBaseAsync(snapBase) {
    if (snapBase) {
      await Promise.all(SNAP_SUFFIXES.map((suf) => fsApi.promises.unlink(snapBase + suf).catch(() => {})));
    }
    try {
      const remaining = await fsApi.promises.readdir(snapDir);
      if (remaining.length === 0) {
        await fsApi.promises.rmdir(snapDir).catch(() => {});
      }
    } catch (e) {}
  }

  function cleanupSnapshots() {
    try {
      if (!fsApi.existsSync(snapDir)) return;
      const entries = fsApi.readdirSync(snapDir);
      for (const entry of entries) {
        if (SNAP_FILE_RE.test(entry)) {
          try { fsApi.unlinkSync(path.join(snapDir, entry)); } catch (e) {}
        }
      }
      if (fsApi.readdirSync(snapDir).length === 0) {
        try { fsApi.rmdirSync(snapDir); } catch (e) {}
      }
    } catch (e) {}
  }

  function querySnapshotFile(snapBase, limit = 32) {
    const api = loadSqlite();
    if (!api) return { ok: false, items: [] };
    const pDb = [null];
    const items = [];
    const pStmt = [null];
    try {
      // Open our PRIVATE temp copy Read-Write (SQLITE_OPEN_READWRITE = 2) so SQLite cleanly recovers
      // any copied -wal frames into a fresh private -shm index without needing explorer's live -shm!
      if (api.open(snapBase, pDb, 2 /* SQLITE_OPEN_READWRITE */, null) !== 0 || !pDb[0]) {
        return { ok: false, items: [] };
      }
      const sqlQuery = `SELECT n.Id, n.ArrivalTime, h.PrimaryId, CAST(n.Payload AS TEXT)
        FROM Notification n
        LEFT JOIN NotificationHandler h ON n.HandlerId = h.RecordId
        WHERE n.Type = 'toast'
        ORDER BY n.ArrivalTime DESC
        LIMIT ${Math.max(1, Math.min(60, Number(limit) || 32))}`;
      if (api.prepare(pDb[0], sqlQuery, -1, pStmt, null) !== 0 || !pStmt[0]) {
        return { ok: false, items: [] };
      }
      while (api.step(pStmt[0]) === 100) {
        try {
          const id = Number(api.int64(pStmt[0], 0));
          const arrMs = filetimeToMs(api.int64(pStmt[0], 1));
          const primaryId = String(api.text(pStmt[0], 2) || '');
          const xml = String(api.text(pStmt[0], 3) || '');
          const parsed = parseToastXml(xml, fsApi);
          if (!parsed.title && !parsed.body) continue;
          const appName = friendlyNotifApp(primaryId);
          items.push({
            id,
            time: arrMs,
            primaryId,
            app: appName,
            title: parsed.title || appName,
            body: parsed.body,
            image: parsed.image,
            launch: parsed.launch,
            activationType: parsed.activationType,
          });
        } catch (rowErr) { /* skip single malformed row */ }
      }
      return { ok: true, items };
    } catch (e) {
      return { ok: false, items: [] };
    } finally {
      if (pStmt[0]) try { api.finalize(pStmt[0]); } catch (e) {}
      // Always close pDb[0] even if sqlite3_open_v2 returned non-zero (prevents native SQLite handle leak!)
      if (pDb[0]) try { api.close(pDb[0]); } catch (e) {}
    }
  }

  function callSqliteAsync(fnObj, ...args) {
    return new Promise((resolve, reject) => {
      try {
        fnObj.async(...args, (err, res) => (err ? reject(err) : resolve(res)));
      } catch (e) {
        reject(e);
      }
    });
  }

  async function querySnapshotFileAsync(snapBase, limit = 32) {
    const api = loadSqlite();
    if (!api) return { ok: false, items: [] };
    if (typeof api.open.async !== 'function'
      || typeof api.prepare.async !== 'function'
      || typeof api.step.async !== 'function'
      || typeof api.finalize.async !== 'function'
      || typeof api.close.async !== 'function') {
      return runPhaseFn
        ? runPhaseFn('notifQuery', () => querySnapshotFile(snapBase, limit))
        : querySnapshotFile(snapBase, limit);
    }
    const pDb = [null];
    const items = [];
    const pStmt = [null];
    const imgCache = new Map();
    try {
      // Off-thread open + prepare + step + close via Koffi .async():
      // SQLite WAL replay and B-tree scans execute on libuv worker threads -> 0ms main-thread freeze!
      if ((await callSqliteAsync(api.open, snapBase, pDb, 2 /* SQLITE_OPEN_READWRITE */, null)) !== 0 || !pDb[0]) {
        return { ok: false, items: [] };
      }
      const sqlQuery = `SELECT n.Id, n.ArrivalTime, h.PrimaryId, CAST(n.Payload AS TEXT)
        FROM Notification n
        LEFT JOIN NotificationHandler h ON n.HandlerId = h.RecordId
        WHERE n.Type = 'toast'
        ORDER BY n.ArrivalTime DESC
        LIMIT ${Math.max(1, Math.min(60, Number(limit) || 32))}`;
      if ((await callSqliteAsync(api.prepare, pDb[0], sqlQuery, -1, pStmt, null)) !== 0 || !pStmt[0]) {
        return { ok: false, items: [] };
      }
      while ((await callSqliteAsync(api.step, pStmt[0])) === 100) {
        try {
          const id = Number(api.int64(pStmt[0], 0));
          const arrMs = filetimeToMs(api.int64(pStmt[0], 1));
          const primaryId = String(api.text(pStmt[0], 2) || '');
          const xml = String(api.text(pStmt[0], 3) || '');
          const parsed = parseToastXml(xml, fsApi, { skipImageCheck: true });
          if (!parsed.title && !parsed.body) continue;
          let image = '';
          if (parsed.image) {
            if (imgCache.has(parsed.image)) {
              image = imgCache.get(parsed.image);
            } else {
              let exists = false;
              try {
                if (fsApi.promises && typeof fsApi.promises.access === 'function') {
                  await fsApi.promises.access(parsed.image);
                  exists = true;
                } else {
                  exists = Boolean(fsApi.existsSync(parsed.image));
                }
              } catch (e) {}
              image = exists ? parsed.image : '';
              imgCache.set(parsed.image, image);
            }
          }
          const appName = friendlyNotifApp(primaryId);
          items.push({
            id,
            time: arrMs,
            primaryId,
            app: appName,
            title: parsed.title || appName,
            body: parsed.body,
            image,
            launch: parsed.launch,
            activationType: parsed.activationType,
          });
        } catch (rowErr) { /* skip single malformed row */ }
      }
      return { ok: true, items };
    } catch (e) {
      return { ok: false, items: [] };
    } finally {
      if (pStmt[0]) try { await callSqliteAsync(api.finalize, pStmt[0]); } catch (e) {}
      if (pDb[0]) try { await callSqliteAsync(api.close, pDb[0]); } catch (e) {}
    }
  }

  function readSnapshot(limit = 32, reqGen = generation) {
    const api = loadSqlite();
    if (!api) return { ok: false, items: cachedItems };
    if (onSourceRead) onSourceRead('access', wpnDb);
    if (!fsApi.existsSync(wpnDb)) return { ok: true, items: [] };
    const snapBase = path.join(snapDir, `wpn-${reqGen}-${++snapSeq}.db`);
    try {
      fsApi.mkdirSync(snapDir, { recursive: true });
      // Copy main DB first, then -wal sequentially (never copy live -shm!)
      if (onSourceRead) onSourceRead('copy', wpnDb);
      fsApi.copyFileSync(wpnDb, snapBase);
      const walSrc = wpnDb + '-wal';
      if (fsApi.existsSync(walSrc)) {
        fsApi.copyFileSync(walSrc, snapBase + '-wal');
      }
      return querySnapshotFile(snapBase, limit);
    } catch (e) {
      return { ok: false, items: cachedItems };
    } finally {
      cleanupSnapBaseSync(snapBase);
    }
  }

  const MAX_WPN_DB_BYTES = 24 * 1024 * 1024;
  const MAX_WPN_WAL_BYTES = 16 * 1024 * 1024;

  async function readSnapshotAsync(limit = 32, reqGen = generation) {
    const api = loadSqlite();
    if (!api) return { aborted: false, ok: false, items: cachedItems };
    if (onSourceRead) onSourceRead('access', wpnDb);
    let dbStat = null;
    try {
      dbStat = await fsApi.promises.stat(wpnDb);
    } catch (e) {
      return { aborted: false, ok: true, items: [] };
    }
    if (dbStat && dbStat.size > MAX_WPN_DB_BYTES) {
      return { aborted: false, ok: false, items: cachedItems };
    }
    const snapBase = path.join(snapDir, `wpn-${reqGen}-${++snapSeq}.db`);
    try {
      await fsApi.promises.mkdir(snapDir, { recursive: true });
      // Sequential copy (main DB -> -wal, skip -shm) eliminates torn WAL/SHM races!
      if (onSourceRead) onSourceRead('copy', wpnDb);
      await fsApi.promises.copyFile(wpnDb, snapBase);
      try {
        const walStat = await fsApi.promises.stat(wpnDb + '-wal');
        if (walStat && walStat.size <= MAX_WPN_WAL_BYTES) {
          await fsApi.promises.copyFile(wpnDb + '-wal', snapBase + '-wal');
        }
      } catch (walErr) {
        if (!walErr || walErr.code !== 'ENOENT') throw walErr;
      }
      if (onAfterCopy) {
        await onAfterCopy(snapBase);
      }
      if (!enabled || reqGen !== generation) {
        return { aborted: true, ok: false, items: [] };
      }
      const res = await querySnapshotFileAsync(snapBase, limit);
      if (!enabled || reqGen !== generation) {
        return { aborted: true, ok: false, items: [] };
      }
      return { aborted: false, ok: res.ok, items: res.ok ? res.items : cachedItems };
    } catch (e) {
      if (!enabled || reqGen !== generation) {
        return { aborted: true, ok: false, items: [] };
      }
      return { aborted: false, ok: false, items: cachedItems };
    } finally {
      await cleanupSnapBaseAsync(snapBase);
    }
  }

  function getWpnMtimeKey() {
    try {
      if (onSourceRead) onSourceRead('stat', wpnDb);
      const st1 = fsApi.statSync(wpnDb);
      let s2 = '0:0';
      let s3 = '0:0';
      try { const st2 = fsApi.statSync(wpnDb + '-wal'); s2 = `${st2.mtimeMs}:${st2.size}`; } catch (e) {}
      try { const st3 = fsApi.statSync(wpnDb + '-shm'); s3 = `${st3.mtimeMs}:${st3.size}`; } catch (e) {}
      return `${st1.mtimeMs}:${st1.size}|${s2}|${s3}`;
    } catch (e) {
      return '';
    }
  }

  async function readShmMxFrame(shmPath) {
    if (!fsApi.promises || typeof fsApi.promises.open !== 'function') return 0;
    let fh = null;
    try {
      fh = await fsApi.promises.open(shmPath, 'r');
      const buf = Buffer.allocUnsafe(20);
      const { bytesRead } = await fh.read(buf, 0, 20, 0);
      return bytesRead >= 20 ? buf.readUInt32LE(16) : 0;
    } catch (e) {
      return 0;
    } finally {
      if (fh) try { await fh.close(); } catch (e) {}
    }
  }

  async function getWpnMtimeKeyAsync() {
    try {
      if (onSourceRead) onSourceRead('stat', wpnDb);
      const [st1, st2, st3, mxFrame] = await Promise.all([
        fsApi.promises.stat(wpnDb),
        fsApi.promises.stat(wpnDb + '-wal').catch(() => null),
        fsApi.promises.stat(wpnDb + '-shm').catch(() => null),
        readShmMxFrame(wpnDb + '-shm'),
      ]);
      const s2 = st2 ? `${st2.mtimeMs}:${st2.size}` : '0:0';
      const s3 = st3 ? `${st3.mtimeMs}:${st3.size}` : '0:0';
      return `${st1.mtimeMs}:${st1.size}|${s2}|${s3}|${mxFrame}`;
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
    const maxFreshId = fresh.reduce((mx, it) => Math.max(mx, it.id || 0), 0);
    const maxFreshTime = fresh.reduce((mx, it) => Math.max(mx, it.time || 0), 0);
    if (!initialized) {
      initialized = true;
      highWaterId = maxFreshId;
      highWaterTime = maxFreshTime;
    } else {
      // Handle Windows recreating wpndatabase.db (IDs restart from 1 < old highWaterId)
      if (fresh.length > 0 && maxFreshId < highWaterId && maxFreshTime > highWaterTime) {
        highWaterId = 0;
      }
      for (const it of fresh) {
        if (it.id > highWaterId && !dismissedIds.has(it.id)) {
          newItems.push(it);
        }
      }
      if (newItems.length) {
        highWaterId = Math.max(highWaterId, ...newItems.map((x) => x.id));
        unreadCount = Math.min(99, unreadCount + newItems.length);
      }
      if (maxFreshTime > highWaterTime) highWaterTime = maxFreshTime;
    }
    cachedItems = fresh;
    // Bound dismissedIds over multi-day uptime
    if (dismissedIds.size > 400) {
      const liveSet = new Set(fresh.map((x) => x.id));
      for (const id of dismissedIds) {
        if (!liveSet.has(id)) dismissedIds.delete(id);
      }
    }
    return { changed: true, newItems, items: getVisibleItems(), unreadCount };
  }

  /**
   * Poll Windows Notification DB (fast mtime+size check; only reads SQLite when WPN wrote changes).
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
    const res = readSnapshot(36, reqGen);
    if (!enabled || reqGen !== generation) {
      cleanupSnapshots();
      return emptyResult();
    }
    if (!res || !res.ok) {
      return { changed: false, newItems: [], items: getVisibleItems(), unreadCount };
    }
    lastMtimeKey = key;
    return applyFreshItems(res.items);
  }

  async function pollAsync(force = false) {
    if (!enabled) return emptyResult();
    if (activePoll) {
      if (activePollGen === generation) return activePoll;
      try { await activePoll; } catch (e) {}
      if (!enabled) return emptyResult();
    }
    const key = await getWpnMtimeKeyAsync();
    if (!enabled) return emptyResult();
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
        if (!res.ok) {
          // Transient EBUSY / torn copy: keep existing notifications & retry on next poll!
          return { changed: false, newItems: [], items: getVisibleItems(), unreadCount };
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
    if (initOpts && typeof initOpts.runPhase === 'function') {
      runPhaseFn = initOpts.runPhase;
    }
    if (initOpts && initOpts.enabled !== undefined) {
      setEnabled(initOpts.enabled);
    }
    return enabled;
  }

  function isEnabled() {
    return enabled;
  }

  function markRead() {
    unreadCount = 0;
  }

  function getUnreadCount() {
    return enabled ? unreadCount : 0;
  }

  function dismiss(id) {
    dismissedIds.add(id);
    if (unreadCount > 0) unreadCount--;
    return getVisibleItems();
  }

  function clearAll() {
    for (const it of cachedItems) dismissedIds.add(it.id);
    unreadCount = 0;
    return [];
  }

  return {
    init,
    poll,
    pollAsync,
    setEnabled,
    isEnabled,
    cleanupSnapshots,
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
  decodeXmlEntities,
  friendlyNotifApp,
  parseToastXml,
};

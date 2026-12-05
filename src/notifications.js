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

const WPN_DIR = path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'Windows', 'Notifications');
const WPN_DB = path.join(WPN_DIR, 'wpndatabase.db');
const SNAP_DIR = path.join(os.tmpdir(), 'macdesk-wpn-snap');

let lastMtimeKey = '';
let cachedItems = [];
let highWaterId = 0;
let initialized = false;
const dismissedIds = new Set();
let unreadCount = 0;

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

function parseToastXml(xml) {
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
    let src = decodeXmlEntities(imgAny[1]).replace(/^file:\/\/\//i, '');
    if (src && fs.existsSync(src)) image = src;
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

function querySnapshotFile(snapBase, limit = 32) {
  const api = ensureSqlite();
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
        const parsed = parseToastXml(xml);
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
  const api = ensureSqlite();
  if (!api || !fs.existsSync(WPN_DB)) return [];
  try {
    fs.mkdirSync(SNAP_DIR, { recursive: true });
    const snapBase = path.join(SNAP_DIR, 'wpn.db');
    for (const suf of ['', '-wal', '-shm']) {
      const src = WPN_DB + suf;
      const dst = snapBase + suf;
      if (fs.existsSync(src)) {
        fs.copyFileSync(src, dst);
      } else if (fs.existsSync(dst)) {
        try { fs.unlinkSync(dst); } catch (e) {}
      }
    }
    return querySnapshotFile(snapBase, limit);
  } catch (e) {
    return cachedItems;
  }
}

async function readSnapshotAsync(limit = 32) {
  const api = ensureSqlite();
  if (!api) return [];
  try {
    await fs.promises.access(WPN_DB);
  } catch (e) {
    return [];
  }
  try {
    await fs.promises.mkdir(SNAP_DIR, { recursive: true });
    const snapBase = path.join(SNAP_DIR, 'wpn.db');
    await Promise.all(['', '-wal', '-shm'].map(async (suf) => {
      const src = WPN_DB + suf;
      const dst = snapBase + suf;
      try {
        await fs.promises.copyFile(src, dst);
      } catch (e) {
        if (e && e.code === 'ENOENT') {
          await fs.promises.unlink(dst).catch(() => {});
        }
      }
    }));
    return querySnapshotFile(snapBase, limit);
  } catch (e) {
    return cachedItems;
  }
}

function getWpnMtimeKey() {
  try {
    const s1 = fs.existsSync(WPN_DB) ? fs.statSync(WPN_DB).mtimeMs : 0;
    const wal = WPN_DB + '-wal';
    const s2 = fs.existsSync(wal) ? fs.statSync(wal).mtimeMs : 0;
    return `${s1}|${s2}`;
  } catch (e) {
    return '';
  }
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
  const key = getWpnMtimeKey();
  if (!key) return { changed: false, newItems: [], items: getVisibleItems(), unreadCount };
  if (!force && initialized && key === lastMtimeKey) {
    return { changed: false, newItems: [], items: getVisibleItems(), unreadCount };
  }
  lastMtimeKey = key;
  return applyFreshItems(readSnapshot(36));
}

let pollInFlight = null;
async function pollAsync(force = false) {
  const key = getWpnMtimeKey();
  if (!key) return { changed: false, newItems: [], items: getVisibleItems(), unreadCount };
  if (!force && initialized && key === lastMtimeKey) {
    return { changed: false, newItems: [], items: getVisibleItems(), unreadCount };
  }
  if (pollInFlight) return pollInFlight;
  lastMtimeKey = key;
  pollInFlight = readSnapshotAsync(36)
    .then((fresh) => applyFreshItems(fresh))
    .catch(() => ({ changed: false, newItems: [], items: getVisibleItems(), unreadCount }))
    .finally(() => { pollInFlight = null; });
  return pollInFlight;
}

function getVisibleItems() {
  return cachedItems.filter((it) => !dismissedIds.has(it.id));
}

function getUnreadCount() {
  return unreadCount;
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

module.exports = { poll, pollAsync, getVisibleItems, getUnreadCount, markRead, dismiss, clearAll };

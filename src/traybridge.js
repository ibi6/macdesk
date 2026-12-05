'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const helperPaths = require('./helper-paths');

const IDLE_SHUTDOWN_MS = 45000;
const CMD_TIMEOUT_MS = 3200;
const COMPILE_RETRY_MS = 5 * 60 * 1000;
const BACKOFF_MIN_MS = 1000;
const BACKOFF_MAX_MS = 30000;

let exePath = null;
let compileCooldownUntil = 0;
let spawnBlockedUntil = 0;
let backoffMs = 0;
let proc = null;
let idleTimer = null;
let nextReqId = 0;
let consecutiveTimeouts = 0;
const waiters = new Map(); // reqId -> fn(val)
let listInFlight = null;
let cachedItems = [];
let cachedAt = 0;

function findCsc() {
  const win = process.env.SystemRoot || 'C:\\Windows';
  const list = [
    path.join(win, 'Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe'),
    path.join(win, 'Microsoft.NET\\Framework\\v4.0.30319\\csc.exe'),
  ];
  return list.find((p) => fs.existsSync(p)) || null;
}

function ensureHelper() {
  if (exePath && fs.existsSync(exePath)) return exePath;
  const now = Date.now();
  if (compileCooldownUntil && now < compileCooldownUntil) return null;

  const srcPath = path.join(__dirname, 'native-helpers', 'traybridge.cs');
  let exeName;
  try {
    if (!fs.existsSync(srcPath)) {
      compileCooldownUntil = now + COMPILE_RETRY_MS;
      return null;
    }
    const src = fs.readFileSync(srcPath, 'utf8');
    const hash = crypto.createHash('md5').update(src).digest('hex').slice(0, 8);
    exeName = `macdesk-tray-${hash}.exe`;
  } catch (e) {
    console.error('traybridge: cannot read source:', e && e.message);
    compileCooldownUntil = now + COMPILE_RETRY_MS;
    return null;
  }

  const existing = helperPaths.findExistingHelper(exeName);
  if (existing) {
    exePath = existing;
    compileCooldownUntil = 0;
    return exePath;
  }

  const csc = findCsc();
  if (!csc) {
    console.error('traybridge: csc.exe not found');
    compileCooldownUntil = now + COMPILE_RETRY_MS;
    return null;
  }
  const outDir = helperPaths.getWritableBinDir();
  const out = path.join(outDir, exeName);
  try {
    fs.mkdirSync(outDir, { recursive: true });
    const srcForCsc = helperPaths.getCompilableSource(srcPath);
    const r = spawnSync(csc, [
      '/nologo', '/optimize', '/platform:x64', '/target:exe',
      `/out:${out}`, '/r:System.Drawing.dll', srcForCsc,
    ], { windowsHide: true, encoding: 'utf8', timeout: 30000 });
    if (r.status === 0 && fs.existsSync(out)) {
      helperPaths.cleanupOldHelpers(/^macdesk-tray.*\.exe$/i, exeName);
      exePath = out;
      compileCooldownUntil = 0;
      return exePath;
    }
    console.error('traybridge compile failed:', (r.error && r.error.message) || (r.stderr || r.stdout || '').trim());
  } catch (e) {
    console.error('traybridge compile exception:', e && e.message);
  }
  compileCooldownUntil = now + COMPILE_RETRY_MS;
  return null;
}

function bumpIdleTimer() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => stop(), IDLE_SHUTDOWN_MS);
  if (idleTimer.unref) idleTimer.unref();
}

function flushWaiters(fallback) {
  const list = [...waiters.values()];
  waiters.clear();
  for (const w of list) { try { w(fallback); } catch (e) {} }
}

function isProcAlive(p) {
  return Boolean(p && p.exitCode === null && p.signalCode === null && !p.killed && p.stdin && !p.stdin.destroyed && p.stdin.writable);
}

function ensureDaemon() {
  if (isProcAlive(proc)) return proc;
  const now = Date.now();
  if (spawnBlockedUntil && now < spawnBlockedUntil) return null;
  const bin = ensureHelper();
  if (!bin) return null;
  let p;
  try {
    p = spawn(bin, ['daemon'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (e) {
    backoffMs = Math.min(BACKOFF_MAX_MS, backoffMs ? backoffMs * 2 : BACKOFF_MIN_MS);
    spawnBlockedUntil = Date.now() + backoffMs;
    return null;
  }
  proc = p;
  consecutiveTimeouts = 0;
  const startedAt = Date.now();
  p.on('error', () => {
    if (proc === p) {
      proc = null;
      flushWaiters(null);
      backoffMs = Math.min(BACKOFF_MAX_MS, backoffMs ? backoffMs * 2 : BACKOFF_MIN_MS);
      spawnBlockedUntil = Date.now() + backoffMs;
    }
  });
  p.stdin.on('error', () => {});
  p.stdout.on('error', () => {});
  p.stderr.on('error', () => {});
  p.stderr.on('data', () => {});

  let buf = '';
  p.stdout.setEncoding('utf8');
  p.stdout.on('data', (d) => {
    buf += d;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (proc !== p || !line.startsWith('RES ')) continue;
      consecutiveTimeouts = 0;
      const body = line.slice(4);
      const m = /^(\d+)\s+([\s\S]*)$/.exec(body);
      if (m) {
        const id = m[1];
        const w = waiters.get(id);
        if (w) {
          waiters.delete(id);
          try { w(JSON.parse(m[2])); } catch (e) { w(null); }
        }
      } else {
        // Legacy bare RES fallback
        const firstKey = waiters.keys().next().value;
        if (firstKey !== undefined) {
          const w = waiters.get(firstKey);
          waiters.delete(firstKey);
          try { w(JSON.parse(body)); } catch (e) { w(null); }
        }
      }
    }
  });
  p.on('exit', () => {
    if (proc === p) {
      proc = null;
      flushWaiters(null);
      if (Date.now() - startedAt < 5000) {
        backoffMs = Math.min(BACKOFF_MAX_MS, backoffMs ? backoffMs * 2 : BACKOFF_MIN_MS);
        spawnBlockedUntil = Date.now() + backoffMs;
      } else {
        backoffMs = 0;
        spawnBlockedUntil = 0;
      }
    }
  });
  bumpIdleTimer();
  return p;
}

function sendDaemon(cmd, fallback) {
  return new Promise((resolve) => {
    const p = ensureDaemon();
    if (!isProcAlive(p)) return resolve(fallback);
    bumpIdleTimer();
    const id = String(++nextReqId);
    let done = false;
    const finish = (val) => {
      if (done) return;
      done = true;
      clearTimeout(t);
      waiters.delete(id);
      resolve(val == null ? fallback : val);
    };
    const t = setTimeout(() => {
      consecutiveTimeouts++;
      finish(fallback);
      if (consecutiveTimeouts >= 3) stop();
    }, CMD_TIMEOUT_MS);
    if (t.unref) t.unref();
    waiters.set(id, finish);
    try {
      p.stdin.write(`REQ ${id} ${cmd}\n`);
    } catch (e) {
      finish(fallback);
    }
  });
}

async function listTrayIcons(excludePid = process.pid) {
  if (listInFlight) return listInFlight;
  const pid = Math.max(0, Math.trunc(Number(excludePid) || 0));
  const run = sendDaemon(`LIST ${pid}`, null)
    .then((res) => {
      if (Array.isArray(res)) {
        cachedItems = res;
        cachedAt = Date.now();
        return res;
      }
      return cachedItems;
    })
    .finally(() => {
      if (listInFlight === run) listInFlight = null;
    });
  listInFlight = run;
  return run;
}

function peekTrayIcons() {
  return { items: cachedItems, cachedAt };
}

async function clickTrayIcon(item, kind, screenX, screenY) {
  if (!item || !item.hwnd) return { ok: false };
  const hwndStr = String(item.hwnd).replace(/\D/g, '');
  if (!hwndStr) return { ok: false };
  const safeKind = (kind === 'right' || kind === 'dbl') ? kind : 'left';
  const uid = Math.max(0, Math.trunc(Number(item.uID) || 0));
  const msg = Math.max(0, Math.trunc(Number(item.msg) || 0));
  const ver = Number(item.ver) === 4 ? 4 : 0;
  const cmd = `CLICK ${hwndStr} ${uid} ${msg} ${safeKind} ${Math.round(screenX || 0)} ${Math.round(screenY || 0)} ${ver}`;
  return sendDaemon(cmd, { ok: false });
}

async function closeTrayApp(pid, force = false) {
  const safePid = Math.max(0, Math.trunc(Number(pid) || 0));
  if (!safePid) return { ok: false };
  return sendDaemon(`CLOSE ${safePid} ${force ? 1 : 0}`, { ok: false });
}

function stop() {
  clearTimeout(idleTimer);
  idleTimer = null;
  if (!proc) return;
  const p = proc;
  proc = null;
  flushWaiters(null);
  const t = setTimeout(() => { try { if (p.exitCode === null && p.signalCode === null) p.kill(); } catch (e) {} }, 250);
  if (t.unref) t.unref();
  p.once('exit', () => clearTimeout(t));
  try { if (p.stdin && p.stdin.writable) { p.stdin.write('QUIT\n'); p.stdin.end(); } } catch (e) {}
}

module.exports = { ensureHelper, listTrayIcons, peekTrayIcons, clickTrayIcon, closeTrayApp, stop };

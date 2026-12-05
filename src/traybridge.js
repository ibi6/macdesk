'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { app } = require('electron');

const IDLE_SHUTDOWN_MS = 45000;
const CMD_TIMEOUT_MS = 2800;

let exePath = null;
let proc = null;
let idleTimer = null;
let waiters = [];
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
  const srcPath = path.join(__dirname, 'native-helpers', 'traybridge.cs');
  if (!fs.existsSync(srcPath)) return null;
  const src = fs.readFileSync(srcPath, 'utf8');
  const hash = crypto.createHash('md5').update(src).digest('hex').slice(0, 8);
  const binDir = path.join(__dirname, '..', 'bin');
  const bundled = path.join(binDir, `macdesk-tray-${hash}.exe`);
  if (fs.existsSync(bundled)) { exePath = bundled; return exePath; }

  const outDir = app && app.isReady() ? path.join(app.getPath('userData'), 'bin') : binDir;
  const out = path.join(outDir, `macdesk-tray-${hash}.exe`);
  if (fs.existsSync(out)) { exePath = out; return exePath; }

  const csc = findCsc();
  if (!csc) return null;
  fs.mkdirSync(outDir, { recursive: true });
  const r = spawnSync(csc, [
    '/nologo', '/optimize', '/platform:x64', '/target:exe',
    `/out:${out}`, '/r:System.Drawing.dll', srcPath,
  ], { windowsHide: true, encoding: 'utf8', timeout: 30000 });
  if (r.status === 0 && fs.existsSync(out)) {
    exePath = out;
    return exePath;
  }
  return null;
}

function bumpIdleTimer() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => stop(), IDLE_SHUTDOWN_MS);
  if (idleTimer.unref) idleTimer.unref();
}

function flushWaiters(fallback) {
  const list = waiters;
  waiters = [];
  for (const w of list) { try { w(fallback); } catch (e) {} }
}

function ensureDaemon() {
  if (proc && proc.exitCode === null) return proc;
  const bin = ensureHelper();
  if (!bin) return null;
  let p;
  try {
    p = spawn(bin, ['daemon'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (e) {
    return null;
  }
  proc = p;
  p.on('error', () => { if (proc === p) { proc = null; flushWaiters(null); } });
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
      if (proc !== p) continue;
      if (line.startsWith('RES ')) {
        const w = waiters.shift();
        if (w) {
          try { w(JSON.parse(line.slice(4))); } catch (e) { w(null); }
        }
      }
    }
  });
  p.on('exit', () => {
    if (proc === p) {
      proc = null;
      flushWaiters(null);
    }
  });
  bumpIdleTimer();
  return p;
}

function sendDaemon(cmd, fallback) {
  return new Promise((resolve) => {
    const p = ensureDaemon();
    if (!p || !p.stdin || !p.stdin.writable) return resolve(fallback);
    bumpIdleTimer();
    let done = false;
    const finish = (val) => {
      if (done) return;
      done = true;
      clearTimeout(t);
      resolve(val == null ? fallback : val);
    };
    const t = setTimeout(() => {
      const i = waiters.indexOf(finish);
      if (i >= 0) waiters.splice(i, 1);
      finish(fallback);
    }, CMD_TIMEOUT_MS);
    waiters.push(finish);
    try {
      p.stdin.write(cmd + '\n');
    } catch (e) {
      const i = waiters.indexOf(finish);
      if (i >= 0) waiters.splice(i, 1);
      finish(fallback);
    }
  });
}

async function listTrayIcons(excludePid = process.pid) {
  const res = await sendDaemon(`LIST ${excludePid || 0}`, null);
  if (Array.isArray(res)) {
    cachedItems = res;
    cachedAt = Date.now();
    return res;
  }
  return cachedItems;
}

function peekTrayIcons() {
  return { items: cachedItems, cachedAt };
}

async function clickTrayIcon(item, kind, screenX, screenY) {
  if (!item || !item.hwnd) return { ok: false };
  const cmd = `CLICK ${item.hwnd} ${item.uID || 0} ${item.msg || 0} ${kind || 'left'} ${Math.round(screenX || 0)} ${Math.round(screenY || 0)} ${item.ver || 0}`;
  return sendDaemon(cmd, { ok: false });
}

async function closeTrayApp(pid, force = false) {
  if (!pid) return { ok: false };
  return sendDaemon(`CLOSE ${Math.trunc(Number(pid) || 0)} ${force ? 1 : 0}`, { ok: false });
}

function stop() {
  clearTimeout(idleTimer);
  idleTimer = null;
  if (!proc) return;
  const p = proc;
  proc = null;
  flushWaiters(null);
  try { if (p.stdin && p.stdin.writable) { p.stdin.write('QUIT\n'); p.stdin.end(); } } catch (e) {}
  const t = setTimeout(() => { try { if (p.exitCode === null) p.kill(); } catch (e) {} }, 250);
  if (t.unref) t.unref();
}

module.exports = { ensureHelper, listTrayIcons, peekTrayIcons, clickTrayIcon, closeTrayApp, stop };

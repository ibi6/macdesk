'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');
const sysctrl = require('./sysctrl');
const helperPaths = require('./helper-paths');

const CS_SRC = path.join(__dirname, 'native-helpers', 'keyhook.cs');
const WIN_ROOT = process.env.SystemRoot || 'C:\\Windows';
const CSC_PATHS = [
  path.join(WIN_ROOT, 'Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe'),
  path.join(WIN_ROOT, 'Microsoft.NET\\Framework\\v4.0.30319\\csc.exe'),
];
const COMPILE_RETRY_MS = 5 * 60 * 1000;

let proc = null;
let ready = false;
let embeddedMode = false;
let pingTimer = null;
let cachedExe = null;
let compileCooldownUntil = 0;
let currentFlags = { winTap: false, winS: false, winA: false, volKeys: false, mediaObserve: false };
let handlers = {};

function anyFlagOn(f) {
  return Boolean(f && (f.winTap || f.winS || f.winA || f.volKeys || f.mediaObserve));
}

function dispatchEvent(line) {
  if (line === 'WIN_TAP' && handlers.onWinTap) handlers.onWinTap();
  else if (line === 'WIN_S' && handlers.onWinS) handlers.onWinS();
  else if (line === 'WIN_A' && handlers.onWinA) handlers.onWinA();
  else if (line === 'VOL_UP' && handlers.onVolKey) handlers.onVolKey('up', false);
  else if (line === 'VOL_UP_FINE' && handlers.onVolKey) handlers.onVolKey('up', true);
  else if (line === 'VOL_DOWN' && handlers.onVolKey) handlers.onVolKey('down', false);
  else if (line === 'VOL_DOWN_FINE' && handlers.onVolKey) handlers.onVolKey('down', true);
  else if (line === 'VOL_MUTE' && handlers.onVolKey) handlers.onVolKey('mute', false);
  else if (line === 'MEDIA_PLAYPAUSE' && handlers.onMediaKey) handlers.onMediaKey('playpause');
  else if (line === 'MEDIA_NEXT' && handlers.onMediaKey) handlers.onMediaKey('next');
  else if (line === 'MEDIA_PREV' && handlers.onMediaKey) handlers.onMediaKey('prev');
}

function ensureBinary() {
  if (cachedExe && fs.existsSync(cachedExe)) return cachedExe;
  const now = Date.now();
  if (compileCooldownUntil && now < compileCooldownUntil) return null;

  let exeName;
  try {
    const hash = crypto.createHash('sha1').update(fs.readFileSync(CS_SRC)).digest('hex').slice(0, 8);
    exeName = `macdesk-keyhook-${hash}.exe`;
  } catch (e) {
    console.error('keyhook: cannot read source:', e && e.message);
    compileCooldownUntil = now + COMPILE_RETRY_MS;
    return null;
  }

  const existing = helperPaths.findExistingHelper(exeName);
  if (existing) {
    cachedExe = existing;
    compileCooldownUntil = 0;
    return existing;
  }

  const csc = CSC_PATHS.find((p) => fs.existsSync(p));
  if (!csc) {
    console.error('keyhook: csc.exe not found');
    compileCooldownUntil = now + COMPILE_RETRY_MS;
    return null;
  }
  const outDir = helperPaths.getWritableBinDir();
  const exePath = path.join(outDir, exeName);
  try {
    fs.mkdirSync(outDir, { recursive: true });
    const srcForCsc = helperPaths.getCompilableSource(CS_SRC);
    execFileSync(csc, ['/nologo', '/optimize+', '/target:exe', `/out:${exePath}`, srcForCsc], {
      windowsHide: true,
      timeout: 30000,
    });
    helperPaths.cleanupOldHelpers(/^macdesk-keyhook.*\.exe$/i, exeName);
    if (fs.existsSync(exePath)) {
      cachedExe = exePath;
      compileCooldownUntil = 0;
      return exePath;
    }
    compileCooldownUntil = now + COMPILE_RETRY_MS;
    return null;
  } catch (e) {
    console.error('keyhook compile failed:', e && e.message);
    compileCooldownUntil = now + COMPILE_RETRY_MS;
    return null;
  }
}

function stopStandaloneProc() {
  clearInterval(pingTimer);
  pingTimer = null;
  if (!proc) return;
  const p = proc;
  proc = null;
  ready = false;
  const killTimer = setTimeout(() => {
    try { if (p.exitCode === null && p.signalCode === null) p.kill(); } catch (e) {}
  }, 200);
  if (killTimer.unref) killTimer.unref();
  p.once('exit', () => clearTimeout(killTimer));
  try { if (p.stdin && p.stdin.writable) { p.stdin.write('QUIT\n'); p.stdin.end(); } } catch (e) {}
}

function start(flags, cbs) {
  currentFlags = { ...currentFlags, ...flags };
  handlers = cbs || {};

  if (!anyFlagOn(currentFlags)) {
    stop();
    return false;
  }

  // Prefer embedded hook inside already-running sysctrl helper -> eliminates an entire .NET CLR process (~12MB RAM!)
  // Do NOT send KEYHOOK 0 before KEYHOOK 1 when staying in embeddedMode (prevents EmbeddedKeyHook Stop/Configure race!).
  if (typeof sysctrl.setKeyHook === 'function' && sysctrl.getPid()) {
    stopStandaloneProc();
    embeddedMode = true;
    ready = true;
    sysctrl.setKeyHook(currentFlags, dispatchEvent);
    return true;
  }

  stopStandaloneProc();
  const exePath = ensureBinary();
  if (!exePath) {
    // Pre-register keyhook flags with sysctrl so once sysctrl recovers on backoff retry, hooks activate automatically!
    if (typeof sysctrl.setKeyHook === 'function') {
      embeddedMode = true;
      ready = false;
      sysctrl.setKeyHook(currentFlags, dispatchEvent);
    }
    return false;
  }

  if (embeddedMode) {
    embeddedMode = false;
    if (typeof sysctrl.setKeyHook === 'function') sysctrl.setKeyHook(null, null);
  }

  const args = [
    currentFlags.winTap ? '1' : '0',
    currentFlags.winS ? '1' : '0',
    currentFlags.winA ? '1' : '0',
    currentFlags.volKeys ? '1' : '0',
    currentFlags.mediaObserve ? '1' : '0',
  ];

  let p;
  try {
    p = spawn(exePath, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (e) {
    console.error('keyhook spawn failed:', e && e.message);
    return false;
  }
  proc = p;
  ready = false;

  p.on('error', (e) => {
    console.error('keyhook process error:', e && e.message);
    if (proc === p) {
      proc = null;
      ready = false;
      clearInterval(pingTimer);
      pingTimer = null;
    }
  });
  p.stdin.on('error', () => {});
  p.stdout.on('error', () => {});
  p.stderr.on('error', () => {});

  let buf = '';
  p.stdout.setEncoding('utf8');
  p.stdout.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (proc !== p) continue;
      if (line === 'READY') ready = true;
      else dispatchEvent(line);
    }
  });

  p.stderr.setEncoding('utf8');
  p.stderr.on('data', (d) => console.error('keyhook stderr:', String(d).trim()));
  p.on('exit', () => {
    if (proc === p) {
      proc = null;
      ready = false;
      clearInterval(pingTimer);
      pingTimer = null;
    }
  });
  // Dead-man heartbeat every 1.5s: if Electron ever hangs, keyhook stops swallowing keys after 5s
  clearInterval(pingTimer);
  pingTimer = setInterval(() => {
    if (proc !== p || p.exitCode !== null) { clearInterval(pingTimer); pingTimer = null; return; }
    try { p.stdin.write('PING\n'); } catch (e) {}
  }, 1500);
  if (pingTimer.unref) pingTimer.unref();
  return true;
}

function update(flags) {
  currentFlags = { ...currentFlags, ...flags };
  if (!anyFlagOn(currentFlags)) {
    stop();
    return;
  }
  if (embeddedMode || (typeof sysctrl.setKeyHook === 'function' && sysctrl.getPid() && !proc)) {
    stopStandaloneProc();
    embeddedMode = true;
    ready = Boolean(sysctrl.getPid());
    sysctrl.setKeyHook(currentFlags, dispatchEvent);
    return;
  }
  if (!proc || proc.exitCode !== null) {
    start(currentFlags, handlers);
    return;
  }
  try {
    proc.stdin.write(`CFG ${currentFlags.winTap ? 1 : 0} ${currentFlags.winS ? 1 : 0} ${currentFlags.winA ? 1 : 0} ${currentFlags.volKeys ? 1 : 0} ${currentFlags.mediaObserve ? 1 : 0}\n`);
  } catch (e) {}
}

function stop() {
  if (embeddedMode) {
    embeddedMode = false;
    ready = false;
    if (typeof sysctrl.setKeyHook === 'function') sysctrl.setKeyHook(null, null);
  }
  stopStandaloneProc();
}

function isRunning() {
  if (embeddedMode) return anyFlagOn(currentFlags) && (typeof sysctrl.isKeyHookActive === 'function' ? (sysctrl.isKeyHookActive() || Boolean(sysctrl.getPid())) : Boolean(sysctrl.getPid()));
  return Boolean(proc && ready);
}
function getPid() {
  if (embeddedMode) return sysctrl.getPid();
  return (proc && proc.exitCode === null) ? proc.pid : 0;
}

module.exports = { ensureBinary, start, update, stop, isRunning, getPid };

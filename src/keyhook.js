'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');
const sysctrl = require('./sysctrl');
const helperPaths = require('./helper-paths');

const CS_SRC = path.join(__dirname, 'native-helpers', 'keyhook.cs');
const CSC_PATHS = [
  'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe',
  'C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe',
];

let proc = null;
let ready = false;
let embeddedMode = false;
let pingTimer = null;
let currentFlags = { winTap: false, winS: false, winA: false, volKeys: false, mediaObserve: false };
let handlers = {};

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

function targetExeName() {
  const hash = crypto.createHash('sha1').update(fs.readFileSync(CS_SRC)).digest('hex').slice(0, 8);
  return `macdesk-keyhook-${hash}.exe`;
}

function ensureBinary() {
  const exeName = targetExeName();
  const existing = helperPaths.findExistingHelper(exeName);
  if (existing) return existing;

  const csc = CSC_PATHS.find((p) => fs.existsSync(p));
  if (!csc) {
    console.error('keyhook: csc.exe not found');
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
    return fs.existsSync(exePath) ? exePath : null;
  } catch (e) {
    console.error('keyhook compile failed:', e.message);
    return null;
  }
}

function start(flags, cbs) {
  stop();
  currentFlags = { ...currentFlags, ...flags };
  handlers = cbs || {};

  if (!currentFlags.winTap && !currentFlags.winS && !currentFlags.winA && !currentFlags.volKeys && !currentFlags.mediaObserve) return false;

  // Prefer embedded hook inside already-running sysctrl helper -> eliminates an entire .NET CLR process (~12MB RAM!)
  if (typeof sysctrl.setKeyHook === 'function' && sysctrl.getPid()) {
    embeddedMode = true;
    ready = true;
    sysctrl.setKeyHook(currentFlags, dispatchEvent);
    return true;
  }
  embeddedMode = false;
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
    console.error('keyhook spawn failed:', e.message);
    return false;
  }
  proc = p;
  ready = false;

  // Never let EPIPE / spawn errors after helper death become an uncaughtException
  p.on('error', (e) => {
    console.error('keyhook process error:', e && e.message);
    if (proc === p) { proc = null; ready = false; }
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
      if (proc !== p) continue; // stale process (replaced by a newer start())
      if (line === 'READY') {
        ready = true;
      } else if (line === 'WIN_TAP' && handlers.onWinTap) {
        handlers.onWinTap();
      } else if (line === 'WIN_S' && handlers.onWinS) {
        handlers.onWinS();
      } else if (line === 'WIN_A' && handlers.onWinA) {
        handlers.onWinA();
      } else if (line === 'VOL_UP' && handlers.onVolKey) {
        handlers.onVolKey('up', false);
      } else if (line === 'VOL_UP_FINE' && handlers.onVolKey) {
        handlers.onVolKey('up', true);
      } else if (line === 'VOL_DOWN' && handlers.onVolKey) {
        handlers.onVolKey('down', false);
      } else if (line === 'VOL_DOWN_FINE' && handlers.onVolKey) {
        handlers.onVolKey('down', true);
      } else if (line === 'VOL_MUTE' && handlers.onVolKey) {
        handlers.onVolKey('mute', false);
      } else if (line === 'MEDIA_PLAYPAUSE' && handlers.onMediaKey) {
        handlers.onMediaKey('playpause');
      } else if (line === 'MEDIA_NEXT' && handlers.onMediaKey) {
        handlers.onMediaKey('next');
      } else if (line === 'MEDIA_PREV' && handlers.onMediaKey) {
        handlers.onMediaKey('prev');
      }
    }
  });

  p.stderr.setEncoding('utf8');
  p.stderr.on('data', (d) => console.error('keyhook stderr:', String(d).trim()));
  // Only clear the module reference if it still points at THIS process; an old process exiting after
  // start() spawned a new one must not orphan the new hook.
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
  const anyOn = currentFlags.winTap || currentFlags.winS || currentFlags.winA || currentFlags.volKeys || currentFlags.mediaObserve;
  if (!anyOn) {
    stop();
    return;
  }
  if (embeddedMode || (typeof sysctrl.setKeyHook === 'function' && sysctrl.getPid() && !proc)) {
    embeddedMode = true;
    ready = true;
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
  clearInterval(pingTimer);
  pingTimer = null;
  if (embeddedMode) {
    embeddedMode = false;
    ready = false;
    if (typeof sysctrl.setKeyHook === 'function') sysctrl.setKeyHook(null, null);
  }
  if (!proc) return;
  const p = proc;
  proc = null;
  ready = false;
  try { p.stdin.write('QUIT\n'); p.stdin.end(); } catch (e) {}
  setTimeout(() => { try { if (p.exitCode === null && p.signalCode === null) p.kill(); } catch (e) {} }, 200);
}

function isRunning() {
  if (embeddedMode) return Boolean(sysctrl.getPid());
  return Boolean(proc && ready);
}
function getPid() {
  if (embeddedMode) return sysctrl.getPid();
  return (proc && proc.exitCode === null) ? proc.pid : 0;
}

module.exports = { ensureBinary, start, update, stop, isRunning, getPid };

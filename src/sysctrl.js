'use strict';
// Persistent native CoreAudio Volume + WMI Display Brightness helper (<2ms latency per call).
// Also hosts the CRASH GUARD: if Electron dies without sending QUIT, the helper notices stdin EOF and
// restores the Windows taskbar / auto-hide state / gamma ramp / appbars described by the last GUARD.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');
const helperPaths = require('./helper-paths');

const CS_SRC = path.join(__dirname, 'native-helpers', 'sysctrl.cs');
const CSC_PATHS = [
  'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe',
  'C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe',
];

const COMPILE_RETRY_MS = 5 * 60 * 1000; // don't re-run csc for 5 min after a failed build
const BACKOFF_MIN_MS = 1000;
const BACKOFF_MAX_MS = 60000;
const STABLE_MS = 30000; // a helper that lived this long resets the backoff
const WAIT_TIMEOUT_MS = 1500;

let proc = null;
let state = { volume: 50, muted: false, brightness: -1, briMode: 'none', rxBps: 0, txBps: 0, deviceName: '扬声器' };
let media = { active: false, playing: false, title: '', artist: '', app: '', art: '', pos: 0, dur: 0, canSeek: false, posAt: 0, sessions: [] };
let audioActive = { active: false, pid: 0, exe: '', name: '', peak: 0 };
let privacy = { mic: [], cam: [] };
let audioDetail = { volume: 50, muted: false, defaultId: '', defaultName: '扬声器', devices: [], sessions: [] };
let prevNet = null;
let recycleCount = 0;
let onRecycleCb = null;
let waiters = [];
let audioWaiters = [];
let onChangeCb = null;
let onMediaCb = null;
let onVolEventCb = null;
let onDevChangeCb = null;
let onAuxCb = null;

let guard = null;          // latest crash-guard object (re-sent after every respawn)
let hideOsdFlag = false;   // latest Win10 native black OSD suppression flag (re-sent after respawn)
let keyHookFlags = null;   // embedded low-level keyboard hook flags (shares sysctrl CLR -> -12MB RAM!)
let keyHookCb = null;
let keyHookReady = false;
let keyPingTimer = null;
let stopped = false;       // true after stop(): no lazy/automatic respawn until start() is called again
let everStarted = false;
let compileFailAt = 0;
let cachedExe = null;
let spawnedAt = 0;
let backoffMs = 0;
let nextSpawnAt = 0;
let respawnTimer = null;

function ensureBinary() {
  if (cachedExe && fs.existsSync(cachedExe)) return cachedExe;
  if (compileFailAt && Date.now() - compileFailAt < COMPILE_RETRY_MS) return null;
  try {
    const csc = CSC_PATHS.find((p) => fs.existsSync(p));
    const fwDir = csc ? path.dirname(csc) : 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319';
    const wmDir = 'C:\\Windows\\System32\\WinMetadata';
    const smtcRefs = [
      path.join(fwDir, 'System.Runtime.dll'),
      path.join(fwDir, 'System.Runtime.InteropServices.WindowsRuntime.dll'),
      path.join(wmDir, 'Windows.Foundation.winmd'),
      path.join(wmDir, 'Windows.Media.winmd'),
      path.join(wmDir, 'Windows.Storage.winmd'),
    ];
    const hasSmtc = smtcRefs.every((p) => fs.existsSync(p));
    const hashSmtc = crypto.createHash('sha1').update(fs.readFileSync(CS_SRC)).update('smtc').digest('hex').slice(0, 8);
    const hashNoSmtc = crypto.createHash('sha1').update(fs.readFileSync(CS_SRC)).update('nosmtc').digest('hex').slice(0, 8);
    const exeName = `macdesk-sysctrl-${hasSmtc ? hashSmtc : hashNoSmtc}.exe`;

    // Fast path: use pre-bundled resources/bin or cached userData/bin binary (0ms, no csc.exe required!)
    const existing = helperPaths.findExistingHelper(exeName)
      || helperPaths.findExistingHelper(`macdesk-sysctrl-${hashSmtc}.exe`);
    if (existing) {
      cachedExe = existing;
      compileFailAt = 0;
      const keepName = path.basename(existing);
      const ct = setTimeout(() => helperPaths.cleanupOldHelpers(/^macdesk-sysctrl.*\.exe$/i, keepName), 4000);
      if (ct.unref) ct.unref();
      return existing;
    }

    if (!csc) {
      console.error('sysctrl: csc.exe not found');
      compileFailAt = Date.now();
      return null;
    }
    const outDir = helperPaths.getWritableBinDir();
    fs.mkdirSync(outDir, { recursive: true });
    const exePath = path.join(outDir, exeName);
    const srcForCsc = helperPaths.getCompilableSource(CS_SRC);
    const args = [
      '/nologo', '/optimize+', '/target:exe',
      '/r:System.Management.dll',
      ...(hasSmtc ? ['/define:HAS_SMTC', ...smtcRefs.map((r) => `/r:${r}`)] : []),
      `/out:${exePath}`, srcForCsc,
    ];
    execFileSync(csc, args, { windowsHide: true, timeout: 30000 });
    helperPaths.cleanupOldHelpers(/^macdesk-sysctrl.*\.exe$/i, exeName);
    if (fs.existsSync(exePath)) {
      cachedExe = exePath;
      compileFailAt = 0;
      return exePath;
    }
    compileFailAt = Date.now();
    return null;
  } catch (e) {
    console.error('sysctrl compile failed:', e.message);
    compileFailAt = Date.now();
    return null;
  }
}

function flushWaiters() {
  const list = waiters;
  waiters = [];
  for (const fn of list) { try { fn(state); } catch (e) {} }
}

function flushAudioWaiters() {
  const list = audioWaiters;
  audioWaiters = [];
  for (const fn of list) { try { fn(audioDetail); } catch (e) {} }
}

function writeLine(p, line) {
  if (!p || p.exitCode !== null || !p.stdin || p.stdin.destroyed || !p.stdin.writable) return false;
  try { p.stdin.write(line + '\n'); return true; } catch (e) { return false; }
}

function sendGuard(p) {
  if (!guard) return;
  let json;
  try { json = JSON.stringify(guard); } catch (e) { return; }
  writeLine(p, 'GUARD ' + json);
}

function scheduleRespawn() {
  if (respawnTimer || stopped || !everStarted) return;
  const delay = Math.max(0, nextSpawnAt - Date.now());
  respawnTimer = setTimeout(() => {
    respawnTimer = null;
    if (!proc && !stopped) {
      if (!spawnHelper()) scheduleRespawn();
    }
  }, delay);
  if (respawnTimer.unref) respawnTimer.unref();
}

function noteFailure() {
  const lived = spawnedAt ? Date.now() - spawnedAt : 0;
  backoffMs = (spawnedAt && lived >= STABLE_MS) ? BACKOFF_MIN_MS : Math.min(BACKOFF_MAX_MS, backoffMs ? backoffMs * 2 : BACKOFF_MIN_MS);
  nextSpawnAt = Date.now() + backoffMs;
}

function onGone(p) {
  if (proc !== p) return; // an old process exiting after a respawn/stop must not touch the current one
  proc = null;
  noteFailure();
  flushWaiters();
  flushAudioWaiters();
  scheduleRespawn(); // keep the crash guard alive even if nobody calls send()
}

function handleLine(line) {
  if (line.startsWith('STATE ')) {
    const p = line.split(' ');
    if (p.length >= 4) {
      let rxBps = state.rxBps || 0;
      let txBps = state.txBps || 0;
      if (p.length >= 6) {
        const rx = Number(p[4]) || 0;
        const tx = Number(p[5]) || 0;
        const now = Date.now();
        if (prevNet && now > prevNet.t && rx >= prevNet.rx && tx >= prevNet.tx) {
          const dt = (now - prevNet.t) / 1000;
          if (dt >= 0.4) {
            rxBps = Math.round((rx - prevNet.rx) / dt);
            txBps = Math.round((tx - prevNet.tx) / dt);
            prevNet = { rx, tx, t: now };
          }
        } else {
          prevNet = { rx, tx, t: now };
        }
      }
      state = {
        volume: parseInt(p[1], 10) || 0,
        muted: p[2] === '1',
        brightness: parseInt(p[3], 10),
        briMode: p[6] || state.briMode || 'none',
        rxBps,
        txBps,
        deviceName: state.deviceName || '扬声器',
      };
      flushWaiters();
      if (onChangeCb) onChangeCb(state);
    }
  } else if (line.startsWith('VOLEVENT ')) {
    // Real-time CoreAudio callback: VOLEVENT <vol> <muted> <isSelf> <deviceShortName>
    const rest = line.slice(9);
    const m = /^(\d+)\s+([01])\s+([01])\s*(.*)$/.exec(rest);
    if (m) {
      const vol = parseInt(m[1], 10) || 0;
      const muted = m[2] === '1';
      const isSelf = m[3] === '1';
      const deviceName = (m[4] || '').trim() || state.deviceName || '扬声器';
      state = { ...state, volume: vol, muted, deviceName };
      if (onChangeCb) onChangeCb(state);
      if (onVolEventCb) onVolEventCb({ volume: vol, muted, isSelf, deviceName });
    }
  } else if (line.startsWith('DEVCHANGED ')) {
    const deviceName = line.slice(11).trim() || '扬声器';
    state = { ...state, deviceName };
    if (onDevChangeCb) onDevChangeCb(deviceName);
  } else if (line.startsWith('AUDIO ')) {
    try {
      const next = JSON.parse(line.slice(6));
      if (next && typeof next === 'object') {
        audioDetail = next;
        if (next.defaultName) state = { ...state, deviceName: next.defaultName };
        if (typeof next.volume === 'number') state = { ...state, volume: next.volume, muted: Boolean(next.muted) };
      }
    } catch (e) {}
    flushAudioWaiters();
  } else if (line.startsWith('MEDIA ')) {
    try {
      const next = JSON.parse(line.slice(6));
      media = next;
      if (onMediaCb) onMediaCb(media);
    } catch (e) {}
  } else if (line.startsWith('AUDIOACTIVE ')) {
    try {
      const next = JSON.parse(line.slice(12));
      if (next && typeof next === 'object') {
        audioActive = next;
        if (onAuxCb) onAuxCb({ type: 'audioActive', data: audioActive });
      }
    } catch (e) {}
  } else if (line.startsWith('PRIVACY ')) {
    try {
      const next = JSON.parse(line.slice(8));
      if (next && typeof next === 'object') {
        privacy = { mic: Array.isArray(next.mic) ? next.mic : [], cam: Array.isArray(next.cam) ? next.cam : [] };
        if (onAuxCb) onAuxCb({ type: 'privacy', data: privacy });
      }
    } catch (e) {}
  } else if (line.startsWith('KEY ')) {
    const ev = line.slice(4).trim();
    if (ev === 'READY') keyHookReady = true;
    else if (keyHookCb) keyHookCb(ev);
  } else if (line.startsWith('RECYCLE ')) {
    const n = parseInt(line.slice(8), 10);
    if (Number.isFinite(n) && n >= 0) {
      const changed = n !== recycleCount;
      recycleCount = n;
      if (changed && onRecycleCb) onRecycleCb(recycleCount);
    }
  }
}

function spawnHelper() {
  if (proc) return true;
  if (Date.now() < nextSpawnAt) return false; // respawn backoff
  const exe = ensureBinary();
  if (!exe) return false;
  let p;
  try {
    p = spawn(exe, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (e) {
    console.error('sysctrl spawn failed:', e.message);
    noteFailure();
    return false;
  }
  proc = p;
  spawnedAt = Date.now();

  // EPIPE / spawn errors after helper death must never become an uncaughtException
  p.on('error', (e) => { console.error('sysctrl process error:', e && e.message); onGone(p); });
  p.stdin.on('error', () => {});
  p.stdout.on('error', () => {});
  p.stderr.on('error', () => {});
  p.stderr.on('data', () => {}); // drain so the helper can never block on a full stderr pipe

  let buf = '';
  p.stdout.setEncoding('utf8'); // multi-byte (Chinese) chars split across chunks stay intact
  p.stdout.on('data', (d) => {
    buf += d;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (proc !== p) continue;
      handleLine(line);
    }
  });
  p.on('exit', () => onGone(p));

  sendGuard(p); // re-arm the crash guard on every (re)spawn
  if (hideOsdFlag) writeLine(p, 'HIDEOSD 1');
  if (keyHookFlags) sendKeyHookLine(p);
  return true;
}

function anyKeyFlag(f) {
  return Boolean(f && (f.winTap || f.winS || f.winA || f.volKeys || f.mediaObserve));
}
function sendKeyHookLine(p) {
  const f = keyHookFlags || {};
  writeLine(p, `KEYHOOK ${f.winTap ? 1 : 0} ${f.winS ? 1 : 0} ${f.winA ? 1 : 0} ${f.volKeys ? 1 : 0} ${f.mediaObserve ? 1 : 0}`);
}
function ensureKeyPing() {
  if (anyKeyFlag(keyHookFlags)) {
    if (!keyPingTimer) {
      keyPingTimer = setInterval(() => {
        if (proc && anyKeyFlag(keyHookFlags)) writeLine(proc, 'KEYPING');
      }, 1500);
      if (keyPingTimer.unref) keyPingTimer.unref();
    }
  } else if (keyPingTimer) {
    clearInterval(keyPingTimer);
    keyPingTimer = null;
  }
}
function setKeyHook(flags, onEvent) {
  keyHookFlags = flags ? { ...flags } : null;
  if (onEvent !== undefined) keyHookCb = onEvent;
  if (!anyKeyFlag(keyHookFlags)) keyHookReady = false;
  ensureKeyPing();
  if (proc) sendKeyHookLine(proc);
  return Boolean(proc);
}
function isKeyHookActive() {
  return Boolean(proc && anyKeyFlag(keyHookFlags) && keyHookReady);
}
function trimMemory() {
  if (proc) writeLine(proc, 'TRIM');
}

function start(onChange, onMedia, onVolEvent, onDevChange, onAux) {
  if (onChange) onChangeCb = onChange;
  if (onMedia) onMediaCb = onMedia;
  if (onVolEvent) onVolEventCb = onVolEvent;
  if (onDevChange) onDevChangeCb = onDevChange;
  if (onAux) onAuxCb = onAux;
  stopped = false;
  everStarted = true;
  if (proc) return true;
  const ok = spawnHelper();
  if (!ok) scheduleRespawn();
  return ok;
}

function sendAudio(cmd) {
  if (!proc) {
    if (stopped || !spawnHelper()) return Promise.resolve(audioDetail);
    everStarted = true;
  }
  const p = proc;
  return new Promise((resolve) => {
    let done = false;
    const waiter = (a) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(a);
    };
    const timer = setTimeout(() => {
      const i = audioWaiters.indexOf(waiter);
      if (i >= 0) audioWaiters.splice(i, 1);
      waiter(audioDetail);
    }, WAIT_TIMEOUT_MS);
    audioWaiters.push(waiter);
    if (!writeLine(p, cmd)) {
      const i = audioWaiters.indexOf(waiter);
      if (i >= 0) audioWaiters.splice(i, 1);
      waiter(audioDetail);
    }
  });
}

function send(cmd) {
  if (!proc) {
    if (stopped || !spawnHelper()) return Promise.resolve(state);
    everStarted = true;
  }
  const p = proc;
  return new Promise((resolve) => {
    let done = false;
    const waiter = (s) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(s);
    };
    const timer = setTimeout(() => {
      const i = waiters.indexOf(waiter);
      if (i >= 0) waiters.splice(i, 1);
      waiter(state);
    }, WAIT_TIMEOUT_MS);
    waiters.push(waiter);
    if (!writeLine(p, cmd)) {
      const i = waiters.indexOf(waiter);
      if (i >= 0) waiters.splice(i, 1);
      waiter(state);
    }
  });
}

/**
 * Arm / replace the crash guard. obj = { showTaskbar: bool, autoHide: 0|1|null, resetGamma: bool, appbars: [hwnd,...] }
 * Pass null to disarm. Stored and automatically re-sent after every helper respawn.
 */
function setGuard(obj) {
  if (obj == null) {
    guard = null;
    if (proc) writeLine(proc, 'GUARD null');
    return true;
  }
  const appbars = Array.isArray(obj.appbars)
    ? obj.appbars.map((h) => Number(h)).filter((h) => Number.isFinite(h) && h > 0).map((h) => Math.trunc(h))
    : [];
  let autoHide = null;
  if (obj.autoHide === 1 || obj.autoHide === true) autoHide = 1;
  else if (obj.autoHide === 0 || obj.autoHide === false) autoHide = 0;
  guard = {
    showTaskbar: Boolean(obj.showTaskbar),
    autoHide,
    resetGamma: Boolean(obj.resetGamma),
    appbars,
  };
  if (proc) sendGuard(proc);
  return true;
}
function getGuard() { return guard; }

function getState() { return send('GET'); }
function peek() { return state; }
function peekMedia() { return media; }
function peekAudioActive() { return audioActive; }
function peekPrivacy() { return privacy; }
function mediaCommand(act) {
  return proc ? writeLine(proc, 'MEDIA ' + act) : false;
}
function seekMedia(sec) {
  const s = Number(sec);
  if (!proc || !Number.isFinite(s) || s < 0) return false;
  return writeLine(proc, 'MEDIASEEK ' + s.toFixed(1));
}
function selectMediaSession(appId) {
  if (!proc) return false;
  return writeLine(proc, 'MEDIASELECT ' + String(appId || '').replace(/[\r\n]/g, ''));
}
function refreshMedia() {
  if (proc) writeLine(proc, 'GETMEDIA');
}
function queryRecycle(cb) {
  if (cb) onRecycleCb = cb;
  if (proc) writeLine(proc, 'RECYCLE');
}
function peekRecycle() { return recycleCount; }
function setVolume(pct) { return send('VOL ' + Math.round(pct)); }
function stepVolume(delta) { return send('VOLSTEP ' + Math.round(delta)); }
function setMute(m) { return send('MUTE ' + (m ? 1 : 0)); }
function toggleMute() { return send('TOGGLEMUTE'); }
function setBrightness(pct) { return send('BRI ' + Math.round(pct)); }
function refreshDisplays() { return send('REFRESHDISPLAY'); }
function listAudio() { return sendAudio('LISTAUDIO'); }
function setOutputDevice(id) { return sendAudio('SETDEV ' + String(id || '').replace(/[\r\n]/g, '')); }
function setAppVolume(key, pct) { return sendAudio('APPVOL ' + String(key || '').replace(/[\r\n]/g, '') + ' ' + Math.round(pct)); }
function setAppMute(key, muted) { return sendAudio('APPMUTE ' + String(key || '').replace(/[\r\n]/g, '') + ' ' + (muted ? 1 : 0)); }
function setHideNativeOsd(on) {
  hideOsdFlag = Boolean(on);
  if (proc) writeLine(proc, 'HIDEOSD ' + (hideOsdFlag ? 1 : 0));
  return hideOsdFlag;
}

/** Clean shutdown: sends QUIT (so the crash guard is NOT applied), then closes stdin. */
function stop() {
  stopped = true;
  if (respawnTimer) { clearTimeout(respawnTimer); respawnTimer = null; }
  if (keyPingTimer) { clearInterval(keyPingTimer); keyPingTimer = null; }
  keyHookReady = false;
  if (!proc) return;
  const p = proc;
  proc = null;
  try { if (p.stdin && p.stdin.writable) { p.stdin.write('QUIT\n'); p.stdin.end(); } } catch (e) {}
  flushWaiters();
  flushAudioWaiters();
  const t = setTimeout(() => { try { if (p.exitCode === null && p.signalCode === null) p.kill(); } catch (e) {} }, 500);
  if (t.unref) t.unref();
}

function getPid() { return (proc && proc.exitCode === null) ? proc.pid : 0; }

module.exports = {
  ensureBinary, start, stop, getPid, getState, peek, peekMedia, peekAudioActive, peekPrivacy,
  mediaCommand, seekMedia, selectMediaSession, refreshMedia,
  queryRecycle, peekRecycle,
  setVolume, stepVolume, setMute, toggleMute, setBrightness, refreshDisplays,
  listAudio, setOutputDevice, setAppVolume, setAppMute, setHideNativeOsd,
  setKeyHook, isKeyHookActive, trimMemory,
  setGuard, getGuard,
};

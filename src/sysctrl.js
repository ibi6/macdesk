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
const WIN_ROOT = process.env.SystemRoot || 'C:\\Windows';
const CSC_PATHS = [
  path.join(WIN_ROOT, 'Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe'),
  path.join(WIN_ROOT, 'Microsoft.NET\\Framework\\v4.0.30319\\csc.exe'),
];

const COMPILE_RETRY_MS = 5 * 60 * 1000; // don't re-run csc for 5 min after a failed build
const BACKOFF_MIN_MS = 1000;
const BACKOFF_MAX_MS = 60000;
const STABLE_MS = 30000; // a helper that lived this long resets the backoff
const WAIT_TIMEOUT_MS = 1500;

function createSysCtrl(deps = {}) {
  const now = deps.now || (() => Date.now());
  const setTimer = deps.setTimeout || setTimeout;
  const clearTimer = deps.clearTimeout || clearTimeout;
  const setIntervalFn = deps.setInterval || setInterval;
  const clearIntervalFn = deps.clearInterval || clearInterval;
  const fsApi = deps.fs || fs;
  const spawnFn = deps.spawn || spawn;
  const execFileSyncFn = deps.execFileSync || execFileSync;
  const helperPathsApi = deps.helperPaths || helperPaths;
  const cscPaths = deps.cscPaths || CSC_PATHS;
  const csSrc = deps.csSrc || CS_SRC;
  const silent = Boolean(deps.silent);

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
  let thumbReqSeq = 0;
  let activeThumbWaiter = null;
  let onChangeCb = null;
  let onMediaCb = null;
  let onVolEventCb = null;
  let onDevChangeCb = null;
  let onAuxCb = null;

  let guard = null;          // latest crash-guard object (re-sent after every respawn)
  let hideOsdFlag = false;   // latest Win10 native black OSD suppression flag (re-sent after respawn)
  let hideToastFlag = false; // latest Win10/11 native Toast banner suppression flag (re-sent after respawn)
  let keyHookFlags = null;   // embedded low-level keyboard hook flags (shares sysctrl CLR -> -12MB RAM!)
  let keyHookCb = null;
  let keyHookReady = false;
  let keyPingTimer = null;
  let stopped = false;       // true after stop(): no lazy/automatic respawn until start() is called again
  let everStarted = false;
  let compileCooldownUntil = 0;
  let cachedExe = null;
  let spawnedAt = 0;
  let backoffMs = 0;
  let nextSpawnAt = 0;
  let respawnTimer = null;
  let respawnDueAt = 0;

  function logErr(...args) {
    if (!silent) console.error(...args);
  }

  function resolveBinary() {
    if (cachedExe && fsApi.existsSync(cachedExe)) {
      return { exe: cachedExe, retryAt: 0 };
    }
    const t = now();
    if (compileCooldownUntil && t < compileCooldownUntil) {
      return { exe: null, retryAt: compileCooldownUntil };
    }
    try {
      const csc = cscPaths.find((p) => fsApi.existsSync(p));
      const fwDir = csc ? path.dirname(csc) : path.join(WIN_ROOT, 'Microsoft.NET\\Framework64\\v4.0.30319');
      const wmDir = path.join(WIN_ROOT, 'System32\\WinMetadata');
      const smtcRefs = [
        path.join(fwDir, 'System.Runtime.dll'),
        path.join(fwDir, 'System.Runtime.InteropServices.WindowsRuntime.dll'),
        path.join(wmDir, 'Windows.Foundation.winmd'),
        path.join(wmDir, 'Windows.Media.winmd'),
        path.join(wmDir, 'Windows.Storage.winmd'),
      ];
      const hasSmtc = smtcRefs.every((p) => fsApi.existsSync(p));
      const srcBuf = fsApi.readFileSync(csSrc);
      const hashSmtc = crypto.createHash('sha1').update(srcBuf).update('smtc').digest('hex').slice(0, 8);
      const hashNoSmtc = crypto.createHash('sha1').update(srcBuf).update('nosmtc').digest('hex').slice(0, 8);
      const exeName = `macdesk-sysctrl-${hasSmtc ? hashSmtc : hashNoSmtc}.exe`;

      // Fast path: use pre-bundled resources/bin or cached userData/bin binary (0ms, no csc.exe required!)
      const existing = helperPathsApi.findExistingHelper(exeName)
        || helperPathsApi.findExistingHelper(`macdesk-sysctrl-${hashSmtc}.exe`);
      if (existing) {
        cachedExe = existing;
        compileCooldownUntil = 0;
        const keepName = path.basename(existing);
        const ct = setTimer(() => helperPathsApi.cleanupOldHelpers(/^macdesk-sysctrl.*\.exe$/i, keepName), 4000);
        if (ct && typeof ct.unref === 'function') ct.unref();
        return { exe: existing, retryAt: 0 };
      }

      if (!csc) {
        logErr('sysctrl: csc.exe not found');
        compileCooldownUntil = now() + COMPILE_RETRY_MS;
        return { exe: null, retryAt: compileCooldownUntil };
      }
      const outDir = helperPathsApi.getWritableBinDir();
      fsApi.mkdirSync(outDir, { recursive: true });
      const exePath = path.join(outDir, exeName);
      const srcForCsc = helperPathsApi.getCompilableSource(csSrc);
      const args = [
        '/nologo', '/optimize+', '/target:exe',
        '/r:System.Management.dll',
        '/r:System.Drawing.dll',
        ...(hasSmtc ? ['/define:HAS_SMTC', ...smtcRefs.map((r) => `/r:${r}`)] : []),
        `/out:${exePath}`, srcForCsc,
      ];
      execFileSyncFn(csc, args, { windowsHide: true, timeout: 30000 });
      helperPathsApi.cleanupOldHelpers(/^macdesk-sysctrl.*\.exe$/i, exeName);
      if (fsApi.existsSync(exePath)) {
        cachedExe = exePath;
        compileCooldownUntil = 0;
        return { exe: exePath, retryAt: 0 };
      }
      compileCooldownUntil = now() + COMPILE_RETRY_MS;
      return { exe: null, retryAt: compileCooldownUntil };
    } catch (e) {
      logErr('sysctrl compile failed:', e && e.message);
      compileCooldownUntil = now() + COMPILE_RETRY_MS;
      return { exe: null, retryAt: compileCooldownUntil };
    }
  }

  function ensureBinary() {
    return resolveBinary().exe;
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

  function flushThumbWaiters() {
    const cur = activeThumbWaiter;
    activeThumbWaiter = null;
    if (cur) { try { cur.finish({}); } catch (e) {} }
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

  function getNextAttemptAt() {
    return Math.max(compileCooldownUntil, nextSpawnAt);
  }

  function clearRespawnTimer() {
    if (respawnTimer !== null) {
      clearTimer(respawnTimer);
      respawnTimer = null;
      respawnDueAt = 0;
    }
  }

  function clearKeyPingTimer() {
    if (keyPingTimer !== null) {
      clearIntervalFn(keyPingTimer);
      keyPingTimer = null;
    }
  }

  function scheduleRespawn(retryAt) {
    if (stopped || !everStarted || proc) {
      if (stopped || proc) clearRespawnTimer();
      return false;
    }
    const t = now();
    const targetAt = Math.max(Number(retryAt) || 0, getNextAttemptAt(), t + BACKOFF_MIN_MS);
    if (respawnTimer !== null) {
      if (respawnDueAt > 0 && targetAt <= respawnDueAt) {
        return true;
      }
      clearRespawnTimer();
    }
    const delay = Math.max(1, targetAt - t);
    respawnDueAt = t + delay;
    respawnTimer = setTimer(() => {
      respawnTimer = null;
      respawnDueAt = 0;
      if (!proc && !stopped && everStarted) {
        const res = trySpawnHelper();
        if (!res.ok) scheduleRespawn(res.retryAt);
      }
    }, delay);
    if (respawnTimer && typeof respawnTimer.unref === 'function') respawnTimer.unref();
    return true;
  }

  function noteFailure() {
    const t = now();
    const lived = spawnedAt ? t - spawnedAt : 0;
    backoffMs = (spawnedAt && lived >= STABLE_MS)
      ? BACKOFF_MIN_MS
      : Math.min(BACKOFF_MAX_MS, backoffMs ? backoffMs * 2 : BACKOFF_MIN_MS);
    nextSpawnAt = t + backoffMs;
    return nextSpawnAt;
  }

  function onGone(p) {
    if (proc !== p) return; // an old process exiting after a respawn/stop must not touch the current one
    proc = null;
    const retryAt = noteFailure();
    flushWaiters();
    flushAudioWaiters();
    flushThumbWaiters();
    scheduleRespawn(retryAt); // keep the crash guard alive even if nobody calls send()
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
          const curNow = now();
          if (prevNet && curNow > prevNet.t && rx >= prevNet.rx && tx >= prevNet.tx) {
            const dt = (curNow - prevNet.t) / 1000;
            if (dt >= 0.4) {
              rxBps = Math.round((rx - prevNet.rx) / dt);
              txBps = Math.round((tx - prevNet.tx) / dt);
              prevNet = { rx, tx, t: curNow };
            }
          } else {
            prevNet = { rx, tx, t: curNow };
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
        if (next && typeof next === 'object') {
          if (next.art === '@same') next.art = (media && media.art) || '';
          media = next;
          if (onMediaCb) onMediaCb(media);
        }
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
      if (ev === 'READY') {
        keyHookReady = true;
        if (onAuxCb) onAuxCb({ type: 'osdLog', detail: 'keyhook ready' });
      } else if (keyHookCb) keyHookCb(ev);
    } else if (line.startsWith('OSDLOG ')) {
      if (onAuxCb) onAuxCb({ type: 'osdLog', detail: line.slice(7).trim() });
    } else if (line.startsWith('RECYCLE ')) {
      const n = parseInt(line.slice(8), 10);
      if (Number.isFinite(n) && n >= 0) {
        const changed = n !== recycleCount;
        recycleCount = n;
        if (changed && onRecycleCb) onRecycleCb(recycleCount);
      }
    } else if (line.startsWith('THUMBS ')) {
      try {
        const msg = JSON.parse(line.slice(7));
        if (msg && activeThumbWaiter && Number(msg.reqId) === activeThumbWaiter.reqId) {
          const cur = activeThumbWaiter;
          activeThumbWaiter = null;
          cur.finish(msg.thumbs && typeof msg.thumbs === 'object' ? msg.thumbs : {});
        }
      } catch (e) {}
    }
  }

  function trySpawnHelper() {
    if (proc) return { ok: true, retryAt: 0 };
    const t = now();
    const blockedUntil = getNextAttemptAt();
    if (t < blockedUntil) return { ok: false, retryAt: blockedUntil };

    const { exe, retryAt } = resolveBinary();
    if (!exe) {
      return { ok: false, retryAt: Math.max(retryAt || 0, now() + BACKOFF_MIN_MS) };
    }
    let p;
    try {
      // detached: true breaks out of libuv's KILL_ON_JOB_CLOSE job on Windows so sysctrl survives
      // an abrupt Electron crash long enough to observe stdin EOF and execute ApplyGuard()!
      p = spawnFn(exe, [], { windowsHide: true, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) {
      logErr('sysctrl spawn failed:', e && e.message);
      return { ok: false, retryAt: noteFailure() };
    }
    clearRespawnTimer();
    proc = p;
    spawnedAt = now();

    // EPIPE / spawn errors after helper death must never become an uncaughtException
    p.on('error', (e) => { logErr('sysctrl process error:', e && e.message); onGone(p); });
    if (p.stdin && p.stdin.on) p.stdin.on('error', () => {});
    if (p.stdout && p.stdout.on) p.stdout.on('error', () => {});
    if (p.stderr && p.stderr.on) {
      p.stderr.on('error', () => {});
      p.stderr.on('data', () => {}); // drain so the helper can never block on a full stderr pipe
    }

    let buf = '';
    if (p.stdout) {
      if (p.stdout.setEncoding) p.stdout.setEncoding('utf8'); // multi-byte (Chinese) chars split across chunks stay intact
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
    }
    p.on('exit', () => onGone(p));

    sendGuard(p); // re-arm the crash guard on every (re)spawn
    if (hideOsdFlag) writeLine(p, 'HIDEOSD 1');
    if (hideToastFlag) writeLine(p, 'HIDETOAST 1');
    if (keyHookFlags) sendKeyHookLine(p);
    return { ok: true, retryAt: 0 };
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
      if (keyPingTimer === null) {
        keyPingTimer = setIntervalFn(() => {
          if (proc && anyKeyFlag(keyHookFlags)) writeLine(proc, 'KEYPING');
        }, 1500);
        if (keyPingTimer && typeof keyPingTimer.unref === 'function') keyPingTimer.unref();
      }
    } else {
      clearKeyPingTimer();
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
  function trimMemory(deep = false) {
    if (proc) writeLine(proc, deep ? 'TRIM DEEP' : 'TRIM');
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
    const res = trySpawnHelper();
    if (!res.ok) scheduleRespawn(res.retryAt);
    return res.ok;
  }

  function sendAudio(cmd) {
    if (!proc) {
      if (stopped) return Promise.resolve(audioDetail);
      everStarted = true;
      const res = trySpawnHelper();
      if (!res.ok) {
        scheduleRespawn(res.retryAt);
        return Promise.resolve(audioDetail);
      }
    }
    const p = proc;
    return new Promise((resolve) => {
      let done = false;
      const waiter = (a) => {
        if (done) return;
        done = true;
        clearTimer(timer);
        resolve(a);
      };
      const timer = setTimer(() => {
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
      if (stopped) return Promise.resolve(state);
      everStarted = true;
      const res = trySpawnHelper();
      if (!res.ok) {
        scheduleRespawn(res.retryAt);
        return Promise.resolve(state);
      }
    }
    const p = proc;
    return new Promise((resolve) => {
      let done = false;
      const waiter = (s) => {
        if (done) return;
        done = true;
        clearTimer(timer);
        resolve(s);
      };
      const timer = setTimer(() => {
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
  function captureThumbs(hwnds, opts = {}) {
    const list = (Array.isArray(hwnds) ? hwnds : [])
      .map((h) => Math.trunc(Number(h)))
      .filter((h) => Number.isFinite(h) && h > 0)
      .slice(0, 4);
    if (!list.length) return Promise.resolve({});
    if (!proc) {
      if (stopped) return Promise.resolve({});
      everStarted = true;
      const res = trySpawnHelper();
      if (!res.ok) {
        scheduleRespawn(res.retryAt);
        return Promise.resolve({});
      }
    }
    const p = proc;
    const reqId = ++thumbReqSeq;
    const width = Math.max(64, Math.min(480, Math.round(Number(opts.width) || 256)));
    const height = Math.max(40, Math.min(320, Math.round(Number(opts.height) || 160)));
    const timeoutMs = Math.max(250, Math.min(3000, Math.round(Number(opts.timeoutMs) || 900)));
    flushThumbWaiters();
    return new Promise((resolve) => {
      let done = false;
      const finish = (thumbs) => {
        if (done) return;
        done = true;
        clearTimer(timer);
        if (activeThumbWaiter && activeThumbWaiter.reqId === reqId) activeThumbWaiter = null;
        resolve(thumbs && typeof thumbs === 'object' ? thumbs : {});
      };
      const timer = setTimer(() => finish({}), timeoutMs);
      if (timer && typeof timer.unref === 'function') timer.unref();
      activeThumbWaiter = { reqId, finish };
      if (!writeLine(p, `THUMBS ${reqId} ${width} ${height} ${list.join(',')}`)) {
        finish({});
      }
    });
  }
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
  function setHideNativeToast(on) {
    hideToastFlag = Boolean(on);
    if (proc) writeLine(proc, 'HIDETOAST ' + (hideToastFlag ? 1 : 0));
    return hideToastFlag;
  }
  function suppressToastNow() {
    if (proc && hideToastFlag) writeLine(proc, 'SUPPRESSTOAST');
  }

  /** Clean shutdown: sends QUIT (so the crash guard is NOT applied), then closes stdin. */
  function stop() {
    stopped = true;
    clearRespawnTimer();
    clearKeyPingTimer();
    keyHookReady = false;
    if (!proc) return;
    const p = proc;
    proc = null;
    const killTimer = setTimer(() => {
      try { if (p.exitCode === null && p.signalCode === null) p.kill(); } catch (e) {}
    }, 500);
    if (killTimer && typeof killTimer.unref === 'function') killTimer.unref();
    if (typeof p.once === 'function') {
      p.once('exit', () => clearTimer(killTimer));
    }
    try { if (p.stdin && p.stdin.writable) { p.stdin.write('QUIT\n'); p.stdin.end(); } } catch (e) {}
    flushWaiters();
    flushAudioWaiters();
    flushThumbWaiters();
  }

  function getPid() { return (proc && proc.exitCode === null) ? proc.pid : 0; }

  return {
    ensureBinary, start, stop, getPid, getState, peek, peekMedia, peekAudioActive, peekPrivacy,
    mediaCommand, seekMedia, selectMediaSession, refreshMedia,
    queryRecycle, peekRecycle, captureThumbs,
    setVolume, stepVolume, setMute, toggleMute, setBrightness, refreshDisplays,
    listAudio, setOutputDevice, setAppVolume, setAppMute, setHideNativeOsd, setHideNativeToast, suppressToastNow,
    setKeyHook, isKeyHookActive, trimMemory,
    setGuard, getGuard,
    getNextAttemptAt,
  };
}

const defaultSysCtrl = createSysCtrl();

module.exports = {
  ...defaultSysCtrl,
  createSysCtrl,
  COMPILE_RETRY_MS,
  BACKOFF_MIN_MS,
  BACKOFF_MAX_MS,
  STABLE_MS,
};

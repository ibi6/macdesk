'use strict';
// Ultra-lightweight, zero-lag diagnostic file logger for MacDesk.
// - Async buffered writes (800ms / 16KB) for normal logs -> 0ms main-thread stall
// - Immediate synchronous flush for ERROR / FATAL -> crash diagnostics never lost
// - Automatic 2MB x 3 file rotation (~6MB hard ceiling) + throttle/dedup burst protection
const fs = require('fs');
const path = require('path');

const LEVEL_RANK = { debug: 10, info: 20, warn: 30, error: 40, fatal: 50 };
const LEVEL_TAG = { debug: 'DEBUG', info: 'INFO ', warn: 'WARN ', error: 'ERROR', fatal: 'FATAL' };

function pad2(n) { return n < 10 ? '0' + n : String(n); }
function pad3(n) { return n < 10 ? '00' + n : (n < 100 ? '0' + n : String(n)); }

function formatTimestamp(d = new Date()) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} `
    + `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}.${pad3(d.getMilliseconds())}`;
}

function serializeError(err) {
  if (!err || typeof err !== 'object') return String(err);
  const stack = typeof err.stack === 'string'
    ? err.stack.split(/\r?\n/).slice(0, 8).join(' | ').slice(0, 900)
    : '';
  return {
    name: err.name || 'Error',
    message: String(err.message || '').slice(0, 400),
    ...(err.code !== undefined ? { code: err.code } : {}),
    ...(stack ? { stack } : {}),
  };
}

function safeDataString(data) {
  if (data === undefined || data === null) return '';
  if (data instanceof Error) return JSON.stringify(serializeError(data));
  if (typeof data === 'string') return data.replace(/[\r\n]+/g, ' ').slice(0, 600);
  const seen = new WeakSet();
  try {
    const raw = JSON.stringify(data, (_k, v) => {
      if (v instanceof Error) return serializeError(v);
      if (typeof v === 'bigint') return v.toString();
      if (typeof v === 'string' && v.length > 320) return v.slice(0, 320) + '…';
      if (v && typeof v === 'object') {
        if (seen.has(v)) return '[Circular]';
        seen.add(v);
      }
      return v;
    });
    if (!raw) return '';
    return raw.length > 1400 ? raw.slice(0, 1400) + '…' : raw;
  } catch (e) {
    try { return String(data).slice(0, 400); } catch (e2) { return ''; }
  }
}

function parseLineLevel(line) {
  const m = /^\[[^\]]+\]\s+\[(DEBUG|INFO |WARN |ERROR|FATAL)\]/.exec(line);
  if (!m) return 'info';
  return m[1].trim().toLowerCase();
}

function createLogger(opts = {}) {
  const maxBytes = Math.max(16 * 1024, Number(opts.maxBytes) || (2 * 1024 * 1024));
  const maxBackups = Math.max(1, Math.min(5, Number(opts.maxBackups) || 2));
  const flushIntervalMs = Math.max(50, Number(opts.flushIntervalMs) || 800);
  const ringLimit = Math.max(50, Number(opts.ringLimit) || 400);

  let logDir = '';
  let logFile = '';
  let debugEnabled = Boolean(opts.debug);
  let initialized = false;
  let pendingLines = [];
  let pendingBytes = 0;
  let flushTimer = null;
  let activeFlush = null;
  let ring = [];
  let errorCount = 0;
  let warnCount = 0;
  let consoleHooked = false;
  let inConsoleHook = false;
  const throttleMap = new Map(); // key -> { at, suppressed }

  function ensureDirSync() {
    if (!logDir) return false;
    try {
      fs.mkdirSync(logDir, { recursive: true });
      return true;
    } catch (e) {
      return false;
    }
  }

  function init(userDataDir, initOpts = {}) {
    if (!userDataDir) return false;
    logDir = path.join(String(userDataDir), 'logs');
    logFile = path.join(logDir, 'macdesk.log');
    if (typeof initOpts.debug === 'boolean') debugEnabled = initOpts.debug;
    initialized = ensureDirSync();
    return initialized;
  }

  function setDebug(on) {
    debugEnabled = Boolean(on);
  }

  function isDebug() {
    return debugEnabled;
  }

  function rotateIfNeededSync() {
    if (!logFile) return;
    try {
      const st = fs.statSync(logFile);
      if (st.size < maxBytes) return;
      for (let i = maxBackups; i >= 1; i--) {
        const src = i === 1 ? logFile : path.join(logDir, `macdesk.${i - 1}.log`);
        const dst = path.join(logDir, `macdesk.${i}.log`);
        if (fs.existsSync(dst)) {
          try { fs.unlinkSync(dst); } catch (e) {}
        }
        if (fs.existsSync(src)) {
          try { fs.renameSync(src, dst); } catch (e) {}
        }
      }
    } catch (e) {}
  }

  async function rotateIfNeededAsync() {
    if (!logFile) return;
    try {
      const st = await fs.promises.stat(logFile);
      if (st.size < maxBytes) return;
      for (let i = maxBackups; i >= 1; i--) {
        const src = i === 1 ? logFile : path.join(logDir, `macdesk.${i - 1}.log`);
        const dst = path.join(logDir, `macdesk.${i}.log`);
        await fs.promises.unlink(dst).catch(() => {});
        await fs.promises.rename(src, dst).catch(() => {});
      }
    } catch (e) {}
  }

  function flushSync() {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    if (!pendingLines.length || !logFile) return;
    const chunk = pendingLines.join('\n') + '\n';
    pendingLines = [];
    pendingBytes = 0;
    try {
      ensureDirSync();
      rotateIfNeededSync();
      fs.appendFileSync(logFile, chunk, 'utf8');
    } catch (e) {}
  }

  async function flush() {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    if (activeFlush) {
      try { await activeFlush; } catch (e) {}
      if (!pendingLines.length || !logFile) return;
    }
    if (!pendingLines.length || !logFile) return;
    const run = (async () => {
      while (pendingLines.length) {
        const chunk = pendingLines.join('\n') + '\n';
        pendingLines = [];
        pendingBytes = 0;
        await fs.promises.mkdir(logDir, { recursive: true }).catch(() => {});
        await rotateIfNeededAsync();
        await fs.promises.appendFile(logFile, chunk, 'utf8').catch(() => {});
      }
    })();
    activeFlush = run;
    try {
      await run;
    } finally {
      if (activeFlush === run) activeFlush = null;
    }
  }

  function scheduleFlush() {
    if (flushTimer || !logFile) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flush().catch(() => {});
    }, flushIntervalMs);
    if (flushTimer.unref) flushTimer.unref();
  }

  function write(level, scope, msg, data) {
    const normLevel = LEVEL_RANK[level] ? level : 'info';
    if (normLevel === 'debug' && !debugEnabled) return false;

    const cleanScope = String(scope || 'app').replace(/[\[\]\r\n]+/g, '').slice(0, 28) || 'app';
    const cleanMsg = String(msg || '').replace(/[\r\n]+/g, ' ').slice(0, 500);
    const extra = safeDataString(data);
    const line = `[${formatTimestamp()}] [${LEVEL_TAG[normLevel]}] [${cleanScope}] ${cleanMsg}${extra ? ' ' + extra : ''}`;

    if (normLevel === 'error' || normLevel === 'fatal') errorCount++;
    else if (normLevel === 'warn') warnCount++;

    ring.push({ level: normLevel, line });
    if (ring.length > ringLimit) ring.shift();

    if (!logFile) return true;
    pendingLines.push(line);
    pendingBytes += line.length + 1;

    if (normLevel === 'error' || normLevel === 'fatal') {
      flushSync();
    } else if (pendingBytes >= 16384) {
      flush().catch(() => {});
    } else {
      scheduleFlush();
    }
    return true;
  }

  function throttled(key, intervalMs, level, scope, msg, data) {
    const now = Date.now();
    const k = String(key || `${scope}:${msg}`);
    const prev = throttleMap.get(k);
    if (prev && (now - prev.at) < intervalMs) {
      prev.suppressed++;
      return false;
    }
    const suppressed = prev ? prev.suppressed : 0;
    if (throttleMap.size > 200) throttleMap.clear();
    throttleMap.set(k, { at: now, suppressed: 0 });
    const finalMsg = suppressed > 0 ? `${msg} (+${suppressed} suppressed)` : msg;
    return write(level, scope, finalMsg, data);
  }

  function hookConsole() {
    if (consoleHooked) return;
    consoleHooked = true;
    const origError = console.error.bind(console);
    const origWarn = console.warn.bind(console);
    const formatArgs = (args) => args.map((a) => {
      if (a instanceof Error) return `${a.name}: ${a.message}${a.stack ? ' | ' + a.stack.split(/\r?\n/).slice(1, 5).join(' | ') : ''}`;
      if (typeof a === 'object' && a !== null) return safeDataString(a);
      return String(a);
    }).join(' ');

    console.error = (...args) => {
      origError(...args);
      if (inConsoleHook) return;
      inConsoleHook = true;
      try { write('error', 'console', formatArgs(args)); } catch (e) {} finally { inConsoleHook = false; }
    };
    console.warn = (...args) => {
      origWarn(...args);
      if (inConsoleHook) return;
      inConsoleHook = true;
      try { write('warn', 'console', formatArgs(args)); } catch (e) {} finally { inConsoleHook = false; }
    };
  }

  function getStats() {
    let sizeBytes = 0;
    let totalBytes = 0;
    let fileCount = 0;
    if (logDir && fs.existsSync(logDir)) {
      try {
        for (const name of fs.readdirSync(logDir)) {
          if (!/^macdesk(?:\.\d+)?\.log$/i.test(name)) continue;
          try {
            const st = fs.statSync(path.join(logDir, name));
            totalBytes += st.size;
            fileCount++;
            if (name.toLowerCase() === 'macdesk.log') sizeBytes = st.size;
          } catch (e) {}
        }
      } catch (e) {}
    }
    return {
      dir: logDir,
      file: logFile,
      debug: debugEnabled,
      sizeBytes,
      totalBytes,
      fileCount,
      errorCount,
      warnCount,
    };
  }

  function readFileTailLines(filePath, maxReadBytes = 256 * 1024) {
    if (!filePath || !fs.existsSync(filePath)) return [];
    let fd = null;
    try {
      const st = fs.statSync(filePath);
      if (st.size <= 0) return [];
      const readLen = Math.min(st.size, maxReadBytes);
      const startPos = st.size - readLen;
      const buf = Buffer.allocUnsafe(readLen);
      fd = fs.openSync(filePath, 'r');
      const n = fs.readSync(fd, buf, 0, readLen, startPos);
      let text = buf.toString('utf8', 0, n);
      if (startPos > 0) {
        const nl = text.indexOf('\n');
        if (nl >= 0) text = text.slice(nl + 1);
      }
      return text.split(/\r?\n/).filter((l) => l.length > 0);
    } catch (e) {
      return [];
    } finally {
      if (fd !== null) try { fs.closeSync(fd); } catch (e) {}
    }
  }

  function readRecent(query = {}) {
    const limit = Math.max(20, Math.min(1000, Number(query.limit) || 200));
    const filter = String(query.level || 'all').toLowerCase();
    const minRank = filter === 'error' ? LEVEL_RANK.error : (filter === 'warn' ? LEVEL_RANK.warn : 0);

    // Flush pending lines synchronously? No — merge disk tail + pendingLines in memory (zero extra disk write!)
    const diskLines = readFileTailLines(logFile);
    const combined = diskLines.concat(pendingLines);
    const source = combined.length ? combined : ring.map((r) => r.line);

    const filtered = minRank > 0
      ? source.filter((line) => (LEVEL_RANK[parseLineLevel(line)] || LEVEL_RANK.info) >= minRank)
      : source;

    const lines = filtered.length > limit ? filtered.slice(filtered.length - limit) : filtered;
    return {
      ...getStats(),
      lines,
      totalMatched: filtered.length,
    };
  }

  function clear() {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    pendingLines = [];
    pendingBytes = 0;
    ring = [];
    errorCount = 0;
    warnCount = 0;
    throttleMap.clear();
    if (logDir && fs.existsSync(logDir)) {
      try {
        for (const name of fs.readdirSync(logDir)) {
          if (/^macdesk\.\d+\.log$/i.test(name)) {
            try { fs.unlinkSync(path.join(logDir, name)); } catch (e) {}
          }
        }
        if (logFile) fs.writeFileSync(logFile, '', 'utf8');
      } catch (e) {}
    }
    write('info', 'logger', 'logs cleared');
    flushSync();
    return getStats();
  }

  return {
    init,
    setDebug,
    isDebug,
    debug: (scope, msg, data) => write('debug', scope, msg, data),
    info: (scope, msg, data) => write('info', scope, msg, data),
    warn: (scope, msg, data) => write('warn', scope, msg, data),
    error: (scope, msg, data) => write('error', scope, msg, data),
    fatal: (scope, msg, data) => write('fatal', scope, msg, data),
    throttled,
    flush,
    flushSync,
    hookConsole,
    getInfo: getStats,
    getLogDir: () => logDir,
    getLogFile: () => logFile,
    readRecent,
    clear,
  };
}

const defaultLogger = createLogger();
defaultLogger.createLogger = createLogger;

module.exports = defaultLogger;

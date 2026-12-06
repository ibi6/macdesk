'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { StringDecoder } = require('string_decoder');
const { parseTimestampMs, parseStrictPct, formatWindowMinutesMeta, buildCompactAndLow } = require('./claude-source');

const MAX_TAIL_BYTES = 256 * 1024;
const MAX_LINE_BYTES = 256 * 1024;
const MAX_CANDIDATE_FILES = 6;
const MAX_DATE_DIRS = 5;

const PLAN_LABELS = {
  team: 'Team',
  pro: 'Pro',
  plus: 'Plus',
  enterprise: 'Enterprise',
  edu: 'Edu',
  free: 'Free',
};

function emptyCodexSnapshot(diagnostics = null) {
  return {
    schemaVersion: 2,
    source: 'codex',
    sourceLabel: 'Codex CLI',
    status: diagnostics && diagnostics.code === 'error' ? 'error' : 'empty',
    hasData: false,
    model: '',
    planType: '',
    credits: null,
    windows: [],
    contextWindow: null,
    primaryWindowId: '',
    compactText: '暂无数据',
    isLow: false,
    updatedAtMs: null,
    observedAtMs: null,
    filePath: '',
    diagnostics,
  };
}

function parseCodexWindow(id, entry, nowMs) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  let usedPct = parseStrictPct(entry.used_percent ?? entry.usedPercent);
  let remainingPct = parseStrictPct(entry.remaining_percent ?? entry.remainingPercent);
  if (usedPct !== null) remainingPct = 100 - usedPct;
  else if (remainingPct !== null) usedPct = 100 - remainingPct;
  if (usedPct === null || remainingPct === null) return null;

  const mins = Number(entry.window_minutes ?? entry.windowMinutes);
  const meta = formatWindowMinutesMeta(mins, id === 'primary' ? '主窗口' : '次窗口');
  const resetsAtMs = parseTimestampMs(entry.resets_at ?? entry.resetsAt);
  const expired = Boolean(resetsAtMs !== null && resetsAtMs <= nowMs);
  const generation = resetsAtMs !== null ? String(resetsAtMs) : '';

  return {
    id,
    label: meta.label,
    compactPrefix: meta.compactPrefix,
    windowMinutes: meta.windowMinutes,
    usedPct,
    remainingPct,
    resetsAtMs,
    expired,
    generation,
  };
}

function parseCodexRateLimitsEvent(eventObj, fallbackModel = '', fallbackUpdatedAtMs = null, lowThreshold = 20, nowMs = Date.now()) {
  if (!eventObj || typeof eventObj !== 'object') return null;
  const payload = (eventObj.payload && typeof eventObj.payload === 'object') ? eventObj.payload : eventObj;
  const rl = payload.rate_limits;
  if (!rl || typeof rl !== 'object' || Array.isArray(rl)) return null;

  const windows = [];
  const pWin = parseCodexWindow('primary', rl.primary, nowMs);
  if (pWin) windows.push(pWin);
  const sWin = parseCodexWindow('secondary', rl.secondary, nowMs);
  if (sWin) windows.push(sWin);
  if (windows.length === 0) return null;

  const planRaw = String(rl.plan_type || payload.plan_type || '').trim().toLowerCase();
  const planType = PLAN_LABELS[planRaw] || (planRaw ? planRaw : '');

  let credits = null;
  if (rl.credits && typeof rl.credits === 'object') {
    const c = rl.credits;
    if (c.unlimited) credits = { unlimited: true, hasCredits: true, balance: null };
    else if (c.has_credits || (c.balance !== undefined && c.balance !== null)) {
      credits = { unlimited: false, hasCredits: Boolean(c.has_credits), balance: c.balance ?? null };
    }
  }

  let contextWindow = null;
  const info = payload.info && typeof payload.info === 'object' ? payload.info : null;
  if (info && Number(info.model_context_window) > 0) {
    const winSz = Number(info.model_context_window);
    const usage = info.last_token_usage || info.total_token_usage || null;
    const usedTok = usage
      ? (Number(usage.total_tokens) || ((Number(usage.input_tokens) || 0) + (Number(usage.output_tokens) || 0)))
      : 0;
    if (usedTok > 0) {
      const usedPct = Math.max(0, Math.min(100, Math.round((usedTok / winSz) * 100)));
      contextWindow = { remainingPct: 100 - usedPct, usedPct, size: winSz };
    }
  }

  const model = String(payload.model || (info && info.model) || fallbackModel || '');
  const updatedAtMs = parseTimestampMs(eventObj.timestamp ?? payload.timestamp)
    || (Number.isFinite(fallbackUpdatedAtMs) ? fallbackUpdatedAtMs : null);
  const { primary, compactText, isLow, allExpired } = buildCompactAndLow(windows, lowThreshold);

  return {
    schemaVersion: 2,
    source: 'codex',
    sourceLabel: 'Codex CLI',
    status: allExpired ? 'expired' : 'ok',
    hasData: true,
    model,
    planType,
    credits,
    windows,
    contextWindow,
    primaryWindowId: primary ? primary.id : '',
    compactText,
    isLow,
    updatedAtMs,
    observedAtMs: nowMs,
    filePath: '',
    diagnostics: allExpired
      ? { code: 'expired', message: 'Codex 额度窗口已过期，等待下一次对话更新' }
      : null,
  };
}

/**
 * List up to `MAX_CANDIDATE_FILES` most recent `rollout-*.jsonl` files by traversing
 * only the latest YYYY/MM/DD directories (descending). Never scans full history!
 */
function findRecentCodexSessions(fsImpl, sessionsRoot) {
  if (!sessionsRoot || typeof fsImpl.readdirSync !== 'function') return [];
  const safeReadDir = (dir) => {
    try { return fsImpl.readdirSync(dir); } catch (e) { return []; }
  };
  const safeStat = (p) => {
    try { return fsImpl.statSync(p); } catch (e) { return null; }
  };

  const results = [];
  const years = safeReadDir(sessionsRoot).filter((n) => /^\d{4}$/.test(n)).sort().reverse();
  let dateDirsVisited = 0;

  // Also support flat rollout-*.jsonl directly inside sessionsRoot (useful for custom dirs & tests)
  for (const name of safeReadDir(sessionsRoot)) {
    if (/^rollout-.*\.jsonl$/i.test(name) || name.endsWith('.jsonl')) {
      const full = path.join(sessionsRoot, name);
      const st = safeStat(full);
      if (st && typeof st.isFile === 'function' && st.isFile()) {
        results.push({ path: full, mtimeMs: st.mtimeMs, size: st.size, ino: st.ino || 0 });
      }
    }
  }

  for (const y of years) {
    if (dateDirsVisited >= MAX_DATE_DIRS) break;
    const yDir = path.join(sessionsRoot, y);
    const months = safeReadDir(yDir).filter((n) => /^\d{2}$/.test(n)).sort().reverse();
    for (const m of months) {
      if (dateDirsVisited >= MAX_DATE_DIRS) break;
      const mDir = path.join(yDir, m);
      const days = safeReadDir(mDir).filter((n) => /^\d{2}$/.test(n)).sort().reverse();
      for (const d of days) {
        if (dateDirsVisited >= MAX_DATE_DIRS) break;
        dateDirsVisited++;
        const dDir = path.join(mDir, d);
        const files = safeReadDir(dDir).filter((n) => /^rollout-.*\.jsonl$/i.test(n));
        for (const f of files) {
          const full = path.join(dDir, f);
          const st = safeStat(full);
          if (st && typeof st.isFile === 'function' && st.isFile()) {
            results.push({ path: full, mtimeMs: st.mtimeMs, size: st.size, ino: st.ino || 0 });
          }
        }
      }
    }
  }

  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results.slice(0, MAX_CANDIDATE_FILES);
}

function readByteRange(fsImpl, filePath, startOffset, length) {
  if (length <= 0) return Buffer.alloc(0);
  if (typeof fsImpl.openSync === 'function' && typeof fsImpl.readSync === 'function' && typeof fsImpl.closeSync === 'function') {
    const fd = fsImpl.openSync(filePath, 'r');
    try {
      const buf = Buffer.allocUnsafe(length);
      let total = 0;
      while (total < length) {
        const n = fsImpl.readSync(fd, buf, total, length - total, startOffset + total);
        if (n <= 0) break;
        total += n;
      }
      return total === length ? buf : buf.subarray(0, total);
    } finally {
      try { fsImpl.closeSync(fd); } catch (e) {}
    }
  }
  const all = fsImpl.readFileSync(filePath);
  const fullBuf = Buffer.isBuffer(all) ? all : Buffer.from(String(all), 'utf8');
  return fullBuf.subarray(startOffset, startOffset + length);
}

/**
 * Incremental tail-reader for Codex CLI rollout JSONL sessions.
 * - Initial read scans only the trailing 256KB (never loads multi-MB history).
 * - Subsequent polls read only appended bytes (`size - offset`) with UTF-8 StringDecoder safety.
 * - Resets cleanly on truncation, inode change, or new session rotation.
 */
function createCodexSource(opts = {}) {
  const fsImpl = opts.fs || fs;
  const nowFn = opts.now || (() => Date.now());
  const defaultRoot = opts.codexSessionsDir !== undefined
    ? opts.codexSessionsDir
    : (opts.homeDir !== undefined ? (opts.homeDir ? path.join(opts.homeDir, '.codex', 'sessions') : '') : path.join(os.homedir(), '.codex', 'sessions'));

  // Per-file incremental cursor state (kept tiny: at most MAX_CANDIDATE_FILES entries)
  const fileCursors = new Map(); // path -> { fileKey, offset, partial, decoder, model, lastEvent, lastEventMtime, badLines }
  let lastGood = null;
  let lastSnap = emptyCodexSnapshot({ code: 'not_polled', message: '等待读取 Codex CLI 数据' });

  function getOrResetCursor(fileInfo) {
    const fileKey = `${fileInfo.ino || 0}`;
    let cur = fileCursors.get(fileInfo.path);
    if (!cur || cur.fileKey !== fileKey || fileInfo.size < cur.offset) {
      cur = {
        fileKey,
        offset: fileInfo.size > MAX_TAIL_BYTES ? (fileInfo.size - MAX_TAIL_BYTES) : 0,
        partial: '',
        decoder: new StringDecoder('utf8'),
        model: '',
        lastEvent: null,
        lastEventMtime: 0,
        badLines: 0,
        truncatedHead: fileInfo.size > MAX_TAIL_BYTES,
      };
      fileCursors.set(fileInfo.path, cur);
    }
    return cur;
  }

  function advanceFile(fileInfo) {
    const cur = getOrResetCursor(fileInfo);
    const delta = fileInfo.size - cur.offset;
    if (delta <= 0) return cur;

    const toRead = Math.min(delta, MAX_TAIL_BYTES);
    const readStart = delta > MAX_TAIL_BYTES ? (fileInfo.size - MAX_TAIL_BYTES) : cur.offset;
    if (delta > MAX_TAIL_BYTES) {
      cur.partial = '';
      cur.decoder = new StringDecoder('utf8');
      cur.truncatedHead = true;
    }

    const chunk = readByteRange(fsImpl, fileInfo.path, readStart, toRead);
    cur.offset = readStart + chunk.length;
    const text = cur.partial + cur.decoder.write(chunk);
    const lines = text.split('\n');
    cur.partial = lines.pop() || '';
    if (cur.partial.length > MAX_LINE_BYTES) cur.partial = '';

    // If we jumped into the middle of a large file, peek the first 32KB ONCE to grab session model name
    if (cur.truncatedHead && !cur.model && readStart > 0) {
      try {
        const headText = readByteRange(fsImpl, fileInfo.path, 0, Math.min(32768, fileInfo.size)).toString('utf8');
        for (const hl of headText.split('\n')) {
          if (!hl.includes('"model"')) continue;
          try {
            const ho = JSON.parse(hl);
            if (ho && ho.payload && typeof ho.payload.model === 'string' && ho.payload.model) {
              cur.model = ho.payload.model;
              break;
            }
          } catch (e) {}
        }
      } catch (e) {}
    }

    // If we jumped into the middle of a large file, discard the first partial fragment line
    let startIdx = 0;
    if (cur.truncatedHead) {
      cur.truncatedHead = false;
      if (readStart > 0 && lines.length > 0) startIdx = 1;
    }

    for (let i = startIdx; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line || line.length > MAX_LINE_BYTES) continue;
      const maybeModel = line.includes('"turn_context"') || line.includes('"session_meta"');
      const maybeRate = line.includes('"token_count"') && line.includes('"rate_limits"');
      if (!maybeModel && !maybeRate) continue;
      try {
        const obj = JSON.parse(line);
        if (obj && obj.payload) {
          if (obj.payload.model && typeof obj.payload.model === 'string') {
            cur.model = obj.payload.model;
          }
          if (obj.payload.type === 'token_count' && obj.payload.rate_limits) {
            cur.lastEvent = obj;
            cur.lastEventMtime = fileInfo.mtimeMs;
          }
        }
      } catch (e) {
        cur.badLines++;
      }
    }

    // Also inspect trailing complete JSON line (when file doesn't end with `\n`)
    if (cur.partial && cur.partial.trim().startsWith('{') && cur.partial.trim().endsWith('}')) {
      const trimmed = cur.partial.trim();
      if (trimmed.includes('"token_count"') && trimmed.includes('"rate_limits"')) {
        try {
          const obj = JSON.parse(trimmed);
          if (obj && obj.payload && obj.payload.type === 'token_count' && obj.payload.rate_limits) {
            cur.lastEvent = obj;
            cur.lastEventMtime = fileInfo.mtimeMs;
            cur.partial = '';
          }
        } catch (e) { /* incomplete line, wait for next append */ }
      }
    }
    return cur;
  }

  function poll(cfg = {}, force = false) {
    const nowMs = nowFn();
    const lowThreshold = Math.max(5, Math.min(80, Number(cfg.lowThreshold ?? 20) || 20));
    const root = cfg.codexRoot || defaultRoot;
    if (!root) {
      lastSnap = emptyCodexSnapshot({ code: 'no_codex_dir', message: '未配置 Codex 会话目录' });
      return lastSnap;
    }

    const candidates = findRecentCodexSessions(fsImpl, root);
    if (!candidates.length) {
      lastGood = null;
      fileCursors.clear();
      lastSnap = emptyCodexSnapshot({ code: 'no_sessions', message: '未找到近期 Codex CLI 会话记录' });
      return lastSnap;
    }

    // Evict cursors for files no longer in recent top-N
    const keepPaths = new Set(candidates.map((c) => c.path));
    for (const k of [...fileCursors.keys()]) {
      if (!keepPaths.has(k)) fileCursors.delete(k);
    }

    let bestSnap = null;
    let sawBadLines = false;
    for (const f of candidates) {
      try {
        const cur = advanceFile(f);
        if (cur.badLines > 0) sawBadLines = true;
        if (cur.lastEvent) {
          const snap = parseCodexRateLimitsEvent(cur.lastEvent, cur.model, cur.lastEventMtime || f.mtimeMs, lowThreshold, nowMs);
          if (snap && snap.hasData) {
            snap.filePath = f.path;
            if (!bestSnap || (snap.updatedAtMs || 0) > (bestSnap.updatedAtMs || 0)) {
              bestSnap = snap;
            }
          }
        }
      } catch (e) { /* ignore single unreadable session file */ }
    }

    if (bestSnap) {
      lastGood = bestSnap;
      lastSnap = bestSnap;
      return lastSnap;
    }

    if (lastGood && !force) {
      lastSnap = { ...lastGood, observedAtMs: nowMs };
      return lastSnap;
    }

    lastSnap = emptyCodexSnapshot({
      code: sawBadLines ? 'parse_error' : 'no_rate_limits',
      message: sawBadLines
        ? '近期 Codex 会话存在异常 JSONL 行，暂未读取到额度事件'
        : '已找到近期 Codex 会话，但暂无带 rate_limits 的 token_count 事件',
    });
    lastSnap.filePath = candidates[0].path;
    return lastSnap;
  }

  function reset() {
    fileCursors.clear();
    lastGood = null;
    lastSnap = emptyCodexSnapshot(null);
  }

  return { poll, reset, getLastSnapshot: () => lastSnap };
}

module.exports = {
  parseCodexRateLimitsEvent,
  findRecentCodexSessions,
  emptyCodexSnapshot,
  createCodexSource,
};

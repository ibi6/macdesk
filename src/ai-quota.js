'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const WINDOW_LABELS = {
  five_hour: { compactPrefix: '5 小时', label: '5 小时窗口' },
  seven_day: { compactPrefix: '7 天', label: '7 天窗口' },
  seven_day_opus: { compactPrefix: 'Opus 7 天', label: '7 天 Opus 窗口' },
  seven_day_sonnet: { compactPrefix: 'Sonnet 7 天', label: '7 天 Sonnet 窗口' },
  daily: { compactPrefix: '今日', label: '今日窗口' },
  monthly: { compactPrefix: '本月', label: '本月窗口' },
};

function parseTimestampMs(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    // Claude Code statusline `resets_at` uses Unix epoch seconds; support ms too.
    if (raw > 1e12) return Math.round(raw);
    if (raw > 1e9) return Math.round(raw * 1000);
    return null;
  }
  const num = Number(raw);
  if (Number.isFinite(num) && num > 1e9) {
    return num > 1e12 ? Math.round(num) : Math.round(num * 1000);
  }
  const parsed = Date.parse(String(raw));
  return Number.isFinite(parsed) ? parsed : null;
}

function clampPct(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, Math.round(n)));
}

function parseWindowEntry(id, entry) {
  if (!entry || typeof entry !== 'object') return null;
  let remainingPct = null;
  let usedPct = null;
  if (entry.remaining_percentage !== undefined && entry.remaining_percentage !== null) {
    remainingPct = clampPct(entry.remaining_percentage);
    if (remainingPct !== null) usedPct = 100 - remainingPct;
  } else if (entry.used_percentage !== undefined && entry.used_percentage !== null) {
    usedPct = clampPct(entry.used_percentage);
    if (usedPct !== null) remainingPct = 100 - usedPct;
  } else if (entry.utilization !== undefined && entry.utilization !== null) {
    const raw = Number(entry.utilization);
    if (Number.isFinite(raw)) {
      usedPct = clampPct(raw <= 1 ? raw * 100 : raw);
      if (usedPct !== null) remainingPct = 100 - usedPct;
    }
  }
  if (remainingPct === null) return null;

  const meta = WINDOW_LABELS[id] || { compactPrefix: id, label: id };
  const resetsAtMs = parseTimestampMs(entry.resets_at ?? entry.resetsAt ?? entry.reset_at);
  return {
    id,
    label: meta.label,
    compactPrefix: meta.compactPrefix,
    remainingPct,
    usedPct,
    resetsAtMs,
  };
}

/**
 * Parses Claude Code statusline JSON data:
 * https://code.claude.com/docs/en/statusline#available-data
 */
function parseClaudeStatusData(raw, fallbackUpdatedAtMs = null, lowThreshold = 20) {
  if (!raw || typeof raw !== 'object') {
    return emptyQuotaSnapshot('claude-code');
  }
  const windows = [];
  const rl = raw.rate_limits && typeof raw.rate_limits === 'object' ? raw.rate_limits : null;
  if (rl) {
    const preferredKeys = ['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet'];
    const orderedKeys = [
      ...preferredKeys.filter((k) => k in rl),
      ...Object.keys(rl).filter((k) => !preferredKeys.includes(k)),
    ];
    for (const k of orderedKeys) {
      const parsed = parseWindowEntry(k, rl[k]);
      if (parsed) windows.push(parsed);
    }
  }

  let contextWindow = null;
  if (raw.context_window && typeof raw.context_window === 'object') {
    const cw = raw.context_window;
    const rem = clampPct(
      cw.remaining_percentage !== undefined
        ? cw.remaining_percentage
        : (cw.used_percentage !== undefined ? (100 - Number(cw.used_percentage)) : null)
    );
    if (rem !== null) {
      contextWindow = {
        remainingPct: rem,
        usedPct: 100 - rem,
        size: Number(cw.context_window_size) || 0,
      };
    }
  }

  const modelName = (raw.model && (raw.model.display_name || raw.model.id)) || '';
  const updatedAtMs = parseTimestampMs(raw.updated_at ?? raw.updatedAt ?? raw.timestamp)
    || (Number.isFinite(fallbackUpdatedAtMs) ? fallbackUpdatedAtMs : null);

  if (windows.length === 0 && !contextWindow) {
    return {
      ...emptyQuotaSnapshot('claude-code'),
      model: modelName,
      updatedAtMs,
    };
  }

  // Pick primary compact window: prefer `five_hour`, unless another rate-limit window is critically low while five_hour is healthy
  let primary = windows.find((w) => w.id === 'five_hour') || windows[0] || null;
  if (primary && primary.remainingPct > lowThreshold) {
    const lowWin = windows.find((w) => w.remainingPct <= lowThreshold);
    if (lowWin) primary = lowWin;
  }

  const compactText = primary
    ? `${primary.compactPrefix}剩 ${primary.remainingPct}%`
    : (contextWindow ? `上下文剩 ${contextWindow.remainingPct}%` : '暂无数据');
  const isLow = Boolean(
    windows.some((w) => w.remainingPct <= lowThreshold)
  );

  return {
    source: 'claude-code',
    sourceLabel: 'Claude Code',
    hasData: true,
    model: modelName,
    windows,
    contextWindow,
    primaryWindowId: primary ? primary.id : '',
    compactText,
    isLow,
    updatedAtMs,
  };
}

function emptyQuotaSnapshot(source = 'claude-code') {
  return {
    source,
    sourceLabel: 'Claude Code',
    hasData: false,
    model: '',
    windows: [],
    contextWindow: null,
    primaryWindowId: '',
    compactText: '暂无数据',
    isLow: false,
    updatedAtMs: null,
    filePath: '',
  };
}

function defaultStatusPaths(userDataDir = '') {
  const home = os.homedir();
  const out = [];
  if (home) out.push(path.join(home, '.claude', 'macdesk-statusline.json'));
  if (userDataDir) out.push(path.join(userDataDir, 'ai-quota.json'));
  if (home) out.push(path.join(home, '.claude', 'statusline-data.json'));
  return out;
}

function createAiQuotaTracker(opts = {}) {
  const fsImpl = opts.fs || fs;
  const nowFn = opts.now || (() => Date.now());
  const setIntervalFn = opts.setInterval || setInterval;
  const clearIntervalFn = opts.clearInterval || clearInterval;
  const pollIntervalMs = opts.pollIntervalMs || 5000;
  const userDataDir = opts.userDataDir || '';

  let enabled = false;
  let config = {
    source: 'claude-code',
    statusFile: '',
    lowAlert: true,
    lowThreshold: 20,
  };
  let onUpdate = typeof opts.onUpdate === 'function' ? opts.onUpdate : () => {};
  let onLowQuota = typeof opts.onLowQuota === 'function' ? opts.onLowQuota : () => {};

  let snapshot = emptyQuotaSnapshot();
  let lastMtimeKey = '';
  let timer = null;
  let alertedWindowKeys = new Set();

  function candidatePaths() {
    const custom = config.statusFile ? [config.statusFile] : [];
    const defaults = opts.defaultPaths ? opts.defaultPaths : defaultStatusPaths(userDataDir);
    return [...new Set([...custom, ...defaults].filter(Boolean))];
  }

  function evaluateLowAlerts(snap) {
    if (!enabled || !config.lowAlert || !snap || !snap.hasData) return [];
    const triggered = [];
    const thr = Math.max(1, Math.min(95, Number(config.lowThreshold) || 20));
    for (const w of snap.windows || []) {
      if (w.remainingPct <= thr) {
        const key = `${w.id}:${w.resetsAtMs || 'none'}`;
        if (!alertedWindowKeys.has(key)) {
          alertedWindowKeys.add(key);
          triggered.push({
            windowId: w.id,
            label: w.label,
            compactPrefix: w.compactPrefix,
            remainingPct: w.remainingPct,
            resetsAtMs: w.resetsAtMs,
            key,
            text: `AI 额度较低 · ${w.compactPrefix}仅剩 ${w.remainingPct}%`,
          });
        }
      }
    }
    // Keep alertedWindowKeys bounded across long uptimes (prune keys whose reset time passed, plus hard cap)
    const now = nowFn();
    for (const k of [...alertedWindowKeys]) {
      const tsPart = Number(k.split(':')[1]);
      if (Number.isFinite(tsPart) && tsPart > 0 && tsPart < now - 60000) {
        alertedWindowKeys.delete(k);
      }
    }
    while (alertedWindowKeys.size > 64) {
      const oldest = alertedWindowKeys.values().next().value;
      if (oldest === undefined) break;
      alertedWindowKeys.delete(oldest);
    }
    for (const alert of triggered) {
      try { onLowQuota(alert, snap); } catch (e) {}
    }
    return triggered;
  }

  function applyParsed(parsed, filePath = '') {
    const next = { ...parsed, filePath };
    const prevKey = JSON.stringify([snapshot.hasData, snapshot.compactText, snapshot.updatedAtMs, snapshot.windows, snapshot.model, snapshot.isLow]);
    const nextKey = JSON.stringify([next.hasData, next.compactText, next.updatedAtMs, next.windows, next.model, next.isLow]);
    snapshot = next;
    evaluateLowAlerts(snapshot);
    if (prevKey !== nextKey) {
      try { onUpdate(snapshot); } catch (e) {}
      return true;
    }
    return false;
  }

  function poll(force = false) {
    if (!enabled) return snapshot;
    const paths = candidatePaths();
    let chosenPath = '';
    let chosenStat = null;
    for (const p of paths) {
      try {
        const st = fsImpl.statSync(p);
        if (st && st.isFile()) {
          chosenPath = p;
          chosenStat = st;
          break;
        }
      } catch (e) {}
    }

    if (!chosenPath || !chosenStat) {
      lastMtimeKey = '';
      applyParsed(emptyQuotaSnapshot(config.source), '');
      return snapshot;
    }

    const mtimeKey = `${chosenPath}|${chosenStat.mtimeMs}|${chosenStat.size}`;
    if (!force && mtimeKey === lastMtimeKey) return snapshot;
    lastMtimeKey = mtimeKey;

    if (chosenStat.size > 512 * 1024) {
      applyParsed(emptyQuotaSnapshot(config.source), chosenPath);
      return snapshot;
    }

    try {
      const rawText = fsImpl.readFileSync(chosenPath, 'utf8');
      const parsedJson = JSON.parse(rawText);
      const snap = parseClaudeStatusData(parsedJson, chosenStat.mtimeMs, config.lowThreshold);
      applyParsed(snap, chosenPath);
    } catch (e) {
      applyParsed(emptyQuotaSnapshot(config.source), chosenPath);
    }
    return snapshot;
  }

  function ingest(payload) {
    if (!enabled) return null;
    const snap = parseClaudeStatusData(payload, nowFn(), config.lowThreshold);
    applyParsed(snap, snapshot.filePath || '');
    return snapshot;
  }

  function startTimer() {
    if (timer) return;
    timer = setIntervalFn(() => {
      if (enabled) poll(false);
    }, pollIntervalMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  function stopTimer() {
    if (timer) {
      clearIntervalFn(timer);
      timer = null;
    }
  }

  function configure(nextEnabled, nextAiCfg = {}) {
    const prevEnabled = enabled;
    const prevFile = config.statusFile;
    const prevThreshold = config.lowThreshold;
    enabled = Boolean(nextEnabled);
    config = {
      source: nextAiCfg.source === 'claude-code' ? 'claude-code' : 'claude-code',
      statusFile: typeof nextAiCfg.statusFile === 'string' ? nextAiCfg.statusFile.trim() : '',
      lowAlert: nextAiCfg.lowAlert !== false,
      lowThreshold: Math.max(5, Math.min(80, Math.round(Number(nextAiCfg.lowThreshold ?? 20) || 20))),
    };

    if (!enabled) {
      // Strictly stop polling and discard cached quota state when turned off!
      stopTimer();
      lastMtimeKey = '';
      snapshot = emptyQuotaSnapshot(config.source);
      if (prevEnabled) {
        try { onUpdate(snapshot); } catch (e) {}
      }
      return snapshot;
    }

    startTimer();
    const shouldForce = !prevEnabled || prevFile !== config.statusFile || prevThreshold !== config.lowThreshold;
    if (shouldForce) lastMtimeKey = '';
    return poll(shouldForce);
  }

  function setCallbacks(cbs = {}) {
    if (typeof cbs.onUpdate === 'function') onUpdate = cbs.onUpdate;
    if (typeof cbs.onLowQuota === 'function') onLowQuota = cbs.onLowQuota;
  }

  function getSnapshot() {
    return enabled ? snapshot : emptyQuotaSnapshot(config.source);
  }

  function isEnabled() {
    return enabled;
  }

  function stop() {
    enabled = false;
    stopTimer();
    lastMtimeKey = '';
  }

  function getDefaultSyncTarget() {
    const home = os.homedir();
    return home ? path.join(home, '.claude', 'macdesk-statusline.json') : path.join(userDataDir || '.', 'ai-quota.json');
  }

  return {
    configure,
    setCallbacks,
    poll,
    ingest,
    getSnapshot,
    isEnabled,
    stop,
    getDefaultSyncTarget,
  };
}

const defaultTracker = createAiQuotaTracker();

module.exports = {
  ...defaultTracker,
  createAiQuotaTracker,
  parseClaudeStatusData,
  emptyQuotaSnapshot,
  defaultStatusPaths,
};

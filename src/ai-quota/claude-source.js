'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const MAX_STATUS_FILE_BYTES = 512 * 1024;

const CLAUDE_WINDOW_META = {
  five_hour: { compactPrefix: '5 小时', label: '5 小时窗口', windowMinutes: 300 },
  seven_day: { compactPrefix: '7 天', label: '7 天窗口', windowMinutes: 10080 },
  seven_day_opus: { compactPrefix: 'Opus 7 天', label: '7 天 Opus 窗口', windowMinutes: 10080 },
  seven_day_sonnet: { compactPrefix: 'Sonnet 7 天', label: '7 天 Sonnet 窗口', windowMinutes: 10080 },
  daily: { compactPrefix: '今日', label: '今日窗口', windowMinutes: 1440 },
  monthly: { compactPrefix: '本月', label: '本月窗口', windowMinutes: 43200 },
};

function parseTimestampMs(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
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

function parseStrictPct(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < -0.5 || n > 100.5) return null;
  return Math.max(0, Math.min(100, Math.round(n)));
}

function formatWindowMinutesMeta(mins, fallbackId) {
  const m = Number(mins);
  if (Number.isFinite(m) && m > 0) {
    if (m === 300) return { compactPrefix: '5 小时', label: '5 小时窗口', windowMinutes: 300 };
    if (m === 10080) return { compactPrefix: '7 天', label: '7 天窗口', windowMinutes: 10080 };
    if (m === 1440) return { compactPrefix: '24 小时', label: '24 小时窗口', windowMinutes: 1440 };
    if (m % 1440 === 0) {
      const days = m / 1440;
      return { compactPrefix: `${days} 天`, label: `${days} 天窗口`, windowMinutes: m };
    }
    if (m % 60 === 0) {
      const hrs = m / 60;
      return { compactPrefix: `${hrs} 小时`, label: `${hrs} 小时窗口`, windowMinutes: m };
    }
    return { compactPrefix: `${m} 分钟`, label: `${m} 分钟窗口`, windowMinutes: m };
  }
  return { compactPrefix: fallbackId || '窗口', label: fallbackId || '额度窗口', windowMinutes: null };
}

function parseClaudeWindowEntry(id, entry, nowMs, warnings) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const remRaw = entry.remaining_percentage;
  const usedRaw = entry.used_percentage !== undefined ? entry.used_percentage : entry.used_percent;
  const utilRaw = entry.utilization;

  let remainingPct = parseStrictPct(remRaw);
  let usedPct = parseStrictPct(usedRaw);

  if (remainingPct !== null && usedPct !== null) {
    if (Math.abs((remainingPct + usedPct) - 100) > 2) {
      warnings.push(`窗口 ${id} 的 remaining_percentage 与 used_percentage 数值冲突`);
    }
    usedPct = 100 - remainingPct;
  } else if (remainingPct !== null) {
    usedPct = 100 - remainingPct;
  } else if (usedPct !== null) {
    remainingPct = 100 - usedPct;
  } else if (utilRaw !== undefined && utilRaw !== null && utilRaw !== '') {
    const raw = Number(utilRaw);
    if (Number.isFinite(raw)) {
      const scaled = raw >= 0 && raw <= 1 ? raw * 100 : raw;
      const strictUsed = parseStrictPct(scaled);
      if (strictUsed !== null) {
        usedPct = strictUsed;
        remainingPct = 100 - strictUsed;
      }
    }
  }

  if (remainingPct === null || usedPct === null) {
    warnings.push(`窗口 ${id} 缺少有效百分比字段`);
    return null;
  }

  const baseMeta = CLAUDE_WINDOW_META[id]
    || formatWindowMinutesMeta(entry.window_minutes ?? entry.windowMinutes, id);
  const windowMinutes = Number.isFinite(Number(entry.window_minutes ?? entry.windowMinutes))
    ? Number(entry.window_minutes ?? entry.windowMinutes)
    : baseMeta.windowMinutes;

  const resetsAtMs = parseTimestampMs(entry.resets_at ?? entry.resetsAt ?? entry.reset_at);
  const expired = Boolean(resetsAtMs !== null && resetsAtMs <= nowMs);
  const generation = resetsAtMs !== null ? String(resetsAtMs) : '';

  return {
    id,
    label: baseMeta.label,
    compactPrefix: baseMeta.compactPrefix,
    windowMinutes,
    usedPct,
    remainingPct,
    resetsAtMs,
    expired,
    generation,
  };
}

function buildCompactAndLow(windows, lowThreshold) {
  const activeWins = windows.filter((w) => !w.expired);
  const pool = activeWins.length > 0 ? activeWins : windows;
  let primary = pool.find((w) => w.id === 'five_hour' || w.id === 'primary' || w.windowMinutes === 300) || pool[0] || null;
  if (primary && !primary.expired && primary.remainingPct > lowThreshold) {
    const lowWin = activeWins.find((w) => w.remainingPct <= lowThreshold);
    if (lowWin) primary = lowWin;
  }

  const allExpired = windows.length > 0 && activeWins.length === 0;
  let compactText = '暂无数据';
  if (primary) {
    compactText = primary.expired
      ? `${primary.compactPrefix}待刷新`
      : `${primary.compactPrefix}剩 ${primary.remainingPct}%`;
  }
  const isLow = activeWins.some((w) => w.remainingPct <= lowThreshold);
  return { primary, compactText, isLow, allExpired };
}

function emptyClaudeSnapshot(diagnostics = null) {
  return {
    schemaVersion: 2,
    source: 'claude-code',
    sourceLabel: 'Claude Code',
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

/**
 * Parses Claude Code statusline JSON data strictly.
 * Context window is preserved in `contextWindow` independently and NEVER treated as quota `hasData` or low-quota alert.
 */
function parseClaudeStatusData(raw, fallbackUpdatedAtMs = null, lowThreshold = 20, nowMs = Date.now()) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return emptyClaudeSnapshot({ code: 'invalid_json', message: 'Claude Code 状态文件不是有效的 JSON 对象' });
  }

  const warnings = [];
  const windows = [];
  const rl = raw.rate_limits;
  if (rl && typeof rl === 'object' && !Array.isArray(rl)) {
    const preferredKeys = ['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet'];
    const orderedKeys = [
      ...preferredKeys.filter((k) => Object.prototype.hasOwnProperty.call(rl, k)),
      ...Object.keys(rl).filter((k) => !preferredKeys.includes(k)),
    ];
    for (const k of orderedKeys) {
      const parsed = parseClaudeWindowEntry(k, rl[k], nowMs, warnings);
      if (parsed) windows.push(parsed);
    }
  } else if (rl !== undefined && rl !== null) {
    warnings.push('rate_limits 字段格式无效');
  }

  let contextWindow = null;
  if (raw.context_window && typeof raw.context_window === 'object' && !Array.isArray(raw.context_window)) {
    const cw = raw.context_window;
    let rem = parseStrictPct(cw.remaining_percentage);
    let used = parseStrictPct(cw.used_percentage);
    if (rem === null && used !== null) rem = 100 - used;
    if (used === null && rem !== null) used = 100 - rem;
    if (rem !== null) {
      contextWindow = {
        remainingPct: rem,
        usedPct: used,
        size: Number(cw.context_window_size) || 0,
      };
    }
  }

  const modelName = (raw.model && typeof raw.model === 'object')
    ? String(raw.model.display_name || raw.model.id || '')
    : (typeof raw.model === 'string' ? raw.model : '');
  const planRaw = String(raw.plan_type || raw.plan || (raw.subscription && raw.subscription.plan) || '').trim();
  const planType = planRaw ? planRaw.toUpperCase().slice(0, 20) : '';
  const costRaw = raw.cost && typeof raw.cost === 'object'
    ? Number(raw.cost.total_cost_usd ?? raw.cost.daily_cost_usd ?? raw.cost.today_usd)
    : Number(raw.today_cost_usd ?? raw.daily_cost_usd);
  const todayCostUsd = Number.isFinite(costRaw) && costRaw >= 0 ? Math.round(costRaw * 100) / 100 : null;
  const updatedAtMs = parseTimestampMs(raw.updated_at ?? raw.updatedAt ?? raw.timestamp)
    || (Number.isFinite(fallbackUpdatedAtMs) ? fallbackUpdatedAtMs : null);

  if (windows.length === 0) {
    const diag = contextWindow
      ? { code: 'no_rate_limits', message: '已收到 Claude Code 会话状态，但暂无限额窗口（rate_limits）数据', warnings }
      : { code: 'no_rate_limits', message: 'Claude 状态文件中暂无限额窗口数据', warnings };
    return {
      ...emptyClaudeSnapshot(diag),
      model: modelName,
      contextWindow,
      updatedAtMs,
      observedAtMs: nowMs,
    };
  }

  const { primary, compactText, isLow, allExpired } = buildCompactAndLow(windows, lowThreshold);
  return {
    schemaVersion: 2,
    source: 'claude-code',
    sourceLabel: 'Claude Code',
    status: allExpired ? 'expired' : 'ok',
    hasData: true,
    model: modelName,
    planType,
    todayCostUsd,
    credits: null,
    windows,
    contextWindow,
    primaryWindowId: primary ? primary.id : '',
    compactText,
    isLow,
    updatedAtMs,
    observedAtMs: nowMs,
    filePath: '',
    diagnostics: allExpired
      ? { code: 'expired', message: '额度窗口已过期，等待 Claude Code 下一轮更新', warnings }
      : (warnings.length ? { code: 'partial', message: warnings[0], warnings } : null),
  };
}

function defaultClaudePaths(userDataDir = '', homeDir = os.homedir()) {
  const out = [];
  if (homeDir) out.push(path.join(homeDir, '.claude', 'macdesk-statusline.json'));
  if (userDataDir) out.push(path.join(userDataDir, 'ai-quota.json'));
  if (homeDir) out.push(path.join(homeDir, '.claude', 'statusline-data.json'));
  return out;
}

function createClaudeSource(opts = {}) {
  const fsImpl = opts.fs || fs;
  const nowFn = opts.now || (() => Date.now());
  const homeDir = opts.homeDir !== undefined ? opts.homeDir : os.homedir();
  const userDataDir = opts.userDataDir || '';

  let lastMtimeKey = '';
  let lastGood = null;
  let lastSnap = emptyClaudeSnapshot({ code: 'not_polled', message: '等待读取 Claude Code 数据' });

  function getCandidates(customStatusFile = '') {
    const custom = customStatusFile ? [customStatusFile] : [];
    const defaults = opts.defaultPaths ? opts.defaultPaths : defaultClaudePaths(userDataDir, homeDir);
    return [...new Set([...custom, ...defaults].filter(Boolean))];
  }

  function poll(cfg = {}, force = false) {
    const nowMs = nowFn();
    const lowThreshold = Math.max(5, Math.min(80, Number(cfg.lowThreshold ?? 20) || 20));
    const paths = getCandidates(cfg.statusFile || '');

    // Pick the FRESHEST existing candidate file by mtimeMs so stale files never shadow fresh data
    let bestPath = '';
    let bestStat = null;
    for (const p of paths) {
      try {
        const st = fsImpl.statSync(p);
        if (st && typeof st.isFile === 'function' && st.isFile()) {
          if (!bestStat || st.mtimeMs > bestStat.mtimeMs) {
            bestPath = p;
            bestStat = st;
          }
        }
      } catch (e) {}
    }

    if (!bestPath || !bestStat) {
      lastMtimeKey = '';
      lastGood = null;
      lastSnap = emptyClaudeSnapshot({
        code: 'missing_file',
        message: '未找到 Claude Code 状态栏数据文件（可在设置中一键无损接入）',
      });
      return lastSnap;
    }

    if (bestStat.size > MAX_STATUS_FILE_BYTES) {
      lastMtimeKey = '';
      lastSnap = emptyClaudeSnapshot({
        code: 'file_too_large',
        message: `状态文件超过 ${Math.round(MAX_STATUS_FILE_BYTES / 1024)}KB 安全上限，已跳过读取`,
      });
      lastSnap.filePath = bestPath;
      return lastSnap;
    }

    const mtimeKey = `${bestPath}|${bestStat.mtimeMs}|${bestStat.size}|${lowThreshold}`;
    if (!force && mtimeKey === lastMtimeKey && lastGood) {
      // Re-evaluate expiry against live `nowMs` even when file hasn't changed!
      const refreshed = refreshExpiry(lastGood, lowThreshold, nowMs);
      lastSnap = refreshed;
      return lastSnap;
    }

    try {
      const rawText = fsImpl.readFileSync(bestPath, 'utf8');
      const parsedJson = JSON.parse(rawText);
      const snap = parseClaudeStatusData(parsedJson, bestStat.mtimeMs, lowThreshold, nowMs);
      snap.filePath = bestPath;
      lastMtimeKey = mtimeKey;
      lastGood = snap;
      lastSnap = snap;
      return lastSnap;
    } catch (e) {
      // Do NOT advance lastMtimeKey on transient half-write parse failure; keep lastGood snapshot if available!
      if (lastGood && lastGood.filePath === bestPath) {
        const preserved = refreshExpiry(lastGood, lowThreshold, nowMs);
        preserved.diagnostics = {
          code: 'parse_retry',
          message: '文件正在写入或解析异常，暂保留上次有效数据',
        };
        lastSnap = preserved;
        return lastSnap;
      }
      lastSnap = emptyClaudeSnapshot({
        code: 'parse_error',
        message: `无法解析 Claude Code 状态文件：${e && e.message ? e.message : 'JSON 错误'}`,
      });
      lastSnap.filePath = bestPath;
      return lastSnap;
    }
  }

  async function pollAsync(cfg = {}, force = false) {
    const fsp = fsImpl && fsImpl.promises;
    if (!fsp || typeof fsp.stat !== 'function' || typeof fsp.readFile !== 'function') {
      return poll(cfg, force);
    }
    const nowMs = nowFn();
    const lowThreshold = Math.max(5, Math.min(80, Number(cfg.lowThreshold ?? 20) || 20));
    const paths = getCandidates(cfg.statusFile || '');

    let bestPath = '';
    let bestStat = null;
    const stats = await Promise.all(paths.map(async (p) => {
      try {
        const st = await fsp.stat(p);
        return (st && typeof st.isFile === 'function' && st.isFile()) ? { p, st } : null;
      } catch (e) {
        return null;
      }
    }));
    for (const item of stats) {
      if (item && (!bestStat || item.st.mtimeMs > bestStat.mtimeMs)) {
        bestPath = item.p;
        bestStat = item.st;
      }
    }

    if (!bestPath || !bestStat) {
      lastMtimeKey = '';
      lastGood = null;
      lastSnap = emptyClaudeSnapshot({
        code: 'missing_file',
        message: '未找到 Claude Code 状态栏数据文件（可在设置中一键无损接入）',
      });
      return lastSnap;
    }

    if (bestStat.size > MAX_STATUS_FILE_BYTES) {
      lastMtimeKey = '';
      lastSnap = emptyClaudeSnapshot({
        code: 'file_too_large',
        message: `状态文件超过 ${Math.round(MAX_STATUS_FILE_BYTES / 1024)}KB 安全上限，已跳过读取`,
      });
      lastSnap.filePath = bestPath;
      return lastSnap;
    }

    const mtimeKey = `${bestPath}|${bestStat.mtimeMs}|${bestStat.size}|${lowThreshold}`;
    if (!force && mtimeKey === lastMtimeKey && lastGood) {
      const refreshed = refreshExpiry(lastGood, lowThreshold, nowMs);
      lastSnap = refreshed;
      return lastSnap;
    }

    try {
      const rawText = await fsp.readFile(bestPath, 'utf8');
      const parsedJson = JSON.parse(rawText);
      const snap = parseClaudeStatusData(parsedJson, bestStat.mtimeMs, lowThreshold, nowMs);
      snap.filePath = bestPath;
      lastMtimeKey = mtimeKey;
      lastGood = snap;
      lastSnap = snap;
      return lastSnap;
    } catch (e) {
      if (lastGood && lastGood.filePath === bestPath) {
        const preserved = refreshExpiry(lastGood, lowThreshold, nowMs);
        preserved.diagnostics = {
          code: 'parse_retry',
          message: '文件正在写入或解析异常，暂保留上次有效数据',
        };
        lastSnap = preserved;
        return lastSnap;
      }
      lastSnap = emptyClaudeSnapshot({
        code: 'parse_error',
        message: `无法解析 Claude Code 状态文件：${e && e.message ? e.message : 'JSON 错误'}`,
      });
      lastSnap.filePath = bestPath;
      return lastSnap;
    }
  }

  function refreshExpiry(snap, lowThreshold, nowMs) {
    if (!snap || !snap.windows || snap.windows.length === 0) return { ...snap, observedAtMs: nowMs };
    const windows = snap.windows.map((w) => ({
      ...w,
      expired: Boolean(w.resetsAtMs !== null && w.resetsAtMs <= nowMs),
    }));
    const { primary, compactText, isLow, allExpired } = buildCompactAndLow(windows, lowThreshold);
    return {
      ...snap,
      windows,
      primaryWindowId: primary ? primary.id : '',
      compactText,
      isLow,
      status: allExpired ? 'expired' : 'ok',
      observedAtMs: nowMs,
      diagnostics: allExpired
        ? { code: 'expired', message: '额度窗口已过期，等待 Claude Code 下一轮更新' }
        : snap.diagnostics,
    };
  }

  function reset() {
    lastMtimeKey = '';
    lastGood = null;
    lastSnap = emptyClaudeSnapshot(null);
  }

  return { poll, pollAsync, reset, getLastSnapshot: () => lastSnap };
}

module.exports = {
  parseTimestampMs,
  parseStrictPct,
  formatWindowMinutesMeta,
  buildCompactAndLow,
  parseClaudeStatusData,
  emptyClaudeSnapshot,
  defaultClaudePaths,
  createClaudeSource,
};

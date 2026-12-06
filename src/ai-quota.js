'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const claudeSrcMod = require('./ai-quota/claude-source');
const codexSrcMod = require('./ai-quota/codex-source');
const claudeTeeMod = require('./ai-quota/claude-tee');
const { createAlertStore } = require('./ai-quota/alert-store');

const VALID_SOURCES = new Set(['auto', 'claude-code', 'codex']);

function normalizeSource(raw) {
  const s = String(raw || '').trim().toLowerCase();
  return VALID_SOURCES.has(s) ? s : 'auto';
}

function sourceLabelOf(src) {
  if (src === 'codex') return 'Codex CLI';
  if (src === 'claude-code') return 'Claude Code';
  return 'AI 额度';
}

function emptyQuotaSnapshot(source = 'auto', diagnostics = null) {
  const norm = normalizeSource(source);
  return {
    schemaVersion: 2,
    sourceRequested: norm,
    source: norm === 'auto' ? 'auto' : norm,
    sourceLabel: sourceLabelOf(norm),
    status: diagnostics && diagnostics.code === 'disabled' ? 'disabled' : 'empty',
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
    sourcesSummary: null,
    revision: 0,
  };
}

function defaultStatusPaths(userDataDir = '') {
  return claudeSrcMod.defaultClaudePaths(userDataDir);
}

function createAiQuotaTracker(opts = {}) {
  const fsImpl = opts.fs || fs;
  const nowFn = opts.now || (() => Date.now());
  const setIntervalFn = opts.setInterval || setInterval;
  const clearIntervalFn = opts.clearInterval || clearInterval;
  const pollIntervalMs = opts.pollIntervalMs || 5000;
  const userDataDir = opts.userDataDir || '';
  const homeDir = opts.homeDir !== undefined ? opts.homeDir : os.homedir();
  const claudeDir = opts.claudeDir || (homeDir ? path.join(homeDir, '.claude') : '');
  // If caller explicitly isolated `defaultPaths` without passing `codexSessionsDir`, avoid touching real host ~/.codex
  const codexSessionsDir = opts.codexSessionsDir !== undefined
    ? opts.codexSessionsDir
    : (opts.defaultPaths ? '' : (homeDir ? path.join(homeDir, '.codex', 'sessions') : ''));

  const alertStore = createAlertStore({
    fs: fsImpl,
    storePath: opts.alertStorePath !== undefined
      ? opts.alertStorePath
      : (userDataDir ? path.join(userDataDir, 'ai-quota-alerts.json') : ''),
    now: nowFn,
  });

  const claudeSource = claudeSrcMod.createClaudeSource({
    fs: fsImpl,
    now: nowFn,
    homeDir,
    userDataDir,
    defaultPaths: opts.defaultPaths,
  });

  const codexSource = codexSrcMod.createCodexSource({
    fs: fsImpl,
    now: nowFn,
    homeDir,
    codexSessionsDir,
  });

  let enabled = false;
  let config = {
    source: 'auto',
    statusFile: '',
    codexRoot: '',
    lowAlert: true,
    lowThreshold: 20,
  };
  let onUpdate = typeof opts.onUpdate === 'function' ? opts.onUpdate : () => {};
  let onLowQuota = typeof opts.onLowQuota === 'function' ? opts.onLowQuota : () => {};

  let snapshot = emptyQuotaSnapshot('auto', { code: 'disabled', message: 'AI 额度已关闭' });
  let revision = 0;
  let timer = null;

  function summarizeSource(s) {
    if (!s) return null;
    return {
      source: s.source,
      sourceLabel: s.sourceLabel,
      status: s.status,
      hasData: Boolean(s.hasData),
      compactText: s.compactText || '暂无数据',
      model: s.model || '',
      updatedAtMs: s.updatedAtMs || null,
      filePath: s.filePath || '',
      diagnostics: s.diagnostics || null,
    };
  }

  function evaluateLowAlerts(snap) {
    if (!enabled || !config.lowAlert || !snap || !snap.hasData) return [];
    const nowMs = nowFn();
    const thr = Math.max(1, Math.min(95, Number(config.lowThreshold) || 20));
    const triggered = [];

    // Prune expired alert keys FIRST so expired windows never oscillate
    alertStore.prune(nowMs);

    for (const w of snap.windows || []) {
      if (!w || w.expired) continue;
      if (w.resetsAtMs !== null && w.resetsAtMs <= nowMs) continue;
      if (typeof w.remainingPct !== 'number' || w.remainingPct > thr) continue;

      const gen = w.generation || `file:${path.basename(snap.filePath || 'ingest')}`;
      const key = alertStore.makeKey(snap.source, w.id, gen);
      if (!alertStore.has(key, nowMs)) {
        const recorded = alertStore.record(key, w.resetsAtMs || 0, nowMs);
        if (recorded) {
          triggered.push({
            source: snap.source,
            sourceLabel: snap.sourceLabel || sourceLabelOf(snap.source),
            windowId: w.id,
            label: w.label,
            compactPrefix: w.compactPrefix,
            remainingPct: w.remainingPct,
            resetsAtMs: w.resetsAtMs,
            key,
            text: `${snap.sourceLabel || 'AI'} 额度较低：${w.compactPrefix}仅剩 ${w.remainingPct}%`,
          });
        }
      }
    }

    for (const alert of triggered) {
      try { onLowQuota(alert, snap); } catch (e) {}
    }
    return triggered;
  }

  function snapshotSig(s) {
    if (!s) return '';
    return JSON.stringify([
      s.sourceRequested,
      s.source,
      s.status,
      s.hasData,
      s.compactText,
      s.model,
      s.planType,
      s.credits,
      s.isLow,
      s.updatedAtMs,
      s.filePath,
      s.contextWindow,
      s.diagnostics && s.diagnostics.code,
      s.diagnostics && s.diagnostics.message,
      (s.windows || []).map((w) => [w.id, w.remainingPct, w.usedPct, w.resetsAtMs, w.expired, w.windowMinutes]),
    ]);
  }

  function applySnapshot(nextRaw) {
    const next = {
      ...nextRaw,
      schemaVersion: 2,
      sourceRequested: config.source,
      revision,
    };
    const prevSig = snapshotSig(snapshot);
    const nextSig = snapshotSig(next);
    const changed = prevSig !== nextSig;
    if (changed) {
      revision++;
      next.revision = revision;
    }
    snapshot = next;
    evaluateLowAlerts(snapshot);
    if (changed) {
      try { onUpdate(snapshot); } catch (e) {}
      return true;
    }
    return false;
  }

  function pickAutoSnapshot(claudeSnap, codexSnap, nowMs) {
    const summary = {
      claude: summarizeSource(claudeSnap),
      codex: summarizeSource(codexSnap),
    };

    const cOk = Boolean(claudeSnap && claudeSnap.hasData);
    const xOk = Boolean(codexSnap && codexSnap.hasData);
    let chosen = null;

    if (cOk && xOk) {
      const cActive = claudeSnap.status === 'ok';
      const xActive = codexSnap.status === 'ok';
      if (cActive !== xActive) {
        chosen = cActive ? claudeSnap : codexSnap;
      } else {
        chosen = (codexSnap.updatedAtMs || 0) > (claudeSnap.updatedAtMs || 0) ? codexSnap : claudeSnap;
      }
    } else if (cOk) {
      chosen = claudeSnap;
    } else if (xOk) {
      chosen = codexSnap;
    } else {
      // Neither has real quota windows yet: surface the most informative empty/context snapshot
      if (claudeSnap && claudeSnap.contextWindow) {
        chosen = claudeSnap;
      } else {
        const msgParts = [];
        if (codexSnap && codexSnap.diagnostics && codexSnap.diagnostics.code !== 'no_codex_dir') {
          msgParts.push(`Codex：${codexSnap.diagnostics.message}`);
        }
        if (claudeSnap && claudeSnap.diagnostics) {
          msgParts.push(`Claude：${claudeSnap.diagnostics.message}`);
        }
        chosen = emptyQuotaSnapshot('auto', {
          code: 'no_data',
          message: msgParts.length
            ? msgParts.join('；')
            : '暂未检测到 Claude Code 或 Codex CLI 额度数据',
        });
        chosen.observedAtMs = nowMs;
      }
    }

    return {
      ...chosen,
      sourceRequested: 'auto',
      sourcesSummary: summary,
    };
  }

  function poll(force = false) {
    if (!enabled) return snapshot;
    const nowMs = nowFn();
    const src = config.source;

    if (src === 'claude-code') {
      const cs = claudeSource.poll(config, force);
      applySnapshot({
        ...cs,
        sourceRequested: 'claude-code',
        sourcesSummary: { claude: summarizeSource(cs), codex: null },
      });
      return snapshot;
    }

    if (src === 'codex') {
      const xs = codexSource.poll(config, force);
      applySnapshot({
        ...xs,
        sourceRequested: 'codex',
        sourcesSummary: { claude: null, codex: summarizeSource(xs) },
      });
      return snapshot;
    }

    // `auto`: poll both lightweight local sources and choose the freshest valid snapshot
    const cs = claudeSource.poll(config, force);
    const xs = codexSource.poll(config, force);
    const merged = pickAutoSnapshot(cs, xs, nowMs);
    applySnapshot(merged);
    return snapshot;
  }

  function ingest(payload, hintSource = '') {
    if (!enabled) return null;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
    const nowMs = nowFn();
    const lowThreshold = config.lowThreshold;

    // Auto-detect Codex token_count event vs Claude statusline JSON
    const isCodexEvent = hintSource === 'codex'
      || Boolean(payload.payload && payload.payload.type === 'token_count' && payload.payload.rate_limits)
      || Boolean(payload.rate_limits && (payload.rate_limits.primary || payload.rate_limits.secondary));

    let snap;
    if (isCodexEvent) {
      snap = codexSrcMod.parseCodexRateLimitsEvent(payload, '', nowMs, lowThreshold, nowMs)
        || codexSrcMod.emptyCodexSnapshot({ code: 'invalid_ingest', message: '无效的 Codex 额度数据' });
    } else {
      snap = claudeSrcMod.parseClaudeStatusData(payload, nowMs, lowThreshold, nowMs);
    }
    snap.filePath = snapshot.filePath || '';
    applySnapshot(snap);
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
    const prevSource = config.source;
    const prevFile = config.statusFile;
    const prevCodexRoot = config.codexRoot;
    const prevLowAlert = config.lowAlert;
    const prevThreshold = config.lowThreshold;

    enabled = Boolean(nextEnabled);
    config = {
      source: normalizeSource(nextAiCfg.source !== undefined ? nextAiCfg.source : config.source),
      statusFile: typeof nextAiCfg.statusFile === 'string' ? nextAiCfg.statusFile.trim() : '',
      codexRoot: typeof nextAiCfg.codexRoot === 'string' ? nextAiCfg.codexRoot.trim() : '',
      lowAlert: nextAiCfg.lowAlert !== false,
      lowThreshold: Math.max(5, Math.min(80, Math.round(Number(nextAiCfg.lowThreshold ?? 20) || 20))),
    };

    if (!enabled) {
      // Strictly stop polling, reset adapter cursors, and discard cached state (0 fs reads while OFF!)
      stopTimer();
      claudeSource.reset();
      codexSource.reset();
      snapshot = emptyQuotaSnapshot(config.source, { code: 'disabled', message: 'AI 额度已关闭' });
      if (prevEnabled) {
        revision++;
        snapshot.revision = revision;
        try { onUpdate(snapshot); } catch (e) {}
      }
      return snapshot;
    }

    const sourceChanged = prevSource !== config.source;
    if (sourceChanged || prevFile !== config.statusFile) claudeSource.reset();
    if (sourceChanged || prevCodexRoot !== config.codexRoot) codexSource.reset();

    startTimer();
    const shouldForce = !prevEnabled
      || sourceChanged
      || prevFile !== config.statusFile
      || prevCodexRoot !== config.codexRoot
      || prevLowAlert !== config.lowAlert
      || prevThreshold !== config.lowThreshold;

    return poll(shouldForce);
  }

  function setCallbacks(cbs = {}) {
    if (typeof cbs.onUpdate === 'function') onUpdate = cbs.onUpdate;
    if (typeof cbs.onLowQuota === 'function') onLowQuota = cbs.onLowQuota;
  }

  function getSnapshot() {
    return enabled
      ? snapshot
      : emptyQuotaSnapshot(config.source, { code: 'disabled', message: 'AI 额度已关闭' });
  }

  function isEnabled() {
    return enabled;
  }

  function stop() {
    enabled = false;
    stopTimer();
    claudeSource.reset();
    codexSource.reset();
  }

  function getDefaultSyncTarget() {
    return claudeDir
      ? path.join(claudeDir, 'macdesk-statusline.json')
      : path.join(userDataDir || '.', 'ai-quota.json');
  }

  function diagnose() {
    const teeStatus = claudeTeeMod.getClaudeTeeStatus({ claudeDir });
    const snap = getSnapshot();
    return {
      enabled,
      sourceRequested: config.source,
      activeSource: snap.source,
      activeSourceLabel: snap.sourceLabel,
      status: snap.status,
      hasData: snap.hasData,
      compactText: snap.compactText,
      filePath: snap.filePath,
      updatedAtMs: snap.updatedAtMs,
      diagnostics: snap.diagnostics,
      sourcesSummary: snap.sourcesSummary,
      claudeTee: teeStatus,
      codexSessionsDir: config.codexRoot || codexSessionsDir,
    };
  }

  return {
    configure,
    setCallbacks,
    poll,
    ingest,
    getSnapshot,
    isEnabled,
    stop,
    diagnose,
    getDefaultSyncTarget,
    getClaudeTeeStatus: () => claudeTeeMod.getClaudeTeeStatus({ claudeDir }),
    installClaudeTee: () => claudeTeeMod.installClaudeTee({ claudeDir }),
    uninstallClaudeTee: () => claudeTeeMod.uninstallClaudeTee({ claudeDir }),
    restoreClaudeStatusLine: () => claudeTeeMod.restoreClaudeStatusLine({ claudeDir }),
  };
}

const defaultTracker = createAiQuotaTracker();

module.exports = {
  ...defaultTracker,
  createAiQuotaTracker,
  parseClaudeStatusData: claudeSrcMod.parseClaudeStatusData,
  parseCodexRateLimitsEvent: codexSrcMod.parseCodexRateLimitsEvent,
  emptyQuotaSnapshot,
  defaultStatusPaths,
  normalizeSource,
  claudeTee: claudeTeeMod,
};

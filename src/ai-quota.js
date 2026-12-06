'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const claudeSrcMod = require('./ai-quota/claude-source');
const codexSrcMod = require('./ai-quota/codex-source');
const claudeTeeMod = require('./ai-quota/claude-tee');
const relaySrcMod = require('./ai-quota/relay-source');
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
    providers: { claude: null, codex: null, relays: [] },
    menuBarItems: [],
    showUsedPct: true,
    dailyBudgetUsd: 0,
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

  const relayManager = relaySrcMod.createRelayManager({
    requestFn: opts.requestFn,
    now: nowFn,
  });

  let enabled = false;
  let config = {
    source: 'auto',
    statusFile: '',
    codexRoot: '',
    lowAlert: true,
    lowThreshold: 20,
    showUsedPct: true,
    dailyBudgetUsd: 0,
    refreshSec: 60,
    relays: [],
  };
  let lastClaudeSnap = null;
  let lastCodexSnap = null;
  let lastRelaysSnap = [];
  let onUpdate = typeof opts.onUpdate === 'function' ? opts.onUpdate : () => {};
  let onLowQuota = typeof opts.onLowQuota === 'function' ? opts.onLowQuota : () => {};
  const runPhaseFn = typeof opts.runPhase === 'function' ? opts.runPhase : null;

  let snapshot = emptyQuotaSnapshot('auto', { code: 'disabled', message: 'AI 额度已关闭' });
  let revision = 0;
  let timer = null;
  let generation = 0;
  let localPollInFlight = null;

  function pickDualWindowText(snap, showUsedPct = true) {
    if (!snap || !snap.hasData || !Array.isArray(snap.windows) || !snap.windows.length) return '';
    const w5 = snap.windows.find((w) => w.id === 'five_hour' || w.id === 'primary' || w.windowMinutes === 300) || snap.windows[0];
    const w7 = snap.windows.find((w) => w !== w5 && (w.id === 'seven_day' || w.id === 'secondary' || w.windowMinutes === 10080)) || snap.windows[1];
    const pct = (w) => (w.expired ? '--' : `${showUsedPct ? w.usedPct : w.remainingPct}%`);
    return w7 ? `${pct(w5)}/${pct(w7)}` : pct(w5);
  }

  function buildMenuBarItems(cs, xs, relays) {
    const items = [];
    const useUsed = config.showUsedPct !== false;
    if (cs && cs.hasData) {
      const txt = pickDualWindowText(cs, useUsed);
      if (txt) {
        items.push({
          id: 'claude',
          kind: 'claude',
          label: 'Claude',
          text: txt,
          isLow: Boolean(cs.isLow),
          status: cs.status,
        });
      }
    }
    if (xs && xs.hasData) {
      const txt = pickDualWindowText(xs, useUsed);
      if (txt) {
        items.push({
          id: 'codex',
          kind: 'codex',
          label: 'Codex',
          text: txt,
          isLow: Boolean(xs.isLow),
          status: xs.status,
        });
      }
    }
    for (const r of (relays || [])) {
      if (!r || !r.enabled || r.showInMenuBar === false) continue;
      items.push({
        id: `relay:${r.id}`,
        kind: 'relay',
        label: r.name,
        text: `${r.name} ${r.formattedBalance}`,
        isLow: Boolean(r.isLow || r.status === 'error'),
        status: r.status,
      });
    }
    return items;
  }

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

    for (const r of (snap.providers && snap.providers.relays) || []) {
      if (!r || r.status !== 'ok' || !r.isLow) continue;
      const key = alertStore.makeKey('relay', r.id, `${r.lowThreshold}:${r.formattedBalance}`);
      if (!alertStore.has(key, nowMs)) {
        const recorded = alertStore.record(key, nowMs + 6 * 3600000, nowMs);
        if (recorded) {
          triggered.push({
            source: 'relay',
            sourceLabel: r.name,
            windowId: r.id,
            label: `${r.name} 余额`,
            compactPrefix: r.name,
            remainingPct: r.usedPct !== undefined ? (100 - r.usedPct) : 0,
            resetsAtMs: null,
            key,
            text: `中转站 ${r.name} 余额偏低：仅剩 ${r.formattedBalance}（预警 <${r.currency}${r.lowThreshold}）`,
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
    const p = s.providers || {};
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
      s.showUsedPct,
      s.dailyBudgetUsd,
      s.diagnostics && s.diagnostics.code,
      s.diagnostics && s.diagnostics.message,
      (s.windows || []).map((w) => [w.id, w.remainingPct, w.usedPct, w.resetsAtMs, w.expired, w.windowMinutes]),
      p.claude && [p.claude.status, p.claude.updatedAtMs, p.claude.planType, p.claude.todayCostUsd, (p.claude.windows || []).map((w) => [w.id, w.usedPct, w.resetsAtMs, w.expired])],
      p.codex && [p.codex.status, p.codex.updatedAtMs, p.codex.planType, (p.codex.windows || []).map((w) => [w.id, w.usedPct, w.resetsAtMs, w.expired])],
      (p.relays || []).map((r) => [r.id, r.name, r.status, r.formattedBalance, r.usedPct, r.isLow, r.updatedAtMs, r.errorMsg]),
    ]);
  }

  function applySnapshot(nextRaw) {
    const relays = lastRelaysSnap;
    const claudeP = lastClaudeSnap;
    const codexP = lastCodexSnap;
    const hasRelayOk = Array.isArray(relays) && relays.some((r) => r && r.enabled && r.status === 'ok');
    const anyRelayLow = Array.isArray(relays) && relays.some((r) => r && r.enabled && r.status === 'ok' && r.isLow);
    const mergedHasData = Boolean(nextRaw.hasData || hasRelayOk);
    const mergedIsLow = Boolean(nextRaw.isLow || anyRelayLow);
    const mergedCompact = nextRaw.hasData
      ? nextRaw.compactText
      : (hasRelayOk
        ? relays.filter((r) => r && r.enabled && r.status === 'ok').slice(0, 2).map((r) => `${r.name} ${r.formattedBalance}`).join(' ')
        : nextRaw.compactText);
    const next = {
      ...nextRaw,
      hasData: mergedHasData,
      isLow: mergedIsLow,
      compactText: mergedCompact,
      sourceLabel: (!nextRaw.hasData && hasRelayOk) ? '中转站余额' : nextRaw.sourceLabel,
      status: (!nextRaw.hasData && hasRelayOk) ? 'ok' : nextRaw.status,
      schemaVersion: 3,
      sourceRequested: config.source,
      showUsedPct: config.showUsedPct !== false,
      dailyBudgetUsd: config.dailyBudgetUsd || 0,
      providers: {
        claude: claudeP,
        codex: codexP,
        relays,
      },
      menuBarItems: buildMenuBarItems(claudeP, codexP, relays),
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
    lastRelaysSnap = relayManager.getSnapshots();

    if (src === 'claude-code') {
      const cs = claudeSource.poll(config, force);
      lastClaudeSnap = cs;
      lastCodexSnap = null;
      applySnapshot({
        ...cs,
        sourceRequested: 'claude-code',
        sourcesSummary: { claude: summarizeSource(cs), codex: null },
      });
      if (config.relays.length) refreshRelays(force).catch(() => {});
      return snapshot;
    }

    if (src === 'codex') {
      const xs = codexSource.poll(config, force);
      lastClaudeSnap = null;
      lastCodexSnap = xs;
      applySnapshot({
        ...xs,
        sourceRequested: 'codex',
        sourcesSummary: { claude: null, codex: summarizeSource(xs) },
      });
      if (config.relays.length) refreshRelays(force).catch(() => {});
      return snapshot;
    }

    // `auto`: poll both lightweight local sources in parallel for the multi-provider dashboard!
    const cs = claudeSource.poll(config, force);
    const xs = codexSource.poll(config, force);
    lastClaudeSnap = cs;
    lastCodexSnap = xs;
    const merged = pickAutoSnapshot(cs, xs, nowMs);
    applySnapshot(merged);
    if (config.relays.length) refreshRelays(force).catch(() => {});
    return snapshot;
  }

  async function pollLocalAsync(force = false) {
    if (!enabled) return snapshot;
    if (localPollInFlight && !force) return localPollInFlight;
    const reqGen = generation;
    const cfgSnap = { ...config };
    const src = cfgSnap.source;
    const run = (async () => {
      const nowMs = nowFn();
      if (src === 'claude-code') {
        const cs = await claudeSource.pollAsync(cfgSnap, force);
        if (!enabled || reqGen !== generation) return snapshot;
        const apply = () => {
          lastRelaysSnap = relayManager.getSnapshots();
          lastClaudeSnap = cs;
          lastCodexSnap = null;
          applySnapshot({
            ...cs,
            sourceRequested: 'claude-code',
            sourcesSummary: { claude: summarizeSource(cs), codex: null },
          });
        };
        if (runPhaseFn) runPhaseFn('aiQuotaApply', apply);
        else apply();
        if (config.relays.length) refreshRelays(force).catch(() => {});
        return snapshot;
      }

      if (src === 'codex') {
        const xs = await codexSource.pollAsync(cfgSnap, force);
        if (!enabled || reqGen !== generation) return snapshot;
        const apply = () => {
          lastRelaysSnap = relayManager.getSnapshots();
          lastClaudeSnap = null;
          lastCodexSnap = xs;
          applySnapshot({
            ...xs,
            sourceRequested: 'codex',
            sourcesSummary: { claude: null, codex: summarizeSource(xs) },
          });
        };
        if (runPhaseFn) runPhaseFn('aiQuotaApply', apply);
        else apply();
        if (config.relays.length) refreshRelays(force).catch(() => {});
        return snapshot;
      }

      const [cs, xs] = await Promise.all([
        claudeSource.pollAsync(cfgSnap, force),
        codexSource.pollAsync(cfgSnap, force),
      ]);
      if (!enabled || reqGen !== generation) return snapshot;
      const apply = () => {
        lastRelaysSnap = relayManager.getSnapshots();
        lastClaudeSnap = cs;
        lastCodexSnap = xs;
        const merged = pickAutoSnapshot(cs, xs, nowMs);
        applySnapshot(merged);
      };
      if (runPhaseFn) runPhaseFn('aiQuotaApply', apply);
      else apply();
      if (config.relays.length) refreshRelays(force).catch(() => {});
      return snapshot;
    })().finally(() => {
      if (localPollInFlight === run) localPollInFlight = null;
    });
    localPollInFlight = run;
    return run;
  }

  async function refreshRelays(force = false) {
    if (!enabled || !config.relays.length) return lastRelaysSnap;
    const reqGen = generation;
    const minMs = Math.max(30, Number(config.refreshSec) || 60) * 1000;
    const nextRelays = await relayManager.refreshAll(force, minMs);
    if (!enabled || reqGen !== generation) return [];
    const apply = () => {
      lastRelaysSnap = nextRelays;
      applySnapshot(snapshot);
    };
    if (runPhaseFn) runPhaseFn('aiQuotaRelayApply', apply);
    else apply();
    return nextRelays;
  }

  async function pollAllAsync(force = true) {
    await pollLocalAsync(force);
    if (enabled && config.relays.length) {
      await refreshRelays(force);
    }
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
      lastCodexSnap = snap;
    } else {
      snap = claudeSrcMod.parseClaudeStatusData(payload, nowMs, lowThreshold, nowMs);
      lastClaudeSnap = snap;
    }
    snap.filePath = snapshot.filePath || '';
    applySnapshot(snap);
    return snapshot;
  }

  function startTimer() {
    if (timer) return;
    timer = setIntervalFn(() => {
      if (!enabled) return;
      pollLocalAsync(false).catch(() => {});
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
    const prevShowUsed = config.showUsedPct;
    const prevBudget = config.dailyBudgetUsd;

    enabled = Boolean(nextEnabled);
    const nextRelays = Array.isArray(nextAiCfg.relays)
      ? nextAiCfg.relays.map((r, i) => relaySrcMod.normalizeRelayConfig(r, i))
      : [];
    const relaysChanged = relayManager.configure(nextRelays);
    config = {
      source: normalizeSource(nextAiCfg.source !== undefined ? nextAiCfg.source : config.source),
      statusFile: typeof nextAiCfg.statusFile === 'string' ? nextAiCfg.statusFile.trim() : '',
      codexRoot: typeof nextAiCfg.codexRoot === 'string' ? nextAiCfg.codexRoot.trim() : '',
      lowAlert: nextAiCfg.lowAlert !== false,
      lowThreshold: Math.max(5, Math.min(80, Math.round(Number(nextAiCfg.lowThreshold ?? 20) || 20))),
      showUsedPct: nextAiCfg.showUsedPct !== false,
      dailyBudgetUsd: Math.max(0, Number(nextAiCfg.dailyBudgetUsd) || 0),
      refreshSec: Math.max(30, Math.min(600, Math.round(Number(nextAiCfg.refreshSec) || 60))),
      relays: nextRelays,
    };

    if (!enabled) {
      // Strictly stop polling, reset adapter cursors, and discard cached state (0 fs/net reads while OFF!)
      generation++;
      stopTimer();
      claudeSource.reset();
      codexSource.reset();
      relayManager.reset();
      lastClaudeSnap = null;
      lastCodexSnap = null;
      lastRelaysSnap = [];
      snapshot = emptyQuotaSnapshot(config.source, { code: 'disabled', message: 'AI 额度已关闭' });
      if (prevEnabled) {
        revision++;
        snapshot.revision = revision;
        try { onUpdate(snapshot); } catch (e) {}
      }
      return snapshot;
    }

    const sourceChanged = prevSource !== config.source;
    if (sourceChanged || prevFile !== config.statusFile || prevCodexRoot !== config.codexRoot) generation++;
    if (sourceChanged || prevFile !== config.statusFile) claudeSource.reset();
    if (sourceChanged || prevCodexRoot !== config.codexRoot) codexSource.reset();
    lastRelaysSnap = relayManager.getSnapshots();

    startTimer();
    const shouldForce = !prevEnabled
      || sourceChanged
      || prevFile !== config.statusFile
      || prevCodexRoot !== config.codexRoot
      || prevLowAlert !== config.lowAlert
      || prevThreshold !== config.lowThreshold
      || prevShowUsed !== config.showUsedPct
      || prevBudget !== config.dailyBudgetUsd
      || relaysChanged;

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
    generation++;
    enabled = false;
    stopTimer();
    claudeSource.reset();
    codexSource.reset();
    relayManager.reset();
    lastClaudeSnap = null;
    lastCodexSnap = null;
    lastRelaysSnap = [];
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
    pollLocalAsync,
    pollAllAsync,
    refreshRelays,
    testRelay: (rawCfg) => relayManager.testRelay(rawCfg),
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

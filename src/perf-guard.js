'use strict';
const { performance, monitorEventLoopDelay } = require('perf_hooks');

/**
 * Lightweight main-process performance guard & attribution tracker.
 * - Uses monotonic clock (performance.now) alongside wall clock (Date.now) so NTP/sleep clock jumps
 *   never masquerade as JS event-loop stalls.
 * - Tracks Win32 native modal loops (Menu.popup, Tray context menu, native dialogs, WM_ENTERSIZEMOVE,
 *   WM_ENTERMENULOOP) and post-resume grace windows so neither stall logs nor rendererWatchdog false-alarm.
 * - Records zero-allocation phase & last-IPC metadata so any genuine non-modal stall immediately logs
 *   its exact culprit and duration.
 */
function createPerfGuard(opts = {}) {
  const nowMono = typeof opts.nowMono === 'function' ? opts.nowMono : () => performance.now();
  const nowWall = typeof opts.nowWall === 'function' ? opts.nowWall : () => Date.now();
  const cpuUsageFn = typeof opts.cpuUsage === 'function'
    ? opts.cpuUsage
    : () => { try { return process.cpuUsage(); } catch (e) { return { user: 0, system: 0 }; } };
  const resourceUsageFn = typeof opts.resourceUsage === 'function'
    ? opts.resourceUsage
    : () => { try { return process.resourceUsage(); } catch (e) { return null; } };
  const enableEld = opts.enableEld !== undefined
    ? Boolean(opts.enableEld)
    : (typeof opts.nowMono !== 'function' && typeof monitorEventLoopDelay === 'function');
  let eldHist = null;
  if (enableEld && typeof monitorEventLoopDelay === 'function') {
    try {
      eldHist = monitorEventLoopDelay({ resolution: 20 });
      eldHist.enable();
    } catch (e) { eldHist = null; }
  }
  const intervalMs = Math.max(200, Number(opts.intervalMs) || 2000);
  const stallThresholdMs = Math.max(100, Number(opts.stallThresholdMs) || 650);
  const slowPhaseMs = Math.max(50, Number(opts.slowPhaseMs) || 250);
  const resumeGraceMs = Math.max(1000, Number(opts.resumeGraceMs) || 8000);
  const modalGraceMs = Math.max(100, Number(opts.modalGraceMs) || 900);
  const clockJumpDiffMs = Math.max(250, Number(opts.clockJumpDiffMs) || 900);
  const watchdogOvershootMs = Math.max(250, Number(opts.watchdogOvershootMs) || 900);
  const osPageFaultThreshold = Math.max(100, Number(opts.osPageFaultThreshold) || 400);
  const osLowCpuMs = Math.max(0, opts.osLowCpuMs !== undefined ? Number(opts.osLowCpuMs) : 25);
  const osMaxBlockedMs = Math.max(stallThresholdMs, Number(opts.osMaxBlockedMs) || 1500);
  const onStall = typeof opts.onStall === 'function' ? opts.onStall : () => {};
  const onSlowPhase = typeof opts.onSlowPhase === 'function' ? opts.onSlowPhase : () => {};
  const onOsPressure = typeof opts.onOsPressure === 'function' ? opts.onOsPressure : () => {};

  let lastTickMono = nowMono();
  let lastTickWall = nowWall();
  let lastTickCpu = cpuUsageFn();
  let lastTickRes = resourceUsageFn();
  let lastCpuMs = 0;
  let lastTickModalSeq = 0;

  let modalSeq = 0;
  let nextTokenId = 1;
  const activeModals = new Map(); // tokenId -> { kind, startedMono }
  let moveSizeActive = false;
  let moveSizeStartedMono = 0;
  let lastModalKind = '';
  let lastModalEndedMono = -1e12;
  let lastModalDurationMs = 0;
  let resumeGraceUntilMono = -1e12;

  let activePhase = '';
  let lastPhase = '';
  let lastPhaseMs = 0;
  let lastPhaseAtMono = -1e12;
  const recentPhaseRing = []; // last 5 completed phases: { p, ms, atMono }
  let lastSlowPhase = '';
  let lastSlowMs = 0;
  let lastSlowAtMono = -1e12;
  let lastIpc = '';
  let lastIpcAtMono = -1e12;

  function activeModalKind() {
    if (moveSizeActive) return 'move-size';
    let last = '';
    for (const v of activeModals.values()) last = v.kind;
    return last;
  }

  function isModalOrGraceActive(curMono = nowMono()) {
    if (activeModals.size > 0 || moveSizeActive) return true;
    if ((curMono - lastModalEndedMono) <= modalGraceMs) return true;
    if (curMono < resumeGraceUntilMono) return true;
    return false;
  }

  function beginModal(kind = 'modal') {
    const id = nextTokenId++;
    const k = String(kind || 'modal');
    activeModals.set(id, { kind: k, startedMono: nowMono() });
    modalSeq++;
    return id;
  }

  function endModal(tokenId) {
    if (!tokenId || !activeModals.has(tokenId)) return false;
    const entry = activeModals.get(tokenId);
    activeModals.delete(tokenId);
    const cur = nowMono();
    lastModalKind = entry.kind;
    lastModalEndedMono = cur;
    lastModalDurationMs = Math.max(0, Math.round(cur - entry.startedMono));
    modalSeq++;
    return true;
  }

  async function withModal(kind, fn) {
    const tok = beginModal(kind);
    try {
      return await fn();
    } finally {
      endModal(tok);
    }
  }

  function setMoveSize(active) {
    const want = Boolean(active);
    if (want === moveSizeActive) return;
    const cur = nowMono();
    moveSizeActive = want;
    modalSeq++;
    if (want) {
      moveSizeStartedMono = cur;
    } else {
      lastModalKind = 'move-size';
      lastModalEndedMono = cur;
      lastModalDurationMs = Math.max(0, Math.round(cur - moveSizeStartedMono));
    }
  }

  function markResume(graceMs = resumeGraceMs) {
    const cur = nowMono();
    resumeGraceUntilMono = Math.max(resumeGraceUntilMono, cur + Math.max(500, Number(graceMs) || resumeGraceMs));
    modalSeq++;
    lastTickMono = cur;
    lastTickWall = nowWall();
    lastTickCpu = cpuUsageFn();
    lastTickRes = resourceUsageFn();
    if (eldHist) { try { eldHist.reset(); } catch (e) {} }
    lastTickModalSeq = modalSeq;
  }

  function setLastIpc(channel) {
    if (!channel) return;
    lastIpc = String(channel);
    lastIpcAtMono = nowMono();
  }

  function runPhase(name, fn) {
    const prev = activePhase;
    const t0 = nowMono();
    activePhase = name;
    try {
      return fn();
    } finally {
      const t1 = nowMono();
      const dt = Math.max(0, t1 - t0);
      activePhase = prev;
      lastPhase = name;
      lastPhaseMs = Math.round(dt);
      lastPhaseAtMono = t1;
      recentPhaseRing.push({ p: name, ms: lastPhaseMs, atMono: t1 });
      if (recentPhaseRing.length > 5) recentPhaseRing.shift();
      if (dt >= slowPhaseMs && !isModalOrGraceActive(t1)) {
        lastSlowPhase = name;
        lastSlowMs = Math.round(dt);
        lastSlowAtMono = t1;
        try {
          onSlowPhase({
            phase: name,
            ms: lastSlowMs,
            lastIpc,
            lastIpcAgeMs: lastIpcAtMono > 0 ? Math.max(0, Math.round(t1 - lastIpcAtMono)) : null,
          });
        } catch (e) {}
      }
    }
  }

  function onHeartbeat(ctx = {}) {
    const curMono = nowMono();
    const curWall = nowWall();
    const curCpu = cpuUsageFn();
    const curRes = resourceUsageFn();
    const monoGapMs = Math.round(curMono - lastTickMono);
    const wallGapMs = Math.round(curWall - lastTickWall);
    const cpuMs = (curCpu && lastTickCpu)
      ? Math.max(0, Math.round(((curCpu.user - lastTickCpu.user) + (curCpu.system - lastTickCpu.system)) / 1000))
      : 0;
    const pfDelta = (curRes && lastTickRes && typeof curRes.majorPageFault === 'number' && typeof lastTickRes.majorPageFault === 'number')
      ? Math.max(0, curRes.majorPageFault - lastTickRes.majorPageFault)
      : 0;
    let eldMaxMs = 0;
    if (eldHist) {
      try {
        const mx = Number(eldHist.max) || 0;
        if (mx > 0 && Number.isFinite(mx)) eldMaxMs = Math.round(mx / 1e6);
        eldHist.reset();
      } catch (e) {}
    }
    const modalChanged = modalSeq !== lastTickModalSeq;

    lastTickMono = curMono;
    lastTickWall = curWall;
    lastTickCpu = curCpu;
    lastTickRes = curRes;
    lastCpuMs = cpuMs;
    lastTickModalSeq = modalSeq;

    if (ctx.paused) {
      return { stalled: false, suppressed: 'paused', monoGapMs, wallGapMs };
    }

    const blockedMs = monoGapMs - intervalMs;
    if (blockedMs <= stallThresholdMs) {
      return { stalled: false, suppressed: '', blockedMs, monoGapMs, wallGapMs };
    }

    if (ctx.inColdBoot) {
      return { stalled: false, suppressed: 'cold-boot', blockedMs, monoGapMs, wallGapMs };
    }

    if (activeModals.size > 0 || moveSizeActive || modalChanged || (curMono - lastModalEndedMono) <= modalGraceMs) {
      return {
        stalled: false,
        suppressed: 'native-modal',
        modal: activeModalKind() || lastModalKind || 'modal',
        modalMs: lastModalDurationMs,
        blockedMs,
        monoGapMs,
        wallGapMs,
      };
    }

    if (curMono < resumeGraceUntilMono) {
      return { stalled: false, suppressed: 'resume-grace', blockedMs, monoGapMs, wallGapMs };
    }

    if (Math.abs(wallGapMs - monoGapMs) > clockJumpDiffMs || monoGapMs < 0) {
      return { stalled: false, suppressed: 'clock-jump', blockedMs, monoGapMs, wallGapMs };
    }

    const payload = {
      blockedMs,
      monoGapMs,
      wallGapMs,
      cpuMs,
      pfDelta,
      ...(eldHist ? { eldMaxMs } : {}),
      phase: activePhase || lastPhase || '',
      phaseMs: lastPhaseMs,
      phaseAgeMs: lastPhaseAtMono > 0 ? Math.max(0, Math.round(curMono - lastPhaseAtMono)) : null,
      recentPhases: recentPhaseRing.map((r) => `${r.p}:${r.ms}ms@${Math.max(0, Math.round(curMono - r.atMono))}ms`),
      lastIpc: lastIpc || '',
      lastIpcAgeMs: lastIpcAtMono > 0 ? Math.max(0, Math.round(curMono - lastIpcAtMono)) : null,
      lastSlowPhase: (lastSlowAtMono > 0 && (curMono - lastSlowAtMono) <= 30000) ? lastSlowPhase : '',
      lastSlowMs: (lastSlowAtMono > 0 && (curMono - lastSlowAtMono) <= 30000) ? lastSlowMs : 0,
      fullscreenActive: Boolean(ctx.fullscreenActive),
      wins: Number(ctx.wins) || 0,
    };

    // External OS memory-pressure page-in (e.g. >90% system RAM working-set trim & hard page-fault burst):
    // MacDesk spent near-zero CPU and ran no slow phase, so classify as OS page-fault pressure rather than a JS stall WARN.
    const hasRecentSlow = lastSlowAtMono > 0 && (curMono - lastSlowAtMono) <= Math.max(intervalMs * 2, 5000);
    if (blockedMs < osMaxBlockedMs && cpuMs <= osLowCpuMs && pfDelta >= osPageFaultThreshold && !hasRecentSlow) {
      try { onOsPressure(payload); } catch (e) {}
      return { stalled: false, suppressed: 'os-page-fault', ...payload };
    }

    try { onStall(payload); } catch (e) {}
    return { stalled: true, suppressed: '', ...payload };
  }

  function canRunWatchdog(ctx = {}) {
    if (ctx.paused || ctx.fullscreenActive) return false;
    return !isModalOrGraceActive(nowMono());
  }

  function beginWatchdogPing() {
    return {
      startMono: nowMono(),
      startModalSeq: modalSeq,
    };
  }

  function shouldIgnoreWatchdogTimeout(pingToken, timeoutMs = 3200) {
    const curMono = nowMono();
    if (activeModals.size > 0 || moveSizeActive) return `modal:${activeModalKind() || 'active'}`;
    if (pingToken && pingToken.startModalSeq !== modalSeq) return `modal:${lastModalKind || 'recent'}`;
    if ((curMono - lastModalEndedMono) <= modalGraceMs) return `modal:${lastModalKind || 'grace'}`;
    if (curMono < resumeGraceUntilMono) return 'resume-grace';
    if (pingToken) {
      const elapsed = curMono - pingToken.startMono;
      if ((elapsed - timeoutMs) > watchdogOvershootMs) {
        return `main-delay:${Math.round(elapsed - timeoutMs)}ms`;
      }
    }
    return '';
  }

  function getSnapshot() {
    const cur = nowMono();
    return {
      modalDepth: activeModals.size,
      activeModal: activeModalKind(),
      moveSizeActive,
      inResumeGrace: cur < resumeGraceUntilMono,
      lastPhase,
      lastPhaseMs,
      lastSlowPhase,
      lastSlowMs,
      lastIpc,
      lastCpuMs,
    };
  }

  function stop() {
    if (eldHist) {
      try { eldHist.disable(); } catch (e) {}
      eldHist = null;
    }
  }

  return {
    beginModal,
    endModal,
    withModal,
    setMoveSize,
    markResume,
    setLastIpc,
    runPhase,
    onHeartbeat,
    canRunWatchdog,
    beginWatchdogPing,
    shouldIgnoreWatchdogTimeout,
    isModalOrGraceActive,
    getSnapshot,
    stop,
  };
}

module.exports = { createPerfGuard };

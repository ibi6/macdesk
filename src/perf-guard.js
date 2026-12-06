'use strict';
const { performance } = require('perf_hooks');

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
  const intervalMs = Math.max(200, Number(opts.intervalMs) || 2000);
  const stallThresholdMs = Math.max(100, Number(opts.stallThresholdMs) || 650);
  const slowPhaseMs = Math.max(50, Number(opts.slowPhaseMs) || 250);
  const resumeGraceMs = Math.max(1000, Number(opts.resumeGraceMs) || 8000);
  const modalGraceMs = Math.max(100, Number(opts.modalGraceMs) || 900);
  const clockJumpDiffMs = Math.max(250, Number(opts.clockJumpDiffMs) || 900);
  const watchdogOvershootMs = Math.max(250, Number(opts.watchdogOvershootMs) || 900);
  const onStall = typeof opts.onStall === 'function' ? opts.onStall : () => {};
  const onSlowPhase = typeof opts.onSlowPhase === 'function' ? opts.onSlowPhase : () => {};

  let lastTickMono = nowMono();
  let lastTickWall = nowWall();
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
    const monoGapMs = Math.round(curMono - lastTickMono);
    const wallGapMs = Math.round(curWall - lastTickWall);
    const modalChanged = modalSeq !== lastTickModalSeq;

    lastTickMono = curMono;
    lastTickWall = curWall;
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
      phase: activePhase || lastPhase || '',
      phaseMs: lastPhaseMs,
      phaseAgeMs: lastPhaseAtMono > 0 ? Math.max(0, Math.round(curMono - lastPhaseAtMono)) : null,
      lastIpc: lastIpc || '',
      lastIpcAgeMs: lastIpcAtMono > 0 ? Math.max(0, Math.round(curMono - lastIpcAtMono)) : null,
      lastSlowPhase: (lastSlowAtMono > 0 && (curMono - lastSlowAtMono) <= 30000) ? lastSlowPhase : '',
      lastSlowMs: (lastSlowAtMono > 0 && (curMono - lastSlowAtMono) <= 30000) ? lastSlowMs : 0,
      fullscreenActive: Boolean(ctx.fullscreenActive),
      wins: Number(ctx.wins) || 0,
    };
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
    };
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
  };
}

module.exports = { createPerfGuard };

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const {
  createSysCtrl,
  COMPILE_RETRY_MS,
  BACKOFF_MIN_MS,
} = require('../src/sysctrl');

function createFakeClock(startMs = 100000) {
  let currentMs = startMs;
  let nextId = 0; // start at 0 to verify timer ID 0 handling as well
  const timers = new Map();
  const scheduledDelays = [];

  function setTimer(fn, delay) {
    const d = Math.max(0, Number(delay) || 0);
    scheduledDelays.push(d);
    const id = nextId++;
    timers.set(id, { id, dueAt: currentMs + d, fn, unref() {} });
    return id;
  }

  function clearTimer(id) {
    timers.delete(id);
  }

  function advanceBy(ms) {
    const target = currentMs + ms;
    let safety = 0;
    while (safety++ < 1000) {
      let earliest = null;
      for (const t of timers.values()) {
        if (t.dueAt <= target && (!earliest || t.dueAt < earliest.dueAt || (t.dueAt === earliest.dueAt && t.id < earliest.id))) {
          earliest = t;
        }
      }
      if (!earliest) break;
      timers.delete(earliest.id);
      currentMs = earliest.dueAt;
      earliest.fn();
    }
    currentMs = target;
  }

  return {
    now: () => currentMs,
    setTimeout: setTimer,
    clearTimeout: clearTimer,
    setInterval: () => 999999,
    clearInterval: () => {},
    advanceBy,
    activeTimerCount: () => timers.size,
    activeTimers: () => [...timers.values()],
    scheduledDelays,
  };
}

function createFakeProc(pid = 4242) {
  const p = new EventEmitter();
  p.pid = pid;
  p.exitCode = null;
  p.signalCode = null;
  p.written = [];
  p.stdin = new EventEmitter();
  p.stdin.destroyed = false;
  p.stdin.writable = true;
  p.stdin.write = (chunk) => {
    const s = String(chunk);
    p.written.push(s);
    if (s.includes('QUIT')) {
      p.exitCode = 0;
      p.emit('exit', 0);
    }
    return true;
  };
  p.stdin.end = () => { p.stdin.writable = false; };
  p.stdout = new EventEmitter();
  p.stdout.setEncoding = () => {};
  p.stderr = new EventEmitter();
  p.kill = () => {
    p.exitCode = 1;
    p.emit('exit', 1);
  };
  return p;
}

test('compiler unavailable uses 5-minute cooldown without 0ms retry loop, then auto-starts once compiler recovers', async () => {
  const clock = createFakeClock(50000);
  let compilerAvailable = false;
  let builtBinaryExists = false;
  let compileAttempts = 0;
  let spawnAttempts = 0;
  let liveProc = null;

  const mockFs = {
    existsSync: (p) => {
      if (String(p).endsWith('csc.exe')) return compilerAvailable;
      if (String(p).includes('macdesk-sysctrl-')) return builtBinaryExists;
      return false;
    },
    readFileSync: () => Buffer.from('// mock sysctrl.cs'),
    mkdirSync: () => {},
  };

  const mockHelperPaths = {
    findExistingHelper: () => null,
    cleanupOldHelpers: () => {},
    getWritableBinDir: () => 'C:\\mock-bin',
    getCompilableSource: (s) => s,
  };

  const ctrl = createSysCtrl({
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setInterval: clock.setInterval,
    clearInterval: clock.clearInterval,
    fs: mockFs,
    helperPaths: mockHelperPaths,
    cscPaths: ['C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe'],
    csSrc: 'C:\\mock\\sysctrl.cs',
    silent: true,
    execFileSync: () => {
      compileAttempts++;
      builtBinaryExists = true;
    },
    spawn: () => {
      spawnAttempts++;
      liveProc = createFakeProc(7788);
      return liveProc;
    },
  });

  ctrl.setGuard({ showTaskbar: true, autoHide: 1, resetGamma: false, appbars: [] });

  // Initial start while compiler is missing
  assert.equal(ctrl.start(), false);
  assert.equal(clock.activeTimerCount(), 1, 'must keep exactly one retry timer');
  assert.deepEqual(clock.scheduledDelays, [COMPILE_RETRY_MS], 'first retry must wait full COMPILE_RETRY_MS (no 0ms retry)');

  // 5 consecutive requests during cooldown: no 0ms timers, no extra timers, no extra compile attempts
  for (let i = 0; i < 5; i++) {
    clock.advanceBy(2000);
    await ctrl.getState();
    await ctrl.setVolume(55);
    assert.equal(clock.activeTimerCount(), 1, `request #${i + 1}: must still have only 1 retry timer`);
  }
  assert.equal(
    clock.scheduledDelays.some((d) => d === 0),
    false,
    'must never schedule a 0ms retry timer during cooldown'
  );
  assert.equal(compileAttempts, 0);
  assert.equal(spawnAttempts, 0);

  // Advance through the rest of the first 5-minute cooldown while compiler is STILL unavailable
  clock.advanceBy(COMPILE_RETRY_MS);
  assert.equal(ctrl.getPid(), 0);
  assert.equal(clock.activeTimerCount(), 1, 'after still-failing cooldown, exactly one new cooldown timer is scheduled');
  assert.equal(clock.scheduledDelays.every((d) => d >= COMPILE_RETRY_MS), true);

  // Restore compiler availability; next scheduled retry must compile and launch helper without restarting MacDesk
  compilerAvailable = true;
  clock.advanceBy(COMPILE_RETRY_MS);

  assert.equal(compileAttempts, 1, 'compiler should run once cooldown expires');
  assert.equal(spawnAttempts, 1, 'helper should spawn automatically on retry');
  assert.equal(ctrl.getPid(), 7788, 'helper is now active without restarting MacDesk');
  assert.equal(clock.activeTimerCount(), 0, 'no retry timer remains once helper is running');
  assert.ok(
    liveProc.written.some((line) => line.startsWith('GUARD ') && line.includes('"autoHide":1')),
    'crash guard must be sent automatically when helper comes up on retry'
  );

  // Clean shutdown cancels everything cleanly
  ctrl.stop();
  assert.equal(ctrl.getPid(), 0);
  assert.equal(clock.activeTimerCount(), 0);
});

test('spawn failure uses exponential backoff with a single timer and stop() cancels pending retry', async () => {
  const clock = createFakeClock(10000);
  let shouldThrowOnSpawn = true;

  const ctrl = createSysCtrl({
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setInterval: clock.setInterval,
    clearInterval: clock.clearInterval,
    fs: {
      existsSync: () => true,
      readFileSync: () => Buffer.from('// mock'),
      mkdirSync: () => {},
    },
    helperPaths: {
      findExistingHelper: () => 'C:\\mock-bin\\macdesk-sysctrl-mock.exe',
      cleanupOldHelpers: () => {},
      getWritableBinDir: () => 'C:\\mock-bin',
      getCompilableSource: (s) => s,
    },
    silent: true,
    spawn: () => {
      if (shouldThrowOnSpawn) throw new Error('EACCES mock spawn error');
      return createFakeProc(9900);
    },
  });

  assert.equal(ctrl.start(), false);
  // Filter out the 4000ms cleanupOldHelpers one-shot timer by checking retry delays
  const retryTimersAfterStart = clock.activeTimers().filter((t) => t.dueAt - clock.now() !== 4000);
  assert.equal(retryTimersAfterStart.length, 1);
  assert.equal(retryTimersAfterStart[0].dueAt - clock.now(), BACKOFF_MIN_MS);

  // Multiple calls while backing off do not create duplicate retry timers
  await ctrl.getState();
  await ctrl.toggleMute();
  const retryTimersAfterCalls = clock.activeTimers().filter((t) => t.dueAt - clock.now() !== 4000);
  assert.equal(retryTimersAfterCalls.length, 1);

  // Next failure doubles backoff to 2000ms
  clock.advanceBy(BACKOFF_MIN_MS);
  assert.equal(ctrl.getPid(), 0);
  const nextRetry = clock.activeTimers().find((t) => t.dueAt - clock.now() === BACKOFF_MIN_MS * 2);
  assert.ok(nextRetry, 'second spawn failure must back off to 2000ms');

  // stop() cancels the retry timer so nothing spawns even if spawn recovers later
  ctrl.stop();
  shouldThrowOnSpawn = false;
  clock.advanceBy(60000);
  assert.equal(ctrl.getPid(), 0, 'stopped controller must not respawn');
});

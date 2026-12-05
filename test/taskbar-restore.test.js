'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const {
  createTaskbarSessionController,
  parseInheritedTaskbarArgs,
} = require('../src/system');
const native = require('../src/native');
const sysctrl = require('../src/sysctrl');

function createMockNative(initialAutoHide, initialVisible = true) {
  const osState = {
    autoHide: Boolean(initialAutoHide),
    visible: Boolean(initialVisible),
  };
  return {
    osState,
    hasTaskbarWindow: () => true,
    getTaskbarAutoHide: () => osState.autoHide,
    getTaskbarAutoHideAsync: async () => osState.autoHide,
    isTaskbarVisible: () => osState.visible,
    setTaskbarAutoHide: (on) => { osState.autoHide = Boolean(on); },
    setTaskbarVisible: (v) => { osState.visible = Boolean(v); },
  };
}

// Mirrors ApplyGuard() in src/native-helpers/sysctrl.cs
function applyCrashGuardToMockOs(mockNative, guard) {
  if (!guard) return;
  if (guard.autoHide === 1 || guard.autoHide === 0) {
    mockNative.setTaskbarAutoHide(guard.autoHide === 1);
  }
  if (guard.showTaskbar) {
    mockNative.setTaskbarVisible(true);
  }
}

test('regression: Windows auto-hide initially ON -> default normal mode boot -> clean exit restores auto-hide ON', async () => {
  const mockNative = createMockNative(true, true);
  const ctl = createTaskbarSessionController({ nativeApi: mockNative });

  await ctl.captureSessionTaskbar();
  ctl.applyTaskbarMode('normal');

  // While MacDesk runs in normal mode, Windows taskbar auto-hide is turned off
  assert.equal(mockNative.osState.visible, true);
  assert.equal(mockNative.osState.autoHide, false);

  // On clean exit, Windows taskbar must return to auto-hide = true
  ctl.restoreSessionTaskbar();
  assert.equal(mockNative.osState.visible, true);
  assert.equal(mockNative.osState.autoHide, true);
});

test('clean exit and crash guard restore pre-launch taskbar state across all 2x3 combinations (autoHide ON/OFF x normal/hidden/autohide)', async () => {
  for (const initialAutoHide of [true, false]) {
    for (const mode of ['normal', 'hidden', 'autohide']) {
      // 1) Clean exit verification
      const mockClean = createMockNative(initialAutoHide, true);
      const ctlClean = createTaskbarSessionController({ nativeApi: mockClean });

      await ctlClean.captureSessionTaskbar();
      ctlClean.applyTaskbarMode(mode);

      if (mode === 'hidden') {
        assert.equal(mockClean.osState.visible, false);
        assert.equal(mockClean.osState.autoHide, true);
      } else if (mode === 'autohide') {
        assert.equal(mockClean.osState.visible, true);
        assert.equal(mockClean.osState.autoHide, true);
      } else {
        assert.equal(mockClean.osState.visible, true);
        assert.equal(mockClean.osState.autoHide, false);
      }

      ctlClean.restoreSessionTaskbar();
      assert.equal(
        mockClean.osState.visible,
        true,
        `clean exit visible mismatch (initialAutoHide=${initialAutoHide}, mode=${mode})`
      );
      assert.equal(
        mockClean.osState.autoHide,
        initialAutoHide,
        `clean exit autoHide mismatch (initialAutoHide=${initialAutoHide}, mode=${mode})`
      );

      // 2) Abrupt main-process crash guard verification
      const mockCrash = createMockNative(initialAutoHide, true);
      const ctlCrash = createTaskbarSessionController({ nativeApi: mockCrash });
      await ctlCrash.captureSessionTaskbar();
      ctlCrash.applyTaskbarMode(mode);

      const guard = ctlCrash.buildCrashGuardPayload({ mode, resetGamma: false, appbars: [1001] });
      assert.equal(guard.autoHide, initialAutoHide ? 1 : 0);
      assert.equal(guard.showTaskbar, true);

      applyCrashGuardToMockOs(mockCrash, guard);
      assert.equal(
        mockCrash.osState.visible,
        true,
        `crash guard visible mismatch (initialAutoHide=${initialAutoHide}, mode=${mode})`
      );
      assert.equal(
        mockCrash.osState.autoHide,
        initialAutoHide,
        `crash guard autoHide mismatch (initialAutoHide=${initialAutoHide}, mode=${mode})`
      );
    }
  }
});

test('session snapshot respects changes made between runs while preserving write-once original.json and in-app relaunch', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'macdesk-orig-test-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const origFile = path.join(tmpDir, 'original.json');
  const firstRunOriginal = { taskbarAutoHide: false, taskbarVisible: true, desktopIcons: true };
  fs.writeFileSync(origFile, JSON.stringify(firstRunOriginal, null, 2), 'utf8');

  // Between runs, user turned ON Windows taskbar auto-hide in Windows Settings
  const mockNative = createMockNative(true, true);
  const session1 = createTaskbarSessionController({ nativeApi: mockNative });
  await session1.captureSessionTaskbar();
  session1.applyTaskbarMode('hidden');

  // Simulate in-app relaunch (cleanupSystem(true) keeps taskbar hidden, passes CLI args to successor)
  const relaunchArgs = session1.buildRelaunchTaskbarArgs(['.']);
  const inherited = parseInheritedTaskbarArgs(['electron.exe', ...relaunchArgs]);
  assert.deepEqual(inherited, { inheritedAutoHide: true, inheritedVisible: true });

  const session2 = createTaskbarSessionController({ nativeApi: mockNative });
  await session2.captureSessionTaskbar(inherited);
  session2.applyTaskbarMode('normal');

  // Clean exit after relaunch must still restore pre-session autoHide=true, and original.json stays untouched
  session2.restoreSessionTaskbar(firstRunOriginal);
  assert.equal(mockNative.osState.autoHide, true);
  assert.equal(mockNative.osState.visible, true);
  const persistedOrig = JSON.parse(fs.readFileSync(origFile, 'utf8'));
  assert.equal(persistedOrig.taskbarAutoHide, false, 'original.json must remain write-once for Restore Windows Defaults');

  // If user explicitly clicks "Restore Windows Defaults" in Settings, session snapshot updates to match original.json
  const session3 = createTaskbarSessionController({ nativeApi: mockNative });
  await session3.captureSessionTaskbar();
  session3.applyTaskbarMode('hidden');
  mockNative.setTaskbarVisible(true);
  mockNative.setTaskbarAutoHide(persistedOrig.taskbarAutoHide);
  session3.syncSessionAfterRestoreOriginal(persistedOrig);
  session3.restoreSessionTaskbar(persistedOrig);
  assert.equal(mockNative.osState.autoHide, false);
});

test('force-killing parent process triggers real macdesk-sysctrl.exe crash guard on stdin EOF', async (t) => {
  const exe = sysctrl.ensureBinary();
  assert.ok(exe && fs.existsSync(exe), 'sysctrl native helper binary should build/exist on Windows');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'macdesk-guard-test-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const helperLog = path.join(tmpDir, 'sysctrl-out.log');

  const hasLiveTaskbar = native.hasTaskbarWindow();
  const initialVisible = hasLiveTaskbar ? native.isTaskbarVisible() : true;
  const initialAutoHide = hasLiveTaskbar ? await native.getTaskbarAutoHideAsync() : true;

  try {
    if (hasLiveTaskbar) {
      const mutatedAutoHide = !initialAutoHide;
      native.setTaskbarAutoHide(mutatedAutoHide);
      await native.flushNativeOps(600);
      assert.equal(await native.getTaskbarAutoHideAsync(), mutatedAutoHide);
    }

    // Spawn a real parent Node process that launches macdesk-sysctrl.exe, arms GUARD, and never sends QUIT.
    // Redirecting helper stdout to helperLog lets us observe "GUARDED 1" written after parent SIGKILL!
    const childScript = `
      const fs = require('fs');
      const { spawn } = require('child_process');
      const { createTaskbarSessionController } = require(${JSON.stringify(path.resolve(__dirname, '../src/system.js'))});
      (async () => {
        const ctl = createTaskbarSessionController({
          nativeApi: {
            hasTaskbarWindow: () => true,
            getTaskbarAutoHideAsync: async () => ${JSON.stringify(initialAutoHide)},
            isTaskbarVisible: () => ${JSON.stringify(initialVisible)},
            setTaskbarVisible: () => {},
            setTaskbarAutoHide: () => {},
          },
        });
        await ctl.captureSessionTaskbar();
        const guard = ctl.buildCrashGuardPayload({ mode: 'normal', resetGamma: false, appbars: [] });
        const outFd = fs.openSync(${JSON.stringify(helperLog)}, 'w');
        const helper = spawn(${JSON.stringify(exe)}, [], {
          windowsHide: true,
          detached: true,
          stdio: ['pipe', outFd, 'ignore'],
        });
        fs.closeSync(outFd);
        helper.stdin.write('GUARD ' + JSON.stringify(guard) + '\\n');
        helper.stdin.write('LISTAUDIO\\n');
        console.log('PARENT_ARMED ' + helper.pid);
        setInterval(() => {}, 10000);
      })();
    `;

    const child = spawn(process.execPath, ['-e', childScript], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const helperPid = await new Promise((resolve, reject) => {
      let childOut = '';
      const timer = setTimeout(() => reject(new Error('Timed out waiting for PARENT_ARMED, out=' + childOut)), 8000);
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        childOut += chunk;
        const m = /PARENT_ARMED\s+(\d+)/.exec(childOut);
        if (m) {
          clearTimeout(timer);
          resolve(Number(m[1]));
        }
      });
      child.on('error', (err) => { clearTimeout(timer); reject(err); });
    });

    assert.ok(helperPid > 0, 'native sysctrl helper should be running');

    // Wait until helper finishes processing GUARD + LISTAUDIO (proves main loop has armed GUARD!)
    const stateDeadline = Date.now() + 5000;
    while (Date.now() < stateDeadline) {
      const txt = fs.existsSync(helperLog) ? fs.readFileSync(helperLog, 'utf8') : '';
      if (/\bAUDIO\s+\{/.test(txt)) break;
      await new Promise((r) => setTimeout(r, 30));
    }

    // Force-kill the parent process (Win32 TerminateProcess — no QUIT sent to sysctrl)
    child.kill('SIGKILL');
    await new Promise((resolve) => child.once('exit', resolve));

    // Wait for orphaned sysctrl.exe to detect stdin EOF, execute ApplyGuard(), emit GUARDED 1, and exit
    let logText = '';
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      let alive = true;
      try { process.kill(helperPid, 0); } catch (e) { alive = false; }
      logText = fs.existsSync(helperLog) ? fs.readFileSync(helperLog, 'utf8') : '';
      if (!alive && /GUARDED\s+1/.test(logText)) break;
      await new Promise((r) => setTimeout(r, 40));
    }

    let stillAlive = true;
    try { process.kill(helperPid, 0); } catch (e) { stillAlive = false; }
    assert.equal(stillAlive, false, 'orphaned sysctrl helper must exit after applying crash guard');
    assert.match(logText, /GUARDED\s+1/, 'sysctrl helper must apply armed GUARD on parent process crash');

    if (hasLiveTaskbar) {
      assert.equal(await native.getTaskbarAutoHideAsync(), initialAutoHide, 'crash guard must restore live OS taskbar auto-hide');
      assert.equal(native.isTaskbarVisible(), initialVisible, 'crash guard must preserve live OS taskbar visibility');
    }
  } finally {
    if (hasLiveTaskbar) {
      native.setTaskbarVisible(initialVisible);
      native.setTaskbarAutoHide(initialAutoHide);
      await native.flushNativeOps(600);
    }
  }
});

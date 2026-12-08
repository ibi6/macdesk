'use strict';
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { createPerfGuard } = require('../src/perf-guard');

test('perfGuard suppresses Win32 native modal loops, move/size drags, resume grace, and wall-clock jumps', () => {
  let mono = 10000;
  let wall = 1700000000000;
  const stalls = [];
  const guard = createPerfGuard({
    nowMono: () => mono,
    nowWall: () => wall,
    intervalMs: 2000,
    stallThresholdMs: 650,
    modalGraceMs: 900,
    resumeGraceMs: 8000,
    onStall: (info) => stalls.push(info),
  });

  // 1) Normal 2000ms tick -> not stalled
  mono += 2010;
  wall += 2010;
  assert.equal(guard.onHeartbeat({ paused: false }).stalled, false);
  assert.equal(stalls.length, 0);

  // 2) Native Menu.popup() open for 6 seconds -> suppressed as native-modal
  const tok = guard.beginModal('dock:pinned');
  mono += 6200;
  wall += 6200;
  assert.equal(guard.endModal(tok), true);
  assert.equal(guard.endModal(tok), false, 'endModal must be idempotent');
  const rMenu = guard.onHeartbeat({ paused: false });
  assert.equal(rMenu.stalled, false);
  assert.equal(rMenu.suppressed, 'native-modal');
  assert.equal(rMenu.modal, 'dock:pinned');
  assert.equal(stalls.length, 0);

  // 3) Window drag/resize (WM_ENTERSIZEMOVE -> WM_EXITSIZEMOVE) for 4.5s -> suppressed
  mono += 2000;
  wall += 2000;
  guard.onHeartbeat({ paused: false });
  guard.setMoveSize(true);
  mono += 4500;
  wall += 4500;
  guard.setMoveSize(false);
  const rDrag = guard.onHeartbeat({ paused: false });
  assert.equal(rDrag.stalled, false);
  assert.equal(rDrag.suppressed, 'native-modal');
  assert.equal(rDrag.modal, 'move-size');
  assert.equal(stalls.length, 0);

  // 4) Resume / unlock grace window -> suppressed
  guard.markResume(8000);
  mono += 5000;
  wall += 5000;
  const rResume = guard.onHeartbeat({ paused: false });
  assert.equal(rResume.stalled, false);
  assert.equal(rResume.suppressed, 'resume-grace');
  assert.equal(stalls.length, 0);

  // Move cleanly past resume grace with normal 2s heartbeats
  for (let i = 0; i < 2; i++) {
    mono += 2000;
    wall += 2000;
    assert.equal(guard.onHeartbeat({ paused: false }).stalled, false);
  }

  // 5) Wall-clock / NTP jump without monotonic stall -> suppressed
  mono += 2005;
  wall += 9005;
  assert.equal(guard.onHeartbeat({ paused: false }).stalled, false);
  assert.equal(stalls.length, 0);

  // 6) Wall-clock vs monotonic divergence on long sleep gap -> suppressed as clock-jump
  mono += 4000;
  wall += 12000;
  const rJump = guard.onHeartbeat({ paused: false });
  assert.equal(rJump.stalled, false);
  assert.equal(rJump.suppressed, 'clock-jump');
  assert.equal(stalls.length, 0);
});

test('perfGuard attributes genuine non-modal stalls and slow phases with last phase and IPC channel', () => {
  let mono = 50000;
  let wall = 1700000050000;
  const stalls = [];
  const slowPhases = [];
  const guard = createPerfGuard({
    nowMono: () => mono,
    nowWall: () => wall,
    intervalMs: 2000,
    stallThresholdMs: 650,
    slowPhaseMs: 250,
    onStall: (info) => stalls.push(info),
    onSlowPhase: (info) => slowPhases.push(info),
  });

  guard.setLastIpc('dock:previewShow');
  guard.runPhase('captureWindowThumbs.encode', () => {
    mono += 420;
    wall += 420;
  });
  assert.equal(slowPhases.length, 1);
  assert.equal(slowPhases[0].phase, 'captureWindowThumbs.encode');
  assert.equal(slowPhases[0].ms, 420);
  assert.equal(slowPhases[0].lastIpc, 'dock:previewShow');

  // Genuine 3.6s non-modal stall after slow phase
  mono += 5180; // total monoGapMs = 5600 -> blockedMs = 3600
  wall += 5180;
  const res = guard.onHeartbeat({ paused: false, fullscreenActive: false, wins: 4 });
  assert.equal(res.stalled, true);
  assert.equal(stalls.length, 1);
  assert.equal(stalls[0].blockedMs, 3600);
  assert.equal(stalls[0].phase, 'captureWindowThumbs.encode');
  assert.equal(stalls[0].lastIpc, 'dock:previewShow');
  assert.equal(stalls[0].lastSlowPhase, 'captureWindowThumbs.encode');
  assert.equal(stalls[0].lastSlowMs, 420);
  assert.equal(stalls[0].wins, 4);
});

test('perfGuard watchdog helper ignores modal loops and main-thread overshoot while catching genuine renderer hangs', () => {
  let mono = 100000;
  const guard = createPerfGuard({
    nowMono: () => mono,
    modalGraceMs: 900,
    resumeGraceMs: 8000,
    watchdogOvershootMs: 900,
  });

  assert.equal(guard.canRunWatchdog({ paused: false, fullscreenActive: false }), true);
  assert.equal(guard.canRunWatchdog({ paused: true, fullscreenActive: false }), false);
  assert.equal(guard.canRunWatchdog({ paused: false, fullscreenActive: true }), false);

  // Genuine renderer-only timeout (pingTimer fires right around 3200ms with no modal)
  const realPing = guard.beginWatchdogPing();
  mono += 3220;
  assert.equal(guard.shouldIgnoreWatchdogTimeout(realPing, 3200), '');

  // Modal opened during an in-flight ping -> MUST ignore timeout
  const modalPing = guard.beginWatchdogPing();
  const tok = guard.beginModal('tray-menu');
  mono += 4800;
  guard.endModal(tok);
  assert.ok(guard.shouldIgnoreWatchdogTimeout(modalPing, 3200).startsWith('modal:'));

  // Advance past modal grace
  mono += 2000;

  // Main-thread stall caused pingTimer itself to overshoot 3200ms by 2500ms -> MUST NOT blame renderer!
  const overshootPing = guard.beginWatchdogPing();
  mono += 5700;
  assert.ok(guard.shouldIgnoreWatchdogTimeout(overshootPing, 3200).startsWith('main-delay:'));
});

test('static regression guard: main.js wraps all modals/dialogs, avoids sync watchdog flush, and dock/island decode asynchronously', () => {
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
  const dockSrc = fs.readFileSync(path.join(__dirname, '..', 'ui', 'shell', 'dock.js'), 'utf8');

  // No unguarded raw dialog.show* calls outside modalDialog wrapper
  const rawDialogs = mainSrc.match(/\bdialog\.show(?:OpenDialog|SaveDialog|MessageBox)\b/g) || [];
  assert.equal(rawDialogs.length, 3, 'Only modalDialog definition should call dialog.show* directly');

  // No raw Menu.buildFromTemplate(...).popup( calls outside popupNativeMenu
  assert.equal(mainSrc.includes(').popup('), false, 'All Menu.popup calls must go through popupNativeMenu');
  assert.ok(mainSrc.includes('WM_ENTERSIZEMOVE = 0x0231'), 'main.js must hook WM_ENTERSIZEMOVE');
  assert.ok(mainSrc.includes('WM_ENTERMENULOOP = 0x0211'), 'main.js must hook WM_ENTERMENULOOP');
  assert.ok(mainSrc.includes("trayContextMenu.on('menu-will-show'"), 'Tray context menu must track menu-will-show');

  // Watchdog must check visibility + loading and must not call console.error (sync disk flush)
  const wdStart = mainSrc.indexOf('function rendererWatchdog()');
  const wdBody = mainSrc.slice(wdStart, mainSrc.indexOf('\n// Local-only UI:', wdStart));
  assert.ok(wdBody.includes('x.isVisible()'), 'rendererWatchdog must require visible shell window');
  assert.ok(wdBody.includes('!x.webContents.isLoading()'), 'rendererWatchdog must skip loading windows');
  assert.ok(wdBody.includes('shouldIgnoreWatchdogTimeout'), 'rendererWatchdog must ignore modal/main-overshoot timeouts');
  assert.equal(wdBody.includes('console.error('), false, 'rendererWatchdog must not call console.error (sync flush)');

  // global.gc only on deep trim
  assert.ok(mainSrc.includes('if (deep && typeof global.gc === \'function\') global.gc();'),
    'trimAllMemory must only call global.gc() on deep trims');

  // Dock uses async image decoding everywhere
  assert.equal(dockSrc.includes("decoding = 'sync'"), false, 'ui/shell/dock.js must not use synchronous image decoding');

  // Dock preview thumbs MUST use out-of-process sysctrl.captureThumbs, NEVER Electron desktopCapturer.getSources!
  const capStart = mainSrc.indexOf('async function captureWindowThumbs(');
  const capBody = mainSrc.slice(capStart, mainSrc.indexOf('\nfunction hideDockPreview(', capStart));
  assert.ok(capBody.includes('sysctrl.captureThumbs('), 'captureWindowThumbs must use out-of-process sysctrl.captureThumbs');
  assert.equal(capBody.includes('desktopCapturer'), false, 'captureWindowThumbs must NEVER call desktopCapturer.getSources');
});

test('sysctrl captureThumbs protocol resolves correlated THUMBS replies, caps at 4 hwnds, and supersedes stale requests cleanly', async () => {
  const { EventEmitter } = require('node:events');
  const { createSysCtrl } = require('../src/sysctrl');

  const written = [];
  const fakeProc = new EventEmitter();
  fakeProc.pid = 4242;
  fakeProc.exitCode = null;
  fakeProc.signalCode = null;
  fakeProc.stdout = new EventEmitter();
  fakeProc.stderr = new EventEmitter();
  fakeProc.stdin = {
    writable: true,
    on() {},
    write(chunk) { written.push(String(chunk)); return true; },
    end() {},
  };

  const sc = createSysCtrl({
    silent: true,
    fs: {
      existsSync: () => true,
      readFileSync: () => Buffer.from('stub'),
      mkdirSync: () => {},
    },
    helperPaths: {
      findExistingHelper: () => 'C:\\fake\\macdesk-sysctrl.exe',
      cleanupOldHelpers: () => {},
      getWritableBinDir: () => 'C:\\fake',
      getCompilableSource: (p) => p,
    },
    spawn: () => fakeProc,
  });

  sc.start();

  // First request (capped to 4 HWNDs) gets superseded by second request immediately
  const p1 = sc.captureThumbs([11, 22, 33, 44, 55, 66], { width: 256, height: 160, timeoutMs: 1200 });
  const p2 = sc.captureThumbs([777], { width: 200, height: 120, timeoutMs: 1200 });

  assert.deepEqual(await p1, {});
  const thumbLines = written.filter((l) => l.startsWith('THUMBS '));
  assert.equal(thumbLines.length, 2);
  assert.equal(thumbLines[0].trim(), 'THUMBS 1 256 160 11,22,33,44');
  assert.equal(thumbLines[1].trim(), 'THUMBS 2 200 120 777');

  // Stale reply for reqId=1 is ignored; matching reply for reqId=2 resolves cleanly
  fakeProc.stdout.emit('data', 'THUMBS {"reqId":1,"thumbs":{"11":"data:image/jpeg;base64,OLD"}}\n');
  fakeProc.stdout.emit('data', 'THUMBS {"reqId":2,"thumbs":{"777":"data:image/jpeg;base64,OK"}}\n');
  assert.deepEqual(await p2, { '777': 'data:image/jpeg;base64,OK' });

  // Helper exit flushes any in-flight thumb waiter cleanly
  const p3 = sc.captureThumbs([888], { timeoutMs: 1200 });
  fakeProc.emit('exit', 1);
  assert.deepEqual(await p3, {});
  sc.stop();
});

test('perfGuard tracks cpuMs delta on stalls and main/native instrument all periodic loops & kernel-first buried check', () => {
  let mono = 1000;
  let wall = 1700000000000;
  let cpu = { user: 100000, system: 20000 };
  const stalls = [];
  const guard = createPerfGuard({
    nowMono: () => mono,
    nowWall: () => wall,
    cpuUsage: () => ({ ...cpu }),
    intervalMs: 2000,
    stallThresholdMs: 650,
    onStall: (info) => stalls.push(info),
  });

  // Blocked wait (low CPU delta during 4000ms gap) + page-fault delta + recent phase trail
  let pf = 1200;
  const stalls2 = [];
  const guard2 = createPerfGuard({
    nowMono: () => mono,
    nowWall: () => wall,
    cpuUsage: () => ({ ...cpu }),
    resourceUsage: () => ({ majorPageFault: pf }),
    intervalMs: 2000,
    stallThresholdMs: 650,
    onStall: (info) => stalls2.push(info),
  });
  guard2.runPhase('pushMenuBar', () => { mono += 2; wall += 2; });
  guard2.runPhase('sysctrl:aux', () => { mono += 1; wall += 1; });
  mono += 6000;
  wall += 6000;
  cpu = { user: 112000, system: 23000 }; // +15ms CPU
  pf = 1520; // +320 page faults
  guard2.onHeartbeat({ paused: false, fullscreenActive: false, inColdBoot: false, wins: 4 });
  assert.equal(stalls2.length, 1);
  assert.equal(stalls2[0].blockedMs, 4003);
  assert.equal(stalls2[0].cpuMs, 15);
  assert.equal(stalls2[0].pfDelta, 320);
  assert.ok(Array.isArray(stalls2[0].recentPhases) && stalls2[0].recentPhases.length === 2);
  assert.ok(stalls2[0].recentPhases[0].startsWith('pushMenuBar:2ms@'));
  assert.ok(stalls2[0].recentPhases[1].startsWith('sysctrl:aux:1ms@'));
  guard2.stop();

  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
  const nativeSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'native.js'), 'utf8');
  for (const ph of ['cursorLoop', 'fgLoop', 'dockHealLoop', 'statsLoop', 'maintLoop', 'pushMenuBar', 'pushIsland', 'pushWidgets', 'sysctrl:state', 'notifPost']) {
    assert.ok(mainSrc.includes(`perfGuard.runPhase('${ph}'`), `main.js must instrument ${ph}`);
  }
  assert.ok(mainSrc.includes("appendSwitch('disable-direct-composition')"),
    'main.js must disable DirectComposition software swapchain when hardware acceleration is disabled');
  assert.ok(nativeSrc.includes('GetSystemPowerStatus_buf.async('),
    'native.js must refresh battery status off-thread via Koffi async');
  const buriedStart = nativeSrc.indexOf('function isWindowBuried(');
  const buriedBody = nativeSrc.slice(buriedStart, nativeSrc.indexOf('\n// Keep Desktop Widgets', buriedStart));
  assert.ok(buriedBody.indexOf('windowRect(prev)') < buriedBody.indexOf('isCloaked(prev)'),
    'isWindowBuried must check fast in-kernel windowRect before cross-process DWM isCloaked ALPC');
});

test('non-blocking DWM/Dock/Notification/Drag guards prevent main-thread stalls', async () => {
  const native = require('../src/native');
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
  const nativeSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'native.js'), 'utf8');
  const notifSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'notifications.js'), 'utf8');

  // 1) Live non-blocking DWM & app window enumeration API works cleanly
  assert.equal(typeof native.listAppWindowsAsync, 'function');
  assert.equal(typeof native.isCloakedAsync, 'function');
  assert.equal(typeof native.getStuckDwmCount, 'function');
  assert.equal(await native.isCloakedAsync(0), false);
  const wins = await native.listAppWindowsAsync(new Set([process.pid]));
  assert.ok(Array.isArray(wins), 'listAppWindowsAsync must resolve to an array');
  assert.equal(native.getStuckDwmCount(), 0);

  // 2) foreground() & collectAppWindowCandidates() avoid synchronous extendedBounds DWM ALPC
  const fgStart = nativeSrc.indexOf('function foreground()');
  const fgBody = nativeSrc.slice(fgStart, nativeSrc.indexOf('\nfunction forceForeground(', fgStart));
  assert.ok(fgBody.includes('windowRect(hwnd)'), 'foreground() must use pure in-kernel windowRect');
  assert.equal(fgBody.includes('extendedBounds('), false, 'foreground() must not call synchronous DWM extendedBounds');

  const candStart = nativeSrc.indexOf('function collectAppWindowCandidates(');
  const candBody = nativeSrc.slice(candStart, nativeSrc.indexOf('\n/** Enumerate real user-facing', candStart));
  assert.ok(candBody.includes('windowRect(hwnd)'), 'collectAppWindowCandidates must use in-kernel windowRect');
  assert.equal(candBody.includes('extendedBounds('), false, 'collectAppWindowCandidates must not call DWM extendedBounds');
  assert.equal(candBody.includes('isCloaked('), false, 'collectAppWindowCandidates must stay pure in-kernel');

  // 3) Fullscreen rawRect pre-filter rejects normal maximized windows below MenuBar before DWM ALPC
  const fsStart = nativeSrc.indexOf('function inspectSingleFullscreenHwnd(');
  const fsBody = nativeSrc.slice(fsStart, nativeSrc.indexOf('\n/**\n * Inspect foreground HWND', fsStart));
  assert.ok(fsBody.includes('monRect.top + 12'), 'inspectSingleFullscreenHwnd must use tight +12px rawRect pre-filter');

  // 4) pushDockUpdate uses off-thread listAppWindowsAsync with single-flight coalescing; selfPids avoids app.getAppMetrics()
  const dockStart = mainSrc.indexOf('function pushDockUpdate(');
  assert.ok(dockStart >= 0, 'pushDockUpdate must exist in main.js');
  const dockBody = mainSrc.slice(dockStart, mainSrc.indexOf('function pushMenuBarUpdate(', dockStart));
  assert.ok(dockBody.includes('native.listAppWindowsAsync('), 'pushDockUpdate must enumerate windows off-thread');
  assert.ok(dockBody.includes('dockUpdateInFlight'), 'pushDockUpdate must coalesce overlapping async refreshes');

  const selfStart = mainSrc.indexOf('function selfPids()');
  assert.ok(selfStart >= 0, 'selfPids must exist in main.js');
  const selfBody = mainSrc.slice(selfStart, mainSrc.indexOf("app.on('browser-window-created'", selfStart)).replace(/\/\/[^\n]*/g, '');
  assert.equal(selfBody.includes('getAppMetrics'), false, 'selfPids() must not call synchronous app.getAppMetrics()');

  // 5) island:shelfDrag wraps Win32 OLE startDrag modal loop; deep trim keeps Browser main-process pages warm
  const dragStart = mainSrc.indexOf("ipcMain.on('island:shelfDrag'");
  const dragBody = mainSrc.slice(dragStart, mainSrc.indexOf("ipcMain.handle('island:shelfRemove'", dragStart));
  assert.ok(dragBody.includes("perfGuard.beginModal('drag')"), 'island:shelfDrag must bracket startDrag with beginModal');
  assert.ok(dragBody.includes('perfGuard.endModal('), 'island:shelfDrag must release modal token in finally');

  const trimStart = mainSrc.indexOf('function trimAllMemory(');
  const trimBody = mainSrc.slice(trimStart, mainSrc.indexOf('\nfunction scheduleMemoryTrim(', trimStart));
  assert.equal(trimBody.includes('trimProcessMemory(0)'), false, 'trimAllMemory must not empty Browser main-process working set');

  // 6) notifications.js runs SQLite snapshot queries off-thread in readSnapshotAsync
  assert.ok(notifSrc.includes('async function querySnapshotFileAsync('), 'notifications.js must define querySnapshotFileAsync');
  assert.ok(notifSrc.includes('await querySnapshotFileAsync(snapBase, limit)'), 'readSnapshotAsync must await off-thread SQLite query');

  // 7) Async burial check + pure in-kernel cursor polling eliminate dockHealLoop & cursorLoop stalls
  assert.equal(typeof native.isWindowBuriedAsync, 'function');
  assert.equal(typeof native.getCursorPos, 'function');
  assert.equal(await native.isWindowBuriedAsync(0), false);
  const pt = native.getCursorPos();
  assert.ok(pt === null || (typeof pt.x === 'number' && typeof pt.y === 'number'),
    'getCursorPos must return numeric {x, y} or null on locked/secure desktop');
  assert.ok(mainSrc.includes('await native.isWindowBuriedAsync(hwnd)'), 'dockHealLoop must use async isWindowBuriedAsync');
  assert.ok(mainSrc.includes('const pt = getCursorDip(dispObj);'), 'cursorLoop must read cursor via pure in-kernel getCursorDip');
  assert.ok(nativeSrc.includes('const wouldBury = isDesk || (pex & WS_EX_TOPMOST) === 0;'),
    'isWindowBuried must skip DWM isCloaked on sibling topmost windows');
});

test('perfGuard classifies low-CPU high-page-fault OS swap-in separately from genuine JS stalls', () => {
  let mono = 10000;
  let wall = 1700000010000;
  let cpu = { user: 100000, system: 20000 };
  let pf = 2000;
  const stalls = [];
  const osPressures = [];
  const guard = createPerfGuard({
    nowMono: () => mono,
    nowWall: () => wall,
    cpuUsage: () => ({ ...cpu }),
    resourceUsage: () => ({ majorPageFault: pf }),
    intervalMs: 2000,
    stallThresholdMs: 650,
    slowPhaseMs: 250,
    onStall: (info) => stalls.push(info),
    onOsPressure: (info) => osPressures.push(info),
  });

  // 1) External 91%-RAM hard page-fault burst: blockedMs=819, cpuMs=0, pfDelta=504, no slow phase -> os-page-fault
  mono += 2819;
  wall += 2819;
  pf += 504;
  const rOs = guard.onHeartbeat({ paused: false, fullscreenActive: false, wins: 4 });
  assert.equal(rOs.stalled, false);
  assert.equal(rOs.suppressed, 'os-page-fault');
  assert.equal(stalls.length, 0);
  assert.equal(osPressures.length, 1);

  // 2) Same pfDelta but preceded by a genuine slow JS phase -> MUST still fire WARN onStall!
  guard.runPhase('dockHealLoop', () => { mono += 280; wall += 280; });
  mono += 2520; // total gap 2800 -> blockedMs 800
  wall += 2520;
  pf += 510;
  const rSlow = guard.onHeartbeat({ paused: false, fullscreenActive: false, wins: 4 });
  assert.equal(rSlow.stalled, true);
  assert.equal(stalls.length, 1);

  // 3) Advance past slow phase recency window, then trigger high-CPU genuine JS stall -> MUST fire onStall!
  mono += 6000;
  wall += 6000;
  guard.onHeartbeat({ paused: false, fullscreenActive: false, wins: 4 }); // flush
  stalls.length = 0;
  mono += 2900; // blockedMs 900
  wall += 2900;
  cpu = { user: 220000, system: 40000 }; // +140ms CPU
  pf += 520;
  const rCpu = guard.onHeartbeat({ paused: false, fullscreenActive: false, wins: 4 });
  assert.equal(rCpu.stalled, true);
  assert.equal(stalls.length, 1);
  guard.stop();
});

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawn } = require('child_process');

const dockMetrics = require('../src/dock-metrics');
const native = require('../src/native');
const icons = require('../src/icons');
const { createSysCtrl } = require('../src/sysctrl');

function findBundledHelper(prefix) {
  for (const sub of ['build-bin', 'bin']) {
    const dir = path.join(__dirname, '..', sub);
    if (!fs.existsSync(dir)) continue;
    const matches = fs.readdirSync(dir)
      .filter((f) => f.toLowerCase().startsWith(prefix) && f.toLowerCase().endsWith('.exe'))
      .map((f) => ({ full: path.join(dir, f), mt: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.mt - a.mt);
    if (matches.length) return matches[0].full;
  }
  return null;
}

test('computeDockWinHeight shrinks framebuffer when magnify is off/moderate and protects max headroom', () => {
  const noMag = dockMetrics.computeDockWinHeight({ iconSize: 50, magnify: false, hoverStyle: 'lift', bottomOffset: 6 });
  assert.ok(noMag < 150, `Expected <150px without magnification, got ${noMag}`);
  assert.ok(noMag >= 132, `Expected >=132px minimum headroom, got ${noMag}`);

  const defWave = dockMetrics.computeDockWinHeight({ iconSize: 50, magnify: true, magnifySize: 84, hoverStyle: 'wave', bottomOffset: 6 });
  assert.equal(defWave, 166);
  assert.ok(defWave < 192, 'Default wave height should be leaner than fixed 192px');

  const maxWave = dockMetrics.computeDockWinHeight({ iconSize: 68, magnify: true, magnifySize: 112, hoverStyle: 'wave', bottomOffset: 18 });
  assert.equal(maxWave, 204);
  assert.ok(maxWave >= 112 + 18 + 60, 'Max settings must preserve full tooltip headroom');

  const noneTiny = dockMetrics.computeDockWinHeight({ iconSize: 36, magnify: false, hoverStyle: 'none', bottomOffset: 0 });
  assert.equal(noneTiny, 132);
});

test('computeMagnifyPadX tracks exact Gaussian overflow without dropping outermost icons', () => {
  const centers12 = Array.from({ length: 12 }, (_, i) => (i - 5.5) * 58);

  const noMag = dockMetrics.computeMagnifyPadX({
    restCenters: centers12, base: 50, maxSz: 50, hoverStyle: 'lift', restBarW: 720, viewportW: 1920,
  });
  assert.equal(noMag, 4);

  const defWave = dockMetrics.computeMagnifyPadX({
    restCenters: centers12, base: 50, maxSz: 84, hoverStyle: 'wave', magnifyRange: 1.95, restBarW: 720, viewportW: 1920,
  });
  assert.ok(defWave >= 75 && defWave <= 95, `Default 12-icon wave half-expansion should be ~82px, got ${defWave}`);

  const extremeWave = dockMetrics.computeMagnifyPadX({
    restCenters: centers12, base: 50, maxSz: 112, hoverStyle: 'wave', magnifyRange: 2.8, restBarW: 720, viewportW: 1920,
  });
  assert.ok(extremeWave > 140, `Large magnifySize+range must exceed old 72px cap so Finder/Trash never drop (got ${extremeWave})`);

  const popNarrow = dockMetrics.computeMagnifyPadX({
    restCenters: centers12, base: 50, maxSz: 84, hoverStyle: 'pop', magnifyRange: 1.8, restBarW: 720, viewportW: 1920,
  });
  assert.ok(popNarrow < defWave, `Pop hover style (${popNarrow}) should use a tighter pad than wave (${defWave})`);

  const clamped = dockMetrics.computeMagnifyPadX({
    restCenters: centers12, base: 50, maxSz: 112, hoverStyle: 'wave', magnifyRange: 3.0, restBarW: 1000, viewportW: 1060,
  });
  assert.equal(clamped, 30, 'Pad must clamp cleanly to available viewport margin');
});

test('pruneTtlMap enforces both TTL expiration and maxEntries upper bound', () => {
  const m = new Map();
  const t0 = 100000;
  m.set('old1', { at: t0 - 20000, v: 1 });
  m.set('old2', { at: t0 - 10000, v: 2 });
  m.set('f1', { at: t0 - 1000, v: 3 });
  m.set('f2', { at: t0 - 500, v: 4 });
  m.set('f3', { at: t0 - 100, v: 5 });

  const removed = dockMetrics.pruneTtlMap(m, 5000, 2, t0);
  assert.equal(removed, 3);
  assert.deepEqual([...m.keys()], ['f2', 'f3']);
});

test('native.pruneNativeCaches cleans expired PID cache entries safely', () => {
  const selfPath = native.getProcessPath(process.pid);
  assert.ok(selfPath.toLowerCase().endsWith('.exe'));
  const res = native.pruneNativeCaches(Date.now() + 120000);
  assert.ok(res && typeof res.pathRemoved === 'number' && res.pathRemoved >= 1);
  assert.equal(typeof res.uwpRemoved, 'number');
});

test('icon-extractor downsamples 256px Shell icon cleanly to crisp 128x128 PNG', () => {
  const exe = findBundledHelper('macdesk-icons-');
  assert.ok(exe, 'Compiled macdesk-icons helper must exist in bin/ (run npm run prepare-build)');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'macdesk-ic128-'));
  try {
    const targetExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'notepad.exe');
    assert.ok(fs.existsSync(targetExe), 'notepad.exe must exist');
    const inFile = path.join(tmpDir, 'in.tsv');
    const outFile = path.join(tmpDir, 'out.tsv');
    fs.writeFileSync(inFile, `testicon\t${targetExe}\n`, 'utf8');

    execFileSync(exe, [inFile, outFile, tmpDir, '256', '128'], { windowsHide: true, timeout: 20000 });
    const pngPath = path.join(tmpDir, 'testicon.png');
    assert.ok(fs.existsSync(pngPath), 'Extracted PNG must be written');
    const buf = fs.readFileSync(pngPath);
    // Verify PNG magic signature + IHDR width/height bytes [16..24]
    assert.deepEqual([...buf.slice(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    assert.equal(width, 128);
    assert.equal(height, 128);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('macdesk-sysctrl TRIM trims working set while remaining responsive to GET', async () => {
  const exe = findBundledHelper('macdesk-sysctrl-');
  assert.ok(exe, 'Compiled macdesk-sysctrl helper must exist in bin/ (run npm run prepare-build)');

  const child = spawn(exe, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = [];
  let waitLine = null;
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      lines.push(line);
      if (waitLine && waitLine.pred(line)) {
        const w = waitLine;
        waitLine = null;
        w.resolve(line);
      }
    }
  });

  const nextMatching = (pred, timeoutMs = 5000) => new Promise((resolve, reject) => {
    const existing = lines.find(pred);
    if (existing) return resolve(existing);
    const t = setTimeout(() => { waitLine = null; reject(new Error('timeout waiting for helper line')); }, timeoutMs);
    waitLine = {
      pred,
      resolve: (v) => { clearTimeout(t); resolve(v); },
    };
  });

  const readWsBytes = (pid) => {
    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid}).WorkingSet64`],
      { windowsHide: true, encoding: 'utf8', timeout: 8000 }
    ).trim();
    return Number(out) || 0;
  };

  try {
    await nextMatching((l) => l.startsWith('STATE '), 6000);
    // Let background displayProbe + SMTC init finish so baseline WorkingSet64 reflects real post-boot state
    await new Promise((r) => setTimeout(r, 1500));
    const beforeWs = readWsBytes(child.pid);
    assert.ok(beforeWs > 0, 'Baseline WorkingSet64 must be positive');

    lines.length = 0;
    child.stdin.write('TRIM\n');
    const trimReply = await nextMatching((l) => l.startsWith('TRIMMED '), 5000);
    assert.equal(trimReply, 'TRIMMED 1', 'TRIM should confirm working-set trim succeeded');
    await new Promise((r) => setTimeout(r, 200));
    const afterWs = readWsBytes(child.pid);
    assert.ok(afterWs > 0, 'Post-TRIM WorkingSet64 must be positive');
    assert.ok(afterWs < beforeWs, `Expected TRIM to reduce Working Set (before=${beforeWs}, after=${afterWs})`);

    lines.length = 0;
    child.stdin.write('GET\n');
    const reply = await nextMatching((l) => l.startsWith('STATE '), 4000);
    assert.ok(reply.startsWith('STATE '), 'Helper must remain responsive to GET after TRIM');

    child.stdin.write('QUIT\n');
    await new Promise((resolve) => {
      const t = setTimeout(resolve, 2500);
      child.once('exit', () => { clearTimeout(t); resolve(); });
    });
  } finally {
    try { if (child.exitCode === null) child.kill(); } catch (e) {}
  }
});

test('sysctrl MEDIA @same preserves cached album art without re-transmitting base64', () => {
  const EventEmitter = require('events');
  const fakeOut = new EventEmitter();
  const fakeErr = new EventEmitter();
  const written = [];
  const fakeProc = Object.assign(new EventEmitter(), {
    pid: 99999,
    exitCode: null,
    signalCode: null,
    stdout: Object.assign(fakeOut, { setEncoding() {} }),
    stderr: Object.assign(fakeErr, { setEncoding() {} }),
    stdin: { writable: true, destroyed: false, on() {}, write(s) { written.push(s); }, end() {} },
    kill() { this.exitCode = 0; },
  });
  const mediaUpdates = [];
  const sc = createSysCtrl({
    silent: true,
    fs: { existsSync: () => true, readFileSync: () => Buffer.from('src'), mkdirSync() {} },
    helperPaths: { findExistingHelper: () => 'fake-sysctrl.exe', cleanupOldHelpers() {}, getWritableBinDir: () => '.', getCompilableSource: (p) => p },
    spawn: () => fakeProc,
  });
  sc.start(null, (m) => mediaUpdates.push(m));
  fakeOut.emit('data', 'MEDIA {"active":true,"playing":true,"title":"Song A","artist":"Artist","app":"spotify","art":"data:image/jpeg;base64,ABC123","pos":1,"dur":180,"canSeek":true,"posAt":1000,"sessions":[]}\n');
  fakeOut.emit('data', 'MEDIA {"active":true,"playing":true,"title":"Song A","artist":"Artist","app":"spotify","art":"@same","pos":12,"dur":180,"canSeek":true,"posAt":12000,"sessions":[]}\n');
  assert.equal(mediaUpdates.length, 2);
  assert.equal(mediaUpdates[1].art, 'data:image/jpeg;base64,ABC123');
  assert.equal(mediaUpdates[1].pos, 12);
  sc.trimMemory(false);
  sc.trimMemory(true);
  assert.ok(written.includes('TRIM\n'));
  assert.ok(written.includes('TRIM DEEP\n'));
  sc.stop();
});

test('macdesk-tray supports correlated REQ/RES protocol and blocks closing protected system processes', async () => {
  const exe = findBundledHelper('macdesk-tray-');
  assert.ok(exe, 'Compiled macdesk-tray helper must exist in build-bin/ or bin/');

  const child = spawn(exe, ['daemon'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = '';
  const pending = new Map();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const m = /^RES (\d+)\s+([\s\S]*)$/.exec(line);
      if (m) {
        const id = Number(m[1]);
        const w = pending.get(id);
        if (w) {
          pending.delete(id);
          w.resolve(m[2]);
        }
      }
    }
  });

  const sendReq = (id, cmd, timeoutMs = 6000) => new Promise((resolve, reject) => {
    const t = setTimeout(() => { pending.delete(id); reject(new Error(`timeout on REQ ${id} ${cmd}`)); }, timeoutMs);
    pending.set(id, { resolve: (v) => { clearTimeout(t); resolve(v); } });
    child.stdin.write(`REQ ${id} ${cmd}\n`);
  });

  try {
    const listRaw = await sendReq(1, 'LIST 0', 8000);
    const list = JSON.parse(listRaw);
    assert.ok(Array.isArray(list), 'REQ LIST 0 must return a JSON array');

    const unkRaw = await sendReq(2, 'UNKNOWN_CMD');
    const unk = JSON.parse(unkRaw);
    assert.equal(unk.ok, false);
    assert.equal(unk.reason, 'unknown');

    // Find explorer.exe PID and confirm CLOSE refuses to terminate protected system shell
    let explorerPid = 0;
    try {
      const out = execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', '(Get-Process explorer -ErrorAction SilentlyContinue | Select-Object -First 1).Id'],
        { windowsHide: true, encoding: 'utf8', timeout: 6000 }
      ).trim();
      explorerPid = Number(out) || 0;
    } catch (e) {}
    if (explorerPid > 0) {
      const closeRaw = await sendReq(3, `CLOSE ${explorerPid} 1`);
      const closeRes = JSON.parse(closeRaw);
      assert.equal(closeRes.ok, false, 'CLOSE must refuse terminating explorer.exe');
      assert.equal(closeRes.reason, 'protected');
    }

    child.stdin.write('QUIT\n');
    await new Promise((resolve) => {
      const t = setTimeout(resolve, 2500);
      child.once('exit', () => { clearTimeout(t); resolve(); });
    });
  } finally {
    try { if (child.exitCode === null) child.kill(); } catch (e) {}
  }
});

test('icons.pruneIndexObject evicts failed entries first, then oldest entries, and unlinks evicted PNGs only', () => {
  const idx = {
    a_ok_old: { png: 'a.png', t: 100, v: 4 },
    b_ok_mid: { png: 'b.png', t: 200, v: 4 },
    c_ok_new: { png: 'c.png', t: 300, v: 4 },
    d_fail_new: { png: null, fail: true, t: 999, v: 4 },
    e_fail_old: { png: 'stale-fail.png', fail: true, t: 50, v: 4 },
  };
  const unlinked = [];
  const removed = icons.pruneIndexObject(idx, 2, (p) => unlinked.push(p));
  assert.equal(removed, 3);
  assert.deepEqual(Object.keys(idx).sort(), ['b_ok_mid', 'c_ok_new']);
  assert.deepEqual(unlinked.sort(), ['a.png', 'stale-fail.png']);
  assert.equal(icons.pruneIndexObject(idx, 2, () => { throw new Error('must not unlink when within cap'); }), 0);
});

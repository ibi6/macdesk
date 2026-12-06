'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createLogger } = require('../src/logger');

test('logger buffers async info writes, flushes errors synchronously, and serializes Error + circular objects safely', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'macdesk-log-test-'));
  try {
    const log = createLogger({ flushIntervalMs: 80, maxBytes: 32 * 1024, maxBackups: 2 });
    assert.equal(log.init(tmpDir, { debug: false }), true);

    assert.equal(log.debug('main', 'should-skip-debug'), false);
    assert.equal(log.info('main', 'boot ok', { version: '1.0.0' }), true);

    const cyclic = { name: 'self' };
    cyclic.self = cyclic;
    log.warn('perf', 'cyclic payload', cyclic);

    // Error must flush synchronously so crash trace hits disk immediately
    log.error('main', 'boom', new TypeError('bad arg'));
    const diskNow = fs.readFileSync(log.getLogFile(), 'utf8');
    assert.match(diskNow, /\[INFO \] \[main\] boot ok/);
    assert.match(diskNow, /\[WARN \] \[perf\] cyclic payload.*"\[Circular\]"/);
    assert.match(diskNow, /\[ERROR\] \[main\] boom.*"name":"TypeError".*"bad arg"/);
    assert.doesNotMatch(diskNow, /should-skip-debug/);

    // Enabling debug allows debug records
    log.setDebug(true);
    assert.equal(log.debug('dock', 'cursor sample', { x: 10 }), true);
    await log.flush();

    const all = log.readRecent({ limit: 50, level: 'all' });
    assert.equal(all.errorCount, 1);
    assert.equal(all.warnCount, 1);
    assert.ok(all.lines.some((l) => l.includes('[DEBUG] [dock] cursor sample')));

    const warns = log.readRecent({ limit: 50, level: 'warn' });
    assert.equal(warns.lines.length, 2);
    const errs = log.readRecent({ limit: 50, level: 'error' });
    assert.equal(errs.lines.length, 1);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) {}
  }
});

test('logger rotates files cleanly at maxBytes, throttles bursts with suppression counts, and clears backups', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'macdesk-log-rot-'));
  try {
    const log = createLogger({ flushIntervalMs: 50, maxBytes: 16 * 1024, maxBackups: 2 });
    log.init(tmpDir, { debug: false });

    // Burst throttling
    assert.equal(log.throttled('burst-k', 200, 'warn', 'native', 'slow call'), true);
    assert.equal(log.throttled('burst-k', 200, 'warn', 'native', 'slow call'), false);
    assert.equal(log.throttled('burst-k', 200, 'warn', 'native', 'slow call'), false);
    await new Promise((r) => setTimeout(r, 230));
    assert.equal(log.throttled('burst-k', 200, 'warn', 'native', 'slow call'), true);
    await log.flush();
    const recent = log.readRecent({ limit: 50, level: 'warn' });
    assert.ok(recent.lines.some((l) => l.includes('(+2 suppressed)')), 'should report suppressed repeat count');

    // Trigger rotation across > 36KB
    const payload = 'x'.repeat(260);
    for (let i = 0; i < 160; i++) {
      log.info('rot', `line-${i}`, payload);
    }
    await log.flush();
    const files = fs.readdirSync(log.getLogDir()).filter((f) => /^macdesk(?:\.\d+)?\.log$/i.test(f));
    assert.ok(files.includes('macdesk.log'), 'active macdesk.log must exist');
    assert.ok(files.includes('macdesk.1.log'), 'rotated macdesk.1.log must exist');
    assert.ok(files.length <= 3, `must cap total rotated files at 3, got ${files.length}`);

    // Clear removes backups and resets counters
    const cleared = log.clear();
    assert.equal(cleared.errorCount, 0);
    assert.equal(cleared.warnCount, 0);
    const afterFiles = fs.readdirSync(log.getLogDir()).filter((f) => /^macdesk(?:\.\d+)?\.log$/i.test(f));
    assert.deepEqual(afterFiles, ['macdesk.log']);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) {}
  }
});

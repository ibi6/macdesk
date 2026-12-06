'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const aiQuota = require('../src/ai-quota');
const { parseClaudeStatusData } = require('../src/ai-quota/claude-source');
const { parseCodexRateLimitsEvent, createCodexSource } = require('../src/ai-quota/codex-source');
const claudeTee = require('../src/ai-quota/claude-tee');
const configMod = require('../src/config');
const islandModel = require('../src/island-model');

test('Claude parser validates strict percentages, separates contextWindow from quota, and marks expired windows', () => {
  const nowMs = 1800000000 * 1000;

  // 1) Context-only payload must NOT fabricate quota hasData or trigger low-quota
  const ctxOnly = parseClaudeStatusData({
    model: { display_name: 'Claude Opus 4.6' },
    context_window: { remaining_percentage: 8, context_window_size: 200000 },
  }, nowMs, 20, nowMs);
  assert.equal(ctxOnly.hasData, false);
  assert.equal(ctxOnly.isLow, false);
  assert.equal(ctxOnly.compactText, '暂无数据');
  assert.deepEqual(ctxOnly.contextWindow, { remainingPct: 8, usedPct: 92, size: 200000 });
  assert.equal(ctxOnly.diagnostics.code, 'no_rate_limits');

  // 2) Out-of-range invalid percentages are rejected rather than clamped to fake 0/100
  const invalid = parseClaudeStatusData({
    rate_limits: {
      five_hour: { used_percentage: 180, resets_at: 1800010000 },
      seven_day: { remaining_percentage: -20, resets_at: 1800050000 },
    },
  }, nowMs, 20, nowMs);
  assert.equal(invalid.hasData, false);
  assert.equal(invalid.windows.length, 0);

  // 3) Conflicting remaining_percentage & used_percentage records warning
  const conflict = parseClaudeStatusData({
    rate_limits: {
      five_hour: { remaining_percentage: 70, used_percentage: 50, resets_at: 1800010000 },
    },
  }, nowMs, 20, nowMs);
  assert.equal(conflict.hasData, true);
  assert.equal(conflict.windows[0].remainingPct, 70);
  assert.ok(conflict.diagnostics && conflict.diagnostics.warnings.length > 0);

  // 4) Expired window (resets_at <= now) sets expired=true, status='expired', and isLow=false
  const expired = parseClaudeStatusData({
    rate_limits: {
      five_hour: { used_percentage: 95, resets_at: 1799990000 },
    },
  }, nowMs, 20, nowMs);
  assert.equal(expired.hasData, true);
  assert.equal(expired.status, 'expired');
  assert.equal(expired.windows[0].expired, true);
  assert.equal(expired.isLow, false, 'Expired window must NOT mark isLow');
  assert.equal(expired.compactText, '5 小时待刷新');
});

test('Codex parser handles token_count rate_limits (primary/secondary, window_minutes, plan_type, credits, model, context)', () => {
  const nowMs = 1796290000 * 1000;
  const ev = {
    timestamp: '2026-12-03T09:43:58.254Z',
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        model_context_window: 258400,
        last_token_usage: { total_tokens: 51680 },
      },
      rate_limits: {
        limit_id: 'codex',
        primary: { used_percent: 6, window_minutes: 300, resets_at: 1796301560 },
        secondary: { used_percent: 1, window_minutes: 10080, resets_at: 1796888360 },
        credits: { has_credits: false, unlimited: false, balance: null },
        plan_type: 'team',
      },
    },
  };
  const snap = parseCodexRateLimitsEvent(ev, 'gpt-6.2-sol', nowMs, 20, nowMs);
  assert.equal(snap.source, 'codex');
  assert.equal(snap.sourceLabel, 'Codex CLI');
  assert.equal(snap.hasData, true);
  assert.equal(snap.status, 'ok');
  assert.equal(snap.model, 'gpt-6.2-sol');
  assert.equal(snap.planType, 'Team');
  assert.equal(snap.compactText, '5 小时剩 94%');
  assert.equal(snap.windows.length, 2);
  assert.equal(snap.windows[0].windowMinutes, 300);
  assert.equal(snap.windows[0].remainingPct, 94);
  assert.equal(snap.windows[1].windowMinutes, 10080);
  assert.equal(snap.windows[1].remainingPct, 99);
  assert.deepEqual(snap.contextWindow, { remainingPct: 80, usedPct: 20, size: 258400 });
});

test('Codex incremental tail-reader handles append, split UTF-8 lines, truncation, rotation and large-file tailing', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'macdesk-codex-tail-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const dayDir = path.join(tmpDir, '2026', '12', '06');
  fs.mkdirSync(dayDir, { recursive: true });
  const sessFile = path.join(dayDir, 'rollout-2026-12-06T09-00-00-test.jsonl');

  const nowMs = 1796500000 * 1000;
  const src = createCodexSource({ codexSessionsDir: tmpDir, now: () => nowMs });

  // Write >320KB padding + real rate_limits event at tail (verifies tail-only read >256KB works!)
  const padLine = JSON.stringify({ type: 'noop', payload: { text: 'x'.repeat(1000) } }) + '\n';
  fs.writeFileSync(sessFile, padLine.repeat(340), 'utf8');
  fs.appendFileSync(sessFile, JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-6.2-sol' } }) + '\n', 'utf8');
  fs.appendFileSync(sessFile, JSON.stringify({
    timestamp: nowMs,
    payload: {
      type: 'token_count',
      rate_limits: {
        primary: { used_percent: 25, window_minutes: 300, resets_at: 1796510000 },
      },
    },
  }) + '\n', 'utf8');

  const s1 = src.poll({ lowThreshold: 20 }, false);
  assert.equal(s1.hasData, true);
  assert.equal(s1.compactText, '5 小时剩 75%');
  assert.equal(s1.model, 'gpt-6.2-sol');

  // Append a JSONL line split mid-UTF-8 multibyte Chinese character across two writes
  const line2 = JSON.stringify({
    timestamp: nowMs + 5000,
    payload: {
      type: 'token_count',
      note: '中文增量切分测试',
      rate_limits: {
        primary: { used_percent: 42, window_minutes: 300, resets_at: 1796510000 },
      },
    },
  }) + '\n';
  const rawBuf = Buffer.from(line2, 'utf8');
  const splitAt = line2.indexOf('增量') + 4; // intentionally inside UTF-8 multibyte sequence
  fs.appendFileSync(sessFile, rawBuf.subarray(0, splitAt));
  // Malformed partial append must preserve last-good snapshot (75%)
  const sMid = src.poll({ lowThreshold: 20 }, false);
  assert.equal(sMid.compactText, '5 小时剩 75%');

  fs.appendFileSync(sessFile, rawBuf.subarray(splitAt));
  const s2 = src.poll({ lowThreshold: 20 }, false);
  assert.equal(s2.compactText, '5 小时剩 58%');

  // Truncate file to smaller size -> cursor resets cleanly and reads new event
  fs.writeFileSync(sessFile, JSON.stringify({
    timestamp: nowMs + 9000,
    payload: {
      type: 'token_count',
      rate_limits: {
        primary: { used_percent: 10, window_minutes: 300, resets_at: 1796520000 },
      },
    },
  }) + '\n', 'utf8');
  const s3 = src.poll({ lowThreshold: 20 }, false);
  assert.equal(s3.compactText, '5 小时剩 90%');
});

test('Claude non-destructive tee wrapper preserves ccline stdout/stderr/exitCode, mirrors UTF-8 JSON, and handles uninstall/conflict', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'macdesk-claude-tee-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  // Create a mock existing ccline script that echoes UTF-8 stdout, stderr and custom exit code 0
  const mockCcline = path.join(tmpDir, 'mock-ccline.js');
  fs.writeFileSync(mockCcline, `
    const chunks = [];
    process.stdin.on('data', c => chunks.push(c));
    process.stdin.on('end', () => {
      const obj = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      process.stdout.write('CCLINE_OK:' + obj.model.display_name + '\\n');
      process.stderr.write('CCLINE_ERR_OK\\n');
      process.exit(0);
    });
  `, 'utf8');

  const origCmd = `"${process.execPath.replace(/\\/g, '/')}" "${mockCcline.replace(/\\/g, '/')}"`;
  const settingsPath = path.join(tmpDir, 'settings.json');
  fs.writeFileSync(settingsPath, JSON.stringify({
    theme: 'dark',
    statusLine: { type: 'command', command: origCmd, padding: 0 },
  }, null, 2), 'utf8');

  // 1) Install idempotently (calling twice must NOT nest wrappers)
  const r1 = claudeTee.installClaudeTee({ claudeDir: tmpDir, nodeBin: process.execPath });
  assert.equal(r1.ok, true);
  assert.equal(r1.status.installed, true);
  const r2 = claudeTee.installClaudeTee({ claudeDir: tmpDir, nodeBin: process.execPath });
  assert.equal(r2.ok, true);
  assert.equal(r2.alreadyWrapped, true);

  // Verify non-statusLine keys (theme) and padding:0 were preserved
  const wrappedSettings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  assert.equal(wrappedSettings.theme, 'dark');
  assert.equal(wrappedSettings.statusLine.padding, 0);
  assert.ok(wrappedSettings.statusLine.command.includes('macdesk-statusline-tee.js'));

  // 2) Execute the REAL generated tee wrapper script with UTF-8 Chinese payload
  const samplePayload = JSON.stringify({
    model: { display_name: 'Opus 中文测试 4.6' },
    rate_limits: { five_hour: { used_percentage: 33, resets_at: 1800000000 } },
  });
  const run = spawnSync(process.execPath, [path.join(tmpDir, claudeTee.TEE_FILENAME)], {
    input: Buffer.from(samplePayload, 'utf8'),
    encoding: 'utf8',
    windowsHide: true,
    timeout: 8000,
  });
  assert.equal(run.status, 0);
  assert.equal(run.stdout.trim(), 'CCLINE_OK:Opus 中文测试 4.6', 'Original ccline stdout must pass through untouched');
  assert.equal(run.stderr.trim(), 'CCLINE_ERR_OK', 'Original ccline stderr must pass through untouched');

  // Verify mirrored JSON file was atomically written with intact UTF-8
  const mirrored = JSON.parse(fs.readFileSync(path.join(tmpDir, claudeTee.OUTPUT_FILENAME), 'utf8'));
  assert.equal(mirrored.model.display_name, 'Opus 中文测试 4.6');
  assert.equal(mirrored.rate_limits.five_hour.used_percentage, 33);

  // 3) Simulate external user modification -> uninstall MUST detect conflict and NOT clobber
  fs.writeFileSync(settingsPath, JSON.stringify({
    theme: 'dark',
    statusLine: { type: 'command', command: 'my-custom-tool' },
  }, null, 2), 'utf8');
  const conflictRes = claudeTee.uninstallClaudeTee({ claudeDir: tmpDir });
  assert.equal(conflictRes.ok, false);
  assert.equal(conflictRes.conflict, true);
  assert.equal(JSON.parse(fs.readFileSync(settingsPath, 'utf8')).statusLine.command, 'my-custom-tool');

  // 4) Force restore recovers exact original ccline statusLine
  const restRes = claudeTee.restoreClaudeStatusLine({ claudeDir: tmpDir });
  assert.equal(restRes.ok, true);
  assert.equal(restRes.restoredOriginal, true);
  const restored = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  assert.equal(restored.statusLine.command, origCmd);
  assert.equal(restored.statusLine.padding, 0);
});

test('Multi-source coordinator (auto/codex/claude), expired non-alerting, cross-restart alert dedup & last-good preservation', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'macdesk-aiq-multi-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const userDataDir = path.join(tmpDir, 'userdata');
  const claudeFile = path.join(tmpDir, 'claude.json');
  const codexRoot = path.join(tmpDir, 'codex-sessions');
  const codexDay = path.join(codexRoot, '2026', '12', '06');
  fs.mkdirSync(codexDay, { recursive: true });
  fs.mkdirSync(userDataDir, { recursive: true });

  const nowMs = 1800000000 * 1000;
  const futureReset = 1800018000;
  const expiredReset = 1799990000; // expired 10,000s ago

  // Write Codex session with low active quota (15% remaining)
  const codexFile = path.join(codexDay, 'rollout-2026-12-06T09-00-00.jsonl');
  fs.writeFileSync(codexFile, JSON.stringify({
    timestamp: nowMs - 2000,
    payload: {
      type: 'token_count',
      rate_limits: {
        primary: { used_percent: 85, window_minutes: 300, resets_at: futureReset },
      },
    },
  }) + '\n', 'utf8');

  // Write Claude file with an EXPIRED low quota (5% remaining, past resets_at)
  fs.writeFileSync(claudeFile, JSON.stringify({
    updated_at: nowMs - 1000,
    rate_limits: {
      five_hour: { used_percentage: 95, resets_at: expiredReset },
    },
  }), 'utf8');

  const alerts1 = [];
  const t1 = aiQuota.createAiQuotaTracker({
    userDataDir,
    defaultPaths: [claudeFile],
    codexSessionsDir: codexRoot,
    now: () => nowMs,
    pollIntervalMs: 60000,
    onLowQuota: (a) => alerts1.push(a),
  });
  t.after(() => t1.stop());

  // 1) In `auto` mode, active Codex wins over expired Claude; fires low-quota alert ONCE
  const sAuto = t1.configure(true, { source: 'auto', lowAlert: true, lowThreshold: 20 });
  assert.equal(sAuto.source, 'codex');
  assert.equal(sAuto.compactText, '5 小时剩 15%');
  assert.equal(alerts1.length, 1);
  assert.equal(alerts1[0].source, 'codex');

  // 2) Switching to `claude-code` with expired window (5% remaining) MUST NOT fire alert even across repeated polls!
  const sClaude = t1.configure(true, { source: 'claude-code', lowAlert: true, lowThreshold: 20 });
  assert.equal(sClaude.source, 'claude-code');
  assert.equal(sClaude.status, 'expired');
  t1.poll(true);
  t1.poll(true);
  assert.equal(alerts1.length, 1, 'Expired window must NEVER trigger repeated low-quota alerts');

  // 3) Transient half-written JSON preserves last-good Claude snapshot instead of wiping to empty
  fs.writeFileSync(claudeFile, '{"rate_limits": {"five_hour": ', 'utf8');
  const sRetry = t1.poll(false);
  assert.equal(sRetry.hasData, true, 'Half-written file must preserve last-good snapshot');
  assert.equal(sRetry.diagnostics.code, 'parse_retry');
  t1.stop();

  // 4) Simulate full app restart (new tracker instance, same userDataDir): MUST NOT re-alert same Codex reset window!
  const alerts2 = [];
  const t2 = aiQuota.createAiQuotaTracker({
    userDataDir,
    defaultPaths: [claudeFile],
    codexSessionsDir: codexRoot,
    now: () => nowMs,
    pollIntervalMs: 60000,
    onLowQuota: (a) => alerts2.push(a),
  });
  t.after(() => t2.stop());
  const sRestart = t2.configure(true, { source: 'codex', lowAlert: true, lowThreshold: 20 });
  assert.equal(sRestart.source, 'codex');
  assert.equal(alerts2.length, 0, 'Persistent alert store must deduplicate same reset window across restart');
});

test('Real src/config.js loads fresh defaults, migrates legacy v1 configs cleanly, and preserves island.ai.source', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'macdesk-real-cfg-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  // 1) Fresh config defaults: AI quota OFF, source='auto'
  const freshDir = path.join(tmpDir, 'fresh');
  fs.mkdirSync(freshDir, { recursive: true });
  const freshCfg = configMod.load(freshDir);
  assert.equal(freshCfg.version, 2);
  assert.equal(freshCfg.island.modules.aiQuota.enabled, false);
  assert.equal(freshCfg.island.ai.source, 'auto');

  // 2) Legacy v1 config with custom Claude statusFile preserves 'claude-code' on migration
  const v1Dir = path.join(tmpDir, 'legacy-v1');
  fs.mkdirSync(v1Dir, { recursive: true });
  fs.writeFileSync(path.join(v1Dir, 'config.json'), JSON.stringify({
    version: 1,
    island: {
      ai: { statusFile: 'C:\\custom\\status.json', lowThreshold: 15 },
    },
  }), 'utf8');
  const migrated = configMod.load(v1Dir);
  assert.equal(migrated.version, 2);
  assert.equal(migrated.island.ai.source, 'claude-code');
  assert.equal(migrated.island.ai.lowThreshold, 15);

  // 3) Switching source to 'codex', saving atomically, and reloading preserves 'codex'
  configMod.set('island.ai.source', 'codex');
  configMod.save(true);
  const reloaded = configMod.load(v1Dir);
  assert.equal(reloaded.island.ai.source, 'codex');
  assert.equal(islandModel.normalizeIslandConfig(reloaded.island).ai.source, 'codex');

  // 4) New top-level aiQuota component defaults + legacy migration keeps island aiQuota disabled
  assert.equal(freshCfg.aiQuota.enabled, true);
  assert.equal(freshCfg.aiQuota.showInMenuBar, true);
  assert.equal(freshCfg.aiQuota.showUsedPct, true);
  assert.equal(freshCfg.notifications.suppressNativeToast, true);
  assert.equal(migrated.aiQuota.statusFile, 'C:\\custom\\status.json');
  assert.equal(migrated.aiQuota.lowThreshold, 15);
  assert.equal(migrated.island.modules.aiQuota.enabled, false);
});

test('Relay balance fetcher supports New API Key, Token+UID, unlimited keys, OpenAI billing & multi-provider menuBarItems', async (t) => {
  const http = require('http');
  const relaySrc = require('../src/ai-quota/relay-source');

  const server = http.createServer((req, res) => {
    const auth = req.headers.authorization || '';
    const uid = req.headers['new-api-user'] || '';
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/usage/token' && auth === 'Bearer sk-6688') {
      // 3.21 USD equivalent in 500000-quota units
      res.end(JSON.stringify({
        code: true,
        data: { total_granted: 1605000, total_used: 0, total_available: 1605000, unlimited_quota: false },
      }));
      return;
    }
    if (req.url === '/api/usage/token' && auth === 'Bearer sk-wetoken') {
      res.end(JSON.stringify({
        code: true,
        data: { total_granted: 5005000, total_used: 10000, total_available: 4995000, unlimited_quota: true },
      }));
      return;
    }
    if (req.url === '/api/user/self' && auth === 'Bearer tok-self' && uid === '42') {
      res.end(JSON.stringify({
        success: true,
        data: { quota: 4500000, used_quota: 500000 },
      }));
      return;
    }
    if (req.url === '/v1/dashboard/billing/subscription' && auth === 'Bearer sk-oai') {
      res.end(JSON.stringify({ hard_limit_usd: 20 }));
      return;
    }
    if (req.url.startsWith('/v1/dashboard/billing/usage') && auth === 'Bearer sk-oai') {
      res.end(JSON.stringify({ total_usage: 750 })); // 750 cents = $7.50
      return;
    }
    res.statusCode = 401;
    res.end(JSON.stringify({ message: 'unauthorized' }));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  // 1) New API Key with low balance alert (< 5)
  const r1 = await relaySrc.fetchRelayBalance({
    id: 'r1', name: '6688', type: 'new-api-key', baseUrl, token: 'sk-6688', currency: '¥', lowThreshold: 5,
  });
  assert.equal(r1.status, 'ok');
  assert.equal(r1.formattedBalance, '¥3.21');
  assert.equal(r1.isLow, true);

  // 2) Unlimited key (not flagged low)
  const r2 = await relaySrc.fetchRelayBalance({
    id: 'r2', name: 'wetoken', type: 'new-api-key', baseUrl, token: 'sk-wetoken', currency: '$', lowThreshold: 5,
  });
  assert.equal(r2.status, 'ok');
  assert.equal(r2.unlimited, true);
  assert.equal(r2.formattedBalance, '$9.99');
  assert.equal(r2.formattedUsed, '$0.02');
  assert.equal(r2.formattedTotal, '$10.01');
  assert.equal(r2.keyNote, 'Key: 无限额度 (已用 $0.02)');
  assert.equal(r2.isLow, false);

  // 3) Access Token + User ID (/api/user/self)
  const r3 = await relaySrc.fetchRelayBalance({
    id: 'r3', name: 'self-site', type: 'new-api-token', baseUrl, token: 'tok-self', userId: '42', currency: '$', lowThreshold: 5,
  });
  assert.equal(r3.status, 'ok');
  assert.equal(r3.formattedBalance, '$9.00');
  assert.equal(r3.formattedUsed, '$1.00');

  // 4) OpenAI Billing fallback
  const r4 = await relaySrc.fetchRelayBalance({
    id: 'r4', name: 'oai-relay', type: 'openai-billing', baseUrl, token: 'sk-oai', currency: '$', lowThreshold: 5,
  });
  assert.equal(r4.status, 'ok');
  assert.equal(r4.formattedBalance, '$12.50');
  assert.equal(r4.formattedUsed, '$7.50');

  // 5) Multi-provider tracker builds menuBarItems & deduplicates low-balance relay alerts
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'macdesk-aiq-multi-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const alerts = [];
  const tracker = aiQuota.createAiQuotaTracker({
    userDataDir: tmpDir,
    defaultPaths: [],
    codexSessionsDir: path.join(tmpDir, 'empty-codex'),
    pollIntervalMs: 60000,
    onLowQuota: (a) => alerts.push(a),
  });
  t.after(() => tracker.stop());

  tracker.configure(true, {
    source: 'auto',
    showUsedPct: true,
    lowAlert: true,
    lowThreshold: 20,
    relays: [
      { id: 'r1', name: '6688', type: 'new-api-key', baseUrl, token: 'sk-6688', currency: '¥', lowThreshold: 5, showInMenuBar: true },
      { id: 'r2', name: 'wetoken', type: 'new-api-key', baseUrl, token: 'sk-wetoken', currency: '$', lowThreshold: 5, showInMenuBar: true },
    ],
  });
  const snap = await tracker.pollAllAsync(true);
  assert.equal(snap.hasData, true);
  assert.equal(snap.providers.relays.length, 2);
  assert.equal(snap.menuBarItems.length, 2);
  assert.equal(snap.menuBarItems[0].text, '6688 ¥3.21');
  assert.equal(snap.menuBarItems[0].isLow, true);
  assert.equal(snap.menuBarItems[1].text, 'wetoken $9.99');
  assert.equal(snap.menuBarItems[1].isLow, false);
  assert.equal(alerts.length, 1, 'Low-balance relay triggers one alert');

  // Repeat poll should deduplicate the same low-balance alert
  await tracker.pollAllAsync(true);
  assert.equal(alerts.length, 1, 'Low-balance relay alert must be deduplicated');
});

test('Async Codex & Claude polling uses fs.promises, caches directory scans, and detects new session rotation immediately', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'macdesk-aiq-async-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const dayDir = path.join(tmpDir, 'codex', '2026', '12', '06');
  fs.mkdirSync(dayDir, { recursive: true });
  const file1 = path.join(dayDir, 'rollout-2026-12-06T10-00-00-a.jsonl');
  const claudeFile = path.join(tmpDir, 'claude.json');
  const nowMs = 1800000000 * 1000;

  fs.writeFileSync(file1, JSON.stringify({
    timestamp: nowMs - 2000,
    payload: {
      type: 'token_count',
      rate_limits: { primary: { used_percent: 30, window_minutes: 300, resets_at: 1800018000 } },
    },
  }) + '\n', 'utf8');
  fs.writeFileSync(claudeFile, JSON.stringify({
    updated_at: nowMs - 1000,
    rate_limits: { five_hour: { used_percentage: 20, resets_at: 1800018000 } },
  }), 'utf8');

  let asyncReaddirCalls = 0;
  let syncCalls = 0;
  const trackedFs = {
    readdirSync: (...a) => { syncCalls++; return fs.readdirSync(...a); },
    statSync: (...a) => { syncCalls++; return fs.statSync(...a); },
    openSync: (...a) => { syncCalls++; return fs.openSync(...a); },
    readSync: (...a) => { syncCalls++; return fs.readSync(...a); },
    closeSync: (...a) => { syncCalls++; return fs.closeSync(...a); },
    readFileSync: (...a) => { syncCalls++; return fs.readFileSync(...a); },
    promises: {
      readdir: (...a) => { asyncReaddirCalls++; return fs.promises.readdir(...a); },
      stat: (...a) => fs.promises.stat(...a),
      open: (...a) => fs.promises.open(...a),
      readFile: (...a) => fs.promises.readFile(...a),
    },
  };

  let curNow = nowMs;
  const codexSrc = createCodexSource({
    fs: trackedFs,
    codexSessionsDir: path.join(tmpDir, 'codex'),
    now: () => curNow,
    dirScanTtlMs: 30000,
  });

  // First async poll discovers directory via fs.promises (0 sync fs calls!)
  const c1 = await codexSrc.pollAsync({ lowThreshold: 20 }, false);
  assert.equal(c1.hasData, true);
  assert.equal(c1.compactText, '5 小时剩 70%');
  assert.equal(syncCalls, 0, 'pollAsync must perform zero synchronous fs calls');
  const firstScanReaddirs = asyncReaddirCalls;
  assert.ok(firstScanReaddirs >= 4);

  // Second async poll within 30s TTL reuses candidate cache -> ZERO readdir calls!
  curNow += 5000;
  fs.appendFileSync(file1, JSON.stringify({
    timestamp: curNow,
    payload: {
      type: 'token_count',
      rate_limits: { primary: { used_percent: 45, window_minutes: 300, resets_at: 1800018000 } },
    },
  }) + '\n', 'utf8');
  const c2 = await codexSrc.pollAsync({ lowThreshold: 20 }, false);
  assert.equal(c2.compactText, '5 小时剩 55%');
  assert.equal(asyncReaddirCalls, firstScanReaddirs, 'warm pollAsync within TTL should reuse candidate cache without readdir');
  assert.equal(syncCalls, 0);

  // Creating a brand-new session file in today's folder updates dayDir mtime -> triggers immediate rotation!
  curNow += 5000;
  const file2 = path.join(dayDir, 'rollout-2026-12-06T10-05-00-b.jsonl');
  fs.writeFileSync(file2, JSON.stringify({
    timestamp: curNow + 1000,
    payload: {
      type: 'token_count',
      rate_limits: { primary: { used_percent: 12, window_minutes: 300, resets_at: 1800018000 } },
    },
  }) + '\n', 'utf8');
  // Touch dayDir mtime forward by 2s so fast filesystems with coarse mtime granularity deterministically reflect rotation
  const bump = new Date(Date.now() + 2000);
  fs.utimesSync(dayDir, bump, bump);
  const c3 = await codexSrc.pollAsync({ lowThreshold: 20 }, false);
  assert.equal(c3.compactText, '5 小时剩 88%');
  assert.ok(asyncReaddirCalls > firstScanReaddirs, 'new session file in latest day dir must invalidate candidate cache');
  assert.equal(syncCalls, 0);

  // Full tracker pollLocalAsync runs both Claude & Codex asynchronously
  const tracker = aiQuota.createAiQuotaTracker({
    userDataDir: path.join(tmpDir, 'ud'),
    defaultPaths: [claudeFile],
    codexSessionsDir: path.join(tmpDir, 'codex'),
    now: () => curNow,
    pollIntervalMs: 60000,
  });
  t.after(() => tracker.stop());
  tracker.configure(true, { source: 'auto' });
  const snap = await tracker.pollLocalAsync(true);
  assert.equal(snap.hasData, true);
  assert.equal(snap.providers.claude.hasData, true);
  assert.equal(snap.providers.codex.hasData, true);
});

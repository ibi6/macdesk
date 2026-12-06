'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const islandModel = require('../src/island-model');
const { createAiQuotaTracker, parseClaudeStatusData } = require('../src/ai-quota');
const lunar = require('../ui/shared/lunar');

// Mirror config.js mergeDefaults behavior without requiring Electron `app`
function deepMerge(base, over) {
  if (Array.isArray(base) || typeof base !== 'object' || base === null) return over === undefined ? base : over;
  const out = { ...base };
  for (const k of Object.keys(over || {})) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    out[k] = (k in base) && base[k] && typeof base[k] === 'object' && !Array.isArray(base[k])
      ? deepMerge(base[k], over[k]) : over[k];
  }
  return out;
}

const DEFAULT_CONFIG_SLICE = {
  launchpad: { hotkey: 'Alt+F1', hideAppNames: false },
  calendar: { showLunar: false },
  notifications: { enabled: true, dnd: false, islandAlert: true },
  island: islandModel.normalizeIslandConfig({}),
};

test('defaults & v1.0.0 upgrade preserve existing desktop while defaulting AI quota, important dot, lunar & hideAppNames OFF', () => {
  const legacyV1Config = {
    launchpad: { hotkey: 'Alt+L' },
    notifications: { enabled: true, dnd: false, islandAlert: false },
    island: { enabled: true, placement: 'notch', takeoverOsd: true, note: 'keep my note' },
  };
  const upgraded = deepMerge(DEFAULT_CONFIG_SLICE, legacyV1Config);
  const ic = islandModel.normalizeIslandConfig(upgraded.island);

  // Preserved user settings
  assert.equal(upgraded.launchpad.hotkey, 'Alt+L');
  assert.equal(upgraded.notifications.islandAlert, false);
  assert.equal(ic.placement, 'notch');
  assert.equal(ic.note, 'keep my note');

  // New features default OFF and non-intrusive
  assert.equal(ic.modules.aiQuota.enabled, false);
  assert.equal(ic.importantDot.enabled, false);
  assert.equal(upgraded.calendar.showLunar, false);
  assert.equal(upgraded.launchpad.hideAppNames, false);

  // Screen switch lives in Quick tab (expanded-only by default, does not occupy collapsed pill)
  assert.equal(ic.modules.quick.enabled, true);
  assert.equal(ic.modules.quick.display, 'expanded');
  assert.ok(islandModel.getVisibleQuickActions(ic).includes('screenSwitch'));
});

test('module priority order & display mode: timer above media shows countdown then falls back to song title when timer ends', () => {
  const ic = islandModel.normalizeIslandConfig({
    order: ['timer', 'media', 'notif', 'shelf', 'note', 'aiQuota', 'quick'],
    modules: {
      media: { enabled: true, display: 'compact' },
      timer: { enabled: true, display: 'compact' },
    },
  });

  const playingMedia = { active: true, playing: true, title: '晴天' };

  // Both playing and timer running -> timer wins by priority order
  const whileTiming = islandModel.resolveCompactSlot(ic, {
    media: playingMedia,
    timer: { running: true, remaining: 1495, mode: 'focus' },
  });
  assert.equal(whileTiming.slot, 'timer');

  // Timer ends -> returns cleanly to media song title
  const afterTimer = islandModel.resolveCompactSlot(ic, {
    media: playingMedia,
    timer: { running: false, remaining: 0, mode: 'focus' },
  });
  assert.equal(afterTimer.slot, 'media');

  // Setting media display = expanded keeps Media tab visible, never shows song on collapsed pill
  ic.modules.media.display = 'expanded';
  const expandedOnly = islandModel.resolveCompactSlot(ic, {
    media: playingMedia,
    timer: { running: false, remaining: 0, mode: 'focus' },
  });
  assert.equal(expandedOnly.slot, 'idle');
  assert.ok(islandModel.getVisibleTabs(ic).some((t) => t.id === 'media'));
});

test('all modules off collapses entire Island when collapseWhenAllOff is enabled', () => {
  const allOff = {
    enabled: true,
    collapseWhenAllOff: true,
    modules: {
      media: { enabled: false, display: 'compact' },
      timer: { enabled: false, display: 'compact' },
      notif: { enabled: false, display: 'compact' },
      shelf: { enabled: false, display: 'expanded' },
      note: { enabled: false, display: 'expanded' },
      aiQuota: { enabled: false, display: 'compact' },
      quick: { enabled: false, display: 'expanded' },
    },
  };
  assert.equal(islandModel.areAllModulesOff(allOff), true);
  assert.equal(islandModel.isIslandVisibleByConfig(allOff), false);
  assert.deepEqual(islandModel.getVisibleTabs(allOff), []);

  // If user explicitly disables collapseWhenAllOff, idle pill remains visible
  assert.equal(islandModel.isIslandVisibleByConfig({ ...allOff, collapseWhenAllOff: false }), true);
});

test('AI quota tracker: disabled performs 0 file reads; Claude Code JSON parses cleanly; low-quota alert fires once per window', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'macdesk-aiq-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const statusFile = path.join(tmpDir, 'claude-statusline.json');

  let readCalls = 0;
  let statCalls = 0;
  const wrappedFs = {
    statSync: (p) => { statCalls++; return fs.statSync(p); },
    readFileSync: (p, enc) => { readCalls++; return fs.readFileSync(p, enc); },
  };

  const alerts = [];
  const tracker = createAiQuotaTracker({
    fs: wrappedFs,
    defaultPaths: [statusFile],
    pollIntervalMs: 60000,
    onLowQuota: (a) => alerts.push(a),
  });
  t.after(() => tracker.stop());

  // 1) Disabled: 0 fs calls, ingest ignored
  tracker.configure(false, { statusFile, lowAlert: true, lowThreshold: 20 });
  tracker.poll(true);
  assert.equal(tracker.ingest({ rate_limits: { five_hour: { used_percentage: 90, resets_at: 1800000000 } } }), null);
  assert.equal(statCalls, 0);
  assert.equal(readCalls, 0);
  assert.equal(tracker.getSnapshot().compactText, '暂无数据');

  // 2) Enabled with missing file -> shows "暂无数据"
  tracker.configure(true, { statusFile, lowAlert: true, lowThreshold: 20 });
  assert.equal(tracker.getSnapshot().hasData, false);
  assert.equal(tracker.getSnapshot().compactText, '暂无数据');
  assert.equal(alerts.length, 0);

  // 3) Write valid Claude Code statusline JSON (68% used -> 32% remaining)
  fs.writeFileSync(statusFile, JSON.stringify({
    model: { id: 'claude-opus-4-6', display_name: 'Opus 4.6' },
    rate_limits: {
      five_hour: { used_percentage: 68, resets_at: 1800000000 },
      seven_day: { used_percentage: 40, resets_at: 1800500000 },
    },
  }), 'utf8');
  const s1 = tracker.poll(true);
  assert.equal(s1.hasData, true);
  assert.equal(s1.compactText, '5 小时剩 32%');
  assert.equal(s1.model, 'Opus 4.6');
  assert.equal(s1.windows.length, 2);
  assert.equal(s1.windows[0].resetsAtMs, 1800000000 * 1000);
  assert.equal(alerts.length, 0);

  // 4) Drop below threshold (18% remaining) -> alerts ONCE
  fs.writeFileSync(statusFile, JSON.stringify({
    rate_limits: {
      five_hour: { used_percentage: 82, resets_at: 1800000000 },
    },
  }), 'utf8');
  tracker.poll(true);
  assert.equal(tracker.getSnapshot().compactText, '5 小时剩 18%');
  assert.equal(alerts.length, 1);

  // 5) Further drop inside SAME reset window (10% remaining) -> MUST NOT alert a second time
  fs.writeFileSync(statusFile, JSON.stringify({
    rate_limits: {
      five_hour: { used_percentage: 90, resets_at: 1800000000 },
    },
  }), 'utf8');
  tracker.poll(true);
  assert.equal(tracker.getSnapshot().compactText, '5 小时剩 10%');
  assert.equal(alerts.length, 1);

  // 6) Next reset window (new resets_at) dropping low -> alerts ONCE for the new window
  fs.writeFileSync(statusFile, JSON.stringify({
    rate_limits: {
      five_hour: { used_percentage: 85, resets_at: 1800018000 },
    },
  }), 'utf8');
  tracker.poll(true);
  assert.equal(alerts.length, 2);

  // 7) Disabling lowAlert suppresses alerts even on a brand new low window
  tracker.configure(true, { statusFile, lowAlert: false, lowThreshold: 20 });
  fs.writeFileSync(statusFile, JSON.stringify({
    rate_limits: {
      five_hour: { used_percentage: 95, resets_at: 1800036000 },
    },
  }), 'utf8');
  tracker.poll(true);
  assert.equal(alerts.length, 2);

  // 8) Turning OFF AI quota immediately stops reads
  tracker.configure(false, { statusFile, lowAlert: true, lowThreshold: 20 });
  const statBefore = statCalls;
  const readBefore = readCalls;
  tracker.poll(true);
  assert.equal(statCalls, statBefore);
  assert.equal(readCalls, readBefore);
});

test('important message persistent dot tracks selected apps alongside media/timer, hides in DND, and clears on open', () => {
  const tracker = islandModel.createImportantDotTracker();
  const ic = islandModel.normalizeIslandConfig({
    importantDot: { enabled: true, apps: ['微信', '飞书'] },
  });

  // Unselected app does NOT light the dot
  tracker.recordNewItems([{ id: '1', app: 'Microsoft Edge', title: 'Download complete' }], ic, false);
  assert.equal(tracker.getState(ic, false).active, false);

  // Selected app (WeChat) lights the dot
  tracker.recordNewItems([{ id: '2', app: 'WeChat', title: '小明：发你文件了' }], ic, false);
  const st = tracker.getState(ic, false);
  assert.equal(st.active, true);
  assert.equal(st.count, 1);

  // Media still displays normally on compact Island while dot is active
  const slot = islandModel.resolveCompactSlot(ic, {
    media: { active: true, playing: true, title: '七里香' },
  });
  assert.equal(slot.slot, 'media');

  // DND hides the dot
  assert.equal(tracker.getState(ic, true).active, false);

  // Opening / viewing clears the dot
  tracker.clear();
  assert.equal(tracker.getState(ic, false).active, false);
});

test('acceptance personas A and B persist cleanly across simulated restart', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'macdesk-personas-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  // Persona A: AI & message dot OFF; only music, timer, and screen-switch kept
  const userAFile = path.join(tmpDir, 'user-a-config.json');
  const userACfg = deepMerge(DEFAULT_CONFIG_SLICE, {
    island: {
      enabled: true,
      notifBadge: false,
      importantDot: { enabled: false, apps: ['微信'] },
      order: ['timer', 'media', 'quick', 'notif', 'shelf', 'note', 'aiQuota'],
      modules: {
        media: { enabled: true, display: 'compact' },
        timer: { enabled: true, display: 'compact' },
        notif: { enabled: false, display: 'expanded' },
        shelf: { enabled: false, display: 'expanded' },
        note: { enabled: false, display: 'expanded' },
        aiQuota: { enabled: false, display: 'compact' },
        quick: { enabled: true, display: 'expanded' },
      },
      quickActions: {
        order: ['screenSwitch', 'lock', 'pad', 'color', 'awake', 'ns', 'dnd', 'desk', 'theme'],
        hidden: ['color', 'awake', 'ns', 'dnd', 'desk', 'theme', 'pad', 'lock'],
      },
    },
  });
  fs.writeFileSync(userAFile, JSON.stringify(userACfg, null, 2), 'utf8');

  // Simulate restart: reload from disk + mergeDefaults
  const reloadedA = deepMerge(DEFAULT_CONFIG_SLICE, JSON.parse(fs.readFileSync(userAFile, 'utf8')));
  const icA = islandModel.normalizeIslandConfig(reloadedA.island);
  assert.equal(icA.modules.aiQuota.enabled, false);
  assert.equal(icA.importantDot.enabled, false);
  assert.equal(icA.notifBadge, false);
  assert.deepEqual(islandModel.getVisibleTabs(icA), [
    { id: 'focus', label: '计时' },
    { id: 'media', label: '媒体' },
    { id: 'quick', label: '快捷' },
  ]);
  assert.deepEqual(islandModel.getVisibleQuickActions(icA), ['screenSwitch']);

  // Persona B: AI quota pinned to top, music hidden, single low-quota alert
  const userBFile = path.join(tmpDir, 'user-b-config.json');
  const userBCfg = deepMerge(DEFAULT_CONFIG_SLICE, {
    island: {
      enabled: true,
      order: ['aiQuota', 'timer', 'notif', 'shelf', 'note', 'quick', 'media'],
      modules: {
        media: { enabled: false, display: 'expanded' },
        aiQuota: { enabled: true, display: 'compact' },
      },
      ai: { source: 'claude-code', lowAlert: true, lowThreshold: 20 },
    },
  });
  fs.writeFileSync(userBFile, JSON.stringify(userBCfg, null, 2), 'utf8');

  const reloadedB = deepMerge(DEFAULT_CONFIG_SLICE, JSON.parse(fs.readFileSync(userBFile, 'utf8')));
  const icB = islandModel.normalizeIslandConfig(reloadedB.island);
  assert.equal(icB.modules.aiQuota.enabled, true);
  assert.equal(icB.modules.media.enabled, false);
  assert.equal(islandModel.getVisibleTabs(icB).some((tab) => tab.id === 'media'), false);
  assert.equal(islandModel.getVisibleTabs(icB)[0].id, 'ai');

  const aiSnap = parseClaudeStatusData({
    rate_limits: { five_hour: { used_percentage: 68, resets_at: 1800000000 } },
  });
  const slotB = islandModel.resolveCompactSlot(icB, {
    media: { active: true, playing: true, title: 'Should Not Show' },
    aiQuota: aiSnap,
  });
  assert.equal(slotB.slot, 'aiQuota');
  assert.equal(slotB.text, '5 小时剩 32%');
});

test('lunar calendar helper resolves festivals, leap months, and solar terms accurately', () => {
  const cny2026 = lunar.getLunarInfo(2026, 2, 17);
  assert.equal(cny2026.monthName, '正月');
  assert.equal(cny2026.dayText, '初一');
  assert.equal(cny2026.festival, '春节');
  assert.equal(cny2026.label, '春节');

  const eve2026 = lunar.getLunarInfo(2026, 2, 16);
  assert.equal(eve2026.festival, '除夕');
  assert.equal(eve2026.label, '除夕');

  const midAutumn2026 = lunar.getLunarInfo(2026, 9, 25);
  assert.equal(midAutumn2026.monthName, '八月');
  assert.equal(midAutumn2026.dayText, '十五');
  assert.equal(midAutumn2026.festival, '中秋');

  const leap2025 = lunar.getLunarInfo(2025, 7, 25);
  assert.equal(leap2025.isLeap, true);
  assert.equal(leap2025.monthName, '闰六月');
  assert.equal(leap2025.label, '闰六月');

  const qingming2026 = lunar.getLunarInfo(2026, 4, 5);
  assert.equal(qingming2026.solarTerm, '清明');
});

test('collapsed shelf slot honors lean shelfCount payload and importantDot tracker caps pending map at 50', () => {
  const ic = islandModel.normalizeIslandConfig({
    enabled: true,
    order: ['shelf', 'media', 'timer', 'notif', 'note', 'aiQuota', 'quick'],
    modules: {
      shelf: { enabled: true, display: 'compact' },
    },
    importantDot: { enabled: true, apps: ['微信'] },
  });

  // Collapsed Island payload omits full `shelf` array and sends only `shelfCount`
  const slot = islandModel.resolveCompactSlot(ic, { shelfCount: 3 });
  assert.equal(slot.slot, 'shelf');
  assert.equal(slot.count, 3);

  const zeroSlot = islandModel.resolveCompactSlot(ic, { shelfCount: 0 });
  assert.equal(zeroSlot.slot, 'idle');

  const tracker = islandModel.createImportantDotTracker();
  const batch = Array.from({ length: 65 }, (_, i) => ({
    id: `msg-${i + 1}`,
    app: '微信',
    title: `消息 ${i + 1}`,
    time: 1000 + i,
  }));
  tracker.recordNewItems(batch, ic, false);
  const st = tracker.getState(ic, false);
  assert.equal(st.active, true);
  assert.equal(st.count, 50, 'importantDot pending map must stay bounded at 50 entries');
  assert.equal(st.latest.id, 'msg-65');
});

test('AI quota tracker safely skips oversized (>512KB) statusline files without heap bloat', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'macdesk-ai-big-'));
  const bigFile = path.join(tmpDir, 'huge.json');
  fs.writeFileSync(bigFile, '{' + ' '.repeat(600 * 1024) + '}', 'utf8');
  let readCalled = 0;
  const fakeFs = {
    statSync: (p) => fs.statSync(p),
    readFileSync: (p, enc) => { readCalled++; return fs.readFileSync(p, enc); },
  };
  const tracker = createAiQuotaTracker({ fs: fakeFs, defaultPaths: [bigFile] });
  const snap = tracker.configure(true, { statusFile: bigFile });
  assert.equal(readCalled, 0, 'Must not read files exceeding 512KB safety cap');
  assert.equal(snap.hasData, false);
  tracker.stop();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

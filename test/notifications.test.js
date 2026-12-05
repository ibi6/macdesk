'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createNotificationReader, ensureSqlite } = require('../src/notifications');

const SQLITE_OPEN_READWRITE = 0x00000002;
const SQLITE_OPEN_CREATE = 0x00000004;

function msToFiletime(ms) {
  return String(BigInt(ms + 11644473600000) * 10000n);
}

function execSql(api, db, sqlText) {
  const rc = api.exec(db, sqlText, null, null, null);
  assert.equal(rc, 0, `SQLite exec failed (${rc}): ${sqlText}`);
}

function createMockWpnDb(dir) {
  const api = ensureSqlite();
  assert.ok(api, 'winsqlite3.dll should be available on Windows');
  const dbPath = path.join(dir, 'wpndatabase.db');
  const pDb = [null];
  const rc = api.open(dbPath, pDb, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE, null);
  assert.equal(rc, 0);
  try {
    execSql(api, pDb[0], `
      PRAGMA journal_mode=WAL;
      CREATE TABLE NotificationHandler (
        RecordId INTEGER PRIMARY KEY,
        PrimaryId TEXT
      );
      CREATE TABLE Notification (
        Id INTEGER PRIMARY KEY,
        HandlerId INTEGER,
        Type TEXT,
        Payload BLOB,
        ArrivalTime INTEGER
      );
      INSERT INTO NotificationHandler (RecordId, PrimaryId) VALUES
        (1, 'Tencent.WeChat'),
        (2, 'MSEdge');
    `);
    const t1 = msToFiletime(Date.now() - 60000);
    const t2 = msToFiletime(Date.now() - 30000);
    execSql(api, pDb[0], `
      INSERT INTO Notification (Id, HandlerId, Type, Payload, ArrivalTime) VALUES
        (101, 1, 'toast', '<toast><visual><binding template="ToastGeneric"><text>张三</text><text>今晚开会纪要发你了</text></binding></visual></toast>', ${t1}),
        (102, 2, 'toast', '<toast launch="https://example.com"><visual><binding template="ToastGeneric"><text>下载完成</text><text>MacDesk 更新包已就绪</text></binding></visual></toast>', ${t2});
    `);
  } finally {
    api.close(pDb[0]);
  }
  return dbPath;
}

function insertMockToast(dbPath, id, title, body) {
  const api = ensureSqlite();
  const pDb = [null];
  assert.equal(api.open(dbPath, pDb, SQLITE_OPEN_READWRITE, null), 0);
  try {
    const ft = msToFiletime(Date.now());
    execSql(api, pDb[0], `
      INSERT INTO Notification (Id, HandlerId, Type, Payload, ArrivalTime) VALUES
        (${id}, 1, 'toast', '<toast><visual><binding template="ToastGeneric"><text>${title}</text><text>${body}</text></binding></visual></toast>', ${ft});
    `);
  } finally {
    api.close(pDb[0]);
  }
  const bump = new Date(Date.now() + 2000);
  fs.utimesSync(dbPath, bump, bump);
}

test('notification sync switch covers all entry points and cleans up snapshots', async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'macdesk-notif-test-'));
  t.after(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  const wpnDbPath = createMockWpnDb(tmpRoot);
  const snapDir = path.join(tmpRoot, 'snap');

  // Simulate leftover snapshot files from a previous crashed session
  fs.mkdirSync(snapDir, { recursive: true });
  fs.writeFileSync(path.join(snapDir, 'wpn.db'), 'stale-preview-data');
  fs.writeFileSync(path.join(snapDir, 'wpn.db-wal'), 'stale-wal-preview');
  fs.writeFileSync(path.join(snapDir, 'wpn.db-shm'), 'stale-shm');

  let sourceReads = 0;
  let midReadHook = null;

  const reader = createNotificationReader({
    wpnDbPath,
    snapDir,
    enabled: false,
    onSourceRead: () => { sourceReads++; },
    onAfterCopy: async (snapBase) => {
      if (midReadHook) await midReadHook(snapBase);
    },
  });

  // Startup init purges leftover crash snapshots and respects enabled=false
  reader.init({ enabled: false });
  assert.equal(fs.existsSync(snapDir), false, 'init() must delete leftover snapshot directory from abnormal exit');

  // Scenario 1: Disabled -> restart (boot 1.8s warm-up pollAsync(true) + background poll)
  await reader.pollAsync(true);
  await reader.pollAsync(false);
  reader.poll(true);
  assert.equal(sourceReads, 0, 'Scenario 1 (restart while disabled): Windows WPN DB read count must be 0');
  assert.deepEqual(reader.getVisibleItems(), []);
  assert.equal(reader.getUnreadCount(), 0);
  assert.equal(fs.existsSync(snapDir), false);

  // Scenario 2: Disabled -> open notification panel & request notif:list
  const popPoll = await reader.pollAsync(true);
  const listPoll = await reader.pollAsync(true);
  assert.equal(sourceReads, 0, 'Scenario 2 (open panel while disabled): Windows WPN DB read count must be 0');
  assert.deepEqual(popPoll.items, []);
  assert.deepEqual(listPoll.items, []);
  assert.deepEqual(reader.getVisibleItems(), []);
  assert.equal(fs.existsSync(snapDir), false);

  // Scenario 3: Disabled mid-flight while reading
  reader.setEnabled(true);
  let sawSnapshotDuringRead = false;
  midReadHook = async (snapBase) => {
    sawSnapshotDuringRead = fs.existsSync(snapBase);
    // User turns off notification sync while snapshot copy/read is in flight
    reader.setEnabled(false);
  };
  const inFlightRes = await reader.pollAsync(true);
  midReadHook = null;

  assert.equal(sawSnapshotDuringRead, true, 'snapshot existed while read was in progress');
  assert.equal(reader.isEnabled(), false);
  assert.deepEqual(inFlightRes.items, [], 'Scenario 3: mid-flight read result must be discarded');
  assert.deepEqual(reader.getVisibleItems(), [], 'Scenario 3: panel items must stay empty');
  assert.equal(reader.getUnreadCount(), 0, 'Scenario 3: unread count must stay 0');
  assert.equal(fs.existsSync(snapDir), false, 'Scenario 3: temporary snapshot files must be removed');

  // Scenario 4: Re-enabling notification sync resumes normal reading & cleans up snapshot after each query
  reader.setEnabled(true);
  const syncRes = await reader.pollAsync(true);
  assert.equal(syncRes.changed, true);
  assert.equal(syncRes.items.length, 2);
  assert.equal(syncRes.items[0].app, 'Microsoft Edge');
  assert.equal(syncRes.items[1].app, '微信');
  assert.equal(fs.existsSync(snapDir), false, 'snapshot copy must be deleted immediately after query finishes');

  // Subsequent new notification increments unread count and still cleans up snapshot
  insertMockToast(wpnDbPath, 103, '李四', '新的测试消息');
  const nextRes = await reader.pollAsync(false);
  assert.equal(nextRes.changed, true);
  assert.equal(nextRes.newItems.length, 1);
  assert.equal(nextRes.newItems[0].title, '李四');
  assert.equal(reader.getUnreadCount(), 1);
  assert.equal(fs.existsSync(snapDir), false, 'snapshot copy must be deleted after incremental poll');

  // Turning off again clears cached notifications and unread count immediately, with zero further DB reads
  const readsBeforeDisable = sourceReads;
  reader.setEnabled(false);
  assert.deepEqual(reader.getVisibleItems(), []);
  assert.equal(reader.getUnreadCount(), 0);
  await reader.pollAsync(true);
  assert.equal(sourceReads, readsBeforeDisable, 'no further WPN DB reads after disabling again');
});

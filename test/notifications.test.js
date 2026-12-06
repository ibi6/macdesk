'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  createNotificationReader,
  ensureSqlite,
  decodeXmlEntities,
  friendlyNotifApp,
  parseToastXml,
} = require('../src/notifications');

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

test('notification XML entities, friendly app matching, UTF-8 file URI avatars, and transient copy resilience', async (t) => {
  // Hex entities, out-of-range code point safety, and single-pass &amp; decoding
  assert.equal(decodeXmlEntities('Hello &#x1F4AC; &amp;lt;tag&amp;gt; &#99999999;'), 'Hello 💬 &lt;tag&gt;');

  // Friendly app matching must not misclassify QQ Music / QQ Browser as QQ
  assert.equal(friendlyNotifApp('QQMusic'), 'QQ 音乐');
  assert.equal(friendlyNotifApp('Tencent.QQBrowser'), 'QQ 浏览器');
  assert.equal(friendlyNotifApp('Tencent.QQ'), 'QQ');
  assert.equal(friendlyNotifApp('C:\\Program Files\\Tencent\\QQNT\\QQ.exe'), 'QQ');

  // UTF-8 / percent-encoded file:/// avatar paths decode accurately
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'macdesk-notif-resil-'));
  t.after(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });
  const avatarPath = path.join(tmpRoot, '头像 1.png');
  fs.writeFileSync(avatarPath, 'png');
  const avatarUri = 'file:///' + encodeURI(avatarPath.replace(/\\/g, '/'));
  const parsed = parseToastXml(
    `<toast launch="https://a.test/?x=1&amp;y=2"><visual><binding template="ToastGeneric"><image placement="appLogoOverride" src="${avatarUri}"/><text>标题 &#x2714;</text><text>正文</text></binding></visual></toast>`
  );
  assert.equal(parsed.title, '标题 ✔');
  assert.equal(parsed.body, '正文');
  assert.equal(parsed.image, avatarPath);
  assert.equal(parsed.launch, 'https://a.test/?x=1&y=2');

  // Transient copy error (e.g. EBUSY) must NOT wipe cached items or advance lastMtimeKey
  const wpnDbPath = createMockWpnDb(tmpRoot);
  const snapDir = path.join(tmpRoot, 'snap');
  let failCopy = false;
  const wrappedFs = {
    ...fs,
    promises: {
      ...fs.promises,
      copyFile: async (...args) => {
        if (failCopy) {
          const err = new Error('EBUSY simulated');
          err.code = 'EBUSY';
          throw err;
        }
        return fs.promises.copyFile(...args);
      },
    },
  };
  const reader = createNotificationReader({ wpnDbPath, snapDir, enabled: true, fsApi: wrappedFs });
  const r1 = await reader.pollAsync(true);
  assert.equal(r1.items.length, 2);

  insertMockToast(wpnDbPath, 201, '王五', '重试后应能读到');
  failCopy = true;
  const rFail = await reader.pollAsync(false);
  assert.equal(rFail.changed, false);
  assert.equal(rFail.items.length, 2, 'transient copy failure must preserve existing items');

  // Next poll (without force!) must retry because lastMtimeKey was NOT advanced on failure
  failCopy = false;
  const rRecover = await reader.pollAsync(false);
  assert.equal(rRecover.changed, true);
  assert.equal(rRecover.newItems.length, 1);
  assert.equal(rRecover.newItems[0].title, '王五');
});

test('Windows native toast suppression hooks ShellExperienceHost cleanly without mutating ToastEnabled registry', () => {
  const sysctrlCsPath = path.join(__dirname, '..', 'src', 'native-helpers', 'sysctrl.cs');
  const sysctrlJsPath = path.join(__dirname, '..', 'src', 'sysctrl.js');
  const cs = fs.readFileSync(sysctrlCsPath, 'utf8');
  const js = fs.readFileSync(sysctrlJsPath, 'utf8');

  // Protocol & helper commands
  assert.ok(cs.includes('StartsWith("HIDETOAST ")'), 'sysctrl.cs must handle HIDETOAST command');
  assert.ok(cs.includes('line == "SUPPRESSTOAST"'), 'sysctrl.cs must handle SUPPRESSTOAST command');
  assert.ok(js.includes('setHideNativeToast') && js.includes('HIDETOAST'), 'sysctrl.js must expose setHideNativeToast');
  assert.ok(js.includes('suppressToastNow') && js.includes('SUPPRESSTOAST'), 'sysctrl.js must expose suppressToastNow');

  // Scoped strictly to ShellExperienceHost / ShellHost + uncloak event + safe Action Center exclusions
  assert.ok(cs.includes('ShellExperienceHost'), 'Toast hook must target ShellExperienceHost');
  assert.ok(cs.includes('EVENT_OBJECT_UNCLOAKED'), 'Toast hook must handle EVENT_OBJECT_UNCLOAKED');
  assert.ok(cs.includes('Action Center') && cs.includes('操作中心'), 'Toast filter must exclude Action Center');
  assert.ok(cs.includes('StopToastHookThread()'), 'Exit path must cleanly tear down toast hook thread');

  // Must NEVER disable ToastEnabled in registry (doing so kills wpndatabase.db notification sync!)
  assert.equal(cs.includes('ToastEnabled'), false, 'Must NOT mutate PushNotifications ToastEnabled registry');
});

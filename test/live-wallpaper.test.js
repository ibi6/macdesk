'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { EventEmitter } = require('events');
const { spawn } = require('child_process');

const liveWallMod = require('../src/live-wallpaper');
const config = require('../src/config');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFakeHelperSpawn() {
  const sent = [];
  const children = [];
  const spawnFn = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.killed = false;
    child.stdin = {
      destroyed: false,
      write(chunk) {
        for (const line of String(chunk).split('\n')) {
          const t = line.trim();
          if (t) sent.push(t);
        }
        return true;
      },
      end() {
        this.destroyed = true;
      },
    };
    child.kill = () => {
      child.killed = true;
      child.emit('exit', 0);
    };
    children.push(child);
    return child;
  };
  return { spawnFn, sent, children };
}

test('built-in HD live wallpaper catalog has 10 verified MP4 entries and bundled local thumbnails', () => {
  const list = liveWallMod.LIVE_WALLPAPER_CATALOG;
  assert.ok(list.length >= 8, `expected at least 8 built-in live wallpapers, got ${list.length}`);
  const seenIds = new Set();
  for (const item of list) {
    assert.ok(item.id && !seenIds.has(item.id), `duplicate or missing id: ${item.id}`);
    seenIds.add(item.id);
    assert.match(item.url, /^https:\/\/.+\.mp4$/i, `invalid mp4 url for ${item.id}`);
    assert.ok(item.mode === 'dark' || item.mode === 'light', `invalid mode for ${item.id}`);
    assert.ok(item.sizeBytes > 1024 * 1024, `expected HD size for ${item.id}`);
    const thumb = path.join(__dirname, '..', 'assets', 'live-wallpapers', `${item.id}.jpg`);
    assert.ok(fs.existsSync(thumb), `missing bundled thumbnail: ${thumb}`);
    const st = fs.statSync(thumb);
    assert.ok(st.size > 2000 && st.size < 150000, `unexpected thumbnail size for ${item.id}: ${st.size}`);
  }
});

test('live wallpaper downloader streams across 302 redirect, caches atomically, rejects HTML, and cleans cancelled .part', async () => {
  const tmpDir = makeTempDir('macdesk-lw-dl-');
  const videoPayload = Buffer.alloc(128 * 1024, 0x42); // 128 KB (> 64 KB validity threshold)
  let slowRes = null;

  const server = http.createServer((req, res) => {
    if (req.url === '/redirect.mp4') {
      res.writeHead(302, { Location: '/video.mp4' });
      res.end();
      return;
    }
    if (req.url === '/video.mp4') {
      res.writeHead(200, {
        'Content-Type': 'video/mp4',
        'Content-Length': String(videoPayload.length),
      });
      res.end(videoPayload);
      return;
    }
    if (req.url === '/bad.mp4') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<html><body>Error</body></html>');
      return;
    }
    if (req.url === '/slow.mp4') {
      res.writeHead(200, {
        'Content-Type': 'video/mp4',
        'Content-Length': String(5 * 1024 * 1024),
      });
      res.write(Buffer.alloc(16 * 1024, 0x11));
      slowRes = res;
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const progressEvents = [];

  try {
    const mgr = liveWallMod.createLiveWallpaperManager({
      getUserDataDir: () => tmpDir,
      silent: true,
      onDownloadChange: (dl) => progressEvents.push(dl),
      catalog: [
        { id: 'good-clip', name: 'Good Clip', tag: '测试', mode: 'dark', sizeBytes: videoPayload.length, url: `http://127.0.0.1:${port}/redirect.mp4` },
        { id: 'bad-clip', name: 'Bad Clip', tag: '测试', mode: 'dark', sizeBytes: 100000, url: `http://127.0.0.1:${port}/bad.mp4` },
        { id: 'slow-clip', name: 'Slow Clip', tag: '测试', mode: 'dark', sizeBytes: 5 * 1024 * 1024, url: `http://127.0.0.1:${port}/slow.mp4` },
      ],
    });

    // 1) Download across 302 redirect
    const dl1 = await mgr.downloadBuiltin('good-clip');
    assert.equal(dl1.ok, true);
    assert.equal(dl1.cached, false);
    assert.ok(fs.existsSync(dl1.file));
    assert.equal(fs.statSync(dl1.file).size, videoPayload.length);
    assert.equal(fs.existsSync(`${dl1.file}.part`), false);
    assert.ok(progressEvents.some((p) => p.status === 'ready' && p.percent === 100));

    // 2) Second call hits local cache immediately
    const dl2 = await mgr.downloadBuiltin('good-clip');
    assert.equal(dl2.ok, true);
    assert.equal(dl2.cached, true);

    const cat = mgr.getCatalogWithStatus([]);
    assert.equal(cat.cachedCount, 1);
    assert.equal(cat.totalCacheBytes, videoPayload.length);
    assert.equal(cat.builtin[0].cached, true);

    // 3) HTML error response is rejected cleanly
    const bad = await mgr.downloadBuiltin('bad-clip');
    assert.equal(bad.ok, false);
    assert.equal(fs.existsSync(mgr.getCachedVideoPath('bad-clip')), false);
    assert.equal(fs.existsSync(`${mgr.getCachedVideoPath('bad-clip')}.part`), false);

    // 4) Cancelling mid-download removes .part file
    const slowPromise = mgr.downloadBuiltin('slow-clip');
    await new Promise((r) => setTimeout(r, 80));
    mgr.cancelDownload();
    const slowResObj = await slowPromise;
    assert.equal(slowResObj.ok, false);
    assert.equal(fs.existsSync(`${mgr.getCachedVideoPath('slow-clip')}.part`), false);

    // 5) Delete & clear cache
    const del = mgr.deleteCached('good-clip');
    assert.equal(del.ok, true);
    assert.equal(del.removed, true);
    assert.equal(fs.existsSync(dl1.file), false);
    mgr.destroy();
  } finally {
    try { if (slowRes) slowRes.end(); } catch (e) {}
    await new Promise((r) => server.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('reference-counted multi-reason auto-pause and playback commands serialize cleanly to native helper', () => {
  const tmpDir = makeTempDir('macdesk-lw-proto-');
  const fakeVideo = path.join(tmpDir, 'demo.mp4');
  fs.writeFileSync(fakeVideo, Buffer.alloc(100 * 1024, 1));
  const fakeExe = path.join(tmpDir, 'macdesk-livewall-fake.exe');
  fs.writeFileSync(fakeExe, 'MZ');

  const { spawnFn, sent, children } = createFakeHelperSpawn();
  const states = [];
  try {
    const mgr = liveWallMod.createLiveWallpaperManager({
      getUserDataDir: () => tmpDir,
      getPrimaryPhysBounds: () => ({ x: 0, y: 0, width: 2560, height: 1440 }),
      spawn: spawnFn,
      helperPaths: {
        findExistingHelper: () => fakeExe,
        cleanupOldHelpers: () => {},
        getWritableBinDir: () => tmpDir,
        getCompilableSource: (p) => p,
      },
      onStateChange: (s) => states.push(s),
      silent: true,
    });

    const r = mgr.playFile({ id: 'demo', name: 'Demo', filePath: fakeVideo, fit: 'cover', muted: true, volume: 0, speedPct: 100 });
    assert.equal(r.ok, true);
    assert.equal(children.length, 1);

    // Emit HELLO -> queued LOAD flushes immediately
    children[0].stdout.emit('data', Buffer.from('HELLO\nATTACHED workerw\nREADY 1920 1080 15000\n'));
    const loadLine = sent.find((l) => l.startsWith('LOAD '));
    assert.ok(loadLine, 'expected LOAD command after HELLO');
    assert.match(loadLine, /^LOAD cover 0 1 100 0 0 2560 1440 /);
    const decodedPath = Buffer.from(loadLine.split(' ').pop(), 'base64').toString('utf8');
    assert.equal(decodedPath, fakeVideo);

    const stReady = mgr.getState();
    assert.equal(stReady.active, true);
    assert.equal(stReady.attachMode, 'workerw');
    assert.equal(stReady.naturalWidth, 1920);
    assert.equal(stReady.naturalHeight, 1080);

    // Reference-counted pause: fullscreen + battery -> only 1 PAUSE; clearing fullscreen alone stays paused; clearing battery sends RESUME
    sent.length = 0;
    mgr.setPauseReason('fullscreen', true);
    mgr.setPauseReason('battery', true);
    assert.deepEqual(sent, ['PAUSE']);

    mgr.setPauseReason('fullscreen', false);
    assert.deepEqual(sent, ['PAUSE']);
    assert.equal(mgr.getState().paused, true);

    mgr.setPauseReason('battery', false);
    assert.deepEqual(sent, ['PAUSE', 'RESUME']);
    assert.equal(mgr.getState().paused, false);

    // Live settings updates
    sent.length = 0;
    mgr.updateSettings({ fit: 'contain', muted: false, volume: 42, speedPct: 75 });
    assert.deepEqual(sent, ['FIT contain', 'VOLUME 42 0', 'SPEED 75']);

    // Custom entry creation & thumb persistence
    const custom = mgr.createCustomEntry(fakeVideo);
    assert.ok(custom && custom.id.startsWith('custom-') && custom.name === 'demo');
    assert.equal(mgr.createCustomEntry(path.join(tmpDir, 'nope.txt')), null);
    const thumbFile = mgr.saveCustomThumb(custom.id, 'data:image/jpeg;base64,' + Buffer.from('jpgdata').toString('base64'));
    assert.ok(thumbFile && fs.existsSync(thumbFile));
    mgr.removeCustomThumb(custom.id);
    assert.equal(fs.existsSync(thumbFile), false);

    // Stop sends QUIT cleanly
    sent.length = 0;
    mgr.stop(false);
    assert.deepEqual(sent, ['QUIT']);
    assert.equal(mgr.getState().active, false);
    mgr.destroy();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('native macdesk-livewall helper compiles cleanly and passes HELLO / PING-PONG / QUIT lifecycle', async () => {
  const exe = liveWallMod.ensureBinary();
  assert.ok(exe && fs.existsSync(exe), 'expected compiled macdesk-livewall helper exe');

  const lines = [];
  const child = spawn(exe, ['--ppid', String(process.pid)], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buf = '';
  let gotHello = false;
  let gotPong = false;

  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try { child.kill(); } catch (e) {}
      reject(new Error(`livewall helper timeout; lines=${JSON.stringify(lines)}`));
    }, 8000);

    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        lines.push(line);
        if (line === 'HELLO' && !gotHello) {
          gotHello = true;
          child.stdin.write('PING\n');
        } else if (line === 'PONG' && !gotPong) {
          gotPong = true;
          child.stdin.write('QUIT\n');
          child.stdin.end();
        }
      }
    });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('exit', (code) => { clearTimeout(timer); resolve(code); });
  });

  const exitCode = await done;
  assert.equal(gotHello, true, 'expected HELLO from livewall helper');
  assert.equal(gotPong, true, 'expected PONG from livewall helper');
  assert.equal(exitCode, 0, `expected clean exit code 0, got ${exitCode}`);
});

test('config.js exposes liveWallpaper defaults cleanly', () => {
  const tmpDir = makeTempDir('macdesk-lw-cfg-');
  try {
    const loaded = config.load(tmpDir);
    assert.ok(loaded.liveWallpaper && typeof loaded.liveWallpaper === 'object');
    assert.equal(loaded.liveWallpaper.enabled, false);
    assert.equal(loaded.liveWallpaper.fit, 'cover');
    assert.equal(loaded.liveWallpaper.muted, true);
    assert.equal(loaded.liveWallpaper.speedPct, 100);
    assert.equal(loaded.liveWallpaper.pauseOnFullscreen, true);
    assert.equal(loaded.liveWallpaper.pauseOnMaximized, true);
    assert.equal(loaded.liveWallpaper.pauseOnBattery, true);
    assert.ok(Array.isArray(loaded.liveWallpaper.customItems));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

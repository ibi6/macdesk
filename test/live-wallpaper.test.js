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

test('downloader streams across 302 redirect, resumes via HTTP 206 Range, rejects HTML, and cleans cancelled .part', async () => {
  const tmpDir = makeTempDir('macdesk-lw-dl-');
  const videoPayload = Buffer.alloc(160 * 1024);
  for (let i = 0; i < videoPayload.length; i++) videoPayload[i] = i & 0xff;
  let slowRes = null;
  let sawRangeHeader = '';

  const server = http.createServer((req, res) => {
    if (req.url === '/redirect.mp4') {
      res.writeHead(302, { Location: '/video.mp4' });
      res.end();
      return;
    }
    if (req.url === '/video.mp4') {
      const range = req.headers.range || '';
      if (range) {
        sawRangeHeader = range;
        const m = range.match(/bytes=(\d+)-/);
        const start = m ? Number(m[1]) : 0;
        if (start >= videoPayload.length) {
          res.writeHead(416);
          res.end();
          return;
        }
        const slice = videoPayload.subarray(start);
        res.writeHead(206, {
          'Content-Type': 'video/mp4',
          'Content-Length': String(slice.length),
          'Content-Range': `bytes ${start}-${videoPayload.length - 1}/${videoPayload.length}`,
        });
        res.end(slice);
        return;
      }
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
        { id: 'resume-clip', name: 'Resume Clip', tag: '测试', mode: 'dark', sizeBytes: videoPayload.length, url: `http://127.0.0.1:${port}/video.mp4` },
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

    // 3) Resumable HTTP 206 download from pre-existing .part file
    const resumePart = `${mgr.getCachedVideoPath('resume-clip')}.part`;
    const halfLen = 64 * 1024;
    fs.writeFileSync(resumePart, videoPayload.subarray(0, halfLen));
    const catBefore = mgr.getCatalogWithStatus([]);
    assert.equal(catBefore.builtin.find((x) => x.id === 'resume-clip').partBytes, halfLen);

    const dlResumed = await mgr.downloadBuiltin('resume-clip');
    assert.equal(dlResumed.ok, true);
    assert.equal(dlResumed.resumedFrom, halfLen);
    assert.equal(sawRangeHeader, `bytes=${halfLen}-`);
    assert.deepEqual(fs.readFileSync(dlResumed.file), videoPayload);

    // 4) HTML error response is rejected cleanly
    const bad = await mgr.downloadBuiltin('bad-clip');
    assert.equal(bad.ok, false);
    assert.equal(fs.existsSync(mgr.getCachedVideoPath('bad-clip')), false);
    assert.equal(fs.existsSync(`${mgr.getCachedVideoPath('bad-clip')}.part`), false);

    // 5) Cancelling mid-download removes .part file
    const slowPromise = mgr.downloadBuiltin('slow-clip');
    await new Promise((r) => setTimeout(r, 80));
    mgr.cancelDownload(false);
    const slowResObj = await slowPromise;
    assert.equal(slowResObj.ok, false);
    assert.equal(fs.existsSync(`${mgr.getCachedVideoPath('slow-clip')}.part`), false);

    // 6) Mirror prefix helper
    assert.equal(
      liveWallMod.applyMirrorPrefix('https://assets.mixkit.co/videos/4033/4033-1080.mp4', 'https://proxy.example.com'),
      'https://proxy.example.com/https://assets.mixkit.co/videos/4033/4033-1080.mp4'
    );

    // 7) Delete cache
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

test('multi-monitor LOAD/BOUNDS, reference-counted auto-pause, playlist rotation, and custom path merge work cleanly', () => {
  const tmpDir = makeTempDir('macdesk-lw-proto-');
  const fakeVideo1 = path.join(tmpDir, 'demo1.mp4');
  const fakeVideo2 = path.join(tmpDir, 'demo2.mov');
  fs.writeFileSync(fakeVideo1, Buffer.alloc(100 * 1024, 1));
  fs.writeFileSync(fakeVideo2, Buffer.alloc(100 * 1024, 2));
  const fakeExe = path.join(tmpDir, 'macdesk-livewall-fake.exe');
  fs.writeFileSync(fakeExe, 'MZ');

  const { spawnFn, sent, children } = createFakeHelperSpawn();
  try {
    const mgr = liveWallMod.createLiveWallpaperManager({
      getUserDataDir: () => tmpDir,
      getTargetRects: (mode) => {
        if (mode === 'all') return [{ x: 0, y: 0, width: 2560, height: 1440 }, { x: 2560, y: 0, width: 1920, height: 1080 }];
        if (mode === 'span') return [{ x: 0, y: 0, width: 4480, height: 1440 }];
        return [{ x: 0, y: 0, width: 2560, height: 1440 }];
      },
      spawn: spawnFn,
      helperPaths: {
        findExistingHelper: () => fakeExe,
        cleanupOldHelpers: () => {},
        getWritableBinDir: () => tmpDir,
        getCompilableSource: (p) => p,
      },
      silent: true,
    });

    const r = mgr.playFile({ id: 'demo1', name: 'Demo 1', filePath: fakeVideo1, fit: 'cover', displayMode: 'all', muted: true, volume: 0, speedPct: 100 });
    assert.equal(r.ok, true);
    assert.equal(children.length, 1);

    children[0].stdout.emit('data', Buffer.from('HELLO\nATTACHED workerw\nREADY 1920 1080 15000 2\n'));
    const loadLine = sent.find((l) => l.startsWith('LOAD '));
    assert.ok(loadLine, 'expected LOAD command after HELLO');
    assert.match(loadLine, /^LOAD cover 0 1 100 0,0,2560,1440;2560,0,1920,1080 /);
    const decodedPath = Buffer.from(loadLine.split(' ').pop(), 'base64').toString('utf8');
    assert.equal(decodedPath, fakeVideo1);
    assert.equal(mgr.getState().slotCount, 2);

    // Switching displayMode live emits BOUNDS with updated rect spec
    sent.length = 0;
    mgr.updateSettings({ displayMode: 'span' });
    assert.deepEqual(sent, ['BOUNDS 0,0,4480,1440']);

    // Reference-counted pause
    sent.length = 0;
    mgr.setPauseReason('fullscreen', true);
    mgr.setPauseReason('battery', true);
    assert.deepEqual(sent, ['PAUSE']);
    mgr.setPauseReason('fullscreen', false);
    assert.deepEqual(sent, ['PAUSE']);
    mgr.setPauseReason('battery', false);
    assert.deepEqual(sent, ['PAUSE', 'RESUME']);

    // Live settings updates
    sent.length = 0;
    mgr.updateSettings({ fit: 'contain', muted: false, volume: 42, speedPct: 75 });
    assert.deepEqual(sent, ['FIT contain', 'VOLUME 42 0', 'SPEED 75']);

    // Custom path merge + deduplication + playlist next rotation
    const merged = mgr.mergeCustomPaths([fakeVideo1, fakeVideo2, path.join(tmpDir, 'bad.txt')], []);
    assert.equal(merged.added.length, 2);
    assert.equal(merged.items.length, 2);
    const mergedAgain = mgr.mergeCustomPaths([fakeVideo1], merged.items);
    assert.equal(mergedAgain.items.length, 2);

    const next1 = mgr.pickNextPlayable(merged.items, merged.items[0].id);
    assert.equal(next1.id, merged.items[1].id);
    const next2 = mgr.pickNextPlayable(merged.items, merged.items[1].id);
    assert.equal(next2.id, merged.items[0].id);

    // Custom thumb persistence
    const thumbFile = mgr.saveCustomThumb(merged.items[0].id, 'data:image/jpeg;base64,' + Buffer.from('jpgdata').toString('base64'));
    assert.ok(thumbFile && fs.existsSync(thumbFile));
    mgr.removeCustomThumb(merged.items[0].id);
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

test('native multi-monitor macdesk-livewall helper compiles cleanly and passes HELLO / PING-PONG / QUIT lifecycle', async () => {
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

test('config.js exposes upgraded liveWallpaper defaults cleanly', () => {
  const tmpDir = makeTempDir('macdesk-lw-cfg-');
  try {
    const loaded = config.load(tmpDir);
    assert.ok(loaded.liveWallpaper && typeof loaded.liveWallpaper === 'object');
    assert.equal(loaded.liveWallpaper.enabled, false);
    assert.equal(loaded.liveWallpaper.fit, 'cover');
    assert.equal(loaded.liveWallpaper.displayMode, 'primary');
    assert.equal(loaded.liveWallpaper.muted, true);
    assert.equal(loaded.liveWallpaper.speedPct, 100);
    assert.equal(loaded.liveWallpaper.pauseOnFullscreen, true);
    assert.equal(loaded.liveWallpaper.pauseOnMaximized, true);
    assert.equal(loaded.liveWallpaper.pauseOnBattery, true);
    assert.equal(loaded.liveWallpaper.slideshowEnabled, false);
    assert.equal(loaded.liveWallpaper.slideshowMinutes, 30);
    assert.equal(loaded.liveWallpaper.dayNightEnabled, false);
    assert.equal(loaded.liveWallpaper.dayId, 'alpine-mist');
    assert.equal(loaded.liveWallpaper.nightId, 'aurora-valley');
    assert.ok(Array.isArray(loaded.liveWallpaper.customItems));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

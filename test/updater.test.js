'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

const updaterMod = require('../src/updater');

test('updater SemVer comparison, mirror prefixing, and SHA-256 release note extraction', () => {
  assert.equal(updaterMod.compareVersions('1.0.1', '1.0.0'), 1);
  assert.equal(updaterMod.compareVersions('v1.10.0', '1.9.9'), 1);
  assert.equal(updaterMod.compareVersions('1.2.0', '1.2.0-beta.1'), 1);
  assert.equal(updaterMod.compareVersions('1.2.0-beta.2', '1.2.0-beta.1'), 1);
  assert.equal(updaterMod.compareVersions('v1.0.0', '1.0.0'), 0);
  assert.equal(updaterMod.compareVersions('0.9.9', '1.0.0'), -1);

  assert.equal(
    updaterMod.applyMirror('https://github.com/ibi6/macdesk/releases/download/v1.1.0/MacDesk-Setup.exe', 'https://mirror.test'),
    'https://mirror.test/https://github.com/ibi6/macdesk/releases/download/v1.1.0/MacDesk-Setup.exe'
  );
  assert.equal(
    updaterMod.applyMirror('https://example.com/file.exe', 'https://mirror.test'),
    'https://example.com/file.exe'
  );

  const hash = 'a'.repeat(64);
  assert.equal(
    updaterMod.extractExpectedSha256(`SHA256:\n${hash}  MacDesk-Setup-1.1.0-x64.exe\n`, 'MacDesk-Setup-1.1.0-x64.exe'),
    hash
  );
});

test('updater checks releases, streams download across 302 redirect, verifies SHA-256, rejects corrupt file, and cleans up cancelled .part', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'macdesk-upd-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const payload = Buffer.alloc(128 * 1024, 0x4d);
  const goodSha = crypto.createHash('sha256').update(payload).digest('hex');
  const badSha = 'f'.repeat(64);

  let mode = 'good';
  const server = http.createServer((req, res) => {
    if (req.url === '/release') {
      const shaInNotes = mode === 'bad-sha' ? badSha : goodSha;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        tag_name: 'v1.2.0',
        name: 'MacDesk v1.2.0',
        html_url: 'https://github.com/ibi6/macdesk/releases/tag/v1.2.0',
        published_at: '2026-12-06T08:00:00Z',
        body: `Release notes\n${shaInNotes}  MacDesk-Setup-1.2.0-x64.exe`,
        assets: [
          {
            name: 'MacDesk-Setup-1.2.0-x64.exe',
            size: payload.length,
            browser_download_url: `http://127.0.0.1:${port}/redirect-bin`,
          },
          {
            name: 'MacDesk-1.2.0-x64-Portable.zip',
            size: 1024,
            browser_download_url: `http://127.0.0.1:${port}/slow-bin`,
          },
        ],
      }));
      return;
    }
    if (req.url === '/redirect-bin') {
      res.statusCode = 302;
      res.setHeader('Location', '/actual-bin');
      res.end();
      return;
    }
    if (req.url === '/actual-bin') {
      res.setHeader('Content-Length', String(payload.length));
      res.end(payload);
      return;
    }
    if (req.url === '/slow-bin') {
      res.setHeader('Content-Length', String(1024 * 1024));
      res.write(Buffer.alloc(16 * 1024, 0x41));
      // Keep socket open briefly so cancelDownload() aborts mid-stream
      const timer = setTimeout(() => { try { res.end(); } catch (e) {} }, 5000);
      req.on('close', () => clearTimeout(timer));
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = server.address().port;

  const states = [];
  const upd = updaterMod.createUpdater({
    currentVersion: '1.0.0',
    apiUrl: `http://127.0.0.1:${port}/release`,
    getDownloadDir: () => tmpDir,
    onState: (s) => states.push(s.status),
  });

  // 1) Silent check respects skippedVersion
  const stSkipped = await upd.checkForUpdates({ silent: true, skippedVersion: '1.2.0' });
  assert.equal(stSkipped.status, 'up-to-date');

  // 2) Interactive check discovers v1.2.0 + 2 classified assets
  const stAvail = await upd.checkForUpdates({ silent: false });
  assert.equal(stAvail.status, 'available');
  assert.equal(stAvail.latestVersion, '1.2.0');
  assert.equal(stAvail.assets.length, 2);
  assert.equal(stAvail.assets[0].kind, 'setup');
  assert.equal(stAvail.assets[1].kind, 'portable');

  // 3) Streaming download follows 302 redirect and passes SHA-256 verification
  const stDone = await upd.downloadUpdate({ assetName: 'MacDesk-Setup-1.2.0-x64.exe' });
  assert.equal(stDone.status, 'downloaded');
  assert.equal(stDone.sha256Verified, true);
  assert.equal(stDone.downloadedSha256, goodSha);
  assert.equal(fs.existsSync(stDone.downloadedFile), true);
  assert.equal(fs.existsSync(stDone.downloadedFile + '.part'), false);

  // 4) SHA-256 mismatch deletes corrupted file and reports error
  mode = 'bad-sha';
  await upd.checkForUpdates({ silent: false });
  const stBad = await upd.downloadUpdate({ assetName: 'MacDesk-Setup-1.2.0-x64.exe' });
  assert.equal(stBad.status, 'error');
  assert.ok(stBad.error.includes('SHA-256'));
  assert.equal(fs.existsSync(path.join(tmpDir, 'MacDesk-Setup-1.2.0-x64.exe')), false);

  // 5) Mid-flight cancel aborts download and removes .part file cleanly
  mode = 'good';
  await upd.checkForUpdates({ silent: false });
  const dlPromise = upd.downloadUpdate({ assetName: 'MacDesk-1.2.0-x64-Portable.zip' });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(upd.cancelDownload(), true);
  const stCancelled = await dlPromise;
  assert.equal(stCancelled.status, 'available');
  assert.equal(fs.existsSync(path.join(tmpDir, 'MacDesk-1.2.0-x64-Portable.zip.part')), false);
});

test('diagnostics report redacts relay API keys and large data URLs', () => {
  const report = updaterMod.buildDiagnosticsReport({
    appVersion: '1.0.0',
    isPackaged: true,
    config: {
      aiQuota: {
        relays: [{ id: 'r1', name: '6688', baseUrl: 'https://api.6688.test', token: 'sk-super-secret-token-123456' }],
      },
      menubar: { customLogo: 'data:image/png;base64,' + 'A'.repeat(300) },
    },
    logs: ['[INFO] boot ready'],
  });
  assert.equal(report.includes('sk-super-secret-token-123456'), false, 'Secret token must never appear in diagnostic export');
  assert.ok(report.includes('***REDACTED('));
  assert.ok(report.includes('<data-url '));
  assert.ok(report.includes('[INFO] boot ready'));
});

test('updater seamlessly falls back to GitHub web release & expanded_assets when api.github.com returns HTTP 403 rate limit', async (t) => {
  const server = http.createServer((req, res) => {
    if (req.url === '/api-rate-limited') {
      res.statusCode = 403;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ message: 'API rate limit exceeded' }));
      return;
    }
    if (req.url === '/ibi6/macdesk/releases/latest') {
      res.statusCode = 302;
      res.setHeader('Location', '/ibi6/macdesk/releases/tag/v1.3.0');
      res.end();
      return;
    }
    if (req.url === '/ibi6/macdesk/releases/tag/v1.3.0') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ id: 99, tag_name: 'v1.3.0' }));
      return;
    }
    if (req.url === '/ibi6/macdesk/releases/expanded_assets/v1.3.0') {
      res.setHeader('Content-Type', 'text/html');
      res.end(`<ul>
        <li><a href="/ibi6/macdesk/releases/download/v1.3.0/MacDesk-Setup-1.3.0-x64.exe">Setup</a><span>109 MB</span></li>
        <li><a href="/ibi6/macdesk/releases/download/v1.3.0/MacDesk-1.3.0-x64-Portable.zip">Portable</a><span>136 MB</span></li>
      </ul>`);
      return;
    }
    if (req.url === '/ibi6/macdesk/releases.atom') {
      res.setHeader('Content-Type', 'application/atom+xml');
      res.end(`<?xml version="1.0"?><feed><entry><link href="https://github.com/ibi6/macdesk/releases/tag/v1.3.0"/><title>MacDesk v1.3.0</title><updated>2026-12-06T09:00:00Z</updated><content type="html">&lt;p&gt;Added AI Quota&lt;/p&gt;</content></entry></feed>`);
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = server.address().port;

  const upd = updaterMod.createUpdater({
    currentVersion: '1.0.0',
    repo: 'ibi6/macdesk',
    apiUrl: `http://127.0.0.1:${port}/api-rate-limited`,
    webOrigin: `http://127.0.0.1:${port}`,
  });
  const st = await upd.checkForUpdates({ silent: false });
  assert.equal(st.status, 'available');
  assert.equal(st.latestVersion, '1.3.0');
  assert.equal(st.assets.length, 2);
  assert.equal(st.assets[0].kind, 'setup');
  assert.equal(st.assets[0].name, 'MacDesk-Setup-1.3.0-x64.exe');
  assert.ok(st.assets[0].size > 100 * 1024 * 1024);
  assert.ok(st.notes.includes('Added AI Quota'));
});

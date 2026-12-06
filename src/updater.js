'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');

const DEFAULT_REPO = 'ibi6/macdesk';
const DEFAULT_UA = 'MacDesk-Updater/1.0';
const MAX_REDIRECTS = 6;
const CHECK_TIMEOUT_MS = 10000;
const DOWNLOAD_TIMEOUT_MS = 20000;

/**
 * Parse a SemVer string (e.g. "v1.2.3-beta.1") into comparable parts.
 */
function parseVersion(raw) {
  const s = String(raw || '').trim().replace(/^v/i, '');
  const m = s.match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?/);
  if (!m) return null;
  return {
    major: Number(m[1]) || 0,
    minor: Number(m[2]) || 0,
    patch: Number(m[3]) || 0,
    pre: m[4] ? m[4].split('.') : [],
    raw: s,
  };
}

/**
 * Compare two SemVer strings. Returns 1 if a > b, -1 if a < b, 0 if equal.
 */
function compareVersions(a, b) {
  const va = parseVersion(a);
  const vb = parseVersion(b);
  if (!va && !vb) return 0;
  if (!va) return -1;
  if (!vb) return 1;
  if (va.major !== vb.major) return va.major > vb.major ? 1 : -1;
  if (va.minor !== vb.minor) return va.minor > vb.minor ? 1 : -1;
  if (va.patch !== vb.patch) return va.patch > vb.patch ? 1 : -1;
  if (va.pre.length === 0 && vb.pre.length === 0) return 0;
  if (va.pre.length === 0) return 1; // stable > prerelease
  if (vb.pre.length === 0) return -1;
  const len = Math.max(va.pre.length, vb.pre.length);
  for (let i = 0; i < len; i++) {
    if (i >= va.pre.length) return -1;
    if (i >= vb.pre.length) return 1;
    const pa = va.pre[i];
    const pb = vb.pre[i];
    if (pa === pb) continue;
    const na = /^\d+$/.test(pa) ? Number(pa) : null;
    const nb = /^\d+$/.test(pb) ? Number(pb) : null;
    if (na !== null && nb !== null) return na > nb ? 1 : -1;
    if (na !== null) return -1;
    if (nb !== null) return 1;
    return pa > pb ? 1 : -1;
  }
  return 0;
}

function normalizeMirrorPrefix(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (!/^https?:\/\//i.test(s)) return '';
  return s.endsWith('/') ? s : (s + '/');
}

function applyMirror(url, mirrorPrefix) {
  const pref = normalizeMirrorPrefix(mirrorPrefix);
  if (!pref || !url) return url;
  if (!/^https?:\/\/(github\.com|objects\.githubusercontent\.com|release-assets\.githubusercontent\.com)\//i.test(url)) {
    return url;
  }
  return pref + url;
}

/**
 * Extract optional SHA-256 hex digest for a filename from release notes body if present.
 */
function extractExpectedSha256(body, assetName) {
  const text = String(body || '');
  if (!text || !assetName) return '';
  const escaped = assetName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re1 = new RegExp(`([a-f0-9]{64})\\s+\\*?${escaped}`, 'i');
  const m1 = text.match(re1);
  if (m1) return m1[1].toLowerCase();
  const re2 = new RegExp(`${escaped}[^\\r\\n]{0,80}?([a-f0-9]{64})`, 'i');
  const m2 = text.match(re2);
  if (m2) return m2[1].toLowerCase();
  return '';
}

function classifyAsset(a) {
  const name = String((a && a.name) || '');
  const lower = name.toLowerCase();
  let kind = 'other';
  let label = name;
  if (/setup.*\.exe$/i.test(lower) || /installer.*\.exe$/i.test(lower)) {
    kind = 'setup';
    label = 'Windows 安装版 (.exe)';
  } else if (/portable.*\.zip$/i.test(lower) || /\.zip$/i.test(lower)) {
    kind = 'portable';
    label = '绿色便携版 (.zip)';
  } else if (/\.exe$/i.test(lower)) {
    kind = 'setup';
    label = 'Windows 可执行包 (.exe)';
  }
  return {
    name,
    kind,
    label,
    size: Number(a && a.size) || 0,
    downloadUrl: String((a && a.browser_download_url) || ''),
  };
}

function requestText(url, opts = {}) {
  const timeoutMs = opts.timeoutMs || CHECK_TIMEOUT_MS;
  const maxRedirects = opts.maxRedirects ?? MAX_REDIRECTS;
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch (e) {
      reject(new Error('无效的更新接口地址'));
      return;
    }
    const mod = parsed.protocol === 'http:' ? http : https;
    const req = mod.request(parsed, {
      method: 'GET',
      timeout: timeoutMs,
      headers: {
        'User-Agent': DEFAULT_UA,
        ...(opts.headers || {}),
      },
    }, (res) => {
      const code = res.statusCode || 0;
      if (code >= 300 && code < 400 && res.headers.location && maxRedirects > 0) {
        res.resume();
        const nextUrl = new URL(res.headers.location, parsed).href;
        requestText(nextUrl, { ...opts, maxRedirects: maxRedirects - 1 }).then(resolve, reject);
        return;
      }
      const chunks = [];
      let total = 0;
      res.on('data', (c) => {
        total += c.length;
        if (total <= 1024 * 1024) chunks.push(c);
      });
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        if (code < 200 || code >= 300) {
          const err = new Error(`HTTP ${code}`);
          err.statusCode = code;
          err.body = body;
          reject(err);
          return;
        }
        resolve({ statusCode: code, url: parsed.href, body });
      });
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('连接超时，可尝试填写加速镜像或稍后重试')); });
    req.on('error', (err) => reject(err));
    req.end();
  });
}

async function requestJson(url, opts = {}) {
  const res = await requestText(url, {
    ...opts,
    headers: {
      Accept: 'application/vnd.github+json',
      ...(opts.headers || {}),
    },
  });
  try {
    return JSON.parse(res.body);
  } catch (e) {
    throw new Error('更新信息 JSON 解析失败');
  }
}

function parseHumanSize(str) {
  const m = String(str || '').match(/([0-9]+(?:\.[0-9]+)?)\s*(Bytes?|B|KB|KiB|MB|MiB|GB|GiB)/i);
  if (!m) return 0;
  const val = Number(m[1]);
  if (!Number.isFinite(val)) return 0;
  const unit = m[2].toLowerCase();
  if (unit.startsWith('g')) return Math.round(val * 1024 * 1024 * 1024);
  if (unit.startsWith('m')) return Math.round(val * 1024 * 1024);
  if (unit.startsWith('k')) return Math.round(val * 1024);
  return Math.round(val);
}

function decodeHtmlText(raw) {
  let s = String(raw || '');
  s = s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
  s = s.replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|li|h[1-6]|div|tr)>/gi, '\n').replace(/<li[^>]*>/gi, '- ');
  s = s.replace(/<[^>]+>/g, '');
  s = s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
  return s.replace(/\n{3,}/g, '\n\n').trim();
}

function parseExpandedAssetsHtml(html, origin = 'https://github.com') {
  const out = [];
  const seen = new Set();
  const parts = String(html || '').split(/<li\b/i).slice(1);
  for (const li of parts) {
    const mHref = li.match(/href="([^"]*\/releases\/download\/[^"]+)"/i);
    if (!mHref) continue;
    const rawHref = mHref[1];
    const fullUrl = /^https?:\/\//i.test(rawHref) ? rawHref : `${origin.replace(/\/$/, '')}${rawHref.startsWith('/') ? '' : '/'}${rawHref}`;
    if (seen.has(fullUrl)) continue;
    seen.add(fullUrl);
    const name = decodeURIComponent(fullUrl.split('/').pop().split('?')[0] || '');
    const mSize = li.match(/([0-9]+(?:\.[0-9]+)?\s*(?:Bytes?|KB|KiB|MB|MiB|GB|GiB))/i);
    out.push({
      name,
      size: mSize ? parseHumanSize(mSize[1]) : 0,
      browser_download_url: fullUrl,
    });
  }
  return out;
}

function parseAtomReleaseEntry(xml, tag) {
  const entries = String(xml || '').split(/<entry\b[^>]*>/i).slice(1);
  const want = String(tag || '').toLowerCase();
  for (const entry of entries) {
    const mHref = entry.match(/<link[^>]+href="([^"]+)"/i);
    const href = mHref ? mHref[1] : '';
    const mTitle = entry.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const mUpdated = entry.match(/<updated[^>]*>([\s\S]*?)<\/updated>/i);
    const mContent = entry.match(/<content[^>]*>([\s\S]*?)<\/content>/i);
    const matchesTag = !want || href.toLowerCase().includes(`/tag/${encodeURIComponent(want)}`) || href.toLowerCase().endsWith(`/${want}`);
    if (matchesTag) {
      return {
        name: mTitle ? decodeHtmlText(mTitle[1]) : tag,
        published_at: mUpdated ? mUpdated[1].trim() : '',
        body: mContent ? decodeHtmlText(mContent[1]) : '',
      };
    }
  }
  return null;
}

async function fetchReleaseFromWebFallback(repo, webOrigin, mirrorPrefix, reqTextFn) {
  const origin = String(webOrigin || 'https://github.com').replace(/\/$/, '');
  const latestUrl = applyMirror(`${origin}/${repo}/releases/latest`, mirrorPrefix);
  const latestRes = await reqTextFn(latestUrl, {
    timeoutMs: CHECK_TIMEOUT_MS,
    headers: { Accept: 'application/json' },
  });
  let tag = '';
  try {
    const j = JSON.parse(latestRes.body);
    if (j && j.tag_name) tag = String(j.tag_name).trim();
  } catch (e) {}
  if (!tag && latestRes.url) {
    const m = latestRes.url.match(/\/releases\/tag\/([^/?#]+)/i);
    if (m) tag = decodeURIComponent(m[1]);
  }
  if (!tag) throw new Error('未能从 GitHub 发布页解析最新版本号');

  const assetsUrl = applyMirror(`${origin}/${repo}/releases/expanded_assets/${encodeURIComponent(tag)}`, mirrorPrefix);
  const atomUrl = applyMirror(`${origin}/${repo}/releases.atom`, mirrorPrefix);
  const [assetsRes, atomRes] = await Promise.all([
    reqTextFn(assetsUrl, { timeoutMs: CHECK_TIMEOUT_MS, headers: { Accept: 'text/html' } }).catch(() => null),
    reqTextFn(atomUrl, { timeoutMs: CHECK_TIMEOUT_MS, headers: { Accept: 'application/atom+xml,application/xml,text/xml' } }).catch(() => null),
  ]);
  const assets = assetsRes ? parseExpandedAssetsHtml(assetsRes.body, origin) : [];
  const atomMeta = atomRes ? parseAtomReleaseEntry(atomRes.body, tag) : null;
  return {
    tag_name: tag,
    name: (atomMeta && atomMeta.name) || tag,
    html_url: `${origin}/${repo}/releases/tag/${encodeURIComponent(tag)}`,
    published_at: (atomMeta && atomMeta.published_at) || '',
    body: (atomMeta && atomMeta.body) || '',
    assets,
  };
}

function downloadFileWithProgress(rawUrl, destPath, opts = {}) {
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};
  const signal = opts.signal || null;
  const timeoutMs = opts.timeoutMs || DOWNLOAD_TIMEOUT_MS;
  const maxRedirects = opts.maxRedirects ?? MAX_REDIRECTS;

  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(new Error('ABORTED'));
      return;
    }

    const partPath = destPath + '.part';
    let finished = false;
    let activeReq = null;
    let activeStream = null;

    const cleanupPart = () => {
      try { if (activeStream) activeStream.destroy(); } catch (e) {}
      activeStream = null;
      try { if (fs.existsSync(partPath)) fs.unlinkSync(partPath); } catch (e) {}
    };

    const fail = (err) => {
      if (finished) return;
      finished = true;
      if (activeReq) { try { activeReq.destroy(); } catch (e) {} activeReq = null; }
      cleanupPart();
      reject(err);
    };

    const onAbort = () => fail(new Error('ABORTED'));
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    const done = (result) => {
      if (finished) return;
      finished = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve(result);
    };

    const startReq = (targetUrl, redirectsLeft) => {
      if (finished) return;
      let parsed;
      try {
        parsed = new URL(targetUrl);
      } catch (e) {
        fail(new Error('无效的下载地址'));
        return;
      }
      const mod = parsed.protocol === 'http:' ? http : https;
      const req = mod.request(parsed, {
        method: 'GET',
        timeout: timeoutMs,
        headers: {
          'User-Agent': DEFAULT_UA,
          Accept: 'application/octet-stream,*/*',
        },
      }, (res) => {
        if (finished) { res.resume(); return; }
        const code = res.statusCode || 0;
        if (code >= 300 && code < 400 && res.headers.location && redirectsLeft > 0) {
          res.resume();
          const nextUrl = new URL(res.headers.location, parsed).href;
          startReq(nextUrl, redirectsLeft - 1);
          return;
        }
        if (code < 200 || code >= 300) {
          res.resume();
          fail(new Error(`下载失败 (HTTP ${code})`));
          return;
        }

        const totalBytes = Math.max(0, Number(res.headers['content-length']) || Number(opts.expectedSize) || 0);
        try {
          fs.mkdirSync(path.dirname(destPath), { recursive: true });
        } catch (e) {
          res.resume();
          fail(new Error(`无法创建下载目录：${e.message}`));
          return;
        }

        const ws = fs.createWriteStream(partPath);
        activeStream = ws;
        const hash = crypto.createHash('sha256');
        let receivedBytes = 0;
        const startedAt = Date.now();
        let lastEmitAt = 0;

        const emitProgress = (force = false) => {
          const now = Date.now();
          if (!force && now - lastEmitAt < 160) return;
          lastEmitAt = now;
          const elapsedSec = Math.max(0.05, (now - startedAt) / 1000);
          const speedBps = Math.round(receivedBytes / elapsedSec);
          const percent = totalBytes > 0 ? Math.min(100, Math.round((receivedBytes / totalBytes) * 1000) / 10) : 0;
          const etaSec = (totalBytes > 0 && speedBps > 0 && receivedBytes < totalBytes)
            ? Math.ceil((totalBytes - receivedBytes) / speedBps)
            : 0;
          onProgress({ receivedBytes, totalBytes, percent, speedBps, etaSec });
        };

        res.on('data', (chunk) => {
          if (finished) return;
          receivedBytes += chunk.length;
          hash.update(chunk);
          emitProgress(false);
        });
        res.on('error', (err) => fail(err));
        ws.on('error', (err) => fail(err));
        ws.on('finish', () => {
          if (finished) return;
          activeStream = null;
          emitProgress(true);
          try {
            if (fs.existsSync(destPath)) {
              try { fs.unlinkSync(destPath); } catch (e) {}
            }
            fs.renameSync(partPath, destPath);
          } catch (e) {
            fail(new Error(`写入安装包失败：${e.message}`));
            return;
          }
          const sha256 = hash.digest('hex').toLowerCase();
          done({ filePath: destPath, size: receivedBytes, sha256 });
        });
        res.pipe(ws);
      });
      activeReq = req;
      req.on('timeout', () => { req.destroy(); fail(new Error('下载连接超时')); });
      req.on('error', (err) => fail(err));
      req.end();
    };

    startReq(rawUrl, maxRedirects);
  });
}

/**
 * Redact sensitive credentials (relay API keys/tokens) before exporting a diagnostic bundle.
 */
function redactConfigForDiagnostics(rawCfg) {
  if (!rawCfg || typeof rawCfg !== 'object') return {};
  const clone = JSON.parse(JSON.stringify(rawCfg));
  if (clone.aiQuota && Array.isArray(clone.aiQuota.relays)) {
    clone.aiQuota.relays = clone.aiQuota.relays.map((r) => ({
      ...r,
      token: r && r.token ? `***REDACTED(${String(r.token).length} chars)***` : '',
    }));
  }
  if (clone.menubar && clone.menubar.customLogo && clone.menubar.customLogo.length > 160) {
    clone.menubar.customLogo = `<data-url ${clone.menubar.customLogo.length} chars>`;
  }
  return clone;
}

function buildDiagnosticsReport(info = {}) {
  const lines = [];
  lines.push('============================================================');
  lines.push('MacDesk Diagnostic Report (Sanitized - No Secrets Included)');
  lines.push('============================================================');
  lines.push(`Generated: ${new Date().toISOString()}`);
  lines.push(`App Version: v${info.appVersion || '1.0.0'} (${info.isPackaged ? 'Packaged' : 'Dev'})`);
  lines.push(`Electron: ${info.electron || process.versions.electron || 'n/a'} | Node: ${info.node || process.versions.node} | Chrome: ${info.chrome || process.versions.chrome || 'n/a'}`);
  lines.push(`OS: ${os.type()} ${os.release()} (${os.arch()}) | CPUs: ${os.cpus().length} | RAM: ${Math.round(os.totalmem() / 1073741824)} GB`);
  if (info.display) lines.push(`Primary Display: ${info.display}`);
  if (info.health) {
    lines.push('');
    lines.push('--- Live Health Snapshot ---');
    lines.push(JSON.stringify(info.health, null, 2));
  }
  if (info.config) {
    lines.push('');
    lines.push('--- Sanitized Config ---');
    lines.push(JSON.stringify(redactConfigForDiagnostics(info.config), null, 2));
  }
  if (Array.isArray(info.logs) && info.logs.length) {
    lines.push('');
    lines.push(`--- Recent Logs (Last ${info.logs.length} lines) ---`);
    lines.push(...info.logs);
  }
  lines.push('');
  return lines.join('\r\n');
}

function createUpdater(opts = {}) {
  const currentVersion = String(opts.currentVersion || '1.0.0').replace(/^v/i, '');
  const repo = opts.repo || DEFAULT_REPO;
  const apiUrl = opts.apiUrl || `https://api.github.com/repos/${repo}/releases/latest`;
  const webOrigin = opts.webOrigin || 'https://github.com';
  const allowWebFallback = opts.allowWebFallback !== false;
  const getDownloadDir = typeof opts.getDownloadDir === 'function'
    ? opts.getDownloadDir
    : () => path.join(os.homedir(), 'Downloads');
  const onState = typeof opts.onState === 'function' ? opts.onState : () => {};
  const requestJsonFn = typeof opts.requestJson === 'function' ? opts.requestJson : requestJson;
  const requestTextFn = typeof opts.requestText === 'function' ? opts.requestText : requestText;
  const downloadFn = typeof opts.downloadFile === 'function' ? opts.downloadFile : downloadFileWithProgress;

  let activeAbort = null;
  let state = {
    status: 'idle', // idle | checking | up-to-date | available | downloading | downloaded | error
    currentVersion,
    latestVersion: '',
    releaseName: '',
    releaseUrl: `https://github.com/${repo}/releases/latest`,
    publishedAt: '',
    notes: '',
    assets: [],
    selectedAssetName: '',
    checkedAtMs: 0,
    progress: { receivedBytes: 0, totalBytes: 0, percent: 0, speedBps: 0, etaSec: 0 },
    downloadedFile: '',
    downloadedAssetKind: '',
    downloadedSha256: '',
    sha256Verified: null, // null (not provided) | true | false
    error: '',
  };

  function emit() {
    const snap = getState();
    try { onState(snap); } catch (e) {}
    return snap;
  }

  function getState() {
    return {
      ...state,
      assets: state.assets.map((a) => ({ ...a })),
      progress: { ...state.progress },
    };
  }

  async function checkForUpdates(checkOpts = {}) {
    if (state.status === 'checking' || state.status === 'downloading') return getState();
    const mirror = normalizeMirrorPrefix(checkOpts.mirror || '');
    const skippedVersion = String(checkOpts.skippedVersion || '').trim().replace(/^v/i, '');
    const silent = Boolean(checkOpts.silent);

    state = { ...state, status: 'checking', error: '' };
    emit();

    try {
      const targetApi = checkOpts.apiUrl || apiUrl;
      let rel = null;
      try {
        rel = await requestJsonFn(targetApi, { timeoutMs: CHECK_TIMEOUT_MS });
      } catch (apiErr) {
        if (!allowWebFallback) throw apiErr;
        try {
          rel = await fetchReleaseFromWebFallback(repo, webOrigin, mirror, requestTextFn);
        } catch (webErr) {
          const isRateLimit = apiErr && (apiErr.statusCode === 403 || apiErr.statusCode === 429);
          throw new Error(isRateLimit
            ? 'GitHub API 已限流且网页回退连接失败，请检查网络或配置下方加速镜像'
            : ((webErr && webErr.message) || (apiErr && apiErr.message) || '检查更新失败'));
        }
      }
      const tag = String((rel && (rel.tag_name || rel.name)) || '').trim();
      const latestVersion = tag.replace(/^v/i, '');
      const assets = Array.isArray(rel && rel.assets)
        ? rel.assets.map(classifyAsset).filter((a) => a.downloadUrl && (a.kind === 'setup' || a.kind === 'portable'))
        : [];
      const preferred = assets.find((a) => a.kind === 'setup') || assets[0] || null;
      const hasNewer = Boolean(latestVersion && compareVersions(latestVersion, currentVersion) > 0);
      const isSkipped = Boolean(silent && hasNewer && skippedVersion && compareVersions(latestVersion, skippedVersion) === 0);

      state = {
        ...state,
        status: (hasNewer && !isSkipped) ? 'available' : 'up-to-date',
        latestVersion: latestVersion || currentVersion,
        releaseName: String((rel && rel.name) || tag || `v${latestVersion}`),
        releaseUrl: String((rel && rel.html_url) || `https://github.com/${repo}/releases/latest`),
        publishedAt: String((rel && rel.published_at) || ''),
        notes: String((rel && rel.body) || '').trim().slice(0, 6000),
        assets,
        selectedAssetName: preferred ? preferred.name : '',
        checkedAtMs: Date.now(),
        error: '',
        mirrorUsed: mirror,
      };
      return emit();
    } catch (err) {
      state = {
        ...state,
        status: 'error',
        checkedAtMs: Date.now(),
        error: (err && err.message) ? String(err.message) : '检查更新失败，请检查网络连接',
      };
      return emit();
    }
  }

  async function downloadUpdate(dlOpts = {}) {
    if (state.status === 'downloading') return getState();
    const assetName = String(dlOpts.assetName || state.selectedAssetName || '');
    const asset = state.assets.find((a) => a.name === assetName)
      || state.assets.find((a) => a.kind === 'setup')
      || state.assets[0];
    if (!asset || !asset.downloadUrl) {
      state = { ...state, status: 'error', error: '当前版本未包含可下载的 Windows 安装包，请前往 GitHub 发布页查看' };
      return emit();
    }

    const safeFileName = path.basename(asset.name).replace(/[<>:"/\\|?*]/g, '_');
    const destDir = dlOpts.destDir || getDownloadDir();
    const destPath = path.join(destDir, safeFileName);
    const dlUrl = applyMirror(asset.downloadUrl, dlOpts.mirror || '');

    activeAbort = new AbortController();
    state = {
      ...state,
      status: 'downloading',
      selectedAssetName: asset.name,
      downloadedFile: '',
      downloadedAssetKind: asset.kind,
      downloadedSha256: '',
      sha256Verified: null,
      progress: { receivedBytes: 0, totalBytes: asset.size || 0, percent: 0, speedBps: 0, etaSec: 0 },
      error: '',
    };
    emit();

    try {
      const res = await downloadFn(dlUrl, destPath, {
        expectedSize: asset.size,
        signal: activeAbort.signal,
        onProgress: (p) => {
          state.progress = { ...p };
          emit();
        },
      });
      activeAbort = null;
      const expectedSha = extractExpectedSha256(state.notes, asset.name);
      const shaVerified = expectedSha ? (expectedSha === res.sha256) : null;
      if (shaVerified === false) {
        try { if (fs.existsSync(res.filePath)) fs.unlinkSync(res.filePath); } catch (e) {}
        state = {
          ...state,
          status: 'error',
          error: '安装包 SHA-256 校验未通过，已自动删除损坏文件，请重新下载',
        };
        return emit();
      }
      state = {
        ...state,
        status: 'downloaded',
        downloadedFile: res.filePath,
        downloadedAssetKind: asset.kind,
        downloadedSha256: res.sha256,
        sha256Verified: shaVerified,
        progress: {
          receivedBytes: res.size,
          totalBytes: res.size || asset.size || 0,
          percent: 100,
          speedBps: state.progress.speedBps || 0,
          etaSec: 0,
        },
        error: '',
      };
      return emit();
    } catch (err) {
      activeAbort = null;
      if (err && err.message === 'ABORTED') {
        state = {
          ...state,
          status: state.latestVersion && compareVersions(state.latestVersion, currentVersion) > 0 ? 'available' : 'idle',
          progress: { receivedBytes: 0, totalBytes: 0, percent: 0, speedBps: 0, etaSec: 0 },
          error: '',
        };
        return emit();
      }
      state = {
        ...state,
        status: 'error',
        error: (err && err.message) ? String(err.message) : '下载失败，请稍后重试',
      };
      return emit();
    }
  }

  function cancelDownload() {
    if (activeAbort) {
      try { activeAbort.abort(); } catch (e) {}
      activeAbort = null;
      return true;
    }
    return false;
  }

  return {
    getState,
    checkForUpdates,
    downloadUpdate,
    cancelDownload,
  };
}

module.exports = {
  createUpdater,
  parseVersion,
  compareVersions,
  normalizeMirrorPrefix,
  applyMirror,
  extractExpectedSha256,
  classifyAsset,
  parseExpandedAssetsHtml,
  parseAtomReleaseEntry,
  redactConfigForDiagnostics,
  buildDiagnosticsReport,
};

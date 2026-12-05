'use strict';
// Ultra-fast native icon extraction (precompiled C# IShellItemImageFactory helper, ~40ms/batch)
// + disk-cached app catalog (1ms cold boot, lazy background refresh).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile, execFileSync } = require('child_process');
let electronApp = null;
try { ({ app: electronApp } = require('electron')); } catch (e) {}
const { pathToFileURL } = require('url');
const helperPaths = require('./helper-paths');

const ICON_CACHE_VER = 4; // 256px Shell extract + normalize, supersampled to crisp 128x128 PNG (4x lower Blink RGBA RAM!)
const CS_SRC = path.join(__dirname, 'native-helpers', 'icon-extractor.cs');
const WIN_ROOT = process.env.SystemRoot || 'C:\\Windows';
const CSC_PATHS = [
  path.join(WIN_ROOT, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
  path.join(WIN_ROOT, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
];
const MAX_INDEX_ENTRIES = 600;

let dir, indexFile, catalogFile;
let extractorExe = null;
let extractorFailAt = 0;
const EXTRACTOR_RETRY_MS = 5 * 60 * 1000;      // don't re-run csc for 5 min after a failed build
const FAIL_TTL_MS = 24 * 60 * 60 * 1000;        // retry icons whose extraction failed after 24h
const BATCH_FAIL_TTL_MS = 10 * 60 * 1000;       // whole-batch failure (helper crash/timeout): retry sooner
let index = {}; // key(lower path) -> { png, name, t, v, fail?, retryAt? }
const pending = new Map(); // key -> [resolvers]
let queue = new Map(); // lowerKey -> rawPath
let timer = null;
let running = false;
let cacheEpoch = 0;

function ensureExtractor() {
  if (extractorExe && fs.existsSync(extractorExe)) return extractorExe;
  if (extractorFailAt && Date.now() - extractorFailAt < EXTRACTOR_RETRY_MS) return null;
  let hash;
  try {
    hash = crypto.createHash('sha1').update(fs.readFileSync(CS_SRC)).digest('hex').slice(0, 8);
  } catch (e) {
    console.error('icons: cannot read extractor source:', e.message);
    extractorFailAt = Date.now();
    return null;
  }
  const exeName = `macdesk-icons-${hash}.exe`;
  const existing = helperPaths.findExistingHelper(exeName);
  if (existing) {
    extractorExe = existing;
    extractorFailAt = 0;
    return existing;
  }
  const csc = CSC_PATHS.find((p) => fs.existsSync(p));
  if (!csc) {
    console.error('icons: csc.exe not found');
    extractorFailAt = Date.now();
    return null;
  }
  const outDir = helperPaths.getWritableBinDir();
  const exePath = path.join(outDir, exeName);
  try {
    fs.mkdirSync(outDir, { recursive: true });
    const srcForCsc = helperPaths.getCompilableSource(CS_SRC);
    execFileSync(csc, [
      '/nologo', '/optimize+', '/target:exe',
      '/r:System.Drawing.dll',
      `/out:${exePath}`, srcForCsc,
    ], { windowsHide: true, timeout: 30000 });
    helperPaths.cleanupOldHelpers(/^macdesk-icons.*\.exe$/i, exeName);
    extractorExe = fs.existsSync(exePath) ? exePath : null;
    extractorFailAt = extractorExe ? 0 : Date.now();
    return extractorExe;
  } catch (e) {
    console.error('icons compile failed:', e.message);
    extractorFailAt = Date.now();
    return null;
  }
}

/** Remove in-/out- batch files left behind by previous (dead) MacDesk processes. */
function cleanupStaleBatchFiles() {
  let files = [];
  try { files = fs.readdirSync(dir); } catch (e) { return; }
  for (const f of files) {
    const m = /^(?:in|out)-(\d+)\.tsv$/i.exec(f);
    if (!m) continue;
    const pid = Number(m[1]);
    if (pid === process.pid) continue;
    let alive = false;
    try { process.kill(pid, 0); alive = true; } catch (e) { alive = e && e.code === 'EPERM'; }
    if (alive) continue; // another live instance may be using it
    try { fs.unlinkSync(path.join(dir, f)); } catch (e) {}
  }
  try { fs.unlinkSync(indexFile + '.tmp'); } catch (e) {}
}

function writeIndexAtomic() {
  if (!indexFile) return;
  const tmp = indexFile + '.tmp';
  const data = JSON.stringify(index);
  try {
    fs.writeFileSync(tmp, data, 'utf8');
    fs.renameSync(tmp, indexFile);
  } catch (e) {
    // rename can fail transiently on Windows (AV / indexer holding index.json): fall back to a direct write
    try { fs.writeFileSync(indexFile, data, 'utf8'); } catch (e2) {}
    try { fs.unlinkSync(tmp); } catch (e3) {}
  }
}

/** A cached entry is usable unless it is a failed extraction whose retry time has passed. */
function isUsable(entry) {
  if (!entry) return false;
  if (entry.png && !entry.fail) return true;
  const retryAt = entry.retryAt || ((entry.t || 0) + FAIL_TTL_MS);
  return Date.now() < retryAt;
}

function pruneIndexObject(idxObj, maxEntries = MAX_INDEX_ENTRIES, unlinkPng = null) {
  const entries = Object.entries(idxObj || {});
  if (entries.length <= maxEntries) return 0;
  // Evict failed entries first, then oldest timestamps so active apps stay cached
  entries.sort((a, b) => {
    const af = a[1] && a[1].fail ? 0 : 1;
    const bf = b[1] && b[1].fail ? 0 : 1;
    if (af !== bf) return af - bf;
    return ((a[1] && a[1].t) || 0) - ((b[1] && b[1].t) || 0);
  });
  const toRemove = entries.length - maxEntries;
  for (let i = 0; i < toRemove; i++) {
    const [k, v] = entries[i];
    delete idxObj[k];
    if (unlinkPng && v && v.png) {
      try { unlinkPng(v.png); } catch (e) {}
    }
  }
  return toRemove;
}

function init() {
  if (!electronApp) throw new Error('icons.init() requires Electron app');
  dir = path.join(electronApp.getPath('userData'), 'icons');
  fs.mkdirSync(dir, { recursive: true });
  indexFile = path.join(dir, 'index.json');
  catalogFile = path.join(electronApp.getPath('userData'), 'catalog.json');
  try {
    const raw = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
    index = {};
    for (const [k, v] of Object.entries(raw || {})) {
      if (v && v.v === ICON_CACHE_VER && isUsable(v)) {
        index[k] = v;
      }
    }
  } catch (e) { index = {}; }
  // Defer disk stat cleanup until well after initial MenuBar/Dock paint (0ms boot I/O!)
  const t = setTimeout(() => {
    try {
      cleanupStaleBatchFiles();
      let dirty = false;
      for (const [k, v] of Object.entries(index)) {
        if (v && v.png && !fs.existsSync(v.png)) {
          delete index[k];
          dirty = true;
        }
      }
      if (pruneIndexObject(index, MAX_INDEX_ENTRIES, (p) => fs.unlinkSync(p)) > 0) dirty = true;
      if (dirty) writeIndexAtomic();
    } catch (e) {}
  }, 9000);
  if (t.unref) t.unref();
}

const keyOf = (p) => String(p).toLowerCase();
const idOf = (p) => crypto.createHash('sha1').update(keyOf(p)).digest('hex').slice(0, 16);

function toInfo(entry) {
  if (!entry) return null;
  return { icon: entry.png ? pathToFileURL(entry.png).href + '?v=' + (entry.t || 0) : null, name: entry.name || null };
}

/** Synchronous cache lookup (expired failed entries count as missing). */
function peek(p) {
  const e = index[keyOf(p)];
  return isUsable(e) ? toInfo(e) : null;
}

/** Resolve icon+name for a path (exe, lnk, folder or shell:AppsFolder\AUMID). */
function get(p) {
  if (!p) return Promise.resolve(null);
  const k = keyOf(p);
  if (isUsable(index[k])) return Promise.resolve(toInfo(index[k]));
  return new Promise((resolve) => {
    if (!pending.has(k)) pending.set(k, []);
    pending.get(k).push(resolve);
    if (!queue.has(k)) queue.set(k, p);
    clearTimeout(timer);
    timer = setTimeout(flush, 35);
  });
}

function getMany(paths) { return Promise.all(paths.map(get)); }

function flush() {
  if (running || queue.size === 0) return;
  const exe = ensureExtractor();
  if (!exe) {
    // Extractor unavailable (failure remembered for 5 min): resolve with null, cache nothing.
    for (const k of queue.keys()) {
      for (const fnr of pending.get(k) || []) fnr(null);
      pending.delete(k);
    }
    queue.clear();
    return;
  }

  running = true;
  const epoch = cacheEpoch;
  const entries = [...queue.entries()].slice(0, 400);
  for (const [k] of entries) queue.delete(k);
  const list = entries.map(([, p]) => ({ id: idOf(p), path: p }));
  const inFile = path.join(dir, `in-${process.pid}.tsv`);
  const outFile = path.join(dir, `out-${process.pid}.tsv`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(inFile, list.map((it) => `${it.id}\t${it.path}`).join('\n'), 'utf8');
  } catch (e) {
    // Can't write the batch file: resolve with null (not cached) and never leave `running` stuck.
    console.error('icons: cannot write batch file:', e.message);
    for (const it of list) {
      const k = keyOf(it.path);
      for (const fnr of pending.get(k) || []) fnr(null);
      pending.delete(k);
    }
    running = false;
    return;
  }
  try { fs.unlinkSync(outFile); } catch (e) {}

  execFile(exe, [inFile, outFile, dir, '256', '128'], { windowsHide: true, timeout: 60000 }, (err) => {
    const res = {};
    let gotOutput = false;
    try {
      const text = fs.readFileSync(outFile, 'utf8');
      gotOutput = true;
      for (const line of text.split(/\r?\n/)) {
        if (!line) continue;
        const parts = line.split('\t');
        if (parts.length >= 2) {
          res[parts[0]] = { png: parts[1] || null, name: parts[2] || null };
        }
      }
    } catch (e) {
      if (err) console.error('icon extraction failed', err.message);
    }
    try { fs.unlinkSync(inFile); } catch (e) {}
    try { fs.unlinkSync(outFile); } catch (e) {}

    const t = Date.now();
    const stale = epoch !== cacheEpoch;
    for (const it of list) {
      const r = res[it.id] || {};
      const k = keyOf(it.path);
      if (!stale) {
        if (r.png) {
          index[k] = { png: r.png, name: r.name || null, t, v: ICON_CACHE_VER };
        } else {
          // Failed extraction: cache negatively with a TTL so it is retried later instead of forever.
          index[k] = {
            png: null, name: r.name || null, t, v: ICON_CACHE_VER,
            fail: true, retryAt: t + (gotOutput ? FAIL_TTL_MS : BATCH_FAIL_TTL_MS),
          };
        }
      }
      for (const fnr of pending.get(k) || []) fnr(stale ? null : toInfo(index[k]));
      pending.delete(k);
    }
    if (!stale) {
      if (Object.keys(index).length > MAX_INDEX_ENTRIES + 50) {
        pruneIndexObject(index, MAX_INDEX_ENTRIES, (p) => fs.unlinkSync(p));
      }
      writeIndexAtomic();
    }
    running = false;
    if (queue.size) flush();
  });
}

function clearCache() {
  cacheEpoch++;
  index = {};
  catalog = null;
  try { for (const f of fs.readdirSync(dir)) if (f.endsWith('.png') || f === 'index.json' || f === 'index.json.tmp') fs.unlinkSync(path.join(dir, f)); } catch (e) {}
  try { if (catalogFile && fs.existsSync(catalogFile)) fs.unlinkSync(catalogFile); } catch (e) {}
}

// ---------------- App catalog (disk-cached for 1ms boot!) ----------------
const KNOWN_FOLDERS = {
  '{6D809377-6AF0-444B-8957-A3773F02200E}': () => process.env.ProgramW6432 || process.env.ProgramFiles,
  '{7C5A40EF-A0FB-4BFC-874A-C0F2E0B9FA8E}': () => process.env['ProgramFiles(x86)'],
  '{905E63B6-C1BF-494E-B29C-65B732D3D21A}': () => process.env.ProgramFiles,
  '{F38BF404-1D43-42F2-9305-67DE0B28FC23}': () => process.env.SystemRoot,
  '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}': () => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32'),
  '{D65231B0-B2F1-4857-A4CE-A8E7C6EA7D27}': () => path.join(process.env.SystemRoot || 'C:\\Windows', 'SysWOW64'),
  '{F1B32785-6FBA-4FCF-9D55-7B8E7F157091}': () => process.env.LOCALAPPDATA,
  '{3EB685DB-65F9-4CF6-A03A-E3EF65729F3D}': () => process.env.APPDATA,
  '{62AB5D82-FDC1-4DC3-A9DD-070D1D495D97}': () => process.env.ProgramData,
  '{5E6C858F-0E22-4760-9AFE-EA3317B67173}': () => process.env.USERPROFILE,
};

function resolveAppIdPath(appId) {
  const m = /^(\{[0-9A-Fa-f-]{36}\})\\(.+)$/.exec(appId);
  if (m) {
    const base = KNOWN_FOLDERS[m[1].toUpperCase()];
    if (base && base()) return path.join(base(), m[2]);
    return null;
  }
  if (/^[a-zA-Z]:\\/.test(appId)) return appId;
  return null;
}

const JUNK = /(uninstall|卸载|readme|自述|帮助文档|help|manual|手册|license|许可|website|网站|官网|release notes|changelog|documentation|修复|repair|安装向导|setup)/i;

let catalog = null;
let catalogPromise = null;

function readDiskCatalog() {
  if (!catalogFile) return null;
  try {
    const data = JSON.parse(fs.readFileSync(catalogFile, 'utf8'));
    if (Array.isArray(data) && data.length > 0) return data;
  } catch (e) {}
  return null;
}

function loadCatalog(force = false) {
  if (catalog && !force) return Promise.resolve(catalog);
  if (!force) {
    const cached = readDiskCatalog();
    if (cached) {
      catalog = cached;
      return Promise.resolve(catalog);
    }
  }
  if (catalogPromise) return catalogPromise;

  catalogPromise = new Promise((resolve) => {
    const cmd = '[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-StartApps | Select-Object Name,AppID | ConvertTo-Json -Compress';
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd],
      { windowsHide: true, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8', timeout: 60000 }, (err, stdout) => {
        let list = [];
        try { list = JSON.parse(stdout.replace(/^\uFEFF/, '')); } catch (e) { console.error('Get-StartApps failed', err && err.message); }
        if (!Array.isArray(list)) list = list ? [list] : [];
        const seen = new Set();
        const apps = [];
        for (const a of list) {
          if (!a || !a.Name || !a.AppID) continue;
          if (JUNK.test(a.Name)) continue;
          if (/^https?:/i.test(a.AppID) || /\.(url|txt|chm|pdf|html?)$/i.test(a.AppID)) continue;
          const key = a.Name.toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          const exe = resolveAppIdPath(a.AppID);
          apps.push({ name: a.Name, appId: a.AppID, path: exe && /\.exe$/i.test(exe) ? exe : null, iconKey: 'shell:AppsFolder\\' + a.AppID });
        }
        apps.sort((x, y) => x.name.localeCompare(y.name, 'zh-CN'));
        catalog = apps;
        catalogPromise = null;
        try {
          if (catalogFile && apps.length) {
            const tmp = catalogFile + '.tmp';
            fs.writeFileSync(tmp, JSON.stringify(apps), 'utf8');
            fs.renameSync(tmp, catalogFile);
          }
        } catch (e) {
          try { if (catalogFile && apps.length) fs.writeFileSync(catalogFile, JSON.stringify(apps), 'utf8'); } catch (e2) {}
        }
        resolve(apps);
      });
  });
  return catalogPromise;
}

function isCatalogFresh(maxAgeMs = 6 * 60 * 60 * 1000) {
  if (!catalogFile) return false;
  try {
    const st = fs.statSync(catalogFile);
    return st.size > 10 && (Date.now() - st.mtimeMs) < maxAgeMs;
  } catch (e) {
    return false;
  }
}

module.exports = { init, ensureExtractor, get, getMany, peek, clearCache, loadCatalog, isCatalogFresh, resolveAppIdPath, keyOf, pruneIndexObject };

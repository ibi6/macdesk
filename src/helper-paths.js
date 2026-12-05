'use strict';
// Unified path resolver for native C# helpers (works seamlessly in both dev mode and packaged app.asar builds).
const fs = require('fs');
const os = require('os');
const path = require('path');

function getElectronApp() {
  try {
    const e = require('electron');
    return (e && e.app) ? e.app : null;
  } catch (err) {
    return null;
  }
}

function isPackaged() {
  const a = getElectronApp();
  return Boolean(a && a.isPackaged);
}

/** Read-only directory where pre-compiled helper .exe files live (resources/bin when packaged, repo bin/ in dev). */
function getBundledBinDir() {
  if (isPackaged() && process.resourcesPath) {
    return path.join(process.resourcesPath, 'bin');
  }
  return path.join(__dirname, '..', 'bin');
}

/** Writable directory for on-demand compiled helper .exe files (%APPDATA%/macdesk/bin when packaged, repo bin/ in dev). */
function getWritableBinDir() {
  const a = getElectronApp();
  if (isPackaged() && a) {
    try { return path.join(a.getPath('userData'), 'bin'); } catch (e) {}
  }
  return path.join(__dirname, '..', 'bin');
}

/** Locate an existing compiled helper exe (prefers pre-bundled resources/bin, then writable userData/bin). */
function findExistingHelper(exeName) {
  const bundled = path.join(getBundledBinDir(), exeName);
  if (fs.existsSync(bundled)) return bundled;
  const writable = path.join(getWritableBinDir(), exeName);
  if (fs.existsSync(writable)) return writable;
  return null;
}

/** Return a real filesystem path to a .cs helper source that csc.exe can read (handles app.asar safely). */
function getCompilableSource(csPath) {
  if (!/app\.asar(?:[\\/]|$)/i.test(csPath)) return csPath;
  const unpacked = csPath.replace(/app\.asar([\\/])/i, 'app.asar.unpacked$1');
  if (fs.existsSync(unpacked)) return unpacked;
  const tmpFile = path.join(os.tmpdir(), 'macdesk-build-' + path.basename(csPath));
  fs.writeFileSync(tmpFile, fs.readFileSync(csPath));
  return tmpFile;
}

/** Best-effort cleanup of older unlocked helper binaries in the writable bin directory. */
function cleanupOldHelpers(prefixRe, keepName) {
  const dir = getWritableBinDir();
  const keep = keepName.toLowerCase();
  try {
    if (!fs.existsSync(dir)) return;
    for (const f of fs.readdirSync(dir)) {
      if (prefixRe.test(f) && f.toLowerCase() !== keep) {
        try { fs.unlinkSync(path.join(dir, f)); } catch (e) {}
      }
    }
  } catch (e) {}
}

module.exports = {
  isPackaged,
  getBundledBinDir,
  getWritableBinDir,
  findExistingHelper,
  getCompilableSource,
  cleanupOldHelpers,
};

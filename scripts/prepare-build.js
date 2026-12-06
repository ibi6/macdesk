'use strict';
// Pre-compile and stage ONLY the exact active hash-matched C# native helpers into build-bin/
// so electron-builder packages zero stale binaries and end users get instant 0ms first launch.
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'build-bin');

const icons = require(path.join(ROOT, 'src', 'icons.js'));
const sysctrl = require(path.join(ROOT, 'src', 'sysctrl.js'));
const keyhook = require(path.join(ROOT, 'src', 'keyhook.js'));
const traybridge = require(path.join(ROOT, 'src', 'traybridge.js'));
const liveWallpaper = require(path.join(ROOT, 'src', 'live-wallpaper.js'));

const bins = [
  ['icons', icons.ensureExtractor()],
  ['sysctrl', sysctrl.ensureBinary()],
  ['keyhook', keyhook.ensureBinary()],
  ['traybridge', traybridge.ensureHelper()],
  ['livewall', liveWallpaper.ensureBinary()],
];

fs.rmSync(OUT_DIR, { recursive: true, force: true });
fs.mkdirSync(OUT_DIR, { recursive: true });

for (const [label, srcPath] of bins) {
  if (!srcPath || !fs.existsSync(srcPath)) {
    throw new Error(`Failed to prepare native helper: ${label}`);
  }
  const dest = path.join(OUT_DIR, path.basename(srcPath));
  fs.copyFileSync(srcPath, dest);
  const sz = fs.statSync(dest).size;
  console.log(`STAGED [${label}]: ${path.basename(dest)} (${sz} bytes)`);
}

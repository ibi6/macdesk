'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const TEE_FILENAME = 'macdesk-statusline-tee.js';
const META_FILENAME = 'macdesk-statusline-meta.json';
const OUTPUT_FILENAME = 'macdesk-statusline.json';
const TEE_MARKER = 'macdesk-statusline-tee.js';

function sha256(str) {
  return crypto.createHash('sha256').update(String(str || ''), 'utf8').digest('hex');
}

function writeAtomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, content, 'utf8');
  try {
    fs.renameSync(tmp, filePath);
  } catch (e) {
    fs.writeFileSync(filePath, content, 'utf8');
    try { fs.unlinkSync(tmp); } catch (e2) {}
  }
}

function getPaths(claudeDir) {
  const dir = claudeDir || path.join(os.homedir(), '.claude');
  return {
    claudeDir: dir,
    settingsPath: path.join(dir, 'settings.json'),
    teeScriptPath: path.join(dir, TEE_FILENAME),
    metaPath: path.join(dir, META_FILENAME),
    outputPath: path.join(dir, OUTPUT_FILENAME),
  };
}

function isMacDeskCommand(cmd) {
  return typeof cmd === 'string' && cmd.toLowerCase().includes(TEE_MARKER.toLowerCase());
}

function summarizeCommand(statusLine, preserved = false) {
  if (!statusLine || typeof statusLine !== 'object') return '无';
  const cmd = String(statusLine.command || '').trim();
  if (!cmd) return '无';
  if (/ccline/i.test(cmd)) return preserved ? 'ccline（已保留）' : 'ccline';
  return cmd.length > 56 ? `${cmd.slice(0, 53)}...` : cmd;
}

function resolveNodeExecutable(nodeBin) {
  if (nodeBin && fs.existsSync(nodeBin)) return nodeBin;
  // Prefer `node` on PATH (NOT Electron binary, which is not standalone node)
  try {
    const cmd = process.platform === 'win32' ? 'where.exe' : 'which';
    const out = execFileSync(cmd, ['node'], { windowsHide: true, encoding: 'utf8', timeout: 3000 }).trim();
    const first = out.split(/\r?\n/).map((s) => s.trim()).find((p) => p && fs.existsSync(p));
    if (first) return first;
  } catch (e) {}
  // Fallback: if currently running under plain node.exe (not Electron)
  if (!process.versions.electron && process.execPath && fs.existsSync(process.execPath)) {
    return process.execPath;
  }
  return null;
}

/**
 * Generates the standalone zero-dependency Node tee wrapper script.
 * - Buffers raw stdin as Buffer[] (UTF-8 multi-byte safe, capped at 512KB).
 * - Atomically mirrors stdin JSON to macdesk-statusline.json (never fails the user's statusLine on write error).
 * - Spawns original statusLine command (e.g. ccline), forwards exact raw stdin bytes,
 *   streams stdout & stderr untouched, and exits with the original command's exit code.
 */
function buildTeeScriptSource() {
  return `'use strict';
// MacDesk Non-Destructive Claude Code statusLine Tee Wrapper
// Mirrors statusLine JSON to macdesk-statusline.json while preserving original statusLine stdout/stderr/exitCode.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const MAX_BYTES = 512 * 1024;
const metaPath = path.join(__dirname, ${JSON.stringify(META_FILENAME)});
const defaultOut = path.join(__dirname, ${JSON.stringify(OUTPUT_FILENAME)});

function readMeta() {
  try {
    return JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  } catch (e) {
    return {};
  }
}

function writeQuotaAtomic(outPath, buf) {
  try {
    const text = buf.toString('utf8').trim();
    if (!text) return;
    JSON.parse(text); // Validate JSON before replacing last-good file
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    const tmp = outPath + '.tmp.' + process.pid;
    fs.writeFileSync(tmp, buf);
    try {
      fs.renameSync(tmp, outPath);
    } catch (e) {
      fs.writeFileSync(outPath, buf);
      try { fs.unlinkSync(tmp); } catch (e2) {}
    }
  } catch (e) {
    // Never break original Claude Code statusLine when mirror write fails
  }
}

const chunks = [];
let total = 0;
let truncated = false;

process.stdin.on('data', (chunk) => {
  const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  if (total + b.length <= MAX_BYTES) {
    chunks.push(b);
    total += b.length;
  } else if (!truncated) {
    const remain = MAX_BYTES - total;
    if (remain > 0) chunks.push(b.subarray(0, remain));
    total = MAX_BYTES;
    truncated = true;
  }
});

process.stdin.on('end', () => {
  const payload = Buffer.concat(chunks);
  const meta = readMeta();
  const outPath = (meta && typeof meta.outputPath === 'string' && meta.outputPath) ? meta.outputPath : defaultOut;
  if (!truncated && payload.length > 0) {
    writeQuotaAtomic(outPath, payload);
  }

  const origCmd = meta && meta.originalStatusLine && typeof meta.originalStatusLine.command === 'string'
    ? meta.originalStatusLine.command.trim()
    : '';
  if (!origCmd || origCmd.toLowerCase().includes(${JSON.stringify(TEE_MARKER.toLowerCase())})) {
    process.exit(0);
    return;
  }

  try {
    const child = spawn(origCmd, {
      shell: true,
      windowsHide: true,
      stdio: ['pipe', 'inherit', 'inherit'],
    });
    child.on('error', () => process.exit(0));
    child.on('close', (code) => process.exit(typeof code === 'number' ? code : 0));
    if (child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(payload);
    }
  } catch (e) {
    process.exit(0);
  }
});

process.stdin.resume();
`;
}

function readJsonSafe(filePath) {
  if (!fs.existsSync(filePath)) return { exists: false, raw: '', data: null, error: null };
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const data = JSON.parse(raw);
    return { exists: true, raw, data, error: null };
  } catch (e) {
    return { exists: true, raw: '', data: null, error: e };
  }
}

function getClaudeTeeStatus(opts = {}) {
  const p = getPaths(opts.claudeDir);
  const settingsInfo = readJsonSafe(p.settingsPath);
  const metaInfo = readJsonSafe(p.metaPath);
  const nodeBin = resolveNodeExecutable(opts.nodeBin);
  const currentSl = settingsInfo.data && typeof settingsInfo.data === 'object' ? settingsInfo.data.statusLine : null;
  const hasMarker = Boolean(currentSl && isMacDeskCommand(currentSl.command));
  const scriptExists = fs.existsSync(p.teeScriptPath);
  const meta = metaInfo.data && typeof metaInfo.data === 'object' ? metaInfo.data : null;

  let conflict = false;
  let conflictReason = '';
  if (meta && meta.installed && !hasMarker) {
    conflict = true;
    conflictReason = '检测到 ~/.claude/settings.json 中的 statusLine 已被外部修改';
  } else if (hasMarker && !scriptExists) {
    conflict = true;
    conflictReason = '包装脚本缺失，请重新点击「一键无损接入」或「恢复原配置」';
  }

  const installed = Boolean(hasMarker && scriptExists);
  return {
    installed,
    conflict,
    conflictReason,
    hasSettings: settingsInfo.exists,
    settingsParseError: settingsInfo.error ? settingsInfo.error.message : '',
    nodeAvailable: Boolean(nodeBin),
    nodeBin: nodeBin || '',
    hasBackup: Boolean(meta && meta.backupPath && fs.existsSync(meta.backupPath)),
    originalStatusLine: meta ? (meta.originalStatusLine || null) : (hasMarker ? null : (currentSl || null)),
    originalSummary: summarizeCommand(meta ? meta.originalStatusLine : (hasMarker ? null : currentSl), installed),
    currentSummary: summarizeCommand(currentSl, false),
    targetPath: p.outputPath,
    settingsPath: p.settingsPath,
    teeScriptPath: p.teeScriptPath,
    hasQuotaFile: fs.existsSync(p.outputPath),
  };
}

function installClaudeTee(opts = {}) {
  const p = getPaths(opts.claudeDir);
  const nodeBin = resolveNodeExecutable(opts.nodeBin);
  if (!nodeBin) {
    return { ok: false, error: '未检测到 Node.js 可执行文件，为保护现有配置未修改 settings.json', status: getClaudeTeeStatus(opts) };
  }

  const settingsInfo = readJsonSafe(p.settingsPath);
  if (settingsInfo.exists && settingsInfo.error) {
    return { ok: false, error: `~/.claude/settings.json 解析失败：${settingsInfo.error.message}`, status: getClaudeTeeStatus(opts) };
  }

  const settingsObj = (settingsInfo.data && typeof settingsInfo.data === 'object' && !Array.isArray(settingsInfo.data))
    ? { ...settingsInfo.data }
    : {};
  const prevMeta = readJsonSafe(p.metaPath).data || null;
  const curSl = settingsObj.statusLine && typeof settingsObj.statusLine === 'object' ? settingsObj.statusLine : null;
  const alreadyWrapped = Boolean(curSl && isMacDeskCommand(curSl.command));

  // Idempotent: never nest wrapper around itself; preserve original statusLine from first install
  let originalStatusLine = null;
  if (alreadyWrapped) {
    originalStatusLine = prevMeta ? (prevMeta.originalStatusLine || null) : null;
  } else {
    originalStatusLine = curSl ? JSON.parse(JSON.stringify(curSl)) : null;
  }

  // Backup existing settings.json before modifying
  let backupPath = (prevMeta && prevMeta.backupPath && fs.existsSync(prevMeta.backupPath)) ? prevMeta.backupPath : '';
  if (settingsInfo.exists && (!alreadyWrapped || !backupPath)) {
    backupPath = path.join(p.claudeDir, `settings.json.macdesk-bak-${Date.now()}`);
    writeAtomic(backupPath, settingsInfo.raw);
  }

  // Write standalone zero-dep tee wrapper script
  writeAtomic(p.teeScriptPath, buildTeeScriptSource());

  // Build command using forward slashes (safe on Windows & POSIX shells) and quoted paths
  const nodeArg = `"${nodeBin.replace(/\\/g, '/')}"`;
  const scriptArg = `"${p.teeScriptPath.replace(/\\/g, '/')}"`;
  const nextStatusLine = {
    ...(originalStatusLine && typeof originalStatusLine === 'object' ? originalStatusLine : {}),
    type: 'command',
    command: `${nodeArg} ${scriptArg}`,
  };
  settingsObj.statusLine = nextStatusLine;

  const nextSettingsRaw = JSON.stringify(settingsObj, null, 2) + '\n';
  const meta = {
    version: 1,
    installed: true,
    installedAt: Date.now(),
    outputPath: p.outputPath,
    backupPath,
    originalStatusLine,
    originalHadStatusLine: Boolean(originalStatusLine),
    installedCommand: nextStatusLine.command,
    settingsHashAfterInstall: sha256(nextSettingsRaw),
  };

  writeAtomic(p.metaPath, JSON.stringify(meta, null, 2) + '\n');
  writeAtomic(p.settingsPath, nextSettingsRaw);

  return { ok: true, alreadyWrapped, status: getClaudeTeeStatus(opts) };
}

function uninstallClaudeTee(opts = {}) {
  const force = Boolean(opts.force);
  const p = getPaths(opts.claudeDir);
  const settingsInfo = readJsonSafe(p.settingsPath);
  const metaInfo = readJsonSafe(p.metaPath);
  const meta = metaInfo.data && typeof metaInfo.data === 'object' ? metaInfo.data : null;

  if (settingsInfo.exists && settingsInfo.error) {
    return { ok: false, error: `~/.claude/settings.json 解析失败：${settingsInfo.error.message}`, status: getClaudeTeeStatus(opts) };
  }

  const settingsObj = (settingsInfo.data && typeof settingsInfo.data === 'object' && !Array.isArray(settingsInfo.data))
    ? { ...settingsInfo.data }
    : {};
  const curSl = settingsObj.statusLine && typeof settingsObj.statusLine === 'object' ? settingsObj.statusLine : null;
  const hasMarker = Boolean(curSl && isMacDeskCommand(curSl.command));

  if (!hasMarker && !force) {
    if (meta && meta.installed) {
      return {
        ok: false,
        conflict: true,
        error: '检测到 settings.json 的 statusLine 已被外部修改，已保留你的修改（如需还原请使用强制恢复）',
        status: getClaudeTeeStatus(opts),
      };
    }
    return { ok: true, unchanged: true, status: getClaudeTeeStatus(opts) };
  }

  if (meta && meta.originalHadStatusLine && meta.originalStatusLine) {
    settingsObj.statusLine = meta.originalStatusLine;
  } else {
    delete settingsObj.statusLine;
  }

  if (settingsInfo.exists) {
    writeAtomic(p.settingsPath, JSON.stringify(settingsObj, null, 2) + '\n');
  }
  try { if (fs.existsSync(p.teeScriptPath)) fs.unlinkSync(p.teeScriptPath); } catch (e) {}
  if (meta) {
    writeAtomic(p.metaPath, JSON.stringify({ ...meta, installed: false, uninstalledAt: Date.now() }, null, 2) + '\n');
  }

  return { ok: true, restoredOriginal: Boolean(meta && meta.originalHadStatusLine), status: getClaudeTeeStatus(opts) };
}

function restoreClaudeStatusLine(opts = {}) {
  return uninstallClaudeTee({ ...opts, force: true });
}

module.exports = {
  TEE_FILENAME,
  META_FILENAME,
  OUTPUT_FILENAME,
  TEE_MARKER,
  getPaths,
  buildTeeScriptSource,
  getClaudeTeeStatus,
  installClaudeTee,
  uninstallClaudeTee,
  restoreClaudeStatusLine,
};

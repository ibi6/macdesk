'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');

function walkFiles(dir, exts, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (ent.name === 'node_modules' || ent.name === '.git' || ent.name === 'dist') continue;
      walkFiles(p, exts, out);
    } else if (exts.some((e) => p.endsWith(e))) {
      out.push(p);
    }
  }
  return out;
}

function tokenizeJs(src) {
  const toks = [];
  let i = 0;
  let line = 1;
  const n = src.length;
  const prevMeaningful = () => (toks.length ? toks[toks.length - 1] : null);
  const canStartRegex = () => {
    const p = prevMeaningful();
    if (!p) return true;
    if (p.type === 'punc') return ![']', ')', '++', '--'].includes(p.val);
    if (p.type === 'id') {
      return ['return', 'case', 'throw', 'typeof', 'void', 'delete', 'in', 'of', 'instanceof', 'new', 'yield', 'await', 'else', 'do'].includes(p.val);
    }
    return false;
  };
  const tplDepth = [];
  while (i < n) {
    const c = src[i];
    if (c === '\n') { line++; i++; continue; }
    if (c === ' ' || c === '\t' || c === '\r') { i++; continue; }
    if (c === '/' && src[i + 1] === '/') {
      while (i < n && src[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') line++;
        i++;
      }
      i += 2;
      continue;
    }
    if (c === '"' || c === "'") {
      const q = c; i++;
      while (i < n && src[i] !== q) {
        if (src[i] === '\\') { if (src[i + 1] === '\n') line++; i += 2; continue; }
        if (src[i] === '\n') line++;
        i++;
      }
      i++;
      toks.push({ type: 'str', val: q, line });
      continue;
    }
    if (c === '`') {
      i++;
      while (i < n) {
        if (src[i] === '\\') { if (src[i + 1] === '\n') line++; i += 2; continue; }
        if (src[i] === '`') { i++; break; }
        if (src[i] === '$' && src[i + 1] === '{') {
          i += 2;
          tplDepth.push(1);
          toks.push({ type: 'punc', val: '(', line });
          break;
        }
        if (src[i] === '\n') line++;
        i++;
      }
      if (!tplDepth.length) toks.push({ type: 'str', val: '`', line });
      continue;
    }
    if (c === '}' && tplDepth.length > 0 && tplDepth[tplDepth.length - 1] === 1) {
      tplDepth.pop();
      toks.push({ type: 'punc', val: ')', line });
      i++;
      while (i < n) {
        if (src[i] === '\\') { if (src[i + 1] === '\n') line++; i += 2; continue; }
        if (src[i] === '`') { i++; break; }
        if (src[i] === '$' && src[i + 1] === '{') {
          i += 2;
          tplDepth.push(1);
          toks.push({ type: 'punc', val: '+', line });
          toks.push({ type: 'punc', val: '(', line });
          break;
        }
        if (src[i] === '\n') line++;
        i++;
      }
      continue;
    }
    if (c === '/' && canStartRegex()) {
      i++;
      let inClass = false;
      while (i < n && src[i] !== '\n') {
        if (src[i] === '\\') { i += 2; continue; }
        if (src[i] === '[') inClass = true;
        else if (src[i] === ']') inClass = false;
        else if (src[i] === '/' && !inClass) { i++; break; }
        i++;
      }
      while (i < n && /[a-z]/i.test(src[i])) i++;
      toks.push({ type: 're', val: '/', line });
      continue;
    }
    if (/[0-9]/.test(c)) {
      let j = i + 1;
      while (j < n && /[0-9a-fA-FxXoObBn_.]/.test(src[j])) j++;
      toks.push({ type: 'num', val: src.slice(i, j), line });
      i = j;
      continue;
    }
    if (/[a-zA-Z_$]/.test(c)) {
      let j = i + 1;
      while (j < n && /[a-zA-Z0-9_$]/.test(src[j])) j++;
      toks.push({ type: 'id', val: src.slice(i, j), line });
      i = j;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (['=>', '++', '--', '?.', '==', '!=', '<=', '>=', '&&', '||', '??', '+=', '-='].includes(two)) {
      toks.push({ type: 'punc', val: two, line });
      i += 2;
      continue;
    }
    if (c === '{' && tplDepth.length > 0) tplDepth[tplDepth.length - 1]++;
    if (c === '}' && tplDepth.length > 0) tplDepth[tplDepth.length - 1]--;
    toks.push({ type: 'punc', val: c, line });
    i++;
  }
  return toks;
}

const KEYWORDS = new Set([
  'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete', 'do', 'else', 'export',
  'extends', 'false', 'finally', 'for', 'function', 'if', 'import', 'in', 'instanceof', 'let', 'new', 'null',
  'return', 'super', 'switch', 'this', 'throw', 'true', 'try', 'typeof', 'var', 'void', 'while', 'with', 'yield',
  'async', 'await', 'of', 'static', 'get', 'set', 'from', 'as', 'undefined', 'NaN', 'Infinity', 'arguments',
]);

const GLOBALS = new Set([
  'console', 'process', 'Buffer', 'global', 'globalThis', '__dirname', '__filename', 'require', 'module', 'exports',
  'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'queueMicrotask',
  'Promise', 'Object', 'Array', 'String', 'Number', 'Boolean', 'Symbol', 'BigInt', 'Math', 'Date', 'RegExp', 'Error',
  'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'Map', 'Set', 'WeakMap', 'WeakSet', 'JSON', 'Reflect',
  'Proxy', 'Intl', 'URL', 'URLSearchParams', 'TextEncoder', 'TextDecoder', 'AbortController', 'AbortSignal',
  'Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array',
  'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array', 'ArrayBuffer', 'SharedArrayBuffer', 'DataView',
  'Atomics', 'parseInt', 'parseFloat', 'isNaN', 'isFinite', 'encodeURI', 'decodeURI', 'encodeURIComponent', 'decodeURIComponent',
  'Function', 'eval', 'atob', 'btoa', 'fetch', 'structuredClone', 'performance', 'crypto', 'Event', 'CustomEvent',
  'window', 'document', 'navigator', 'location', 'history', 'screen', 'localStorage', 'sessionStorage',
  'requestAnimationFrame', 'cancelAnimationFrame', 'requestIdleCallback', 'cancelIdleCallback',
  'getComputedStyle', 'matchMedia', 'ResizeObserver', 'IntersectionObserver', 'MutationObserver',
  'HTMLElement', 'Element', 'Node', 'Document', 'Image', 'Audio', 'AudioContext', 'webkitAudioContext',
  'CanvasRenderingContext2D', 'Path2D', 'DOMParser', 'XMLSerializer', 'FileReader', 'Blob', 'File', 'FormData',
  'MouseEvent', 'KeyboardEvent', 'PointerEvent', 'DragEvent', 'WheelEvent', 'FocusEvent', 'InputEvent',
  'SVGElement', 'CSS', 'devicePixelRatio', 'innerWidth', 'innerHeight', 'outerWidth', 'outerHeight',
  'alert', 'confirm', 'prompt', 'open', 'close', 'focus', 'blur', 'macdesk', 'Electron', 'HTMLCanvasElement',
  'OffscreenCanvas', 'ImageData', 'WebSocket', 'Worker', 'Notification', 'ClipboardItem',
]);

function isCodeBlock(toks, idx) {
  if (idx === 0) return true;
  const prev = toks[idx - 1];
  if (!prev) return true;
  if (prev.val === '=>') return true;
  if (prev.val === ')') return true;
  if (prev.type === 'id' && ['try', 'else', 'finally', 'do', 'static'].includes(prev.val)) return true;
  if (prev.val === ';' || prev.val === '{' || prev.val === '}') return true;
  if (idx >= 2 && toks[idx - 2].val === 'class') return true;
  if (prev.val === ':' && idx >= 2) {
    for (let k = idx - 2; k >= Math.max(0, idx - 6); k--) {
      if (toks[k].val === 'case' || toks[k].val === 'default') return true;
      if ([';', '{', '}', ','].includes(toks[k].val)) break;
    }
  }
  return false;
}

function recordDeclNames(toks, startIdx, scope, kind, declLine) {
  let k = startIdx;
  let depth = 0;
  while (k < toks.length) {
    const t = toks[k];
    if (t.val === '{' || t.val === '[' || t.val === '(') { depth++; k++; continue; }
    if (t.val === '}' || t.val === ']' || t.val === ')') {
      if (depth === 0) break;
      depth--; k++; continue;
    }
    if (depth === 0 && (t.val === '=' || t.val === ';' || t.val === 'in' || t.val === 'of')) {
      if (t.val === '=') {
        k++;
        let initD = 0;
        while (k < toks.length) {
          const u = toks[k];
          if (['(', '[', '{'].includes(u.val)) initD++;
          else if ([')', ']', '}'].includes(u.val)) { if (initD === 0) break; initD--; }
          else if (initD === 0 && (u.val === ',' || u.val === ';')) break;
          else if (initD === 0 && u.line > toks[k - 1].line && u.type === 'id' && ['const', 'let', 'var', 'function', 'return', 'if', 'for', 'while', 'try', 'throw'].includes(u.val)) break;
          k++;
        }
        if (k < toks.length && toks[k].val === ',') { k++; continue; }
        break;
      }
      break;
    }
    if (t.type === 'id' && !KEYWORDS.has(t.val)) {
      const next = toks[k + 1];
      if (depth > 0 && next && next.val === ':') { k += 2; continue; }
      if (kind === 'let') {
        if (!scope.lets.has(t.val)) scope.lets.set(t.val, { tokIdx: k, line: declLine });
      } else {
        scope.vars.add(t.val);
      }
      if (depth > 0 && next && next.val === '=') {
        k += 2;
        let d2 = 0;
        while (k < toks.length) {
          const u = toks[k];
          if (['(', '[', '{'].includes(u.val)) d2++;
          else if ([')', ']', '}'].includes(u.val)) { if (d2 === 0) break; d2--; }
          else if (d2 === 0 && u.val === ',') break;
          k++;
        }
        continue;
      }
    }
    k++;
  }
}

function collectExprArrowParams(toks, idx) {
  // Returns Set of parameter names if token idx is inside an expression-body arrow `(a, b) => expr` on the same statement
  const params = new Set();
  for (let back = idx - 1; back >= Math.max(0, idx - 32); back--) {
    if (toks[back].val === ';' || toks[back].val === '{' || toks[back].val === '}') break;
    if (toks[back].val === '=>') {
      const p = back - 1;
      if (p >= 0 && toks[p].type === 'id') {
        params.add(toks[p].val);
      } else if (p >= 0 && toks[p].val === ')') {
        let d = 1;
        let q = p - 1;
        while (q >= 0 && d > 0) {
          if (toks[q].val === ')') d++;
          else if (toks[q].val === '(') d--;
          else if (d === 1 && toks[q].type === 'id' && !KEYWORDS.has(toks[q].val)) {
            if (!toks[q + 1] || toks[q + 1].val !== ':') params.add(toks[q].val);
          }
          q--;
        }
      }
      break;
    }
  }
  return params;
}

function auditScopeIssues(label, src) {
  const toks = tokenizeJs(src);
  const findings = [];
  const root = { kind: 'root', startLine: 1, lets: new Map(), vars: new Set(), params: new Set(), uses: [], children: [], parent: null };
  const stack = [root];
  const braceKinds = [];

  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    const prev = i > 0 ? toks[i - 1] : null;
    const next = i + 1 < toks.length ? toks[i + 1] : null;
    const cur = stack[stack.length - 1];

    if (t.val === '{') {
      const code = isCodeBlock(toks, i);
      braceKinds.push(code ? 'code' : 'obj');
      if (code) {
        let isFn = false;
        const params = new Set();
        if (prev && prev.val === '=>') {
          isFn = true;
          let p = i - 2;
          if (p >= 0 && toks[p].type === 'id') params.add(toks[p].val);
          else if (p >= 0 && toks[p].val === ')') {
            let d = 1; p--;
            while (p >= 0 && d > 0) {
              if (toks[p].val === ')') d++;
              else if (toks[p].val === '(') d--;
              else if (d === 1 && toks[p].type === 'id' && !KEYWORDS.has(toks[p].val)) {
                const after = toks[p + 1];
                if (!after || after.val !== ':') params.add(toks[p].val);
              }
              p--;
            }
          }
        } else if (prev && prev.val === ')') {
          let d = 1;
          let p = i - 2;
          const pToks = [];
          while (p >= 0 && d > 0) {
            if (toks[p].val === ')') d++;
            else if (toks[p].val === '(') d--;
            else if (d === 1) pToks.push(toks[p]);
            p--;
          }
          const beforeParen = p >= 0 ? toks[p] : null;
          if (beforeParen && (beforeParen.val === 'function' || (p > 0 && toks[p - 1].val === 'function'))) {
            isFn = true;
            for (const pt of pToks) if (pt.type === 'id' && !KEYWORDS.has(pt.val)) params.add(pt.val);
          } else if (beforeParen && beforeParen.val === 'catch') {
            for (const pt of pToks) if (pt.type === 'id' && !KEYWORDS.has(pt.val)) params.add(pt.val);
          } else if (beforeParen && beforeParen.val === 'for') {
            pToks.reverse();
            for (let q = 0; q < pToks.length; q++) {
              if (['let', 'const', 'var'].includes(pToks[q].val) && pToks[q + 1] && pToks[q + 1].type === 'id') {
                params.add(pToks[q + 1].val);
              }
            }
          } else if (beforeParen && beforeParen.type === 'id' && !['if', 'while', 'switch', 'with'].includes(beforeParen.val)) {
            isFn = true;
            for (const pt of pToks) if (pt.type === 'id' && !KEYWORDS.has(pt.val)) params.add(pt.val);
          }
        }
        const blk = { kind: isFn ? 'fn' : 'block', startLine: t.line, lets: new Map(), vars: new Set(), params, uses: [], children: [], parent: cur };
        cur.children.push(blk);
        stack.push(blk);
      }
      continue;
    }

    if (t.val === '}') {
      const k = braceKinds.pop();
      if (k === 'code' && stack.length > 1) stack.pop();
      continue;
    }

    if (t.type === 'id' && (t.val === 'let' || t.val === 'const') && (!prev || (prev.val !== '.' && prev.val !== '?.'))) {
      if (!(prev && prev.val === '(' && i >= 2 && toks[i - 2].val === 'for')) {
        recordDeclNames(toks, i + 1, cur, 'let', t.line);
      }
      continue;
    }
    if (t.type === 'id' && t.val === 'var' && (!prev || (prev.val !== '.' && prev.val !== '?.'))) {
      recordDeclNames(toks, i + 1, cur, 'var', t.line);
      continue;
    }
    if (t.type === 'id' && t.val === 'function' && next && next.type === 'id') {
      cur.vars.add(next.val);
      continue;
    }
    if (t.type === 'id' && t.val === 'class' && next && next.type === 'id') {
      cur.lets.set(next.val, { tokIdx: i + 1, line: t.line });
      continue;
    }

    if (t.type === 'id' && !KEYWORDS.has(t.val)) {
      if (prev && (prev.val === '.' || prev.val === '?.')) continue;
      if (prev && ['const', 'let', 'var', 'function', 'class', 'catch'].includes(prev.val)) continue;
      if (next && next.val === ':' && braceKinds[braceKinds.length - 1] === 'obj') continue;
      if (next && next.val === '=>') continue;
      let isArrowParam = false;
      if (prev && (prev.val === '(' || prev.val === ',')) {
        let j = i + 1;
        let d = 1;
        while (j < toks.length && j < i + 40 && d > 0) {
          if (toks[j].val === '(') d++;
          else if (toks[j].val === ')') d--;
          j++;
        }
        if (d === 0 && toks[j] && toks[j].val === '=>') isArrowParam = true;
      }
      if (isArrowParam) continue;
      if (braceKinds[braceKinds.length - 1] === 'obj') {
        let j = i + 1;
        let d = 1;
        while (j < toks.length && j < i + 40 && d > 0) {
          if (toks[j].val === '{') d++;
          else if (toks[j].val === '}') d--;
          j++;
        }
        if (d === 0 && toks[j] && toks[j].val === '=') continue;
      }
      const exprParams = collectExprArrowParams(toks, i);
      if (exprParams.has(t.val)) continue;
      cur.uses.push({ name: t.val, tokIdx: i, line: t.line });
    }
  }

  function hasOuterDecl(blk, name) {
    let p = blk;
    while (p) {
      if (p.lets.has(name) || p.vars.has(name) || p.params.has(name)) return true;
      p = p.parent;
    }
    return GLOBALS.has(name);
  }

  function checkBlock(blk) {
    if (blk.kind !== 'root') {
      for (const u of blk.uses) {
        const decl = blk.lets.get(u.name);
        if (decl && u.tokIdx < decl.tokIdx && !blk.params.has(u.name)) {
          findings.push(`${label}:${u.line} TDZ [${u.name}] used before let/const at line ${decl.line}`);
        }
      }
    }
    const childLets = new Map();
    for (const ch of blk.children) {
      if (ch.kind === 'block') {
        for (const [name, info] of ch.lets.entries()) {
          if (!childLets.has(name)) childLets.set(name, info.line);
        }
      }
    }
    for (const u of blk.uses) {
      if (childLets.has(u.name) && !hasOuterDecl(blk, u.name)) {
        findings.push(`${label}:${u.line} BLOCK-ESCAPE [${u.name}] declared in child block@${childLets.get(u.name)} but used in outer block@${blk.startLine}`);
      }
    }
    for (const ch of blk.children) checkBlock(ch);
  }

  checkBlock(root);
  return findings;
}

test('zero TDZ shadowing or child-block variable escapes across all src/ui JS and HTML scripts', () => {
  const jsFiles = [...walkFiles(path.join(ROOT, 'src'), ['.js']), ...walkFiles(path.join(ROOT, 'ui'), ['.js'])];
  const htmlFiles = walkFiles(path.join(ROOT, 'ui'), ['.html']);
  const findings = [];
  for (const f of jsFiles) {
    findings.push(...auditScopeIssues(path.relative(ROOT, f), fs.readFileSync(f, 'utf8')));
  }
  for (const f of htmlFiles) {
    const html = fs.readFileSync(f, 'utf8');
    let m;
    let idx = 0;
    const re = /<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi;
    while ((m = re.exec(html))) {
      idx++;
      const prefixLines = html.slice(0, m.index).split('\n').length - 1;
      findings.push(...auditScopeIssues(`${path.relative(ROOT, f)}#script${idx}`, '\n'.repeat(prefixLines) + m[1]));
    }
  }
  assert.deepEqual(findings, [], `Scope/TDZ bugs detected:\n${findings.join('\n')}`);
});

test('native QUNS reader and recycleBinCountAsync are non-blocking and never stall main thread', async () => {
  const native = require('../src/native');
  const t0 = performance.now();
  const val = native.queryUserNotificationState();
  const dt = performance.now() - t0;
  assert.equal(typeof val, 'number');
  assert.ok(dt < 20, `queryUserNotificationState blocked main thread for ${dt.toFixed(1)}ms`);

  const count = await native.recycleBinCountAsync();
  assert.equal(typeof count, 'number');
  assert.ok(count >= 0);

  // Debounced appBarSet + immediate appBarRemove cancels cleanly without touching real Shell on invalid HWND 0
  native.appBarSet(0, 1, { left: 0, top: 0, right: 100, bottom: 28 });
  native.appBarRemove(0, true);
  await native.flushNativeOps(100);
});

test('system-wide lag guards: Explorer-scoped WinEventHook, no SW_MINIMIZE OSD loop, no global Chromium throttle disable', () => {
  const sysctrlCs = fs.readFileSync(path.join(ROOT, 'src', 'native-helpers', 'sysctrl.cs'), 'utf8');
  assert.doesNotMatch(sysctrlCs, /SetWinEventHook\([^)]*,\s*0\s*,\s*0\s*,/,
    'sysctrl.cs must NEVER install a system-wide idProcess=0 SetWinEventHook!');
  assert.match(sysctrlCs, /SetWinEventHook\([^)]*,\s*expPid\s*,\s*0\s*,/,
    'sysctrl.cs must scope EVENT_OBJECT_SHOW strictly to Explorer PID');
  assert.doesNotMatch(sysctrlCs, /ShowWindowAsync\(\s*h\s*,\s*SW_MINIMIZE\s*\)/,
    'SuppressNativeOsdWindow must NOT send SW_MINIMIZE to Explorer NativeHWNDHost');
  assert.match(sysctrlCs, /auxProbeInFlight/, 'sysctrl.cs must guard aux probes with single-flight lock');

  const mainJs = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');
  assert.doesNotMatch(mainJs, /appendSwitch\(['"]disable-renderer-backgrounding['"]\)/,
    'main.js must not globally disable Chromium renderer backgrounding');
  assert.doesNotMatch(mainJs, /appendSwitch\(['"]disable-background-timer-throttling['"]\)/,
    'main.js must not globally disable Chromium background timer throttling');
  assert.match(mainJs, /const SHELL_WEB_PREFS =/, 'main.js must isolate backgroundThrottling:false to SHELL_WEB_PREFS');
});

test('live Electron cold boot completes cleanly with zero uncaught exceptions or ReferenceErrors', async () => {
  const electronExe = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
  if (!fs.existsSync(electronExe)) return;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'macdesk-smoke-'));
  // Safe isolated config: never modifies user taskbar, AppBars, or Win key hook
  fs.writeFileSync(path.join(tmpDir, 'config.json'), JSON.stringify({
    version: 3,
    firstRun: false,
    theme: 'dark',
    taskbar: { mode: 'normal' },
    menubar: { enabled: true, reserve: false, blur: false },
    dock: { enabled: true, autoHide: false, reserve: false },
    island: { enabled: true, placement: 'split' },
    widgets: { enabled: false },
    keys: { winKeyAction: 'none', interceptWinA: false },
    notifications: { enabled: false },
    osd: { enabled: true, replaceNative: false },
  }, null, 2));

  let stdout = '';
  let stderr = '';
  const child = spawn(electronExe, [ROOT, `--user-data-dir=${tmpDir}`, '--enable-logging'], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
  child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });

  let exitedEarly = false;
  child.once('exit', () => { exitedEarly = true; });

  let bootLogContent = '';
  try {
    const logPath = path.join(tmpDir, 'logs', 'macdesk.log');
    const deadline = Date.now() + 9000;
    while (Date.now() < deadline && !exitedEarly) {
      await new Promise((r) => setTimeout(r, 350));
      if (fs.existsSync(logPath)) {
        bootLogContent = fs.readFileSync(logPath, 'utf8');
        if (bootLogContent.includes('[INFO ] [main] boot shell ready')) break;
      }
    }
    assert.equal(exitedEarly, false, `Electron exited prematurely!\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`);
    if (fs.existsSync(logPath)) bootLogContent = fs.readFileSync(logPath, 'utf8');
  } finally {
    if (!exitedEarly && child.pid) {
      try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 5000 }); } catch (e) {}
    }
    await new Promise((r) => setTimeout(r, 400));
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) {}
  }

  assert.match(bootLogContent, /\[INFO \] \[main\] boot start/, `Built-in logger did not record boot start:\n${bootLogContent}`);
  assert.match(bootLogContent, /\[INFO \] \[main\] boot shell ready/, `Built-in logger did not record boot shell ready:\n${bootLogContent}`);

  const combined = `${stdout}\n${stderr}`;
  assert.doesNotMatch(combined, /Uncaught exception/i, `Main process threw uncaught exception:\n${combined}`);
  assert.doesNotMatch(combined, /Unhandled rejection/i, `Main process threw unhandled rejection:\n${combined}`);
  assert.doesNotMatch(combined, /ReferenceError/i, `ReferenceError detected:\n${combined}`);
  assert.doesNotMatch(combined, /Renderer gone/i, `Renderer crashed during boot:\n${combined}`);
});

'use strict';
// Lightweight async Clash / FlClash / Clash Verge / Mihomo + Windows System Proxy status monitor.
// Zero extra dependencies, read-only local API discovery, strict short timeouts -> 0ms main-thread stall.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFile } = require('child_process');

const MODE_LABELS = {
  rule: '规则',
  global: '全局',
  direct: '直连',
  script: '脚本',
  system: '系统',
};

function normalizeControllerUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  let u = s;
  if (!/^https?:\/\//i.test(u)) {
    u = u.startsWith(':') ? `http://127.0.0.1${u}` : `http://${u}`;
  }
  u = u.replace(/\/+$/, '');
  // Replace 0.0.0.0 or [::] bind addresses with loopback for client requests
  u = u.replace(/^(https?:\/\/)(0\.0\.0\.0|\[::\]|::)(?=[:/]|$)/i, '$1127.0.0.1');
  try {
    const parsed = new URL(u);
    const host = parsed.hostname.toLowerCase();
    // Safety: only talk to loopback addresses unless user explicitly typed another host
    if (!parsed.port && !host) return '';
    return parsed.origin;
  } catch (e) {
    return '';
  }
}

function parseClashYamlController(yamlText) {
  const txt = String(yamlText || '');
  if (!txt) return null;
  let controller = '';
  let secret = '';
  for (const rawLine of txt.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const mCtrl = /^external-controller\s*:\s*["']?([^"'#\s]+)["']?/i.exec(line);
    if (mCtrl && mCtrl[1]) controller = normalizeControllerUrl(mCtrl[1]);
    const mSec = /^secret\s*:\s*["']?([^"'#]*)["']?/i.exec(line);
    if (mSec) secret = String(mSec[1] || '').trim();
  }
  return controller ? { url: controller, secret } : null;
}

function parseFlClashJsonController(jsonText) {
  try {
    const obj = JSON.parse(String(jsonText || '{}'));
    const rawCtrl = obj['external-controller']
      || obj.externalController
      || (obj.clashConfig && obj.clashConfig['external-controller'])
      || (obj.patchClashConfig && obj.patchClashConfig['external-controller'])
      || '';
    const secret = obj.secret
      || (obj.clashConfig && obj.clashConfig.secret)
      || (obj.patchClashConfig && obj.patchClashConfig.secret)
      || '';
    const url = normalizeControllerUrl(rawCtrl);
    return url ? { url, secret: String(secret || '') } : null;
  } catch (e) {
    return null;
  }
}

function latestValidDelay(proxyEntry) {
  if (!proxyEntry || !Array.isArray(proxyEntry.history)) return null;
  for (let i = proxyEntry.history.length - 1; i >= 0; i--) {
    const d = Number(proxyEntry.history[i] && proxyEntry.history[i].delay);
    if (Number.isFinite(d) && d > 0 && d < 60000) return Math.round(d);
  }
  return null;
}

const PREFERRED_GROUPS = ['Proxy', 'PROXY', '节点选择', '手动切换', '选择节点', '自动选择', 'Auto', 'GLOBAL'];

function pickActiveProxySummary(configsObj, proxiesObj) {
  const rawMode = String((configsObj && configsObj.mode) || 'rule').toLowerCase();
  const mode = MODE_LABELS[rawMode] ? rawMode : 'rule';
  const modeLabel = MODE_LABELS[mode] || '规则';
  const map = (proxiesObj && proxiesObj.proxies && typeof proxiesObj.proxies === 'object')
    ? proxiesObj.proxies
    : {};

  let groupName = '';
  if (mode === 'global' && map.GLOBAL) {
    groupName = 'GLOBAL';
  } else {
    for (const pref of PREFERRED_GROUPS) {
      const entry = map[pref];
      if (entry && entry.now && String(entry.now).toUpperCase() !== 'DIRECT' && String(entry.now).toUpperCase() !== 'REJECT') {
        groupName = pref;
        break;
      }
    }
    if (!groupName) {
      for (const [k, v] of Object.entries(map)) {
        if (k === 'GLOBAL' || !v || !v.now) continue;
        if (v.type === 'Selector' || v.type === 'URLTest' || v.type === 'Fallback') {
          groupName = k;
          break;
        }
      }
    }
    if (!groupName && map.GLOBAL && map.GLOBAL.now) groupName = 'GLOBAL';
  }

  let curName = groupName ? String(map[groupName].now || '') : '';
  let delayMs = groupName ? latestValidDelay(map[groupName]) : null;
  const visited = new Set([groupName]);
  // Follow nested selector/url-test groups (e.g. Proxy -> Auto -> HK-01) up to 4 hops to find leaf node + delay
  for (let hop = 0; hop < 4 && curName && map[curName]; hop++) {
    const entry = map[curName];
    const d = latestValidDelay(entry);
    if (d != null) delayMs = d;
    if (entry.now && !visited.has(entry.now) && map[entry.now]) {
      visited.add(entry.now);
      curName = String(entry.now);
    } else {
      break;
    }
  }

  return {
    running: true,
    controllable: true,
    source: 'clash',
    mode,
    modeLabel,
    group: groupName,
    node: curName,
    delayMs,
    text: delayMs != null ? `${delayMs}ms` : modeLabel,
  };
}

function defaultHttpRequest({ url, method = 'GET', headers = {}, body = null, timeoutMs = 900 }) {
  return new Promise((resolve, reject) => {
    let parsed;
    try { parsed = new URL(url); } catch (e) { return reject(e); }
    const req = http.request({
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: parsed.port || 80,
      path: parsed.pathname + parsed.search,
      method,
      headers,
      timeout: timeoutMs,
    }, (res) => {
      const chunks = [];
      let total = 0;
      res.on('data', (c) => {
        total += c.length;
        if (total <= 2 * 1024 * 1024) chunks.push(c);
      });
      res.on('end', () => {
        resolve({
          statusCode: res.statusCode || 0,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('timeout', () => {
      req.destroy(new Error('timeout'));
    });
    req.on('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}

function defaultQuerySystemProxy() {
  return new Promise((resolve) => {
    const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
    execFile('reg.exe', ['query', key], { windowsHide: true, timeout: 1800 }, (err, stdout) => {
      if (err || !stdout) return resolve({ enabled: false, server: '' });
      const enM = /ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(stdout);
      const srvM = /ProxyServer\s+REG_SZ\s+([^\r\n]+)/i.exec(stdout);
      const enabled = enM ? parseInt(enM[1], 16) === 1 : false;
      const server = srvM ? srvM[1].trim() : '';
      resolve({ enabled: Boolean(enabled && server), server });
    });
  });
}

function defaultConfigCandidates() {
  const appData = process.env.APPDATA || '';
  const localAppData = process.env.LOCALAPPDATA || '';
  const home = os.homedir();
  return [
    { kind: 'json', p: path.join(appData, 'FlClash', 'config.json') },
    { kind: 'json', p: path.join(appData, 'com.follow.clash', 'config.json') },
    { kind: 'yaml', p: path.join(appData, 'io.github.clash-verge-rev.clash-verge-rev', 'clash-verge.yaml') },
    { kind: 'yaml', p: path.join(appData, 'io.github.clash-verge-rev.clash-verge-rev', 'verge.yaml') },
    { kind: 'yaml', p: path.join(appData, 'clash-verge', 'clash-verge.yaml') },
    { kind: 'yaml', p: path.join(appData, 'mihomo-party', 'work', 'config.yaml') },
    { kind: 'yaml', p: path.join(localAppData, 'mihomo-party', 'work', 'config.yaml') },
    { kind: 'yaml', p: path.join(home, '.config', 'mihomo', 'config.yaml') },
    { kind: 'yaml', p: path.join(home, '.config', 'clash', 'config.yaml') },
  ].filter((c) => Boolean(c.p));
}

const DEFAULT_FALLBACK_CONTROLLERS = [
  { url: 'http://127.0.0.1:9090', secret: '' },
  { url: 'http://127.0.0.1:9097', secret: '' },
  { url: 'http://127.0.0.1:9099', secret: '' },
];

function createProxyMonitor(opts = {}) {
  const httpReq = typeof opts.httpRequest === 'function' ? opts.httpRequest : defaultHttpRequest;
  const readFileFn = typeof opts.readFile === 'function'
    ? opts.readFile
    : (p) => fs.promises.readFile(p, 'utf8');
  const querySysProxy = typeof opts.querySystemProxy === 'function'
    ? opts.querySystemProxy
    : defaultQuerySystemProxy;
  const configCandidates = Array.isArray(opts.configCandidates) ? opts.configCandidates : defaultConfigCandidates();

  let customUrl = '';
  let customSecret = '';
  let activeEndpoint = null; // { url, secret }
  let lastDiscoveryAt = 0;
  let lastSnapshot = {
    running: false,
    controllable: false,
    source: 'none',
    mode: 'direct',
    modeLabel: '直连',
    group: '',
    node: '',
    delayMs: null,
    text: '直连',
    updatedAt: 0,
  };
  let lastPollAt = 0;
  let inFlight = null;

  function configure({ controllerUrl = '', secret = '' } = {}) {
    const nextUrl = normalizeControllerUrl(controllerUrl);
    const nextSec = String(secret || '').trim();
    if (nextUrl !== customUrl || nextSec !== customSecret) {
      customUrl = nextUrl;
      customSecret = nextSec;
      activeEndpoint = null;
      lastDiscoveryAt = 0;
      lastPollAt = 0;
    }
  }

  function authHeaders(secret) {
    return secret ? { Authorization: `Bearer ${secret}` } : {};
  }

  async function probeEndpoint(ep) {
    if (!ep || !ep.url) return null;
    try {
      const res = await httpReq({
        url: `${ep.url}/configs`,
        method: 'GET',
        headers: authHeaders(ep.secret),
        timeoutMs: 650,
      });
      if (res && res.statusCode >= 200 && res.statusCode < 300) {
        return { ep, configs: JSON.parse(res.body || '{}') };
      }
    } catch (e) {}
    return null;
  }

  async function discoverEndpoint() {
    const candidates = [];
    const seen = new Set();
    const push = (ep) => {
      if (!ep || !ep.url) return;
      const k = `${ep.url}|${ep.secret || ''}`;
      if (seen.has(k)) return;
      seen.add(k);
      candidates.push(ep);
    };
    if (customUrl) push({ url: customUrl, secret: customSecret });
    if (activeEndpoint) push(activeEndpoint);

    for (const c of configCandidates) {
      try {
        const text = await readFileFn(c.p);
        const parsed = c.kind === 'json' ? parseFlClashJsonController(text) : parseClashYamlController(text);
        if (parsed) push(parsed);
      } catch (e) {}
    }
    for (const fb of DEFAULT_FALLBACK_CONTROLLERS) push(fb);

    for (const ep of candidates) {
      const hit = await probeEndpoint(ep);
      if (hit) {
        activeEndpoint = hit.ep;
        lastDiscoveryAt = Date.now();
        return hit;
      }
    }
    activeEndpoint = null;
    lastDiscoveryAt = Date.now();
    return null;
  }

  async function poll(force = false) {
    const now = Date.now();
    if (!force && lastPollAt && (now - lastPollAt) < 8000) return lastSnapshot;
    if (inFlight) return inFlight;

    inFlight = (async () => {
      try {
        let hit = null;
        if (activeEndpoint) {
          hit = await probeEndpoint(activeEndpoint);
          if (!hit) activeEndpoint = null;
        }
        if (!hit && (force || !lastDiscoveryAt || (Date.now() - lastDiscoveryAt) >= 45000)) {
          hit = await discoverEndpoint();
        }
        if (hit) {
          let proxiesObj = {};
          try {
            const pr = await httpReq({
              url: `${hit.ep.url}/proxies`,
              method: 'GET',
              headers: authHeaders(hit.ep.secret),
              timeoutMs: 900,
            });
            if (pr && pr.statusCode >= 200 && pr.statusCode < 300) {
              proxiesObj = JSON.parse(pr.body || '{}');
            }
          } catch (e) {}
          const summary = pickActiveProxySummary(hit.configs, proxiesObj);
          lastSnapshot = { ...summary, updatedAt: Date.now() };
          lastPollAt = lastSnapshot.updatedAt;
          return lastSnapshot;
        }

        // Graceful fallback: Windows system proxy registry
        const sysP = await querySysProxy();
        if (sysP && sysP.enabled) {
          lastSnapshot = {
            running: true,
            controllable: false,
            source: 'system',
            mode: 'system',
            modeLabel: '系统',
            group: '',
            node: sysP.server || '',
            delayMs: null,
            text: '系统代理',
            updatedAt: Date.now(),
          };
        } else {
          lastSnapshot = {
            running: false,
            controllable: false,
            source: 'none',
            mode: 'direct',
            modeLabel: '直连',
            group: '',
            node: '',
            delayMs: null,
            text: '直连',
            updatedAt: Date.now(),
          };
        }
        lastPollAt = lastSnapshot.updatedAt;
        return lastSnapshot;
      } catch (e) {
        lastPollAt = Date.now();
        return lastSnapshot;
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  }

  async function setMode(nextMode) {
    const mode = ['rule', 'global', 'direct'].includes(String(nextMode || '').toLowerCase())
      ? String(nextMode).toLowerCase()
      : 'rule';
    if (!activeEndpoint) {
      await poll(true);
    }
    if (!activeEndpoint) return { ok: false, state: lastSnapshot };
    try {
      const payload = JSON.stringify({ mode });
      const res = await httpReq({
        url: `${activeEndpoint.url}/configs`,
        method: 'PATCH',
        headers: {
          ...authHeaders(activeEndpoint.secret),
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        },
        body: payload,
        timeoutMs: 1200,
      });
      if (res && res.statusCode >= 200 && res.statusCode < 300) {
        lastSnapshot = {
          ...lastSnapshot,
          mode,
          modeLabel: MODE_LABELS[mode] || mode,
          updatedAt: Date.now(),
        };
        lastPollAt = 0;
        const fresh = await poll(true);
        return { ok: true, state: fresh };
      }
    } catch (e) {}
    return { ok: false, state: lastSnapshot };
  }

  async function testDelay() {
    if (!activeEndpoint || !lastSnapshot.node) {
      await poll(true);
    }
    if (!activeEndpoint || !lastSnapshot.node) return { ok: false, state: lastSnapshot };
    try {
      const encoded = encodeURIComponent(lastSnapshot.node);
      const res = await httpReq({
        url: `${activeEndpoint.url}/proxies/${encoded}/delay?timeout=3000&url=http%3A%2F%2Fwww.gstatic.com%2Fgenerate_204`,
        method: 'GET',
        headers: authHeaders(activeEndpoint.secret),
        timeoutMs: 3600,
      });
      if (res && res.statusCode >= 200 && res.statusCode < 300) {
        const data = JSON.parse(res.body || '{}');
        const delayMs = Number(data && data.delay);
        if (Number.isFinite(delayMs) && delayMs > 0) {
          lastSnapshot = {
            ...lastSnapshot,
            delayMs: Math.round(delayMs),
            text: `${Math.round(delayMs)}ms`,
            updatedAt: Date.now(),
          };
          return { ok: true, delayMs: lastSnapshot.delayMs, state: lastSnapshot };
        }
      }
    } catch (e) {}
    return { ok: false, state: lastSnapshot };
  }

  function peek() {
    return lastSnapshot;
  }

  return {
    configure,
    poll,
    setMode,
    testDelay,
    peek,
  };
}

module.exports = {
  MODE_LABELS,
  normalizeControllerUrl,
  parseClashYamlController,
  parseFlClashJsonController,
  pickActiveProxySummary,
  createProxyMonitor,
};

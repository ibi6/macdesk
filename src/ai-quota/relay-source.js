'use strict';
const http = require('http');
const https = require('https');

const DEFAULT_TIMEOUT_MS = 8500;
const MAX_RESPONSE_BYTES = 256 * 1024;
const VALID_TYPES = new Set(['new-api', 'one-api', 'new-api-user', 'openai-billing']);

function normalizeBaseUrl(raw) {
  const s = String(raw || '').trim().replace(/\/+$/, '');
  if (!s) return '';
  try {
    const u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return `${u.origin}${u.pathname === '/' ? '' : u.pathname.replace(/\/+$/, '')}`;
  } catch (e) {
    return '';
  }
}

function normalizeRelayType(raw) {
  const s = String(raw || '').trim().toLowerCase();
  return VALID_TYPES.has(s) ? s : 'new-api';
}

function relayTypeLabel(type) {
  if (type === 'one-api') return 'One API';
  if (type === 'openai-billing') return 'OpenAI API';
  return 'New API';
}

function formatMoney(amount, currency = '¥') {
  const cur = currency === '$' ? '$' : '¥';
  const n = Number(amount);
  if (!Number.isFinite(n)) return `${cur}--`;
  const abs = Math.abs(n);
  const fixed = abs >= 1000 ? n.toFixed(0) : (abs >= 100 ? n.toFixed(1) : n.toFixed(2));
  return `${cur}${fixed}`;
}

function normalizeRelayConfig(raw, idx = 0) {
  const src = (raw && typeof raw === 'object') ? raw : {};
  const type = normalizeRelayType(src.type);
  const baseUrl = normalizeBaseUrl(src.baseUrl || src.url || '');
  const name = String(src.name || '').trim().slice(0, 28)
    || (baseUrl ? (() => { try { return new URL(baseUrl).hostname.replace(/^www\./, '').slice(0, 20); } catch (e) { return `站点 ${idx + 1}`; } })() : `站点 ${idx + 1}`);
  const currency = src.currency === '$' ? '$' : '¥';
  const quotaPerUnitRaw = Number(src.quotaPerUnit);
  const quotaPerUnit = Number.isFinite(quotaPerUnitRaw) && quotaPerUnitRaw > 0 ? quotaPerUnitRaw : 500000;
  const lowRaw = Number(src.lowThreshold);
  const lowThreshold = Number.isFinite(lowRaw) && lowRaw >= 0 ? Math.min(100000, lowRaw) : 5;
  return {
    id: String(src.id || `relay-${idx + 1}`).trim().slice(0, 48),
    name,
    type,
    baseUrl,
    apiKey: String(src.apiKey || src.token || '').trim(),
    userId: String(src.userId || '').trim(),
    currency,
    quotaPerUnit,
    lowThreshold,
    enabled: src.enabled !== false,
    showInMenuBar: src.showInMenuBar !== false,
  };
}

function defaultHttpRequest(urlStr, headers = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(urlStr);
    } catch (e) {
      return reject(new Error('无效的站点地址'));
    }
    const mod = u.protocol === 'http:' ? http : https;
    const req = mod.request(u, {
      method: 'GET',
      timeout: timeoutMs,
      headers: {
        Accept: 'application/json',
        'User-Agent': 'MacDesk/1.0',
        ...headers,
      },
    }, (res) => {
      const status = res.statusCode || 0;
      const chunks = [];
      let total = 0;
      let aborted = false;
      res.on('data', (chunk) => {
        total += chunk.length;
        if (total > MAX_RESPONSE_BYTES) {
          aborted = true;
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        if (aborted) return reject(new Error('响应体过大'));
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (e) {}
        resolve({ status, text, json });
      });
    });
    req.on('timeout', () => {
      req.destroy(new Error('请求超时'));
    });
    req.on('error', (err) => reject(err));
    req.end();
  });
}

function buildRelayResult(cfg, patch = {}, nowMs = Date.now()) {
  const currency = cfg.currency === '$' ? '$' : '¥';
  const remaining = typeof patch.remaining === 'number' && Number.isFinite(patch.remaining) ? Math.max(0, patch.remaining) : null;
  const used = typeof patch.used === 'number' && Number.isFinite(patch.used) ? Math.max(0, patch.used) : 0;
  const total = typeof patch.total === 'number' && Number.isFinite(patch.total)
    ? Math.max(0, patch.total)
    : (remaining !== null ? remaining + used : null);
  const unlimited = Boolean(patch.unlimited);
  const usedPct = (total && total > 0)
    ? Math.max(0, Math.min(100, Math.round((used / total) * 100)))
    : 0;
  const isLow = Boolean(
    patch.status === 'ok'
    && remaining !== null
    && cfg.lowThreshold > 0
    && remaining < cfg.lowThreshold
  );
  return {
    id: cfg.id,
    name: cfg.name,
    type: cfg.type,
    typeLabel: relayTypeLabel(cfg.type),
    baseUrl: cfg.baseUrl,
    currency,
    lowThreshold: cfg.lowThreshold,
    enabled: cfg.enabled,
    showInMenuBar: cfg.showInMenuBar,
    status: patch.status || 'idle',
    remaining,
    used,
    total,
    usedPct,
    unlimited,
    isLow,
    keyNote: unlimited ? `Key: 无限额度 (已用 ${formatMoney(used, currency)})` : (patch.keyNote || ''),
    formattedBalance: remaining !== null ? formatMoney(remaining, currency) : (unlimited ? '无限' : `${currency}--`),
    formattedUsed: formatMoney(used, currency),
    formattedTotal: total !== null ? formatMoney(total, currency) : `${currency}--`,
    updatedAtMs: patch.updatedAtMs || (patch.status === 'ok' ? nowMs : null),
    errorMsg: patch.errorMsg || '',
  };
}

function parseUserSelfResponse(json, cfg) {
  if (!json || typeof json !== 'object') return null;
  const data = (json.data && typeof json.data === 'object') ? json.data : json;
  const rawQuota = Number(data.quota);
  const rawUsed = Number(data.used_quota ?? data.usedQuota ?? 0);
  if (!Number.isFinite(rawQuota)) return null;
  const divisor = cfg.quotaPerUnit || 500000;
  const remaining = rawQuota / divisor;
  const used = Number.isFinite(rawUsed) ? rawUsed / divisor : 0;
  return {
    status: 'ok',
    remaining,
    used,
    total: remaining + used,
    unlimited: false,
  };
}

function parseTokenUsageResponse(json, cfg) {
  if (!json || typeof json !== 'object') return null;
  const data = (json.data && typeof json.data === 'object') ? json.data : json;
  const unlimited = Boolean(data.unlimited_quota === true || data.unlimited === true);
  const granted = Number(data.total_granted ?? data.hard_limit_usd);
  const usedRaw = Number(data.total_used ?? data.used_quota ?? 0);
  const availRaw = Number(data.total_available ?? data.remain_quota);

  const divisor = cfg.quotaPerUnit || 500000;
  // Detect quota-unit scaling consistently across the entire payload so small total_used (e.g. 10000 = $0.02) scales with total_granted!
  const isQuotaUnits = [granted, availRaw, usedRaw].some(
    (v) => Number.isFinite(v) && Math.abs(v) >= 50000 && Number.isInteger(v)
  );
  const scale = (v) => {
    if (!Number.isFinite(v)) return null;
    return isQuotaUnits ? (v / divisor) : v;
  };

  const total = scale(granted);
  const used = scale(usedRaw) ?? 0;
  let remaining = scale(availRaw);
  if (remaining === null && total !== null && !unlimited) remaining = Math.max(0, total - used);

  if (unlimited && remaining === null) {
    return { status: 'ok', remaining: null, used, total: null, unlimited: true };
  }
  if (remaining === null) return null;
  return {
    status: 'ok',
    remaining,
    used,
    total: total !== null ? total : remaining + used,
    unlimited,
  };
}

function dateYmd(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

async function fetchRelayBalance(rawCfg, opts = {}) {
  const cfg = normalizeRelayConfig(rawCfg);
  const reqFn = opts.requestFn || defaultHttpRequest;
  const nowMs = typeof opts.now === 'function' ? opts.now() : Date.now();
  const timeoutMs = opts.timeoutMs || DEFAULT_TIMEOUT_MS;

  if (!cfg.baseUrl) {
    return buildRelayResult(cfg, { status: 'error', errorMsg: '未填写站点地址' }, nowMs);
  }
  if (!cfg.apiKey) {
    return buildRelayResult(cfg, { status: 'error', errorMsg: '未填写 API Key 或 Token' }, nowMs);
  }

  const authHeaders = { Authorization: `Bearer ${cfg.apiKey}` };
  if (cfg.userId) {
    authHeaders['New-Api-User'] = cfg.userId;
    authHeaders['Rix-Api-User'] = cfg.userId;
    authHeaders['Veloera-User'] = cfg.userId;
  }

  // 1) Access Token + User ID mode (New API / One API `/api/user/self`)
  if (cfg.type === 'new-api-user' || cfg.userId) {
    try {
      const r = await reqFn(`${cfg.baseUrl}/api/user/self`, authHeaders, timeoutMs);
      if (r && r.status >= 200 && r.status < 300) {
        const parsed = parseUserSelfResponse(r.json, cfg);
        if (parsed) return buildRelayResult(cfg, parsed, nowMs);
      }
      if (cfg.type === 'new-api-user') {
        const msg = (r && r.json && r.json.message) ? String(r.json.message) : `HTTP ${r ? r.status : 0}`;
        return buildRelayResult(cfg, { status: 'error', errorMsg: msg.slice(0, 80) }, nowMs);
      }
    } catch (e) {
      if (cfg.type === 'new-api-user') {
        return buildRelayResult(cfg, { status: 'error', errorMsg: String(e && e.message || '连接失败').slice(0, 80) }, nowMs);
      }
    }
  }

  // 2) New API / One API Key mode (`/api/usage/token`)
  let lastErr = '';
  if (cfg.type !== 'openai-billing') {
    try {
      const r = await reqFn(`${cfg.baseUrl}/api/usage/token`, authHeaders, timeoutMs);
      if (r && r.status >= 200 && r.status < 300) {
        const parsed = parseTokenUsageResponse(r.json, cfg);
        if (parsed) return buildRelayResult(cfg, parsed, nowMs);
      } else if (r && r.json && r.json.message) {
        lastErr = String(r.json.message);
      } else if (r && r.status) {
        lastErr = `HTTP ${r.status}`;
      }
    } catch (e) {
      lastErr = String(e && e.message || '请求失败');
    }
  }

  // 3) Standard OpenAI-compatible billing endpoints (`/v1/dashboard/billing/subscription` + `usage`)
  try {
    const sub = await reqFn(`${cfg.baseUrl}/v1/dashboard/billing/subscription`, authHeaders, timeoutMs);
    if (sub && sub.status >= 200 && sub.status < 300 && sub.json && typeof sub.json === 'object') {
      const hardLimit = Number(sub.json.hard_limit_usd ?? sub.json.system_hard_limit_usd);
      if (Number.isFinite(hardLimit)) {
        if (hardLimit >= 100000000) {
          return buildRelayResult(cfg, { status: 'ok', remaining: null, used: 0, total: null, unlimited: true }, nowMs);
        }
        let usedUsd = 0;
        try {
          const start = dateYmd(nowMs - 90 * 86400000);
          const end = dateYmd(nowMs + 86400000);
          const usage = await reqFn(`${cfg.baseUrl}/v1/dashboard/billing/usage?start_date=${start}&end_date=${end}`, authHeaders, timeoutMs);
          if (usage && usage.status >= 200 && usage.status < 300 && usage.json && Number.isFinite(Number(usage.json.total_usage))) {
            usedUsd = Number(usage.json.total_usage) / 100;
          }
        } catch (e) {}
        return buildRelayResult(cfg, {
          status: 'ok',
          remaining: Math.max(0, hardLimit - usedUsd),
          used: usedUsd,
          total: hardLimit,
          unlimited: false,
        }, nowMs);
      }
    }
    const msg = (sub && sub.json && (sub.json.error && sub.json.error.message || sub.json.message))
      || lastErr
      || `HTTP ${sub ? sub.status : 0}`;
    return buildRelayResult(cfg, { status: 'error', errorMsg: String(msg).slice(0, 80) }, nowMs);
  } catch (e) {
    return buildRelayResult(cfg, { status: 'error', errorMsg: String(lastErr || (e && e.message) || '网络异常').slice(0, 80) }, nowMs);
  }
}

function createRelayManager(opts = {}) {
  const requestFn = opts.requestFn || defaultHttpRequest;
  const nowFn = opts.now || (() => Date.now());
  let relaysCfg = [];
  let results = new Map(); // id -> result
  let lastFetchAt = 0;
  let inFlight = null;

  function configure(rawRelays = []) {
    const list = Array.isArray(rawRelays) ? rawRelays.map((r, i) => normalizeRelayConfig(r, i)) : [];
    const prevKey = JSON.stringify(relaysCfg);
    const nextKey = JSON.stringify(list);
    relaysCfg = list;
    const validIds = new Set(list.map((r) => r.id));
    for (const k of results.keys()) {
      if (!validIds.has(k)) results.delete(k);
    }
    for (const r of list) {
      if (!results.has(r.id)) {
        results.set(r.id, buildRelayResult(r, { status: r.enabled ? 'idle' : 'disabled' }, nowFn()));
      } else {
        const old = results.get(r.id);
        results.set(r.id, {
          ...old,
          name: r.name,
          type: r.type,
          typeLabel: relayTypeLabel(r.type),
          currency: r.currency,
          lowThreshold: r.lowThreshold,
          enabled: r.enabled,
          showInMenuBar: r.showInMenuBar,
        });
      }
    }
    return prevKey !== nextKey;
  }

  function getSnapshots() {
    return relaysCfg.filter((r) => r.enabled).map((r) => (
      results.get(r.id) || buildRelayResult(r, { status: 'idle' }, nowFn())
    ));
  }

  async function refreshAll(force = false, minIntervalMs = 60000) {
    const active = relaysCfg.filter((r) => r.enabled && r.baseUrl && r.apiKey);
    if (!active.length) return getSnapshots();
    const cur = nowFn();
    if (!force && lastFetchAt && (cur - lastFetchAt) < Math.max(15000, minIntervalMs)) {
      return getSnapshots();
    }
    if (inFlight) return inFlight;
    lastFetchAt = cur;
    const run = Promise.all(active.map(async (r) => {
      const res = await fetchRelayBalance(r, { requestFn, now: nowFn });
      results.set(r.id, res);
      return res;
    })).then(() => getSnapshots()).finally(() => {
      if (inFlight === run) inFlight = null;
    });
    inFlight = run;
    return run;
  }

  function reset() {
    lastFetchAt = 0;
    results.clear();
  }

  return {
    configure,
    getSnapshots,
    refreshAll,
    testRelay: (rawCfg) => fetchRelayBalance(rawCfg, { requestFn, now: nowFn }),
    reset,
  };
}

module.exports = {
  normalizeBaseUrl,
  normalizeRelayConfig,
  formatMoney,
  fetchRelayBalance,
  createRelayManager,
};

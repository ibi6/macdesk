'use strict';
const fs = require('fs');
const path = require('path');

const MAX_STORE_ENTRIES = 200;
const EXPIRE_GRACE_MS = 60 * 1000;

function writeJsonAtomic(fsImpl, filePath, obj) {
  if (!filePath || typeof fsImpl.writeFileSync !== 'function') return false;
  const data = JSON.stringify(obj, null, 2);
  const tmp = `${filePath}.tmp.${process.pid}`;
  try {
    if (typeof fsImpl.mkdirSync === 'function') {
      fsImpl.mkdirSync(path.dirname(filePath), { recursive: true });
    }
    fsImpl.writeFileSync(tmp, data, 'utf8');
    if (typeof fsImpl.renameSync === 'function') {
      try {
        fsImpl.renameSync(tmp, filePath);
        return true;
      } catch (e) {
        fsImpl.writeFileSync(filePath, data, 'utf8');
        try { if (typeof fsImpl.unlinkSync === 'function') fsImpl.unlinkSync(tmp); } catch (e2) {}
        return true;
      }
    }
    fsImpl.writeFileSync(filePath, data, 'utf8');
    return true;
  } catch (e) {
    try { if (typeof fsImpl.unlinkSync === 'function') fsImpl.unlinkSync(tmp); } catch (e2) {}
    return false;
  }
}

/**
 * Persistent bounded low-quota alert deduplication store.
 * - Keys are scoped as `source|windowId|generation`.
 * - Expired entries (`resetsAtMs > 0 && resetsAtMs < now - 60s`) are pruned BEFORE checking/recording.
 * - Active (non-expired) keys are never evicted by bounded-cap trimming.
 */
function createAlertStore(opts = {}) {
  const fsImpl = opts.fs || fs;
  const storePath = opts.storePath || '';
  const nowFn = opts.now || (() => Date.now());
  const entries = new Map(); // key -> { alertedAtMs, resetsAtMs }
  let loaded = false;

  function load() {
    if (loaded) return;
    loaded = true;
    if (!storePath || typeof fsImpl.readFileSync !== 'function') return;
    try {
      const raw = JSON.parse(fsImpl.readFileSync(storePath, 'utf8'));
      if (raw && typeof raw === 'object' && raw.entries && typeof raw.entries === 'object') {
        for (const [k, v] of Object.entries(raw.entries)) {
          if (!v || typeof v !== 'object') continue;
          const resetsAtMs = Number.isFinite(Number(v.resetsAtMs)) ? Number(v.resetsAtMs) : 0;
          const alertedAtMs = Number.isFinite(Number(v.alertedAtMs)) ? Number(v.alertedAtMs) : 0;
          entries.set(k, { alertedAtMs, resetsAtMs });
        }
      }
    } catch (e) { /* missing or unreadable alert store starts empty */ }
  }

  function persist() {
    if (!storePath) return;
    const obj = { version: 1, entries: Object.fromEntries(entries.entries()) };
    writeJsonAtomic(fsImpl, storePath, obj);
  }

  function prune(nowMs = nowFn()) {
    load();
    let changed = false;
    for (const [k, v] of [...entries.entries()]) {
      if (v && v.resetsAtMs > 0 && v.resetsAtMs < nowMs - EXPIRE_GRACE_MS) {
        entries.delete(k);
        changed = true;
      }
    }
    if (entries.size > MAX_STORE_ENTRIES) {
      // Only evict oldest entries that are NOT currently active future windows
      const candidates = [...entries.entries()]
        .filter(([, v]) => !v || !(v.resetsAtMs > nowMs))
        .sort((a, b) => ((a[1] && a[1].alertedAtMs) || 0) - ((b[1] && b[1].alertedAtMs) || 0));
      for (const [k] of candidates) {
        if (entries.size <= MAX_STORE_ENTRIES) break;
        entries.delete(k);
        changed = true;
      }
    }
    if (changed) persist();
    return changed;
  }

  function makeKey(source, windowId, generation) {
    return `${String(source || 'unknown')}|${String(windowId || 'win')}|${String(generation || 'none')}`;
  }

  function has(key, nowMs = nowFn()) {
    prune(nowMs);
    return entries.has(key);
  }

  function record(key, resetsAtMs = 0, nowMs = nowFn()) {
    prune(nowMs);
    if (entries.has(key)) return false;
    entries.set(key, {
      alertedAtMs: nowMs,
      resetsAtMs: Number.isFinite(Number(resetsAtMs)) ? Number(resetsAtMs) : 0,
    });
    prune(nowMs);
    persist();
    return true;
  }

  function size() {
    load();
    return entries.size;
  }

  function clear() {
    loaded = true;
    entries.clear();
    persist();
  }

  return { makeKey, has, record, prune, size, clear };
}

module.exports = { createAlertStore, writeJsonAtomic };

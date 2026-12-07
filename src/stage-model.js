'use strict';
const path = require('path');

const CATEGORY_META = {
  ai: { category: 'ai', badge: 'AI', color: '#a78bfa', isAgentLike: true },
  dev: { category: 'dev', badge: '开发', color: '#38bdf8', isAgentLike: true },
  chat: { category: 'chat', badge: '通讯', color: '#34d399', isAgentLike: false },
  browser: { category: 'browser', badge: '浏览', color: '#60a5fa', isAgentLike: false },
  proxy: { category: 'proxy', badge: '代理', color: '#22d3ee', isAgentLike: false },
  app: { category: 'app', badge: '应用', color: '#94a3b8', isAgentLike: false },
};

const AI_EXE_RE = /^(antigravity|claude|codex|cursor|windsurf|chatgpt|deepseek|kimi|cherrystudio|cherry-studio|lmstudio|ollama|openclaw|autoclaw|trae|jan|poe|doubao|yuanbao|qwen|omp)\.exe$/i;
const AI_TITLE_RE = /\b(antigravity|claude(?:\s*code)?|codex|cursor|windsurf|chatgpt|deepseek|openclaw|autoclaw|omp\s*cli|copilot|aider|cline)\b/i;

const DEV_EXE_RE = /^(code|code-insiders|windowsterminal|wt|powershell|pwsh|cmd|warp|wezterm-gui|alacritty|hyper|mintty|tabby|termius|xshell|finalshell|idea64|pycharm64|webstorm64|goland64|rider64|clion64|datagrip64|devenv|githubdesktop|fork|sourcetree|postman|apifox|insomnia|docker desktop|dbeaver|navicat|sublime_text|notepad\+\+)\.exe$/i;
const CHAT_EXE_RE = /^(wechat|weixin|qq|qqnt|tim|dingtalk|feishu|lark|telegram|discord|slack|teams|ms-teams|outlook|olk|foxmail|wxwork)\.exe$/i;
const BROWSER_EXE_RE = /^(chrome|msedge|firefox|brave|arc|opera|vivaldi|centbrowser|360chrome|360chromex|qqbrowser)\.exe$/i;
const PROXY_EXE_RE = /^(flclash|clash-verge|clash verge|clash|clash-nyanpasu|mihomo party|mihomo-party|v2rayn|nekoray|nekobox|hiddify|sing-box|shadowsocks)\.exe$/i;
const PROXY_TITLE_RE = /\b(flclash|clash\s*verge|mihomo|v2rayn|nekoray|hiddify)\b/i;

const STAGE_QUICK_PROMPTS = [
  '继续',
  '检查一下报错原因',
  '跑一下测试验证',
  '总结当前进度',
];

function classifyStageWindow(win) {
  const exePath = String((win && win.path) || '');
  const title = String((win && win.title) || '');
  const base = exePath ? path.basename(exePath).toLowerCase() : '';

  if (AI_EXE_RE.test(base) || AI_TITLE_RE.test(title)) {
    return { ...CATEGORY_META.ai };
  }
  if (PROXY_EXE_RE.test(base) || PROXY_TITLE_RE.test(title)) {
    return { ...CATEGORY_META.proxy };
  }
  if (DEV_EXE_RE.test(base)) {
    return { ...CATEGORY_META.dev };
  }
  if (CHAT_EXE_RE.test(base)) {
    return { ...CATEGORY_META.chat };
  }
  if (BROWSER_EXE_RE.test(base)) {
    return { ...CATEGORY_META.browser };
  }
  return { ...CATEGORY_META.app };
}

function extractUnreadBadge(title) {
  const s = String(title || '');
  if (!s) return 0;
  // Leading "(3) ..." or "[12] ..." or trailing "(4)" / "· 5条新消息"
  const m1 = /^\s*[(\[（【]\s*(\d{1,3})\+?\s*[)\]）】]/.exec(s);
  if (m1) return Math.min(99, Number(m1[1]) || 0);
  const m2 = /[(\[（【]\s*(\d{1,3})\+?\s*[)\]）】]\s*$/.exec(s);
  if (m2) return Math.min(99, Number(m2[1]) || 0);
  const m3 = /(\d{1,3})\s*条新消息/.exec(s);
  if (m3) return Math.min(99, Number(m3[1]) || 0);
  return 0;
}

function createWindowActivityTracker(opts = {}) {
  const updatedWindowMs = Math.max(3000, Number(opts.updatedWindowMs) || 25000);
  const seen = new Map(); // hwnd -> { title, lastChangedAt, firstSeenAt }

  function observe(windows = [], activeHwnd = 0, now = Date.now()) {
    const liveHwnds = new Set();
    const out = [];
    for (const w of windows || []) {
      if (!w || !w.hwnd) continue;
      const hwnd = Number(w.hwnd);
      liveHwnds.add(hwnd);
      const title = String(w.title || '');
      const prev = seen.get(hwnd);
      let lastChangedAt = prev ? prev.lastChangedAt : 0;
      if (!prev) {
        seen.set(hwnd, { title, lastChangedAt: 0, firstSeenAt: now });
      } else if (prev.title !== title) {
        lastChangedAt = now;
        seen.set(hwnd, { title, lastChangedAt, firstSeenAt: prev.firstSeenAt });
      }
      const meta = classifyStageWindow(w);
      const unreadCount = extractUnreadBadge(title);
      const isActive = hwnd === Number(activeHwnd);
      const recentlyUpdated = Boolean(lastChangedAt && (now - lastChangedAt) <= updatedWindowMs);
      let status = 'live';
      let statusLabel = '实时';
      if (w.minimized) {
        status = 'minimized';
        statusLabel = '最小化';
      } else if (unreadCount > 0) {
        status = 'attention';
        statusLabel = `${unreadCount} 条未读`;
      } else if (isActive) {
        status = 'active';
        statusLabel = '当前活跃';
      } else if (recentlyUpdated) {
        status = 'updated';
        statusLabel = '刚更新';
      }
      out.push({
        ...w,
        ...meta,
        unreadCount,
        isActive,
        status,
        statusLabel,
        lastChangedAt,
      });
    }
    for (const h of seen.keys()) {
      if (!liveHwnds.has(h)) seen.delete(h);
    }
    return out;
  }

  function clear() {
    seen.clear();
  }

  return { observe, clear };
}

/**
 * Compute pixel-exact desktop workArea rects for tiling 1..9 real native windows
 * in 'focus' (primary left + stacked side rail), 'strip' (equal columns), or 'grid'/'spatial'.
 */
function computeDesktopTileRects(mode, count, workArea, gap = 8) {
  const n = Math.max(0, Math.min(9, Math.floor(Number(count) || 0)));
  if (!n || !workArea) return [];
  const wx = Math.round(Number(workArea.x ?? workArea.left) || 0);
  const wy = Math.round(Number(workArea.y ?? workArea.top) || 0);
  const ww = Math.round(Number(workArea.width ?? ((workArea.right || 0) - wx)) || 0);
  const wh = Math.round(Number(workArea.height ?? ((workArea.bottom || 0) - wy)) || 0);
  if (ww < 200 || wh < 160) return [];
  const g = Math.max(0, Math.min(24, Math.round(Number(gap) || 0)));
  const pad = g;
  const innerX = wx + pad;
  const innerY = wy + pad;
  const innerW = ww - pad * 2;
  const innerH = wh - pad * 2;

  if (n === 1) {
    return [{ x: innerX, y: innerY, width: innerW, height: innerH }];
  }

  if (mode === 'focus') {
    const primaryW = Math.round((innerW - g) * 0.66);
    const sideW = innerW - g - primaryW;
    const sideX = innerX + primaryW + g;
    const rects = [{ x: innerX, y: innerY, width: primaryW, height: innerH }];
    const sideCount = n - 1;
    const eachH = Math.floor((innerH - g * (sideCount - 1)) / sideCount);
    for (let i = 0; i < sideCount; i++) {
      const y = innerY + i * (eachH + g);
      const h = (i === sideCount - 1) ? (innerY + innerH - y) : eachH;
      rects.push({ x: sideX, y, width: sideW, height: h });
    }
    return rects;
  }

  if (mode === 'strip') {
    const cols = Math.min(4, n);
    const rows = Math.ceil(n / cols);
    const cellW = Math.floor((innerW - g * (cols - 1)) / cols);
    const cellH = Math.floor((innerH - g * (rows - 1)) / rows);
    const rects = [];
    for (let i = 0; i < n; i++) {
      const r = Math.floor(i / cols);
      const c = i % cols;
      const rowCols = (r === rows - 1) ? (n - r * cols) : cols;
      const effW = rowCols === cols ? cellW : Math.floor((innerW - g * (rowCols - 1)) / rowCols);
      const x = innerX + c * (effW + g);
      const w = (c === rowCols - 1) ? (innerX + innerW - x) : effW;
      const y = innerY + r * (cellH + g);
      const h = (r === rows - 1) ? (innerY + innerH - y) : cellH;
      rects.push({ x, y, width: w, height: h });
    }
    return rects;
  }

  // Default: 'grid' / 'spatial' responsive balanced grid
  const cols = n <= 2 ? n : (n <= 4 ? 2 : 3);
  const rows = Math.ceil(n / cols);
  const cellH = Math.floor((innerH - g * (rows - 1)) / rows);
  const rects = [];
  for (let i = 0; i < n; i++) {
    const r = Math.floor(i / cols);
    const c = i % cols;
    const rowCols = (r === rows - 1) ? (n - r * cols) : cols;
    const effW = Math.floor((innerW - g * (rowCols - 1)) / rowCols);
    const x = innerX + c * (effW + g);
    const w = (c === rowCols - 1) ? (innerX + innerW - x) : effW;
    const y = innerY + r * (cellH + g);
    const h = (r === rows - 1) ? (innerY + innerH - y) : cellH;
    rects.push({ x, y, width: w, height: h });
  }
  return rects;
}

module.exports = {
  CATEGORY_META,
  STAGE_QUICK_PROMPTS,
  classifyStageWindow,
  extractUnreadBadge,
  createWindowActivityTracker,
  computeDesktopTileRects,
};

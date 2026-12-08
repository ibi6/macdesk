'use strict';
(() => {
  const bar = document.getElementById('dock-bar');
  const shelfEl = document.getElementById('dock-shelf');
  const itemsEl = document.getElementById('dock-items');
  const tooltip = document.getElementById('dock-tooltip');

  let cfg = {
    iconSize: 50, magnify: true, magnifySize: 84,
    hoverStyle: 'wave', magnifyRange: 1.95, magnifySpeed: 18,
    iconGap: 8, bottomOffset: 6, bounce: true, showPreview: true, showTooltip: true,
    plate: false, showDownloads: true, showSettings: true,
  };
  let state = { pinned: [], running: [], recycleCount: 0, activeHwnd: 0, finderRunning: false, finderActive: false, finderWindows: [], settingsOpen: false };
  let items = [];       // rendered item descriptors + DOM refs
  let dividers = [];    // rendered divider DOM refs + rest centers (zero-reflow transform!)
  let restCenters = []; // stable unmagnified center offset relative to dock center
  let restTotalW = 0;   // total unmagnified inner items width
  let layoutNodes = []; // precomputed flat sequence: <0 = divider index (-(dIdx+1)), >=0 = item index
  let lastShelfScale = 1;
  let structKey = '';
  let mouseX = null;
  let mouseY = null;
  let smoothMouseX = null;
  let insideBar = false;
  let hoveredItemEl = null;
  let lastWinW = window.innerWidth;
  let lastWinH = window.innerHeight;
  let targetProx = 0;   // [0..1] soft vertical/side proximity blend from outer aura
  let curProx = 0;
  let proxVel = 0;
  let rafId = null;
  let dragPinId = null;
  let dragPinWatchTimer = null;
  let pendingSync = false;
  let pointerDown = false;
  let lastTrashFull = null;
  let lastHoveredUid = '';
  let previewTimer = null;
  let previewUid = '';
  let previewWinSig = '';
  let dockVisible = true;
  let dragWatchTimer = null;
  let lastLocalMoveTs = 0;
  let lastReportedRectKey = '';
  let lastLayoutKey = '';
  let lastDockAlpha = '';
  let lastDockMax = null;
  let tipX = null;
  let tipY = null;
  let tipScale = 0.9;
  let tipVisible = false;

  // ---------- Crisp built-in macOS-style SVG icons ----------
  const SVG_FINDER = `<svg viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <linearGradient id="fg1" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#48b8ff"/><stop offset="100%" stop-color="#1473e6"/></linearGradient>
      <linearGradient id="fg2" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#f6fbff"/><stop offset="100%" stop-color="#cfe5ff"/></linearGradient>
    </defs>
    <rect x="4" y="4" width="92" height="92" rx="22" fill="url(#fg1)"/>
    <path d="M54 4 H74 C86 4 96 14 96 26 V74 C96 86 86 96 74 96 H48 C48 72 52 57 52 54 H42 C44 35 48 16 54 4 Z" fill="url(#fg2)"/>
    <rect x="29" y="30" width="6" height="14" rx="3" fill="#0d3d7a"/>
    <rect x="65" y="30" width="6" height="14" rx="3" fill="#0d3d7a"/>
    <path d="M26 63 C36 74 64 74 74 63" fill="none" stroke="#0d3d7a" stroke-width="5.5" stroke-linecap="round"/>
  </svg>`;

  const SVG_LAUNCHPAD = `<svg viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <linearGradient id="lpg" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#3c4252"/><stop offset="100%" stop-color="#1d202b"/></linearGradient>
    </defs>
    <rect x="4" y="4" width="92" height="92" rx="22" fill="url(#lpg)"/>
    <rect x="17" y="17" width="18" height="18" rx="4.5" fill="#ff5f57"/>
    <rect x="41" y="17" width="18" height="18" rx="4.5" fill="#ffbd2e"/>
    <rect x="65" y="17" width="18" height="18" rx="4.5" fill="#28c840"/>
    <rect x="17" y="41" width="18" height="18" rx="4.5" fill="#32ade6"/>
    <rect x="41" y="41" width="18" height="18" rx="4.5" fill="#007aff"/>
    <rect x="65" y="41" width="18" height="18" rx="4.5" fill="#af52de"/>
    <rect x="17" y="65" width="18" height="18" rx="4.5" fill="#ff2d55"/>
    <rect x="41" y="65" width="18" height="18" rx="4.5" fill="#ff9500"/>
    <rect x="65" y="65" width="18" height="18" rx="4.5" fill="#30d158"/>
  </svg>`;

  const SVG_DOWNLOADS = `<svg viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <linearGradient id="dlg1" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#7cd4ff"/><stop offset="100%" stop-color="#2994f2"/></linearGradient>
      <linearGradient id="dlg2" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#5cc5ff"/><stop offset="100%" stop-color="#1b7fe0"/></linearGradient>
    </defs>
    <path d="M10 26 C10 18 16 14 24 14 H39 C44 14 47 17 50 21 H76 C84 21 90 27 90 35 V76 C90 84 84 90 76 90 H24 C16 90 10 84 10 76 Z" fill="url(#dlg1)"/>
    <rect x="10" y="29" width="80" height="61" rx="12" fill="url(#dlg2)"/>
    <circle cx="50" cy="60" r="18" fill="rgba(255,255,255,0.22)"/>
    <path d="M50 49 V68 M42 61 L50 69 L58 61" fill="none" stroke="#fff" stroke-width="4.5" stroke-linecap="round" stroke-linejoin="round"/>
  </svg>`;

  // Crisp macOS Sequoia Control Center / Settings squircle for MacDesk
  const SVG_MACDESK_CTRL = `<svg viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <linearGradient id="mcg1" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="#e5eaf2"/>
        <stop offset="52%" stop-color="#c3cbd8"/>
        <stop offset="100%" stop-color="#8d97a8"/>
      </linearGradient>
      <linearGradient id="mcg2" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="#38a8ff"/>
        <stop offset="100%" stop-color="#0066eb"/>
      </linearGradient>
    </defs>
    <rect x="4" y="4" width="92" height="92" rx="22" fill="url(#mcg1)"/>
    <rect x="4.75" y="4.75" width="90.5" height="90.5" rx="21.25" fill="none" stroke="rgba(255,255,255,0.68)" stroke-width="1.5"/>
    <rect x="19" y="22" width="62" height="24" rx="12" fill="url(#mcg2)"/>
    <circle cx="69" cy="34" r="9.2" fill="#ffffff"/>
    <rect x="19" y="54" width="62" height="24" rx="12" fill="#4e5563"/>
    <circle cx="31" cy="66" r="9.2" fill="#ffffff"/>
  </svg>`;

  function svgTrash(full) {
    const papers = full
      ? `<circle cx="38" cy="24" r="9" fill="#f3f5f8"/><circle cx="54" cy="21" r="10" fill="#ffffff"/><circle cx="65" cy="26" r="8" fill="#e5e9f0"/>`
      : '';
    return `<svg viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <linearGradient id="tg1" x1="0" y1="0" x2="1" y2="0"><stop offset="0%" stop-color="#d7dce4"/><stop offset="50%" stop-color="#f5f7fa"/><stop offset="100%" stop-color="#b7c0cc"/></linearGradient>
      </defs>
      ${papers}
      <path d="M22 25 H78 L71 86 C70 91 66 94 61 94 H39 C34 94 30 91 29 86 Z" fill="url(#tg1)" stroke="rgba(90,100,115,0.45)" stroke-width="2"/>
      <ellipse cx="50" cy="25" rx="28" ry="6.5" fill="#e9edf3" stroke="rgba(90,100,115,0.45)" stroke-width="2"/>
      <line x1="37" y1="36" x2="39" y2="83" stroke="rgba(90,100,115,0.32)" stroke-width="3" stroke-linecap="round"/>
      <line x1="50" y1="36" x2="50" y2="84" stroke="rgba(90,100,115,0.32)" stroke-width="3" stroke-linecap="round"/>
      <line x1="63" y1="36" x2="61" y2="83" stroke="rgba(90,100,115,0.32)" stroke-width="3" stroke-linecap="round"/>
    </svg>`;
  }

  const FALLBACK_PALETTE = [
    ['#38a8ff', '#0062e6'], ['#7c78f5', '#4b47d6'], ['#c066ff', '#8b30e0'], ['#ff6482', '#d91c5c'],
    ['#ff9f40', '#f05a1a'], ['#42d97c', '#18a34a'], ['#38d2e6', '#0a89b5'], ['#f472b6', '#be185d'],
  ];
  let fbSeq = 0;
  function svgFallbackApp(name) {
    const s = (name || 'A').trim();
    const ch = s.charAt(0).toUpperCase().replace(/[<>&"']/g, 'A');
    let h = 0;
    for (let i = 0; i < s.length; i++) h = ((h * 31) + s.charCodeAt(i)) | 0;
    const [c1, c2] = FALLBACK_PALETTE[Math.abs(h) % FALLBACK_PALETTE.length];
    const gid = 'abg_' + (++fbSeq);
    return `<svg viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg">
      <defs><linearGradient id="${gid}" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${c1}"/><stop offset="100%" stop-color="${c2}"/></linearGradient></defs>
      <rect x="4" y="4" width="92" height="92" rx="22" fill="url(#${gid})"/>
      <text x="50" y="65" text-anchor="middle" fill="#fff" font-size="44" font-weight="600" font-family="Segoe UI, sans-serif">${ch}</text>
    </svg>`;
  }

  function applyTheme(isDark) {
    document.documentElement.classList.toggle('dark', Boolean(isDark));
  }

  function applyDockMaximized(on) {
    const want = Boolean(on);
    if (want === lastDockMax) return;
    lastDockMax = want;
    document.documentElement.classList.toggle('dock-max', want);
  }

  // ---------- Build flattened list of Dock entries ----------
  function buildEntries() {
    const list = [];
    const fWins = state.finderWindows || [];
    list.push({
      uid: 'sys-finder', kind: 'finder',
      name: fWins.length > 1 ? `访达 (${fWins.length})` : '访达 (文件资源管理器)',
      baseName: '访达',
      svg: SVG_FINDER,
      running: Boolean(state.finderRunning),
      multiWin: fWins.length > 1,
      winCount: fWins.length,
      windows: fWins,
      active: Boolean(state.finderActive),
    });
    list.push({ uid: 'sys-launchpad', kind: 'launchpad', name: '启动台 (全部应用)', svg: SVG_LAUNCHPAD });

    for (const p of state.pinned) {
      const wcnt = p.windows ? p.windows.length : 0;
      list.push({
        uid: 'pin-' + p.id, kind: 'pinned',
        name: wcnt > 1 ? `${p.name} (${wcnt})` : p.name,
        baseName: p.name,
        icon: p.icon, isApp: true,
        running: wcnt > 0,
        multiWin: wcnt > 1,
        winCount: wcnt,
        windows: p.windows || [],
        active: p.windows && p.windows.some((w) => w.hwnd === state.activeHwnd),
        raw: p,
      });
    }

    if (state.running.length > 0) {
      list.push({ divider: true, uid: 'div-run' });
      for (const r of state.running) {
        const wcnt = r.windows ? r.windows.length : 0;
        list.push({
          uid: 'run-' + r.key, kind: 'running',
          name: wcnt > 1 ? `${r.name} (${wcnt})` : r.name,
          baseName: r.name,
          icon: r.icon, isApp: true,
          running: true,
          multiWin: wcnt > 1,
          winCount: wcnt,
          windows: r.windows || [],
          active: r.windows && r.windows.some((w) => w.hwnd === state.activeHwnd),
          raw: r,
        });
      }
    }

    list.push({ divider: true, uid: 'div-util' });
    if (cfg.showSettings !== false) {
      list.push({
        uid: 'sys-macdesk', kind: 'macdesk',
        name: 'MacDesk 控制中心',
        svg: SVG_MACDESK_CTRL,
        running: Boolean(state.settingsOpen),
      });
    }
    if (cfg.showDownloads !== false) {
      list.push({ uid: 'sys-downloads', kind: 'downloads', name: '下载', svg: SVG_DOWNLOADS });
    }
    const trashFull = (state.recycleCount || 0) > 0;
    const trashLabel = trashFull ? `废纸篓 (${state.recycleCount} 项)` : '废纸篓';
    list.push({ uid: 'sys-trash', kind: 'trash', name: trashLabel, trashFull, svg: svgTrash(trashFull) });
    return list;
  }

  function effectiveHoverStyle() {
    const hs = cfg.hoverStyle;
    if (hs === 'wave' || hs === 'pop' || hs === 'lift' || hs === 'none') {
      if (!cfg.magnify && (hs === 'wave' || hs === 'pop')) return 'lift';
      return hs;
    }
    return cfg.magnify ? 'wave' : 'lift';
  }

  function effectiveGap() {
    return Math.max(2, Math.min(18, Number(cfg.iconGap ?? 8)));
  }

  function effectiveBottomOffset() {
    return Math.max(0, Math.min(20, Number(cfg.bottomOffset ?? 6)));
  }

  function baseSize(itemCount) {
    const count = Math.max(1, itemCount || items.length || 1);
    const maxW = Math.max(320, window.innerWidth - 112);
    const desired = cfg.iconSize || 50;
    const gap = effectiveGap();
    const perSlot = desired + gap + 2;
    if (count * perSlot > maxW) return Math.max(28, Math.floor(maxW / count - gap - 2));
    return desired;
  }

  function maxIconSize(base) {
    const hs = effectiveHoverStyle();
    const usesMag = hs === 'wave' || hs === 'pop';
    return usesMag ? Math.max(base, cfg.magnifySize || 84) : base;
  }

  function computeRestCenters() {
    const base = baseSize(items.length);
    const gap = effectiveGap();
    const slotW = base + gap;
    const divW = 13;
    // Compute exact horizontal positions relative to bar center when unmagnified + precompute flat layoutNodes
    let cursor = 0;
    let idx = 0;
    let dIdx = 0;
    const rawPos = [];
    const rawDivPos = [];
    const nodes = [];
    for (const node of itemsEl.children) {
      if (node.classList.contains('dock-divider')) {
        rawDivPos.push(cursor + divW / 2);
        cursor += divW;
        nodes.push(-(++dIdx));
      } else {
        rawPos.push(cursor + slotW / 2);
        cursor += slotW;
        nodes.push(idx++);
      }
    }
    layoutNodes = nodes;
    restTotalW = cursor;
    const half = cursor / 2;
    restCenters = rawPos.map((x) => x - half);
    for (let k = 0; k < dividers.length; k++) {
      dividers[k].restCenter = (rawDivPos[k] || 0) - half;
      dividers[k]._lastTx = 99999;
    }
    const bottomOff = effectiveBottomOffset();
    document.documentElement.style.setProperty('--tray-h', `${Math.round(base + 19)}px`);
    document.documentElement.style.setProperty('--reserve-h', `${Math.round(base + 21 + bottomOff)}px`);
    document.documentElement.style.setProperty('--dock-gap-half', `${(gap / 2).toFixed(1)}px`);
    document.documentElement.style.setProperty('--dock-bottom', `${bottomOff}px`);
  }

  function computeExactMagPadX(base, maxSz, hs, restBarW) {
    const usesMag = hs === 'wave' || hs === 'pop';
    if (!usesMag || !restCenters.length || maxSz <= base) return 4;
    const rangeMul = Math.max(1.0, Math.min(3.2, Number(cfg.magnifyRange ?? 1.95)));
    const sigma = Math.max(1, base * (hs === 'pop' ? Math.max(0.75, rangeMul * 0.5) : rangeMul));
    const invTwoSigmaSq = 1 / (2 * sigma * sigma);
    const extraPerIcon = maxSz - base;
    let totalExtra = 0;
    for (let i = 0; i < restCenters.length; i++) {
      const c = restCenters[i] || 0;
      totalExtra += extraPerIcon * Math.exp(-(c * c) * invTwoSigmaSq);
    }
    const maxAvail = Math.max(12, Math.floor((window.innerWidth - restBarW) / 2));
    return Math.max(12, Math.min(maxAvail, Math.ceil(totalExtra / 2) + 10));
  }

  function reportHitRect(force = false) {
    if (bar.classList.contains('hidden')) {
      if (lastReportedRectKey !== 'null' || force) {
        lastReportedRectKey = 'null';
        window.macdesk.setDockRect(null);
      }
      return;
    }
    // Use untransformed offsetWidth & fixed bottom (innerHeight - bottomOffset) so mid-slide translateY(150px)
    // NEVER poisons dockHitRect off-screen and causes "unresponsive hover"!
    const w = bar.offsetWidth;
    if (w <= 0) return;
    const base = baseSize(items.length);
    const trayH = base + 19;
    const cx = window.innerWidth / 2;
    const bottom = Math.round(window.innerHeight - effectiveBottomOffset());
    const hs = effectiveHoverStyle();
    const usesMag = hs === 'wave' || hs === 'pop';
    const maxSz = maxIconSize(base);
    const magPadX = computeExactMagPadX(base, maxSz, hs, w);
    const rect = {
      left: Math.round(cx - w / 2),
      right: Math.round(cx + w / 2),
      top: Math.round(bottom - trayH),
      bottom,
      magTop: Math.round(bottom - Math.max(trayH, (usesMag ? maxSz + 18 : base + (hs === 'lift' ? 24 : 16)))),
      magPadX,
      usesMag,
    };
    const key = `${rect.left},${rect.right},${rect.top},${rect.bottom},${rect.magTop},${rect.magPadX},${rect.usesMag ? 1 : 0}`;
    if (!force && key === lastReportedRectKey) return;
    lastReportedRectKey = key;
    window.macdesk.setDockRect(rect);
  }

  // ---------- Differential DOM sync (NO flicker, NEVER kills bounce or drag!) ----------
  function syncDock() {
    const entries = buildEntries();
    const nextStruct = entries.map((e) => e.uid).join('|');
    const hs = effectiveHoverStyle();
    bar.classList.toggle('plate-mode', Boolean(cfg.plate));
    bar.classList.toggle('mode-wave', hs === 'wave' || hs === 'pop');
    bar.classList.toggle('hover-lift', hs === 'lift');
    bar.classList.toggle('hover-none', hs === 'none');

    if (nextStruct === structKey && items.length > 0) {
      // Fast in-place patch without recreating DOM nodes
      let idx = 0;
      for (const e of entries) {
        if (e.divider) continue;
        const it = items[idx++];
        if (!it) continue;
        it.name = e.name;
        it.baseName = e.baseName;
        it.raw = e.raw;
        it.running = e.running;
        it.active = e.active;
        it.multiWin = Boolean(e.multiWin);
        it.winCount = e.winCount || 0;
        it.windows = e.windows || [];
        it.el.classList.toggle('running', Boolean(e.running));
        it.el.classList.toggle('active', Boolean(e.active));
        it.el.classList.toggle('multi', Boolean(e.multiWin));
        if (it.badge) it.badge.textContent = e.winCount > 1 ? String(e.winCount) : '';
        if (e.kind === 'trash' && e.trashFull !== lastTrashFull) {
          lastTrashFull = e.trashFull;
          it.slot.innerHTML = e.svg;
        } else if (e.isApp && (e.icon || null) !== (it.icon || null)) {
          it.icon = e.icon || null;
          it.slot.innerHTML = '';
          if (e.icon) {
            const img = document.createElement('img');
            img.decoding = 'async';
            img.src = e.icon;
            img.draggable = false;
            img.onerror = () => { it.slot.innerHTML = svgFallbackApp(it.baseName || it.name); };
            it.slot.appendChild(img);
          } else {
            it.slot.innerHTML = svgFallbackApp(it.baseName || it.name);
          }
        }
      }
      const layoutKey = `${items.length}|${cfg.iconSize}|${effectiveGap()}|${effectiveBottomOffset()}|${effectiveHoverStyle()}|${cfg.magnifySize || 84}|${cfg.magnifyRange ?? 1.95}|${window.innerWidth}`;
      if (layoutKey !== lastLayoutKey) {
        lastLayoutKey = layoutKey;
        const usesMagNow = hs === 'wave' || hs === 'pop';
        if (!usesMagNow) {
          for (const it of items) { it.curScale = 1; it.targetScale = 1; it.vel = 0; }
        }
        computeRestCenters();
        if (!rafId) applySizesImmediate();
        reportHitRect();
      }
      return;
    }

    // Never destroy the dragged DOM node mid-drag (otherwise dragend never fires and dragPinId freezes Dock!)
    if (dragPinId) {
      pendingSync = true;
      return;
    }

    // Structural change: rebuild DOM cleanly while preserving current scale
    structKey = nextStruct;
    hoveredItemEl = null;
    const prevScales = new Map(items.map((it) => [it.uid, it.curScale]));
    itemsEl.innerHTML = '';
    items = [];
    dividers = [];

    for (const meta of entries) {
      if (meta.divider) {
        const d = document.createElement('div');
        d.className = 'dock-divider';
        itemsEl.appendChild(d);
        dividers.push({ el: d, restCenter: 0, _lastTx: 0 });
        continue;
      }

      const el = document.createElement('div');
      el.className = 'dock-item';
      if (meta.running) el.classList.add('running');
      if (meta.active) el.classList.add('active');
      if (meta.multiWin) el.classList.add('multi');

      const wrap = document.createElement('div');
      wrap.className = 'dock-icon-wrap' + (meta.isApp ? ' is-app' : '');

      const slot = document.createElement('div');
      slot.className = 'dock-img-slot';
      if (meta.svg) {
        slot.innerHTML = meta.svg;
        if (meta.kind === 'trash') lastTrashFull = meta.trashFull;
      } else if (meta.icon) {
        const img = document.createElement('img');
        img.decoding = 'async';
        img.src = meta.icon;
        img.draggable = false;
        img.onerror = () => { slot.innerHTML = svgFallbackApp(meta.baseName || meta.name); };
        slot.appendChild(img);
      } else {
        slot.innerHTML = svgFallbackApp(meta.name);
      }
      wrap.appendChild(slot);

      const badge = document.createElement('span');
      badge.className = 'dock-badge';
      badge.textContent = meta.winCount > 1 ? String(meta.winCount) : '';
      wrap.appendChild(badge);

      const dot = document.createElement('div');
      dot.className = 'dock-dot';
      el.appendChild(wrap);
      el.appendChild(dot);

      const rec = { ...meta, el, wrap, slot, badge, curScale: prevScales.get(meta.uid) || 1, vel: 0, targetScale: 1, _lastTx: 99999, _lastSc: -1 };

      el.addEventListener('click', (e) => {
        e.stopPropagation();
        clearTimeout(previewTimer);
        if (previewUid) { previewUid = ''; window.macdesk.dockPreviewHide(true); }
        if (rec.kind === 'finder') {
          if (!rec.running || e.shiftKey) bounce(el);
          window.macdesk.dockOpenFinder(Boolean(e.shiftKey));
        } else if (rec.kind === 'launchpad') {
          window.macdesk.openLaunchpad();
        } else if (rec.kind === 'macdesk') {
          bounce(el);
          window.macdesk.openSettings('overview');
        } else if (rec.kind === 'downloads') {
          const r = el.getBoundingClientRect();
          window.macdesk.dockToggleDownloads(Math.round(r.left + r.width / 2));
        } else if (rec.kind === 'trash') {
          window.macdesk.dockOpenTrash();
        } else {
          if (!rec.running || e.shiftKey) bounce(el);
          window.macdesk.dockClick(rec.raw, Boolean(e.shiftKey));
        }
      });

      // Middle-click any app or Finder opens a new instance/window (classic power-user behavior!)
      el.addEventListener('auxclick', (e) => {
        if (e.button !== 1) return;
        e.preventDefault();
        e.stopPropagation();
        if (rec.kind === 'finder') { bounce(el); window.macdesk.dockOpenFinder(true); }
        else if (rec.kind === 'pinned' || rec.kind === 'running') { bounce(el); window.macdesk.dockClick(rec.raw, true); }
      });

      // Mouse wheel over any running multi-window app (or Finder!) cycles cleanly through its windows!
      let lastWheelCycle = 0;
      el.addEventListener('wheel', (e) => {
        if ((rec.kind !== 'pinned' && rec.kind !== 'running' && rec.kind !== 'finder') || !rec.windows || rec.windows.length < 2) return;
        if (Math.abs(e.deltaY) < 8) return;
        e.preventDefault();
        const now = Date.now();
        if (now - lastWheelCycle < 240) return;
        lastWheelCycle = now;
        window.macdesk.dockCycleWindow(rec.kind === 'finder' ? { windows: rec.windows } : rec.raw, e.deltaY > 0 ? 1 : -1);
      }, { passive: false });

      // Drag any file from Desktop/Explorer onto the Trash icon to move it to Recycle Bin!
      if (rec.kind === 'trash') {
        el.addEventListener('dragover', (e) => {
          if (dragPinId) return;
          e.preventDefault();
          e.stopPropagation();
          e.dataTransfer.dropEffect = 'move';
          el.classList.add('trash-drop');
          bar.classList.remove('drag-over');
          armDragWatchdog();
        });
        el.addEventListener('dragleave', () => el.classList.remove('trash-drop'));
        el.addEventListener('drop', (e) => {
          clearDragHighlights();
          if (dragPinId) return;
          e.preventDefault();
          e.stopPropagation();
          const files = [...(e.dataTransfer.files || [])];
          let trashed = false;
          for (const f of files) {
            const p = window.macdesk.getPathForFile(f);
            if (p) { window.macdesk.dockTrashFile(p); trashed = true; }
          }
          if (trashed) bounce(el);
        });
      }

      el.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        clearTimeout(previewTimer);
        if (previewUid) { previewUid = ''; window.macdesk.dockPreviewHide(true); }
        window.macdesk.dockContextMenu({ kind: rec.kind, raw: rec.raw });
      });

      if (rec.kind === 'pinned') {
        el.draggable = true;
        el.addEventListener('dragstart', (e) => {
          dragPinId = rec.raw.id;
          clearTimeout(dragPinWatchTimer);
          dragPinWatchTimer = setTimeout(() => { clearPinDragState(); }, 15000);
          el.classList.add('dragging');
          clearHoverState(true);
          startAnim();
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', rec.raw.id);
        });
        el.addEventListener('dragend', (e) => {
          const endedId = dragPinId;
          clearPinDragState();
          // macOS Dock gesture: dragging a pinned icon clearly above the Dock window unpins it!
          // (-24px guards compact 132px Dock windows from accidental unpins during horizontal reorder)
          if (endedId && e && typeof e.clientY === 'number' && e.clientY < -24 && e.dataTransfer && e.dataTransfer.dropEffect === 'none') {
            window.macdesk.dockUnpin(endedId);
          }
        });
        const dropAfter = (e) => {
          const r = el.getBoundingClientRect();
          return e.clientX > r.left + r.width / 2;
        };
        el.addEventListener('dragover', (e) => {
          if (!dragPinId || dragPinId === rec.raw.id) return;
          e.preventDefault();
          const after = dropAfter(e);
          el.classList.toggle('drop-right', after);
          el.classList.toggle('drop-left', !after);
        });
        el.addEventListener('dragleave', () => el.classList.remove('drop-left', 'drop-right'));
        el.addEventListener('drop', (e) => {
          el.classList.remove('drop-left', 'drop-right');
          if (!dragPinId || dragPinId === rec.raw.id) return;
          e.preventDefault();
          e.stopPropagation();
          const ids = state.pinned.map((p) => p.id);
          const from = ids.indexOf(dragPinId);
          const to = ids.indexOf(rec.raw.id);
          if (from >= 0 && to >= 0) {
            // Left half of the target => insert BEFORE it, right half => AFTER it.
            // After removing the dragged item, the target shifts left by one when dragging rightwards.
            ids.splice(from, 1);
            const target = from < to ? to - 1 : to;
            const insertAt = dropAfter(e) ? target + 1 : target;
            if (insertAt === from) return; // no-op move
            ids.splice(insertAt, 0, dragPinId);
            window.macdesk.dockReorder(ids);
          }
        });
      }

      itemsEl.appendChild(el);
      items.push(rec);
    }

    lastLayoutKey = `${items.length}|${cfg.iconSize}|${effectiveGap()}|${effectiveBottomOffset()}|${effectiveHoverStyle()}|${cfg.magnifySize || 84}|${cfg.magnifyRange ?? 1.95}|${window.innerWidth}`;
    computeRestCenters();
    applySizesImmediate();
    requestAnimationFrame(reportHitRect);
  }

  function bounce(el) {
    if (cfg.bounce === false) return;
    clearTimeout(el._bounceTimer);
    el.classList.remove('bouncing');
    void el.offsetWidth;
    el.classList.add('bouncing');
    el._bounceTimer = setTimeout(() => el.classList.remove('bouncing'), 1450);
  }

  function applyWaveTransforms(base, gap) {
    const maxSz = maxIconSize(base);
    const restScale = base / Math.max(1, maxSz);
    const nLen = layoutNodes.length;
    let totalW = 0;
    for (let j = 0; j < nLen; j++) {
      const code = layoutNodes[j];
      totalW += code < 0 ? 13 : (base * items[code].curScale + gap);
    }
    let relX = -totalW / 2;
    for (let j = 0; j < nLen; j++) {
      const code = layoutNodes[j];
      if (code < 0) {
        const dv = dividers[-code - 1];
        if (dv) {
          const tx = (relX + 6.5) - dv.restCenter;
          if (Math.abs(tx - dv._lastTx) > 0.04) {
            dv._lastTx = tx;
            dv.el.style.transform = Math.abs(tx) < 0.04 ? '' : `translate3d(${tx.toFixed(2)}px, 0, 0)`;
          }
        }
        relX += 13;
        continue;
      }
      const it = items[code];
      const w = base * it.curScale + gap;
      const tx = (relX + w / 2) - (restCenters[code] || 0);
      const sc = it.curScale * restScale;
      if (Math.abs(tx - it._lastTx) > 0.04) {
        it._lastTx = tx;
        it.el.style.transform = Math.abs(tx) < 0.04 ? '' : `translate3d(${tx.toFixed(2)}px, 0, 0)`;
      }
      if (Math.abs(sc - it._lastSc) > 0.0005) {
        it._lastSc = sc;
        const liftY = -(it.curScale - 1) * 5.2;
        it.wrap.style.transform = Math.abs(liftY) > 0.05
          ? `translate3d(0, ${liftY.toFixed(2)}px, 0) scale3d(${sc.toFixed(4)}, ${sc.toFixed(4)}, 1)`
          : `scale3d(${sc.toFixed(4)}, ${sc.toFixed(4)}, 1)`;
      }
      relX += w;
    }
    const shelfScale = (totalW + 24) / Math.max(1, restTotalW + 24);
    if (Math.abs(shelfScale - lastShelfScale) > 0.0003) {
      lastShelfScale = shelfScale;
      shelfEl.style.transform = Math.abs(shelfScale - 1) < 0.0003 ? '' : `scale3d(${shelfScale.toFixed(5)}, 1, 1)`;
    }
    return totalW;
  }

  function applySizesImmediate() {
    const base = baseSize(items.length);
    const gap = effectiveGap();
    const maxSz = maxIconSize(base);
    const slotWStr = (base + gap).toFixed(1) + 'px';
    const slotHStr = (base + 8).toFixed(1) + 'px';
    const maxSzStr = maxSz.toFixed(1) + 'px';
    const halfNegStr = (-maxSz / 2).toFixed(1) + 'px';
    for (const it of items) {
      it.vel = 0;
      it._lastTx = 99999;
      it._lastSc = -1;
      it.el.style.width = slotWStr;
      it.el.style.height = slotHStr;
      it.wrap.style.width = maxSzStr;
      it.wrap.style.height = maxSzStr;
      it.wrap.style.marginLeft = halfNegStr;
    }
    lastShelfScale = -1;
    applyWaveTransforms(base, gap);
  }

  // ---------- Silky 180Hz Velvet-Spring Gaussian Magnification + Soft Proximity Aura ----------
  let lastTickTs = 0;
  function startAnim() {
    if (!rafId) {
      lastTickTs = performance.now();
      rafId = requestAnimationFrame(tick);
    }
  }

  // Exact analytical damped harmonic oscillator (slightly underdamped velvet spring, unconditionally stable 60-240Hz!)
  function stepSpring(cur, vel, target, omega, zeta, dt) {
    const x0 = cur - target;
    const e = Math.exp(-zeta * omega * dt);
    if (zeta < 0.999) {
      const wd = omega * Math.sqrt(1 - zeta * zeta);
      const c1 = x0;
      const c2 = (vel + zeta * omega * x0) / wd;
      const cos = Math.cos(wd * dt);
      const sin = Math.sin(wd * dt);
      const x1 = e * (c1 * cos + c2 * sin);
      const v1 = e * ((-zeta * omega * c1 + wd * c2) * cos + (-zeta * omega * c2 - wd * c1) * sin);
      return [target + x1, v1];
    }
    const c2 = vel + omega * x0;
    const x1 = (x0 + c2 * dt) * e;
    const v1 = (c2 - omega * (x0 + c2 * dt)) * e;
    return [target + x1, v1];
  }

  function tick(nowTs) {
    // Clear rafId FIRST so an unexpected exception can NEVER permanently lock startAnim()!
    rafId = null;
    let needsMore = false;
    try {
      const ts = typeof nowTs === 'number' ? nowTs : performance.now();
      // Preserve exact physics from 60Hz up to 240Hz+
      const dt = Math.min(0.032, Math.max(0.001, (ts - lastTickTs) / 1000));
      lastTickTs = ts;
      const speed = Math.max(8, Math.min(34, Number(cfg.magnifySpeed ?? 18)));
      // Soft velvet spring on departure, responsive liquid silk on approach & horizontal glide
      // While dragging a pinned icon, smoothly neutralize wave magnification so drop targets stay rock-steady!
      const effectiveTargetProx = dragPinId ? 0 : targetProx;
      const activeProx = effectiveTargetProx > 0.01;
      const omega = speed * (activeProx ? 1.24 : 1.04);
      const zeta = activeProx ? 0.85 : 0.90;

      // Smooth proximity aura factor (wave gently blooms on approach & recedes with mouse on exit!)
      if (Math.abs(curProx - effectiveTargetProx) > 0.002 || Math.abs(proxVel) > 0.01) {
        [curProx, proxVel] = stepSpring(curProx, proxVel, effectiveTargetProx, activeProx ? 16.5 : 13.0, activeProx ? 0.86 : 0.92, dt);
        curProx = Math.max(0, Math.min(1.06, curProx));
        needsMore = true;
      } else {
        curProx = effectiveTargetProx;
        proxVel = 0;
      }

      // Ultra-fast sub-pixel cursor X micro-filter (eliminates 125Hz mouse stepping on 180Hz screens, <8ms!)
      if (mouseX !== null) {
        if (smoothMouseX === null) smoothMouseX = mouseX;
        else if (Math.abs(mouseX - smoothMouseX) > 0.15) {
          smoothMouseX += (mouseX - smoothMouseX) * (1 - Math.exp(-dt * 44));
          needsMore = true;
        } else {
          smoothMouseX = mouseX;
        }
      }

      const base = baseSize(items.length);
      const gap = effectiveGap();
      const hs = effectiveHoverStyle();
      const usesMag = hs === 'wave' || hs === 'pop';
      const maxMag = usesMag ? Math.max(1, (cfg.magnifySize || 84) / base) : 1;
      const rangeMul = Math.max(1.0, Math.min(3.2, Number(cfg.magnifyRange ?? 1.95)));
      const sigma = base * (hs === 'pop' ? Math.max(0.75, rangeMul * 0.5) : rangeMul);
      const invTwoSigmaSq = 1 / (2 * sigma * sigma);
      const centerX = window.innerWidth / 2;

      // 1) Pure math pass using velvet harmonic spring modulated by smooth proximity aura
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        if (curProx > 0.002 && smoothMouseX !== null && usesMag) {
          const dx = smoothMouseX - (centerX + (restCenters[i] || 0));
          it.targetScale = 1 + (maxMag - 1) * Math.exp(-(dx * dx) * invTwoSigmaSq) * curProx;
        } else {
          it.targetScale = 1;
        }

        const x0 = it.curScale - it.targetScale;
        const v0 = it.vel || 0;
        if (Math.abs(x0) > 0.0012 || Math.abs(v0) > 0.012) {
          [it.curScale, it.vel] = stepSpring(it.curScale, v0, it.targetScale, omega, zeta, dt);
          if (it.curScale < 1) it.curScale = 1;
          needsMore = true;
        } else {
          it.curScale = it.targetScale;
          it.vel = 0;
        }
      }

      // 2) Zero-reflow compositor transform pass (0 layout passes, 0 shadow re-blurs, native-sharp 180Hz!)
      const totalW = applyWaveTransforms(base, gap);

      // 3) Zero-DOM-traversal pure-math hover hit & silky gliding tooltip (only when truly over Dock!)
      let hoveredSlot = null;
      const bottomY = window.innerHeight - effectiveBottomOffset();
      const trayTopY = bottomY - (base + 19);
      const activeTopY = usesMag
        ? Math.min(trayTopY, bottomY - maxIconSize(base) - 18)
        : (hs === 'lift' ? trayTopY - 10 : trayTopY - 2);
      const withinY = mouseY === null || (mouseY >= activeTopY && mouseY <= window.innerHeight + 2);
      if (insideBar && mouseX !== null && withinY) {
        const nLen = layoutNodes.length;
        let curX = centerX - totalW / 2;
        for (let j = 0; j < nLen; j++) {
          const idx = layoutNodes[j];
          if (idx < 0) { curX += 13; continue; }
          const w = base * items[idx].curScale + gap;
          if (mouseX >= curX && mouseX <= curX + w) {
            hoveredSlot = { idx, cx: curX + w / 2 };
            break;
          }
          curX += w;
        }
      }

      const nextHoverEl = hoveredSlot ? items[hoveredSlot.idx].el : null;
      if (hoveredItemEl !== nextHoverEl) {
        if (hoveredItemEl) hoveredItemEl.classList.remove('is-hovered');
        hoveredItemEl = nextHoverEl;
        if (hoveredItemEl) hoveredItemEl.classList.add('is-hovered');
      }

      if (hoveredSlot && !dragPinId) {
        const target = items[hoveredSlot.idx];
        const sz = base * target.curScale + (hs === 'lift' ? 9 : 0);
        const canPreview = Boolean(cfg.showPreview !== false && target.running && target.windows && target.windows.length > 0 && !dragPinId && !pointerDown);
        const curWinSig = canPreview
          ? `${target.uid}:${state.activeHwnd}:${target.windows.map((w) => w.hwnd).join(',')}`
          : '';
        if (lastHoveredUid !== target.uid || tooltip.textContent !== target.name) {
          const changedItem = lastHoveredUid !== target.uid;
          lastHoveredUid = target.uid;
          tooltip.textContent = target.name;
          if (changedItem) {
            clearTimeout(previewTimer);
            if (canPreview && previewUid === target.uid) {
              // Re-entered the exact icon whose preview card is still open: keep card alive with 0ms flicker!
              previewWinSig = curWinSig;
              const r = target.el.getBoundingClientRect();
              const liveCx = r && r.width > 0 ? Math.round(r.left + r.width / 2) : Math.round(hoveredSlot.cx);
              window.macdesk.dockPreviewShow({
                uid: target.uid,
                kind: target.kind,
                name: target.baseName || target.name,
                icon: target.icon || null,
                path: (target.raw && target.raw.path) || '',
                raw: target.raw || null,
                windows: target.windows || [],
                activeHwnd: state.activeHwnd,
                anchorX: liveCx,
              });
            } else if (canPreview) {
              const delay = previewUid ? 65 : 260;
              const anchorCx = Math.round(hoveredSlot.cx);
              previewTimer = setTimeout(() => {
                if (lastHoveredUid !== target.uid || !insideBar || dragPinId || pointerDown) return;
                previewUid = target.uid;
                previewWinSig = `${target.uid}:${state.activeHwnd}:${(target.windows || []).map((w) => w.hwnd).join(',')}`;
                tipVisible = false;
                tooltip.classList.remove('visible');
                const r = target.el.getBoundingClientRect();
                const liveCx = r && r.width > 0 ? Math.round(r.left + r.width / 2) : anchorCx;
                window.macdesk.dockPreviewShow({
                  uid: target.uid,
                  kind: target.kind,
                  name: target.baseName || target.name,
                  icon: target.icon || null,
                  path: (target.raw && target.raw.path) || '',
                  raw: target.raw || null,
                  windows: target.windows || [],
                  activeHwnd: state.activeHwnd,
                  anchorX: liveCx,
                });
              }, delay);
            } else if (previewUid) {
              window.macdesk.dockPreviewHide(false);
            }
          }
        } else if (canPreview && previewUid === target.uid && curWinSig !== previewWinSig) {
          // Keep an already-open preview card live-synced if windows open/close or focus switches!
          previewWinSig = curWinSig;
          const r = target.el.getBoundingClientRect();
          const liveCx = r && r.width > 0 ? Math.round(r.left + r.width / 2) : Math.round(hoveredSlot.cx);
          window.macdesk.dockPreviewShow({
            uid: target.uid,
            kind: target.kind,
            name: target.baseName || target.name,
            icon: target.icon || null,
            path: (target.raw && target.raw.path) || '',
            raw: target.raw || null,
            windows: target.windows || [],
            activeHwnd: state.activeHwnd,
            anchorX: liveCx,
          });
        }
        if (previewUid === target.uid || cfg.showTooltip === false) {
          if (tipVisible) { tipVisible = false; tooltip.classList.remove('visible'); }
        } else {
          const goalX = Math.max(88, Math.min(window.innerWidth - 88, hoveredSlot.cx));
          const goalY = Math.max(4, window.innerHeight - effectiveBottomOffset() - 56 - sz);
          if (!tipVisible || tipX === null) {
            tipX = goalX;
            tipY = goalY + 6;
            tipScale = 0.90;
            tipVisible = true;
            tooltip.classList.add('visible');
            needsMore = true;
          } else {
            const tipSmooth = 1 - Math.exp(-dt * 26);
            if (Math.abs(goalX - tipX) > 0.18 || Math.abs(goalY - tipY) > 0.18 || Math.abs(1 - tipScale) > 0.004) {
              tipX += (goalX - tipX) * tipSmooth;
              tipY += (goalY - tipY) * tipSmooth;
              tipScale += (1 - tipScale) * (1 - Math.exp(-dt * 30));
              needsMore = true;
            } else {
              tipX = goalX;
              tipY = goalY;
              tipScale = 1;
            }
          }
          tooltip.style.transform = `translate3d(${tipX.toFixed(1)}px, ${tipY.toFixed(1)}px, 0) translateX(-50%) scale(${tipScale.toFixed(4)})`;
        }
      } else if (lastHoveredUid || tipVisible) {
        lastHoveredUid = '';
        if (tipVisible && tipX !== null && tipY !== null) {
          // Gentle downward drift & fade instead of snapping off!
          tooltip.style.transform = `translate3d(${tipX.toFixed(1)}px, ${(tipY + 5).toFixed(1)}px, 0) translateX(-50%) scale(0.95)`;
        }
        tipVisible = false;
        clearTimeout(previewTimer);
        tooltip.classList.remove('visible');
        if (previewUid) {
          window.macdesk.dockPreviewHide(false);
        }
      }
    } catch (e) {
      needsMore = false;
    }

    if (needsMore) {
      rafId = requestAnimationFrame(tick);
    } else {
      if (curProx <= 0.002 && !insideBar) {
        smoothMouseX = null;
        tipX = null;
      }
      reportHitRect();
    }
  }

  function clearHoverState(hidePreviewImmediate = false) {
    if (hoveredItemEl) {
      hoveredItemEl.classList.remove('is-hovered');
      hoveredItemEl = null;
    }
    lastHoveredUid = '';
    clearTimeout(previewTimer);
    if (tipVisible && tipX !== null && tipY !== null) {
      tooltip.style.transform = `translate3d(${tipX.toFixed(1)}px, ${(tipY + 5).toFixed(1)}px, 0) translateX(-50%) scale(0.95)`;
    }
    tipVisible = false;
    tooltip.classList.remove('visible');
    if (previewUid) {
      if (hidePreviewImmediate) previewUid = '';
      window.macdesk.dockPreviewHide(hidePreviewImmediate);
    }
  }

  function clearPinDragState() {
    clearTimeout(dragPinWatchTimer);
    dragPinWatchTimer = null;
    const hadDrag = Boolean(dragPinId);
    dragPinId = null;
    pointerDown = false;
    bar.classList.remove('drag-over');
    for (const it of items) it.el.classList.remove('dragging', 'drop-left', 'drop-right', 'trash-drop');
    if (pendingSync) {
      pendingSync = false;
      syncDock();
    }
    if (hadDrag) startAnim();
  }

  // ---------- Main-process cursor & proximity aura driver (silky approach + departure!) ----------
  window.macdesk.onDockCursor((ev) => {
    if (!ev) return;
    if (!ev.inside && !ev.aura) {
      mouseY = null;
      if (pointerDown && !dragPinId) pointerDown = false;
      if (insideBar || targetProx > 0 || hoveredItemEl) {
        insideBar = false;
        targetProx = 0;
        clearHoverState(false);
        startAnim();
      }
      return;
    }
    const prevInside = insideBar;
    insideBar = Boolean(ev.inside);
    if (!insideBar && pointerDown && !dragPinId) pointerDown = false;
    targetProx = insideBar ? 1 : Math.max(0, Math.min(1, Number(ev.prox || 0)));
    if (prevInside && !insideBar) {
      clearHoverState(false);
    }
    if (performance.now() - lastLocalMoveTs > 65 || mouseX === null) {
      mouseX = ev.x;
      mouseY = typeof ev.y === 'number' ? ev.y : null;
    }
    startAnim();
  });

  // Refine local mousemove ONLY while main process already confirmed cursor is inside Dock.
  // Prevents a late native WM_MOUSEMOVE from re-enabling insideBar after setIgnoreMouseEvents(true),
  // which previously froze magnification / hover state!
  bar.addEventListener('mousemove', (e) => {
    if (!insideBar) return;
    // Self-heal pointerDown / dragPinId if mouse button was released outside Dock window!
    if ((e.buttons & 1) === 0) {
      if (pointerDown) pointerDown = false;
      if (dragPinId) clearPinDragState();
    }
    lastLocalMoveTs = performance.now();
    mouseX = e.clientX;
    mouseY = e.clientY;
    startAnim();
  });

  bar.addEventListener('mousedown', () => {
    pointerDown = true;
    clearTimeout(previewTimer);
  });
  window.addEventListener('mouseup', () => { pointerDown = false; });
  window.addEventListener('pointerup', () => { pointerDown = false; });
  window.addEventListener('pointercancel', () => { pointerDown = false; if (dragPinId) clearPinDragState(); });

  window.addEventListener('blur', () => {
    pointerDown = false;
    if (dragPinId) clearPinDragState();
  });

  // Right-click empty area / divider of Dock opens Dock context menu
  bar.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    window.macdesk.dockContextMenu({ kind: 'bar', raw: null });
  });

  // ---------- External file drop onto Dock to pin ----------
  function clearDragHighlights() {
    clearTimeout(dragWatchTimer);
    dragWatchTimer = null;
    bar.classList.remove('drag-over');
    for (const it of items) it.el.classList.remove('trash-drop');
  }
  function armDragWatchdog() {
    clearTimeout(dragWatchTimer);
    dragWatchTimer = setTimeout(clearDragHighlights, 650);
  }
  bar.addEventListener('dragover', (e) => {
    if (dragPinId) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    bar.classList.add('drag-over');
    armDragWatchdog();
  });
  bar.addEventListener('dragleave', (e) => {
    if (!e.relatedTarget || !bar.contains(e.relatedTarget)) clearDragHighlights();
  });
  bar.addEventListener('drop', (e) => {
    clearDragHighlights();
    if (dragPinId) return;
    e.preventDefault();
    const files = [...(e.dataTransfer.files || [])];
    for (const f of files) {
      const p = window.macdesk.getPathForFile(f);
      if (p) window.macdesk.dockPinFile(p);
    }
  });

  // ---------- IPC Subscriptions ----------
  function applyPayload(payload) {
    if (!payload) return;
    if (payload.cfg) {
      cfg = { ...cfg, ...payload.cfg };
      const alphaStr = (typeof cfg.opacity === 'number' ? Math.max(0.4, Math.min(0.96, cfg.opacity / 100)) : 0.76).toFixed(2);
      if (alphaStr !== lastDockAlpha) {
        lastDockAlpha = alphaStr;
        document.documentElement.style.setProperty('--dock-alpha', alphaStr);
      }
      if (!cfg.autoHide && dockVisible) bar.classList.remove('hidden');
    }
    if (payload.themeDark !== undefined) applyTheme(payload.themeDark);
    if (payload.fullWidthBackdrop !== undefined) applyDockMaximized(payload.fullWidthBackdrop);
    state = {
      pinned: payload.pinned || [],
      running: payload.running || [],
      recycleCount: payload.recycleCount || 0,
      activeHwnd: payload.activeHwnd || 0,
      finderRunning: Boolean(payload.finderRunning),
      finderActive: Boolean(payload.finderActive),
      finderWindows: payload.finderWindows || [],
      settingsOpen: Boolean(payload.settingsOpen),
    };
    syncDock();
  }

  window.macdesk.onDockUpdate(applyPayload);
  if (typeof window.macdesk.onDockMaximized === 'function') {
    window.macdesk.onDockMaximized(applyDockMaximized);
  }

  window.macdesk.onDockVisibility((visible) => {
    dockVisible = Boolean(visible);
    bar.classList.toggle('hidden', !dockVisible);
    if (!dockVisible) {
      insideBar = false;
      targetProx = 0;
      mouseX = null;
      mouseY = null;
      clearDragHighlights();
      clearHoverState(true);
      startAnim();
      reportHitRect(true);
    } else {
      // Report exact untransformed pill rect IMMEDIATELY (0ms!) — zero 300ms dead hover zone!
      reportHitRect(true);
    }
  });

  if (typeof window.macdesk.onDockPreviewClosed === 'function') {
    window.macdesk.onDockPreviewClosed(() => { previewUid = ''; previewWinSig = ''; });
  }

  window.macdesk.onThemeUpdate((isDark) => applyTheme(isDark));
  window.addEventListener('resize', () => {
    const nw = window.innerWidth;
    const nh = window.innerHeight;
    // Ignore 1px vertical DWM surface-commit nudges so hover/wave animations never snap!
    if (nw === lastWinW && Math.abs(nh - lastWinH) <= 2) return;
    lastWinW = nw;
    lastWinH = nh;
    lastLayoutKey = '';
    computeRestCenters();
    applySizesImmediate();
    reportHitRect();
  });

  const fetchInitialDock = (tries = 0) => {
    window.macdesk.getDockState()
      .then((payload) => {
        if (payload) applyPayload(payload);
        else if (tries < 3) setTimeout(() => fetchInitialDock(tries + 1), 220);
      })
      .catch(() => {
        if (tries < 3) setTimeout(() => fetchInitialDock(tries + 1), 220);
      });
  };
  fetchInitialDock(0);
})();

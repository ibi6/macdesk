'use strict';
(() => {
  const api = window.macdesk;
  const wallBg = document.getElementById('stage-wall-bg');
  const clockEl = document.getElementById('sw-clock');
  const onlineCntEl = document.getElementById('sw-online-cnt');
  const recentDlEl = document.getElementById('sw-recent-dl');
  const aiPill = document.getElementById('sw-ai-pill');
  const aiMainEl = document.getElementById('sw-ai-main');
  const aiSubEl = document.getElementById('sw-ai-sub');
  const proxyPill = document.getElementById('sw-proxy-pill');
  const proxyBadge = document.getElementById('sw-proxy-badge');
  const proxyMainEl = document.getElementById('sw-proxy-main');
  const proxySubEl = document.getElementById('sw-proxy-sub');
  const ringCpu = document.getElementById('sw-ring-cpu');
  const ringMem = document.getElementById('sw-ring-mem');
  const cpuValEl = document.getElementById('sw-cpu-val');
  const memValEl = document.getElementById('sw-mem-val');
  const agentBtn = document.getElementById('sw-agent-btn');
  const agentCntEl = document.getElementById('sw-agent-cnt');
  const colsBtn = document.getElementById('sw-cols-btn');
  const filterToggleBtn = document.getElementById('sw-filter-toggle');
  const searchWrap = document.getElementById('sw-search-wrap');
  const searchInput = document.getElementById('sw-search');
  const livePillEl = document.getElementById('sw-live-pill');
  const liveTxtEl = document.getElementById('sw-live-txt');
  const backSpatialBtn = document.getElementById('sw-back-spatial');
  const autoBtn = document.getElementById('sw-auto-btn');
  const refreshBtn = document.getElementById('sw-refresh-btn');
  const closeBtn = document.getElementById('sw-close-btn');
  const dotClose = document.getElementById('sw-dot-close');
  const dotSpatial = document.getElementById('sw-dot-spatial');
  const dotFocus = document.getElementById('sw-dot-focus');
  const stageScroll = document.getElementById('stage-scroll');
  const stageCanvas = document.getElementById('stage-canvas');
  const zoomOverlay = document.getElementById('zoom-overlay');
  const zoomContainer = document.getElementById('zoom-container');

  const RING_CIRC = 56.55;

  let viewMode = 'spatial'; // spatial | focus | strip
  let columns = 4;          // 2..4 for spatial
  let stripCols = 2;        // 2..3 for strip live side-by-side
  let filterCat = 'all';    // all | agent | chat | browser
  let searchQuery = '';
  let allWindows = [];
  let selectedHwnd = 0;
  let zoomedHwnd = 0;       // non-zero when user single-clicked a card in Spatial wall to operate it LIVE inside Stage!
  let stripHwnds = [];      // ordered HWNDs live side-by-side in Strip mode
  let liveDwmSet = new Set();
  let dockedHwnds = new Set();
  let dockFailedSet = new Set();
  let dwmSourceSizes = {};
  let fallbackThumbs = {};
  let latestDownloadPath = '';
  let currentProxyState = null;
  let syncRaf = 0;
  let dockRaf = 0;
  let refreshTimer = null;
  let isOpen = false;
  let lastStructureSig = '';
  let lastDockSig = '';
  let pendingPrefillText = '';
  let pendingFocusHwnd = 0;
  let spatialClickTimer = null;
  const draftByHwnd = new Map();

  function escHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function updateClock() {
    const d = new Date();
    clockEl.textContent = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }

  function setRing(el, pct) {
    if (!el) return;
    const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
    el.style.strokeDashoffset = String((RING_CIRC * (1 - clamped / 100)).toFixed(2));
  }

  function applyTelemetry(data) {
    if (!data) return;
    if (data.wallpaperUrl) {
      if (wallBg.src !== data.wallpaperUrl) wallBg.src = data.wallpaperUrl;
      wallBg.classList.add('visible');
    } else {
      wallBg.classList.remove('visible');
    }

    const stats = data.stats || {};
    const cpuPct = Math.max(0, Math.min(100, Number(stats.cpu) || 0));
    const memPct = Math.max(0, Math.min(100, Number(stats.mem) || 0));
    setRing(ringCpu, cpuPct);
    setRing(ringMem, memPct);
    cpuValEl.textContent = `${cpuPct}%`;
    memValEl.textContent = stats.memUsedGB ? `${stats.memUsedGB}G` : `${memPct}%`;

    const dl = data.latestDownload;
    if (dl && dl.name) {
      latestDownloadPath = dl.path || '';
      recentDlEl.textContent = `最近下载: ${dl.name}`;
      recentDlEl.title = dl.path || dl.name;
    } else {
      latestDownloadPath = '';
      recentDlEl.textContent = '最近下载: 暂无记录';
    }

    const aq = data.aiQuota || {};
    const items = Array.isArray(aq.menuBarItems) ? aq.menuBarItems : [];
    if (items.length) {
      const top = items[0];
      const extra = items.length > 1 ? ` · ${items.slice(1, 3).map((x) => x.text).join(' / ')}` : '';
      aiMainEl.innerHTML = `${escHtml(top.text)}${aq.isLow ? '<span class="pill-warn">偏低</span>' : ''}`;
      aiSubEl.textContent = `${aq.sourceLabel || 'AI 监控'}${extra}`;
    } else {
      aiMainEl.textContent = 'AI 额度';
      aiSubEl.textContent = '点击配置监控源';
    }

    renderProxy(data.proxy);
  }

  function renderProxy(px) {
    currentProxyState = px || null;
    if (!px || !px.running) {
      proxyBadge.className = 'pill-icon-badge proxy off';
      proxyMainEl.textContent = '直连';
      proxySubEl.textContent = '代理 · 未运行';
      return;
    }
    proxyBadge.className = `pill-icon-badge proxy${px.mode === 'global' ? ' global' : ''}`;
    proxyMainEl.textContent = px.delayMs != null ? `${px.delayMs}ms` : (px.modeLabel || '代理');
    const nodeTxt = px.node ? ` · ${px.node}` : '';
    proxySubEl.textContent = `代理 · ${px.modeLabel || '规则'}${nodeTxt}`;
  }

  function filteredWindows() {
    const q = searchQuery.trim().toLowerCase();
    return allWindows.filter((w) => {
      if (filterCat === 'agent' && !w.isAgentLike) return false;
      if (filterCat === 'chat' && w.category !== 'chat') return false;
      if (filterCat === 'browser' && w.category !== 'browser') return false;
      if (q) {
        const hay = `${w.name || ''} ${w.title || ''} ${w.badge || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function effectiveAspectRatio(w) {
    const sz = dwmSourceSizes[String(w.hwnd)];
    const rw = (sz && sz.w > 20) ? sz.w : (Number(w.winW) || 1280);
    const rh = (sz && sz.h > 20) ? sz.h : (Number(w.winH) || 800);
    return Math.max(0.76, Math.min(1.95, rw / rh));
  }

  function isInteractiveModeActive() {
    return (viewMode === 'spatial' && zoomedHwnd > 0)
      || viewMode === 'focus'
      || viewMode === 'strip';
  }

  function resolveStripList(list) {
    const validIds = new Set(list.map((w) => w.hwnd));
    stripHwnds = stripHwnds.filter((h) => validIds.has(h));
    if (selectedHwnd && validIds.has(selectedHwnd) && !stripHwnds.includes(selectedHwnd)) {
      stripHwnds.unshift(selectedHwnd);
    }
    for (const w of list) {
      if (stripHwnds.length >= stripCols) break;
      if (!stripHwnds.includes(w.hwnd)) stripHwnds.push(w.hwnd);
    }
    stripHwnds = stripHwnds.slice(0, stripCols);
    return stripHwnds.map((h) => list.find((w) => w.hwnd === h)).filter(Boolean);
  }

  function updateToolbarControls() {
    document.querySelectorAll('.mode-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.mode === viewMode);
    });
    document.querySelectorAll('.sub-seg-btn').forEach((c) => {
      c.classList.toggle('active', c.dataset.cat === filterCat);
    });
    agentBtn.classList.toggle('active', filterCat === 'agent');
    if (viewMode === 'strip') {
      colsBtn.textContent = `${stripCols} 窗连排`;
      colsBtn.style.display = '';
    } else if (viewMode === 'spatial') {
      colsBtn.textContent = `${columns} 列`;
      colsBtn.style.display = '';
    } else {
      colsBtn.style.display = 'none';
    }
    stageCanvas.style.setProperty('--sw-cols', String(columns));
    stageCanvas.style.setProperty('--sw-strip-cols', String(stripCols));

    const interactive = isInteractiveModeActive();
    backSpatialBtn.style.display = (viewMode === 'spatial' && zoomedHwnd > 0) ? '' : 'none';
    autoBtn.textContent = interactive ? '⊞ 重新对齐' : '⊞ 自动排布';
    autoBtn.title = interactive ? '重新将当前舞台内实时窗口对齐到画框' : '刷新并重新平衡多窗网格';

    if (livePillEl && liveTxtEl) {
      livePillEl.classList.toggle('interactive', interactive);
      if (interactive) {
        liveTxtEl.textContent = dockedHwnds.size > 0
          ? `交互模式 · ${dockedHwnds.size} 窗可直接操作`
          : '正在接入实时交互窗口…';
      } else {
        liveTxtEl.textContent = liveDwmSet.size > 0
          ? `实景画面 · ${liveDwmSet.size} 窗实时`
          : '实景画面';
      }
    }
  }

  function buildIconHtml(w) {
    if (w.icon) return `<img class="card-icon" src="${escHtml(w.icon)}" alt="" decoding="async" />`;
    return `<span class="card-icon-fallback">${escHtml((w.name || '?').slice(0, 1).toUpperCase())}</span>`;
  }

  function buildLiveHostFrameHtml(w, opts = {}) {
    const failed = dockFailedSet.has(w.hwnd);
    const bigIconHtml = w.icon ? `<img src="${escHtml(w.icon)}" alt="" decoding="async" />` : '';
    const isZoom = Boolean(opts.isZoom);
    const isStrip = Boolean(opts.isStrip);
    const badgeHtml = failed
      ? '<span class="live-badge warn">管理员窗口受系统限制 · 点击右侧「独立真窗」操作</span>'
      : '<span class="live-badge">● 实时可操作</span>';
    return `
      <section class="live-frame" data-live-hwnd="${w.hwnd}">
        <div class="live-frame-head">
          <div class="live-frame-left">
            ${isZoom ? '<button class="card-real-btn primary" data-live-act="back-spatial">← 返回空间</button>' : `
              <div class="traffic-dots">
                <button class="t-dot close" data-live-act="close" title="关闭窗口"></button>
                <button class="t-dot min" data-live-act="min" title="最小化窗口"></button>
                <button class="t-dot focus" data-live-act="standalone" title="退出舞台切到独立真窗"></button>
              </div>
            `}
            ${buildIconHtml(w)}
            <span class="card-name" title="${escHtml(w.title || w.name || '')}">${escHtml(w.name || '应用')}</span>
            ${badgeHtml}
          </div>
          <div class="live-frame-right">
            ${isZoom ? '<button class="card-real-btn" data-live-act="enter-focus" title="切换到左主右辅聚焦工作台">进入聚焦</button>' : ''}
            ${isStrip ? '<button class="card-real-btn" data-live-act="enter-focus" title="单窗放大到聚焦工作台">聚焦此窗</button>' : ''}
            ${!isZoom && !isStrip ? '<button class="card-real-btn" data-live-act="back-spatial" title="返回空间多窗墙">返回空间</button>' : ''}
            <button class="card-real-btn" data-live-act="refit" title="重新对齐窗口位置">对齐</button>
            <button class="card-real-btn primary" data-live-act="standalone" title="退出空间指挥台并切至独立真窗（全局退出: Alt+Space）">独立真窗</button>
          </div>
        </div>
        <div class="live-host-slot${failed && liveDwmSet.has(w.hwnd) ? ' has-dwm-live' : ''}" data-live-slot-hwnd="${w.hwnd}">
          <div class="live-host-placeholder">
            ${bigIconHtml}
            <div class="vp-placeholder-title">${escHtml(w.title || w.name || '')}</div>
            <div class="vp-placeholder-hint">${failed ? '该窗口为管理员权限运行，受 Windows UIPI 限制无法内嵌移动，请点右上角「独立真窗」' : '实时原生窗口已接入，点击此处直接操作…'}</div>
          </div>
        </div>
      </section>
    `;
  }

  function buildCardHtml(w, opts = {}) {
    const isSel = Number(w.hwnd) === Number(selectedHwnd);
    const isDwmLive = !w.minimized && liveDwmSet.has(w.hwnd);
    const fbImg = fallbackThumbs[String(w.hwnd)] || '';
    const draft = draftByHwnd.get(w.hwnd) || '';
    const ratio = effectiveAspectRatio(w);
    const compactRail = Boolean(opts.compactRail);
    const vpStyle = compactRail
      ? 'aspect-ratio: 16 / 10; min-height: 126px;'
      : `aspect-ratio: ${ratio.toFixed(3)}; min-height: 156px; max-height: 430px;`;
    const bigIconHtml = w.icon ? `<img src="${escHtml(w.icon)}" alt="" decoding="async" />` : '';

    return `
      <article class="win-card${isSel ? ' selected' : ''}${w.minimized ? ' is-minimized' : ''}" data-hwnd="${w.hwnd}">
        <div class="card-head">
          <div class="card-head-left">
            <div class="traffic-dots">
              <button class="t-dot close" data-act="close" title="关闭窗口"></button>
              <button class="t-dot min" data-act="min" title="最小化窗口"></button>
              <button class="t-dot focus" data-act="zoom" title="在舞台内放大直接操作"></button>
            </div>
            ${buildIconHtml(w)}
            <span class="card-name" title="${escHtml(w.title || w.name || '')}">${escHtml(w.name || '应用')}</span>
            <span class="card-status-dot ${escHtml(w.status || 'live')}" title="${escHtml(w.statusLabel || '实时')}"></span>
          </div>
          <div class="card-head-right">
            <button class="card-icon-btn${w.isTopMost ? ' active' : ''}" data-act="pin" title="${w.isTopMost ? '取消置顶' : '窗口置顶'}">📌</button>
            <button class="card-real-btn" data-act="real" title="退出舞台切到独立真窗">真窗</button>
          </div>
        </div>
        <div class="card-viewport${isDwmLive ? ' has-dwm-live' : ''}" data-vp-hwnd="${w.hwnd}" style="${vpStyle}">
          ${fbImg && !isDwmLive ? `<img class="vp-fallback-img" src="${escHtml(fbImg)}" alt="" decoding="async" />` : ''}
          <div class="vp-placeholder"${fbImg && !isDwmLive ? ' style="display:none"' : ''}>
            ${bigIconHtml}
            <div class="vp-placeholder-title">${escHtml(w.title || w.name || '')}</div>
            <div class="vp-placeholder-hint">${w.minimized ? '窗口已最小化 · 点击直接在舞台内恢复操作' : '正在接入 60fps DWM 实时画面…'}</div>
          </div>
        </div>
        <div class="card-hint-bar">
          <span class="card-hint-pill">
            <span class="card-hint-dot${isDwmLive ? ' live' : ''}"></span>
            <span class="card-hint-msg">${compactRail ? '点击切换至左侧直接操作' : (w.minimized ? '已最小化 · 点击直接展开操作' : '单击放大操作 · 双击进入聚焦')}</span>
          </span>
          <span class="card-state-txt">${escHtml(w.unreadCount > 0 ? `${w.unreadCount} 未读` : (isDwmLive ? '实时' : (w.minimized ? '最小化' : '')))}</span>
        </div>
        ${compactRail ? '' : `
          <div class="card-foot">
            <input class="card-input" data-input-hwnd="${w.hwnd}" type="text" value="${escHtml(draft)}" placeholder="回复 ${escHtml(w.name || '应用')}..." autocomplete="off" />
            <button class="card-send-btn" data-act="send" title="复制并直接在舞台内打开该窗口回复">✈ 发送</button>
          </div>
        `}
      </article>
    `;
  }

  function patchCardsInPlace(list) {
    for (const w of list) {
      const card = stageCanvas.querySelector(`.win-card[data-hwnd="${w.hwnd}"]`);
      if (!card) continue;
      card.classList.toggle('selected', Number(w.hwnd) === Number(selectedHwnd));
      card.classList.toggle('is-minimized', Boolean(w.minimized));
      const dot = card.querySelector('.card-status-dot');
      if (dot) dot.className = `card-status-dot ${w.status || 'live'}`;
      const nameEl = card.querySelector('.card-name');
      if (nameEl) nameEl.title = w.title || w.name || '';
      const isDwmLive = !w.minimized && liveDwmSet.has(w.hwnd);
      const vp = card.querySelector('.card-viewport');
      if (vp) vp.classList.toggle('has-dwm-live', isDwmLive);
      const hDot = card.querySelector('.card-hint-dot');
      if (hDot) hDot.classList.toggle('live', isDwmLive);
      const stTxt = card.querySelector('.card-state-txt');
      if (stTxt) stTxt.textContent = w.unreadCount > 0 ? `${w.unreadCount} 未读` : (isDwmLive ? '实时' : (w.minimized ? '最小化' : ''));
    }
    for (const slotEl of document.querySelectorAll('.live-host-slot[data-live-slot-hwnd]')) {
      const sh = Number(slotEl.dataset.liveSlotHwnd) || 0;
      slotEl.classList.toggle('has-dwm-live', dockFailedSet.has(sh) && liveDwmSet.has(sh));
    }
  }

  function renderStage(forceRebuild = false) {
    const list = filteredWindows();
    onlineCntEl.textContent = `${allWindows.length} 在线`;
    agentCntEl.textContent = String(allWindows.filter((w) => w.isAgentLike).length);

    if (list.length && !list.some((w) => w.hwnd === selectedHwnd)) {
      selectedHwnd = list[0].hwnd;
    }
    if (zoomedHwnd && !allWindows.some((w) => w.hwnd === zoomedHwnd)) {
      zoomedHwnd = 0;
    }

    const activeStripWins = viewMode === 'strip' ? resolveStripList(list) : [];
    const stripSig = activeStripWins.map((w) => w.hwnd).join(',');
    const failedSig = [...dockFailedSet].sort().join(',');

    updateToolbarControls();

    const structureSig = JSON.stringify([
      viewMode,
      columns,
      stripCols,
      filterCat,
      searchQuery,
      zoomedHwnd,
      viewMode === 'focus' ? selectedHwnd : 0,
      stripSig,
      failedSig,
      list.map((w) => [w.hwnd, w.minimized ? 1 : 0, w.icon ? 1 : 0, w.isTopMost ? 1 : 0]),
    ]);

    if (!forceRebuild && structureSig === lastStructureSig) {
      patchCardsInPlace(list);
      scheduleThumbSync();
      return;
    }
    lastStructureSig = structureSig;

    const activeEl = document.activeElement;
    const activeInputHwnd = activeEl && activeEl.dataset ? Number(activeEl.dataset.inputHwnd || 0) : 0;
    const selStart = activeInputHwnd ? activeEl.selectionStart : 0;
    const selEnd = activeInputHwnd ? activeEl.selectionEnd : 0;

    stageScroll.classList.toggle('locked-scroll', viewMode === 'focus' || viewMode === 'strip' || zoomedHwnd > 0);
    stageCanvas.className = `mode-${viewMode}`;

    if (!list.length) {
      zoomOverlay.classList.remove('open');
      zoomContainer.innerHTML = '';
      stageCanvas.innerHTML = `
        <div class="empty-state">
          <h3>当前筛选下没有可见窗口</h3>
          <p>切换到「全部实景」或清空搜索即可查看所有运行中的窗口</p>
        </div>
      `;
      undockAllNow();
      api.stageClearThumbs();
      return;
    }

    if (viewMode === 'focus') {
      zoomOverlay.classList.remove('open');
      zoomContainer.innerHTML = '';
      const primary = list.find((w) => w.hwnd === selectedHwnd) || list[0];
      const others = list.filter((w) => w.hwnd !== primary.hwnd);
      stageCanvas.innerHTML = `
        <div class="focus-primary-col">${buildLiveHostFrameHtml(primary, { isZoom: false, isStrip: false })}</div>
        <div class="focus-rail-col">${others.map((w) => buildCardHtml(w, { compactRail: true })).join('')}</div>
      `;
    } else if (viewMode === 'strip') {
      zoomOverlay.classList.remove('open');
      zoomContainer.innerHTML = '';
      const inStripSet = new Set(activeStripWins.map((w) => w.hwnd));
      const pickerHtml = list.map((w) => `
        <button class="strip-pill${inStripSet.has(w.hwnd) ? ' in-strip' : ''}" data-strip-pick="${w.hwnd}" title="${escHtml(w.title || w.name || '')}">
          ${w.icon ? `<img src="${escHtml(w.icon)}" alt="" decoding="async" />` : ''}
          <span>${escHtml(w.name || '应用')}</span>
        </button>
      `).join('');
      stageCanvas.innerHTML = `
        <div class="strip-slots-grid">
          ${activeStripWins.map((w) => buildLiveHostFrameHtml(w, { isZoom: false, isStrip: true })).join('')}
        </div>
        <div class="strip-picker-bar">
          <span class="strip-picker-label">连排窗口 (${activeStripWins.length}/${stripCols}):</span>
          ${pickerHtml}
        </div>
      `;
    } else {
      // Spatial masonry wall
      const colCount = Math.max(2, Math.min(4, columns));
      const cols = Array.from({ length: colCount }, () => ({ h: 0, html: [] }));
      for (const w of list) {
        let best = cols[0];
        for (let i = 1; i < cols.length; i++) {
          if (cols[i].h < best.h) best = cols[i];
        }
        const ratio = effectiveAspectRatio(w);
        best.html.push(buildCardHtml(w, { compactRail: false }));
        best.h += (1 / ratio) + 0.34;
      }
      stageCanvas.innerHTML = cols.map((c) => `<div class="masonry-col">${c.html.join('')}</div>`).join('');

      // In-Stage Interactive Zoom Modal if user single-clicked a card!
      const zWin = zoomedHwnd ? allWindows.find((w) => w.hwnd === zoomedHwnd) : null;
      if (zWin) {
        zoomContainer.innerHTML = buildLiveHostFrameHtml(zWin, { isZoom: true, isStrip: false });
        zoomOverlay.classList.add('open');
      } else {
        zoomOverlay.classList.remove('open');
        zoomContainer.innerHTML = '';
      }
    }

    if (activeInputHwnd) {
      const restored = stageCanvas.querySelector(`input[data-input-hwnd="${activeInputHwnd}"]`);
      if (restored) {
        restored.focus();
        try { restored.setSelectionRange(selStart, selEnd); } catch (e) {}
      }
    }

    scheduleLiveDockSync(false);
    scheduleThumbSync();
  }

  function undockAllNow() {
    lastDockSig = '';
    const had = dockedHwnds.size > 0;
    dockedHwnds.clear();
    dockFailedSet.clear();
    if (had) {
      api.stageUndockWindows().then(() => {
        if (isOpen) scheduleThumbSync();
      }).catch(() => {});
    }
    updateToolbarControls();
  }

  function scheduleLiveDockSync(force = false) {
    if (!isOpen) return;
    if (dockRaf) cancelAnimationFrame(dockRaf);
    dockRaf = requestAnimationFrame(() => {
      dockRaf = 0;
      if (!isOpen) return;
      const slotNodes = [...document.querySelectorAll('.live-host-slot[data-live-slot-hwnd]')];
      if (!slotNodes.length) {
        undockAllNow();
        scheduleThumbSync();
        return;
      }
      const specs = [];
      for (const slotNode of slotNodes) {
        const hwnd = Number(slotNode.dataset.liveSlotHwnd) || 0;
        if (!hwnd) continue;
        const r = slotNode.getBoundingClientRect();
        if (r.width < 120 || r.height < 100) continue;
        specs.push({
          hwnd,
          rect: {
            left: Math.round(r.left),
            top: Math.round(r.top),
            width: Math.round(r.width),
            height: Math.round(r.height),
          },
        });
      }
      if (!specs.length) {
        undockAllNow();
        return;
      }
      const focusTarget = pendingFocusHwnd && specs.some((s) => s.hwnd === pendingFocusHwnd)
        ? pendingFocusHwnd
        : (selectedHwnd && specs.some((s) => s.hwnd === selectedHwnd) ? selectedHwnd : specs[0].hwnd);
      const sig = JSON.stringify([viewMode, zoomedHwnd, specs]);
      const prefill = pendingPrefillText;
      pendingPrefillText = '';
      pendingFocusHwnd = 0;

      if (!force && !prefill && sig === lastDockSig) {
        return;
      }
      lastDockSig = sig;

      // Immediately clear DWM thumbnails for windows about to be docked live
      const nextDocked = new Set(specs.map((s) => s.hwnd));
      dockedHwnds = nextDocked;
      updateToolbarControls();
      scheduleThumbSync();

      api.stageDockWindows(specs, focusTarget, prefill).then((res) => {
        if (!isOpen || !res || res.cancelled) return;
        dockedHwnds = new Set(res.dockedHwnds || []);
        const prevFailedStr = [...dockFailedSet].sort().join(',');
        dockFailedSet = new Set(res.failedHwnds || []);
        const nextFailedStr = [...dockFailedSet].sort().join(',');
        updateToolbarControls();
        if (prevFailedStr !== nextFailedStr) {
          renderStage(true);
        } else {
          scheduleThumbSync();
        }
      }).catch(() => {});
    });
  }

  function scheduleThumbSync() {
    if (!isOpen) return;
    if (syncRaf) cancelAnimationFrame(syncRaf);
    syncRaf = requestAnimationFrame(() => {
      syncRaf = 0;
      if (!isOpen) return;
      const dpr = window.devicePixelRatio || 1;
      const slots = [];
      let clipRect = null;

      // In Spatial Zoom overlay, hide background card thumbnails so the dimmed glass backdrop stays ultra-clean
      if (viewMode === 'spatial' && zoomedHwnd > 0) {
        if (dockFailedSet.has(zoomedHwnd)) {
          const zSlot = zoomContainer.querySelector(`.live-host-slot[data-live-slot-hwnd="${zoomedHwnd}"]`);
          if (zSlot) {
            const zr = zSlot.getBoundingClientRect();
            if (zr.width > 20 && zr.height > 20) {
              slots.push({
                hwnd: zoomedHwnd,
                left: Math.round(zr.left * dpr),
                top: Math.round(zr.top * dpr),
                right: Math.round(zr.right * dpr),
                bottom: Math.round(zr.bottom * dpr),
                opacity: 255,
              });
            }
          }
        }
      } else {
        const containerEl = viewMode === 'focus'
          ? (stageCanvas.querySelector('.focus-rail-col') || stageScroll)
          : stageScroll;
        const clipR = containerEl.getBoundingClientRect();
        clipRect = {
          left: Math.round(clipR.left * dpr),
          top: Math.round(clipR.top * dpr),
          right: Math.round(clipR.right * dpr),
          bottom: Math.round(clipR.bottom * dpr),
        };
        for (const vp of stageCanvas.querySelectorAll('.card-viewport[data-vp-hwnd]')) {
          const hwnd = Number(vp.dataset.vpHwnd) || 0;
          if (!hwnd || dockedHwnds.has(hwnd)) continue;
          const win = allWindows.find((x) => x.hwnd === hwnd);
          if (!win || win.minimized) continue;
          const r = vp.getBoundingClientRect();
          if (r.width < 12 || r.height < 12) continue;
          if (r.bottom <= clipR.top + 4 || r.top >= clipR.bottom - 4) continue;
          slots.push({
            hwnd,
            left: Math.round(r.left * dpr),
            top: Math.round(r.top * dpr),
            right: Math.round(r.right * dpr),
            bottom: Math.round(r.bottom * dpr),
            opacity: 255,
          });
        }
        // Fallback 60fps DWM live preview for any elevated Admin window that failed SetWindowPos docking!
        for (const failedH of dockFailedSet) {
          const fSlot = document.querySelector(`.live-host-slot[data-live-slot-hwnd="${failedH}"]`);
          if (!fSlot) continue;
          const fr = fSlot.getBoundingClientRect();
          if (fr.width > 20 && fr.height > 20) {
            slots.push({
              hwnd: failedH,
              left: Math.round(fr.left * dpr),
              top: Math.round(fr.top * dpr),
              right: Math.round(fr.right * dpr),
              bottom: Math.round(fr.bottom * dpr),
              opacity: 255,
            });
          }
        }
      }

      api.stageSyncThumbs(slots, clipRect).then((res) => {
        if (!res || res.queued || res.stale) return;
        liveDwmSet = new Set(res.activeHwnds || []);
        if (res.sourceSizes && typeof res.sourceSizes === 'object') {
          dwmSourceSizes = { ...dwmSourceSizes, ...res.sourceSizes };
        }
        if (res.fallbackThumbs && typeof res.fallbackThumbs === 'object') {
          for (const [k, url] of Object.entries(res.fallbackThumbs)) {
            fallbackThumbs[k] = url;
            const vp = stageCanvas.querySelector(`.card-viewport[data-vp-hwnd="${k}"]`);
            if (vp && !liveDwmSet.has(Number(k))) {
              let img = vp.querySelector('.vp-fallback-img');
              if (!img) {
                img = document.createElement('img');
                img.className = 'vp-fallback-img';
                img.decoding = 'async';
                vp.prepend(img);
              }
              img.src = url;
              const ph = vp.querySelector('.vp-placeholder');
              if (ph) ph.style.display = 'none';
            }
          }
        }
        patchCardsInPlace(filteredWindows());
        updateToolbarControls();
      }).catch(() => {});
    });
  }

  async function pullState(force = false) {
    if (!isOpen && !force) return;
    try {
      const data = await api.stageGetState();
      if (!data) return;
      allWindows = Array.isArray(data.windows) ? data.windows : [];
      if (data.thumbs && typeof data.thumbs === 'object') {
        fallbackThumbs = { ...fallbackThumbs, ...data.thumbs };
      }
      applyTelemetry(data);
      renderStage(force);
    } catch (e) {}
  }

  function openInStageLive(hwnd, prefillText = '') {
    if (!hwnd) return;
    selectedHwnd = hwnd;
    pendingFocusHwnd = hwnd;
    pendingPrefillText = prefillText || '';
    if (viewMode === 'spatial') {
      zoomedHwnd = hwnd;
    } else if (viewMode === 'strip' && !stripHwnds.includes(hwnd)) {
      stripHwnds = [hwnd, ...stripHwnds].slice(0, stripCols);
    }
    lastDockSig = '';
    renderStage(true);
  }

  function exitToStandaloneWindow(hwnd, prefillText = '') {
    if (!hwnd) return;
    isOpen = false;
    zoomedHwnd = 0;
    lastDockSig = '';
    dockedHwnds.clear();
    stopRefreshLoop();
    api.stageFocusWindow(hwnd, prefillText);
  }

  function returnToSpatialOverview() {
    zoomedHwnd = 0;
    viewMode = 'spatial';
    api.setConfig('stageWall.defaultMode', 'spatial');
    lastDockSig = '';
    undockAllNow();
    renderStage(true);
  }

  function closeMe() {
    isOpen = false;
    zoomedHwnd = 0;
    lastDockSig = '';
    dockedHwnds.clear();
    stopRefreshLoop();
    api.hideMe();
  }

  function startRefreshLoop() {
    stopRefreshLoop();
    updateClock();
    refreshTimer = setInterval(() => {
      updateClock();
      pullState(false);
    }, 2400);
  }

  function stopRefreshLoop() {
    if (refreshTimer) { clearInterval(refreshTimer); refreshTimer = null; }
    if (syncRaf) { cancelAnimationFrame(syncRaf); syncRaf = 0; }
    if (dockRaf) { cancelAnimationFrame(dockRaf); dockRaf = 0; }
    if (spatialClickTimer) { clearTimeout(spatialClickTimer); spatialClickTimer = null; }
  }

  async function handleLiveFrameAction(act, hwnd) {
    if (!hwnd) return;
    if (act === 'back-spatial') {
      if (viewMode === 'spatial') {
        zoomedHwnd = 0;
        lastDockSig = '';
        undockAllNow();
        renderStage(true);
      } else {
        returnToSpatialOverview();
      }
    } else if (act === 'enter-focus') {
      zoomedHwnd = 0;
      selectedHwnd = hwnd;
      viewMode = 'focus';
      api.setConfig('stageWall.defaultMode', 'focus');
      lastDockSig = '';
      renderStage(true);
    } else if (act === 'refit') {
      lastDockSig = '';
      pendingFocusHwnd = hwnd;
      scheduleLiveDockSync(true);
    } else if (act === 'standalone') {
      exitToStandaloneWindow(hwnd, '');
    } else if (act === 'close') {
      await api.stageWindowAction('close', hwnd);
      if (zoomedHwnd === hwnd) zoomedHwnd = 0;
      lastDockSig = '';
      setTimeout(() => pullState(true), 220);
    } else if (act === 'min') {
      await api.stageWindowAction('minimize', hwnd);
      if (zoomedHwnd === hwnd) zoomedHwnd = 0;
      lastDockSig = '';
      setTimeout(() => pullState(true), 180);
    }
  }

  // ---------- Event Wiring ----------
  stageScroll.addEventListener('scroll', scheduleThumbSync, { passive: true });
  stageCanvas.addEventListener('scroll', scheduleThumbSync, { passive: true, capture: true });
  window.addEventListener('resize', () => {
    lastDockSig = '';
    scheduleLiveDockSync(true);
    scheduleThumbSync();
  });

  // Clicking dimmed backdrop outside Zoom Frame returns cleanly to Spatial overview
  zoomOverlay.addEventListener('click', (e) => {
    if (e.target === zoomOverlay) {
      zoomedHwnd = 0;
      lastDockSig = '';
      undockAllNow();
      renderStage(true);
      return;
    }
    const actBtn = e.target.closest('[data-live-act]');
    if (actBtn) {
      const frame = actBtn.closest('.live-frame[data-live-hwnd]');
      const h = frame ? Number(frame.dataset.liveHwnd) || 0 : zoomedHwnd;
      handleLiveFrameAction(actBtn.dataset.liveAct, h);
    }
  });

  stageCanvas.addEventListener('input', (e) => {
    const inp = e.target.closest('input[data-input-hwnd]');
    if (!inp) return;
    const h = Number(inp.dataset.inputHwnd) || 0;
    if (h) draftByHwnd.set(h, inp.value);
  });

  stageCanvas.addEventListener('keydown', (e) => {
    const inp = e.target.closest('input[data-input-hwnd]');
    if (inp && e.key === 'Enter') {
      e.preventDefault();
      const h = Number(inp.dataset.inputHwnd) || 0;
      const text = inp.value.trim();
      draftByHwnd.delete(h);
      openInStageLive(h, text);
    }
  });

  stageCanvas.addEventListener('click', async (e) => {
    // 1) Strip bottom app-picker pills
    const pickBtn = e.target.closest('[data-strip-pick]');
    if (pickBtn) {
      const ph = Number(pickBtn.dataset.stripPick) || 0;
      if (!ph) return;
      if (stripHwnds.includes(ph)) {
        if (stripHwnds.length > 1) {
          stripHwnds = stripHwnds.filter((x) => x !== ph);
        } else {
          pendingFocusHwnd = ph;
          lastDockSig = '';
          scheduleLiveDockSync(true);
          return;
        }
      } else {
        stripHwnds = [...stripHwnds, ph].slice(-stripCols);
        pendingFocusHwnd = ph;
      }
      selectedHwnd = ph;
      lastDockSig = '';
      renderStage(true);
      return;
    }

    // 2) Live Frame header action buttons (Focus / Strip)
    const liveActBtn = e.target.closest('[data-live-act]');
    if (liveActBtn) {
      e.stopPropagation();
      const frame = liveActBtn.closest('.live-frame[data-live-hwnd]');
      const lh = frame ? Number(frame.dataset.liveHwnd) || 0 : 0;
      await handleLiveFrameAction(liveActBtn.dataset.liveAct, lh);
      return;
    }

    // 3) Spatial card / Right-Rail card interactions
    const card = e.target.closest('.win-card[data-hwnd]');
    if (!card) return;
    const hwnd = Number(card.dataset.hwnd) || 0;
    if (!hwnd) return;

    const actBtn = e.target.closest('[data-act]');
    if (actBtn) {
      e.stopPropagation();
      const act = actBtn.dataset.act;
      if (act === 'real') exitToStandaloneWindow(hwnd, '');
      else if (act === 'zoom') openInStageLive(hwnd, '');
      else if (act === 'close') {
        await api.stageWindowAction('close', hwnd);
        setTimeout(() => pullState(true), 220);
      } else if (act === 'min') {
        await api.stageWindowAction('minimize', hwnd);
        setTimeout(() => pullState(true), 180);
      } else if (act === 'pin') {
        await api.stageWindowAction('pinTop', hwnd);
        setTimeout(() => pullState(true), 150);
      } else if (act === 'send') {
        const inp = card.querySelector('input[data-input-hwnd]');
        const txt = inp ? inp.value.trim() : '';
        draftByHwnd.delete(hwnd);
        openInStageLive(hwnd, txt);
      }
      return;
    }

    if (e.target.closest('input')) return;

    // Single-click card viewport:
    // - In Focus right-rail: immediately swap that REAL window into the left 74% live cockpit!
    // - In Spatial wall: immediately zoom & dock that REAL window LIVE inside Stage so you operate it directly!
    if (viewMode === 'focus') {
      selectedHwnd = hwnd;
      pendingFocusHwnd = hwnd;
      lastDockSig = '';
      renderStage(true);
      return;
    }
    if (viewMode === 'spatial') {
      selectedHwnd = hwnd;
      patchCardsInPlace(filteredWindows());
      if (spatialClickTimer) { clearTimeout(spatialClickTimer); spatialClickTimer = null; }
      spatialClickTimer = setTimeout(() => {
        spatialClickTimer = null;
        if (isOpen && viewMode === 'spatial' && !zoomedHwnd) {
          openInStageLive(hwnd, '');
        }
      }, 190);
    }
  });

  stageCanvas.addEventListener('dblclick', (e) => {
    if (spatialClickTimer) { clearTimeout(spatialClickTimer); spatialClickTimer = null; }
    if (e.target.closest('input') || e.target.closest('button')) return;
    const card = e.target.closest('.win-card[data-hwnd]');
    if (!card) return;
    const hwnd = Number(card.dataset.hwnd) || 0;
    if (!hwnd) return;
    zoomedHwnd = 0;
    selectedHwnd = hwnd;
    pendingFocusHwnd = hwnd;
    viewMode = 'focus';
    api.setConfig('stageWall.defaultMode', 'focus');
    lastDockSig = '';
    renderStage(true);
  });

  document.querySelectorAll('.mode-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.mode || 'spatial';
      viewMode = next;
      zoomedHwnd = 0;
      lastDockSig = '';
      api.setConfig('stageWall.defaultMode', viewMode);
      if (viewMode === 'spatial') {
        undockAllNow();
      }
      renderStage(true);
    });
  });

  document.querySelectorAll('.sub-seg-btn').forEach((chip) => {
    chip.addEventListener('click', () => {
      filterCat = chip.dataset.cat || 'all';
      renderStage(true);
    });
  });

  agentBtn.addEventListener('click', () => {
    filterCat = filterCat === 'agent' ? 'all' : 'agent';
    renderStage(true);
  });

  colsBtn.addEventListener('click', () => {
    if (viewMode === 'strip') {
      stripCols = stripCols === 2 ? 3 : 2;
      lastDockSig = '';
      renderStage(true);
      return;
    }
    columns = columns === 2 ? 3 : (columns === 3 ? 4 : 2);
    api.setConfig('stageWall.columns', columns);
    renderStage(true);
  });

  filterToggleBtn.addEventListener('click', () => {
    const open = searchWrap.classList.toggle('open');
    filterToggleBtn.classList.toggle('active', open);
    if (open) searchInput.focus();
    else {
      searchInput.value = '';
      searchQuery = '';
      renderStage(true);
    }
  });

  searchInput.addEventListener('input', () => {
    searchQuery = searchInput.value || '';
    renderStage(true);
  });

  backSpatialBtn.addEventListener('click', () => {
    zoomedHwnd = 0;
    lastDockSig = '';
    undockAllNow();
    renderStage(true);
  });

  autoBtn.addEventListener('click', () => {
    if (isInteractiveModeActive()) {
      lastDockSig = '';
      scheduleLiveDockSync(true);
    } else {
      pullState(true);
    }
  });

  refreshBtn.addEventListener('click', () => pullState(true));
  closeBtn.addEventListener('click', closeMe);
  if (dotClose) dotClose.addEventListener('click', closeMe);
  if (dotSpatial) dotSpatial.addEventListener('click', returnToSpatialOverview);
  if (dotFocus) {
    dotFocus.addEventListener('click', () => {
      zoomedHwnd = 0;
      viewMode = 'focus';
      api.setConfig('stageWall.defaultMode', 'focus');
      lastDockSig = '';
      renderStage(true);
    });
  }

  recentDlEl.addEventListener('click', () => {
    if (latestDownloadPath) api.showInFolder(latestDownloadPath);
    else api.openDownloadsDir();
  });

  aiPill.addEventListener('click', () => {
    closeMe();
    setTimeout(() => api.openSettings('aiquota'), 90);
  });

  proxyPill.addEventListener('click', async () => {
    if (!currentProxyState || !currentProxyState.controllable) {
      const fresh = await api.proxyGetState(true);
      renderProxy(fresh);
      return;
    }
    const order = ['rule', 'global', 'direct'];
    const nextMode = order[(order.indexOf(currentProxyState.mode) + 1) % order.length];
    const res = await api.proxySetMode(nextMode);
    if (res && res.state) renderProxy(res.state);
  });

  proxyPill.addEventListener('contextmenu', async (e) => {
    e.preventDefault();
    proxySubEl.textContent = '代理 · 正在测速…';
    const res = await api.proxyTestDelay();
    if (res && res.state) renderProxy(res.state);
  });

  document.addEventListener('keydown', (e) => {
    const inInput = document.activeElement && (document.activeElement.tagName === 'INPUT' || document.activeElement.tagName === 'TEXTAREA');
    if (e.key === 'Escape') {
      e.preventDefault();
      if (inInput && document.activeElement === searchInput && searchInput.value) {
        searchInput.value = '';
        searchQuery = '';
        renderStage(true);
        return;
      }
      if (viewMode === 'spatial' && zoomedHwnd > 0) {
        zoomedHwnd = 0;
        lastDockSig = '';
        undockAllNow();
        renderStage(true);
        return;
      }
      closeMe();
      return;
    }
    if (inInput) return;
    if (e.key === '1') { returnToSpatialOverview(); }
    else if (e.key === '2') { zoomedHwnd = 0; viewMode = 'focus'; lastDockSig = ''; renderStage(true); }
    else if (e.key === '3') { zoomedHwnd = 0; viewMode = 'strip'; lastDockSig = ''; renderStage(true); }
    else if (e.key === 'Enter' && selectedHwnd && viewMode === 'spatial' && !zoomedHwnd) {
      e.preventDefault();
      openInStageLive(selectedHwnd, '');
    } else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft' || e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const list = filteredWindows();
      if (!list.length) return;
      e.preventDefault();
      const idx = Math.max(0, list.findIndex((w) => w.hwnd === selectedHwnd));
      const step = (e.key === 'ArrowRight' || e.key === 'ArrowDown') ? 1 : -1;
      selectedHwnd = list[(idx + step + list.length) % list.length].hwnd;
      if (viewMode === 'focus') {
        lastDockSig = '';
        renderStage(true);
      } else {
        patchCardsInPlace(list);
      }
    }
  });

  api.onStageOpen((payload) => {
    isOpen = true;
    zoomedHwnd = 0;
    lastDockSig = '';
    liveDwmSet = new Set();
    dockedHwnds = new Set();
    dockFailedSet = new Set();
    if (payload && payload.mode) viewMode = payload.mode;
    if (payload && payload.columns) columns = Math.max(2, Math.min(4, Number(payload.columns) || 4));
    if (payload && Array.isArray(payload.windows)) allWindows = payload.windows;
    if (payload && payload.thumbs) fallbackThumbs = payload.thumbs;
    if (payload) applyTelemetry(payload);
    searchInput.value = '';
    searchQuery = '';
    searchWrap.classList.remove('open');
    filterToggleBtn.classList.remove('active');
    lastStructureSig = '';
    renderStage(true);
    startRefreshLoop();
    setTimeout(scheduleThumbSync, 60);
    setTimeout(scheduleThumbSync, 220);
  });

  api.onStageClose(() => {
    isOpen = false;
    zoomedHwnd = 0;
    lastDockSig = '';
    dockedHwnds.clear();
    dockFailedSet.clear();
    stopRefreshLoop();
    liveDwmSet.clear();
  });

  updateClock();
})();

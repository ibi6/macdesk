'use strict';
(() => {
  const btnBrand = document.getElementById('btn-brand');
  const btnApp = document.getElementById('btn-app');
  const mbExtra = document.getElementById('mb-extra');
  const btnCollapse = document.getElementById('btn-collapse');
  const btnNet = document.getElementById('btn-net');
  const netRx = document.getElementById('net-rx');
  const netTx = document.getElementById('net-tx');
  const btnTimer = document.getElementById('btn-timer');
  const timerTxt = document.getElementById('timer-txt');
  const btnAwake = document.getElementById('btn-awake');
  const btnStats = document.getElementById('btn-stats');
  const statCpu = document.getElementById('stat-cpu');
  const statMem = document.getElementById('stat-mem');
  const btnVol = document.getElementById('btn-vol');
  const btnWifi = document.getElementById('btn-wifi');
  const btnTray = document.getElementById('btn-tray');
  const trayCnt = document.getElementById('tray-cnt');
  const btnAiQuota = document.getElementById('btn-ai-quota');
  const btnProxy = document.getElementById('btn-proxy');
  const proxyDot = document.getElementById('proxy-dot');
  const proxyTxt = document.getElementById('proxy-txt');
  const btnStage = document.getElementById('btn-stage');
  const btnCC = document.getElementById('btn-cc');
  const btnNotif = document.getElementById('btn-notif');
  const notifBadge = document.getElementById('notif-badge');
  const btnBattery = document.getElementById('btn-battery');
  const batPct = document.getElementById('bat-pct');
  const batFill = document.getElementById('bat-fill');
  const clockEl = document.getElementById('mb-clock');

  let cfg = { showDate: true, showWeek: true, showSeconds: false, hour24: true, showBattery: true, showStats: true, showNetSpeed: true, collapsed: false, blur: true, logoStyle: 'macdesk', customLogo: '', customLogoMono: false };

  const BRAND_SVGS = {
    macdesk: '<svg viewBox="0 0 24 24"><path d="M6.5 3h11A3.5 3.5 0 0 1 21 6.5v11a3.5 3.5 0 0 1-3.5 3.5h-11A3.5 3.5 0 0 1 3 17.5v-11A3.5 3.5 0 0 1 6.5 3zm0 2A1.5 1.5 0 0 0 5 6.5v11A1.5 1.5 0 0 0 6.5 19h11a1.5 1.5 0 0 0 1.5-1.5v-11A1.5 1.5 0 0 0 17.5 5h-11zm1.8 10.6a1.1 1.1 0 0 1 1.1-1.1h5.2a1.1 1.1 0 1 1 0 2.2H9.4a1.1 1.1 0 0 1-1.1-1.1zM8 8.75a1.25 1.25 0 1 1 0 2.5 1.25 1.25 0 0 1 0-2.5zm4 0a1.25 1.25 0 1 1 0 2.5 1.25 1.25 0 0 1 0-2.5zm4 0a1.25 1.25 0 1 1 0 2.5 1.25 1.25 0 0 1 0-2.5z"/></svg>',
    sparkle: '<svg viewBox="0 0 24 24"><path d="M12 2.2c.5 4.2 1.6 6.2 3.2 7.6 1.5 1.3 3.4 2 6.6 2.2-3.2.2-5.1.9-6.6 2.2-1.6 1.4-2.7 3.4-3.2 7.6-.5-4.2-1.6-6.2-3.2-7.6-1.5-1.3-3.4-2-6.6-2.2 3.2-.2 5.1-.9 6.6-2.2 1.6-1.4 2.7-3.4 3.2-7.6z"/></svg>',
    command: '<svg viewBox="0 0 24 24"><path d="M18 3a3 3 0 0 0-3 3v2H9V6a3 3 0 1 0-3 3h2v6H6a3 3 0 1 0 3 3v-2h6v2a3 3 0 1 0 3-3h-2V9h2a3 3 0 0 0 0-6zm-3 5h2a1 1 0 1 1-1-1v1zm-6 0V7a1 1 0 1 1-1 1h1zm0 8H8a1 1 0 1 1 1 1v-1zm6 0v1a1 1 0 1 1 1-1h-1zm-6-2V10h6v4H9z"/></svg>',
    classic: '<svg viewBox="0 0 24 24"><path d="M18.71 19.5c-.83 1.24-1.71 2.45-3.05 2.47-1.34.03-1.77-.79-3.29-.79-1.53 0-2 .77-3.27.82-1.31.05-2.3-1.32-3.14-2.53C4.25 17 2.94 12.45 4.7 9.39c.87-1.52 2.43-2.48 4.12-2.51 1.28-.02 2.5.87 3.29.87.78 0 2.26-1.07 3.81-.91.65.03 2.47.26 3.64 1.98-.09.06-2.17 1.28-2.15 3.81.03 3.02 2.65 4.03 2.68 4.04-.03.07-.42 1.44-1.38 2.83M15.97 6.33c.64-.78 1.08-1.86.96-2.94-.93.04-2.06.62-2.72 1.4-.58.68-1.1 1.78-.96 2.84 1.04.08 2.09-.52 2.72-1.3z"/></svg>',
  };
  let lastLogoKey = '';
  function applyBrandLogo() {
    const style = cfg.logoStyle || 'macdesk';
    const custom = cfg.customLogo || '';
    const mono = Boolean(cfg.customLogoMono);
    const key = `${style}|${mono ? 1 : 0}|${style === 'custom' ? custom.slice(0, 48) + custom.length : ''}`;
    if (key === lastLogoKey) return;
    lastLogoKey = key;
    if (style === 'custom' && custom) {
      const img = document.createElement('img');
      img.alt = '';
      img.onerror = () => { img.onerror = null; btnBrand.innerHTML = BRAND_SVGS.macdesk; };
      img.src = custom;
      if (mono) img.className = 'logo-mono';
      btnBrand.replaceChildren(img);
    } else {
      btnBrand.innerHTML = BRAND_SVGS[style] || BRAND_SVGS.macdesk;
    }
  }

  function applyCollapse(collapsed) {
    mbExtra.classList.toggle('collapsed', Boolean(collapsed));
    btnCollapse.classList.toggle('is-collapsed', Boolean(collapsed));
    btnCollapse.title = collapsed ? '展开隐藏的菜单栏状态图标' : '折叠次要菜单栏图标（仿 Bartender）';
  }
  btnCollapse.addEventListener('click', () => {
    const next = !cfg.collapsed;
    cfg.collapsed = next;
    applyCollapse(next);
    window.macdesk.setConfig('menubar.collapsed', next);
  });

  let lastThemeKey = '';
  function applyTheme(isDark, acrylic) {
    const k = `${isDark ? 1 : 0}|${acrylic ? 1 : 0}`;
    if (k === lastThemeKey) return;
    lastThemeKey = k;
    document.documentElement.classList.toggle('dark', Boolean(isDark));
    document.documentElement.classList.toggle('acrylic', Boolean(acrylic));
  }

  function popupFor(btn, menuId) {
    const r = btn.getBoundingClientRect();
    btn.classList.add('active');
    const popY = document.documentElement.classList.contains('split-bar') ? 35 : 28;
    window.macdesk.showAppMenu(menuId, Math.round(r.left), popY).finally(() => btn.classList.remove('active'));
  }

  btnBrand.addEventListener('click', () => popupFor(btnBrand, 'brand'));
  btnApp.addEventListener('click', () => popupFor(btnApp, 'app'));
  document.querySelectorAll('[data-menu]').forEach((b) => {
    b.addEventListener('click', () => popupFor(b, b.dataset.menu));
  });

  btnNet.addEventListener('click', () => window.macdesk.menuBarAction('taskmgr'));
  btnStats.addEventListener('click', () => window.macdesk.menuBarAction('taskmgr'));
  btnTimer.addEventListener('click', () => {
    const r = btnTimer.getBoundingClientRect();
    window.macdesk.toggleTimer(Math.round(r.right));
  });
  btnTimer.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    window.macdesk.timerControl('toggle');
  });
  if (btnAiQuota) {
    btnAiQuota.addEventListener('click', () => {
      const r = btnAiQuota.getBoundingClientRect();
      window.macdesk.toggleAiQuotaPop(Math.round(r.right));
    });
  }
  let curProxyState = null;
  if (btnProxy) {
    btnProxy.addEventListener('click', async () => {
      if (!curProxyState || !curProxyState.controllable) {
        const fresh = await window.macdesk.proxyGetState(true);
        renderProxyPill(fresh, true);
        return;
      }
      const modes = ['rule', 'global', 'direct'];
      const idx = modes.indexOf(curProxyState.mode);
      const next = modes[(idx + 1) % modes.length];
      const res = await window.macdesk.proxySetMode(next);
      if (res && res.state) renderProxyPill(res.state, true);
    });
    btnProxy.addEventListener('contextmenu', async (e) => {
      e.preventDefault();
      if (proxyTxt) proxyTxt.textContent = '测速…';
      const res = await window.macdesk.proxyTestDelay();
      if (res && res.state) renderProxyPill(res.state, true);
    });
  }
  if (btnStage) {
    btnStage.addEventListener('click', () => window.macdesk.toggleStageWall());
  }
  document.getElementById('btn-tray').addEventListener('click', (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    window.macdesk.toggleTrayPop(Math.round(r.left + r.width / 2));
  });
  btnAwake.addEventListener('click', () => window.macdesk.toggleKeepAwake());
  btnWifi.addEventListener('click', () => window.macdesk.menuBarAction('network'));
  document.getElementById('btn-taskbar').addEventListener('click', () => window.macdesk.runCommand('toggle-taskbar'));

  const openCC = (btn) => {
    const r = btn.getBoundingClientRect();
    window.macdesk.toggleControlCenter(Math.round(r.right));
  };
  let curVol = 50;
  let curMuted = false;
  let lastWheelAt = 0;
  btnVol.addEventListener('click', () => {
    const r = btnVol.getBoundingClientRect();
    window.macdesk.toggleSoundPop(Math.round(r.right));
  });
  btnVol.addEventListener('contextmenu', (e) => { e.preventDefault(); window.macdesk.sysCtrlToggleMute(); });
  btnVol.addEventListener('auxclick', (e) => { if (e.button === 1) { e.preventDefault(); window.macdesk.sysCtrlToggleMute(); } });
  btnVol.addEventListener('wheel', (e) => {
    e.preventDefault();
    const now = Date.now();
    if (now - lastWheelAt < 35) return;
    lastWheelAt = now;
    const delta = e.deltaY < 0 ? 4 : -4;
    curVol = Math.max(0, Math.min(100, curVol + delta));
    curMuted = false;
    updateVolumeIcon(curVol, false);
    window.macdesk.sysCtrlSetVolume(curVol);
  }, { passive: false });

  btnCC.addEventListener('click', () => openCC(btnCC));
  if (btnNotif) {
    btnNotif.addEventListener('click', () => {
      const r = btnNotif.getBoundingClientRect();
      window.macdesk.toggleNotifPop(Math.round(r.right));
    });
  }
  btnBattery.addEventListener('click', () => window.macdesk.menuBarAction('power'));
  clockEl.addEventListener('click', () => {
    const r = clockEl.getBoundingClientRect();
    window.macdesk.toggleCalendar(Math.round(r.right));
  });

  const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  let lastClockTxt = '';
  let clockTimer = null;
  function updateClock() {
    const d = new Date();
    const parts = [];
    if (cfg.showDate) parts.push(`${d.getMonth() + 1}月${d.getDate()}日`);
    if (cfg.showWeek) parts.push(WEEKDAYS[d.getDay()]);
    let h = d.getHours();
    let suffix = '';
    if (!cfg.hour24) {
      suffix = h >= 12 ? '下午 ' : '上午 ';
      h = h % 12 || 12;
    }
    const mm = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    const hh = cfg.hour24 ? String(h).padStart(2, '0') : String(h);
    parts.push(suffix + (cfg.showSeconds ? `${hh}:${mm}:${ss}` : `${hh}:${mm}`));
    const txt = parts.join(' ');
    if (txt !== lastClockTxt) {
      lastClockTxt = txt;
      clockEl.textContent = txt;
    }
  }
  // Self-aligning clock timer: wakes once per minute when showSeconds is off (60x fewer wakeups!)
  function scheduleClockTick() {
    clearTimeout(clockTimer);
    const d = new Date();
    const delay = cfg.showSeconds
      ? Math.max(120, 1000 - d.getMilliseconds() + 20)
      : Math.max(1000, 60000 - (d.getSeconds() * 1000 + d.getMilliseconds()) + 40);
    clockTimer = setTimeout(() => {
      updateClock();
      scheduleClockTick();
    }, delay);
  }
  updateClock();
  scheduleClockTick();
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) { updateClock(); scheduleClockTick(); }
  });

  const WIFI_ON_PATH = 'M12 18.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zm-4.24-2.83a6 6 0 0 1 8.48 0l1.42-1.41a8 8 0 0 0-11.32 0l1.42 1.41zm-2.83-2.83a10 10 0 0 1 14.14 0l1.41-1.41a12 12 0 0 0-16.96 0l1.41 1.41zM2.1 10a14 14 0 0 1 19.8 0l1.41-1.41a16 16 0 0 0-22.62 0L2.1 10z';
  const WIFI_OFF_PATH = 'M2.28 3L1 4.27l2.47 2.47C2.1 7.62.9 8.7 0 10l12 12 4.35-4.35 3.38 3.38L21 19.73 2.28 3zM12 4c-2.6 0-5.04.7-7.14 1.9l1.56 1.56A11.9 11.9 0 0 1 12 6c3.82 0 7.26 1.68 9.6 4.34l-3.04 3.04 1.44 1.44L24 10C20.98 6.32 16.72 4 12 4z';

  const VOL_MUTE = 'M16.5 12A4.5 4.5 0 0 0 14 7.97v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51A8.796 8.796 0 0 0 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3L3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06a8.99 8.99 0 0 0 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4L9.91 6.09 12 8.18V4z';
  const VOL_LOW = 'M18.5 12A4.5 4.5 0 0 0 16 7.97v8.05c1.48-.73 2.5-2.25 2.5-4.02zM5 9v6h4l5 5V4L9 9H5z';
  const VOL_HIGH = 'M3 9v6h4l5 5V4L7 9H3zm13.5 3A4.5 4.5 0 0 0 14 7.97v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z';

  let lastVolKey = '';
  let lastVolPathKey = '';
  const svgVolPath = document.querySelector('#svg-vol path');
  const svgWifiPath = document.querySelector('#svg-wifi path');
  const batBoltEl = document.getElementById('bat-bolt');
  let lastRxTxt = '', lastTxTxt = '', lastCpuTxt = '', lastMemTxt = '', lastAppTxt = '';
  let lastOnline = null, lastBatKey = '', lastTrayKey = '', lastNotifKey = '', lastTimerKey = '', lastAiQuotaKey = '', lastProxyKey = '', lastStageVisKey = '';
  let lastSplitBar = null, lastHasMaximized = null, lastKeepAwake = null;

  function renderProxyPill(px, show) {
    curProxyState = px || null;
    if (!btnProxy) return;
    const visible = Boolean(show && px && px.running);
    const key = visible ? `1|${px.mode}|${px.delayMs}|${px.node || ''}` : '0';
    if (key === lastProxyKey) return;
    lastProxyKey = key;
    if (!visible) {
      btnProxy.style.display = 'none';
      return;
    }
    btnProxy.style.display = '';
    if (proxyDot) {
      proxyDot.className = `mb-proxy-dot${px.mode === 'global' ? ' global' : (px.mode === 'direct' ? ' off' : '')}`;
    }
    if (proxyTxt) {
      proxyTxt.textContent = px.delayMs != null ? `${px.delayMs}ms ${px.modeLabel || ''}`.trim() : (px.modeLabel || '代理');
    }
    const nodeDesc = px.node ? ` · ${px.node}` : '';
    btnProxy.title = px.controllable
      ? `代理：${px.modeLabel || px.mode}${nodeDesc}（左键切换模式 · 右键测速）`
      : `系统代理${nodeDesc}`;
  }

  const AI_ICONS = {
    claude: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><line x1="12" y1="3" x2="12" y2="21"/><line x1="3" y1="12" x2="21" y2="12"/><line x1="5.6" y1="5.6" x2="18.4" y2="18.4"/><line x1="18.4" y1="5.6" x2="5.6" y2="18.4"/></svg>',
    codex: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2.5c.45 4.2 1.6 6.2 3.2 7.5 1.5 1.25 3.3 1.9 6.3 2-3 .15-4.8.8-6.3 2-1.6 1.3-2.75 3.3-3.2 7.5-.45-4.2-1.6-6.2-3.2-7.5-1.5-1.2-3.3-1.85-6.3-2 3-.1 4.8-.75 6.3-2 1.6-1.3 2.75-3.3 3.2-7.5z"/></svg>',
    relayOk: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M9 12.2l2 2.1 4.2-4.6"/></svg>',
    relayLow: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><line x1="12" y1="7.8" x2="12" y2="12.6"/><circle cx="12" cy="16" r="1" fill="currentColor" stroke="none"/></svg>',
    gauge: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 12l4-3"/><path d="M8.5 16.5a5 5 0 0 1 7 0"/></svg>',
  };

  function escHtml(str) {
    return String(str == null ? '' : str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function renderAiQuotaBar(aq) {
    if (!btnAiQuota) return;
    if (!aq || !aq.showInMenuBar) {
      if (lastAiQuotaKey !== 'off') {
        lastAiQuotaKey = 'off';
        btnAiQuota.style.display = 'none';
        btnAiQuota.innerHTML = '';
      }
      return;
    }
    const rawItems = Array.isArray(aq.menuBarItems) ? aq.menuBarItems : [];
    const maxItems = (lastSplitBar && window.innerWidth <= 1480) ? 2 : 4;
    const shown = rawItems.slice(0, maxItems);
    const key = JSON.stringify([aq.showUsedPct, aq.isLow, shown]);
    if (key === lastAiQuotaKey) return;
    lastAiQuotaKey = key;
    btnAiQuota.style.display = '';
    if (!shown.length) {
      btnAiQuota.innerHTML = `<span class="ai-seg placeholder">${AI_ICONS.gauge}<span>AI</span></span>`;
      btnAiQuota.title = 'AI 额度监控（点击配置 Claude / Codex / 中转站）';
      return;
    }
    const html = shown.map((it) => {
      if (it.kind === 'claude') {
        return `<span class="ai-seg claude${it.isLow ? ' is-low' : ''}">${AI_ICONS.claude}<span>${escHtml(it.text)}</span></span>`;
      }
      if (it.kind === 'codex') {
        return `<span class="ai-seg codex${it.isLow ? ' is-low' : ''}">${AI_ICONS.codex}<span>${escHtml(it.text)}</span></span>`;
      }
      const cls = it.isLow ? 'relay-low' : 'relay-ok';
      const ic = it.isLow ? AI_ICONS.relayLow : AI_ICONS.relayOk;
      return `<span class="ai-seg ${cls}">${ic}<span>${escHtml(it.text)}</span></span>`;
    }).join('');
    btnAiQuota.innerHTML = html;
    btnAiQuota.title = rawItems.map((it) => `${it.label}: ${it.text}`).join(' | ') + '（点击打开监控面板）';
  }

  function updateVolumeIcon(vol, muted, devName) {
    curVol = vol;
    curMuted = muted;
    const pathKey = (muted || vol === 0) ? 'm' : (vol < 50 ? 'l' : 'h');
    if (pathKey !== lastVolPathKey) {
      lastVolPathKey = pathKey;
      if (svgVolPath) svgVolPath.setAttribute('d', pathKey === 'm' ? VOL_MUTE : (pathKey === 'l' ? VOL_LOW : VOL_HIGH));
      btnVol.style.opacity = pathKey === 'm' ? '0.55' : '1';
    }
    const vk = `${vol}|${muted ? 1 : 0}|${devName || ''}`;
    if (vk !== lastVolKey) {
      lastVolKey = vk;
      const dev = devName ? ` · ${devName}` : '';
      btnVol.title = muted
        ? `音量：已静音${dev}（点击切换设备与混音器 · 滚轮调节 · 右键取消静音）`
        : `音量：${vol}%${dev}（点击切换设备与混音器 · 滚轮调节 · 右键静音）`;
    }
  }

  function fmtSpeed(bps) {
    if (!bps || bps < 1024) return `${Math.max(0, Math.round(bps || 0))}B`;
    if (bps < 1048576) return `${(bps / 1024).toFixed(bps < 10240 ? 1 : 0)}K`;
    return `${(bps / 1048576).toFixed(1)}M`;
  }

  function applyState(s) {
    if (!s) return;
    if (s.cfg) {
      const prevShowSec = Boolean(cfg.showSeconds);
      cfg = { ...cfg, ...s.cfg };
      btnStats.style.display = cfg.showStats !== false ? '' : 'none';
      btnNet.style.display = cfg.showNetSpeed !== false ? '' : 'none';
      applyCollapse(Boolean(cfg.collapsed));
      applyBrandLogo();
      updateClock();
      if (Boolean(cfg.showSeconds) !== prevShowSec) scheduleClockTick();
    }
    if (s.splitBar !== undefined) {
      const nextSplit = Boolean(s.splitBar);
      if (nextSplit !== lastSplitBar) {
        lastSplitBar = nextSplit;
        document.documentElement.classList.toggle('split-bar', nextSplit);
      }
    }
    if (s.hasMaximized !== undefined || s.splitBar !== undefined) {
      const nextMax = Boolean(lastSplitBar && s.hasMaximized);
      if (nextMax !== lastHasMaximized) {
        lastHasMaximized = nextMax;
        document.documentElement.classList.toggle('split-max', nextMax);
      }
    }
    if (s.themeDark !== undefined) applyTheme(s.themeDark, cfg.blur && !s.splitBar);
    if (s.activeApp && s.activeApp !== lastAppTxt) {
      lastAppTxt = s.activeApp;
      btnApp.textContent = s.activeApp;
      btnApp.title = s.activeApp;
    }
    // Keep clock synced instantaneously after OS sleep/wake without waiting up to 59s!
    const prevClock = lastClockTxt;
    updateClock();
    if (!cfg.showSeconds && lastClockTxt !== prevClock) scheduleClockTick();
    if (s.audio) {
      updateVolumeIcon(s.audio.volume, s.audio.muted, s.audio.deviceName);
      const rxT = `↓${fmtSpeed(s.audio.rxBps)}`;
      const txT = `↑${fmtSpeed(s.audio.txBps)}`;
      if (rxT !== lastRxTxt) { lastRxTxt = rxT; netRx.textContent = rxT; }
      if (txT !== lastTxTxt) { lastTxTxt = txT; netTx.textContent = txT; }
    }
    if (typeof s.trayCount === 'number' && trayCnt) {
      const tk = String(s.trayCount);
      if (tk !== lastTrayKey) {
        lastTrayKey = tk;
        trayCnt.style.display = s.trayCount > 0 ? '' : 'none';
        trayCnt.textContent = tk;
        btnTray.title = s.trayCount > 0 ? `运行中的应用（${s.trayCount} 个后台程序）` : '运行中的应用（原 Windows 托盘隐藏图标）';
      }
    }
    if (btnNotif && notifBadge) {
      const uc = typeof s.notifUnread === 'number' ? s.notifUnread : 0;
      const dndOn = Boolean(s.notifDnd);
      const nk = `${uc}|${dndOn ? 1 : 0}`;
      if (nk !== lastNotifKey) {
        lastNotifKey = nk;
        btnNotif.classList.toggle('dnd-on', dndOn);
        notifBadge.style.display = (uc > 0 && !dndOn) ? '' : 'none';
        notifBadge.textContent = uc > 99 ? '99+' : String(uc);
        btnNotif.title = dndOn
          ? '通知中心（勿扰模式已开启）'
          : (uc > 0 ? `通知中心（${uc} 条未读通知）` : '通知中心（同步 Windows 系统与应用通知）');
      }
    }
    if (s.aiQuota !== undefined) {
      renderAiQuotaBar(s.aiQuota);
    }
    if (s.proxy !== undefined) {
      renderProxyPill(s.proxy, Boolean(s.stageWall && s.stageWall.showProxyInMenuBar));
    }
    if (btnStage && s.stageWall !== undefined) {
      const sv = Boolean(s.stageWall.enabled !== false && s.stageWall.showInMenuBar !== false);
      const hk = s.stageWall.hotkey && s.stageWall.hotkey !== 'none' ? ` (${s.stageWall.hotkey.replace('Control', 'Ctrl')})` : '';
      const sk = `${sv ? 1 : 0}|${hk}`;
      if (sk !== lastStageVisKey) {
        lastStageVisKey = sk;
        btnStage.style.display = sv ? '' : 'none';
        btnStage.title = `空间指挥台 · 多窗实时交互工作台${hk}`;
      }
    }
    if (s.keepAwake !== undefined) {
      const nextAwake = Boolean(s.keepAwake);
      if (nextAwake !== lastKeepAwake) {
        lastKeepAwake = nextAwake;
        btnAwake.classList.toggle('awake-on', nextAwake);
        btnAwake.title = nextAwake ? '屏幕常亮：已开启（点击关闭）' : '屏幕常亮 / 防休眠（点击开启）';
      }
    }
    if (s.timer) {
      const tmKey = s.timer.running ? `1|${s.timer.remaining}|${s.timer.mode}` : '0';
      if (tmKey !== lastTimerKey) {
        lastTimerKey = tmKey;
        if (s.timer.running) {
          const mm = String(Math.floor(s.timer.remaining / 60)).padStart(2, '0');
          const ss = String(s.timer.remaining % 60).padStart(2, '0');
          timerTxt.textContent = `${mm}:${ss}`;
          timerTxt.style.display = '';
          btnTimer.classList.add('timer-live');
          btnTimer.classList.toggle('break', s.timer.mode === 'break');
        } else {
          timerTxt.style.display = 'none';
          btnTimer.classList.remove('timer-live', 'break');
        }
      }
    }
    if (s.stats) {
      const cpuT = `${s.stats.cpu}%`;
      const memT = `${s.stats.mem}%`;
      if (cpuT !== lastCpuTxt) { lastCpuTxt = cpuT; statCpu.textContent = cpuT; }
      if (memT !== lastMemTxt) { lastMemTxt = memT; statMem.textContent = memT; }
      const online = Boolean(s.stats.network && s.stats.network.online);
      if (online !== lastOnline) {
        lastOnline = online;
        btnWifi.style.opacity = online ? '1' : '0.5';
        if (svgWifiPath) svgWifiPath.setAttribute('d', online ? WIFI_ON_PATH : WIFI_OFF_PATH);
      }
      const bat = s.stats.battery;
      const showBat = Boolean(cfg.showBattery && bat && bat.hasBattery);
      const bk = showBat ? `1|${bat.percent}|${bat.charging ? 1 : 0}` : '0';
      if (bk !== lastBatKey) {
        lastBatKey = bk;
        if (showBat) {
          btnBattery.style.display = '';
          if (batBoltEl) batBoltEl.style.display = bat.charging ? '' : 'none';
          batPct.textContent = `${bat.percent}%`;
          batFill.style.width = `${bat.percent}%`;
          batFill.classList.toggle('low', bat.percent <= 20 && !bat.charging);
          batFill.classList.toggle('charging', Boolean(bat.charging));
        } else {
          btnBattery.style.display = 'none';
        }
      }
    }
  }

  window.macdesk.onMenuBarUpdate(applyState);
  window.macdesk.onMenuBarPopover((ev) => {
    if (!ev) return;
    const map = { cc: btnCC, sound: btnVol, tray: btnTray, notif: btnNotif, timer: btnTimer, calendar: clockEl, aiquota: btnAiQuota, stage: btnStage };
    const el = map[ev.id];
    if (el) el.classList.toggle('active', Boolean(ev.open));
  });
  window.macdesk.onThemeUpdate((isDark) => {
    const isSplit = document.documentElement.classList.contains('split-bar');
    applyTheme(isDark, cfg.blur && !isSplit);
  });
  window.macdesk.getMenuBarState().then(applyState);

  // Pomodoro completion chime & volume feedback pip.
  // Reuses one lazily-created AudioContext, suspends after 4s idle, and closes completely
  // after 60s idle so Chromium releases WebAudio buffers and WASAPI threads!
  let chimeCtx = null;
  let chimeResuming = null;
  let chimeSuspendTimer = null;
  let chimeCloseTimer = null;
  function scheduleAudioSuspend() {
    clearTimeout(chimeSuspendTimer);
    clearTimeout(chimeCloseTimer);
    chimeSuspendTimer = setTimeout(() => {
      if (chimeCtx && chimeCtx.state === 'running') chimeCtx.suspend().catch(() => {});
    }, 4000);
    chimeCloseTimer = setTimeout(() => {
      if (chimeCtx && chimeCtx.state !== 'closed') {
        const ctx = chimeCtx;
        chimeCtx = null;
        chimeResuming = null;
        ctx.close().catch(() => {});
      }
    }, 60000);
  }
  function withAudioContext(fn) {
    try {
      clearTimeout(chimeCloseTimer);
      if (!chimeCtx || chimeCtx.state === 'closed') {
        chimeCtx = new AudioContext();
        chimeResuming = null;
      }
      const ctx = chimeCtx;
      if (ctx.state === 'suspended') {
        if (!chimeResuming) {
          chimeResuming = ctx.resume().catch(() => {
            if (chimeCtx === ctx) {
              chimeCtx = null;
              try { ctx.close(); } catch (e) {}
            }
          }).finally(() => { chimeResuming = null; });
        }
        chimeResuming.then(() => {
          if (chimeCtx === ctx && ctx.state === 'running') fn(ctx);
        });
      } else if (ctx.state === 'running') {
        fn(ctx);
      }
    } catch (e) {}
  }
  function playChime() {
    withAudioContext((ctx) => {
      const t0 = ctx.currentTime + 0.02;
      const notes = [523.25, 659.25, 783.99, 1046.5];
      notes.forEach((f, i) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.value = f;
        gain.gain.setValueAtTime(0.001, t0 + i * 0.14);
        gain.gain.exponentialRampToValueAtTime(0.14, t0 + i * 0.14 + 0.03);
        gain.gain.exponentialRampToValueAtTime(0.001, t0 + i * 0.14 + 0.55);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(t0 + i * 0.14);
        osc.stop(t0 + i * 0.14 + 0.6);
        osc.onended = () => { try { osc.disconnect(); gain.disconnect(); } catch (e) {} };
      });
      scheduleAudioSuspend();
    });
  }
  window.macdesk.onTimerUpdate((s) => { if (s && s.justFinished) playChime(); });

  // Subtle macOS-style volume adjustment feedback pip (throttled & gentle)
  let lastPipAt = 0;
  function playVolumePip(vol) {
    const now = Date.now();
    if (now - lastPipAt < 68) return;
    lastPipAt = now;
    withAudioContext((ctx) => {
      const t0 = ctx.currentTime + 0.005;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      const baseFreq = 520 + Math.max(0, Math.min(100, Number(vol) || 50)) * 1.4;
      osc.type = 'sine';
      osc.frequency.setValueAtTime(baseFreq, t0);
      osc.frequency.exponentialRampToValueAtTime(baseFreq * 1.24, t0 + 0.045);
      gain.gain.setValueAtTime(0.001, t0);
      gain.gain.linearRampToValueAtTime(0.09, t0 + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0008, t0 + 0.072);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(t0);
      osc.stop(t0 + 0.08);
      osc.onended = () => { try { osc.disconnect(); gain.disconnect(); } catch (e) {} };
      scheduleAudioSuspend();
    });
  }
  window.macdesk.onSoundFeedback((ev) => { if (ev) playVolumePip(ev.volume); });
})();

'use strict';
(() => {
  const PAGE_TITLES = {
    overview: '概览与一键美化',
    dock: '程序坞 (Dock)',
    menubar: '顶部菜单栏',
    extras: '灵动岛与效率工具',
    aiquota: 'AI 额度监控与中转站',
    wallpapers: '高清动态壁纸',
    system: '系统微调与还原',
    ecosystem: '生态增强工具',
    about: '关于与软件更新',
  };

  let cfg = null;
  let sys = null;
  let toastTimer = null;
  let activeTabId = 'overview';
  let wallpapersInited = false;
  let wpBusy = false;
  const contentEl = document.getElementById('settings-content');
  const searchInput = document.getElementById('settings-search');
  const searchPane = document.getElementById('search-results-pane');
  const searchTitle = document.getElementById('search-results-title');
  const searchList = document.getElementById('search-results-list');

  function toast(msg) {
    const el = document.getElementById('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2400);
  }

  // Reusable inline 2-step confirmation for destructive buttons (avoids accidental clicks!)
  function bindTwoStepConfirm(btn, confirmLabel, onConfirm) {
    if (!btn) return;
    let timer = null;
    let origText = '';
    const reset = () => {
      clearTimeout(timer);
      timer = null;
      if (btn.dataset.armed === '1') {
        btn.dataset.armed = '';
        btn.classList.remove('armed-danger');
        if (origText) btn.textContent = origText;
      }
    };
    btn.addEventListener('blur', reset);
    btn.onclick = async (e) => {
      if (e) e.stopPropagation();
      if (btn.dataset.armed === '1') {
        reset();
        await onConfirm();
        return;
      }
      origText = btn.textContent;
      btn.dataset.armed = '1';
      btn.classList.add('armed-danger');
      btn.textContent = confirmLabel;
      clearTimeout(timer);
      timer = setTimeout(reset, 3500);
    };
  }

  function clearSettingsSearch() {
    if (searchInput && searchInput.value) searchInput.value = '';
    if (searchPane) searchPane.classList.remove('active');
    document.querySelectorAll('.tab-pane').forEach((p) => p.classList.toggle('active', p.id === 'tab-' + activeTabId));
    document.getElementById('page-title').textContent = PAGE_TITLES[activeTabId] || '';
  }

  function switchTab(id) {
    if (!PAGE_TITLES[id]) return;
    activeTabId = id;
    if (searchInput && searchInput.value) searchInput.value = '';
    if (searchPane) searchPane.classList.remove('active');
    document.querySelectorAll('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.tab === id));
    document.querySelectorAll('.tab-pane').forEach((p) => p.classList.toggle('active', p.id === 'tab-' + id));
    document.getElementById('page-title').textContent = PAGE_TITLES[id] || '';
    if (contentEl) contentEl.scrollTop = 0;
    if (id === 'overview') { refreshHealth(); refreshLogs(); }
    if (id === 'wallpapers') {
      if (!wallpapersInited) initWallpapers();
      refreshLiveWallpapers();
    }
    if (id === 'ecosystem') loadEcosystem();
    if (id === 'dock') renderPins();
    if (id === 'aiquota') { refreshAiDiagnostics(); renderRelayList(); }
    if (id === 'about') { refreshAboutInfo(); refreshUpdateState(); }
    if (id === 'system') refreshSystem(false);
  }

  document.querySelectorAll('.nav-item').forEach((b) => {
    b.onclick = () => switchTab(b.dataset.tab);
  });

  // Live Settings Quick Search across all 7 tabs
  if (searchInput && searchPane && searchList) {
    searchInput.addEventListener('input', () => {
      const q = searchInput.value.trim().toLowerCase();
      if (!q) {
        clearSettingsSearch();
        return;
      }
      document.querySelectorAll('.tab-pane').forEach((p) => p.classList.remove('active'));
      searchPane.classList.add('active');
      document.getElementById('page-title').textContent = '搜索设置';
      const hits = [];
      for (const tabId of Object.keys(PAGE_TITLES)) {
        const pane = document.getElementById('tab-' + tabId);
        if (!pane) continue;
        pane.querySelectorAll('.row').forEach((row) => {
          const titleEl = row.querySelector('.row-info strong');
          const descEl = row.querySelector('.row-info span');
          if (!titleEl) return;
          const title = titleEl.textContent.trim();
          const desc = descEl ? descEl.textContent.trim() : '';
          if (`${title} ${desc} ${PAGE_TITLES[tabId]}`.toLowerCase().includes(q)) {
            hits.push({ tabId, tabName: PAGE_TITLES[tabId], title, desc, row });
          }
        });
      }
      searchTitle.textContent = `找到 ${hits.length} 项匹配设置`;
      searchList.innerHTML = '';
      if (!hits.length) {
        searchList.innerHTML = '<div class="row"><div class="row-info"><span>未找到相关设置项，可尝试其他关键词（如 灵动岛、任务栏、快捷键、农历、内存）</span></div></div>';
        return;
      }
      for (const h of hits.slice(0, 30)) {
        const item = document.createElement('div');
        item.className = 'sr-row';
        const info = document.createElement('div');
        info.className = 'row-info';
        const st = document.createElement('strong');
        st.textContent = h.title;
        const sp = document.createElement('span');
        sp.textContent = h.desc;
        info.append(st, sp);
        const tag = document.createElement('span');
        tag.className = 'sr-tag';
        tag.textContent = h.tabName;
        item.append(info, tag);
        item.onclick = () => {
          switchTab(h.tabId);
          requestAnimationFrame(() => {
            h.row.scrollIntoView({ behavior: 'smooth', block: 'center' });
            h.row.classList.remove('flash-hit');
            void h.row.offsetWidth;
            h.row.classList.add('flash-hit');
          });
        };
        searchList.appendChild(item);
      }
    });
  }

  const GITHUB_REPO_URL = 'https://github.com/ibi6/macdesk';
  const GITHUB_RELEASES_URL = 'https://github.com/ibi6/macdesk/releases/latest';
  const GITHUB_ISSUES_URL = 'https://github.com/ibi6/macdesk/issues';

  // Topbar, Traffic lights & Sidebar actions
  document.getElementById('tl-close').onclick = () => window.macdesk.winControl('close');
  document.getElementById('tl-min').onclick = () => window.macdesk.winControl('minimize');
  document.getElementById('tl-max').onclick = () => window.macdesk.winControl('maximize');
  document.getElementById('btn-launchpad').onclick = () => window.macdesk.openLaunchpad();
  document.getElementById('btn-relaunch').onclick = () => window.macdesk.relaunch();
  bindTwoStepConfirm(document.getElementById('btn-quit'), '确认退出', () => window.macdesk.quit());

  // Live Health & Memory Diagnostics Card
  function renderHealth(h) {
    if (!h) return;
    const verEl = document.getElementById('about-version');
    if (verEl && h.version) verEl.textContent = 'v' + h.version;
    const mem = h.memory || {};
    const setTxt = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
    setTxt('hm-total', typeof mem.totalElectronMB === 'number' ? `${mem.totalElectronMB.toFixed(1)} MB` : '-- MB');
    setTxt('hm-browser', typeof mem.browserMB === 'number' ? `${mem.browserMB.toFixed(1)} MB` : '-- MB');
    setTxt('hm-renderer', typeof mem.rendererMB === 'number' ? `${mem.rendererMB.toFixed(1)} MB` : '-- MB');
    setTxt('hm-wins', typeof h.windowCount === 'number' ? `${h.visibleWindowCount || 0} / ${h.windowCount}` : '--');
    const badges = document.getElementById('health-badges');
    if (badges) {
      badges.querySelectorAll('[data-h]').forEach((b) => {
        b.classList.toggle('on', Boolean(h[b.dataset.h]));
      });
    }
  }
  async function refreshHealth() {
    try {
      const h = await window.macdesk.getHealth();
      renderHealth(h);
    } catch (e) {}
  }

  const openGitHub = (url) => window.macdesk.openExternal(url || GITHUB_REPO_URL);
  const bindClick = (id, fn) => { const el = document.getElementById(id); if (el) el.onclick = fn; };
  bindClick('btn-github-side', () => openGitHub(GITHUB_REPO_URL));
  bindClick('btn-github-url', () => openGitHub(GITHUB_REPO_URL));
  bindClick('btn-github-open', () => openGitHub(GITHUB_REPO_URL));
  bindClick('btn-github-releases', () => {
    switchTab('about');
    triggerUpdateCheck();
  });
  let aboutInfoCache = null;
  let latestUpdateState = null;

  bindClick('btn-github-issues', () => openGitHub(GITHUB_ISSUES_URL));
  bindClick('btn-about-github', () => openGitHub(GITHUB_REPO_URL));
  bindClick('btn-about-issues', () => openGitHub(GITHUB_ISSUES_URL));
  bindClick('btn-upd-web', () => openGitHub((latestUpdateState && latestUpdateState.releaseUrl) || GITHUB_RELEASES_URL));

  // ---------- About, Software Update & Diagnostics ----------

  function fmtBytes(n) {
    const v = Number(n) || 0;
    if (v < 1024) return `${v} B`;
    if (v < 1048576) return `${(v / 1024).toFixed(1)} KB`;
    if (v < 1073741824) return `${(v / 1048576).toFixed(1)} MB`;
    return `${(v / 1073741824).toFixed(2)} GB`;
  }

  async function refreshAboutInfo() {
    if (typeof window.macdesk.getAboutInfo !== 'function') return;
    try {
      const info = await window.macdesk.getAboutInfo();
      if (!info) return;
      aboutInfoCache = info;
      const setT = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
      setT('about-hero-ver', 'v' + (info.version || '1.0.0'));
      setT('about-mode-badge', info.isPackaged ? '打包安装版' : '源码运行版');
      setT('env-electron', info.electron ? `v${info.electron}` : '--');
      setT('env-node', info.node ? `v${info.node}` : '--');
      setT('env-os', `${info.osRelease || 'Windows'} (${info.arch || 'x64'})`);
      setT('env-disp', `${info.display || '--'} / ${info.ramGB || '--'} GB`);
    } catch (e) {}
  }

  function renderUpdateState(st) {
    if (!st) return;
    latestUpdateState = st;
    const dot = document.getElementById('nav-update-dot');
    const titleEl = document.getElementById('upd-title');
    const subEl = document.getElementById('upd-sub');
    const badgeEl = document.getElementById('upd-badge');
    const boxEl = document.getElementById('upd-detail-box');
    const selAsset = document.getElementById('sel-upd-asset');
    const assetHint = document.getElementById('upd-asset-hint');
    const btnCheck = document.getElementById('btn-upd-check');
    const btnDl = document.getElementById('btn-upd-download');
    const btnCancel = document.getElementById('btn-upd-cancel');
    const btnInstall = document.getElementById('btn-upd-install');
    const btnReveal = document.getElementById('btn-upd-reveal');
    const btnSkip = document.getElementById('btn-upd-skip');
    const progWrap = document.getElementById('upd-prog-wrap');
    const progFill = document.getElementById('upd-prog-fill');
    const progLeft = document.getElementById('upd-prog-left');
    const progRight = document.getElementById('upd-prog-right');
    const shaEl = document.getElementById('upd-sha-line');
    const notesEl = document.getElementById('upd-notes');

    if (dot) dot.style.display = (st.status === 'available' || st.status === 'downloaded') ? '' : 'none';
    if (!titleEl) return;

    const checkedTxt = st.checkedAtMs
      ? `上次检查 ${new Date(st.checkedAtMs).toLocaleTimeString('zh-CN', { hour12: false })}`
      : '';

    if (btnCheck) {
      btnCheck.disabled = st.status === 'checking' || st.status === 'downloading';
      btnCheck.textContent = st.status === 'checking' ? '检查中…' : '检查更新';
    }

    if (st.status === 'idle') {
      titleEl.textContent = `当前版本 v${st.currentVersion}`;
      subEl.textContent = '点击右侧「检查更新」从 GitHub Releases 获取最新版本与下载包';
      badgeEl.textContent = '待检查';
      badgeEl.className = 'relay-tag';
    } else if (st.status === 'checking') {
      titleEl.textContent = '正在连接 GitHub Releases 检查更新…';
      subEl.textContent = '正在比对最新正式版版本号与安装包资产';
      badgeEl.textContent = '检查中';
      badgeEl.className = 'relay-tag';
    } else if (st.status === 'up-to-date') {
      titleEl.textContent = `当前已是最新版本 (v${st.currentVersion})`;
      subEl.textContent = [checkedTxt, st.latestVersion ? `线上最新 v${st.latestVersion}` : ''].filter(Boolean).join(' | ');
      badgeEl.textContent = '已是最新';
      badgeEl.className = 'relay-tag ok';
    } else if (st.status === 'available') {
      titleEl.textContent = `发现新版本 v${st.latestVersion}（当前 v${st.currentVersion}）`;
      subEl.textContent = [st.publishedAt ? `发布于 ${st.publishedAt.slice(0, 10)}` : '', checkedTxt].filter(Boolean).join(' | ');
      badgeEl.textContent = '可更新';
      badgeEl.className = 'relay-tag ok';
    } else if (st.status === 'downloading') {
      titleEl.textContent = `正在下载 MacDesk v${st.latestVersion || st.currentVersion}…`;
      subEl.textContent = st.selectedAssetName || '正在流式写入安装包并实时计算校验值';
      badgeEl.textContent = `${(st.progress && st.progress.percent) || 0}%`;
      badgeEl.className = 'relay-tag';
    } else if (st.status === 'downloaded') {
      titleEl.textContent = `v${st.latestVersion || st.currentVersion} 下载完成，随时可安装`;
      subEl.textContent = st.downloadedFile || '';
      badgeEl.textContent = '已就绪';
      badgeEl.className = 'relay-tag ok';
    } else if (st.status === 'error') {
      titleEl.textContent = '更新检查或下载失败';
      subEl.textContent = st.error || '请检查网络连接或配置下方镜像加速前缀后重试';
      badgeEl.textContent = '异常';
      badgeEl.className = 'relay-tag low';
    }

    const assets = Array.isArray(st.assets) ? st.assets : [];
    const showBox = Boolean(assets.length || st.status === 'downloading' || st.status === 'downloaded' || st.notes);
    if (boxEl) boxEl.classList.toggle('open', showBox);

    if (selAsset && assets.length) {
      const prevVal = selAsset.value;
      const optSig = assets.map((a) => `${a.name}:${a.size}`).join('|');
      if (selAsset._sig !== optSig) {
        selAsset._sig = optSig;
        selAsset.innerHTML = assets.map((a) => {
          const sz = a.size ? ` (${fmtBytes(a.size)})` : '';
          return `<option value="${a.name.replace(/"/g, '&quot;')}">${a.label}${sz}</option>`;
        }).join('');
      }
      if (st.selectedAssetName && assets.some((a) => a.name === st.selectedAssetName)) {
        selAsset.value = st.selectedAssetName;
      } else if (prevVal && assets.some((a) => a.name === prevVal)) {
        selAsset.value = prevVal;
      }
      selAsset.style.display = '';
      selAsset.disabled = st.status === 'downloading';
      const curAsset = assets.find((a) => a.name === selAsset.value) || assets[0];
      if (assetHint) assetHint.textContent = curAsset ? curAsset.name : '';
    } else if (selAsset) {
      selAsset.style.display = 'none';
      if (assetHint) assetHint.textContent = '';
    }

    const isDl = st.status === 'downloading';
    const isDone = st.status === 'downloaded';
    if (btnDl) {
      btnDl.style.display = (!isDl && !isDone && assets.length > 0) ? '' : 'none';
      btnDl.textContent = st.status === 'up-to-date' ? '重新下载当前版' : '立即下载';
    }
    if (btnCancel) btnCancel.style.display = isDl ? '' : 'none';
    if (btnInstall) {
      btnInstall.style.display = isDone ? '' : 'none';
      btnInstall.textContent = st.downloadedAssetKind === 'portable' ? '定位便携版压缩包' : '立即安装并退出';
    }
    if (btnReveal) btnReveal.style.display = isDone ? '' : 'none';
    if (btnSkip) btnSkip.style.display = (st.status === 'available' && st.latestVersion) ? '' : 'none';

    if (progWrap) {
      progWrap.classList.toggle('show', isDl || isDone);
      const p = st.progress || {};
      const pct = Math.max(0, Math.min(100, Number(p.percent) || 0));
      if (progFill) progFill.style.width = `${pct}%`;
      if (progLeft) {
        if (isDone) {
          progLeft.textContent = `已完成 ${fmtBytes(p.receivedBytes || p.totalBytes)}`;
        } else {
          const speed = p.speedBps ? `${fmtBytes(p.speedBps)}/s` : '计算速率…';
          const eta = p.etaSec > 0 ? `剩余约 ${p.etaSec}s` : '';
          progLeft.textContent = [`${fmtBytes(p.receivedBytes)} / ${p.totalBytes ? fmtBytes(p.totalBytes) : '--'}`, speed, eta].filter(Boolean).join(' | ');
        }
      }
      if (progRight) progRight.textContent = `${pct.toFixed(pct >= 100 ? 0 : 1)}%`;
    }

    if (shaEl) {
      if (isDone && st.downloadedSha256) {
        const tag = st.sha256Verified === true ? '（已与官方校验值一致 ✓）' : '';
        shaEl.textContent = `SHA-256: ${st.downloadedSha256} ${tag}`;
        shaEl.style.display = '';
      } else {
        shaEl.style.display = 'none';
      }
    }

    if (notesEl) {
      if (st.notes) {
        notesEl.textContent = st.notes;
        notesEl.style.display = '';
      } else {
        notesEl.style.display = 'none';
      }
    }
  }

  async function refreshUpdateState() {
    if (typeof window.macdesk.updateGetState !== 'function') return;
    try {
      const st = await window.macdesk.updateGetState();
      if (st) renderUpdateState(st);
    } catch (e) {}
  }

  async function triggerUpdateCheck() {
    if (typeof window.macdesk.updateCheck !== 'function') return;
    const mirror = (document.getElementById('inp-upd-mirror') && document.getElementById('inp-upd-mirror').value.trim()) || '';
    const st = await window.macdesk.updateCheck({ silent: false, mirror });
    if (st) renderUpdateState(st);
  }

  bindClick('btn-upd-check', () => triggerUpdateCheck());
  bindClick('btn-upd-download', async () => {
    const sel = document.getElementById('sel-upd-asset');
    const assetName = sel ? sel.value : '';
    const mirror = (document.getElementById('inp-upd-mirror') && document.getElementById('inp-upd-mirror').value.trim()) || '';
    const st = await window.macdesk.updateDownload({ assetName, mirror });
    if (st) renderUpdateState(st);
  });
  bindClick('btn-upd-cancel', async () => {
    await window.macdesk.updateCancel();
    toast('已取消下载并清理临时文件');
  });
  bindClick('btn-upd-install', async () => {
    const res = await window.macdesk.updateInstall();
    if (res && !res.ok && res.error) toast(res.error);
  });
  bindClick('btn-upd-reveal', () => {
    if (latestUpdateState && latestUpdateState.downloadedFile) {
      window.macdesk.showInFolder(latestUpdateState.downloadedFile);
    }
  });
  bindClick('btn-upd-skip', async () => {
    if (!latestUpdateState || !latestUpdateState.latestVersion) return;
    await window.macdesk.updateSkip(latestUpdateState.latestVersion);
    toast(`已跳过 v${latestUpdateState.latestVersion} 的自动更新提醒`);
    const dot = document.getElementById('nav-update-dot');
    if (dot) dot.style.display = 'none';
  });
  bindClick('btn-upd-save-mirror', async () => {
    const inp = document.getElementById('inp-upd-mirror');
    const val = (inp && inp.value || '').trim();
    if (val && !/^https?:\/\//i.test(val)) {
      toast('镜像前缀需以 https:// 或 http:// 开头');
      return;
    }
    await window.macdesk.setConfig('updates.mirror', val);
    toast(val ? '已保存下载加速镜像前缀' : '已切换为 GitHub 官方直连');
  });
  bindClick('btn-about-copy-env', async () => {
    if (!aboutInfoCache) await refreshAboutInfo();
    const i = aboutInfoCache || {};
    const txt = [
      `MacDesk: v${i.version || '1.0.0'} (${i.isPackaged ? 'Packaged' : 'Dev'})`,
      `Electron: ${i.electron || '--'} | Node: ${i.node || '--'} | Chrome: ${i.chrome || '--'}`,
      `OS: ${i.osRelease || 'Windows'} (${i.arch || 'x64'}) | CPUs: ${i.cpus || '--'} | RAM: ${i.ramGB || '--'} GB`,
      `Display: ${i.display || '--'}`,
    ].join('\n');
    const ok = await copyTextFallback(txt);
    toast(ok ? '已复制系统环境信息到剪贴板' : '复制失败');
  });
  bindClick('btn-about-diag', async () => {
    const btn = document.getElementById('btn-about-diag');
    if (btn) { btn.disabled = true; btn.textContent = '导出中…'; }
    try {
      const res = await window.macdesk.exportDiagnostics();
      if (res && res.ok) toast('诊断报告已导出（已自动隐藏密钥）');
      else if (res && res.error) toast('导出失败：' + res.error);
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '导出诊断报告…'; }
    }
  });
  bindClick('btn-about-userdata', () => window.macdesk.openUserDataDir());
  bindClick('btn-about-logdir', () => window.macdesk.openLogsDir());
  bindClick('btn-about-downloads', () => window.macdesk.openDownloadsDir());
  if (typeof window.macdesk.onUpdateState === 'function') {
    window.macdesk.onUpdateState(renderUpdateState);
  }
  refreshUpdateState();
  bindClick('btn-github-copy', async () => {
    try {
      await navigator.clipboard.writeText(GITHUB_REPO_URL);
      toast('已复制 GitHub 地址：' + GITHUB_REPO_URL);
    } catch (e) {
      toast(GITHUB_REPO_URL);
    }
  });
  bindClick('btn-health-refresh', async () => {
    await refreshHealth();
    toast('运行状态与内存数据已刷新');
  });
  let trimBusy = false;
  bindClick('btn-health-trim', async () => {
    if (trimBusy || typeof window.macdesk.trimMemoryNow !== 'function') return;
    trimBusy = true;
    const btn = document.getElementById('btn-health-trim');
    if (btn) { btn.disabled = true; btn.textContent = '释放中…'; }
    try {
      const res = await window.macdesk.trimMemoryNow();
      if (res && res.health) renderHealth(res.health);
      if (res && typeof res.beforeMB === 'number' && typeof res.afterMB === 'number') {
        const diff = Math.max(0, Math.round((res.beforeMB - res.afterMB) * 10) / 10);
        const reaped = Number(res.reapedWindows) || 0;
        const reapedTxt = reaped > 0 ? `，回收 ${reaped} 个闲置浮窗` : '';
        toast(diff > 0.2 ? `已完成空闲内存释放${reapedTxt}，减少 ${diff} MB` : `已完成安全清理${reapedTxt}（当前 ${res.afterMB.toFixed(1)} MB）`);
      } else {
        toast('已完成安全内存释放');
      }
    } catch (e) {
      toast('内存清理失败，请重试');
    } finally {
      trimBusy = false;
      if (btn) { btn.disabled = false; btn.textContent = '释放空闲内存'; }
    }
  });
  refreshHealth();

  // Built-in Diagnostic Log Viewer
  let logFilterLevel = 'all';
  let lastLogLines = [];
  function formatLogBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }
  async function refreshLogs() {
    if (typeof window.macdesk.getLogs !== 'function') return;
    try {
      const res = await window.macdesk.getLogs({ limit: 240, level: logFilterLevel });
      if (!res) return;
      lastLogLines = Array.isArray(res.lines) ? res.lines : [];
      const pathEl = document.getElementById('log-file-path');
      if (pathEl) pathEl.textContent = res.file || res.dir || '日志未初始化';
      const sizeEl = document.getElementById('log-size-badge');
      if (sizeEl) sizeEl.textContent = formatLogBytes(res.totalBytes || res.sizeBytes || 0);
      const warnEl = document.getElementById('log-warn-badge');
      if (warnEl) warnEl.textContent = `警告 ${res.warnCount || 0}`;
      const errEl = document.getElementById('log-err-badge');
      if (errEl) errEl.textContent = `错误 ${res.errorCount || 0}`;
      const dbgChk = document.getElementById('chk-log-debug');
      if (dbgChk) dbgChk.checked = Boolean(res.debug);
      const viewer = document.getElementById('log-viewer');
      if (viewer) {
        viewer.textContent = lastLogLines.length
          ? lastLogLines.join('\n')
          : (logFilterLevel === 'all' ? '暂无日志记录' : '当前筛选级别下暂无日志记录');
        viewer.scrollTop = viewer.scrollHeight;
      }
    } catch (e) {}
  }
  const segLogLevel = document.getElementById('seg-log-level');
  if (segLogLevel) {
    segLogLevel.querySelectorAll('button').forEach((btn) => {
      btn.onclick = () => {
        logFilterLevel = btn.dataset.val || 'all';
        segLogLevel.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b === btn));
        refreshLogs();
      };
    });
  }
  const chkLogDebug = document.getElementById('chk-log-debug');
  if (chkLogDebug) {
    chkLogDebug.onchange = async () => {
      if (typeof window.macdesk.setLogDebug === 'function') {
        await window.macdesk.setLogDebug(chkLogDebug.checked);
        toast(chkLogDebug.checked ? '已开启详细调试日志' : '已关闭详细调试日志');
        refreshLogs();
      }
    };
  }
  bindClick('btn-log-refresh', async () => {
    await refreshLogs();
    toast('运行日志已刷新');
  });
  bindClick('btn-log-copy', async () => {
    const txt = lastLogLines.join('\n');
    if (!txt) { toast('当前没有可复制的日志'); return; }
    try {
      await navigator.clipboard.writeText(txt);
      toast(`已复制 ${lastLogLines.length} 行日志到剪贴板`);
    } catch (e) {
      toast('复制失败，请直接打开日志目录查看');
    }
  });
  bindClick('btn-log-dir', async () => {
    if (typeof window.macdesk.openLogsDir === 'function') {
      const r = await window.macdesk.openLogsDir();
      if (!r || !r.ok) toast('无法打开日志目录');
    }
  });
  bindTwoStepConfirm(document.getElementById('btn-log-clear'), '再点清空', async () => {
    if (typeof window.macdesk.clearLogs === 'function') {
      await window.macdesk.clearLogs();
      await refreshLogs();
      toast('运行日志已清空');
    }
  });
  refreshLogs();

  const doRestore = async () => {
    await window.macdesk.restoreOriginal();
    toast('已恢复 Windows 原始默认设置');
    await loadAll();
  };
  bindTwoStepConfirm(document.getElementById('btn-restore-top'), '再点确认', doRestore);
  bindTwoStepConfirm(document.getElementById('btn-restore-all'), '再点确认还原', doRestore);

  // Presets (guarded against double-click overlap + 2-step confirm on restore preset)
  let presetBusy = false;
  let restorePresetTimer = null;
  document.querySelectorAll('.preset').forEach((card) => {
    card.onclick = async () => {
      if (presetBusy) return;
      const p = card.dataset.preset;
      if (p === 'restore') {
        const btn = card.querySelector('button');
        if (card.dataset.armed !== '1') {
          card.dataset.armed = '1';
          if (btn) { btn.classList.add('armed-danger'); btn.textContent = '再次点击确认还原'; }
          clearTimeout(restorePresetTimer);
          restorePresetTimer = setTimeout(() => {
            card.dataset.armed = '';
            if (btn) { btn.classList.remove('armed-danger'); btn.textContent = '一键还原'; }
          }, 3500);
          return;
        }
        clearTimeout(restorePresetTimer);
        card.dataset.armed = '';
        if (btn) { btn.classList.remove('armed-danger'); btn.textContent = '一键还原'; }
      }
      presetBusy = true;
      try {
        if (p === 'restore') return await doRestore();
        await window.macdesk.applyPreset(p);
        if (p === 'immersive') {
          await generateAndApplyWallpaper('sequoia-twilight', true);
          toast('已应用「极致 macOS 沉浸方案」');
        } else {
          toast('已应用「均衡日常办公方案」');
        }
        await loadAll();
      } finally {
        presetBusy = false;
      }
    };
  });

  // Theme segmented control
  const segTheme = document.getElementById('seg-theme');
  segTheme.querySelectorAll('button').forEach((b) => {
    b.onclick = async () => {
      await window.macdesk.setConfig('theme', b.dataset.val);
      await loadAll();
    };
  });

  // Autostart & Native Shortcuts
  document.getElementById('chk-autostart').onchange = async (e) => {
    await window.macdesk.setLaunchAtLogin(e.target.checked);
    toast(e.target.checked ? '已开启随 Windows 登录自动启动' : '已关闭开机自启');
  };
  document.getElementById('btn-sc-desktop').onclick = async () => {
    const r = await window.macdesk.createShortcut('desktop');
    toast(r && r.ok ? '已在桌面创建 MacDesk 快捷方式' : '创建桌面快捷方式失败');
  };
  document.getElementById('btn-sc-start').onclick = async () => {
    const r = await window.macdesk.createShortcut('startmenu');
    toast(r && r.ok ? '已将 MacDesk 添加到开始菜单' : '添加到开始菜单失败');
  };

  // Win-key interception controls
  const segWinKey = document.getElementById('seg-winkey');
  segWinKey.querySelectorAll('button').forEach((b) => {
    b.onclick = async () => {
      await window.macdesk.setConfig('keys.winKeyAction', b.dataset.val);
      toast(b.dataset.val === 'none' ? '已恢复原版 Win 键开始菜单' : `单按 Win 键已接管为「${b.textContent}」`);
      await loadAll();
    };
  });
  document.getElementById('chk-key-wina').onchange = async (e) => {
    await window.macdesk.setConfig('keys.interceptWinA', e.target.checked);
    toast(e.target.checked ? '已接管 Win+A → 控制中心' : '已恢复原版 Win+A');
  };

  // Dock settings
  const bindToggle = (id, key) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.onchange = async (e) => {
      await window.macdesk.setConfig(key, e.target.checked);
    };
  };
  bindToggle('chk-dock-enabled', 'dock.enabled');
  bindToggle('chk-dock-bounce', 'dock.bounce');
  bindToggle('chk-dock-preview', 'dock.showPreview');
  bindToggle('chk-dock-tooltip', 'dock.showTooltip');
  const chkDockReserve = document.getElementById('chk-dock-reserve');
  bindToggle('chk-dock-adaptive', 'dock.adaptiveBackdrop');
  const segDockHideMode = document.getElementById('seg-dock-hidemode');
  const syncDockReserveRow = (mode, reserveOn = (chkDockReserve ? chkDockReserve.checked : true)) => {
    const row = document.getElementById('row-dock-reserve');
    const rowAd = document.getElementById('row-dock-adaptive');
    const desc = document.getElementById('desc-dock-reserve');
    const isNever = mode === 'never';
    if (row) row.style.opacity = isNever ? '1' : '0.48';
    if (rowAd) rowAd.style.opacity = (isNever && reserveOn) ? '1' : '0.48';
    if (desc) {
      desc.textContent = isNever
        ? '常驻显示时预留底部工作区，防止最大化窗口底部被 Dock 遮挡'
        : (mode === 'dodge'
          ? '「智能避让」无需预留底部工作区，最大化浏览器等应用将自动铺满至屏幕底边'
          : '「始终隐藏」模式下不预留工作区，鼠标碰到底边自动唤出');
    }
  };
  if (chkDockReserve) {
    chkDockReserve.addEventListener('change', async () => {
      await window.macdesk.setConfig('dock.reserve', chkDockReserve.checked);
      const activeBtn = segDockHideMode && segDockHideMode.querySelector('button.active');
      syncDockReserveRow((activeBtn && activeBtn.dataset.val) || 'never', chkDockReserve.checked);
    });
  }
  if (segDockHideMode) {
    segDockHideMode.querySelectorAll('button').forEach((b) => {
      b.onclick = async () => {
        const v = b.dataset.val;
        await window.macdesk.setConfig('dock.hideMode', v);
        segDockHideMode.querySelectorAll('button').forEach((n) => n.classList.toggle('active', n.dataset.val === v));
        syncDockReserveRow(v);
        const names = { never: '常驻显示（最大化自动全宽贴合）', dodge: '智能避让（窗口最大化自动隐藏）', always: '始终自动隐藏' };
        toast(`程序坞已切为「${names[v] || v}」`);
      };
    });
  }
  bindToggle('chk-dock-plate', 'dock.plate');
  bindToggle('chk-dock-running', 'dock.showRunning');
  bindToggle('chk-dock-settings', 'dock.showSettings');
  bindToggle('chk-dock-downloads', 'dock.showDownloads');

  const segDockHover = document.getElementById('seg-dock-hover');
  const syncMagRows = (style) => {
    const usesMag = style === 'wave' || style === 'pop';
    ['row-dock-magsize', 'row-dock-range', 'row-dock-speed'].forEach((rid) => {
      const r = document.getElementById(rid);
      if (r) r.style.opacity = usesMag ? '1' : '0.45';
    });
  };
  segDockHover.querySelectorAll('button').forEach((b) => {
    b.onclick = async () => {
      const v = b.dataset.val;
      const usesMag = v === 'wave' || v === 'pop';
      await window.macdesk.setConfig('dock.hoverStyle', v);
      await window.macdesk.setConfig('dock.magnify', usesMag);
      segDockHover.querySelectorAll('button').forEach((n) => n.classList.toggle('active', n.dataset.val === v));
      syncMagRows(v);
      toast(`悬停动效已切为「${b.textContent}」`);
    };
  });

  const paintRange = (el) => {
    if (!el) return;
    const min = Number(el.min) || 0;
    const max = Number(el.max) || 100;
    const pct = max > min ? ((Number(el.value) - min) / (max - min)) * 100 : 0;
    el.style.setProperty('--pct', Math.max(0, Math.min(100, pct)).toFixed(1) + '%');
  };
  const fmtSpeed = (v) => `${v} ${v <= 12 ? '柔和' : (v >= 25 ? '极速' : '均衡')}`;
  const bindRange = (id, valId, key, unit = 'px', fmt = null) => {
    const el = document.getElementById(id);
    const val = document.getElementById(valId);
    if (!el || !val) return;
    let t = null;
    el.oninput = () => {
      paintRange(el);
      val.textContent = fmt ? fmt(Number(el.value)) : (el.value + unit);
      clearTimeout(t);
      t = setTimeout(() => window.macdesk.setConfig(key, Number(el.value)), 50);
    };
  };
  bindRange('rng-dock-size', 'val-dock-size', 'dock.iconSize', 'px');
  bindRange('rng-dock-magsize', 'val-dock-magsize', 'dock.magnifySize', 'px');
  bindRange('rng-dock-range', 'val-dock-range', 'dock.magnifyRange', 'x', (v) => v.toFixed(2) + 'x');
  bindRange('rng-dock-speed', 'val-dock-speed', 'dock.magnifySpeed', '', fmtSpeed);
  bindRange('rng-dock-gap', 'val-dock-gap', 'dock.iconGap', 'px');
  bindRange('rng-dock-bottom', 'val-dock-bottom', 'dock.bottomOffset', 'px');
  bindRange('rng-dock-opacity', 'val-dock-opacity', 'dock.opacity', '%');

  document.getElementById('btn-dock-reset-feel').onclick = async () => {
    await window.macdesk.setConfig('dock.iconSize', 50);
    await window.macdesk.setConfig('dock.hoverStyle', 'wave');
    await window.macdesk.setConfig('dock.magnify', true);
    await window.macdesk.setConfig('dock.magnifySize', 84);
    await window.macdesk.setConfig('dock.magnifyRange', 1.95);
    await window.macdesk.setConfig('dock.magnifySpeed', 18);
    await window.macdesk.setConfig('dock.iconGap', 8);
    await window.macdesk.setConfig('dock.bottomOffset', 6);
    await window.macdesk.setConfig('dock.bounce', true);
    await window.macdesk.setConfig('dock.showPreview', true);
    await window.macdesk.setConfig('dock.showTooltip', true);
    toast('已恢复程序坞默认手感与动效');
    await loadAll(false);
  };

  // Menu bar & Notifications settings
  const BRAND_SVGS = {
    macdesk: '<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M6.5 3h11A3.5 3.5 0 0 1 21 6.5v11a3.5 3.5 0 0 1-3.5 3.5h-11A3.5 3.5 0 0 1 3 17.5v-11A3.5 3.5 0 0 1 6.5 3zm0 2A1.5 1.5 0 0 0 5 6.5v11A1.5 1.5 0 0 0 6.5 19h11a1.5 1.5 0 0 0 1.5-1.5v-11A1.5 1.5 0 0 0 17.5 5h-11zm1.8 10.6a1.1 1.1 0 0 1 1.1-1.1h5.2a1.1 1.1 0 1 1 0 2.2H9.4a1.1 1.1 0 0 1-1.1-1.1zM8 8.75a1.25 1.25 0 1 1 0 2.5 1.25 1.25 0 0 1 0-2.5zm4 0a1.25 1.25 0 1 1 0 2.5 1.25 1.25 0 0 1 0-2.5zm4 0a1.25 1.25 0 1 1 0 2.5 1.25 1.25 0 0 1 0-2.5z"/></svg>',
    sparkle: '<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2.2c.5 4.2 1.6 6.2 3.2 7.6 1.5 1.3 3.4 2 6.6 2.2-3.2.2-5.1.9-6.6 2.2-1.6 1.4-2.7 3.4-3.2 7.6-.5-4.2-1.6-6.2-3.2-7.6-1.5-1.3-3.4-2-6.6-2.2 3.2-.2 5.1-.9 6.6-2.2 1.6-1.4 2.7-3.4 3.2-7.6z"/></svg>',
    command: '<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M18 3a3 3 0 0 0-3 3v2H9V6a3 3 0 1 0-3 3h2v6H6a3 3 0 1 0 3 3v-2h6v2a3 3 0 1 0 3-3h-2V9h2a3 3 0 0 0 0-6zm-3 5h2a1 1 0 1 1-1-1v1zm-6 0V7a1 1 0 1 1-1 1h1zm0 8H8a1 1 0 1 1 1 1v-1zm6 0v1a1 1 0 1 1 1-1h-1zm-6-2V10h6v4H9z"/></svg>',
    classic: '<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M18.71 19.5c-.83 1.24-1.71 2.45-3.05 2.47-1.34.03-1.77-.79-3.29-.79-1.53 0-2 .77-3.27.82-1.31.05-2.3-1.32-3.14-2.53C4.25 17 2.94 12.45 4.7 9.39c.87-1.52 2.43-2.48 4.12-2.51 1.28-.02 2.5.87 3.29.87.78 0 2.26-1.07 3.81-.91.65.03 2.47.26 3.64 1.98-.09.06-2.17 1.28-2.15 3.81.03 3.02 2.65 4.03 2.68 4.04-.03.07-.42 1.44-1.38 2.83M15.97 6.33c.64-.78 1.08-1.86.96-2.94-.93.04-2.06.62-2.72 1.4-.58.68-1.1 1.78-.96 2.84 1.04.08 2.09-.52 2.72-1.3z"/></svg>',
  };
  const segBrandStyle = document.getElementById('seg-brand-style');
  segBrandStyle.querySelectorAll('button').forEach((b) => {
    b.onclick = async () => {
      await window.macdesk.setConfig('brandStyle', b.dataset.val);
      toast(b.dataset.val === 'classic' ? '已切换至苹果生态视觉与徽标风格' : '已切换至纯净原创视觉与徽标风格');
    };
  });
  const logoGrid = document.getElementById('logo-grid');
  logoGrid.querySelectorAll('.logo-opt').forEach((b) => {
    b.onclick = async () => {
      const val = b.dataset.logo;
      if (val === 'custom' && !(cfg && cfg.menubar && cfg.menubar.customLogo)) {
        const res = await window.macdesk.pickMenuBarLogo();
        if (res && res.ok) toast('已应用自定义左上角徽标');
        else if (res && res.error) toast(res.error);
        return;
      }
      await window.macdesk.setConfig('menubar.logoStyle', val);
      const names = { macdesk: '原创徽标', sparkle: '极简星芒', command: '指令结 ⌘', classic: '经典果标', custom: '自定义徽标' };
      toast('顶栏徽标已切换为：' + (names[val] || val));
    };
  });
  document.getElementById('btn-mb-pick-logo').onclick = async () => {
    const res = await window.macdesk.pickMenuBarLogo();
    if (res && res.ok) toast('已上传并应用自定义左上角徽标');
    else if (res && res.error) toast(res.error);
  };
  document.getElementById('btn-mb-clear-logo').onclick = async () => {
    await window.macdesk.clearMenuBarLogo();
    toast('已清除自定义徽标');
  };
  bindToggle('chk-mb-logo-mono', 'menubar.customLogoMono');

  bindToggle('chk-mb-enabled', 'menubar.enabled');
  bindToggle('chk-mb-blur', 'menubar.blur');
  bindToggle('chk-mb-reserve', 'menubar.reserve');
  bindToggle('chk-mb-adaptive', 'menubar.adaptiveBackdrop');
  bindToggle('chk-mb-stats', 'menubar.showStats');
  bindToggle('chk-mb-net', 'menubar.showNetSpeed');
  bindToggle('chk-mb-battery', 'menubar.showBattery');
  bindToggle('chk-mb-date', 'menubar.showDate');
  bindToggle('chk-mb-week', 'menubar.showWeek');
  bindToggle('chk-mb-24h', 'menubar.hour24');
  bindToggle('chk-mb-sec', 'menubar.showSeconds');
  bindToggle('chk-cal-lunar', 'calendar.showLunar');
  bindToggle('chk-notif-enabled', 'notifications.enabled');
  bindToggle('chk-notif-island', 'notifications.islandAlert');
  bindToggle('chk-notif-suppress-toast', 'notifications.suppressNativeToast');
  bindToggle('chk-notif-dnd', 'notifications.dnd');
  bindToggle('chk-upd-auto', 'updates.autoCheck');

  // AI Quota independent component controls
  bindToggle('chk-aiq-enabled', 'aiQuota.enabled');
  bindToggle('chk-aiq-menubar', 'aiQuota.showInMenuBar');
  bindToggle('chk-isl-ai-alert', 'aiQuota.lowAlert');

  // Dynamic Island, Desktop Widgets, Hot Corners & OSD
  bindToggle('chk-isl-enabled', 'island.enabled');
  bindToggle('chk-isl-osd', 'island.takeoverOsd');
  bindToggle('chk-isl-collapse-all', 'island.collapseWhenAllOff');
  bindToggle('chk-isl-notif-badge', 'island.notifBadge');
  bindToggle('chk-isl-imp-enabled', 'island.importantDot.enabled');
  bindToggle('chk-lp-hide-names', 'launchpad.hideAppNames');

  const ISLAND_MOD_DEFS = [
    { id: 'media',   name: '音乐',     desc: '媒体封面、实时声波与播放进度控制', defaultEnabled: true, defaultDisplay: 'compact' },
    { id: 'timer',   name: '计时',     desc: '番茄专注与休息倒计时（排在音乐前时优先显示）', defaultEnabled: true, defaultDisplay: 'compact' },
    { id: 'notif',   name: '通知',     desc: 'Windows 实时通知列表与麦克风/摄像头隐私指示', defaultEnabled: true, defaultDisplay: 'compact' },
    { id: 'shelf',   name: '暂存架',   desc: '拖入文件中转与最近下载速取卡片', defaultEnabled: true, defaultDisplay: 'expanded' },
    { id: 'note',    name: '速记',     desc: '自动保存的随手备忘录', defaultEnabled: true, defaultDisplay: 'expanded' },
    { id: 'quick',   name: '快捷操作', desc: '切换屏幕、取色、常亮、夜览与系统遥测', defaultEnabled: true, defaultDisplay: 'expanded' },
  ];
  const ISLAND_QA_DEFS = [
    { id: 'screenSwitch', label: '切换屏幕' },
    { id: 'pad', label: '启动台' },
    { id: 'color', label: '屏幕取色' },
    { id: 'awake', label: '屏幕常亮' },
    { id: 'ns', label: '护眼夜览' },
    { id: 'dnd', label: '勿扰模式' },
    { id: 'desk', label: '桌面图标' },
    { id: 'theme', label: '切换外观' },
    { id: 'lock', label: '锁定屏幕' },
  ];
  const IMP_PRESET_APPS = ['微信', 'QQ', '飞书', '钉钉', '企业微信', 'Teams', 'Outlook', 'Slack', 'Telegram', 'Discord'];

  function normalizedIslandFromCfg() {
    const raw = (cfg && cfg.island) || {};
    const allModIds = ISLAND_MOD_DEFS.map((m) => m.id);
    const order = [];
    for (const id of Array.isArray(raw.order) ? raw.order : []) {
      if (allModIds.includes(id) && !order.includes(id)) order.push(id);
    }
    for (const id of allModIds) if (!order.includes(id)) order.push(id);
    const rawMods = raw.modules || {};
    const modules = {};
    for (const d of ISLAND_MOD_DEFS) {
      const m = rawMods[d.id] || {};
      modules[d.id] = {
        enabled: typeof m.enabled === 'boolean' ? m.enabled : d.defaultEnabled,
        display: m.display === 'compact' || m.display === 'expanded' ? m.display : d.defaultDisplay,
      };
    }
    const allQaIds = ISLAND_QA_DEFS.map((q) => q.id);
    const qaRaw = raw.quickActions || {};
    const qaOrder = [];
    for (const id of Array.isArray(qaRaw.order) ? qaRaw.order : []) {
      if (allQaIds.includes(id) && !qaOrder.includes(id)) qaOrder.push(id);
    }
    for (const id of allQaIds) if (!qaOrder.includes(id)) qaOrder.push(id);
    const qaHidden = Array.isArray(qaRaw.hidden) ? qaRaw.hidden.filter((id) => allQaIds.includes(id)) : [];
    const impRaw = raw.importantDot || {};
    const impApps = Array.isArray(impRaw.apps) ? impRaw.apps.map((s) => String(s || '').trim()).filter(Boolean) : ['微信', 'QQ'];
    const aiRaw = raw.ai || {};
    const rawAiSrc = String(aiRaw.source || '').trim().toLowerCase();
    const aiSource = (rawAiSrc === 'auto' || rawAiSrc === 'claude-code' || rawAiSrc === 'codex') ? rawAiSrc : 'auto';
    return {
      order,
      modules,
      ai: {
        source: aiSource,
        statusFile: aiRaw.statusFile || '',
        codexRoot: aiRaw.codexRoot || '',
        lowAlert: aiRaw.lowAlert !== false,
        lowThreshold: Number(aiRaw.lowThreshold ?? 20) || 20,
      },
      importantDot: { enabled: Boolean(impRaw.enabled), apps: impApps },
      quickActions: { order: qaOrder, hidden: qaHidden },
    };
  }

  let lastIslModSig = '';
  function renderIslandModules() {
    const box = document.getElementById('island-module-list');
    if (!box) return;
    const isl = normalizedIslandFromCfg();
    const sig = JSON.stringify([isl.order, isl.modules]);
    if (sig === lastIslModSig) return;
    lastIslModSig = sig;
    box.innerHTML = '';

    const defMap = Object.fromEntries(ISLAND_MOD_DEFS.map((d) => [d.id, d]));
    isl.order.forEach((id, idx) => {
      const def = defMap[id];
      const st = isl.modules[id];
      const row = document.createElement('div');
      row.className = 'isl-mod-row' + (st.enabled ? '' : ' is-off');
      row.innerHTML = `
        <div class="isl-mod-info">
          <strong></strong>
          <span></span>
        </div>
        <div class="isl-mod-ctrls">
          <select class="mac-select" data-act="disp">
            <option value="compact">允许在小岛上显示</option>
            <option value="expanded">仅展开时显示</option>
          </select>
          <div class="pin-actions">
            <button title="提高优先级（上移）" data-act="up">↑</button>
            <button title="降低优先级（下移）" data-act="down">↓</button>
          </div>
          <label class="mac-switch"><input type="checkbox" data-act="toggle" /><span class="slider"></span></label>
        </div>`;
      row.querySelector('.isl-mod-info strong').textContent = def.name;
      row.querySelector('.isl-mod-info span').textContent = def.desc;
      const sel = row.querySelector('[data-act="disp"]');
      sel.value = st.display;
      sel.disabled = !st.enabled;
      sel.onchange = async () => {
        await window.macdesk.setConfig(`island.modules.${id}.display`, sel.value);
      };
      const upBtn = row.querySelector('[data-act="up"]');
      const downBtn = row.querySelector('[data-act="down"]');
      upBtn.disabled = idx === 0;
      downBtn.disabled = idx === isl.order.length - 1;
      upBtn.onclick = async () => {
        if (idx <= 0) return;
        const next = [...isl.order];
        [next[idx - 1], next[idx]] = [next[idx], next[idx - 1]];
        await window.macdesk.setConfig('island.order', next);
      };
      downBtn.onclick = async () => {
        if (idx >= isl.order.length - 1) return;
        const next = [...isl.order];
        [next[idx], next[idx + 1]] = [next[idx + 1], next[idx]];
        await window.macdesk.setConfig('island.order', next);
      };
      const chk = row.querySelector('[data-act="toggle"]');
      chk.checked = st.enabled;
      chk.onchange = async () => {
        const nextVal = chk.checked;
        try {
          await window.macdesk.setConfig(`island.modules.${id}.enabled`, nextVal);
        } catch (e) {
          chk.checked = !nextVal;
          toast('保存开关状态失败，已回滚');
        }
      };
      box.appendChild(row);
    });
  }

  let lastImpAppsSig = '';
  function renderImportantAppChips() {
    const wrap = document.getElementById('isl-imp-chips');
    const rowEl = document.getElementById('row-isl-imp-apps');
    if (!wrap) return;
    const isl = normalizedIslandFromCfg();
    if (rowEl) rowEl.style.opacity = isl.importantDot.enabled ? '1' : '0.55';
    const selected = isl.importantDot.apps;
    const sig = JSON.stringify([isl.importantDot.enabled, selected]);
    if (sig === lastImpAppsSig) return;
    lastImpAppsSig = sig;
    wrap.innerHTML = '';

    const selectedSet = new Set(selected);
    const customApps = selected.filter((a) => !IMP_PRESET_APPS.includes(a));
    for (const appName of IMP_PRESET_APPS) {
      const chip = document.createElement('button');
      chip.className = 'app-chip' + (selectedSet.has(appName) ? ' on' : '');
      chip.textContent = appName;
      chip.onclick = async () => {
        const next = selectedSet.has(appName)
          ? selected.filter((x) => x !== appName)
          : [...selected, appName];
        await window.macdesk.setConfig('island.importantDot.apps', next);
      };
      wrap.appendChild(chip);
    }
    for (const appName of customApps) {
      const chip = document.createElement('button');
      chip.className = 'app-chip on';
      chip.innerHTML = '<span></span><span class="chip-x">✕</span>';
      chip.querySelector('span').textContent = appName;
      chip.title = '点击移除';
      chip.onclick = async () => {
        const next = selected.filter((x) => x !== appName);
        await window.macdesk.setConfig('island.importantDot.apps', next);
      };
      wrap.appendChild(chip);
    }
  }

  let lastQaSig = '';
  function renderIslandQuickActions() {
    const box = document.getElementById('island-quick-list');
    if (!box) return;
    const isl = normalizedIslandFromCfg();
    const sig = JSON.stringify(isl.quickActions);
    if (sig === lastQaSig) return;
    lastQaSig = sig;
    box.innerHTML = '';

    const labelMap = Object.fromEntries(ISLAND_QA_DEFS.map((q) => [q.id, q.label]));
    const hiddenSet = new Set(isl.quickActions.hidden);
    isl.quickActions.order.forEach((id, idx) => {
      const isHidden = hiddenSet.has(id);
      const item = document.createElement('div');
      item.className = 'qa-row' + (isHidden ? ' is-hidden' : '');
      item.innerHTML = `
        <label class="qa-row-left"><input type="checkbox" /><span></span></label>
        <div class="qa-row-btns">
          <button title="前移" data-act="up">↑</button>
          <button title="后移" data-act="down">↓</button>
        </div>`;
      item.querySelector('span').textContent = labelMap[id] || id;
      const chk = item.querySelector('input');
      chk.checked = !isHidden;
      chk.onchange = async () => {
        const nextHidden = chk.checked
          ? isl.quickActions.hidden.filter((x) => x !== id)
          : [...new Set([...isl.quickActions.hidden, id])];
        await window.macdesk.setConfig('island.quickActions.hidden', nextHidden);
      };
      const upBtn = item.querySelector('[data-act="up"]');
      const downBtn = item.querySelector('[data-act="down"]');
      upBtn.disabled = idx === 0;
      downBtn.disabled = idx === isl.quickActions.order.length - 1;
      upBtn.onclick = async () => {
        if (idx <= 0) return;
        const next = [...isl.quickActions.order];
        [next[idx - 1], next[idx]] = [next[idx], next[idx - 1]];
        await window.macdesk.setConfig('island.quickActions.order', next);
      };
      downBtn.onclick = async () => {
        if (idx >= isl.quickActions.order.length - 1) return;
        const next = [...isl.quickActions.order];
        [next[idx], next[idx + 1]] = [next[idx + 1], next[idx]];
        await window.macdesk.setConfig('island.quickActions.order', next);
      };
      box.appendChild(item);
    });
  }

  async function copyTextFallback(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      try { await navigator.clipboard.writeText(text); return true; } catch (e) {}
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return Boolean(ok);
    } catch (e) {
      return false;
    }
  }

  let aiDiagBusy = false;
  async function refreshAiDiagnostics() {
    if (typeof window.macdesk.aiQuotaDiagnose !== 'function') return;
    try {
      const d = await window.macdesk.aiQuotaDiagnose();
      if (!d) return;
      const tee = d.claudeTee || {};
      const claudeDesc = document.getElementById('isl-ai-claude-desc');
      const btnInst = document.getElementById('btn-isl-ai-install');
      const btnUninst = document.getElementById('btn-isl-ai-uninstall');
      const btnRest = document.getElementById('btn-isl-ai-restore');
      if (claudeDesc) {
        if (tee.conflict) {
          claudeDesc.textContent = `状态冲突：${tee.conflictReason || 'settings.json 已被外部修改'}（原状态栏：${tee.originalSummary || '无'}）`;
        } else if (tee.installed) {
          claudeDesc.textContent = `已无损接入（原状态栏：${tee.originalSummary || '无'}）— 实时镜像写入 ~/.claude/macdesk-statusline.json`;
        } else if (!tee.nodeAvailable) {
          claudeDesc.textContent = '未检测到 Node.js 环境，暂无法启用无损 tee 包装脚本';
        } else {
          claudeDesc.textContent = `未接入（当前 Claude 状态栏：${tee.currentSummary || '无'}）— 点击一键无损接入不会覆盖原状态栏`;
        }
      }
      if (btnInst) {
        btnInst.textContent = tee.installed ? '刷新包装脚本' : '一键无损接入';
        btnInst.classList.toggle('primary', !tee.installed);
      }
      if (btnUninst) btnUninst.style.display = tee.installed ? '' : 'none';
      if (btnRest) btnRest.style.display = (tee.conflict && tee.hasBackup) ? '' : 'none';

      const fileDesc = document.getElementById('isl-ai-file-desc');
      if (fileDesc) {
        if (!d.enabled) {
          fileDesc.textContent = 'AI 额度模块当前已关闭（0 文件读取 / 0 定时轮询）';
        } else if (d.hasData) {
          const ts = d.updatedAtMs ? new Date(d.updatedAtMs).toLocaleTimeString('zh-CN', { hour12: false }) : '--';
          const shortFile = d.filePath ? d.filePath.split(/[\\/]/).pop() : '';
          fileDesc.textContent = `当前来源：${d.activeSourceLabel}（${d.compactText}）| 更新 ${ts}${shortFile ? ` | 文件 ${shortFile}` : ''}`;
        } else {
          const reason = (d.diagnostics && d.diagnostics.message) ? d.diagnostics.message : '暂无可用额度数据';
          fileDesc.textContent = `暂无数据：${reason}`;
        }
      }
    } catch (e) {}
  }

  const selAiSource = document.getElementById('sel-isl-ai-source');
  if (selAiSource) {
    selAiSource.onchange = async () => {
      const val = selAiSource.value || 'auto';
      await window.macdesk.setConfig('aiQuota.source', val);
      const labels = { auto: '自动检测（Claude + Codex）', codex: 'Codex CLI', 'claude-code': 'Claude Code' };
      toast(`AI 额度来源已切换为：${labels[val] || val}`);
      refreshAiDiagnostics();
    };
  }
  const selAiThr = document.getElementById('sel-isl-ai-thr');
  if (selAiThr) {
    selAiThr.onchange = async () => {
      await window.macdesk.setConfig('aiQuota.lowThreshold', Number(selAiThr.value) || 20);
      toast(`AI 额度低额提醒阈值已设为 ≤ ${selAiThr.value}%`);
    };
  }
  const segAiqMode = document.getElementById('seg-aiq-mode');
  if (segAiqMode) {
    segAiqMode.querySelectorAll('button').forEach((b) => {
      b.onclick = async () => {
        const useUsed = b.dataset.val !== 'rem';
        await window.macdesk.setConfig('aiQuota.showUsedPct', useUsed);
        segAiqMode.querySelectorAll('button').forEach((x) => x.classList.toggle('active', x === b));
      };
    });
  }
  const inpAiqBudget = document.getElementById('inp-aiq-budget');
  if (inpAiqBudget) {
    inpAiqBudget.onchange = async () => {
      const v = Math.max(0, Number(inpAiqBudget.value) || 0);
      inpAiqBudget.value = v ? String(v) : '';
      await window.macdesk.setConfig('aiQuota.dailyBudgetUsd', v);
      toast(v > 0 ? `Claude 每日预算已设为 $${v}` : '已关闭每日预算对比');
    };
  }
  const selAiqRefresh = document.getElementById('sel-aiq-refresh');
  if (selAiqRefresh) {
    selAiqRefresh.onchange = async () => {
      const sec = Math.max(30, Math.min(300, Number(selAiqRefresh.value) || 60));
      await window.macdesk.setConfig('aiQuota.refreshSec', sec);
      toast(`中转站自动刷新间隔已设为 ${sec} 秒`);
    };
  }
  bindClick('btn-aiq-open-pop', () => {
    if (typeof window.macdesk.toggleAiQuotaPop === 'function') window.macdesk.toggleAiQuotaPop();
  });
  bindClick('btn-aiq-add-widget', async () => {
    await window.macdesk.widgetsAdd({ type: 'ai-quota', size: 'wide', title: 'AI 额度监控' });
    toast('已将「AI 额度监控」添加到桌面小组件');
  });

  // Relay Stations CRUD (New API / One API / OpenAI Billing)
  let editingRelayId = null;
  let lastRelaySnapshots = new Map();
  const relayForm = document.getElementById('aiq-relay-form');
  const rfName = document.getElementById('rf-name');
  const rfType = document.getElementById('rf-type');
  const rfUrl = document.getElementById('rf-url');
  const rfToken = document.getElementById('rf-token');
  const rfUid = document.getElementById('rf-uid');
  const rfCurrency = document.getElementById('rf-currency');
  const rfThreshold = document.getElementById('rf-threshold');
  const rfMenuBar = document.getElementById('rf-menubar');
  const rfMsg = document.getElementById('rf-test-msg');

  function getConfiguredRelays() {
    return (cfg && cfg.aiQuota && Array.isArray(cfg.aiQuota.relays)) ? cfg.aiQuota.relays : [];
  }
  function setRfMsg(text, kind = '') {
    if (!rfMsg) return;
    rfMsg.textContent = text;
    rfMsg.className = 'rf-msg' + (kind ? ' ' + kind : '');
  }
  function openRelayForm(station = null) {
    if (!relayForm) return;
    editingRelayId = station ? station.id : null;
    rfName.value = station ? (station.name || '') : '';
    rfType.value = station ? (station.type || 'new-api-key') : 'new-api-key';
    rfUrl.value = station ? (station.baseUrl || '') : '';
    rfToken.value = station ? (station.token || '') : '';
    rfUid.value = station ? (station.userId || '') : '';
    rfCurrency.value = station ? (station.currency || '¥') : '¥';
    rfThreshold.value = station ? String(station.lowThreshold ?? 5) : '5';
    rfMenuBar.checked = station ? (station.showInMenuBar !== false) : true;
    setRfMsg('填好后建议先点「测试连接」验证余额接口');
    relayForm.classList.add('open');
    rfName.focus();
  }
  function closeRelayForm() {
    editingRelayId = null;
    if (relayForm) relayForm.classList.remove('open');
  }
  function readRelayDraft() {
    return {
      id: editingRelayId || ('relay-' + Date.now() + '-' + Math.floor(Math.random() * 999)),
      name: (rfName.value || '').trim(),
      type: rfType.value || 'new-api-key',
      baseUrl: (rfUrl.value || '').trim(),
      token: (rfToken.value || '').trim(),
      userId: (rfUid.value || '').trim(),
      currency: rfCurrency.value === '$' ? '$' : '¥',
      lowThreshold: Math.max(0, Number(rfThreshold.value) || 0),
      showInMenuBar: Boolean(rfMenuBar.checked),
      enabled: true,
    };
  }
  function renderRelayList() {
    const box = document.getElementById('aiq-relay-list');
    if (!box) return;
    const list = getConfiguredRelays();
    if (!list.length) {
      box.innerHTML = '<div class="relay-list-empty">尚未添加中转站，点击右上角「+ 添加中转站」接入 New API / One API 实时余额</div>';
      return;
    }
    box.innerHTML = '';
    const typeLabel = (t) => (t === 'one-api' ? 'One API' : (t === 'openai-billing' ? 'OpenAI' : 'New API'));
    for (const r of list) {
      const live = lastRelaySnapshots.get(r.id);
      const row = document.createElement('div');
      row.className = 'relay-row';
      const statusHtml = live
        ? (live.status === 'ok'
          ? `<span class="relay-tag ${live.isLow ? 'low' : 'ok'}">${live.formattedBalance}</span>`
          : (live.status === 'error' ? `<span class="relay-tag low">查询失败</span>` : ''))
        : '';
      row.innerHTML = `
        <div class="relay-row-info">
          <div class="relay-row-top">
            <strong></strong>
            <span class="relay-tag">${typeLabel(r.type)}</span>
            ${statusHtml}
            ${r.showInMenuBar !== false ? '<span class="relay-tag">顶栏</span>' : ''}
          </div>
          <div class="relay-row-sub"></div>
        </div>
        <div class="relay-row-acts">
          <button class="btn" data-act="test">测试</button>
          <button class="btn" data-act="edit">编辑</button>
          <button class="btn danger" data-act="del">删除</button>
        </div>`;
      row.querySelector('.relay-row-top strong').textContent = r.name || '未命名站点';
      const subParts = [r.baseUrl || '', `预警 <${r.currency || '¥'}${r.lowThreshold ?? 5}`];
      if (live && live.status === 'error' && live.errorMsg) subParts.push(live.errorMsg);
      row.querySelector('.relay-row-sub').textContent = subParts.filter(Boolean).join(' | ');
      row.querySelector('[data-act="test"]').onclick = async (e) => {
        const b = e.currentTarget;
        b.disabled = true;
        b.textContent = '测试中…';
        try {
          const res = await window.macdesk.aiQuotaTestRelay(r);
          if (res) lastRelaySnapshots.set(r.id, res);
          renderRelayList();
          toast(res && res.status === 'ok' ? `${r.name} 连接成功：余额 ${res.formattedBalance}` : `${r.name} 查询失败：${(res && res.errorMsg) || '网络异常'}`);
        } finally {
          b.disabled = false;
          b.textContent = '测试';
        }
      };
      row.querySelector('[data-act="edit"]').onclick = () => openRelayForm(r);
      row.querySelector('[data-act="del"]').onclick = async () => {
        const next = getConfiguredRelays().filter((x) => x.id !== r.id);
        await window.macdesk.setConfig('aiQuota.relays', next);
        lastRelaySnapshots.delete(r.id);
        renderRelayList();
        toast(`已移除中转站「${r.name}」`);
      };
      box.appendChild(row);
    }
  }
  bindClick('btn-relay-new', () => openRelayForm(null));
  bindClick('btn-rf-cancel', () => closeRelayForm());
  bindClick('btn-rf-test', async () => {
    const draft = readRelayDraft();
    if (!draft.baseUrl || !draft.token) {
      setRfMsg('请先填写站点地址与 API Key / Token', 'err');
      return;
    }
    const btn = document.getElementById('btn-rf-test');
    if (btn) { btn.disabled = true; btn.textContent = '测试中…'; }
    setRfMsg('正在请求中转站余额接口…');
    try {
      const res = await window.macdesk.aiQuotaTestRelay(draft);
      if (res && res.status === 'ok') {
        setRfMsg(`连接成功！当前余额 ${res.formattedBalance}（已用 ${res.formattedUsed} / 总额 ${res.formattedTotal}）`, 'ok');
      } else {
        setRfMsg(`查询失败：${(res && res.errorMsg) || '请检查地址、Key 或用户 ID'}`, 'err');
      }
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '测试连接'; }
    }
  });
  bindClick('btn-rf-save', async () => {
    const draft = readRelayDraft();
    if (!draft.name) { setRfMsg('请填写站点名称（例如 6688 / wetoken）', 'err'); return; }
    if (!draft.baseUrl || !/^https?:\/\//i.test(draft.baseUrl)) { setRfMsg('站点地址需以 https:// 或 http:// 开头', 'err'); return; }
    if (!draft.token) { setRfMsg('请填写 API Key 或系统访问令牌', 'err'); return; }
    const cur = [...getConfiguredRelays()];
    const idx = cur.findIndex((x) => x.id === draft.id);
    if (idx >= 0) cur[idx] = draft;
    else cur.push(draft);
    await window.macdesk.setConfig('aiQuota.relays', cur);
    closeRelayForm();
    renderRelayList();
    toast(`已保存中转站「${draft.name}」，正在刷新余额…`);
    const snap = await window.macdesk.aiQuotaRefresh();
    if (snap && snap.providers && Array.isArray(snap.providers.relays)) {
      for (const r of snap.providers.relays) lastRelaySnapshots.set(r.id, r);
      renderRelayList();
    }
  });
  bindClick('btn-aiq-refresh-all', async () => {
    const btn = document.getElementById('btn-aiq-refresh-all');
    if (btn) { btn.disabled = true; btn.textContent = '刷新中…'; }
    try {
      const snap = await window.macdesk.aiQuotaRefresh();
      if (snap && snap.providers && Array.isArray(snap.providers.relays)) {
        for (const r of snap.providers.relays) lastRelaySnapshots.set(r.id, r);
      }
      renderRelayList();
      await refreshAiDiagnostics();
      toast('已刷新全部 AI 额度与中转站余额');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '刷新全部'; }
    }
  });
  bindClick('btn-isl-ai-install', async () => {
    if (aiDiagBusy || typeof window.macdesk.aiQuotaClaudeInstall !== 'function') return;
    aiDiagBusy = true;
    const btn = document.getElementById('btn-isl-ai-install');
    if (btn) btn.disabled = true;
    try {
      const res = await window.macdesk.aiQuotaClaudeInstall();
      if (res && res.ok) {
        toast('已无损接入 Claude Code（原有状态栏已自动保留并备份）');
      } else {
        toast((res && res.error) || 'Claude Code 接入失败');
      }
      await refreshAiDiagnostics();
    } finally {
      aiDiagBusy = false;
      if (btn) btn.disabled = false;
    }
  });
  bindClick('btn-isl-ai-uninstall', async () => {
    if (aiDiagBusy || typeof window.macdesk.aiQuotaClaudeUninstall !== 'function') return;
    aiDiagBusy = true;
    const btn = document.getElementById('btn-isl-ai-uninstall');
    if (btn) btn.disabled = true;
    try {
      const res = await window.macdesk.aiQuotaClaudeUninstall();
      if (res && res.ok) {
        toast(res.restoredOriginal ? '已卸载 MacDesk 包装并还原原状态栏配置' : '已卸载 Claude Code 包装脚本');
      } else {
        toast((res && res.error) || '卸载失败');
      }
      await refreshAiDiagnostics();
    } finally {
      aiDiagBusy = false;
      if (btn) btn.disabled = false;
    }
  });
  bindClick('btn-isl-ai-restore', async () => {
    if (aiDiagBusy || typeof window.macdesk.aiQuotaClaudeRestore !== 'function') return;
    aiDiagBusy = true;
    const btn = document.getElementById('btn-isl-ai-restore');
    if (btn) btn.disabled = true;
    try {
      const res = await window.macdesk.aiQuotaClaudeRestore();
      toast(res && res.ok ? '已恢复原始 Claude Code statusLine 配置' : ((res && res.error) || '恢复失败'));
      await refreshAiDiagnostics();
    } finally {
      aiDiagBusy = false;
      if (btn) btn.disabled = false;
    }
  });
  bindClick('btn-isl-ai-pick', async () => {
    const res = await window.macdesk.aiQuotaPickFile();
    if (res && res.ok) {
      toast('已选择 Claude Code 状态栏 JSON 文件');
      refreshAiDiagnostics();
    }
  });
  bindClick('btn-isl-ai-copy', async () => {
    try {
      const info = await window.macdesk.aiQuotaGetSetup();
      if (info && info.snippet) {
        const ok = await copyTextFallback(info.snippet);
        toast(ok ? '已复制 Claude Code statusLine 包装配置片段' : `复制失败，目标文件：${info.targetPath}`);
      }
    } catch (e) {
      toast('复制失败，请使用上方「一键无损接入」');
    }
  });
  bindClick('btn-isl-ai-refresh', async () => {
    if (aiDiagBusy) return;
    aiDiagBusy = true;
    const btn = document.getElementById('btn-isl-ai-refresh');
    if (btn) { btn.disabled = true; btn.textContent = '刷新中…'; }
    try {
      const snap = await window.macdesk.aiQuotaRefresh();
      await refreshAiDiagnostics();
      if (snap && snap.status === 'disabled') {
        toast('请先在上方开启「AI 额度」模块开关');
      } else if (snap && snap.hasData) {
        toast(`已刷新（${snap.sourceLabel}）：${snap.compactText}`);
      } else {
        toast((snap && snap.diagnostics && snap.diagnostics.message) || '暂无数据');
      }
    } finally {
      aiDiagBusy = false;
      if (btn) { btn.disabled = false; btn.textContent = '立即刷新'; }
    }
  });
  const addImpApp = async () => {
    const inp = document.getElementById('inp-isl-imp-app');
    const val = (inp && inp.value || '').trim();
    if (!val) return;
    const isl = normalizedIslandFromCfg();
    if (!isl.importantDot.apps.includes(val)) {
      await window.macdesk.setConfig('island.importantDot.apps', [...isl.importantDot.apps, val]);
    }
    inp.value = '';
  };
  bindClick('btn-isl-imp-add', addImpApp);
  const inpImpApp = document.getElementById('inp-isl-imp-app');
  if (inpImpApp) {
    inpImpApp.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter') addImpApp();
    });
  }
  bindClick('btn-isl-screen-test', () => window.macdesk.runCommand('display-switch'));
  const segIslPl = document.getElementById('seg-isl-placement');
  segIslPl.querySelectorAll('button').forEach((b) => {
    b.onclick = async () => {
      await window.macdesk.setConfig('island.placement', b.dataset.val);
      const names = { split: '分翼悬浮（零冲突）', below: '顶栏下方悬浮', notch: 'MacBook 无缝刘海' };
      toast('灵动岛已切为：' + (names[b.dataset.val] || b.dataset.val));
    };
  });
  document.getElementById('btn-isl-demo').onclick = () => window.macdesk.islandDemoActivity();
  bindToggle('chk-w-enabled', 'widgets.enabled');
  document.getElementById('btn-w-gallery').onclick = () => window.macdesk.widgetsOpenGallery();
  bindToggle('chk-hc-enabled', 'hotCorners.enabled');
  bindToggle('chk-osd-enabled', 'osd.enabled');
  document.getElementById('chk-osd-native').onchange = async (e) => {
    await window.macdesk.setConfig('osd.replaceNative', e.target.checked);
    toast(e.target.checked ? '已接管并隐藏 Windows 原生黑框音量弹窗' : '已恢复 Windows 原生音量弹窗');
  };
  bindToggle('chk-osd-pip', 'osd.soundFeedback');
  document.getElementById('btn-demo-vol').onclick = () => window.macdesk.osdDemoVolume();
  const selOsdStep = document.getElementById('sel-osd-step');
  if (selOsdStep) {
    selOsdStep.onchange = async () => {
      await window.macdesk.setConfig('osd.volumeStep', Number(selOsdStep.value) || 2);
      toast(`键盘音量步进已设为 ${selOsdStep.value}%`);
    };
  }
  const selLpHk = document.getElementById('sel-lp-hotkey');
  if (selLpHk) {
    selLpHk.onchange = async () => {
      await window.macdesk.setConfig('launchpad.hotkey', selLpHk.value);
      toast(selLpHk.value === 'none' ? '已关闭启动台快捷键' : `启动台快捷键已设为 ${selLpHk.value.replace('Control', 'Ctrl')}`);
    };
  }
  document.getElementById('btn-w-reset-pos').onclick = async () => {
    await window.macdesk.widgetsResetPos();
    toast('桌面小组件已复位到右上角');
  };
  document.getElementById('btn-open-switcher').onclick = () => window.macdesk.toggleSwitcher();
  {
    const openStage = () => window.macdesk.toggleStageWall();
    const b1 = document.getElementById('btn-open-stage');
    const b2 = document.getElementById('btn-open-stage-2');
    if (b1) b1.onclick = openStage;
    if (b2) b2.onclick = openStage;
    const chkSwEn = document.getElementById('chk-sw-enabled');
    if (chkSwEn) chkSwEn.onchange = () => window.macdesk.setConfig('stageWall.enabled', chkSwEn.checked);
    const chkSwBar = document.getElementById('chk-sw-menubar');
    if (chkSwBar) chkSwBar.onchange = () => window.macdesk.setConfig('stageWall.showInMenuBar', chkSwBar.checked);
    const chkSwPx = document.getElementById('chk-sw-proxy-bar');
    if (chkSwPx) chkSwPx.onchange = () => window.macdesk.setConfig('stageWall.showProxyInMenuBar', chkSwPx.checked);
    const selSwHk = document.getElementById('sel-sw-hotkey');
    if (selSwHk) {
      selSwHk.onchange = async () => {
        await window.macdesk.setConfig('stageWall.hotkey', selSwHk.value);
        toast(selSwHk.value === 'none' ? '已关闭空间指挥台快捷键' : `空间指挥台快捷键已设为 ${selSwHk.value.replace('Control', 'Ctrl')}`);
      };
    }
    const selSwCols = document.getElementById('sel-sw-cols');
    if (selSwCols) {
      selSwCols.onchange = () => window.macdesk.setConfig('stageWall.columns', Number(selSwCols.value) || 3);
    }
    const segSwMode = document.getElementById('seg-sw-mode');
    if (segSwMode) {
      segSwMode.querySelectorAll('button').forEach((btn) => {
        btn.onclick = async () => {
          segSwMode.querySelectorAll('button').forEach((x) => x.classList.toggle('active', x.dataset.val === btn.dataset.val));
          await window.macdesk.setConfig('stageWall.defaultMode', btn.dataset.val);
        };
      });
    }
    const inpPxUrl = document.getElementById('inp-sw-proxy-url');
    const inpPxSec = document.getElementById('inp-sw-proxy-secret');
    const btnPxTest = document.getElementById('btn-sw-proxy-test');
    if (inpPxUrl) {
      inpPxUrl.onchange = () => window.macdesk.setConfig('stageWall.proxyControllerUrl', inpPxUrl.value.trim());
    }
    if (inpPxSec) {
      inpPxSec.onchange = () => window.macdesk.setConfig('stageWall.proxySecret', inpPxSec.value.trim());
    }
    if (btnPxTest) {
      btnPxTest.onclick = async () => {
        if (inpPxUrl) await window.macdesk.setConfig('stageWall.proxyControllerUrl', inpPxUrl.value.trim());
        if (inpPxSec) await window.macdesk.setConfig('stageWall.proxySecret', inpPxSec.value.trim());
        const st = await window.macdesk.proxyGetState(true);
        if (st && st.running) {
          const d = st.delayMs != null ? ` · ${st.delayMs}ms` : '';
          const n = st.node ? ` (${st.node})` : '';
          toast(`已连接代理：${st.modeLabel || st.mode}${d}${n}`);
        } else {
          toast('未检测到运行中的 Clash / FlClash / Mihomo 或系统代理');
        }
      };
    }
  }
  document.getElementById('btn-open-color').onclick = () => window.macdesk.startColorPicker();
  document.getElementById('btn-open-timer').onclick = () => window.macdesk.toggleTimer();
  document.getElementById('btn-toggle-awake').onclick = async () => {
    const on = await window.macdesk.toggleKeepAwake();
    toast(on ? '已开启屏幕常亮防休眠' : '已关闭屏幕常亮');
  };
  document.getElementById('chk-ns-enabled').onchange = async (e) => {
    const w = Number(document.getElementById('rng-ns-warmth').value) || 45;
    await window.macdesk.setNightShift(e.target.checked, w);
    toast(e.target.checked ? `已开启护眼夜览 (${w}%)` : '已关闭护眼夜览');
  };
  {
    const rng = document.getElementById('rng-ns-warmth');
    const val = document.getElementById('val-ns-warmth');
    let nsT = null;
    rng.oninput = () => {
      paintRange(rng);
      val.textContent = rng.value + '%';
      clearTimeout(nsT);
      nsT = setTimeout(() => {
        const on = document.getElementById('chk-ns-enabled').checked;
        window.macdesk.setNightShift(on, Number(rng.value));
      }, 40);
    };
  }
  bindToggle('chk-ns-auto', 'nightShift.autoSchedule');
  document.getElementById('chk-wp-dynamic').onchange = async (e) => {
    const want = e.target.checked;
    try {
      if (want) {
        toast('正在准备日夜高清壁纸…');
        const sw = Math.min(2560, Math.max(1920, Math.round(window.screen.width * (window.devicePixelRatio || 1))));
        const sh = Math.min(1440, Math.max(1080, Math.round(window.screen.height * (window.devicePixelRatio || 1))));
        // Pre-save both day & night PNGs with apply=false so screen never flashes the wrong wallpaper!
        for (const id of ['sonoma-horizon', 'sequoia-twilight']) {
          const { dataUrl } = await window.MacDeskWallpapers.renderToDataUrlAsync(id, sw, sh);
          await window.macdesk.saveAndApplyWallpaper(id, dataUrl, false);
        }
      }
      await window.macdesk.setConfig('dynamicWallpaper.enabled', want);
      toast(want ? '已开启日夜动态壁纸与主题切换' : '已关闭动态壁纸切换');
    } catch (err) {
      e.target.checked = !want;
      toast('动态壁纸准备失败，请重试');
    }
  };

  const HC_OPTIONS = [
    ['none', '关闭（无动作）'],
    ['launchpad', '启动台 (Launchpad)'],
    ['stagewall', '空间指挥台 (多窗实时墙)'],
    ['desktop', '显示桌面 (Win+D)'],
    ['taskview', '任务视图 (Win+Tab)'],
    ['controlcenter', '控制中心'],
    ['lock', '锁定屏幕'],
  ];
  const HC_MAP = [
    ['sel-hc-tl', 'hotCorners.topLeft'],
    ['sel-hc-tr', 'hotCorners.topRight'],
    ['sel-hc-bl', 'hotCorners.bottomLeft'],
    ['sel-hc-br', 'hotCorners.bottomRight'],
  ];
  for (const [id, key] of HC_MAP) {
    const sel = document.getElementById(id);
    sel.innerHTML = HC_OPTIONS.map(([v, l]) => `<option value="${v}">${l}</option>`).join('');
    sel.onchange = () => window.macdesk.setConfig(key, sel.value);
  }

  // System tweaks
  const segTaskbar = document.getElementById('seg-taskbar');
  segTaskbar.querySelectorAll('button').forEach((b) => {
    b.onclick = async () => {
      await window.macdesk.setTaskbarMode(b.dataset.val);
      toast('已更新 Windows 任务栏模式');
      await loadAll();
    };
  });
  document.getElementById('chk-sys-hideicons').onchange = async (e) => {
    await window.macdesk.setDesktopIcons(!e.target.checked);
    toast(e.target.checked ? '已隐藏桌面图标（纯净桌面）' : '已显示桌面图标');
  };
  document.getElementById('chk-sys-dark').onchange = async (e) => {
    await window.macdesk.setDarkMode(e.target.checked);
    toast(e.target.checked ? '已切换 Windows 深色模式' : '已切换 Windows 浅色模式');
    await loadAll();
  };
  document.getElementById('chk-sys-trans').onchange = async (e) => {
    await window.macdesk.setTransparency(e.target.checked);
    toast(e.target.checked ? '已开启 Windows 透明效果' : '已关闭 Windows 透明效果');
  };
  document.getElementById('btn-clear-cache').onclick = async () => {
    await window.macdesk.clearIconCache();
    toast('图标缓存已清除并正在刷新');
  };
  document.getElementById('btn-export-cfg').onclick = async () => {
    const res = await window.macdesk.exportConfig();
    if (res && res.ok) toast('已导出配置到 ' + res.path);
  };
  document.getElementById('btn-import-cfg').onclick = async () => {
    const res = await window.macdesk.importConfig();
    if (res && res.ok) { toast('已导入配置并立即生效'); await loadAll(); renderPins(); }
    else if (res && res.error) toast('导入失败：' + res.error);
  };

  // Custom Desktop Widgets list inside Settings
  const WIDGET_META = {
    clock: { name: '模拟时钟', bg: 'linear-gradient(145deg,#475569,#1e293b)', svg: '<circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15.5 14"/>' },
    calendar: { name: '今日日历', bg: 'linear-gradient(145deg,#ff5e57,#d92d20)', svg: '<rect x="3" y="4" width="18" height="18" rx="2.5"/><line x1="3" y1="10" x2="21" y2="10"/>' },
    weather: { name: '实时天气', bg: 'linear-gradient(145deg,#38bdf8,#0284c7)', svg: '<path d="M17.5 19H7a5 5 0 0 1-.4-9.98 6 6 0 0 1 11.4 2.02A4 4 0 0 1 17.5 19Z"/>' },
    countdown: { name: '倒数日', bg: 'linear-gradient(145deg,#ff5e7e,#d91c5c)', svg: '<path d="M12 21s-7-4.35-9.2-8.4A5.5 5.5 0 0 1 12 6.5a5.5 5.5 0 0 1 9.2 6.1C19 16.65 12 21 12 21z"/>' },
    photo: { name: '桌面相框', bg: 'linear-gradient(145deg,#f59e0b,#ea580c)', svg: '<rect x="3" y="4" width="18" height="16" rx="2.5"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="M21 15l-5-5L5 20"/>' },
    stats: { name: '系统性能环', bg: 'linear-gradient(145deg,#34c759,#00994d)', svg: '<rect x="4" y="4" width="16" height="16" rx="2"/><rect x="9" y="9" width="6" height="6"/>' },
    'ai-quota': { name: 'AI 额度监控', bg: 'linear-gradient(145deg,#3b82f6,#6366f1)', svg: '<circle cx="12" cy="12" r="9"/><path d="M12 12l4-3"/><path d="M8.5 16.5a5 5 0 0 1 7 0"/>' },
    media: { name: '正在播放', bg: 'linear-gradient(145deg,#f43f5e,#9333ea)', svg: '<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>' },
    todo: { name: '待办清单', bg: 'linear-gradient(145deg,#38a8ff,#0066ff)', svg: '<polyline points="9 11 12 14 22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/>' },
    note: { name: '备忘录便签', bg: 'linear-gradient(145deg,#ffd60a,#f59e0b)', svg: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/>' },
  };

  function widgetDesc(it) {
    if (it.type === 'weather') return `城市：${it.city || '北京'} · 小方卡`;
    if (it.type === 'countdown') return `${it.title || '倒数日'} · 目标 ${it.targetDate || ''}`;
    if (it.type === 'photo') return `${it.title || '本地照片'} · ${it.size === 'wide' ? '宽幅 2×1' : '方形 1×1'}`;
    if (it.type === 'note') return `${it.title || '备忘录'} · ${(it.text || '').trim().slice(0, 18) || '空便签'}`;
    if (it.type === 'todo') return `${it.title || '今日待办'} · ${(it.todos || []).filter((t) => !t.done).length} 项未完成`;
    return it.size === 'sm' ? '小方卡 · 1×1' : '宽卡片 · 2×1';
  }

  function renderWidgetList(items) {
    const el = document.getElementById('widget-list');
    if (!el) return;
    if (!items || !items.length) {
      el.innerHTML = '<div class="row"><div class="row-info"><span>尚未添加小组件，点击上方「+ 添加小组件」即可从 9 款组件中自由组合</span></div></div>';
      return;
    }
    el.innerHTML = '';
    items.forEach((it, idx) => {
      const m = WIDGET_META[it.type] || { name: it.type, bg: '#64748b', svg: '' };
      const row = document.createElement('div');
      row.className = 'pin-item';
      row.innerHTML = `
        <span class="badge-ic" style="width:26px;height:26px;border-radius:7px;background:${m.bg}"><svg viewBox="0 0 24 24" style="fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round;">${m.svg}</svg></span>
        <div class="pin-name"><strong></strong><span></span></div>
        <div class="pin-actions">
          <button title="上移" data-act="up">↑</button>
          <button title="下移" data-act="down">↓</button>
          <button title="移除" data-act="del" style="color:var(--danger)">✕</button>
        </div>`;
      row.querySelector('.pin-name strong').textContent = it.title ? `${m.name} · ${it.title}` : m.name;
      row.querySelector('.pin-name span').textContent = widgetDesc(it);
      row.querySelector('[data-act="up"]').onclick = async () => { if (idx > 0) await window.macdesk.widgetsMoveItem(it.id, -1); };
      row.querySelector('[data-act="down"]').onclick = async () => { if (idx < items.length - 1) await window.macdesk.widgetsMoveItem(it.id, 1); };
      row.querySelector('[data-act="del"]').onclick = async () => { await window.macdesk.widgetsRemove(it.id); toast(`已移除「${m.name}」`); };
      el.appendChild(row);
    });
  }

  // Pin management + inline searchable installed-app picker + drag-reorder + rename + custom icon
  const pickerDrawer = document.getElementById('app-picker-drawer');
  const pickerSearch = document.getElementById('picker-search');
  const pickerGrid = document.getElementById('picker-grid');
  let pickerCatalog = [];
  let pickerIcons = new Map();
  let pickerReqSeq = 0;
  let pickerDebounce = null;
  let currentPins = [];

  function isAppPinned(appItem) {
    const norm = (s) => (s ? String(s).replace(/\//g, '\\').toLowerCase() : '');
    return currentPins.some((p) =>
      (appItem.appId && p.appId && p.appId === appItem.appId)
      || (appItem.path && p.path && norm(p.path) === norm(appItem.path))
    );
  }

  function closePickerDrawer() {
    pickerDrawer.classList.remove('open');
    pickerGrid.innerHTML = '';
    pickerIcons.clear();
  }

  async function renderPickerGrid() {
    const seq = ++pickerReqSeq;
    const q = (pickerSearch.value || '').trim().toLowerCase();
    const list = (q
      ? pickerCatalog.filter((a) => `${a.name || ''} ${a.path || ''}`.toLowerCase().includes(q))
      : pickerCatalog
    ).slice(0, 48);

    pickerGrid.innerHTML = '';
    if (!list.length) {
      pickerGrid.innerHTML = '<div style="grid-column:1/-1;padding:16px;text-align:center;font-size:12px;color:var(--text-secondary);">没有匹配的已安装应用</div>';
      return;
    }
    const keyBtns = new Map();
    for (const a of list) {
      const pinned = isAppPinned(a);
      const btn = document.createElement('button');
      btn.className = 'picker-app' + (pinned ? ' pinned' : '');
      const ic = a.iconKey ? pickerIcons.get(a.iconKey) : null;
      if (ic) {
        const im = document.createElement('img');
        im.src = ic; im.alt = '';
        btn.appendChild(im);
      } else {
        const fb = document.createElement('span');
        fb.className = 'p-fb';
        fb.textContent = (a.name || 'A').trim().charAt(0).toUpperCase();
        btn.appendChild(fb);
      }
      const nm = document.createElement('span');
      nm.className = 'p-nm';
      nm.textContent = a.name;
      const st = document.createElement('span');
      st.className = 'p-st';
      st.textContent = pinned ? '✓ 已固定' : '+ 固定';
      btn.append(nm, st);
      btn.onclick = async () => {
        if (isAppPinned(a)) {
          toast(`「${a.name}」已在程序坞中`);
          return;
        }
        const ok = await window.macdesk.dockPinApp(a);
        if (ok) {
          toast(`已固定 “${a.name}” 到程序坞`);
          await renderPins();
          renderPickerGrid();
        }
      };
      if (a.iconKey) {
        if (!keyBtns.has(a.iconKey)) keyBtns.set(a.iconKey, []);
        keyBtns.get(a.iconKey).push(btn);
      }
      pickerGrid.appendChild(btn);
    }

    // Fetch missing icons once and patch <img> in-place (cache misses as '' to stop re-fetch loops!)
    const needKeys = list.map((a) => a.iconKey).filter((k) => k && !pickerIcons.has(k));
    if (needKeys.length) {
      const batch = needKeys.slice(0, 24);
      window.macdesk.getIcons(batch).then((res) => {
        if (seq !== pickerReqSeq || !pickerDrawer.classList.contains('open') || !Array.isArray(res)) return;
        batch.forEach((k, i) => {
          const url = (res[i] && res[i].icon) ? res[i].icon : '';
          pickerIcons.set(k, url);
          if (!url) return;
          for (const btn of keyBtns.get(k) || []) {
            const first = btn.firstElementChild;
            if (first && first.classList.contains('p-fb')) {
              const im = document.createElement('img');
              im.alt = '';
              im.onerror = () => { im.onerror = null; im.replaceWith(first); };
              im.src = url;
              first.replaceWith(im);
            }
          }
        });
      }).catch(() => {});
    }
  }

  document.getElementById('btn-pick-app').onclick = async () => {
    const willOpen = !pickerDrawer.classList.contains('open');
    if (!willOpen) { closePickerDrawer(); return; }
    pickerDrawer.classList.add('open');
    pickerSearch.value = '';
    pickerGrid.innerHTML = '<div style="grid-column:1/-1;padding:16px;text-align:center;font-size:12px;color:var(--text-secondary);">正在加载已安装应用列表…</div>';
    pickerSearch.focus();
    if (!pickerCatalog.length) {
      try { pickerCatalog = (await window.macdesk.getCatalog(false)) || []; } catch (e) { pickerCatalog = []; }
    }
    renderPickerGrid();
  };
  document.getElementById('btn-picker-close').onclick = closePickerDrawer;
  pickerSearch.addEventListener('input', () => {
    clearTimeout(pickerDebounce);
    pickerDebounce = setTimeout(renderPickerGrid, 80);
  });

  document.getElementById('btn-add-pin').onclick = async () => {
    const added = await window.macdesk.dockPickFileToPin();
    if (added) { toast(`已固定 “${added.name}” 到程序坞`); await renderPins(); if (pickerDrawer.classList.contains('open')) renderPickerGrid(); }
  };
  document.getElementById('btn-scan-pins').onclick = async () => {
    const res = await window.macdesk.dockDiscoverPins();
    const n = (res && res.added) || 0;
    toast(n > 0 ? `已自动补充 ${n} 个常用软件到程序坞` : '本机常用软件均已在程序坞中');
    if (n > 0) { await renderPins(); if (pickerDrawer.classList.contains('open')) renderPickerGrid(); }
  };

  let dragRowId = null;
  async function renderPins() {
    const st = await window.macdesk.getDockState();
    const list = document.getElementById('pin-list');
    const pins = (st && st.pinned) || [];
    currentPins = pins;
    if (!pins.length) {
      list.innerHTML = '<div class="row"><div class="row-info"><span>暂无固定应用，点击上方「+ 从应用挑选」或直接拖拽程序到 Dock</span></div></div>';
      return;
    }
    list.innerHTML = '';
    pins.forEach((p, idx) => {
      const row = document.createElement('div');
      row.className = 'pin-item';
      row.draggable = true;
      row.dataset.id = p.id;
      const hasCustomIc = Boolean(p.customIcon);
      row.innerHTML = `
        <span class="pin-drag" title="按住上下拖拽排序">⋮⋮</span>
        ${p.icon ? `<img src="${p.icon}" alt=""/>` : '<span class="badge-ic" style="width:28px;height:28px;border-radius:7px;background:linear-gradient(145deg,#8e98a8,#636d7c)"><svg viewBox="0 0 24 24" style="fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round;"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/></svg></span>'}
        <div class="pin-name"><strong></strong><span></span></div>
        <div class="pin-actions">
          <button title="测试启动" data-act="run">▶</button>
          <button title="重命名" data-act="rename">✎</button>
          <button title="自定义图标" data-act="icon">图标</button>
          ${hasCustomIc ? '<button title="恢复默认图标" data-act="reset-icon">还原</button>' : ''}
          <button title="上移" data-act="up">↑</button>
          <button title="下移" data-act="down">↓</button>
          <button title="取消固定" data-act="del" style="color:var(--danger)">✕</button>
        </div>
      `;
      const nameBox = row.querySelector('.pin-name');
      const strongEl = nameBox.querySelector('strong');
      strongEl.textContent = p.name;
      nameBox.querySelector('span').textContent = p.path || p.uri || p.appId || '';

      // Drag & drop reorder right inside Settings list
      row.addEventListener('dragstart', (e) => {
        dragRowId = p.id;
        row.classList.add('dragging');
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', p.id);
      });
      row.addEventListener('dragend', () => {
        dragRowId = null;
        row.classList.remove('dragging');
        list.querySelectorAll('.drop-above,.drop-below').forEach((n) => n.classList.remove('drop-above', 'drop-below'));
      });
      row.addEventListener('dragover', (e) => {
        if (!dragRowId || dragRowId === p.id) return;
        e.preventDefault();
        const r = row.getBoundingClientRect();
        const after = e.clientY > r.top + r.height / 2;
        row.classList.toggle('drop-below', after);
        row.classList.toggle('drop-above', !after);
      });
      row.addEventListener('dragleave', () => row.classList.remove('drop-above', 'drop-below'));
      row.addEventListener('drop', async (e) => {
        row.classList.remove('drop-above', 'drop-below');
        if (!dragRowId || dragRowId === p.id) return;
        e.preventDefault();
        const ids = pins.map((x) => x.id);
        const from = ids.indexOf(dragRowId);
        const to = ids.indexOf(p.id);
        if (from >= 0 && to >= 0) {
          const r = row.getBoundingClientRect();
          const after = e.clientY > r.top + r.height / 2;
          ids.splice(from, 1);
          const target = from < to ? to - 1 : to;
          ids.splice(after ? target + 1 : target, 0, dragRowId);
          await window.macdesk.dockReorder(ids);
          renderPins();
        }
      });

      row.querySelector('[data-act="run"]').onclick = () => window.macdesk.launchApp(p);
      row.querySelector('[data-act="rename"]').onclick = () => {
        row.draggable = false;
        const inp = document.createElement('input');
        inp.type = 'text';
        inp.className = 'pin-rename-inp';
        inp.value = p.name;
        strongEl.replaceWith(inp);
        inp.focus();
        inp.select();
        let done = false;
        const finish = async (save) => {
          if (done) return;
          done = true;
          row.draggable = true;
          const next = inp.value.trim();
          if (save && next && next !== p.name) {
            await window.macdesk.dockUpdatePin(p.id, { name: next });
            toast(`已重命名为「${next}」`);
          }
          renderPins();
        };
        inp.onkeydown = (ev) => {
          if (ev.isComposing || ev.keyCode === 229) return;
          if (ev.key === 'Enter') { ev.preventDefault(); finish(true); }
          else if (ev.key === 'Escape') { ev.preventDefault(); finish(false); }
        };
        inp.onblur = () => finish(true);
      };
      row.querySelector('[data-act="icon"]').onclick = async () => {
        const res = await window.macdesk.dockPickCustomIcon(p.id);
        if (res) { toast(`已更新「${p.name}」的自定义图标`); renderPins(); }
      };
      const resetIcBtn = row.querySelector('[data-act="reset-icon"]');
      if (resetIcBtn) {
        resetIcBtn.onclick = async () => {
          await window.macdesk.dockUpdatePin(p.id, { resetIcon: true });
          toast(`已恢复「${p.name}」的默认图标`);
          renderPins();
        };
      }
      const upBtn = row.querySelector('[data-act="up"]');
      const downBtn = row.querySelector('[data-act="down"]');
      upBtn.disabled = idx === 0;
      downBtn.disabled = idx === pins.length - 1;
      upBtn.onclick = async () => {
        if (idx === 0) return;
        const ids = pins.map((x) => x.id);
        [ids[idx - 1], ids[idx]] = [ids[idx], ids[idx - 1]];
        await window.macdesk.dockReorder(ids);
        renderPins();
      };
      downBtn.onclick = async () => {
        if (idx === pins.length - 1) return;
        const ids = pins.map((x) => x.id);
        [ids[idx + 1], ids[idx]] = [ids[idx], ids[idx + 1]];
        await window.macdesk.dockReorder(ids);
        renderPins();
      };
      row.querySelector('[data-act="del"]').onclick = async () => {
        await window.macdesk.dockUnpin(p.id);
        toast(`已取消固定 “${p.name}”`);
        await renderPins();
        if (pickerDrawer.classList.contains('open')) renderPickerGrid();
      };
      list.appendChild(row);
    });
  }

  // ---------- Built-in HD Live Video Wallpapers & Local Video Import ----------
  const LW_PAUSE_LABELS = {
    fullscreen: '全屏自动暂停',
    maximized: '窗口最大化省电暂停',
    battery: '电池供电省电暂停',
    system: '锁屏 / 睡眠暂停',
    manual: '已手动暂停',
  };
  let lwCatalogData = null;
  let lwFilter = 'all';
  let lwBusyId = '';
  const lwThumbCapturePending = new Set();

  function toLocalFileUrl(p) {
    if (!p) return '';
    const norm = String(p).replace(/\\/g, '/');
    const encoded = norm.split('/').map((seg, i) => (i === 0 && /^[a-zA-Z]:$/.test(seg) ? seg : encodeURIComponent(seg))).join('/');
    return (encoded.startsWith('/') ? 'file://' : 'file:///') + encoded;
  }

  function renderLiveWallDownload(dl) {
    const wrap = document.getElementById('lw-dl-wrap');
    if (!wrap) return;
    const isDl = Boolean(dl && dl.status === 'downloading');
    wrap.classList.toggle('show', isDl);
    if (!isDl) return;
    const titleEl = document.getElementById('lw-dl-title');
    const fillEl = document.getElementById('lw-dl-fill');
    const leftEl = document.getElementById('lw-dl-left');
    const rightEl = document.getElementById('lw-dl-right');
    const pct = Math.max(0, Math.min(100, Number(dl.percent) || 0));
    const resumeTag = dl.resumedFrom > 0 ? '（断点续传）' : '';
    if (titleEl) titleEl.textContent = `正在下载高清动态壁纸${resumeTag}：${dl.name || dl.id || ''}`;
    if (fillEl) fillEl.style.width = `${pct}%`;
    if (leftEl) {
      const speed = dl.speedBps ? `${fmtBytes(dl.speedBps)}/s` : '连接中…';
      const eta = dl.etaSec > 0 ? `剩余约 ${dl.etaSec}s` : '';
      leftEl.textContent = [
        `${fmtBytes(dl.receivedBytes || 0)} / ${dl.totalBytes ? fmtBytes(dl.totalBytes) : '--'}`,
        speed,
        eta,
      ].filter(Boolean).join(' | ');
    }
    if (rightEl) rightEl.textContent = `${pct.toFixed(pct >= 100 ? 0 : 1)}%`;
  }

  function renderLiveWallStatus(st) {
    const dot = document.getElementById('lw-status-dot');
    const title = document.getElementById('lw-status-title');
    const sub = document.getElementById('lw-status-sub');
    const btnPause = document.getElementById('btn-lw-pause');
    const btnReattach = document.getElementById('btn-lw-reattach');
    const btnStop = document.getElementById('btn-lw-stop');
    if (!dot || !title || !sub) return;

    const isActive = Boolean(st && st.active);
    const isPaused = Boolean(st && st.paused);
    dot.classList.toggle('playing', isActive && !isPaused);
    dot.classList.toggle('paused', isActive && isPaused);

    if (btnPause) {
      btnPause.style.display = isActive ? '' : 'none';
      const isManual = Boolean(st && Array.isArray(st.pauseReasons) && st.pauseReasons.includes('manual'));
      btnPause.textContent = isManual ? '继续播放' : '暂停';
    }
    if (btnReattach) btnReattach.style.display = isActive ? '' : 'none';
    if (btnStop) btnStop.style.display = isActive ? '' : 'none';

    if (!isActive) {
      title.textContent = '动态壁纸未开启';
      sub.textContent = (st && st.lastError)
        ? st.lastError
        : '点击下方任意 1080P 高清视频即可下载缓存并应用；退出 MacDesk 或切换静态壁纸时自动还原';
      return;
    }

    const resTxt = (st.naturalWidth && st.naturalHeight) ? `${st.naturalWidth}×${st.naturalHeight}` : '高清视频';
    const slotTxt = (Number(st.slotCount) || 1) > 1 ? ` · ${st.slotCount} 屏联动` : '';
    const reasons = Array.isArray(st.pauseReasons) ? st.pauseReasons : [];
    if (isPaused) {
      const reasonText = reasons.map((r) => LW_PAUSE_LABELS[r] || r).join(' / ') || '已暂停';
      title.textContent = `动态壁纸已暂停 · ${st.activeName || '运行中'}`;
      sub.textContent = `${reasonText}（${resTxt}${slotTxt}，当前几乎 0% CPU/GPU 占用）`;
    } else {
      title.textContent = `正在播放 · ${st.activeName || '高清动态壁纸'}`;
      sub.textContent = `桌面底层运行中（${resTxt}${slotTxt} · ${st.muted ? '已静音' : `音量 ${st.volume || 0}%`} · ${(Number(st.speedPct || 100) / 100).toFixed(2).replace(/\.00$/, '')}x）`;
    }
  }

  function captureLocalVideoThumb(customItem) {
    if (!customItem || !customItem.id || !customItem.filePath || lwThumbCapturePending.has(customItem.id)) return;
    lwThumbCapturePending.add(customItem.id);
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'metadata';
    let done = false;
    const cleanup = () => {
      try { video.pause(); video.removeAttribute('src'); video.load(); } catch (e) {}
      lwThumbCapturePending.delete(customItem.id);
    };
    const timer = setTimeout(() => { if (!done) { done = true; cleanup(); } }, 7000);
    video.onloadeddata = () => {
      try {
        const dur = Number(video.duration);
        const target = (Number.isFinite(dur) && dur > 0.4) ? Math.min(0.8, dur * 0.15) : 0;
        if (target > 0.05) {
          video.currentTime = target;
        } else {
          drawAndSave();
        }
      } catch (e) {
        drawAndSave();
      }
    };
    const drawAndSave = async () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        const vw = video.videoWidth || 0;
        const vh = video.videoHeight || 0;
        if (vw > 0 && vh > 0) {
          const c = document.createElement('canvas');
          c.width = 400;
          c.height = 225;
          const ctx = c.getContext('2d');
          const scale = Math.max(c.width / vw, c.height / vh);
          const dw = vw * scale;
          const dh = vh * scale;
          ctx.drawImage(video, (c.width - dw) / 2, (c.height - dh) / 2, dw, dh);
          const dataUrl = c.toDataURL('image/jpeg', 0.84);
          c.width = 0;
          c.height = 0;
          const saved = await window.macdesk.liveWallpaperSaveCustomThumb(customItem.id, dataUrl);
          if (saved && saved.ok && activeTabId === 'wallpapers') {
            refreshLiveWallpapers();
          }
        }
      } catch (e) {}
      cleanup();
    };
    video.onseeked = drawAndSave;
    video.onerror = () => {
      if (!done) { done = true; clearTimeout(timer); cleanup(); }
    };
    video.src = toLocalFileUrl(customItem.filePath);
  }

  function renderLiveWallCatalog() {
    if (!lwCatalogData) return;
    const data = lwCatalogData;
    const st = data.state || {};
    renderLiveWallStatus(st);
    renderLiveWallDownload(st.download || null);

    const summaryEl = document.getElementById('lw-cache-summary');
    if (summaryEl) {
      summaryEl.textContent = `已缓存 ${data.cachedCount || 0} 个（${fmtBytes(data.totalCacheBytes || 0)}）`;
    }

    // Built-in HD grid
    const grid = document.getElementById('lw-grid');
    if (grid) {
      grid.innerHTML = '';
      const allBuiltin = Array.isArray(data.builtin) ? data.builtin : [];
      const filtered = allBuiltin.filter((item) => {
        if (lwFilter === 'dark') return item.mode === 'dark';
        if (lwFilter === 'light') return item.mode === 'light';
        if (lwFilter === 'cached') return Boolean(item.cached);
        return true;
      });
      if (!filtered.length) {
        const empty = document.createElement('div');
        empty.className = 'lw-empty';
        empty.style.gridColumn = '1 / -1';
        empty.textContent = lwFilter === 'cached'
          ? '还没有本地缓存的内置视频，切回「全部精选」点击任意高清壁纸即可自动下载缓存。'
          : '暂无匹配的动态壁纸。';
        grid.appendChild(empty);
      } else {
        for (const item of filtered) {
          const isActive = Boolean(st.active && st.activeId === item.id);
          const isDlThis = Boolean(st.download && st.download.status === 'downloading' && st.download.id === item.id);
          const card = document.createElement('div');
          card.className = 'wp-card' + (isActive ? ' lw-active' : '');

          const wrap = document.createElement('div');
          wrap.className = 'lw-thumb-wrap';
          const img = document.createElement('img');
          img.alt = item.name;
          img.loading = 'lazy';
          img.src = `../../assets/live-wallpapers/${item.id}.jpg`;
          wrap.appendChild(img);

          const tl = document.createElement('span');
          tl.className = 'lw-badge-tl' + (isActive ? ' playing' : '');
          tl.textContent = isActive
            ? (st.paused ? '已暂停' : '● 播放中')
            : `${item.quality || '1080P'} · ${item.durationSec || 12}s`;
          wrap.appendChild(tl);

          const hasResume = !item.cached && Number(item.partBytes) > 0;
          const tr = document.createElement('span');
          tr.className = 'lw-badge-tr' + (item.cached ? ' cached' : (hasResume ? ' resume' : ''));
          if (isDlThis) tr.textContent = '下载中…';
          else if (item.cached) tr.textContent = '已缓存';
          else if (hasResume) {
            const rPct = item.sizeBytes > 0 ? Math.min(99, Math.round((item.partBytes / item.sizeBytes) * 100)) : 0;
            tr.textContent = rPct > 0 ? `可续传 ${rPct}%` : '可续传';
          } else tr.textContent = fmtBytes(item.sizeBytes || 0);
          wrap.appendChild(tr);

          const ov = document.createElement('div');
          ov.className = 'lw-overlay';
          const pill = document.createElement('span');
          pill.className = 'lw-overlay-pill';
          if (isActive) pill.textContent = '正在使用';
          else if (isDlThis) pill.textContent = '下载中…';
          else if (item.cached) pill.textContent = '▶ 立即应用';
          else if (hasResume) pill.textContent = '⬇ 继续断点续传';
          else pill.textContent = '⬇ 下载并应用';
          ov.appendChild(pill);
          wrap.appendChild(ov);
          card.appendChild(wrap);

          const meta = document.createElement('div');
          meta.className = 'wp-meta';
          const titleEl = document.createElement('strong');
          titleEl.textContent = item.name;
          titleEl.title = `${item.name}（${item.resolution} ${item.fps}fps · ${item.sourceLabel}）`;
          meta.appendChild(titleEl);

          const rightBox = document.createElement('div');
          rightBox.className = 'lw-card-actions';
          const tagEl = document.createElement('span');
          tagEl.textContent = item.tag;
          rightBox.appendChild(tagEl);
          if (item.cached) {
            const delBtn = document.createElement('button');
            delBtn.className = 'lw-mini-btn danger';
            delBtn.textContent = '删缓存';
            delBtn.title = '删除本地缓存视频释放空间';
            delBtn.onclick = async (ev) => {
              ev.stopPropagation();
              const r = await window.macdesk.liveWallpaperDeleteCache(item.id);
              if (r && r.ok) {
                toast(`已删除缓存：${item.name}`);
                refreshLiveWallpapers();
              }
            };
            rightBox.appendChild(delBtn);
          }
          meta.appendChild(rightBox);
          card.appendChild(meta);

          card.onclick = async () => {
            if (lwBusyId && lwBusyId === item.id) return;
            lwBusyId = item.id;
            try {
              if (!item.cached) toast(`开始下载并应用：${item.name}…`);
              const r = await window.macdesk.liveWallpaperApplyBuiltin(item.id);
              if (r && r.ok) {
                toast(`已应用高清动态壁纸：${item.name}`);
              } else if (r && !r.cancelled) {
                toast((r && r.error) || '应用动态壁纸失败');
              }
            } finally {
              lwBusyId = '';
              refreshLiveWallpapers();
            }
          };
          grid.appendChild(card);
        }
      }
    }

    // Sync day/night selector options with built-in + custom items
    populateDayNightSelects(data);

    // Custom imported local videos section
    const customWrap = document.getElementById('lw-custom-wrap');
    if (customWrap) {
      customWrap.innerHTML = '';
      const customList = Array.isArray(data.custom) ? data.custom : [];
      if (customList.length) {
        const cGrid = document.createElement('div');
        cGrid.className = 'wp-grid';
        for (const c of customList) {
          const isActive = Boolean(st.active && st.activeId === c.id);
          const card = document.createElement('div');
          card.className = 'wp-card' + (isActive ? ' lw-active' : '');

          const wrap = document.createElement('div');
          wrap.className = 'lw-thumb-wrap';
          if (c.thumbPath) {
            const img = document.createElement('img');
            img.alt = c.name;
            img.loading = 'lazy';
            img.src = toLocalFileUrl(c.thumbPath);
            wrap.appendChild(img);
          } else {
            const fb = document.createElement('div');
            fb.className = 'lw-thumb-fallback';
            fb.innerHTML = '<svg width="26" height="26" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>';
            const fbTxt = document.createElement('span');
            fbTxt.textContent = c.exists ? '本地高清视频' : '原文件已移动或缺失';
            fb.appendChild(fbTxt);
            wrap.appendChild(fb);
            if (c.exists) captureLocalVideoThumb(c);
          }

          const tl = document.createElement('span');
          tl.className = 'lw-badge-tl' + (isActive ? ' playing' : '');
          tl.textContent = isActive ? (st.paused ? '已暂停' : '● 播放中') : '本地视频';
          wrap.appendChild(tl);

          const tr = document.createElement('span');
          tr.className = 'lw-badge-tr' + (c.exists ? ' cached' : ' missing');
          tr.textContent = c.exists ? fmtBytes(c.sizeBytes || 0) : '文件缺失';
          wrap.appendChild(tr);

          const ov = document.createElement('div');
          ov.className = 'lw-overlay';
          const pill = document.createElement('span');
          pill.className = 'lw-overlay-pill';
          pill.textContent = isActive ? '正在使用' : (c.exists ? '▶ 设为桌面动态壁纸' : '文件已失效');
          ov.appendChild(pill);
          wrap.appendChild(ov);
          card.appendChild(wrap);

          const meta = document.createElement('div');
          meta.className = 'wp-meta';
          const titleEl = document.createElement('strong');
          titleEl.textContent = c.name;
          titleEl.title = c.filePath;
          meta.appendChild(titleEl);

          const rightBox = document.createElement('div');
          rightBox.className = 'lw-card-actions';
          if (c.exists) {
            const locBtn = document.createElement('button');
            locBtn.className = 'lw-mini-btn';
            locBtn.textContent = '定位';
            locBtn.title = '在资源管理器中显示原文件';
            locBtn.onclick = (ev) => {
              ev.stopPropagation();
              window.macdesk.showInFolder(c.filePath);
            };
            rightBox.appendChild(locBtn);
          }
          const rmBtn = document.createElement('button');
          rmBtn.className = 'lw-mini-btn danger';
          rmBtn.textContent = '移除';
          rmBtn.title = '仅从列表中移除，不删除硬盘上的原视频文件';
          rmBtn.onclick = async (ev) => {
            ev.stopPropagation();
            await window.macdesk.liveWallpaperRemoveCustom(c.id);
            toast(`已从列表移除：${c.name}`);
            refreshLiveWallpapers();
          };
          rightBox.appendChild(rmBtn);
          meta.appendChild(rightBox);
          card.appendChild(meta);

          card.onclick = async () => {
            if (!c.exists) {
              toast('原视频文件不存在，请重新导入');
              return;
            }
            const r = await window.macdesk.liveWallpaperApplyCustom(c.id);
            if (r && r.ok) toast(`已应用本地动态壁纸：${c.name}`);
            else toast((r && r.error) || '应用本地动态壁纸失败');
            refreshLiveWallpapers();
          };
          cGrid.appendChild(card);
        }
        customWrap.appendChild(cGrid);
      }
    }
  }

  function populateDayNightSelects(data) {
    const selDay = document.getElementById('sel-lw-day');
    const selNight = document.getElementById('sel-lw-night');
    if (!selDay || !selNight || !data) return;
    const lw = (cfg && cfg.liveWallpaper) || {};
    const items = [
      ...(Array.isArray(data.builtin) ? data.builtin.map((x) => ({ id: x.id, label: `${x.name}${x.cached ? ' ✓' : ''}` })) : []),
      ...(Array.isArray(data.custom) ? data.custom.filter((x) => x.exists).map((x) => ({ id: x.id, label: `[本地] ${x.name}` })) : []),
    ];
    const sig = items.map((x) => `${x.id}:${x.label}`).join('|');
    if (selDay.dataset.sig !== sig) {
      selDay.dataset.sig = sig;
      selNight.dataset.sig = sig;
      const html = items.map((x) => `<option value="${x.id.replace(/"/g, '&quot;')}">${x.label.replace(/</g, '&lt;')}</option>`).join('');
      selDay.innerHTML = html;
      selNight.innerHTML = html;
    }
    if (lw.dayId) selDay.value = lw.dayId;
    if (lw.nightId) selNight.value = lw.nightId;
  }

  async function refreshLiveWallpapers() {
    if (typeof window.macdesk.liveWallpaperGetCatalog !== 'function') return;
    try {
      lwCatalogData = await window.macdesk.liveWallpaperGetCatalog();
      renderLiveWallCatalog();
      if (typeof window.macdesk.liveWallpaperGetDisplayCount === 'function') {
        const cnt = await window.macdesk.liveWallpaperGetDisplayCount();
        const hint = document.getElementById('lw-disp-hint');
        if (hint && Number(cnt) >= 1) {
          hint.textContent = `当前检测到 ${cnt} 块显示器：支持仅主屏、全部屏幕独立铺满或跨屏全景拼接（副屏自动静音）`;
        }
      }
    } catch (e) {}
  }

  // Filter pills
  const lwFilterPills = document.getElementById('lw-filter-pills');
  if (lwFilterPills) {
    lwFilterPills.querySelectorAll('.lw-pill').forEach((btn) => {
      btn.onclick = () => {
        lwFilter = btn.dataset.filter || 'all';
        lwFilterPills.querySelectorAll('.lw-pill').forEach((b) => b.classList.toggle('active', b === btn));
        renderLiveWallCatalog();
      };
    });
  }

  // Live wallpaper controls & actions
  const segLwDisplay = document.getElementById('seg-lw-display');
  if (segLwDisplay) {
    segLwDisplay.querySelectorAll('button').forEach((b) => {
      b.onclick = () => {
        window.macdesk.setConfig('liveWallpaper.displayMode', b.dataset.val);
        const names = { primary: '仅主屏', all: '全部屏幕独立铺满', span: '跨屏全景拼接' };
        toast(`多屏模式已切换：${names[b.dataset.val] || b.dataset.val}`);
      };
    });
  }
  const segLwFit = document.getElementById('seg-lw-fit');
  if (segLwFit) {
    segLwFit.querySelectorAll('button').forEach((b) => {
      b.onclick = () => window.macdesk.setConfig('liveWallpaper.fit', b.dataset.val);
    });
  }
  const segLwSpeed = document.getElementById('seg-lw-speed');
  if (segLwSpeed) {
    segLwSpeed.querySelectorAll('button').forEach((b) => {
      b.onclick = () => window.macdesk.setConfig('liveWallpaper.speedPct', Number(b.dataset.val) || 100);
    });
  }
  bindToggle('chk-lw-muted', 'liveWallpaper.muted');
  bindToggle('chk-lw-pause-fs', 'liveWallpaper.pauseOnFullscreen');
  bindToggle('chk-lw-pause-max', 'liveWallpaper.pauseOnMaximized');
  bindToggle('chk-lw-pause-bat', 'liveWallpaper.pauseOnBattery');
  bindToggle('chk-lw-dn-theme', 'liveWallpaper.dayNightSyncTheme');
  bindToggle('chk-lw-slideshow', 'liveWallpaper.slideshowEnabled');
  const selLwSlideMin = document.getElementById('sel-lw-slideshow-min');
  if (selLwSlideMin) {
    selLwSlideMin.onchange = () => window.macdesk.setConfig('liveWallpaper.slideshowMinutes', Number(selLwSlideMin.value) || 30);
  }
  const selLwDay = document.getElementById('sel-lw-day');
  if (selLwDay) {
    selLwDay.onchange = () => window.macdesk.setConfig('liveWallpaper.dayId', selLwDay.value);
  }
  const selLwNight = document.getElementById('sel-lw-night');
  if (selLwNight) {
    selLwNight.onchange = () => window.macdesk.setConfig('liveWallpaper.nightId', selLwNight.value);
  }
  const chkLwDayNight = document.getElementById('chk-lw-daynight');
  if (chkLwDayNight) {
    chkLwDayNight.onchange = async () => {
      const want = chkLwDayNight.checked;
      if (!want) {
        await window.macdesk.setConfig('liveWallpaper.dayNightEnabled', false);
        toast('已关闭日夜动态视频切换');
        return;
      }
      const dayId = (selLwDay && selLwDay.value) || 'alpine-mist';
      const nightId = (selLwNight && selLwNight.value) || 'aurora-valley';
      toast('正在准备日夜两款高清动态壁纸（如未缓存将自动下载）…');
      const r = await window.macdesk.liveWallpaperPrepareDayNight(dayId, nightId);
      if (r && r.ok) {
        toast('已开启日夜动态视频自动切换');
      } else {
        chkLwDayNight.checked = false;
        if (!r || !r.cancelled) toast((r && r.error) || '准备日夜动态壁纸失败');
      }
      refreshLiveWallpapers();
    };
  }
  bindClick('btn-lw-save-mirror', async () => {
    const inp = document.getElementById('inp-lw-mirror');
    const val = (inp && inp.value || '').trim();
    if (val && !/^https?:\/\//i.test(val)) {
      toast('镜像前缀需以 https:// 或 http:// 开头');
      return;
    }
    await window.macdesk.setConfig('liveWallpaper.mirror', val);
    toast(val ? '已保存动态壁纸下载加速镜像' : '已切换为官方直连下载');
  });
  bindClick('btn-lw-next', async () => {
    const r = await window.macdesk.liveWallpaperNext();
    if (r && r.ok && r.item) {
      toast(`已切换到：${r.item.name}`);
      refreshLiveWallpapers();
    } else if (r && r.error) {
      toast(r.error);
    }
  });

  // Drag-and-drop local video files directly onto the dropzone or wallpaper tab
  const lwDropzone = document.getElementById('lw-dropzone');
  const lwTabPane = document.getElementById('tab-wallpapers');
  if (lwDropzone) {
    lwDropzone.onclick = () => doImportLocalLiveWall();
  }
  if (lwTabPane && lwDropzone) {
    let dragDepth = 0;
    const hasFiles = (e) => e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
    lwTabPane.addEventListener('dragenter', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth++;
      lwDropzone.classList.add('drag-over');
    });
    lwTabPane.addEventListener('dragover', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
      lwDropzone.classList.add('drag-over');
    });
    lwTabPane.addEventListener('dragleave', (e) => {
      if (!hasFiles(e)) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) lwDropzone.classList.remove('drag-over');
    });
    lwTabPane.addEventListener('drop', async (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth = 0;
      lwDropzone.classList.remove('drag-over');
      const files = Array.from((e.dataTransfer && e.dataTransfer.files) || []);
      const paths = files.map((f) => (typeof window.macdesk.getPathForFile === 'function' ? window.macdesk.getPathForFile(f) : (f.path || ''))).filter(Boolean);
      if (!paths.length) return;
      const r = await window.macdesk.liveWallpaperImportPaths(paths);
      if (r && r.ok) {
        toast(r.applied ? `已拖入并应用本地动态壁纸（共 ${r.added.length} 个）` : `已添加 ${r.added.length} 个本地视频`);
        refreshLiveWallpapers();
      } else if (r && r.error) {
        toast(r.error);
      }
    });
  }
  const rngLwVol = document.getElementById('rng-lw-vol');
  if (rngLwVol) {
    let lwVolT = null;
    rngLwVol.oninput = () => {
      const val = Number(rngLwVol.value) || 0;
      const lbl = document.getElementById('val-lw-vol');
      if (lbl) lbl.textContent = `${val}%`;
      clearTimeout(lwVolT);
      lwVolT = setTimeout(() => {
        window.macdesk.setConfig('liveWallpaper.volume', val);
        if (val > 0 && document.getElementById('chk-lw-muted') && document.getElementById('chk-lw-muted').checked) {
          window.macdesk.setConfig('liveWallpaper.muted', false);
        }
      }, 50);
    };
  }

  const doImportLocalLiveWall = async () => {
    const r = await window.macdesk.liveWallpaperImportLocal();
    if (!r || r.canceled) return;
    if (r.ok) {
      toast(r.applied ? `已导入并应用本地动态壁纸（共 ${r.added.length} 个）` : (r.error || '已导入到本地列表'));
      refreshLiveWallpapers();
    } else if (r.error) {
      toast(r.error);
    }
  };
  bindClick('btn-lw-import', doImportLocalLiveWall);
  bindClick('btn-lw-import-2', doImportLocalLiveWall);
  bindClick('btn-lw-haowall', () => window.macdesk.openExternal('https://haowallpaper.com/homeView'));
  bindClick('btn-lw-pause', async () => {
    const r = await window.macdesk.liveWallpaperTogglePause();
    if (r && r.ok) toast(r.paused ? '已暂停动态壁纸' : '已继续播放动态壁纸');
  });
  bindClick('btn-lw-stop', async () => {
    await window.macdesk.liveWallpaperStop();
    toast('已停止动态壁纸并恢复静态桌面');
    refreshLiveWallpapers();
  });
  bindClick('btn-lw-reattach', async () => {
    await window.macdesk.liveWallpaperReattach();
    toast('已重新挂载动态壁纸到桌面底层');
  });
  bindClick('btn-lw-cancel-dl', async () => {
    await window.macdesk.liveWallpaperCancelDownload();
    toast('已取消下载并清理临时文件');
    refreshLiveWallpapers();
  });
  bindClick('btn-lw-open-cache', () => window.macdesk.liveWallpaperOpenCacheDir());
  bindTwoStepConfirm(document.getElementById('btn-lw-clear-cache'), '确认清空视频缓存？', async () => {
    const r = await window.macdesk.liveWallpaperClearCache();
    toast(r && r.ok ? `已清理 ${r.removedCount || 0} 个缓存文件（释放 ${fmtBytes(r.freedBytes || 0)}）` : '缓存清理失败');
    refreshLiveWallpapers();
  });

  if (typeof window.macdesk.onLiveWallpaperState === 'function') {
    window.macdesk.onLiveWallpaperState((st) => {
      if (lwCatalogData) {
        lwCatalogData.state = st;
        renderLiveWallCatalog();
      } else {
        renderLiveWallStatus(st);
      }
    });
  }
  if (typeof window.macdesk.onLiveWallpaperDownload === 'function') {
    window.macdesk.onLiveWallpaperDownload((dl) => {
      if (lwCatalogData && lwCatalogData.state) lwCatalogData.state.download = dl;
      renderLiveWallDownload(dl);
      if (dl && (dl.status === 'ready' || dl.status === 'error') && activeTabId === 'wallpapers') {
        refreshLiveWallpapers();
      }
    });
  }

  // Wallpapers gallery (lazy-rendered onto 1 reusable canvas -> lightweight JPEG <img>, 0 lingering GPU surfaces!)
  async function generateAndApplyWallpaper(id, silent = false) {
    if (wpBusy) return;
    wpBusy = true;
    try {
      if (!silent) toast('正在渲染并应用壁纸…');
      const sw = Math.max(1920, Math.round(window.screen.width * (window.devicePixelRatio || 1)));
      const sh = Math.max(1080, Math.round(window.screen.height * (window.devicePixelRatio || 1)));
      const { wp, dataUrl } = await window.MacDeskWallpapers.renderToDataUrlAsync(id, Math.min(sw, 2560), Math.min(sh, 1440));
      const res = await window.macdesk.saveAndApplyWallpaper(id, dataUrl, true);
      if (!silent) toast(res && res.ok ? `已应用壁纸：${wp.name}` : '壁纸应用失败');
    } catch (e) {
      if (!silent) toast('壁纸渲染失败，请重试');
    } finally {
      wpBusy = false;
    }
  }

  async function initWallpapers() {
    if (wallpapersInited) return;
    wallpapersInited = true;
    const grid = document.getElementById('wp-grid');
    grid.innerHTML = '';
    const tmpCanvas = document.createElement('canvas');
    try {
      const list = window.MacDeskWallpapers.list;
      for (let i = 0; i < list.length; i++) {
        const wp = list[i];
        const card = document.createElement('div');
        card.className = 'wp-card';
        window.MacDeskWallpapers.render(wp.id, tmpCanvas, 360, 225);
        const img = document.createElement('img');
        img.alt = wp.name;
        img.src = tmpCanvas.toDataURL('image/jpeg', 0.86);
        card.appendChild(img);
        const meta = document.createElement('div');
        meta.className = 'wp-meta';
        meta.innerHTML = `<strong>${wp.name}</strong><span>${wp.tag}</span>`;
        card.appendChild(meta);
        card.onclick = () => generateAndApplyWallpaper(wp.id);
        grid.appendChild(card);
        // Yield every 2 cards so Dock/MenuBar on the shared renderer never drop a frame!
        if ((i & 1) === 1 && i < list.length - 1) {
          await new Promise((r) => requestAnimationFrame(r));
        }
      }
    } finally {
      tmpCanvas.width = 0;
      tmpCanvas.height = 0;
    }
  }
  document.getElementById('btn-pick-wp').onclick = async () => {
    const r = await window.macdesk.pickWallpaper();
    if (r && r.ok) toast('已应用自定义本地壁纸');
  };
  document.getElementById('btn-restore-wp').onclick = async () => {
    const r = await window.macdesk.restoreWallpaper();
    toast(r && r.ok ? '已还原原始壁纸' : '未记录原始壁纸或原文件已不存在');
  };

  // Ecosystem tools: render catalog cards in 0ms, then fill winget install status asynchronously!
  let ecoLoaded = false;
  function renderEcoCards(tools, installedMap) {
    const listEl = document.getElementById('eco-list');
    const logEl = document.getElementById('eco-log');
    listEl.innerHTML = '';
    for (const t of tools || []) {
      const checking = installedMap === null;
      const installed = Boolean(installedMap && installedMap[t.id]);
      const item = document.createElement('div');
      item.className = 'eco-item';
      item.innerHTML = `
        <div class="row-info" style="flex:1">
          <strong>${t.name}<span class="eco-tag">${t.category}</span></strong>
          <span>${t.desc}</span>
        </div>
        <div style="display:flex;align-items:center;gap:8px;flex-shrink:0">
          <button class="btn" data-url="${t.url}">项目主页</button>
          ${checking
            ? '<span style="font-size:11.5px;color:var(--text-secondary);min-width:74px;text-align:center;">检测中…</span>'
            : (installed
              ? '<span class="eco-installed">✓ 已安装</span>'
              : `<button class="btn primary" data-install="${t.id}">winget 安装</button>`)}
        </div>
      `;
      item.querySelector('[data-url]').onclick = () => window.macdesk.openExternal(t.url);
      const instBtn = item.querySelector('[data-install]');
      if (instBtn) {
        instBtn.onclick = async () => {
          instBtn.disabled = true;
          instBtn.textContent = '安装中…';
          logEl.style.display = 'block';
          logEl.textContent = `> winget install --id ${t.id} -e\n`;
          const res = await window.macdesk.installEcosystemTool(t.id);
          if (res && res.ok) {
            toast(`${t.name} 安装完成`);
            loadEcosystem(true);
          } else {
            instBtn.disabled = false;
            instBtn.textContent = '重试安装';
            toast(`${t.name} 安装未完成，请查看下方日志`);
          }
        };
      }
      listEl.appendChild(item);
    }
  }
  async function loadEcosystem(force = false) {
    if (ecoLoaded && !force) return;
    let fallbackTools = [];
    try {
      const meta = await window.macdesk.getEcosystemMeta();
      if (meta && meta.tools) {
        fallbackTools = meta.tools;
        renderEcoCards(meta.tools, null);
      }
    } catch (e) {}
    try {
      const data = await window.macdesk.getEcosystemTools();
      ecoLoaded = true;
      renderEcoCards((data && data.tools) || fallbackTools, (data && data.installed) || {});
    } catch (e) {
      renderEcoCards(fallbackTools, {});
      toast('检测 winget 生态状态失败，已展示推荐列表');
    }
  }
  window.macdesk.onEcosystemLog((chunk) => {
    const logEl = document.getElementById('eco-log');
    logEl.style.display = 'block';
    const next = logEl.textContent + chunk;
    logEl.textContent = next.length > 65536 ? next.slice(-65536) : next;
    logEl.scrollTop = logEl.scrollHeight;
  });

  // Sync UI state from main
  // Config-bound inputs that the user is currently interacting with are never
  // overwritten (config:update fires on every setConfig, incl. while dragging).
  const draggingEls = new Set();
  document.addEventListener('pointerdown', (e) => {
    const t = e.target && e.target.closest ? e.target.closest('input[type="range"]') : null;
    if (t) draggingEls.add(t);
  }, true);
  const endPointer = () => draggingEls.clear();
  window.addEventListener('pointerup', endPointer, true);
  window.addEventListener('pointercancel', endPointer, true);
  window.addEventListener('blur', () => {
    endPointer();
    // Don't let a focused slider/select block external updates indefinitely.
    const a = document.activeElement;
    if (a && (a.matches('input[type="range"]') || a.tagName === 'SELECT')) a.blur();
  });
  const isBusy = (el) => Boolean(el) && (el === document.activeElement || draggingEls.has(el));
  const setRange = (id, valId, v, unit, fmt = null) => {
    const el = document.getElementById(id);
    if (!el || isBusy(el)) return;
    el.value = v;
    paintRange(el);
    document.getElementById(valId).textContent = fmt ? fmt(Number(v)) : (v + unit);
  };
  const setSelect = (id, v) => {
    const el = document.getElementById(id);
    if (!isBusy(el)) el.value = v;
  };

  // System state (spawns reg.exe in main) is only fetched on initial load, on
  // explicit system actions, when the system tab is shown and on window focus (throttled).
  const SYS_THROTTLE_MS = 5000;
  let sysFetchedAt = 0;
  let sysInflight = null;
  function refreshSystem(force = false) {
    if (!force && sysInflight) return sysInflight;
    if (!force && Date.now() - sysFetchedAt < SYS_THROTTLE_MS) return Promise.resolve(sys);
    const p = Promise.resolve(window.macdesk.getSystemState()).then((s) => {
      sys = s;
      sysFetchedAt = Date.now();
      applySystem();
      return s;
    }).catch(() => sys).finally(() => { if (sysInflight === p) sysInflight = null; });
    sysInflight = p;
    return p;
  }

  function applySystem() {
    if (!sys) return;
    document.documentElement.classList.toggle('dark', Boolean(sys.themeDark));
    segTaskbar.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.val === sys.taskbarMode));
    document.getElementById('chk-sys-hideicons').checked = !sys.desktopIcons;
    document.getElementById('chk-sys-dark').checked = Boolean(sys.winDark);
    document.getElementById('chk-sys-trans').checked = Boolean(sys.transparency);
  }

  // systemMode: 'force' (default, explicit actions) | 'throttled' | false (config only)
  async function loadAll(systemMode = 'force') {
    const sysP = systemMode ? refreshSystem(systemMode === 'force') : null;
    cfg = await window.macdesk.getConfig();
    if (cfg) applyConfig();
    if (sysP) await sysP;
  }

  let lastWidgetListSig = null;
  function applyConfig() {
    if (!cfg) return;

    segTheme.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.val === cfg.theme));
    const bStyle = cfg.brandStyle === 'classic' ? 'classic' : 'clean';
    segBrandStyle.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.val === bStyle));
    document.getElementById('chk-autostart').checked = Boolean(cfg.launchAtLogin);

    // Win-key interception
    const keys = cfg.keys || { winKeyAction: 'none', interceptWinA: false };
    const wk = (keys.winKeyAction === 'powermenu' || keys.winKeyAction === 'launchpad') ? keys.winKeyAction : 'none';
    segWinKey.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.val === wk));
    document.getElementById('chk-key-wina').checked = Boolean(keys.interceptWinA);

    // Dock
    document.getElementById('chk-dock-enabled').checked = Boolean(cfg.dock.enabled);
    setRange('rng-dock-size', 'val-dock-size', cfg.dock.iconSize, 'px');
    const hs = (cfg.dock.hoverStyle === 'wave' || cfg.dock.hoverStyle === 'pop' || cfg.dock.hoverStyle === 'lift' || cfg.dock.hoverStyle === 'none')
      ? cfg.dock.hoverStyle
      : (cfg.dock.magnify ? 'wave' : 'lift');
    segDockHover.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.val === hs));
    syncMagRows(hs);
    setRange('rng-dock-magsize', 'val-dock-magsize', cfg.dock.magnifySize || 84, 'px');
    setRange('rng-dock-range', 'val-dock-range', Number(cfg.dock.magnifyRange ?? 1.95), 'x', (v) => v.toFixed(2) + 'x');
    setRange('rng-dock-speed', 'val-dock-speed', Number(cfg.dock.magnifySpeed ?? 18), '', fmtSpeed);
    setRange('rng-dock-gap', 'val-dock-gap', Number(cfg.dock.iconGap ?? 8), 'px');
    setRange('rng-dock-bottom', 'val-dock-bottom', Number(cfg.dock.bottomOffset ?? 6), 'px');
    const op = typeof cfg.dock.opacity === 'number' ? cfg.dock.opacity : 76;
    setRange('rng-dock-opacity', 'val-dock-opacity', op, '%');
    document.getElementById('chk-dock-bounce').checked = cfg.dock.bounce !== false;
    document.getElementById('chk-dock-preview').checked = cfg.dock.showPreview !== false;
    document.getElementById('chk-dock-tooltip').checked = cfg.dock.showTooltip !== false;
    const dockHideMode = (cfg.dock.hideMode === 'dodge' || cfg.dock.hideMode === 'never' || cfg.dock.hideMode === 'always')
      ? cfg.dock.hideMode
      : (cfg.dock.autoHide ? 'always' : 'never');
    if (segDockHideMode) {
      segDockHideMode.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.val === dockHideMode));
    }
    document.getElementById('chk-dock-reserve').checked = Boolean(cfg.dock.reserve);
    const chkDockAdaptive = document.getElementById('chk-dock-adaptive');
    if (chkDockAdaptive) chkDockAdaptive.checked = cfg.dock.adaptiveBackdrop !== false;
    syncDockReserveRow(dockHideMode, Boolean(cfg.dock.reserve));
    document.getElementById('chk-dock-plate').checked = Boolean(cfg.dock.plate);
    document.getElementById('chk-dock-running').checked = Boolean(cfg.dock.showRunning);
    document.getElementById('chk-dock-settings').checked = cfg.dock.showSettings !== false;
    document.getElementById('chk-dock-downloads').checked = cfg.dock.showDownloads !== false;

    // MenuBar & Notifications
    const mbLogo = cfg.menubar.logoStyle || 'macdesk';
    const customLogo = cfg.menubar.customLogo || '';
    logoGrid.querySelectorAll('.logo-opt').forEach((b) => b.classList.toggle('active', b.dataset.logo === mbLogo));
    const custPrev = document.getElementById('custom-logo-preview');
    const btnClearLogo = document.getElementById('btn-mb-clear-logo');
    const rowMono = document.getElementById('row-mb-logo-mono');
    const isMono = Boolean(cfg.menubar.customLogoMono);
    if (customLogo) {
      custPrev.innerHTML = `<img src="${customLogo}" class="${isMono ? 'logo-mono' : ''}" alt="" />`;
      btnClearLogo.style.display = '';
      rowMono.style.display = '';
    } else {
      custPrev.innerHTML = '<svg viewBox="0 0 24 24"><path d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z"/></svg>';
      btnClearLogo.style.display = 'none';
      rowMono.style.display = 'none';
    }
    document.getElementById('chk-mb-logo-mono').checked = isMono;
    const sideIc = document.getElementById('sidebar-brand-ic');
    if (sideIc) {
      if (mbLogo === 'custom' && customLogo) sideIc.innerHTML = `<img src="${customLogo}" class="${isMono ? 'logo-mono' : ''}" alt="" />`;
      else sideIc.innerHTML = BRAND_SVGS[mbLogo] || BRAND_SVGS.macdesk;
    }

    document.getElementById('chk-mb-enabled').checked = Boolean(cfg.menubar.enabled);
    document.getElementById('chk-mb-blur').checked = Boolean(cfg.menubar.blur);
    document.getElementById('chk-mb-reserve').checked = Boolean(cfg.menubar.reserve);
    const chkMbAdaptive = document.getElementById('chk-mb-adaptive');
    if (chkMbAdaptive) chkMbAdaptive.checked = cfg.menubar.adaptiveBackdrop !== false;
    document.getElementById('chk-mb-stats').checked = cfg.menubar.showStats !== false;
    document.getElementById('chk-mb-net').checked = cfg.menubar.showNetSpeed !== false;
    document.getElementById('chk-mb-battery').checked = Boolean(cfg.menubar.showBattery);
    document.getElementById('chk-mb-date').checked = Boolean(cfg.menubar.showDate);
    document.getElementById('chk-mb-week').checked = Boolean(cfg.menubar.showWeek);
    document.getElementById('chk-mb-24h').checked = Boolean(cfg.menubar.hour24);
    document.getElementById('chk-mb-sec').checked = Boolean(cfg.menubar.showSeconds);
    const chkCalLunar = document.getElementById('chk-cal-lunar');
    if (chkCalLunar) chkCalLunar.checked = Boolean(cfg.calendar && cfg.calendar.showLunar);
    const nf = cfg.notifications || { enabled: true, dnd: false, islandAlert: true, suppressNativeToast: true };
    document.getElementById('chk-notif-enabled').checked = nf.enabled !== false;
    document.getElementById('chk-notif-island').checked = nf.islandAlert !== false;
    const chkSuppressToast = document.getElementById('chk-notif-suppress-toast');
    if (chkSuppressToast) chkSuppressToast.checked = nf.suppressNativeToast !== false;
    document.getElementById('chk-notif-dnd').checked = Boolean(nf.dnd);

    // AI Quota independent component
    const aq = cfg.aiQuota || {};
    const chkAiqEn = document.getElementById('chk-aiq-enabled');
    if (chkAiqEn) chkAiqEn.checked = aq.enabled !== false;
    const chkAiqMb = document.getElementById('chk-aiq-menubar');
    if (chkAiqMb) chkAiqMb.checked = aq.showInMenuBar !== false;
    if (segAiqMode) {
      const mVal = aq.showUsedPct !== false ? 'used' : 'rem';
      segAiqMode.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.val === mVal));
    }
    setSelect('sel-isl-ai-source', aq.source || 'auto');
    const chkAiAlert = document.getElementById('chk-isl-ai-alert');
    if (chkAiAlert) chkAiAlert.checked = aq.lowAlert !== false;
    setSelect('sel-isl-ai-thr', String(aq.lowThreshold || 20));
    if (inpAiqBudget && document.activeElement !== inpAiqBudget) {
      inpAiqBudget.value = Number(aq.dailyBudgetUsd) > 0 ? String(aq.dailyBudgetUsd) : '';
    }
    setSelect('sel-aiq-refresh', String(aq.refreshSec || 60));
    renderRelayList();
    refreshAiDiagnostics();

    // Dynamic Island
    const isl = cfg.island || { enabled: true, placement: 'split', takeoverOsd: true };
    const pl = isl.placement || 'split';
    document.getElementById('chk-isl-enabled').checked = isl.enabled !== false;
    document.getElementById('chk-isl-osd').checked = isl.takeoverOsd !== false;
    const chkCollapseAll = document.getElementById('chk-isl-collapse-all');
    if (chkCollapseAll) chkCollapseAll.checked = isl.collapseWhenAllOff !== false;
    const chkNotifBadge = document.getElementById('chk-isl-notif-badge');
    if (chkNotifBadge) chkNotifBadge.checked = isl.notifBadge !== false;
    const islNorm = normalizedIslandFromCfg();
    const chkImp = document.getElementById('chk-isl-imp-enabled');
    if (chkImp) chkImp.checked = Boolean(islNorm.importantDot.enabled);
    renderIslandModules();
    renderImportantAppChips();
    renderIslandQuickActions();
    segIslPl.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.val === pl));

    // Widgets, Hot Corners & OSD
    const w = cfg.widgets || {};
    document.getElementById('chk-w-enabled').checked = w.enabled !== false;
    const wItems = Array.isArray(w.items) ? w.items : [];
    const wSig = JSON.stringify(wItems);
    if (wSig !== lastWidgetListSig) { lastWidgetListSig = wSig; renderWidgetList(wItems); }

    const hc = cfg.hotCorners || {};
    const validHc = new Set(HC_OPTIONS.map((x) => x[0]));
    const normHc = (v, def) => (validHc.has(v) ? v : def);
    document.getElementById('chk-hc-enabled').checked = hc.enabled !== false;
    setSelect('sel-hc-tl', normHc(hc.topLeft, 'none'));
    setSelect('sel-hc-tr', normHc(hc.topRight, 'none'));
    setSelect('sel-hc-bl', normHc(hc.bottomLeft, 'launchpad'));
    setSelect('sel-hc-br', normHc(hc.bottomRight, 'desktop'));

    document.getElementById('chk-osd-enabled').checked = !cfg.osd || cfg.osd.enabled !== false;
    document.getElementById('chk-osd-native').checked = !cfg.osd || cfg.osd.replaceNative !== false;
    document.getElementById('chk-osd-pip').checked = Boolean(cfg.osd && cfg.osd.soundFeedback);
    setSelect('sel-osd-step', String((cfg.osd && cfg.osd.volumeStep) || 2));
    setSelect('sel-lp-hotkey', (cfg.launchpad && cfg.launchpad.hotkey) || 'Alt+F1');
    const sw = cfg.stageWall || {};
    const chkSwEn = document.getElementById('chk-sw-enabled');
    if (chkSwEn) chkSwEn.checked = sw.enabled !== false;
    const chkSwBar = document.getElementById('chk-sw-menubar');
    if (chkSwBar) chkSwBar.checked = sw.showInMenuBar !== false;
    const chkSwPx = document.getElementById('chk-sw-proxy-bar');
    if (chkSwPx) chkSwPx.checked = sw.showProxyInMenuBar !== false;
    setSelect('sel-sw-hotkey', sw.hotkey || 'Alt+Space');
    setSelect('sel-sw-cols', String(sw.columns || 4));
    const segSwModeSync = document.getElementById('seg-sw-mode');
    if (segSwModeSync) {
      const m = sw.defaultMode || 'spatial';
      segSwModeSync.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.val === m));
    }
    const inpPxUrl = document.getElementById('inp-sw-proxy-url');
    if (inpPxUrl && document.activeElement !== inpPxUrl) inpPxUrl.value = sw.proxyControllerUrl || '';
    const inpPxSec = document.getElementById('inp-sw-proxy-secret');
    if (inpPxSec && document.activeElement !== inpPxSec) inpPxSec.value = sw.proxySecret || '';
    const chkLpHideNames = document.getElementById('chk-lp-hide-names');
    if (chkLpHideNames) chkLpHideNames.checked = Boolean(cfg.launchpad && cfg.launchpad.hideAppNames);
    const ns = cfg.nightShift || { enabled: false, warmth: 45, autoSchedule: false };
    document.getElementById('chk-ns-enabled').checked = Boolean(ns.enabled);
    setRange('rng-ns-warmth', 'val-ns-warmth', ns.warmth || 45, '%');
    document.getElementById('chk-ns-auto').checked = Boolean(ns.autoSchedule);
    document.getElementById('chk-wp-dynamic').checked = Boolean(cfg.dynamicWallpaper && cfg.dynamicWallpaper.enabled);
    const lw = cfg.liveWallpaper || {};
    if (segLwDisplay) {
      const dm = lw.displayMode || 'primary';
      segLwDisplay.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.val === dm));
    }
    if (segLwFit) {
      const fit = lw.fit || 'cover';
      segLwFit.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.val === fit));
    }
    if (segLwSpeed) {
      const sp = String(lw.speedPct || 100);
      segLwSpeed.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.val === sp));
    }
    const chkLwMuted = document.getElementById('chk-lw-muted');
    if (chkLwMuted) chkLwMuted.checked = lw.muted !== false;
    setRange('rng-lw-vol', 'val-lw-vol', Number(lw.volume) || 0, '%');
    const lwVolWrap = document.getElementById('lw-vol-wrap');
    if (lwVolWrap) lwVolWrap.style.opacity = lw.muted !== false ? '0.45' : '1';
    const chkLwFs = document.getElementById('chk-lw-pause-fs');
    if (chkLwFs) chkLwFs.checked = lw.pauseOnFullscreen !== false;
    const chkLwMax = document.getElementById('chk-lw-pause-max');
    if (chkLwMax) chkLwMax.checked = lw.pauseOnMaximized !== false;
    const chkLwBat = document.getElementById('chk-lw-pause-bat');
    if (chkLwBat) chkLwBat.checked = lw.pauseOnBattery !== false;
    const chkLwDn = document.getElementById('chk-lw-daynight');
    if (chkLwDn) chkLwDn.checked = Boolean(lw.dayNightEnabled);
    const chkLwDnTheme = document.getElementById('chk-lw-dn-theme');
    if (chkLwDnTheme) chkLwDnTheme.checked = lw.dayNightSyncTheme !== false;
    const chkLwSlide = document.getElementById('chk-lw-slideshow');
    if (chkLwSlide) chkLwSlide.checked = Boolean(lw.slideshowEnabled);
    setSelect('sel-lw-slideshow-min', String(lw.slideshowMinutes || 30));
    const inpLwMir = document.getElementById('inp-lw-mirror');
    if (inpLwMir && document.activeElement !== inpLwMir) inpLwMir.value = lw.mirror || '';
    if (lwCatalogData) populateDayNightSelects(lwCatalogData);
    const upd = cfg.updates || {};
    const chkUpdAuto = document.getElementById('chk-upd-auto');
    if (chkUpdAuto) chkUpdAuto.checked = upd.autoCheck !== false;
    const inpUpdMirror = document.getElementById('inp-upd-mirror');
    if (inpUpdMirror && document.activeElement !== inpUpdMirror) inpUpdMirror.value = upd.mirror || '';
  }

  window.macdesk.onThemeUpdate((d) => document.documentElement.classList.toggle('dark', Boolean(d)));
  let lastPinsSig = '';
  window.macdesk.onConfigUpdate((nextCfg) => {
    // Light refresh: config-bound controls only, no getSystemState (reg.exe).
    if (nextCfg && typeof nextCfg === 'object' && nextCfg.dock && nextCfg.menubar) {
      cfg = nextCfg;
      applyConfig();
    } else {
      loadAll(false);
    }
    const sig = JSON.stringify((nextCfg && nextCfg.pins || []).map((p) => [p.id, p.name, p.customIcon || '', p.customIconAt || 0, p.path || '']));
    if (sig !== lastPinsSig) {
      lastPinsSig = sig;
      if (activeTabId === 'dock') renderPins();
    }
  });
  window.macdesk.onSettingsTab((tab) => { if (tab) switchTab(tab); loadAll('throttled'); });
  window.addEventListener('focus', () => {
    refreshSystem(false);
    if (activeTabId === 'overview') refreshHealth();
  });

  // Keyboard shortcuts: Ctrl+F focuses search, Ctrl+1..7 switches tabs, Escape clears search or closes picker
  const TAB_ORDER = Object.keys(PAGE_TITLES);
  window.addEventListener('keydown', (e) => {
    if (e.ctrlKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f') {
      if (searchInput) { e.preventDefault(); searchInput.focus(); searchInput.select(); }
      return;
    }
    if (e.ctrlKey && !e.altKey && e.key >= '1' && e.key <= String(TAB_ORDER.length)) {
      e.preventDefault();
      switchTab(TAB_ORDER[Number(e.key) - 1]);
      return;
    }
    if (e.key === 'Escape') {
      if (searchInput && searchInput.value) { clearSettingsSearch(); searchInput.blur(); }
      else if (pickerDrawer && pickerDrawer.classList.contains('open')) closePickerDrawer();
    }
  });

  loadAll('force');
})();

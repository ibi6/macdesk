'use strict';
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const native = require('../src/native');
const config = require('../src/config');
const stageModel = require('../src/stage-model');
const {
  normalizeControllerUrl,
  parseClashYamlController,
  parseFlClashJsonController,
  pickActiveProxySummary,
  createProxyMonitor,
} = require('../src/proxy-monitor');

test('DWM_THUMBNAIL_PROPERTIES uses exact 45-byte pack(1) layout and fitThumbRect preserves aspect ratio & scroll clip', () => {
  const buf = native.buildDwmThumbPropsBuffer({
    dest: { left: 10, top: 20, right: 410, bottom: 245 },
    src: { left: 0, top: 0, right: 1920, bottom: 1080 },
    opacity: 255,
    visible: true,
    clientOnly: false,
  });
  assert.equal(buf.length, 45, 'DWM_THUMBNAIL_PROPERTIES must be exactly 45 bytes (#pragma pack(1))');
  assert.equal(buf.readUInt32LE(0), 0x1f);
  assert.equal(buf.readInt32LE(4), 10);
  assert.equal(buf.readInt32LE(8), 20);
  assert.equal(buf.readInt32LE(12), 410);
  assert.equal(buf.readInt32LE(16), 245);
  assert.equal(buf.readInt32LE(28), 1920);
  assert.equal(buf.readInt32LE(32), 1080);
  assert.equal(buf.readUInt8(36), 255);
  assert.equal(buf.readInt32LE(37), 1, 'fVisible must be at byte offset 37 (pack(1))');
  assert.equal(buf.readInt32LE(41), 0, 'fSourceClientAreaOnly must be at byte offset 41 (pack(1))');

  // 16:9 source fitted inside 400x300 container -> 400x225 centered vertically
  const fit = native.fitThumbRect({ left: 100, top: 100, right: 500, bottom: 400 }, 1920, 1080);
  assert.ok(fit);
  assert.equal(fit.dest.right - fit.dest.left, 400);
  assert.equal(fit.dest.bottom - fit.dest.top, 225);
  assert.equal(fit.dest.top, 137);
  assert.equal(fit.clipped, false);

  // Top half scrolled above clipRect -> proportional rcSource top crop
  const clipped = native.fitThumbRect(
    { left: 0, top: 0, right: 400, bottom: 200 },
    1600,
    800,
    { left: 0, top: 100, right: 1920, bottom: 1080 }
  );
  assert.ok(clipped);
  assert.equal(clipped.clipped, true);
  assert.equal(clipped.dest.top, 100);
  assert.equal(clipped.dest.bottom, 200);
  assert.equal(clipped.src.top, 400);
  assert.equal(clipped.src.bottom, 800);

  // Completely scrolled out of viewport -> null (hide thumbnail)
  const hidden = native.fitThumbRect(
    { left: 0, top: -300, right: 400, bottom: -50 },
    1600,
    800,
    { left: 0, top: 80, right: 1920, bottom: 1080 }
  );
  assert.equal(hidden, null);
});

test('stageModel classifies AI/dev/chat/browser/proxy windows, tracks live updates, and computes clean workArea tile rects', () => {
  assert.equal(stageModel.classifyStageWindow({ path: 'C:\\Apps\\Antigravity.exe', title: 'Workspace' }).category, 'ai');
  assert.equal(stageModel.classifyStageWindow({ path: 'C:\\Windows\\wt.exe', title: 'Claude Code - macdesk' }).category, 'ai');
  assert.equal(stageModel.classifyStageWindow({ path: 'C:\\Windows\\wt.exe', title: 'PowerShell' }).category, 'dev');
  assert.equal(stageModel.classifyStageWindow({ path: 'C:\\Tencent\\WeChat.exe', title: '微信' }).category, 'chat');
  assert.equal(stageModel.classifyStageWindow({ path: 'C:\\FlClash\\FlClash.exe', title: 'FlClash' }).category, 'proxy');
  assert.equal(stageModel.classifyStageWindow({ path: 'C:\\Chrome\\chrome.exe', title: 'GitHub' }).category, 'browser');
  assert.equal(stageModel.classifyStageWindow({ path: 'C:\\Windows\\notepad.exe', title: '备忘录' }).category, 'app');

  assert.equal(stageModel.extractUnreadBadge('(3) 微信'), 3);
  assert.equal(stageModel.extractUnreadBadge('[12] 飞书'), 12);
  assert.equal(stageModel.extractUnreadBadge('Telegram (4)'), 4);
  assert.equal(stageModel.extractUnreadBadge('微信 · 5条新消息'), 5);
  assert.equal(stageModel.extractUnreadBadge('普通窗口标题'), 0);

  const tracker = stageModel.createWindowActivityTracker({ updatedWindowMs: 20000 });
  const r1 = tracker.observe([
    { hwnd: 101, path: 'C:\\wt.exe', title: 'Claude - working', minimized: false },
    { hwnd: 102, path: 'C:\\WeChat.exe', title: '(2) 微信', minimized: false },
    { hwnd: 103, path: 'C:\\chrome.exe', title: 'Docs', minimized: true },
  ], 101, 10000);
  assert.equal(r1[0].status, 'active');
  assert.equal(r1[1].status, 'attention');
  assert.equal(r1[1].unreadCount, 2);
  assert.equal(r1[2].status, 'minimized');

  // Background window title changes -> transitions to 'updated'
  const r2 = tracker.observe([
    { hwnd: 101, path: 'C:\\wt.exe', title: 'Claude - done!', minimized: false },
    { hwnd: 102, path: 'C:\\WeChat.exe', title: '微信', minimized: false },
  ], 102, 15000);
  assert.equal(r2[0].status, 'updated');
  assert.equal(r2[1].status, 'active');

  // Desktop real-window tiling geometry stays strictly inside workArea with zero overlap
  const wa = { left: 0, top: 36, right: 1920, bottom: 1032 };
  for (const mode of ['focus', 'strip', 'grid']) {
    for (const n of [1, 2, 3, 4, 5, 6]) {
      const rects = stageModel.computeDesktopTileRects(mode, n, wa, 8);
      assert.equal(rects.length, n, `${mode} n=${n} must return ${n} rects`);
      for (const rc of rects) {
        assert.ok(rc.x >= wa.left && rc.y >= wa.top, `${mode} n=${n} rect inside top-left`);
        assert.ok(rc.x + rc.width <= wa.right && rc.y + rc.height <= wa.bottom, `${mode} n=${n} rect inside bottom-right`);
        assert.ok(rc.width >= 200 && rc.height >= 100, `${mode} n=${n} rect has usable size`);
      }
      // Verify zero pairwise overlap
      for (let i = 0; i < rects.length; i++) {
        for (let j = i + 1; j < rects.length; j++) {
          const a = rects[i], b = rects[j];
          const overlap = a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
          assert.equal(overlap, false, `${mode} n=${n} rects ${i} and ${j} must not overlap`);
        }
      }
    }
  }
});

test('proxyMonitor parses Clash/FlClash configs, resolves nested active node delay, switches mode, and falls back to system proxy', async () => {
  assert.equal(normalizeControllerUrl('0.0.0.0:9090'), 'http://127.0.0.1:9090');
  assert.equal(normalizeControllerUrl(':9097'), 'http://127.0.0.1:9097');

  const yamlParsed = parseClashYamlController(`
mixed-port: 7897
external-controller: 127.0.0.1:9097
secret: "my-secret-key"
`);
  assert.deepEqual(yamlParsed, { url: 'http://127.0.0.1:9097', secret: 'my-secret-key' });

  const flParsed = parseFlClashJsonController(JSON.stringify({
    clashConfig: { 'external-controller': '127.0.0.1:9090', secret: 'fl-sec' },
  }));
  assert.deepEqual(flParsed, { url: 'http://127.0.0.1:9090', secret: 'fl-sec' });

  const sum = pickActiveProxySummary(
    { mode: 'rule' },
    {
      proxies: {
        Proxy: { type: 'Selector', now: 'Auto', history: [] },
        Auto: { type: 'URLTest', now: 'US-RAMNODE', history: [] },
        'US-RAMNODE': { type: 'Shadowsocks', history: [{ delay: 0 }, { delay: 179 }] },
      },
    }
  );
  assert.equal(sum.mode, 'rule');
  assert.equal(sum.modeLabel, '规则');
  assert.equal(sum.node, 'US-RAMNODE');
  assert.equal(sum.delayMs, 179);

  // Mock Clash HTTP controller end-to-end (poll -> setMode -> testDelay)
  let serverMode = 'rule';
  let sawAuth = '';
  const mon = createProxyMonitor({
    configCandidates: [{ kind: 'yaml', p: 'C:\\fake\\clash.yaml' }],
    readFile: async () => 'external-controller: 127.0.0.1:9097\nsecret: s123\n',
    httpRequest: async ({ url, method, headers, body }) => {
      sawAuth = headers.Authorization || '';
      if (url === 'http://127.0.0.1:9097/configs' && method === 'GET') {
        return { statusCode: 200, body: JSON.stringify({ mode: serverMode }) };
      }
      if (url === 'http://127.0.0.1:9097/configs' && method === 'PATCH') {
        serverMode = JSON.parse(body).mode;
        return { statusCode: 204, body: '' };
      }
      if (url === 'http://127.0.0.1:9097/proxies') {
        return {
          statusCode: 200,
          body: JSON.stringify({
            proxies: {
              PROXY: { type: 'Selector', now: 'JP-01', history: [] },
              'JP-01': { type: 'VMess', history: [{ delay: 124 }] },
            },
          }),
        };
      }
      if (url.includes('/proxies/JP-01/delay')) {
        return { statusCode: 200, body: JSON.stringify({ delay: 88 }) };
      }
      return { statusCode: 404, body: '' };
    },
    querySystemProxy: async () => ({ enabled: false, server: '' }),
  });

  const s1 = await mon.poll(true);
  assert.equal(sawAuth, 'Bearer s123');
  assert.equal(s1.running, true);
  assert.equal(s1.controllable, true);
  assert.equal(s1.delayMs, 124);
  assert.equal(s1.modeLabel, '规则');

  const sw = await mon.setMode('global');
  assert.equal(sw.ok, true);
  assert.equal(sw.state.mode, 'global');
  assert.equal(sw.state.modeLabel, '全局');

  const td = await mon.testDelay();
  assert.equal(td.ok, true);
  assert.equal(td.delayMs, 88);
  assert.equal(mon.peek().delayMs, 88);

  // Graceful fallback to Windows system proxy when no Clash controller is reachable
  const monFallback = createProxyMonitor({
    configCandidates: [],
    httpRequest: async () => { throw new Error('ECONNREFUSED'); },
    querySystemProxy: async () => ({ enabled: true, server: '127.0.0.1:7890' }),
  });
  const sf = await monFallback.poll(true);
  assert.equal(sf.running, true);
  assert.equal(sf.controllable, false);
  assert.equal(sf.source, 'system');
  assert.equal(sf.node, '127.0.0.1:7890');
});

test('Stage Wall config defaults, UI assets, non-occluding layered DWM window, and shell hiding guards are wired cleanly', () => {
  assert.equal(config.DEFAULTS.stageWall.enabled, true);
  assert.equal(config.DEFAULTS.stageWall.hotkey, 'Alt+Space');
  assert.equal(config.DEFAULTS.stageWall.defaultMode, 'spatial');
  assert.equal(config.DEFAULTS.stageWall.columns, 4);
  assert.equal(config.DEFAULTS.stageWall.showInMenuBar, true);

  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
  const htmlSrc = fs.readFileSync(path.join(__dirname, '..', 'ui', 'overlays', 'stage-wall.html'), 'utf8');
  const jsSrc = fs.readFileSync(path.join(__dirname, '..', 'ui', 'overlays', 'stage-wall.js'), 'utf8');
  const settingsJs = fs.readFileSync(path.join(__dirname, '..', 'ui', 'settings', 'settings.js'), 'utf8');
  const sysctrlCs = fs.readFileSync(path.join(__dirname, '..', 'src', 'native-helpers', 'sysctrl.cs'), 'utf8');

  // Native in-stage interactive docking & cancellation APIs exported cleanly
  assert.equal(typeof native.captureWindowPlacement, 'function');
  assert.equal(typeof native.placeWindowBehind, 'function');
  assert.equal(typeof native.dockWindowsInStage, 'function');
  assert.equal(typeof native.restoreWindowPlacements, 'function');
  assert.equal(typeof native.invalidateStageDock, 'function');
  assert.equal(typeof native.getStageDockEpoch, 'function');

  const nativeSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'native.js'), 'utf8');
  const osdHtml = fs.readFileSync(path.join(__dirname, '..', 'ui', 'overlays', 'osd.html'), 'utf8');
  assert.ok(nativeSrc.includes('GetWindowPlacement') && nativeSrc.includes('normalRect'), 'native.js must snapshot and restore WINDOWPLACEMENT rcNormalPosition');
  assert.ok(nativeSrc.includes('dwmThumbGen') && nativeSrc.includes('stale:'), 'native.js must cancel stale in-flight DWM thumbnail syncs via generation token');
  assert.ok(osdHtml.includes('resetStuckHover') && osdHtml.includes('visibilitychange'), 'osd.html must clear hover/drag lock on blur/visibilitychange');

  // Perf guards from latest real-world log: resolveEffectiveMedia must NOT call sync listVisiblePidWindows; Launchpad wall slice must be async disk-cached
  const mediaStart = mainSrc.indexOf('function resolveEffectiveMedia(');
  const mediaBody = mainSrc.slice(mediaStart, mainSrc.indexOf('\nfunction islandStatePayload(', mediaStart));
  assert.equal(mediaBody.includes('listVisiblePidWindows'), false, 'resolveEffectiveMedia must not block main thread with sync listVisiblePidWindows/getText');
  assert.ok(mainSrc.includes('async function computeLaunchpadWallSliceAsync(') && mainSrc.includes('lp-wall-slice.json'), 'Launchpad wall slice must use async disk cache');
  assert.ok(mainSrc.includes('lastVolOsdKey'), 'showOsd must deduplicate overlapping volume HUD/pip events');

  // Sysctrl native OSD suppression hardening (Codex + Antigravity consensus)
  assert.ok(sysctrlCs.includes('HasDirectUiDescendant') && sysctrlCs.includes('EnumChildWindows'), 'sysctrl.cs must recursively detect DirectUIHWND descendants');
  assert.ok(sysctrlCs.includes('ManualResetEventSlim') && sysctrlCs.includes('ScheduleCoalescedOsdRescan'), 'sysctrl.cs must await SetWinEventHook install and coalesce external volume rescans');
  assert.equal(sysctrlCs.includes('osdClassBuf'), false, 'sysctrl.cs OnWinEventShow must use local StringBuilder instead of shared osdClassBuf');

  // Stage Wall BrowserWindow must be transparent: false + alwaysOnTop: false (normal Z-order so docked
  // real windows, popups, image viewers & MacDesk volume OSD float naturally IN FRONT of Stage!)
  // AND WS_EX_LAYERED LWA_ALPHA=254 so Chromium windows behind it never freeze!
  const swStart = mainSrc.indexOf('function presentStageWallWindow(');
  assert.ok(swStart >= 0, 'presentStageWallWindow must exist in main.js');
  const swBody = mainSrc.slice(swStart, mainSrc.indexOf('\nfunction togglePowerMenu(', swStart));
  assert.ok(swBody.includes('transparent: false'), 'stageWallWin must use transparent: false for hardware DwmRegisterThumbnail');
  assert.ok(swBody.includes('alwaysOnTop: false'), 'stageWallWin must use normal Z-order (alwaysOnTop: false) for in-stage real window docking');
  assert.equal(swBody.includes("setAlwaysOnTop(true, 'screen-saver')"), false, 'stageWallWin must NEVER set screen-saver alwaysOnTop');
  assert.equal(swBody.includes('ensureWindow('), false, 'stageWallWin must not pass through bindTransparentAlpha/ensureWindow');
  assert.ok(swBody.includes('native.enableNonOccludingLayered('), 'stageWallWin must set WS_EX_LAYERED LWA_ALPHA so Chromium windows stay un-occluded');
  assert.ok(swBody.includes('native.clearDwmThumbnails('), 'stageWallWin must unregister DWM thumbnails on hide/close');
  assert.ok(swBody.includes('native.placeWindowBehind('), 'stageWallWin must tuck behind docked real windows on focus/WM_MOUSEACTIVATE');
  assert.ok(swBody.includes('0x0021'), 'stageWallWin must hook WM_MOUSEACTIVATE to keep docked real windows above Stage on repeated HUD clicks');
  assert.ok(swBody.includes('restoreAllStageDockedWindows()'), 'stageWallWin hide/closed must restore docked windows to original desktop placement');
  assert.ok(swBody.includes('stageWallOpen = true'), 'presentStageWallWindow must mark stageWallOpen=true and hide shell bars');

  assert.ok(mainSrc.includes("ipcMain.handle('stage:dockWindows'"), 'main.js must wire stage:dockWindows');
  assert.ok(mainSrc.includes("ipcMain.handle('stage:undockWindows'"), 'main.js must wire stage:undockWindows');
  assert.ok(mainSrc.includes('const shellHidden = Boolean(fullscreenActive || stageWallOpen);'), 'layoutShellWindows must hide top/bottom shell bars during Stage Wall');
  assert.ok(mainSrc.includes('!fullscreenActive && !stageWallOpen'), 'syncIslandWindow must hide Dynamic Island during Stage Wall');
  assert.ok(mainSrc.includes('restoreAllStageDockedWindows();') && mainSrc.includes('native.clearAllDwmThumbnails()'), 'cleanupSystem must restore docked windows and clear all DWM thumbnails on exit');

  // Native volume OSD suppression guards: re-attach on Explorer restart + rapid-press debounce + 0x0 region clip + injected vol-key interception
  const expIdx = mainSrc.indexOf('explorer taskbar restarted');
  assert.ok(expIdx >= 0);
  const expBlock = mainSrc.slice(expIdx, expIdx + 700);
  assert.ok(expBlock.includes('syncAudioOsdSuppression()') && expBlock.includes('syncKeyHook()'), 'Explorer restart handler must re-attach native OSD suppression and keyhook');
  assert.equal(sysctrlCs.includes('< 450U'), false, 'sysctrl.cs must not throttle consecutive native OSD hides for 450ms');
  assert.ok(sysctrlCs.includes('EnsureOsdHookAttachedToExplorer();\r\n                        ScanAndSuppressNativeOsd();') || sysctrlCs.includes('EnsureOsdHookAttachedToExplorer();\n                        ScanAndSuppressNativeOsd();'), 'HIDEOSD 1 must call EnsureOsdHookAttachedToExplorer');
  assert.ok(sysctrlCs.includes('CreateRectRgn(0, 0, 0, 0)') && sysctrlCs.includes('SetWindowRgn(h, IntPtr.Zero, true)'), 'sysctrl.cs must clip NativeHWNDHost via SetWindowRgn(0,0,0,0) and restore on exit');
  const volIdx = sysctrlCs.indexOf('if (interceptVolKeys && (vk == VK_VOLUME_UP');
  const injIdx = sysctrlCs.indexOf('if ((flags & LLKHF_INJECTED) != 0)');
  assert.ok(volIdx > 0 && injIdx > volIdx, 'EmbeddedKeyHook must intercept volume keys BEFORE filtering LLKHF_INJECTED');
  assert.ok(mainSrc.includes('if (stageWallOpen) return;'), 'attachAppBarCallbackHook must ignore ABN_FULLSCREENAPP while Stage Wall is open');

  // Stage Wall UI must use interactive in-stage docking, NOT desktop-tiling exit!
  assert.ok(htmlSrc.includes('id="stage-canvas"') && htmlSrc.includes('id="zoom-overlay"') && htmlSrc.includes('sw-proxy-pill'), 'stage-wall.html must render canvas, zoom overlay, and proxy pill');
  assert.ok(jsSrc.includes('stageSyncThumbs') && jsSrc.includes('stageDockWindows') && jsSrc.includes('stageUndockWindows') && jsSrc.includes('patchCardsInPlace'), 'stage-wall.js must wire DWM thumb sync, in-stage real-window docking/undocking, and flicker-free DOM patching');
  assert.equal(jsSrc.includes('stageTileRealWindows'), false, 'stage-wall.js must not close Stage to tile the Windows desktop');
  assert.equal(jsSrc.includes("decoding = 'sync'"), false, 'stage-wall.js must not use synchronous image decoding');
  assert.equal(settingsJs.includes('setSeg('), false, 'settings.js must not call undefined setSeg()');
});

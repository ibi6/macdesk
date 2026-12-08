#![windows_subsystem = "windows"]

mod actions;
mod views;
mod worker;

use crate::actions::AppAction;
use crate::views::dock::DockView;
use crate::views::island::DynamicIslandView;
use crate::views::menubar::MenuBarView;
use crate::views::overlays::{ActiveOverlay, OverlayHost};
use crate::views::popovers::{ActivePopover, PopoverHost};
use crate::views::settings::SettingsView;
use crate::views::stage_wall::StageWallView;
use crate::views::widget_gallery::WidgetGalleryView;
use crate::views::widgets::WidgetsView;
use crate::worker::{BackgroundRuntime, WorkerCommand, WorkerEvent};
use crossbeam_channel::unbounded;
use macdesk_core::config::{ConfigStore, DockPin, WidgetItemConfig};
use macdesk_core::dock_metrics::should_reserve_dock_work_area;
use macdesk_core::logger::Logger;
use macdesk_core::stage_model::compute_desktop_tile_rects;
use macdesk_core::state::AppSnapshot;
use macdesk_gfx::{GpuDevice, Theme, WM_APP_TRAY, WM_APP_WAKE};
use macdesk_win32::net_stats::trim_self_working_set;
use macdesk_win32::drag_drop::start_file_drag_out;
use macdesk_win32::keyhook::{configure_hook_flags, spawn_keyboard_hook_thread, HotkeyEvent};
use macdesk_win32::osd_suppress::{suppress_win10_native_osd, CrashGuardHandle};
use macdesk_win32::traybridge::OwnTrayIcon;
use macdesk_win32::util::{
    friendly_app_name, open_explorer, open_recycle_bin, set_os_dark_mode, shell_open,
    show_in_folder, to_wide,
};
use macdesk_win32::updater::{GITHUB_RELEASES_URL, GITHUB_URL};
use macdesk_win32::windows::{
    close_window, copy_text_to_clipboard, focus_window, get_cursor_pos, get_primary_monitor_rects,
    is_any_mouse_button_down, is_window_foreground, minimize_window, position_window_rect,
    power_action, refit_maximized_windows_to_work_area, restore_default_work_area,
    restore_original_system_state, set_desktop_icons_visible, set_keep_awake, set_night_shift,
    set_primary_work_area_insets, set_taskbar_mode, show_desktop, snap_foreground_window,
    snapshot_original_system_state, toggle_pin_top, unregister_appbar, SnapLayout,
};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};
use windows::core::PCWSTR;
use windows::Win32::Foundation::{GetLastError, ERROR_ALREADY_EXISTS};
use windows::Win32::Graphics::Dwm::DwmFlush;
use windows::Win32::System::Com::{CoInitializeEx, COINIT_APARTMENTTHREADED};
use windows::Win32::System::Threading::CreateMutexW;
use windows::Win32::UI::HiDpi::{
    SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};
use windows::Win32::UI::WindowsAndMessaging::{
    DispatchMessageW, MsgWaitForMultipleObjects, PeekMessageW, TranslateMessage, MSG, PM_REMOVE,
    QS_ALLINPUT, WM_QUIT,
};

fn main() {
    if let Err(err) = run() {
        eprintln!("MacDesk Native fatal error: {err:#}");
    }
}

fn run() -> anyhow::Result<()> {
    // 1. Per-Monitor DPI v2 & STA COM init for Direct2D/DirectWrite/OLE
    unsafe {
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
    }

    let args: Vec<String> = std::env::args().collect();
    let smoke_test_secs: Option<u64> = args
        .windows(2)
        .find(|w| w[0] == "--smoke-test")
        .and_then(|w| w[1].parse().ok());
    let open_settings_on_start = args.iter().any(|a| a == "--settings");

    // 2. Single-instance OS mutex
    let mutex_name = to_wide("Local\\MacDeskRS_SingleInstance_v2");
    let _instance_mutex = unsafe {
        let h = CreateMutexW(None, false, PCWSTR(mutex_name.as_ptr()))?;
        if GetLastError() == ERROR_ALREADY_EXISTS {
            return Ok(());
        }
        h
    };

    // 3. Load config + write-once original Windows state snapshot
    let mut cfg_store = ConfigStore::load_from(ConfigStore::default_data_dir())?;
    let logger = Arc::new(Logger::new(
        cfg_store.data_dir().join("logs"),
        cfg_store.data.logging.debug,
    ));
    logger.info(
        "boot",
        format!(
            "MacDesk Native v{} (Pure Rust DirectComposition 180Hz) starting | {}",
            env!("CARGO_PKG_VERSION"),
            GITHUB_URL
        ),
    );

    if cfg_store.data.original.is_none() {
        let orig = snapshot_original_system_state();
        let _ = cfg_store.save_original_once(orig);
    }
    if cfg_store.data.pins.is_empty() && cfg_store.data.first_run {
        cfg_store.data.pins = macdesk_win32::apps::discover_default_pins();
        cfg_store.data.first_run = false;
        let _ = cfg_store.save();
    }

    // 4. Spawn standalone <400KB Crash Guard watchdog
    let orig_autohide = cfg_store
        .data
        .original
        .as_ref()
        .map(|o| o.taskbar_auto_hide)
        .unwrap_or(false);
    let mut guard = CrashGuardHandle::spawn(orig_autohide);

    // 5. Create shared singleton Direct3D11 + DXGI + DirectComposition + Direct2D1.1 + DirectWrite GPU device
    let gpu = GpuDevice::new()?;
    let (mon_rect, _) = get_primary_monitor_rects();
    let dpi_approx = 1.0f32;
    let screen_w = mon_rect.width().max(1280);
    let screen_h = mon_rect.height().max(720);

    // 6. Create all DirectComposition views (Popovers/Overlays/Settings stay hidden = 0 VRAM until opened!)
    let mut menubar = MenuBarView::new(screen_w)?;
    let mut dock = DockView::new(screen_w, screen_h, &cfg_store.data)?;
    let mut island = DynamicIslandView::new(screen_w)?;
    let mut widgets = WidgetsView::new(screen_w, &cfg_store.data)?;
    let mut popovers = PopoverHost::new(screen_w, screen_h)?;
    let mut overlays = OverlayHost::new(screen_w, screen_h)?;
    let mut stage_wall = StageWallView::new(screen_w, screen_h)?;
    let mut widget_gallery = WidgetGalleryView::new(screen_w, screen_h)?;
    let mut settings = SettingsView::new(screen_w, screen_h)?;

    // Convert logical width using actual window DPI
    let logical_w = ((screen_w as f32) / menubar.win.dpi_scale).round() as i32;
    if (menubar.win.dpi_scale - dpi_approx).abs() > 0.01 {
        menubar.win.set_bounds(0, 0, logical_w, 36);
        let dock_h = macdesk_core::dock_metrics::compute_dock_win_height(&cfg_store.data.dock);
        dock.win
            .set_bounds(0, screen_h - (dock_h as f32 * dock.win.dpi_scale).round() as i32, logical_w, dock_h);
    }

    // Own system tray icon hosted on MenuBar HWND
    let _own_tray = OwnTrayIcon::add(menubar.win.hwnd(), WM_APP_TRAY, "MacDesk Native (Rust 180Hz)");

    // Apply initial system preferences safely
    if cfg_store.data.taskbar.mode != "normal" && smoke_test_secs.is_none() {
        set_taskbar_mode(&cfg_store.data.taskbar.mode);
    }
    // Reserve top MenuBar + bottom Dock work areas cleanly so maximized windows NEVER lose their
    // titlebars, search bars, or top-right minimize/maximize/close buttons!
    let own_hwnd_set: HashSet<isize> = [
        menubar.win.hwnd_isize(),
        dock.win.hwnd_isize(),
        island.win.hwnd_isize(),
        widgets.win.hwnd_isize(),
        popovers.win.hwnd_isize(),
        overlays.win.hwnd_isize(),
        stage_wall.win.hwnd_isize(),
        widget_gallery.win.hwnd_isize(),
        settings.win.hwnd_isize(),
    ]
    .into_iter()
    .collect();

    let sync_appbars = |cfg: &macdesk_core::config::MacDeskConfig,
                        dpi_s: f32,
                        own: &HashSet<isize>,
                        refit: bool| {
        let top_px = if cfg.menubar.enabled && cfg.menubar.reserve {
            (32.0 * dpi_s).round() as i32
        } else {
            0
        };
        let bottom_px = if should_reserve_dock_work_area(&cfg.dock, false, &cfg.taskbar.mode) {
            ((cfg.dock.icon_size + 22.0) * dpi_s).round() as i32
        } else {
            0
        };
        let preserve_tb = cfg.taskbar.mode == "normal";
        let changed = set_primary_work_area_insets(top_px, bottom_px, preserve_tb);
        if refit || changed {
            refit_maximized_windows_to_work_area(own);
        }
    };

    if smoke_test_secs.is_none() {
        sync_appbars(
            &cfg_store.data,
            menubar.win.dpi_scale,
            &own_hwnd_set,
            true,
        );
    }
    if cfg_store.data.night_shift.enabled {
        set_night_shift(true, cfg_store.data.night_shift.warmth);
    }
    if cfg_store.data.osd.replace_native && smoke_test_secs.is_none() {
        suppress_win10_native_osd(true);
    }
    configure_hook_flags(
        cfg_store.data.osd.replace_native,
        cfg_store.data.keys.win_key_action != "none",
        cfg_store.data.keys.intercept_win_a,
    );

    // 7. Start non-blocking background worker threads + dedicated WH_KEYBOARD_LL thread
    let bg = BackgroundRuntime::start(
        menubar.win.hwnd_isize(),
        WM_APP_WAKE,
        cfg_store.data.clone(),
        logger.clone(),
    );
    for h in [
        menubar.win.hwnd_isize(),
        dock.win.hwnd_isize(),
        island.win.hwnd_isize(),
        widgets.win.hwnd_isize(),
        popovers.win.hwnd_isize(),
        overlays.win.hwnd_isize(),
        stage_wall.win.hwnd_isize(),
        widget_gallery.win.hwnd_isize(),
        settings.win.hwnd_isize(),
    ] {
        bg.register_own_hwnd(h);
    }

    let (hk_tx, hk_rx) = unbounded::<HotkeyEvent>();
    if smoke_test_secs.is_none() {
        spawn_keyboard_hook_thread(hk_tx);
    }

    if open_settings_on_start {
        settings.open_tab(0);
    }

    // 8. Main 180Hz DWM-Synced Event & Render Loop (0% CPU/GPU when idle, instant 180Hz during interaction!)
    let mut snap = AppSnapshot::default();
    snap.update.current_version = env!("CARGO_PKG_VERSION").to_string();
    snap.update.release_url = GITHUB_RELEASES_URL.to_string();
    snap.update.status_text = format!("当前版本 v{}（点击检查 GitHub 最新版本）", env!("CARGO_PKG_VERSION"));
    let mut auto_update_checked = false;
    let mut fullscreen_streak: u8 = 0;
    let mut actions: Vec<AppAction> = Vec::with_capacity(16);
    let mut last_frame = Instant::now();
    let mut last_clock_sec = chrono::Local::now().timestamp();
    let mut last_corner_trigger = Instant::now() - Duration::from_secs(5);
    let mut keep_awake = false;
    let mut temp_taskbar_visible = false;
    let mut prev_mouse_down = false;
    let mut smoothed_fps = 180.0f32;
    let mut running = true;
    let mut trimmed_after_boot = false;
    let mut was_heavy_open = false;
    let mut trim_due_at: Option<Instant> = None;
    let mut last_periodic_trim = Instant::now();
    let mut last_wa_check = Instant::now();
    let mut post_boot_wa_done = false;
    let boot_at = Instant::now();
    let mut vol_override_until: Option<Instant> = None;
    let mut bri_override_until: Option<Instant> = None;
    let mut app_vol_overrides: HashMap<String, (u8, bool, Instant)> = HashMap::new();
    let mut audio_dev_override: Option<(String, String, Instant)> = None;
    let mut local_cleared_notif_id: i64 = 0;
    let mut local_dismissed_notifs: HashSet<i64> = HashSet::new();

    while running {
        // Pump all pending Win32 messages without blocking
        unsafe {
            let mut msg = MSG::default();
            while PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE).as_bool() {
                if msg.message == WM_QUIT {
                    running = false;
                    break;
                }
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        }
        if !running {
            break;
        }

        // Drain background worker snapshots, GPU icons, & OSD events
        while let Ok(ev) = bg.event_rx.try_recv() {
            match ev {
                WorkerEvent::Snapshot(new_snap) => {
                    let mut s = *new_snap;
                    s.keep_awake = keep_awake;
                    s.update = snap.update.clone();
                    if !snap.current_wallpaper.is_empty() && s.current_wallpaper.is_empty() {
                        s.current_wallpaper = snap.current_wallpaper.clone();
                    }
                    // Preserve optimistic slider & device states during active drag/settling so 450ms snapshots NEVER snap sliders backward!
                    let now_snap = Instant::now();
                    let dragging_cc = matches!(popovers.active, ActivePopover::ControlCenter { .. })
                        && popovers.is_dragging();
                    if dragging_cc || vol_override_until.is_some_and(|t| now_snap < t) {
                        s.audio.volume = snap.audio.volume;
                        s.audio.muted = snap.audio.muted;
                    }
                    if dragging_cc || bri_override_until.is_some_and(|t| now_snap < t) {
                        s.stats.brightness = snap.stats.brightness;
                    }
                    app_vol_overrides.retain(|_, (_, _, until)| now_snap < *until);
                    for sess in &mut s.audio.sessions {
                        if let Some(&(ov_vol, ov_muted, _)) = app_vol_overrides.get(&sess.key) {
                            sess.volume = ov_vol;
                            sess.muted = ov_muted;
                        }
                    }
                    if let Some((ref ov_id, ref ov_name, until)) = audio_dev_override {
                        if now_snap < until {
                            s.audio.default_id = ov_id.clone();
                            if !ov_name.is_empty() {
                                s.audio.device_name = ov_name.clone();
                            }
                            for d in &mut s.audio.devices {
                                d.is_default = d.id == *ov_id;
                            }
                        } else {
                            audio_dev_override = None;
                        }
                    }
                    // Immediately filter any in-flight snapshot against locally dismissed/cleared notifications
                    // so clicking Clear ONCE removes them permanently without ever bouncing back!
                    if local_cleared_notif_id > 0 || !local_dismissed_notifs.is_empty() {
                        s.notifications.retain(|n| {
                            n.id > local_cleared_notif_id && !local_dismissed_notifs.contains(&n.id)
                        });
                    }
                    // Debounce fullscreen hide across 2 scans (~900ms) so transient borderless/splash windows never blink the shell
                    if s.fullscreen_active {
                        fullscreen_streak = fullscreen_streak.saturating_add(1);
                    } else {
                        fullscreen_streak = 0;
                    }
                    s.fullscreen_active = fullscreen_streak >= 2;

                    let mb_changed = s.active_app_name != snap.active_app_name
                        || s.fullscreen_active != snap.fullscreen_active
                        || s.primary_has_maximized != snap.primary_has_maximized
                        || s.stats.cpu_pct != snap.stats.cpu_pct
                        || s.stats.ram_pct != snap.stats.ram_pct
                        || s.stats.net_rx_bps != snap.stats.net_rx_bps
                        || s.stats.battery_pct != snap.stats.battery_pct
                        || s.ai_quota.compact_text != snap.ai_quota.compact_text
                        || s.proxy.delay_ms != snap.proxy.delay_ms
                        || s.proxy.active != snap.proxy.active
                        || s.tray_items.len() != snap.tray_items.len()
                        || s.notifications.len() != snap.notifications.len()
                        || s.dark_mode_os != snap.dark_mode_os;

                    let dock_changed = s.active_hwnd != snap.active_hwnd
                        || s.fullscreen_active != snap.fullscreen_active
                        || s.primary_has_maximized != snap.primary_has_maximized
                        || s.dock_overlapped != snap.dock_overlapped
                        || s.windows.len() != snap.windows.len()
                        || s.stats.recycle_count != snap.stats.recycle_count
                        || s.dark_mode_os != snap.dark_mode_os;

                    let island_changed = s.fullscreen_active != snap.fullscreen_active
                        || s.media.title != snap.media.title
                        || s.media.playing != snap.media.playing
                        || s.mic_in_use != snap.mic_in_use
                        || s.cam_in_use != snap.cam_in_use
                        || s.notifications.len() != snap.notifications.len()
                        || s.dark_mode_os != snap.dark_mode_os;

                    let widgets_changed = s.stats.cpu_pct != snap.stats.cpu_pct
                        || s.stats.ram_pct != snap.stats.ram_pct
                        || s.stats.net_rx_bps != snap.stats.net_rx_bps
                        || s.media.title != snap.media.title
                        || s.media.playing != snap.media.playing
                        || s.ai_quota.compact_text != snap.ai_quota.compact_text
                        || s.dark_mode_os != snap.dark_mode_os;

                    snap = s;
                    if mb_changed {
                        menubar.dirty = true;
                    }
                    if dock_changed {
                        dock.dirty = true;
                    }
                    if island_changed {
                        island.dirty = true;
                    }
                    if widgets_changed {
                        widgets.dirty = true;
                    }
                    if !popovers.active.is_none() {
                        popovers.dirty = true;
                    }
                    if overlays.active != ActiveOverlay::None {
                        overlays.dirty = true;
                    }
                    if stage_wall.open {
                        stage_wall.dirty = true;
                    }
                    if settings.open {
                        settings.dirty = true;
                    }
                }
                WorkerEvent::IconReady(path, bmp) => {
                    gpu.get_or_upload_bgra(&path, bmp.width, bmp.height, &bmp.pixels);
                    dock.dirty = true;
                    if !popovers.active.is_none() {
                        popovers.dirty = true;
                    }
                    if overlays.active != ActiveOverlay::None {
                        overlays.dirty = true;
                    }
                    if stage_wall.open {
                        stage_wall.dirty = true;
                    }
                    if settings.open && !settings.minimized {
                        settings.dirty = true;
                    }
                }
                WorkerEvent::PruneTrayIcons(active_keys) => {
                    let evicted = gpu.prune_stale_tray_bitmaps(&active_keys);
                    if evicted > 0 {
                        logger.debug(
                            "tray",
                            format!(
                                "清理过期托盘 GPU 纹理 {evicted} 个 (当前缓存 {})",
                                gpu.cached_bitmap_count()
                            ),
                        );
                    }
                }
                WorkerEvent::WallpaperApplied(path) => {
                    logger.info("wallpaper", format!("已切换桌面壁纸: {path}"));
                    snap.current_wallpaper = path;
                    if settings.open && !settings.minimized {
                        settings.dirty = true;
                    }
                }
                WorkerEvent::PickedAppToPin(path) => {
                    logger.info("dock", format!("用户选择固定应用到程序坞: {path}"));
                    actions.push(AppAction::PinFileToDock(path));
                }
                WorkerEvent::UpdateChecked(st) => {
                    snap.update = *st;
                    if settings.open && !settings.minimized {
                        settings.dirty = true;
                    }
                }
                WorkerEvent::UpdateDownloaded(res) => {
                    snap.update.downloading = false;
                    match res {
                        Ok(path) => {
                            snap.update.downloaded_path = path.clone();
                            snap.update.status_text = format!("下载完成：{path}");
                            snap.update.error.clear();
                            show_in_folder(&path);
                        }
                        Err(err) => {
                            snap.update.error = err;
                            snap.update.status_text = "下载更新包失败".into();
                        }
                    }
                    if settings.open && !settings.minimized {
                        settings.dirty = true;
                    }
                }
                WorkerEvent::VolumeOsd { volume, muted } => {
                    let cc_open = matches!(popovers.active, ActivePopover::ControlCenter { .. });
                    let dragging_cc = cc_open && popovers.is_dragging();
                    if !dragging_cc && vol_override_until.is_none_or(|t| Instant::now() >= t) {
                        snap.audio.volume = volume;
                        snap.audio.muted = muted;
                    }
                    if cc_open {
                        popovers.dirty = true;
                    }
                    if !dragging_cc {
                        if cfg_store.data.island.enabled && cfg_store.data.island.takeover_osd {
                            island.trigger_osd("音量", volume, muted);
                        } else if cfg_store.data.osd.enabled {
                            overlays.open(ActiveOverlay::Osd {
                                label: "音量".into(),
                                pct: volume,
                                muted,
                                expires_at: Instant::now() + Duration::from_millis(1600),
                            });
                        }
                    }
                }
                WorkerEvent::BrightnessOsd { brightness } => {
                    let cc_open = matches!(popovers.active, ActivePopover::ControlCenter { .. });
                    let dragging_cc = cc_open && popovers.is_dragging();
                    if !dragging_cc && bri_override_until.is_none_or(|t| Instant::now() >= t) {
                        snap.stats.brightness = brightness as i32;
                    }
                    if cc_open {
                        popovers.dirty = true;
                    }
                    if !dragging_cc {
                        if cfg_store.data.island.enabled && cfg_store.data.island.takeover_osd {
                            island.trigger_osd("亮度", brightness, false);
                        } else if cfg_store.data.osd.enabled {
                            overlays.open(ActiveOverlay::Osd {
                                label: "亮度".into(),
                                pct: brightness,
                                muted: false,
                                expires_at: Instant::now() + Duration::from_millis(1600),
                            });
                        }
                    }
                }
            }
        }

        // Drain global hotkeys
        while let Ok(hk) = hk_rx.try_recv() {
            match hk {
                HotkeyEvent::ToggleLaunchpad => actions.push(AppAction::ToggleLaunchpad),
                HotkeyEvent::ToggleSwitcher => actions.push(AppAction::ToggleSwitcher),
                HotkeyEvent::ToggleStageWall => actions.push(AppAction::ToggleStageWall),
                HotkeyEvent::StartColorPicker => actions.push(AppAction::StartColorPicker),
                HotkeyEvent::ToggleTaskbar => actions.push(AppAction::ToggleTaskbarTemp),
                HotkeyEvent::SnapLeft => actions.push(AppAction::SnapWindow(SnapLayout::Left)),
                HotkeyEvent::SnapRight => actions.push(AppAction::SnapWindow(SnapLayout::Right)),
                HotkeyEvent::SnapTop => actions.push(AppAction::SnapWindow(SnapLayout::Top)),
                HotkeyEvent::SnapBottom => actions.push(AppAction::SnapWindow(SnapLayout::Bottom)),
                HotkeyEvent::SnapCenter => actions.push(AppAction::SnapWindow(SnapLayout::Center)),
                HotkeyEvent::SnapMaximize => actions.push(AppAction::SnapWindow(SnapLayout::Maximize)),
                HotkeyEvent::PinActiveTop => actions.push(AppAction::PinActiveTop),
                HotkeyEvent::VolumeUp => {
                    actions.push(AppAction::StepMasterVolume(cfg_store.data.osd.volume_step as i32));
                }
                HotkeyEvent::VolumeDown => {
                    actions.push(AppAction::StepMasterVolume(-(cfg_store.data.osd.volume_step as i32)));
                }
                HotkeyEvent::VolumeMute => actions.push(AppAction::ToggleMasterMute),
                HotkeyEvent::WinTap => {
                    logger.debug(
                        "hotkey",
                        format!("单按 Win 键 -> {}", cfg_store.data.keys.win_key_action),
                    );
                    match cfg_store.data.keys.win_key_action.as_str() {
                        "powermenu" => actions.push(AppAction::TogglePowerMenu { centered: true }),
                        "launchpad" => actions.push(AppAction::ToggleLaunchpad),
                        _ => {}
                    }
                }
                HotkeyEvent::WinA => {
                    actions.push(AppAction::ToggleControlCenter(screen_w as f32 - 220.0));
                }
            }
        }

        // Update global cursor hit-regions (enables click-through on transparent margins + Hot Corners)
        let (gx_phys, gy_phys) = get_cursor_pos();
        let scale = menubar.win.dpi_scale.max(0.5);
        let gx = gx_phys as f32 / scale;
        let gy = gy_phys as f32 / scale;
        menubar.update_click_through(gx, gy);
        dock.update_global_cursor(gx, gy, &cfg_store.data, &snap);
        island.update_global_cursor(gx, gy);
        popovers.update_dock_preview_hover(gx, gy, dock.is_pointer_hovering_item());

        // Global Click-Outside Auto-Dismiss for ALL popovers, expanded Dynamic Island, & Widget Gallery!
        let mouse_down_now = is_any_mouse_button_down();
        let mouse_just_pressed = mouse_down_now && !prev_mouse_down;
        prev_mouse_down = mouse_down_now;
        if mouse_just_pressed {
            if !popovers.active.is_none()
                && !popovers.is_dragging()
                && popovers
                    .opened_at
                    .is_none_or(|t| t.elapsed() >= Duration::from_millis(180))
                && !popovers.contains_screen_point(gx_phys, gy_phys)
            {
                let clicking_menubar = gy <= 34.0 && menubar.is_over_wing(gx, gy);
                if !clicking_menubar {
                    popovers.close();
                }
            }
            if island.expanded && !island.contains_screen_point(gx_phys, gy_phys) {
                island.expanded = false;
                island.dirty = true;
            }
            if widget_gallery.open
                && widget_gallery
                    .opened_at
                    .is_none_or(|t| t.elapsed() >= Duration::from_millis(220))
                && !widget_gallery.contains_screen_point(gx_phys, gy_phys)
            {
                widget_gallery.close();
            }
            if matches!(overlays.active, ActiveOverlay::Launchpad | ActiveOverlay::Switcher { .. })
                && overlays
                    .opened_at
                    .is_none_or(|t| t.elapsed() >= Duration::from_millis(200))
                && !overlays.contains_screen_point(gx_phys, gy_phys)
            {
                overlays.close();
            }
        }

        // Hot Corners detection
        if cfg_store.data.hot_corners.enabled
            && !snap.fullscreen_active
            && last_corner_trigger.elapsed() >= Duration::from_millis(900)
        {
            let lw = (screen_w as f32 / scale).round();
            let lh = (screen_h as f32 / scale).round();
            let corner_act = if gx <= 3.0 && gy >= lh - 3.0 {
                cfg_store.data.hot_corners.bottom_left.as_str()
            } else if gx >= lw - 3.0 && gy >= lh - 3.0 {
                cfg_store.data.hot_corners.bottom_right.as_str()
            } else if gx <= 3.0 && gy <= 3.0 {
                cfg_store.data.hot_corners.top_left.as_str()
            } else if gx >= lw - 3.0 && gy <= 3.0 {
                cfg_store.data.hot_corners.top_right.as_str()
            } else {
                "none"
            };
            match corner_act {
                "launchpad" => {
                    actions.push(AppAction::ToggleLaunchpad);
                    last_corner_trigger = Instant::now();
                }
                "desktop" => {
                    actions.push(AppAction::ShowDesktop);
                    last_corner_trigger = Instant::now();
                }
                "stage" => {
                    actions.push(AppAction::ToggleStageWall);
                    last_corner_trigger = Instant::now();
                }
                _ => {}
            }
        }

        // Handle UI window events (including own tray icon clicks on menubar HWND)
        menubar.handle_events(&mut actions);
        dock.handle_events(&mut actions);
        island.handle_events(&mut actions);
        widgets.handle_events(&mut cfg_store.data, &mut actions);
        popovers.handle_events(&snap, &mut actions);
        overlays.handle_events(&snap, &mut actions);
        stage_wall.handle_events(&snap, &mut actions);
        widget_gallery.handle_events(&mut actions);
        settings.handle_events(&mut cfg_store.data, &mut actions);

        // Execute all queued typed actions
        for act in actions.drain(..) {
            match act {
                AppAction::OpenSettings(tab) => {
                    logger.debug("ui", format!("打开/置顶偏好设置 (tab={tab})"));
                    settings.open_tab(tab);
                }
                AppAction::ToggleControlCenter(ax) => {
                    popovers.toggle(ActivePopover::ControlCenter { anchor_x: ax });
                }
                AppAction::ToggleCalendar(ax) => {
                    popovers.toggle(ActivePopover::Calendar { anchor_x: ax });
                }
                AppAction::ToggleNotifications(ax) => {
                    popovers.toggle(ActivePopover::Notifications { anchor_x: ax });
                }
                AppAction::ToggleTrayPopover(ax) => {
                    popovers.toggle(ActivePopover::Tray { anchor_x: ax });
                }
                AppAction::ToggleAiQuotaPopover(ax) => {
                    popovers.toggle(ActivePopover::AiQuota { anchor_x: ax });
                }
                AppAction::ToggleDownloadsPopover(ax) => {
                    popovers.toggle(ActivePopover::Downloads { anchor_x: ax });
                }
                AppAction::TogglePowerMenu { centered } => {
                    popovers.toggle(ActivePopover::PowerMenu { centered });
                }
                AppAction::ShowDockPreview {
                    anchor_x,
                    app_name,
                    hwnds,
                } => {
                    popovers.toggle(ActivePopover::DockPreview {
                        anchor_x,
                        app_name,
                        hwnds,
                    });
                }
                AppAction::ShowDockContextMenu { anchor_x, entry } => {
                    popovers.toggle(ActivePopover::DockContextMenu { anchor_x, entry });
                }
                AppAction::ClosePopovers => popovers.close(),
                AppAction::TrayClick { item, right_click } => {
                    bg.send(WorkerCommand::ClickTrayItem { item, right_click });
                }
                AppAction::SetTrayViewMode(mode) => {
                    cfg_store.data.tray.view_mode = mode;
                    let _ = cfg_store.save();
                    popovers.dirty = true;
                }
                AppAction::ApplyWallpaper(path) => {
                    bg.send(WorkerCommand::ApplyWallpaper(path));
                }
                AppAction::PickLocalWallpaper => {
                    bg.send(WorkerCommand::PickLocalWallpaper);
                }
                AppAction::RestoreOriginalWallpaper => {
                    if let Some(orig) = &cfg_store.data.original {
                        if !orig.wallpaper_path.is_empty() {
                            bg.send(WorkerCommand::ApplyWallpaper(orig.wallpaper_path.clone()));
                        }
                    }
                }
                AppAction::OpenWallpapersFolder => {
                    let dir = macdesk_win32::wallpapers::wallpapers_dir();
                    let _ = std::fs::create_dir_all(&dir);
                    open_explorer(dir.to_str());
                }
                AppAction::PickCustomAppForDock => {
                    bg.send(WorkerCommand::PickCustomAppForDock);
                }
                AppAction::RequestCatalogIcons(paths) => {
                    bg.send(WorkerCommand::ExtractIconsBatch(paths));
                }
                AppAction::OpenWidgetGallery => {
                    widget_gallery.open_gallery();
                }
                AppAction::WidgetAdd {
                    kind,
                    size,
                    title,
                    subtitle,
                } => {
                    let id = format!("w-{}-{}", kind, chrono::Utc::now().timestamp_millis());
                    cfg_store.data.widgets.enabled = true;
                    cfg_store.data.widgets.items.push(WidgetItemConfig {
                        id,
                        kind,
                        size,
                        title,
                        subtitle,
                        checked_mask: 0,
                    });
                    let _ = cfg_store.save();
                    widgets.dirty = true;
                    settings.dirty = true;
                }
                AppAction::WidgetRemove(id) => {
                    cfg_store.data.widgets.items.retain(|w| w.id != id);
                    let _ = cfg_store.save();
                    widgets.dirty = true;
                    settings.dirty = true;
                }
                AppAction::WidgetMove { id, delta } => {
                    let list = &mut cfg_store.data.widgets.items;
                    if let Some(pos) = list.iter().position(|w| w.id == id) {
                        let target = (pos as isize + delta as isize)
                            .clamp(0, list.len().saturating_sub(1) as isize)
                            as usize;
                        if target != pos {
                            let item = list.remove(pos);
                            list.insert(target, item);
                            let _ = cfg_store.save();
                            widgets.dirty = true;
                            settings.dirty = true;
                        }
                    }
                }
                AppAction::WidgetToggleSize(id) => {
                    if let Some(item) = cfg_store.data.widgets.items.iter_mut().find(|w| w.id == id) {
                        item.size = if item.size == "wide" {
                            "small".into()
                        } else {
                            "wide".into()
                        };
                        let _ = cfg_store.save();
                        widgets.dirty = true;
                        settings.dirty = true;
                    }
                }
                AppAction::WidgetToggleTodo { id, bit } => {
                    if let Some(item) = cfg_store.data.widgets.items.iter_mut().find(|w| w.id == id) {
                        item.checked_mask ^= 1u32 << (bit % 31);
                        let _ = cfg_store.save();
                        widgets.dirty = true;
                    }
                }
                AppAction::WidgetResetPosition => {
                    cfg_store.data.widgets.x = None;
                    cfg_store.data.widgets.y = None;
                    widgets.win.set_bounds(screen_w - 366, 52, 344, widgets.win.height);
                    let _ = cfg_store.save();
                    widgets.dirty = true;
                }
                AppAction::ToggleLaunchpad => {
                    if overlays.active == ActiveOverlay::Launchpad {
                        logger.debug("ui", "关闭悬浮启动台");
                        overlays.close();
                    } else {
                        logger.debug("ui", "打开悬浮启动台");
                        overlays.open(ActiveOverlay::Launchpad);
                    }
                }
                AppAction::ToggleSwitcher => {
                    if matches!(overlays.active, ActiveOverlay::Switcher { .. }) {
                        overlays.close();
                    } else {
                        overlays.open(ActiveOverlay::Switcher { selected_idx: 0 });
                    }
                }
                AppAction::ToggleStageWall => {
                    overlays.close();
                    popovers.close();
                    stage_wall.toggle(&cfg_store.data);
                    logger.debug(
                        "stage",
                        format!("台前驾驶舱 -> {}", if stage_wall.open { "打开" } else { "关闭" }),
                    );
                }
                AppAction::StartColorPicker => overlays.open(ActiveOverlay::ColorPicker),
                AppAction::OpenFinder => open_explorer(None),
                AppAction::OpenDownloadsFolder => {
                    macdesk_win32::util::shell_open("explorer.exe", "shell:Downloads");
                }
                AppAction::OpenRecycleBin => open_recycle_bin(),
                AppAction::EmptyRecycleBin => bg.send(WorkerCommand::EmptyRecycleBin),
                AppAction::LaunchPath(p) => bg.send(WorkerCommand::LaunchApp(p)),
                AppAction::ShowInFolder(p) => show_in_folder(&p),
                AppAction::FocusWindow(h) => focus_window(h),
                AppAction::MinimizeWindow(h) => minimize_window(h),
                AppAction::MinimizeAllWindows(hwnds) => {
                    for h in hwnds {
                        minimize_window(h);
                    }
                }
                AppAction::CloseWindow(h) => close_window(h),
                AppAction::CloseAllWindows(hwnds) => {
                    for h in hwnds {
                        close_window(h);
                    }
                }
                AppAction::CycleAppWindow { hwnds, delta } => {
                    if !hwnds.is_empty() {
                        let cur_opt = hwnds
                            .iter()
                            .position(|&h| is_window_foreground(h))
                            .or_else(|| hwnds.iter().position(|&h| h == snap.active_hwnd));
                        let target = match cur_opt {
                            Some(cur) => {
                                let next =
                                    (cur as isize + delta as isize).rem_euclid(hwnds.len() as isize)
                                        as usize;
                                hwnds[next]
                            }
                            None => hwnds[0],
                        };
                        focus_window(target);
                    }
                }
                AppAction::PinFileToDock(p) => {
                    let exists = cfg_store
                        .data
                        .pins
                        .iter()
                        .any(|pin| pin.path.eq_ignore_ascii_case(&p));
                    if !exists {
                        let name = friendly_app_name(
                            &p,
                            Path::new(&p)
                                .file_stem()
                                .and_then(|s| s.to_str())
                                .unwrap_or("应用"),
                        );
                        cfg_store.data.pins.push(DockPin {
                            id: format!("pin-{}", chrono::Utc::now().timestamp_millis()),
                            name,
                            path: p.clone(),
                            args: String::new(),
                            custom_icon: String::new(),
                        });
                        bg.send(WorkerCommand::ExtractIcon(p));
                        let _ = cfg_store.save();
                        dock.dirty = true;
                        settings.dirty = true;
                    }
                }
                AppAction::UnpinDockItem(id) => {
                    cfg_store.data.pins.retain(|p| p.id != id);
                    let _ = cfg_store.save();
                    dock.dirty = true;
                    settings.dirty = true;
                }
                AppAction::MoveDockPin { uid, to_index } => {
                    let pins = &mut cfg_store.data.pins;
                    if let Some(from) = pins.iter().position(|p| p.id == uid) {
                        let to = to_index.min(pins.len().saturating_sub(1));
                        if from != to {
                            let item = pins.remove(from);
                            pins.insert(to, item);
                            dock.dirty = true;
                            settings.dirty = true;
                        }
                    }
                }
                AppAction::RestoreRecommendedPins => {
                    let recs = macdesk_win32::apps::discover_recommended_pins();
                    // Upgrade legacy cmd.exe pin to Windows Terminal if wt.exe is present
                    if recs
                        .iter()
                        .any(|r| r.path.to_ascii_lowercase().ends_with("wt.exe"))
                    {
                        cfg_store
                            .data
                            .pins
                            .retain(|p| !p.path.to_ascii_lowercase().ends_with("\\cmd.exe"));
                    }
                    let mut extract_paths = Vec::new();
                    for rec in recs {
                        let exists = cfg_store
                            .data
                            .pins
                            .iter()
                            .any(|p| p.path.eq_ignore_ascii_case(&rec.path));
                        if !exists {
                            extract_paths.push(rec.path.clone());
                            cfg_store.data.pins.push(rec);
                        }
                    }
                    if !extract_paths.is_empty() {
                        bg.send(WorkerCommand::ExtractIconsBatch(extract_paths));
                    }
                    let _ = cfg_store.save();
                    dock.dirty = true;
                    settings.dirty = true;
                }
                AppAction::ToggleDockAutoHide => {
                    let next_always = cfg_store.data.dock.hide_mode != "always";
                    cfg_store.data.dock.hide_mode = if next_always { "always".into() } else { "never".into() };
                    cfg_store.data.dock.auto_hide = next_always;
                    if smoke_test_secs.is_none() {
                        sync_appbars(
                            &cfg_store.data,
                            menubar.win.dpi_scale,
                            &own_hwnd_set,
                            true,
                        );
                    }
                    let _ = cfg_store.save();
                    dock.dirty = true;
                    settings.dirty = true;
                }
                AppAction::MediaControl(c) => bg.send(WorkerCommand::MediaCmd(c)),
                AppAction::SetMasterVolume(v) => {
                    snap.audio.volume = v;
                    if v > 0 {
                        snap.audio.muted = false;
                    }
                    vol_override_until = Some(Instant::now() + Duration::from_millis(900));
                    popovers.dirty = true;
                    bg.send(WorkerCommand::SetVolume(v));
                }
                AppAction::StepMasterVolume(d) => bg.send(WorkerCommand::StepVolume(d)),
                AppAction::ToggleMasterMute => {
                    snap.audio.muted = !snap.audio.muted;
                    vol_override_until = Some(Instant::now() + Duration::from_millis(900));
                    popovers.dirty = true;
                    bg.send(WorkerCommand::ToggleMute);
                }
                AppAction::SetAudioDevice(id) => {
                    logger.debug("audio", format!("切换音频输出设备: {id}"));
                    let mut chosen_name = String::new();
                    for d in &mut snap.audio.devices {
                        d.is_default = d.id == id;
                        if d.is_default {
                            chosen_name = d.name.clone();
                        }
                    }
                    snap.audio.default_id = id.clone();
                    if !chosen_name.is_empty() {
                        snap.audio.device_name = chosen_name.clone();
                    }
                    audio_dev_override = Some((
                        id.clone(),
                        chosen_name,
                        Instant::now() + Duration::from_millis(1200),
                    ));
                    popovers.dirty = true;
                    bg.send(WorkerCommand::SetAudioDevice(id));
                }
                AppAction::SetAppVolume { key, volume } => {
                    let mut next_muted = false;
                    if let Some(sess) = snap.audio.sessions.iter_mut().find(|s| s.key == key) {
                        sess.volume = volume;
                        if volume > 0 {
                            sess.muted = false;
                        }
                        next_muted = sess.muted;
                    }
                    app_vol_overrides.insert(
                        key.clone(),
                        (
                            volume,
                            next_muted,
                            Instant::now() + Duration::from_millis(1200),
                        ),
                    );
                    popovers.dirty = true;
                    bg.send(WorkerCommand::SetAppVolume(key, volume));
                }
                AppAction::ToggleAppMute { key, muted } => {
                    let mut cur_vol = 100;
                    if let Some(sess) = snap.audio.sessions.iter_mut().find(|s| s.key == key) {
                        sess.muted = muted;
                        cur_vol = sess.volume;
                    }
                    app_vol_overrides.insert(
                        key.clone(),
                        (
                            cur_vol,
                            muted,
                            Instant::now() + Duration::from_millis(1200),
                        ),
                    );
                    popovers.dirty = true;
                    bg.send(WorkerCommand::SetAppMute(key, muted));
                }
                AppAction::SetBrightness(b) => {
                    snap.stats.brightness = b as i32;
                    bri_override_until = Some(Instant::now() + Duration::from_millis(1200));
                    popovers.dirty = true;
                    bg.send(WorkerCommand::SetBrightness(b));
                }
                AppAction::ToggleDarkMode => {
                    let next = !snap.dark_mode_os;
                    set_os_dark_mode(next);
                    snap.dark_mode_os = next;
                    menubar.dirty = true;
                    dock.dirty = true;
                    island.dirty = true;
                    widgets.dirty = true;
                    popovers.dirty = true;
                    settings.dirty = true;
                }
                AppAction::SetThemeMode(m) => {
                    cfg_store.data.theme = m;
                    let _ = cfg_store.save();
                    menubar.dirty = true;
                    dock.dirty = true;
                    island.dirty = true;
                    widgets.dirty = true;
                    popovers.dirty = true;
                    settings.dirty = true;
                }
                AppAction::ToggleNightShift => {
                    cfg_store.data.night_shift.enabled = !cfg_store.data.night_shift.enabled;
                    set_night_shift(
                        cfg_store.data.night_shift.enabled,
                        cfg_store.data.night_shift.warmth,
                    );
                    let _ = cfg_store.save();
                    bg.send(WorkerCommand::UpdateConfig(Box::new(cfg_store.data.clone())));
                    popovers.dirty = true;
                    settings.dirty = true;
                }
                AppAction::SetNightShiftWarmth(w) => {
                    cfg_store.data.night_shift.warmth = w;
                    if cfg_store.data.night_shift.enabled {
                        set_night_shift(true, w);
                    }
                    settings.dirty = true;
                }
                AppAction::ToggleKeepAwake => {
                    keep_awake = !keep_awake;
                    set_keep_awake(keep_awake);
                    snap.keep_awake = keep_awake;
                    island.dirty = true;
                    popovers.dirty = true;
                }
                AppAction::ToggleDnd => {
                    cfg_store.data.notifications.dnd = !cfg_store.data.notifications.dnd;
                    let _ = cfg_store.save();
                    bg.send(WorkerCommand::UpdateConfig(Box::new(cfg_store.data.clone())));
                    island.dirty = true;
                    popovers.dirty = true;
                    settings.dirty = true;
                }
                AppAction::ToggleDesktopIcons => {
                    let next = !snap.desktop_icons_visible;
                    set_desktop_icons_visible(next);
                    snap.desktop_icons_visible = next;
                }
                AppAction::SetTaskbarMode(mode) => {
                    logger.debug("taskbar", format!("切换任务栏模式 -> {mode}"));
                    temp_taskbar_visible = false;
                    bg.send(WorkerCommand::SetTempTaskbarVisible(false));
                    cfg_store.data.taskbar.mode = mode.clone();
                    set_taskbar_mode(&mode);
                    if smoke_test_secs.is_none() {
                        sync_appbars(
                            &cfg_store.data,
                            menubar.win.dpi_scale,
                            &own_hwnd_set,
                            true,
                        );
                    }
                    let _ = cfg_store.save();
                    bg.send(WorkerCommand::UpdateConfig(Box::new(cfg_store.data.clone())));
                    popovers.dirty = true;
                    settings.dirty = true;
                }
                AppAction::ToggleTaskbarTemp => {
                    temp_taskbar_visible = !temp_taskbar_visible;
                    bg.send(WorkerCommand::SetTempTaskbarVisible(temp_taskbar_visible));
                    if temp_taskbar_visible {
                        set_taskbar_mode("normal");
                    } else {
                        set_taskbar_mode(&cfg_store.data.taskbar.mode);
                    }
                }
                AppAction::ShowDesktop => show_desktop(),
                AppAction::SnapWindow(layout) => snap_foreground_window(layout),
                AppAction::PinActiveTop => {
                    let _ = toggle_pin_top(0);
                }
                AppAction::PowerAction(act) => power_action(act),
                AppAction::TileStageWindows { mode, hwnds } => {
                    let (_, wa) = get_primary_monitor_rects();
                    let rects = compute_desktop_tile_rects(mode, hwnds.len(), wa, 8);
                    for (h, r) in hwnds.into_iter().zip(rects.into_iter()) {
                        position_window_rect(h, r);
                    }
                }
                AppAction::StageSendReply {
                    hwnd,
                    text,
                    restore_hwnd,
                } => {
                    bg.send(WorkerCommand::SendWindowReply {
                        hwnd,
                        text,
                        restore_hwnd,
                    });
                }
                AppAction::IslandTimerToggle => {
                    island.timer_running = !island.timer_running;
                    island.dirty = true;
                }
                AppAction::IslandTimerReset(sec) => {
                    island.timer_running = false;
                    island.timer_total_sec = sec;
                    island.timer_remaining_sec = sec;
                    island.dirty = true;
                }
                AppAction::IslandShelfAdd(paths) => {
                    for p in paths {
                        if !island.shelf_files.contains(&p) {
                            island.shelf_files.push(p);
                        }
                    }
                    island.dirty = true;
                }
                AppAction::IslandShelfDragOut(path) => {
                    let _ = start_file_drag_out(vec![path]);
                }
                AppAction::IslandShelfRemove(idx) => {
                    if idx < island.shelf_files.len() {
                        island.shelf_files.remove(idx);
                        island.dirty = true;
                    }
                }
                AppAction::IslandShelfClear => {
                    island.shelf_files.clear();
                    island.dirty = true;
                }
                AppAction::CopyText(txt) => copy_text_to_clipboard(&txt),
                AppAction::NotifDismiss(id) => {
                    local_dismissed_notifs.insert(id);
                    snap.notifications.retain(|n| n.id != id);
                    bg.send(WorkerCommand::DismissNotif(id));
                    menubar.dirty = true;
                    island.dirty = true;
                    popovers.dirty = true;
                }
                AppAction::NotifClearAll => {
                    let max_id = snap
                        .notifications
                        .iter()
                        .map(|n| n.id)
                        .max()
                        .unwrap_or(local_cleared_notif_id);
                    if max_id > local_cleared_notif_id {
                        local_cleared_notif_id = max_id;
                    }
                    for n in &snap.notifications {
                        local_dismissed_notifs.insert(n.id);
                    }
                    snap.notifications.clear();
                    bg.send(WorkerCommand::ClearAllNotifs(local_cleared_notif_id));
                    menubar.dirty = true;
                    island.dirty = true;
                    popovers.dirty = true;
                }
                AppAction::OpenUrl(url) => {
                    logger.info("link", format!("打开外部链接: {url}"));
                    shell_open(&url, "");
                }
                AppAction::CheckUpdate => {
                    if !snap.update.checking {
                        snap.update.checking = true;
                        snap.update.error.clear();
                        snap.update.status_text = "正在连接 GitHub 检查最新版本...".into();
                        bg.send(WorkerCommand::CheckUpdate {
                            current_version: env!("CARGO_PKG_VERSION").to_string(),
                            mirror: cfg_store.data.updates.mirror.clone(),
                        });
                        settings.dirty = true;
                    }
                }
                AppAction::DownloadUpdate => {
                    if !snap.update.downloading && !snap.update.asset_url.is_empty() {
                        snap.update.downloading = true;
                        snap.update.error.clear();
                        snap.update.status_text = format!("正在下载 {} ...", snap.update.asset_name);
                        bg.send(WorkerCommand::DownloadUpdate {
                            url: snap.update.asset_url.clone(),
                            name: snap.update.asset_name.clone(),
                            mirror: cfg_store.data.updates.mirror.clone(),
                        });
                        settings.dirty = true;
                    } else if !snap.update.release_url.is_empty() {
                        shell_open(&snap.update.release_url, "");
                    }
                }
                AppAction::OpenLogFolder => {
                    let dir = logger.log_dir().to_string_lossy().to_string();
                    open_explorer(Some(&dir));
                }
                AppAction::ClearLogs => {
                    logger.clear();
                    snap.recent_logs = logger.read_tail_lines(120);
                    snap.log_file_size_kb = logger.file_size_kb();
                    settings.dirty = true;
                }
                AppAction::CopyDiagnosticReport => {
                    let lines = logger.read_tail_lines(80).join("\n");
                    let report = format!(
                        "MacDesk Native v{}\nGitHub: {}\nRAM: {:.1} MB | Windows: {} | Tray: {} | Catalog: {}\nLogFile: {}\n--- Recent Logs ---\n{}",
                        env!("CARGO_PKG_VERSION"),
                        GITHUB_URL,
                        snap.stats.process_mem_mb,
                        snap.windows.len(),
                        snap.tray_items.len(),
                        snap.catalog.len(),
                        snap.log_file_path,
                        lines
                    );
                    copy_text_to_clipboard(&report);
                    logger.info("log", "已复制诊断报告到剪贴板");
                    snap.recent_logs = logger.read_tail_lines(120);
                    settings.dirty = true;
                }
                AppAction::ToggleDebugLogging => {
                    cfg_store.data.logging.debug = !cfg_store.data.logging.debug;
                    logger.set_debug(cfg_store.data.logging.debug);
                    logger.info(
                        "log",
                        format!(
                            "Debug 详细日志已{}",
                            if cfg_store.data.logging.debug { "开启" } else { "关闭" }
                        ),
                    );
                    let _ = cfg_store.save();
                    snap.recent_logs = logger.read_tail_lines(120);
                    settings.dirty = true;
                }
                AppAction::SaveConfig => {
                    logger.debug("config", "保存配置并同步后台工作线程");
                    let _ = cfg_store.save();
                    if smoke_test_secs.is_none() {
                        let (_, wa_before) = get_primary_monitor_rects();
                        sync_appbars(
                            &cfg_store.data,
                            menubar.win.dpi_scale,
                            &own_hwnd_set,
                            false,
                        );
                        let (_, wa_after) = get_primary_monitor_rects();
                        if wa_before != wa_after {
                            refit_maximized_windows_to_work_area(&own_hwnd_set);
                        }
                    }
                    if cfg_store.data.osd.replace_native && smoke_test_secs.is_none() {
                        suppress_win10_native_osd(true);
                    }
                    configure_hook_flags(
                        cfg_store.data.osd.replace_native,
                        cfg_store.data.keys.win_key_action != "none",
                        cfg_store.data.keys.intercept_win_a,
                    );
                    bg.send(WorkerCommand::SuppressOsd(cfg_store.data.osd.replace_native));
                    bg.send(WorkerCommand::UpdateConfig(Box::new(cfg_store.data.clone())));
                    menubar.dirty = true;
                    dock.dirty = true;
                    island.dirty = true;
                    widgets.dirty = true;
                }
                AppAction::RestoreWindowsDefaults => {
                    temp_taskbar_visible = false;
                    bg.send(WorkerCommand::SetTempTaskbarVisible(false));
                    unregister_appbar(menubar.win.hwnd_isize());
                    unregister_appbar(dock.win.hwnd_isize());
                    suppress_win10_native_osd(false);
                    if let Some(orig) = &cfg_store.data.original {
                        restore_original_system_state(orig);
                    } else {
                        set_taskbar_mode("normal");
                        set_night_shift(false, 0);
                    }
                    cfg_store.data.taskbar.mode = "normal".into();
                    cfg_store.data.night_shift.enabled = false;
                    let _ = cfg_store.save();
                    bg.send(WorkerCommand::UpdateConfig(Box::new(cfg_store.data.clone())));
                    popovers.dirty = true;
                    settings.dirty = true;
                }
                AppAction::RefreshAll => bg.send(WorkerCommand::RefreshNow),
                AppAction::Quit => running = false,
            }
        }

        // Advance 180Hz spring animations
        let now = Instant::now();
        let dt = now.duration_since(last_frame).as_secs_f32().clamp(0.001, 0.05);
        last_frame = now;
        if dt > 0.001 {
            let inst_fps = (1.0 / dt).clamp(1.0, 240.0);
            smoothed_fps = smoothed_fps * 0.9 + inst_fps * 0.1;
        }

        let sec_now = chrono::Local::now().timestamp();
        if sec_now != last_clock_sec {
            let minute_changed = (sec_now / 60) != (last_clock_sec / 60);
            last_clock_sec = sec_now;
            if cfg_store.data.menubar.show_seconds || minute_changed {
                menubar.dirty = true;
            }
            if minute_changed {
                widgets.dirty = true;
                if stage_wall.open {
                    stage_wall.dirty = true;
                }
            }
        }

        let mut any_animating = false;
        any_animating |= dock.tick(dt, &cfg_store.data, &mut actions);
        any_animating |= island.tick(dt, &cfg_store.data, &snap);
        any_animating |= overlays.tick();

        // Compute effective theme
        let dark_effective = match cfg_store.data.theme.as_str() {
            "dark" => true,
            "light" => false,
            _ => snap.dark_mode_os,
        };
        let theme = Theme::for_mode(dark_effective);

        // Render ONLY dirty windows, then commit DirectComposition atomically in ONE frame!
        let mut rendered_any = false;
        if menubar.dirty {
            menubar.render(&gpu, &cfg_store.data, &snap, &theme);
            rendered_any = true;
        }
        if dock.settings_running != settings.open {
            dock.settings_running = settings.open;
            dock.dirty = true;
        }
        if dock.dirty {
            dock.render(&gpu, &cfg_store.data, &snap, &theme);
            rendered_any = true;
        }
        if island.dirty {
            island.render(&gpu, &cfg_store.data, &snap, &theme);
            rendered_any = true;
        }
        if widgets.dirty {
            widgets.render(&gpu, &cfg_store.data, &snap, &theme);
            rendered_any = true;
        }
        if popovers.dirty {
            popovers.render(&gpu, &cfg_store.data, &snap, &theme);
            rendered_any = true;
        }
        if overlays.dirty {
            overlays.render(&gpu, &cfg_store.data, &snap, &theme, &mut actions);
            rendered_any = true;
        }
        if stage_wall.dirty {
            stage_wall.render(&gpu, &snap, &theme);
            rendered_any = true;
        }
        if widget_gallery.dirty {
            widget_gallery.render(&gpu, &snap, &theme);
            rendered_any = true;
        }
        if settings.dirty {
            settings.render(&gpu, &cfg_store.data, &snap, &theme, smoothed_fps);
            rendered_any = true;
        }
        if rendered_any {
            gpu.commit_composition();
        }
        if !post_boot_wa_done
            && smoke_test_secs.is_none()
            && boot_at.elapsed() >= Duration::from_millis(450)
        {
            post_boot_wa_done = true;
            sync_appbars(
                &cfg_store.data,
                menubar.win.dpi_scale,
                &own_hwnd_set,
                true,
            );
        } else if post_boot_wa_done
            && smoke_test_secs.is_none()
            && !snap.fullscreen_active
            && !temp_taskbar_visible
            && last_wa_check.elapsed() >= Duration::from_secs(3)
        {
            last_wa_check = Instant::now();
            let dpi_s = menubar.win.dpi_scale;
            let top_px = if cfg_store.data.menubar.enabled && cfg_store.data.menubar.reserve {
                (32.0 * dpi_s).round() as i32
            } else {
                0
            };
            let bottom_px =
                if should_reserve_dock_work_area(&cfg_store.data.dock, false, &cfg_store.data.taskbar.mode) {
                    ((cfg_store.data.dock.icon_size + 22.0) * dpi_s).round() as i32
                } else {
                    0
                };
            if top_px > 0 || bottom_px > 0 {
                if set_primary_work_area_insets(top_px, bottom_px, cfg_store.data.taskbar.mode == "normal") {
                    refit_maximized_windows_to_work_area(&own_hwnd_set);
                }
            }
        }
        if !trimmed_after_boot && boot_at.elapsed() >= Duration::from_millis(1200) {
            trimmed_after_boot = true;
            gpu.trim_gpu_memory();
            trim_self_working_set();
            logger.debug(
                "perf",
                format!(
                    "启动完成首次内存回收: {:.1} MB (GPU 纹理={})",
                    macdesk_win32::net_stats::query_self_private_mb(),
                    gpu.cached_bitmap_count()
                ),
            );
        }
        // Smart Post-Close + Periodic Idle Memory/VRAM Reclaim (keeps 8h+ long-session RAM ~18-28 MB!)
        let heavy_open = (settings.open && !settings.minimized)
            || stage_wall.open
            || widget_gallery.open
            || overlays.active != ActiveOverlay::None
            || !popovers.active.is_none();
        if was_heavy_open && !heavy_open {
            trim_due_at = Some(now + Duration::from_millis(900));
        } else if heavy_open {
            trim_due_at = None;
        }
        was_heavy_open = heavy_open;

        let should_periodic_trim = !heavy_open
            && !any_animating
            && last_periodic_trim.elapsed() >= Duration::from_secs(180);
        if trim_due_at.is_some_and(|t| now >= t) || should_periodic_trim {
            let reason = if trim_due_at.take().is_some() {
                "关窗后回收"
            } else {
                "空闲定时巡检"
            };
            last_periodic_trim = now;
            let before = macdesk_win32::net_stats::query_self_private_mb();
            if reason == "关窗后回收" || before > 34.0 {
                gpu.trim_gpu_memory();
                trim_self_working_set();
                let after = macdesk_win32::net_stats::query_self_private_mb();
                logger.debug(
                    "perf",
                    format!(
                        "{reason}: 工作集 {:.1} MB -> {:.1} MB (GPU 纹理={})",
                        before,
                        after,
                        gpu.cached_bitmap_count()
                    ),
                );
            }
        }
        if !auto_update_checked
            && smoke_test_secs.is_none()
            && cfg_store.data.updates.auto_check
            && boot_at.elapsed() >= Duration::from_secs(5)
        {
            auto_update_checked = true;
            actions.push(AppAction::CheckUpdate);
        }

        // Automated smoke-test exit (prints verified real RAM & FPS telemetry to log)
        if let Some(secs) = smoke_test_secs {
            if boot_at.elapsed() >= Duration::from_secs(secs) {
                let mem_mb = macdesk_win32::net_stats::query_self_private_mb();
                logger.info(
                    "smoke",
                    format!(
                        "SMOKE_OK elapsed={:.2}s working_set_mb={:.2} windows={} catalog={} wallpapers={} tray={} ai_providers={} ai_text=\"{}\" proxy_active={} proxy_ms={:?}",
                        boot_at.elapsed().as_secs_f32(),
                        mem_mb,
                        snap.windows.len(),
                        snap.catalog.len(),
                        snap.wallpapers.len(),
                        snap.tray_items.len(),
                        snap.ai_quota.providers.len(),
                        snap.ai_quota.compact_text,
                        snap.proxy.active,
                        snap.proxy.delay_ms
                    ),
                );
                break;
            }
        }

        // Frame pacing:
        // - When actively animating -> lock cleanly to DWM VSync (exact 180Hz on 180Hz panel!)
        // - When completely idle -> zero-CPU sleep waiting for next Win32 message / worker wakeup (max 16ms for smooth cursor aura)
        unsafe {
            if any_animating {
                let _ = DwmFlush();
            } else {
                MsgWaitForMultipleObjects(None, false, 16, QS_ALLINPUT);
            }
        }
    }

    // 9. Graceful shutdown: release docked real windows, restore taskbar, AppBars, Win10 OSD, Gamma, and signal CrashGuard clean exit!
    stage_wall.close();
    logger.info("shutdown", "MacDesk Native exiting cleanly");
    unregister_appbar(menubar.win.hwnd_isize());
    unregister_appbar(dock.win.hwnd_isize());
    suppress_win10_native_osd(false);
    set_keep_awake(false);
    set_night_shift(false, 0);
    if cfg_store.data.taskbar.mode != "normal" && smoke_test_secs.is_none() {
        if let Some(orig) = &cfg_store.data.original {
            set_taskbar_mode(if orig.taskbar_auto_hide {
                "autohide"
            } else {
                "normal"
            });
            restore_default_work_area(orig.taskbar_auto_hide);
        } else {
            set_taskbar_mode("normal");
            restore_default_work_area(false);
        }
    } else if smoke_test_secs.is_none() {
        restore_default_work_area(orig_autohide);
    }
    guard.signal_clean_exit();
    Ok(())
}

use crossbeam_channel::{unbounded, Receiver, Sender};
use macdesk_core::ai_quota::collect_local_ai_quota;
use macdesk_core::config::MacDeskConfig;
use macdesk_core::logger::Logger;
use macdesk_core::state::{AppSnapshot, TrayAppItem, UpdateStatus};
use macdesk_win32::apps::{list_recent_downloads, scan_app_catalog};
use macdesk_win32::audio;
use macdesk_win32::brightness;
use macdesk_win32::icons::{
    extract_icon_bgra, extract_tray_hicon_bgra, extract_window_icon_bgra, IconBitmap,
};
use macdesk_win32::media;
use macdesk_win32::net_stats::{check_privacy_in_use, StatsSampler};
use macdesk_win32::notifications::read_windows_notifications;
use macdesk_win32::osd_suppress::suppress_win10_native_osd;
use macdesk_win32::proxy::probe_proxy_status;
use macdesk_win32::traybridge::{click_tray_item, list_tray_items};
use macdesk_win32::updater::{check_github_update, download_release_asset};
use macdesk_win32::util::{is_os_dark_mode, shell_open};
use macdesk_win32::wallpapers::{
    apply_wallpaper, current_wallpaper, discover_wallpapers, extract_wallpaper_thumb_bgra,
    pick_file_dialog,
};
use macdesk_win32::windows::{
    ensure_taskbar_hidden, get_desktop_icons_visible, scan_desktop_windows, send_reply_to_window,
};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicI32, Ordering};

#[derive(Debug, Default, Serialize, Deserialize)]
struct DismissedNotifs {
    cleared_before_id: i64,
    dismissed_ids: HashSet<i64>,
}

impl DismissedNotifs {
    fn store_path() -> PathBuf {
        macdesk_core::config::ConfigStore::default_data_dir().join("dismissed-notifs.json")
    }

    fn load() -> Self {
        std::fs::read_to_string(Self::store_path())
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default()
    }

    fn save(&self) {
        let p = Self::store_path();
        if let Some(dir) = p.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        if let Ok(json) = serde_json::to_string(self) {
            let _ = std::fs::write(p, json);
        }
    }

    fn is_visible(&self, id: i64) -> bool {
        id > self.cleared_before_id && !self.dismissed_ids.contains(&id)
    }
}
use std::sync::Arc;
use std::time::{Duration, Instant};
use windows::Win32::Foundation::{HWND, LPARAM, WPARAM};
use windows::Win32::UI::WindowsAndMessaging::PostMessageW;

#[derive(Debug, Clone)]
pub enum WorkerCommand {
    RefreshNow,
    ExtractIcon(String),
    ExtractIconsBatch(Vec<String>),
    ApplyWallpaper(String),
    PickLocalWallpaper,
    PickCustomAppForDock,
    SetVolume(u8),
    StepVolume(i32),
    ToggleMute,
    SetAudioDevice(String),
    SetAppVolume(String, u8),
    SetAppMute(String, bool),
    SetBrightness(u8),
    MediaCmd(&'static str),
    LaunchApp(String),
    EmptyRecycleBin,
    SuppressOsd(bool),
    DismissNotif(i64),
    ClearAllNotifs(i64),
    ClickTrayItem { item: TrayAppItem, right_click: bool },
    SetTempTaskbarVisible(bool),
    CheckUpdate { current_version: String, mirror: String },
    DownloadUpdate { url: String, name: String, mirror: String },
    SendWindowReply { hwnd: isize, text: String, restore_hwnd: Option<isize> },
    UpdateConfig(Box<MacDeskConfig>),
}

#[derive(Debug, Clone)]
pub enum WorkerEvent {
    Snapshot(Box<AppSnapshot>),
    IconReady(String, Arc<IconBitmap>),
    PruneTrayIcons(HashSet<String>),
    VolumeOsd { volume: u8, muted: bool },
    BrightnessOsd { brightness: u8 },
    WallpaperApplied(String),
    PickedAppToPin(String),
    UpdateChecked(Box<UpdateStatus>),
    UpdateDownloaded(Result<String, String>),
}

pub struct BackgroundRuntime {
    pub cmd_tx: Sender<WorkerCommand>,
    pub event_rx: Receiver<WorkerEvent>,
    stop: Arc<AtomicBool>,
    own_hwnds: Arc<Mutex<HashSet<isize>>>,
}

impl BackgroundRuntime {
    pub fn start(
        wake_hwnd: isize,
        wake_msg: u32,
        initial_cfg: MacDeskConfig,
        logger: Arc<Logger>,
    ) -> Self {
        let (cmd_tx, cmd_rx) = unbounded::<WorkerCommand>();
        let (event_tx, event_rx) = unbounded::<WorkerEvent>();
        let stop = Arc::new(AtomicBool::new(false));
        let temp_tb_vis = Arc::new(AtomicBool::new(false));
        let force_audio_refresh = Arc::new(AtomicBool::new(false));
        let shared_brightness = Arc::new(AtomicI32::new(brightness::query_ddc_brightness()));
        let bri_written_at: Arc<Mutex<Option<Instant>>> = Arc::new(Mutex::new(None));
        let own_hwnds = Arc::new(Mutex::new(HashSet::new()));
        let dismissed_notifs = Arc::new(Mutex::new(DismissedNotifs::load()));

        let notify_ui = move || unsafe {
            if wake_hwnd != 0 {
                let _ = PostMessageW(
                    Some(HWND(wake_hwnd as *mut _)),
                    wake_msg,
                    WPARAM(0),
                    LPARAM(0),
                );
            }
        };

        // Thread 0: Real-time CoreAudio IAudioEndpointVolumeCallback (<1ms instant OSD for ALL hardware volume keys!)
        {
            let (vtx, vrx) = unbounded::<(u8, bool)>();
            audio::spawn_volume_callback_thread(vtx, stop.clone());
            let ev_tx_v = event_tx.clone();
            let stop_v = stop.clone();
            let notify_v = notify_ui;
            std::thread::Builder::new()
                .name("macdesk-vol-bridge".into())
                .spawn(move || {
                    while !stop_v.load(Ordering::Relaxed) {
                        match vrx.recv_timeout(Duration::from_millis(200)) {
                            Ok((vol, muted)) => {
                                let _ = ev_tx_v.send(WorkerEvent::VolumeOsd { volume: vol, muted });
                                notify_v();
                            }
                            Err(crossbeam_channel::RecvTimeoutError::Timeout) => {}
                            Err(crossbeam_channel::RecvTimeoutError::Disconnected) => break,
                        }
                    }
                })
                .ok();
        }

        // Thread 1: Fast command executor & icon extractor (zero duplicate CPU icon retention!)
        {
            let stop_c = stop.clone();
            let temp_tb_c = temp_tb_vis.clone();
            let force_audio_c = force_audio_refresh.clone();
            let shared_bri_c = shared_brightness.clone();
            let bri_written_c = bri_written_at.clone();
            let ev_tx = event_tx.clone();
            let dismissed_c = dismissed_notifs.clone();
            let log_c = logger.clone();
            let notify = notify_ui;
            let cfg_shared = Arc::new(Mutex::new(initial_cfg.clone()));
            let cfg_for_poll = cfg_shared.clone();

            std::thread::Builder::new()
                .name("macdesk-cmd-worker".into())
                .spawn(move || {
                    while !stop_c.load(Ordering::Relaxed) {
                        let first_cmd = match cmd_rx.recv_timeout(Duration::from_millis(120)) {
                            Ok(c) => c,
                            Err(crossbeam_channel::RecvTimeoutError::Timeout) => continue,
                            Err(crossbeam_channel::RecvTimeoutError::Disconnected) => break,
                        };
                        // Coalesce burst slider drag commands so rapid 180Hz drags NEVER build a queue backlog!
                        let mut batch = Vec::with_capacity(8);
                        let mut latest_vol: Option<u8> = None;
                        let mut latest_bri: Option<u8> = None;
                        let mut latest_app_vols: HashMap<String, u8> = HashMap::new();
                        let mut classify = |c: WorkerCommand| match c {
                            WorkerCommand::SetVolume(v) => latest_vol = Some(v),
                            WorkerCommand::SetBrightness(b) => latest_bri = Some(b),
                            WorkerCommand::SetAppVolume(k, v) => {
                                latest_app_vols.insert(k, v);
                            }
                            other => batch.push(other),
                        };
                        classify(first_cmd);
                        while let Ok(more) = cmd_rx.try_recv() {
                            classify(more);
                        }
                        if let Some(v) = latest_vol {
                            batch.push(WorkerCommand::SetVolume(v));
                        }
                        if let Some(b) = latest_bri {
                            batch.push(WorkerCommand::SetBrightness(b));
                        }
                        for (k, v) in latest_app_vols {
                            batch.push(WorkerCommand::SetAppVolume(k, v));
                        }

                        for cmd in batch {
                            match cmd {
                                WorkerCommand::ExtractIcon(path) => {
                                    if let Some(bmp) = extract_icon_bgra(&path, 96) {
                                        let _ = ev_tx.send(WorkerEvent::IconReady(path, Arc::new(bmp)));
                                        notify();
                                    }
                                }
                                WorkerCommand::ExtractIconsBatch(paths) => {
                                    let mut sent = false;
                                    for path in paths {
                                        if let Some(bmp) = extract_icon_bgra(&path, 96) {
                                            let _ = ev_tx.send(WorkerEvent::IconReady(path, Arc::new(bmp)));
                                            sent = true;
                                        }
                                    }
                                    if sent {
                                        notify();
                                    }
                                }
                                WorkerCommand::ApplyWallpaper(path) => {
                                    if apply_wallpaper(&path) {
                                        if let Some(bmp) = extract_wallpaper_thumb_bgra(&path, 260, 146) {
                                            let key = format!("wall:{}", path.to_ascii_lowercase());
                                            let _ = ev_tx.send(WorkerEvent::IconReady(key, Arc::new(bmp)));
                                        }
                                        let _ = ev_tx.send(WorkerEvent::WallpaperApplied(path));
                                        notify();
                                    }
                                }
                                WorkerCommand::PickLocalWallpaper => {
                                    let ev_tx2 = ev_tx.clone();
                                    let notify2 = notify;
                                    std::thread::spawn(move || {
                                        if let Some(picked) = pick_file_dialog(
                                            "选择桌面壁纸图片",
                                            "图片文件 (*.jpg;*.jpeg;*.png;*.bmp;*.webp)",
                                            "*.jpg;*.jpeg;*.png;*.bmp;*.webp",
                                        ) {
                                            if apply_wallpaper(&picked) {
                                                if let Some(bmp) = extract_wallpaper_thumb_bgra(&picked, 260, 146) {
                                                    let key = format!("wall:{}", picked.to_ascii_lowercase());
                                                    let _ = ev_tx2.send(WorkerEvent::IconReady(key, Arc::new(bmp)));
                                                }
                                                let _ = ev_tx2.send(WorkerEvent::WallpaperApplied(picked));
                                                notify2();
                                            }
                                        }
                                    });
                                }
                                WorkerCommand::PickCustomAppForDock => {
                                    let ev_tx2 = ev_tx.clone();
                                    let notify2 = notify;
                                    std::thread::spawn(move || {
                                        if let Some(picked) = pick_file_dialog(
                                            "选择要添加到程序坞的应用",
                                            "应用程序 (*.exe;*.lnk)",
                                            "*.exe;*.lnk",
                                        ) {
                                            let _ = ev_tx2.send(WorkerEvent::PickedAppToPin(picked));
                                            notify2();
                                        }
                                    });
                                }
                                WorkerCommand::SetVolume(v) => {
                                    audio::set_master_volume(v);
                                    force_audio_c.store(true, Ordering::Relaxed);
                                    let _ = ev_tx.send(WorkerEvent::VolumeOsd {
                                        volume: v,
                                        muted: v == 0,
                                    });
                                    notify();
                                }
                                WorkerCommand::StepVolume(d) => {
                                    let (v, m) = audio::step_master_volume(d);
                                    force_audio_c.store(true, Ordering::Relaxed);
                                    let _ = ev_tx.send(WorkerEvent::VolumeOsd { volume: v, muted: m });
                                    notify();
                                }
                                WorkerCommand::ToggleMute => {
                                    let (v, m) = audio::toggle_master_mute();
                                    force_audio_c.store(true, Ordering::Relaxed);
                                    let _ = ev_tx.send(WorkerEvent::VolumeOsd { volume: v, muted: m });
                                    notify();
                                }
                                WorkerCommand::SetAudioDevice(id) => {
                                    audio::set_default_audio_device(&id);
                                    force_audio_c.store(true, Ordering::Relaxed);
                                }
                                WorkerCommand::SetAppVolume(key, vol) => {
                                    audio::set_app_session_volume(&key, vol, None);
                                    force_audio_c.store(true, Ordering::Relaxed);
                                }
                                WorkerCommand::SetAppMute(key, muted) => {
                                    audio::set_app_session_volume(&key, 0, Some(muted));
                                    force_audio_c.store(true, Ordering::Relaxed);
                                }
                                WorkerCommand::SetBrightness(b) => {
                                    shared_bri_c.store(b as i32, Ordering::Relaxed);
                                    *bri_written_c.lock() = Some(Instant::now());
                                    let _ = brightness::set_ddc_brightness(b);
                                    let _ = ev_tx.send(WorkerEvent::BrightnessOsd { brightness: b });
                                    notify();
                                }
                                WorkerCommand::MediaCmd(act) => {
                                    media::media_control(act);
                                }
                                WorkerCommand::LaunchApp(p) => {
                                    shell_open(&p, "");
                                }
                                WorkerCommand::EmptyRecycleBin => {
                                    macdesk_win32::net_stats::empty_recycle_bin();
                                }
                                WorkerCommand::SuppressOsd(hide) => {
                                    suppress_win10_native_osd(hide);
                                }
                                WorkerCommand::DismissNotif(id) => {
                                    let mut d = dismissed_c.lock();
                                    d.dismissed_ids.insert(id);
                                    if d.dismissed_ids.len() > 2048 {
                                        d.dismissed_ids.clear();
                                    }
                                    d.save();
                                }
                                WorkerCommand::ClearAllNotifs(max_id) => {
                                    let mut d = dismissed_c.lock();
                                    if max_id > d.cleared_before_id {
                                        d.cleared_before_id = max_id;
                                    }
                                    let cutoff = d.cleared_before_id;
                                    d.dismissed_ids.retain(|&id| id > cutoff);
                                    d.save();
                                }
                                WorkerCommand::ClickTrayItem { item, right_click } => {
                                    click_tray_item(&item, right_click);
                                }
                                WorkerCommand::SetTempTaskbarVisible(vis) => {
                                    temp_tb_c.store(vis, Ordering::Relaxed);
                                }
                                WorkerCommand::CheckUpdate {
                                    current_version,
                                    mirror,
                                } => {
                                    let ev_tx2 = ev_tx.clone();
                                    let log2 = log_c.clone();
                                    let notify2 = notify;
                                    std::thread::spawn(move || {
                                        log2.info("updater", format!("开始检查 GitHub 更新 (当前 v{current_version}, 镜像=\"{mirror}\")"));
                                        let st = check_github_update(&current_version, &mirror);
                                        if st.error.is_empty() {
                                            log2.info("updater", &st.status_text);
                                        } else {
                                            log2.warn("updater", format!("更新检查失败: {}", st.error));
                                        }
                                        let _ = ev_tx2.send(WorkerEvent::UpdateChecked(Box::new(st)));
                                        notify2();
                                    });
                                }
                                WorkerCommand::DownloadUpdate { url, name, mirror } => {
                                    let ev_tx2 = ev_tx.clone();
                                    let log2 = log_c.clone();
                                    let notify2 = notify;
                                    std::thread::spawn(move || {
                                        log2.info("updater", format!("开始下载更新包: {name}"));
                                        let res = download_release_asset(&url, &name, &mirror)
                                            .map(|p| p.to_string_lossy().to_string())
                                            .map_err(|e| e.to_string());
                                        match &res {
                                            Ok(p) => log2.info("updater", format!("更新包下载完成: {p}")),
                                            Err(e) => log2.error("updater", format!("更新包下载失败: {e}")),
                                        }
                                        let _ = ev_tx2.send(WorkerEvent::UpdateDownloaded(res));
                                        notify2();
                                    });
                                }
                                WorkerCommand::SendWindowReply {
                                    hwnd,
                                    text,
                                    restore_hwnd,
                                } => {
                                    send_reply_to_window(hwnd, &text, restore_hwnd);
                                }
                                WorkerCommand::UpdateConfig(c) => {
                                    *cfg_shared.lock() = *c;
                                }
                                WorkerCommand::RefreshNow => {
                                    force_audio_c.store(true, Ordering::Relaxed);
                                }
                            }
                        }
                    }
                })
                .ok();

            // Thread 2: Non-blocking system/window/media/audio/stats/notif/AI-quota poller
            let stop_p = stop.clone();
            let temp_tb_p = temp_tb_vis.clone();
            let force_audio_p = force_audio_refresh.clone();
            let shared_bri_p = shared_brightness.clone();
            let bri_written_p = bri_written_at.clone();
            let ev_tx_p = event_tx.clone();
            let hwnds_p = own_hwnds.clone();
            let dismissed_p = dismissed_notifs.clone();
            let log_p = logger.clone();
            let notify_p = notify_ui;

            std::thread::Builder::new()
                .name("macdesk-sys-poller".into())
                .spawn(move || {
                    let mut stats_sampler = StatsSampler::default();
                    let mut cached_catalog = Vec::new();
                    let mut cached_wallpapers = Vec::new();
                    let mut cached_cur_wall = current_wallpaper();
                    let mut cached_downloads = Vec::new();
                    let mut cached_notifs = Vec::new();
                    let mut cached_tray = Vec::new();
                    let mut cached_ai = collect_local_ai_quota(&cfg_for_poll.lock().ai_quota);
                    let mut cached_proxy = {
                        let c = cfg_for_poll.lock();
                        probe_proxy_status(
                            &c.stage_wall.proxy_controller_url,
                            &c.stage_wall.proxy_secret,
                        )
                    };
                    let mut cached_brightness = shared_bri_p.load(Ordering::Relaxed);
                    let mut cached_audio = audio::query_audio_state();
                    let mut cached_media = media::query_media_state();
                    let mut cached_stats = stats_sampler.sample(cached_brightness);
                    let mut cached_privacy = check_privacy_in_use();

                    let mut last_slow = Instant::now() - Duration::from_secs(10);
                    let mut last_med = Instant::now();
                    let mut last_very_slow = Instant::now() - Duration::from_secs(40);
                    let mut seen_icons: HashSet<String> = HashSet::new();
                    let mut last_log_rev: u64 = 0;
                    let mut cached_logs: Vec<String> = Vec::new();
                    let log_file_path_str = log_p.log_file().to_string_lossy().to_string();

                    while !stop_p.load(Ordering::Relaxed) {
                        let cfg = cfg_for_poll.lock().clone();
                        let own = hwnds_p.lock().clone();
                        let scan = scan_desktop_windows(&own, 34, 78);

                        // Lazily extract crisp normalized macOS-squircle HICONs directly for GPU upload
                        // (zero duplicate CPU-side bitmap retention after upload!)
                        for w in &scan.windows {
                            let key = if !w.exe_path.is_empty() {
                                w.exe_path.clone()
                            } else {
                                format!("hwnd:{}", w.hwnd)
                            };
                            if seen_icons.insert(key.clone()) {
                                let is_uwp = w.exe_path.to_ascii_lowercase().ends_with("applicationframehost.exe");
                                let bmp_opt = if is_uwp || w.exe_path.is_empty() {
                                    extract_window_icon_bgra(w.hwnd, 112)
                                        .or_else(|| extract_icon_bgra(&w.exe_path, 112))
                                } else {
                                    extract_icon_bgra(&w.exe_path, 112)
                                        .or_else(|| extract_window_icon_bgra(w.hwnd, 112))
                                };
                                if let Some(bmp) = bmp_opt {
                                    let _ = ev_tx_p.send(WorkerEvent::IconReady(key, Arc::new(bmp)));
                                }
                            }
                        }
                        for pin in &cfg.pins {
                            if !pin.path.is_empty() && seen_icons.insert(pin.path.clone()) {
                                if let Some(bmp) = extract_icon_bgra(&pin.path, 112) {
                                    let _ = ev_tx_p.send(WorkerEvent::IconReady(pin.path.clone(), Arc::new(bmp)));
                                }
                            }
                        }

                        let audio_dirty = force_audio_p.swap(false, Ordering::Relaxed);
                        if audio_dirty {
                            cached_audio = audio::query_audio_state();
                        }
                        cached_brightness = shared_bri_p.load(Ordering::Relaxed);
                        cached_stats.brightness = cached_brightness;

                        if last_med.elapsed() >= Duration::from_millis(1200) {
                            last_med = Instant::now();
                            if !audio_dirty {
                                cached_audio = audio::query_audio_state();
                            }
                            cached_media = media::query_media_state();
                            cached_stats = stats_sampler.sample(cached_brightness);
                            cached_privacy = check_privacy_in_use();
                            if cfg.osd.replace_native {
                                suppress_win10_native_osd(true);
                            }
                            if cfg.taskbar.mode == "hidden" && !temp_tb_p.load(Ordering::Relaxed) {
                                if ensure_taskbar_hidden() {
                                    log_p.debug("taskbar", "检测到 Win10 任务栏尝试重显，已重新隐藏");
                                }
                            }
                        }

                        if last_slow.elapsed() >= Duration::from_secs(4) {
                            last_slow = Instant::now();
                            // Sync external/Fn-key brightness changes smoothly when user is not actively dragging
                            let recent_write = bri_written_p
                                .lock()
                                .is_some_and(|t| t.elapsed() < Duration::from_secs(3));
                            if !recent_write {
                                let hw_bri = brightness::query_ddc_brightness();
                                if hw_bri >= 0 {
                                    shared_bri_p.store(hw_bri, Ordering::Relaxed);
                                    cached_stats.brightness = hw_bri;
                                }
                            }
                            let raw_notifs = read_windows_notifications(25);
                            {
                                let d = dismissed_p.lock();
                                cached_notifs = raw_notifs
                                    .into_iter()
                                    .filter(|n| d.is_visible(n.id))
                                    .collect();
                            }
                            cached_tray = list_tray_items();
                            let mut active_tray_keys: HashSet<String> = HashSet::with_capacity(cached_tray.len());
                            for t in &cached_tray {
                                if !t.icon_key.is_empty() {
                                    active_tray_keys.insert(t.icon_key.clone());
                                    if seen_icons.insert(t.icon_key.clone()) {
                                        let bmp_opt = extract_tray_hicon_bgra(t.h_icon, 48).or_else(|| {
                                            if !t.is_system && !t.exe_path.is_empty() {
                                                extract_icon_bgra(&t.exe_path, 64)
                                            } else {
                                                None
                                            }
                                        });
                                        if let Some(bmp) = bmp_opt {
                                            let _ = ev_tx_p.send(WorkerEvent::IconReady(
                                                t.icon_key.clone(),
                                                Arc::new(bmp),
                                            ));
                                        }
                                    }
                                }
                            }
                            // Prune stale dynamic tray HICON keys from both seen_icons and GPU cache!
                            let before_seen = seen_icons.len();
                            seen_icons.retain(|k| !k.starts_with("tray:") || active_tray_keys.contains(k));
                            if seen_icons.len() < before_seen {
                                let _ = ev_tx_p.send(WorkerEvent::PruneTrayIcons(active_tray_keys));
                            }
                            cached_downloads = list_recent_downloads(24);
                            cached_ai = collect_local_ai_quota(&cfg.ai_quota);
                            cached_proxy = probe_proxy_status(
                                &cfg.stage_wall.proxy_controller_url,
                                &cfg.stage_wall.proxy_secret,
                            );
                        }

                        if last_very_slow.elapsed() >= Duration::from_secs(30) {
                            last_very_slow = Instant::now();
                            cached_catalog = scan_app_catalog();
                            for app in cached_catalog.iter().take(48) {
                                if !app.icon_key.is_empty() && seen_icons.insert(app.icon_key.clone()) {
                                    if let Some(bmp) = extract_icon_bgra(&app.icon_key, 96) {
                                        let _ = ev_tx_p.send(WorkerEvent::IconReady(
                                            app.icon_key.clone(),
                                            Arc::new(bmp),
                                        ));
                                    }
                                }
                            }
                            cached_wallpapers = discover_wallpapers();
                            cached_cur_wall = current_wallpaper();
                            for w in &cached_wallpapers {
                                if seen_icons.insert(w.thumb_key.clone()) {
                                    if let Some(bmp) = extract_wallpaper_thumb_bgra(&w.path, 260, 146) {
                                        let _ = ev_tx_p.send(WorkerEvent::IconReady(
                                            w.thumb_key.clone(),
                                            Arc::new(bmp),
                                        ));
                                    }
                                }
                            }
                        }

                        // Always filter cached_notifs against dismissed_p on EVERY snapshot tick so cleared
                        // notifications NEVER bounce back during the 4-second slow poll interval!
                        {
                            let d = dismissed_p.lock();
                            cached_notifs.retain(|n| d.is_visible(n.id));
                        }

                        // Refresh in-memory logs ONLY when logger revision actually incremented (0 disk I/O!)
                        let cur_rev = log_p.revision();
                        if cur_rev != last_log_rev {
                            last_log_rev = cur_rev;
                            cached_logs = log_p.read_tail_lines(120);
                        }

                        let snap = AppSnapshot {
                            active_hwnd: scan.active_hwnd,
                            active_app_name: scan.active_app_name,
                            active_window_title: scan.active_window_title,
                            fullscreen_active: scan.fullscreen_active,
                            primary_has_maximized: scan.primary_has_maximized,
                            dock_overlapped: scan.dock_overlapped,
                            windows: scan.windows,
                            audio: cached_audio.clone(),
                            media: cached_media.clone(),
                            stats: cached_stats.clone(),
                            notifications: cached_notifs.clone(),
                            tray_items: cached_tray.clone(),
                            ai_quota: cached_ai.clone(),
                            proxy: cached_proxy.clone(),
                            update: UpdateStatus::default(),
                            recent_logs: cached_logs.clone(),
                            log_file_path: log_file_path_str.clone(),
                            log_file_size_kb: log_p.file_size_kb(),
                            catalog: cached_catalog.clone(),
                            wallpapers: cached_wallpapers.clone(),
                            current_wallpaper: cached_cur_wall.clone(),
                            downloads: cached_downloads.clone(),
                            dark_mode_os: is_os_dark_mode(),
                            desktop_icons_visible: get_desktop_icons_visible(),
                            keep_awake: false,
                            night_shift: cfg.night_shift.enabled,
                            mic_in_use: cached_privacy.0,
                            cam_in_use: cached_privacy.1,
                        };

                        let _ = ev_tx_p.send(WorkerEvent::Snapshot(Box::new(snap)));
                        notify_p();

                        std::thread::sleep(Duration::from_millis(450));
                    }
                })
                .ok();
        }

        Self {
            cmd_tx,
            event_rx,
            stop,
            own_hwnds,
        }
    }

    pub fn register_own_hwnd(&self, hwnd: isize) {
        self.own_hwnds.lock().insert(hwnd);
    }

    pub fn send(&self, cmd: WorkerCommand) {
        let _ = self.cmd_tx.send(cmd);
    }
}

impl Drop for BackgroundRuntime {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
    }
}

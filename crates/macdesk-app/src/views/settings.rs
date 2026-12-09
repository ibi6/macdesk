use crate::actions::AppAction;
use macdesk_core::config::{format_hotkey_combo, KeysConfig, MacDeskConfig};
use macdesk_core::state::AppSnapshot;
use macdesk_gfx::canvas::{GlassCanvas, RectF};
use macdesk_gfx::device::{GpuDevice, TextAlign, TextWeight};
use macdesk_gfx::surface::{ComposedWindow, MouseButton, WindowEvent, WindowSpec};
use macdesk_gfx::theme::{Color, Theme};
use macdesk_gfx::widgets_ui::{draw_mac_slider, draw_mac_switch, draw_pill_button, slider_value_from_x};
use macdesk_win32::keyhook::{current_modifier_state, set_hotkey_recording};
use macdesk_win32::updater::{GITHUB_ISSUES_URL, GITHUB_RELEASES_URL, GITHUB_REPO, GITHUB_URL};

#[derive(Clone)]
enum SettingHit {
    Tab(usize),
    Close,
    Minimize,
    Recenter,
    Toggle(&'static str),
    Choice(&'static str, String),
    RecordHotkey(&'static str),
    ResetHotkeys,
    Action(AppAction),
}

struct SliderHit {
    rect: RectF,
    key: &'static str,
    min: f32,
    max: f32,
}

/// Full Native Direct2D + DirectWrite Liquid Glass Preferences Window (zero WebView / zero Electron!):
/// 9 Sidebar Tabs covering Appearance, Wallpaper & Desktop Studio, Dock, MenuBar, Dynamic Island,
/// Widgets, Stage Wall & AI Quota, Shortcuts & Hot Corners, and Live Diagnostics.
pub struct SettingsView {
    pub win: ComposedWindow,
    pub open: bool,
    pub minimized: bool,
    pub active_tab: usize,
    needs_front: bool,
    screen_w: i32,
    screen_h: i32,
    wall_scroll: f32,
    wall_max_scroll: f32,
    log_scroll: f32,
    log_max_scroll: f32,
    hits: Vec<(RectF, SettingHit)>,
    sliders: Vec<SliderHit>,
    dragging_window: bool,
    drag_offset: (f32, f32),
    last_drag_paint: std::time::Instant,
    dragging_slider: Option<&'static str>,
    recording_hotkey: Option<&'static str>,
    hover_pos: Option<(f32, f32)>,
    last_hover_sig: Option<(usize, bool)>,
    pub dirty: bool,
}

impl SettingsView {
    const W: i32 = 856;
    const H: i32 = 608;
    const TAB_COUNT: usize = 10;

    pub fn new(screen_w: i32, screen_h: i32) -> anyhow::Result<Self> {
        let mut win = ComposedWindow::new(
            "MacDesk 偏好设置",
            WindowSpec {
                x: 0,
                y: 0,
                width: Self::W,
                height: Self::H,
                topmost: false,
                no_activate: false,
                accept_drops: false,
                desktop_layer: false,
            },
        )?;
        let dpi = win.dpi_scale.max(0.5);
        let pw = (Self::W as f32 * dpi).round() as i32;
        let ph = (Self::H as f32 * dpi).round() as i32;
        win.set_bounds(
            ((screen_w - pw) / 2).max(0),
            ((screen_h - ph) / 2).max(0),
            Self::W,
            Self::H,
        );
        Ok(Self {
            win,
            open: false,
            minimized: false,
            active_tab: 0,
            needs_front: false,
            screen_w,
            screen_h,
            wall_scroll: 0.0,
            wall_max_scroll: 0.0,
            log_scroll: 0.0,
            log_max_scroll: 0.0,
            hits: Vec::new(),
            sliders: Vec::new(),
            dragging_window: false,
            drag_offset: (0.0, 0.0),
            last_drag_paint: std::time::Instant::now() - std::time::Duration::from_secs(1),
            dragging_slider: None,
            recording_hotkey: None,
            hover_pos: None,
            last_hover_sig: None,
            dirty: false,
        })
    }

    /// Opens or restores Settings and ALWAYS raises it cleanly to the foreground Z-order!
    pub fn open_tab(&mut self, tab: usize) {
        self.active_tab = tab.min(Self::TAB_COUNT - 1);
        self.open = true;
        self.minimized = false;
        self.needs_front = true;
        self.last_hover_sig = None;
        self.dirty = true;
    }

    fn stop_recording(&mut self) {
        if self.recording_hotkey.is_some() {
            self.recording_hotkey = None;
            set_hotkey_recording(false);
            self.dirty = true;
        }
    }

    pub fn minimize(&mut self) {
        self.stop_recording();
        self.minimized = true;
        if self.dragging_window || self.dragging_slider.is_some() {
            self.win.release_capture();
        }
        self.dragging_window = false;
        self.dragging_slider = None;
        self.hover_pos = None;
        self.last_hover_sig = None;
        self.win.hide_and_release();
        self.dirty = false;
    }

    pub fn close(&mut self) {
        self.stop_recording();
        self.open = false;
        self.minimized = false;
        self.needs_front = false;
        if self.dragging_window || self.dragging_slider.is_some() {
            self.win.release_capture();
        }
        self.dragging_window = false;
        self.dragging_slider = None;
        self.hover_pos = None;
        self.last_hover_sig = None;
        self.win.hide_and_release();
        self.dirty = false;
    }

    pub fn update_screen_metrics(&mut self, screen_w: i32, screen_h: i32) {
        self.win.refresh_dpi_scale();
        self.screen_w = screen_w;
        self.screen_h = screen_h;
        let dpi = self.win.dpi_scale.max(0.5);
        let pw = (Self::W as f32 * dpi).round() as i32;
        let ph = (Self::H as f32 * dpi).round() as i32;
        self.win.set_bounds(
            ((screen_w - pw) / 2).max(0),
            ((screen_h - ph) / 2).max(0),
            Self::W,
            Self::H,
        );
        if self.open && !self.minimized {
            self.dirty = true;
        }
    }

    pub fn handle_events(&mut self, cfg: &mut MacDeskConfig, actions: &mut Vec<AppAction>) {
        for ev in self.win.drain_events() {
            match ev {
                WindowEvent::CloseRequested => {
                    self.close();
                }
                WindowEvent::Deactivated => {
                    self.stop_recording();
                }
                WindowEvent::KeyDown { vk } => {
                    if let Some(slot_key) = self.recording_hotkey {
                        if vk == 0x1B {
                            // Esc cancels shortcut recording without closing Settings
                            self.stop_recording();
                        } else if vk == 0x08 || vk == 0x2E {
                            // Backspace / Delete disables this shortcut cleanly
                            Self::set_hotkey_enabled(cfg, slot_key, false);
                            self.stop_recording();
                            actions.push(AppAction::SaveConfig);
                        } else {
                            let (ctrl, alt, shift) = current_modifier_state();
                            if let Some(combo) = format_hotkey_combo(ctrl, alt, shift, vk) {
                                Self::set_hotkey_combo(cfg, slot_key, combo);
                                self.stop_recording();
                                actions.push(AppAction::SaveConfig);
                            }
                        }
                    } else if vk == 0x1B {
                        self.close();
                    }
                }
                WindowEvent::CaptureLost => {
                    if self.dragging_slider.is_some() {
                        actions.push(AppAction::SaveConfig);
                    }
                    self.dragging_window = false;
                    self.dragging_slider = None;
                }
                WindowEvent::Wheel { delta, .. } => {
                    let step = -(delta as f32 / 120.0) * 56.0;
                    if self.active_tab == 1 && self.wall_max_scroll > 0.0 {
                        self.wall_scroll = (self.wall_scroll + step).clamp(0.0, self.wall_max_scroll);
                        self.dirty = true;
                    } else if self.active_tab == 9 && self.log_max_scroll > 0.0 {
                        self.log_scroll = (self.log_scroll + step).clamp(0.0, self.log_max_scroll);
                        self.dirty = true;
                    }
                }
                WindowEvent::PointerMove { x, y } => {
                    self.hover_pos = Some((x, y));
                    if self.dragging_window {
                        let (gx, gy) = macdesk_win32::windows::get_cursor_pos();
                        let nx = gx - (self.drag_offset.0 * self.win.dpi_scale).round() as i32;
                        let ny = gy - (self.drag_offset.1 * self.win.dpi_scale).round() as i32;
                        if nx != self.win.x || ny != self.win.y {
                            self.win.set_bounds(nx, ny, Self::W, Self::H);
                            if self.last_drag_paint.elapsed() >= std::time::Duration::from_millis(16) {
                                self.last_drag_paint = std::time::Instant::now();
                                self.dirty = true;
                            }
                        }
                    } else if let Some(skey) = self.dragging_slider {
                        if let Some(sh) = self.sliders.iter().find(|s| s.key == skey) {
                            let pct = slider_value_from_x(sh.rect, x) as f32 / 100.0;
                            let val = sh.min + (sh.max - sh.min) * pct;
                            Self::apply_slider(cfg, skey, val, actions);
                            self.dirty = true;
                        }
                    } else {
                        let hit_idx = self
                            .hits
                            .iter()
                            .position(|(r, _)| r.contains(x, y))
                            .unwrap_or(usize::MAX);
                        let tl_hov = RectF::new(20.0, 20.0, 62.0, 18.0).contains(x, y);
                        let sig = Some((hit_idx, tl_hov));
                        if sig != self.last_hover_sig {
                            self.last_hover_sig = sig;
                            self.dirty = true;
                        }
                    }
                }
                WindowEvent::PointerLeave => {
                    self.hover_pos = None;
                    if self
                        .last_hover_sig
                        .take()
                        .is_some_and(|(idx, tl)| idx != usize::MAX || tl)
                    {
                        self.dirty = true;
                    }
                }
                WindowEvent::PointerUp {
                    button: MouseButton::Left,
                    ..
                } => {
                    if self.dragging_window || self.dragging_slider.is_some() {
                        self.win.release_capture();
                    }
                    if self.dragging_slider.is_some() {
                        actions.push(AppAction::SaveConfig);
                    }
                    self.dragging_window = false;
                    self.dragging_slider = None;
                }
                WindowEvent::PointerDown {
                    x,
                    y,
                    button: MouseButton::Left,
                } => {
                    // Clicking anywhere on Settings ensures it rises cleanly to the foreground
                    self.win.bring_to_front();

                    // Sliders
                    if let Some(sh) = self
                        .sliders
                        .iter()
                        .find(|s| s.rect.inset(-8.0, -7.0).contains(x, y))
                    {
                        let key = sh.key;
                        let pct = slider_value_from_x(sh.rect, x) as f32 / 100.0;
                        let val = sh.min + (sh.max - sh.min) * pct;
                        self.dragging_slider = Some(key);
                        self.win.set_capture();
                        Self::apply_slider(cfg, key, val, actions);
                        self.dirty = true;
                        continue;
                    }
                    // Interactive hits
                    if let Some((_, hit)) = self.hits.iter().find(|(r, _)| r.contains(x, y)).cloned()
                    {
                        match hit {
                            SettingHit::Tab(idx) => {
                                self.stop_recording();
                                self.active_tab = idx;
                                self.wall_scroll = 0.0;
                                self.log_scroll = 0.0;
                                self.last_hover_sig = None;
                                self.dirty = true;
                            }
                            SettingHit::Close => self.close(),
                            SettingHit::Minimize => self.minimize(),
                            SettingHit::Recenter => {
                                let dpi = self.win.dpi_scale.max(0.5);
                                let pw = (Self::W as f32 * dpi).round() as i32;
                                let ph = (Self::H as f32 * dpi).round() as i32;
                                self.win.set_bounds(
                                    ((self.screen_w - pw) / 2).max(0),
                                    ((self.screen_h - ph) / 2).max(0),
                                    Self::W,
                                    Self::H,
                                );
                                self.dirty = true;
                            }
                            SettingHit::Toggle(k) => {
                                self.stop_recording();
                                Self::apply_toggle(cfg, k, actions);
                                actions.push(AppAction::SaveConfig);
                                self.dirty = true;
                            }
                            SettingHit::Choice(k, v) => {
                                self.stop_recording();
                                Self::apply_choice(cfg, k, v, actions);
                                if k != "theme" {
                                    actions.push(AppAction::SaveConfig);
                                }
                                self.dirty = true;
                            }
                            SettingHit::RecordHotkey(slot) => {
                                if self.recording_hotkey == Some(slot) {
                                    self.stop_recording();
                                } else {
                                    self.recording_hotkey = Some(slot);
                                    set_hotkey_recording(true);
                                    self.dirty = true;
                                }
                            }
                            SettingHit::ResetHotkeys => {
                                self.stop_recording();
                                let def = KeysConfig::default();
                                cfg.keys.global_enabled = def.global_enabled;
                                cfg.keys.launchpad = def.launchpad;
                                cfg.keys.switcher = def.switcher;
                                cfg.keys.stage_wall = def.stage_wall;
                                cfg.keys.color_picker = def.color_picker;
                                cfg.keys.toggle_taskbar = def.toggle_taskbar;
                                cfg.keys.window_snap_enabled = def.window_snap_enabled;
                                actions.push(AppAction::SaveConfig);
                                self.dirty = true;
                            }
                            SettingHit::Action(act) => {
                                self.stop_recording();
                                actions.push(act);
                                self.dirty = true;
                            }
                        }
                        continue;
                    }
                    self.stop_recording();
                    // Titlebar drag
                    if y <= 54.0 {
                        self.dragging_window = true;
                        self.drag_offset = (x, y);
                        self.win.set_capture();
                    }
                }
                _ => {}
            }
        }
    }

    fn apply_slider(cfg: &mut MacDeskConfig, key: &str, val: f32, actions: &mut Vec<AppAction>) {
        match key {
            "dock.iconSize" => cfg.dock.icon_size = val.round().clamp(32.0, 68.0),
            "dock.magnifySize" => cfg.dock.magnify_size = val.round().clamp(56.0, 112.0),
            "dock.magnifyRange" => cfg.dock.magnify_range = (val * 10.0).round() / 10.0,
            "dock.iconGap" => cfg.dock.icon_gap = val.round().clamp(2.0, 16.0),
            "glass.blur" => {
                let b = val.round().clamp(0.0, 100.0) as u8;
                if cfg.glass_blur != b {
                    cfg.glass_blur = b;
                    actions.push(AppAction::SetGlassBlur(b));
                }
            }
            "glass.opacity" => {
                let o = val.round().clamp(20.0, 100.0) as u8;
                if cfg.glass_opacity != o {
                    cfg.glass_opacity = o;
                    actions.push(AppAction::SetGlassOpacity(o));
                }
            }
            "nightShift.warmth" => {
                let w = val.round().clamp(10.0, 90.0) as u8;
                cfg.night_shift.warmth = w;
                actions.push(AppAction::SetNightShiftWarmth(w));
            }
            _ => {}
        }
    }

    fn apply_toggle(cfg: &mut MacDeskConfig, key: &str, actions: &mut Vec<AppAction>) {
        match key {
            "launchAtLogin" => {
                cfg.launch_at_login = !cfg.launch_at_login;
                macdesk_win32::util::set_launch_at_login(cfg.launch_at_login);
            }
            "desktopIcons" => actions.push(AppAction::ToggleDesktopIcons),
            "dock.enabled" => cfg.dock.enabled = !cfg.dock.enabled,
            "dock.reserve" => cfg.dock.reserve = !cfg.dock.reserve,
            "dock.magnify" => cfg.dock.magnify = !cfg.dock.magnify,
            "dock.bounce" => cfg.dock.bounce = !cfg.dock.bounce,
            "dock.showPreview" => cfg.dock.show_preview = !cfg.dock.show_preview,
            "dock.showTooltip" => cfg.dock.show_tooltip = !cfg.dock.show_tooltip,
            "dock.adaptiveBackdrop" => cfg.dock.adaptive_backdrop = !cfg.dock.adaptive_backdrop,
            "dock.showFinder" => cfg.dock.show_finder = !cfg.dock.show_finder,
            "dock.showLaunchpad" => cfg.dock.show_launchpad = !cfg.dock.show_launchpad,
            "dock.showDownloads" => cfg.dock.show_downloads = !cfg.dock.show_downloads,
            "dock.showTrash" => cfg.dock.show_trash = !cfg.dock.show_trash,
            "dock.showSettings" => cfg.dock.show_settings = !cfg.dock.show_settings,
            "menubar.enabled" => cfg.menubar.enabled = !cfg.menubar.enabled,
            "menubar.reserve" => cfg.menubar.reserve = !cfg.menubar.reserve,
            "menubar.showDate" => cfg.menubar.show_date = !cfg.menubar.show_date,
            "menubar.showSeconds" => cfg.menubar.show_seconds = !cfg.menubar.show_seconds,
            "menubar.showStats" => cfg.menubar.show_stats = !cfg.menubar.show_stats,
            "menubar.showNetSpeed" => cfg.menubar.show_net_speed = !cfg.menubar.show_net_speed,
            "island.enabled" => cfg.island.enabled = !cfg.island.enabled,
            "island.takeoverOsd" => cfg.island.takeover_osd = !cfg.island.takeover_osd,
            "widgets.enabled" => cfg.widgets.enabled = !cfg.widgets.enabled,
            "widgets.clock" => cfg.widgets.clock = !cfg.widgets.clock,
            "widgets.stats" => cfg.widgets.stats = !cfg.widgets.stats,
            "widgets.media" => cfg.widgets.media = !cfg.widgets.media,
            "aiQuota.enabled" => cfg.ai_quota.enabled = !cfg.ai_quota.enabled,
            "aiQuota.showInMenuBar" => cfg.ai_quota.show_in_menu_bar = !cfg.ai_quota.show_in_menu_bar,
            "stageWall.showInMenuBar" => cfg.stage_wall.show_in_menu_bar = !cfg.stage_wall.show_in_menu_bar,
            "nightShift.enabled" => actions.push(AppAction::ToggleNightShift),
            "hotCorners.enabled" => cfg.hot_corners.enabled = !cfg.hot_corners.enabled,
            "keys.interceptWinA" => cfg.keys.intercept_win_a = !cfg.keys.intercept_win_a,
            "keys.globalEnabled" => cfg.keys.global_enabled = !cfg.keys.global_enabled,
            "keys.launchpad.enabled" => cfg.keys.launchpad.enabled = !cfg.keys.launchpad.enabled,
            "keys.switcher.enabled" => cfg.keys.switcher.enabled = !cfg.keys.switcher.enabled,
            "keys.stageWall.enabled" => cfg.keys.stage_wall.enabled = !cfg.keys.stage_wall.enabled,
            "keys.colorPicker.enabled" => {
                cfg.keys.color_picker.enabled = !cfg.keys.color_picker.enabled;
            }
            "keys.toggleTaskbar.enabled" => {
                cfg.keys.toggle_taskbar.enabled = !cfg.keys.toggle_taskbar.enabled;
            }
            "keys.windowSnap.enabled" => {
                cfg.keys.window_snap_enabled = !cfg.keys.window_snap_enabled;
            }
            "osd.replaceNative" => cfg.osd.replace_native = !cfg.osd.replace_native,
            "updates.autoCheck" => cfg.updates.auto_check = !cfg.updates.auto_check,
            "logging.debug" => actions.push(AppAction::ToggleDebugLogging),
            _ => {}
        }
    }

    fn apply_choice(cfg: &mut MacDeskConfig, key: &str, val: String, actions: &mut Vec<AppAction>) {
        match key {
            "theme" => actions.push(AppAction::SetThemeMode(val)),
            "glassStyle" => cfg.glass_style = val,
            "renderer" => cfg.renderer = val,
            "taskbar.mode" => actions.push(AppAction::SetTaskbarMode(val)),
            "dock.hoverStyle" => cfg.dock.hover_style = val,
            "dock.revealSensitivity" => cfg.dock.reveal_sensitivity = val,
            "dock.hideMode" => {
                cfg.dock.auto_hide = val == "always";
                cfg.dock.hide_mode = val;
            }
            "island.placement" => cfg.island.placement = val,
            "keys.winKeyAction" => cfg.keys.win_key_action = val,
            "updates.mirror" => cfg.updates.mirror = val,
            _ => {}
        }
    }

    fn set_hotkey_combo(cfg: &mut MacDeskConfig, slot: &str, combo: String) {
        match slot {
            "launchpad" => {
                cfg.keys.launchpad.combo = combo;
                cfg.keys.launchpad.enabled = true;
            }
            "switcher" => {
                cfg.keys.switcher.combo = combo;
                cfg.keys.switcher.enabled = true;
            }
            "stageWall" => {
                cfg.keys.stage_wall.combo = combo;
                cfg.keys.stage_wall.enabled = true;
            }
            "colorPicker" => {
                cfg.keys.color_picker.combo = combo;
                cfg.keys.color_picker.enabled = true;
            }
            "toggleTaskbar" => {
                cfg.keys.toggle_taskbar.combo = combo;
                cfg.keys.toggle_taskbar.enabled = true;
            }
            _ => {}
        }
    }

    fn set_hotkey_enabled(cfg: &mut MacDeskConfig, slot: &str, enabled: bool) {
        match slot {
            "launchpad" => cfg.keys.launchpad.enabled = enabled,
            "switcher" => cfg.keys.switcher.enabled = enabled,
            "stageWall" => cfg.keys.stage_wall.enabled = enabled,
            "colorPicker" => cfg.keys.color_picker.enabled = enabled,
            "toggleTaskbar" => cfg.keys.toggle_taskbar.enabled = enabled,
            _ => {}
        }
    }

    pub fn render(
        &mut self,
        gpu: &GpuDevice,
        cfg: &MacDeskConfig,
        snap: &AppSnapshot,
        theme: &Theme,
        fps: f32,
    ) {
        if !self.open || self.minimized {
            self.win.hide_and_release();
            self.dirty = false;
            return;
        }
        if self.needs_front {
            self.needs_front = false;
            self.win.bring_to_front();
        } else {
            self.win.show();
        }

        let tabs = [
            "外观与通用",
            "壁纸与桌面",
            "程序坞 Dock",
            "顶部菜单栏",
            "灵动岛",
            "桌面小组件",
            "台前与 AI",
            "快捷键与触发角",
            "更新与关于",
            "运行日志",
        ];

        let active_tab = self.active_tab;
        let hover_pos = self.hover_pos;
        let wall_scroll = self.wall_scroll;
        let log_scroll = self.log_scroll;
        let recording_hotkey = self.recording_hotkey;
        let mut wall_max_scroll = 0.0f32;
        let mut log_max_scroll = 0.0f32;
        let mut hits = Vec::new();
        let mut sliders = Vec::new();

        let _ = self.win.render(gpu, |c: &mut GlassCanvas<'_>| {
            let root = RectF::new(8.0, 8.0, Self::W as f32 - 16.0, Self::H as f32 - 16.0);
            c.draw_liquid_glass(root, 22.0, theme, true);

            // Sidebar
            let sb = RectF::new(root.x, root.y, 198.0, root.h);
            c.fill_rounded_rect(sb, 22.0, theme.surface_card);
            c.draw_line(
                sb.right(),
                root.y + 10.0,
                sb.right(),
                root.bottom() - 10.0,
                theme.glass_divider,
                0.8,
            );

            // macOS Traffic Lights (Red = Close, Yellow = Minimize, Green = Recenter) with hover symbols
            let tl_zone = RectF::new(sb.x + 12.0, sb.y + 12.0, 62.0, 18.0);
            let tl_hov = hover_pos.is_some_and(|(x, y)| tl_zone.contains(x, y));
            let close_dot = RectF::new(sb.x + 14.0, sb.y + 14.0, 14.0, 14.0);
            let min_dot = RectF::new(sb.x + 34.0, sb.y + 14.0, 14.0, 14.0);
            let mid_dot = RectF::new(sb.x + 54.0, sb.y + 14.0, 14.0, 14.0);
            c.fill_circle(close_dot.cx(), close_dot.cy(), 6.5, theme.danger);
            c.fill_circle(min_dot.cx(), min_dot.cy(), 6.5, theme.warn);
            c.fill_circle(mid_dot.cx(), mid_dot.cy(), 6.5, theme.success);
            if tl_hov {
                let sym = Color::rgba(0.18, 0.05, 0.04, 0.85);
                c.draw_text("×", close_dot, 10.5, TextWeight::Bold, sym, TextAlign::Center);
                c.draw_text("−", min_dot, 10.5, TextWeight::Bold, sym, TextAlign::Center);
                c.draw_text("+", mid_dot, 10.0, TextWeight::Bold, sym, TextAlign::Center);
            }
            hits.push((close_dot.inset(-3.0, -3.0), SettingHit::Close));
            hits.push((min_dot.inset(-3.0, -3.0), SettingHit::Minimize));
            hits.push((mid_dot.inset(-3.0, -3.0), SettingHit::Recenter));

            c.draw_text(
                "MacDesk Native",
                RectF::new(sb.x + 16.0, sb.y + 42.0, sb.w - 32.0, 22.0),
                15.0,
                TextWeight::Bold,
                theme.text,
                TextAlign::Left,
            );
            c.draw_text(
                "Pure Rust · DirectComposition",
                RectF::new(sb.x + 16.0, sb.y + 64.0, sb.w - 32.0, 16.0),
                10.5,
                TextWeight::Medium,
                theme.accent,
                TextAlign::Left,
            );

            for (idx, name) in tabs.iter().enumerate() {
                let r = RectF::new(sb.x + 12.0, sb.y + 88.0 + idx as f32 * 37.0, sb.w - 24.0, 32.0);
                let sel = idx == active_tab;
                let hov = hover_pos.is_some_and(|(x, y)| r.contains(x, y));
                if sel {
                    c.fill_rounded_rect(r, 10.0, theme.accent);
                } else if hov {
                    c.fill_rounded_rect(r, 10.0, theme.surface_card_hover);
                }
                c.draw_text(
                    name,
                    r.inset(12.0, 0.0),
                    12.6,
                    if sel { TextWeight::SemiBold } else { TextWeight::Medium },
                    if sel { Color::rgba(1.0, 1.0, 1.0, 0.98) } else { theme.text },
                    TextAlign::Left,
                );
                if idx == 8 && snap.update.has_update {
                    c.fill_circle(r.right() - 14.0, r.cy(), 4.2, if sel { Color::rgba(1.0, 1.0, 1.0, 0.96) } else { theme.success });
                }
                hits.push((r, SettingHit::Tab(idx)));
            }

            // Sidebar Bottom Clickable GitHub Repository Card
            let gh_foot = RectF::new(sb.x + 12.0, sb.bottom() - 56.0, sb.w - 24.0, 44.0);
            let hov_gh = hover_pos.is_some_and(|(x, y)| gh_foot.contains(x, y));
            let gh_foot_bg = if hov_gh {
                theme.accent.with_alpha(0.18)
            } else if theme.dark {
                Color::rgba(1.0, 1.0, 1.0, 0.062)
            } else {
                theme.card_bg.with_alpha(0.62)
            };
            c.fill_rounded_rect(gh_foot, 11.0, gh_foot_bg);
            c.stroke_rounded_rect(
                gh_foot,
                11.0,
                if hov_gh { theme.accent.with_alpha(0.65) } else { theme.glass_divider.with_alpha(0.30) },
                0.9,
            );
            c.draw_text(
                &format!("GitHub · {}", GITHUB_REPO),
                RectF::new(gh_foot.x + 10.0, gh_foot.y + 5.0, gh_foot.w - 20.0, 17.0),
                11.2,
                TextWeight::SemiBold,
                if hov_gh { theme.accent } else { theme.text },
                TextAlign::Left,
            );
            c.draw_text(
                &format!("v{} · 点击打开开源主页", env!("CARGO_PKG_VERSION")),
                RectF::new(gh_foot.x + 10.0, gh_foot.y + 23.0, gh_foot.w - 20.0, 14.0),
                9.8,
                TextWeight::Normal,
                theme.text_muted,
                TextAlign::Left,
            );
            hits.push((gh_foot, SettingHit::Action(AppAction::OpenUrl(GITHUB_URL.into()))));

            // Content Area + Explicit Top-Right Minimize (−) & Close (×) Window Buttons!
            let content = RectF::new(sb.right() + 22.0, root.y + 18.0, root.w - sb.w - 44.0, root.h - 36.0);
            c.draw_text(
                tabs[active_tab],
                RectF::new(content.x, content.y + 2.0, content.w - 86.0, 30.0),
                20.0,
                TextWeight::Bold,
                theme.text,
                TextAlign::Left,
            );

            let win_min_btn = RectF::new(content.right() - 66.0, content.y + 2.0, 28.0, 28.0);
            let win_cls_btn = RectF::new(content.right() - 30.0, content.y + 2.0, 28.0, 28.0);
            let hov_min = hover_pos.is_some_and(|(x, y)| win_min_btn.contains(x, y));
            let hov_cls = hover_pos.is_some_and(|(x, y)| win_cls_btn.contains(x, y));

            c.fill_rounded_rect(
                win_min_btn,
                8.0,
                if hov_min { theme.surface_card_hover } else { theme.surface_card },
            );
            c.draw_text("−", win_min_btn, 15.0, TextWeight::SemiBold, theme.text, TextAlign::Center);
            hits.push((win_min_btn, SettingHit::Minimize));

            c.fill_rounded_rect(
                win_cls_btn,
                8.0,
                if hov_cls { theme.danger } else { theme.surface_card },
            );
            c.draw_text(
                "×",
                win_cls_btn,
                16.0,
                TextWeight::SemiBold,
                if hov_cls { Color::rgba(1.0, 1.0, 1.0, 0.98) } else { theme.text },
                TextAlign::Center,
            );
            hits.push((win_cls_btn, SettingHit::Close));

            fn draw_settings_card(c: &GlassCanvas<'_>, rect: RectF, radius: f32, theme: &Theme, alpha_mul: f32) {
                if theme.dark {
                    c.fill_rounded_rect(rect, radius, Color::rgba(1.0, 1.0, 1.0, 0.068 * alpha_mul));
                    c.stroke_rounded_rect(
                        rect.inset(0.5, 0.5),
                        radius,
                        Color::rgba(1.0, 1.0, 1.0, 0.115 * alpha_mul),
                        0.85,
                    );
                } else {
                    c.fill_rounded_rect(rect, radius, theme.card_bg.with_alpha(0.76 * alpha_mul));
                }
            }

            struct FormBuilder<'a, 'b> {
                c: &'a GlassCanvas<'b>,
                content: RectF,
                row_y: f32,
                theme: &'a Theme,
                hover_pos: Option<(f32, f32)>,
                hits: &'a mut Vec<(RectF, SettingHit)>,
                sliders: &'a mut Vec<SliderHit>,
            }
            impl<'a, 'b> FormBuilder<'a, 'b> {
                fn add_toggle(&mut self, title: &str, desc: &str, on: bool, key: &'static str) {
                    let card = RectF::new(self.content.x, self.row_y, self.content.w, 54.0);
                    draw_settings_card(self.c, card, 14.0, self.theme, 1.0);
                    self.c.draw_text(title, RectF::new(card.x + 16.0, card.y + 8.0, card.w - 86.0, 20.0), 13.5, TextWeight::SemiBold, self.theme.text, TextAlign::Left);
                    self.c.draw_text(desc, RectF::new(card.x + 16.0, card.y + 29.0, card.w - 86.0, 16.0), 11.0, TextWeight::Normal, self.theme.text_muted, TextAlign::Left);
                    let sw = RectF::new(card.right() - 56.0, card.cy() - 12.0, 42.0, 24.0);
                    draw_mac_switch(self.c, sw, on, self.theme);
                    self.hits.push((sw.inset(-8.0, -8.0), SettingHit::Toggle(key)));
                    self.row_y += 62.0;
                }

                fn add_choices(&mut self, title: &str, cur: &str, key: &'static str, opts: &[(&str, &str)]) {
                    let card = RectF::new(self.content.x, self.row_y, self.content.w, 58.0);
                    draw_settings_card(self.c, card, 14.0, self.theme, 1.0);
                    self.c.draw_text(title, RectF::new(card.x + 16.0, card.y, 170.0, card.h), 13.5, TextWeight::SemiBold, self.theme.text, TextAlign::Left);
                    let n = opts.len() as f32;
                    let max_area = if opts.len() >= 4 { 384.0 } else { 340.0 };
                    let area_w = (card.w - 180.0).min(max_area);
                    let bw = (area_w - (n - 1.0) * 6.0) / n;
                    let start_x = card.right() - area_w - 14.0;
                    for (i, (lbl, val)) in opts.iter().enumerate() {
                        let r = RectF::new(start_x + i as f32 * (bw + 6.0), card.cy() - 14.0, bw, 28.0);
                        draw_pill_button(self.c, r, lbl, cur == *val, self.hover_pos.is_some_and(|(x, y)| r.contains(x, y)), self.theme);
                        self.hits.push((r, SettingHit::Choice(key, (*val).into())));
                    }
                    self.row_y += 66.0;
                }

                fn add_compact_choices(&mut self, title: &str, cur: &str, key: &'static str, opts: &[(&str, &str)]) {
                    let card = RectF::new(self.content.x, self.row_y, self.content.w, 46.0);
                    draw_settings_card(self.c, card, 12.0, self.theme, 1.0);
                    self.c.draw_text(title, RectF::new(card.x + 14.0, card.y, 168.0, card.h), 12.8, TextWeight::SemiBold, self.theme.text, TextAlign::Left);
                    let n = opts.len() as f32;
                    let max_area = if opts.len() >= 4 { 378.0 } else { 340.0 };
                    let area_w = (card.w - 180.0).min(max_area);
                    let bw = (area_w - (n - 1.0) * 6.0) / n;
                    let start_x = card.right() - area_w - 12.0;
                    for (i, (lbl, val)) in opts.iter().enumerate() {
                        let r = RectF::new(start_x + i as f32 * (bw + 6.0), card.cy() - 13.0, bw, 26.0);
                        draw_pill_button(self.c, r, lbl, cur == *val, self.hover_pos.is_some_and(|(x, y)| r.contains(x, y)), self.theme);
                        self.hits.push((r, SettingHit::Choice(key, (*val).into())));
                    }
                    self.row_y += 52.0;
                }

                fn add_slider(&mut self, title: &str, cur_val: f32, min: f32, max: f32, unit: &str, key: &'static str) {
                    let card = RectF::new(self.content.x, self.row_y, self.content.w, 60.0);
                    draw_settings_card(self.c, card, 14.0, self.theme, 1.0);
                    self.c.draw_text(
                        &format!("{title}: {cur_val:.0}{unit}"),
                        RectF::new(card.x + 16.0, card.y + 8.0, card.w - 32.0, 18.0),
                        13.0,
                        TextWeight::SemiBold,
                        self.theme.text,
                        TextAlign::Left,
                    );
                    let sr = RectF::new(card.x + 16.0, card.y + 30.0, card.w - 32.0, 22.0);
                    let pct = ((cur_val - min) / (max - min).max(1.0) * 100.0).clamp(0.0, 100.0);
                    draw_mac_slider(self.c, sr, pct, self.theme.accent, self.theme);
                    self.sliders.push(SliderHit { rect: sr, key, min, max });
                    self.row_y += 68.0;
                }
            }

            let mut fb = FormBuilder {
                c,
                content,
                row_y: content.y + 48.0,
                theme,
                hover_pos,
                hits: &mut hits,
                sliders: &mut sliders,
            };

            match active_tab {
                0 => {
                    fb.add_compact_choices("界面主题模式", &cfg.theme, "theme", &[("跟随系统", "auto"), ("浅色模式", "light"), ("深色模式", "dark")]);
                    fb.add_compact_choices(
                        "界面材质风格",
                        &cfg.glass_style,
                        "glassStyle",
                        &[("经典磨砂", "frosted"), ("液态玻璃", "liquid"), ("亚克力", "acrylic"), ("云母", "mica")],
                    );

                    // Side-by-side live Glass Blur & Glass Opacity Sliders
                    let g_card = RectF::new(content.x, fb.row_y, content.w, 56.0);
                    draw_settings_card(c, g_card, 12.0, theme, 1.0);
                    let half = (g_card.w - 36.0) * 0.5;
                    let draw_glass_slider = |x: f32, lbl: &str, val: f32, min: f32, max: f32, key: &'static str, sliders: &mut Vec<SliderHit>| {
                        c.draw_text(lbl, RectF::new(x, g_card.y + 6.0, half - 46.0, 18.0), 11.8, TextWeight::SemiBold, theme.text, TextAlign::Left);
                        c.draw_text(&format!("{}%", val.round() as i32), RectF::new(x + half - 46.0, g_card.y + 6.0, 46.0, 18.0), 11.8, TextWeight::Bold, theme.accent, TextAlign::Right);
                        let tr = RectF::new(x, g_card.y + 33.0, half, 12.0);
                        let pct = (((val - min) / (max - min).max(0.001)).clamp(0.0, 1.0) * 100.0).round();
                        draw_mac_slider(c, tr, pct, theme.accent, theme);
                        sliders.push(SliderHit { rect: tr, key, min, max });
                    };
                    draw_glass_slider(g_card.x + 14.0, "面板模糊强度", cfg.glass_blur as f32, 0.0, 100.0, "glass.blur", fb.sliders);
                    draw_glass_slider(g_card.x + 22.0 + half, "面板不透明度", cfg.glass_opacity as f32, 20.0, 100.0, "glass.opacity", fb.sliders);
                    fb.row_y += 62.0;

                    fb.add_compact_choices("图形渲染引擎", &cfg.renderer, "renderer", &[("软件省电 (WARP)", "warp"), ("硬件 GPU (重启生效)", "hw")]);
                    fb.add_compact_choices("Windows 原生任务栏", &cfg.taskbar.mode, "taskbar.mode", &[("保持显示", "normal"), ("自动隐藏", "autohide"), ("完全隐藏", "hidden")]);

                    // Compact dual toggle card: Launch at Login + Night Shift
                    let sw_card = RectF::new(content.x, fb.row_y, content.w, 46.0);
                    draw_settings_card(c, sw_card, 12.0, theme, 1.0);
                    let seg_w = (sw_card.w - 28.0) * 0.5;
                    for (i, (lbl, on, key)) in [
                        ("开机自动启动", cfg.launch_at_login, "launchAtLogin"),
                        ("护眼夜览 (Night Shift)", cfg.night_shift.enabled, "nightShift.enabled"),
                    ]
                    .iter()
                    .enumerate()
                    {
                        let sx = sw_card.x + 14.0 + i as f32 * (seg_w + 8.0);
                        c.draw_text(lbl, RectF::new(sx, sw_card.y, seg_w - 50.0, sw_card.h), 12.5, TextWeight::SemiBold, theme.text, TextAlign::Left);
                        let sw = RectF::new(sx + seg_w - 46.0, sw_card.cy() - 10.5, 38.0, 21.0);
                        draw_mac_switch(c, sw, *on, theme);
                        fb.hits.push((sw.inset(-6.0, -6.0), SettingHit::Toggle(key)));
                    }
                    fb.row_y += 52.0;

                    fb.add_slider("夜览暖色强度", cfg.night_shift.warmth as f32, 10.0, 90.0, "%", "nightShift.warmth");

                    // Administrator privilege status + 1-click UAC restart for controlling elevated windows (e.g. AIDA64)
                    let elev_card = RectF::new(content.x, fb.row_y, content.w, 54.0);
                    draw_settings_card(c, elev_card, 13.0, theme, 1.0);
                    let is_admin = macdesk_win32::windows::is_current_process_elevated();
                    c.draw_text(
                        if is_admin { "运行权限：管理员模式" } else { "运行权限：标准用户" },
                        RectF::new(elev_card.x + 14.0, elev_card.y + 8.0, elev_card.w - 170.0, 19.0),
                        12.8,
                        TextWeight::SemiBold,
                        if is_admin { theme.success } else { theme.text },
                        TextAlign::Left,
                    );
                    c.draw_text(
                        if is_admin {
                            "已启用管理员权限，可正常恢复和控制 AIDA64 / 任务管理器等高权限窗口"
                        } else {
                            "如 AIDA64 等管理员权限窗口最小化后被系统限制无法恢复，可点右侧提权重启"
                        },
                        RectF::new(elev_card.x + 14.0, elev_card.y + 28.0, elev_card.w - 170.0, 16.0),
                        10.6,
                        TextWeight::Normal,
                        theme.text_muted,
                        TextAlign::Left,
                    );
                    if !is_admin {
                        let btn = RectF::new(elev_card.right() - 146.0, elev_card.cy() - 14.0, 132.0, 28.0);
                        draw_pill_button(
                            c,
                            btn,
                            "以管理员身份重启",
                            true,
                            hover_pos.is_some_and(|(x, y)| btn.contains(x, y)),
                            theme,
                        );
                        fb.hits.push((btn, SettingHit::Action(AppAction::RestartAsAdmin)));
                    }
                }
                1 => {
                    // ---- Wallpaper & Desktop Studio ----
                    let b_pick = RectF::new(content.x, fb.row_y, 148.0, 32.0);
                    let b_dir = RectF::new(content.x + 158.0, fb.row_y, 118.0, 32.0);
                    let b_rst = RectF::new(content.x + 286.0, fb.row_y, 118.0, 32.0);
                    draw_pill_button(c, b_pick, "+ 选择本地图片...", true, hover_pos.is_some_and(|(x, y)| b_pick.contains(x, y)), theme);
                    draw_pill_button(c, b_dir, "打开壁纸目录", false, hover_pos.is_some_and(|(x, y)| b_dir.contains(x, y)), theme);
                    draw_pill_button(c, b_rst, "还原原壁纸", false, hover_pos.is_some_and(|(x, y)| b_rst.contains(x, y)), theme);
                    fb.hits.push((b_pick, SettingHit::Action(AppAction::PickLocalWallpaper)));
                    fb.hits.push((b_dir, SettingHit::Action(AppAction::OpenWallpapersFolder)));
                    fb.hits.push((b_rst, SettingHit::Action(AppAction::RestoreOriginalWallpaper)));
                    fb.row_y += 42.0;

                    fb.add_toggle(
                        "显示桌面图标",
                        "一键隐藏或显示 Windows 桌面杂乱图标，享受极简 macOS 桌面",
                        snap.desktop_icons_visible,
                        "desktopIcons",
                    );

                    // 3-Column Live Wallpaper Gallery
                    let grid_top = fb.row_y + 2.0;
                    let grid_h = (content.bottom() - grid_top).max(120.0);
                    let cols = 3usize;
                    let gap = 12.0f32;
                    let card_w = (content.w - gap * (cols as f32 - 1.0)) / cols as f32;
                    let card_h = 132.0f32;
                    let rows_cnt = snap.wallpapers.len().div_ceil(cols);
                    let total_h = rows_cnt as f32 * (card_h + gap);
                    wall_max_scroll = (total_h - grid_h).max(0.0);
                    let scroll = wall_scroll.clamp(0.0, wall_max_scroll);

                    let cur_low = snap.current_wallpaper.to_ascii_lowercase();
                    for (idx, w) in snap.wallpapers.iter().enumerate() {
                        let r = idx / cols;
                        let col = idx % cols;
                        let card = RectF::new(
                            content.x + col as f32 * (card_w + gap),
                            grid_top + r as f32 * (card_h + gap) - scroll,
                            card_w,
                            card_h,
                        );
                        if card.bottom() < grid_top + 6.0 || card.y > content.bottom() - 4.0 {
                            continue;
                        }
                        let is_cur = !cur_low.is_empty() && w.path.to_ascii_lowercase() == cur_low;
                        let hov = hover_pos.is_some_and(|(x, y)| card.contains(x, y));

                        let img_r = RectF::new(card.x, card.y, card.w, card.h - 26.0);
                        if let Some(bmp) = gpu.get_cached_bitmap(&w.thumb_key) {
                            c.draw_bitmap(&bmp, img_r, 1.0);
                        } else {
                            let top_c = Color::rgb_u8(w.accent_top[0], w.accent_top[1], w.accent_top[2], 1.0);
                            let bot_c = Color::rgb_u8(w.accent_bot[0], w.accent_bot[1], w.accent_bot[2], 1.0);
                            let mid_c = Color::rgb_u8(w.accent_mid[0], w.accent_mid[1], w.accent_mid[2], 0.65);
                            c.fill_gradient_rounded_rect(img_r, 12.0, top_c, bot_c);
                            c.fill_circle(img_r.x + img_r.w * 0.68, img_r.y + img_r.h * 0.36, img_r.h * 0.38, mid_c);
                        }
                        let border_c = if is_cur {
                            theme.accent
                        } else if hov {
                            theme.accent.with_alpha(0.7)
                        } else {
                            theme.glass_divider.with_alpha(0.45)
                        };
                        c.stroke_rounded_rect(img_r, 12.0, border_c, if is_cur { 2.4 } else { 1.0 });

                        if is_cur {
                            let badge = RectF::new(img_r.right() - 62.0, img_r.y + 7.0, 55.0, 20.0);
                            c.fill_rounded_rect(badge, 10.0, theme.accent);
                            c.draw_text("当前使用", badge, 9.8, TextWeight::SemiBold, Color::rgba(1.0, 1.0, 1.0, 0.98), TextAlign::Center);
                        } else if hov {
                            let badge = RectF::new(img_r.right() - 52.0, img_r.y + 7.0, 45.0, 20.0);
                            c.fill_rounded_rect(badge, 10.0, Color::rgba(0.0, 0.0, 0.0, 0.58));
                            c.draw_text("应用", badge, 10.0, TextWeight::SemiBold, Color::rgba(1.0, 1.0, 1.0, 0.98), TextAlign::Center);
                        }

                        c.draw_text_ex(
                            &w.name,
                            RectF::new(card.x + 2.0, img_r.bottom() + 4.0, card.w - 4.0, 20.0),
                            11.5,
                            if is_cur { TextWeight::Bold } else { TextWeight::Medium },
                            if is_cur { theme.accent } else { theme.text },
                            TextAlign::Center,
                            false,
                            true,
                        );
                        fb.hits.push((card, SettingHit::Action(AppAction::ApplyWallpaper(w.path.clone()))));
                    }
                }
                2 => {
                    // 1. Compact Core Switches Row (Enable Dock / Reserve Work Area / Hover Preview)
                    let top_card = RectF::new(content.x, fb.row_y, content.w, 46.0);
                    draw_settings_card(c, top_card, 13.0, theme, 1.0);
                    let core_toggles: [(&str, bool, &'static str); 3] = [
                        ("启用程序坞", cfg.dock.enabled, "dock.enabled"),
                        ("预留底部工作区", cfg.dock.reserve, "dock.reserve"),
                        ("悬停实时预览", cfg.dock.show_preview, "dock.showPreview"),
                    ];
                    let seg_w = (top_card.w - 24.0) / 3.0;
                    for (i, (lbl, on, key)) in core_toggles.iter().enumerate() {
                        let sx = top_card.x + 12.0 + i as f32 * seg_w;
                        c.draw_text(
                            lbl,
                            RectF::new(sx, top_card.y, seg_w - 50.0, top_card.h),
                            12.5,
                            TextWeight::SemiBold,
                            theme.text,
                            TextAlign::Left,
                        );
                        let sw = RectF::new(sx + seg_w - 46.0, top_card.cy() - 10.5, 38.0, 21.0);
                        draw_mac_switch(c, sw, *on, theme);
                        fb.hits.push((sw.inset(-6.0, -6.0), SettingHit::Toggle(key)));
                    }
                    fb.row_y += 53.0;

                    // 2. Compact Choice Cards: Hover Effect / Hide Mode / Reveal Sensitivity
                    let mut draw_compact_choices = |title: &str, cur: &str, key: &'static str, opts: &[(&str, &str)]| {
                        let card = RectF::new(content.x, fb.row_y, content.w, 44.0);
                        draw_settings_card(c, card, 12.0, theme, 1.0);
                        c.draw_text(title, RectF::new(card.x + 14.0, card.y, 160.0, card.h), 12.8, TextWeight::SemiBold, theme.text, TextAlign::Left);
                        let n = opts.len() as f32;
                        let area_w = (card.w - 190.0).min(340.0);
                        let bw = (area_w - (n - 1.0) * 6.0) / n;
                        let start_x = card.right() - area_w - 12.0;
                        for (i, (lbl, val)) in opts.iter().enumerate() {
                            let r = RectF::new(start_x + i as f32 * (bw + 6.0), card.cy() - 13.0, bw, 26.0);
                            draw_pill_button(c, r, lbl, cur == *val, hover_pos.is_some_and(|(x, y)| r.contains(x, y)), theme);
                            fb.hits.push((r, SettingHit::Choice(key, (*val).into())));
                        }
                        fb.row_y += 50.0;
                    };
                    draw_compact_choices("悬停放大效果", &cfg.dock.hover_style, "dock.hoverStyle", &[("高斯波浪", "wave"), ("轻弹", "pop"), ("微抬", "lift"), ("关闭", "none")]);
                    draw_compact_choices("自动隐藏模式", &cfg.dock.hide_mode, "dock.hideMode", &[("常驻显示", "never"), ("智能避让", "dodge"), ("始终隐藏", "always")]);
                    draw_compact_choices("隐藏呼出灵敏度", &cfg.dock.reveal_sensitivity, "dock.revealSensitivity", &[("灵敏", "sensitive"), ("均衡", "balanced"), ("防误触", "strict")]);

                    // 3. Side-by-side Icon Size & Magnify Size Sliders
                    let sl_card = RectF::new(content.x, fb.row_y, content.w, 54.0);
                    draw_settings_card(c, sl_card, 12.0, theme, 1.0);
                    let half = (sl_card.w - 36.0) * 0.5;
                    let draw_half_slider = |x: f32, lbl: &str, val: f32, min: f32, max: f32, key: &'static str, sliders: &mut Vec<SliderHit>| {
                        c.draw_text(lbl, RectF::new(x, sl_card.y + 6.0, half - 54.0, 18.0), 11.8, TextWeight::SemiBold, theme.text, TextAlign::Left);
                        c.draw_text(&format!("{}px", val.round() as i32), RectF::new(x + half - 54.0, sl_card.y + 6.0, 54.0, 18.0), 11.8, TextWeight::Bold, theme.accent, TextAlign::Right);
                        let tr = RectF::new(x, sl_card.y + 32.0, half, 12.0);
                        let pct = (((val - min) / (max - min).max(0.001)).clamp(0.0, 1.0) * 100.0).round();
                        draw_mac_slider(c, tr, pct, theme.accent, theme);
                        sliders.push(SliderHit { rect: tr, key, min, max });
                    };
                    draw_half_slider(sl_card.x + 14.0, "基础图标大小", cfg.dock.icon_size, 32.0, 68.0, "dock.iconSize", fb.sliders);
                    draw_half_slider(sl_card.x + 22.0 + half, "放大峰值尺寸", cfg.dock.magnify_size, 56.0, 112.0, "dock.magnifySize", fb.sliders);
                    fb.row_y += 60.0;

                    // 4. Customizable Left & Right System Icons Bar
                    let sys_card = RectF::new(content.x, fb.row_y, content.w, 46.0);
                    draw_settings_card(c, sys_card, 12.0, theme, 1.0);
                    c.draw_text("首尾系统图标", RectF::new(sys_card.x + 14.0, sys_card.y, 112.0, sys_card.h), 12.5, TextWeight::SemiBold, theme.text, TextAlign::Left);
                    let sys_chips: [(&str, bool, &'static str); 5] = [
                        ("访达", cfg.dock.show_finder, "dock.showFinder"),
                        ("启动台", cfg.dock.show_launchpad, "dock.showLaunchpad"),
                        ("下载", cfg.dock.show_downloads, "dock.showDownloads"),
                        ("废纸篓", cfg.dock.show_trash, "dock.showTrash"),
                        ("偏好设置", cfg.dock.show_settings, "dock.showSettings"),
                    ];
                    let chip_area = sys_card.w - 138.0;
                    let cw_sys = (chip_area - 4.0 * 6.0) / 5.0;
                    for (i, (lbl, on, key)) in sys_chips.iter().enumerate() {
                        let r = RectF::new(sys_card.x + 126.0 + i as f32 * (cw_sys + 6.0), sys_card.cy() - 13.0, cw_sys, 26.0);
                        draw_pill_button(c, r, lbl, *on, hover_pos.is_some_and(|(x, y)| r.contains(x, y)), theme);
                        fb.hits.push((r, SettingHit::Toggle(key)));
                    }
                    fb.row_y += 53.0;

                    // 5. Right-Side Folder Boxes (收纳盒 / DeskBox Stacks)
                    let bx_y = fb.row_y;
                    let b_box = RectF::new(content.x, bx_y, 142.0, 28.0);
                    draw_pill_button(c, b_box, "+ 添加右侧收纳盒...", true, hover_pos.is_some_and(|(x, y)| b_box.contains(x, y)), theme);
                    fb.hits.push((b_box, SettingHit::Action(AppAction::PickFolderBoxForDock)));
                    c.draw_text(
                        &format!("收纳盒 {} 个（点右侧图标展开文件夹抽屉，也可直接拖文件夹到程序坞）", cfg.dock.custom_boxes.len()),
                        RectF::new(b_box.right() + 10.0, bx_y + 5.0, content.w - 152.0, 18.0),
                        10.5,
                        TextWeight::Normal,
                        theme.text_muted,
                        TextAlign::Left,
                    );
                    let mut b_cx = content.x;
                    let mut b_cy = bx_y + 34.0;
                    if cfg.dock.custom_boxes.is_empty() {
                        c.draw_text(
                            "暂无自定义收纳盒，点击「+ 添加右侧收纳盒」选择常用文件夹即可",
                            RectF::new(content.x + 2.0, b_cy + 2.0, content.w, 18.0),
                            10.8,
                            TextWeight::Normal,
                            theme.text_tertiary,
                            TextAlign::Left,
                        );
                        b_cy += 26.0;
                    } else {
                        for bx in cfg.dock.custom_boxes.iter().take(6) {
                            let lbl = format!("{}  ×", bx.name);
                            let cw = (lbl.chars().count() as f32 * 9.5 + 22.0).clamp(64.0, 148.0);
                            if b_cx + cw > content.right() {
                                b_cx = content.x;
                                b_cy += 28.0;
                            }
                            let r = RectF::new(b_cx, b_cy, cw, 23.0);
                            draw_pill_button(c, r, &lbl, false, hover_pos.is_some_and(|(x, y)| r.contains(x, y)), theme);
                            fb.hits.push((r, SettingHit::Action(AppAction::RemoveDockBox(bx.id.clone()))));
                            b_cx += cw + 6.0;
                        }
                        b_cy += 30.0;
                    }

                    // 6. Pinned Dock Apps Manager
                    let py = b_cy + 4.0;
                    let b_add = RectF::new(content.x, py, 136.0, 28.0);
                    let b_rec = RectF::new(content.x + 144.0, py, 152.0, 28.0);
                    draw_pill_button(c, b_add, "+ 固定本地应用...", false, hover_pos.is_some_and(|(x, y)| b_add.contains(x, y)), theme);
                    draw_pill_button(c, b_rec, "补全推荐常用应用", false, hover_pos.is_some_and(|(x, y)| b_rec.contains(x, y)), theme);
                    fb.hits.push((b_add, SettingHit::Action(AppAction::PickCustomAppForDock)));
                    fb.hits.push((b_rec, SettingHit::Action(AppAction::RestoreRecommendedPins)));
                    c.draw_text(
                        &format!("已固定 {} 个应用（点标签移除，程序坞上直接拖拽排序）", cfg.pins.len()),
                        RectF::new(b_rec.right() + 10.0, py + 5.0, content.w - 306.0, 18.0),
                        10.3,
                        TextWeight::Normal,
                        theme.text_muted,
                        TextAlign::Left,
                    );
                    let mut cx = content.x;
                    let mut cy = py + 34.0;
                    for pin in cfg.pins.iter().take(12) {
                        let lbl = format!("{}  ×", pin.name);
                        let cw = (lbl.chars().count() as f32 * 9.5 + 22.0).clamp(64.0, 152.0);
                        if cx + cw > content.right() {
                            cx = content.x;
                            cy += 27.0;
                        }
                        if cy + 23.0 > content.bottom() {
                            break;
                        }
                        let r = RectF::new(cx, cy, cw, 23.0);
                        draw_pill_button(c, r, &lbl, false, hover_pos.is_some_and(|(x, y)| r.contains(x, y)), theme);
                        fb.hits.push((r, SettingHit::Action(AppAction::UnpinDockItem(pin.id.clone()))));
                        cx += cw + 6.0;
                    }
                    // 7. Hidden / Ignored Dock Apps (e.g. GamePP / HUD overlays hidden via right-click)
                    if !cfg.dock.hidden_apps.is_empty() && cy + 54.0 <= content.bottom() {
                        let hy = cy + 30.0;
                        c.draw_text(
                            &format!("已屏蔽不在程序坞显示的应用（{} 个，点 × 恢复显示）", cfg.dock.hidden_apps.len()),
                            RectF::new(content.x, hy, content.w, 16.0),
                            10.3,
                            TextWeight::Normal,
                            theme.text_muted,
                            TextAlign::Left,
                        );
                        let mut hx = content.x;
                        let hcy = hy + 19.0;
                        for app in cfg.dock.hidden_apps.iter().take(6) {
                            let lbl = format!("{app}  ×");
                            let cw = (lbl.chars().count() as f32 * 8.5 + 20.0).clamp(58.0, 140.0);
                            if hx + cw > content.right() {
                                break;
                            }
                            let r = RectF::new(hx, hcy, cw, 22.0);
                            draw_pill_button(c, r, &lbl, false, hover_pos.is_some_and(|(x, y)| r.contains(x, y)), theme);
                            fb.hits.push((r, SettingHit::Action(AppAction::UnhideAppFromDock(app.clone()))));
                            hx += cw + 6.0;
                        }
                    }
                }
                3 => {
                    fb.add_toggle("启用顶部菜单栏", "分翼悬浮玻璃顶栏，最大化窗口时智能融合", cfg.menubar.enabled, "menubar.enabled");
                    fb.add_toggle("预留顶部工作区 (防遮挡标题栏)", "窗口最大化时保留顶部 32px 安全区，确保应用关闭/最小化按钮始终可见", cfg.menubar.reserve, "menubar.reserve");
                    fb.add_toggle("显示日期与星期", "顶栏右侧时钟附带月日与周几", cfg.menubar.show_date, "menubar.showDate");
                    fb.add_toggle("显示秒数", "时钟精确刷新到秒", cfg.menubar.show_seconds, "menubar.showSeconds");
                    fb.add_toggle("显示 CPU / 内存占用", "实时展示硬件负载百分比", cfg.menubar.show_stats, "menubar.showStats");
                    fb.add_toggle("显示实时网速", "物理网卡下行速率监控", cfg.menubar.show_net_speed, "menubar.showNetSpeed");
                }
                4 => {
                    fb.add_toggle("启用灵动岛 (Dynamic Island)", "顶部弹簧形变胶囊：媒体、专注钟、暂存架、隐私与快捷面板", cfg.island.enabled, "island.enabled");
                    fb.add_choices("灵动岛形态", &cfg.island.placement, "island.placement", &[("分翼悬浮", "split"), ("顶栏下方", "below"), ("顶部刘海", "notch")]);
                    fb.add_toggle("接管音量 / 亮度 OSD", "调节音量或亮度时由灵动岛平滑弹出指示条", cfg.island.takeover_osd, "island.takeoverOsd");
                    fb.add_toggle("屏蔽 Win10 原生黑框 OSD", "接管媒体键并隐藏系统左上角黑色音量框", cfg.osd.replace_native, "osd.replaceNative");
                }
                5 => {
                    fb.add_toggle("启用壁纸层桌面小组件", "贴合桌面底层，悬停顶部条可添加/编辑/拖拽小组件", cfg.widgets.enabled, "widgets.enabled");
                    let btn_gal = RectF::new(content.x, fb.row_y + 2.0, 184.0, 34.0);
                    let btn_rst = RectF::new(content.x + 196.0, fb.row_y + 2.0, 132.0, 34.0);
                    draw_pill_button(c, btn_gal, "+ 打开小组件库添加...", true, hover_pos.is_some_and(|(x, y)| btn_gal.contains(x, y)), theme);
                    draw_pill_button(c, btn_rst, "重置桌面位置", false, hover_pos.is_some_and(|(x, y)| btn_rst.contains(x, y)), theme);
                    fb.hits.push((btn_gal, SettingHit::Action(AppAction::OpenWidgetGallery)));
                    fb.hits.push((btn_rst, SettingHit::Action(AppAction::WidgetResetPosition)));

                    let mut ly = fb.row_y + 48.0;
                    c.draw_text(
                        &format!("已添加的桌面组件（{} 个 · 支持自由排序、改尺寸与删除）", cfg.widgets.items.len()),
                        RectF::new(content.x, ly, content.w, 18.0),
                        11.5,
                        TextWeight::SemiBold,
                        theme.text_muted,
                        TextAlign::Left,
                    );
                    ly += 24.0;
                    for item in cfg.widgets.items.iter().take(7) {
                        let r = RectF::new(content.x, ly, content.w, 38.0);
                        draw_settings_card(c, r, 11.0, theme, 1.0);
                        let sz_lbl = if item.size == "wide" { "2×1 宽幅" } else { "1×1 小号" };
                        let title = if item.title.is_empty() { &item.kind } else { &item.title };
                        c.draw_text_ex(
                            &format!("{title}  ({sz_lbl})"),
                            RectF::new(r.x + 14.0, r.y, r.w - 220.0, r.h),
                            12.5,
                            TextWeight::SemiBold,
                            theme.text,
                            TextAlign::Left,
                            false,
                            true,
                        );
                        let b_sz = RectF::new(r.right() - 202.0, r.cy() - 12.0, 64.0, 24.0);
                        let b_up = RectF::new(r.right() - 130.0, r.cy() - 12.0, 30.0, 24.0);
                        let b_dn = RectF::new(r.right() - 94.0, r.cy() - 12.0, 30.0, 24.0);
                        let b_rm = RectF::new(r.right() - 56.0, r.cy() - 12.0, 46.0, 24.0);
                        draw_pill_button(c, b_sz, "切尺寸", false, hover_pos.is_some_and(|(x, y)| b_sz.contains(x, y)), theme);
                        draw_pill_button(c, b_up, "↑", false, hover_pos.is_some_and(|(x, y)| b_up.contains(x, y)), theme);
                        draw_pill_button(c, b_dn, "↓", false, hover_pos.is_some_and(|(x, y)| b_dn.contains(x, y)), theme);
                        c.fill_rounded_rect(b_rm, 12.0, theme.danger.with_alpha(0.20));
                        c.draw_text("删除", b_rm, 11.0, TextWeight::SemiBold, theme.danger, TextAlign::Center);
                        fb.hits.push((b_sz, SettingHit::Action(AppAction::WidgetToggleSize(item.id.clone()))));
                        fb.hits.push((b_up, SettingHit::Action(AppAction::WidgetMove { id: item.id.clone(), delta: -1 })));
                        fb.hits.push((b_dn, SettingHit::Action(AppAction::WidgetMove { id: item.id.clone(), delta: 1 })));
                        fb.hits.push((b_rm, SettingHit::Action(AppAction::WidgetRemove(item.id.clone()))));
                        ly += 44.0;
                    }
                }
                6 => {
                    fb.add_toggle("启用 AI 额度监控套件", "自动读取 Claude Code / Codex / AGY 本地会话额度", cfg.ai_quota.enabled, "aiQuota.enabled");
                    fb.add_toggle("在菜单栏显示 AI 状态条", "点击展开完整 AI 监控浮窗", cfg.ai_quota.show_in_menu_bar, "aiQuota.showInMenuBar");
                    fb.add_toggle("在菜单栏显示台前调度入口", "一键打开 Stage Wall 实时窗口驾驶舱", cfg.stage_wall.show_in_menu_bar, "stageWall.showInMenuBar");
                    let btn = RectF::new(content.x, fb.row_y + 8.0, 210.0, 36.0);
                    draw_pill_button(c, btn, "立即打开 Stage Wall 驾驶舱", true, hover_pos.is_some_and(|(x, y)| btn.contains(x, y)), theme);
                    fb.hits.push((btn, SettingHit::Action(AppAction::ToggleStageWall)));
                }
                7 => {
                    fb.add_choices("单按 Win 键行为", &cfg.keys.win_key_action, "keys.winKeyAction", &[("快捷电源菜单", "powermenu"), ("原生开始", "none"), ("启动台", "launchpad")]);
                    fb.add_toggle("Win + A 打开控制中心", "保持 Win+D / Win+E / Win+Shift+S 等原生组合键不受影响", cfg.keys.intercept_win_a, "keys.interceptWinA");
                    fb.add_toggle("启用屏幕触发角", "鼠标移至左下角打开启动台，右下角快速显示桌面", cfg.hot_corners.enabled, "hotCorners.enabled");

                    // Interactive Global Hotkeys Header + Master Switch + Reset Defaults
                    let hdr = RectF::new(content.x, fb.row_y + 2.0, content.w, 28.0);
                    c.draw_text(
                        "全局快捷键（点击左侧键位录制新组合键，Esc 取消，Backspace 关闭）",
                        RectF::new(hdr.x + 2.0, hdr.y, hdr.w - 150.0, hdr.h),
                        11.0,
                        TextWeight::SemiBold,
                        theme.text_muted,
                        TextAlign::Left,
                    );
                    let reset_btn = RectF::new(hdr.right() - 134.0, hdr.y + 2.0, 74.0, 24.0);
                    draw_pill_button(
                        c,
                        reset_btn,
                        "恢复默认",
                        false,
                        hover_pos.is_some_and(|(x, y)| reset_btn.contains(x, y)),
                        theme,
                    );
                    fb.hits.push((reset_btn, SettingHit::ResetHotkeys));
                    let master_sw = RectF::new(hdr.right() - 46.0, hdr.y + 3.0, 42.0, 22.0);
                    draw_mac_switch(c, master_sw, cfg.keys.global_enabled, theme);
                    fb.hits.push((master_sw.inset(-4.0, -4.0), SettingHit::Toggle("keys.globalEnabled")));

                    let custom_rows: [(&'static str, &'static str, &str, &str, bool); 5] = [
                        ("launchpad", "keys.launchpad.enabled", &cfg.keys.launchpad.combo, "呼出悬浮启动台 (Launchpad)", cfg.keys.launchpad.enabled),
                        ("switcher", "keys.switcher.enabled", &cfg.keys.switcher.combo, "打开居中应用切换器 (App Switcher)", cfg.keys.switcher.enabled),
                        ("stageWall", "keys.stageWall.enabled", &cfg.keys.stage_wall.combo, "打开台前控制台 (Stage Wall)", cfg.keys.stage_wall.enabled),
                        ("colorPicker", "keys.colorPicker.enabled", &cfg.keys.color_picker.combo, "启动 9x9 放大镜屏幕取色器", cfg.keys.color_picker.enabled),
                        ("toggleTaskbar", "keys.toggleTaskbar.enabled", &cfg.keys.toggle_taskbar.combo, "临时切换 Windows 原生任务栏", cfg.keys.toggle_taskbar.enabled),
                    ];
                    let mut sy = hdr.bottom() + 6.0;
                    for (slot, tog_key, combo, desc, enabled) in custom_rows {
                        let r = RectF::new(content.x, sy, content.w, 33.0);
                        let is_rec = recording_hotkey == Some(slot);
                        let active = cfg.keys.global_enabled && enabled;
                        draw_settings_card(c, r, 10.0, theme, if active { 1.0 } else { 0.58 });

                        // Clickable Keycap Pill -> Live Hotkey Recorder!
                        let key_r = RectF::new(r.x + 8.0, r.y + 4.0, 152.0, 25.0);
                        let key_hov = hover_pos.is_some_and(|(x, y)| key_r.contains(x, y));
                        let key_bg = if is_rec {
                            theme.accent
                        } else if key_hov {
                            theme.accent.with_alpha(0.20)
                        } else {
                            theme.surface_card
                        };
                        c.fill_rounded_rect(key_r, 8.0, key_bg);
                        c.stroke_rounded_rect(
                            key_r,
                            8.0,
                            if is_rec || key_hov {
                                theme.accent.with_alpha(0.85)
                            } else {
                                theme.glass_divider.with_alpha(0.45)
                            },
                            1.0,
                        );
                        let key_label = if is_rec {
                            "请按下组合键...".to_string()
                        } else if combo.is_empty() {
                            "点击设置".to_string()
                        } else {
                            combo.replace('+', " + ")
                        };
                        let key_fg = if is_rec {
                            Color::rgba(1.0, 1.0, 1.0, 0.98)
                        } else if active {
                            theme.accent
                        } else {
                            theme.text_muted
                        };
                        c.draw_text(&key_label, key_r, 11.2, TextWeight::Bold, key_fg, TextAlign::Center);
                        fb.hits.push((key_r, SettingHit::RecordHotkey(slot)));

                        c.draw_text(
                            desc,
                            RectF::new(key_r.right() + 12.0, r.y, r.w - key_r.w - 76.0, r.h),
                            11.5,
                            TextWeight::Normal,
                            if active { theme.text } else { theme.text_muted },
                            TextAlign::Left,
                        );

                        let sw_r = RectF::new(r.right() - 48.0, r.cy() - 10.0, 38.0, 20.0);
                        draw_mac_switch(c, sw_r, active, theme);
                        fb.hits.push((sw_r.inset(-4.0, -4.0), SettingHit::Toggle(tog_key)));
                        sy += 37.0;
                    }

                    // Window Snapping Combo Toggle Row
                    let snap_r = RectF::new(content.x, sy, content.w, 33.0);
                    let snap_active = cfg.keys.global_enabled && cfg.keys.window_snap_enabled;
                    draw_settings_card(c, snap_r, 10.0, theme, if snap_active { 1.0 } else { 0.58 });
                    let snap_badge = RectF::new(snap_r.x + 8.0, snap_r.y + 4.0, 152.0, 25.0);
                    c.fill_rounded_rect(snap_badge, 8.0, theme.surface_card);
                    c.draw_text(
                        "Ctrl + Alt + 方向 / C / ↵",
                        snap_badge,
                        10.2,
                        TextWeight::SemiBold,
                        if snap_active { theme.accent } else { theme.text_muted },
                        TextAlign::Center,
                    );
                    c.draw_text(
                        "窗口半屏贴合 / 居中 / 最大化 / 置顶 (Ctrl+Alt+T)",
                        RectF::new(snap_badge.right() + 12.0, snap_r.y, snap_r.w - snap_badge.w - 76.0, snap_r.h),
                        11.3,
                        TextWeight::Normal,
                        if snap_active { theme.text } else { theme.text_muted },
                        TextAlign::Left,
                    );
                    let snap_sw = RectF::new(snap_r.right() - 48.0, snap_r.cy() - 10.0, 38.0, 20.0);
                    draw_mac_switch(c, snap_sw, snap_active, theme);
                    fb.hits.push((snap_sw.inset(-4.0, -4.0), SettingHit::Toggle("keys.windowSnap.enabled")));
                }
                8 => {
                    // ---- Tab 8: GitHub 开源地址 + 自动更新中心 + 实时引擎遥测 ----
                    let gh_card = RectF::new(content.x, fb.row_y, content.w, 104.0);
                    draw_settings_card(c, gh_card, 16.0, theme, 1.02);
                    c.draw_text(
                        &format!("MacDesk Native  v{}", env!("CARGO_PKG_VERSION")),
                        RectF::new(gh_card.x + 16.0, gh_card.y + 12.0, 260.0, 22.0),
                        15.0,
                        TextWeight::Bold,
                        theme.text,
                        TextAlign::Left,
                    );
                    c.draw_text(
                        "纯 Rust + DirectComposition 180Hz 原生桌面壳（开源 MIT）",
                        RectF::new(gh_card.x + 16.0, gh_card.y + 35.0, gh_card.w - 32.0, 16.0),
                        11.2,
                        TextWeight::Normal,
                        theme.text_muted,
                        TextAlign::Left,
                    );
                    c.draw_text(
                        GITHUB_URL,
                        RectF::new(gh_card.right() - 250.0, gh_card.y + 14.0, 234.0, 18.0),
                        11.5,
                        TextWeight::SemiBold,
                        theme.accent,
                        TextAlign::Right,
                    );
                    let b_repo = RectF::new(gh_card.x + 16.0, gh_card.y + 62.0, 128.0, 29.0);
                    let b_rel = RectF::new(b_repo.right() + 8.0, gh_card.y + 62.0, 114.0, 29.0);
                    let b_iss = RectF::new(b_rel.right() + 8.0, gh_card.y + 62.0, 110.0, 29.0);
                    let b_cpy = RectF::new(b_iss.right() + 8.0, gh_card.y + 62.0, 110.0, 29.0);
                    draw_pill_button(c, b_repo, "打开 GitHub 主页", true, hover_pos.is_some_and(|(x, y)| b_repo.contains(x, y)), theme);
                    draw_pill_button(c, b_rel, "Releases 发布页", false, hover_pos.is_some_and(|(x, y)| b_rel.contains(x, y)), theme);
                    draw_pill_button(c, b_iss, "提交 Issue", false, hover_pos.is_some_and(|(x, y)| b_iss.contains(x, y)), theme);
                    draw_pill_button(c, b_cpy, "复制仓库地址", false, hover_pos.is_some_and(|(x, y)| b_cpy.contains(x, y)), theme);
                    fb.hits.push((b_repo, SettingHit::Action(AppAction::OpenUrl(GITHUB_URL.into()))));
                    fb.hits.push((b_rel, SettingHit::Action(AppAction::OpenUrl(GITHUB_RELEASES_URL.into()))));
                    fb.hits.push((b_iss, SettingHit::Action(AppAction::OpenUrl(GITHUB_ISSUES_URL.into()))));
                    fb.hits.push((b_cpy, SettingHit::Action(AppAction::CopyText(GITHUB_URL.into()))));
                    fb.row_y += 114.0;

                    // Update Preferences
                    fb.add_toggle(
                        "启动时自动检查更新",
                        "后台静默查询 GitHub Releases 最新版本（不卡顿主界面）",
                        cfg.updates.auto_check,
                        "updates.autoCheck",
                    );
                    fb.add_choices(
                        "更新下载线路",
                        &cfg.updates.mirror,
                        "updates.mirror",
                        &[
                            ("GitHub 直连", ""),
                            ("gh-proxy 加速", "https://gh-proxy.com/"),
                            ("ghfast 加速", "https://ghfast.top/"),
                        ],
                    );

                    // Live Update Status Card
                    let up_card = RectF::new(content.x, fb.row_y, content.w, 122.0);
                    draw_settings_card(c, up_card, 16.0, theme, 1.02);
                    let up_title = if snap.update.checking {
                        "正在检查更新..."
                    } else if snap.update.downloading {
                        "正在下载更新包..."
                    } else if !snap.update.error.is_empty() {
                        "检查更新失败"
                    } else if snap.update.has_update {
                        "发现新版本可供更新"
                    } else {
                        "软件更新状态"
                    };
                    let title_col = if !snap.update.error.is_empty() {
                        theme.danger
                    } else if snap.update.has_update {
                        theme.success
                    } else {
                        theme.text
                    };
                    c.draw_text(
                        up_title,
                        RectF::new(up_card.x + 16.0, up_card.y + 12.0, 260.0, 20.0),
                        13.8,
                        TextWeight::Bold,
                        title_col,
                        TextAlign::Left,
                    );
                    if !snap.update.checked_at.is_empty() {
                        c.draw_text(
                            &format!("上次检查：{}", snap.update.checked_at),
                            RectF::new(up_card.right() - 180.0, up_card.y + 14.0, 164.0, 16.0),
                            10.5,
                            TextWeight::Normal,
                            theme.text_tertiary,
                            TextAlign::Right,
                        );
                    }
                    let msg_line = if !snap.update.error.is_empty() {
                        snap.update.error.clone()
                    } else if !snap.update.status_text.is_empty() {
                        snap.update.status_text.clone()
                    } else {
                        format!("当前版本 v{}，点击下方按钮检查 GitHub Releases", env!("CARGO_PKG_VERSION"))
                    };
                    c.draw_text_ex(
                        &msg_line,
                        RectF::new(up_card.x + 16.0, up_card.y + 36.0, up_card.w - 32.0, 18.0),
                        11.8,
                        TextWeight::Medium,
                        theme.text_muted,
                        TextAlign::Left,
                        false,
                        true,
                    );
                    let sub_line = if !snap.update.release_notes.is_empty() {
                        snap.update.release_notes.clone()
                    } else {
                        format!(
                            "引擎遥测：内存 {:.1} MB | 活跃帧率 {:.0} FPS | 窗口 {} | 托盘 {} | 启动台 {} | 壁纸 {}",
                            snap.stats.process_mem_mb,
                            fps,
                            snap.windows.len(),
                            snap.tray_items.len(),
                            snap.catalog.len(),
                            snap.wallpapers.len()
                        )
                    };
                    c.draw_text_ex(
                        &sub_line,
                        RectF::new(up_card.x + 16.0, up_card.y + 56.0, up_card.w - 32.0, 16.0),
                        10.8,
                        TextWeight::Normal,
                        theme.text_tertiary,
                        TextAlign::Left,
                        false,
                        true,
                    );

                    let b_chk = RectF::new(up_card.x + 16.0, up_card.y + 82.0, 122.0, 29.0);
                    draw_pill_button(
                        c,
                        b_chk,
                        if snap.update.checking { "检查中..." } else { "立即检查更新" },
                        true,
                        hover_pos.is_some_and(|(x, y)| b_chk.contains(x, y)),
                        theme,
                    );
                    fb.hits.push((b_chk, SettingHit::Action(AppAction::CheckUpdate)));

                    let mut bx = b_chk.right() + 8.0;
                    if snap.update.has_update && !snap.update.asset_url.is_empty() {
                        let b_dl = RectF::new(bx, up_card.y + 82.0, 134.0, 29.0);
                        draw_pill_button(
                            c,
                            b_dl,
                            if snap.update.downloading { "下载中..." } else { "下载最新安装包" },
                            false,
                            hover_pos.is_some_and(|(x, y)| b_dl.contains(x, y)),
                            theme,
                        );
                        fb.hits.push((b_dl, SettingHit::Action(AppAction::DownloadUpdate)));
                        bx = b_dl.right() + 8.0;
                    }
                    if !snap.update.downloaded_path.is_empty() {
                        let b_loc = RectF::new(bx, up_card.y + 82.0, 118.0, 29.0);
                        draw_pill_button(c, b_loc, "打开安装包位置", false, hover_pos.is_some_and(|(x, y)| b_loc.contains(x, y)), theme);
                        fb.hits.push((b_loc, SettingHit::Action(AppAction::ShowInFolder(snap.update.downloaded_path.clone()))));
                    }

                    // Bottom Safe Restore & Quit Row
                    let foot_y = up_card.bottom() + 14.0;
                    let restore_btn = RectF::new(content.x, foot_y, 208.0, 34.0);
                    let quit_btn = RectF::new(content.x + 220.0, foot_y, 138.0, 34.0);
                    draw_pill_button(c, restore_btn, "一键恢复 Windows 原始状态", false, hover_pos.is_some_and(|(x, y)| restore_btn.contains(x, y)), theme);
                    c.fill_rounded_rect(quit_btn, 17.0, theme.danger);
                    c.draw_text("安全退出 MacDesk", quit_btn, 12.0, TextWeight::SemiBold, Color::rgba(1.0, 1.0, 1.0, 0.98), TextAlign::Center);
                    fb.hits.push((restore_btn, SettingHit::Action(AppAction::RestoreWindowsDefaults)));
                    fb.hits.push((quit_btn, SettingHit::Action(AppAction::Quit)));
                }
                _ => {
                    // ---- Tab 9: 运行状态与精简日志中心（默认只关注报错/警告与关键里程碑，无噪音！） ----
                    fb.add_toggle(
                        "记录详细 Debug 日志（默认关闭）",
                        "关闭时仅显示报错、警告与关键状态；仅在排查异常时开启",
                        cfg.logging.debug,
                        "logging.debug",
                    );

                    // Action Buttons Row
                    let b_dir = RectF::new(content.x, fb.row_y, 112.0, 30.0);
                    let b_cpy = RectF::new(b_dir.right() + 8.0, fb.row_y, 128.0, 30.0);
                    let b_ref = RectF::new(b_cpy.right() + 8.0, fb.row_y, 72.0, 30.0);
                    let b_clr = RectF::new(content.right() - 88.0, fb.row_y, 88.0, 30.0);
                    draw_pill_button(c, b_dir, "打开日志目录", false, hover_pos.is_some_and(|(x, y)| b_dir.contains(x, y)), theme);
                    draw_pill_button(c, b_cpy, "复制诊断报告", true, hover_pos.is_some_and(|(x, y)| b_cpy.contains(x, y)), theme);
                    draw_pill_button(c, b_ref, "刷新", false, hover_pos.is_some_and(|(x, y)| b_ref.contains(x, y)), theme);
                    c.fill_rounded_rect(
                        b_clr,
                        15.0,
                        if hover_pos.is_some_and(|(x, y)| b_clr.contains(x, y)) {
                            theme.danger
                        } else {
                            theme.danger.with_alpha(0.16)
                        },
                    );
                    c.draw_text(
                        "清空日志",
                        b_clr,
                        11.5,
                        TextWeight::SemiBold,
                        if hover_pos.is_some_and(|(x, y)| b_clr.contains(x, y)) {
                            Color::rgba(1.0, 1.0, 1.0, 0.98)
                        } else {
                            theme.danger
                        },
                        TextAlign::Center,
                    );
                    fb.hits.push((b_dir, SettingHit::Action(AppAction::OpenLogFolder)));
                    fb.hits.push((b_cpy, SettingHit::Action(AppAction::CopyDiagnosticReport)));
                    fb.hits.push((b_ref, SettingHit::Action(AppAction::RefreshAll)));
                    fb.hits.push((b_clr, SettingHit::Action(AppAction::ClearLogs)));

                    // Filter out noisy [DEBUG] lines unless user explicitly enabled Debug mode!
                    let display_logs: Vec<&String> = if cfg.logging.debug {
                        snap.recent_logs.iter().collect()
                    } else {
                        snap.recent_logs
                            .iter()
                            .filter(|l| !l.contains("[DEBUG]"))
                            .collect()
                    };
                    let err_count = display_logs
                        .iter()
                        .filter(|l| l.contains("[ERROR]") || l.contains("[FATAL]"))
                        .count();
                    let warn_count = display_logs
                        .iter()
                        .filter(|l| l.contains("[WARN]"))
                        .count();

                    // Health Summary Banner (instant green/amber/red glance!)
                    let banner_y = fb.row_y + 38.0;
                    let banner = RectF::new(content.x, banner_y, content.w, 34.0);
                    let (b_col, b_txt) = if err_count > 0 {
                        (
                            theme.danger,
                            format!(
                                "▲ 检测到 {err_count} 条错误 / {warn_count} 条警告  |  共 {} 条关键记录 ({} KB)",
                                display_logs.len(),
                                snap.log_file_size_kb
                            ),
                        )
                    } else if warn_count > 0 {
                        (
                            theme.warn,
                            format!(
                                "▲ 检测到 {warn_count} 条警告，0 错误  |  共 {} 条关键记录 ({} KB)",
                                display_logs.len(),
                                snap.log_file_size_kb
                            ),
                        )
                    } else {
                        (
                            theme.success,
                            format!(
                                "● 系统运行正常（0 错误 / 0 警告）  |  {}模式 · {} 条记录 ({} KB)",
                                if cfg.logging.debug { "详细调试" } else { "精简" },
                                display_logs.len(),
                                snap.log_file_size_kb
                            ),
                        )
                    };
                    c.fill_rounded_rect(banner, 10.0, b_col.with_alpha(0.14));
                    c.stroke_rounded_rect(banner, 10.0, b_col.with_alpha(0.45), 1.0);
                    c.draw_text(
                        &b_txt,
                        banner.inset(12.0, 0.0),
                        11.5,
                        TextWeight::SemiBold,
                        b_col,
                        TextAlign::Left,
                    );

                    // Clean Scrollable Dark Log Console
                    let box_top = banner.bottom() + 10.0;
                    let console = RectF::new(content.x, box_top, content.w, (content.bottom() - box_top).max(150.0));
                    c.fill_rounded_rect(console, 14.0, Color::rgb_u8(16, 18, 26, 0.94));
                    c.stroke_rounded_rect(console, 14.0, Color::rgba(1.0, 1.0, 1.0, 0.14), 1.0);

                    let pad = 10.0;
                    let line_h = 19.0;
                    let vp_h = (console.h - pad * 2.0).max(40.0);
                    let total_h = display_logs.len() as f32 * line_h;
                    log_max_scroll = (total_h - vp_h).max(0.0);
                    let scroll = log_scroll.clamp(0.0, log_max_scroll);

                    if display_logs.is_empty() {
                        c.draw_text(
                            "暂无错误或警告，系统运行平稳",
                            console,
                            12.5,
                            TextWeight::Medium,
                            Color::rgb_u8(52, 211, 153, 0.90),
                            TextAlign::Center,
                        );
                    } else {
                        for (idx, line) in display_logs.iter().rev().enumerate() {
                            let y = console.y + pad + idx as f32 * line_h - scroll;
                            if y + line_h < console.y + pad || y > console.bottom() - pad {
                                continue;
                            }
                            let col = if line.contains("[ERROR]") || line.contains("[FATAL]") {
                                Color::rgb_u8(255, 105, 97, 0.98)
                            } else if line.contains("[WARN]") {
                                Color::rgb_u8(255, 186, 73, 0.98)
                            } else if line.contains("[DEBUG]") {
                                Color::rgb_u8(152, 162, 182, 0.80)
                            } else {
                                Color::rgb_u8(216, 228, 248, 0.92)
                            };
                            c.draw_text_ex(
                                line,
                                RectF::new(console.x + 12.0, y, console.w - 26.0, line_h),
                                10.8,
                                TextWeight::Normal,
                                col,
                                TextAlign::Left,
                                false,
                                true,
                            );
                        }
                        if log_max_scroll > 1.0 {
                            let sb_h = (vp_h * (vp_h / total_h)).clamp(24.0, vp_h * 0.8);
                            let sb_y = console.y + pad + (scroll / log_max_scroll) * (vp_h - sb_h);
                            c.fill_rounded_rect(
                                RectF::new(console.right() - 6.0, sb_y, 3.0, sb_h),
                                1.5,
                                Color::rgba(1.0, 1.0, 1.0, 0.35),
                            );
                        }
                    }
                }
            }
        });

        self.hits = hits;
        self.sliders = sliders;
        self.wall_max_scroll = wall_max_scroll;
        self.log_max_scroll = log_max_scroll;
        self.dirty = false;
    }
}

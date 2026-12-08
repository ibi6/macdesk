use crate::actions::AppAction;
use macdesk_core::config::MacDeskConfig;
use macdesk_core::dock_metrics::{
    compute_dock_win_height, compute_item_magnification, effective_dock_hide_mode, DockHideMode,
    Spring,
};
use macdesk_core::state::{AppSnapshot, DockAppEntry, DockEntryKind};
use macdesk_gfx::canvas::{GlassCanvas, RectF};
use macdesk_gfx::device::{GpuDevice, TextAlign, TextWeight};
use macdesk_gfx::surface::{ComposedWindow, MouseButton, WindowEvent, WindowSpec};
use macdesk_gfx::theme::{Color, Theme};
use macdesk_win32::windows::{is_any_mouse_button_down, is_window_foreground};
use std::collections::HashMap;
use std::time::Instant;

struct DragPinState {
    uid: String,
    entry: DockAppEntry,
    anchor_x: f32,
    start_x: f32,
    moved: bool,
}

struct LayoutEntry {
    entry: DockAppEntry,
    rect: RectF,
}

/// True 180Hz GPU DirectComposition macOS Dock with Gaussian Wave magnification,
/// spring proximity blending, bounce animations, live DWM hover previews, wheel window cycling,
/// drag-drop pinning, smart dodge/auto-hide, and dynamic click-through!
pub struct DockView {
    pub win: ComposedWindow,
    screen_w: i32,
    screen_h: i32,
    win_h: i32,
    prox_spring: Spring,
    hide_spring: Spring,
    mouse_x: Option<f32>,
    smooth_mouse_x: Option<f32>,
    pointer_inside: bool,
    hovered_uid: Option<String>,
    hover_started_at: Option<Instant>,
    preview_triggered_uid: Option<String>,
    bounce_times: HashMap<String, Instant>,
    drag_pin: Option<DragPinState>,
    layout: Vec<LayoutEntry>,
    shelf_rect: RectF,
    pub settings_running: bool,
    pub dirty: bool,
}

impl DockView {
    pub fn new(screen_w: i32, screen_h: i32, cfg: &MacDeskConfig) -> anyhow::Result<Self> {
        let win_h = compute_dock_win_height(&cfg.dock);
        let mut win = ComposedWindow::new(
            "MacDesk Dock",
            WindowSpec {
                x: 0,
                y: screen_h - win_h,
                width: screen_w,
                height: win_h,
                topmost: true,
                no_activate: true,
                accept_drops: true,
                desktop_layer: false,
            },
        )?;
        win.set_click_through(true);
        Ok(Self {
            win,
            screen_w,
            screen_h,
            win_h,
            prox_spring: Spring::new(0.0, 260.0, 25.0),
            hide_spring: Spring::new(0.0, 220.0, 24.0),
            mouse_x: None,
            smooth_mouse_x: None,
            pointer_inside: false,
            hovered_uid: None,
            hover_started_at: None,
            preview_triggered_uid: None,
            bounce_times: HashMap::new(),
            drag_pin: None,
            layout: Vec::new(),
            shelf_rect: RectF::default(),
            settings_running: false,
            dirty: true,
        })
    }

    pub fn update_global_cursor(
        &mut self,
        gx: f32,
        gy: f32,
        cfg: &MacDeskConfig,
        snap: &AppSnapshot,
    ) {
        let scale = self.win.dpi_scale.max(0.5);
        let log_screen_h = self.screen_h as f32 / scale;
        let local_x = gx;
        let local_y = gy - (log_screen_h - self.win_h as f32);
        let near_bottom_edge = gy >= (log_screen_h - 5.0);

        let aura = RectF::new(
            (self.shelf_rect.x - 36.0).max(0.0),
            (self.shelf_rect.y - 28.0).max(0.0),
            self.shelf_rect.w + 72.0,
            self.win_h as f32,
        );
        let in_aura = self.shelf_rect.w > 10.0 && aura.contains(local_x, local_y);

        // Compute auto-hide / smart-dodge target
        let hide_mode = effective_dock_hide_mode(&cfg.dock);
        let should_hide = match hide_mode {
            DockHideMode::Never => false,
            DockHideMode::Dodge => snap.dock_overlapped && !in_aura && !near_bottom_edge,
            DockHideMode::Always => !in_aura && !near_bottom_edge,
        };
        let target_hide = if should_hide { 1.0 } else { 0.0 };
        if (self.hide_spring.target - target_hide).abs() > 0.01 {
            self.hide_spring.set_target(target_hide);
            self.dirty = true;
        }

        // Click-through everywhere outside the tight glass shelf + active icon tops!
        let top_pad = if self.prox_spring.value > 0.05 { 34.0 } else { 6.0 };
        let interactive_zone = if self.hide_spring.value > 0.85 {
            RectF::new(0.0, (self.win_h - 4) as f32, self.win.width as f32, 4.0)
        } else {
            RectF::new(
                self.shelf_rect.x - 8.0,
                self.shelf_rect.y - top_pad,
                self.shelf_rect.w + 16.0,
                self.shelf_rect.h + top_pad + 12.0,
            )
        };
        let inside_interactive = interactive_zone.contains(local_x, local_y);
        self.win.set_click_through(!inside_interactive && self.drag_pin.is_none());

        if (inside_interactive || self.drag_pin.is_some()) && self.hide_spring.value < 0.4 {
            let moved = self
                .mouse_x
                .is_none_or(|prev| (prev - local_x).abs() > 0.5);
            if !self.pointer_inside || moved {
                self.pointer_inside = true;
                self.mouse_x = Some(local_x);
                self.prox_spring.set_target(1.0);
                self.dirty = true;
            }
        } else if self.pointer_inside {
            self.pointer_inside = false;
            self.prox_spring.set_target(0.0);
            self.dirty = true;
        }
    }

    fn activate_entry(&mut self, entry: &DockAppEntry, anchor_x: f32, actions: &mut Vec<AppAction>) {
        self.bounce_times.insert(entry.uid.clone(), Instant::now());
        self.dirty = true;
        match entry.kind {
            DockEntryKind::Finder => {
                if entry.windows.is_empty() {
                    actions.push(AppAction::OpenFinder);
                } else {
                    let fg_pos = entry
                        .windows
                        .iter()
                        .position(|w| is_window_foreground(w.hwnd));
                    actions.push(AppAction::ClosePopovers);
                    match fg_pos {
                        Some(_) if entry.windows.len() > 1 => {
                            let hwnds: Vec<isize> = entry.windows.iter().map(|w| w.hwnd).collect();
                            actions.push(AppAction::CycleAppWindow { hwnds, delta: 1 });
                        }
                        Some(_) => actions.push(AppAction::FocusWindow(entry.windows[0].hwnd)),
                        None => actions.push(AppAction::FocusWindow(entry.windows[0].hwnd)),
                    }
                }
            }
            DockEntryKind::Launchpad => actions.push(AppAction::ToggleLaunchpad),
            DockEntryKind::Downloads => {
                actions.push(AppAction::ToggleDownloadsPopover(anchor_x));
            }
            DockEntryKind::Trash => actions.push(AppAction::OpenRecycleBin),
            DockEntryKind::Settings => actions.push(AppAction::OpenSettings(0)),
            DockEntryKind::App => {
                if entry.windows.len() > 1 {
                    let any_fg = entry.windows.iter().any(|w| is_window_foreground(w.hwnd));
                    if !any_fg {
                        // Clicking an inactive multi-window app immediately brings its most recent window to the very front!
                        actions.push(AppAction::ClosePopovers);
                        actions.push(AppAction::FocusWindow(entry.windows[0].hwnd));
                    } else {
                        // Already active -> cycle to the next window AND show the live preview deck so user can pick directly
                        let hwnds_only: Vec<isize> =
                            entry.windows.iter().map(|w| w.hwnd).collect();
                        actions.push(AppAction::CycleAppWindow {
                            hwnds: hwnds_only,
                            delta: 1,
                        });
                        let preview_list = entry
                            .windows
                            .iter()
                            .map(|w| (w.hwnd, w.title.clone(), w.is_active))
                            .collect();
                        actions.push(AppAction::ShowDockPreview {
                            anchor_x,
                            app_name: entry.name.clone(),
                            hwnds: preview_list,
                        });
                    }
                } else if let Some(w) = entry.windows.first() {
                    if !w.minimized && is_window_foreground(w.hwnd) {
                        actions.push(AppAction::MinimizeWindow(w.hwnd));
                    } else {
                        actions.push(AppAction::ClosePopovers);
                        actions.push(AppAction::FocusWindow(w.hwnd));
                    }
                } else if !entry.exe_path.is_empty() {
                    actions.push(AppAction::LaunchPath(entry.exe_path.clone()));
                }
            }
        }
    }

    pub fn handle_events(&mut self, actions: &mut Vec<AppAction>) {
        let mut saw_left_up = false;
        for ev in self.win.drain_events() {
            match ev {
                WindowEvent::PointerMove { x, y } => {
                    self.mouse_x = Some(x);
                    self.pointer_inside = true;
                    self.prox_spring.set_target(1.0);
                    // Live drag-to-reorder for pinned apps directly on the Dock (no SetCapture on WS_EX_NOACTIVATE!)
                    if let Some(ref mut dp) = self.drag_pin {
                        if !dp.moved && (x - dp.start_x).abs() >= 18.0 {
                            dp.moved = true;
                        }
                        if dp.moved {
                            let uid = dp.uid.clone();
                            let pinned_slots: Vec<(usize, f32, &str)> = self
                                .layout
                                .iter()
                                .filter(|it| it.entry.kind == DockEntryKind::App && it.entry.pinned)
                                .enumerate()
                                .map(|(idx, it)| (idx, it.rect.cx(), it.entry.uid.as_str()))
                                .collect();
                            if let Some((cur_idx, _, _)) =
                                pinned_slots.iter().find(|(_, _, u)| *u == uid.as_str())
                            {
                                let target_idx = pinned_slots
                                    .iter()
                                    .min_by(|a, b| {
                                        (a.1 - x)
                                            .abs()
                                            .partial_cmp(&(b.1 - x).abs())
                                            .unwrap_or(std::cmp::Ordering::Equal)
                                    })
                                    .map(|(idx, _, _)| *idx)
                                    .unwrap_or(*cur_idx);
                                if target_idx != *cur_idx {
                                    actions.push(AppAction::MoveDockPin {
                                        uid,
                                        to_index: target_idx,
                                    });
                                }
                            }
                            self.dirty = true;
                            continue;
                        }
                    }
                    let next_hov = self
                        .layout
                        .iter()
                        .find(|it| it.rect.inset(-4.0, -8.0).contains(x, y))
                        .map(|it| it.entry.uid.clone());
                    if next_hov != self.hovered_uid {
                        self.hovered_uid = next_hov;
                        self.hover_started_at = self.hovered_uid.as_ref().map(|_| Instant::now());
                        if self.hovered_uid.is_none() {
                            self.preview_triggered_uid = None;
                        }
                    }
                    self.dirty = true;
                }
                WindowEvent::PointerLeave => {
                    if self.drag_pin.is_some() {
                        continue;
                    }
                    self.pointer_inside = false;
                    self.prox_spring.set_target(0.0);
                    self.hovered_uid = None;
                    self.hover_started_at = None;
                    self.preview_triggered_uid = None;
                    // Do NOT close DockPreview immediately — PopoverHost's hover-bridge grace timer
                    // keeps it alive when the user moves the cursor up into the preview cards!
                    self.dirty = true;
                }
                WindowEvent::PointerDown {
                    x,
                    y,
                    button: MouseButton::Left,
                } => {
                    if let Some((entry, cx)) = self
                        .layout
                        .iter()
                        .find(|it| it.rect.inset(-4.0, -8.0).contains(x, y))
                        .map(|it| (it.entry.clone(), it.rect.cx()))
                    {
                        if entry.kind == DockEntryKind::App && entry.pinned {
                            // Track potential drag-to-reorder WITHOUT calling SetCapture (which fails on WS_EX_NOACTIVATE!);
                            // normal clicks always activate the captured entry snapshot cleanly on mouse-up!
                            self.drag_pin = Some(DragPinState {
                                uid: entry.uid.clone(),
                                entry,
                                anchor_x: cx,
                                start_x: x,
                                moved: false,
                            });
                        } else {
                            self.activate_entry(&entry, cx, actions);
                        }
                    }
                }
                WindowEvent::PointerUp {
                    button: MouseButton::Left,
                    ..
                } => {
                    saw_left_up = true;
                    if let Some(dp) = self.drag_pin.take() {
                        if dp.moved {
                            actions.push(AppAction::SaveConfig);
                        } else {
                            self.activate_entry(&dp.entry, dp.anchor_x, actions);
                        }
                    }
                }
                WindowEvent::PointerDown {
                    x,
                    y,
                    button: MouseButton::Right,
                } => {
                    // Never delete immediately on right-click! Always open a rich macOS context menu!
                    if let Some(it) = self.layout.iter().find(|it| it.rect.inset(-4.0, -8.0).contains(x, y)) {
                        actions.push(AppAction::ShowDockContextMenu {
                            anchor_x: it.rect.cx(),
                            entry: Some(it.entry.clone()),
                        });
                    } else {
                        actions.push(AppAction::ShowDockContextMenu {
                            anchor_x: x,
                            entry: None,
                        });
                    }
                }
                WindowEvent::Wheel { x, y, delta } => {
                    if let Some(it) = self.layout.iter().find(|it| it.rect.inset(-4.0, -8.0).contains(x, y)) {
                        if it.entry.windows.len() > 1 {
                            let hwnds: Vec<isize> = it.entry.windows.iter().map(|w| w.hwnd).collect();
                            actions.push(AppAction::CycleAppWindow {
                                hwnds,
                                delta: if delta > 0 { -1 } else { 1 },
                            });
                        }
                    }
                }
                WindowEvent::DroppedFiles(paths) => {
                    for p in paths {
                        actions.push(AppAction::PinFileToDock(p));
                    }
                }
                _ => {}
            }
        }
        // Fail-safe: if mouse button was released outside the Dock window while dragging a pinned icon,
        // finalize cleanly so no click or drag is EVER lost or stuck!
        if !saw_left_up && self.drag_pin.is_some() && !is_any_mouse_button_down() {
            if let Some(dp) = self.drag_pin.take() {
                if dp.moved {
                    actions.push(AppAction::SaveConfig);
                } else {
                    self.activate_entry(&dp.entry, dp.anchor_x, actions);
                }
            }
        }
    }

    /// Advances 180Hz springs & bounce animations. Returns `true` if another frame is needed immediately.
    pub fn tick(&mut self, dt: f32, cfg: &MacDeskConfig, actions: &mut Vec<AppAction>) -> bool {
        let mut animating = false;
        if self.prox_spring.step(dt) {
            animating = true;
        }
        if self.hide_spring.step(dt) {
            animating = true;
        }

        // Smooth cursor tracking for ultra-fluid wave follow at 180Hz
        if let Some(mx) = self.mouse_x {
            let speed = cfg.dock.magnify_speed.clamp(8.0, 32.0);
            let alpha = 1.0 - (-speed * dt).exp();
            match self.smooth_mouse_x {
                Some(prev) => {
                    let next = prev + (mx - prev) * alpha;
                    if (next - mx).abs() > 0.15 {
                        animating = true;
                    }
                    self.smooth_mouse_x = Some(next);
                }
                None => self.smooth_mouse_x = Some(mx),
            }
        }

        // Prune finished bounces
        self.bounce_times.retain(|_, t| t.elapsed().as_secs_f32() < 0.65);
        if !self.bounce_times.is_empty() {
            animating = true;
        }

        // Hover live DWM thumbnail preview trigger (180ms crisp response on any running app, including Finder!)
        if cfg.dock.show_preview {
            if let (Some(uid), Some(started)) = (&self.hovered_uid, self.hover_started_at) {
                if started.elapsed().as_millis() >= 180
                    && self.preview_triggered_uid.as_deref() != Some(uid.as_str())
                {
                    if let Some(it) = self.layout.iter().find(|l| &l.entry.uid == uid) {
                        if !it.entry.windows.is_empty() {
                            let hwnds = it
                                .entry
                                .windows
                                .iter()
                                .map(|w| (w.hwnd, w.title.clone(), w.is_active))
                                .collect();
                            self.preview_triggered_uid = Some(uid.clone());
                            actions.push(AppAction::ShowDockPreview {
                                anchor_x: it.rect.cx(),
                                app_name: it.entry.name.clone(),
                                hwnds,
                            });
                        }
                    }
                }
            }
        }

        if animating {
            self.dirty = true;
        }
        animating
    }

    pub fn is_pointer_hovering_item(&self) -> bool {
        self.hovered_uid.is_some()
    }

    fn build_entries(cfg: &MacDeskConfig, snap: &AppSnapshot, settings_running: bool) -> Vec<DockAppEntry> {
        let mut entries = Vec::with_capacity(24);
        let explorer_wins: Vec<_> = snap
            .windows
            .iter()
            .filter(|w| w.exe_path.to_ascii_lowercase().ends_with("explorer.exe"))
            .cloned()
            .collect();

        entries.push(DockAppEntry {
            uid: "sys:finder".into(),
            name: "访达".into(),
            exe_path: String::new(),
            icon_key: String::new(),
            pinned: true,
            running: !explorer_wins.is_empty(),
            active: explorer_wins.iter().any(|w| w.is_active),
            windows: explorer_wins,
            kind: DockEntryKind::Finder,
        });
        entries.push(DockAppEntry {
            uid: "sys:launchpad".into(),
            name: "启动台".into(),
            exe_path: String::new(),
            icon_key: String::new(),
            pinned: true,
            running: false,
            active: false,
            windows: Vec::new(),
            kind: DockEntryKind::Launchpad,
        });

        let mut matched_exes = std::collections::HashSet::new();
        for pin in &cfg.pins {
            let low = pin.path.to_ascii_lowercase();
            matched_exes.insert(low.clone());
            let wins: Vec<_> = snap
                .windows
                .iter()
                .filter(|w| !low.is_empty() && w.exe_path.to_ascii_lowercase() == low)
                .cloned()
                .collect();
            entries.push(DockAppEntry {
                uid: pin.id.clone(),
                name: pin.name.clone(),
                exe_path: pin.path.clone(),
                icon_key: pin.path.clone(),
                pinned: true,
                running: !wins.is_empty(),
                active: wins.iter().any(|w| w.is_active),
                windows: wins,
                kind: DockEntryKind::App,
            });
        }

        if cfg.dock.show_running {
            let mut by_exe: HashMap<String, Vec<_>> = HashMap::new();
            let mut order = Vec::new();
            for w in &snap.windows {
                let low = w.exe_path.to_ascii_lowercase();
                if low.is_empty() || low.ends_with("explorer.exe") || matched_exes.contains(&low) {
                    continue;
                }
                if !by_exe.contains_key(&low) {
                    order.push((low.clone(), w.app_name.clone(), w.exe_path.clone()));
                }
                by_exe.entry(low).or_default().push(w.clone());
            }
            for (low, name, exe_path) in order {
                let wins = by_exe.remove(&low).unwrap_or_default();
                entries.push(DockAppEntry {
                    uid: format!("run:{low}"),
                    name,
                    icon_key: exe_path.clone(),
                    exe_path,
                    pinned: false,
                    running: true,
                    active: wins.iter().any(|w| w.is_active),
                    windows: wins,
                    kind: DockEntryKind::App,
                });
            }
        }

        if cfg.dock.show_downloads {
            entries.push(DockAppEntry {
                uid: "sys:downloads".into(),
                name: "下载".into(),
                exe_path: String::new(),
                icon_key: String::new(),
                pinned: true,
                running: false,
                active: false,
                windows: Vec::new(),
                kind: DockEntryKind::Downloads,
            });
        }
        entries.push(DockAppEntry {
            uid: "sys:trash".into(),
            name: if snap.stats.recycle_count > 0 {
                format!("废纸篓 ({})", snap.stats.recycle_count)
            } else {
                "废纸篓".into()
            },
            exe_path: String::new(),
            icon_key: String::new(),
            pinned: true,
            running: false,
            active: false,
            windows: Vec::new(),
            kind: DockEntryKind::Trash,
        });
        if cfg.dock.show_settings {
            entries.push(DockAppEntry {
                uid: "sys:settings".into(),
                name: "偏好设置".into(),
                exe_path: String::new(),
                icon_key: String::new(),
                pinned: true,
                running: settings_running,
                active: false,
                windows: Vec::new(),
                kind: DockEntryKind::Settings,
            });
        }
        entries
    }

    pub fn render(
        &mut self,
        gpu: &GpuDevice,
        cfg: &MacDeskConfig,
        snap: &AppSnapshot,
        theme: &Theme,
    ) {
        if !cfg.dock.enabled || snap.fullscreen_active {
            self.win.hide_and_release();
            return;
        }
        let target_h = compute_dock_win_height(&cfg.dock);
        if target_h != self.win_h {
            self.win_h = target_h;
            self.win.set_bounds(0, self.screen_h - self.win_h, self.screen_w, self.win_h);
        }
        self.win.show();

        let entries = Self::build_entries(cfg, snap, self.settings_running);
        let base = cfg.dock.icon_size.clamp(28.0, 72.0);
        let gap = cfg.dock.icon_gap.clamp(2.0, 16.0);
        let bottom_off = cfg.dock.bottom_offset.clamp(0.0, 20.0);
        let hide_shift = self.hide_spring.value * (base + 34.0);
        let win_w = self.win.width as f32;
        let win_h = self.win.height as f32;

        // Authentic macOS 3-Zone Dock dividers:
        // Zone 1: Finder + Launchpad + Pinned Apps  |  Zone 2: Running Unpinned Apps  |  Zone 3: Downloads / Trash / Settings
        let n = entries.len();
        let run_divider_idx = entries
            .iter()
            .position(|e| e.kind == DockEntryKind::App && !e.pinned);
        let sys_divider_idx = entries
            .iter()
            .position(|e| matches!(e.kind, DockEntryKind::Downloads | DockEntryKind::Trash | DockEntryKind::Settings));
        let div_gap = 14.0;
        let div_total = (if run_divider_idx.is_some() { div_gap } else { 0.0 })
            + (if sys_divider_idx.is_some() { div_gap } else { 0.0 });
        let rest_total_w = n as f32 * base + (n.saturating_sub(1)) as f32 * gap + div_total;
        let rest_start_x = (win_w - rest_total_w) * 0.5;

        let mut sizes = Vec::with_capacity(n);
        let mut lifts = Vec::with_capacity(n);
        let mut total_w = div_total;
        for (i, _) in entries.iter().enumerate() {
            let mut extra_before = 0.0;
            if run_divider_idx.is_some_and(|d| i >= d) {
                extra_before += div_gap;
            }
            if sys_divider_idx.is_some_and(|d| i >= d) {
                extra_before += div_gap;
            }
            let rcx = rest_start_x + i as f32 * (base + gap) + extra_before + base * 0.5;
            let (sz, lift) = compute_item_magnification(
                rcx,
                self.smooth_mouse_x,
                self.prox_spring.value,
                &cfg.dock,
            );
            sizes.push(sz);
            lifts.push(lift);
            total_w += sz;
            if i + 1 < n {
                total_w += gap;
            }
        }

        let shelf_pad_x = 14.0;
        let shelf_h = base + 18.0;
        let full_backdrop = snap.primary_has_maximized && cfg.dock.adaptive_backdrop;
        let shelf_w = if full_backdrop {
            win_w
        } else {
            (total_w + shelf_pad_x * 2.0).min(win_w - 16.0)
        };
        let shelf_x = (win_w - shelf_w) * 0.5;
        let shelf_y = win_h - shelf_h - (if full_backdrop { 0.0 } else { bottom_off }) + hide_shift;
        self.shelf_rect = RectF::new(shelf_x, shelf_y, shelf_w, shelf_h);

        let mut cur_x = (win_w - total_w) * 0.5;
        let base_bottom_y = shelf_y + shelf_h - 10.0;
        let mut new_layout = Vec::with_capacity(n);
        let mut divider_xs: Vec<f32> = Vec::with_capacity(2);

        for (i, entry) in entries.into_iter().enumerate() {
            if run_divider_idx == Some(i) {
                divider_xs.push(cur_x + (div_gap - gap) * 0.5 + 1.0);
                cur_x += div_gap;
            }
            if sys_divider_idx == Some(i) {
                divider_xs.push(cur_x + (div_gap - gap) * 0.5 + 1.0);
                cur_x += div_gap;
            }
            let sz = sizes[i];
            let lift = lifts[i];
            let bounce_dy = self
                .bounce_times
                .get(&entry.uid)
                .map(|t| {
                    let s = t.elapsed().as_secs_f32();
                    if s < 0.65 && cfg.dock.bounce {
                        -(s * std::f32::consts::PI * 3.0).sin().abs() * (1.0 - s / 0.65) * 16.0
                    } else {
                        0.0
                    }
                })
                .unwrap_or(0.0);
            let rect = RectF::new(cur_x, base_bottom_y - sz - lift + bounce_dy, sz, sz);
            new_layout.push(LayoutEntry { entry, rect });
            cur_x += sz + gap;
        }

        let hovered_uid = self.hovered_uid.clone();
        let show_tooltip = cfg.dock.show_tooltip;
        let recycle_has_items = snap.stats.recycle_count > 0;
        let shelf_rect = self.shelf_rect;
        let shelf_radius = if full_backdrop { 0.0 } else { (shelf_h * 0.30).clamp(14.0, 22.0) };

        let _ = self.win.render(gpu, |c: &mut GlassCanvas<'_>| {
            // Draw liquid-glass Dock shelf
            if full_backdrop {
                c.fill_rect(shelf_rect, theme.glass_bg_strong);
                c.draw_line(
                    0.0,
                    shelf_rect.y,
                    win_w,
                    shelf_rect.y,
                    theme.glass_border.with_alpha(0.45),
                    1.0,
                );
            } else {
                c.draw_liquid_glass(shelf_rect, shelf_radius, theme, false);
            }

            // Authentic macOS 3-Zone vertical glass dividers (Pinned Apps | Running Apps | System Utilities)
            for dx in &divider_xs {
                c.draw_line(
                    *dx,
                    shelf_rect.y + 11.0,
                    *dx,
                    shelf_rect.bottom() - 11.0,
                    theme.glass_divider.with_alpha(if theme.dark { 0.36 } else { 0.24 }),
                    1.2,
                );
            }

            // Draw icons + running dots + tooltip
            for it in &new_layout {
                let r = it.rect;
                match it.entry.kind {
                    DockEntryKind::Finder => c.draw_finder_icon(r),
                    DockEntryKind::Launchpad => c.draw_launchpad_icon(r),
                    DockEntryKind::Downloads => c.draw_downloads_icon(r),
                    DockEntryKind::Trash => c.draw_trash_icon(r, recycle_has_items),
                    DockEntryKind::Settings => c.draw_settings_icon(r),
                    DockEntryKind::App => {
                        let bmp_opt = gpu.get_cached_bitmap(&it.entry.icon_key).or_else(|| {
                            it.entry
                                .windows
                                .first()
                                .and_then(|w| gpu.get_cached_bitmap(&format!("hwnd:{}", w.hwnd)))
                        });
                        if let Some(bmp) = bmp_opt {
                            c.draw_bitmap(&bmp, r.inset(1.0, 1.0), 1.0);
                        } else {
                            // Sleek squircle fallback monogram while icon extracts asynchronously
                            let rad = r.w * 0.22;
                            c.fill_gradient_rounded_rect(
                                r,
                                rad,
                                theme.accent.with_alpha(0.88),
                                theme.purple.with_alpha(0.88),
                            );
                            let ch = it
                                .entry
                                .name
                                .chars()
                                .next()
                                .unwrap_or('A')
                                .to_uppercase()
                                .to_string();
                            c.draw_text(
                                &ch,
                                r,
                                r.w * 0.44,
                                TextWeight::Bold,
                                Color::rgba(1.0, 1.0, 1.0, 0.96),
                                TextAlign::Center,
                            );
                        }
                    }
                }

                // Running / Active indicator dot + crisp multi-window count badge when app has 2+ windows
                if it.entry.windows.len() > 1 {
                    let b_sz = 16.0;
                    let br = RectF::new(r.right() - b_sz + 2.0, r.y - 2.0, b_sz, b_sz);
                    c.fill_circle(br.cx(), br.cy(), b_sz * 0.5, theme.accent);
                    c.stroke_circle(br.cx(), br.cy(), b_sz * 0.5, Color::rgba(1.0, 1.0, 1.0, 0.85), 1.0);
                    c.draw_text(
                        &it.entry.windows.len().min(9).to_string(),
                        br,
                        9.5,
                        TextWeight::Bold,
                        Color::rgba(1.0, 1.0, 1.0, 0.98),
                        TextAlign::Center,
                    );
                }
                if it.entry.running {
                    let dot_y = shelf_rect.bottom() - 5.0;
                    if it.entry.active {
                        c.fill_rounded_rect(
                            RectF::new(r.cx() - 6.0, dot_y - 2.0, 12.0, 4.0),
                            2.0,
                            theme.accent,
                        );
                    } else {
                        c.fill_circle(r.cx(), dot_y, 2.3, theme.dot_color);
                    }
                }

                // Floating glass tooltip over hovered icon
                if show_tooltip && hovered_uid.as_deref() == Some(it.entry.uid.as_str()) {
                    let tw = (it.entry.name.chars().count() as f32 * 11.0 + 24.0).clamp(58.0, 210.0);
                    let th = 26.0;
                    let tx = (r.cx() - tw * 0.5).clamp(8.0, win_w - tw - 8.0);
                    let ty = (r.y - th - 10.0).max(4.0);
                    let tr = RectF::new(tx, ty, tw, th);
                    c.draw_liquid_glass(tr, 10.0, theme, true);
                    c.draw_text(&it.entry.name, tr, 12.0, TextWeight::Medium, theme.text, TextAlign::Center);
                }
            }
        });

        self.layout = new_layout;
        self.dirty = false;
    }
}

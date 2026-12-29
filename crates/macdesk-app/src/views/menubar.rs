use crate::actions::AppAction;
use chrono::Local;
mod layout;
mod paint;
use layout::{Focus, Kind, Layout, Wheel};
use macdesk_core::config::MacDeskConfig;
use macdesk_core::dock_metrics::{ScreenRect, Spring};
use macdesk_core::island_model::{centered_island_lane, format_net_speed_short, is_island_visible};
use macdesk_core::state::{AppSnapshot, PeripheralKind, TrayAppItem};
use macdesk_gfx::canvas::{GlassCanvas, RectF};
use macdesk_gfx::device::{GpuDevice, TextAlign, TextWeight};
use macdesk_gfx::surface::{ComposedWindow, MouseButton, WindowEvent, WindowSpec};
use macdesk_gfx::theme::Theme;
use macdesk_win32::windows::is_any_mouse_button_down;
use std::time::{Duration, Instant};

#[derive(Clone)]
struct HitZone {
    rect: RectF,
    action: AppAction,
}

/// Evaluates whether the top MenuBar wants to auto-hide given its configured `hide_mode`
/// (`"never"` | `"dodge"` | `"always"`) and whether a maximized window is present on the primary monitor.
pub fn should_hide_menubar(hide_mode: &str, primary_has_maximized: bool) -> bool {
    match hide_mode {
        "always" => true,
        "dodge" => primary_has_maximized,
        _ => false,
    }
}

fn menubar_obstructs_foreground(cfg: &MacDeskConfig, snap: &AppSnapshot) -> bool {
    snap.foreground_overlaps_menubar
        && macdesk_core::config::should_reserve_menubar_work_area(&cfg.menubar)
}

fn cjk_text_width(s: &str, ascii_w: f32, wide_w: f32) -> f32 {
    s.chars()
        .map(|ch| if ch.is_ascii() { ascii_w } else { wide_w })
        .sum()
}

pub struct MenuBarView {
    pub win: ComposedWindow,
    screen_w: i32,
    screen_h: i32,
    monitor: Option<ScreenRect>,
    secondary_maximized: bool,
    layout: Layout,
    focus: Focus,
    pointer: Option<(f32, f32)>,
    local_dirty: bool,
    wheel: Wheel,
    step: i32,
    last_audio: (u8, bool),
    hits: Vec<HitZone>,
    right_hits: Vec<HitZone>,
    tray_right_down: Option<String>,
    hover_idx: Option<usize>,
    /// Tray icon that currently has an active native hover (entered, not yet left).
    hover_tray_item: Option<TrayAppItem>,
    /// Timestamp of the last legacy-callback hover pulse, throttled to ~30 Hz.
    hover_tray_pulse_at: Option<Instant>,
    left_wing_rect: RectF,
    right_wing_rect: RectF,
    is_split: bool,
    hide_spring: Spring, // 0.0 = visible, 1.0 = smoothly slid off-screen above top edge
    edge_dwell_since: Option<Instant>,
    edge_dwell_ms: u64,
    pointer_in_aura: bool,
    last_popover_open: bool,
    pub dirty: bool,
}

impl MenuBarView {
    pub fn new(screen_w: i32, screen_h: i32) -> anyhow::Result<Self> {
        Self::new_at(screen_w, screen_h, None)
    }

    pub fn new_for_monitor(monitor: ScreenRect) -> anyhow::Result<Self> {
        Self::new_at(monitor.width(), monitor.height(), Some(monitor))
    }

    fn new_at(screen_w: i32, screen_h: i32, monitor: Option<ScreenRect>) -> anyhow::Result<Self> {
        let (x, y) = monitor.map_or((0, 0), |rect| (rect.left + rect.width() / 2, rect.top));
        let mut win = ComposedWindow::new(
            if monitor.is_some() {
                "MacDesk Secondary MenuBar"
            } else {
                "MacDesk MenuBar"
            },
            WindowSpec {
                x,
                y,
                width: 32,
                height: 32,
                topmost: true,
                no_activate: true,
                accept_drops: false,
                desktop_layer: false,
            },
        )?;
        win.refresh_dpi_scale();
        let dpi = win.dpi_scale.max(0.5);
        let log_w = ((screen_w as f32 / dpi).round() as i32).max(320);
        win.set_bounds(monitor.map_or(0, |rect| rect.left), y, log_w, 32);
        // Start click-through by default so MenuBar NEVER blocks clicks before first cursor sync
        win.set_click_through(true);
        // Single-buffered IDCompositionSurface cuts MenuBar pixel memory by 50%!
        win.set_single_buffered(true);
        Ok(Self {
            win,
            screen_w,
            screen_h,
            monitor,
            secondary_maximized: false,
            layout: Layout::default(),
            focus: Focus::default(),
            pointer: None,
            local_dirty: false,
            wheel: Wheel::default(),
            step: 2,
            last_audio: (0, false),
            hits: Vec::with_capacity(24),
            right_hits: Vec::new(),
            tray_right_down: None,
            hover_idx: None,
            hover_tray_item: None,
            hover_tray_pulse_at: None,
            left_wing_rect: RectF::default(),
            right_wing_rect: RectF::default(),
            is_split: true,
            hide_spring: Spring::new(0.0, 340.0, 29.0),
            edge_dwell_since: None,
            edge_dwell_ms: 70,
            pointer_in_aura: false,
            last_popover_open: false,
            dirty: true,
        })
    }

    pub fn needs_render(&self) -> bool {
        self.dirty || self.local_dirty
    }
    fn over_control(&self) -> bool {
        self.hover_idx
            .and_then(|idx| self.hits.get(idx))
            .is_some_and(|hit| matches!(hit.action, AppAction::ToggleControlCenter(_)))
    }
    fn clear_focus(&mut self) {
        self.pointer = None;
        self.hover_idx = None;
        self.focus = Focus::default();
        self.wheel.clear();
    }

    pub fn update_screen_metrics(&mut self, screen_w: i32, screen_h: i32) {
        self.clear_focus();
        self.win.refresh_dpi_scale();
        self.screen_w = screen_w;
        self.screen_h = screen_h;
        let dpi = self.win.dpi_scale.max(0.5);
        let log_w = ((screen_w as f32 / dpi).round() as i32).max(320);
        let (x, y) = self.monitor.map_or((0, 0), |rect| (rect.left, rect.top));
        self.win.set_bounds(x, y, log_w, 32);
        self.dirty = true;
    }

    pub fn monitor_rect(&self) -> Option<ScreenRect> {
        self.monitor
    }

    fn available(&self, cfg: &MacDeskConfig, snap: &AppSnapshot) -> bool {
        !snap.shell_suspended()
            && if self.monitor.is_some() {
                cfg.menubar.secondary.enabled
            } else {
                cfg.menubar.enabled && !menubar_obstructs_foreground(cfg, snap)
            }
    }

    fn has_maximized(&self, snap: &AppSnapshot) -> bool {
        if self.monitor.is_some() {
            self.secondary_maximized
        } else {
            snap.primary_has_maximized
        }
    }

    fn wants_hidden(&self, cfg: &MacDeskConfig, snap: &AppSnapshot) -> bool {
        let mode = if self.monitor.is_some() {
            &cfg.menubar.secondary.hide_mode
        } else {
            &cfg.menubar.hide_mode
        };
        should_hide_menubar(mode, self.has_maximized(snap))
    }

    pub fn over_launchpad_toggle(&self,x:i32,y:i32)->bool {
        let d=self.win.dpi_scale.max(0.5);
        let (px,py)=((x-self.win.x) as f32/d,(y-self.win.y) as f32/d);
        self.win.visible && self.is_over_monitor_wing(x,y) && self.hits.iter().any(|hit|
            hit.rect.contains(px,py) && matches!(hit.action,AppAction::ToggleLaunchpad))
    }

    pub fn is_over_monitor_wing(&self, x: i32, y: i32) -> bool {
        let scale = self.win.dpi_scale.max(0.5);
        let local_x = (x - self.win.x) as f32 / scale;
        let local_y = (y - self.win.y) as f32 / scale;
        local_x >= 0.0
            && local_x < self.win.width as f32
            && local_y >= 0.0
            && local_y <= 32.0
            && self.is_over_wing(local_x, local_y)
    }

    pub fn is_hidden_or_hiding(&self) -> bool {
        self.hide_spring.target > 0.5 || self.hide_spring.value > 0.15
    }

    pub fn sync_hide_target(
        &mut self,
        cfg: &MacDeskConfig,
        snap: &AppSnapshot,
        top_popover_open: bool,
    ) {
        if !self.available(cfg, snap) {
            self.hide_spring.snap(1.0);
            self.edge_dwell_since = None;
            self.pointer_in_aura = false;
            self.clear_focus();
            self.win.set_click_through(true);
            self.dirty = true;
            return;
        }
        if let Some(rect) = self.monitor {
            let maximized = snap.windows.iter().any(|window| {
                window.maximized
                    && !window.minimized
                    && window.rect.is_some_and(|window_rect| {
                        let x = window_rect.left + window_rect.width() / 2;
                        let y = window_rect.top + window_rect.height() / 2;
                        x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom
                    })
            });
            self.dirty |= maximized != self.secondary_maximized;
            self.secondary_maximized = maximized;
        }
        let wants_hidden = self.wants_hidden(cfg, snap);
        let target = if wants_hidden && !self.pointer_in_aura && !top_popover_open {
            1.0
        } else {
            0.0
        };
        if (self.hide_spring.target - target).abs() > 0.01 {
            self.hide_spring.set_target(target);
            if target > 0.5 {
                self.edge_dwell_since = None;
                self.clear_focus();
                self.win.set_click_through(true);
            }
            self.dirty = true;
        }
    }

    pub fn update_global_cursor(
        &mut self,
        gx: f32,
        gy: f32,
        cfg: &MacDeskConfig,
        snap: &AppSnapshot,
        top_popover_open: bool,
    ) {
        if !self.available(cfg, snap) {
            self.edge_dwell_since = None;
            self.pointer_in_aura = false;
            self.clear_focus();
            self.win.set_click_through(true);
            return;
        }

        let scale = self.win.dpi_scale.max(0.5);
        let gx = gx - self.win.x as f32 / scale;
        let gy = gy - self.win.y as f32 / scale;
        let log_screen_w = self.screen_w as f32 / scale;
        let log_screen_h = self.screen_h as f32 / scale;
        let on_primary =
            gx >= -1.0 && gx <= log_screen_w + 1.0 && gy >= -1.0 && gy <= log_screen_h + 1.0;

        let revealed_or_revealing = self.hide_spring.target < 0.5;
        let in_aura = on_primary && revealed_or_revealing && gy >= -1.0 && gy <= 42.0;
        self.pointer_in_aura = in_aura;

        let wants_hidden = self.wants_hidden(cfg, snap);
        let mut edge_triggered = false;

        if wants_hidden && !in_aura && !top_popover_open {
            // Smart top-right browser caption safety zone: when a maximized app's `- [] X` buttons
            // sit at the top-right corner, require a deliberate 260ms rest at y <= 1.5px so quick
            // clicks on Close/Maximize/Minimize NEVER summon MenuBar over those buttons!
            let over_caption_btns =
                self.has_maximized(snap) && gx >= (log_screen_w - 156.0).max(0.0);
            let (edge_margin, req_ms) = if over_caption_btns {
                (1.5f32, 260u64)
            } else {
                (2.5f32, 70u64)
            };
            let at_top_edge =
                on_primary && gy >= -1.0 && gy <= edge_margin && !is_any_mouse_button_down();
            if at_top_edge {
                self.edge_dwell_ms = req_ms;
                let started = *self.edge_dwell_since.get_or_insert_with(Instant::now);
                edge_triggered = started.elapsed().as_millis() >= req_ms as u128;
            } else {
                self.edge_dwell_since = None;
            }
        } else {
            self.edge_dwell_since = None;
        }

        let should_hide = wants_hidden && !in_aura && !top_popover_open && !edge_triggered;
        let target = if should_hide { 1.0 } else { 0.0 };
        if (self.hide_spring.target - target).abs() > 0.01 {
            self.hide_spring.set_target(target);
            if target < 0.5 {
                self.edge_dwell_since = None;
            }
            self.dirty = true;
        }

        let on_bar_y = on_primary && gy >= 0.0 && gy <= 31.0;
        let click_through = if !on_bar_y
            || !self.win.visible
            || self.hide_spring.target > 0.5
            || self.hide_spring.value > 0.15
        {
            true
        } else if !self.is_split {
            false
        } else {
            // In split-wing mode, pass ALL clicks outside the two compact wings directly through to apps/Island!
            let in_wing =
                self.left_wing_rect.contains(gx, gy) || self.right_wing_rect.contains(gx, gy);
            !in_wing
        };
        self.win.set_click_through(click_through);
        // Drive hover from the global cursor sample, not only from WM_MOUSEMOVE. While the
        // bar is click-through that message is never delivered, so a cursor entering the bar
        // used to produce no hover at all until a click/extra movement re-enabled hit testing.
        self.pointer = (!click_through).then_some((gx, gy));
        let next_hover = if click_through {
            None
        } else {
            self.hits.iter().position(|h| h.rect.contains(gx, gy))
        };
        if next_hover != self.hover_idx {
            self.hover_idx = next_hover;
            self.wheel.clear();
            self.local_dirty = true;
        }
    }

    pub fn tick(
        &mut self,
        dt: f32,
        cfg: &MacDeskConfig,
        snap: &AppSnapshot,
        top_popover_open: bool,
    ) -> bool {
        if self.last_popover_open != top_popover_open {
            self.last_popover_open = top_popover_open;
            self.sync_hide_target(cfg, snap, top_popover_open);
        }

        if let Some(started) = self.edge_dwell_since {
            if self.hide_spring.target > 0.5
                && started.elapsed().as_millis() >= self.edge_dwell_ms as u128
            {
                self.edge_dwell_since = None;
                self.hide_spring.set_target(0.0);
                if self.hits.is_empty() || !self.win.has_live_surface() {
                    self.dirty = true;
                }
            }
        }

        let animating = self.hide_spring.step(dt);
        if animating {
            // Pure hardware DirectComposition vertical translation (0.00ms D2D redraw during 180Hz slide!)
            let slide_y = -36.0 * self.hide_spring.value;
            if !self.win.set_visual_offset(0.0, slide_y) {
                self.dirty = true;
            }
        }
        if self.is_hidden_or_hiding() || !self.win.visible {
            self.clear_focus();
            return animating;
        }
        let goal = self
            .hover_idx
            .and_then(|i| self.hits.get(i))
            .map(|h| h.rect);
        let changing = self.focus.advance(goal, self.right_wing_rect.x, dt);
        let audio = (snap.audio.volume, snap.audio.muted);
        self.local_dirty |= changing
            || self.last_audio.1 != audio.1
            || (self.over_control() && self.last_audio != audio);
        animating || changing
    }

    pub fn next_deadline_ms(&self) -> Option<u32> {
        if let Some(started) = self.edge_dwell_since {
            if self.hide_spring.target > 0.5 {
                let rem = std::time::Duration::from_millis(self.edge_dwell_ms)
                    .saturating_sub(started.elapsed());
                return Some(rem.as_millis().clamp(10, self.edge_dwell_ms as u128) as u32);
            }
        }
        None
    }

    pub fn is_over_wing(&self, cursor_x: f32, cursor_y: f32) -> bool {
        if self.is_hidden_or_hiding() {
            return false;
        }
        if !self.is_split {
            return cursor_y <= 32.0;
        }
        self.left_wing_rect.contains(cursor_x, cursor_y)
            || self.right_wing_rect.contains(cursor_x, cursor_y)
    }

    pub fn handle_events(&mut self, actions: &mut Vec<AppAction>) {
        let start = actions.len();
        for ev in self.win.drain_events() {
            match ev {
                WindowEvent::PointerMove { x, y } => {
                    self.pointer = Some((x, y));
                    let next = self.hits.iter().position(|h| h.rect.contains(x, y));
                    if next != self.hover_idx {
                        self.hover_idx = next;
                        self.wheel.clear();
                        self.local_dirty = true;
                    }
                }
                WindowEvent::PointerLeave => {
                    self.pointer = None;
                    self.wheel.clear();
                    if self.hover_idx.is_some() {
                        self.hover_idx = None;
                        self.local_dirty = true;
                    }
                }
                WindowEvent::PointerDown {
                    x,
                    y,
                    button: MouseButton::Left,
                    ..
                } => {
                    if let Some(hit) = self.hits.iter().find(|h| h.rect.contains(x, y)) {
                        actions.push(hit.action.clone());
                    } else {
                        actions.push(AppAction::ClosePopovers);
                    }
                }
                WindowEvent::Wheel { x, y, delta } => {
                    if self.hits.iter().any(|h| {
                        h.rect.contains(x, y)
                            && matches!(h.action, AppAction::ToggleControlCenter(_))
                    }) {
                        let n = self.wheel.push(delta, Instant::now());
                        if n != 0 {
                            actions.push(AppAction::StepMasterVolume(n * self.step));
                        }
                    } else {
                        self.wheel.clear();
                    }
                }
                WindowEvent::PointerDown {
                    x,
                    y,
                    button: MouseButton::Middle,
                    ..
                } => {
                    if self.hits.iter().any(|h| {
                        h.rect.contains(x, y)
                            && matches!(h.action, AppAction::ToggleControlCenter(_))
                    }) {
                        self.wheel.clear();
                        actions.push(AppAction::ToggleMasterMute);
                    }
                }
                WindowEvent::DoubleClick { x, y } => {
                    if let Some(hit) = self.hits.iter().find(|h| h.rect.contains(x, y)) {
                        if let AppAction::TrayClick {
                            item,
                            right_click: false,
                        } = &hit.action
                        {
                            actions.push(AppAction::TrayDoubleClick { item: item.clone() });
                        }
                    }
                }
                WindowEvent::PointerDown {
                    x,
                    y,
                    button: MouseButton::Right,
                    ..
                } => {
                    self.tray_right_down =
                        self.right_hits.iter().find_map(|hit| match &hit.action {
                            AppAction::TrayClick {
                                item,
                                right_click: true,
                            } if hit.rect.contains(x, y) => Some(item.id.clone()),
                            _ => None,
                        });
                    if self.tray_right_down.is_none() {
                        actions.push(AppAction::OpenSettings(3));
                    }
                }
                WindowEvent::PointerUp {
                    x,
                    y,
                    button: MouseButton::Right,
                } => {
                    if let Some(id) = self.tray_right_down.take() {
                        if let Some(hit) = self.right_hits.iter().find(|hit| {
                            hit.rect.contains(x, y)
                                && matches!(&hit.action,
                                AppAction::TrayClick { item, right_click: true } if item.id == id)
                        }) {
                            actions.push(hit.action.clone());
                        }
                    }
                }
                WindowEvent::TrayClick { right } => {
                    if right {
                        actions.push(AppAction::TogglePowerMenu { centered: false });
                    } else {
                        actions.push(AppAction::OpenSettings(0));
                    }
                }
                WindowEvent::SettingChanged => {
                    actions.push(AppAction::OsSettingChanged);
                }
                WindowEvent::DisplayChanged => {
                    actions.push(AppAction::DisplayMetricsChanged);
                }
                WindowEvent::TaskbarCreated => {
                    actions.push(AppAction::ExplorerRestarted);
                }
                WindowEvent::SessionLocked(locked) => {
                    actions.push(AppAction::SessionLocked(locked));
                }
                WindowEvent::PowerResume => {
                    actions.push(AppAction::PowerResume);
                }
                WindowEvent::PowerStatusChanged => {
                    actions.push(AppAction::PowerStatusChanged);
                }
                WindowEvent::DevicesChanged => {
                    actions.push(AppAction::DevicesChanged);
                }
                WindowEvent::EndSession => {
                    actions.push(AppAction::EndSession);
                }
                _ => {}
            }
        }
        if let Some(monitor) = self.monitor {
            for action in &mut actions[start..] {
                if matches!(
                    action,
                    AppAction::ToggleTrayPopover(_)
                        | AppAction::ToggleCalendar(_)
                        | AppAction::ToggleNotifications(_)
                        | AppAction::ToggleControlCenter(_)
                        | AppAction::ToggleBatteryPopover(_)
                        | AppAction::ToggleAiQuotaPopover(_)
                        | AppAction::ToggleAppMenu(_)
                        | AppAction::TogglePowerMenu { .. }
                        | AppAction::ToggleStageWall
                ) {
                    let inner = std::mem::replace(action, AppAction::ClosePopovers);
                    *action = AppAction::DockOnMonitor {
                        monitor,
                        bottom_inset: 0,
                        action: Box::new(inner),
                    };
                }
            }
        }
    }

    /// Emits `TrayHover` actions when the pointer enters or leaves a pinned tray icon.
    /// Called once per frame after `update_global_cursor` and `handle_events`, because the
    /// highlight can also be cleared without a pointer event (click-through toggling,
    /// auto-hide, window hidden).
    pub fn sync_tray_hover(&mut self, actions: &mut Vec<AppAction>) {
        let desired: Option<&TrayAppItem> = self
            .hover_idx
            .and_then(|idx| self.hits.get(idx))
            .and_then(|hit| match &hit.action {
                AppAction::TrayClick {
                    item,
                    right_click: false,
                } if !item.is_system && item.hwnd != 0 && item.callback_msg != 0 => Some(item),
                _ => None,
            });
        let same = match (&self.hover_tray_item, &desired) {
            (Some(old), Some(new)) => {
                old.id == new.id
                    && old.hwnd == new.hwnd
                    && old.uid == new.uid
                    && old.callback_msg == new.callback_msg
            }
            (None, None) => true,
            _ => false,
        };
        if same {
            let Some(active) = &self.hover_tray_item else {
                return;
            };
            // Version 4 icons use NIN_POPUPOPEN once; legacy icons rely on a continuous
            // WM_MOUSEMOVE stream while hovered (QQ ignores a single synthetic move after
            // its first popup). Keep pulsing at about 30 Hz until the pointer leaves.
            if active.u_version == 4 {
                return;
            }
            if let Some(last) = self.hover_tray_pulse_at {
                if last.elapsed() < Duration::from_millis(33) {
                    return;
                }
            }
            if let Some(item) = desired {
                actions.push(AppAction::TrayHoverPulse { item: item.clone() });
                self.hover_tray_pulse_at = Some(Instant::now());
            }
            return;
        }
        self.hover_tray_pulse_at = None;
        if let Some(old) = self.hover_tray_item.take() {
            actions.push(AppAction::TrayHover {
                item: old,
                entered: false,
            });
        }
        if let Some(new) = desired {
            actions.push(AppAction::TrayHover {
                item: new.clone(),
                entered: true,
            });
            self.hover_tray_item = Some(new.clone());
            self.hover_tray_pulse_at = Some(Instant::now());
        }
    }

    pub fn render(
        &mut self,
        gpu: &GpuDevice,
        cfg: &MacDeskConfig,
        snap: &AppSnapshot,
        theme: &Theme,
    ) {
        if !self.available(cfg, snap) {
            self.clear_focus();
            self.local_dirty = false;
            self.win.hide_and_release();
            self.dirty = false;
            return;
        }
        self.win.show();

        // Fully auto-hidden: translate visual off-screen via hardware DComp (0ms redraw, zero RawInput/Tray disruption!)
        if self.hide_spring.value >= 0.99 && self.hide_spring.target > 0.5 {
            self.win.set_click_through(true);
            self.clear_focus();
            self.local_dirty = false;
            self.hits.clear();
            self.right_hits.clear();
            if !self.win.set_visual_offset(0.0, -40.0) {
                let _ = self.win.render(gpu, |_| {});
                let _ = self.win.set_visual_offset(0.0, -40.0);
            }
            self.dirty = false;
            return;
        }

        let slide_y = -36.0 * self.hide_spring.value;
        let w = self.win.width as f32;
        let secondary = self.monitor.map(|_| &cfg.menubar.secondary);
        let anchor_origin = self.win.x as f32 / self.win.dpi_scale.max(0.5);
        let lane = if secondary.is_none()
            && is_island_visible(&cfg.island)
            && cfg.island.placement != "below"
        {
            centered_island_lane(w)
        } else {
            0.0
        };

        let adaptive = self.has_maximized(snap) && cfg.menubar.adaptive_backdrop;
        self.step = i32::from(cfg.osd.volume_step).clamp(1, 100);
        let _ = self.win.set_visual_offset(0.0, slide_y);
        // Pointer transitions reuse the layout and native tray callbacks.
        if !self.local_dirty || self.dirty || self.hits.is_empty() {
            self.layout.prepare(w, lane, secondary.is_some(), cfg, snap);
            self.left_wing_rect = self.layout.left;
            self.right_wing_rect = self.layout.right;
            self.is_split = self.layout.split;
            self.hits.clear();
            self.right_hits.clear();
            for slot in &self.layout.slots {
                let rect = slot.rect;
                let anchor = rect.cx() + anchor_origin;
                let action = match slot.kind {
                    Kind::Power => AppAction::TogglePowerMenu { centered: false },
                    Kind::App => AppAction::ToggleAppMenu(anchor),
                    Kind::Launch => AppAction::ToggleLaunchpad,
                    Kind::Stage | Kind::Proxy => AppAction::ToggleStageWall,
                    Kind::Settings => AppAction::OpenSettings(0),
                    Kind::Rule => continue,
                    Kind::Quota => AppAction::ToggleAiQuotaPopover(anchor),
                    Kind::Network | Kind::Load => AppAction::LaunchSystemTool("taskmgr"),
                    Kind::Battery => AppAction::ToggleBatteryPopover(anchor),
                    Kind::Tray => AppAction::ToggleTrayPopover(anchor),
                    Kind::Pin(index) => {
                        let item = &snap.tray_items[index];
                        self.right_hits.push(HitZone {
                            rect,
                            action: AppAction::TrayClick {
                                item: item.clone(),
                                right_click: true,
                            },
                        });
                        AppAction::TrayClick {
                            item: item.clone(),
                            right_click: false,
                        }
                    }
                    Kind::Bell => AppAction::ToggleNotifications(anchor),
                    Kind::Control => AppAction::ToggleControlCenter(anchor),
                    Kind::Clock => AppAction::ToggleCalendar(anchor),
                };
                self.hits.push(HitZone { rect, action });
            }
            // Recompute against live coordinates if tray or status data moved a slot.
            let hover = self
                .pointer
                .and_then(|(x, y)| self.hits.iter().position(|h| h.rect.contains(x, y)));
            if hover != self.hover_idx {
                self.wheel.clear();
            }
            self.hover_idx = hover;
            if let Some(i) = hover {
                let r = self.hits[i].rect;
                if self.focus.alpha > 0. && self.focus.rect.x != r.x {
                    self.focus.rect = r;
                }
            } else if self.pointer.is_some() {
                self.focus = Focus::default();
            }
        }
        self.last_audio = (snap.audio.volume, snap.audio.muted);
        let volume_hover = self.over_control();
        let now = Local::now().naive_local();
        let _ = self.win.render(gpu, |c: &mut GlassCanvas<'_>| {
            paint::draw(
                c,
                gpu,
                theme,
                cfg,
                snap,
                &self.layout,
                &self.focus,
                secondary.is_some(),
                adaptive,
                volume_hover,
                now,
            );
        });
        self.dirty = false;
        self.local_dirty = false;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use macdesk_core::config::{MenuBarConfig, should_reserve_menubar_work_area};

    #[test]
    fn crowded_status_items_stay_outside_the_island_and_keep_controls_clickable()
    -> anyhow::Result<()> {
        use macdesk_core::state::NotificationItem;
        use macdesk_gfx::device::RendererMode;

        let gpu = GpuDevice::new_with_mode(RendererMode::Warp)?;
        let mut bar = MenuBarView::new(1920, 1080)?;
        let mut cfg = MacDeskConfig::default();
        cfg.island.placement = "split".into();
        cfg.menubar.show_seconds = true;
        cfg.menubar.show_net_speed = true;
        cfg.menubar.show_stats = true;
        cfg.stage_wall.show_proxy_in_menu_bar = true;
        let mut snap = AppSnapshot {
            active_app_name: "一个比较长的前台应用名称".into(),
            primary_has_maximized: true,
            ..Default::default()
        };
        snap.ai_quota.compact_text = "Codex 余100%/100%".into();
        snap.stats.has_battery = true;
        snap.stats.battery_pct = 100;
        snap.stats.net_rx_bps = 52_428_800;
        snap.stats.cpu_pct = 100;
        snap.stats.ram_pct = 100;
        snap.proxy.active = true;
        snap.proxy.delay_ms = Some(999);
        snap.notifications.resize(99, NotificationItem::default());
        for i in 0..8 {
            let item = TrayAppItem {
                id: i.to_string(),
                ..Default::default()
            };
            cfg.tray.pinned_apps.push(item.pin_key());
            snap.tray_items.push(item);
        }
        for width in [1920, 1536, 960, 640, 320] {
            bar.win.set_bounds(0, 0, width, 32);
            bar.render(&gpu, &cfg, &snap, &Theme::LIGHT);
            let w = width as f32;
            assert!(bar.right_wing_rect.right() <= w);
            assert!(bar.left_wing_rect.right() < bar.right_wing_rect.x);
            if width == 1920 {
                assert_eq!(
                    bar.right_hits
                        .iter()
                        .filter_map(|hit| match &hit.action {
                            AppAction::TrayClick {
                                item,
                                right_click: true,
                            } => Some(item.id.as_str()),
                            _ => None,
                        })
                        .collect::<Vec<_>>(),
                    ["0", "1", "2", "3", "4", "5", "6", "7"],
                );
            }
            if width >= 560 {
                let lane = centered_island_lane(w);
                assert!(bar.left_wing_rect.right() <= (w - lane) / 2.0);
                assert!(bar.right_wing_rect.x >= (w + lane) / 2.0);
                assert!(!bar.is_over_wing(w / 2.0, 16.0));
            }
            for action in [
                AppAction::ToggleTrayPopover(0.0),
                AppAction::ToggleNotifications(0.0),
                AppAction::ToggleControlCenter(0.0),
                AppAction::ToggleCalendar(0.0),
            ] {
                let hit = bar
                    .hits
                    .iter()
                    .find(|h| std::mem::discriminant(&h.action) == std::mem::discriminant(&action))
                    .unwrap();
                assert!(bar.right_wing_rect.contains(hit.rect.cx(), hit.rect.cy()));
                assert!(bar.is_over_wing(hit.rect.cx(), hit.rect.cy()));
            }
        }
        Ok(())
    }

    #[test]
    fn menubar_hide_modes_and_work_area_reservation() {
        let mut cfg = MenuBarConfig::default();
        assert_eq!(cfg.hide_mode, "never");
        assert!(should_reserve_menubar_work_area(&cfg));
        assert!(!should_hide_menubar(&cfg.hide_mode, false));
        assert!(!should_hide_menubar(&cfg.hide_mode, true));

        // Smart dodge: visible on desktop, auto-hides for maximized windows & reclaims 32px work area
        cfg.hide_mode = "dodge".into();
        assert!(!should_reserve_menubar_work_area(&cfg));
        assert!(!should_hide_menubar(&cfg.hide_mode, false));
        assert!(should_hide_menubar(&cfg.hide_mode, true));

        // Always auto-hide: hides everywhere, reclaims 32px work area, reveals on top-edge hover
        cfg.hide_mode = "always".into();
        assert!(!should_reserve_menubar_work_area(&cfg));
        assert!(should_hide_menubar(&cfg.hide_mode, false));
        assert!(should_hide_menubar(&cfg.hide_mode, true));
    }
}

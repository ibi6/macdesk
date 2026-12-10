use crate::actions::AppAction;
use chrono::Local;
use macdesk_core::config::MacDeskConfig;
use macdesk_core::dock_metrics::Spring;
use macdesk_core::island_model::format_net_speed_short;
use macdesk_core::state::{AppSnapshot, PeripheralKind, TrayAppItem};
use macdesk_gfx::canvas::{GlassCanvas, RectF};
use macdesk_gfx::device::{GpuDevice, TextAlign, TextWeight};
use macdesk_gfx::surface::{ComposedWindow, MouseButton, WindowEvent, WindowSpec};
use macdesk_gfx::theme::{Color, Theme};
use macdesk_win32::windows::is_any_mouse_button_down;
use std::time::Instant;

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
    hits: Vec<HitZone>,
    right_hits: Vec<HitZone>,
    hover_idx: Option<usize>,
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
        let mut win = ComposedWindow::new(
            "MacDesk MenuBar",
            WindowSpec {
                x: 0,
                y: 0,
                width: screen_w,
                height: 32,
                topmost: true,
                no_activate: true,
                accept_drops: false,
                desktop_layer: false,
            },
        )?;
        let dpi = win.dpi_scale.max(0.5);
        let log_w = ((screen_w as f32 / dpi).round() as i32).max(320);
        if log_w != win.width {
            win.set_bounds(0, 0, log_w, 32);
        }
        // Start click-through by default so MenuBar NEVER blocks clicks before first cursor sync
        win.set_click_through(true);
        // Single-buffered IDCompositionSurface cuts MenuBar pixel memory by 50%!
        win.set_single_buffered(true);
        Ok(Self {
            win,
            screen_w,
            screen_h,
            hits: Vec::new(),
            right_hits: Vec::new(),
            hover_idx: None,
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

    pub fn update_screen_metrics(&mut self, screen_w: i32, screen_h: i32) {
        self.win.refresh_dpi_scale();
        self.screen_w = screen_w;
        self.screen_h = screen_h;
        let dpi = self.win.dpi_scale.max(0.5);
        let log_w = ((screen_w as f32 / dpi).round() as i32).max(320);
        self.win.set_bounds(0, 0, log_w, 32);
        self.dirty = true;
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
        if !cfg.menubar.enabled || snap.shell_suspended() || menubar_obstructs_foreground(cfg, snap) {
            self.hide_spring.snap(1.0);
            self.edge_dwell_since = None;
            self.pointer_in_aura = false;
            self.hover_idx = None;
            self.win.set_click_through(true);
            self.dirty = true;
            return;
        }
        let wants_hidden = should_hide_menubar(&cfg.menubar.hide_mode, snap.primary_has_maximized);
        let target = if wants_hidden && !self.pointer_in_aura && !top_popover_open {
            1.0
        } else {
            0.0
        };
        if (self.hide_spring.target - target).abs() > 0.01 {
            self.hide_spring.set_target(target);
            if target > 0.5 {
                self.edge_dwell_since = None;
                self.hover_idx = None;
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
        if !cfg.menubar.enabled || snap.shell_suspended() || menubar_obstructs_foreground(cfg, snap) {
            self.edge_dwell_since = None;
            self.pointer_in_aura = false;
            self.win.set_click_through(true);
            return;
        }

        let scale = self.win.dpi_scale.max(0.5);
        let log_screen_w = self.screen_w as f32 / scale;
        let log_screen_h = self.screen_h as f32 / scale;
        let on_primary =
            gx >= -1.0 && gx <= log_screen_w + 1.0 && gy >= -1.0 && gy <= log_screen_h + 1.0;

        let revealed_or_revealing = self.hide_spring.target < 0.5;
        let in_aura = on_primary && revealed_or_revealing && gy >= -1.0 && gy <= 42.0;
        self.pointer_in_aura = in_aura;

        let wants_hidden = should_hide_menubar(&cfg.menubar.hide_mode, snap.primary_has_maximized);
        let mut edge_triggered = false;

        if wants_hidden && !in_aura && !top_popover_open {
            // Smart top-right browser caption safety zone: when a maximized app's `- [] X` buttons
            // sit at the top-right corner, require a deliberate 260ms rest at y <= 1.5px so quick
            // clicks on Close/Maximize/Minimize NEVER summon MenuBar over those buttons!
            let over_caption_btns =
                snap.primary_has_maximized && gx >= (log_screen_w - 156.0).max(0.0);
            let (edge_margin, req_ms) = if over_caption_btns {
                (1.5f32, 260u64)
            } else {
                (2.5f32, 70u64)
            };
            let at_top_edge = on_primary
                && gy >= -1.0
                && gy <= edge_margin
                && !is_any_mouse_button_down();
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
            let in_wing = self.left_wing_rect.contains(gx, gy)
                || self.right_wing_rect.contains(gx, gy);
            !in_wing
        };
        self.win.set_click_through(click_through);
        if click_through && self.hover_idx.is_some() {
            // Clear stuck pill highlight immediately when WS_EX_TRANSPARENT suppresses WM_MOUSELEAVE
            self.hover_idx = None;
            self.dirty = true;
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
                if !self.win.has_live_surface() {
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
        animating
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
        for ev in self.win.drain_events() {
            match ev {
                WindowEvent::PointerMove { x, y } => {
                    let next = self.hits.iter().position(|h| h.rect.contains(x, y));
                    if next != self.hover_idx {
                        self.hover_idx = next;
                        self.dirty = true;
                    }
                }
                WindowEvent::PointerLeave => {
                    if self.hover_idx.is_some() {
                        self.hover_idx = None;
                        self.dirty = true;
                    }
                }
                WindowEvent::PointerDown {
                    x,
                    y,
                    button: MouseButton::Left,
                } => {
                    if let Some(hit) = self.hits.iter().find(|h| h.rect.contains(x, y)) {
                        actions.push(hit.action.clone());
                    } else {
                        actions.push(AppAction::ClosePopovers);
                    }
                }
                WindowEvent::PointerDown {
                    x,
                    y,
                    button: MouseButton::Right,
                } => {
                    if let Some(hit) = self.right_hits.iter().find(|h| h.rect.contains(x, y)) {
                        actions.push(hit.action.clone());
                    } else {
                        actions.push(AppAction::OpenSettings(3));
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
    }

    pub fn render(
        &mut self,
        gpu: &GpuDevice,
        cfg: &MacDeskConfig,
        snap: &AppSnapshot,
        theme: &Theme,
    ) {
        if !cfg.menubar.enabled || snap.shell_suspended() || menubar_obstructs_foreground(cfg, snap) {
            self.win.hide_and_release();
            self.dirty = false;
            return;
        }
        self.win.show();

        // Fully auto-hidden: translate visual off-screen via hardware DComp (0ms redraw, zero RawInput/Tray disruption!)
        if self.hide_spring.value >= 0.99 && self.hide_spring.target > 0.5 {
            self.win.set_click_through(true);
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
        let split = cfg.island.enabled
            && cfg.island.placement == "split"
            && !(snap.primary_has_maximized && cfg.menubar.adaptive_backdrop);
        self.is_split = split;

        let w = self.win.width as f32;
        let bar_h = 28.0;
        let top_y = if split { 2.0 } else { 0.0 };
        let _ = self.win.set_visual_offset(0.0, slide_y);
        let mut hits = Vec::with_capacity(24);
        let mut right_hits = Vec::with_capacity(12);

        let now = Local::now();
        let clock_str = if cfg.menubar.show_date {
            let wd = match now.format("%u").to_string().as_str() {
                "1" => "周一",
                "2" => "周二",
                "3" => "周三",
                "4" => "周四",
                "5" => "周五",
                "6" => "周六",
                _ => "周日",
            };
            let fmt = if cfg.menubar.show_seconds {
                "%m月%d日 %H:%M:%S"
            } else {
                "%m月%d日 %H:%M"
            };
            if cfg.menubar.show_week {
                format!("{} {wd}", now.format(fmt))
            } else {
                now.format(fmt).to_string()
            }
        } else {
            now.format(if cfg.menubar.show_seconds {
                "%H:%M:%S"
            } else {
                "%H:%M"
            })
            .to_string()
        };

        let left_items_w = {
            let app_w = (cjk_text_width(&snap.active_app_name, 7.6, 11.8) + 22.0).clamp(58.0, 172.0);
            let stage_w = if cfg.stage_wall.show_in_menu_bar { 54.0 } else { 0.0 };
            10.0 + 30.0 + app_w + stage_w + 54.0 + 50.0 + 10.0
        };

        // Collect live pinned tray items in user's pinned order (for Issue #12 right-side MenuBar pinning!)
        let mut pinned_tray_live: Vec<TrayAppItem> = Vec::new();
        if !cfg.tray.pinned_apps.is_empty() && !snap.tray_items.is_empty() {
            for pk in &cfg.tray.pinned_apps {
                if let Some(it) = snap
                    .tray_items
                    .iter()
                    .find(|t| t.pin_key().eq_ignore_ascii_case(pk))
                {
                    if !pinned_tray_live.iter().any(|x| x.id == it.id) {
                        pinned_tray_live.push(it.clone());
                    }
                }
            }
        }
        let hidden_tray_cnt = snap
            .tray_items
            .iter()
            .filter(|t| !cfg.tray.is_pinned(&t.pin_key()))
            .count();

        enum RightBlock {
            Text {
                w: f32,
                label: String,
                accent: Option<Color>,
                action: AppAction,
            },
            ControlCenter {
                w: f32,
                action: AppAction,
            },
            PinnedTray {
                w: f32,
                item: TrayAppItem,
            },
            Divider {
                w: f32,
            },
        }
        impl RightBlock {
            fn width(&self) -> f32 {
                match self {
                    Self::Text { w, .. }
                    | Self::ControlCenter { w, .. }
                    | Self::PinnedTray { w, .. }
                    | Self::Divider { w } => *w,
                }
            }
        }

        let mut right_blocks: Vec<RightBlock> = Vec::with_capacity(20);
        if cfg.ai_quota.enabled && cfg.ai_quota.show_in_menu_bar {
            let label = if snap.ai_quota.compact_text.is_empty() {
                "AI 监控".to_string()
            } else {
                snap.ai_quota.compact_text.clone()
            };
            let w_ai = (cjk_text_width(&label, 7.4, 11.6) + 20.0).clamp(76.0, 158.0);
            let c = snap.ai_quota.primary_is_low.then_some(theme.danger);
            right_blocks.push(RightBlock::Text {
                w: w_ai,
                label,
                accent: c,
                action: AppAction::ToggleAiQuotaPopover(0.0),
            });
        }
        if cfg.stage_wall.show_proxy_in_menu_bar && snap.proxy.active {
            let p_lbl = match snap.proxy.delay_ms {
                Some(ms) => format!("{ms}ms"),
                None => snap.proxy.mode_label.clone(),
            };
            right_blocks.push(RightBlock::Text {
                w: 56.0,
                label: p_lbl,
                accent: Some(theme.success),
                action: AppAction::ToggleStageWall,
            });
        }
        if cfg.menubar.show_net_speed {
            let txt = format!("↓{}", format_net_speed_short(snap.stats.net_rx_bps));
            right_blocks.push(RightBlock::Text {
                w: 62.0,
                label: txt,
                accent: None,
                action: AppAction::OpenSettings(8),
            });
        }
        if cfg.menubar.show_stats {
            let txt = format!("C{}% M{}%", snap.stats.cpu_pct, snap.stats.ram_pct);
            right_blocks.push(RightBlock::Text {
                w: 84.0,
                label: txt,
                accent: None,
                action: AppAction::OpenSettings(8),
            });
        }
        if cfg.menubar.show_battery {
            let conn_periph = if cfg.menubar.show_peripheral_battery {
                snap.peripherals.iter().find(|p| p.connected)
            } else {
                None
            };
            let any_periph = cfg.menubar.show_peripheral_battery && !snap.peripherals.is_empty();
            if snap.stats.has_battery {
                let icon = if snap.stats.battery_charging { "⚡" } else { "" };
                let (txt, w_bat, accent) = if let Some(p) = conn_periph {
                    let s = format!("{icon}{}% 外{}%", snap.stats.battery_pct, p.percent);
                    let w_s = (cjk_text_width(&s, 7.2, 11.2) + 16.0).clamp(78.0, 114.0);
                    let col = if (snap.stats.battery_pct <= 20 && !snap.stats.battery_charging)
                        || p.percent <= 15
                    {
                        Some(theme.danger)
                    } else if p.percent <= 25 {
                        Some(theme.warn)
                    } else {
                        None
                    };
                    (s, w_s, col)
                } else {
                    let s = format!("{icon}{}%", snap.stats.battery_pct);
                    let col = if snap.stats.battery_pct <= 20 && !snap.stats.battery_charging {
                        Some(theme.danger)
                    } else {
                        None
                    };
                    (s, 50.0, col)
                };
                right_blocks.push(RightBlock::Text {
                    w: w_bat,
                    label: txt,
                    accent,
                    action: AppAction::ToggleBatteryPopover(0.0),
                });
            } else if let Some(p) = conn_periph {
                let kind_lbl = match p.kind {
                    PeripheralKind::Mouse => "鼠标",
                    PeripheralKind::Keyboard => "键盘",
                    PeripheralKind::Headphones => "耳机",
                    PeripheralKind::Speaker => "音箱",
                    PeripheralKind::Gamepad => "手柄",
                    PeripheralKind::Stylus => "触控笔",
                    _ => "外设",
                };
                let s = format!("{kind_lbl} {}%", p.percent);
                let w_s = (cjk_text_width(&s, 7.2, 11.2) + 16.0).clamp(62.0, 96.0);
                let col = if p.percent <= 15 {
                    Some(theme.danger)
                } else if p.percent <= 25 {
                    Some(theme.warn)
                } else {
                    Some(theme.success)
                };
                right_blocks.push(RightBlock::Text {
                    w: w_s,
                    label: s,
                    accent: col,
                    action: AppAction::ToggleBatteryPopover(0.0),
                });
            } else if any_periph {
                right_blocks.push(RightBlock::Text {
                    w: 44.0,
                    label: "外设".into(),
                    accent: None,
                    action: AppAction::ToggleBatteryPopover(0.0),
                });
            }
        }

        // Compute remaining right-wing width budget before adding pinned tray icons so the
        // right wing NEVER collides with the center Dynamic Island even on compact screens!
        let notif_label = if snap.notifications.is_empty() {
            "通知".into()
        } else {
            format!("通知 {}", snap.notifications.len().min(99))
        };
        let clock_w = (cjk_text_width(&clock_str, 7.6, 11.4) + 20.0).clamp(84.0, 184.0);
        let tail_fixed_w = 58.0 + 4.0 + 34.0 + 4.0 + clock_w + 4.0;
        let head_used_w: f32 = right_blocks.iter().map(|b| b.width() + 4.0).sum();
        let max_right_w = if split {
            (w * 0.45 - 8.0).max(260.0)
        } else {
            (w - left_items_w - 40.0).max(260.0)
        };
        let tray_btn_w = if pinned_tray_live.is_empty() {
            44.0
        } else if hidden_tray_cnt > 0 {
            34.0
        } else {
            26.0
        };
        let avail_for_pins =
            (max_right_w - 16.0 - head_used_w - tail_fixed_w - (tray_btn_w + 4.0) - 10.0).max(0.0);
        let max_pins_fit = (avail_for_pins / 28.0).floor() as usize;
        let shown_pins = pinned_tray_live.len().min(max_pins_fit);

        let tray_label = if shown_pins == 0 {
            "托盘".to_string()
        } else if hidden_tray_cnt > 0 {
            format!("‹{}", hidden_tray_cnt.min(99))
        } else {
            "‹".to_string()
        };
        right_blocks.push(RightBlock::Text {
            w: if shown_pins == 0 { 44.0 } else { tray_btn_w },
            label: tray_label,
            accent: None,
            action: AppAction::ToggleTrayPopover(0.0),
        });
        for item in pinned_tray_live.into_iter().take(shown_pins) {
            right_blocks.push(RightBlock::PinnedTray { w: 24.0, item });
        }
        if shown_pins > 0 {
            right_blocks.push(RightBlock::Divider { w: 4.0 });
        }

        right_blocks.push(RightBlock::Text {
            w: 58.0,
            label: notif_label,
            accent: None,
            action: AppAction::ToggleNotifications(0.0),
        });
        right_blocks.push(RightBlock::ControlCenter {
            w: 34.0,
            action: AppAction::ToggleControlCenter(0.0),
        });
        right_blocks.push(RightBlock::Text {
            w: clock_w,
            label: clock_str,
            accent: None,
            action: AppAction::ToggleCalendar(0.0),
        });

        let right_total_w: f32 = right_blocks.iter().map(|b| b.width() + 4.0).sum::<f32>() + 16.0;
        let left_wing = RectF::new(8.0, top_y, left_items_w.min(w * 0.42), bar_h);
        let right_w_clamped = right_total_w.min(max_right_w);
        let right_wing = RectF::new(
            (w - right_w_clamped - 8.0).max(left_wing.right() + 12.0),
            top_y,
            right_w_clamped,
            bar_h,
        );
        self.left_wing_rect = left_wing;
        self.right_wing_rect = right_wing;

        let hover_idx = self.hover_idx;

        let _ = self.win.render(gpu, |c: &mut GlassCanvas<'_>| {
            if split {
                c.draw_liquid_glass(left_wing, 15.0, theme, false);
                c.draw_liquid_glass(right_wing, 15.0, theme, false);
            } else {
                let full = RectF::new(0.0, slide_y, w, 32.0);
                c.draw_glass_strip(full, theme);
                c.draw_line(0.0, slide_y + 31.5, w, slide_y + 31.5, theme.glass_divider, 0.8);
            }

            // ---- Left Wing Items ----
            let mut lx = left_wing.x + 8.0;
            let iy = top_y + 3.0;
            let ih = bar_h - 6.0;

            // Logo -> Power Menu
            let logo_r = RectF::new(lx, iy, 28.0, ih);
            if hover_idx == Some(hits.len()) {
                c.fill_rounded_rect(logo_r, 8.0, theme.glass_hover);
            }
            if cfg.menubar.logo_style == "win11" {
                c.draw_win11_logo(logo_r.cx(), logo_r.cy(), 13.0, theme.text);
            } else {
                c.draw_macdesk_logo(logo_r.cx(), logo_r.cy(), 15.0, theme.text);
            }
            hits.push(HitZone {
                rect: logo_r,
                action: AppAction::TogglePowerMenu { centered: false },
            });
            lx += 30.0;

            // Active app name opens that application's real actions.
            let app_w = (cjk_text_width(&snap.active_app_name, 7.6, 11.4) + 18.0).clamp(52.0, 160.0);
            let app_r = RectF::new(lx, iy, app_w, ih);
            if hover_idx == Some(hits.len()) {
                c.fill_rounded_rect(app_r, 8.0, theme.glass_hover);
            }
            c.draw_text(
                &snap.active_app_name,
                app_r,
                12.5,
                TextWeight::Bold,
                theme.text,
                TextAlign::Center,
            );
            hits.push(HitZone {
                rect: app_r,
                action: AppAction::ToggleAppMenu(app_r.cx()),
            });
            lx += app_w + 2.0;

            // Quick Menu Buttons: 启动台, 台前, 设置
            let left_btns: &[(&str, bool, AppAction)] = &[
                ("启动台", true, AppAction::ToggleLaunchpad),
                ("台前", cfg.stage_wall.show_in_menu_bar, AppAction::ToggleStageWall),
                ("设置", true, AppAction::OpenSettings(0)),
            ];
            for (lbl, show, act) in left_btns {
                if !*show {
                    continue;
                }
                let r = RectF::new(lx, iy, 48.0, ih);
                if hover_idx == Some(hits.len()) {
                    c.fill_rounded_rect(r, 8.0, theme.glass_hover);
                }
                c.draw_text(lbl, r, 12.0, TextWeight::Medium, theme.text_muted, TextAlign::Center);
                hits.push(HitZone {
                    rect: r,
                    action: act.clone(),
                });
                lx += 50.0;
            }

            // ---- Right Wing Items ----
            let mut rx = right_wing.x + 8.0;
            for block in right_blocks {
                let bw = block.width();
                let r = RectF::new(rx, iy, bw, ih);
                let anchor = r.cx();
                match block {
                    RightBlock::Divider { .. } => {
                        c.draw_line(
                            r.cx(),
                            iy + 4.0,
                            r.cx(),
                            iy + ih - 4.0,
                            theme.glass_divider.with_alpha(0.65),
                            0.9,
                        );
                    }
                    RightBlock::ControlCenter { mut action, .. } => {
                        if let AppAction::ToggleControlCenter(ref mut ax) = action {
                            *ax = anchor;
                        }
                        if hover_idx == Some(hits.len()) {
                            c.fill_rounded_rect(r, 8.0, theme.glass_hover);
                        }
                        c.draw_control_center_glyph(r.cx(), r.cy(), theme.text);
                        hits.push(HitZone { rect: r, action });
                    }
                    RightBlock::PinnedTray { item, .. } => {
                        if hover_idx == Some(hits.len()) {
                            c.fill_rounded_rect(r, 7.0, theme.glass_hover);
                        }
                        let icon_r = RectF::new(r.cx() - 8.5, r.cy() - 8.5, 17.0, 17.0);
                        let bmp_opt = gpu.get_cached_bitmap(&item.icon_key).or_else(|| {
                            if !item.exe_path.is_empty() {
                                gpu.get_cached_bitmap(&item.exe_path)
                            } else {
                                None
                            }
                        });
                        if let Some(bmp) = bmp_opt {
                            c.draw_bitmap(&bmp, icon_r, 1.0);
                        } else {
                            c.fill_rounded_rect(
                                icon_r,
                                4.5,
                                theme.accent.with_alpha(if theme.dark { 0.34 } else { 0.20 }),
                            );
                            let ch = item
                                .title
                                .chars()
                                .next()
                                .unwrap_or('A')
                                .to_uppercase()
                                .to_string();
                            c.draw_text(
                                &ch,
                                icon_r,
                                10.0,
                                TextWeight::Bold,
                                theme.text,
                                TextAlign::Center,
                            );
                        }
                        hits.push(HitZone {
                            rect: r,
                            action: AppAction::TrayClick {
                                item: item.clone(),
                                right_click: false,
                            },
                        });
                        right_hits.push(HitZone {
                            rect: r,
                            action: AppAction::TrayClick {
                                item,
                                right_click: true,
                            },
                        });
                    }
                    RightBlock::Text {
                        label,
                        accent,
                        mut action,
                        ..
                    } => {
                        match &mut action {
                            AppAction::ToggleControlCenter(ax)
                            | AppAction::ToggleCalendar(ax)
                            | AppAction::ToggleNotifications(ax)
                            | AppAction::ToggleTrayPopover(ax)
                            | AppAction::ToggleBatteryPopover(ax)
                            | AppAction::ToggleAiQuotaPopover(ax) => *ax = anchor,
                            _ => {}
                        }
                        if hover_idx == Some(hits.len()) {
                            c.fill_rounded_rect(r, 8.0, theme.glass_hover);
                        }
                        let col = accent.unwrap_or(theme.text);
                        if let Some(ac) = accent {
                            c.fill_rounded_rect(r.inset(1.0, 2.0), 8.0, ac.with_alpha(0.16));
                        }
                        c.draw_text(
                            &label,
                            r,
                            11.8,
                            if accent.is_some() {
                                TextWeight::SemiBold
                            } else {
                                TextWeight::Medium
                            },
                            col,
                            TextAlign::Center,
                        );
                        hits.push(HitZone { rect: r, action });
                    }
                }
                rx += bw + 4.0;
            }
        });

        self.hits = hits;
        self.right_hits = right_hits;
        self.dirty = false;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use macdesk_core::config::{should_reserve_menubar_work_area, MenuBarConfig};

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

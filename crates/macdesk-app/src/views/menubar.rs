use crate::actions::AppAction;
use chrono::Local;
use macdesk_core::config::MacDeskConfig;
use macdesk_core::island_model::format_net_speed_short;
use macdesk_core::state::AppSnapshot;
use macdesk_gfx::canvas::{GlassCanvas, RectF};
use macdesk_gfx::device::{GpuDevice, TextAlign, TextWeight};
use macdesk_gfx::surface::{ComposedWindow, MouseButton, WindowEvent, WindowSpec};
use macdesk_gfx::theme::{Color, Theme};

#[derive(Clone)]
struct HitZone {
    rect: RectF,
    action: AppAction,
}

pub struct MenuBarView {
    pub win: ComposedWindow,
    hits: Vec<HitZone>,
    hover_idx: Option<usize>,
    left_wing_rect: RectF,
    right_wing_rect: RectF,
    is_split: bool,
    pub dirty: bool,
}

impl MenuBarView {
    pub fn new(screen_w: i32) -> anyhow::Result<Self> {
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
        Ok(Self {
            win,
            hits: Vec::new(),
            hover_idx: None,
            left_wing_rect: RectF::default(),
            right_wing_rect: RectF::default(),
            is_split: true,
            dirty: true,
        })
    }

    pub fn update_screen_metrics(&mut self, screen_w: i32) {
        self.win.refresh_dpi_scale();
        let dpi = self.win.dpi_scale.max(0.5);
        let log_w = ((screen_w as f32 / dpi).round() as i32).max(320);
        self.win.set_bounds(0, 0, log_w, 32);
        self.dirty = true;
    }

    pub fn update_click_through(&mut self, cursor_x: f32, cursor_y: f32) {
        let click_through = if !self.is_split {
            // Even in full bar mode, click-through whenever cursor is below the 32px top strip
            cursor_y > 32.0
        } else {
            // In split-wing mode, pass ALL clicks outside the two compact wings directly through to apps/Island!
            let in_wing = self.left_wing_rect.contains(cursor_x, cursor_y)
                || self.right_wing_rect.contains(cursor_x, cursor_y);
            !in_wing
        };
        self.win.set_click_through(click_through);
        if click_through && self.hover_idx.is_some() {
            // Clear stuck pill highlight immediately when WS_EX_TRANSPARENT suppresses WM_MOUSELEAVE
            self.hover_idx = None;
            self.dirty = true;
        }
    }

    pub fn is_over_wing(&self, cursor_x: f32, cursor_y: f32) -> bool {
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
                    button: MouseButton::Right,
                    ..
                } => {
                    actions.push(AppAction::OpenSettings(3));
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
        if !cfg.menubar.enabled || snap.fullscreen_active {
            self.win.hide_and_release();
            self.dirty = false;
            return;
        }
        self.win.show();

        let split = cfg.island.enabled
            && cfg.island.placement == "split"
            && !(snap.primary_has_maximized && cfg.menubar.adaptive_backdrop);
        self.is_split = split;

        let w = self.win.width as f32;
        let bar_h = 28.0;
        let top_y = if split { 2.0 } else { 0.0 };
        let mut hits = Vec::with_capacity(16);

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
            let app_w = (snap.active_app_name.chars().count().min(14) as f32 * 11.5 + 24.0).clamp(58.0, 172.0);
            let stage_w = if cfg.stage_wall.show_in_menu_bar { 54.0 } else { 0.0 };
            10.0 + 30.0 + app_w + stage_w + 54.0 + 50.0 + 10.0
        };

        let mut right_blocks: Vec<(f32, String, Option<Color>, AppAction)> = Vec::new();
        if cfg.ai_quota.enabled && cfg.ai_quota.show_in_menu_bar {
            let label = if snap.ai_quota.compact_text.is_empty() {
                "AI 监控".to_string()
            } else {
                snap.ai_quota.compact_text.clone()
            };
            let w_ai = (label.chars().count() as f32 * 7.6 + 22.0).clamp(76.0, 142.0);
            let c = if snap.ai_quota.is_low {
                Some(theme.danger)
            } else {
                Some(theme.purple)
            };
            right_blocks.push((w_ai, label, c, AppAction::ToggleAiQuotaPopover(0.0)));
        }
        if cfg.stage_wall.show_proxy_in_menu_bar && snap.proxy.active {
            let p_lbl = match snap.proxy.delay_ms {
                Some(ms) => format!("{ms}ms"),
                None => snap.proxy.mode_label.clone(),
            };
            right_blocks.push((56.0, p_lbl, Some(theme.success), AppAction::ToggleStageWall));
        }
        if cfg.menubar.show_net_speed {
            let txt = format!("↓{}", format_net_speed_short(snap.stats.net_rx_bps));
            right_blocks.push((62.0, txt, None, AppAction::OpenSettings(8)));
        }
        if cfg.menubar.show_stats {
            let txt = format!("C{}% M{}%", snap.stats.cpu_pct, snap.stats.ram_pct);
            right_blocks.push((84.0, txt, None, AppAction::OpenSettings(8)));
        }
        if cfg.menubar.show_battery && snap.stats.has_battery {
            let icon = if snap.stats.battery_charging { "⚡" } else { "" };
            let txt = format!("{icon}{}%", snap.stats.battery_pct);
            let c = if snap.stats.battery_pct <= 20 && !snap.stats.battery_charging {
                Some(theme.danger)
            } else {
                None
            };
            right_blocks.push((50.0, txt, c, AppAction::ToggleControlCenter(0.0)));
        }
        // Tray (on-demand enumeration when clicked — zero background explorer.exe injection!),
        // Notifications, Control Center, Clock
        right_blocks.push((44.0, "托盘".into(), None, AppAction::ToggleTrayPopover(0.0)));
        let notif_label = if snap.notifications.is_empty() {
            "通知".into()
        } else {
            format!("通知·{}", snap.notifications.len().min(99))
        };
        right_blocks.push((58.0, notif_label, None, AppAction::ToggleNotifications(0.0)));
        right_blocks.push((34.0, "__CC__".into(), None, AppAction::ToggleControlCenter(0.0)));
        let clock_w = (clock_str.chars().count() as f32 * 8.2 + 22.0).clamp(84.0, 178.0);
        right_blocks.push((clock_w, clock_str, None, AppAction::ToggleCalendar(0.0)));

        let right_total_w: f32 = right_blocks.iter().map(|b| b.0 + 4.0).sum::<f32>() + 16.0;
        let left_wing = RectF::new(8.0, top_y, left_items_w.min(w * 0.42), bar_h);
        let right_wing = RectF::new(
            (w - right_total_w - 8.0).max(w * 0.56),
            top_y,
            right_total_w.min(w * 0.44 - 8.0),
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
                let full = RectF::new(0.0, 0.0, w, 32.0);
                c.draw_glass_strip(full, theme);
                c.draw_line(0.0, 31.5, w, 31.5, theme.glass_divider, 0.8);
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
            c.draw_macdesk_logo(logo_r.cx(), logo_r.cy(), 15.0, theme.text);
            hits.push(HitZone {
                rect: logo_r,
                action: AppAction::TogglePowerMenu { centered: false },
            });
            lx += 30.0;

            // Active App Name -> Settings
            let app_w = (snap.active_app_name.chars().count().min(14) as f32 * 11.0 + 18.0)
                .clamp(52.0, 160.0);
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
                action: AppAction::OpenSettings(0),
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
            for (bw, label, accent_opt, mut act) in right_blocks {
                let r = RectF::new(rx, iy, bw, ih);
                let anchor = r.cx();
                match &mut act {
                    AppAction::ToggleControlCenter(ax)
                    | AppAction::ToggleCalendar(ax)
                    | AppAction::ToggleNotifications(ax)
                    | AppAction::ToggleTrayPopover(ax)
                    | AppAction::ToggleAiQuotaPopover(ax) => *ax = anchor,
                    _ => {}
                }

                let is_hov = hover_idx == Some(hits.len());
                if is_hov {
                    c.fill_rounded_rect(r, 8.0, theme.glass_hover);
                }
                if label == "__CC__" {
                    c.draw_control_center_glyph(r.cx(), r.cy(), theme.text);
                } else {
                    let col = accent_opt.unwrap_or(theme.text);
                    if let Some(ac) = accent_opt {
                        c.fill_rounded_rect(r.inset(1.0, 2.0), 8.0, ac.with_alpha(0.16));
                    }
                    c.draw_text(
                        &label,
                        r,
                        11.8,
                        if accent_opt.is_some() {
                            TextWeight::SemiBold
                        } else {
                            TextWeight::Medium
                        },
                        col,
                        TextAlign::Center,
                    );
                }
                hits.push(HitZone {
                    rect: r,
                    action: act,
                });
                rx += bw + 4.0;
            }
        });

        self.hits = hits;
        self.dirty = false;
    }
}

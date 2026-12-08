use crate::actions::AppAction;
use chrono::Local;
use macdesk_core::config::MacDeskConfig;
use macdesk_core::dock_metrics::ScreenRect;
use macdesk_core::stage_model::{classify_stage_window, extract_unread_badge, StageCategory, TileMode};
use macdesk_core::state::{AppSnapshot, WindowInfo};
use macdesk_gfx::canvas::{GlassCanvas, RectF};
use macdesk_gfx::device::{GpuDevice, TextAlign, TextWeight};
use macdesk_gfx::surface::{ComposedWindow, MouseButton, WindowEvent, WindowSpec};
use macdesk_gfx::theme::{Color, Theme};
use macdesk_win32::dwm_thumb::{DwmThumbManager, ThumbSlot};
use macdesk_win32::windows::{dock_real_window_topmost, get_window_screen_rect, undock_real_window};
use std::collections::{HashMap, HashSet};
use std::path::Path;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CockpitLayoutMode {
    Spatial, // 空间
    Focus,   // 聚焦
    Strip,   // 连排
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CockpitFeedMode {
    LiveVisual, // 实景画面 (DWM Live Thumbnails)
    NativeFlow, // 原生会话流 (Structured AI/App Stream)
}

#[derive(Clone)]
enum CockpitHit {
    CloseCockpit,
    SetLayout(CockpitLayoutMode),
    SetFeed(CockpitFeedMode),
    ToggleAgentFilter,
    AutoArrange,
    OpenLatestDownload(String),
    OpenAiDetail,
    RefreshAll,
    CardClose(isize),
    CardMinimize(isize),
    CardFocus(isize),
    CardToggleCrop(isize),
    CardRealWindow(isize, RectF),
    CardSelectViewport(isize),
    CardInputFocus(isize),
    CardSendReply(isize),
    UndockRealWindow,
}

/// Full-Screen Cosmic Multi-Agent & Multi-Window Command Cockpit ("台前驾驶舱"):
/// - Deep-space starry HUD with live Clock, Online Count, Latest Download, Local AI Quota Pill,
///   Live Proxy Latency Pill, CPU/RAM Circular Arc Rings, and Spatial/Focus/Strip Mode Switcher.
/// - Per-card macOS traffic lights, App Icon, custom crop (`自定景框`), real-window takeover (`真窗`),
///   DWM hardware live thumbnail OR native session stream, double-click into Focus Hero,
///   and inline bottom quick-reply input (`回复 <App>...` + `发送`) for EVERY window!
pub struct StageWallView {
    pub win: ComposedWindow,
    pub open: bool,
    needs_front: bool,
    screen_w: i32,
    screen_h: i32,
    pub layout_mode: CockpitLayoutMode,
    pub feed_mode: CockpitFeedMode,
    agent_only: bool,
    selected_hwnd: isize,
    focused_hero_hwnd: isize,
    input_hwnd: isize,
    drafts: HashMap<isize, String>,
    cropped_hwnds: HashSet<isize>,
    /// Tracks an embedded real native window (`真窗`) + its original ScreenRect so we restore it cleanly!
    docked_real: Option<(isize, Option<ScreenRect>)>,
    hits: Vec<(RectF, CockpitHit)>,
    card_viewports: Vec<(RectF, isize)>,
    hover_pos: Option<(f32, f32)>,
    scroll_offset: usize,
    dwm_thumbs: DwmThumbManager,
    pub dirty: bool,
}

impl StageWallView {
    pub fn new(screen_w: i32, screen_h: i32) -> anyhow::Result<Self> {
        let win = ComposedWindow::new(
            "MacDesk Stage Wall Cockpit",
            WindowSpec {
                x: 0,
                y: 0,
                width: screen_w,
                height: screen_h,
                topmost: true,
                no_activate: false,
                accept_drops: false,
                desktop_layer: false,
            },
        )?;
        Ok(Self {
            win,
            open: false,
            needs_front: false,
            screen_w,
            screen_h,
            layout_mode: CockpitLayoutMode::Spatial,
            feed_mode: CockpitFeedMode::LiveVisual,
            agent_only: false,
            selected_hwnd: 0,
            focused_hero_hwnd: 0,
            input_hwnd: 0,
            drafts: HashMap::new(),
            cropped_hwnds: HashSet::new(),
            docked_real: None,
            hits: Vec::new(),
            card_viewports: Vec::new(),
            hover_pos: None,
            scroll_offset: 0,
            dwm_thumbs: DwmThumbManager::default(),
            dirty: false,
        })
    }

    pub fn toggle(&mut self, cfg: &MacDeskConfig) {
        if self.open {
            self.close();
        } else {
            self.layout_mode = match cfg.stage_wall.default_mode.as_str() {
                "focus" => CockpitLayoutMode::Focus,
                "strip" => CockpitLayoutMode::Strip,
                _ => CockpitLayoutMode::Spatial,
            };
            self.open = true;
            self.needs_front = true;
            self.scroll_offset = 0;
            self.input_hwnd = 0;
            self.dirty = true;
        }
    }

    pub fn close(&mut self) {
        self.release_real_window();
        self.dwm_thumbs.clear();
        self.open = false;
        self.input_hwnd = 0;
        self.win.hide_and_release();
        self.dirty = false;
    }

    fn release_real_window(&mut self) {
        if let Some((hwnd, orig)) = self.docked_real.take() {
            undock_real_window(hwnd, orig);
        }
    }

    fn filtered_windows<'a>(&self, snap: &'a AppSnapshot) -> Vec<&'a WindowInfo> {
        snap.windows
            .iter()
            .filter(|w| {
                if !self.agent_only {
                    return true;
                }
                matches!(
                    classify_stage_window(&w.exe_path, &w.title),
                    StageCategory::Ai | StageCategory::Dev | StageCategory::Proxy
                )
            })
            .collect()
    }

    pub fn handle_events(&mut self, snap: &AppSnapshot, actions: &mut Vec<AppAction>) {
        if !self.open {
            let _ = self.win.drain_events();
            return;
        }
        let dpi = self.win.dpi_scale;
        for ev in self.win.drain_events() {
            match ev {
                WindowEvent::KeyDown { vk: 0x1B } => {
                    if self.docked_real.is_some() {
                        self.release_real_window();
                        self.dirty = true;
                    } else if self.input_hwnd != 0 {
                        self.input_hwnd = 0;
                        self.dirty = true;
                    } else {
                        self.close();
                    }
                }
                WindowEvent::KeyDown { vk: 0x08 } => {
                    if self.input_hwnd != 0 {
                        if let Some(buf) = self.drafts.get_mut(&self.input_hwnd) {
                            buf.pop();
                            self.dirty = true;
                        }
                    }
                }
                WindowEvent::KeyDown { vk: 0x0D } => {
                    if self.input_hwnd != 0 {
                        let hwnd = self.input_hwnd;
                        if let Some(txt) = self.drafts.remove(&hwnd) {
                            if !txt.trim().is_empty() {
                                actions.push(AppAction::StageSendReply {
                                    hwnd,
                                    text: txt,
                                    restore_hwnd: Some(self.win.hwnd_isize()),
                                });
                            }
                        }
                        self.dirty = true;
                    }
                }
                WindowEvent::Char { ch } => {
                    if self.input_hwnd != 0 && !ch.is_control() {
                        let entry = self.drafts.entry(self.input_hwnd).or_default();
                        if entry.chars().count() < 160 {
                            entry.push(ch);
                            self.dirty = true;
                        }
                    }
                }
                WindowEvent::Wheel { delta, .. } => {
                    let count = self.filtered_windows(snap).len();
                    if delta < 0 && self.scroll_offset + 1 < count {
                        self.scroll_offset += 1;
                        self.dirty = true;
                    } else if delta > 0 && self.scroll_offset > 0 {
                        self.scroll_offset -= 1;
                        self.dirty = true;
                    }
                }
                WindowEvent::PointerMove { x, y } => {
                    self.hover_pos = Some((x, y));
                    self.dirty = true;
                }
                WindowEvent::DoubleClick { x, y } => {
                    if let Some((_, hwnd)) = self
                        .card_viewports
                        .iter()
                        .find(|(r, _)| r.contains(x, y))
                        .copied()
                    {
                        self.release_real_window();
                        self.focused_hero_hwnd = hwnd;
                        self.selected_hwnd = hwnd;
                        self.layout_mode = CockpitLayoutMode::Focus;
                        self.dirty = true;
                    }
                }
                WindowEvent::PointerDown {
                    x,
                    y,
                    button: MouseButton::Left,
                } => {
                    if let Some((_, hit)) = self.hits.iter().find(|(r, _)| r.contains(x, y)).cloned()
                    {
                        match hit {
                            CockpitHit::CloseCockpit => self.close(),
                            CockpitHit::SetLayout(m) => {
                                self.release_real_window();
                                self.layout_mode = m;
                                self.dirty = true;
                            }
                            CockpitHit::SetFeed(f) => {
                                self.feed_mode = f;
                                self.dirty = true;
                            }
                            CockpitHit::ToggleAgentFilter => {
                                self.agent_only = !self.agent_only;
                                self.scroll_offset = 0;
                                self.dirty = true;
                            }
                            CockpitHit::AutoArrange => {
                                self.release_real_window();
                                let hwnds: Vec<isize> =
                                    self.filtered_windows(snap).iter().take(6).map(|w| w.hwnd).collect();
                                let tile_mode = match self.layout_mode {
                                    CockpitLayoutMode::Focus => TileMode::Focus,
                                    CockpitLayoutMode::Strip => TileMode::Strip,
                                    CockpitLayoutMode::Spatial => TileMode::Grid,
                                };
                                actions.push(AppAction::TileStageWindows { mode: tile_mode, hwnds });
                                self.close();
                            }
                            CockpitHit::OpenLatestDownload(p) => {
                                actions.push(AppAction::LaunchPath(p));
                            }
                            CockpitHit::OpenAiDetail => {
                                self.close();
                                actions.push(AppAction::ToggleAiQuotaPopover(self.screen_w as f32 * 0.35));
                            }
                            CockpitHit::RefreshAll => actions.push(AppAction::RefreshAll),
                            CockpitHit::CardClose(h) => actions.push(AppAction::CloseWindow(h)),
                            CockpitHit::CardMinimize(h) => actions.push(AppAction::MinimizeWindow(h)),
                            CockpitHit::CardFocus(h) => {
                                self.focused_hero_hwnd = h;
                                self.selected_hwnd = h;
                                self.layout_mode = CockpitLayoutMode::Focus;
                                self.dirty = true;
                            }
                            CockpitHit::CardToggleCrop(h) => {
                                if !self.cropped_hwnds.remove(&h) {
                                    self.cropped_hwnds.insert(h);
                                }
                                self.dirty = true;
                            }
                            CockpitHit::CardRealWindow(h, vp_rect) => {
                                if self.docked_real.as_ref().is_some_and(|(dh, _)| *dh == h) {
                                    self.release_real_window();
                                } else {
                                    self.release_real_window();
                                    let orig = get_window_screen_rect(h);
                                    let target = ScreenRect {
                                        left: (vp_rect.x * dpi).round() as i32,
                                        top: (vp_rect.y * dpi).round() as i32,
                                        right: (vp_rect.right() * dpi).round() as i32,
                                        bottom: (vp_rect.bottom() * dpi).round() as i32,
                                    };
                                    dock_real_window_topmost(h, target);
                                    self.docked_real = Some((h, orig));
                                    self.selected_hwnd = h;
                                }
                                self.dirty = true;
                            }
                            CockpitHit::CardSelectViewport(h) => {
                                self.selected_hwnd = h;
                                self.input_hwnd = h;
                                self.dirty = true;
                            }
                            CockpitHit::CardInputFocus(h) => {
                                self.selected_hwnd = h;
                                self.input_hwnd = h;
                                self.dirty = true;
                            }
                            CockpitHit::CardSendReply(h) => {
                                if let Some(txt) = self.drafts.remove(&h) {
                                    if !txt.trim().is_empty() {
                                        actions.push(AppAction::StageSendReply {
                                            hwnd: h,
                                            text: txt,
                                            restore_hwnd: Some(self.win.hwnd_isize()),
                                        });
                                    }
                                } else {
                                    // Clicking Send on empty input focuses the target window directly
                                    self.close();
                                    actions.push(AppAction::FocusWindow(h));
                                }
                                self.dirty = true;
                            }
                            CockpitHit::UndockRealWindow => {
                                self.release_real_window();
                                self.dirty = true;
                            }
                        }
                    } else {
                        self.input_hwnd = 0;
                        self.dirty = true;
                    }
                }
                WindowEvent::PointerDown {
                    button: MouseButton::Right,
                    ..
                } => {
                    if self.docked_real.is_some() {
                        self.release_real_window();
                        self.dirty = true;
                    } else {
                        self.close();
                    }
                }
                _ => {}
            }
        }
    }

    pub fn render(&mut self, gpu: &GpuDevice, snap: &AppSnapshot, _theme: &Theme) {
        if !self.open {
            self.win.hide_and_release();
            return;
        }
        let dpi = self.win.dpi_scale.max(0.5);
        let lw = (self.screen_w as f32 / dpi).round() as i32;
        let lh = (self.screen_h as f32 / dpi).round() as i32;
        self.win.set_bounds(0, 0, lw, lh);
        if self.needs_front {
            self.needs_front = false;
            self.win.bring_to_front();
        } else {
            self.win.show();
        }

        let w = lw as f32;
        let h = lh as f32;
        let now = Local::now();
        let clock_txt = now.format("%H:%M").to_string();

        let all_wins = self.filtered_windows(snap);
        let online_count = snap.windows.len();
        let agent_count = snap
            .windows
            .iter()
            .filter(|win| {
                matches!(
                    classify_stage_window(&win.exe_path, &win.title),
                    StageCategory::Ai | StageCategory::Dev
                )
            })
            .count();

        let latest_dl_path = snap.downloads.first().cloned().unwrap_or_default();
        let latest_dl_name = Path::new(&latest_dl_path)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("暂无下载")
            .to_string();

        let layout_mode = self.layout_mode;
        let feed_mode = self.feed_mode;
        let agent_only = self.agent_only;
        let selected_hwnd = self.selected_hwnd;
        let input_hwnd = self.input_hwnd;
        let docked_hwnd = self.docked_real.map(|(dh, _)| dh).unwrap_or(0);
        let hover_pos = self.hover_pos;
        let cropped = self.cropped_hwnds.clone();
        let drafts = self.drafts.clone();

        // Order windows for Focus mode (hero first)
        let mut ordered: Vec<&WindowInfo> = all_wins;
        if layout_mode == CockpitLayoutMode::Focus && !ordered.is_empty() {
            let hero = if self.focused_hero_hwnd != 0 {
                self.focused_hero_hwnd
            } else {
                ordered[0].hwnd
            };
            if let Some(pos) = ordered.iter().position(|win| win.hwnd == hero) {
                let item = ordered.remove(pos);
                ordered.insert(0, item);
            }
        }
        let max_cards = match layout_mode {
            CockpitLayoutMode::Spatial => 8,
            CockpitLayoutMode::Focus => 4,
            CockpitLayoutMode::Strip => 4,
        };
        let visible: Vec<&WindowInfo> = ordered
            .into_iter()
            .skip(self.scroll_offset)
            .take(max_cards)
            .collect();

        let mut hits: Vec<(RectF, CockpitHit)> = Vec::new();
        let mut card_viewports: Vec<(RectF, isize)> = Vec::new();
        let mut thumb_slots: Vec<ThumbSlot> = Vec::new();

        // Palette matching the cosmic command cockpit screenshot
        let gold = Color::rgb_u8(232, 174, 68, 1.0);
        let gold_soft = Color::rgb_u8(232, 174, 68, 0.24);
        let white = Color::rgba(0.96, 0.97, 1.0, 0.96);
        let muted = Color::rgba(0.70, 0.74, 0.84, 0.78);
        let card_bg = Color::rgb_u8(20, 22, 32, 0.92);
        let card_hdr = Color::rgb_u8(27, 29, 41, 0.96);
        let pill_bg = Color::rgb_u8(26, 29, 42, 0.84);
        let pill_rim = Color::rgba(1.0, 1.0, 1.0, 0.13);
        let green = Color::rgb_u8(52, 211, 153, 1.0);
        let amber = Color::rgb_u8(245, 158, 11, 1.0);
        let red = Color::rgb_u8(255, 95, 87, 1.0);
        let yellow = Color::rgb_u8(255, 189, 46, 1.0);
        let mint = Color::rgb_u8(40, 200, 64, 1.0);

        let _ = self.win.render(gpu, |c: &mut GlassCanvas<'_>| {
            // 1. Deep-Space Starry Indigo Canvas
            c.fill_gradient_rounded_rect(
                RectF::new(0.0, 0.0, w, h),
                0.0,
                Color::rgb_u8(11, 13, 24, 0.96),
                Color::rgb_u8(16, 18, 34, 0.97),
            );
            // Subtle deterministic starfield sparkles (just like the reference wallpaper!)
            for i in 0..42u32 {
                let sx = ((i.wrapping_mul(2654435761) % 997) as f32 / 997.0) * w;
                let sy = ((i.wrapping_mul(1597334677) % 991) as f32 / 991.0) * h;
                let r = if i % 7 == 0 { 1.8 } else { 1.0 };
                let alpha = if i % 5 == 0 { 0.42 } else { 0.20 };
                c.fill_circle(sx, sy, r, Color::rgba(0.88, 0.92, 1.0, alpha));
            }

            // 2. Top Cosmic HUD Bar
            let hud_y = 12.0;
            // macOS traffic lights (Red closes Cockpit)
            let close_r = RectF::new(14.0, hud_y + 10.0, 14.0, 14.0);
            c.fill_circle(close_r.cx(), close_r.cy(), 5.5, red);
            c.fill_circle(close_r.cx() + 18.0, close_r.cy(), 5.5, yellow);
            c.fill_circle(close_r.cx() + 36.0, close_r.cy(), 5.5, mint);
            hits.push((close_r.inset(-6.0, -6.0), CockpitHit::CloseCockpit));

            // Big Clock + Online indicator + Recent Download
            let clk_x = 70.0;
            c.draw_text(&clock_txt, RectF::new(clk_x, hud_y - 2.0, 74.0, 28.0), 22.0, TextWeight::Bold, white, TextAlign::Left);
            c.fill_circle(clk_x + 78.0, hud_y + 14.0, 3.5, green);
            c.draw_text(
                &format!("{online_count} 在线"),
                RectF::new(clk_x + 86.0, hud_y + 4.0, 68.0, 20.0),
                12.0,
                TextWeight::Medium,
                muted,
                TextAlign::Left,
            );
            let dl_r = RectF::new(clk_x, hud_y + 26.0, 210.0, 18.0);
            c.draw_text(
                &format!("最近下载: {latest_dl_name}"),
                dl_r,
                11.0,
                TextWeight::Normal,
                muted.with_alpha(0.65),
                TextAlign::Left,
            );
            if !latest_dl_path.is_empty() {
                hits.push((dl_r, CockpitHit::OpenLatestDownload(latest_dl_path.clone())));
            }

            // Center-Left HUD Status Pills: AI Quota + Live Proxy + CPU/RAM Rings
            let mut px = 290.0;
            // Pill 1: Local AI Quota Pill
            let ai_pill = RectF::new(px, hud_y + 2.0, 204.0, 38.0);
            c.fill_rounded_rect(ai_pill, 12.0, pill_bg);
            c.stroke_rounded_rect(ai_pill, 12.0, pill_rim, 1.0);
            let pct_txt = snap
                .ai_quota
                .primary_pct
                .map(|p| format!("{p}%"))
                .unwrap_or_else(|| if snap.ai_quota.has_data { "在线".into() } else { "--".into() });
            c.draw_text(&pct_txt, RectF::new(ai_pill.x + 12.0, ai_pill.y + 4.0, 48.0, 18.0), 14.0, TextWeight::Bold, white, TextAlign::Left);
            let badge_r = RectF::new(ai_pill.x + 62.0, ai_pill.y + 5.0, 66.0, 15.0);
            c.fill_rounded_rect(badge_r, 6.0, if snap.ai_quota.is_low { red.with_alpha(0.32) } else { amber.with_alpha(0.28) });
            c.draw_text(&snap.ai_quota.primary_badge, badge_r, 9.5, TextWeight::Bold, amber, TextAlign::Center);
            c.draw_text(
                &snap.ai_quota.primary_subtitle,
                RectF::new(ai_pill.x + 12.0, ai_pill.y + 21.0, ai_pill.w - 22.0, 14.0),
                10.0,
                TextWeight::Normal,
                muted,
                TextAlign::Left,
            );
            hits.push((ai_pill, CockpitHit::OpenAiDetail));
            px += ai_pill.w + 10.0;

            // Pill 2: Live Proxy Status Pill (e.g. 179ms 代理 · 规则)
            let prx_pill = RectF::new(px, hud_y + 2.0, 118.0, 38.0);
            c.fill_rounded_rect(prx_pill, 12.0, pill_bg);
            c.stroke_rounded_rect(prx_pill, 12.0, pill_rim, 1.0);
            c.fill_circle(prx_pill.x + 16.0, prx_pill.cy(), 5.5, if snap.proxy.active { green } else { muted });
            let delay_txt = match snap.proxy.delay_ms {
                Some(ms) => format!("{ms}ms"),
                None => if snap.proxy.active { "在线".into() } else { "直连".into() },
            };
            c.draw_text(&delay_txt, RectF::new(prx_pill.x + 28.0, prx_pill.y + 4.0, 82.0, 17.0), 13.0, TextWeight::Bold, if snap.proxy.active { green } else { white }, TextAlign::Left);
            c.draw_text(
                &format!("代理 · {}", snap.proxy.mode_label),
                RectF::new(prx_pill.x + 28.0, prx_pill.y + 21.0, 82.0, 14.0),
                10.0,
                TextWeight::Normal,
                muted,
                TextAlign::Left,
            );
            hits.push((prx_pill, CockpitHit::RefreshAll));
            px += prx_pill.w + 10.0;

            // Pill 3: CPU & RAM Circular Arc Rings
            let stat_pill = RectF::new(px, hud_y + 2.0, 162.0, 38.0);
            c.fill_rounded_rect(stat_pill, 12.0, pill_bg);
            c.stroke_rounded_rect(stat_pill, 12.0, pill_rim, 1.0);
            c.draw_arc_ring(stat_pill.x + 20.0, stat_pill.cy(), 11.0, 2.8, snap.stats.cpu_pct as f32 / 100.0, Color::rgba(1.0, 1.0, 1.0, 0.14), amber);
            c.draw_text(&format!("{}%", snap.stats.cpu_pct), RectF::new(stat_pill.x + 36.0, stat_pill.y + 4.0, 42.0, 16.0), 12.5, TextWeight::Bold, white, TextAlign::Left);
            c.draw_text("CPU", RectF::new(stat_pill.x + 36.0, stat_pill.y + 20.0, 42.0, 14.0), 9.5, TextWeight::Normal, muted, TextAlign::Left);

            c.draw_arc_ring(stat_pill.x + 96.0, stat_pill.cy(), 11.0, 2.8, snap.stats.ram_pct as f32 / 100.0, Color::rgba(1.0, 1.0, 1.0, 0.14), green);
            c.draw_text(&format!("{:.0}G", snap.stats.ram_used_gb), RectF::new(stat_pill.x + 112.0, stat_pill.y + 4.0, 44.0, 16.0), 12.5, TextWeight::Bold, white, TextAlign::Left);
            c.draw_text("内存", RectF::new(stat_pill.x + 112.0, stat_pill.y + 20.0, 44.0, 14.0), 9.5, TextWeight::Normal, muted, TextAlign::Left);

            // Right Mode Switcher: 空间 | 聚焦 | 连排 + Agent Counter
            let agent_r = RectF::new(w - 118.0, hud_y + 6.0, 102.0, 30.0);
            c.fill_rounded_rect(agent_r, 10.0, if agent_only { gold_soft } else { pill_bg });
            c.stroke_rounded_rect(agent_r, 10.0, if agent_only { gold } else { pill_rim }, 1.0);
            c.draw_text(
                &format!("Agent {agent_count}"),
                agent_r,
                12.0,
                TextWeight::SemiBold,
                if agent_only { gold } else { white },
                TextAlign::Center,
            );
            hits.push((agent_r, CockpitHit::ToggleAgentFilter));

            let seg = RectF::new(agent_r.x - 196.0, hud_y + 6.0, 184.0, 30.0);
            c.fill_rounded_rect(seg, 11.0, pill_bg);
            c.stroke_rounded_rect(seg, 11.0, pill_rim, 1.0);
            let modes = [
                ("空间", CockpitLayoutMode::Spatial),
                ("聚焦", CockpitLayoutMode::Focus),
                ("连排", CockpitLayoutMode::Strip),
            ];
            let mw = (seg.w - 8.0) / 3.0;
            for (i, (lbl, m)) in modes.iter().enumerate() {
                let mr = RectF::new(seg.x + 4.0 + i as f32 * mw, seg.y + 3.0, mw, seg.h - 6.0);
                let active = layout_mode == *m;
                if active {
                    c.fill_rounded_rect(mr, 8.0, gold);
                }
                c.draw_text(
                    lbl,
                    mr,
                    12.0,
                    if active { TextWeight::Bold } else { TextWeight::Medium },
                    if active { Color::rgb_u8(20, 18, 12, 1.0) } else { muted },
                    TextAlign::Center,
                );
                hits.push((mr, CockpitHit::SetLayout(*m)));
            }

            // 3. Sub-Header Row: 原生会话流 | 实景画面  <--->  自动排布 (Gold!)
            let sub_y = 60.0;
            let feed_seg = RectF::new(16.0, sub_y, 186.0, 28.0);
            c.fill_rounded_rect(feed_seg, 9.0, pill_bg);
            c.stroke_rounded_rect(feed_seg, 9.0, pill_rim, 1.0);
            let f1 = RectF::new(feed_seg.x + 3.0, feed_seg.y + 3.0, 90.0, 22.0);
            let f2 = RectF::new(feed_seg.x + 93.0, feed_seg.y + 3.0, 90.0, 22.0);
            if feed_mode == CockpitFeedMode::NativeFlow {
                c.fill_rounded_rect(f1, 7.0, Color::rgba(1.0, 1.0, 1.0, 0.16));
            } else {
                c.fill_rounded_rect(f2, 7.0, Color::rgba(1.0, 1.0, 1.0, 0.16));
            }
            c.draw_text("原生会话流", f1, 11.5, TextWeight::Medium, if feed_mode == CockpitFeedMode::NativeFlow { white } else { muted }, TextAlign::Center);
            c.draw_text("实景画面", f2, 11.5, TextWeight::Medium, if feed_mode == CockpitFeedMode::LiveVisual { white } else { muted }, TextAlign::Center);
            hits.push((f1, CockpitHit::SetFeed(CockpitFeedMode::NativeFlow)));
            hits.push((f2, CockpitHit::SetFeed(CockpitFeedMode::LiveVisual)));

            if docked_hwnd != 0 {
                let undock_r = RectF::new(feed_seg.right() + 12.0, sub_y, 126.0, 28.0);
                c.fill_rounded_rect(undock_r, 9.0, red.with_alpha(0.28));
                c.stroke_rounded_rect(undock_r, 9.0, red.with_alpha(0.7), 1.0);
                c.draw_text("退出真窗嵌入 (ESC)", undock_r, 11.0, TextWeight::SemiBold, white, TextAlign::Center);
                hits.push((undock_r, CockpitHit::UndockRealWindow));
            }

            let auto_r = RectF::new(w - 110.0, sub_y, 94.0, 28.0);
            c.fill_rounded_rect(auto_r, 9.0, gold);
            c.draw_text("⊞ 自动排布", auto_r, 12.0, TextWeight::Bold, Color::rgb_u8(20, 18, 12, 1.0), TextAlign::Center);
            hits.push((auto_r, CockpitHit::AutoArrange));

            // 4. Cards Canvas Geometry
            let area = RectF::new(16.0, 98.0, w - 32.0, h - 114.0);
            if visible.is_empty() {
                c.draw_text(
                    "当前暂无可展示的运行窗口 · 打开应用后将实时汇聚到此驾驶舱",
                    area,
                    15.0,
                    TextWeight::Medium,
                    muted,
                    TextAlign::Center,
                );
                return;
            }

            let gap = 14.0;
            let card_rects: Vec<RectF> = match layout_mode {
                CockpitLayoutMode::Spatial => {
                    let n = visible.len();
                    let cols = if n <= 2 { n } else if n <= 6 { 3 } else { 4 };
                    let rows = n.div_ceil(cols);
                    let cw = (area.w - gap * (cols as f32 - 1.0)) / cols as f32;
                    let ch = (area.h - gap * (rows as f32 - 1.0)) / rows as f32;
                    (0..n)
                        .map(|i| {
                            let r = i / cols;
                            let col = i % cols;
                            RectF::new(
                                area.x + col as f32 * (cw + gap),
                                area.y + r as f32 * (ch + gap),
                                cw,
                                ch,
                            )
                        })
                        .collect()
                }
                CockpitLayoutMode::Focus => {
                    let n = visible.len();
                    if n == 1 {
                        vec![area]
                    } else {
                        let hero_w = (area.w - gap) * 0.66;
                        let side_w = area.w - gap - hero_w;
                        let side_x = area.x + hero_w + gap;
                        let mut out = vec![RectF::new(area.x, area.y, hero_w, area.h)];
                        let sc = (n - 1) as f32;
                        let sh = (area.h - gap * (sc - 1.0)) / sc;
                        for i in 0..(n - 1) {
                            out.push(RectF::new(side_x, area.y + i as f32 * (sh + gap), side_w, sh));
                        }
                        out
                    }
                }
                CockpitLayoutMode::Strip => {
                    let n = visible.len();
                    let cw = (area.w - gap * (n as f32 - 1.0)) / n as f32;
                    (0..n)
                        .map(|i| RectF::new(area.x + i as f32 * (cw + gap), area.y, cw, area.h))
                        .collect()
                }
            };

            for (win, card) in visible.iter().zip(card_rects.into_iter()) {
                let is_sel = win.hwnd == selected_hwnd || win.hwnd == input_hwnd || win.hwnd == docked_hwnd;
                let is_cropped = cropped.contains(&win.hwnd);
                let is_docked_real = win.hwnd == docked_hwnd;
                let border_col = if is_sel {
                    gold.with_alpha(0.88)
                } else {
                    Color::rgba(1.0, 1.0, 1.0, 0.13)
                };

                c.fill_rounded_rect(card, 14.0, card_bg);
                c.stroke_rounded_rect(card, 14.0, border_col, if is_sel { 1.6 } else { 1.0 });

                // Card Header Chrome (34px)
                let hdr = RectF::new(card.x + 1.0, card.y + 1.0, card.w - 2.0, 34.0);
                c.fill_rounded_rect(hdr, 13.0, card_hdr);
                c.draw_line(card.x, hdr.bottom(), card.right(), hdr.bottom(), Color::rgba(1.0, 1.0, 1.0, 0.08), 0.8);

                // macOS Traffic Lights inside Card Header
                let b_red = RectF::new(hdr.x + 10.0, hdr.cy() - 5.5, 11.0, 11.0);
                let b_yel = RectF::new(hdr.x + 27.0, hdr.cy() - 5.5, 11.0, 11.0);
                let b_grn = RectF::new(hdr.x + 44.0, hdr.cy() - 5.5, 11.0, 11.0);
                c.fill_circle(b_red.cx(), b_red.cy(), 5.0, red);
                c.fill_circle(b_yel.cx(), b_yel.cy(), 5.0, yellow);
                c.fill_circle(b_grn.cx(), b_grn.cy(), 5.0, mint);
                hits.push((b_red.inset(-3.0, -4.0), CockpitHit::CardClose(win.hwnd)));
                hits.push((b_yel.inset(-3.0, -4.0), CockpitHit::CardMinimize(win.hwnd)));
                hits.push((b_grn.inset(-3.0, -4.0), CockpitHit::CardFocus(win.hwnd)));

                // App Icon + Name + Status dot
                let mut tx = hdr.x + 64.0;
                if let Some(bmp) = gpu.get_cached_bitmap(&win.exe_path) {
                    c.draw_bitmap(&bmp, RectF::new(tx, hdr.cy() - 9.0, 18.0, 18.0), 1.0);
                    tx += 24.0;
                }
                let name_w = (hdr.right() - tx - 116.0).max(48.0);
                c.draw_text(&win.app_name, RectF::new(tx, hdr.y, name_w, hdr.h), 12.5, TextWeight::SemiBold, white, TextAlign::Left);
                let unread = extract_unread_badge(&win.title);
                if unread > 0 {
                    let ur = RectF::new(tx + name_w - 22.0, hdr.cy() - 8.0, 20.0, 16.0);
                    c.fill_rounded_rect(ur, 8.0, red);
                    c.draw_text(&unread.to_string(), ur, 9.5, TextWeight::Bold, white, TextAlign::Center);
                }

                // Right header controls: 景框 (Custom Crop) + 真窗 (Real Window Takeover)
                let real_btn = RectF::new(hdr.right() - 52.0, hdr.cy() - 11.0, 44.0, 22.0);
                let crop_btn = RectF::new(real_btn.x - 56.0, hdr.cy() - 11.0, 50.0, 22.0);

                c.fill_rounded_rect(
                    crop_btn,
                    7.0,
                    if is_cropped { gold_soft } else { Color::rgba(1.0, 1.0, 1.0, 0.08) },
                );
                c.draw_text(
                    if is_cropped { "景框×" } else { "景框" },
                    crop_btn,
                    10.5,
                    TextWeight::Medium,
                    if is_cropped { gold } else { muted },
                    TextAlign::Center,
                );
                hits.push((crop_btn, CockpitHit::CardToggleCrop(win.hwnd)));

                let hov_real = hover_pos.is_some_and(|(px, py)| real_btn.contains(px, py));
                c.fill_rounded_rect(
                    real_btn,
                    7.0,
                    if is_docked_real {
                        gold
                    } else if hov_real {
                        Color::rgba(1.0, 1.0, 1.0, 0.22)
                    } else {
                        Color::rgba(1.0, 1.0, 1.0, 0.11)
                    },
                );
                c.draw_text(
                    "真窗",
                    real_btn,
                    11.0,
                    TextWeight::SemiBold,
                    if is_docked_real { Color::rgb_u8(20, 18, 12, 1.0) } else { white },
                    TextAlign::Center,
                );

                // Card Viewport Area (between Header and Bottom Quick-Reply Bar)
                let vp = RectF::new(card.x + 8.0, hdr.bottom() + 6.0, card.w - 16.0, (card.h - 86.0).max(40.0));
                hits.push((real_btn, CockpitHit::CardRealWindow(win.hwnd, vp)));
                card_viewports.push((vp, win.hwnd));
                hits.push((vp, CockpitHit::CardSelectViewport(win.hwnd)));

                c.fill_rounded_rect(vp, 8.0, Color::rgb_u8(12, 14, 22, 0.96));

                if feed_mode == CockpitFeedMode::LiveVisual && !is_docked_real {
                    let src_crop = if is_cropped {
                        Some((0.18, 0.08, 0.98, 0.94))
                    } else {
                        None
                    };
                    thumb_slots.push(ThumbSlot {
                        src_hwnd: win.hwnd,
                        dst_rect: ScreenRect {
                            left: (vp.x * dpi).round() as i32,
                            top: (vp.y * dpi).round() as i32,
                            right: (vp.right() * dpi).round() as i32,
                            bottom: (vp.bottom() * dpi).round() as i32,
                        },
                        src_crop,
                    });
                    // Subtle bottom-left floating interaction hint pill
                    let hint = RectF::new(vp.x + 8.0, vp.bottom() - 24.0, 152.0, 18.0);
                    c.fill_rounded_rect(hint, 9.0, Color::rgba(0.0, 0.0, 0.0, 0.56));
                    c.draw_text("单击放大操作 · 双击进入聚焦", hint, 9.5, TextWeight::Normal, Color::rgba(1.0, 1.0, 1.0, 0.80), TextAlign::Center);
                } else if is_docked_real {
                    c.draw_text("真窗操控中 · 点击顶部退出真窗或按 ESC", vp, 12.5, TextWeight::SemiBold, gold, TextAlign::Center);
                } else {
                    // Native Session Stream Card (like OMP / AI terminal stream)
                    let cat = classify_stage_window(&win.exe_path, &win.title);
                    let (cr, cg, cb) = cat.color_rgb();
                    let badge_c = Color::rgba(cr, cg, cb, 1.0);
                    c.draw_text(
                        &format!("> {}  [{}]", win.app_name, cat.badge()),
                        RectF::new(vp.x + 12.0, vp.y + 10.0, vp.w - 24.0, 20.0),
                        12.0,
                        TextWeight::Bold,
                        badge_c,
                        TextAlign::Left,
                    );
                    c.draw_text_ex(
                        &win.title,
                        RectF::new(vp.x + 12.0, vp.y + 36.0, vp.w - 24.0, 44.0),
                        12.0,
                        TextWeight::Normal,
                        white,
                        TextAlign::Left,
                        true,
                        false,
                    );
                    // Attach matching local AI provider lines if available
                    let low_name = win.app_name.to_ascii_lowercase();
                    let prov_lines = snap.ai_quota.providers.iter().find(|p| {
                        low_name.contains(&p.source_kind)
                            || (p.source_kind == "antigravity" && low_name.contains("antigravity"))
                            || (p.source_kind == "claude" && low_name.contains("claude"))
                            || (p.source_kind == "codex" && low_name.contains("codex"))
                    });
                    if let Some(p) = prov_lines {
                        for (li, line) in p.recent_lines.iter().take(3).enumerate() {
                            c.draw_text(
                                line,
                                RectF::new(vp.x + 12.0, vp.y + 84.0 + li as f32 * 20.0, vp.w - 24.0, 18.0),
                                11.0,
                                TextWeight::Normal,
                                muted,
                                TextAlign::Left,
                            );
                        }
                    } else {
                        c.draw_text(
                            "已就绪 · 点击右上「真窗」或底部输入框直接交互",
                            RectF::new(vp.x + 12.0, vp.y + 88.0, vp.w - 24.0, 20.0),
                            11.0,
                            TextWeight::Normal,
                            muted,
                            TextAlign::Left,
                        );
                    }
                }

                // Bottom Inline Quick-Reply Bar: `回复 <AppName>...` + `发送`
                let foot = RectF::new(card.x + 8.0, card.bottom() - 36.0, card.w - 16.0, 28.0);
                let send_btn = RectF::new(foot.right() - 56.0, foot.y, 56.0, foot.h);
                let inp_r = RectF::new(foot.x, foot.y, foot.w - 62.0, foot.h);
                let is_typing = input_hwnd == win.hwnd;
                c.fill_rounded_rect(inp_r, 8.0, Color::rgba(1.0, 1.0, 1.0, if is_typing { 0.11 } else { 0.06 }));
                if is_typing {
                    c.stroke_rounded_rect(inp_r, 8.0, gold.with_alpha(0.75), 1.0);
                }
                let draft = drafts.get(&win.hwnd).map(|s| s.as_str()).unwrap_or("");
                let display_txt = if draft.is_empty() && !is_typing {
                    format!("回复 {}...", win.app_name)
                } else if is_typing {
                    format!("{draft}▏")
                } else {
                    draft.to_string()
                };
                c.draw_text(
                    &display_txt,
                    inp_r.inset(10.0, 0.0),
                    11.5,
                    TextWeight::Normal,
                    if draft.is_empty() && !is_typing { muted.with_alpha(0.65) } else { white },
                    TextAlign::Left,
                );
                hits.push((inp_r, CockpitHit::CardInputFocus(win.hwnd)));

                let hov_send = hover_pos.is_some_and(|(px, py)| send_btn.contains(px, py));
                c.fill_rounded_rect(
                    send_btn,
                    8.0,
                    if !draft.is_empty() {
                        gold
                    } else if hov_send {
                        Color::rgba(1.0, 1.0, 1.0, 0.16)
                    } else {
                        Color::rgba(1.0, 1.0, 1.0, 0.08)
                    },
                );
                c.draw_text(
                    "✈ 发送",
                    send_btn,
                    11.0,
                    TextWeight::SemiBold,
                    if !draft.is_empty() { Color::rgb_u8(20, 18, 12, 1.0) } else { muted },
                    TextAlign::Center,
                );
                hits.push((send_btn, CockpitHit::CardSendReply(win.hwnd)));
            }
        });

        if !thumb_slots.is_empty() {
            self.dwm_thumbs.sync_slots_ex(self.win.hwnd_isize(), &thumb_slots);
        } else {
            self.dwm_thumbs.clear();
        }

        self.hits = hits;
        self.card_viewports = card_viewports;
        self.dirty = false;
    }
}

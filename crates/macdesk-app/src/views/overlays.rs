use crate::actions::AppAction;
use macdesk_core::config::MacDeskConfig;
use macdesk_core::state::{AppCatalogItem, AppSnapshot};
use macdesk_gfx::canvas::{GlassCanvas, RectF};
use macdesk_gfx::device::{GpuDevice, TextAlign, TextWeight};
use macdesk_gfx::surface::{ComposedWindow, MouseButton, WindowEvent, WindowSpec};
use macdesk_gfx::theme::{Color, Theme};
use std::path::Path;
use std::time::{Duration, Instant};

#[derive(Debug, Clone, PartialEq)]
pub enum ActiveOverlay {
    None,
    Launchpad,
    Switcher { selected_idx: usize },
    ColorPicker,
    Osd { label: String, pct: u8, muted: bool, expires_at: Instant },
}

#[derive(Clone)]
enum OverlayHitKind {
    ActionAndClose(AppAction),
    ActionKeepOpen(AppAction),
    ClearSearch,
    PrevPage,
    NextPage,
    JumpPage(usize),
    Close,
}

struct Hit {
    rect: RectF,
    kind: OverlayHitKind,
}

/// Hosts floating efficiency overlays lazily (0 VRAM when hidden!):
/// - Floating Liquid-Glass Launchpad sitting cleanly ABOVE the Dock (live search, `+` app picker, `< 1/N >` pagination!)
/// - App Switcher (Alt+` centered glass deck)
/// - 9x9 Magnifier Screen Color Picker (click to copy #RRGGBB)
/// - Standalone Volume/Brightness OSD
pub struct OverlayHost {
    pub win: ComposedWindow,
    pub active: ActiveOverlay,
    pub opened_at: Option<Instant>,
    needs_front: bool,
    screen_w: i32,
    screen_h: i32,
    search_query: String,
    page: usize,
    total_pages: usize,
    status_toast: Option<(String, Instant)>,
    hits: Vec<Hit>,
    right_hits: Vec<(RectF, String, String)>, // (rect, path, app_name)
    hover_pos: Option<(f32, f32)>,
    last_hover_idx: Option<usize>,
    requested_icons: std::collections::HashSet<String>,
    pub dirty: bool,
}

impl OverlayHost {
    const LP_COLS: usize = 6;
    const LP_ROWS: usize = 4;
    const LP_PER_PAGE: usize = Self::LP_COLS * Self::LP_ROWS;

    pub fn new(screen_w: i32, screen_h: i32) -> anyhow::Result<Self> {
        let win = ComposedWindow::new(
            "MacDesk Overlay",
            WindowSpec {
                x: 0,
                y: 0,
                width: 720,
                height: 468,
                topmost: true,
                no_activate: false,
                accept_drops: false,
                desktop_layer: false,
            },
        )?;
        Ok(Self {
            win,
            active: ActiveOverlay::None,
            opened_at: None,
            needs_front: false,
            screen_w,
            screen_h,
            search_query: String::new(),
            page: 0,
            total_pages: 1,
            status_toast: None,
            hits: Vec::new(),
            right_hits: Vec::new(),
            hover_pos: None,
            last_hover_idx: None,
            requested_icons: std::collections::HashSet::new(),
            dirty: false,
        })
    }

    pub fn open(&mut self, next: ActiveOverlay) {
        self.search_query.clear();
        self.page = 0;
        self.status_toast = None;
        self.hover_pos = None;
        self.last_hover_idx = None;
        self.opened_at = Some(Instant::now());
        self.needs_front = !matches!(next, ActiveOverlay::Osd { .. });
        self.active = next;
        self.dirty = true;
    }

    pub fn close(&mut self) {
        self.active = ActiveOverlay::None;
        self.opened_at = None;
        self.needs_front = false;
        self.status_toast = None;
        self.hover_pos = None;
        self.last_hover_idx = None;
        self.win.hide_and_release();
        self.dirty = false;
    }

    pub fn update_screen_metrics(&mut self, screen_w: i32, screen_h: i32) {
        self.win.refresh_dpi_scale();
        self.screen_w = screen_w;
        self.screen_h = screen_h;
        if self.active != ActiveOverlay::None {
            self.dirty = true;
        }
    }

    pub fn contains_screen_point(&self, gx_phys: i32, gy_phys: i32) -> bool {
        if self.active == ActiveOverlay::None {
            return false;
        }
        let scale = self.win.dpi_scale.max(0.5);
        let pw = (self.win.width as f32 * scale).round() as i32;
        let ph = (self.win.height as f32 * scale).round() as i32;
        gx_phys >= self.win.x
            && gx_phys <= self.win.x + pw
            && gy_phys >= self.win.y
            && gy_phys <= self.win.y + ph
    }

    pub fn tick(&mut self) -> bool {
        if let Some((_, exp)) = &self.status_toast {
            if Instant::now() >= *exp {
                self.status_toast = None;
                self.dirty = true;
            }
        }
        match &self.active {
            ActiveOverlay::Osd { expires_at, .. } => {
                if Instant::now() >= *expires_at {
                    self.close();
                }
                false
            }
            ActiveOverlay::ColorPicker => {
                self.dirty = true;
                true
            }
            _ => false,
        }
    }

    fn filter_catalog<'a>(&self, snap: &'a AppSnapshot) -> Vec<&'a AppCatalogItem> {
        let q = self.search_query.trim().to_ascii_lowercase();
        if q.is_empty() {
            return snap.catalog.iter().collect();
        }
        snap.catalog
            .iter()
            .filter(|a| {
                if a.name.to_ascii_lowercase().contains(&q) {
                    return true;
                }
                Path::new(&a.path)
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .is_some_and(|stem| stem.to_ascii_lowercase().contains(&q))
            })
            .collect()
    }

    pub fn handle_events(&mut self, snap: &AppSnapshot, actions: &mut Vec<AppAction>) {
        for ev in self.win.drain_events() {
            match ev {
                WindowEvent::KeyDown { vk: 0x1B } => {
                    if matches!(self.active, ActiveOverlay::Launchpad) && !self.search_query.is_empty() {
                        self.search_query.clear();
                        self.page = 0;
                        self.dirty = true;
                    } else {
                        self.close();
                    }
                }
                WindowEvent::KeyDown { vk: 0x08 } => {
                    if matches!(self.active, ActiveOverlay::Launchpad) {
                        self.search_query.pop();
                        self.page = 0;
                        self.dirty = true;
                    }
                }
                WindowEvent::KeyDown { vk: 0x0D } => {
                    if matches!(self.active, ActiveOverlay::Launchpad) {
                        let filtered = self.filter_catalog(snap);
                        if let Some(first) = filtered.first() {
                            actions.push(AppAction::LaunchPath(first.path.clone()));
                            self.close();
                        }
                    } else if let ActiveOverlay::Switcher { selected_idx } = self.active {
                        if let Some(w) = snap.windows.get(selected_idx) {
                            actions.push(AppAction::FocusWindow(w.hwnd));
                        }
                        self.close();
                    }
                }
                WindowEvent::KeyDown { vk: 0x25 } => {
                    if matches!(self.active, ActiveOverlay::Launchpad) && self.page > 0 {
                        self.page -= 1;
                        self.dirty = true;
                    } else if let ActiveOverlay::Switcher { selected_idx } = &mut self.active {
                        if !snap.windows.is_empty() {
                            *selected_idx = (*selected_idx + snap.windows.len() - 1) % snap.windows.len();
                            self.dirty = true;
                        }
                    }
                }
                WindowEvent::KeyDown { vk: 0x27 } => {
                    if matches!(self.active, ActiveOverlay::Launchpad) {
                        if self.page + 1 < self.total_pages {
                            self.page += 1;
                            self.dirty = true;
                        }
                    } else if let ActiveOverlay::Switcher { selected_idx } = &mut self.active {
                        if !snap.windows.is_empty() {
                            *selected_idx = (*selected_idx + 1) % snap.windows.len();
                            self.dirty = true;
                        }
                    }
                }
                WindowEvent::Wheel { delta, .. } => {
                    if matches!(self.active, ActiveOverlay::Launchpad) && self.total_pages > 1 {
                        if delta < 0 && self.page + 1 < self.total_pages {
                            self.page += 1;
                            self.dirty = true;
                        } else if delta > 0 && self.page > 0 {
                            self.page -= 1;
                            self.dirty = true;
                        }
                    }
                }
                WindowEvent::Char { ch } => {
                    if matches!(self.active, ActiveOverlay::Launchpad) && !ch.is_control() {
                        if self.search_query.chars().count() < 32 {
                            self.search_query.push(ch);
                            self.page = 0;
                            self.dirty = true;
                        }
                    }
                }
                WindowEvent::PointerMove { x, y } => {
                    self.hover_pos = Some((x, y));
                    if matches!(self.active, ActiveOverlay::ColorPicker) {
                        self.dirty = true;
                    } else {
                        let next = self.hits.iter().position(|h| h.rect.contains(x, y));
                        if next != self.last_hover_idx {
                            self.last_hover_idx = next;
                            self.dirty = true;
                        }
                    }
                }
                WindowEvent::PointerLeave => {
                    self.hover_pos = None;
                    if self.last_hover_idx.take().is_some() {
                        self.dirty = true;
                    }
                }
                WindowEvent::PointerDown {
                    x,
                    y,
                    button: MouseButton::Left,
                } => {
                    if matches!(self.active, ActiveOverlay::ColorPicker) {
                        let (gx, gy) = macdesk_win32::windows::get_cursor_pos();
                        let (r, g, b) = macdesk_win32::windows::get_pixel_rgb(gx, gy);
                        let hex = format!("#{r:02X}{g:02X}{b:02X}");
                        actions.push(AppAction::CopyText(hex));
                        self.close();
                        continue;
                    }
                    if let Some(hit) = self.hits.iter().find(|h| h.rect.contains(x, y)).map(|h| h.kind.clone()) {
                        match hit {
                            OverlayHitKind::ActionAndClose(act) => {
                                actions.push(act);
                                self.close();
                            }
                            OverlayHitKind::ActionKeepOpen(act) => {
                                actions.push(act);
                                self.dirty = true;
                            }
                            OverlayHitKind::ClearSearch => {
                                self.search_query.clear();
                                self.page = 0;
                                self.dirty = true;
                            }
                            OverlayHitKind::PrevPage => {
                                if self.page > 0 {
                                    self.page -= 1;
                                    self.dirty = true;
                                }
                            }
                            OverlayHitKind::NextPage => {
                                if self.page + 1 < self.total_pages {
                                    self.page += 1;
                                    self.dirty = true;
                                }
                            }
                            OverlayHitKind::JumpPage(p) => {
                                if p < self.total_pages && p != self.page {
                                    self.page = p;
                                    self.dirty = true;
                                }
                            }
                            OverlayHitKind::Close => self.close(),
                        }
                    } else if matches!(self.active, ActiveOverlay::Switcher { .. }) {
                        self.close();
                    }
                }
                WindowEvent::PointerDown {
                    x,
                    y,
                    button: MouseButton::Right,
                } => {
                    if matches!(self.active, ActiveOverlay::Launchpad) {
                        if let Some((_, path, name)) =
                            self.right_hits.iter().find(|(r, _, _)| r.contains(x, y)).cloned()
                        {
                            actions.push(AppAction::PinFileToDock(path));
                            self.status_toast = Some((
                                format!("已固定「{name}」到程序坞"),
                                Instant::now() + Duration::from_millis(1700),
                            ));
                            self.dirty = true;
                            continue;
                        }
                    }
                    self.close();
                }
                _ => {}
            }
        }
    }

    pub fn render(
        &mut self,
        gpu: &GpuDevice,
        _cfg: &MacDeskConfig,
        snap: &AppSnapshot,
        theme: &Theme,
        actions: &mut Vec<AppAction>,
    ) {
        if self.active == ActiveOverlay::None {
            self.win.hide_and_release();
            self.dirty = false;
            return;
        }

        let scale = self.win.dpi_scale.max(0.5);
        let log_screen_w = (self.screen_w as f32 / scale).round();
        let log_screen_h = (self.screen_h as f32 / scale).round();

        let (x, y, w, h) = match &self.active {
            ActiveOverlay::None => return,
            ActiveOverlay::Launchpad => {
                // Sleek, compact macOS floating glass Launchpad cleanly centered above the Dock
                // (DPI-aware so it NEVER bloats or overflows on 125%/150% displays!)
                let max_w = (log_screen_w * 0.56).clamp(560.0, 748.0);
                let max_h = (log_screen_h - 168.0).clamp(396.0, 476.0);
                let lw = max_w.round() as i32;
                let lh = max_h.round() as i32;
                let pw = (lw as f32 * scale).round() as i32;
                let ph = (lh as f32 * scale).round() as i32;
                let px = (self.screen_w - pw) / 2;
                let bottom_gap = (88.0 * scale).round() as i32;
                let py = (self.screen_h - ph - bottom_gap).max((44.0 * scale).round() as i32);
                (px, py, lw, lh)
            }
            ActiveOverlay::Switcher { .. } => {
                let sw = (snap.windows.len().clamp(1, 8) as i32 * 102 + 40)
                    .min((log_screen_w as i32 - 80).max(240));
                let sh = 142;
                let pw = (sw as f32 * scale).round() as i32;
                let ph = (sh as f32 * scale).round() as i32;
                ((self.screen_w - pw) / 2, (self.screen_h - ph) / 2, sw, sh)
            }
            ActiveOverlay::ColorPicker => {
                let (gx, gy) = macdesk_win32::windows::get_cursor_pos();
                let lw = 176;
                let lh = 204;
                let pw = (lw as f32 * scale).round() as i32;
                let ph = (lh as f32 * scale).round() as i32;
                let px = if gx + pw + 24 > self.screen_w { gx - pw - 18 } else { gx + 20 };
                let py = if gy + ph + 24 > self.screen_h { gy - ph - 18 } else { gy + 20 };
                (px, py, lw, lh)
            }
            ActiveOverlay::Osd { .. } => {
                let ow = 212;
                let oh = 146;
                let pw = (ow as f32 * scale).round() as i32;
                let py = self.screen_h - (228.0 * scale).round() as i32;
                ((self.screen_w - pw) / 2, py.max(48), ow, oh)
            }
        };

        self.win.set_bounds(x, y, w, h);
        self.win.set_click_through(matches!(self.active, ActiveOverlay::Osd { .. }));
        if self.needs_front {
            self.needs_front = false;
            self.win.bring_to_front();
        } else {
            self.win.show();
        }

        // Precompute filtered & paginated Launchpad apps + request missing icons lazily
        let mut lp_page_items: Vec<AppCatalogItem> = Vec::new();
        if matches!(self.active, ActiveOverlay::Launchpad) {
            let filtered = self.filter_catalog(snap);
            let total_pages = filtered.len().div_ceil(Self::LP_PER_PAGE).max(1);
            self.total_pages = total_pages;
            if self.page >= total_pages {
                self.page = total_pages - 1;
            }
            let start = self.page * Self::LP_PER_PAGE;
            let end = (start + Self::LP_PER_PAGE).min(filtered.len());
            let mut missing = Vec::new();
            for app in &filtered[start..end] {
                if !app.icon_key.is_empty()
                    && gpu.get_cached_bitmap(&app.icon_key).is_none()
                    && self.requested_icons.insert(app.icon_key.clone())
                {
                    missing.push(app.icon_key.clone());
                }
                lp_page_items.push((*app).clone());
            }
            if !missing.is_empty() {
                actions.push(AppAction::RequestCatalogIcons(missing));
            }
        }

        let active_clone = self.active.clone();
        let search_display = self.search_query.clone();
        let hover_pos = self.hover_pos;
        let cur_page = self.page;
        let total_pages = self.total_pages;
        let toast = self.status_toast.as_ref().map(|(s, _)| s.clone());
        let mut hits = Vec::new();
        let mut right_hits = Vec::new();

        let _ = self.win.render(gpu, |c: &mut GlassCanvas<'_>| match &active_clone {
            ActiveOverlay::None => {}
            ActiveOverlay::Launchpad => {
                let panel = RectF::new(8.0, 8.0, w as f32 - 16.0, h as f32 - 16.0);
                // Refined theme-adaptive Liquid-Glass floating Launchpad card
                c.draw_liquid_glass(panel, 24.0, theme, true);

                let fg = theme.text;
                let muted = theme.text_muted;
                let chip_bg = if theme.dark {
                    Color::rgba(1.0, 1.0, 1.0, 0.10)
                } else {
                    Color::rgba(0.08, 0.12, 0.22, 0.06)
                };
                let chip_rim = if theme.dark {
                    Color::rgba(1.0, 1.0, 1.0, 0.20)
                } else {
                    Color::rgba(0.08, 0.12, 0.22, 0.12)
                };

                // Sleek Centered Search Pill + compact '+' add button
                let sb_w = 290.0f32.min(panel.w - 136.0);
                let sb_h = 32.0f32;
                let sb_x = panel.cx() - sb_w * 0.5 - 16.0;
                let sb_y = panel.y + 16.0;
                let sb = RectF::new(sb_x, sb_y, sb_w, sb_h);
                c.fill_rounded_rect(sb, 16.0, chip_bg);
                c.stroke_rounded_rect(
                    sb,
                    16.0,
                    if !search_display.is_empty() {
                        theme.accent.with_alpha(0.65)
                    } else {
                        chip_rim
                    },
                    1.0,
                );

                // Vector magnifying glass icon inside search pill
                let gx = sb.x + 17.0;
                let gy = sb.cy() - 1.0;
                c.stroke_circle(gx, gy, 4.6, muted, 1.4);
                c.draw_line(gx + 3.4, gy + 3.4, gx + 6.4, gy + 6.4, muted, 1.5);

                if search_display.is_empty() {
                    c.draw_text_ex(
                        "搜索应用（直接键入，Enter 启动）",
                        RectF::new(sb.x + 31.0, sb.y, sb.w - 48.0, sb.h),
                        12.0,
                        TextWeight::Normal,
                        muted,
                        TextAlign::Left,
                        false,
                        true,
                    );
                } else {
                    c.draw_text_ex(
                        &format!("{search_display}|"),
                        RectF::new(sb.x + 31.0, sb.y, sb.w - 60.0, sb.h),
                        12.4,
                        TextWeight::Medium,
                        fg,
                        TextAlign::Left,
                        false,
                        true,
                    );
                    let clr_r = RectF::new(sb.right() - 25.0, sb.cy() - 9.0, 18.0, 18.0);
                    let hov_clr = hover_pos.is_some_and(|(hx, hy)| clr_r.contains(hx, hy));
                    c.fill_circle(
                        clr_r.cx(),
                        clr_r.cy(),
                        8.0,
                        if hov_clr {
                            theme.accent.with_alpha(0.32)
                        } else {
                            chip_bg
                        },
                    );
                    c.draw_text("×", clr_r, 11.5, TextWeight::Bold, fg, TextAlign::Center);
                    hits.push(Hit {
                        rect: clr_r.inset(-3.0, -3.0),
                        kind: OverlayHitKind::ClearSearch,
                    });
                }

                // Compact '+' button beside search pill (Pin local app)
                let plus_r = RectF::new(sb.right() + 10.0, sb.y + 1.0, 30.0, 30.0);
                let hov_plus = hover_pos.is_some_and(|(hx, hy)| plus_r.contains(hx, hy));
                c.fill_circle(
                    plus_r.cx(),
                    plus_r.cy(),
                    15.0,
                    if hov_plus {
                        theme.accent.with_alpha(0.24)
                    } else {
                        chip_bg
                    },
                );
                c.stroke_circle(plus_r.cx(), plus_r.cy(), 15.0, chip_rim, 1.0);
                c.draw_text("+", plus_r, 16.5, TextWeight::Normal, fg, TextAlign::Center);
                hits.push(Hit {
                    rect: plus_r,
                    kind: OverlayHitKind::ActionKeepOpen(AppAction::PickCustomAppForDock),
                });

                // Subtle top-right close button '×'
                let cls_r = RectF::new(panel.right() - 38.0, panel.y + 18.0, 24.0, 24.0);
                let hov_cls = hover_pos.is_some_and(|(hx, hy)| cls_r.contains(hx, hy));
                c.fill_circle(
                    cls_r.cx(),
                    cls_r.cy(),
                    12.0,
                    if hov_cls { theme.danger } else { chip_bg },
                );
                c.draw_text(
                    "×",
                    cls_r,
                    13.5,
                    TextWeight::Medium,
                    if hov_cls { Color::rgba(1.0, 1.0, 1.0, 0.98) } else { muted },
                    TextAlign::Center,
                );
                hits.push(Hit {
                    rect: cls_r.inset(-3.0, -3.0),
                    kind: OverlayHitKind::Close,
                });

                // 6x4 Compact Crisp App Grid (24 apps/page, refined 46px icons!)
                let grid_x = panel.x + 22.0;
                let grid_y = sb.bottom() + 14.0;
                let grid_w = panel.w - 44.0;
                let grid_h = (panel.bottom() - 42.0 - grid_y).max(160.0);
                let cell_w = grid_w / Self::LP_COLS as f32;
                let cell_h = (grid_h / Self::LP_ROWS as f32).min(92.0);

                if lp_page_items.is_empty() {
                    c.draw_text(
                        "未找到匹配的应用",
                        RectF::new(panel.x, grid_y + grid_h * 0.36, panel.w, 28.0),
                        13.5,
                        TextWeight::Medium,
                        muted,
                        TextAlign::Center,
                    );
                } else {
                    for (idx, app) in lp_page_items.iter().enumerate() {
                        let r = idx / Self::LP_COLS;
                        let col = idx % Self::LP_COLS;
                        let cell = RectF::new(
                            grid_x + col as f32 * cell_w + 3.0,
                            grid_y + r as f32 * cell_h + 2.0,
                            cell_w - 6.0,
                            cell_h - 4.0,
                        );
                        let hov = hover_pos.is_some_and(|(hx, hy)| cell.contains(hx, hy));
                        if hov {
                            c.fill_rounded_rect(
                                cell,
                                14.0,
                                if theme.dark {
                                    Color::rgba(1.0, 1.0, 1.0, 0.12)
                                } else {
                                    theme.accent.with_alpha(0.11)
                                },
                            );
                            c.stroke_rounded_rect(
                                cell,
                                14.0,
                                if theme.dark {
                                    Color::rgba(1.0, 1.0, 1.0, 0.22)
                                } else {
                                    theme.accent.with_alpha(0.28)
                                },
                                0.9,
                            );
                        }
                        let base_icon = (cell_h - 38.0).clamp(40.0, 46.0);
                        let icon_sz = if hov { base_icon + 3.0 } else { base_icon };
                        let icon_r = RectF::new(
                            cell.cx() - icon_sz * 0.5,
                            cell.y + 8.0 - if hov { 1.5 } else { 0.0 },
                            icon_sz,
                            icon_sz,
                        );
                        // Subtle drop shadow under each icon for floating macOS polish
                        c.fill_rounded_rect(
                            RectF::new(icon_r.x + 2.0, icon_r.y + 4.0, icon_r.w - 4.0, icon_r.h - 2.0),
                            11.0,
                            Color::rgba(0.0, 0.0, 0.0, if theme.dark { 0.26 } else { 0.10 }),
                        );
                        if let Some(bmp) = gpu.get_cached_bitmap(&app.icon_key) {
                            c.draw_bitmap(&bmp, icon_r, 1.0);
                        } else {
                            // Subtle monochrome placeholder shimmer while background thread delivers crisp icon
                            c.fill_gradient_rounded_rect(
                                icon_r,
                                11.0,
                                theme.accent.with_alpha(0.82),
                                theme.purple.with_alpha(0.76),
                            );
                            let ch = app
                                .name
                                .chars()
                                .next()
                                .unwrap_or('A')
                                .to_uppercase()
                                .to_string();
                            c.draw_text(
                                &ch,
                                icon_r,
                                19.0,
                                TextWeight::SemiBold,
                                Color::rgba(1.0, 1.0, 1.0, 0.95),
                                TextAlign::Center,
                            );
                        }
                        c.draw_text_ex(
                            &app.name,
                            RectF::new(cell.x + 3.0, icon_r.bottom() + 5.0, cell.w - 6.0, 20.0),
                            11.0,
                            if hov { TextWeight::SemiBold } else { TextWeight::Medium },
                            fg,
                            TextAlign::Center,
                            false,
                            true,
                        );
                        hits.push(Hit {
                            rect: cell,
                            kind: OverlayHitKind::ActionAndClose(AppAction::LaunchPath(app.path.clone())),
                        });
                        right_hits.push((cell, app.path.clone(), app.name.clone()));
                    }
                }

                // Bottom macOS-Style Clickable Page Dots + Arrows
                let pag_y = panel.bottom() - 32.0;
                let dot_count = total_pages.min(10);
                let dot_gap = 13.0f32;
                let dots_w = if dot_count > 1 {
                    (dot_count as f32 - 1.0) * dot_gap + 16.0
                } else {
                    16.0
                };
                let dots_x0 = panel.cx() - dots_w * 0.5;

                if total_pages > 1 {
                    let prev_r = RectF::new(dots_x0 - 34.0, pag_y, 24.0, 22.0);
                    let next_r = RectF::new(dots_x0 + dots_w + 10.0, pag_y, 24.0, 22.0);
                    let hov_prev = hover_pos.is_some_and(|(hx, hy)| prev_r.contains(hx, hy));
                    let hov_next = hover_pos.is_some_and(|(hx, hy)| next_r.contains(hx, hy));
                    if hov_prev && cur_page > 0 {
                        c.fill_rounded_rect(prev_r, 11.0, chip_bg);
                    }
                    if hov_next && cur_page + 1 < total_pages {
                        c.fill_rounded_rect(next_r, 11.0, chip_bg);
                    }
                    c.draw_text(
                        "‹",
                        prev_r,
                        15.0,
                        TextWeight::SemiBold,
                        if cur_page > 0 { fg } else { muted.with_alpha(0.32) },
                        TextAlign::Center,
                    );
                    c.draw_text(
                        "›",
                        next_r,
                        15.0,
                        TextWeight::SemiBold,
                        if cur_page + 1 < total_pages { fg } else { muted.with_alpha(0.32) },
                        TextAlign::Center,
                    );
                    hits.push(Hit { rect: prev_r, kind: OverlayHitKind::PrevPage });
                    hits.push(Hit { rect: next_r, kind: OverlayHitKind::NextPage });

                    for p in 0..dot_count {
                        let dcx = dots_x0 + 8.0 + p as f32 * dot_gap;
                        let dcy = pag_y + 11.0;
                        let active_dot = p == cur_page;
                        if active_dot {
                            c.fill_rounded_rect(
                                RectF::new(dcx - 7.0, dcy - 3.0, 14.0, 6.0),
                                3.0,
                                theme.accent,
                            );
                        } else {
                            c.fill_circle(dcx, dcy, 3.0, muted.with_alpha(0.42));
                        }
                        hits.push(Hit {
                            rect: RectF::new(dcx - 6.0, pag_y, 12.0, 22.0),
                            kind: OverlayHitKind::JumpPage(p),
                        });
                    }
                }

                // Bottom-right status toast or clean hint
                if let Some(msg) = &toast {
                    let tr = RectF::new(panel.right() - 196.0, pag_y, 180.0, 22.0);
                    c.fill_rounded_rect(tr, 11.0, theme.success.with_alpha(0.90));
                    c.draw_text(
                        msg,
                        tr,
                        10.5,
                        TextWeight::SemiBold,
                        Color::rgba(1.0, 1.0, 1.0, 0.98),
                        TextAlign::Center,
                    );
                } else {
                    c.draw_text(
                        "右键固定到程序坞 | 滚轮翻页",
                        RectF::new(panel.right() - 192.0, pag_y, 174.0, 22.0),
                        10.0,
                        TextWeight::Normal,
                        muted.with_alpha(0.58),
                        TextAlign::Right,
                    );
                }
            }
            ActiveOverlay::Switcher { selected_idx } => {
                let panel = RectF::new(6.0, 6.0, w as f32 - 12.0, h as f32 - 12.0);
                c.draw_liquid_glass(panel, 22.0, theme, true);
                for (idx, win) in snap.windows.iter().take(8).enumerate() {
                    let card = RectF::new(22.0 + idx as f32 * 106.0, 20.0, 96.0, 108.0);
                    let sel = idx == *selected_idx;
                    if sel {
                        c.fill_rounded_rect(card, 14.0, theme.accent.with_alpha(0.28));
                        c.stroke_rounded_rect(card, 14.0, theme.accent, 1.5);
                    }
                    let ir = RectF::new(card.cx() - 26.0, card.y + 12.0, 52.0, 52.0);
                    if let Some(bmp) = gpu.get_cached_bitmap(&win.exe_path) {
                        c.draw_bitmap(&bmp, ir, 1.0);
                    } else {
                        c.fill_rounded_rect(ir, 12.0, theme.accent);
                    }
                    c.draw_text_ex(
                        &win.app_name,
                        RectF::new(card.x + 4.0, ir.bottom() + 8.0, card.w - 8.0, 22.0),
                        11.5,
                        TextWeight::Medium,
                        theme.text,
                        TextAlign::Center,
                        false,
                        true,
                    );
                    hits.push(Hit {
                        rect: card,
                        kind: OverlayHitKind::ActionAndClose(AppAction::FocusWindow(win.hwnd)),
                    });
                }
            }
            ActiveOverlay::ColorPicker => {
                let (gx, gy) = macdesk_win32::windows::get_cursor_pos();
                let grid = macdesk_win32::windows::sample_screen_grid_9x9(gx, gy);
                let center = grid[40];
                let hex = format!("#{:02X}{:02X}{:02X}", center.0, center.1, center.2);

                let panel = RectF::new(4.0, 4.0, w as f32 - 8.0, h as f32 - 8.0);
                c.draw_liquid_glass(panel, 18.0, theme, true);

                let cell_sz = 16.0;
                let ox = (w as f32 - cell_sz * 9.0) * 0.5;
                let oy = 14.0;
                for row in 0..9 {
                    for col in 0..9 {
                        let (r, g, b) = grid[row * 9 + col];
                        let rc = RectF::new(
                            ox + col as f32 * cell_sz,
                            oy + row as f32 * cell_sz,
                            cell_sz,
                            cell_sz,
                        );
                        c.fill_rect(rc, Color::rgb_u8(r, g, b, 1.0));
                        if row == 4 && col == 4 {
                            c.stroke_rounded_rect(rc, 2.0, Color::rgba(1.0, 1.0, 1.0, 0.96), 2.0);
                        }
                    }
                }
                c.fill_circle(24.0, h as f32 - 24.0, 8.0, Color::rgb_u8(center.0, center.1, center.2, 1.0));
                c.draw_text(
                    &format!("{hex}  点击复制"),
                    RectF::new(38.0, h as f32 - 36.0, w as f32 - 46.0, 24.0),
                    12.0,
                    TextWeight::Bold,
                    theme.text,
                    TextAlign::Left,
                );
            }
            ActiveOverlay::Osd { label, pct, muted, .. } => {
                let panel = RectF::new(6.0, 6.0, w as f32 - 12.0, h as f32 - 12.0);
                c.draw_liquid_glass(panel, 24.0, theme, true);
                let icon_txt = if *muted { "🔇" } else if label == "亮度" { "☀" } else { "🔊" };
                c.draw_text(icon_txt, RectF::new(0.0, 22.0, w as f32, 46.0), 34.0, TextWeight::Bold, theme.text, TextAlign::Center);
                c.draw_text(
                    &format!("{label}  {}%", if *muted { 0 } else { *pct }),
                    RectF::new(0.0, 76.0, w as f32, 24.0),
                    14.0,
                    TextWeight::SemiBold,
                    theme.text,
                    TextAlign::Center,
                );
                let bar = RectF::new(28.0, 112.0, w as f32 - 56.0, 8.0);
                c.fill_rounded_rect(bar, 4.0, theme.slider_track);
                let fill_w = bar.w * (if *muted { 0.0 } else { *pct as f32 / 100.0 });
                c.fill_rounded_rect(
                    RectF::new(bar.x, bar.y, fill_w.max(4.0), bar.h),
                    4.0,
                    if *muted { theme.danger } else { theme.accent },
                );
            }
        });

        self.hits = hits;
        self.right_hits = right_hits;
        self.dirty = false;
    }
}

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
    Notice { title: String, subtitle: String, expires_at: Instant },
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum CatInputMode {
    None,
    Creating,
    Renaming { id: String },
}

#[derive(Clone)]
struct LaunchpadAppMenu {
    x: f32,
    y: f32,
    rect: RectF,
    app_path: String,
    app_name: String,
}

#[derive(Clone)]
enum OverlayHitKind {
    ActionAndClose(AppAction),
    ActionKeepOpen(AppAction),
    ClearSearch,
    PrevPage,
    NextPage,
    JumpPage(usize),
    SelectCategory(Option<String>),
    StartCreateCategory,
    ConfirmCategoryInput,
    CancelCategoryInput,
    DeleteCategory { id: String, name: String },
    MenuPinToDock { path: String, name: String },
    MenuToggleAppCategory {
        cat_id: String,
        cat_name: String,
        app_path: String,
        app_name: String,
        currently_in: bool,
    },
    MenuStartCreateCategory,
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
    active_category_id: Option<String>,
    cat_input_mode: CatInputMode,
    cat_input_buf: String,
    app_ctx_menu: Option<LaunchpadAppMenu>,
    page: usize,
    total_pages: usize,
    status_toast: Option<(String, Instant)>,
    hits: Vec<Hit>,
    right_hits: Vec<(RectF, String, String)>, // (rect, path, app_name)
    cat_right_hits: Vec<(RectF, String, String)>, // (rect, cat_id, cat_name)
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
            active_category_id: None,
            cat_input_mode: CatInputMode::None,
            cat_input_buf: String::new(),
            app_ctx_menu: None,
            page: 0,
            total_pages: 1,
            status_toast: None,
            hits: Vec::new(),
            right_hits: Vec::new(),
            cat_right_hits: Vec::new(),
            hover_pos: None,
            last_hover_idx: None,
            requested_icons: std::collections::HashSet::new(),
            dirty: false,
        })
    }

    pub fn open(&mut self, next: ActiveOverlay) {
        self.search_query.clear();
        self.cat_input_mode = CatInputMode::None;
        self.cat_input_buf.clear();
        self.app_ctx_menu = None;
        self.page = 0;
        self.status_toast = None;
        self.hover_pos = None;
        self.last_hover_idx = None;
        self.opened_at = Some(Instant::now());
        self.needs_front = !matches!(next, ActiveOverlay::Osd { .. } | ActiveOverlay::Notice { .. });
        self.active = next;
        self.dirty = true;
    }

    pub fn close(&mut self) {
        self.active = ActiveOverlay::None;
        self.opened_at = None;
        self.needs_front = false;
        self.cat_input_mode = CatInputMode::None;
        self.cat_input_buf.clear();
        self.app_ctx_menu = None;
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
            ActiveOverlay::Osd { expires_at, .. } | ActiveOverlay::Notice { expires_at, .. } => {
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

    fn filter_catalog<'a>(&self, cfg: &MacDeskConfig, snap: &'a AppSnapshot) -> Vec<&'a AppCatalogItem> {
        let active_cat = self
            .active_category_id
            .as_deref()
            .and_then(|cid| cfg.launchpad.categories.iter().find(|c| c.id == cid));
        let q = self.search_query.trim().to_ascii_lowercase();
        snap.catalog
            .iter()
            .filter(|a| {
                if let Some(cat) = active_cat {
                    if !cat.app_paths.iter().any(|p| p.eq_ignore_ascii_case(&a.path)) {
                        return false;
                    }
                }
                if q.is_empty() {
                    return true;
                }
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

    fn commit_category_input(&mut self, actions: &mut Vec<AppAction>) {
        let name = self.cat_input_buf.trim().to_string();
        let mode = std::mem::replace(&mut self.cat_input_mode, CatInputMode::None);
        self.cat_input_buf.clear();
        if name.is_empty() {
            self.dirty = true;
            return;
        }
        match mode {
            CatInputMode::Creating => {
                actions.push(AppAction::LaunchpadCreateCategory(name.clone()));
                self.status_toast = Some((
                    format!("已创建分类「{name}」，右键应用可归类"),
                    Instant::now() + Duration::from_millis(2400),
                ));
            }
            CatInputMode::Renaming { id } => {
                actions.push(AppAction::LaunchpadRenameCategory {
                    id,
                    name: name.clone(),
                });
                self.status_toast = Some((
                    format!("已重命名为「{name}」"),
                    Instant::now() + Duration::from_millis(1800),
                ));
            }
            CatInputMode::None => {}
        }
        self.dirty = true;
    }

    pub fn handle_events(&mut self, cfg: &MacDeskConfig, snap: &AppSnapshot, actions: &mut Vec<AppAction>) {
        for ev in self.win.drain_events() {
            match ev {
                WindowEvent::Deactivated => {
                    if self.app_ctx_menu.take().is_some() {
                        self.dirty = true;
                    }
                }
                WindowEvent::KeyDown { vk: 0x1B } => {
                    if matches!(self.active, ActiveOverlay::Launchpad) {
                        if self.cat_input_mode != CatInputMode::None {
                            self.cat_input_mode = CatInputMode::None;
                            self.cat_input_buf.clear();
                            self.dirty = true;
                        } else if self.app_ctx_menu.is_some() {
                            self.app_ctx_menu = None;
                            self.dirty = true;
                        } else if !self.search_query.is_empty() {
                            self.search_query.clear();
                            self.page = 0;
                            self.dirty = true;
                        } else {
                            self.close();
                        }
                    } else {
                        self.close();
                    }
                }
                WindowEvent::KeyDown { vk: 0x08 } => {
                    if matches!(self.active, ActiveOverlay::Launchpad) {
                        if self.cat_input_mode != CatInputMode::None {
                            self.cat_input_buf.pop();
                            self.dirty = true;
                        } else {
                            self.search_query.pop();
                            self.page = 0;
                            self.dirty = true;
                        }
                    }
                }
                WindowEvent::KeyDown { vk: 0x0D } => {
                    if matches!(self.active, ActiveOverlay::Launchpad) {
                        if self.cat_input_mode != CatInputMode::None {
                            self.commit_category_input(actions);
                        } else {
                            let filtered = self.filter_catalog(cfg, snap);
                            if let Some(first) = filtered.first() {
                                actions.push(AppAction::LaunchPath(first.path.clone()));
                                self.close();
                            }
                        }
                    } else if let ActiveOverlay::Switcher { selected_idx } = self.active {
                        if let Some(w) = snap.windows.get(selected_idx) {
                            actions.push(AppAction::FocusWindow(w.hwnd));
                        }
                        self.close();
                    }
                }
                WindowEvent::KeyDown { vk: 0x25 } => {
                    if matches!(self.active, ActiveOverlay::Launchpad)
                        && self.cat_input_mode == CatInputMode::None
                        && self.page > 0
                    {
                        self.page -= 1;
                        self.app_ctx_menu = None;
                        self.dirty = true;
                    } else if let ActiveOverlay::Switcher { selected_idx } = &mut self.active {
                        if !snap.windows.is_empty() {
                            *selected_idx = (*selected_idx + snap.windows.len() - 1) % snap.windows.len();
                            self.dirty = true;
                        }
                    }
                }
                WindowEvent::KeyDown { vk: 0x27 } => {
                    if matches!(self.active, ActiveOverlay::Launchpad)
                        && self.cat_input_mode == CatInputMode::None
                    {
                        if self.page + 1 < self.total_pages {
                            self.page += 1;
                            self.app_ctx_menu = None;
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
                        self.app_ctx_menu = None;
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
                        if self.cat_input_mode != CatInputMode::None {
                            if self.cat_input_buf.chars().count() < 12 {
                                self.cat_input_buf.push(ch);
                                self.dirty = true;
                            }
                        } else if self.search_query.chars().count() < 32 {
                            self.app_ctx_menu = None;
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
                        let next = self.hits.iter().rposition(|h| h.rect.contains(x, y));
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
                    // If the in-Launchpad app context menu is open, clicks outside its rect dismiss ONLY the menu!
                    if let Some(menu) = &self.app_ctx_menu {
                        if !menu.rect.contains(x, y) {
                            self.app_ctx_menu = None;
                            self.dirty = true;
                            continue;
                        }
                    }
                    if let Some(hit) = self.hits.iter().rev().find(|h| h.rect.contains(x, y)).map(|h| h.kind.clone()) {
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
                                    self.app_ctx_menu = None;
                                    self.dirty = true;
                                }
                            }
                            OverlayHitKind::NextPage => {
                                if self.page + 1 < self.total_pages {
                                    self.page += 1;
                                    self.app_ctx_menu = None;
                                    self.dirty = true;
                                }
                            }
                            OverlayHitKind::JumpPage(p) => {
                                if p < self.total_pages && p != self.page {
                                    self.page = p;
                                    self.app_ctx_menu = None;
                                    self.dirty = true;
                                }
                            }
                            OverlayHitKind::SelectCategory(cid) => {
                                self.active_category_id = cid;
                                self.page = 0;
                                self.app_ctx_menu = None;
                                self.cat_input_mode = CatInputMode::None;
                                self.cat_input_buf.clear();
                                self.dirty = true;
                            }
                            OverlayHitKind::StartCreateCategory => {
                                self.app_ctx_menu = None;
                                if cfg.launchpad.categories.len() >= 8 {
                                    self.status_toast = Some((
                                        "最多可创建 8 个自定义分类".into(),
                                        Instant::now() + Duration::from_millis(2000),
                                    ));
                                } else {
                                    self.cat_input_mode = CatInputMode::Creating;
                                    self.cat_input_buf.clear();
                                }
                                self.dirty = true;
                            }
                            OverlayHitKind::ConfirmCategoryInput => {
                                self.commit_category_input(actions);
                            }
                            OverlayHitKind::CancelCategoryInput => {
                                self.cat_input_mode = CatInputMode::None;
                                self.cat_input_buf.clear();
                                self.dirty = true;
                            }
                            OverlayHitKind::DeleteCategory { id, name } => {
                                if self.active_category_id.as_deref() == Some(id.as_str()) {
                                    self.active_category_id = None;
                                    self.page = 0;
                                }
                                self.app_ctx_menu = None;
                                actions.push(AppAction::LaunchpadDeleteCategory(id));
                                self.status_toast = Some((
                                    format!("已删除分类「{name}」"),
                                    Instant::now() + Duration::from_millis(1800),
                                ));
                                self.dirty = true;
                            }
                            OverlayHitKind::MenuPinToDock { path, name } => {
                                actions.push(AppAction::PinFileToDock(path));
                                self.app_ctx_menu = None;
                                self.status_toast = Some((
                                    format!("已固定「{name}」到程序坞"),
                                    Instant::now() + Duration::from_millis(1700),
                                ));
                                self.dirty = true;
                            }
                            OverlayHitKind::MenuToggleAppCategory {
                                cat_id,
                                cat_name,
                                app_path,
                                app_name,
                                currently_in,
                            } => {
                                actions.push(AppAction::LaunchpadToggleAppCategory {
                                    cat_id,
                                    app_path,
                                });
                                self.status_toast = Some((
                                    if currently_in {
                                        format!("已将「{app_name}」移出「{cat_name}」")
                                    } else {
                                        format!("已将「{app_name}」归入「{cat_name}」")
                                    },
                                    Instant::now() + Duration::from_millis(1800),
                                ));
                                self.dirty = true;
                            }
                            OverlayHitKind::MenuStartCreateCategory => {
                                self.app_ctx_menu = None;
                                self.cat_input_mode = CatInputMode::Creating;
                                self.cat_input_buf.clear();
                                self.dirty = true;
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
                        // Right-clicking a custom category tab enters inline rename mode!
                        if let Some((_, cat_id, cat_name)) =
                            self.cat_right_hits.iter().find(|(r, _, _)| r.contains(x, y)).cloned()
                        {
                            self.app_ctx_menu = None;
                            self.cat_input_mode = CatInputMode::Renaming { id: cat_id };
                            self.cat_input_buf = cat_name;
                            self.dirty = true;
                            continue;
                        }
                        // Right-clicking an app opens the inline category & pin context menu!
                        if let Some((_, path, name)) =
                            self.right_hits.iter().find(|(r, _, _)| r.contains(x, y)).cloned()
                        {
                            self.cat_input_mode = CatInputMode::None;
                            self.cat_input_buf.clear();
                            self.app_ctx_menu = Some(LaunchpadAppMenu {
                                x,
                                y,
                                rect: RectF::new(x, y, 186.0, 90.0),
                                app_path: path,
                                app_name: name,
                            });
                            self.dirty = true;
                            continue;
                        }
                        if self.app_ctx_menu.is_some() {
                            self.app_ctx_menu = None;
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
        cfg: &MacDeskConfig,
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
                // (DPI-aware with room for the custom category tab strip + 6x4 app grid!)
                let max_w = (log_screen_w * 0.58).clamp(580.0, 764.0);
                let max_h = (log_screen_h - 156.0).clamp(432.0, 514.0);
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
            ActiveOverlay::Notice { .. } => {
                let nw = 410;
                let nh = 74;
                let pw = (nw as f32 * scale).round() as i32;
                let py = self.screen_h - (168.0 * scale).round() as i32;
                ((self.screen_w - pw) / 2, py.max(54), nw, nh)
            }
        };

        self.win.set_bounds(x, y, w, h);
        self.win.set_click_through(matches!(
            self.active,
            ActiveOverlay::Osd { .. } | ActiveOverlay::Notice { .. }
        ));
        if self.needs_front {
            self.needs_front = false;
            self.win.bring_to_front();
        } else {
            self.win.show();
        }

        // Validate active category still exists
        if let Some(cid) = &self.active_category_id {
            if !cfg.launchpad.categories.iter().any(|c| &c.id == cid) {
                self.active_category_id = None;
                self.page = 0;
            }
        }

        // Precompute filtered & paginated Launchpad apps + request missing icons lazily
        let mut lp_page_items: Vec<AppCatalogItem> = Vec::new();
        if matches!(self.active, ActiveOverlay::Launchpad) {
            let filtered = self.filter_catalog(cfg, snap);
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
        let active_cat_id = self.active_category_id.clone();
        let cat_input_mode = self.cat_input_mode.clone();
        let cat_input_buf = self.cat_input_buf.clone();
        let mut app_ctx_menu = self.app_ctx_menu.clone();
        let categories = cfg.launchpad.categories.clone();
        let hover_pos = self.hover_pos;
        let cur_page = self.page;
        let total_pages = self.total_pages;
        let toast = self.status_toast.as_ref().map(|(s, _)| s.clone());
        let mut hits = Vec::new();
        let mut right_hits = Vec::new();
        let mut cat_right_hits = Vec::new();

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

                // Custom Category Tab Strip (全部 + user custom tabs + "+ 分类" inline creator!)
                let tabs_y = sb.bottom() + 10.0;
                let tab_h = 26.0f32;
                let mut tab_x = panel.x + 22.0;
                let tabs_max_x = panel.right() - 22.0;

                // Helper to estimate crisp pill width for mixed CJK/ASCII category titles
                let est_text_w = |s: &str| -> f32 {
                    s.chars()
                        .map(|ch| if ch.is_ascii() { 7.0 } else { 12.2 })
                        .sum::<f32>()
                };

                // Built-in "全部" tab
                let all_active = active_cat_id.is_none();
                let all_r = RectF::new(tab_x, tabs_y, 56.0, tab_h);
                let hov_all = hover_pos.is_some_and(|(hx, hy)| all_r.contains(hx, hy));
                c.fill_rounded_rect(
                    all_r,
                    13.0,
                    if all_active {
                        theme.accent
                    } else if hov_all {
                        theme.accent.with_alpha(0.18)
                    } else {
                        chip_bg
                    },
                );
                if !all_active {
                    c.stroke_rounded_rect(all_r, 13.0, chip_rim, 0.85);
                }
                c.draw_text(
                    "全部",
                    all_r,
                    11.5,
                    if all_active { TextWeight::SemiBold } else { TextWeight::Medium },
                    if all_active { Color::rgba(1.0, 1.0, 1.0, 0.98) } else { fg },
                    TextAlign::Center,
                );
                hits.push(Hit {
                    rect: all_r,
                    kind: OverlayHitKind::SelectCategory(None),
                });
                tab_x += all_r.w + 7.0;

                // Reserve space for the inline input or "+ 分类" button on the right
                let trail_reserve = if cat_input_mode != CatInputMode::None {
                    188.0
                } else {
                    74.0
                };
                for cat in &categories {
                    let is_act = active_cat_id.as_deref() == Some(cat.id.as_str());
                    let label = if cat.app_paths.is_empty() {
                        cat.name.clone()
                    } else {
                        format!("{} ({})", cat.name, cat.app_paths.len())
                    };
                    let show_del = is_act;
                    let tw = (est_text_w(&label) + if show_del { 34.0 } else { 22.0 }).clamp(56.0, 136.0);
                    if tab_x + tw > tabs_max_x - trail_reserve {
                        break;
                    }
                    let tr = RectF::new(tab_x, tabs_y, tw, tab_h);
                    let hov = hover_pos.is_some_and(|(hx, hy)| tr.contains(hx, hy));
                    c.fill_rounded_rect(
                        tr,
                        13.0,
                        if is_act {
                            theme.accent
                        } else if hov {
                            theme.accent.with_alpha(0.18)
                        } else {
                            chip_bg
                        },
                    );
                    if !is_act {
                        c.stroke_rounded_rect(tr, 13.0, chip_rim, 0.85);
                    }
                    let text_r = if show_del {
                        RectF::new(tr.x + 8.0, tr.y, tr.w - 26.0, tr.h)
                    } else {
                        tr.inset(6.0, 0.0)
                    };
                    c.draw_text_ex(
                        &label,
                        text_r,
                        11.3,
                        if is_act { TextWeight::SemiBold } else { TextWeight::Medium },
                        if is_act { Color::rgba(1.0, 1.0, 1.0, 0.98) } else { fg },
                        if show_del { TextAlign::Left } else { TextAlign::Center },
                        false,
                        true,
                    );
                    hits.push(Hit {
                        rect: tr,
                        kind: OverlayHitKind::SelectCategory(Some(cat.id.clone())),
                    });
                    cat_right_hits.push((tr, cat.id.clone(), cat.name.clone()));
                    if show_del {
                        let del_r = RectF::new(tr.right() - 20.0, tr.cy() - 8.0, 16.0, 16.0);
                        let hov_del = hover_pos.is_some_and(|(hx, hy)| del_r.contains(hx, hy));
                        c.fill_circle(
                            del_r.cx(),
                            del_r.cy(),
                            7.5,
                            if hov_del {
                                theme.danger
                            } else {
                                Color::rgba(0.0, 0.0, 0.0, 0.22)
                            },
                        );
                        c.draw_text("×", del_r, 10.5, TextWeight::Bold, Color::rgba(1.0, 1.0, 1.0, 0.98), TextAlign::Center);
                        hits.push(Hit {
                            rect: del_r.inset(-2.0, -2.0),
                            kind: OverlayHitKind::DeleteCategory {
                                id: cat.id.clone(),
                                name: cat.name.clone(),
                            },
                        });
                    }
                    tab_x += tw + 7.0;
                }

                // Inline Category Creator / Renamer OR "+ 分类" Pill
                if cat_input_mode != CatInputMode::None {
                    let inp_w = (tabs_max_x - tab_x).clamp(146.0, 186.0);
                    let inp_r = RectF::new(tab_x, tabs_y, inp_w, tab_h);
                    c.fill_rounded_rect(inp_r, 13.0, theme.input_bg);
                    c.stroke_rounded_rect(inp_r, 13.0, theme.accent, 1.2);
                    let prompt = if cat_input_buf.is_empty() {
                        match cat_input_mode {
                            CatInputMode::Renaming { .. } => "输入新名称...".to_string(),
                            _ => "输入分类名...".to_string(),
                        }
                    } else {
                        format!("{cat_input_buf}|")
                    };
                    c.draw_text_ex(
                        &prompt,
                        RectF::new(inp_r.x + 10.0, inp_r.y, inp_r.w - 48.0, inp_r.h),
                        11.2,
                        if cat_input_buf.is_empty() { TextWeight::Normal } else { TextWeight::Medium },
                        if cat_input_buf.is_empty() { muted } else { fg },
                        TextAlign::Left,
                        false,
                        true,
                    );
                    let ok_r = RectF::new(inp_r.right() - 40.0, inp_r.cy() - 9.0, 18.0, 18.0);
                    let no_r = RectF::new(inp_r.right() - 20.0, inp_r.cy() - 9.0, 18.0, 18.0);
                    c.fill_circle(ok_r.cx(), ok_r.cy(), 8.0, theme.success.with_alpha(0.88));
                    c.draw_text("✓", ok_r, 10.5, TextWeight::Bold, Color::rgba(1.0, 1.0, 1.0, 0.98), TextAlign::Center);
                    c.fill_circle(no_r.cx(), no_r.cy(), 8.0, chip_bg);
                    c.draw_text("×", no_r, 10.5, TextWeight::Bold, muted, TextAlign::Center);
                    hits.push(Hit { rect: ok_r.inset(-2.0, -2.0), kind: OverlayHitKind::ConfirmCategoryInput });
                    hits.push(Hit { rect: no_r.inset(-2.0, -2.0), kind: OverlayHitKind::CancelCategoryInput });
                } else if categories.len() < 8 && tab_x + 68.0 <= tabs_max_x {
                    let add_r = RectF::new(tab_x, tabs_y, 68.0, tab_h);
                    let hov_add = hover_pos.is_some_and(|(hx, hy)| add_r.contains(hx, hy));
                    c.fill_rounded_rect(
                        add_r,
                        13.0,
                        if hov_add { theme.accent.with_alpha(0.22) } else { chip_bg },
                    );
                    c.stroke_rounded_rect(
                        add_r,
                        13.0,
                        if hov_add { theme.accent.with_alpha(0.65) } else { chip_rim },
                        0.9,
                    );
                    c.draw_text("+ 分类", add_r, 11.2, TextWeight::Medium, fg, TextAlign::Center);
                    hits.push(Hit {
                        rect: add_r,
                        kind: OverlayHitKind::StartCreateCategory,
                    });
                }

                // 6x4 Compact Crisp App Grid (24 apps/page, refined 46px icons!)
                let grid_x = panel.x + 22.0;
                let grid_y = tabs_y + tab_h + 10.0;
                let grid_w = panel.w - 44.0;
                let grid_h = (panel.bottom() - 40.0 - grid_y).max(160.0);
                let cell_w = grid_w / Self::LP_COLS as f32;
                let cell_h = (grid_h / Self::LP_ROWS as f32).min(92.0);

                if lp_page_items.is_empty() {
                    if let Some(cid) = &active_cat_id {
                        let cat_name = categories
                            .iter()
                            .find(|cat| &cat.id == cid)
                            .map(|cat| cat.name.as_str())
                            .unwrap_or("当前分类");
                        c.draw_text(
                            &format!("分类「{cat_name}」暂无应用"),
                            RectF::new(panel.x, grid_y + grid_h * 0.28, panel.w, 24.0),
                            14.0,
                            TextWeight::SemiBold,
                            fg,
                            TextAlign::Center,
                        );
                        c.draw_text(
                            "切换到「全部」，右键任意应用图标即可归入此分类",
                            RectF::new(panel.x, grid_y + grid_h * 0.28 + 28.0, panel.w, 20.0),
                            11.5,
                            TextWeight::Normal,
                            muted,
                            TextAlign::Center,
                        );
                        let back_r = RectF::new(panel.cx() - 88.0, grid_y + grid_h * 0.28 + 58.0, 176.0, 30.0);
                        let hov_b = hover_pos.is_some_and(|(hx, hy)| back_r.contains(hx, hy));
                        c.fill_rounded_rect(
                            back_r,
                            15.0,
                            if hov_b { theme.accent } else { theme.accent.with_alpha(0.86) },
                        );
                        c.draw_text(
                            "前往「全部」挑选应用",
                            back_r,
                            11.8,
                            TextWeight::SemiBold,
                            Color::rgba(1.0, 1.0, 1.0, 0.98),
                            TextAlign::Center,
                        );
                        hits.push(Hit {
                            rect: back_r,
                            kind: OverlayHitKind::SelectCategory(None),
                        });
                    } else {
                        c.draw_text(
                            "未找到匹配的应用",
                            RectF::new(panel.x, grid_y + grid_h * 0.36, panel.w, 28.0),
                            13.5,
                            TextWeight::Medium,
                            muted,
                            TextAlign::Center,
                        );
                    }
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
                    let tr = RectF::new(panel.right() - 252.0, pag_y, 234.0, 22.0);
                    c.fill_rounded_rect(tr, 11.0, theme.success.with_alpha(0.90));
                    c.draw_text_ex(
                        msg,
                        tr.inset(8.0, 0.0),
                        10.4,
                        TextWeight::SemiBold,
                        Color::rgba(1.0, 1.0, 1.0, 0.98),
                        TextAlign::Center,
                        false,
                        true,
                    );
                } else {
                    let hint = if categories.is_empty() {
                        "右键应用归类或固定 | 滚轮翻页"
                    } else {
                        "右键应用归类/固定 | 右键标签重命名"
                    };
                    c.draw_text(
                        hint,
                        RectF::new(panel.right() - 246.0, pag_y, 228.0, 22.0),
                        10.0,
                        TextWeight::Normal,
                        muted.with_alpha(0.58),
                        TextAlign::Right,
                    );
                }

                // Floating Right-Click Context Popover inside Launchpad (Pin to Dock + Assign Categories!)
                if let Some(ref mut menu) = app_ctx_menu {
                    let row_h = 28.0f32;
                    let extra_rows = if categories.is_empty() { 1 } else { categories.len().min(7) };
                    let mw = 192.0f32;
                    let mh = 12.0 + row_h + 7.0 + extra_rows as f32 * row_h + 6.0;
                    let mx = menu.x.clamp(panel.x + 12.0, (panel.right() - mw - 12.0).max(panel.x + 12.0));
                    let my = menu.y.clamp(panel.y + 12.0, (panel.bottom() - mh - 12.0).max(panel.y + 12.0));
                    let mr = RectF::new(mx, my, mw, mh);
                    menu.rect = mr;

                    c.draw_liquid_glass(mr, 14.0, theme, true);
                    let mut ry = mr.y + 6.0;

                    // Row 1: Pin to Dock
                    let pin_r = RectF::new(mr.x + 6.0, ry, mr.w - 12.0, row_h);
                    let hov_pin = hover_pos.is_some_and(|(hx, hy)| pin_r.contains(hx, hy));
                    if hov_pin {
                        c.fill_rounded_rect(pin_r, 8.0, theme.accent);
                    }
                    c.draw_text(
                        "固定到程序坞",
                        pin_r.inset(10.0, 0.0),
                        11.8,
                        TextWeight::Medium,
                        if hov_pin { Color::rgba(1.0, 1.0, 1.0, 0.98) } else { fg },
                        TextAlign::Left,
                    );
                    hits.push(Hit {
                        rect: pin_r,
                        kind: OverlayHitKind::MenuPinToDock {
                            path: menu.app_path.clone(),
                            name: menu.app_name.clone(),
                        },
                    });
                    ry += row_h + 3.0;

                    c.draw_line(mr.x + 10.0, ry, mr.right() - 10.0, ry, theme.glass_divider, 0.8);
                    ry += 4.0;

                    if categories.is_empty() {
                        let cr = RectF::new(mr.x + 6.0, ry, mr.w - 12.0, row_h);
                        let hov_c = hover_pos.is_some_and(|(hx, hy)| cr.contains(hx, hy));
                        if hov_c {
                            c.fill_rounded_rect(cr, 8.0, theme.accent);
                        }
                        c.draw_text(
                            "+ 新建自定义分类...",
                            cr.inset(10.0, 0.0),
                            11.5,
                            TextWeight::Medium,
                            if hov_c { Color::rgba(1.0, 1.0, 1.0, 0.98) } else { theme.accent },
                            TextAlign::Left,
                        );
                        hits.push(Hit {
                            rect: cr,
                            kind: OverlayHitKind::MenuStartCreateCategory,
                        });
                    } else {
                        for cat in categories.iter().take(7) {
                            let in_cat = cat
                                .app_paths
                                .iter()
                                .any(|p| p.eq_ignore_ascii_case(&menu.app_path));
                            let cr = RectF::new(mr.x + 6.0, ry, mr.w - 12.0, row_h);
                            let hov_c = hover_pos.is_some_and(|(hx, hy)| cr.contains(hx, hy));
                            if hov_c {
                                c.fill_rounded_rect(cr, 8.0, theme.accent);
                            }
                            let lbl = if in_cat {
                                format!("✓  {}", cat.name)
                            } else {
                                format!("    {}", cat.name)
                            };
                            c.draw_text_ex(
                                &lbl,
                                cr.inset(8.0, 0.0),
                                11.6,
                                if in_cat { TextWeight::SemiBold } else { TextWeight::Medium },
                                if hov_c {
                                    Color::rgba(1.0, 1.0, 1.0, 0.98)
                                } else if in_cat {
                                    theme.accent
                                } else {
                                    fg
                                },
                                TextAlign::Left,
                                false,
                                true,
                            );
                            hits.push(Hit {
                                rect: cr,
                                kind: OverlayHitKind::MenuToggleAppCategory {
                                    cat_id: cat.id.clone(),
                                    cat_name: cat.name.clone(),
                                    app_path: menu.app_path.clone(),
                                    app_name: menu.app_name.clone(),
                                    currently_in: in_cat,
                                },
                            });
                            ry += row_h;
                        }
                    }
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
            ActiveOverlay::Notice { title, subtitle, .. } => {
                let panel = RectF::new(6.0, 6.0, w as f32 - 12.0, h as f32 - 12.0);
                c.draw_liquid_glass(panel, 18.0, theme, true);
                c.draw_text_ex(
                    title,
                    RectF::new(panel.x + 16.0, panel.y + 11.0, panel.w - 32.0, 22.0),
                    13.0,
                    TextWeight::SemiBold,
                    theme.text,
                    TextAlign::Center,
                    false,
                    true,
                );
                c.draw_text_ex(
                    subtitle,
                    RectF::new(panel.x + 16.0, panel.y + 34.0, panel.w - 32.0, 19.0),
                    11.0,
                    TextWeight::Normal,
                    theme.text_muted,
                    TextAlign::Center,
                    false,
                    true,
                );
            }
        });

        self.app_ctx_menu = app_ctx_menu;
        self.hits = hits;
        self.right_hits = right_hits;
        self.cat_right_hits = cat_right_hits;
        self.dirty = false;
    }
}

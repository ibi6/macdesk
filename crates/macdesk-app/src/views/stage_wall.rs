use crate::actions::AppAction;
use chrono::Local;
use macdesk_core::config::MacDeskConfig;
use macdesk_core::dock_metrics::ScreenRect;
use macdesk_core::stage_model::{
    classify_stage_window, extract_unread_badge, StageCategory, STAGE_QUICK_PROMPTS,
};
use macdesk_core::state::{AppSnapshot, WindowInfo};
use macdesk_gfx::canvas::{GlassCanvas, RectF};
use macdesk_gfx::device::{GpuDevice, TextAlign, TextWeight};
use macdesk_gfx::surface::{ComposedWindow, MouseButton, WindowEvent, WindowSpec};
use macdesk_gfx::theme::{Color, Theme};
use macdesk_win32::dwm_thumb::{DwmThumbManager, ThumbSlot};
use macdesk_win32::windows::get_clipboard_text;
use std::collections::{HashMap, HashSet};
use std::path::Path;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CockpitViewMode {
    Spatial, // 空间卡片墙（全览）
    Stage,   // 统一舞台（控制台内部 1 / 2 / 3 栏严格等宽布局，绝不动桌面窗口！）
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CockpitFeedMode {
    LiveVisual, // 实景画面（DWM 硬件实时画面，零影响桌面布局）
    NativeFlow, // 原生会话流（结构化信息与快捷指令）
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StageThemeMode {
    Dusk, // 深空星云暗夜
    Dawn, // 晨光温润宣纸浅色
}

#[derive(Clone)]
struct RailSlotRect {
    rect: RectF,
    hwnd: isize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CockpitCategoryFilter {
    All,
    AiDev,
    Chat,
    Browser,
}

impl CockpitCategoryFilter {
    fn next(self) -> Self {
        match self {
            Self::All => Self::AiDev,
            Self::AiDev => Self::Chat,
            Self::Chat => Self::Browser,
            Self::Browser => Self::All,
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::All => "全部窗口",
            Self::AiDev => "AI / 开发",
            Self::Chat => "通讯会话",
            Self::Browser => "浏览器",
        }
    }

    fn matches(self, cat: StageCategory) -> bool {
        match self {
            Self::All => true,
            Self::AiDev => matches!(cat, StageCategory::Ai | StageCategory::Dev | StageCategory::Proxy),
            Self::Chat => matches!(cat, StageCategory::Chat),
            Self::Browser => matches!(cat, StageCategory::Browser),
        }
    }
}

#[derive(Clone)]
enum CockpitHit {
    CloseCockpit,
    SetViewMode(CockpitViewMode),
    SetStageCols(usize),
    ToggleFeed,
    ToggleTheme,
    CycleCategoryFilter,
    OrganizeCockpitCards, // Pure in-cockpit smart category sort (NEVER touches desktop windows!)
    SearchFocus,
    SearchClear,
    OpenLatestDownload(String),
    RefreshAll,
    OpenLaunchpad,
    LaunchQuickApp(String),
    RailPrevPage,
    RailNextPage,
    RailSelect(isize),
    CaptureClipboard,
    SendBasketItem(String),
    RemoveBasketItem(usize),
    CardClose(isize),
    CardMinimize(isize),
    CardJumpToApp(isize),    // Focus real app in its UNTOUCHED desktop position & close cockpit
    CardFocusInStage(isize), // Expand inside cockpit to 1-col Stage focus (never touches desktop)
    CardTogglePin(isize),
    CardToggleCrop(isize),
    CardSelectViewport(isize),
    CardInputFocus(isize),
    CardSendReply(isize),
    CardQuickPrompt(isize, String),
}

struct StagePalette {
    bg_top: Color,
    bg_bot: Color,
    star_col: Color,
    card_bg: Color,
    card_hdr: Color,
    vp_bg: Color,
    pill_bg: Color,
    pill_rim: Color,
    rail_bg: Color,
    text: Color,
    muted: Color,
    gold: Color,
    gold_soft: Color,
    ice: Color,
    ice_soft: Color,
    green: Color,
    red: Color,
    yellow: Color,
    mint: Color,
    on_gold: Color,
    divider: Color,
    shadow: Color,
    is_dark: bool,
}

impl StagePalette {
    fn for_mode(mode: StageThemeMode) -> Self {
        match mode {
            StageThemeMode::Dusk => Self {
                bg_top: Color::rgb_u8(10, 12, 22, 0.97),
                bg_bot: Color::rgb_u8(15, 18, 32, 0.98),
                star_col: Color::rgba(0.88, 0.92, 1.0, 0.36),
                card_bg: Color::rgb_u8(20, 23, 34, 0.95),
                card_hdr: Color::rgb_u8(27, 31, 44, 0.98),
                vp_bg: Color::rgb_u8(12, 14, 22, 0.97),
                pill_bg: Color::rgb_u8(25, 29, 43, 0.90),
                pill_rim: Color::rgba(1.0, 1.0, 1.0, 0.12),
                rail_bg: Color::rgb_u8(17, 20, 31, 0.95),
                text: Color::rgba(0.96, 0.97, 1.0, 0.96),
                muted: Color::rgba(0.68, 0.73, 0.84, 0.82),
                gold: Color::rgb_u8(236, 178, 72, 1.0),
                gold_soft: Color::rgb_u8(236, 178, 72, 0.20),
                ice: Color::rgb_u8(64, 176, 255, 1.0),
                ice_soft: Color::rgb_u8(56, 165, 255, 0.18),
                green: Color::rgb_u8(52, 211, 153, 1.0),
                red: Color::rgb_u8(255, 95, 87, 1.0),
                yellow: Color::rgb_u8(255, 189, 46, 1.0),
                mint: Color::rgb_u8(40, 200, 64, 1.0),
                on_gold: Color::rgb_u8(20, 16, 10, 1.0),
                divider: Color::rgba(1.0, 1.0, 1.0, 0.09),
                shadow: Color::rgba(0.0, 0.0, 0.0, 0.42),
                is_dark: true,
            },
            StageThemeMode::Dawn => Self {
                bg_top: Color::rgb_u8(243, 240, 233, 0.98),
                bg_bot: Color::rgb_u8(236, 231, 222, 0.98),
                star_col: Color::rgba(0.85, 0.72, 0.48, 0.18),
                card_bg: Color::rgb_u8(255, 255, 255, 0.97),
                card_hdr: Color::rgb_u8(249, 247, 243, 0.99),
                vp_bg: Color::rgb_u8(244, 242, 238, 0.97),
                pill_bg: Color::rgb_u8(255, 255, 255, 0.90),
                pill_rim: Color::rgba(0.12, 0.14, 0.20, 0.11),
                rail_bg: Color::rgb_u8(252, 250, 246, 0.96),
                text: Color::rgb_u8(24, 26, 36, 0.95),
                muted: Color::rgb_u8(94, 100, 116, 0.86),
                gold: Color::rgb_u8(216, 148, 34, 1.0),
                gold_soft: Color::rgb_u8(232, 168, 56, 0.18),
                ice: Color::rgb_u8(18, 128, 232, 1.0),
                ice_soft: Color::rgb_u8(28, 138, 242, 0.14),
                green: Color::rgb_u8(20, 158, 104, 1.0),
                red: Color::rgb_u8(238, 76, 68, 1.0),
                yellow: Color::rgb_u8(236, 168, 26, 1.0),
                mint: Color::rgb_u8(34, 178, 56, 1.0),
                on_gold: Color::rgb_u8(255, 255, 255, 1.0),
                divider: Color::rgba(0.12, 0.14, 0.20, 0.09),
                shadow: Color::rgba(0.08, 0.10, 0.16, 0.12),
                is_dark: false,
            },
        }
    }
}

fn category_sort_rank(cat: StageCategory) -> u8 {
    match cat {
        StageCategory::Ai => 0,
        StageCategory::Dev => 1,
        StageCategory::Chat => 2,
        StageCategory::Browser => 3,
        StageCategory::Proxy => 4,
        StageCategory::App => 5,
    }
}

/// Self-Contained Dual-View AI & Multi-Window Command Cockpit ("台前控制台"):
/// - **100% Non-Destructive**: NEVER moves, resizes, or alters the user's real desktop window layout!
///   All layouts (`空间` grid, `舞台 1/2/3栏` strictly equal-width slots, smart category sorting,
///   pin lock zone, drag-to-reorder) live purely INSIDE the cockpit via live hardware DWM thumbnails
///   & native session streams.
/// - **Instant Jump**: Clicking `跳转 ↗` closes the cockpit and brings that app forward right where
///   you left it on your desktop.
/// - **Keyboard Shortcuts**: `1`/`2`/`3` switch columns, `Tab` toggles Spatial/Stage, `←`/`→`/wheel page, `ESC` closes.
/// - **Zero Idle Cost**: Releases SwapChain & all DWM thumbnails immediately when closed.
pub struct StageWallView {
    // Declare `dwm_thumbs` BEFORE `win` so Rust drops thumbnails BEFORE destroying the destination HWND!
    dwm_thumbs: DwmThumbManager,
    pub win: ComposedWindow,
    pub open: bool,
    needs_front: bool,
    screen_w: i32,
    screen_h: i32,
    pub view_mode: CockpitViewMode,
    pub stage_cols: usize, // 1 | 2 | 3
    pub feed_mode: CockpitFeedMode,
    pub theme_mode: StageThemeMode,
    theme_user_locked: bool,
    cat_filter: CockpitCategoryFilter,
    search_query: String,
    selected_hwnd: isize,
    input_hwnd: isize, // -1 means top search filter bar
    ime_preedit: String,
    drafts: HashMap<isize, String>,
    pinned_order: Vec<isize>,
    custom_order: Vec<isize>,
    cropped_hwnds: HashSet<isize>,
    basket_items: Vec<String>,
    hits: Vec<(RectF, CockpitHit)>,
    card_viewports: Vec<(RectF, isize)>,
    rail_slots: Vec<RailSlotRect>,
    rail_lock_divider_x: Option<f32>,
    dragging_rail_hwnd: Option<isize>,
    hover_pos: Option<(f32, f32)>,
    last_hover_sig: Option<(u8, usize)>,
    scroll_offset: usize,
    backdrop_cache: Option<((i32, i32, u16, bool), macdesk_gfx::BakedBitmap)>,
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
            view_mode: CockpitViewMode::Spatial,
            stage_cols: 2,
            feed_mode: CockpitFeedMode::LiveVisual,
            theme_mode: StageThemeMode::Dusk,
            theme_user_locked: false,
            cat_filter: CockpitCategoryFilter::All,
            search_query: String::new(),
            selected_hwnd: 0,
            input_hwnd: 0,
            ime_preedit: String::new(),
            drafts: HashMap::new(),
            pinned_order: Vec::new(),
            custom_order: Vec::new(),
            cropped_hwnds: HashSet::new(),
            basket_items: Vec::new(),
            hits: Vec::new(),
            card_viewports: Vec::new(),
            rail_slots: Vec::new(),
            rail_lock_divider_x: None,
            dragging_rail_hwnd: None,
            hover_pos: None,
            last_hover_sig: None,
            scroll_offset: 0,
            backdrop_cache: None,
            dwm_thumbs: DwmThumbManager::default(),
            dirty: false,
        })
    }

    pub fn drop_gpu_resources(&mut self) {
        self.backdrop_cache = None;
        self.win.drop_gpu_resources();
        if self.open {
            self.dirty = true;
        }
    }

    pub fn toggle(&mut self, cfg: &MacDeskConfig) {
        if self.open {
            self.close();
        } else {
            match cfg.stage_wall.default_mode.as_str() {
                "focus" => {
                    self.view_mode = CockpitViewMode::Stage;
                    self.stage_cols = 1;
                }
                "strip" => {
                    self.view_mode = CockpitViewMode::Stage;
                    self.stage_cols = 3;
                }
                _ => {
                    self.view_mode = CockpitViewMode::Spatial;
                }
            }
            self.open = true;
            self.needs_front = true;
            self.scroll_offset = 0;
            self.input_hwnd = 0;
            self.ime_preedit.clear();
            self.search_query.clear();
            self.dragging_rail_hwnd = None;
            self.hover_pos = None;
            self.last_hover_sig = None;
            self.capture_clipboard_to_basket();
            self.dirty = true;
        }
    }

    pub fn close(&mut self) {
        self.dwm_thumbs.clear();
        self.backdrop_cache = None;
        self.open = false;
        self.input_hwnd = 0;
        self.ime_preedit.clear();
        self.dragging_rail_hwnd = None;
        self.hover_pos = None;
        self.last_hover_sig = None;
        self.win.hide_and_release();
        self.dirty = false;
    }

    pub fn update_screen_metrics(&mut self, screen_w: i32, screen_h: i32) {
        self.win.refresh_dpi_scale();
        self.screen_w = screen_w;
        self.screen_h = screen_h;
        if self.open {
            self.dirty = true;
        }
    }

    fn capture_clipboard_to_basket(&mut self) {
        if let Some(txt) = get_clipboard_text() {
            let trimmed = txt.trim();
            if !trimmed.is_empty() {
                let compact: String = trimmed.chars().take(240).collect();
                if self.basket_items.first().map(|s| s.as_str()) != Some(compact.as_str()) {
                    self.basket_items.retain(|s| s != &compact);
                    self.basket_items.insert(0, compact);
                    self.basket_items.truncate(8);
                }
            }
        }
    }

    fn toggle_pin_hwnd(&mut self, hwnd: isize) {
        if let Some(pos) = self.pinned_order.iter().position(|&h| h == hwnd) {
            self.pinned_order.remove(pos);
        } else {
            self.pinned_order.insert(0, hwnd);
            self.custom_order.retain(|&h| h != hwnd);
        }
        self.selected_hwnd = hwnd;
        self.scroll_offset = 0;
        self.dirty = true;
    }

    /// Re-sorts ONLY the in-cockpit cards cleanly by category (AI -> Dev -> Chat -> Browser -> App)
    /// while preserving pinned items at the front — NEVER moves or resizes real desktop windows!
    fn organize_in_cockpit(&mut self, snap: &AppSnapshot) {
        let pinned_set: HashSet<isize> = self.pinned_order.iter().copied().collect();
        let mut unpinned: Vec<&WindowInfo> = snap
            .windows
            .iter()
            .filter(|w| !pinned_set.contains(&w.hwnd))
            .collect();
        unpinned.sort_by(|a, b| {
            let ca = category_sort_rank(classify_stage_window(&a.exe_path, &a.title));
            let cb = category_sort_rank(classify_stage_window(&b.exe_path, &b.title));
            ca.cmp(&cb)
                .then_with(|| a.app_name.to_lowercase().cmp(&b.app_name.to_lowercase()))
        });
        self.custom_order = unpinned.into_iter().map(|w| w.hwnd).collect();
        self.scroll_offset = 0;
        self.dirty = true;
    }

    fn ordered_windows<'a>(&self, snap: &'a AppSnapshot) -> Vec<&'a WindowInfo> {
        let q = self.search_query.trim().to_ascii_lowercase();
        let live: Vec<&WindowInfo> = snap
            .windows
            .iter()
            .filter(|w| {
                let cat = classify_stage_window(&w.exe_path, &w.title);
                if !self.cat_filter.matches(cat) {
                    return false;
                }
                if !q.is_empty() {
                    let hit_name = w.app_name.to_ascii_lowercase().contains(&q);
                    let hit_title = w.title.to_ascii_lowercase().contains(&q);
                    if !hit_name && !hit_title {
                        return false;
                    }
                }
                true
            })
            .collect();

        let mut out = Vec::with_capacity(live.len());
        let mut used = HashSet::with_capacity(live.len());

        for &ph in &self.pinned_order {
            if let Some(w) = live.iter().find(|w| w.hwnd == ph) {
                out.push(*w);
                used.insert(ph);
            }
        }
        for &ch in &self.custom_order {
            if !used.contains(&ch) {
                if let Some(w) = live.iter().find(|w| w.hwnd == ch) {
                    out.push(*w);
                    used.insert(ch);
                }
            }
        }
        for w in live {
            if used.insert(w.hwnd) {
                out.push(w);
            }
        }
        out
    }

    fn page_size(&self) -> usize {
        match self.view_mode {
            CockpitViewMode::Spatial => 6,
            CockpitViewMode::Stage => self.stage_cols.clamp(1, 3),
        }
    }

    fn ensure_hwnd_visible(&mut self, ordered: &[&WindowInfo], hwnd: isize) {
        let Some(pos) = ordered.iter().position(|w| w.hwnd == hwnd) else {
            return;
        };
        let ps = self.page_size();
        if pos < self.scroll_offset || pos >= self.scroll_offset + ps {
            self.scroll_offset = pos.min(ordered.len().saturating_sub(ps));
        }
    }

    fn active_target_hwnd(&self, ordered: &[&WindowInfo]) -> isize {
        if self.selected_hwnd != 0 && ordered.iter().any(|w| w.hwnd == self.selected_hwnd) {
            return self.selected_hwnd;
        }
        ordered
            .get(self.scroll_offset)
            .or_else(|| ordered.first())
            .map(|w| w.hwnd)
            .unwrap_or(0)
    }

    pub fn handle_events(&mut self, snap: &AppSnapshot, actions: &mut Vec<AppAction>) {
        if !self.open {
            let _ = self.win.drain_events();
            return;
        }
        for ev in self.win.drain_events() {
            match ev {
                WindowEvent::KeyDown { vk: 0x1B } => {
                    if self.input_hwnd == -1 && !self.search_query.is_empty() {
                        self.search_query.clear();
                        self.scroll_offset = 0;
                        self.dirty = true;
                    } else if self.input_hwnd != 0 {
                        self.input_hwnd = 0;
                        self.dirty = true;
                    } else {
                        self.close();
                    }
                }
                WindowEvent::KeyDown { vk: 0x09 } if self.input_hwnd == 0 => {
                    // Tab toggles Spatial <-> Stage cleanly inside cockpit
                    self.view_mode = match self.view_mode {
                        CockpitViewMode::Spatial => CockpitViewMode::Stage,
                        CockpitViewMode::Stage => CockpitViewMode::Spatial,
                    };
                    self.scroll_offset = 0;
                    self.dirty = true;
                }
                WindowEvent::KeyDown { vk: 0x30 } if self.input_hwnd == 0 => {
                    self.view_mode = CockpitViewMode::Spatial;
                    self.scroll_offset = 0;
                    self.dirty = true;
                }
                WindowEvent::KeyDown { vk } if self.input_hwnd == 0 && (vk == 0x31 || vk == 0x32 || vk == 0x33) => {
                    // Keys 1 / 2 / 3 jump directly to 1-col / 2-col / 3-col in-cockpit Stage!
                    self.view_mode = CockpitViewMode::Stage;
                    self.stage_cols = (vk - 0x30) as usize;
                    let ordered = self.ordered_windows(snap);
                    let sel = self.selected_hwnd;
                    if sel != 0 {
                        self.ensure_hwnd_visible(&ordered, sel);
                    }
                    self.dirty = true;
                }
                WindowEvent::KeyDown { vk: 0x08 } => {
                    if self.input_hwnd == -1 {
                        self.search_query.pop();
                        self.scroll_offset = 0;
                        self.dirty = true;
                    } else if self.input_hwnd != 0 {
                        if let Some(buf) = self.drafts.get_mut(&self.input_hwnd) {
                            buf.pop();
                            self.dirty = true;
                        }
                    }
                }
                WindowEvent::KeyDown { vk: 0x0D } => {
                    if self.input_hwnd == -1 {
                        // Enter while searching jumps directly to the first matching desktop window!
                        let ordered = self.ordered_windows(snap);
                        if let Some(first) = ordered.first() {
                            let h = first.hwnd;
                            self.close();
                            actions.push(AppAction::FocusWindow(h));
                        }
                    } else if self.input_hwnd != 0 {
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
                    } else if self.selected_hwnd != 0 {
                        let h = self.selected_hwnd;
                        self.close();
                        actions.push(AppAction::FocusWindow(h));
                    }
                }
                WindowEvent::KeyDown { vk: 0x25 } if self.input_hwnd == 0 => {
                    if self.scroll_offset > 0 {
                        self.scroll_offset -= 1;
                        self.dirty = true;
                    }
                }
                WindowEvent::KeyDown { vk: 0x27 } if self.input_hwnd == 0 => {
                    let count = self.ordered_windows(snap).len();
                    let ps = self.page_size();
                    if self.scroll_offset + ps < count {
                        self.scroll_offset += 1;
                        self.dirty = true;
                    }
                }
                WindowEvent::Char { ch } => {
                    if !ch.is_control() {
                        if self.input_hwnd == -1 {
                            if self.search_query.chars().count() < 36 {
                                self.search_query.push(ch);
                                self.scroll_offset = 0;
                                self.dirty = true;
                            }
                        } else if self.input_hwnd != 0 {
                            let entry = self.drafts.entry(self.input_hwnd).or_default();
                            if entry.chars().count() < 160 {
                                entry.push(ch);
                                self.dirty = true;
                            }
                        } else if ch == '/' {
                            self.input_hwnd = -1;
                            self.dirty = true;
                        }
                    }
                }
                WindowEvent::ImePreedit(pre) => {
                    if self.ime_preedit != pre {
                        self.ime_preedit = pre;
                        self.dirty = true;
                    }
                }
                WindowEvent::ImeCommit(committed) => {
                    self.ime_preedit.clear();
                    for ch in committed.chars().filter(|c| !c.is_control()) {
                        if self.input_hwnd == -1 {
                            if self.search_query.chars().count() < 36 {
                                self.search_query.push(ch);
                                self.scroll_offset = 0;
                                self.dirty = true;
                            }
                        } else if self.input_hwnd != 0 {
                            let entry = self.drafts.entry(self.input_hwnd).or_default();
                            if entry.chars().count() < 160 {
                                entry.push(ch);
                                self.dirty = true;
                            }
                        }
                    }
                }
                WindowEvent::Wheel { delta, .. } => {
                    let count = self.ordered_windows(snap).len();
                    let ps = self.page_size();
                    if delta < 0 && self.scroll_offset + ps < count {
                        self.scroll_offset += 1;
                        self.dirty = true;
                    } else if delta > 0 && self.scroll_offset > 0 {
                        self.scroll_offset -= 1;
                        self.dirty = true;
                    }
                }
                WindowEvent::PointerMove { x, y } => {
                    self.hover_pos = Some((x, y));
                    if let Some(drag_h) = self.dragging_rail_hwnd {
                        if let Some(target_slot) = self
                            .rail_slots
                            .iter()
                            .min_by(|a, b| {
                                (a.rect.cx() - x)
                                    .abs()
                                    .partial_cmp(&(b.rect.cx() - x).abs())
                                    .unwrap_or(std::cmp::Ordering::Equal)
                            })
                            .cloned()
                        {
                            if let Some(div_x) = self.rail_lock_divider_x {
                                let was_pinned = self.pinned_order.contains(&drag_h);
                                if x < div_x - 4.0 && !was_pinned {
                                    self.pinned_order.push(drag_h);
                                    self.custom_order.retain(|&h| h != drag_h);
                                    self.dirty = true;
                                } else if x > div_x + 4.0 && was_pinned {
                                    self.pinned_order.retain(|&h| h != drag_h);
                                    self.custom_order.insert(0, drag_h);
                                    self.dirty = true;
                                }
                            }
                            if target_slot.hwnd != drag_h {
                                let ordered_ids: Vec<isize> =
                                    self.ordered_windows(snap).iter().map(|w| w.hwnd).collect();
                                if self.pinned_order.contains(&drag_h)
                                    && self.pinned_order.contains(&target_slot.hwnd)
                                {
                                    if let (Some(a), Some(b)) = (
                                        self.pinned_order.iter().position(|&h| h == drag_h),
                                        self.pinned_order
                                            .iter()
                                            .position(|&h| h == target_slot.hwnd),
                                    ) {
                                        self.pinned_order.swap(a, b);
                                        self.dirty = true;
                                    }
                                } else if !self.pinned_order.contains(&drag_h)
                                    && !self.pinned_order.contains(&target_slot.hwnd)
                                {
                                    let mut unpinned: Vec<isize> = ordered_ids
                                        .into_iter()
                                        .filter(|h| !self.pinned_order.contains(h))
                                        .collect();
                                    if let (Some(a), Some(b)) = (
                                        unpinned.iter().position(|&h| h == drag_h),
                                        unpinned.iter().position(|&h| h == target_slot.hwnd),
                                    ) {
                                        let item = unpinned.remove(a);
                                        unpinned.insert(b, item);
                                        self.custom_order = unpinned;
                                        self.dirty = true;
                                    }
                                }
                            }
                        }
                    } else {
                        let sig = if let Some(idx) =
                            self.hits.iter().position(|(r, _)| r.contains(x, y))
                        {
                            (1u8, idx)
                        } else if let Some(idx) = self
                            .rail_slots
                            .iter()
                            .position(|s| s.rect.contains(x, y))
                        {
                            (2u8, idx)
                        } else if let Some(idx) = self
                            .card_viewports
                            .iter()
                            .position(|(r, _)| r.contains(x, y))
                        {
                            (3u8, idx)
                        } else {
                            (0u8, 0)
                        };
                        if self.last_hover_sig != Some(sig) {
                            self.last_hover_sig = Some(sig);
                            self.dirty = true;
                        }
                    }
                }
                WindowEvent::PointerLeave => {
                    self.hover_pos = None;
                    if self.last_hover_sig.take().is_some_and(|(k, _)| k != 0) {
                        self.dirty = true;
                    }
                }
                WindowEvent::PointerUp {
                    button: MouseButton::Left,
                    ..
                } => {
                    self.dragging_rail_hwnd = None;
                }
                WindowEvent::DoubleClick { x, y } => {
                    // Double-click bottom rail App capsule -> Amber-Gold Pin to #1 Lock Zone (or unpin)
                    if let Some(slot) = self.rail_slots.iter().find(|s| s.rect.contains(x, y)) {
                        self.toggle_pin_hwnd(slot.hwnd);
                        continue;
                    }
                    // Double-click card viewport -> Expand in-cockpit to 1-col Stage focus (never touches desktop!)
                    if let Some((_, hwnd)) = self
                        .card_viewports
                        .iter()
                        .find(|(r, _)| r.contains(x, y))
                        .copied()
                    {
                        self.selected_hwnd = hwnd;
                        if self.view_mode == CockpitViewMode::Stage && self.stage_cols == 1 {
                            // Double-clicking already-focused 1-col stage jumps right into that untouched desktop window!
                            self.close();
                            actions.push(AppAction::FocusWindow(hwnd));
                        } else {
                            self.view_mode = CockpitViewMode::Stage;
                            self.stage_cols = 1;
                            let ordered = self.ordered_windows(snap);
                            self.ensure_hwnd_visible(&ordered, hwnd);
                            self.dirty = true;
                        }
                    }
                }
                WindowEvent::PointerDown {
                    x,
                    y,
                    button: MouseButton::Left,
                } => {
                    if let Some(slot) = self.rail_slots.iter().find(|s| s.rect.contains(x, y)) {
                        self.dragging_rail_hwnd = Some(slot.hwnd);
                    }
                    if let Some((_, hit)) = self.hits.iter().find(|(r, _)| r.contains(x, y)).cloned()
                    {
                        match hit {
                            CockpitHit::CloseCockpit => self.close(),
                            CockpitHit::SetViewMode(m) => {
                                self.view_mode = m;
                                self.scroll_offset = 0;
                                self.dirty = true;
                            }
                            CockpitHit::SetStageCols(cols) => {
                                self.view_mode = CockpitViewMode::Stage;
                                self.stage_cols = cols.clamp(1, 3);
                                let ordered = self.ordered_windows(snap);
                                let sel = self.selected_hwnd;
                                if sel != 0 {
                                    self.ensure_hwnd_visible(&ordered, sel);
                                }
                                self.dirty = true;
                            }
                            CockpitHit::ToggleFeed => {
                                self.feed_mode = match self.feed_mode {
                                    CockpitFeedMode::LiveVisual => CockpitFeedMode::NativeFlow,
                                    CockpitFeedMode::NativeFlow => CockpitFeedMode::LiveVisual,
                                };
                                self.dirty = true;
                            }
                            CockpitHit::ToggleTheme => {
                                self.theme_user_locked = true;
                                self.theme_mode = match self.theme_mode {
                                    StageThemeMode::Dusk => StageThemeMode::Dawn,
                                    StageThemeMode::Dawn => StageThemeMode::Dusk,
                                };
                                self.dirty = true;
                            }
                            CockpitHit::CycleCategoryFilter => {
                                self.cat_filter = self.cat_filter.next();
                                self.scroll_offset = 0;
                                self.dirty = true;
                            }
                            CockpitHit::OrganizeCockpitCards => {
                                self.organize_in_cockpit(snap);
                            }
                            CockpitHit::SearchFocus => {
                                if self.input_hwnd != -1 {
                                    self.win.finish_ime_composition();
                                    self.ime_preedit.clear();
                                    self.input_hwnd = -1;
                                }
                                self.dirty = true;
                            }
                            CockpitHit::SearchClear => {
                                self.search_query.clear();
                                self.scroll_offset = 0;
                                self.dirty = true;
                            }
                            CockpitHit::OpenLatestDownload(p) => {
                                actions.push(AppAction::LaunchPath(p));
                            }
                            CockpitHit::RefreshAll => actions.push(AppAction::RefreshAll),
                            CockpitHit::OpenLaunchpad => {
                                self.close();
                                actions.push(AppAction::ToggleLaunchpad);
                            }
                            CockpitHit::LaunchQuickApp(path) => {
                                actions.push(AppAction::LaunchPath(path));
                            }
                            CockpitHit::RailPrevPage => {
                                if self.scroll_offset > 0 {
                                    self.scroll_offset -= 1;
                                    self.dirty = true;
                                }
                            }
                            CockpitHit::RailNextPage => {
                                let count = self.ordered_windows(snap).len();
                                let ps = self.page_size();
                                if self.scroll_offset + ps < count {
                                    self.scroll_offset += 1;
                                    self.dirty = true;
                                }
                            }
                            CockpitHit::RailSelect(h) => {
                                self.selected_hwnd = h;
                                let ordered = self.ordered_windows(snap);
                                self.ensure_hwnd_visible(&ordered, h);
                                self.dirty = true;
                            }
                            CockpitHit::CaptureClipboard => {
                                self.capture_clipboard_to_basket();
                                self.dirty = true;
                            }
                            CockpitHit::SendBasketItem(txt) => {
                                let ordered = self.ordered_windows(snap);
                                let target = self.active_target_hwnd(&ordered);
                                if target != 0 && !txt.trim().is_empty() {
                                    actions.push(AppAction::StageSendReply {
                                        hwnd: target,
                                        text: txt,
                                        restore_hwnd: Some(self.win.hwnd_isize()),
                                    });
                                }
                            }
                            CockpitHit::RemoveBasketItem(idx) => {
                                if idx < self.basket_items.len() {
                                    self.basket_items.remove(idx);
                                    self.dirty = true;
                                }
                            }
                            CockpitHit::CardClose(h) => actions.push(AppAction::CloseWindow(h)),
                            CockpitHit::CardMinimize(h) => {
                                actions.push(AppAction::MinimizeWindow(h))
                            }
                            CockpitHit::CardJumpToApp(h) => {
                                // Cleanly close cockpit and activate app in its UNTOUCHED desktop geometry!
                                self.close();
                                actions.push(AppAction::FocusWindow(h));
                            }
                            CockpitHit::CardFocusInStage(h) => {
                                self.selected_hwnd = h;
                                self.view_mode = CockpitViewMode::Stage;
                                self.stage_cols = 1;
                                let ordered = self.ordered_windows(snap);
                                self.ensure_hwnd_visible(&ordered, h);
                                self.dirty = true;
                            }
                            CockpitHit::CardTogglePin(h) => {
                                self.toggle_pin_hwnd(h);
                            }
                            CockpitHit::CardToggleCrop(h) => {
                                if !self.cropped_hwnds.remove(&h) {
                                    self.cropped_hwnds.insert(h);
                                }
                                self.dirty = true;
                            }
                            CockpitHit::CardSelectViewport(h) => {
                                self.selected_hwnd = h;
                                self.input_hwnd = h;
                                self.dirty = true;
                            }
                            CockpitHit::CardInputFocus(h) => {
                                if self.input_hwnd != h {
                                    self.win.finish_ime_composition();
                                    self.ime_preedit.clear();
                                }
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
                                    self.close();
                                    actions.push(AppAction::FocusWindow(h));
                                }
                                self.dirty = true;
                            }
                            CockpitHit::CardQuickPrompt(h, txt) => {
                                actions.push(AppAction::StageSendReply {
                                    hwnd: h,
                                    text: txt,
                                    restore_hwnd: Some(self.win.hwnd_isize()),
                                });
                            }
                        }
                    } else {
                        self.input_hwnd = 0;
                        self.dirty = true;
                    }
                }
                WindowEvent::PointerDown {
                    x,
                    y,
                    button: MouseButton::Right,
                } => {
                    if let Some(slot) = self.rail_slots.iter().find(|s| s.rect.contains(x, y)) {
                        self.toggle_pin_hwnd(slot.hwnd);
                        continue;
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
    ) {
        if !self.open {
            self.win.hide_and_release();
            self.dirty = false;
            return;
        }
        if !self.theme_user_locked {
            self.theme_mode = if theme.dark {
                StageThemeMode::Dusk
            } else {
                StageThemeMode::Dawn
            };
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
        let pal = StagePalette::for_mode(self.theme_mode);
        let now = Local::now();
        let clock_txt = now.format("%H:%M").to_string();

        let ordered = self.ordered_windows(snap);
        let total_wins = ordered.len();
        let ps = self.page_size();
        if self.scroll_offset > total_wins.saturating_sub(ps) {
            self.scroll_offset = total_wins.saturating_sub(ps);
        }
        if self.selected_hwnd == 0 || !ordered.iter().any(|win| win.hwnd == self.selected_hwnd) {
            self.selected_hwnd = ordered
                .get(self.scroll_offset)
                .or_else(|| ordered.first())
                .map(|win| win.hwnd)
                .unwrap_or(0);
        }

        let online_count = snap.windows.len();

        let visible: Vec<&WindowInfo> = ordered
            .iter()
            .skip(self.scroll_offset)
            .take(ps)
            .copied()
            .collect();

        // Collect up to 4 un-opened Pinned Dock apps for Bottom Rail quick-launch
        let open_exes: HashSet<String> = snap
            .windows
            .iter()
            .map(|win| win.exe_path.to_ascii_lowercase())
            .collect();
        let quick_unopened_pins: Vec<(String, String)> = cfg
            .pins
            .iter()
            .filter(|p| !p.path.is_empty() && !open_exes.contains(&p.path.to_ascii_lowercase()))
            .take(4)
            .map(|p| (p.name.clone(), p.path.clone()))
            .collect();

        let view_mode = self.view_mode;
        let stage_cols = self.stage_cols;
        let feed_mode = self.feed_mode;
        let theme_mode = self.theme_mode;
        let cat_filter = self.cat_filter;
        let search_query = self.search_query.clone();
        let ime_preedit = self.ime_preedit.clone();
        let mut ime_caret: Option<(f32, f32, f32)> = None;
        let selected_hwnd = self.selected_hwnd;
        let input_hwnd = self.input_hwnd;
        let pinned_set: HashSet<isize> = self.pinned_order.iter().copied().collect();
        let hover_pos = self.hover_pos;
        let cropped = self.cropped_hwnds.clone();
        let drafts = self.drafts.clone();
        let basket = self.basket_items.clone();
        let scroll_off = self.scroll_offset;

        let active_app_label = ordered
            .iter()
            .find(|win| win.hwnd == selected_hwnd)
            .map(|win| win.app_name.clone())
            .unwrap_or_else(|| "当前窗口".into());

        let mut hits: Vec<(RectF, CockpitHit)> = Vec::with_capacity(64);
        let mut card_viewports: Vec<(RectF, isize)> = Vec::with_capacity(8);
        let mut rail_slots: Vec<RailSlotRect> = Vec::with_capacity(16);
        let mut rail_lock_divider_x: Option<f32> = None;
        let mut thumb_slots: Vec<ThumbSlot> = Vec::with_capacity(8);

        let dpi_pct = (dpi * 100.0).round() as u16;
        let bg_key = (lw, lh, dpi_pct, pal.is_dark);
        let mut cached_bg = self
            .backdrop_cache
            .as_ref()
            .filter(|(k, _)| *k == bg_key)
            .map(|(_, b)| b.clone());
        let mut baked_new_bg: Option<macdesk_gfx::BakedBitmap> = None;

        let _ = self.win.render(gpu, |c: &mut GlassCanvas<'_>| {
            // 1. Pre-baked Atmospheric Background Canvas (blits in <0.04ms on hover/scroll/search!)
            if cached_bg.is_none() {
                if let Some(off) = c.bake_standalone_bitmap(w, h, |bc| {
                    bc.fill_gradient_rounded_rect(RectF::new(0.0, 0.0, w, h), 0.0, pal.bg_top, pal.bg_bot);
                    if pal.is_dark {
                        for (rad, a) in [(420.0, 0.045), (290.0, 0.055), (170.0, 0.06)] {
                            bc.fill_circle(w * 0.16, h * 0.12, rad, Color::rgb_u8(74, 130, 255, a));
                        }
                        for (rad, a) in [(460.0, 0.04), (310.0, 0.05), (180.0, 0.05)] {
                            bc.fill_circle(w * 0.84, h * 0.86, rad, Color::rgb_u8(236, 178, 72, a));
                        }
                        for i in 0..24u32 {
                            let sx = ((i.wrapping_mul(2654435761) % 997) as f32 / 997.0) * w;
                            let sy = ((i.wrapping_mul(1597334677) % 991) as f32 / 991.0) * h;
                            let r = if i % 7 == 0 { 1.4 } else { 0.8 };
                            let a = if i % 5 == 0 { 0.30 } else { 0.14 };
                            bc.fill_circle(sx, sy, r, pal.star_col.with_alpha(a));
                        }
                    } else {
                        for (rad, a) in [(460.0, 0.05), (280.0, 0.055)] {
                            bc.fill_circle(w * 0.82, h * 0.14, rad, Color::rgb_u8(240, 186, 84, a));
                        }
                    }
                }) {
                    baked_new_bg = Some(off.clone());
                    cached_bg = Some(off);
                }
            }
            if let Some(ref bg_bmp) = cached_bg {
                c.draw_bitmap(bg_bmp, RectF::new(0.0, 0.0, w, h), 1.0);
            } else {
                c.fill_gradient_rounded_rect(RectF::new(0.0, 0.0, w, h), 0.0, pal.bg_top, pal.bg_bot);
            }

            // 2. Sleek Single-Row 52px Floating Command HUD (`y = 12..64`, +42px more space for windows!)
            let hud_box = RectF::new(16.0, 12.0, w - 32.0, 52.0);
            c.fill_rounded_rect(
                RectF::new(hud_box.x - 1.0, hud_box.y + 3.0, hud_box.w + 2.0, hud_box.h + 2.0),
                17.0,
                pal.shadow,
            );
            c.fill_rounded_rect(hud_box, 16.0, pal.rail_bg);
            c.stroke_rounded_rect(hud_box, 16.0, pal.pill_rim, 1.0);

            // ---- Left Cluster: Traffic Lights | Clock + Window Count | Live Search Pill ----
            let close_r = RectF::new(hud_box.x + 14.0, hud_box.cy() - 6.0, 12.0, 12.0);
            c.fill_circle(close_r.cx(), close_r.cy(), 5.5, pal.red);
            c.fill_circle(close_r.cx() + 18.0, close_r.cy(), 5.5, pal.yellow);
            c.fill_circle(close_r.cx() + 36.0, close_r.cy(), 5.5, pal.mint);
            hits.push((close_r.inset(-6.0, -6.0), CockpitHit::CloseCockpit));

            let clk_x = hud_box.x + 68.0;
            c.draw_text(
                &clock_txt,
                RectF::new(clk_x, hud_box.cy() - 13.0, 62.0, 26.0),
                19.0,
                TextWeight::Bold,
                pal.text,
                TextAlign::Left,
            );
            c.fill_circle(clk_x + 68.0, hud_box.cy(), 3.3, pal.green);
            c.draw_text(
                &format!("{online_count} 窗口"),
                RectF::new(clk_x + 76.0, hud_box.cy() - 10.0, 58.0, 20.0),
                11.5,
                TextWeight::Medium,
                pal.muted,
                TextAlign::Left,
            );

            // Live Window Filter Pill (`/` shortcut or click to search by app/title)
            let is_searching = input_hwnd == -1;
            let search_r = RectF::new(clk_x + 142.0, hud_box.cy() - 15.0, 194.0, 30.0);
            c.fill_rounded_rect(search_r, 15.0, pal.pill_bg);
            c.stroke_rounded_rect(
                search_r,
                15.0,
                if is_searching || !search_query.is_empty() {
                    pal.ice
                } else {
                    pal.pill_rim
                },
                if is_searching { 1.3 } else { 1.0 },
            );
            c.stroke_circle(search_r.x + 15.0, search_r.cy() - 1.0, 4.2, pal.muted, 1.3);
            c.draw_line(
                search_r.x + 18.0,
                search_r.cy() + 2.0,
                search_r.x + 21.0,
                search_r.cy() + 5.0,
                pal.muted,
                1.4,
            );
            if let Some(pos) = c.draw_editable_text(
                &search_query,
                if is_searching { &ime_preedit } else { "" },
                "筛选窗口（按 / 搜索）",
                RectF::new(search_r.x + 27.0, search_r.y, search_r.w - 48.0, search_r.h),
                11.0,
                if search_query.is_empty() && !is_searching {
                    TextWeight::Normal
                } else {
                    TextWeight::Medium
                },
                pal.text,
                pal.muted,
                pal.ice,
                is_searching,
                false,
                true,
                false,
            ) {
                ime_caret = Some(pos);
            }
            hits.push((search_r, CockpitHit::SearchFocus));
            if !search_query.is_empty() {
                let clr_r = RectF::new(search_r.right() - 22.0, search_r.cy() - 8.0, 16.0, 16.0);
                c.fill_circle(clr_r.cx(), clr_r.cy(), 7.5, pal.divider);
                c.draw_text("×", clr_r, 10.5, TextWeight::Bold, pal.text, TextAlign::Center);
                hits.push((clr_r.inset(-2.0, -2.0), CockpitHit::SearchClear));
            }

            // ---- Center Unified Layout Switcher: [ 全览墙 | 1栏 | 2栏 | 3栏 ] ----
            let seg_w = 248.0;
            let seg_r = RectF::new(
                (hud_box.cx() - seg_w * 0.5).max(search_r.right() + 14.0),
                hud_box.cy() - 15.0,
                seg_w,
                30.0,
            );
            c.fill_rounded_rect(seg_r, 15.0, pal.pill_bg);
            c.stroke_rounded_rect(seg_r, 15.0, pal.pill_rim, 1.0);
            let layout_items: [(&str, bool, CockpitHit); 4] = [
                (
                    "全览墙",
                    view_mode == CockpitViewMode::Spatial,
                    CockpitHit::SetViewMode(CockpitViewMode::Spatial),
                ),
                (
                    "1栏聚焦",
                    view_mode == CockpitViewMode::Stage && stage_cols == 1,
                    CockpitHit::SetStageCols(1),
                ),
                (
                    "2栏对比",
                    view_mode == CockpitViewMode::Stage && stage_cols == 2,
                    CockpitHit::SetStageCols(2),
                ),
                (
                    "3栏并排",
                    view_mode == CockpitViewMode::Stage && stage_cols == 3,
                    CockpitHit::SetStageCols(3),
                ),
            ];
            let seg_item_w = (seg_w - 6.0) / 4.0;
            for (idx, (lbl, active, hit)) in layout_items.into_iter().enumerate() {
                let r = RectF::new(
                    seg_r.x + 3.0 + idx as f32 * seg_item_w,
                    seg_r.y + 3.0,
                    seg_item_w,
                    24.0,
                );
                let hov = hover_pos.is_some_and(|(px, py)| r.contains(px, py));
                if active {
                    c.fill_rounded_rect(r, 12.0, pal.gold);
                } else if hov {
                    c.fill_rounded_rect(r, 12.0, pal.divider);
                }
                c.draw_text(
                    lbl,
                    r,
                    11.0,
                    if active { TextWeight::Bold } else { TextWeight::Medium },
                    if active { pal.on_gold } else { pal.muted },
                    TextAlign::Center,
                );
                hits.push((r, hit));
            }

            // ---- Right Cluster: [分类筛选] [实景/会话] [⊞ 整理] [☾/☀] ----
            let theme_btn = RectF::new(hud_box.right() - 42.0, hud_box.cy() - 15.0, 30.0, 30.0);
            let hov_theme = hover_pos.is_some_and(|(px, py)| theme_btn.contains(px, py));
            c.fill_circle(
                theme_btn.cx(),
                theme_btn.cy(),
                15.0,
                if hov_theme { pal.gold_soft } else { pal.pill_bg },
            );
            c.stroke_circle(theme_btn.cx(), theme_btn.cy(), 15.0, pal.pill_rim, 1.0);
            c.draw_text(
                match theme_mode {
                    StageThemeMode::Dusk => "☾",
                    StageThemeMode::Dawn => "☀",
                },
                theme_btn,
                13.5,
                TextWeight::SemiBold,
                pal.text,
                TextAlign::Center,
            );
            hits.push((theme_btn, CockpitHit::ToggleTheme));

            let org_r = RectF::new(theme_btn.x - 86.0, hud_box.cy() - 15.0, 78.0, 30.0);
            let hov_org = hover_pos.is_some_and(|(px, py)| org_r.contains(px, py));
            c.fill_rounded_rect(
                org_r,
                15.0,
                if hov_org { pal.gold } else { pal.gold_soft },
            );
            c.stroke_rounded_rect(org_r, 15.0, pal.gold.with_alpha(0.65), 1.0);
            c.draw_text(
                "⊞ 整理",
                org_r,
                11.0,
                TextWeight::SemiBold,
                if hov_org { pal.on_gold } else { pal.gold },
                TextAlign::Center,
            );
            hits.push((org_r, CockpitHit::OrganizeCockpitCards));

            let feed_btn = RectF::new(org_r.x - 86.0, hud_box.cy() - 15.0, 78.0, 30.0);
            let is_native = feed_mode == CockpitFeedMode::NativeFlow;
            c.fill_rounded_rect(
                feed_btn,
                15.0,
                if is_native { pal.ice_soft } else { pal.pill_bg },
            );
            c.stroke_rounded_rect(
                feed_btn,
                15.0,
                if is_native { pal.ice } else { pal.pill_rim },
                1.0,
            );
            c.draw_text(
                if is_native { "会话流" } else { "实景窗" },
                feed_btn,
                11.0,
                TextWeight::SemiBold,
                if is_native { pal.ice } else { pal.text },
                TextAlign::Center,
            );
            hits.push((feed_btn, CockpitHit::ToggleFeed));

            let cat_btn = RectF::new(feed_btn.x - 94.0, hud_box.cy() - 15.0, 86.0, 30.0);
            let cat_active = cat_filter != CockpitCategoryFilter::All;
            c.fill_rounded_rect(
                cat_btn,
                15.0,
                if cat_active { pal.gold_soft } else { pal.pill_bg },
            );
            c.stroke_rounded_rect(
                cat_btn,
                15.0,
                if cat_active { pal.gold } else { pal.pill_rim },
                1.0,
            );
            c.draw_text(
                cat_filter.label(),
                cat_btn,
                11.0,
                TextWeight::SemiBold,
                if cat_active { pal.gold } else { pal.text },
                TextAlign::Center,
            );
            hits.push((cat_btn, CockpitHit::CycleCategoryFilter));

            // 3. Main Pure-In-Cockpit Workspace (`y = 76 .. h - 66`)
            let rail_h = 44.0;
            let rail_y = h - rail_h - 12.0;
            let area = RectF::new(
                16.0,
                hud_box.bottom() + 12.0,
                w - 32.0,
                (rail_y - hud_box.bottom() - 24.0).max(200.0),
            );
            let has_basket = view_mode == CockpitViewMode::Stage && stage_cols == 1;
            let basket_w = if has_basket { 276.0 } else { 0.0 };
            let slot_area = RectF::new(
                area.x,
                area.y,
                area.w - if has_basket { basket_w + 12.0 } else { 0.0 },
                area.h,
            );

            if visible.is_empty() {
                c.draw_text(
                    if !search_query.is_empty() || cat_filter != CockpitCategoryFilter::All {
                        "当前筛选条件下无匹配窗口（按 Esc 清除或点击分类切回全部）"
                    } else {
                        "当前暂无可展示的运行窗口，打开应用后将实时汇聚到此控制台"
                    },
                    slot_area,
                    14.5,
                    TextWeight::Medium,
                    pal.muted,
                    TextAlign::Center,
                );
            } else {
                let gap = 14.0;
                let card_rects: Vec<RectF> = match view_mode {
                    CockpitViewMode::Spatial => {
                        let n = visible.len();
                        let cols = if n <= 2 { n } else { 3 };
                        let rows = n.div_ceil(cols);
                        let cw = ((slot_area.w - gap * (cols as f32 - 1.0)) / cols as f32).floor();
                        let ch = ((slot_area.h - gap * (rows as f32 - 1.0)) / rows as f32).floor();
                        (0..n)
                            .map(|i| {
                                let r = i / cols;
                                let col = i % cols;
                                RectF::new(
                                    slot_area.x + col as f32 * (cw + gap),
                                    slot_area.y + r as f32 * (ch + gap),
                                    cw,
                                    ch,
                                )
                            })
                            .collect()
                    }
                    CockpitViewMode::Stage => {
                        let n = visible.len().min(stage_cols);
                        let col_w = ((slot_area.w - gap * (n as f32 - 1.0)) / n as f32).floor();
                        (0..n)
                            .map(|i| {
                                RectF::new(
                                    slot_area.x + i as f32 * (col_w + gap),
                                    slot_area.y,
                                    col_w,
                                    slot_area.h,
                                )
                            })
                            .collect()
                    }
                };

                for (win, card) in visible.iter().zip(card_rects.into_iter()) {
                    let is_pinned = pinned_set.contains(&win.hwnd);
                    let is_sel = win.hwnd == selected_hwnd || win.hwnd == input_hwnd;
                    let is_hov = hover_pos.is_some_and(|(px, py)| card.contains(px, py));
                    let is_cropped = cropped.contains(&win.hwnd);
                    let cat = classify_stage_window(&win.exe_path, &win.title);
                    let (cr, cg, cb) = cat.color_rgb();
                    let cat_c = Color::rgba(cr, cg, cb, 1.0);

                    let (border_col, border_w) = if is_pinned {
                        (pal.gold, 1.8)
                    } else if is_sel {
                        (pal.ice, 1.8)
                    } else if is_hov {
                        (pal.ice.with_alpha(0.55), 1.3)
                    } else {
                        (pal.pill_rim, 1.0)
                    };

                    // Soft elevated floating shadow + luminous focus aura
                    if is_sel || is_pinned {
                        c.fill_rounded_rect(
                            RectF::new(card.x - 3.0, card.y - 2.0, card.w + 6.0, card.h + 5.0),
                            18.0,
                            if is_pinned {
                                pal.gold.with_alpha(0.11)
                            } else {
                                pal.ice.with_alpha(0.12)
                            },
                        );
                    }
                    c.fill_rounded_rect(
                        RectF::new(card.x - 1.0, card.y + 4.0, card.w + 2.0, card.h + 2.0),
                        17.0,
                        pal.shadow,
                    );
                    c.fill_rounded_rect(card, 16.0, pal.card_bg);
                    c.stroke_rounded_rect(card, 16.0, border_col, border_w);

                    // Sleek 36px Card Header Chrome with specular hairline
                    let hdr = RectF::new(card.x + 1.0, card.y + 1.0, card.w - 2.0, 36.0);
                    c.fill_rounded_rect(hdr, 15.0, pal.card_hdr);
                    c.draw_line(card.x, hdr.bottom(), card.right(), hdr.bottom(), pal.divider, 0.8);

                    // Traffic lights (Red=Close App, Yellow=Minimize, Green=Expand in Cockpit 1-Col)
                    let b_red = RectF::new(hdr.x + 12.0, hdr.cy() - 5.0, 10.0, 10.0);
                    let b_yel = RectF::new(hdr.x + 28.0, hdr.cy() - 5.0, 10.0, 10.0);
                    let b_grn = RectF::new(hdr.x + 44.0, hdr.cy() - 5.0, 10.0, 10.0);
                    c.fill_circle(b_red.cx(), b_red.cy(), 4.8, pal.red);
                    c.fill_circle(b_yel.cx(), b_yel.cy(), 4.8, pal.yellow);
                    c.fill_circle(b_grn.cx(), b_grn.cy(), 4.8, pal.mint);
                    hits.push((b_red.inset(-3.0, -4.0), CockpitHit::CardClose(win.hwnd)));
                    hits.push((b_yel.inset(-3.0, -4.0), CockpitHit::CardMinimize(win.hwnd)));
                    hits.push((b_grn.inset(-3.0, -4.0), CockpitHit::CardFocusInStage(win.hwnd)));

                    // App Icon + Bold App Name + Window Title Subtitle
                    let mut ix = hdr.x + 64.0;
                    if let Some(bmp) = gpu.get_cached_bitmap(&win.exe_path) {
                        c.draw_bitmap(&bmp, RectF::new(ix, hdr.cy() - 9.5, 19.0, 19.0), 1.0);
                        ix += 24.0;
                    }

                    // Right controls: [置顶/分类] [景框 (Stage LiveVisual or active crop)] [跳转 ↗]
                    let jump_btn = RectF::new(hdr.right() - 62.0, hdr.cy() - 10.5, 52.0, 21.0);
                    let mut left_of_ctrl = jump_btn.x - 6.0;
                    if feed_mode == CockpitFeedMode::LiveVisual
                        && (view_mode == CockpitViewMode::Stage || is_cropped)
                    {
                        let crop_btn = RectF::new(left_of_ctrl - 42.0, hdr.cy() - 10.5, 42.0, 21.0);
                        c.fill_rounded_rect(
                            crop_btn,
                            10.5,
                            if is_cropped { pal.gold_soft } else { pal.divider },
                        );
                        c.draw_text(
                            if is_cropped { "景框×" } else { "景框" },
                            crop_btn,
                            9.8,
                            TextWeight::Medium,
                            if is_cropped { pal.gold } else { pal.muted },
                            TextAlign::Center,
                        );
                        hits.push((crop_btn, CockpitHit::CardToggleCrop(win.hwnd)));
                        left_of_ctrl = crop_btn.x - 6.0;
                    }
                    let pin_btn = RectF::new(left_of_ctrl - 46.0, hdr.cy() - 10.5, 46.0, 21.0);
                    c.fill_rounded_rect(
                        pin_btn,
                        10.5,
                        if is_pinned { pal.gold_soft } else { cat_c.with_alpha(0.14) },
                    );
                    c.draw_text(
                        if is_pinned { "★置顶" } else { cat.badge() },
                        pin_btn,
                        9.8,
                        TextWeight::SemiBold,
                        if is_pinned { pal.gold } else { cat_c },
                        TextAlign::Center,
                    );
                    hits.push((pin_btn, CockpitHit::CardTogglePin(win.hwnd)));

                    let hov_jump = hover_pos.is_some_and(|(px, py)| jump_btn.contains(px, py));
                    c.fill_rounded_rect(
                        jump_btn,
                        10.5,
                        if hov_jump { pal.ice } else { pal.ice_soft },
                    );
                    c.draw_text(
                        "跳转 ↗",
                        jump_btn,
                        10.2,
                        TextWeight::SemiBold,
                        if hov_jump { Color::rgba(1.0, 1.0, 1.0, 0.98) } else { pal.ice },
                        TextAlign::Center,
                    );
                    hits.push((jump_btn, CockpitHit::CardJumpToApp(win.hwnd)));

                    let title_space = (pin_btn.x - ix - 8.0).max(40.0);
                    let app_w = (win.app_name.chars().count() as f32 * 8.8 + 8.0).min(title_space);
                    c.draw_text_ex(
                        &win.app_name,
                        RectF::new(ix, hdr.y, app_w, hdr.h),
                        12.2,
                        TextWeight::SemiBold,
                        pal.text,
                        TextAlign::Left,
                        false,
                        true,
                    );
                    let rem_w = title_space - app_w - 6.0;
                    if rem_w > 44.0 && !win.title.eq_ignore_ascii_case(&win.app_name) {
                        c.draw_text_ex(
                            &win.title,
                            RectF::new(ix + app_w + 6.0, hdr.y, rem_w, hdr.h),
                            10.8,
                            TextWeight::Normal,
                            pal.muted,
                            TextAlign::Left,
                            false,
                            true,
                        );
                    }
                    let unread = extract_unread_badge(&win.title);
                    if unread > 0 {
                        let ur = RectF::new(pin_btn.x - 24.0, hdr.cy() - 8.0, 20.0, 16.0);
                        c.fill_rounded_rect(ur, 8.0, pal.red);
                        c.draw_text(
                            &unread.to_string(),
                            ur,
                            9.5,
                            TextWeight::Bold,
                            Color::rgba(1.0, 1.0, 1.0, 0.98),
                            TextAlign::Center,
                        );
                    }

                    // Context-smart quick-reply footer:
                    // - Full-viewport clean cards in 6-card Spatial overview (zero clutter!)
                    // - In Stage focus/compare mode, show quick-reply bar on AI/Dev/Chat or 1-col focus cards!
                    let show_reply_footer = view_mode == CockpitViewMode::Stage
                        && (stage_cols == 1
                            || matches!(cat, StageCategory::Ai | StageCategory::Dev | StageCategory::Chat)
                            || input_hwnd == win.hwnd);
                    let footer_reserve = if show_reply_footer { 44.0 } else { 10.0 };

                    let vp = RectF::new(
                        card.x + 8.0,
                        hdr.bottom() + 7.0,
                        card.w - 16.0,
                        (card.h - 36.0 - 7.0 - footer_reserve).max(48.0),
                    );
                    card_viewports.push((vp, win.hwnd));
                    hits.push((vp, CockpitHit::CardSelectViewport(win.hwnd)));
                    c.fill_rounded_rect(vp, 10.0, pal.vp_bg);

                    if feed_mode == CockpitFeedMode::LiveVisual {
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
                    } else {
                        // Rich Native Session Stream Card
                        let mut ny = vp.y + 14.0;
                        c.fill_circle(vp.x + 18.0, ny + 8.0, 4.0, cat_c);
                        c.draw_text(
                            &format!("{}  [{}]", win.app_name, cat.badge()),
                            RectF::new(vp.x + 28.0, ny, vp.w - 40.0, 18.0),
                            13.0,
                            TextWeight::Bold,
                            pal.text,
                            TextAlign::Left,
                        );
                        ny += 26.0;
                        c.draw_text_ex(
                            &win.title,
                            RectF::new(vp.x + 14.0, ny, vp.w - 28.0, 40.0),
                            11.5,
                            TextWeight::Normal,
                            pal.muted,
                            TextAlign::Left,
                            true,
                            false,
                        );
                        ny += 46.0;

                        let low_name = win.app_name.to_ascii_lowercase();
                        let prov_lines = snap.ai_quota.providers.iter().find(|p| {
                            low_name.contains(&p.source_kind)
                                || (p.source_kind == "antigravity"
                                    && low_name.contains("antigravity"))
                                || (p.source_kind == "claude" && low_name.contains("claude"))
                                || (p.source_kind == "codex" && low_name.contains("codex"))
                        });
                        if let Some(p) = prov_lines {
                            for line in p.recent_lines.iter().take(4) {
                                if ny + 22.0 > vp.bottom() - 38.0 {
                                    break;
                                }
                                c.draw_text(
                                    &format!("• {line}"),
                                    RectF::new(vp.x + 14.0, ny, vp.w - 28.0, 18.0),
                                    11.0,
                                    TextWeight::Normal,
                                    pal.text.with_alpha(0.86),
                                    TextAlign::Left,
                                );
                                ny += 22.0;
                            }
                        } else {
                            c.draw_text(
                                "双击放大聚焦 | 右上「跳转 ↗」原位切换 | 1/2/3 键快捷分栏",
                                RectF::new(vp.x + 14.0, ny, vp.w - 28.0, 20.0),
                                11.0,
                                TextWeight::Normal,
                                pal.muted,
                                TextAlign::Left,
                            );
                        }

                        if vp.h > 130.0 {
                            let mut qpx = vp.x + 12.0;
                            let qpy = vp.bottom() - 32.0;
                            for &prompt in STAGE_QUICK_PROMPTS.iter().take(3) {
                                let pw = (prompt.chars().count() as f32 * 10.5 + 22.0).clamp(52.0, 124.0);
                                if qpx + pw > vp.right() - 12.0 {
                                    break;
                                }
                                let qr = RectF::new(qpx, qpy, pw, 22.0);
                                let hov = hover_pos.is_some_and(|(px, py)| qr.contains(px, py));
                                c.fill_rounded_rect(
                                    qr,
                                    11.0,
                                    if hov { pal.gold_soft } else { pal.pill_bg },
                                );
                                c.stroke_rounded_rect(
                                    qr,
                                    11.0,
                                    if hov { pal.gold } else { pal.pill_rim },
                                    1.0,
                                );
                                c.draw_text(
                                    prompt,
                                    qr,
                                    10.0,
                                    TextWeight::Medium,
                                    if hov { pal.gold } else { pal.muted },
                                    TextAlign::Center,
                                );
                                hits.push((qr, CockpitHit::CardQuickPrompt(win.hwnd, prompt.to_string())));
                                qpx += pw + 6.0;
                            }
                        }
                    }

                    if show_reply_footer {
                        let foot = RectF::new(card.x + 8.0, card.bottom() - 35.0, card.w - 16.0, 27.0);
                        let send_btn = RectF::new(foot.right() - 52.0, foot.y, 52.0, foot.h);
                        let inp_r = RectF::new(foot.x, foot.y, foot.w - 58.0, foot.h);
                        let is_typing = input_hwnd == win.hwnd;
                        c.fill_rounded_rect(inp_r, 9.0, pal.pill_bg);
                        if is_typing {
                            c.stroke_rounded_rect(inp_r, 9.0, pal.ice, 1.3);
                        }
                        let draft = drafts.get(&win.hwnd).map(|s| s.as_str()).unwrap_or("");
                        let ph = format!("发送指令到 {}...", win.app_name);
                        if let Some(pos) = c.draw_editable_text(
                            draft,
                            if is_typing { &ime_preedit } else { "" },
                            &ph,
                            inp_r.inset(10.0, 0.0),
                            11.0,
                            TextWeight::Normal,
                            pal.text,
                            pal.muted,
                            pal.ice,
                            is_typing,
                            false,
                            true,
                            false,
                        ) {
                            ime_caret = Some(pos);
                        }
                        hits.push((inp_r, CockpitHit::CardInputFocus(win.hwnd)));

                        c.fill_rounded_rect(
                            send_btn,
                            9.0,
                            if !draft.is_empty() { pal.gold } else { pal.pill_bg },
                        );
                        c.draw_text(
                            "发送",
                            send_btn,
                            11.0,
                            TextWeight::SemiBold,
                            if !draft.is_empty() {
                                pal.on_gold
                            } else {
                                pal.muted
                            },
                            TextAlign::Center,
                        );
                        hits.push((send_btn, CockpitHit::CardSendReply(win.hwnd)));
                    }
                }
            }

            // 4. Right-Side Transfer Basket & Clipboard Drawer (1-Column Stage Focus)
            if has_basket {
                let drawer = RectF::new(slot_area.right() + 12.0, area.y, basket_w, area.h);
                c.fill_rounded_rect(
                    RectF::new(drawer.x - 1.0, drawer.y + 4.0, drawer.w + 2.0, drawer.h + 2.0),
                    17.0,
                    pal.shadow,
                );
                c.fill_rounded_rect(drawer, 16.0, pal.card_bg);
                c.stroke_rounded_rect(drawer, 16.0, pal.pill_rim, 1.0);

                let dhdr = RectF::new(drawer.x + 12.0, drawer.y + 12.0, drawer.w - 24.0, 26.0);
                c.draw_text(
                    "中转篮 & 剪贴板",
                    RectF::new(dhdr.x, dhdr.y, 146.0, dhdr.h),
                    13.0,
                    TextWeight::Bold,
                    pal.text,
                    TextAlign::Left,
                );
                let cap_btn = RectF::new(dhdr.right() - 86.0, dhdr.y + 2.0, 86.0, 22.0);
                c.fill_rounded_rect(cap_btn, 11.0, pal.ice_soft);
                c.stroke_rounded_rect(cap_btn, 11.0, pal.ice.with_alpha(0.6), 1.0);
                c.draw_text(
                    "+ 采集剪贴板",
                    cap_btn,
                    10.0,
                    TextWeight::SemiBold,
                    pal.ice,
                    TextAlign::Center,
                );
                hits.push((cap_btn, CockpitHit::CaptureClipboard));

                let mut cy = dhdr.bottom() + 12.0;
                c.draw_text(
                    "快捷指令 | 点击直发当前窗口",
                    RectF::new(drawer.x + 12.0, cy, drawer.w - 24.0, 16.0),
                    10.0,
                    TextWeight::Medium,
                    pal.muted,
                    TextAlign::Left,
                );
                cy += 20.0;
                for &prompt in STAGE_QUICK_PROMPTS {
                    if cy + 28.0 > drawer.bottom() - 12.0 {
                        break;
                    }
                    let pr = RectF::new(drawer.x + 12.0, cy, drawer.w - 24.0, 27.0);
                    let hov = hover_pos.is_some_and(|(px, py)| pr.contains(px, py));
                    c.fill_rounded_rect(pr, 9.0, if hov { pal.gold_soft } else { pal.pill_bg });
                    c.stroke_rounded_rect(pr, 9.0, if hov { pal.gold } else { pal.pill_rim }, 1.0);
                    c.draw_text(
                        &format!("⚡ {prompt}"),
                        pr.inset(10.0, 0.0),
                        11.0,
                        TextWeight::Medium,
                        if hov { pal.gold } else { pal.text },
                        TextAlign::Left,
                    );
                    hits.push((pr, CockpitHit::SendBasketItem(prompt.to_string())));
                    cy += 33.0;
                }

                cy += 6.0;
                c.draw_text(
                    "剪贴板快照 | 点击一键投递",
                    RectF::new(drawer.x + 12.0, cy, drawer.w - 24.0, 16.0),
                    10.0,
                    TextWeight::Medium,
                    pal.muted,
                    TextAlign::Left,
                );
                cy += 20.0;
                if basket.is_empty() {
                    c.draw_text(
                        "复制文字后点上方「采集剪贴板」",
                        RectF::new(drawer.x + 12.0, cy, drawer.w - 24.0, 22.0),
                        10.5,
                        TextWeight::Normal,
                        pal.muted,
                        TextAlign::Left,
                    );
                    cy += 28.0;
                } else {
                    for (bi, item) in basket.iter().take(4).enumerate() {
                        if cy + 52.0 > drawer.bottom() - 70.0 {
                            break;
                        }
                        let br = RectF::new(drawer.x + 12.0, cy, drawer.w - 24.0, 48.0);
                        let hov = hover_pos.is_some_and(|(px, py)| br.contains(px, py));
                        c.fill_rounded_rect(br, 10.0, if hov { pal.ice_soft } else { pal.pill_bg });
                        c.stroke_rounded_rect(br, 10.0, if hov { pal.ice } else { pal.pill_rim }, 1.0);
                        let preview: String = item.lines().next().unwrap_or(item).chars().take(28).collect();
                        c.draw_text(
                            &preview,
                            RectF::new(br.x + 10.0, br.y + 6.0, br.w - 34.0, 18.0),
                            11.0,
                            TextWeight::SemiBold,
                            pal.text,
                            TextAlign::Left,
                        );
                        c.draw_text(
                            &format!("点击投递到 {active_app_label}"),
                            RectF::new(br.x + 10.0, br.y + 26.0, br.w - 34.0, 15.0),
                            9.5,
                            TextWeight::Normal,
                            pal.muted,
                            TextAlign::Left,
                        );
                        let del_r = RectF::new(br.right() - 22.0, br.y + 6.0, 16.0, 16.0);
                        c.draw_text("×", del_r, 11.0, TextWeight::Bold, pal.muted, TextAlign::Center);
                        hits.push((del_r, CockpitHit::RemoveBasketItem(bi)));
                        hits.push((br, CockpitHit::SendBasketItem(item.clone())));
                        cy += 54.0;
                    }
                }

                if let Some(latest_dl) = snap.downloads.first() {
                    if cy + 44.0 <= drawer.bottom() - 8.0 {
                        let name = Path::new(latest_dl)
                            .file_name()
                            .and_then(|s| s.to_str())
                            .unwrap_or("最近下载");
                        let dr = RectF::new(drawer.x + 12.0, drawer.bottom() - 48.0, drawer.w - 24.0, 36.0);
                        c.fill_rounded_rect(dr, 10.0, pal.pill_bg);
                        c.stroke_rounded_rect(dr, 10.0, pal.pill_rim, 1.0);
                        c.draw_text(
                            &format!("↓ {name}"),
                            dr.inset(10.0, 0.0),
                            10.5,
                            TextWeight::Medium,
                            pal.muted,
                            TextAlign::Left,
                        );
                        hits.push((dr, CockpitHit::OpenLatestDownload(latest_dl.clone())));
                    }
                }
            }

            // 5. Streamlined 44px Bottom Rail (Launchpad + Quick Pins | Draggable App Capsules | Compact Telemetry + Page Progress)
            let rail = RectF::new(16.0, rail_y, w - 32.0, rail_h);
            c.fill_rounded_rect(
                RectF::new(rail.x - 1.0, rail.y + 3.0, rail.w + 2.0, rail.h + 2.0),
                23.0,
                pal.shadow,
            );
            c.fill_rounded_rect(rail, 22.0, pal.rail_bg);
            c.stroke_rounded_rect(rail, 22.0, pal.pill_rim, 1.0);

            let mut rx = rail.x + 8.0;
            let lp_btn = RectF::new(rx, rail.cy() - 14.0, 28.0, 28.0);
            c.draw_launchpad_icon(lp_btn);
            hits.push((lp_btn.inset(-2.0, -2.0), CockpitHit::OpenLaunchpad));
            rx += 36.0;

            if !quick_unopened_pins.is_empty() {
                for (name, path) in &quick_unopened_pins {
                    let qr = RectF::new(rx, rail.cy() - 13.0, 26.0, 26.0);
                    if let Some(bmp) = gpu.get_cached_bitmap(path) {
                        c.draw_bitmap(&bmp, qr, 0.92);
                    } else {
                        c.fill_rounded_rect(qr, 7.0, pal.pill_bg);
                        let ch = name.chars().next().unwrap_or('A').to_string();
                        c.draw_text(&ch, qr, 11.0, TextWeight::Bold, pal.text, TextAlign::Center);
                    }
                    hits.push((qr.inset(-2.0, -2.0), CockpitHit::LaunchQuickApp(path.clone())));
                    rx += 30.0;
                }
                c.draw_line(rx + 2.0, rail.y + 10.0, rx + 2.0, rail.bottom() - 10.0, pal.divider, 1.0);
                rx += 10.0;
            }

            let prev_btn = RectF::new(rx, rail.cy() - 13.0, 24.0, 26.0);
            c.draw_text(
                "‹",
                prev_btn,
                18.0,
                TextWeight::Bold,
                if scroll_off > 0 { pal.text } else { pal.muted.with_alpha(0.35) },
                TextAlign::Center,
            );
            hits.push((prev_btn, CockpitHit::RailPrevPage));
            rx += 26.0;

            // Rightmost Compact Telemetry + Page Counter + Golden Progress Slider + `>`
            let delay_txt = match snap.proxy.delay_ms {
                Some(ms) => format!("{ms}ms"),
                None => if snap.proxy.active { "代理".into() } else { "直连".into() },
            };
            let tel_txt = format!(
                "CPU {}% | {:.1}G | {}",
                snap.stats.cpu_pct, snap.stats.ram_used_gb, delay_txt
            );
            let tel_r = RectF::new(rail.right() - 166.0, rail.cy() - 12.0, 154.0, 24.0);
            c.draw_text(
                &tel_txt,
                tel_r,
                10.0,
                TextWeight::Medium,
                pal.muted,
                TextAlign::Right,
            );
            hits.push((tel_r, CockpitHit::RefreshAll));

            let page_pill = RectF::new(tel_r.x - 58.0, rail.cy() - 12.0, 50.0, 24.0);
            let show_from = if total_wins == 0 { 0 } else { scroll_off + 1 };
            let show_to = (scroll_off + visible.len()).min(total_wins);
            c.fill_rounded_rect(page_pill, 12.0, pal.pill_bg);
            c.draw_text(
                &format!("{show_from}-{show_to}/{total_wins}"),
                page_pill,
                10.2,
                TextWeight::SemiBold,
                pal.muted,
                TextAlign::Center,
            );

            let prog_track = RectF::new(page_pill.x - 74.0, rail.cy() - 3.0, 66.0, 6.0);
            c.fill_rounded_rect(prog_track, 3.0, pal.divider);
            let frac_start = if total_wins > 0 {
                scroll_off as f32 / total_wins as f32
            } else {
                0.0
            };
            let frac_len = if total_wins > 0 {
                (visible.len() as f32 / total_wins as f32).clamp(0.18, 1.0)
            } else {
                1.0
            };
            let thumb_x = prog_track.x + prog_track.w * frac_start;
            let thumb_w = (prog_track.w * frac_len).min(prog_track.right() - thumb_x).max(12.0);
            c.fill_rounded_rect(RectF::new(thumb_x, prog_track.y, thumb_w, 6.0), 3.0, pal.gold);

            let next_btn = RectF::new(prog_track.x - 28.0, rail.cy() - 13.0, 24.0, 26.0);
            c.draw_text(
                "›",
                next_btn,
                18.0,
                TextWeight::Bold,
                if scroll_off + ps < total_wins {
                    pal.text
                } else {
                    pal.muted.with_alpha(0.35)
                },
                TextAlign::Center,
            );
            hits.push((next_btn, CockpitHit::RailNextPage));

            // Center App Capsule Track (Amber-Gold Lock Zone | Divider | Normal Ice-Blue Zone)
            let track_max_x = next_btn.x - 8.0;
            let mut drew_pin_divider = false;
            let pinned_count = ordered.iter().filter(|w| pinned_set.contains(&w.hwnd)).count();

            for (idx, win) in ordered.iter().enumerate() {
                let is_pinned = pinned_set.contains(&win.hwnd);
                if pinned_count > 0 && idx == pinned_count && !drew_pin_divider {
                    drew_pin_divider = true;
                    if rx + 10.0 < track_max_x {
                        let dx = rx + 3.0;
                        c.draw_line(dx, rail.y + 9.0, dx, rail.bottom() - 9.0, pal.gold, 1.6);
                        rail_lock_divider_x = Some(dx);
                        rx += 10.0;
                    }
                }
                let is_sel = win.hwnd == selected_hwnd;
                let in_view = idx >= scroll_off && idx < scroll_off + visible.len();
                let short_name: String = win.app_name.chars().take(10).collect();
                let cap_w = (short_name.chars().count() as f32 * 8.2 + if is_pinned { 56.0 } else { 44.0 })
                    .clamp(78.0, 146.0);
                if rx + cap_w > track_max_x {
                    break;
                }
                let cap = RectF::new(rx, rail.cy() - 15.0, cap_w, 30.0);
                let hov = hover_pos.is_some_and(|(px, py)| cap.contains(px, py));

                if is_pinned {
                    c.fill_gradient_rounded_rect(
                        cap,
                        15.0,
                        pal.gold.with_alpha(if is_sel { 0.28 } else { 0.18 }),
                        pal.gold.with_alpha(0.08),
                    );
                    c.stroke_rounded_rect(cap, 15.0, pal.gold, if is_sel { 1.8 } else { 1.3 });
                } else if is_sel {
                    c.fill_gradient_rounded_rect(
                        cap,
                        15.0,
                        pal.ice.with_alpha(0.28),
                        pal.ice.with_alpha(0.10),
                    );
                    c.stroke_rounded_rect(cap, 15.0, pal.ice, 1.6);
                } else if in_view || hov {
                    c.fill_rounded_rect(cap, 15.0, pal.pill_bg);
                    c.stroke_rounded_rect(cap, 15.0, pal.pill_rim, 1.0);
                }

                let mut cx = cap.x + 8.0;
                if is_pinned {
                    c.draw_text("★", RectF::new(cx, cap.y, 12.0, cap.h), 10.0, TextWeight::Bold, pal.gold, TextAlign::Center);
                    cx += 13.0;
                }
                if let Some(bmp) = gpu.get_cached_bitmap(&win.exe_path) {
                    c.draw_bitmap(&bmp, RectF::new(cx, cap.cy() - 8.5, 17.0, 17.0), 1.0);
                    cx += 21.0;
                }
                c.draw_text(
                    &short_name,
                    RectF::new(cx, cap.y, (cap.right() - cx - 14.0).max(24.0), cap.h),
                    11.0,
                    if is_sel || is_pinned {
                        TextWeight::SemiBold
                    } else {
                        TextWeight::Medium
                    },
                    if is_sel || is_pinned || in_view {
                        pal.text
                    } else {
                        pal.muted
                    },
                    TextAlign::Left,
                );
                if is_pinned {
                    c.fill_circle(cap.right() - 8.0, cap.cy(), 2.8, pal.gold);
                } else if is_sel {
                    c.fill_circle(cap.right() - 8.0, cap.cy(), 2.8, pal.ice);
                }

                rail_slots.push(RailSlotRect {
                    rect: cap,
                    hwnd: win.hwnd,
                });
                hits.push((cap, CockpitHit::RailSelect(win.hwnd)));
                rx += cap_w + 6.0;
            }
        });

        if let Some(bg_bmp) = baked_new_bg {
            self.backdrop_cache = Some((bg_key, bg_bmp));
        }

        if !thumb_slots.is_empty() {
            self.dwm_thumbs
                .sync_slots_ex(self.win.hwnd_isize(), &thumb_slots);
        } else {
            self.dwm_thumbs.clear();
        }

        if let Some((cx, cy, lh)) = ime_caret {
            self.win.set_ime_caret(cx, cy, lh);
        } else {
            self.win.clear_ime_caret();
        }
        self.hits = hits;
        self.card_viewports = card_viewports;
        self.rail_slots = rail_slots;
        self.rail_lock_divider_x = rail_lock_divider_x;
        self.dirty = false;
    }
}

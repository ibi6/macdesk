//! View-only code. Reuse the original tab IDs, hit types and action dispatcher.
use super::*;
use chrono::{Datelike, Local};

const WHITE: Color = Color::rgba(1.0, 1.0, 1.0, 1.0);
const BLUE: Color = Color::rgb_u8(23, 110, 241, 1.0);
pub(super) const RAIL: f32 = 218.0;
pub(super) const HEAD: f32 = 64.0;
pub(super) const ORDER: [usize; 13] = [0, 1, 2, 12, 3, 4, 5, 6, 7, 8, 9, 10, 11];
pub(super) const PRESETS: [(&str, &str); 4] = [
    ("macOS 磨砂", "macos_frosted"),
    ("macOS 液态", "macos_liquid"),
    ("Win11 现代", "win11_mica"),
    ("Fluent 亚克力", "win11_acrylic"),
];
type Hits = Vec<(RectF, SettingHit)>;

pub(super) fn content_box(root: RectF) -> RectF {
    RectF::new(
        root.x + RAIL + 26.0,
        root.y + 16.0,
        root.w - RAIL - 52.0,
        root.h - 34.0,
    )
}
pub(super) fn form_box(content: RectF) -> RectF {
    RectF::new(
        content.x,
        content.y + HEAD,
        content.w,
        (content.h - HEAD).max(100.0),
    )
}
pub(super) fn paint_theme(base: &Theme) -> Theme {
    let mut t = *base;
    t.accent = if t.dark {
        Color::rgb_u8(93, 160, 255, 1.0)
    } else {
        BLUE
    };
    t.text = if t.dark {
        Color::rgb_u8(240, 244, 250, 1.0)
    } else {
        Color::rgb_u8(24, 32, 46, 1.0)
    };
    t.text_muted = if t.dark {
        Color::rgb_u8(173, 186, 204, 1.0)
    } else {
        Color::rgb_u8(91, 105, 126, 1.0)
    };
    t
}

fn badge_colors(n: usize) -> (Color, Color) {
    match n {
        0 => (Color::rgb_u8(42, 148, 255, 1.0), Color::rgb_u8(0, 102, 230, 1.0)),   // 快速设置
        1 => (Color::rgb_u8(198, 86, 255, 1.0), Color::rgb_u8(138, 44, 226, 1.0)),  // 壁纸与桌面
        2 => (Color::rgb_u8(36, 184, 255, 1.0), Color::rgb_u8(2, 132, 216, 1.0)),   // 程序坞 Dock
        3 => (Color::rgb_u8(102, 118, 142, 1.0), Color::rgb_u8(68, 82, 104, 1.0)),  // 顶部菜单栏
        4 => (Color::rgb_u8(54, 60, 74, 1.0), Color::rgb_u8(24, 28, 38, 1.0)),      // 灵动岛
        5 => (Color::rgb_u8(255, 148, 38, 1.0), Color::rgb_u8(232, 96, 0, 1.0)),    // 桌面小组件
        6 => (Color::rgb_u8(148, 94, 255, 1.0), Color::rgb_u8(106, 40, 218, 1.0)),  // 台前与 AI
        7 => (Color::rgb_u8(90, 102, 120, 1.0), Color::rgb_u8(56, 65, 82, 1.0)),    // 快捷键与触发角
        8 => (Color::rgb_u8(24, 186, 232, 1.0), Color::rgb_u8(2, 126, 198, 1.0)),   // 更新与关于
        9 => (Color::rgb_u8(234, 156, 30, 1.0), Color::rgb_u8(184, 106, 10, 1.0)),  // 运行日志
        10 => (Color::rgb_u8(48, 206, 104, 1.0), Color::rgb_u8(21, 156, 68, 1.0)),  // 应用兼容性
        11 => (Color::rgb_u8(26, 196, 168, 1.0), Color::rgb_u8(11, 142, 122, 1.0)), // AI 显示与排序
        12 => (Color::rgb_u8(92, 108, 255, 1.0), Color::rgb_u8(58, 68, 216, 1.0)),  // 主副屏
        _ => (Color::rgb_u8(100, 116, 139, 1.0), Color::rgb_u8(71, 85, 105, 1.0)),
    }
}

fn icon(c: &GlassCanvas<'_>, n: usize, x: f32, y: f32, size: f32, alpha: f32, dark: bool) {
    use macdesk_gfx::symbols::Symbol;
    let s = size.clamp(16.0, 23.0);
    let rad = s * 0.27;
    let badge = RectF::new(x - s * 0.5, y - s * 0.5, s, s);
    let (top, bot) = badge_colors(n);
    c.fill_rounded_rect(
        RectF::new(badge.x, badge.y + 0.8, badge.w, badge.h),
        rad,
        Color::rgba(0.0, 0.0, 0.0, (if dark { 0.30 } else { 0.14 }) * alpha),
    );
    c.fill_gradient_rounded_rect(badge, rad, top.with_alpha(alpha), bot.with_alpha(alpha));
    c.stroke_rounded_rect(
        badge.inset(0.4, 0.4),
        rad - 0.4,
        WHITE.with_alpha(0.28 * alpha),
        0.75,
    );
    let g_side = s * 0.62;
    let g_rect = RectF::new(x - g_side * 0.5, y - g_side * 0.5, g_side, g_side);
    let fg = WHITE.with_alpha(0.97 * alpha);
    match n {
        0 => c.draw_controls_pills_glyph(g_rect, fg),
        5 => c.draw_launchpad_glyph(g_rect, fg),
        6 => c.draw_stage_glyph(g_rect, fg),
        _ => {
            let symbol = match n {
                1 => Symbol::Wallpaper,
                2 => Symbol::Dock,
                3 => Symbol::MenuBar,
                4 => Symbol::Island,
                7 => Symbol::Keyboard,
                8 => Symbol::Updates,
                9 => Symbol::Logs,
                10 => Symbol::Compatibility,
                11 => Symbol::Statistics,
                12 => Symbol::Display,
                _ => Symbol::Search,
            };
            c.draw_symbol(symbol, g_rect, fg);
        }
    }
}

pub(super) fn nav_row(sb: RectF, index: usize) -> RectF {
    let step = ((sb.h - 184.0) / 13.0).clamp(20.0, 45.0);
    let breaks = [4, 8, 11].iter().filter(|&&x| index >= x).count() as f32;
    RectF::new(
        sb.x + 12.0,
        sb.y + 105.0 + index as f32 * step + breaks * 9.0,
        sb.w - 24.0,
        step - 2.0,
    )
}

#[allow(clippy::too_many_arguments)]
pub(super) fn sidebar(
    c: &GlassCanvas<'_>,
    root: RectF,
    t: &Theme,
    tab: usize,
    hover: Option<(f32, f32)>,
    query: &str,
    update: bool,
    hits: &mut Hits,
) -> RectF {
    let sb = RectF::new(root.x, root.y, RAIL, root.h);
    let (a, b, ink, edge) = if t.dark {
        (
            Color::rgb_u8(33, 42, 57, 0.98),
            Color::rgb_u8(24, 31, 45, 0.98),
            Color::rgb_u8(208, 219, 236, 1.0),
            WHITE.with_alpha(0.10),
        )
    } else {
        (
            Color::rgb_u8(236, 243, 254, 0.99),
            Color::rgb_u8(233, 239, 251, 0.99),
            Color::rgb_u8(52, 65, 87, 1.0),
            Color::rgb_u8(216, 224, 237, 1.0),
        )
    };
    c.fill_gradient_rounded_rect(sb, 19.0, a, b);
    c.fill_gradient_rounded_rect(RectF::new(sb.right() - 24.0, sb.y, 24.0, sb.h), 0.0, a, b);
    c.draw_line(
        sb.right(),
        sb.y + 1.0,
        sb.right(),
        sb.bottom() - 1.0,
        edge,
        0.9,
    );
    let mark = RectF::new(sb.x + 20.0, sb.y + 17.0, 34.0, 34.0);
    c.draw_macdesk_logo(mark.cx(), mark.cy(), mark.w + 4.0, WHITE);
    c.draw_text(
        "MacDesk",
        RectF::new(sb.x + 63.0, mark.y, sb.w - 70.0, mark.h),
        20.0,
        TextWeight::Bold,
        t.text,
        TextAlign::Left,
    );
    let labels = SettingsView::tab_labels();
    let matched = SettingsView::search_matches(query);
    for (i, &idx) in ORDER.iter().enumerate() {
        let r = nav_row(sb, i);
        if [4, 8, 11].contains(&i) {
            c.draw_line(
                r.x + 10.0,
                r.y - 5.5,
                r.right() - 10.0,
                r.y - 5.5,
                edge,
                0.8,
            );
        }
        let active = tab == idx;
        if active || hover.is_some_and(|(x, y)| r.contains(x, y)) {
            c.fill_rounded_rect(
                r,
                8.0,
                if active {
                    t.accent.with_alpha(if t.dark { 0.20 } else { 0.115 })
                } else {
                    ink.with_alpha(0.068)
                },
            );
        }
        if active {
            c.fill_rounded_rect(
                RectF::new(r.x, r.y + r.h * 0.24, 3.2, r.h * 0.52),
                1.6,
                t.accent,
            )
        }
        let dim = !query.is_empty() && !matched.contains(&idx);
        let col = if active {
            t.accent
        } else if dim {
            ink.with_alpha(0.38)
        } else {
            ink
        };
        let badge_size = (r.h - 10.0).clamp(16.0, 22.0);
        icon(c, idx, r.x + 22.0, r.cy(), badge_size, if dim { 0.42 } else { 1.0 }, t.dark);
        c.draw_text(
            labels[idx],
            RectF::new(r.x + 44.0, r.y, r.w - 54.0, r.h),
            14.0,
            if active {
                TextWeight::SemiBold
            } else {
                TextWeight::Normal
            },
            col,
            TextAlign::Left,
        );
        if idx == 8 && update {
            c.fill_circle(r.right() - 14.0, r.cy(), 3.3, t.accent)
        }
        hits.push((r, SettingHit::Tab(idx)));
    }
    let foot = RectF::new(sb.x + 13.0, sb.bottom() - 48.0, sb.w - 26.0, 36.0);
    if hover.is_some_and(|(x, y)| foot.contains(x, y)) {
        c.fill_rounded_rect(foot, 8.0, t.accent.with_alpha(0.09))
    }
    c.draw_text(
        GITHUB_REPO,
        RectF::new(foot.x + 8.0, foot.y, foot.w - 72.0, foot.h),
        12.4,
        TextWeight::SemiBold,
        t.text_muted,
        TextAlign::Left,
    );
    c.draw_text(
        concat!("v", env!("CARGO_PKG_VERSION")),
        foot.inset(8.0, 0.0),
        11.6,
        TextWeight::Normal,
        t.text_muted,
        TextAlign::Right,
    );
    hits.push((
        foot,
        SettingHit::Action(AppAction::OpenUrl(GITHUB_URL.into())),
    ));
    RectF::new(sb.x + 15.0, sb.y + 63.0, sb.w - 30.0, 32.0)
}

pub(super) fn search(
    c: &GlassCanvas<'_>,
    r: RectF,
    t: &Theme,
    q: &str,
    pre: &str,
    focused: bool,
    hits: &mut Hits,
) -> Option<(f32, f32, f32)> {
    c.fill_rounded_rect(
        r,
        8.0,
        if t.dark {
            WHITE.with_alpha(0.07)
        } else {
            WHITE.with_alpha(0.92)
        },
    );
    c.stroke_rounded_rect(
        r.inset(0.5, 0.5),
        8.0,
        if focused {
            t.accent
        } else {
            t.text_muted.with_alpha(0.19)
        },
        if focused { 1.4 } else { 0.9 },
    );
    c.draw_symbol(
        macdesk_gfx::symbols::Symbol::Search,
        RectF::new(r.x + 8.5, r.cy() - 7.5, 15.0, 15.0),
        t.text_muted,
    );
    let empty = q.is_empty() && pre.is_empty();
    if empty && !focused {
        let tag = RectF::new(r.right() - 49.0, r.y + 7.0, 41.0, 18.0);
        c.fill_rounded_rect(tag, 4.0, t.text_muted.with_alpha(0.09));
        c.draw_text(
            "Ctrl K",
            tag,
            10.0,
            TextWeight::Medium,
            t.text_muted,
            TextAlign::Center,
        );
    }
    let caret = c.draw_editable_text(
        q,
        pre,
        "搜索设置",
        RectF::new(r.x + 30.0, r.y, r.w - 60.0, r.h),
        12.0,
        TextWeight::Normal,
        t.text,
        t.text_muted,
        t.accent,
        focused,
        false,
        true,
        false,
    );
    hits.push((r, SettingHit::FocusSearch));
    if !empty {
        let clear = RectF::new(r.right() - 27.0, r.y + 4.0, 24.0, 24.0);
        c.draw_text(
            "×",
            clear,
            16.0,
            TextWeight::Medium,
            t.text_muted,
            TextAlign::Center,
        );
        hits.push((clear, SettingHit::ClearSearch));
    }
    caret
}

// The images are compiled into the binary. A frame only looks up cached resources.
// Never read the desktop image, query Explorer, or allocate a new render target here.
const ART: [(&str, &[u8]); 5] = [
    (
        "prefs:peaks",
        include_bytes!("../../../../../assets/prefs/peaks.jpg"),
    ),
    (
        "prefs:forest",
        include_bytes!("../../../../../assets/prefs/forest.jpg"),
    ),
    (
        "prefs:light",
        include_bytes!("../../../../../assets/prefs/light.jpg"),
    ),
    (
        "prefs:blue",
        include_bytes!("../../../../../assets/prefs/blue.jpg"),
    ),
    (
        "prefs:dusk",
        include_bytes!("../../../../../assets/prefs/dusk.jpg"),
    ),
];

pub(super) fn illustration(c: &GlassCanvas<'_>, gpu: &GpuDevice, r: RectF, i: usize, rad: f32) {
    let (key, bytes) = ART[i];
    let image = gpu.get_cached_bitmap(key).or_else(|| {
        let b = macdesk_win32::icons::settings_art_bgra(bytes)?;
        gpu.get_or_upload_bgra(key, b.width, b.height, &b.pixels)
    });
    if let Some(b) = image {
        c.draw_cover_rounded(&b, r, rad, if i == 0 { 0.34 } else { 0.5 });
    } else {
        c.fill_gradient_rounded_rect(
            r,
            rad,
            Color::rgb_u8(89, 139, 205, 1.0),
            Color::rgb_u8(40, 53, 93, 1.0),
        )
    }
}

pub(super) fn release_art(gpu: &GpuDevice) {
    for (key, _) in ART {
        gpu.forget_bitmap(key);
    }
}

fn preview_dock(c: &GlassCanvas<'_>, gpu: &GpuDevice, r: RectF, cfg: &MacDeskConfig, t: &Theme) {
    let d = &cfg.dock;
    if !d.enabled {
        return;
    }
    let win = cfg.icon_style == "win11";
    let keys = if win {
        [
            "win11:explorer",
            "",
            "win11:downloads",
            "win11:trash_empty",
            "win11:settings",
        ]
    } else {
        [
            "sys:finder",
            "sys:launchpad",
            "sys:downloads",
            "sys:trash_empty",
            "sys:settings",
        ]
    };
    let available: Vec<_> = cfg
        .pins
        .iter()
        .filter_map(|pin| gpu.get_cached_bitmap(&pin.path))
        .take(5)
        .collect();
    let count = [
        d.show_finder,
        d.show_launchpad,
        d.show_downloads,
        d.show_trash,
        d.show_settings,
    ]
    .into_iter()
    .filter(|v| *v)
    .count()
        + available.len();
    if count == 0 {
        return;
    }
    let side = (d.icon_size * 0.61).clamp(21.0, 39.0).min(r.h * 0.17);
    let gap = (d.icon_gap * 0.75 + 3.0).clamp(4.0, 13.0);
    let width = (side + gap) * count as f32 - gap + 20.0;
    let bar = RectF::new(
        r.cx() - width * 0.5,
        r.bottom() - side - 20.0 - (d.bottom_offset * 0.5).clamp(0.0, 12.0),
        width,
        side + 12.0,
    );
    let alpha = (cfg.glass_opacity as f32 * 0.003 + d.opacity as f32 * 0.003).clamp(0.15, 0.80);
    let tint = if t.dark {
        Color::rgb_u8(25, 34, 57, alpha + 0.12)
    } else {
        Color::rgb_u8(233, 243, 255, alpha)
    };
    let round = if cfg.glass_style == "mica" {
        8.0
    } else {
        bar.h * 0.36
    };
    c.fill_rounded_rect(bar, round, tint);
    c.stroke_rounded_rect(
        bar.inset(0.5, 0.5),
        round,
        WHITE.with_alpha(if cfg.glass_style == "liquid" {
            0.88
        } else {
            0.54
        }),
        1.0,
    );
    let mut x = bar.x + 10.0;
    let mut next = || {
        let rect = RectF::new(x, bar.y + 6.0, side, side);
        x += side + gap;
        rect
    };
    let builtin = |id: usize, b: RectF| {
        if !keys[id].is_empty() {
            if let Some(bmp) = gpu.get_cached_bitmap(keys[id]) {
                c.draw_bitmap(&bmp, b, 1.0);
                return;
            }
        }
        match id {
            0 => c.draw_finder_icon(b),
            1 if win => c.draw_win11_start_icon(b),
            1 => c.draw_launchpad_icon(b),
            2 => c.draw_downloads_icon(b),
            3 => c.draw_trash_icon(b, false),
            _ => c.draw_settings_icon(b),
        }
    };
    if d.show_finder {
        builtin(0, next());
    }
    if d.show_launchpad {
        builtin(1, next());
    }
    for b in available {
        c.draw_bitmap(&b, next(), 1.0);
    }
    if d.show_downloads {
        builtin(2, next());
    }
    if d.show_trash {
        builtin(3, next());
    }
    if d.show_settings {
        builtin(4, next());
    }
}

pub(super) fn has_clock(cfg: &MacDeskConfig) -> bool {
    cfg.widgets.enabled
        && if cfg.widgets.items.is_empty() {
            cfg.widgets.clock
        } else {
            cfg.widgets.items.iter().any(|w| w.kind == "clock")
        }
}

fn hero(
    c: &GlassCanvas<'_>,
    gpu: &GpuDevice,
    cfg: &MacDeskConfig,
    snap: &AppSnapshot,
    r: RectF,
    t: &Theme,
    hits: &mut Hits,
) {
    let current = snap
        .wallpapers
        .iter()
        .find(|w| {
            !snap.current_wallpaper.is_empty()
                && w.path.eq_ignore_ascii_case(&snap.current_wallpaper)
        })
        .and_then(|w| gpu.get_cached_bitmap(&w.thumb_key));
    if let Some(b) = current {
        c.draw_cover_rounded(&b, r, 15.0, 0.41)
    } else {
        illustration(c, gpu, r, 0, 15.0)
    }
    c.fill_gradient_rounded_rect(
        r,
        15.0,
        Color::rgb_u8(15, 35, 73, 0.16),
        Color::rgb_u8(12, 24, 49, 0.06),
    );
    let now = Local::now();
    let time = now
        .format(if cfg.menubar.hour24 {
            "%H:%M"
        } else {
            "%I:%M %p"
        })
        .to_string();
    let date = format!(
        "{}月{}日    星期{}",
        now.month(),
        now.day(),
        ["日", "一", "二", "三", "四", "五", "六"][now.weekday().num_days_from_sunday() as usize]
    );
    let top = r.y + 8.0;
    if cfg.menubar.enabled {
        let label = RectF::new(r.x + 12.0, top, 95.0, 21.0);
        if cfg.menubar.logo_style == "win11" {
            c.draw_win11_logo(label.x + 11.0, label.cy(), 11.0, WHITE)
        } else {
            c.draw_macdesk_logo(label.x + 11.0, label.cy(), 11.0, WHITE)
        }
        c.draw_text(
            "桌面预览",
            RectF::new(label.x + 24.0, label.y, 48.0, 21.0),
            10.8,
            TextWeight::SemiBold,
            WHITE,
            TextAlign::Left,
        );
        hits.push((label, SettingHit::Tab(3)));
    }
    if cfg.island.enabled {
        let (y, h) = match cfg.island.placement.as_str() {
            "notch" => (r.y - 5.0, 26.0),
            "below" => (top + 16.0, 20.0),
            _ => (top, 20.0),
        };
        let island = RectF::new(r.cx() - 48.0, y, 96.0, h);
        c.push_clip(r);
        c.fill_rounded_rect(island, 10.0, Color::rgb_u8(7, 9, 13, 0.97));
        c.fill_circle(
            island.x + 12.0,
            island.bottom() - 10.0,
            2.2,
            Color::rgb_u8(37, 43, 58, 1.0),
        );
        c.pop_clip();
        hits.push((
            RectF::new(island.x, y.max(r.y), island.w, island.bottom() - y.max(r.y)),
            SettingHit::Tab(4),
        ));
    }
    if has_clock(cfg) {
        let size = (r.h * 0.235).clamp(32.0, 54.0);
        let stamp = RectF::new(
            r.x + r.w * 0.043,
            r.y + r.h * 0.198,
            r.w * 0.37,
            size * 1.24,
        );
        let time_size = if cfg.menubar.hour24 {
            size
        } else {
            size * 0.81
        };
        c.draw_text(
            &time,
            stamp,
            time_size,
            TextWeight::Medium,
            WHITE,
            TextAlign::Left,
        );
        c.draw_text(
            &date,
            RectF::new(stamp.x + 2.0, stamp.bottom(), stamp.w, 19.0),
            12.3,
            TextWeight::Medium,
            WHITE,
            TextAlign::Left,
        );
        hits.push((
            RectF::new(stamp.x, stamp.y, stamp.w, stamp.h + 19.0),
            SettingHit::Tab(5),
        ));
    }
    preview_dock(c, gpu, r, cfg, t);
    let edit = RectF::new(r.right() - 95.0, r.y + 12.0, 82.0, 27.0);
    c.fill_rounded_rect(edit, 8.0, Color::rgb_u8(16, 34, 64, 0.44));
    c.stroke_rounded_rect(edit.inset(0.5, 0.5), 8.0, WHITE.with_alpha(0.28), 0.8);
    c.draw_text(
        "壁纸设置",
        edit,
        11.8,
        TextWeight::Medium,
        WHITE,
        TextAlign::Center,
    );
    hits.push((edit, SettingHit::Tab(1)));
}

pub(super) fn matching_preset(cfg: &MacDeskConfig) -> &'static str {
    match (cfg.icon_style.as_str(), cfg.glass_style.as_str()) {
        ("macos", "frosted") => "macos_frosted",
        ("macos", "liquid") => "macos_liquid",
        ("win11", "mica") => "win11_mica",
        ("win11", "acrylic") => "win11_acrylic",
        _ => "",
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) fn quick(
    c: &GlassCanvas<'_>,
    gpu: &GpuDevice,
    cfg: &MacDeskConfig,
    snap: &AppSnapshot,
    t: &Theme,
    workspace: RectF,
    mut y: f32,
    hover: Option<(f32, f32)>,
    hits: &mut Hits,
) -> f32 {
    let x = workspace.x;
    let w = workspace.w;
    let preview = RectF::new(
        x,
        y,
        w,
        (w * 0.255).clamp(151.0, 235.0).min(workspace.h * 0.34),
    );
    if preview.bottom() > workspace.y {
        hero(c, gpu, cfg, snap, preview, t, hits)
    }
    y = preview.bottom() + 13.0;
    let group = RectF::new(x, y, w, 24.0);
    c.draw_text(
        "桌面风格",
        group,
        15.2,
        TextWeight::Bold,
        t.text,
        TextAlign::Left,
    );
    c.draw_text(
        "切换材质和图标，保留当前壁纸",
        group,
        11.5,
        TextWeight::Normal,
        t.text_muted,
        TextAlign::Right,
    );
    y += 33.0;
    let gap = 16.0;
    let tile_w = (w - 8.0 - gap * 3.0) * 0.25;
    let tile_h = (tile_w * 0.40).clamp(54.0, 86.0);
    let selected = matching_preset(cfg);
    for (i, &(title, id)) in PRESETS.iter().enumerate() {
        let r = RectF::new(x + 4.0 + (tile_w + gap) * i as f32, y, tile_w, tile_h);
        let full = RectF::new(r.x, r.y, r.w, r.h + 29.0);
        let active = selected == id;
        if full.bottom() > workspace.y {
            if active || hover.is_some_and(|(a, b)| full.contains(a, b)) {
                c.stroke_rounded_rect(
                    r.inset(-2.6, -2.6),
                    12.0,
                    t.accent.with_alpha(if active { 1.0 } else { 0.46 }),
                    1.8,
                );
            }
            illustration(c, gpu, r, i + 1, 9.5);
            let panel = RectF::new(
                r.cx() - r.w * 0.215,
                r.bottom() - r.h * 0.35,
                r.w * 0.43,
                r.h * 0.246,
            );
            let shade = if t.dark {
                Color::rgb_u8(18, 26, 43, 0.75)
            } else {
                WHITE.with_alpha([0.72, 0.43, 0.90, 0.56][i])
            };
            c.fill_rounded_rect(panel, if i < 2 { 6.0 } else { 3.5 }, shade);
            c.stroke_rounded_rect(
                panel,
                if i < 2 { 6.0 } else { 3.5 },
                WHITE.with_alpha(0.6),
                0.6,
            );
            for (j, col) in [
                BLUE,
                Color::rgb_u8(244, 169, 57, 1.0),
                Color::rgb_u8(38, 183, 139, 1.0),
                Color::rgb_u8(127, 98, 239, 1.0),
                Color::rgb_u8(115, 131, 155, 1.0),
            ]
            .into_iter()
            .enumerate()
            {
                let size = (panel.h * 0.58).min(panel.w * 0.13);
                let b = RectF::new(
                    panel.x + panel.w * (0.14 + 0.18 * j as f32) - size * 0.5,
                    panel.cy() - size * 0.5,
                    size,
                    size,
                );
                if j == 0 && i > 1 {
                    c.draw_win11_start_icon(b)
                } else {
                    c.fill_rounded_rect(b, size * 0.3, col)
                }
            }
            if active {
                let (a, b) = (r.right() - 14.0, r.y + 14.0);
                c.fill_circle(a, b, 8.8, WHITE);
                c.fill_circle(a, b, 7.9, BLUE);
                c.draw_line(a - 3.8, b, a - 1.1, b + 2.6, WHITE, 1.6);
                c.draw_line(a - 1.1, b + 2.6, a + 4.0, b - 3.0, WHITE, 1.6);
            }
            c.draw_text(
                title,
                RectF::new(r.x, r.bottom() + 5.0, r.w, 22.0),
                12.7,
                if active {
                    TextWeight::SemiBold
                } else {
                    TextWeight::Normal
                },
                if active { t.accent } else { t.text },
                TextAlign::Center,
            );
        }
        hits.push((full, SettingHit::Choice("stylePreset", id.into())));
    }
    y += tile_h + 39.0;
    let title = RectF::new(x, y, w, 25.0);
    c.draw_text(
        "常用设置",
        title,
        15.2,
        TextWeight::Bold,
        t.text,
        TextAlign::Left,
    );
    let link = RectF::new(title.right() - 94.0, y, 94.0, 25.0);
    c.draw_text(
        "程序坞设置",
        link,
        12.2,
        TextWeight::Medium,
        t.accent,
        TextAlign::Right,
    );
    hits.push((link, SettingHit::Tab(2)));
    y += 32.0;
    let card = RectF::new(x, y, w, 64.0);
    card_bg(c, card, 12.0, t, 1.0);
    c.draw_text(
        "一键美化",
        RectF::new(x + 16.0, y + 8.0, w - 130.0, 21.0),
        13.7,
        TextWeight::SemiBold,
        t.text,
        TextAlign::Left,
    );
    c.draw_text(
        "隐藏桌面图标和 Windows 任务栏，Dock 与顶部栏智能避让",
        RectF::new(x + 16.0, y + 31.0, w - 127.0, 21.0),
        11.8,
        TextWeight::Normal,
        t.text_muted,
        TextAlign::Left,
    );
    let active = !snap.desktop_icons_visible
        && cfg.taskbar.mode == "hidden"
        && cfg.dock.enabled
        && !cfg.dock.auto_hide
        && cfg.dock.hide_mode == "dodge"
        && !cfg.dock.reserve
        && cfg.menubar.enabled
        && cfg.menubar.hide_mode == "dodge";
    let btn = RectF::new(card.right() - 96.0, y + 16.0, 80.0, 32.0);
    c.fill_rounded_rect(
        btn,
        8.0,
        if active {
            t.accent.with_alpha(0.12)
        } else if hover.is_some_and(|(a, b)| btn.contains(a, b)) {
            BLUE.with_alpha(0.85)
        } else {
            BLUE
        },
    );
    c.draw_text(
        if active { "已应用" } else { "应用" },
        btn,
        13.0,
        TextWeight::SemiBold,
        if active { t.accent } else { WHITE },
        TextAlign::Center,
    );
    hits.push((
        btn,
        SettingHit::Action(AppAction::ApplyBeautifyPreset(BEAUTIFY_PRESET_ID.into())),
    ));
    card.bottom() + 9.0
}

pub(super) fn card_bg(c: &GlassCanvas<'_>, r: RectF, radius: f32, t: &Theme, a: f32) {
    let fill = if t.dark {
        Color::rgb_u8(33, 39, 51, 0.98 * a)
    } else {
        WHITE.with_alpha(0.99 * a)
    };
    let edge = if t.dark {
        WHITE.with_alpha(0.09 * a)
    } else {
        Color::rgb_u8(222, 229, 239, a)
    };
    c.fill_rounded_rect(r, radius, fill);
    c.stroke_rounded_rect(r.inset(0.5, 0.5), radius, edge, 0.9);
}

pub(super) fn switch(c: &GlassCanvas<'_>, r: RectF, on: bool, t: &Theme) {
    let mut local = *t;
    local.success = BLUE;
    macdesk_gfx::widgets_ui::draw_mac_switch(c, r, on, &local)
}

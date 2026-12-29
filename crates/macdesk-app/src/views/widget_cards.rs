//! Desktop and gallery use the same renderer at the same logical card dimensions.
use super::media_controls::draw_transport;
use super::todo::{self, parse_todo_lines};
use super::widget_style as style;
use super::widgets::{
    accent_color_opt, collect_battery_ring_devices, countdown_date, draw_peripheral_glyph,
    WidgetHit,
};
use crate::actions::AppAction;
use chrono::{DateTime, Datelike, Local, NaiveDate, Timelike};
use macdesk_core::config::WidgetItemConfig;
use macdesk_core::island_model::format_net_speed_short;
use macdesk_core::lunar::solar_to_lunar;
use macdesk_core::state::AppSnapshot;
use macdesk_gfx::canvas::{GlassCanvas, RectF};
use macdesk_gfx::device::{TextAlign, TextWeight};
use macdesk_gfx::theme::{Color, Theme};

const PAD: f32 = 16.0;
const WEEKDAYS: [&str; 7] = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];

fn line(c: &GlassCanvas<'_>, s: &str, r: RectF, size: f32, color: Color) {
    style::text(c, s, r, size, color, TextWeight::Medium);
}

fn right(c: &GlassCanvas<'_>, s: &str, r: RectF, size: f32, color: Color, weight: TextWeight) {
    c.draw_text(s, r, size.max(14.0), weight, color, TextAlign::Right);
}

fn center(c: &GlassCanvas<'_>, s: &str, r: RectF, size: f32, color: Color, weight: TextWeight) {
    c.draw_text(s, r, size.max(14.0), weight, color, TextAlign::Center);
}

/// Rough advance width of `s` at `size`, used to size hero numerals so they never clip.
fn text_width(s: &str, size: f32) -> f32 {
    s.chars()
        .map(|ch| if ch.is_ascii() { size * 0.62 } else { size })
        .sum()
}

fn header(
    c: &GlassCanvas<'_>,
    left: &str,
    meta: Option<(&str, Color)>,
    card: RectF,
    t: &Theme,
) {
    let r = RectF::new(card.x + PAD, card.y + 12.0, card.w - PAD * 2.0, 24.0);
    let rw = meta.map_or(0.0, |(s, _)| (text_width(s, 14.0) + 6.0).clamp(28.0, 120.0));
    style::text(
        c,
        left,
        RectF::new(r.x, r.y, (r.w - rw - 8.0).max(24.0), r.h),
        14.0,
        t.text_muted,
        TextWeight::Medium,
    );
    if let Some((s, color)) = meta {
        right(c, s, RectF::new(r.right() - rw, r.y, rw, r.h), 14.0, color, TextWeight::Medium);
    }
}

fn weekday_of(d: NaiveDate) -> &'static str {
    WEEKDAYS[d.weekday().num_days_from_monday() as usize]
}

fn weekday_now(now: &DateTime<Local>) -> &'static str {
    WEEKDAYS[now.weekday().num_days_from_monday() as usize]
}

fn title<'a>(item: &'a WidgetItemConfig, fallback: &'a str) -> &'a str {
    if item.title.trim().is_empty() {
        fallback
    } else {
        &item.title
    }
}

fn countdown_size(value: &str, avail: f32, max: f32) -> f32 {
    let w = text_width(value, 1.0).max(0.5);
    ((avail * 0.96) / w).min(max).max(26.0)
}

fn fmt_time(secs: f64) -> String {
    let total = if secs.is_finite() { secs.max(0.0).round() as u64 } else { 0 };
    format!("{}:{:02}", total / 60, total % 60)
}

fn media_art(c: &GlassCanvas<'_>, r: RectF, accent: Color, t: &Theme) {
    let (top, bottom) = if t.dark {
        (accent.with_alpha(0.38), accent.with_alpha(0.16))
    } else {
        (accent.with_alpha(0.22), accent.with_alpha(0.10))
    };
    c.fill_gradient_rounded_rect(r, 12.0, top, bottom);
    c.stroke_rounded_rect(r.inset(0.5, 0.5), 11.5, accent.with_alpha(0.30), 1.0);
    let x = r.cx();
    let y = r.cy();
    let s = if r.h > 60.0 { r.h / 30.0 } else { r.h / 40.0 };
    let sw = (2.0 * s).clamp(1.6, 3.0);
    c.draw_line(x + 2.0 * s, y - 7.0 * s, x + 2.0 * s, y + 5.0 * s, accent, sw);
    c.draw_line(x + 2.0 * s, y - 7.0 * s, x + 8.0 * s, y - 5.0 * s, accent, sw);
    c.fill_circle(x - 1.0 * s, y + 5.0 * s, 3.4 * s, accent);
}

/// Minimal vector weather glyph driven by the snapshot icon/condition strings.
fn weather_glyph(
    c: &GlassCanvas<'_>,
    icon: &str,
    condition: &str,
    cx: f32,
    cy: f32,
    s: f32,
    accent: Color,
    t: &Theme,
) {
    let sun = Color::rgb_u8(246, 167, 35, 1.0);
    let cloud = t.text_muted;
    let has = |ch: &str| icon.contains(ch);
    let sun_shape = |sx: f32, sy: f32, r: f32| {
        c.fill_circle(sx, sy, r, sun);
        for i in 0..8 {
            let a = i as f32 * std::f32::consts::TAU / 8.0;
            let (dx, dy) = (a.cos(), a.sin());
            c.draw_line(
                sx + dx * r * 1.5,
                sy + dy * r * 1.5,
                sx + dx * r * 2.05,
                sy + dy * r * 2.05,
                sun,
                (r * 0.3).max(1.4),
            );
        }
    };
    let cloud_shape = |ox: f32, oy: f32, k: f32| {
        c.fill_circle(cx + ox - 0.27 * k, cy + oy + 0.06 * k, 0.27 * k, cloud);
        c.fill_circle(cx + ox + 0.02 * k, cy + oy - 0.12 * k, 0.33 * k, cloud);
        c.fill_circle(cx + ox + 0.32 * k, cy + oy + 0.08 * k, 0.23 * k, cloud);
        c.fill_rounded_rect(
            RectF::new(cx + ox - 0.5 * k, cy + oy + 0.04 * k, 1.0 * k, 0.3 * k),
            0.15 * k,
            cloud,
        );
    };
    if has("⛈") {
        cloud_shape(0.0, -0.14 * s, s * 0.9);
        c.draw_line(cx + 0.06 * s, cy + 0.28 * s, cx - 0.14 * s, cy + 0.6 * s, sun, (s * 0.12).max(1.6));
        c.draw_line(cx - 0.14 * s, cy + 0.6 * s, cx + 0.06 * s, cy + 0.6 * s, sun, (s * 0.12).max(1.6));
        c.draw_line(cx + 0.06 * s, cy + 0.6 * s, cx - 0.1 * s, cy + 0.92 * s, sun, (s * 0.12).max(1.6));
    } else if has("🌧") || has("🌦") {
        cloud_shape(0.0, -0.16 * s, s * 0.9);
        for ox in [-0.26f32, 0.02, 0.3] {
            c.draw_line(
                cx + ox * s,
                cy + 0.34 * s,
                cx + (ox - 0.1) * s,
                cy + 0.74 * s,
                accent,
                (s * 0.11).max(1.5),
            );
        }
    } else if has("❄") {
        cloud_shape(0.0, -0.16 * s, s * 0.9);
        for ox in [-0.28f32, 0.0, 0.28] {
            c.fill_circle(cx + ox * s, cy + 0.56 * s, (s * 0.1).max(1.6), accent);
        }
    } else if has("🌫") {
        cloud_shape(0.0, -0.04 * s, s);
        for oy in [0.34f32, 0.54] {
            c.fill_rounded_rect(
                RectF::new(cx - 0.42 * s, cy + oy * s, 0.84 * s, 0.1 * s),
                0.05 * s,
                cloud.with_alpha(0.55),
            );
        }
    } else if has("☁") {
        cloud_shape(0.0, 0.0, s);
    } else if has("🌤") || has("⛅") {
        sun_shape(cx + 0.24 * s, cy - 0.22 * s, 0.26 * s);
        cloud_shape(-0.08 * s, 0.08 * s, s * 0.86);
    } else if has("☀") || condition.contains('晴') {
        sun_shape(cx, cy, 0.38 * s);
    } else {
        cloud_shape(0.0, 0.0, s);
    }
}

pub(super) fn render(
    c: &GlassCanvas<'_>,
    item: &WidgetItemConfig,
    card: RectF,
    snap: &AppSnapshot,
    base: &Theme,
    preview: bool,
    hover: Option<(f32, f32)>,
    hits: &mut Vec<(RectF, WidgetHit)>,
) {
    let t = style::palette(base);
    let accent = accent_color_opt(&item.accent, &t).unwrap_or(t.accent);
    style::surface(c, card, &t, accent);
    c.push_clip(card.inset(1.0, 1.0));
    let x = card.x + PAD;
    let right_edge = card.right() - PAD;
    let inner_w = card.w - PAD * 2.0;
    let wide = card.w > 220.0;
    let large = card.h > 200.0;
    let now = Local::now();
    let lunar = solar_to_lunar(now.date_naive());
    let on_accent = if t.dark {
        Color::rgba(0.06, 0.08, 0.12, 1.0)
    } else {
        Color::rgba(1.0, 1.0, 1.0, 1.0)
    };
    match item.kind.as_str() {
        "clock" => {
            header(c, title(item, "时钟"), Some((weekday_now(&now), accent)), card, &t);
            let lunar_label = lunar
                .as_ref()
                .map(|l| format!("{}{}", l.month_name, l.short_label))
                .unwrap_or_default();
            if large {
                let value = now.format("%H:%M:%S").to_string();
                style::text(
                    c,
                    &value,
                    RectF::new(x, card.y + 66.0, inner_w, 88.0),
                    64.0,
                    t.text,
                    TextWeight::SemiBold,
                );
                line(
                    c,
                    &now.format("%m月%d日").to_string(),
                    RectF::new(x, card.y + 166.0, inner_w, 24.0),
                    16.0,
                    t.text_muted,
                );
                if !lunar_label.is_empty() {
                    line(
                        c,
                        &lunar_label,
                        RectF::new(x, card.y + 194.0, inner_w, 24.0),
                        16.0,
                        accent,
                    );
                }
                let secs = now.time().num_seconds_from_midnight() as f32;
                let ratio = (secs / 86400.0).clamp(0.0, 1.0);
                let by = card.bottom() - 50.0;
                line(
                    c,
                    "今日已过",
                    RectF::new(x, by, inner_w - 70.0, 22.0),
                    14.0,
                    t.text_muted,
                );
                right(
                    c,
                    &format!("{:.0}%", ratio * 100.0),
                    RectF::new(right_edge - 64.0, by, 64.0, 22.0),
                    14.0,
                    accent,
                    TextWeight::Medium,
                );
                style::bar(c, RectF::new(x, by + 30.0, inner_w, 6.0), ratio, accent, &t);
            } else {
                let fs = if wide { 46.0 } else { 44.0 };
                let value = now
                    .format(if wide { "%H:%M:%S" } else { "%H:%M" })
                    .to_string();
                style::text(
                    c,
                    &value,
                    RectF::new(x, card.y + 40.0, inner_w, fs + 16.0),
                    fs,
                    t.text,
                    TextWeight::SemiBold,
                );
                if wide {
                    line(
                        c,
                        &now.format("%m月%d日").to_string(),
                        RectF::new(x, card.y + 104.0, inner_w - 96.0, 24.0),
                        14.0,
                        t.text_muted,
                    );
                    if !lunar_label.is_empty() {
                        right(
                            c,
                            &lunar_label,
                            RectF::new(right_edge - 96.0, card.y + 104.0, 96.0, 24.0),
                            14.0,
                            accent,
                            TextWeight::Medium,
                        );
                    }
                } else {
                    line(
                        c,
                        &now.format("%m月%d日").to_string(),
                        RectF::new(x, card.y + 112.0, inner_w, 22.0),
                        14.0,
                        t.text_muted,
                    );
                }
            }
        }
        "calendar" => {
            let lunar_label = lunar
                .as_ref()
                .map(|l| format!("{}{}", l.month_name, l.short_label))
                .unwrap_or_default();
            let month = format!("{}年{}月", now.year(), now.month());
            if large {
                let meta = if lunar_label.is_empty() {
                    None
                } else {
                    Some((lunar_label.as_str(), accent))
                };
                header(c, &month, meta, card, &t);
                let first = NaiveDate::from_ymd_opt(now.year(), now.month(), 1).unwrap();
                let next = if now.month() == 12 {
                    NaiveDate::from_ymd_opt(now.year() + 1, 1, 1)
                } else {
                    NaiveDate::from_ymd_opt(now.year(), now.month() + 1, 1)
                }
                .unwrap();
                let count = (next - first).num_days() as usize;
                let lead = first.weekday().num_days_from_monday() as usize;
                let rows = (lead + count).div_ceil(7);
                let cw = inner_w / 7.0;
                let grid_top = card.y + 48.0;
                for (i, label) in ["一", "二", "三", "四", "五", "六", "日"].iter().enumerate() {
                    center(
                        c,
                        label,
                        RectF::new(x + i as f32 * cw, grid_top, cw, 22.0),
                        14.0,
                        t.text_muted.with_alpha(if i >= 5 { 0.65 } else { 1.0 }),
                        TextWeight::Medium,
                    );
                }
                let days_top = grid_top + 28.0;
                let ch = ((card.bottom() - 14.0 - days_top) / rows as f32).max(24.0);
                let radius = (ch * 0.36).min(16.0);
                for day in 1..=count {
                    let n = lead + day - 1;
                    let r = RectF::new(
                        x + (n % 7) as f32 * cw,
                        days_top + (n / 7) as f32 * ch,
                        cw,
                        ch,
                    );
                    let today = day == now.day() as usize;
                    if today {
                        c.fill_circle(r.cx(), r.cy(), radius, accent);
                    }
                    let color = if today {
                        on_accent
                    } else if n % 7 >= 5 {
                        t.text_muted
                    } else {
                        t.text
                    };
                    center(
                        c,
                        &day.to_string(),
                        r,
                        16.0,
                        color,
                        if today { TextWeight::SemiBold } else { TextWeight::Medium },
                    );
                }
            } else if wide {
                header(c, &month, Some((weekday_now(&now), accent)), card, &t);
                style::text(
                    c,
                    &now.day().to_string(),
                    RectF::new(x, card.y + 40.0, 110.0, 84.0),
                    64.0,
                    accent,
                    TextWeight::SemiBold,
                );
                let rx = x + 108.0;
                let rw = right_edge - rx;
                if !lunar_label.is_empty() {
                    line(
                        c,
                        &lunar_label,
                        RectF::new(rx, card.y + 52.0, rw, 24.0),
                        16.0,
                        t.text_muted,
                    );
                }
                line(
                    c,
                    &format!("今年第 {} 天", now.ordinal()),
                    RectF::new(rx, card.y + 84.0, rw, 22.0),
                    14.0,
                    t.text_muted,
                );
            } else {
                let meta = lunar
                    .as_ref()
                    .map(|l| l.month_name.as_str())
                    .filter(|m| !m.is_empty())
                    .map(|m| (m, accent));
                header(c, &month, meta, card, &t);
                style::text(
                    c,
                    &now.day().to_string(),
                    RectF::new(x, card.y + 40.0, inner_w, 76.0),
                    54.0,
                    accent,
                    TextWeight::SemiBold,
                );
                let rx = x + 72.0;
                let rw = right_edge - rx;
                style::text(
                    c,
                    weekday_now(&now),
                    RectF::new(rx, card.y + 54.0, rw, 26.0),
                    18.0,
                    t.text,
                    TextWeight::SemiBold,
                );
                if !lunar_label.is_empty() {
                    line(
                        c,
                        &lunar_label,
                        RectF::new(rx, card.y + 86.0, rw, 22.0),
                        14.0,
                        t.text_muted,
                    );
                }
            }
        }
        "stats" => {
            header(c, title(item, "系统性能"), None, card, &t);
            let cpu = snap.stats.cpu_pct;
            let ram = snap.stats.ram_pct;
            let rx = format_net_speed_short(snap.stats.net_rx_bps);
            let tx = format_net_speed_short(snap.stats.net_tx_bps);
            if large {
                let w = (inner_w - 24.0) / 3.0;
                let cols = [
                    (format!("{cpu}%"), "CPU", Some(cpu as f32 / 100.0), 34.0),
                    (format!("{ram}%"), "内存", Some(ram as f32 / 100.0), 34.0),
                    (rx.clone(), "下行网速", None, 28.0),
                ];
                for (i, (value, label, ratio, size)) in cols.iter().enumerate() {
                    let cx = x + i as f32 * (w + 12.0);
                    line(c, label, RectF::new(cx, card.y + 44.0, w, 22.0), 14.0, t.text_muted);
                    style::text(
                        c,
                        value,
                        RectF::new(cx, card.y + 64.0, w, 46.0),
                        *size,
                        t.text,
                        TextWeight::SemiBold,
                    );
                    if let Some(r) = ratio {
                        style::bar(c, RectF::new(cx, card.y + 118.0, w, 6.0), *r, accent, &t);
                    } else {
                        line(
                            c,
                            &format!("↑ {tx}"),
                            RectF::new(cx, card.y + 110.0, w, 22.0),
                            14.0,
                            t.text_muted,
                        );
                    }
                    if i > 0 {
                        let dx = cx - 6.5;
                        c.draw_line(
                            dx,
                            card.y + 48.0,
                            dx,
                            card.y + 124.0,
                            t.text.with_alpha(0.08),
                            1.0,
                        );
                    }
                }
                c.draw_line(
                    x,
                    card.y + 150.0,
                    right_edge,
                    card.y + 150.0,
                    t.text.with_alpha(0.08),
                    1.0,
                );
                let ram_line = if snap.stats.ram_total_gb > 0.05 {
                    format!("{ram}% · {:.1} / {:.0} GB", snap.stats.ram_used_gb, snap.stats.ram_total_gb)
                } else {
                    format!("{ram}%")
                };
                let rows = [
                    ("CPU", format!("{cpu}%"), cpu as f32 / 100.0),
                    ("内存", ram_line, ram as f32 / 100.0),
                ];
                for (i, (label, value, ratio)) in rows.iter().enumerate() {
                    let y = card.y + 164.0 + i as f32 * 54.0;
                    line(c, label, RectF::new(x, y, inner_w - 170.0, 22.0), 14.0, t.text_muted);
                    right(
                        c,
                        value,
                        RectF::new(x, y, inner_w, 22.0),
                        14.0,
                        t.text,
                        TextWeight::Medium,
                    );
                    style::bar(c, RectF::new(x, y + 28.0, inner_w, 6.0), *ratio, accent, &t);
                }
                let ny = card.y + 272.0;
                line(c, "网络", RectF::new(x, ny, 80.0, 22.0), 14.0, t.text_muted);
                right(
                    c,
                    &format!("↓ {rx}   ↑ {tx}"),
                    RectF::new(x, ny, inner_w, 22.0),
                    14.0,
                    t.text,
                    TextWeight::Medium,
                );
            } else if wide {
                let w = (inner_w - 24.0) / 3.0;
                let cols = [
                    (format!("{cpu}%"), "CPU", Some(cpu as f32 / 100.0), 30.0),
                    (format!("{ram}%"), "内存", Some(ram as f32 / 100.0), 30.0),
                    (rx.clone(), "下行网速", None, 24.0),
                ];
                for (i, (value, label, ratio, size)) in cols.iter().enumerate() {
                    let cx = x + i as f32 * (w + 12.0);
                    line(c, label, RectF::new(cx, card.y + 44.0, w, 22.0), 14.0, t.text_muted);
                    style::text(
                        c,
                        value,
                        RectF::new(cx, card.y + 64.0, w, 42.0),
                        *size,
                        t.text,
                        TextWeight::SemiBold,
                    );
                    if let Some(r) = ratio {
                        style::bar(c, RectF::new(cx, card.y + 114.0, w, 6.0), *r, accent, &t);
                    } else {
                        line(
                            c,
                            &format!("↑ {tx}"),
                            RectF::new(cx, card.y + 106.0, w, 22.0),
                            14.0,
                            t.text_muted,
                        );
                    }
                    if i > 0 {
                        let dx = cx - 6.5;
                        c.draw_line(
                            dx,
                            card.y + 48.0,
                            dx,
                            card.y + 120.0,
                            t.text.with_alpha(0.08),
                            1.0,
                        );
                    }
                }
            } else {
                style::text(
                    c,
                    &format!("{cpu}%"),
                    RectF::new(x, card.y + 38.0, inner_w, 54.0),
                    40.0,
                    t.text,
                    TextWeight::SemiBold,
                );
                right(
                    c,
                    "CPU",
                    RectF::new(x, card.y + 38.0, inner_w, 54.0),
                    14.0,
                    t.text_muted,
                    TextWeight::Medium,
                );
                line(
                    c,
                    &format!("内存 {ram}%"),
                    RectF::new(x, card.y + 108.0, inner_w - 48.0, 22.0),
                    14.0,
                    t.text_muted,
                );
                right(
                    c,
                    &format!("↓ {rx}"),
                    RectF::new(x, card.y + 108.0, inner_w, 22.0),
                    14.0,
                    t.text_muted,
                    TextWeight::Medium,
                );
                style::bar(
                    c,
                    RectF::new(x, card.y + 134.0, inner_w, 4.0),
                    cpu as f32 / 100.0,
                    accent,
                    &t,
                );
            }
        }
        "countdown" => {
            let target = countdown_date(&item.subtitle);
            let days = target.map(|d| (d - now.date_naive()).num_days());
            let (value, unit) = match days {
                Some(0) => ("0".to_string(), "就是今天"),
                Some(n) if n > 0 => (n.to_string(), "天后"),
                Some(n) => (n.abs().to_string(), "天前"),
                None => ("—".to_string(), "双击设置日期"),
            };
            let has_date = target.is_some();
            let value_col = if has_date { t.text } else { t.text_muted };
            let unit_col = if has_date { accent } else { t.text_muted };
            header(c, title(item, "倒数日"), None, card, &t);
            if large {
                let fs = countdown_size(&value, inner_w, 96.0);
                let block = 118.0 + 8.0 + 26.0 + if has_date { 36.0 } else { 0.0 };
                let top = card.y + 44.0 + ((card.bottom() - 14.0 - card.y - 44.0 - block) * 0.5).max(0.0);
                center(
                    c,
                    &value,
                    RectF::new(x, top, inner_w, 118.0),
                    fs,
                    value_col,
                    TextWeight::SemiBold,
                );
                center(
                    c,
                    &unit,
                    RectF::new(x, top + 126.0, inner_w, 26.0),
                    20.0,
                    unit_col,
                    TextWeight::Medium,
                );
                if let Some(d) = target {
                    center(
                        c,
                        &format!(
                            "{}年{}月{}日 · {}",
                            d.year(),
                            d.month(),
                            d.day(),
                            weekday_of(d)
                        ),
                        RectF::new(x, top + 162.0, inner_w, 26.0),
                        16.0,
                        t.text_muted,
                        TextWeight::Medium,
                    );
                }
            } else if wide {
                let col_w = 132.0;
                let avail = inner_w - col_w - 12.0;
                let fs = countdown_size(&value, avail, 64.0);
                style::text(
                    c,
                    &value,
                    RectF::new(x, card.y + 38.0, avail, 68.0),
                    fs,
                    value_col,
                    TextWeight::SemiBold,
                );
                line(
                    c,
                    &unit,
                    RectF::new(x, card.y + 108.0, avail, 24.0),
                    18.0,
                    unit_col,
                );
                if let Some(d) = target {
                    let rx = right_edge - col_w;
                    line(
                        c,
                        "目标日期",
                        RectF::new(rx, card.y + 48.0, col_w, 22.0),
                        14.0,
                        t.text_muted,
                    );
                    style::text(
                        c,
                        &format!("{}年{}月{}日", d.year(), d.month(), d.day()),
                        RectF::new(rx, card.y + 72.0, col_w, 28.0),
                        18.0,
                        t.text,
                        TextWeight::SemiBold,
                    );
                    line(
                        c,
                        weekday_of(d),
                        RectF::new(rx, card.y + 104.0, col_w, 22.0),
                        14.0,
                        accent,
                    );
                }
            } else {
                let fs = countdown_size(&value, inner_w, 54.0);
                style::text(
                    c,
                    &value,
                    RectF::new(x, card.y + 34.0, inner_w, 62.0),
                    fs,
                    value_col,
                    TextWeight::SemiBold,
                );
                line(
                    c,
                    &unit,
                    RectF::new(x, card.y + 94.0, inner_w, 24.0),
                    16.0,
                    unit_col,
                );
                if let Some(d) = target {
                    line(
                        c,
                        &format!("{}年{}月{}日", d.year(), d.month(), d.day()),
                        RectF::new(x, card.y + 122.0, inner_w, 22.0),
                        14.0,
                        t.text_muted,
                    );
                }
            }
        }
        "note" => {
            header(c, title(item, "备忘录"), None, card, &t);
            let body = RectF::new(x + 14.0, card.y + 44.0, inner_w - 14.0, card.h - 60.0);
            c.fill_rounded_rect(
                RectF::new(x, card.y + 46.0, 3.0, card.h - 62.0),
                1.5,
                accent.with_alpha(0.75),
            );
            let empty = item.subtitle.trim().is_empty();
            c.draw_text_with_family(
                if empty { "双击写点什么" } else { &item.subtitle },
                body,
                if empty { 14.0 } else { item.font_size.clamp(14.0, 26.0) },
                if item.font_bold && !empty {
                    TextWeight::SemiBold
                } else {
                    TextWeight::Normal
                },
                if empty { t.text_muted } else { t.text },
                TextAlign::Left,
                true,
                false,
                &item.font_family,
            );
        }
        "todo" => {
            let parsed = parse_todo_lines(&item.subtitle, item.checked_mask);
            let done = parsed.iter().filter(|p| p.done).count();
            header(
                c,
                title(item, "待办"),
                Some((
                    &format!("{done}/{}", parsed.len()),
                    if !parsed.is_empty() && done == parsed.len() {
                        accent
                    } else {
                        t.text_muted
                    },
                )),
                card,
                &t,
            );
            let row_h = (item.font_size.clamp(14.0, 22.0) + 12.0).max(30.0);
            let rows_top = card.y + if large { 58.0 } else { 40.0 };
            let capacity = ((card.h - if large { 100.0 } else { 82.0 }) / row_h)
                .floor()
                .max(1.0) as usize;
            if large && !parsed.is_empty() {
                style::bar(
                    c,
                    RectF::new(x, card.y + 44.0, inner_w, 4.0),
                    done as f32 / parsed.len() as f32,
                    accent,
                    &t,
                );
            }
            let mut ordered: Vec<_> = parsed.iter().enumerate().collect();
            ordered.sort_by_key(|(i, p)| (p.done, !p.important, *i));
            if parsed.is_empty() {
                line(
                    c,
                    "还没有待办",
                    RectF::new(x + 2.0, card.y + 50.0, inner_w, 22.0),
                    14.0,
                    t.text_muted,
                );
                line(
                    c,
                    "点击 + 新增 添加",
                    RectF::new(x + 2.0, card.y + 76.0, inner_w, 22.0),
                    14.0,
                    t.text_muted.with_alpha(0.8),
                );
            }
            for (vis, (i, p)) in ordered.into_iter().take(capacity).enumerate() {
                let r = RectF::new(
                    card.x + 10.0,
                    rows_top + vis as f32 * row_h,
                    card.w - 20.0,
                    row_h - 2.0,
                );
                let hovered = hover.is_some_and(|(hx, hy)| r.contains(hx, hy));
                if hovered {
                    c.fill_rounded_rect(r, 8.0, accent.with_alpha(if t.dark { 0.16 } else { 0.10 }));
                }
                let cx = r.x + 14.0;
                let cy = r.cy();
                let check = RectF::new(r.x, r.y, 28.0, r.h);
                if p.done {
                    c.fill_circle(cx, cy, 8.0, accent);
                    center(c, "✓", check, 14.0, on_accent, TextWeight::SemiBold);
                } else if p.important {
                    c.fill_circle(cx, cy, 8.0, accent.with_alpha(if t.dark { 0.22 } else { 0.14 }));
                    c.stroke_circle(cx, cy, 8.0, accent, 1.5);
                } else {
                    c.stroke_circle(cx, cy, 8.0, t.text_muted.with_alpha(0.75), 1.5);
                }
                let text = RectF::new(
                    r.x + 32.0,
                    r.y,
                    r.w - 32.0 - if hovered { 26.0 } else { 0.0 },
                    r.h,
                );
                c.draw_text_with_family(
                    &p.text,
                    text,
                    item.font_size.clamp(14.0, 22.0),
                    if p.important || item.font_bold {
                        TextWeight::SemiBold
                    } else {
                        TextWeight::Medium
                    },
                    if p.done { t.text_muted } else { t.text },
                    TextAlign::Left,
                    false,
                    true,
                    &item.font_family,
                );
                if !preview {
                    hits.push((
                        check,
                        WidgetHit::Action(if i < todo::CAPACITY {
                            AppAction::WidgetToggleTodo {
                                id: item.id.clone(),
                                bit: i as u32,
                            }
                        } else {
                            AppAction::OpenWidgetEditor(item.id.clone())
                        }),
                    ));
                    if hovered {
                        let delete = RectF::new(r.right() - 26.0, r.y + 1.0, 26.0, r.h - 2.0);
                        center(c, "×", delete, 18.0, t.text_muted, TextWeight::Medium);
                        hits.push((
                            delete,
                            WidgetHit::Action(AppAction::WidgetTodoDeleteItem {
                                id: item.id.clone(),
                                index: i,
                            }),
                        ));
                    }
                }
            }
            let add = RectF::new(
                card.x + 12.0,
                card.bottom() - 40.0,
                if wide { 78.0 } else { 60.0 },
                28.0,
            );
            style::button(
                c,
                add,
                "+ 新增",
                false,
                hover.is_some_and(|(hx, hy)| add.contains(hx, hy)),
                &t,
            );
            if !preview {
                hits.push((
                    add,
                    WidgetHit::Action(AppAction::OpenWidgetEditor(item.id.clone())),
                ));
            }
            if done > 0 {
                let clear = RectF::new(
                    card.right() - if wide { 112.0 } else { 72.0 },
                    add.y,
                    if wide { 100.0 } else { 60.0 },
                    28.0,
                );
                style::button(
                    c,
                    clear,
                    if wide { "清理已完成" } else { "清理" },
                    false,
                    hover.is_some_and(|(hx, hy)| clear.contains(hx, hy)),
                    &t,
                );
                if !preview {
                    hits.push((
                        clear,
                        WidgetHit::Action(AppAction::WidgetTodoClearDone(item.id.clone())),
                    ));
                }
            }
        }
        "media" => {
            let active = snap.media.active;
            let title_txt = if snap.media.title.is_empty() {
                "暂无播放"
            } else {
                &snap.media.title
            };
            let artist_txt = if !snap.media.artist.trim().is_empty() {
                &snap.media.artist
            } else if active {
                if snap.media.app_name.trim().is_empty() {
                    "正在播放"
                } else {
                    &snap.media.app_name
                }
            } else {
                "媒体控制"
            };
            let lyric = snap
                .media_lyric
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let duration = snap.media.dur_sec;
            let progress = if active && duration.is_finite() && duration >= 1.0 {
                Some((snap.media.pos_sec / duration).clamp(0.0, 1.0) as f32)
            } else {
                None
            };
            let controls = if large {
                let art = RectF::new(x, card.y + 18.0, 88.0, 88.0);
                media_art(c, art, accent, &t);
                let tx = art.right() + 14.0;
                let tw = right_edge - tx;
                style::text(
                    c,
                    title_txt,
                    RectF::new(tx, card.y + 24.0, tw, 30.0),
                    22.0,
                    if active { t.text } else { t.text_muted },
                    TextWeight::SemiBold,
                );
                line(c, artist_txt, RectF::new(tx, card.y + 58.0, tw, 24.0), 16.0, t.text_muted);
                if active && !snap.media.app_name.trim().is_empty() {
                    line(
                        c,
                        &snap.media.app_name,
                        RectF::new(tx, card.y + 86.0, tw, 22.0),
                        14.0,
                        t.text_muted,
                    );
                }
                let lyric_rect = RectF::new(x, card.y + 126.0, inner_w, 72.0);
                if let Some(l) = lyric {
                    c.draw_text_with_family(
                        l,
                        lyric_rect,
                        18.0,
                        TextWeight::Medium,
                        t.text,
                        TextAlign::Center,
                        true,
                        true,
                        "Microsoft YaHei UI",
                    );
                } else if active {
                    center(
                        c,
                        "媒体控制",
                        lyric_rect,
                        16.0,
                        t.text_muted,
                        TextWeight::Medium,
                    );
                } else {
                    center(
                        c,
                        "在任意播放器中开始播放",
                        lyric_rect,
                        16.0,
                        t.text_muted,
                        TextWeight::Medium,
                    );
                }
                if let Some(p) = progress {
                    style::bar(
                        c,
                        RectF::new(x, card.y + 214.0, inner_w, 5.0),
                        p,
                        accent,
                        &t,
                    );
                    line(
                        c,
                        &fmt_time(snap.media.pos_sec),
                        RectF::new(x, card.y + 224.0, 80.0, 20.0),
                        14.0,
                        t.text_muted,
                    );
                    right(
                        c,
                        &fmt_time(duration),
                        RectF::new(right_edge - 80.0, card.y + 224.0, 80.0, 20.0),
                        14.0,
                        t.text_muted,
                        TextWeight::Medium,
                    );
                }
                draw_transport(
                    c,
                    card.cx(),
                    card.bottom() - 42.0,
                    40.0,
                    hover,
                    snap.media.playing,
                    t.text,
                    accent.with_alpha(0.16),
                )
            } else if wide {
                let art = RectF::new(x, card.y + 14.0, 44.0, 44.0);
                media_art(c, art, accent, &t);
                let tx = art.right() + 12.0;
                let tw = right_edge - tx;
                style::text(
                    c,
                    title_txt,
                    RectF::new(tx, card.y + 14.0, tw, 24.0),
                    16.0,
                    if active { t.text } else { t.text_muted },
                    TextWeight::SemiBold,
                );
                line(
                    c,
                    artist_txt,
                    RectF::new(tx, card.y + 39.0, tw, 22.0),
                    14.0,
                    t.text_muted,
                );
                if let Some(l) = lyric {
                    center(
                        c,
                        l,
                        RectF::new(x, card.y + 70.0, inner_w, 24.0),
                        14.0,
                        t.text,
                        TextWeight::Medium,
                    );
                } else if !active {
                    center(
                        c,
                        "在任意播放器中开始播放",
                        RectF::new(x, card.y + 72.0, inner_w, 22.0),
                        14.0,
                        t.text_muted,
                        TextWeight::Medium,
                    );
                } else {
                    center(
                        c,
                        "媒体控制",
                        RectF::new(x, card.y + 72.0, inner_w, 22.0),
                        14.0,
                        t.text_muted,
                        TextWeight::Medium,
                    );
                }
                if let Some(p) = progress {
                    style::bar(
                        c,
                        RectF::new(x, card.y + 100.0, inner_w, 4.0),
                        p,
                        accent,
                        &t,
                    );
                }
                draw_transport(
                    c,
                    card.cx(),
                    card.bottom() - 26.0,
                    30.0,
                    hover,
                    snap.media.playing,
                    t.text,
                    accent.with_alpha(0.14),
                )
            } else {
                let art = RectF::new(x, card.y + 14.0, 36.0, 36.0);
                media_art(c, art, accent, &t);
                let tx = art.right() + 10.0;
                let tw = right_edge - tx;
                style::text(
                    c,
                    title_txt,
                    RectF::new(tx, card.y + 14.0, tw, 22.0),
                    16.0,
                    if active { t.text } else { t.text_muted },
                    TextWeight::SemiBold,
                );
                line(
                    c,
                    artist_txt,
                    RectF::new(tx, card.y + 36.0, tw, 22.0),
                    14.0,
                    t.text_muted,
                );
                if let Some(p) = progress {
                    style::bar(
                        c,
                        RectF::new(x, card.y + 96.0, inner_w, 4.0),
                        p,
                        accent,
                        &t,
                    );
                }
                draw_transport(
                    c,
                    card.cx(),
                    card.bottom() - 24.0,
                    26.0,
                    hover,
                    snap.media.playing,
                    t.text,
                    accent.with_alpha(0.14),
                )
            };
            if !preview && snap.media.active {
                for (r, action) in controls {
                    hits.push((r, WidgetHit::Action(AppAction::MediaControl(action))));
                }
            }
        }
        "ai_quota" => {
            let quota = &snap.ai_quota;
            let has = quota.has_data;
            let value = quota
                .primary_pct
                .map(|p| format!("{p}%"))
                .unwrap_or_else(|| "—".to_string());
            let badge = if has {
                if quota.primary_badge.is_empty() {
                    "剩余额度"
                } else {
                    quota.primary_badge.as_str()
                }
            } else {
                "尚未连接"
            };
            let ratio = quota.primary_pct.map(|p| p as f32 / 100.0).unwrap_or(0.0);
            let gauge = if quota.primary_is_low { t.warn } else { accent };
            header(c, title(item, "AI 额度"), None, card, &t);
            if large {
                let ring_cx = x + 54.0;
                let ring_cy = card.y + 104.0;
                let ring_r = 40.0;
                c.draw_arc_ring(
                    ring_cx,
                    ring_cy,
                    ring_r,
                    9.0,
                    if has { ratio } else { 0.0 },
                    t.slider_track,
                    gauge,
                );
                center(
                    c,
                    &value,
                    RectF::new(ring_cx - ring_r, ring_cy - 20.0, ring_r * 2.0, 40.0),
                    24.0,
                    if has { t.text } else { t.text_muted },
                    TextWeight::SemiBold,
                );
                if !badge.is_empty() {
                    center(
                        c,
                        badge,
                        RectF::new(x, card.y + 152.0, 108.0, 22.0),
                        14.0,
                        t.text_muted,
                        TextWeight::Medium,
                    );
                }
                let rx = x + 116.0;
                let rw = right_edge - rx;
                line(c, "剩余额度", RectF::new(rx, card.y + 60.0, rw, 22.0), 14.0, t.text_muted);
                if has && !quota.primary_subtitle.trim().is_empty() {
                    c.draw_text_ex(
                        &quota.primary_subtitle,
                        RectF::new(rx, card.y + 84.0, rw, 64.0),
                        16.0,
                        TextWeight::Medium,
                        t.text,
                        TextAlign::Left,
                        true,
                        false,
                    );
                } else if !has {
                    c.draw_text_ex(
                        "连接 AI 工具后自动显示",
                        RectF::new(rx, card.y + 84.0, rw, 48.0),
                        14.0,
                        TextWeight::Medium,
                        t.text_muted,
                        TextAlign::Left,
                        true,
                        false,
                    );
                }
                let row_top = card.y + 196.0;
                for (i, p) in quota.providers.iter().take(3).enumerate() {
                    let y = row_top + i as f32 * 40.0;
                    let label = if p.label.is_empty() { &p.id } else { &p.label };
                    line(c, label, RectF::new(x, y, inner_w - 60.0, 22.0), 14.0, t.text);
                    let val = p
                        .remaining_pct
                        .map(|v| format!("{v:.0}%"))
                        .unwrap_or_else(|| p.status.clone());
                    right(
                        c,
                        &val,
                        RectF::new(x, y, inner_w, 22.0),
                        14.0,
                        t.text,
                        TextWeight::Medium,
                    );
                    if let Some(pct) = p.remaining_pct {
                        style::bar(
                            c,
                            RectF::new(x, y + 24.0, inner_w, 4.0),
                            pct as f32 / 100.0,
                            if pct <= 20.0 { t.warn } else { accent },
                            &t,
                        );
                    }
                }
                if has && quota.providers.is_empty() {
                    line(
                        c,
                        "暂无其他服务",
                        RectF::new(x, row_top + 2.0, inner_w, 22.0),
                        14.0,
                        t.text_muted,
                    );
                }
            } else if wide {
                let left_w = 132.0;
                style::text(
                    c,
                    &value,
                    RectF::new(x, card.y + 40.0, left_w, 50.0),
                    40.0,
                    if has { t.text } else { t.text_muted },
                    TextWeight::SemiBold,
                );
                line(c, badge, RectF::new(x, card.y + 90.0, left_w, 22.0), 14.0, t.text_muted);
                if has && quota.primary_pct.is_some() {
                    style::bar(
                        c,
                        RectF::new(x, card.y + 118.0, left_w, 6.0),
                        ratio,
                        gauge,
                        &t,
                    );
                } else if !has {
                    line(
                        c,
                        "双击查看详情",
                        RectF::new(x, card.y + 116.0, left_w, 22.0),
                        14.0,
                        t.text_muted,
                    );
                }
                let rx = x + left_w + 24.0;
                let rw = right_edge - rx;
                c.draw_line(
                    rx - 12.0,
                    card.y + 46.0,
                    rx - 12.0,
                    card.y + 124.0,
                    t.text.with_alpha(0.08),
                    1.0,
                );
                if has {
                    for (i, p) in quota.providers.iter().take(2).enumerate() {
                        let y = card.y + 46.0 + i as f32 * 44.0;
                        let label = if p.label.is_empty() { &p.id } else { &p.label };
                        line(c, label, RectF::new(rx, y, rw - 54.0, 22.0), 14.0, t.text);
                        let val = p
                            .remaining_pct
                            .map(|v| format!("{v:.0}%"))
                            .unwrap_or_else(|| p.status.clone());
                        right(
                            c,
                            &val,
                            RectF::new(rx, y, rw, 22.0),
                            14.0,
                            t.text,
                            TextWeight::Medium,
                        );
                        if let Some(pct) = p.remaining_pct {
                            style::bar(
                                c,
                                RectF::new(rx, y + 25.0, rw, 4.0),
                                pct as f32 / 100.0,
                                if pct <= 20.0 { t.warn } else { accent },
                                &t,
                            );
                        }
                    }
                    if quota.providers.is_empty() {
                        line(
                            c,
                            "暂无其他服务",
                            RectF::new(rx, card.y + 56.0, rw, 22.0),
                            14.0,
                            t.text_muted,
                        );
                    }
                } else {
                    line(
                        c,
                        "连接 AI 工具后",
                        RectF::new(rx, card.y + 52.0, rw, 22.0),
                        14.0,
                        t.text_muted,
                    );
                    line(
                        c,
                        "在这里显示剩余额度",
                        RectF::new(rx, card.y + 78.0, rw, 22.0),
                        14.0,
                        t.text_muted,
                    );
                }
            } else {
                style::text(
                    c,
                    &value,
                    RectF::new(x, card.y + 36.0, inner_w, 58.0),
                    42.0,
                    if has { t.text } else { t.text_muted },
                    TextWeight::SemiBold,
                );
                line(c, badge, RectF::new(x, card.y + 94.0, inner_w, 22.0), 14.0, t.text_muted);
                if has && quota.primary_pct.is_some() {
                    style::bar(
                        c,
                        RectF::new(x, card.y + 124.0, inner_w, 6.0),
                        ratio,
                        gauge,
                        &t,
                    );
                } else if !has {
                    line(
                        c,
                        "双击查看详情",
                        RectF::new(x, card.y + 120.0, inner_w, 22.0),
                        14.0,
                        t.text_muted,
                    );
                }
            }
        }
        "battery" => {
            header(c, title(item, "电池与外设"), None, card, &t);
            let devices = collect_battery_ring_devices(snap);
            if devices.is_empty() {
                line(
                    c,
                    "未检测到设备",
                    RectF::new(x, card.y + 56.0, inner_w, 24.0),
                    14.0,
                    t.text_muted,
                );
                if large {
                    line(
                        c,
                        "连接鼠标、键盘或耳机后自动显示",
                        RectF::new(x, card.y + 86.0, inner_w, 22.0),
                        14.0,
                        t.text_muted.with_alpha(0.8),
                    );
                }
            } else if large {
                for (i, d) in devices.iter().take(4).enumerate() {
                    let y = card.y + 46.0 + i as f32 * 62.0;
                    let chip = RectF::new(x, y, 30.0, 30.0);
                    c.fill_rounded_rect(
                        chip,
                        9.0,
                        accent.with_alpha(if d.connected { 0.14 } else { 0.06 }),
                    );
                    draw_peripheral_glyph(
                        c,
                        chip.cx(),
                        chip.cy(),
                        d.kind,
                        if d.connected { accent } else { t.text_muted },
                    );
                    let name = if d.charging {
                        format!("{} · 充电中", d.name)
                    } else {
                        d.name.clone()
                    };
                    line(
                        c,
                        &name,
                        RectF::new(x + 42.0, y + 2.0, inner_w - 42.0 - 64.0, 24.0),
                        16.0,
                        if d.connected { t.text } else { t.text_muted },
                    );
                    right(
                        c,
                        &format!("{}%", d.percent),
                        RectF::new(right_edge - 64.0, y + 2.0, 64.0, 24.0),
                        18.0,
                        if d.connected { t.text } else { t.text_muted },
                        TextWeight::SemiBold,
                    );
                    style::bar(
                        c,
                        RectF::new(x + 42.0, y + 34.0, inner_w - 42.0, 5.0),
                        d.percent as f32 / 100.0,
                        if d.connected { accent } else { t.text_muted.with_alpha(0.4) },
                        &t,
                    );
                }
            } else if wide {
                let count = devices.len().min(4);
                let w = inner_w / count as f32;
                for (i, d) in devices.iter().take(count).enumerate() {
                    let cx = x + i as f32 * w;
                    draw_peripheral_glyph(
                        c,
                        cx + 10.0,
                        card.y + 50.0,
                        d.kind,
                        if d.connected { accent } else { t.text_muted },
                    );
                    style::text(
                        c,
                        &format!("{}%", d.percent),
                        RectF::new(cx, card.y + 62.0, w - 10.0, 34.0),
                        26.0,
                        if d.connected { t.text } else { t.text_muted },
                        TextWeight::SemiBold,
                    );
                    line(
                        c,
                        if d.charging {
                            "充电中"
                        } else if !d.connected {
                            "未连接"
                        } else {
                            &d.name
                        },
                        RectF::new(cx, card.y + 98.0, w - 10.0, 22.0),
                        14.0,
                        t.text_muted,
                    );
                    style::bar(
                        c,
                        RectF::new(cx, card.y + 126.0, w - 12.0, 5.0),
                        d.percent as f32 / 100.0,
                        if d.connected { accent } else { t.text_muted.with_alpha(0.4) },
                        &t,
                    );
                    if i > 0 {
                        c.draw_line(
                            cx - 6.0,
                            card.y + 46.0,
                            cx - 6.0,
                            card.y + 130.0,
                            t.text.with_alpha(0.08),
                            1.0,
                        );
                    }
                }
            } else {
                let d = &devices[0];
                style::text(
                    c,
                    &format!("{}%", d.percent),
                    RectF::new(x, card.y + 38.0, inner_w, 58.0),
                    44.0,
                    if d.connected { t.text } else { t.text_muted },
                    TextWeight::SemiBold,
                );
                line(
                    c,
                    if d.charging {
                        "充电中"
                    } else if !d.connected {
                        "未连接"
                    } else {
                        &d.name
                    },
                    RectF::new(x, card.y + 96.0, inner_w, 24.0),
                    14.0,
                    t.text_muted,
                );
                style::bar(
                    c,
                    RectF::new(x, card.y + 126.0, inner_w, 6.0),
                    d.percent as f32 / 100.0,
                    if d.connected { accent } else { t.text_muted.with_alpha(0.4) },
                    &t,
                );
            }
        }
        "weather" => {
            let key = macdesk_win32::weather::normalize_weather_city_key(&item.title);
            let weather = snap.weather_by_city.get(&key);
            let city = weather
                .filter(|w| !w.city.is_empty())
                .map(|w| w.city.as_str())
                .unwrap_or(title(item, "天气"));
            header(c, city, None, card, &t);
            if let Some(w) = weather.filter(|w| w.ok) {
                if large {
                    weather_glyph(
                        c,
                        &w.icon,
                        &w.condition,
                        right_edge - 30.0,
                        card.y + 62.0,
                        30.0,
                        accent,
                        &t,
                    );
                    style::text(
                        c,
                        &format!("{}°", w.temp_c),
                        RectF::new(x, card.y + 52.0, inner_w - 70.0, 82.0),
                        72.0,
                        t.text,
                        TextWeight::SemiBold,
                    );
                    line(
                        c,
                        &w.condition,
                        RectF::new(x, card.y + 138.0, inner_w, 24.0),
                        18.0,
                        t.text_muted,
                    );
                    c.draw_line(
                        x,
                        card.y + 222.0,
                        right_edge,
                        card.y + 222.0,
                        t.text.with_alpha(0.08),
                        1.0,
                    );
                    let range = match (w.min_c, w.max_c) {
                        (Some(lo), Some(hi)) => format!("{lo}° / {hi}°"),
                        _ => "—".to_string(),
                    };
                    let cols = [
                        (format!("{}%", w.humidity), "湿度"),
                        (format!("{} km/h", w.wind_kmh), "风速"),
                        (range, "温度"),
                    ];
                    let widths = [88.0, 88.0, 108.0];
                    let mut cx = x;
                    for (i, (value, label)) in cols.iter().enumerate() {
                        style::text(
                            c,
                            value,
                            RectF::new(cx, card.y + 236.0, widths[i], 30.0),
                            20.0,
                            t.text,
                            TextWeight::SemiBold,
                        );
                        line(
                            c,
                            label,
                            RectF::new(cx, card.y + 270.0, widths[i], 22.0),
                            14.0,
                            t.text_muted,
                        );
                        cx += widths[i] + 12.0;
                    }
                } else if wide {
                    weather_glyph(
                        c,
                        &w.icon,
                        &w.condition,
                        right_edge - 14.0,
                        card.y + 24.0,
                        15.0,
                        accent,
                        &t,
                    );
                    style::text(
                        c,
                        &format!("{}°", w.temp_c),
                        RectF::new(x, card.y + 40.0, 140.0, 62.0),
                        50.0,
                        t.text,
                        TextWeight::SemiBold,
                    );
                    line(
                        c,
                        &w.condition,
                        RectF::new(x, card.y + 102.0, 140.0, 24.0),
                        16.0,
                        t.text_muted,
                    );
                    let rx = x + 150.0;
                    let rw = right_edge - rx;
                    line(
                        c,
                        &format!("湿度 {}%", w.humidity),
                        RectF::new(rx, card.y + 48.0, rw, 22.0),
                        14.0,
                        t.text_muted,
                    );
                    line(
                        c,
                        &format!("风速 {} km/h", w.wind_kmh),
                        RectF::new(rx, card.y + 78.0, rw, 22.0),
                        14.0,
                        t.text_muted,
                    );
                    if let (Some(lo), Some(hi)) = (w.min_c, w.max_c) {
                        style::text(
                            c,
                            &format!("{lo}° / {hi}°"),
                            RectF::new(rx, card.y + 106.0, rw, 28.0),
                            18.0,
                            accent,
                            TextWeight::SemiBold,
                        );
                    }
                } else {
                    weather_glyph(
                        c,
                        &w.icon,
                        &w.condition,
                        right_edge - 12.0,
                        card.y + 24.0,
                        13.0,
                        accent,
                        &t,
                    );
                    style::text(
                        c,
                        &format!("{}°", w.temp_c),
                        RectF::new(x, card.y + 36.0, inner_w, 58.0),
                        48.0,
                        t.text,
                        TextWeight::SemiBold,
                    );
                    line(
                        c,
                        &w.condition,
                        RectF::new(x, card.y + 92.0, inner_w, 24.0),
                        14.0,
                        t.text_muted,
                    );
                    line(
                        c,
                        &format!("湿度 {}%", w.humidity),
                        RectF::new(x, card.y + 120.0, inner_w - 56.0, 22.0),
                        14.0,
                        t.text_muted,
                    );
                    let tail = match (w.min_c, w.max_c) {
                        (Some(lo), Some(hi)) => format!("{lo}° / {hi}°"),
                        _ => format!("风 {}km/h", w.wind_kmh),
                    };
                    right(
                        c,
                        &tail,
                        RectF::new(x, card.y + 120.0, inner_w, 22.0),
                        14.0,
                        t.text_muted,
                        TextWeight::Medium,
                    );
                }
            } else {
                line(
                    c,
                    if weather.is_some() {
                        "天气暂不可用"
                    } else {
                        "天气加载中"
                    },
                    RectF::new(x, card.y + 54.0, inner_w, 24.0),
                    16.0,
                    t.text_muted,
                );
                line(
                    c,
                    "稍后自动更新",
                    RectF::new(x, card.y + 84.0, inner_w, 22.0),
                    14.0,
                    t.text_muted.with_alpha(0.8),
                );
            }
        }
        _ => {
            header(c, title(item, "小组件"), None, card, &t);
            line(c, "暂不支持此类型", RectF::new(x, card.y + 56.0, inner_w, 24.0), 14.0, t.text_muted);
        }
    }
    c.pop_clip();
}

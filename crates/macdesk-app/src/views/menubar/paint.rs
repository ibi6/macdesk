//! Small vector controls drawn on the existing 32-DIP composition surface.
use super::layout::{self, Focus, Kind, Layout};
use super::{
    AppSnapshot, GlassCanvas, GpuDevice, MacDeskConfig, PeripheralKind, RectF, TextAlign,
    TextWeight, Theme, format_net_speed_short,
};
use chrono::NaiveDateTime;
use macdesk_gfx::theme::Color;
use std::borrow::Cow;
const WHITE: Color = Color::rgba(1., 1., 1., 1.);

fn label(c: &GlassCanvas<'_>, r: RectF, text: &str, fs: f32, bold: bool, col: Color) {
    c.draw_text(
        text,
        r,
        fs,
        if bold {
            TextWeight::SemiBold
        } else {
            TextWeight::Medium
        },
        col,
        TextAlign::Center,
    );
}
// Avoid cutting a UTF-8 sequence. DirectWrite still clips at the actual slot edge.
fn shorten(text: &str, max: f32, scale: f32) -> Cow<'_, str> {
    let mut used = 0.;
    let mut end = 0;
    for (i, ch) in text.char_indices() {
        used += scale
            * if ch.is_ascii() {
                if ch.is_ascii_uppercase() { 0.74 } else { 0.56 }
            } else {
                1.02
            };
        if used > max {
            return Cow::Owned(format!("{}…", &text[..end]));
        }
        if used + scale <= max {
            end = i + ch.len_utf8();
        }
    }
    Cow::Borrowed(text)
}
fn path(c: &GlassCanvas<'_>, x: f32, y: f32, pts: &[(f32, f32)], col: Color, w: f32) {
    for pair in pts.windows(2) {
        let (a, b) = pair[0];
        let (d, e) = pair[1];
        c.draw_line(x + a, y + b, x + d, y + e, col, w);
    }
}
fn plate(c: &GlassCanvas<'_>, l: &Layout, t: &Theme, blur: bool, adapt: bool, focus: &Focus) {
    let base = t.glass_bg_strong;
    if l.split {
        for r in [l.left, l.right] {
            if blur && !adapt {
                c.draw_liquid_glass(r, 13.5, t, false);
            } else {
                c.fill_rounded_rect(
                    r,
                    13.5,
                    base.with_alpha(if blur {
                        (base.a + 0.12).clamp(0.84, 1.)
                    } else {
                        1.
                    }),
                );
            }
            c.stroke_gradient_rounded_rect(
                r.inset(0.55, 0.55),
                13.,
                WHITE.with_alpha(if t.dark { 0.30 } else { 0.80 }),
                t.glass_divider.with_alpha(0.25),
                0.95,
            );
        }
    } else {
        let bar = RectF::new(0., 0., l.right.right() + 8., 32.);
        if blur && !adapt {
            c.draw_glass_strip(bar, t);
        } else {
            c.fill_rounded_rect(bar, 0., base.with_alpha(if blur { 0.94 } else { 1. }));
        }
        c.draw_line(0., 31.5, bar.w, 31.5, t.glass_divider, 0.8);
    }
    if focus.alpha > 0.001 {
        let r = focus.rect.inset(0., 0.5);
        let a = focus.alpha;
        let bg = if t.dark { WHITE } else { t.accent };
        c.fill_gradient_rounded_rect(r, 10., bg.with_alpha(0.17 * a), bg.with_alpha(0.085 * a));
        c.stroke_rounded_rect(r.inset(0.4, 0.4), 9.6, bg.with_alpha(0.15 * a), 0.8);
    }
}
fn shortcut(c: &GlassCanvas<'_>, r: RectF, k: Kind, t: &Theme) {
    let x = if r.w >= 40. { r.x + 12. } else { r.cx() };
    let y = r.cy();
    let color = t.text.with_alpha(0.88);
    let icon_r = RectF::new(x - 9.0, y - 9.0, 18.0, 18.0);
    let word = match k {
        Kind::Launch => {
            c.draw_launchpad_glyph(icon_r, color);
            "启动台"
        }
        Kind::Stage => {
            c.draw_stage_glyph(icon_r, color);
            "台前"
        }
        _ => {
            c.draw_gear_glyph(icon_r, color);
            "设置"
        }
    };
    if r.w >= 40. {
        label(
            c,
            RectF::new(r.x + 21., r.y, r.w - 25., r.h),
            word,
            11.7,
            false,
            t.text,
        );
    }
}
fn loads(c: &GlassCanvas<'_>, r: RectF, s: &AppSnapshot, t: &Theme) {
    let w = r.w * 0.5;
    for (i, (v, hue, name)) in [
        (s.stats.cpu_pct, t.accent, "CPU"),
        (s.stats.ram_pct, t.purple, "内存"),
    ]
    .iter()
    .enumerate()
    {
        let x = r.x + w * i as f32;
        let col = if *v >= 95 {
            t.danger
        } else if *v >= 85 {
            t.warn
        } else {
            *hue
        };
        if w >= 54. {
            c.draw_arc_ring(
                x + 9.,
                r.cy(),
                5.8,
                2.1,
                *v as f32 / 100.,
                col.with_alpha(0.20),
                col,
            );
            label(
                c,
                RectF::new(x + 17., r.y, 36., 10.5),
                name,
                8.9,
                false,
                t.text_muted,
            );
            label(
                c,
                RectF::new(x + 17., r.y + 10., 36., 13.),
                &format!("{v}%"),
                10.8,
                true,
                t.text,
            );
        } else {
            c.draw_arc_ring(
                x + 6.8,
                r.cy(),
                5.1,
                1.95,
                *v as f32 / 100.,
                col.with_alpha(0.20),
                col,
            );
            label(
                c,
                RectF::new(x + 13., r.y, w - 13., r.h),
                &v.to_string(),
                11.,
                true,
                t.text,
            );
        }
    }
}
fn throughput(c: &GlassCanvas<'_>, r: RectF, s: &AppSnapshot, t: &Theme) {
    for (i, (n, hue, dir)) in [
        (s.stats.net_rx_bps, t.success, 1.),
        (s.stats.net_tx_bps, t.accent, -1.),
    ]
    .into_iter()
    .enumerate()
    {
        let x = r.x + 7.;
        let y = r.y + 6. + 12. * i as f32;
        c.draw_line(x, y - 3. * dir, x, y + 3. * dir, hue, 1.25);
        path(c, x, y, &[(-2.7, 0.), (0., 3. * dir), (2.7, 0.)], hue, 1.2);
        let speed = if n >= 1_073_741_824 {
            format!("{:.1}G", n as f64 / 1073741824.)
        } else {
            format_net_speed_short(n)
        };
        c.draw_text(
            &speed,
            RectF::new(x + 7., y - 6., r.w - 15., 12.),
            10.,
            TextWeight::SemiBold,
            t.text,
            TextAlign::Left,
        );
    }
}
fn battery(c: &GlassCanvas<'_>, r: RectF, pct: u8, charging: bool, t: &Theme) {
    let x = if r.w >= 48. {
        r.right() - 24.
    } else {
        r.cx() - 10.5
    };
    let y = r.cy();
    let col = if charging {
        t.success
    } else if pct <= 20 {
        t.danger
    } else if pct <= 30 {
        t.warn
    } else {
        t.text
    };
    c.stroke_rounded_rect(
        RectF::new(x, y - 5., 18.5, 10.),
        2.65,
        t.text.with_alpha(0.65),
        1.1,
    );
    c.fill_rounded_rect(
        RectF::new(x + 20., y - 2., 1.7, 4.),
        0.85,
        t.text.with_alpha(0.66),
    );
    if pct > 0 {
        c.fill_rounded_rect(
            RectF::new(x + 1.55, y - 3.45, 15.4 * pct.min(100) as f32 / 100., 6.9),
            1.3,
            col,
        );
    }
    if charging {
        c.fill_rounded_rect(
            RectF::new(x + 5.4, y - 5., 7.8, 10.),
            2.,
            t.glass_bg_strong.with_alpha(1.),
        );
        path(
            c,
            x + 9.,
            y,
            &[(1.2, -4.), (-1.6, 0.), (1.8, 0.), (-0.6, 4.)],
            col,
            1.45,
        );
    }
    if r.w >= 48. {
        label(
            c,
            RectF::new(r.x, r.y, r.w - 25., r.h),
            &format!("{pct}%"),
            10.6,
            true,
            col,
        );
    }
}
fn bell(c: &GlassCanvas<'_>, r: RectF, unread: usize, t: &Theme) {
    let x = r.cx();
    let y = r.cy();
    // Subtle inner dome tint so the bell feels sculpted rather than hollow wireframe
    c.fill_rounded_rect(
        RectF::new(x - 4.5, y - 5.2, 9.0, 8.2),
        4.0,
        t.text.with_alpha(0.11),
    );
    c.draw_symbol(
        macdesk_gfx::symbols::Symbol::Bell,
        RectF::new(x - 8.5, y - 8.5, 17.0, 17.0),
        t.text.with_alpha(0.90),
    );
    if unread > 0 {
        c.fill_circle(x + 5.6, y - 5.6, 3.6, t.danger.with_alpha(0.28));
        c.fill_circle(x + 5.6, y - 5.6, 2.35, t.danger);
    }
}
#[allow(clippy::too_many_arguments)]
pub(super) fn draw(
    c: &GlassCanvas<'_>,
    gpu: &GpuDevice,
    t: &Theme,
    cfg: &MacDeskConfig,
    s: &AppSnapshot,
    l: &Layout,
    focus: &Focus,
    secondary: bool,
    adaptive: bool,
    volume_hover: bool,
    now: NaiveDateTime,
) {
    use Kind::*;
    let m = &cfg.menubar;
    plate(c, l, t, m.blur, adaptive, focus);
    for slot in &l.slots {
        let r = slot.rect;
        let (x, y) = (r.cx(), r.cy());
        match slot.kind {
            Power => {
                if m.logo_style == "win11" {
                    c.draw_win11_logo(x, y, 12.5, t.text)
                } else {
                    c.draw_macdesk_logo(x, y, 18.0, t.text);
                }
            }
            App => {
                let mut left = r.x + 4.;
                if !s.active_exe_path.is_empty() && r.w > 88. {
                    if let Some(icon) = gpu.get_cached_bitmap(&s.active_exe_path) {
                        c.draw_bitmap(&icon, RectF::new(left, y - 8., 16., 16.), 1.);
                        left += 20.;
                    }
                }
                let text = if s.active_app_name.trim().is_empty() {
                    "桌面"
                } else {
                    &s.active_app_name
                };
                let area = RectF::new(left, r.y, r.right() - left - 7., r.h);
                c.push_clip(area);
                label(c, area, &shorten(text, area.w, 14.), 14., true, t.text);
                c.pop_clip();

            }
            Launch | Settings | Stage => shortcut(c, r, slot.kind, t),
            Rule => c.draw_line(x, y - 6., x, y + 6., t.text.with_alpha(0.24), 0.9),
            Quota => {
                let low = s.ai_quota.primary_is_low;
                let col = if low { t.danger } else { t.purple };
                let text = if r.w < 56. {
                    "AI"
                } else if s.ai_quota.compact_text.is_empty() {
                    "AI 额度"
                } else {
                    &s.ai_quota.compact_text
                };
                c.fill_rounded_rect(r.inset(0., 2.), 9., col.with_alpha(0.14));
                c.fill_circle(r.x + 6.5, y, 2.5, col);
                let a = RectF::new(r.x + 10., r.y, r.w - 13., r.h);
                c.push_clip(a);
                label(
                    c,
                    a,
                    &shorten(text, a.w, 10.7),
                    10.7,
                    true,
                    if low { col } else { t.text },
                );
                c.pop_clip();
            }
            Proxy => {
                let delay = s.proxy.delay_ms;
                c.fill_circle(
                    r.x + 5.,
                    y,
                    2.6,
                    if delay.is_some_and(|n| n > 300) {
                        t.warn
                    } else {
                        t.success
                    },
                );
                let msg = delay.map_or_else(|| s.proxy.mode_label.clone(), |n| format!("{n} ms"));
                label(
                    c,
                    RectF::new(r.x + 9., r.y, r.w - 10., r.h),
                    &shorten(&msg, r.w - 11., 10.5),
                    10.5,
                    false,
                    t.text,
                );
            }
            Network => throughput(c, r, s, t),
            Load => loads(c, r, s, t),
            Battery => {
                let main = if secondary {
                    m.secondary.show_battery
                } else {
                    m.show_battery
                };
                let peripheral = l.periph.and_then(|i| s.peripherals.get(i));
                if main && s.stats.has_battery {
                    let cell = RectF::new(r.x, r.y, r.w.min(59.), r.h);
                    battery(c, cell, s.stats.battery_pct, s.stats.battery_charging, t);
                    if let Some(p) = peripheral.filter(|_| r.w >= 108.) {
                        let aux = RectF::new(cell.right(), r.y, r.w - cell.w, r.h);
                        label(
                            c,
                            aux,
                            &format!("外 {}%", p.percent),
                            10.,
                            false,
                            if p.percent <= 15 {
                                t.danger
                            } else {
                                t.text_muted
                            },
                        );
                    }
                } else if let Some(p) = peripheral {
                    if r.w > 45. {
                        let kind = match p.kind {
                            PeripheralKind::Mouse => "鼠标",
                            PeripheralKind::Keyboard => "键盘",
                            PeripheralKind::Headphones => "耳机",
                            PeripheralKind::Speaker => "音箱",
                            PeripheralKind::Gamepad => "手柄",
                            PeripheralKind::Stylus => "触控笔",
                            _ => "外设",
                        };
                        label(
                            c,
                            r,
                            &format!("{kind} {}%", p.percent),
                            10.,
                            true,
                            if p.percent <= 15 { t.danger } else { t.text },
                        );
                    } else {
                        battery(c, r, p.percent, p.charging, t);
                    }
                } else {
                    label(c, r, "外设", 10., false, t.text_muted);
                }
            }
            Tray => {
                c.draw_tray_glyph(RectF::new(x - 9.0, y - 9.0, 18.0, 18.0), t.text.with_alpha(0.90));
            }
            Pin(i) => {
                let Some(item) = s.tray_items.get(i) else {continue};
                let b = RectF::new(x - 8.5, y - 8.5, 17., 17.);
                if let Some(bmp) = gpu.get_cached_bitmap(&item.icon_key).or_else(|| {
                    if item.exe_path.is_empty() {
                        None
                    } else {
                        gpu.get_cached_bitmap(&item.exe_path)
                    }
                }) {
                    c.draw_bitmap(&bmp, b, 1.);
                } else {
                    c.fill_rounded_rect(b, 5., t.accent.with_alpha(0.20));
                    label(
                        c,
                        b,
                        &item
                            .title
                            .chars()
                            .next()
                            .unwrap_or('A')
                            .to_uppercase()
                            .to_string(),
                        10.,
                        true,
                        t.text,
                    );
                }
            }
            Bell => bell(c, r, s.notifications.len(), t),
            Control => {
                if volume_hover {
                    let text = if s.audio.muted {
                        "静音".into()
                    } else {
                        format!("{}%", s.audio.volume)
                    };
                    label(c, RectF::new(r.x, r.y, r.w, 19.), &text, 9.6, true, t.text);
                    let rail = RectF::new(x - 10., y + 6.5, 20., 2.4);
                    c.fill_rounded_rect(rail, 1.2, t.text.with_alpha(0.18));
                    if !s.audio.muted && s.audio.volume > 0 {
                        c.fill_rounded_rect(
                            RectF::new(
                                rail.x,
                                rail.y,
                                rail.w * s.audio.volume.min(100) as f32 / 100.,
                                rail.h,
                            ),
                            1.2,
                            t.accent,
                        );
                    }
                } else {
                    c.draw_control_center_glyph(x, y, if s.audio.muted { t.warn } else { t.text });
                }
            }
            Clock => {
                let (day, time) = layout::clock_labels(now, l.date, l.seconds, m.hour24);
                let day_w = match l.date {
                    1 => 44.,
                    2 => 74.,
                    3 => 99.,
                    _ => 0.,
                };
                if !day.is_empty() {
                    label(
                        c,
                        RectF::new(r.x, r.y, day_w, r.h),
                        &day,
                        11.,
                        false,
                        t.text,
                    );
                }
                let ti = RectF::new(r.x + day_w, r.y + 1.5, r.w - day_w, 21.);
                c.fill_rounded_rect(
                    ti,
                    9.5,
                    t.text.with_alpha(if t.dark { 0.092 } else { 0.066 }),
                );
                label(c, ti, &time, 11.6, true, t.text);
            }
        }
    }
}

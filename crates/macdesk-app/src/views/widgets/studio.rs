//! Lightweight Direct2D artwork shared by the desktop, gallery and preview.
use super::*;
use TextAlign::{Center, Left, Right};
use TextWeight::{Bold, Medium, SemiBold};
use chrono::{NaiveDateTime, Timelike};
use dynamics::Trace;
use std::f32::consts::TAU;

const WHITE: Color = Color::rgba(1., 1., 1., 1.);
const INK: Color = Color::rgb_u8(23, 30, 48, 1.);
fn rgb(n: u32) -> Color {
    Color::rgb_u8((n >> 16) as u8, (n >> 8) as u8, n as u8, 1.)
}
fn line(
    c: &GlassCanvas<'_>,
    s: &str,
    r: RectF,
    sz: f32,
    weight: TextWeight,
    col: Color,
    align: TextAlign,
) {
    c.draw_text_ex(s, r, sz, weight, col, align, false, true);
}
fn field(q: RectF, x: f32, y: f32, w: f32, h: f32) -> RectF {
    RectF::new(q.x + x, q.y + y, w, h)
}
fn bar(c: &GlassCanvas<'_>, r: RectF, v: f32, tint: Color, track: Color) {
    c.fill_rounded_rect(r, r.h * 0.5, track);
    if v > 0. {
        c.fill_rounded_rect(RectF::new(r.x, r.y, r.w * v.min(1.), r.h), r.h * 0.5, tint);
    }
}
pub(super) fn base(c: &GlassCanvas<'_>, q: RectF, it: &WidgetItemConfig, t: &Theme) {
    let custom = accent_color_opt(&it.accent, t);
    let gradient = match it.kind.as_str() {
        "weather" => return,
        "clock" => Some((0x283e66, 0x101728)),
        "media" => Some((0x322d45, 0x131927)),
        "countdown" => Some((0xffeed6, 0xffd5b5)).filter(|_| !t.dark),
        "note" => Some(if t.dark {
            (0x373028, 0x201e1c)
        } else {
            (0xfff4d3, 0xfffbef)
        }),
        _ => None,
    };
    if let Some((a, b)) = gradient {
        c.fill_gradient_rounded_rect(q, 22., rgb(a).with_alpha(0.96), rgb(b).with_alpha(0.97));
    } else {
        c.draw_liquid_glass(q, 22., t, false);
        let tint = match it.kind.as_str() {
            "battery" => 0x28c782,
            "ai_quota" => 0x926bf3,
            "todo" => 0x3997f7,
            "calendar" => 0xf76661,
            _ => 0x517ffd,
        };
        c.fill_rounded_rect(
            q.inset(0.8, 0.8),
            21.2,
            rgb(tint).with_alpha(if t.dark { 0.066 } else { 0.043 }),
        );
    }
    if let Some(a) = custom {
        c.fill_rounded_rect(
            q.inset(0.8, 0.8),
            21.2,
            a.with_alpha(if t.dark { 0.14 } else { 0.105 }),
        );
    }
    c.stroke_gradient_rounded_rect(
        q.inset(0.6, 0.6),
        21.4,
        WHITE.with_alpha(0.36),
        WHITE.with_alpha(0.09),
        1.,
    );
}
pub(super) fn response(
    c: &GlassCanvas<'_>,
    q: RectF,
    state: &dynamics::Response,
    t: &Theme,
    accent: Option<Color>,
    drag: bool,
) {
    let power = state.lift.max(0.);
    if power > 0.002 || state.pulse > 0.002 {
        c.stroke_rounded_rect(
            q.inset(0.7, 0.7),
            21.3,
            WHITE.with_alpha((0.8 * power + 0.2 * state.pulse).min(1.)),
            1.3,
        );
        let a = accent.unwrap_or(t.accent);
        if drag || state.pulse > 0.01 {
            c.stroke_rounded_rect(
                q.inset(-1.25, -1.25),
                23.25,
                a.with_alpha(if drag { 0.90 } else { state.pulse * 0.63 }),
                1.8,
            );
        }
    }
}
pub(super) fn clock(c: &GlassCanvas<'_>, q: RectF, now: NaiveDateTime, tint: Option<Color>) {
    let wide = q.w > 220.;
    let big = q.h > 200.;
    let acc = tint.unwrap_or(rgb(0x91dcff));
    let day = now.weekday().num_days_from_monday() as usize;
    let wd = [
        "星期一",
        "星期二",
        "星期三",
        "星期四",
        "星期五",
        "星期六",
        "星期日",
    ][day];
    let lunar = solar_to_lunar(now.date())
        .map(|l| format!("{}{}", l.month_name, l.short_label))
        .unwrap_or_default();
    let time = now.format("%H:%M").to_string();
    let date = format!("{}月{}日", now.month(), now.day());
    if !wide {
        line(
            c,
            wd,
            field(q, 16., 13., 88., 20.),
            13.,
            SemiBold,
            WHITE.with_alpha(0.82),
            Left,
        );
        let x = q.right() - 25.;
        let y = q.y + 23.;
        c.fill_circle(x, y, 10., acc.with_alpha(0.14));
        c.stroke_circle(x, y, 7., acc, 1.3);
        c.draw_line(x, y - 4., x, y, acc, 1.4);
        c.draw_line(x, y, x + 3., y + 2., acc, 1.4);
        line(
            c,
            &time,
            field(q, 4., 36., q.w - 8., 56.),
            43.,
            SemiBold,
            WHITE,
            Center,
        );
        for j in 0..24 {
            let h = if j % 6 == 0 { 10. } else { 5. };
            let on = j == now.hour();
            let x = q.x + 16. + (q.w - 32.) * j as f32 / 23.;
            c.fill_rounded_rect(
                RectF::new(
                    x - 1.,
                    q.y + 103. - h * 0.5,
                    if on { 3. } else { 1.7 },
                    if on { 12. } else { h },
                ),
                1.,
                if on { acc } else { WHITE.with_alpha(0.30) },
            );
        }
        line(
            c,
            &format!("{date}  {lunar}"),
            field(q, 7., 117., q.w - 14., 22.),
            11.,
            Medium,
            WHITE.with_alpha(0.87),
            Center,
        );
        return;
    }
    let (cx, cy, r) = if big {
        (q.cx(), q.y + 110., 88.)
    } else {
        (q.right() - 76., q.cy(), 52.)
    };
    c.fill_circle(cx, cy, r + 4., WHITE.with_alpha(0.047));
    c.stroke_circle(cx, cy, r + 4., WHITE.with_alpha(0.16), 1.);
    let pt = |k: f32, rad: f32| (cx + (k * TAU).sin() * rad, cy - (k * TAU).cos() * rad);
    for j in 0..60 {
        let hour = j % 5 == 0;
        let f = j as f32 / 60.;
        let (x, y) = pt(f, r - 2.);
        let (u, v) = pt(f, r - if hour { 10. } else { 5. });
        c.draw_line(
            x,
            y,
            u,
            v,
            WHITE.with_alpha(if hour { 0.85 } else { 0.34 }),
            if hour { 1.85 } else { 1. },
        );
    }
    let sec = now.second() as f32 / 60.;
    let min = (now.minute() as f32 + sec) / 60.;
    for (u, l, w, col) in [
        ((now.hour() as f32 + min) / 12., 0.49, 4., WHITE),
        (min, 0.72, 2.7, WHITE),
        (sec, 0.85, 1.4, acc),
    ] {
        let (x, y) = pt(u, r * l);
        let (a, b) = pt(u, -r * 0.12);
        c.draw_line(a, b, x, y, col, w);
        c.fill_circle(x, y, w * 0.5, col);
    }
    c.fill_circle(cx, cy, 3.6, acc);
    c.fill_circle(cx, cy, 1.6, INK);
    let (x, y, w, a) = if big {
        (12., 208., q.w - 24., Center)
    } else {
        (19., 46., q.w - 160., Left)
    };
    if !big {
        line(
            c,
            &format!("{wd}   ·   {date}"),
            field(q, x, 19., w, 20.),
            13.,
            SemiBold,
            acc,
            a,
        );
    }
    line(
        c,
        &now.format("%H:%M:%S").to_string(),
        field(q, x, y, w, 55.),
        if big { 39. } else { 36. },
        SemiBold,
        WHITE,
        a,
    );
    let label = if big {
        format!("{}年{date}  {wd}   ·   {lunar}", now.year())
    } else {
        format!("{}年   ·   农历{lunar}", now.year())
    };
    line(
        c,
        &label,
        field(q, x, if big { 269. } else { 109. }, w, 21.),
        12.5,
        Medium,
        WHITE.with_alpha(0.76),
        a,
    );
}
pub(super) fn calendar(
    c: &GlassCanvas<'_>,
    q: RectF,
    today: NaiveDate,
    t: &Theme,
    a: Option<Color>,
    month: i32,
    hits: &mut Vec<(RectF, WidgetHit)>,
) {
    let wide = q.w > 220.;
    let big = q.h > 200.;
    let offset = if wide { month } else { 0 };
    let (year, month_no) = dynamics::page(today.year(), today.month(), offset);
    let first = NaiveDate::from_ymd_opt(year, month_no, 1).unwrap_or(today);
    let accent = a.unwrap_or(if t.dark { rgb(0xff8883) } else { rgb(0xe0453d) });
    let wd = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"]
        [today.weekday().num_days_from_sunday() as usize];
    let lunar = solar_to_lunar(today)
        .map(|l| format!("{}{}", l.month_name, l.short_label))
        .unwrap_or_default();
    if !big {
        let w = if wide { 116. } else { q.w };
        let side = if offset == 0 {
            format!("{}月  {wd}", today.month())
        } else {
            format!("{year}年")
        };
        let hero = if offset == 0 {
            today.day().to_string()
        } else {
            format!("{month_no}月")
        };
        line(
            c,
            &side,
            field(q, 4., 14., w - 8., 22.),
            14.,
            Bold,
            accent,
            Center,
        );
        line(
            c,
            &hero,
            field(q, 2., 31., w - 4., 82.),
            if offset != 0 {
                32.
            } else if wide {
                52.
            } else {
                65.
            },
            SemiBold,
            t.text,
            Center,
        );
        line(
            c,
            if offset == 0 { &lunar } else { "今天" },
            field(q, 4., 114., w - 8., 22.),
            if wide { 10.8 } else { 13. },
            Medium,
            if offset == 0 { t.text_muted } else { accent },
            Center,
        );
        if !wide {
            return;
        }
        c.draw_line(
            q.x + 115.,
            q.y + 19.,
            q.x + 115.,
            q.bottom() - 19.,
            t.glass_divider,
            1.,
        );
    } else {
        line(
            c,
            &format!("{year}年  {month_no}月"),
            field(q, 18., 12., 180., 30.),
            19.,
            Bold,
            t.text,
            Left,
        );
        line(
            c,
            "今天",
            field(q, q.w - 84., 13., 42., 27.),
            14.,
            SemiBold,
            accent,
            Center,
        );
    }
    let (left, right, cy) = if big {
        (q.right() - 100., q.right() - 26., q.y + 26.5)
    } else {
        (q.x + 19., q.x + 97., q.y + 125.)
    };
    for (x, d) in [(left, -1), (right, 1)] {
        let tip = x + d as f32 * 2.;
        let end = x - d as f32 * 2.;
        c.fill_circle(x, cy, 10., t.text.with_alpha(0.056));
        c.draw_line(end, cy - 4., tip, cy, accent, 1.65);
        c.draw_line(tip, cy, end, cy + 4., accent, 1.65);
        hits.push((RectF::new(x - 12., cy - 12., 24., 24.), WidgetHit::Month(d)));
    }
    hits.push((
        RectF::new((left + right) * 0.5 - 23., cy - 12., 46., 24.),
        WidgetHit::Month(0),
    ));

    let lead = first.weekday().num_days_from_sunday() as usize;
    let days = (first
        .checked_add_months(chrono::Months::new(1))
        .unwrap_or(first)
        - first)
        .num_days() as usize;
    let lines = (lead + days).div_ceil(7).clamp(4, 6);
    let left = if big { 14. } else { 125. };
    let top = if big { 51. } else { 12. };
    let step = (q.w - left - 13.) / 7.;
    let hh = if big { 21. } else { 16. };
    let dy = (q.h - top - hh - if big { 48. } else { 11. }) / lines as f32;
    for (i, label) in ["日", "一", "二", "三", "四", "五", "六"]
        .iter()
        .enumerate()
    {
        line(
            c,
            label,
            field(q, left + step * i as f32, top, step, hh),
            if big { 12. } else { 10. },
            Medium,
            if i == 0 || i == 6 {
                accent
            } else {
                t.text_muted
            },
            Center,
        );
    }
    for day in 1..=days {
        let i = lead + day - 1;
        let r = field(
            q,
            left + step * (i % 7) as f32,
            top + hh + dy * (i / 7) as f32,
            step,
            dy,
        );
        let sel = offset == 0 && today.day() == day as u32;
        if sel {
            c.fill_circle(
                r.cx(),
                r.cy(),
                (dy * 0.46).min(if big { 14. } else { 10. }),
                accent,
            );
        }
        line(
            c,
            &day.to_string(),
            r,
            if big { 14. } else { 10.8 },
            if sel { Bold } else { Medium },
            if sel { WHITE } else { t.text },
            Center,
        )
    }
    if big {
        c.draw_line(
            q.x + 17.,
            q.bottom() - 41.,
            q.right() - 17.,
            q.bottom() - 41.,
            t.glass_divider,
            1.,
        );
        line(
            c,
            &format!(
                "今天   {}月{}日  {wd}   ·   农历{lunar}",
                today.month(),
                today.day()
            ),
            field(q, 18., q.h - 35., q.w - 36., 24.),
            13.,
            SemiBold,
            t.text,
            Left,
        );
    }
}
fn sky(c: &GlassCanvas<'_>, x: f32, y: f32, s: f32, icon: &str) {
    let p = |a: f32, b: f32, r: f32, ink: Color| c.fill_circle(x + a * s, y + b * s, r * s, ink);
    let rain = matches!(icon, "🌧" | "🌦" | "⛈");
    let snow = icon == "❄";
    if !matches!(icon, "☁" | "🌫" | "🌧" | "⛈" | "❄") {
        for (r, alpha) in [(40., 0.045), (33., 0.09), (27., 0.16)] {
            p(5., -6., r, rgb(0xffe391).with_alpha(alpha));
        }
        p(5., -6., 20., rgb(0xffbc52));
        p(5., -7., 19., rgb(0xffd575));
        p(5., -9., 16.5, rgb(0xffe698));
        if matches!(icon, "☀" | "☀️" | "🌞") {
            return;
        }
    }
    let tone = if rain { rgb(0xdee7fb) } else { rgb(0xf7fcff) };
    let shift = if rain || snow { -7. } else { 0. };
    for (dx, dy, r) in [
        (-23., 11., 10.),
        (-9., 4., 16.),
        (7., 8., 13.),
        (19., 13., 8.),
    ] {
        p(dx, dy + shift + 1.8, r, rgb(0xc2d7ef));
        p(dx, dy + shift, r, tone)
    }
    c.fill_rounded_rect(
        RectF::new(x - 23. * s, y + (8. + shift) * s, 42. * s, 13. * s),
        3. * s,
        tone,
    );
    if rain || snow {
        for j in 0..4 {
            let dx = -22. + 12. * j as f32;
            let z = if j % 2 == 0 { 0. } else { 4. };
            if snow {
                p(dx, 23. + z, 2.5, WHITE);
            } else {
                c.draw_line(
                    x + dx * s,
                    y + (20. + z) * s,
                    x + (dx - 3.) * s,
                    y + (26. + z) * s,
                    rgb(0xaeeaff),
                    2.5 * s,
                );
            }
        }
    }
}
pub(super) fn weather(
    c: &GlassCanvas<'_>,
    q: RectF,
    it: &WidgetItemConfig,
    snap: &AppSnapshot,
    t: &Theme,
) {
    let city = it.title.trim();
    let wide = q.w > 220.;
    let big = q.h > 200.;
    let key = macdesk_win32::weather::normalize_weather_city_key(city);
    let data = snap.weather_by_city.get(&key);
    let icon = data.filter(|w| w.ok).map_or("☁", |w| w.icon.as_str());
    let (a, b) = match icon {
        "🌧" | "🌦" | "⛈" => (0x2f486f, 0x567ea1),
        "☁" | "🌫" => (0x375d8d, 0x6891b5),
        "❄" => (0x30589b, 0x649fe0),
        _ => (0x1762c7, 0x499fea),
    };
    c.fill_gradient_rounded_rect(q, 22., rgb(a).with_alpha(0.98), rgb(b).with_alpha(0.96));
    if let Some(col) = accent_color_opt(&it.accent, t) {
        c.fill_rounded_rect(q, 22., col.with_alpha(0.18))
    }
    c.stroke_gradient_rounded_rect(
        q.inset(0.6, 0.6),
        21.4,
        WHITE.with_alpha(0.5),
        WHITE.with_alpha(0.16),
        1.,
    );
    let name = data
        .filter(|w| !w.city.is_empty())
        .map(|w| w.city.as_str())
        .unwrap_or(if city.is_empty() {
            "自动定位"
        } else {
            city
        });
    let x = q.x + 20.;
    let y = q.y + 24.;
    c.stroke_circle(x, y - 1.8, 4.4, WHITE, 1.4);
    c.fill_circle(x, y - 1.8, 1.45, WHITE);
    c.draw_line(x - 3.6, y + 0.5, x, y + 6., WHITE, 1.45);
    c.draw_line(x + 3.6, y + 0.5, x, y + 6., WHITE, 1.45);
    line(
        c,
        name,
        field(q, 32., 11., if wide { q.w - 160. } else { 81. }, 25.),
        14.,
        SemiBold,
        WHITE,
        Left,
    );
    let (cx, cy, s) = if big {
        (q.right() - 81., q.y + 83., 1.83)
    } else if wide {
        (q.right() - 69., q.y + 56., 1.32)
    } else {
        (q.right() - 40., q.y + 56., 0.88)
    };
    sky(c, cx, cy, s, icon);
    if let Some(w) = data.filter(|w| w.ok) {
        line(
            c,
            &format!("{}°", w.temp_c),
            field(
                q,
                13.,
                if big { 40. } else { 31. },
                if wide { 133. } else { 91. },
                if big { 84. } else { 61. },
            ),
            if big {
                65.
            } else if !wide && w.temp_c < -9 {
                34.
            } else {
                47.
            },
            Medium,
            WHITE,
            Left,
        );
        let temp = match (w.min_c, w.max_c) {
            (Some(lo), Some(hi)) => format!("低 {lo}°   高 {hi}°"),
            _ => "".to_owned(),
        };
        if wide {
            let dy = if big { 124. } else { 63. };
            line(
                c,
                &w.condition,
                field(q, if big { 18. } else { 123. }, dy - 17., 100., 26.),
                16.,
                SemiBold,
                WHITE,
                Left,
            );
            line(
                c,
                &temp,
                field(
                    q,
                    if big { 111. } else { 124. },
                    dy + if big { -16. } else { 8. },
                    118.,
                    22.,
                ),
                12.,
                Medium,
                WHITE.with_alpha(0.92),
                Left,
            );
            if big {
                let info = [
                    ("空气湿度", format!("{}%", w.humidity)),
                    ("实时风速", format!("{} km/h", w.wind_kmh)),
                    ("天气状况", w.condition.clone()),
                    ("今日温度", temp),
                ];
                for (i, (title, value)) in info.iter().enumerate() {
                    let w = (q.w - 42.) / 2.;
                    let r = field(
                        q,
                        16. + (i % 2) as f32 * (w + 10.),
                        151. + (i / 2) as f32 * 78.,
                        w,
                        70.,
                    );
                    c.fill_rounded_rect(r, 15., INK.with_alpha(0.17));
                    line(
                        c,
                        title,
                        field(r, 13., 9., w - 26., 18.),
                        12.,
                        Medium,
                        WHITE.with_alpha(0.82),
                        Left,
                    );
                    line(
                        c,
                        value,
                        field(r, 13., 31., w - 26., 28.),
                        16.,
                        SemiBold,
                        WHITE,
                        Left,
                    );
                }
            } else {
                let r = field(q, 13., q.h - 49., q.w - 26., 36.);
                c.fill_rounded_rect(r, 13., INK.with_alpha(0.18));
                line(
                    c,
                    &format!("湿度  {}%", w.humidity),
                    field(r, 12., 0., 100., r.h),
                    12.5,
                    Medium,
                    WHITE,
                    Left,
                );
                line(
                    c,
                    &format!("风速  {} km/h", w.wind_kmh),
                    field(r, 114., 0., r.w - 130., r.h),
                    12.5,
                    Medium,
                    WHITE,
                    Right,
                );
                c.draw_line(
                    r.cx(),
                    r.y + 10.,
                    r.cx(),
                    r.bottom() - 10.,
                    WHITE.with_alpha(0.34),
                    1.,
                );
            }
        } else {
            line(
                c,
                &w.condition,
                field(q, 16., 91., q.w - 32., 21.),
                13.,
                SemiBold,
                WHITE,
                Left,
            );
            line(
                c,
                &format!("{temp}  湿{}%", w.humidity),
                field(q, 16., 115., q.w - 25., 21.),
                11.,
                Medium,
                WHITE.with_alpha(0.94),
                Left,
            );
        }
    } else {
        line(
            c,
            if data.is_some() {
                "暂离线"
            } else {
                "获取中"
            },
            field(q, 15., 49., q.w - 92., 32.),
            17.,
            Bold,
            WHITE,
            Left,
        );
        let why = data
            .map(|v| v.error.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("双击更换城市");
        line(
            c,
            why,
            field(q, 15., q.h - 50., q.w - 30., 36.),
            12.,
            Medium,
            WHITE.with_alpha(0.84),
            Left,
        );
    }
}

pub(super) fn stats(
    c: &GlassCanvas<'_>,
    q: RectF,
    snap: &AppSnapshot,
    t: &Theme,
    trace: &Trace,
    tint: Option<Color>,
) {
    let st = &snap.stats;
    let wide = q.w > 220.;
    let big = q.h > 200.;
    let primary = tint.unwrap_or(t.accent);
    let cy = q.y + if wide { 75. } else { 67. };
    line(
        c,
        if wide { "系统性能" } else { "性能" },
        field(q, 16., 11., 100., 20.),
        14.,
        Bold,
        t.text,
        Left,
    );
    if wide {
        line(
            c,
            &format!("MacDesk  {:.1} MB", st.process_mem_mb),
            field(q, q.w - 170., 11., 154., 20.),
            11.5,
            Medium,
            t.text_muted,
            Right,
        );
        let speed = format_net_speed_short(st.net_rx_bps);
        for (i, (name, value, u, paint)) in [
            (
                "CPU",
                format!("{}%", st.cpu_pct),
                st.cpu_pct as f32 / 100.,
                primary,
            ),
            (
                "内存",
                format!("{}%", st.ram_pct),
                st.ram_pct as f32 / 100.,
                t.purple,
            ),
            (
                "下行网速",
                speed,
                (st.net_rx_bps as f32 / 10485760.).min(1.),
                t.success,
            ),
        ]
        .into_iter()
        .enumerate()
        {
            let x = q.x + q.w * (0.19 + i as f32 * 0.31);
            c.draw_arc_ring(x, cy, 30., 5., u, t.text.with_alpha(0.085), paint);
            line(
                c,
                &value,
                RectF::new(x - 27., cy - 11., 54., 22.),
                if i == 2 { 11. } else { 14.5 },
                Bold,
                t.text,
                Center,
            );
            line(
                c,
                name,
                RectF::new(x - 40., cy + 36., 80., 18.),
                12.,
                Medium,
                t.text_muted,
                Center,
            );
        }
        if !big {
            return;
        }
    } else {
        line(
            c,
            &format!("{}%", st.cpu_pct),
            field(q, 15., 35., q.w - 28., 34.),
            27.,
            Bold,
            t.text,
            Left,
        );
        line(
            c,
            "CPU",
            field(q, q.w - 60., 40., 43., 25.),
            12.,
            SemiBold,
            primary,
            Right,
        );
        line(
            c,
            &format!("内存   {}%", st.ram_pct),
            field(q, 16., 113., q.w - 32., 25.),
            12.,
            SemiBold,
            t.text_muted,
            Left,
        );
    }
    let chart = if big {
        field(q, 18., 175., q.w - 36., 82.)
    } else {
        field(q, 16., 75., q.w - 32., 32.)
    };
    if big {
        line(
            c,
            "近期占用",
            field(q, 18., 143., 110., 20.),
            13.,
            SemiBold,
            t.text,
            Left,
        );
        line(
            c,
            &format!("{} 次采样", trace.n),
            field(q, q.w - 150., 143., 132., 20.),
            11.,
            Medium,
            t.text_muted,
            Right,
        );
        for i in 0..3 {
            let y = chart.y + chart.h * 0.5 * i as f32;
            c.draw_line(chart.x, y, chart.right(), y, t.glass_divider, 0.7);
        }
        let mem = if st.ram_total_gb > 0. {
            format!("内存  {:.1} / {:.1} GB", st.ram_used_gb, st.ram_total_gb)
        } else {
            format!("内存  {}%", st.ram_pct)
        };
        line(
            c,
            &mem,
            field(q, 18., 271., 163., 31.),
            12.,
            SemiBold,
            t.purple,
            Left,
        );
        line(
            c,
            &format!("上行  {}", format_net_speed_short(st.net_tx_bps)),
            field(q, q.w - 146., 271., 128., 31.),
            12.,
            SemiBold,
            t.success,
            Right,
        );
    }
    if trace.n < 2 {
        bar(
            c,
            field(chart, 0., chart.h * 0.5 - 2., chart.w, 4.),
            st.cpu_pct as f32 / 100.,
            primary,
            t.slider_track,
        );
        return;
    }
    for k in 0..if big { 2 } else { 1 } {
        let paint = if k == 0 { primary } else { t.purple };
        let mut last = None;
        for i in 0..trace.n {
            let x = chart.x + i as f32 * chart.w / (trace.n - 1) as f32;
            let y = chart.bottom() - chart.h * trace.at(i, k);
            if let Some((a, b)) = last {
                c.draw_line(a, b, x, y, paint, 1.9);
            }
            last = Some((x, y));
            if i == trace.n - 1 {
                c.fill_circle(x, y, 5., paint.with_alpha(0.18));
                c.fill_circle(x, y, 2.9, paint);
            }
        }
    }
}
pub(super) fn media(
    c: &GlassCanvas<'_>,
    q: RectF,
    s: &AppSnapshot,
    tint: Option<Color>,
    preview: bool,
    hover: Option<(f32, f32)>,
    hits: &mut Vec<(RectF, WidgetHit)>,
) {
    let m = &s.media;
    let big = q.h > 200.;
    let wide = q.w > 220.;
    let title = if m.title.is_empty() {
        "暂无媒体播放"
    } else {
        &m.title
    };
    let artist = if !m.active {
        "打开音乐应用后自动同步"
    } else if !m.artist.is_empty() {
        &m.artist
    } else {
        &m.app_name
    };
    let light = tint.unwrap_or(rgb(0xffbe91)).lerp(WHITE, 0.18);
    let side = if big {
        102.
    } else if wide {
        62.
    } else {
        35.
    };
    let art = field(q, 15., 15., side, side);
    if let Some(cover) = c.gpu.get_cached_bitmap("island:cover").filter(|_| m.active) {
        c.draw_bitmap_rounded(&cover, art, side * 0.19, 1.);
    } else {
        draw_media_tile(c, art, light.with_alpha(0.15), light);
    }
    let off = art.right() - q.x + if wide { 14. } else { 8. };
    let w = q.w - off - 15.;
    if wide {
        line(
            c,
            if !m.active {
                "媒体"
            } else if m.playing {
                "正在播放"
            } else {
                "已暂停"
            },
            field(q, off, if big { 24. } else { 13. }, w - 32., 16.),
            11.,
            SemiBold,
            light,
            Left,
        );
        if m.active {
            for (i, h) in [6., 11., 15., 9., 5.].into_iter().enumerate() {
                let height = if m.playing { h } else { 3. };
                c.fill_rounded_rect(
                    RectF::new(
                        q.right() - 37. + i as f32 * 4.,
                        q.y + (if big { 32. } else { 21. }) - height * 0.5,
                        2.6,
                        height,
                    ),
                    1.3,
                    light,
                );
            }
        }
    }
    line(
        c,
        title,
        field(
            q,
            off,
            if big {
                43.
            } else if wide {
                31.
            } else {
                13.
            },
            w,
            if big { 32. } else { 23. },
        ),
        if big {
            21.
        } else if wide {
            17.
        } else {
            13.
        },
        Bold,
        WHITE,
        Left,
    );
    line(
        c,
        artist,
        field(
            q,
            off,
            if big {
                81.
            } else if wide {
                56.
            } else {
                35.
            },
            w,
            17.,
        ),
        if big {
            14.
        } else if wide {
            12.
        } else {
            10.5
        },
        Medium,
        WHITE.with_alpha(0.68),
        Left,
    );
    let lyric = s
        .media_lyric
        .as_deref()
        .filter(|l| !l.trim().is_empty())
        .unwrap_or(&m.app_name);
    if big {
        let r = field(q, 15., 136., q.w - 30., 83.);
        c.fill_rounded_rect(r, 15., WHITE.with_alpha(0.063));
        c.draw_text_ex(
            if lyric.is_empty() {
                "等待媒体信息"
            } else {
                lyric
            },
            r.inset(13., 9.),
            16.,
            SemiBold,
            light,
            Center,
            true,
            true,
        );
    } else if wide {
        line(
            c,
            lyric,
            field(q, 16., 87., q.w - 32., 20.),
            12.5,
            SemiBold,
            light,
            Left,
        );
    } else {
        line(
            c,
            lyric,
            field(q, 14., 57., q.w - 28., 35.),
            11.5,
            Medium,
            light,
            Center,
        );
    }
    let y = if big {
        q.bottom() - 44.
    } else {
        q.bottom() - 24.
    };
    if m.active && m.dur_sec.is_finite() && m.dur_sec > 0. && m.pos_sec.is_finite() {
        let ratio = (m.pos_sec / m.dur_sec).clamp(0., 1.) as f32;
        let time = |sec: f64| {
            let n = sec.max(0.) as u64;
            format!("{:02}:{:02}", n / 60, n % 60)
        };
        if big || !wide {
            bar(
                c,
                field(q, 16., if big { 239. } else { 96. }, q.w - 32., 3.),
                ratio,
                light,
                WHITE.with_alpha(0.16),
            );
        }
        if wide {
            line(
                c,
                &time(m.pos_sec.min(m.dur_sec)),
                RectF::new(q.x + 17., y - 10., 69., 20.),
                11.,
                Medium,
                WHITE.with_alpha(0.7),
                Left,
            );
            line(
                c,
                &time(m.dur_sec),
                RectF::new(q.right() - 86., y - 10., 69., 20.),
                11.,
                Medium,
                WHITE.with_alpha(0.7),
                Right,
            );
        }
    }
    let d = if big { 44. } else { 32. };
    c.fill_circle(q.cx(), y, d * 0.5, WHITE.with_alpha(0.13));
    for (rect, action) in draw_transport(
        c,
        q.cx(),
        y,
        d,
        hover,
        m.playing,
        WHITE,
        light.with_alpha(0.21),
    ) {
        if !preview {
            hits.push((rect, WidgetHit::Action(AppAction::MediaControl(action))))
        }
    }
}
pub(super) fn countdown(
    c: &GlassCanvas<'_>,
    q: RectF,
    it: &WidgetItemConfig,
    t: &Theme,
    today: NaiveDate,
) {
    let big = q.h > 200.;
    let wide = q.w > 220.;
    let days = countdown_date(&it.subtitle).map(|v| (v - today).num_days());
    let (tag, val) = match days {
        Some(0) => ("就是今天", "今天".to_owned()),
        Some(n) if n > 0 => ("还有", format!("{n} 天")),
        Some(n) => ("已过", format!("{} 天", n.abs())),
        None => ("日期无效", "双击修改".to_owned()),
    };
    let acc = accent_color_opt(&it.accent, t).unwrap_or(if t.dark {
        rgb(0xffb376)
    } else {
        rgb(0xb84a25)
    });
    let title = if it.title.is_empty() {
        "倒数日"
    } else {
        &it.title
    };
    let w = if wide && !big { q.w - 134. } else { q.w - 30. };
    line(
        c,
        title,
        field(q, 16., 14., w, 22.),
        14.,
        Bold,
        t.text,
        Left,
    );
    line(
        c,
        tag,
        field(q, 16., if big { 61. } else { 41. }, w, 18.),
        11.5,
        SemiBold,
        acc,
        Left,
    );
    let n = val.chars().count() as f32;
    let size = (w / (n * 0.66 + 0.45))
        .clamp(17., if big { 56. } else { 35. })
        .floor();
    line(
        c,
        &val,
        field(
            q,
            14.,
            if big { 90. } else { 60. },
            w + 3.,
            if big { 72. } else { 45. },
        ),
        size,
        Bold,
        t.text,
        Left,
    );
    line(
        c,
        it.subtitle.trim(),
        field(q, 16., q.h - 40., w, 26.),
        12.,
        Medium,
        t.text_muted,
        Left,
    );
    if wide {
        let (cx, cy, r) = if big {
            (q.right() - 83., q.bottom() - 87., 54.)
        } else {
            (q.right() - 74., q.cy(), 46.)
        };
        c.stroke_circle(cx, cy, r + 6., acc.with_alpha(0.15), 1.);
        for j in 0..32 {
            let angle = TAU * j as f32 / 32.;
            let x = angle.sin();
            let y = -angle.cos();
            c.draw_line(
                cx + x * (r - 6.),
                cy + y * (r - 6.),
                cx + x * r,
                cy + y * r,
                acc.with_alpha(0.54),
                1.7,
            );
        }
        c.stroke_rounded_rect(RectF::new(cx - 16., cy - 14., 32., 30.), 6., acc, 2.);
        for sign in [-1., 1.] {
            let x = cx + 7. * sign;
            c.draw_line(x, cy - 18., x, cy - 10., acc, 2.6);
        }
        c.draw_line(cx - 15., cy - 5., cx + 15., cy - 5., acc, 2.);
        c.fill_circle(cx + 6., cy + 6., 3.5, acc);
    }
}

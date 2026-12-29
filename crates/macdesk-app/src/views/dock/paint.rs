//! Small Direct2D primitives. The existing compositor owns the actual glass,
//! wallpaper brush, sprite cache and the moving window.
use super::{Color, GlassCanvas, RectF, TextAlign, TextWeight, Theme};
const WHITE: Color = Color::rgba(1., 1., 1., 1.);
const INK: Color = Color::rgb_u8(9, 18, 38, 1.);

pub(super) fn accent(rgb: Option<[u8; 3]>, theme: &Theme) -> Color {
    let Some([r, g, b]) = rgb else {
        return theme.accent;
    };
    let c = Color::rgb_u8(r, g, b, 1.);
    let luma = c.r * 0.21 + c.g * 0.72 + c.b * 0.07;
    if theme.dark {
        c.lerp(WHITE, ((0.58 - luma) * 0.78).clamp(0.06, 0.40))
    } else {
        c.lerp(INK, ((luma - 0.50) * 0.65).clamp(0.02, 0.32))
    }
}

pub(super) fn rim(c: &GlassCanvas<'_>, r: RectF, rad: f32, t: &Theme) {
    c.stroke_gradient_rounded_rect(
        r.inset(0.85, 0.85),
        rad - 0.85,
        WHITE.with_alpha(if t.dark { 0.33 } else { 0.75 }),
        WHITE.with_alpha(if t.dark { 0.09 } else { 0.19 }),
        0.85,
    );
    c.stroke_gradient_rounded_rect(
        r.inset(2., 2.),
        rad - 2.,
        WHITE.with_alpha(0.02),
        INK.with_alpha(if t.dark { 0.14 } else { 0.08 }),
        0.7,
    );
}
pub(super) fn divider(c: &GlassCanvas<'_>, r: RectF, x: f32, t: &Theme) {
    let x = x.round();
    let h = (r.h * 0.59).min(45.);
    c.fill_rounded_rect(
        RectF::new(x - 0.5, r.cy() - h * 0.5, 1., h),
        0.5,
        if t.dark {
            WHITE.with_alpha(0.29)
        } else {
            INK.with_alpha(0.23)
        },
    );
    c.fill_rounded_rect(
        RectF::new(x + 0.5, r.cy() - h * 0.5, 0.8, h),
        0.4,
        WHITE.with_alpha(if t.dark { 0.09 } else { 0.42 }),
    );
}

// Reflection on the material, not a second copy of the icon. Use the shared
// solid brush for every frame-varying tint, keeping the gradient cache bounded.
pub(super) fn light(
    c: &GlassCanvas<'_>,
    shelf: RectF,
    r: RectF,
    tint: Color,
    active: bool,
    focus: f32,
    dark: bool,
) {
    if r.w < 14. {
        return;
    }
    let strength = (if active { 0.42f32 } else { 0. }).max(focus);
    let w = (r.w * 0.72).min(shelf.h * 1.18);
    let y = shelf.bottom() - 10.;
    if strength > 0.005 {
        let a = strength * if dark { 1.25 } else { 1.0 };
        for (span, h, opacity) in [
            (1.18, 0.56, 0.051),
            (1.05, 0.43, 0.06),
            (0.89, 0.28, 0.10),
            (0.67, 0.14, 0.14),
        ] {
            let width = w * span;
            let height = shelf.h * h;
            c.fill_rounded_rect(
                RectF::new(r.cx() - width * 0.5, y - height + 3., width, height),
                height.min(width) * 0.5,
                tint.with_alpha(a * opacity),
            );
        }
    }
    let f = ((y - r.bottom()) / 23.).clamp(0., 1.);
    let width = w * (0.92 - f * 0.25);
    c.fill_rounded_rect(
        RectF::new(r.cx() - width * 0.5, y - 3.6, width, 4.65),
        2.55,
        INK.with_alpha(0.043 - 0.015 * f),
    );
    c.fill_rounded_rect(
        RectF::new(r.cx() - width * 0.37, y - 2.4, width * 0.74, 3.0),
        1.5,
        INK.with_alpha(0.054 - 0.028 * f),
    );
}

pub(super) fn status(
    c: &GlassCanvas<'_>,
    shelf: RectF,
    r: RectF,
    tint: Color,
    active: bool,
    theme: &Theme,
) {
    let y = shelf.bottom() - 4.9;
    if !active {
        c.fill_circle(r.cx(), y, (r.w * 0.06).clamp(0.6, 2.05), theme.dot_color);
        return;
    }
    let width = (r.w * 0.30).min(17.);
    let h = width.min(3.5);
    let bar = RectF::new(r.cx() - width * 0.5, y - h * 0.5, width, h);
    c.fill_rounded_rect(bar.inset(-1.8, -1.25), 3.2, tint.with_alpha(0.18));
    c.fill_rounded_rect(bar, h * 0.5, tint);
    if width > 6. {
        c.draw_line(
            bar.x + 2.,
            bar.y + 0.75,
            bar.right() - 2.,
            bar.y + 0.75,
            WHITE.with_alpha(0.42),
            0.72,
        );
    }
}
pub(super) fn count(c: &GlassCanvas<'_>, r: RectF, n: usize, t: &Theme) {
    if n < 2 || r.w < 21. {
        return;
    }
    const NUMS: [&str; 11] = ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "9+"];
    let h = (r.w * 0.40).clamp(10., 16.5);
    let w = if n > 9 { h * 1.35 } else { h };
    let b = RectF::new(r.right() - w + 1., r.y - 0.8, w, h);
    let (bg, fg) = if t.dark {
        (WHITE, INK)
    } else {
        (Color::rgb_u8(34, 46, 68, 1.), WHITE)
    };
    c.fill_rounded_rect(b.inset(-1., -1.), h * 0.5 + 1., fg.with_alpha(0.78));
    c.fill_rounded_rect(b, h * 0.5, bg);
    c.draw_text(
        NUMS[n.min(10)],
        b,
        h * 0.62,
        TextWeight::Bold,
        fg,
        TextAlign::Center,
    );
}

pub(super) fn label(c: &GlassCanvas<'_>, r: RectF, name: &str, tint: Color, top: f32, win_w: f32) {
    let estimated: f32 = name
        .chars()
        .take(45)
        .map(|ch| match ch {
            'i' | 'l' | ' ' | '.' | 'I' | 't' => 4.4,
            'm' | 'w' | 'W' | 'M' => 11.4,
            _ if ch.is_ascii() => 7.8,
            _ => 13.1,
        })
        .sum();
    let w = (estimated + 38.).clamp(62., 234.).min(win_w - 16.);
    let b = RectF::new(
        (r.cx() - w * 0.5).clamp(8., win_w - 8. - w),
        (top - 38.).max(3.),
        w,
        28.,
    );
    let rad = 10.5;
    c.fill_rounded_rect(
        RectF::new(b.x - 1., b.y + 2., w + 2., 29.),
        rad + 1.,
        INK.with_alpha(0.13),
    );
    c.fill_gradient_rounded_rect(
        b,
        rad,
        Color::rgb_u8(41, 49, 67, 0.96),
        Color::rgb_u8(19, 25, 39, 0.95),
    );
    c.stroke_rounded_rect(b.inset(0.45, 0.45), rad, WHITE.with_alpha(0.27), 0.8);
    c.fill_circle(b.x + 13., b.cy(), 3.45, tint.lerp(WHITE, 0.24));
    let tr = RectF::new(b.x + 21., b.y, w - 30., b.h);
    c.push_clip(tr);
    c.draw_text(
        name,
        tr,
        12.35,
        TextWeight::Medium,
        WHITE,
        TextAlign::Center,
    );
    c.pop_clip();
}

// Draw once into the shell's existing 128 px sprite cache. Proportions are
// independent of the target DPI, including the fallback path on device reset.
pub(super) fn launcher(c: &GlassCanvas<'_>, r: RectF) {
    let k = r.w / 64.;
    c.fill_gradient_rounded_rect(
        r,
        15. * k,
        Color::rgb_u8(69, 81, 113, 1.),
        Color::rgb_u8(20, 24, 45, 1.),
    );
    c.stroke_rounded_rect(r.inset(k, k), 14.2 * k, WHITE.with_alpha(0.33), k);
    let tiles = [
        [58, 202, 255],
        [250, 96, 112],
        [255, 174, 57],
        [110, 226, 127],
        [138, 102, 255],
        [49, 148, 255],
        [255, 128, 38],
        [53, 206, 184],
        [250, 95, 169],
    ];
    for (i, [red, green, blue]) in tiles.into_iter().enumerate() {
        let b = RectF::new(
            r.x + (9.5 + 16. * (i % 3) as f32) * k,
            r.y + (9.5 + 16. * (i / 3) as f32) * k,
            13. * k,
            13. * k,
        );
        let tone = Color::rgb_u8(red, green, blue, 1.);
        c.fill_gradient_rounded_rect(b, 3.75 * k, tone.lerp(WHITE, 0.34), tone);
    }
}
pub(super) fn downloads(c: &GlassCanvas<'_>, r: RectF) {
    let k = r.w / 64.;
    let rr = |x: f32, y: f32, w: f32, h: f32| RectF::new(r.x + x * k, r.y + y * k, w * k, h * k);
    let blue = Color::rgb_u8(30, 131, 241, 1.);
    c.fill_rounded_rect(rr(1., 7., 27., 25.), 4.5 * k, blue);
    c.fill_rounded_rect(rr(1., 12., 62., 45.), 5. * k, blue);
    c.fill_gradient_rounded_rect(
        rr(5., 15.5, 54., 31.),
        3. * k,
        WHITE,
        Color::rgb_u8(181, 211, 246, 1.),
    );
    c.fill_gradient_rounded_rect(
        rr(1., 19., 62., 39.),
        5. * k,
        Color::rgb_u8(115, 220, 255, 1.),
        blue,
    );
    c.stroke_rounded_rect(
        rr(1.45, 19.45, 61.1, 38.1),
        4.6 * k,
        WHITE.with_alpha(0.53),
        0.9 * k,
    );
    c.fill_circle(
        r.cx(),
        r.y + 38.5 * k,
        12.2 * k,
        Color::rgb_u8(3, 87, 179, 0.35),
    );
    for (x, y, x2, y2) in [
        (32., 31., 32., 45.),
        (25.6, 39., 32., 45.5),
        (38.4, 39., 32., 45.5),
    ] {
        c.draw_line(
            r.x + x * k,
            r.y + y * k,
            r.x + x2 * k,
            r.y + y2 * k,
            WHITE,
            2.7 * k,
        );
    }
}
pub(super) fn settings(c: &GlassCanvas<'_>, r: RectF) {
    let u = r.w / 64.;
    let x = r.cx();
    let y = r.cy();
    let chrome = Color::rgb_u8(219, 226, 236, 1.);
    c.fill_gradient_rounded_rect(
        r,
        15. * u,
        Color::rgb_u8(239, 242, 247, 1.),
        Color::rgb_u8(151, 162, 179, 1.),
    );
    c.stroke_rounded_rect(r.inset(u, u), 14.5 * u, WHITE.with_alpha(0.71), u);
    c.fill_circle(x, y, 25. * u, Color::rgb_u8(57, 67, 85, 1.));
    for j in 0..20 {
        let (s, v) = (j as f32 * std::f32::consts::TAU / 20.).sin_cos();
        c.draw_line(
            x + s * 21.1 * u,
            y + v * 21.1 * u,
            x + s * 24.9 * u,
            y + v * 24.9 * u,
            chrome,
            2.6 * u,
        );
    }
    for j in 0..12 {
        let (s, v) = (j as f32 * std::f32::consts::TAU / 12.).sin_cos();
        c.draw_line(
            x + s * 12.5 * u,
            y + v * 12.5 * u,
            x + s * 19.4 * u,
            y + v * 19.4 * u,
            chrome,
            4.8 * u,
        );
    }
    c.stroke_circle(x, y, 12.2 * u, chrome, 6.1 * u);
    c.stroke_circle(x, y, 8.6 * u, INK, 1.5 * u);
    c.fill_circle(x, y, 6.5 * u, Color::rgb_u8(173, 186, 205, 1.));
}

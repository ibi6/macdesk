//! Island artwork, signal history, labels and transport controls.
use super::*;
use windows::Win32::Graphics::Direct2D::ID2D1Bitmap1;

/// Base colour at the underside of the capsule.
pub(super) const BG: Color = Color::rgb_u8(8, 8, 10, 1.0);
/// Neutral fallback when there is no usable artwork.
pub(super) const ACCENT: Color = Color::rgb_u8(108, 230, 203, 1.0);
/// Ink on top of white primary buttons.
pub(super) const INK: Color = Color::rgb_u8(8, 8, 10, 1.0);

/// Rounded-square album tile. Replaces the old spinning vinyl disc: a cover is a
/// cover, shown as a crisp rounded square with a short cross-fade between tracks.
pub(super) fn art_tile(
    c: &GlassCanvas<'_>,
    bmp: Option<&ID2D1Bitmap1>,
    previous: Option<&ID2D1Bitmap1>,
    fade: f32,
    rect: RectF,
    radius: f32,
    accent: Color,
) {
    c.fill_rounded_rect(rect, radius, Color::rgb_u8(22, 23, 30, 1.0));
    match (bmp, previous) {
        (Some(b), Some(old)) => {
            c.draw_bitmap_rounded(old, rect, radius, 1.0);
            c.draw_bitmap_rounded(b, rect, radius, fade.clamp(0.0, 1.0));
        }
        (Some(b), None) => c.draw_bitmap_rounded(b, rect, radius, 1.0),
        (None, Some(old)) => c.draw_bitmap_rounded(old, rect, radius, (1.0 - fade).clamp(0.0, 1.0)),
        (None, None) => {
            // Beamed eighth-note glyph for tracks without cover art.
            let s = rect.w.min(rect.h);
            let cx = rect.cx();
            let cy = rect.cy();
            let ink = accent.with_alpha(0.9);
            let r = s * 0.105;
            let left = cx - s * 0.13;
            let right = cx + s * 0.19;
            c.fill_circle(left, cy + s * 0.17, r, ink);
            c.fill_circle(right, cy + s * 0.10, r, ink);
            let stem = s * 0.055;
            c.fill_rounded_rect(
                RectF::new(left + r - stem * 0.5, cy - s * 0.19, stem, s * 0.37),
                stem * 0.5,
                ink,
            );
            c.fill_rounded_rect(
                RectF::new(right + r - stem * 0.5, cy - s * 0.26, stem, s * 0.37),
                stem * 0.5,
                ink,
            );
            c.fill_rounded_rect(
                RectF::new(
                    left + r - stem * 0.5,
                    cy - s * 0.24,
                    right - left + stem,
                    s * 0.085,
                ),
                s * 0.03,
                ink,
            );
        }
    }
    c.stroke_rounded_rect(
        rect.inset(0.5, 0.5),
        (radius - 0.5).max(0.0),
        Color::rgba(1.0, 1.0, 1.0, 0.07),
        1.0,
    );
}

/// A short history of measured audio output. No periodic input is synthesized.
pub(super) fn equalizer(
    c: &GlassCanvas<'_>,
    right_x: f32,
    baseline_y: f32,
    bars: &[f32; 7],
    accent: Color,
    scale: f32,
    playing: bool,
) {
    let center = baseline_y - 5.5 * scale;
    if !playing {
        for i in [0., 5.] {
            c.fill_rounded_rect(
                RectF::new(right_x - 10. + i, center - 4.5, 2.65, 9.),
                1.25,
                Color::rgba(0.86, 0.88, 0.94, 0.50),
            );
        }
        return;
    }
    for i in 0..5 {
        let v = bars[2 + i].clamp(0., 1.);
        let distance = (i as f32 - 2.).abs();
        let height = (3. + v * (15. - distance * 3.)) * scale;
        let ink = accent.with_alpha(0.95 - distance * 0.11);
        c.fill_rounded_rect(
            RectF::new(
                right_x - (2.5 + (4 - i) as f32 * 4.) * scale,
                center - height * 0.5,
                2.5 * scale,
                height,
            ),
            1.25 * scale,
            ink,
        );
    }
}

/// The moving selection indicator is drawn once per row.
pub(super) fn tab_label(
    c: &GlassCanvas<'_>,
    rect: RectF,
    label: &str,
    active: bool,
    hovered: bool,
    alpha: f32,
    _accent: Color,
) {
    if alpha > 0.01 && hovered && !active {
        c.fill_rounded_rect(rect.inset(8.0, 2.0), 9.0, Color::rgba(1.0, 1.0, 1.0, 0.05));
    }
    c.draw_text_ex(
        label,
        rect.inset(4.0, 0.0),
        12.5,
        if active {
            TextWeight::SemiBold
        } else {
            TextWeight::Medium
        },
        Color::rgba(1.0, 1.0, 1.0, alpha * if active { 0.96 } else { 0.42 }),
        TextAlign::Center,
        false,
        true,
    );
}

/// Two-tone capsule button: primary = solid white with near-black ink,
/// secondary = hairline ghost. Replaces the glossy accent pills inside the island.
pub(super) fn button(c: &GlassCanvas<'_>, rect: RectF, label: &str, primary: bool, hovered: bool) {
    let rad = rect.h * 0.5;
    if primary {
        c.fill_rounded_rect(
            rect,
            rad,
            if hovered {
                Color::rgba(1.0, 1.0, 1.0, 1.0)
            } else {
                Color::rgba(0.97, 0.97, 1.0, 0.94)
            },
        );
        c.draw_text_ex(
            label,
            rect.inset(8.0, 0.0),
            11.8,
            TextWeight::SemiBold,
            INK,
            TextAlign::Center,
            false,
            true,
        );
    } else {
        c.fill_rounded_rect(
            rect,
            rad,
            if hovered {
                Color::rgba(1.0, 1.0, 1.0, 0.10)
            } else {
                Color::rgba(1.0, 1.0, 1.0, 0.045)
            },
        );
        c.stroke_rounded_rect(
            rect.inset(0.4, 0.4),
            rad,
            Color::rgba(1.0, 1.0, 1.0, 0.12),
            0.8,
        );
        c.draw_text_ex(
            label,
            rect.inset(8.0, 0.0),
            11.8,
            TextWeight::Medium,
            Color::rgba(1.0, 1.0, 1.0, 0.86),
            TextAlign::Center,
            false,
            true,
        );
    }
}

/// PURE transport: white circular play/pause disc flanked by two quiet glyph
/// buttons. Returns the same hit rects as `draw_transport` so event routing is
/// unchanged.
pub(super) fn transport(
    c: &GlassCanvas<'_>,
    center_x: f32,
    center_y: f32,
    size: f32,
    hover: Option<(f32, f32)>,
    playing: bool,
    ink: Color,
    _accent: Color,
) -> [(RectF, &'static str); 3] {
    let spacing = size + 8.0;
    let buttons = [
        (
            RectF::new(
                center_x - spacing - size * 0.5,
                center_y - size * 0.5,
                size,
                size,
            ),
            "prev",
        ),
        (
            RectF::new(center_x - size * 0.5, center_y - size * 0.5, size, size),
            "toggle",
        ),
        (
            RectF::new(
                center_x + spacing - size * 0.5,
                center_y - size * 0.5,
                size,
                size,
            ),
            "next",
        ),
    ];
    let reveal = (ink.a / 0.96).clamp(0., 1.);
    let glyph = INK.with_alpha(reveal);
    for (rect, action) in buttons {
        let hovered = hover.is_some_and(|(x, y)| rect.contains(x, y));
        let (x, y) = (rect.cx(), rect.cy());
        if action == "toggle" {
            let r = size * 0.42;
            c.fill_circle(
                x,
                y,
                r + if hovered { 1.5 } else { 0.0 },
                if hovered {
                    Color::rgba(1.0, 1.0, 1.0, reveal)
                } else {
                    Color::rgba(0.97, 0.97, 1.0, ink.a)
                },
            );
            if playing {
                for left in [x - 4.2, x + 1.2] {
                    c.fill_rounded_rect(RectF::new(left, y - 5.2, 3.0, 10.4), 1.0, glyph);
                }
            } else {
                for step in 0..10 {
                    let half = 5.4 * (1.0 - step as f32 / 10.0);
                    let at = x - 2.6 + step as f32;
                    c.draw_line(at, y - half, at, y + half, glyph, 1.4);
                }
            }
        } else {
            let direction = if action == "prev" { -1.0 } else { 1.0 };
            let col = if hovered {
                Color::rgba(1.0, 1.0, 1.0, 0.98 * reveal)
            } else {
                ink.with_alpha(ink.a * 0.72)
            };
            if hovered {
                c.fill_circle(x, y, size * 0.42, Color::rgba(1.0, 1.0, 1.0, 0.08 * reveal));
            }
            let start = x - 4.2 * direction;
            for step in 0..7 {
                let half = 5.0 * (1.0 - step as f32 / 7.0);
                let at = start + direction * step as f32;
                c.draw_line(at, y - half, at, y + half, col, 1.45);
            }
            c.fill_rounded_rect(
                RectF::new(x + 4.2 * direction - 0.8, y - 5.0, 1.6, 10.0),
                0.7,
                col,
            );
        }
    }
    buttons
}

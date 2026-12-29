use crate::canvas::{GlassCanvas, RectF};
use crate::device::{TextAlign, TextWeight};
use crate::theme::{Color, Theme};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TileGlyph {
    Moon,
    SunWarm,
    BellOff,
    Bolt,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PowerGlyph {
    Lock,
    Sleep,
    Hibernate,
    Restart,
    Shutdown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SliderGlyph {
    None,
    Speaker,
    SpeakerMuted,
    Sun,
}

#[inline]
fn smooth_t(t: f32) -> f32 {
    let t = t.clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

pub fn draw_mac_switch(canvas: &GlassCanvas<'_>, rect: RectF, on: bool, theme: &Theme) {
    draw_mac_switch_anim(canvas, rect, on, if on { 1.0 } else { 0.0 }, 0.0, theme);
}

/// `t` is the 0..1 knob travel (animated by the caller); `hover` is 0..1.
pub fn draw_mac_switch_anim(
    canvas: &GlassCanvas<'_>,
    rect: RectF,
    _on: bool,
    t: f32,
    hover: f32,
    theme: &Theme,
) {
    let e = smooth_t(t);
    let hover = hover.clamp(0.0, 1.0);
    let r = rect.h * 0.5;
    let track = theme.slider_track.lerp(theme.success, e);
    canvas.fill_rounded_rect(rect, r, track);
    canvas.stroke_rounded_rect(
        rect.inset(0.4, 0.4),
        r,
        Color::rgba(1.0, 1.0, 1.0, 0.08 + 0.12 * hover),
        0.8,
    );
    let knob_r = r - 2.0 + 0.6 * hover;
    let kx = rect.x + r + (rect.w - rect.h).max(0.0) * e;
    canvas.fill_circle(kx, rect.cy() + 1.0, knob_r + 0.4, Color::rgba(0.0, 0.0, 0.0, 0.20));
    canvas.fill_circle(kx, rect.cy(), knob_r, Color::rgba(1.0, 1.0, 1.0, 0.99));
    canvas.fill_circle(
        kx,
        rect.cy() - knob_r * 0.28,
        knob_r * 0.5,
        Color::rgba(1.0, 1.0, 1.0, 0.55),
    );
}

pub fn draw_mac_slider(
    canvas: &GlassCanvas<'_>,
    rect: RectF,
    pct_0_100: f32,
    fill_color: Color,
    theme: &Theme,
) {
    draw_mac_slider_anim(canvas, rect, pct_0_100, fill_color, theme, 0.0, false);
}

pub fn draw_mac_slider_anim(
    canvas: &GlassCanvas<'_>,
    rect: RectF,
    pct_0_100: f32,
    fill_color: Color,
    theme: &Theme,
    hover: f32,
    active: bool,
) {
    let p = (pct_0_100 / 100.0).clamp(0.0, 1.0);
    let hover = hover.clamp(0.0, 1.0);
    let track_h = 6.5 + 0.7 * hover;
    let knob_r = 8.0 + 1.0 * hover + if active { 0.5 } else { 0.0 };
    let track = RectF::new(rect.x, rect.cy() - track_h * 0.5, rect.w, track_h);
    canvas.fill_rounded_rect(track, track_h * 0.5, theme.slider_track);
    let knob_x = rect.x + 8.0 + (rect.w - 16.0).max(0.0) * p;
    if p > 0.001 {
        let filled_w = (knob_x - rect.x).clamp(track_h, rect.w);
        canvas.fill_rounded_rect(
            RectF::new(track.x, track.y, filled_w, track_h),
            track_h * 0.5,
            fill_color,
        );
    }
    if hover > 0.01 {
        canvas.fill_circle(
            knob_x,
            rect.cy(),
            knob_r + 5.0 * hover,
            fill_color.with_alpha(0.16 * hover),
        );
    }
    canvas.fill_circle(knob_x, rect.cy() + 0.8, knob_r + 0.4, Color::rgba(0.0, 0.0, 0.0, 0.18));
    canvas.fill_circle(knob_x, rect.cy(), knob_r, Color::rgba(1.0, 1.0, 1.0, 0.99));
    canvas.stroke_circle(knob_x, rect.cy(), knob_r, Color::rgba(0.0, 0.0, 0.0, 0.16), 1.0);
}

/// Sliding segmented control: `sel_pos` is the fractional selected index, `hover_pos`
/// the fractional hovered index (negative when none), both animated by the caller.
pub fn draw_segmented_control(
    canvas: &GlassCanvas<'_>,
    rects: &[RectF],
    labels: &[&str],
    sel_pos: f32,
    hover_pos: f32,
    hover_t: f32,
    theme: &Theme,
) {
    let (Some(first), Some(last)) = (rects.first(), rects.last()) else {
        return;
    };
    let _ = (first, last);
    let slot = |pos: f32| -> RectF {
        let max_i = rects.len().saturating_sub(1);
        let pos = pos.clamp(0.0, max_i as f32);
        let i = pos.floor() as usize;
        let j = (i + 1).min(max_i);
        let f = pos - i as f32;
        let a = rects[i];
        let b = rects[j];
        RectF::new(
            a.x + (b.x - a.x) * f,
            a.y + (b.y - a.y) * f,
            a.w + (b.w - a.w) * f,
            a.h + (b.h - a.h) * f,
        )
    };
    if hover_pos >= 0.0 && hover_t > 0.01 {
        let hr = slot(hover_pos).inset(2.0, 2.0);
        canvas.fill_rounded_rect(
            hr,
            hr.h * 0.5,
            if theme.dark {
                Color::rgba(1.0, 1.0, 1.0, 0.06 * hover_t)
            } else {
                Color::rgba(0.07, 0.10, 0.16, 0.05 * hover_t)
            },
        );
    }
    let sel = slot(sel_pos).inset(1.0, 1.0);
    let sel_r = sel.h * 0.5;
    if theme.dark {
        let top = Color::rgba(
            (theme.accent.r + 0.08).min(1.0),
            (theme.accent.g + 0.06).min(1.0),
            (theme.accent.b + 0.04).min(1.0),
            0.92,
        );
        let bot = Color::rgba(theme.accent.r * 0.86, theme.accent.g * 0.86, theme.accent.b * 0.94, 0.86);
        canvas.fill_gradient_rounded_rect(sel, sel_r, top, bot);
    } else {
        canvas.fill_rounded_rect(sel, sel_r, theme.accent);
    }
    for (i, (rect, label)) in rects.iter().zip(labels.iter()).enumerate() {
        let near = (1.0 - (i as f32 - sel_pos).abs()).clamp(0.0, 1.0);
        let base = if theme.dark {
            Color::rgba(1.0, 1.0, 1.0, 0.68)
        } else {
            theme.text.with_alpha(0.72)
        };
        let fg = base.lerp(Color::rgba(1.0, 1.0, 1.0, 0.98), near);
        canvas.draw_text_ex(
            label,
            rect.inset(6.0, 0.0),
            12.4,
            TextWeight::Medium,
            fg,
            TextAlign::Center,
            false,
            true,
        );
    }
}

pub fn slider_value_from_x(rect: RectF, click_x: f32) -> u8 {
    let knob_r = 8.0;
    let usable = (rect.w - knob_r * 2.0).max(1.0);
    let t = ((click_x - (rect.x + knob_r)) / usable).clamp(0.0, 1.0);
    (t * 100.0).round() as u8
}

/// Authentic macOS Sonoma/Sequoia Control Center thick pill-capsule slider!
/// - `accent_fill`: `None` draws Apple's signature luminous white capsule (Sound & Display);
///   `Some(c)` tints the capsule (e.g., muted red or per-app mixer accent).
pub fn draw_mac_capsule_slider(
    canvas: &GlassCanvas<'_>,
    rect: RectF,
    pct_0_100: f32,
    accent_fill: Option<Color>,
    glyph: SliderGlyph,
    theme: &Theme,
) {
    let p = (pct_0_100 / 100.0).clamp(0.0, 1.0);
    let r = rect.h * 0.5;

    // 1. Recessed translucent pill track + subtle glass hairline rim
    let track_bg = if theme.dark {
        Color::rgba(0.0, 0.0, 0.0, 0.34)
    } else {
        Color::rgba(0.0, 0.0, 0.0, 0.10)
    };
    let track_rim = if theme.dark {
        Color::rgba(1.0, 1.0, 1.0, 0.13)
    } else {
        Color::rgba(0.0, 0.0, 0.0, 0.09)
    };
    canvas.fill_rounded_rect(rect, r, track_bg);
    canvas.stroke_rounded_rect(rect.inset(0.4, 0.4), r, track_rim, 0.85);

    // 2. Filled capsule bar + integrated circular thumb at right tip
    let knob_x = rect.x + r + (rect.w - rect.h).max(0.0) * p;
    let fill_w = (knob_x + r - rect.x).clamp(rect.h, rect.w);
    let fill_rect = RectF::new(rect.x, rect.y, fill_w, rect.h);

    let use_white_capsule = accent_fill.is_none();
    let cap_col = match accent_fill {
        Some(col) => col.with_alpha(if theme.dark { 0.84 } else { 0.86 }),
        None => Color::rgba(1.0, 1.0, 1.0, if theme.dark { 0.88 } else { 0.96 }),
    };
    canvas.fill_rounded_rect(fill_rect, r, cap_col);

    // Subtle elevation ring on the right circular thumb so it reads tactile like macOS
    let thumb_r = (r - 0.7).max(4.0);
    canvas.fill_circle(
        knob_x - 0.6,
        rect.cy(),
        thumb_r,
        Color::rgba(0.0, 0.0, 0.0, if theme.dark { 0.14 } else { 0.10 }),
    );
    canvas.fill_circle(knob_x, rect.cy(), thumb_r, Color::rgba(1.0, 1.0, 1.0, 0.99));
    canvas.stroke_circle(
        knob_x,
        rect.cy(),
        thumb_r,
        Color::rgba(0.0, 0.0, 0.0, if theme.dark { 0.14 } else { 0.12 }),
        0.75,
    );

    // 3. Crisp left-embedded vector icon (Speaker / Sun) inside the capsule
    if !matches!(glyph, SliderGlyph::None) && rect.h >= 18.0 {
        let gx = rect.x + r + 1.0;
        let gy = rect.cy();
        let icon_fg = if use_white_capsule {
            Color::rgba(0.14, 0.16, 0.20, 0.74)
        } else {
            Color::rgba(1.0, 1.0, 1.0, 0.94)
        };
        draw_slider_glyph(canvas, gx, gy, glyph, icon_fg);
    }
}

pub fn capsule_slider_value_from_x(rect: RectF, click_x: f32) -> u8 {
    let r = rect.h * 0.5;
    let usable = (rect.w - rect.h).max(1.0);
    let t = ((click_x - (rect.x + r)) / usable).clamp(0.0, 1.0);
    (t * 100.0).round() as u8
}

fn draw_slider_glyph(c: &GlassCanvas<'_>, cx: f32, cy: f32, glyph: SliderGlyph, fg: Color) {
    match glyph {
        SliderGlyph::None => {}
        SliderGlyph::Speaker | SliderGlyph::SpeakerMuted => {
            // Crisp minimal speaker cone body
            c.fill_rounded_rect(RectF::new(cx - 4.8, cy - 2.2, 3.0, 4.4), 0.9, fg);
            c.draw_line(cx - 2.2, cy - 2.2, cx + 0.6, cy - 4.4, fg, 1.45);
            c.draw_line(cx - 2.2, cy + 2.2, cx + 0.6, cy + 4.4, fg, 1.45);
            c.draw_line(cx + 0.6, cy - 4.4, cx + 0.6, cy + 4.4, fg, 1.5);
            if matches!(glyph, SliderGlyph::Speaker) {
                // Two subtle vertical sound wave ticks
                c.draw_line(cx + 2.8, cy - 2.0, cx + 2.8, cy + 2.0, fg, 1.25);
                c.draw_line(cx + 4.8, cy - 3.3, cx + 4.8, cy + 3.3, fg, 1.2);
            } else {
                // Tiny mute slash
                c.draw_line(cx + 2.2, cy - 2.4, cx + 5.6, cy + 2.4, fg, 1.35);
                c.draw_line(cx + 5.6, cy - 2.4, cx + 2.2, cy + 2.4, fg, 1.35);
            }
        }
        SliderGlyph::Sun => {
            c.fill_circle(cx, cy, 2.5, fg);
            for i in 0..8 {
                let a = (i as f32) * std::f32::consts::FRAC_PI_4;
                let (s, cs) = a.sin_cos();
                c.draw_line(
                    cx + cs * 3.8,
                    cy + s * 3.8,
                    cx + cs * 5.4,
                    cy + s * 5.4,
                    fg,
                    1.2,
                );
            }
        }
    }
}

pub fn draw_pill_button(
    canvas: &GlassCanvas<'_>,
    rect: RectF,
    label: &str,
    active: bool,
    hovered: bool,
    theme: &Theme,
) {
    let rad = rect.h * 0.5;
    if active {
        if theme.dark {
            // Illuminated Apple sapphire glass pill (refined & cohesive on dark obsidian, never harsh!)
            let top_c = Color::rgba(
                (theme.accent.r + 0.08).min(1.0),
                (theme.accent.g + 0.06).min(1.0),
                (theme.accent.b + 0.04).min(1.0),
                0.86,
            );
            let bot_c = Color::rgba(
                theme.accent.r * 0.88,
                theme.accent.g * 0.88,
                theme.accent.b * 0.94,
                0.78,
            );
            canvas.fill_gradient_rounded_rect(rect, rad, top_c, bot_c);
            canvas.stroke_gradient_rounded_rect(
                rect.inset(0.4, 0.4),
                rad,
                Color::rgba(1.0, 1.0, 1.0, 0.28),
                Color::rgba(1.0, 1.0, 1.0, 0.06),
                0.85,
            );
        } else {
            canvas.fill_rounded_rect(rect, rad, theme.accent);
        }
    } else {
        let bg = if hovered {
            theme.surface_card_hover
        } else {
            theme.surface_card
        };
        canvas.fill_rounded_rect(rect, rad, bg);
        canvas.stroke_rounded_rect(
            rect.inset(0.4, 0.4),
            rad,
            theme.glass_divider.with_alpha(if theme.dark { 0.16 } else { 0.10 }),
            0.8,
        );
    }
    let fg = if active {
        Color::rgba(1.0, 1.0, 1.0, 0.98)
    } else {
        theme.text
    };
    canvas.draw_text_ex(label, rect.inset(8.0, 0.0), 11.8, TextWeight::Medium, fg, TextAlign::Center, false, true);
}

pub fn draw_tile_toggle(
    canvas: &GlassCanvas<'_>,
    rect: RectF,
    title: &str,
    subtitle: &str,
    active: bool,
    hovered: bool,
    accent: Color,
    glyph: TileGlyph,
    theme: &Theme,
) {
    let bg = if active {
        accent.with_alpha(if theme.dark { 0.20 } else { 0.14 })
    } else if hovered {
        theme.surface_card_hover
    } else if theme.dark {
        Color::rgba(1.0, 1.0, 1.0, 0.068)
    } else {
        Color::rgba(1.0, 1.0, 1.0, 0.56)
    };
    let border = if active {
        accent.with_alpha(if theme.dark { 0.48 } else { 0.42 })
    } else if theme.dark {
        Color::rgba(1.0, 1.0, 1.0, 0.115)
    } else {
        Color::rgba(0.0, 0.0, 0.0, 0.075)
    };
    canvas.fill_rounded_rect(rect, 14.0, bg);
    canvas.stroke_rounded_rect(rect.inset(0.4, 0.4), 14.0, border, 0.9);

    let cx = rect.x + 22.0;
    let cy = rect.cy();
    let badge_bg = if active {
        accent
    } else if theme.dark {
        Color::rgba(1.0, 1.0, 1.0, 0.14)
    } else {
        Color::rgba(0.0, 0.0, 0.0, 0.085)
    };
    canvas.fill_circle(cx, cy, 12.5, badge_bg);

    let fg = if active {
        Color::rgba(1.0, 1.0, 1.0, 0.98)
    } else {
        theme.text.with_alpha(0.75)
    };
    draw_tile_glyph(canvas, cx, cy, glyph, fg, badge_bg);

    canvas.draw_text_ex(
        title,
        RectF::new(rect.x + 41.0, rect.y + 7.0, rect.w - 46.0, 18.0),
        12.5,
        TextWeight::SemiBold,
        theme.text,
        TextAlign::Left,
        false,
        true,
    );
    canvas.draw_text_ex(
        subtitle,
        RectF::new(rect.x + 41.0, rect.y + 24.0, rect.w - 46.0, 15.0),
        10.5,
        TextWeight::Normal,
        if active { accent } else { theme.text_muted },
        TextAlign::Left,
        false,
        true,
    );
}

fn draw_tile_glyph(
    c: &GlassCanvas<'_>,
    cx: f32,
    cy: f32,
    glyph: TileGlyph,
    fg: Color,
    cutout_bg: Color,
) {
    match glyph {
        TileGlyph::Moon => {
            c.fill_circle(cx - 0.5, cy, 5.2, fg);
            c.fill_circle(cx + 2.2, cy - 1.5, 4.3, cutout_bg);
        }
        TileGlyph::SunWarm => {
            c.fill_circle(cx, cy, 3.0, fg);
            for i in 0..8 {
                let a = (i as f32) * std::f32::consts::FRAC_PI_4;
                let (s, cs) = a.sin_cos();
                c.draw_line(
                    cx + cs * 4.6,
                    cy + s * 4.6,
                    cx + cs * 6.5,
                    cy + s * 6.5,
                    fg,
                    1.35,
                );
            }
        }
        TileGlyph::BellOff => {
            // Minimal macOS Focus crescent-minus / DND badge
            c.stroke_circle(cx, cy, 5.4, fg, 1.5);
            c.draw_line(cx - 3.0, cy, cx + 3.0, cy, fg, 1.6);
        }
        TileGlyph::Bolt => {
            // Crisp keep-awake coffee/screen-bolt glyph
            c.draw_line(cx + 1.0, cy - 5.5, cx - 2.6, cy + 0.5, fg, 1.7);
            c.draw_line(cx - 2.6, cy + 0.5, cx + 2.4, cy + 0.5, fg, 1.7);
            c.draw_line(cx + 2.4, cy + 0.5, cx - 1.2, cy + 5.8, fg, 1.7);
        }
    }
}

pub fn draw_power_glyph(c: &GlassCanvas<'_>, cx: f32, cy: f32, glyph: PowerGlyph, fg: Color, bg: Color) {
    match glyph {
        PowerGlyph::Lock => {
            // Padlock shackle + body
            c.stroke_circle(cx, cy - 3.0, 3.8, fg, 1.8);
            c.fill_rounded_rect(RectF::new(cx - 5.8, cy - 1.2, 11.6, 8.6), 2.5, fg);
            c.fill_circle(cx, cy + 2.8, 1.5, bg);
        }
        PowerGlyph::Sleep => {
            // Crescent moon
            c.fill_circle(cx - 0.6, cy, 6.6, fg);
            c.fill_circle(cx + 3.0, cy - 2.0, 5.6, bg);
        }
        PowerGlyph::Hibernate => {
            // Smaller crescent plus a "Z" so it never reads as plain sleep.
            c.fill_circle(cx - 2.4, cy + 1.4, 5.6, fg);
            c.fill_circle(cx + 0.4, cy - 0.4, 4.8, bg);
            c.draw_line(cx + 1.6, cy - 6.4, cx + 6.6, cy - 6.4, fg, 1.5);
            c.draw_line(cx + 6.6, cy - 6.4, cx + 1.6, cy - 2.0, fg, 1.5);
            c.draw_line(cx + 1.6, cy - 2.0, cx + 6.6, cy - 2.0, fg, 1.5);
        }
        PowerGlyph::Restart => {
            // Circular refresh arrow
            c.stroke_circle(cx, cy, 6.2, fg, 1.9);
            c.fill_rounded_rect(RectF::new(cx + 2.0, cy - 8.0, 6.0, 6.0), 1.0, bg);
            // Arrowhead top-right
            c.draw_line(cx + 2.5, cy - 7.6, cx + 5.8, cy - 4.4, fg, 1.9);
            c.draw_line(cx + 5.8, cy - 4.4, cx + 1.6, cy - 3.8, fg, 1.9);
        }
        PowerGlyph::Shutdown => {
            // Classic IEC power symbol: broken ring + vertical stem
            c.stroke_circle(cx, cy + 0.6, 6.4, fg, 2.0);
            c.fill_rounded_rect(RectF::new(cx - 2.8, cy - 7.8, 5.6, 5.2), 1.0, bg);
            c.draw_line(cx, cy - 7.0, cx, cy + 0.5, fg, 2.1);
        }
    }
}

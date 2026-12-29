//! Shared palette and buttons for the native widget content editors.
use macdesk_gfx::canvas::{GlassCanvas, RectF};
use macdesk_gfx::device::{TextAlign, TextWeight};
use macdesk_gfx::theme::{Color, Theme};

pub(super) fn palette(base: &Theme) -> Theme {
    let mut t = *base;
    t.accent = if t.dark {
        Color::rgb_u8(93, 160, 255, 1.0)
    } else {
        Color::rgb_u8(23, 110, 241, 1.0)
    };
    t.text = if t.dark {
        Color::rgb_u8(240, 244, 250, 1.0)
    } else {
        Color::rgb_u8(24, 32, 46, 1.0)
    };
    t.text_muted = if t.dark {
        Color::rgb_u8(169, 182, 204, 1.0)
    } else {
        Color::rgb_u8(86, 101, 125, 1.0)
    };
    t.text_tertiary = t.text_muted;
    t.page_bg = if t.dark {
        Color::rgb_u8(20, 25, 35, 1.0)
    } else {
        Color::rgb_u8(235, 240, 247, 1.0)
    };
    t.card_bg = if t.dark {
        Color::rgb_u8(31, 39, 52, 1.0)
    } else {
        Color::rgb_u8(238, 242, 249, 1.0)
    };
    t.surface_card = if t.dark {
        Color::rgb_u8(46, 57, 75, 1.0)
    } else {
        Color::rgb_u8(222, 229, 240, 1.0)
    };
    t.input_bg = t.surface_card;
    t.slider_track = if t.dark {
        Color::rgb_u8(255, 255, 255, 0.14)
    } else {
        Color::rgb_u8(24, 32, 46, 0.11)
    };
    t.glass_divider = t.text.with_alpha(0.10);
    t
}

pub(super) fn button(
    c: &GlassCanvas<'_>,
    r: RectF,
    label: &str,
    primary: bool,
    hovered: bool,
    t: &Theme,
) {
    let ghost = if t.dark {
        Color::rgba(1.0, 1.0, 1.0, 0.09)
    } else {
        t.text.with_alpha(0.07)
    };
    c.fill_rounded_rect(
        r,
        8.0,
        if primary {
            t.accent
        } else if hovered {
            t.accent.with_alpha(0.16)
        } else {
            ghost
        },
    );
    c.draw_text_ex(
        label,
        r.inset(6.0, 0.0),
        14.0,
        TextWeight::Medium,
        if primary && t.dark {
            t.page_bg
        } else if primary {
            Color::rgba(1.0, 1.0, 1.0, 1.0)
        } else {
            t.text
        },
        TextAlign::Center,
        false,
        true,
    );
}

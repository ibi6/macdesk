use macdesk_gfx::canvas::{GlassCanvas, RectF};
use macdesk_gfx::theme::Color;

pub(super) fn draw_media_tile(
    canvas: &GlassCanvas<'_>,
    rect: RectF,
    background: Color,
    ink: Color,
) {
    canvas.fill_rounded_rect(rect, rect.h * 0.25, background);
    let x = rect.cx();
    let y = rect.cy();
    let s = rect.h / 40.0;
    canvas.draw_line(x + 2.0 * s, y - 7.0 * s, x + 2.0 * s, y + 5.0 * s, ink, 1.8);
    canvas.draw_line(x + 2.0 * s, y - 7.0 * s, x + 8.0 * s, y - 5.0 * s, ink, 1.8);
    canvas.fill_circle(x - 1.0 * s, y + 5.0 * s, 3.4 * s, ink);
}

pub(super) fn draw_transport(
    canvas: &GlassCanvas<'_>,
    center_x: f32,
    center_y: f32,
    size: f32,
    hover: Option<(f32, f32)>,
    playing: bool,
    ink: Color,
    button_fill: Color,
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
    for (rect, action) in buttons {
        let hovered = hover.is_some_and(|(x, y)| rect.contains(x, y));
        let x = rect.cx();
        let y = rect.cy();
        if action == "toggle" || hovered {
            let fill = button_fill.with_alpha(if hovered {
                (button_fill.a * 1.5).min(1.0)
            } else {
                button_fill.a
            });
            canvas.fill_circle(x, y, size * 0.5, fill);
        }
        if action == "toggle" && playing {
            for left in [x - 4.0, x + 1.5] {
                canvas.fill_rounded_rect(RectF::new(left, y - 5.0, 2.5, 10.0), 0.9, ink);
            }
        } else {
            let reverse = action == "prev";
            let direction = if reverse { -1.0 } else { 1.0 };
            let start = if action == "toggle" {
                x - 3.5
            } else {
                x - 4.5 * direction
            };
            let length = if action == "toggle" { 8 } else { 7 };
            for step in 0..length {
                let half = 5.0 * (1.0 - step as f32 / length as f32);
                let at = start + direction * step as f32;
                canvas.draw_line(at, y - half, at, y + half, ink, 1.15);
            }
            if action != "toggle" {
                canvas.fill_rounded_rect(
                    RectF::new(x + 4.5 * direction - 0.75, y - 5.0, 1.5, 10.0),
                    0.6,
                    ink,
                );
            }
        }
    }
    buttons
}

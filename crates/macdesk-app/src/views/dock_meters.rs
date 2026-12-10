use macdesk_core::config::{DockMeterStyle, DockMetersConfig};
use macdesk_gfx::canvas::{GlassCanvas, RectF};
use macdesk_gfx::device::{TextAlign, TextWeight};
use macdesk_gfx::theme::{Color, Theme};

pub(super) const HEIGHT: f32 = 42.0;

pub(super) fn width(cfg: DockMetersConfig) -> f32 {
    match (cfg.style, cfg.cpu, cfg.memory) {
        (_, false, false) => 0.0,
        (DockMeterStyle::Rings, true, true) => 90.0,
        (DockMeterStyle::Rings, _, _) => 48.0,
        (DockMeterStyle::Bars, _, _) => 110.0,
    }
}

pub(super) fn draw(
    canvas: &GlassCanvas<'_>,
    rect: RectF,
    cfg: DockMetersConfig,
    cpu: u8,
    memory: u8,
    hovered: bool,
    theme: &Theme,
) {
    let cpu_color = if theme.dark {
        Color::rgb_u8(147, 168, 255, 1.0)
    } else {
        Color::rgb_u8(70, 83, 196, 1.0)
    };
    let memory_color = if theme.dark {
        Color::rgb_u8(106, 213, 195, 1.0)
    } else {
        Color::rgb_u8(14, 123, 113, 1.0)
    };
    let fill = match (theme.dark, hovered) {
        (true, false) => Color::rgba(1.0, 1.0, 1.0, 0.060),
        (true, true) => Color::rgba(1.0, 1.0, 1.0, 0.115),
        (false, false) => Color::rgba(1.0, 1.0, 1.0, 0.46),
        (false, true) => Color::rgba(1.0, 1.0, 1.0, 0.74),
    };
    canvas.fill_rounded_rect(rect, 12.0, fill);
    canvas.stroke_rounded_rect(rect.inset(0.5, 0.5), 11.5, theme.glass_divider, 0.7);

    let count = usize::from(cfg.cpu) + usize::from(cfg.memory);
    let meters = [
        (cfg.cpu, "CPU", cpu.min(100), cpu_color),
        (cfg.memory, "内存", memory.min(100), memory_color),
    ];
    for (index, (_, label, percent, color)) in meters.into_iter().filter(|meter| meter.0).enumerate() {
        // Keep the value on the stack. The Dock can repaint at display refresh rate during hover.
        let digits = [b'1', b'0', b'0', b'%'];
        let mut text = [b'0'; 4];
        let value = if percent == 100 {
            &digits[..]
        } else if percent >= 10 {
            text[0] = b'0' + percent / 10;
            text[1] = b'0' + percent % 10;
            text[2] = b'%';
            &text[..3]
        } else {
            text[0] = b'0' + percent;
            text[1] = b'%';
            &text[..2]
        };
        let value = std::str::from_utf8(value).unwrap_or_default();
        match cfg.style {
            DockMeterStyle::Rings => {
                let cell_width = (rect.w - 6.0) / count as f32;
                let center_x = rect.x + 3.0 + (index as f32 + 0.5) * cell_width;
                let center_y = rect.y + 16.0;
                canvas.draw_arc_ring(center_x, center_y, 11.8, 2.1, percent as f32 / 100.0,
                    color.with_alpha(0.20), color);
                canvas.draw_text(value, RectF::new(center_x - 12.0, center_y - 6.5, 24.0, 13.0),
                    if percent == 100 { 8.3 } else { 9.4 }, TextWeight::Bold, theme.text, TextAlign::Center);
                canvas.draw_text(label, RectF::new(center_x - 16.0, rect.y + 29.0, 32.0, 11.0),
                    8.4, TextWeight::Medium, theme.text_muted, TextAlign::Center);
            }
            DockMeterStyle::Bars => {
                let y = rect.cy() + (index as f32 - (count as f32 - 1.0) * 0.5) * 15.0;
                canvas.draw_text(label, RectF::new(rect.x + 9.0, y - 7.0, 26.0, 14.0), 9.2,
                    TextWeight::Medium, theme.text_muted, TextAlign::Left);
                let track = RectF::new(rect.x + 36.0, y - 1.7, rect.w - 72.0, 3.4);
                canvas.fill_rounded_rect(track, 1.7, color.with_alpha(0.18));
                if percent > 0 {
                    canvas.fill_rounded_rect(
                        RectF::new(track.x, track.y, track.w * percent as f32 / 100.0, track.h),
                        1.7, color,
                    );
                }
                canvas.draw_text(value, RectF::new(rect.right() - 31.0, y - 7.0, 23.0, 14.0), 9.8,
                    TextWeight::SemiBold, theme.text, TextAlign::Right);
            }
        }
    }
}

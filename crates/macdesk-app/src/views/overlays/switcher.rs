use super::*;
use crate::views::effects::{self, Deck, Key};
use macdesk_core::dock_metrics::ScreenRect;
use macdesk_win32::windows::window_belongs_to_process;

pub(super) fn validate(k: Key, snap: &AppSnapshot) -> bool {
    snap.windows.iter().any(|w| (w.hwnd, w.pid) == k) && window_belongs_to_process(k.0, k.1)
}
pub(super) fn draw(
    c: &mut GlassCanvas<'_>,
    gpu: &GpuDevice,
    cfg: &MacDeskConfig,
    snap: &AppSnapshot,
    theme: &Theme,
    deck: &Deck,
    w: f32,
    h: f32,
    scale: f32,
    now: f32,
    hits: &mut Vec<Hit>,
    live: &mut Vec<(isize, ScreenRect)>,
) {
    let count = deck.order.len();
    let cap = effects::slots(w, count);
    let base = effects::start_at(deck.selected, count, cap);
    let index = deck.position(now);
    let left = (base as f32 + (index - deck.selected as f32).clamp(-0.65, 0.65))
        .clamp(0., count.saturating_sub(cap) as f32);
    let width = (w - 34.) / cap as f32;
    let r = RectF::new(5., 5., w - 10., h - 10.);
    c.draw_liquid_glass(r, 24., theme, true);
    let headline = if count == 0 {
        "没有可切换的窗口".into()
    } else {
        format!("窗口切换     {}  /  {}", deck.selected + 1, count)
    };
    c.draw_text(
        &headline,
        RectF::new(24., 13., w - 48., 23.),
        12.,
        TextWeight::SemiBold,
        theme.text,
        TextAlign::Left,
    );
    if w > 412. {
        c.draw_text(
            "←  →   切换      Enter   打开      Esc   取消",
            RectF::new(w - 318., 12., 294., 24.),
            12.,
            TextWeight::Normal,
            theme.text_muted,
            TextAlign::Right,
        );
    }
    c.push_clip(RectF::new(11., 36., w - 22., h - 46.));
    for i in base..(base + cap).min(count) {
        let key = deck.order[i];
        let Some(win) = snap.windows.iter().find(|v| (v.hwnd, v.pid) == key) else {
            continue;
        };
        let k = effects::scale_card(index - i as f32, (now - 0.012 * (i - base) as f32) / 0.256);
        let cw = (width - 9.) * k;
        let ch = (h - 59.) * k;
        let x = 17. + (i as f32 - left + 0.5) * width - cw / 2.;
        let y = 41. + (h - 59. - ch) / 2.;
        let card = RectF::new(x, y, cw, ch);
        let sel = i == deck.selected;
        let color = if sel {
            theme.accent.with_alpha(0.18)
        } else {
            theme.surface_card
        };
        c.fill_rounded_rect(card, 15., color);
        c.stroke_rounded_rect(
            card,
            15.,
            if sel {
                theme.accent
            } else {
                theme.text.with_alpha(0.095)
            },
            if sel { 1.9 } else { 1. },
        );
        let icon = RectF::new(x + 11., y + 9., 21., 21.);
        if let Some(b) = gpu.get_cached_bitmap(&win.exe_path) {
            c.draw_bitmap(&b, icon, 1.)
        } else {
            c.fill_rounded_rect(icon, 6., theme.accent.with_alpha(0.55))
        }
        c.draw_text_ex(
            &win.app_name,
            RectF::new(x + 39., y + 7., cw - 50., 24.),
            12.,
            TextWeight::SemiBold,
            theme.text,
            TextAlign::Left,
            false,
            true,
        );
        let box_r = RectF::new(x + 9., y + 37., cw - 18., ch - 69.);
        c.fill_rounded_rect(box_r, 9., theme.text.with_alpha(0.055));
        let dst = box_r.inset(3., 3.);
        let native = macdesk_core::compatibility::native_compatibility_app(
            &cfg.compatibility,
            &win.exe_path,
        );
        let ok = window_belongs_to_process(key.0, key.1);
        let mut fallback = true;
        if ok && cfg.dock.minimized_preview && !native && win.minimized {
            if let Some(b) = gpu.get_window_preview(key.0) {
                let s = unsafe { b.GetSize() };
                let a = (dst.w / s.width.max(1.)).min(dst.h / s.height.max(1.));
                let (bw, bh) = (s.width * a, s.height * a);
                if bw > 0. && bh > 0. {
                    c.draw_bitmap(
                        &b,
                        RectF::new(dst.cx() - bw * 0.5, dst.cy() - bh * 0.5, bw, bh),
                        1.,
                    );
                    fallback = false;
                }
            }
        }
        if fallback {
            if let Some(b) = gpu.get_cached_bitmap(&win.exe_path) {
                c.draw_bitmap(
                    &b,
                    RectF::new(dst.cx() - 19., dst.cy() - 19., 38., 38.),
                    0.82,
                );
            }
        }
        if ok && !native && !win.minimized && dst.x >= 11. && dst.right() <= w - 11. {
            let px = |v: f32| (v * scale).round() as i32;
            live.push((
                key.0,
                ScreenRect {
                    left: px(dst.x),
                    top: px(dst.y),
                    right: px(dst.right()),
                    bottom: px(dst.bottom()),
                },
            ));
        }
        let label = if win.minimized {
            format!("已最小化 · {}", win.title)
        } else {
            win.title.clone()
        };
        c.draw_text_ex(
            &label,
            RectF::new(x + 11., card.bottom() - 28., cw - 22., 21.),
            11.8,
            TextWeight::Normal,
            theme.text_muted,
            TextAlign::Left,
            false,
            true,
        );
        hits.push(Hit {
            rect: card,
            kind: OverlayHitKind::SwitchTo(key),
        });
    }
    c.pop_clip();
}

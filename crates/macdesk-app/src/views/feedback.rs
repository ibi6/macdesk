//! Click-through visual feedback. Never resize, re-activate, or render into a foreign window.
use super::effects::{ease, enter};
use macdesk_core::dock_metrics::ScreenRect;
use macdesk_gfx::canvas::RectF;
use macdesk_gfx::device::GpuDevice;
use macdesk_gfx::surface::{ComposedWindow, WindowSpec};
use macdesk_gfx::theme::{Color, Theme};
use std::time::Instant;
enum Scene {
    Stow {
        src: (i32, i32),
        dst: (i32, i32),
        icon: String,
    },
    Split {
        target: ScreenRect,
        work: ScreenRect,
    },
}
#[derive(Default)]
pub struct Feedback {
    window: Option<ComposedWindow>,
    scene: Option<(Instant, Scene)>,
    edge: Option<(isize, ScreenRect)>,
}
impl Feedback {
    pub fn stow(&mut self, r: ScreenRect, target: (i32, i32, String)) {
        let (x, y, icon) = target;
        let src = (r.left + r.width() / 2, r.top + r.height() / 2);
        if (src.0 - x).abs() > 8200 || (src.1 - y).abs() > 4900 {
            return;
        }
        self.scene = Some((
            Instant::now(),
            Scene::Stow {
                src,
                dst: (x, y),
                icon,
            },
        ));
    }
    pub fn snap(&mut self, work: ScreenRect, target: ScreenRect) {
        if work.width() > 0 && work.height() > 0 {
            self.scene = Some((Instant::now(), Scene::Split { work, target }));
        }
    }
    // Only poll pointer geometry during the system move loop. Never force a snap on mouse-up.
    pub fn preview_drag(&mut self, hwnd: isize, blocked: bool) {
        use macdesk_win32::windows::{
            get_cursor_pos, is_any_mouse_button_down, monitor_rects_at,
            stage_window_in_user_movesize,
        };
        if blocked
            || hwnd == 0
            || !stage_window_in_user_movesize(hwnd)
            || !is_any_mouse_button_down()
        {
            if self.edge.take().is_some() {
                self.stop();
            }
            return;
        }
        let (x, y) = get_cursor_pos();
        let (display, work) = monitor_rects_at(x, y);
        let mut target = work;
        if x <= display.left + 13 {
            target.right = work.left + work.width() / 2;
        } else if x >= display.right - 14 {
            target.left = work.left + work.width() / 2;
        } else if y > display.top + 13 {
            if self.edge.take().is_some() {
                self.stop();
            }
            return;
        }
        if self.edge != Some((hwnd, target)) {
            self.snap(work, target);
            self.edge = Some((hwnd, target));
        }
    }
    pub fn active(&self) -> bool {
        self.scene.is_some()
    }
    fn stop(&mut self) {
        self.scene = None;
        if let Some(win) = &mut self.window {
            win.hide_and_release();
        }
    }
    pub fn draw(&mut self, gpu: &GpuDevice, theme: &Theme, off: bool) {
        let Some((start, scene)) = &self.scene else {
            return;
        };
        let seconds = start.elapsed().as_secs_f32();
        let length = if matches!(scene, Scene::Split { .. }) {
            0.46
        } else {
            0.275
        };
        if seconds >= length || off {
            self.stop();
            return;
        }
        let t = (seconds / length).clamp(0., 1.);
        let fade = 1. - ease(((t - 0.72) / 0.28).max(0.));
        let (x, y, w, h) = match scene {
            Scene::Stow { src, dst, .. } => {
                let f = t * t * (3. - 2. * t);
                let x = src.0 as f32 + (dst.0 - src.0) as f32 * ease(t);
                let y = src.1 as f32 + (dst.1 - src.1) as f32 * f
                    - 34. * (t * std::f32::consts::PI).sin();
                (x as i32, y as i32, 166, 112)
            }
            Scene::Split { work, target } => (
                (target.left + target.width() / 2).clamp(work.left, work.right),
                (target.top + target.height() / 2).clamp(work.top, work.bottom),
                222,
                146,
            ),
        };
        if self.window.is_none() {
            let Ok(mut w) = ComposedWindow::new(
                "MacDesk Window Feedback",
                WindowSpec {
                    x,
                    y,
                    width: w,
                    height: h,
                    topmost: true,
                    no_activate: true,
                    accept_drops: false,
                    desktop_layer: false,
                },
            ) else {
                self.stop();
                return;
            };
            w.set_click_through(true);
            self.window = Some(w);
        }
        let win = self.window.as_mut().unwrap();
        let _ = win.drain_events();
        let dpi = win.dpi_scale.max(0.5);
        win.set_bounds(
            x - (w as f32 * dpi / 2.) as i32,
            y - (h as f32 * dpi / 2.) as i32,
            w,
            h,
        );
        win.show();
        let ok = win
            .render(gpu, |c| match scene {
                Scene::Stow { icon, .. } => {
                    let s = 1. - 0.72 * t;
                    let card = RectF::new(83. - 75. * s, 56. - 50. * s, 150. * s, 100. * s);
                    c.fill_gradient_rounded_rect(
                        card,
                        14. * s,
                        theme.accent.with_alpha(0.9 * fade),
                        theme.purple.with_alpha(0.82 * fade),
                    );
                    c.stroke_rounded_rect(card, 14. * s, Color::rgba(1., 1., 1., 0.5 * fade), 1.);
                    let edge = 60. * s;
                    let ir = RectF::new(83. - edge / 2., 56. - edge / 2., edge, edge);
                    if let Some(b) = gpu.get_cached_bitmap(icon) {
                        c.draw_bitmap(&b, ir, fade)
                    } else {
                        c.draw_macdesk_logo(83., 56., edge * 0.62, Color::rgba(1., 1., 1., fade))
                    }
                }
                Scene::Split { work, target } => {
                    let p = enter(t * 2.4);
                    let area = RectF::new(8., 8., 206., 130.);
                    c.fill_rounded_rect(area, 17., Color::rgb_u8(14, 22, 42, 0.88 * fade));
                    let v = area.inset(10., 10.);
                    c.stroke_rounded_rect(v, 10., Color::rgba(1., 1., 1., 0.36 * fade), 1.3);
                    c.draw_line(
                        v.cx(),
                        v.y,
                        v.cx(),
                        v.bottom(),
                        theme.text_muted.with_alpha(0.23 * fade),
                        1.,
                    );
                    c.draw_line(
                        v.x,
                        v.cy(),
                        v.right(),
                        v.cy(),
                        theme.text_muted.with_alpha(0.23 * fade),
                        1.,
                    );
                    let kx = v.w / work.width() as f32;
                    let ky = v.h / work.height() as f32;
                    let r = RectF::new(
                        v.x + (target.left - work.left) as f32 * kx * p,
                        v.y + (target.top - work.top) as f32 * ky * p,
                        v.w + (target.width() as f32 * kx - v.w) * p,
                        v.h + (target.height() as f32 * ky - v.h) * p,
                    )
                    .inset(3., 3.);
                    c.fill_rounded_rect(r, 8., theme.accent.with_alpha(0.78 * fade));
                    c.stroke_rounded_rect(r, 8., Color::rgba(1., 1., 1., 0.76 * fade), 1.4);
                }
            })
            .is_ok();
        if !ok {
            self.stop()
        }
    }
}

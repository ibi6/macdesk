//! Geometry is in logical pixels. The whole wave is evaluated from rest positions.
//! Only the caller-owned scratch vector survives a frame.
use macdesk_core::dock_metrics::DockHoverStyle;

pub(super) const BOUNCE_SECS: f32 = 0.50;
pub(super) fn bounce(seconds: f32) -> f32 {
    let t = (seconds / BOUNCE_SECS).clamp(0.0, 1.0);
    // Matched slopes at both landings. The second hop carries less energy.
    let (phase, height) = if t < 0.61 {
        (t / 0.61, 13.0)
    } else {
        ((t - 0.61) / 0.39, 3.4)
    };
    (phase * std::f32::consts::PI).sin().powi(2) * height
}

pub(super) fn follow(from: f32, to: f32, speed: f32, dt: f32) -> f32 {
    let dx = to - from;
    let rate = (speed * 1.55).clamp(16., 42.) + (dx.abs() * 0.22).min(58.);
    let x = from + dx * -(-rate * dt.clamp(0., 0.08)).exp_m1();
    if (x - to).abs() <= 0.12 { to } else { x }
}

pub(super) fn fit(n: usize, base: f32, gap: f32, dividers: f32, space: f32) -> (f32, f32, f32) {
    let demand = base * n as f32 + gap * n.saturating_sub(1) as f32;
    let room = (space - 72. - dividers).max(1.);
    let k = (room / demand.max(1.)).min(1.);
    (k, base * k, gap * k)
}

#[derive(Clone, Copy)]
pub(super) struct Band {
    pub n: usize,
    pub base: f32,
    pub gap: f32,
    pub first: f32, // first left edge before inserting dividers
    pub dividers: [Option<usize>; 2],
    pub section_gap: f32,
    pub rest: f32,
    pub limit: f32,
    pub peak: f32,
    pub range: f32,
    pub style: DockHoverStyle,
}
pub(super) struct Wave {
    pub width: f32,
    pub shift: f32,
}

impl Band {
    pub fn geometry(&self, mouse: Option<f32>, strength: f32, out: &mut Vec<(f32, f32)>) -> Wave {
        let base = self.base;
        let pitch = base + self.gap;
        let strength = strength.clamp(0., 1.);
        out.clear();
        if self.n == 0 || mouse.is_none() || strength <= 0.001 || self.style == DockHoverStyle::None
        {
            out.resize(self.n, (base, 0.));
            return Wave {
                width: self.rest,
                shift: 0.,
            };
        }
        let cursor = mouse.unwrap();
        let peak = (self.peak - base).max(0.);
        let lift_only = self.style == DockHoverStyle::Lift;
        let narrow = self.style == DockHoverStyle::Pop;
        let reach = self.range.clamp(1., 3.2);
        let sigma = base
            * if narrow {
                (0.46 * reach).max(0.67)
            } else {
                reach
            };
        let inv = 0.5 / (sigma * sigma).max(0.001);
        let mut x = self.first + 0.5 * base;
        let mut weight = 0.;
        let mut left_weight = 0.;
        let mut before = 0.;
        for i in 0..self.n {
            if self.dividers[0] == Some(i) {
                x += self.section_gap;
            }
            if self.dividers[1] == Some(i) {
                x += self.section_gap;
            }
            let dx = cursor - x;
            let f = if lift_only {
                let v = (1. - dx.abs() / (pitch * 0.70)).max(0.);
                v * v * (3. - 2. * v)
            } else {
                let u = dx * dx * inv;
                if u > 9. { 0. } else { (-u).exp() }
            };
            let portion = (0.5 + dx / pitch).clamp(0., 1.);
            weight += f;
            left_weight += f * portion;
            before += portion;
            out.push((f, 0.));
            x += pitch;
        }
        // A full shelf can lend a little width from the distant icons. Never
        // squeeze the non-icon regions (meters, dividers, outer padding).
        let room = (self.limit - self.rest).max(0.);
        let demand = if lift_only {
            0.
        } else {
            peak * strength * weight
        };
        let distant = (self.n as f32 - weight).max(0.);
        let borrowed = (demand - room).clamp(0., distant * base * 0.115 * strength);
        let reduction = borrowed / distant.max(0.0001);
        let growth = demand.min(room + borrowed) / weight.max(0.0001);
        let extra = (weight * growth - distant * reduction).max(0.);
        let width = self.rest + extra;
        // Anchor the fractional slot under the cursor. This keeps end icons
        // under the pointer while their neighbours expand towards the interior.
        let shift = extra * 0.5 - (growth * left_weight - reduction * (before - left_weight));
        let margin = ((self.limit - width) * 0.5).max(0.);
        let shift = shift.clamp(-margin, margin);
        let lift = if lift_only {
            base.min(50.) * 0.20 * strength
        } else {
            (growth * if narrow { 0.46 } else { 0.33 }).min(14. * strength)
        };
        for (size, y) in out {
            let f = *size;
            *size = base + growth * f - reduction * (1. - f);
            *y = lift * f;
        }
        Wave { width, shift }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use DockHoverStyle as WaveStyle;
    use DockHoverStyle::{Lift, None, Pop};
    #[test]
    fn all_modes_fit_and_reuse_storage() {
        let mut out = Vec::with_capacity(72);
        let ptr = out.as_ptr();
        for n in [0, 1, 5, 12, 24, 36, 60] {
            for width in [480., 768., 960., 1366., 1920., 3440.] {
                for meters in [0., 124.] {
                    let div = if n > 5 { 28. } else { 0. };
                    let (k, base, gap) = fit(n, 68., 16., div, width - meters);
                    let rest = base * n as f32 + gap * n.saturating_sub(1) as f32 + meters + div;
                    for style in [WaveStyle::Wave, Pop, Lift, None] {
                        let b = Band {
                            n,
                            base,
                            gap,
                            first: (width - rest) * 0.5 + meters,
                            dividers: if n > 5 {
                                [Some(2), Some(n - 3)]
                            } else {
                                [Option::None; 2]
                            },
                            section_gap: 14.,
                            rest,
                            limit: width - 44.,
                            peak: (112. * k).max(base + 8.),
                            range: 3.2,
                            style,
                        };
                        for step in 0..=24 {
                            let m = b.geometry(Some(width * step as f32 / 24.), 1., &mut out);
                            assert_eq!(out.len(), n);
                            assert_eq!(out.as_ptr(), ptr);
                            assert!(m.width + 2. * m.shift.abs() <= width - 43.95);
                            let occupied = out.iter().map(|v| v.0).sum::<f32>()
                                + gap * n.saturating_sub(1) as f32
                                + meters
                                + div;
                            assert!((occupied - m.width).abs() < 0.02);
                            for &(w, h) in &out {
                                assert!(w >= base * 0.88 && h >= 0. && h <= 14.001);
                            }
                            if style == None {
                                assert!(out.iter().all(|v| *v == (base, 0.)));
                            }
                        }
                    }
                }
            }
        }
    }
    #[test]
    fn hovering_end_icon_keeps_center() {
        let mut out = Vec::new();
        let b = Band {
            n: 9,
            base: 50.,
            gap: 8.,
            first: 200.,
            dividers: [Option::None; 2],
            section_gap: 14.,
            rest: 514.,
            limit: 884.,
            peak: 84.,
            range: 1.95,
            style: WaveStyle::Wave,
        };
        for i in 0..b.n {
            let x = 225. + 58. * i as f32;
            let m = b.geometry(Some(x), 1., &mut out);
            let center = b.first
                + (b.rest - m.width) * 0.5
                + m.shift
                + out[..i].iter().map(|(w, _)| w + b.gap).sum::<f32>()
                + out[i].0 * 0.5;
            assert!((x - center).abs() < 0.01);
            assert_eq!(out[i].0.round(), 84.);
        }
    }
    #[test]
    fn adaptive_follow_settles_without_overshoot() {
        for hz in [30, 60, 120, 165, 240] {
            let mut x = 0.;
            for _ in 0..hz {
                let next = follow(x, 800., 18., 1. / hz as f32);
                assert!(next >= x && next <= 800.);
                x = next;
            }
            assert_eq!(x, 800.);
        }
        for t in [0., 0.305, 0.5, 0.7] {
            assert!(bounce(t) < 0.0001);
        }
    }
}

/// Windows can send parts of a WHEEL_DELTA for high resolution devices.
/// A gesture must never leak its remaining units to a different icon.
#[derive(Default)]
pub(super) struct Scroll {
    pending: Option<(usize, i32, std::time::Instant)>,
}
impl Scroll {
    pub fn clear(&mut self) {
        self.pending = None;
    }
    pub fn direction(&mut self, index: usize, delta: i16, now: std::time::Instant) -> Option<i32> {
        const STEP: i32 = 120;
        let value = i32::from(delta);
        let carry = self
            .pending
            .take()
            .filter(|&(slot, old, t)| {
                slot == index
                    && old.signum() == value.signum()
                    && now.saturating_duration_since(t).as_millis() < 320
            })
            .map_or(0, |(_, old, _)| old);
        let units = carry + value;
        self.pending = Some((index, units % STEP, now));
        (units.abs() >= STEP).then_some(-units.signum())
    }
}

#[cfg(test)]
mod scroll_tests {
    use super::Scroll;
    use std::time::{Duration, Instant};
    #[test]
    fn partial_steps_dont_cycle_until_a_full_detent() {
        let mut s = Scroll::default();
        let now = Instant::now();
        for _ in 0..3 {
            assert_eq!(s.direction(1, 30, now), None);
        }
        assert_eq!(s.direction(1, 30, now), Some(-1));
        assert_eq!(s.direction(1, -120, now), Some(1));
        assert_eq!(s.direction(1, 0, now), None);
    }
    #[test]
    fn cursor_direction_and_timeout_reset_residuals() {
        let mut s = Scroll::default();
        let now = Instant::now();
        assert!(s.direction(1, 100, now).is_none());
        assert!(s.direction(2, 80, now).is_none());
        assert!(s.direction(2, -80, now).is_none());
        assert!(s.direction(2, -80, now + Duration::from_secs(1)).is_none());
        s.clear();
        assert!(s.direction(2, -80, now + Duration::from_secs(1)).is_none());
    }
}

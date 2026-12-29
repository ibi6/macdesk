//! A bounded per-monitor animation bank. Geometry is in logical pixels.
//! Preview cards move. An interactive HWND only receives the final rectangle.
use super::RectF;
use std::f32::consts::PI;

const CAP: usize = 16; // largest Focus template = hero + 2 * 7 previews
#[derive(Clone, Copy, PartialEq, Eq, Default, Debug)]
pub(super) struct Key(pub isize, pub u32);

#[derive(Clone, Copy)]
pub(super) struct Frame {
    pub rect: RectF,
    pub heat: f32,
    pub pulse: f32,
    pub sweep: f32,
    pub selected: f32,
}
#[derive(Clone, Copy)]
struct Track {
    key: Key,
    from: RectF,
    target: RectF,
    draw: RectF,
    start: f32,
    duration: f32,
    anchored: bool,
    heat: f32,
    sel: f32,
    selected: bool,
}
fn ease(t: f32) -> f32 {
    1. - (1. - t.clamp(0., 1.)).powi(3)
}
fn mix(a: f32, b: f32, t: f32) -> f32 {
    a + (b - a) * t
}
fn blend(a: RectF, b: RectF, k: f32) -> RectF {
    RectF::new(
        mix(a.x, b.x, k),
        mix(a.y, b.y, k),
        mix(a.w, b.w, k),
        mix(a.h, b.h, k),
    )
}
fn near(a: RectF, b: RectF) -> bool {
    (a.x - b.x).abs() < 0.25
        && (a.y - b.y).abs() < 0.25
        && (a.w - b.w).abs() < 0.25
        && (a.h - b.h).abs() < 0.25
}
fn damp(v: &mut f32, yes: bool, dt: f32, still: bool) -> bool {
    let target = if yes { 1. } else { 0. };
    *v = if still {
        target
    } else {
        mix(*v, target, 1. - (-dt * 28.).exp())
    };
    if (*v - target).abs() < 0.012 {
        *v = target
    }
    *v != target
}

#[derive(Default)]
pub(super) struct Flight {
    tracks: [Option<Track>; CAP],
    prev: [Option<Track>; CAP],
    time: f32,
    dt: f32,
    mode: Option<u8>,
    offset: usize,
    dir: f32,
    first: bool,
    changed: bool,
    still: bool,
    pub busy: bool,
    pub marker: f32,
    marker_from: f32,
    marker_time: f32,
}
impl Flight {
    pub fn begin(&mut self, now: f32, mode: u8, offset: usize, still: bool) {
        let now = if now.is_finite() {
            now.max(self.time)
        } else {
            self.time
        };
        self.dt = (now - self.time).clamp(0.001, 0.05);
        self.time = now;
        self.still = still;
        self.first = self.mode.is_none();
        self.changed = self.mode != Some(mode);
        self.dir = if self.changed || self.offset == offset {
            0.
        } else if offset > self.offset {
            1.
        } else {
            -1.
        };
        self.offset = offset;
        if self.changed {
            self.marker_from = if self.first { mode as f32 } else { self.marker };
            self.marker_time = now;
            self.mode = Some(mode);
        }
        let progress = ((now - self.marker_time) / 0.215).clamp(0., 1.);
        if still {
            self.marker_from = mode as f32;
        }
        self.marker = mix(self.marker_from, mode as f32, ease(progress));
        self.busy = self.marker_from != mode as f32 && progress < 1.;
        std::mem::swap(&mut self.prev, &mut self.tracks);
        self.tracks.fill(None);
    }

    pub fn card(
        &mut self,
        i: usize,
        key: Key,
        to: RectF,
        anchored: bool,
        hover: bool,
        selected: bool,
    ) -> Frame {
        let prev = self.prev.iter().flatten().find(|t| t.key == key).copied();
        let reset = self.changed
            || prev.is_none_or(|t| {
                t.anchored != anchored || !near(t.target, to) || (!t.selected && selected)
            });
        let mut tr = if reset {
            let k = if self.first { 0.878 } else { 0.939 };
            let dx = if self.dir == 0. {
                0.
            } else {
                self.dir * to.w.min(560.) * 0.093
            };
            let dy = if self.first {
                to.h.min(340.) * 0.095
            } else {
                9.
            };
            let mut from = RectF::new(
                to.x + to.w * (1. - k) * 0.5 + dx,
                to.y + to.h * (1. - k) * 0.5 + dy,
                to.w * k,
                to.h * k,
            );
            // A full width hero never sweeps across the controls of the rail.
            // For large jumps only inherit the direction and a bounded displacement.
            if let Some(old) = prev {
                let old = old.draw;
                if near(old, to) {
                    from = to
                } else if (old.w - to.w).abs() < to.w * 0.19
                    && (old.h - to.h).abs() < to.h * 0.19
                    && (old.x - to.x).abs() < to.w * 0.23
                    && (old.y - to.y).abs() < to.h * 0.23
                {
                    from = old;
                } else {
                    from.x = to.x + (to.w - from.w) * 0.5 + (old.x - to.x).clamp(-42., 42.);
                    from.y = to.y + (to.h - from.h) * 0.5 + (old.y - to.y).clamp(-28., 28.);
                }
            }
            let delay = if anchored || prev.is_some() {
                0.
            } else {
                (i.min(7) as f32) * 0.014
            };
            Track {
                key,
                from,
                target: to,
                draw: to,
                start: self.time + delay,
                duration: if self.first { 0.36 } else { 0.282 },
                anchored,
                heat: prev.map_or(0., |v| v.heat),
                sel: prev.map_or(0., |v| v.sel),
                selected,
            }
        } else {
            prev.unwrap()
        };
        tr.selected = selected;
        if self.still {
            tr.duration = 0.;
            tr.from = to
        }
        let t = if tr.duration == 0. {
            1.
        } else {
            ((self.time - tr.start) / tr.duration).clamp(0., 1.)
        };
        self.busy |= t < 1.;
        self.busy |= damp(&mut tr.heat, hover, self.dt, self.still);
        self.busy |= damp(&mut tr.sel, selected, self.dt, self.still);
        let mut r = if anchored || self.still || t >= 1. {
            to
        } else {
            blend(tr.from, to, ease(t))
        };
        if !anchored && !self.still {
            let bounce = if t < 1. {
                ((t - 0.40).max(0.) / 0.60 * PI).sin().powi(2)
            } else {
                0.
            };
            let d = bounce * 1.8 + tr.heat * 1.6;
            r.x -= d;
            r.y -= d + tr.heat * 1.35;
            r.w += 2. * d;
            r.h += 2. * d;
        }
        tr.draw = r;
        if i < CAP {
            self.tracks[i] = Some(tr)
        }
        Frame {
            rect: r,
            heat: tr.heat,
            pulse: if t >= 1. { 0. } else { (PI * t).sin() },
            sweep: ease(t),
            selected: tr.sel,
        }
    }
    pub fn owner(&self, h: isize) -> Option<u32> {
        self.tracks
            .iter()
            .flatten()
            .find(|t| t.key.0 == h)
            .map(|t| t.key.1)
    }
    pub fn valid(
        &self,
        h: isize,
        snapshot: Option<u32>,
        live: impl FnOnce(isize, u32) -> bool,
    ) -> bool {
        self.owner(h)
            .is_some_and(|pid| h > 0 && pid != 0 && snapshot == Some(pid) && live(h, pid))
    }
}

/// Precision wheel deltas may be much smaller than a full notch. Do not let a
/// residual delta, a stale timer or a direction change carry into another mode.
#[derive(Default)]
pub(super) struct Wheel(i32);
impl Wheel {
    pub fn push(&mut self, delta: i16, stale: bool) -> i32 {
        let n = delta as i32;
        if n == 0 {
            return 0;
        }
        if stale || self.0.signum() != n.signum() {
            self.0 = 0
        }
        self.0 += n;
        let steps = -self.0 / 120;
        self.0 %= 120;
        steps.clamp(-3, 3)
    }
}
pub(super) fn accumulate(pending: i32, next: i32) -> i32 {
    if next == 0 {
        return pending;
    }
    if pending.signum() != next.signum() {
        next
    } else {
        pending.saturating_add(next)
    }
    .clamp(-8, 8)
}
pub(super) fn cadence(pixels: i64, software: bool, low: bool) -> u64 {
    if low || software && pixels > 4_000_000 {
        42
    } else if software || pixels > 6_000_000 {
        32
    } else {
        16
    }
}

/// A failed composition must not publish the next input map. Give the device
/// a few opportunities to recover, then let the controller restore the desktop.
pub(super) fn retry_delay(failures: u8) -> Option<u64> {
    match failures {
        1 => Some(42),
        2 => Some(125),
        3 => Some(360),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn tile() -> RectF {
        RectF::new(20., 80., 400., 240.)
    }
    fn eq(a: RectF, b: RectF) -> bool {
        a.x == b.x && a.y == b.y && a.w == b.w && a.h == b.h
    }
    #[test]
    fn motion_finishes_and_stops() {
        for hz in [24, 60, 144] {
            let mut f = Flight::default();
            for i in 0..=hz {
                f.begin(i as f32 / hz as f32, 0, 0, false);
                for j in 0..8 {
                    let p = f.card(j, Key(j as isize + 1, 44), tile(), false, false, j == 0);
                    if i == 0 {
                        assert!(p.rect.w < tile().w)
                    }
                    if i == hz {
                        assert!(eq(p.rect, tile()));
                        assert_eq!(p.pulse, 0.);
                    }
                }
            }
            assert!(!f.busy);
        }
    }
    #[test]
    fn anchored_windows_do_not_chase_preview() {
        let mut f = Flight::default();
        for i in 0..2000 {
            let mode = i % 3;
            f.begin(i as f32 * 0.007, mode as u8, i % 8, false);
            let r = f.card(0, Key(626, 14), tile(), true, i % 2 == 0, true);
            assert!(eq(r.rect, tile()));
        }
    }
    #[test]
    fn resize_and_reduced_motion_snap_even_during_hover() {
        let mut f = Flight::default();
        f.begin(0., 0, 0, false);
        f.card(0, Key(99, 44), tile(), false, true, true);
        f.begin(0.05, 1, 0, true);
        let p = f.card(0, Key(99, 44), tile(), false, true, true);
        assert!(eq(p.rect, tile()));
        assert_eq!(p.pulse, 0.);
        assert!(!f.busy);
        assert_eq!(f.marker, 1.);
    }
    #[test]
    fn rapid_reverse_preserves_segment_marker() {
        let mut f = Flight::default();
        f.begin(0., 0, 0, false);
        f.begin(0.1, 2, 0, false);
        f.begin(0.15, 2, 0, false);
        let mid = f.marker;
        assert!(mid > 0. && mid < 2.);
        f.begin(0.15, 0, 0, false);
        assert_eq!(mid, f.marker);
        f.begin(0.75, 0, 0, false);
        assert_eq!(f.marker, 0.);
        assert!(!f.busy);
    }
    #[test]
    fn owner_must_match_the_drawn_card_snapshot_and_system() {
        let mut f = Flight::default();
        f.begin(0., 0, 0, false);
        f.card(0, Key(37, 7), tile(), false, false, true);
        assert!(f.valid(37, Some(7), |h, p| h == 37 && p == 7));
        assert!(!f.valid(37, Some(7), |_, _| false));
        assert!(!f.valid(37, None, |_, _| true));
        assert!(!f.valid(37, Some(77), |_, _| true));
        f.begin(1., 0, 0, false);
        assert!(!f.valid(37, Some(7), |_, _| true));
        f.card(0, Key(37, 0), tile(), false, false, true);
        assert!(!f.valid(37, Some(0), |_, _| true));
    }
    #[test]
    fn precision_scroll_caps_and_cancels() {
        let mut w = Wheel::default();
        for _ in 0..11 {
            assert_eq!(w.push(-10, false), 0)
        }
        assert_eq!(w.push(-10, false), 1);
        assert_eq!(w.push(91, false), 0);
        assert_eq!(w.push(-42, false), 0);
        assert_eq!(w.push(-79, true), 0);
        assert_eq!(w.push(-41, false), 1);
        assert_eq!(w.push(i16::MIN, false), 3);
        assert_eq!(accumulate(7, 3), 8);
        assert_eq!(accumulate(4, -1), -1);
    }
    #[test]
    fn render_recovery_is_bounded() {
        assert_eq!(
            (1..=10).filter_map(retry_delay).collect::<Vec<_>>(),
            vec![42, 125, 360]
        );
    }
    #[test]
    fn costs_scale_with_resolution_and_backend() {
        assert!(cadence(8_294_400, true, false) > cadence(2_073_600, true, false));
        assert!(cadence(2_073_600, true, false) > cadence(2_073_600, false, false));
        assert!(cadence(2_073_600, false, true) >= 40);
    }
    #[test]
    fn churn_10000_frames_no_stale_hit_or_unbounded_motion() {
        let mut f = Flight::default();
        for tick in 0..10_000usize {
            let count = (tick * 19) % 16;
            let mode = (tick / 3 % 3) as u8;
            f.begin(tick as f32 / 120., mode, tick % 20, tick % 37 == 0);
            for i in 0..count {
                let h = 1 + i as isize;
                let pid = 1 + (tick / 25) as u32;
                let anchor = mode == 2 || mode == 1 && i == 0;
                let to = RectF::new((i % 3 * 300) as f32, (i / 3 * 130) as f32, 280., 120.);
                let p = f.card(i, Key(h, pid), to, anchor, i == tick % 16, i == tick % 9);
                assert!(
                    p.rect.x.is_finite() && p.rect.y.is_finite() && p.rect.w > 0. && p.rect.h > 0.
                );
                if anchor {
                    assert!(eq(p.rect, to));
                }
                assert_eq!(f.owner(h), Some(pid));
            }
            assert!(f.owner((count + 1) as isize).is_none());
        }
        f.begin(110., 0, 0, false);
        f.begin(111., 0, 0, false);
        assert!(!f.busy);
    }
}

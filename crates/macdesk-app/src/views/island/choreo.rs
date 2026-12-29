//! Motion shared by the Win32 island and the optional offline preview.
//! All inputs use seconds and logical pixels. No time source or frame counter.
use super::Spring;
pub(super) const AUX_HEIGHT: f32 = 212.;

pub(super) fn ramp(value: f32, a: f32, b: f32) -> f32 {
    let t = ((value - a) / (b - a)).clamp(0., 1.);
    t * t * (3. - 2. * t)
}
/// Exact solution for a damped axis. Retarget from the last position, keeping
/// momentum along the new trajectory and braking only when it changes sign.
pub(super) fn axis(s: &mut Spring, to: f32, dt: f32, w: f32, z: f32, epsilon: f32) -> bool {
    if s.target == to && s.value == to && s.velocity == 0. {
        return false;
    }
    if s.target != to && (to - s.value) * s.velocity < 0. {
        s.velocity *= 0.16;
    }
    s.set_target(to);
    let t = dt.clamp(0., 0.08);
    let start = s.value - to;
    let atten = w * z;
    let freq = w * (1. - z * z).sqrt();
    let (sn, cs) = (freq * t).sin_cos();
    let q = sn / freq;
    let decay = (-t * atten).exp();
    let pos = (start * cs + (s.velocity + atten * start) * q) * decay;
    let vel = (s.velocity * cs - (atten * s.velocity + w * w * start) * q) * decay;
    s.value = to + pos;
    s.velocity = vel;
    if pos.abs() < epsilon && vel.abs() < epsilon * 17. {
        s.snap(to);
    }
    true
}
pub(super) struct Flow {
    hover: Spring,
    pub tab: Spring,
    pub level: Spring,
    has_tab: bool,
    has_level: bool,
    age: f32,
    pub activity: f32,
    pub pop: f32,
    pub mix: f32,
    pub accent: [f32; 3],
    goal: [f32; 3],
    from: [f32; 3],
}
pub(super) const MINT: [f32; 3] = [0.424, 0.902, 0.796];
impl Default for Flow {
    fn default() -> Self {
        Self {
            hover: Spring::new(0., 1., 1.),
            tab: Spring::new(0., 1., 1.),
            level: Spring::new(0., 1., 1.),
            has_tab: false,
            has_level: false,
            age: 1.,
            activity: 0.,
            pop: 0.,
            mix: 1.,
            accent: MINT,
            from: MINT,
            goal: MINT,
        }
    }
}
impl Flow {
    pub fn cue(&mut self) {
        self.age = 0.;
    }
    pub fn color(&mut self, c: [f32; 3]) {
        if self.goal != c {
            self.from = self.accent;
            self.goal = c;
            self.mix = 0.;
        }
    }
    pub fn hover(&self) -> f32 {
        self.hover.value.clamp(0., 1.)
    }
    pub fn rail(&self, current: f32) -> f32 {
        if self.has_tab {
            self.tab.value
        } else {
            current
        }
    }
    #[allow(clippy::too_many_arguments)]
    pub fn advance(
        &mut self,
        w: &mut Spring,
        h: &mut Spring,
        dt: f32,
        width: f32,
        height: f32,
        expanded: bool,
        over: bool,
        tab: Option<f32>,
        level: Option<f32>,
        still: bool,
    ) -> bool {
        let dt = dt.clamp(0., 0.08);
        let hover = if over && !expanded && !still { 1. } else { 0. };
        let (tw, th) = (width + 8. * hover, height + 1.8 * hover);
        let target = tab.unwrap_or(0.);
        let fraction = level.unwrap_or(0.).clamp(0., 1.);
        if still {
            let changed = w.value != tw
                || h.value != th
                || self.hover.value != 0.
                || self.mix < 1.
                || self.age < 1.
                || self.level.value != fraction
                || self.tab.value != target;
            w.snap(tw);
            h.snap(th);
            self.hover.snap(0.);
            self.tab.snap(target);
            self.level.snap(fraction);
            self.has_tab = tab.is_some();
            self.has_level = level.is_some();
            self.age = 1.;
            self.activity = 0.;
            self.pop = 0.;
            self.mix = 1.;
            self.accent = self.goal;
            return changed;
        }
        // Width leads on opening. On closing, fold controls before narrowing.
        let mut active = axis(
            w,
            tw,
            dt,
            if expanded { 28. } else { 22. },
            if expanded { 0.76 } else { 0.84 },
            0.055,
        );
        active |= axis(
            h,
            th,
            dt,
            if expanded { 19.8 } else { 29. },
            if expanded { 0.80 } else { 0.88 },
            0.055,
        );
        active |= axis(&mut self.hover, hover, dt, 26., 0.84, 0.003);
        if let Some(idx) = tab {
            if !self.has_tab {
                self.tab.snap(idx);
            }
            active |= axis(&mut self.tab, idx, dt, 30., 0.84, 0.002);
        }
        self.has_tab = tab.is_some();
        if level.is_some() {
            if !self.has_level {
                self.level.snap(0.);
            }
            active |= axis(&mut self.level, fraction, dt, 31., 0.94, 0.001);
        }
        self.has_level = level.is_some();
        if self.age < 1. {
            self.age = (self.age + dt / 0.44).min(1.);
            let t = self.age;
            self.activity = (1. - ramp(t, 0.10, 1.)) * ramp(t, 0., 0.22);
            self.pop = (1. - ramp(t, 0.14, 1.)) * (std::f32::consts::TAU * t).sin();
            active = true;
        }
        if self.mix < 1. {
            self.mix = (self.mix + dt / 0.34).min(1.);
            let blend = ramp(self.mix, 0., 1.);
            for i in 0..3 {
                self.accent[i] = self.from[i] + (self.goal[i] - self.from[i]) * blend;
            }
            active = true;
        }
        active
    }
}
/// [left, top, size] of the same thumbnail throughout the expansion.
pub(super) fn hero(h: f32, pop: f32) -> [f32; 3] {
    let t = ramp(h, 30., 143.);
    let edge = (23. + 61. * t + pop * (2.4 + 1.6 * t)).min((h - 5.).max(12.));
    let top = (3.5 + 40.5 * t).min(h - edge - 2.).max(2.);
    [5. + 15. * t, top, edge]
}
/// The compact title follows the same artwork until the expanded metadata
/// takes over. Keep both the title and the live level inside the growing pill.
pub(super) fn bridge(h: f32) -> [f32; 3] {
    let t = ramp(h, 60., 143.);
    let mid = h * 0.5;
    [t, mid + (77. - mid) * t, mid + (85. - mid) * t]
}
pub(super) fn radius(h: f32, open_radius: f32) -> f32 {
    let half = h * 0.5;
    let t = ramp(h, 36., 98.);
    (half.min(29.) * (1. - t) + open_radius * t).min(half)
}
/// Hold the larger backing store until the transition has settled. Windows
/// would otherwise recreate a composition surface for every intermediate height.
pub(super) fn backing(current: i32, now: f32, target: f32, expanded: bool) -> i32 {
    let need = if expanded || target > 44. {
        (target + 18.).ceil() as i32
    } else {
        ((target + 12.).ceil() as i32).max(42)
    };
    if (target - now).abs() < 0.09 {
        return need;
    }
    current.max(need).max((now + 7.).ceil() as i32)
}
/// Small, bounded sample of premultiplied BGRA cover art. Bias the colour
/// towards vivid midtones, then raise the lowest channel for contrast on black.
pub(super) fn swatch(p: &[u8]) -> [f32; 3] {
    if p.len() < 96 * 96 * 4 {
        return MINT;
    }
    let mut bins = [[0f32; 4]; 12];
    for y in (4..96).step_by(8) {
        for x in (4..96).step_by(8) {
            let i = (y * 96 + x) * 4;
            if p[i + 3] < 152 {
                continue;
            }
            let [r, g, b] = [p[i + 2] as f32, p[i + 1] as f32, p[i] as f32];
            let hi = r.max(g).max(b);
            let lo = r.min(g).min(b);
            let d = hi - lo;
            if d < 28. || hi < 64. {
                continue;
            }
            let hue = if hi == r {
                (g - b) / d
            } else if hi == g {
                2. + (b - r) / d
            } else {
                4. + (r - g) / d
            };
            let k = ((hue * 2.).round() as i32).rem_euclid(12) as usize;
            let weight = d * (hi / 255.).sqrt();
            for (j, v) in [r, g, b, 1.].into_iter().enumerate() {
                bins[k][j] += v * weight;
            }
        }
    }
    let [r, g, b, n] = *bins.iter().max_by(|a, b| a[3].total_cmp(&b[3])).unwrap();
    if n == 0. {
        return MINT;
    }
    let m = r.max(g).max(b);
    [r, g, b].map(|c| 0.40 + 0.59 * c / m)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn scene() -> (Flow, Spring, Spring) {
        (
            Flow::default(),
            Spring::new(284., 1., 1.),
            Spring::new(30., 1., 1.),
        )
    }
    #[test]
    fn cadence_and_timing() {
        let mut frames = Vec::new();
        for fps in [30, 60, 90, 120, 144, 165, 240] {
            let (mut f, mut w, mut h) = scene();
            let dt = 1. / fps as f32;
            let mut high = 0f32;
            for n in 0..fps * 2 {
                let working = f.advance(
                    &mut w,
                    &mut h,
                    dt,
                    436.,
                    252.,
                    true,
                    false,
                    Some(0.),
                    None,
                    false,
                );
                if n == 1 {
                    assert!((w.value - 284.) / 152. > (h.value - 30.) / 222.);
                }
                if (n + 1) * 10 == fps {
                    frames.push((w.value, h.value));
                }
                high = high.max(h.value);
                assert!(w.value <= 444. && h.value + 7. < 270.);
                if n == fps * 2 - 1 {
                    assert!(!working);
                }
            }
            assert!(high > 252. && high < 257.);
            assert_eq!((w.value, h.value), (436., 252.));
        }
        for p in &frames {
            assert!((p.1 - frames[0].1).abs() < 0.02 && (p.0 - frames[0].0).abs() < 0.02);
        }
    }
    #[test]
    fn tab_change_morphs_height_and_keeps_rail_in_motion() {
        let (mut f, mut w, mut h) = scene();
        f.advance(
            &mut w,
            &mut h,
            0.,
            436.,
            252.,
            true,
            false,
            Some(0.),
            None,
            true,
        );
        for (i, target) in [(5., AUX_HEIGHT), (0., 252.), (2., AUX_HEIGHT)] {
            let from = h.value;
            let origin = f.tab.value;
            for n in 0..120 {
                f.advance(
                    &mut w,
                    &mut h,
                    1. / 120.,
                    436.,
                    target,
                    true,
                    false,
                    Some(i),
                    None,
                    false,
                );
                if n == 0 {
                    assert!((h.value - from).abs() < 2. && h.value != from);
                    assert!(f.tab.value != origin && f.tab.value != i);
                }
                assert!((210. ..=254.).contains(&h.value));
            }
            assert_eq!(h.value, target);
            assert_eq!(f.tab.value, i);
        }
    }
    #[test]
    fn reversal_and_resize_stress() {
        for speed in [0.75, 1., 1.25] {
            let (mut f, mut w, mut h) = scene();
            for frame in 0..2000 {
                let open = frame % 25 < 13;
                if frame % 43 == 0 {
                    f.cue();
                }
                let dt = [1. / 165., 1. / 60., 1. / 144., 0.22][frame % 4] * speed;
                f.advance(
                    &mut w,
                    &mut h,
                    dt,
                    if open { 436. } else { 252. },
                    if open { 252. } else { 30. },
                    open,
                    !open,
                    Some((frame % 7) as f32),
                    Some((frame % 100) as f32 / 100.),
                    false,
                );
                assert!((200.0..465.).contains(&w.value) && (12.0..270.).contains(&h.value));
            }
            for _ in 0..180 {
                f.advance(
                    &mut w,
                    &mut h,
                    1. / 120.,
                    284.,
                    30.,
                    false,
                    false,
                    None,
                    None,
                    false,
                );
            }
            assert_eq!((w.value, h.value), (284., 30.));
        }
    }
    #[test]
    fn reduced_motion_is_instant() {
        let (mut f, mut w, mut h) = scene();
        f.cue();
        f.color([0.9, 0.7, 0.4]);
        for i in 0..2 {
            let redraw = f.advance(
                &mut w,
                &mut h,
                0.01,
                436.,
                252.,
                true,
                false,
                Some(3.),
                Some(0.75),
                true,
            );
            assert_eq!(redraw, i == 0);
            assert_eq!(
                (w.value, h.value, f.level.value, f.pop, f.tab.value),
                (436., 252., 0.75, 0., 3.)
            );
        }
    }
    #[test]
    fn volume_follows_last_input_without_restarting() {
        let (mut f, mut w, mut h) = scene();
        f.cue();
        for n in 0..160 {
            let v = if n < 18 { 0.8 } else { 0.25 };
            let active = f.advance(
                &mut w,
                &mut h,
                1. / 120.,
                256.,
                36.,
                false,
                false,
                None,
                Some(v),
                false,
            );
            if n == 19 {
                assert!(f.level.value > 0.4);
            }
            if n == 159 {
                assert!(!active);
            }
        }
        assert_eq!(f.level.value, 0.25);
    }
    #[test]
    fn media_bridge_has_no_gap_or_edge_clipping() {
        let mut prev = bridge(60.);
        for height in 480..=2080 {
            let h = height as f32 / 8.;
            let cur = bridge(h);
            let [blend, title, meter] = cur;
            assert!((0. ..=1.).contains(&blend));
            assert!(title >= 14. && title + 14. <= h);
            assert!(meter >= 11. && meter + 11. <= h);
            assert!((meter - prev[2]).abs() < 0.25);
            prev = cur;
        }
        assert_eq!(bridge(60.), [0., 30., 30.]);
        assert_eq!(bridge(252.), [1., 77., 85.]);
    }
    #[test]
    fn artwork_and_radius_stay_inside() {
        for eighth in 224..=2080 {
            let h = eighth as f32 / 8.;
            for bounce in [-1., 0., 1.] {
                let [x, y, d] = hero(h, bounce);
                assert!(x >= 0. && y >= 0. && y + d <= h && x + d < 120.);
                for r in [14., 24., 34.] {
                    assert!(radius(h, r) <= h * 0.5);
                }
            }
        }
    }
    #[test]
    fn backing_store_released_once() {
        let (mut f, mut w, mut h) = scene();
        let mut size = 42;
        let mut count = 0;
        for n in 0..300 {
            let open = n < 130;
            let target = if open { 252. } else { 30. };
            f.advance(
                &mut w,
                &mut h,
                1. / 120.,
                if open { 436. } else { 284. },
                target,
                open,
                false,
                None,
                None,
                false,
            );
            let new = backing(size, h.value, target, open);
            if new != size {
                count += 1;
            }
            size = new;
        }
        assert_eq!(count, 2);
        assert_eq!(size, 42);
    }
    #[test]
    fn interrupted_cover_and_color_fallback() {
        let p = [16, 35, 224, 255].repeat(96 * 96);
        let c = swatch(&p);
        assert!(c[0] > c[1] && c[0] > c[2]);
        assert_eq!(swatch(&p[..700]), MINT);
        assert_eq!(swatch(&[60, 60, 60, 255].repeat(96 * 96)), MINT);
        let (mut f, mut w, mut h) = scene();
        f.color(c);
        f.advance(
            &mut w, &mut h, 0.05, 284., 30., false, false, None, None, false,
        );
        let start = f.accent;
        f.color([0.5, 0.9, 0.9]);
        assert_eq!(start, f.from);
    }
    #[test]
    fn long_frame_brakes_and_rests() {
        let (_, mut w, _) = scene();
        axis(&mut w, 436., 0.05, 25., 0.79, 0.045);
        let v = w.velocity;
        axis(&mut w, 284., 0.002, 25., 0.79, 0.045);
        assert!(w.velocity < v * 0.31);
        for _ in 0..80 {
            axis(&mut w, 284., 0.016, 25., 0.79, 0.045);
        }
        assert!(!axis(&mut w, 284., 0.05, 25., 0.79, 0.045));
    }
}

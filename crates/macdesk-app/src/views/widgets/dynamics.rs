//! Short, interruptible feedback. No worker, timer or frame counter.
#[derive(Clone, Copy, Default)]
pub(super) struct Response {
    pub lift: f32,
    v: f32,
    pub pulse: f32,
    age: Option<f32>,
}
impl Response {
    pub fn cue(&mut self) {
        self.age = Some(0.);
    }
    pub fn advance(&mut self, dt: f32, hover: bool, drag: bool, held: bool, still: bool) -> bool {
        let to = if still {
            0.
        } else if drag {
            1.
        } else if held {
            -0.22
        } else if hover {
            0.56
        } else {
            0.
        };
        if still {
            let dirty = self.lift != 0. || self.pulse != 0.;
            *self = Self::default();
            return dirty;
        }
        if self.lift == to && self.v == 0. && self.age.is_none() {
            return false;
        }
        let t = dt.clamp(0., 0.080);
        if self.lift != to || self.v != 0. {
            let d = self.lift - to;
            let w = if held { 36. } else { 28. };
            let b = self.v + w * d;
            let e = (-w * t).exp();
            self.lift = to + (d + b * t) * e;
            self.v = (self.v - b * w * t) * e;
            if (self.lift - to).abs() < 0.003 && self.v.abs() < 0.08 {
                self.lift = to;
                self.v = 0.;
            }
        }
        if let Some(age) = self.age {
            let u = (age + t / 0.32).min(1.);
            self.age = (u < 1.).then_some(u);
            self.pulse = 6.75 * u * (1. - u) * (1. - u);
        }
        true
    }
    pub fn offset(&self) -> f32 {
        (-3.6 * self.lift + 1.35 * self.pulse).clamp(-4., 3.)
    }
}

pub(super) const POINTS: usize = 36;
#[derive(Clone, Copy)]
pub(super) struct Trace {
    data: [[u8; 2]; POINTS],
    pub n: usize,
}
impl Default for Trace {
    fn default() -> Self {
        Self {
            data: [[0; 2]; POINTS],
            n: 0,
        }
    }
}
impl Trace {
    pub fn sample(&mut self, cpu: u8, memory: u8) {
        if self.n == POINTS {
            self.data.copy_within(1.., 0);
        } else {
            self.n += 1;
        }
        self.data[self.n - 1] = [cpu.min(100), memory.min(100)];
    }
    pub fn at(&self, i: usize, series: usize) -> f32 {
        self.data[i][series] as f32 / 100.
    }
}
#[cfg(test)]
mod checks {
    use super::*;
    #[test]
    fn cadence() {
        let mut values = vec![];
        for hz in [30, 60, 90, 120, 144, 165, 240] {
            let mut a = Response::default();
            for _ in 0..hz / 5 {
                a.advance(1. / hz as f32, true, false, false, false);
            }
            values.push(a.lift);
            for _ in 0..hz {
                a.advance(1. / hz as f32, false, false, false, false);
            }
            assert_eq!(a.offset(), 0.);
            assert!(!a.advance(0.1, false, false, false, false));
        }
        assert!(values.iter().all(|v| (values[0] - v).abs() < 0.002));
    }
    #[test]
    fn interruptions_fit_padding() {
        let mut a = Response::default();
        for i in 0..10000 {
            if i % 17 == 0 {
                a.cue()
            }
            a.advance(
                [0.01, 0.016, 0.033, 0.025, 0.6][i % 5],
                i % 11 < 6,
                i % 29 < 6,
                i % 9 == 0,
                false,
            );
            assert!((-4. ..=3.).contains(&a.offset()) && a.pulse >= 0. && a.pulse <= 1.001);
        }
        for _ in 0..90 {
            a.advance(0.016, false, false, false, false);
        }
        assert!(!a.advance(0.016, false, false, false, false));
    }
    #[test]
    fn reduce_and_pause() {
        let mut a = Response::default();
        a.cue();
        a.advance(0.05, true, true, false, false);
        assert!(a.advance(0.05, true, true, false, true));
        assert!(!a.advance(0.05, true, true, false, true));
        assert_eq!(a.offset(), 0.);
    }
    #[test]
    fn bounded_trace() {
        let mut t = Trace::default();
        for i in 0..=100 {
            t.sample(i, 100 - i)
        }
        assert_eq!(t.n, POINTS);
        assert_eq!(t.at(0, 0), 0.65);
        assert_eq!(t.at(POINTS - 1, 1), 0.);
        t.sample(255, 240);
        assert_eq!(t.at(POINTS - 1, 0), 1.);
    }
}

/// Shift from a month boundary so e.g. March 31 can always reach February.
pub(super) fn page(year: i32, month: u32, offset: i32) -> (i32, u32) {
    let ix = month as i32 - 1 + offset.clamp(-120, 120);
    (year + ix.div_euclid(12), 1 + ix.rem_euclid(12) as u32)
}
#[cfg(test)]
#[test]
fn month_boundaries() {
    assert_eq!(page(2026, 12, 1), (2027, 1));
    assert_eq!(page(2024, 3, -1), (2024, 2));
    assert_eq!(page(2025, 1, -13), (2023, 12));
    for m in 1..=12 {
        for k in -120..=120 {
            let (y, n) = page(2026, m, k);
            assert!((1..=12).contains(&n));
            assert_eq!(page(y, n, -k), (2026, m));
        }
    }
}

//! Motion for the 6x4 Launchpad. Cells are in grid units, time is in seconds.
//! Both desktop and offline preview run the same engine. There is no timer here.
use super::{COLS, PAGE_SIZE as N, ROWS};
use std::f32::consts::PI;
fn ease(t: f32) -> f32 {
    1. - (1. - t.clamp(0., 1.)).powi(3)
}
fn ramp(t: f32) -> f32 {
    let t = t.clamp(0., 1.);
    t * t * (3. - 2. * t)
}
fn mix(a: f32, b: f32, t: f32) -> f32 {
    a + (b - a) * t
}
fn follow(p: &mut f32, to: f32, dt: f32) -> bool {
    if *p == to {
        return false;
    }
    *p = to + (*p - to) * (-26. * dt).exp();
    if (*p - to).abs() < 0.001 {
        *p = to
    }
    true
}
#[derive(Clone, Copy, Default)]
pub(crate) struct Camera {
    pub k: f32,
    pub x: f32,
    pub y: f32,
}
impl Camera {
    pub fn screen(self, x: f32, y: f32) -> (f32, f32) {
        (x * self.k + self.x, y * self.k + self.y)
    }
    pub fn local(self, x: f32, y: f32) -> (f32, f32) {
        ((x - self.x) / self.k, (y - self.y) / self.k)
    }
}
#[derive(Clone, Copy, Default)]
pub(crate) struct Pose {
    pub x: f32,
    pub y: f32,
    pub alpha: f32,
    pub zoom: f32,
    pub lift: f32,
}
impl Pose {
    fn home(i: usize) -> Self {
        Self {
            x: (i % COLS) as f32,
            y: (i / COLS) as f32,
            zoom: 1.,
            alpha: 1.,
            lift: 0.,
        }
    }
}
#[derive(Clone, Copy, Default)]
struct Tile {
    key: u32,
    from: Pose,
    delay: f32,
    heat: f32,
}
#[derive(Default)]
pub(crate) struct Flow {
    pub phase: f32,
    pub open: bool,
    still: bool,
    initialized: bool,
    items: [Tile; N],
    old: [Tile; N],
    n: usize,
    leaving: usize,
    elapsed: f32,
    dir: f32,
    pub page: usize,
    pub dot: f32,
    pub fx: f32,
    pub fy: f32,
    pub focus: f32,
    pub hot: f32,
    selected: usize,
    hover: Option<usize>,
    pub launch: Option<usize>,
}
impl Flow {
    pub fn show(&mut self) {
        if self.phase == 0. {
            *self = Self::default()
        }
        self.open = true;
        self.launch = None;
    }
    pub fn hide(&mut self, i: Option<usize>) {
        self.open = false;
        self.launch = i.filter(|j| *j < self.n);
        self.hover = None
    }
    pub fn finished(&self) -> bool {
        !self.open && self.phase == 0.
    }
    pub fn camera(&self, w: f32, h: f32, pivot: f32) -> Camera {
        let p = self.phase;
        let k = if p >= 1. {
            1.
        } else {
            0.09 + 0.91 * ease(p / 0.77) + 0.011 * (PI * ramp((p - 0.39) / 0.61)).sin()
        };
        Camera {
            k,
            x: (1. - k) * if k > 1. { w * 0.5 } else { pivot.clamp(0., w) },
            y: (1. - k) * h,
        }
    }
    pub fn hover(&mut self, i: Option<usize>) {
        self.hover = i.filter(|&j| j < self.n)
    }
    pub fn reset_grid(&mut self) {
        self.n = 0;
        self.leaving = 0;
        self.initialized = false;
        self.hover = None
    }
    /// Start each replacement at its last plotted location, even if another turn
    /// is in flight. The outgoing set contains only keys absent from the new grid.
    pub fn sync(&mut self, keys: &[u32], page: usize, selected: usize, changed: bool) {
        let keys = &keys[..keys.len().min(N)];
        self.selected = selected.min(keys.len().saturating_sub(1));
        if self.still {
            self.fx = Pose::home(self.selected).x;
            self.fy = Pose::home(self.selected).y;
        }
        if self.initialized
            && self.page == page
            && self.n == keys.len()
            && keys.iter().zip(&self.items).all(|(&k, t)| k == t.key)
        {
            return;
        }
        let first = !self.initialized;
        let dir = if first || changed || page == self.page {
            0.
        } else if page > self.page {
            1.
        } else {
            -1.
        };
        let mut next = [Tile::default(); N];
        let mut old = [Tile::default(); N];
        let mut leaving = 0;
        for j in 0..self.n {
            let key = self.items[j].key;
            if !keys.contains(&key) {
                let from = self.travel(j, false);
                if from.alpha > 0.01 {
                    old[leaving] = Tile {
                        key,
                        from,
                        ..Default::default()
                    };
                    leaving += 1;
                }
            }
        }
        for (i, &key) in keys.iter().enumerate() {
            let mut tile = Tile {
                key,
                from: Pose::home(i),
                ..Default::default()
            };
            if let Some(j) = self.items[..self.n].iter().position(|v| v.key == key) {
                tile.from = self.travel(j, false);
                tile.heat = self.items[j].heat;
            } else if let Some(j) = self.old[..self.leaving].iter().position(|v| v.key == key) {
                tile.from = self.travel(j, true)
            } else if !first {
                tile.from.alpha = 0.;
                tile.from.zoom = 0.74;
                if dir == 0. {
                    tile.from.y += 0.3;
                    tile.delay = 0.012 * tile.from.y + 0.004 * tile.from.x;
                } else {
                    tile.delay = 0.008
                        * if dir > 0. {
                            tile.from.x
                        } else {
                            5. - tile.from.x
                        };
                    tile.from.x += dir * (1.5 + tile.from.y * 0.065);
                }
            }
            next[i] = tile;
        }
        self.items = next;
        self.old = old;
        self.n = keys.len();
        self.leaving = if self.still { 0 } else { leaving };
        self.elapsed = if first || self.still { 1. } else { 0. };
        self.dir = dir;
        self.hover = None;
        if first || changed || self.still {
            self.dot = page as f32;
        }
        if first || changed || self.page != page || self.still {
            let at = Pose::home(self.selected);
            self.fx = at.x;
            self.fy = at.y;
            self.focus = if first || self.still { 1. } else { 0. };
        }
        self.page = page;
        self.initialized = true;
    }
    fn travel(&self, i: usize, out: bool) -> Pose {
        if out {
            let mut p = self.old[i].from;
            let t = ramp(self.elapsed / 0.156);
            p.alpha *= 1. - t;
            p.x -= self.dir * 1.3 * t;
            p.zoom *= 1. - 0.23 * t;
            if self.dir == 0. {
                p.y -= 0.25 * t;
            }
            return p;
        }
        let tile = self.items[i];
        let p = tile.from;
        let q = Pose::home(i);
        let t = ((self.elapsed - tile.delay) / 0.245).clamp(0., 1.);
        if t >= 1. {
            return q;
        }
        let k = ease(t);
        let arch = (PI * t).sin();
        Pose {
            x: mix(p.x, q.x, k),
            y: mix(p.y, q.y, k) - ((p.x - q.x).abs() * 0.05).min(0.16) * arch,
            alpha: mix(p.alpha, 1., ramp(t / 0.66)),
            zoom: mix(p.zoom, 1., k) + 0.05 * arch * arch,
            lift: 0.,
        }
    }
    pub fn pose(&self, i: usize, out: bool) -> Option<(u32, Pose)> {
        if i >= (if out { self.leaving } else { self.n }) {
            return None;
        }
        let tile = if out { self.old[i] } else { self.items[i] };
        let mut p = self.travel(i, out);
        let cell = Pose::home(i);
        let delay = 0.068 * ((ROWS - 1) as f32 - cell.y) + 0.03 * (cell.x - 2.5).abs();
        let u = ((self.phase - 0.035 - delay) / 0.66).clamp(0., 1.);
        let a = ease(u);
        let pop = (PI * ramp((u - 0.24) / 0.76)).sin();
        p.alpha *= ramp(u / 0.58);
        if p.alpha < 0.002 {
            return None;
        }
        p.x = mix(2.5, p.x, 0.65 + 0.35 * a);
        p.lift = tile.heat;
        p.y += (1. - a) * (0.7 + (3. - cell.y) * 0.23) - 0.052 * pop - 0.056 * p.lift;
        p.zoom *= (0.42 + 0.58 * a + 0.086 * pop) * (1. + 0.145 * p.lift);
        if !out && self.launch == Some(i) {
            p.zoom *= 1. + 0.22 * (PI * ramp((self.phase - 0.65) / 0.35)).sin();
        }
        Some((tile.key, p))
    }
    pub fn waiting(&self) -> bool {
        let target = Pose::home(self.selected);
        !self.still
            && !self.finished()
            && (self.phase != 1.
                || !self.open
                || self.elapsed < 0.31
                || self.fx != target.x
                || self.fy != target.y)
    }
    pub fn advance(&mut self, dt: f32, still: bool) -> bool {
        let dt = if still { 2. } else { dt.clamp(0., 0.08) };
        self.still = still;
        let was = self.phase;
        self.phase = if self.open {
            (was + dt / 0.395).min(1.)
        } else {
            (was - dt / 0.215).max(0.)
        };
        let mut busy = was != self.phase;
        if self.initialized && self.elapsed < 0.31 {
            self.elapsed += dt;
            if self.elapsed >= 0.156 {
                self.leaving = 0;
            }
            busy = true
        }
        let q = Pose::home(self.selected);
        busy |= follow(&mut self.fx, q.x, dt);
        busy |= follow(&mut self.fy, q.y, dt);
        busy |= follow(&mut self.focus, 1., dt);
        busy |= follow(&mut self.dot, self.page as f32, dt);
        busy |= follow(
            &mut self.hot,
            if self.hover.is_some() { 1. } else { 0. },
            dt,
        );
        for i in 0..self.n {
            busy |= follow(
                &mut self.items[i].heat,
                if self.hover == Some(i) { 1. } else { 0. },
                dt,
            )
        }
        busy
    }
}
#[derive(Default)]
pub(crate) struct Wheel(i32);
impl Wheel {
    pub fn push(&mut self, d: i16, stale: bool) -> i32 {
        let d = d as i32;
        if stale || self.0.signum() != d.signum() {
            self.0 = 0
        }
        self.0 += d;
        let n = self.0 / 120;
        self.0 %= 120;
        n.clamp(-3, 3)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn ready() -> Flow {
        let mut f = Flow::default();
        f.show();
        f.sync(&[1, 2, 3, 4], 0, 0, true);
        for _ in 0..60 {
            f.advance(0.016, false);
        }
        f
    }
    #[test]
    fn reversible_open_and_exit() {
        for hz in [60, 144] {
            let mut f = Flow::default();
            f.show();
            let dt = 1. / hz as f32;
            for _ in 0..hz / 5 {
                f.advance(dt, false);
            }
            let a = f.phase;
            f.hide(None);
            assert_eq!(f.phase, a);
            f.advance(dt, false);
            let b = f.phase;
            assert!(b < a && b > 0.);
            f.show();
            assert_eq!(f.phase, b);
            for _ in 0..hz {
                f.advance(dt, false);
            }
            assert!(!f.advance(dt, false));
            f.hide(Some(0));
            for _ in 0..hz / 4 {
                f.advance(dt, false);
            }
            assert!(f.finished());
            assert!(!f.advance(dt, false));
        }
    }
    #[test]
    fn monitor_roundtrip() {
        let mut f = Flow::default();
        f.show();
        for _ in 0..60 {
            f.advance(0.008, false);
            for pivot in [0., 40., 405., 810.] {
                let c = f.camera(810., 550., pivot);
                let (x, y) = c.screen(312., 228.);
                let (i, j) = c.local(x, y);
                assert!((i - 312.).abs() < 0.002 && (j - 228.).abs() < 0.002);
            }
        }
    }
    #[test]
    fn query_interruption_retains_location() {
        let mut f = ready();
        f.sync(&[4, 3], 0, 0, true);
        assert_eq!(f.pose(0, false).unwrap().1.x, 3.);
        for _ in 0..4 {
            f.advance(0.016, false);
            f.sync(&[4, 3], 0, 0, false);
        }
        let x = f.pose(0, false).unwrap().1.x;
        assert!(x > 0. && x < 3.);
        f.sync(&[3, 4], 0, 0, true);
        assert!((x - f.pose(1, false).unwrap().1.x).abs() < 0.0001);
        for _ in 0..60 {
            f.advance(0.016, false);
        }
        assert!(f.pose(0, true).is_none());
        assert!(!f.waiting() && !f.advance(0.016, false));
    }
    #[test]
    fn reverse_mid_page_and_reduce_motion() {
        let mut f = ready();
        f.sync(&[5, 6], 1, 0, false);
        f.advance(0.053, false);
        let p = f.pose(0, true).unwrap().1;
        f.sync(&[1, 2], 0, 0, false);
        let q = f.pose(0, false).unwrap().1;
        assert!((p.x - q.x).abs() < 0.001 && (p.alpha - q.alpha).abs() < 0.001);
        f.advance(0., true);
        f.sync(&[1, 2], 0, 1, false);
        assert_eq!(f.fx, 1.);
        assert!(!f.waiting());
        f.hide(None);
        f.advance(0., true);
        assert!(f.finished());
    }
    #[test]
    fn partial_wheel_and_reversal() {
        let mut w = Wheel::default();
        for (input, stale, output) in [
            (60, false, 0),
            (-90, false, 0),
            (-30, false, -1),
            (80, false, 0),
            (40, true, 0),
            (200, false, 2),
            (i16::MIN, false, -3),
        ] {
            assert_eq!(w.push(input, stale), output);
        }
    }
    #[test]
    fn partial_last_page_forgets_every_departing_slot() {
        let mut f = ready();
        let keys = std::array::from_fn::<u32, N, _>(|i| i as u32);
        f.sync(&keys, 0, 0, false);
        for _ in 0..30 {
            f.advance(0.016, false);
        }
        f.sync(&[24, 25, 26, 27, 28, 29, 30], 1, 6, false);
        for _ in 0..30 {
            f.advance(0.016, false);
        }
        assert_eq!((0..N).filter(|&i| f.pose(i, false).is_some()).count(), 7);
        assert!((0..N).all(|i| f.pose(i, true).is_none()));
        assert!(!f.advance(0.016, false));
    }
}

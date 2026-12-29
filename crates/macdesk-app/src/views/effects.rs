//! Pure interaction math shared by the shell and portable tests. Time is monotonic.
pub type Key = (isize, u32);
pub fn enter(t: f32) -> f32 {
    let x = t.clamp(0., 1.) - 1.;
    1. + 2.24 * x * x * x + 1.24 * x * x
}
pub fn ease(t: f32) -> f32 {
    1. - (1. - t.clamp(0., 1.)).powi(3)
}
pub fn slots(w: f32, n: usize) -> usize {
    (((w - 36.) / 184.).floor() as usize)
        .clamp(1, 6)
        .min(n.max(1))
}
pub fn advance(i: usize, delta: i32, n: usize) -> usize {
    if n == 0 {
        0
    } else {
        (i.min(n - 1) as i64 + delta as i64).rem_euclid(n as i64) as usize
    }
}
pub fn start_at(i: usize, n: usize, cap: usize) -> usize {
    i.saturating_sub(cap / 2).min(n.saturating_sub(cap))
}
pub fn scale_card(distance: f32, open: f32) -> f32 {
    (1. - distance.abs().min(1.) * 0.095) * (0.84 + 0.16 * enter(open))
}
pub fn dismiss(dx: f32, width: f32) -> bool {
    dx.abs() >= (width * 0.24).clamp(40., 104.)
}
pub fn fit(w: f32, h: f32, avail_w: f32, avail_h: f32) -> f32 {
    (avail_w / w.max(1.))
        .min(avail_h / h.max(1.))
        .clamp(0.05, 1.)
}
#[derive(Default)]
pub struct Deck {
    pub order: Vec<Key>,
    pub selected: usize,
    from: f32,
    at: f32,
}
impl Deck {
    pub fn key(&self) -> Option<Key> {
        self.order.get(self.selected).copied()
    }
    pub fn sync(&mut self, live: impl Iterator<Item = Key>, now: f32) {
        let live: Vec<_> = live.filter(|k| k.0 != 0 && k.1 != 0).collect();
        if live == self.order {
            return;
        }
        let current = self.key();
        let old = self.selected;
        let set: std::collections::HashSet<_> = live.iter().copied().collect();
        self.order.retain(|k| set.contains(k));
        let mut seen: std::collections::HashSet<_> = self.order.iter().copied().collect();
        self.order
            .extend(live.into_iter().filter(|k| seen.insert(*k)));
        self.selected = current
            .and_then(|k| self.order.iter().position(|v| *v == k))
            .unwrap_or(old.min(self.order.len().saturating_sub(1)));
        if self.selected != old || current != self.key() {
            self.at = now - 1.;
            self.from = self.selected as f32
        }
    }
    pub fn position(&self, t: f32) -> f32 {
        let goal = self.selected as f32;
        self.from + (goal - self.from) * enter((t - self.at) / 0.245)
    }
    pub fn select(&mut self, i: usize, t: f32) {
        if i >= self.order.len() || self.selected == i {
            return;
        }
        let v = self.position(t);
        self.from = (i as f32) + (v - i as f32).clamp(-1.35, 1.35);
        self.at = t;
        self.selected = i;
    }
    pub fn moving(&self, t: f32) -> bool {
        t < 0.33 || t - self.at < 0.255
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn every_slot_visible() {
        for n in 1..200 {
            for i in 0..n {
                for w in [280., 768., 1024., 2560.] {
                    let count = slots(w, n);
                    let start = start_at(i, n, count);
                    assert!(start <= i && i < start + count && start + count <= n);
                }
            }
        }
    }
    #[test]
    fn reorder_preserves_hwnd_and_pid() {
        let mut d = Deck::default();
        d.sync((1..=20).map(|i| (i, 3)), 0.);
        d.select(16, 0.1);
        d.sync((2..=21).rev().map(|i| (i, 3)), 0.2);
        assert_eq!(d.key(), Some((17, 3)));
        d.sync([(17, 7), (5, 3)].into_iter(), 0.3);
        assert_ne!(d.key(), Some((17, 3)));
        d.sync(std::iter::empty(), 0.4);
        assert!(d.key().is_none());
    }
    #[test]
    fn repeated_switch_and_interrupt() {
        let mut d = Deck::default();
        d.sync((1..=80).map(|i| (i, 1)), 0.);
        for i in 0..10000 {
            let t = i as f32 / 240.;
            d.select(advance(d.selected, if i % 3 == 0 { -2 } else { 3 }, 80), t);
            assert!((d.position(t) - d.selected as f32).abs() < 1.36);
        }
        assert!(!d.moving(60.));
        assert_eq!(d.position(60.), d.selected as f32);
    }
    #[test]
    fn wrap_and_empty() {
        assert_eq!(advance(0, -1, 22), 21);
        assert_eq!(advance(21, 1, 22), 0);
        assert_eq!(advance(8, 3, 0), 0);
    }
    #[test]
    fn swipe_threshold() {
        assert!(!dismiss(-25., 270.));
        assert!(dismiss(90., 340.));
        assert!(dismiss(-90., 340.));
    }
    #[test]
    fn small_display() {
        assert!(fit(370., 786., 1024., 610.) * 786. <= 610.01);
        assert_eq!(fit(356., 506., 1200., 800.), 1.);
    }
    #[test]
    fn settles() {
        assert_eq!(enter(2.), 1.);
        assert_eq!(ease(1.), 1.);
        assert_eq!(scale_card(0., 1.), 1.);
    }
}

/// Bounded work for any input resolution, skipping transparent and nearly gray samples.
pub fn tint(pixels: &[u8]) -> Option<[f32; 3]> {
    let mut sum = [0_f32; 3];
    let mut weight = 0.;
    for p in pixels
        .chunks_exact(4)
        .step_by((pixels.len() / 4 / 1536).max(1))
    {
        if p[3] < 175 {
            continue;
        }
        let a = [p[2] as f32 / 255., p[1] as f32 / 255., p[0] as f32 / 255.];
        let hi = a[0].max(a[1]).max(a[2]);
        let lo = a[0].min(a[1]).min(a[2]);
        if hi - lo < 0.075 || hi < 0.15 {
            continue;
        }
        let w = (hi - lo).powi(2);
        for k in 0..3 {
            sum[k] += a[k] * w;
        }
        weight += w;
    }
    if weight < 0.001 {
        None
    } else {
        Some(sum.map(|v| (v / weight).clamp(0., 1.)))
    }
}
#[cfg(test)]
mod tint_tests {
    use super::*;
    #[test]
    fn bgra_to_rgb() {
        assert_eq!(tint(&[0, 0, 255, 255]), Some([1., 0., 0.]));
    }
    #[test]
    fn no_color() {
        assert_eq!(tint(&[100, 100, 100, 255]), None);
        assert!(tint(&[0, 28, 218, 0]).is_none());
    }
    #[test]
    fn reject_short_input() {
        assert!(tint(&[1, 2, 3]).is_none());
    }
}

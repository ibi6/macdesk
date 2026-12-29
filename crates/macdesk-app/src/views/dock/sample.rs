//! Time-based input and icon placement for the tuning surface. The native
//! shelf and this sample both evaluate the same Band::geometry implementation.
use super::motion;
use macdesk_core::dock_metrics::{DockHoverStyle, Spring};

pub(crate) struct Sample {
    spring: Spring,
    mouse: Option<f32>,
    icon: Option<usize>,
    age: f32,
    pub(crate) points: Vec<(f32, f32)>,
}
impl Default for Sample {
    fn default() -> Self {
        Self {
            spring: Spring::new(0., 536., 43.),
            mouse: None,
            icon: None,
            age: 0.,
            points: Vec::new(),
        }
    }
}
pub(crate) struct Row {
    pub base: f32,
    pub gap: f32,
    pub width: f32,
    pub start: f32,
    pub strength: f32,
}
impl Sample {
    pub fn press(&mut self, i: usize) {
        self.icon = Some(i);
        self.age = 0.;
    }
    pub fn stop(&mut self) {
        self.mouse = None;
        self.icon = None;
        self.spring.snap(0.);
    }
    pub fn advance(&mut self, x: Option<f32>, speed: f32, dt: f32) -> bool {
        let old = (self.mouse, self.spring.value);
        self.spring.set_target(if x.is_some() { 1. } else { 0. });
        let moving = self.spring.step(dt);
        if let Some(x) = x {
            self.mouse = Some(motion::follow(self.mouse.unwrap_or(x), x, speed, dt));
        } else if !moving {
            self.mouse = None;
        }
        let jumping = self.icon.is_some();
        if jumping {
            self.age += dt;
            if self.age >= motion::BOUNCE_SECS {
                self.icon = None;
            }
        }
        moving || jumping || old != (self.mouse, self.spring.value)
    }
    #[allow(clippy::too_many_arguments)]
    pub fn arrange(
        &mut self,
        width: f32,
        n: usize,
        dividers: [Option<usize>; 2],
        base: f32,
        gap: f32,
        peak: f32,
        range: f32,
        style: DockHoverStyle,
    ) -> Row {
        let div = dividers.iter().flatten().count() as f32 * 14.;
        let (k, base, gap) = motion::fit(n, base, gap, div, width);
        let rest = base * n as f32 + gap * n.saturating_sub(1) as f32 + div;
        let peak = if k < 0.999 {
            (peak * k).max(base + 8.)
        } else {
            peak
        };
        let band = motion::Band {
            n,
            base,
            gap,
            first: (width - rest) * 0.5,
            dividers,
            section_gap: 14.,
            rest,
            limit: width - 44.,
            peak: peak.max(base).min(118.),
            range,
            style,
        };
        let wave = band.geometry(self.mouse, self.spring.value, &mut self.points);
        if let Some(i) = self.icon {
            if let Some(p) = self.points.get_mut(i) {
                p.1 += motion::bounce(self.age);
            }
        }
        Row {
            base,
            gap,
            width: wave.width,
            start: (width - wave.width) * 0.5 + wave.shift,
            strength: self.spring.value.clamp(0., 1.),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn sample_can_settle_and_suspend() {
        let mut s = Sample::default();
        let tick = 1. / 120.;
        assert!(!s.advance(None, 18., tick));
        for _ in 0..120 {
            s.advance(Some(250.), 18., tick);
        }
        assert!(!s.advance(Some(250.), 18., tick));
        s.press(2);
        assert!(s.advance(Some(250.), 18., tick));
        for _ in 0..120 {
            s.advance(None, 18., tick);
        }
        assert!(!s.advance(None, 18., tick));
        assert_eq!(s.mouse, None);
        assert!(s.icon.is_none());
    }
}

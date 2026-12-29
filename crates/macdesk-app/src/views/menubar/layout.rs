//! All dimensions are logical pixels. Painting, mouse targets and popup anchors
//! use the same slots, including when a display has a negative desktop origin.
use super::{AppSnapshot, MacDeskConfig, RectF, cjk_text_width};
use chrono::{Datelike, NaiveDateTime};
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Kind {
    Power,
    App,
    Launch,
    Stage,
    Settings,
    Rule,
    Quota,
    Proxy,
    Network,
    Load,
    Battery,
    Tray,
    Pin(usize),
    Bell,
    Control,
    Clock,
}
#[derive(Clone, Copy)]
pub(super) struct Slot {
    pub kind: Kind,
    pub rect: RectF,
}

#[derive(Default)]
pub(super) struct Layout {
    pub left: RectF,
    pub right: RectF,
    pub slots: Vec<Slot>,
    pub date: u8,
    pub seconds: bool,
    pub split: bool,
    pub periph: Option<usize>,
    pins: Vec<usize>,
}

fn spend(remaining: &mut f32, want: bool, width: f32) -> f32 {
    if want && width <= *remaining {
        *remaining -= width;
        width
    } else {
        0.
    }
}
impl Layout {
    pub fn prepare(
        &mut self,
        width: f32,
        lane: f32,
        secondary: bool,
        cfg: &MacDeskConfig,
        s: &AppSnapshot,
    ) {
        use Kind::*;
        let m = &cfg.menubar;
        let other = secondary.then_some(&m.secondary);
        let compact = m.collapsed;
        self.split = lane > 0.;
        self.slots.clear();
        self.pins.clear();
        let wing = (width - lane) * 0.5 - 16.;
        let left_limit = if self.split {
            wing
        } else {
            (width * 0.4).min(width - 208.)
        };
        let link_count = 2 + cfg.stage_wall.show_in_menu_bar as usize;
        // Keep the application name as the only text anchor; shortcuts are quiet icons.
        let links = (((left_limit - 112.) / 32.).floor().max(0.) as usize).min(link_count);
        let lw = links as f32 * 32.;
        let app_w = (cjk_text_width(&s.active_app_name, 8.1, 14.) + 32.)
            .clamp(76., if compact { 121. } else { 172. })
            .min((left_limit - 50. - lw).max(32.));
        let mut x = 14.;
        let mut push = |kind: Kind, w: f32| {
            self.slots.push(Slot {
                kind,
                rect: RectF::new(x, 4., w, 24.),
            });
            x += w + 2.;
        };
        push(Power, 28.);
        push(App, app_w);
        for kind in [Launch, Stage, Settings]
            .into_iter()
            .filter(|kind| *kind != Stage || cfg.stage_wall.show_in_menu_bar)
            .take(links)
        {
            push(kind, 30.);
        }
        self.left = RectF::new(8., 2., x - 4., 28.);
        let limit = if self.split {
            wing
        } else {
            width - self.left.right() - 24.
        };
        let mut clock = if m.hour24 { 48. } else { 67. };
        // Four controls are guaranteed even at the minimum logical width.
        let mut room = limit - 12. - (26. + 26. + 30. + clock + 6.);
        self.seconds = spend(&mut room, m.show_seconds, 18.) > 0.;
        if self.seconds {
            clock += 18.;
        }
        let cap = (room / 24.).floor() as usize;
        for key in &cfg.tray.pinned_apps {
            if self.pins.len() == cap {
                break;
            }
            if let Some(i) = s
                .tray_items
                .iter()
                .position(|it| it.pin_key().eq_ignore_ascii_case(key))
            {
                if !self
                    .pins
                    .iter()
                    .any(|&k| s.tray_items[k].id == s.tray_items[i].id)
                {
                    self.pins.push(i);
                    room -= 24.;
                }
            }
        }
        // Compact representations are allocated before expanding optional labels.
        // Never vary the time, load or bandwidth slot widths with their values.
        let battery_on = other.map_or(m.show_battery, |x| x.show_battery);
        self.periph = if m.show_peripheral_battery && (!secondary || battery_on) {
            s.peripherals.iter().position(|p| p.connected)
        } else {
            None
        };
        let battery = (battery_on && s.stats.has_battery)
            || self.periph.is_some()
            || (m.show_peripheral_battery
                && !s.peripherals.is_empty()
                && (!secondary || battery_on));
        let mut bat = spend(&mut room, battery, 31.);
        let ai = cfg.ai_quota.enabled && other.map_or(cfg.ai_quota.show_in_menu_bar, |x| x.show_ai);
        let mut quota = spend(&mut room, ai, 33.);
        let date = other.map_or(m.show_date, |x| x.show_date);
        self.date = if spend(&mut room, date, 44.) > 0. {
            1
        } else {
            0
        };
        let mut load = spend(&mut room, other.map_or(m.show_stats, |x| x.show_stats), 78.);
        let net = spend(
            &mut room,
            other.map_or(m.show_net_speed, |x| x.show_net_speed),
            63.,
        );
        if self.date == 1 && spend(&mut room, m.show_week, 30.) > 0. {
            self.date = 2
        }
        let mut proxy = spend(
            &mut room,
            cfg.stage_wall.show_proxy_in_menu_bar && s.proxy.active,
            59.,
        );
        if proxy > 0. && !compact {
            proxy += spend(&mut room, true, 12.);
        }
        if bat > 0. {
            bat += spend(&mut room, !compact || self.periph.is_some(), 30.);
        }
        if quota > 0. && !compact {
            let full = (cjk_text_width(&s.ai_quota.compact_text, 6.6, 11.) + 22.).clamp(65., 148.);
            if room >= 32. {
                let add = (full - quota).min(room);
                quota += add;
                room -= add;
            }
        }
        if load > 0. {
            load += spend(&mut room, !compact, 40.);
        }
        if self.date == 2 && spend(&mut room, !compact, 25.) > 0. {
            self.date = 3
        }
        clock += match self.date {
            1 => 44.,
            2 => 74.,
            3 => 99.,
            _ => 0.,
        };
        if bat >= 61. && self.periph.is_some() && battery_on && s.stats.has_battery {
            bat += spend(&mut room, !compact, 54.);
        }
        let bell = 26.;
        let divider = spend(&mut room, quota + proxy + net + load + bat > 0., 9.);
        let end = width - 8.;
        let mut x = end - 6.;
        let cut = self.slots.len();
        let mut add = |kind: Kind, w: f32| {
            if w <= 0. {
                return;
            }
            x -= w;
            self.slots.push(Slot {
                kind,
                rect: RectF::new(x, 4., w, 24.),
            });
            x -= 2.;
        };
        add(Clock, clock);
        add(Control, 30.);
        add(Bell, bell);
        for &idx in self.pins.iter().rev() {
            add(Pin(idx), 22.);
        }
        add(Tray, 26.);
        for (kind, span) in [
            (Rule, divider),
            (Battery, bat),
            (Load, load),
            (Network, net),
            (Proxy, proxy),
            (Quota, quota),
        ] {
            add(kind, span - 2.);
        }
        self.slots[cut..].reverse();
        self.right = RectF::new(x - 4., 2., end - x + 4., 28.);
    }
}
pub(super) fn clock_labels(
    now: NaiveDateTime,
    mode: u8,
    seconds: bool,
    hour24: bool,
) -> (String, String) {
    let week = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"]
        [now.weekday().num_days_from_monday() as usize];
    let date = match mode {
        1 => now.format("%m/%d").to_string(),
        2 => format!("{} {week}", now.format("%m/%d")),
        3 => format!("{} {week}", now.format("%-m月%-d日")),
        _ => String::new(),
    };
    let fmt = match (hour24, seconds) {
        (true, true) => "%H:%M:%S",
        (true, false) => "%H:%M",
        (false, true) => "%I:%M:%S %p",
        (false, false) => "%I:%M %p",
    };
    (date, now.format(fmt).to_string())
}

#[derive(Default)]
pub(super) struct Focus {
    pub rect: RectF,
    pub alpha: f32,
    side: Option<bool>,
}
impl Focus {
    /// Interpolate only inside one wing. Switching sides fades in at the target.
    pub fn advance(&mut self, goal: Option<RectF>, right_start: f32, dt: f32) -> bool {
        if goal.is_none() && self.alpha == 0. {
            return false;
        }
        let prev = (self.rect.x, self.rect.w, self.alpha);
        let k = -(-dt.clamp(0.001, 0.06) * 32.).exp_m1();
        fn step(v: f32, to: f32, k: f32, eps: f32) -> f32 {
            let y = v + (to - v) * k;
            if (to - y).abs() < eps { to } else { y }
        }
        if let Some(r) = goal {
            let side = Some(r.x >= right_start);
            if self.side != side || self.alpha == 0. {
                self.side = side;
                self.rect = r;
                self.alpha = 0.;
            } else {
                self.rect.x = step(self.rect.x, r.x, k, 0.12);
                self.rect.w = step(self.rect.w, r.w, k, 0.12);
            }
        }
        self.alpha = step(self.alpha, if goal.is_some() { 1. } else { 0. }, k, 0.008);
        prev != (self.rect.x, self.rect.w, self.alpha)
    }
}

#[derive(Default)]
pub(super) struct Wheel {
    last: Option<Instant>,
    partial: i32,
}
impl Wheel {
    pub fn clear(&mut self) {
        *self = Self::default()
    }
    pub fn push(&mut self, delta: i16, now: Instant) -> i32 {
        if delta == 0 {
            return 0;
        }
        if self
            .last
            .is_some_and(|prev| now.saturating_duration_since(prev) > Duration::from_millis(320))
            || self.partial.signum() != i32::from(delta).signum()
        {
            self.partial = 0;
        }
        self.last = Some(now);
        self.partial += i32::from(delta);
        let whole = self.partial / 120;
        self.partial %= 120;
        whole.clamp(-4, 4)
    }
}

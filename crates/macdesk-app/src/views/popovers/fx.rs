//! Local popover state. Never forward a drag to a row other than the captured notification.
use super::*;
use crate::views::effects::{dismiss, ease, enter};
use std::collections::{HashMap, HashSet, VecDeque};

#[derive(Clone)]
pub(super) enum Tap {
    Group(String),
    Message(i64),
    Quota(i32),
    Context(usize),
}
#[derive(Default)]
pub(super) struct Motion {
    pub(super) k: f32,
    pub(super) x: f32,
    pub(super) y: f32,
    pub(super) zones: Vec<(RectF, Tap)>,
    pub(super) expanded: HashSet<String>,
    pub(super) drag: Option<(i64, f32, f32)>,
    pub(super) returning: Option<(i64, f32, Instant)>,
    pub(super) busy: bool,
    pub(super) started: Option<Instant>,
    pub(super) hovered: Option<Instant>,
    pub(super) armed: Option<Instant>,
    pub(super) calm: bool,
    pub(super) quota_page: usize,
    pub(super) menu_page: usize,
    pub(super) history: HashMap<String, VecDeque<f32>>,
    pub(super) stamp: Option<i64>,
}
impl Motion {
    pub(super) fn reset(&mut self) {
        let history = std::mem::take(&mut self.history);
        let stamp = self.stamp;
        *self = Self {
            history,
            stamp,
            k: 1.,
            started: Some(Instant::now()),
            ..Default::default()
        };
    }
    pub(super) fn sample(&mut self, snap: &AppSnapshot) {
        let q = &snap.ai_quota;
        if self.stamp == Some(q.updated_at_ms) || q.providers.is_empty() {
            return;
        }
        self.stamp = Some(q.updated_at_ms);
        self.history
            .retain(|id, _| q.providers.iter().any(|p| p.id == *id));
        for p in &q.providers {
            if let Some(pct) = p.used_pct.filter(|v| v.is_finite()) {
                let values = self.history.entry(p.id.clone()).or_default();
                if values.len() == 48 {
                    values.pop_front();
                }
                values.push_back(pct.clamp(0., 100.) as f32);
            }
        }
    }
    pub(super) fn localize(&self, event: &mut WindowEvent) {
        if self.k <= 0. {
            return;
        }
        match event {
            WindowEvent::PointerMove { x, y }
            | WindowEvent::PointerDown { x, y, .. }
            | WindowEvent::PointerUp { x, y, .. }
            | WindowEvent::DoubleClick { x, y }
            | WindowEvent::Wheel { x, y, .. } => {
                *x = (*x - self.x) / self.k;
                *y = (*y - self.y) / self.k
            }
            _ => {}
        }
    }
    pub(super) fn offset(&self, id: i64) -> f32 {
        if let Some((k, _, dx)) = self.drag
            && id == k
        {
            return dx;
        }
        if let Some((k, dx, at)) = self.returning
            && id == k
            && !self.calm
        {
            return dx * (1. - ease(at.elapsed().as_secs_f32() / 0.172));
        }
        0.
    }
    pub(super) fn chart(&self, c: &GlassCanvas<'_>, id: &str, r: RectF, color: Color, used: bool) {
        let Some(data) = self.history.get(id) else {
            return;
        };
        if data.len() < 2 {
            return;
        }
        let point = |i: usize| {
            let v = data[i] * 0.01;
            (
                r.x + r.w * i as f32 / (data.len() - 1) as f32,
                r.y + r.h * if used { 1. - v } else { v },
            )
        };
        for i in 1..data.len() {
            let (x, y) = point(i - 1);
            let (u, v) = point(i);
            c.draw_line(x, y, u, v, color, 1.45);
        }
        let (x, y) = point(data.len() - 1);
        c.fill_circle(x, y, 2.2, color);
    }
}
impl PopoverHost {
    pub(crate) fn sample_quota(&mut self, snap: &AppSnapshot) {
        self.fx.sample(snap)
    }
    pub(super) fn layer_event(
        &mut self,
        e: &WindowEvent,
        snap: &AppSnapshot,
        actions: &mut Vec<AppAction>,
    ) -> bool {
        match *e {
            WindowEvent::PointerDown {
                x,
                y,
                button: MouseButton::Left,
                ..
            } => {
                let target = self
                    .fx
                    .zones
                    .iter()
                    .rev()
                    .find(|(r, _)| r.contains(x, y))
                    .map(|(_, t)| t.clone());
                match target {
                    Some(Tap::Group(name)) => {
                        if !self.fx.expanded.remove(&name) {
                            self.fx.expanded.insert(name);
                        }
                        self.fx.zones.clear();
                        self.hits.clear();
                    }
                    Some(Tap::Message(id)) => {
                        self.fx.returning = None;
                        self.fx.drag = Some((id, x, 0.));
                        self.win.set_capture();
                    }
                    Some(Tap::Context(page)) => {
                        self.fx.menu_page = page;
                        self.fx.started = Some(Instant::now());
                        self.clear_targets();
                    }
                    Some(Tap::Quota(step)) => {
                        self.fx.quota_page =
                            self.fx.quota_page.saturating_add_signed(step as isize);
                        self.fx.started = Some(Instant::now());
                    }
                    None => return false,
                }
            }
            WindowEvent::PointerMove { x, .. } if self.fx.drag.is_some() => {
                let (_, start, dx) = self.fx.drag.as_mut().unwrap();
                *dx = (x - *start).clamp(-384., 384.);
            }
            WindowEvent::PointerUp {
                x,
                button: MouseButton::Left,
                ..
            } if self.fx.drag.is_some() => {
                let (id, start, _) = self.fx.drag.take().unwrap();
                self.win.release_capture();
                let dx = x - start;
                if dismiss(
                    dx,
                    (self.win.width as f32 / self.fx.k.max(0.05) - 40.).max(0.),
                ) {
                    if snap.notifications.iter().any(|n| n.id == id) {
                        actions.push(AppAction::NotifDismiss(id));
                    }
                    self.clear_targets();
                } else {
                    self.fx.returning = Some((id, dx, Instant::now()));
                }
            }
            WindowEvent::CaptureLost | WindowEvent::Deactivated | WindowEvent::DisplayChanged => {
                if self.fx.drag.take().is_some() {
                    self.win.release_capture();
                    self.dirty = true;
                }
                return false;
            }
            WindowEvent::Wheel { .. } if self.fx.drag.is_some() => return true,
            WindowEvent::KeyDown { vk: 27 } if self.fx.menu_page != 0 => {
                self.fx.menu_page -= 1;
                self.fx.started = Some(Instant::now());
                self.clear_targets();
            }
            WindowEvent::KeyDown { vk: 27 } if self.wifi_prompt.is_some() => {
                self.wifi_password.clear();
                self.wifi_prompt = None;
            }
            _ => return false,
        }
        self.dirty = true;
        true
    }
    pub(super) fn clear_targets(&mut self) {
        self.hits.clear();
        self.right_hits.clear();
        self.power_confirm_hits.clear();
        self.vol_slider = None;
        self.bri_slider = None;
        self.app_sliders.clear();
        self.fx.zones.clear();
    }
}
pub(super) fn inbox(
    c: &GlassCanvas<'_>,
    fx: &mut Motion,
    items: &[macdesk_core::state::NotificationItem],
    view: RectF,
    scroll: f32,
    hover: Option<(f32, f32)>,
    theme: &Theme,
    hits: &mut Vec<Hit>,
) -> f32 {
    let mut groups: Vec<(&str, Vec<_>)> = Vec::new();
    for n in items {
        if let Some((_, list)) = groups.iter_mut().find(|(app, _)| *app == n.app_name) {
            list.push(n)
        } else {
            groups.push((&n.app_name, vec![n]))
        }
    }
    let mut rows = Vec::new();
    for (app, list) in groups {
        let len = list.len();
        let expanded = fx.expanded.contains(app);
        for (i, n) in list
            .into_iter()
            .enumerate()
            .take(if expanded { len } else { 1 })
        {
            rows.push((n, if i == 0 { len } else { 1 }, expanded));
        }
    }
    let max = (rows.len() as f32 * 76. - view.h).max(0.);
    c.push_clip(view);
    for (idx, (n, count, expanded)) in rows.into_iter().enumerate() {
        let y = view.y + idx as f32 * 76. - scroll.clamp(0., max) + 1.;
        if y > view.bottom() || y + 72. <= view.y {
            continue;
        }
        let dx = fx.offset(n.id);
        let row = RectF::new(view.x + 1. + dx, y, view.w - 2., 65.);
        let clip = |r: RectF| {
            let x = r.x.max(view.x);
            let y = r.y.max(view.y);
            RectF::new(
                x,
                y,
                (r.right().min(view.right()) - x).max(0.),
                (r.bottom().min(view.bottom()) - y).max(0.),
            )
        };
        if dx.abs() > 2. {
            let bg = RectF::new(view.x, y, view.w, 65.);
            c.fill_rounded_rect(
                bg,
                14.,
                theme.danger.with_alpha((dx.abs() / 95.).clamp(0.1, 0.96)),
            );
            let txt = if dismiss(dx, view.w) {
                "松开清除"
            } else {
                "滑动清除"
            };
            c.draw_text(
                txt,
                bg.inset(13., 0.),
                12.,
                TextWeight::SemiBold,
                theme.text,
                if dx > 0. {
                    TextAlign::Left
                } else {
                    TextAlign::Right
                },
            );
        }
        if count > 1 && !expanded {
            for j in [2., 1.] {
                c.fill_rounded_rect(
                    RectF::new(row.x + 9. * j, row.y + j * 3.5, row.w - 18. * j, row.h),
                    13.,
                    theme.text.with_alpha(0.09),
                );
            }
        }
        c.fill_rounded_rect(
            row,
            14.,
            if hover.is_some_and(|(a, b)| row.contains(a, b)) {
                theme.surface_card_hover
            } else {
                theme.surface_card
            },
        );
        c.draw_text_ex(
            &n.app_name,
            RectF::new(row.x + 12., y + 5., row.w - 128., 17.),
            11.5,
            TextWeight::SemiBold,
            theme.accent,
            TextAlign::Left,
            false,
            true,
        );
        for (text, top, weight, ink) in [
            (&n.title, 22., TextWeight::SemiBold, theme.text),
            (&n.body, 41., TextWeight::Normal, theme.text_muted),
        ] {
            c.draw_text_ex(
                text,
                RectF::new(row.x + 12., y + top, row.w - 26., 18.),
                12.,
                weight,
                ink,
                TextAlign::Left,
                false,
                true,
            );
        }
        let close = RectF::new(row.right() - 27., y + 1., 25., 24.);
        c.draw_text(
            "×",
            close,
            16.,
            TextWeight::Normal,
            theme.text_muted,
            TextAlign::Center,
        );
        hits.push(Hit {
            rect: clip(close),
            action: AppAction::NotifDismiss(n.id),
        });
        fx.zones.push((
            clip(RectF::new(row.x, y + 24., row.w, 41.)),
            Tap::Message(n.id),
        ));
        if count > 1 {
            let toggle = RectF::new(close.x - 75., y + 3., 70., 19.);
            c.fill_rounded_rect(toggle, 9.5, theme.accent.with_alpha(0.13));
            let s = if expanded {
                "收起".into()
            } else {
                format!("展开 {count} 条")
            };
            c.draw_text(
                &s,
                toggle,
                11.5,
                TextWeight::SemiBold,
                theme.accent,
                TextAlign::Center,
            );
            fx.zones.push((
                clip(RectF::new(row.x, y, row.w - 27., 23.)),
                Tap::Group(n.app_name.clone()),
            ));
        }
    }
    c.pop_clip();
    max
}
pub(super) fn motion(t: Option<Instant>, ms: f32, calm: bool) -> f32 {
    if calm {
        return 1.;
    }
    t.map_or(1., |at| enter(at.elapsed().as_secs_f32() * 1000. / ms))
}

pub(super) fn welcome(c: &GlassCanvas<'_>, r: RectF, cfg: &MacDeskConfig, theme: &Theme, t: f32) {
    let a = theme.accent;
    c.fill_gradient_rounded_rect(
        r,
        12.,
        a.lerp(theme.purple, 0.55),
        a.lerp(theme.success, 0.33),
    );
    let milk = Color::rgba(1., 1., 1., 0.79);
    c.fill_rounded_rect(RectF::new(r.x + 6., r.y + 4., r.w - 12., 10.), 5., milk);
    c.fill_rounded_rect(
        RectF::new(r.cx() - 23., r.y + 4., 46., 10.),
        5.,
        Color::rgb_u8(18, 19, 31, 1.),
    );
    c.fill_rounded_rect(
        RectF::new(r.x + 10., r.y + 19., 53., 36.),
        8.,
        milk.with_alpha(0.35),
    );
    c.draw_text(
        "21°",
        RectF::new(r.x + 12., r.y + 20., 49., 34.),
        19.,
        TextWeight::SemiBold,
        milk,
        TextAlign::Center,
    );
    let y = r.bottom()
        - if cfg.taskbar.mode == "normal" {
            31.
        } else {
            24.
        }
        + (1. - t) * 4.;
    c.fill_rounded_rect(
        RectF::new(r.cx() - 68., y, 136., 20.),
        8.,
        milk.with_alpha(0.45),
    );
    let colors = [
        a,
        theme.success,
        theme.danger,
        theme.purple,
        theme.warn,
        theme.text,
        a,
    ];
    for (i, col) in colors.into_iter().enumerate() {
        c.fill_rounded_rect(
            RectF::new(r.cx() - 60. + i as f32 * 18., y + 3., 14., 14.),
            4.,
            col,
        );
    }
    if cfg.taskbar.mode != "hidden" {
        let dh = if cfg.taskbar.mode == "normal" { 7. } else { 2. };
        c.fill_rounded_rect(
            RectF::new(r.x + 10., r.bottom() - dh, r.w - 20., dh),
            dh * 0.5,
            milk,
        );
    }
}

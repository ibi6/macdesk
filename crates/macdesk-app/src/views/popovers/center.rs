//! Compact Control Center. Back/More never creates a second HWND.
//! The original full panel remains available, including taskbar policy and app sessions.
use super::*;
use crate::views::media_controls::{draw_media_tile, draw_transport};
use std::f32::consts::PI;
#[derive(Copy, Clone, Default, Eq, PartialEq)]
pub(super) enum Page {
    #[default]
    Home,
    Networks,
    Audio,
    More,
}
#[derive(Default)]
pub(super) struct Center {
    pub(super) page: Page,
    pub(super) links: Vec<(RectF, Page)>,
    pub(super) busy: bool,
    pub(super) k: f32,
    pub(super) dx: f32,
    pub(super) dy: f32,
    since: Option<Instant>,
    pivot: (f32, f32),
    pub(super) art: Option<Instant>,
    pub(super) tap: Option<(Instant, f32, f32)>,
}
impl Center {
    pub(super) fn enter(&mut self, page: Page, pivot: (f32, f32)) {
        self.links.clear();
        self.page = page;
        self.since = Some(Instant::now());
        self.pivot = pivot;
        self.tap = None;
    }
    pub(super) fn begin(&mut self, w: i32, h: i32, fit: f32, reduced: bool) {
        self.links.clear();
        let t = if reduced {
            1.
        } else {
            self.since
                .map_or(1., |a| (a.elapsed().as_secs_f32() / 0.245).min(1.))
        };
        let a = t - 1.;
        self.k = fit * (1. + 0.098 * (a * a * (2.25 * a + 1.25)));
        self.dx = (fit - self.k) * w as f32 * self.pivot.0;
        self.dy = (fit - self.k) * h as f32 * self.pivot.1;
        self.busy = !reduced
            && (t < 1.
                || self.art.is_some_and(|i| i.elapsed().as_millis() < 360)
                || self
                    .tap
                    .is_some_and(|(i, _, _)| i.elapsed().as_millis() < 198));
    }
    pub(super) fn input(&self, ev: &mut WindowEvent) {
        if self.k <= 0. {
            return;
        }
        match ev {
            WindowEvent::PointerDown { x, y, .. }
            | WindowEvent::PointerMove { x, y }
            | WindowEvent::PointerUp { x, y, .. }
            | WindowEvent::Wheel { x, y, .. }
            | WindowEvent::DoubleClick { x, y } => {
                *x = (*x - self.dx) / self.k;
                *y = (*y - self.dy) / self.k;
            }
            _ => {}
        }
    }
}
impl PopoverHost {
    pub(crate) fn cover_changed(&mut self) {
        self.center.art = Some(Instant::now());
        if matches!(self.active, ActivePopover::ControlCenter { .. }) {
            self.dirty = true;
        }
    }
    pub(super) fn center_event(&mut self, ev: &WindowEvent, actions: &mut Vec<AppAction>) -> bool {
        let (page, pivot) = match *ev {
            WindowEvent::PointerDown {
                x,
                y,
                button: MouseButton::Left,
                ..
            } => {
                self.center.tap = Some((Instant::now(), x, y));
                self.dirty = true;
                let Some((_, next)) = self.center.links.iter().find(|(r, _)| r.contains(x, y))
                else {
                    return false;
                };
                (*next, ((x / 376.).clamp(0., 1.), (y / 566.).clamp(0., 1.)))
            }
            WindowEvent::KeyDown { vk: 27 } if self.wifi_prompt.is_some() => {
                self.wifi_prompt = None;
                self.wifi_password.clear();
                self.dirty = true;
                return true;
            }
            WindowEvent::KeyDown { vk: 27 } if self.center.page != Page::Home => {
                (Page::Home, (0.5, 0.1))
            }
            _ => return false,
        };
        self.center.enter(page, pivot);
        self.wifi_prompt = None;
        self.wifi_password.clear();
        self.vol_slider = None;
        self.bri_slider = None;
        self.app_sliders.clear();
        self.hits.clear();
        if page == Page::Networks {
            actions.push(AppAction::ScanWifi);
        }
        self.dirty = true;
        true
    }
}

fn glyph(c: &GlassCanvas<'_>, x: f32, y: f32, id: usize, ink: Color) {
    let line =
        |x1: f32, y1: f32, x2: f32, y2: f32| c.draw_line(x + x1, y + y1, x + x2, y + y2, ink, 1.55);
    match id {
        0 => {
            for rad in [5.5, 9., 12.5] {
                let mut p = None;
                for i in 0..=14 {
                    let a = (i as f32 / 14. - 0.5) * 1.59;
                    let pt = (rad * a.sin(), 6. - rad * a.cos());
                    if let Some((u, v)) = p {
                        line(u, v, pt.0, pt.1);
                    }
                    p = Some(pt);
                }
            }
            c.fill_circle(x, y + 6., 1.5, ink);
        }
        1 => {
            line(-5., -5., 5., 4.);
            line(5., 4., 0., 9.);
            line(0., 9., 0., -9.);
            line(0., -9., 5., -4.);
            line(5., -4., -5., 5.);
        }
        2 => {
            for r in [4., 7., 10.] {
                c.stroke_circle(x, y, r, ink, 1.05);
            }
            c.fill_circle(x, y, 1.8, ink);
        }
        3 => {
            c.draw_stage_glyph(RectF::new(x - 10., y - 10., 20., 20.), ink);
        }
        4 => {
            c.draw_symbol(macdesk_gfx::symbols::Symbol::Display,
                RectF::new(x - 11., y - 11., 22., 22.), ink);
        }
        5 => {
            c.stroke_circle(x, y, 8., ink, 1.5);
            for i in -6..=0 {
                let dy = (48. - (i * i) as f32).sqrt();
                line(i as f32, -dy, i as f32, dy);
            }
        }
        6 => {
            c.stroke_circle(x, y, 5., ink, 1.6);
            for i in 0..8 {
                let a = i as f32 * PI / 4.;
                line(a.cos() * 8., a.sin() * 8., a.cos() * 11., a.sin() * 11.);
            }
        }
        7 => {
            c.draw_crescent_moon(x, y, 7.8, ink);
        }
        _ => {
            c.stroke_circle(x, y, 8., ink, 1.5);
            c.stroke_circle(x, y, 4.8, ink, 1.25);
            line(-4., 9., 0., 3.);
            line(0., 3., 4., 9.);
        }
    }
}
fn label(c: &GlassCanvas<'_>, s: &str, r: RectF, size: f32, bold: bool, col: Color) {
    c.draw_text_ex(
        s,
        r,
        size,
        if bold {
            TextWeight::SemiBold
        } else {
            TextWeight::Normal
        },
        col,
        TextAlign::Left,
        false,
        true,
    );
}
fn card(c: &GlassCanvas<'_>, r: RectF, radius: f32, hover: Option<(f32, f32)>, t: &Theme) {
    let hovered = hover.is_some_and(|(x, y)| r.contains(x, y));
    let (top, bot) = if t.dark {
        (Color::rgb_u8(61, 65, 72, 0.94), Color::rgb_u8(50, 54, 60, 0.96))
    } else {
        (Color::rgb_u8(224, 226, 228, 0.94), Color::rgb_u8(217, 220, 223, 0.96))
    };
    let lift = if hovered {
        Color::rgba(1.0, 1.0, 1.0, 1.0)
    } else {
        top
    };
    c.fill_gradient_rounded_rect(
        r, radius,
        top.lerp(lift, if hovered { 0.035 } else { 0.0 }),
        bot.lerp(lift, if hovered { 0.035 } else { 0.0 }),
    );
    c.stroke_rounded_rect(
        r.inset(0.5, 0.5),
        radius,
        if t.dark { Color::rgba(1.0, 1.0, 1.0, 0.10) }
        else { Color::rgba(0.0, 0.0, 0.0, 0.065) },
        0.8,
    );
}
pub(super) fn draw(
    c: &GlassCanvas<'_>,
    gpu: &GpuDevice,
    cc: &mut Center,
    cfg: &MacDeskConfig,
    snap: &AppSnapshot,
    t: &Theme,
    hover: Option<(f32, f32)>,
    hits: &mut Vec<Hit>,
    volume: &mut Option<RectF>,
    brightness: &mut Option<RectF>,
    drag: Option<&DragSlider>,
    value: Option<u8>,
    prompt: Option<&str>,
    characters: usize,
) {
    let accent = Color::rgb_u8(16, 131, 255, 1.);
    let white = Color::rgba(1., 1., 1., 1.);
    let calm = cfg.island.appearance.reduced_motion;
    let pulse = |r: RectF| {
        if !calm
            && let Some((at, x, y)) = cc.tap
            && r.contains(x, y)
        {
            (PI * (at.elapsed().as_secs_f32() / 0.19).min(1.)).sin()
        } else {
            0.
        }
    };
    if cc.page != Page::Home {
        let back = RectF::new(20., 20., 73., 30.);
        draw_pill_button(
            c,
            back,
            "‹  返回",
            false,
            hover.is_some_and(|p| back.contains(p.0, p.1)),
            t,
        );
        cc.links.push((back, Page::Home));
        let net = cc.page == Page::Networks;
        let title = if net { "Wi-Fi" } else { "声音输出" };
        c.draw_text(
            title,
            RectF::new(100., 19., 176., 32.),
            15.,
            TextWeight::SemiBold,
            t.text,
            TextAlign::Center,
        );
        let tag = RectF::new(285., 20., 70., 30.);
        draw_pill_button(
            c,
            tag,
            if net { "扫描" } else { "设置" },
            false,
            hover.is_some_and(|p| tag.contains(p.0, p.1)),
            t,
        );
        hits.push(Hit {
            rect: tag,
            action: if net {
                AppAction::ScanWifi
            } else {
                AppAction::LaunchPath("ms-settings:sound".into())
            },
        });
        if net {
            let line = if !snap.wifi.error.is_empty() {
                &snap.wifi.error
            } else if snap.wifi.networks.is_empty() {
                "暂无无线网络，可重新扫描"
            } else {
                "选择网络进行连接或断开"
            };
            label(
                c,
                line,
                RectF::new(24., 59., 328., 19.),
                12.,
                false,
                t.text_muted,
            );
            for (i, n) in snap.wifi.networks.iter().take(7).enumerate() {
                let r = RectF::new(19., 87. + i as f32 * 52., 338., 46.);
                card(c, r, 15., hover, t);
                glyph(
                    c,
                    r.x + 21.,
                    r.cy(),
                    0,
                    if n.connected { accent } else { t.text },
                );
                label(
                    c,
                    &n.ssid,
                    RectF::new(r.x + 42., r.y + 5., r.w - 117., 19.),
                    12.4,
                    true,
                    t.text,
                );
                label(
                    c,
                    if n.connected {
                        "已连接 · 点击断开"
                    } else if n.saved {
                        "已保存"
                    } else if n.secured {
                        "安全网络"
                    } else {
                        "开放网络"
                    },
                    RectF::new(r.x + 42., r.y + 24., 190., 17.),
                    11.5,
                    false,
                    t.text_muted,
                );
                c.draw_text(
                    &format!("{}%", n.signal),
                    RectF::new(r.right() - 65., r.y, 51., 46.),
                    12.,
                    TextWeight::Medium,
                    if n.connected { accent } else { t.text_muted },
                    TextAlign::Right,
                );
                hits.push(Hit {
                    rect: r,
                    action: if n.connected {
                        AppAction::DisconnectWifi
                    } else {
                        AppAction::ConnectWifi {
                            ssid: n.ssid.clone(),
                            password: String::new(),
                        }
                    },
                });
            }
            if let Some(ssid) = prompt {
                label(
                    c,
                    &format!("连接 {ssid} · 输入密码后按 Enter"),
                    RectF::new(24., 452., 330., 21.),
                    12.,
                    true,
                    t.text,
                );
                label(
                    c,
                    &"•".repeat(characters.min(32)),
                    RectF::new(24., 475., 326., 20.),
                    13.,
                    true,
                    accent,
                );
            }
            let r = RectF::new(19., 510., 338., 34.);
            draw_pill_button(
                c,
                r,
                "打开 Windows 网络设置",
                false,
                hover.is_some_and(|p| r.contains(p.0, p.1)),
                t,
            );
            hits.push(Hit {
                rect: r,
                action: AppAction::LaunchPath("ms-settings:network-wifi".into()),
            });
        } else {
            if snap.audio.devices.is_empty() {
                label(
                    c,
                    "未检测到输出设备",
                    RectF::new(25., 94., 310., 30.),
                    13.,
                    false,
                    t.text_muted,
                );
            }
            for (i, d) in snap.audio.devices.iter().take(8).enumerate() {
                let r = RectF::new(19., 68. + i as f32 * 54., 338., 48.);
                card(c, r, 15., hover, t);
                glyph(
                    c,
                    r.x + 24.,
                    r.cy(),
                    8,
                    if d.is_default { accent } else { t.text_muted },
                );
                label(
                    c,
                    &d.name,
                    RectF::new(r.x + 46., r.y, r.w - 90., r.h),
                    12.4,
                    true,
                    t.text,
                );
                if d.is_default {
                    c.draw_text(
                        "✓",
                        RectF::new(r.right() - 39., r.y, 30., r.h),
                        15.,
                        TextWeight::Bold,
                        accent,
                        TextAlign::Center,
                    );
                }
                hits.push(Hit {
                    rect: r,
                    action: AppAction::SetAudioDevice(d.id.clone()),
                });
            }
            let r = RectF::new(19., 510., 338., 34.);
            draw_pill_button(
                c,
                r,
                "独立应用混音器",
                false,
                hover.is_some_and(|p| r.contains(p.0, p.1)),
                t,
            );
            cc.links.push((r, Page::More));
        }
        return;
    }
    let connected = snap.wifi.networks.iter().find(|n| n.connected);
    let ssid = connected.map_or(
        if snap.wifi.radio_on {
            "未连接"
        } else {
            "网络设置"
        },
        |v| v.ssid.as_str(),
    );
    for (i, (name, sub)) in [
        ("Wi-Fi", ssid),
        ("蓝牙", "设备设置"),
        ("附近共享", "系统设置"),
    ]
    .iter()
    .enumerate()
    {
        let r = RectF::new(18., 18. + i as f32 * 79., 164., 68.);
        card(c, r, 34., hover, t);
        let on = i == 0 && connected.is_some();
        c.fill_circle(
            r.x + 26.,
            r.cy(),
            16. + pulse(r) * 2.,
            if on { accent } else { t.text.with_alpha(0.072) },
        );
        glyph(
            c,
            r.x + 26.,
            r.cy(),
            i,
            if on { white } else { t.text_muted },
        );
        label(
            c,
            name,
            RectF::new(r.x + 49., r.y + 12., 103., 21.),
            13.6,
            true,
            t.text,
        );
        label(
            c,
            sub,
            RectF::new(r.x + 49., r.y + 34., 103., 19.),
            12.,
            false,
            t.text_muted,
        );
        if i == 0 {
            cc.links.push((r, Page::Networks));
        } else {
            hits.push(Hit {
                rect: r,
                action: AppAction::LaunchPath(
                    if i == 1 {
                        "ms-settings:bluetooth"
                    } else {
                        "ms-settings:crossdevice"
                    }
                    .into(),
                ),
            });
        }
    }
    let m = RectF::new(194., 18., 164., 147.);
    card(c, m, 25., hover, t);
    let art = if snap.media.active {
        gpu.cached_icon_with_tint("cc:art")
    } else {
        None
    };
    let glow = art
        .as_ref()
        .and_then(|(_, a)| *a)
        .map_or(t.accent, |v| Color::rgb_u8(v[0], v[1], v[2], 1.));
    let age = if calm {
        1.
    } else {
        cc.art
            .map_or(1., |a| (a.elapsed().as_secs_f32() / 0.34).min(1.))
    };
    if art.is_some() {
        c.fill_gradient_rounded_rect(m, 25., glow.with_alpha(0.24 * age), glow.with_alpha(0.02));
    }
    let tile = RectF::new(m.x + 15., m.y + 13., 43., 43.);
    draw_media_tile(c, tile, t.text.with_alpha(0.065), t.text_muted);
    if let Some((b, _)) = art {
        c.draw_bitmap_rounded(&b, tile, 11., age);
    }
    if snap.media.playing {
        for i in 0..7 {
            let h = 4. + [5., 12., 20., 9., 17., 8., 4.][i] * (0.36 + 0.64 * age);
            c.fill_rounded_rect(
                RectF::new(m.right() - 59. + i as f32 * 6., tile.cy() - h / 2., 3., h),
                1.5,
                glow,
            );
        }
    }
    label(
        c,
        if snap.media.title.is_empty() {
            "未在播放"
        } else {
            &snap.media.title
        },
        RectF::new(m.x + 15., m.y + 61., 134., 21.),
        13.,
        true,
        t.text,
    );
    label(
        c,
        if !snap.media.artist.is_empty() {
            &snap.media.artist
        } else {
            &snap.media.app_name
        },
        RectF::new(m.x + 15., m.y + 81., 134., 18.),
        11.5,
        false,
        t.text_muted,
    );
    for (r, a) in draw_transport(
        c,
        m.cx(),
        m.y + 121.,
        30.,
        hover,
        snap.media.playing,
        t.text,
        t.text.with_alpha(0.10),
    ) {
        hits.push(Hit {
            rect: r,
            action: AppAction::MediaControl(a),
        });
    }
    for (i, (x, y, on, act)) in [
        (194., 176., false, AppAction::ToggleStageWall),
        (
            282.,
            176.,
            false,
            AppAction::LaunchPath("ms-settings:display".into()),
        ),
        (18., 255., t.dark, AppAction::ToggleDarkMode),
        (
            106.,
            255.,
            cfg.night_shift.enabled,
            AppAction::ToggleNightShift,
        ),
    ]
    .into_iter()
    .enumerate()
    {
        let r = RectF::new(x, y, 76., 68.);
        card(c, r, 34., hover, t);
        if on {
            c.fill_rounded_rect(
                r,
                34.,
                if i == 3 {
                    t.warn.with_alpha(0.24)
                } else {
                    t.accent.with_alpha(0.19)
                },
            );
        }
        glyph(
            c,
            r.cx(),
            r.cy() - 2. * pulse(r),
            3 + i,
            if on {
                if i == 3 { t.warn } else { t.accent }
            } else {
                t.text
            },
        );
        hits.push(Hit {
            rect: r,
            action: act,
        });
    }
    let dnd = RectF::new(194., 255., 164., 68.);
    card(c, dnd, 34., hover, t);
    let on = cfg.notifications.dnd;
    c.fill_circle(
        dnd.x + 26.,
        dnd.cy(),
        16. + pulse(dnd) * 2.,
        if on {
            Color::rgb_u8(93, 84, 216, 1.)
        } else {
            t.text.with_alpha(0.072)
        },
    );
    glyph(
        c,
        dnd.x + 26.,
        dnd.cy(),
        7,
        if on {
            white
        } else {
            t.text_muted
        },
    );
    label(
        c,
        "专注模式",
        RectF::new(dnd.x + 49., dnd.y + 12., 108., 20.),
        13.5,
        true,
        t.text,
    );
    label(
        c,
        if on {
            "勿扰已开启"
        } else {
            "勿扰已关闭"
        },
        RectF::new(dnd.x + 49., dnd.y + 34., 106., 19.),
        12.,
        false,
        t.text_muted,
    );
    hits.push(Hit {
        rect: dnd,
        action: AppAction::ToggleDnd,
    });
    for i in 0..2 {
        let screen = i == 0;
        let r = RectF::new(18., 335. + i as f32 * 84., 340., 73.);
        card(c, r, 22., hover, t);
        let moving = matches!(
            (screen, drag),
            (true, Some(DragSlider::Brightness)) | (false, Some(DragSlider::MasterVol))
        ) && (!screen || snap.stats.brightness >= 0);
        let mut v = if screen {
            snap.stats.brightness.clamp(0, 100) as u8
        } else {
            snap.audio.volume
        };
        if moving {
            v = value.unwrap_or(v);
        }
        let text = if screen {
            if snap.stats.brightness >= 0 {
                "显示器"
            } else {
                "显示器 · 不可调"
            }
        } else if snap.audio.muted {
            "声音 · 已静音"
        } else {
            "声音"
        };
        label(
            c,
            text,
            RectF::new(r.x + 15., r.y + 7., 183., 20.),
            12.5,
            true,
            t.text,
        );
        let val = if screen && snap.stats.brightness < 0 {
            "—".into()
        } else {
            format!("{v}%")
        };
        c.draw_text(
            &val,
            RectF::new(r.right() - 68., r.y + 7., 53., 20.),
            12.,
            TextWeight::SemiBold,
            if moving { accent } else { t.text_muted },
            TextAlign::Right,
        );
        let sr = RectF::new(r.x + 13., r.y + 33., r.w - 60., 26.);
        draw_mac_capsule_slider(
            c,
            sr,
            v as f32,
            if moving { Some(accent) } else { None },
            if screen {
                SliderGlyph::Sun
            } else if snap.audio.muted {
                SliderGlyph::SpeakerMuted
            } else {
                SliderGlyph::Speaker
            },
            t,
        );
        let button = RectF::new(r.right() - 40., sr.cy() - 17., 34., 34.);
        glyph(
            c,
            button.cx(),
            button.cy(),
            if screen { 6 } else { 8 },
            t.text_muted,
        );
        if screen {
            if snap.stats.brightness >= 0 {
                *brightness = Some(sr);
            }
            hits.push(Hit {
                rect: button,
                action: AppAction::LaunchPath("ms-settings:display".into()),
            });
        } else {
            *volume = Some(sr);
            cc.links.push((button, Page::Audio));
            hits.push(Hit {
                rect: RectF::new(r.x + 10., r.y + 3., 120., 22.),
                action: AppAction::ToggleMasterMute,
            });
        }
    }
    for (x, label) in [(22., "更多控制"), (199., "系统设置…")] {
        let r = RectF::new(x, 510., 155., 35.);
        draw_pill_button(
            c,
            r,
            label,
            false,
            hover.is_some_and(|(x, y)| r.contains(x, y)),
            t,
        );
        if x < 30. {
            cc.links.push((r, Page::More));
        } else {
            hits.push(Hit {
                rect: r,
                action: AppAction::LaunchSystemTool("settings"),
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use macdesk_core::state::{AudioAppSession, AudioDeviceInfo, WifiNetwork};
    use windows::Win32::Foundation::{LPARAM, WPARAM};
    use windows::Win32::UI::WindowsAndMessaging::{
        SendMessageW, WM_CHAR, WM_KEYDOWN, WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MOUSEWHEEL,
    };

    fn fixture() -> AppSnapshot {
        let mut snap = AppSnapshot::default();
        snap.audio.volume = 26;
        snap.stats.brightness = 59;
        snap.media.active = true;
        snap.media.title = "本地测试媒体".into();
        snap.audio.devices = (0..4)
            .map(|i| AudioDeviceInfo {
                id: format!("device-{i}"),
                name: format!("输出设备 {i} / Very long audio device name"),
                is_default: i == 0,
            })
            .collect();
        snap.audio.sessions = (0..3)
            .map(|i| AudioAppSession {
                key: format!("app-{i}"),
                name: format!("应用 {i}"),
                volume: 60,
                ..Default::default()
            })
            .collect();
        snap.wifi.available = true;
        snap.wifi.radio_on = true;
        snap.wifi.networks = (0..3)
            .map(|i| WifiNetwork {
                ssid: format!("Network {i}"),
                signal: 4,
                secured: true,
                connected: i == 0,
                saved: i == 0,
            })
            .collect();
        snap
    }

    fn click(
        host: &mut PopoverHost,
        r: RectF,
        snap: &AppSnapshot,
        logger: &macdesk_core::logger::Logger,
    ) -> Vec<AppAction> {
        let dpi = host.win.dpi_scale;
        let x = ((r.cx() * host.center.k + host.center.dx) * dpi).round() as isize;
        let y = ((r.cy() * host.center.k + host.center.dy) * dpi).round() as isize;
        unsafe {
            SendMessageW(
                host.win.hwnd(),
                WM_LBUTTONDOWN,
                Some(WPARAM(1)),
                Some(LPARAM(x | (y << 16))),
            );
            SendMessageW(
                host.win.hwnd(),
                WM_LBUTTONUP,
                None,
                Some(LPARAM(x | (y << 16))),
            );
        }
        let mut actions = Vec::new();
        host.handle_events(snap, &mut actions, logger);
        actions
    }

    #[test]
    fn brightness_unavailable_disables_slider_and_blocks_actions() -> anyhow::Result<()> {
        let gpu = GpuDevice::new_with_mode(macdesk_gfx::device::RendererMode::Warp)?;
        let cfg = MacDeskConfig::default();
        let mut snap = fixture();
        snap.stats.brightness = -1;
        let path = std::env::temp_dir().join(format!("macdesk-cc-unit-{}", std::process::id()));
        let logger = macdesk_core::logger::Logger::new(path, false);
        let mut host = PopoverHost::new(1280, 900)?;
        host.toggle(ActivePopover::ControlCenter { anchor_x: 1200.0 });
        for page in [Page::Home, Page::More] {
            host.center.enter(page, (0.5, 0.5));
            host.render(&gpu, &cfg, &snap, &Theme::LIGHT);
            assert!(host.bri_slider.is_none());
            // Clicking or scrolling where the display bar sits must never emit SetBrightness.
            let bar = RectF::new(180.0, if page == Page::Home { 380.0 } else { 300.0 }, 10.0, 10.0);
            let mut acts = click(&mut host, bar, &snap, &logger);
            assert!(!acts.iter().any(|a| matches!(a, AppAction::SetBrightness(_))));
            unsafe {
                SendMessageW(
                    host.win.hwnd(),
                    WM_MOUSEWHEEL,
                    Some(WPARAM((120isize as usize) << 16)),
                    Some(LPARAM((bar.cx() as isize) | ((bar.cy() as isize) << 16))),
                );
            }
            host.handle_events(&snap, &mut acts, &logger);
            assert!(!acts.iter().any(|a| matches!(a, AppAction::SetBrightness(_))));
        }
        host.close();
        Ok(())
    }

    #[test]
    #[ignore = "native WARP popovers and pointer events; run on an isolated desktop"]
    fn redesigned_control_center_pages_keep_controls_visible_and_actions_intact() -> anyhow::Result<()> {
        let gpu = GpuDevice::new_with_mode(macdesk_gfx::device::RendererMode::Warp)?;
        let mut cfg = MacDeskConfig::default();
        cfg.island.appearance.reduced_motion = true;
        let mut snap = fixture();
        let path = std::env::var_os("MACDESK_CC_QA_DIR")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|| {
                std::env::temp_dir().join(format!("macdesk-cc-{}", std::process::id()))
            });
        let logger = macdesk_core::logger::Logger::new(path, false);
        let mut host = PopoverHost::new(1280, 900)?;
        host.toggle(ActivePopover::ControlCenter { anchor_x: 1200.0 });
        for (width, height, dpi) in [
            (1280, 900, 1.0),
            (640, 480, 1.0),
            (320, 480, 1.0),
            (1280, 960, 2.0),
        ] {
            host.screen_w = width;
            host.screen_h = height;
            host.win.dpi_scale = dpi;
            for theme in [Theme::LIGHT, Theme::DARK] {
                for page in [Page::Home, Page::Networks, Page::Audio, Page::More] {
                    host.center.enter(page, (0.5, 0.5));
                    host.render(&gpu, &cfg, &snap, &theme);
                    let physical = host.win.screen_rect();
                    assert!(physical.left >= 0 && physical.right <= width);
                    assert!(physical.bottom <= height);
                    for r in host
                        .hits
                        .iter()
                        .map(|h| h.rect)
                        .chain(host.center.links.iter().map(|(r, _)| *r))
                    {
                        assert!(r.x >= 6.0 && r.right() <= 376.0 - 6.0);
                        assert!(r.y >= 6.0);
                    }
                }
            }
        }
        host.screen_w = 1280;
        host.screen_h = 900;
        host.win.dpi_scale = 1.0;
        host.center.enter(Page::Home, (0.5, 0.5));
        host.render(&gpu, &cfg, &snap, &Theme::LIGHT);
        assert!(host
            .hits
            .iter()
            .any(|h| matches!(&h.action, AppAction::LaunchPath(uri) if uri == "ms-settings:bluetooth")));
        assert!(host
            .hits
            .iter()
            .any(|h| matches!(&h.action, AppAction::LaunchPath(uri) if uri == "ms-settings:crossdevice")));
        let play = host
            .hits
            .iter()
            .find(|h| matches!(h.action, AppAction::MediaControl("toggle")))
            .unwrap()
            .rect;
        assert!(matches!(
            click(&mut host, play, &snap, &logger).as_slice(),
            [AppAction::MediaControl("toggle")]
        ));
        let toggle = host
            .hits
            .iter()
            .find(|h| matches!(h.action, AppAction::ToggleDarkMode))
            .unwrap()
            .rect;
        assert!(matches!(
            click(&mut host, toggle, &snap, &logger).as_slice(),
            [AppAction::ToggleDarkMode]
        ));
        let volume = host.vol_slider.unwrap();
        let at = RectF::new(
            volume.x + volume.h * 0.5 + (volume.w - volume.h) * 0.73 - 0.5,
            volume.cy() - 0.5,
            1.0,
            1.0,
        );
        assert!(matches!(
            click(&mut host, at, &snap, &logger).as_slice(),
            [AppAction::SetMasterVolume(v)] if v.abs_diff(73) <= 1
        ));
        // Navigate to More and test mixer mute, then Back to Home, then Networks and password entry
        let more_r = host
            .center
            .links
            .iter()
            .find(|(_, p)| *p == Page::More)
            .unwrap()
            .0;
        assert!(click(&mut host, more_r, &snap, &logger).is_empty());
        assert!(host.center.page == Page::More);
        host.render(&gpu, &cfg, &snap, &Theme::LIGHT);
        assert_eq!(host.app_sliders.len(), 3);
        let mute = host
            .hits
            .iter()
            .find(|h| matches!(&h.action, AppAction::ToggleAppMute { key, .. } if key == "app-0"))
            .unwrap()
            .rect;
        assert!(matches!(
            click(&mut host, mute, &snap, &logger).as_slice(),
            [AppAction::ToggleAppMute { muted: true, .. }]
        ));
        let back = host
            .center
            .links
            .iter()
            .find(|(_, p)| *p == Page::Home)
            .unwrap()
            .0;
        assert!(click(&mut host, back, &snap, &logger).is_empty());
        assert!(host.center.page == Page::Home);
        host.render(&gpu, &cfg, &snap, &Theme::LIGHT);
        let net_link = host
            .center
            .links
            .iter()
            .find(|(_, p)| *p == Page::Networks)
            .unwrap()
            .0;
        click(&mut host, net_link, &snap, &logger);
        assert!(host.center.page == Page::Networks);
        host.render(&gpu, &cfg, &snap, &Theme::LIGHT);
        let network = host
            .hits
            .iter()
            .find(|h| matches!(&h.action, AppAction::ConnectWifi { ssid, .. } if ssid == "Network 1"))
            .unwrap()
            .rect;
        assert!(click(&mut host, network, &snap, &logger).is_empty());
        assert_eq!(host.wifi_prompt.as_deref(), Some("Network 1"));
        host.render(&gpu, &cfg, &snap, &Theme::LIGHT);
        let mut actions = Vec::new();
        unsafe {
            for ch in "fixture-pass".chars() {
                SendMessageW(
                    host.win.hwnd(),
                    WM_CHAR,
                    Some(WPARAM(ch as usize)),
                    None,
                );
            }
            SendMessageW(host.win.hwnd(), WM_KEYDOWN, Some(WPARAM(13)), None);
        }
        host.handle_events(&snap, &mut actions, &logger);
        assert!(matches!(
            actions.as_slice(),
            [AppAction::ConnectWifi { ssid, password }] if ssid == "Network 1" && password == "fixture-pass"
        ));
        snap.stats.brightness = -1;
        host.center.enter(Page::Home, (0.5, 0.5));
        host.render(&gpu, &cfg, &snap, &Theme::LIGHT);
        assert!(host.bri_slider.is_none());
        host.close();
        assert!(host.center.links.is_empty() && host.wifi_password.is_empty());
        Ok(())
    }
}

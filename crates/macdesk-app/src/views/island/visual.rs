use super::*;
use std::sync::mpsc::{self, Receiver, SyncSender};
use windows::Win32::Media::Audio::{
    Endpoints::IAudioMeterInformation, IMMDeviceEnumerator, MMDeviceEnumerator, eMultimedia,
    eRender,
};
use windows::Win32::System::Com::{
    CLSCTX_ALL, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx, CoUninitialize,
};

/// One outstanding request at most. CoreAudio activation and reads stay off the UI thread.
/// No recording client or microphone is opened.
struct Meter {
    request: SyncSender<()>,
    samples: Receiver<f32>,
}

impl Meter {
    fn start() -> Option<Self> {
        let (request, rx) = mpsc::sync_channel(1);
        let (tx, samples) = mpsc::sync_channel(1);
        std::thread::Builder::new()
            .name("island-meter".into())
            .spawn(move || unsafe {
                if CoInitializeEx(None, COINIT_MULTITHREADED).is_err() {
                    return;
                }
                let open = || -> windows::core::Result<IAudioMeterInformation> {
                    let devices: IMMDeviceEnumerator =
                        CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
                    devices
                        .GetDefaultAudioEndpoint(eRender, eMultimedia)?
                        .Activate(CLSCTX_ALL, None)
                };
                if let Ok(meter) = open() {
                    while rx.recv_timeout(Duration::from_millis(850)).is_ok() {
                        let Ok(peak) = meter.GetPeakValue() else {
                            break;
                        };
                        let _ = tx.try_send(peak.clamp(0.0, 1.0));
                    }
                }
                CoUninitialize();
            })
            .ok()?;
        Some(Self { request, samples })
    }
}

#[derive(Default)]
pub(super) struct Motion {
    meter: Option<Meter>,
    retry: Option<Instant>,
    pub due: Option<Instant>,
    last: Option<Instant>,
    pub angle: f32,
    pub bars: [f32; 7],
    samples: [f32; 7],
    pub arrival: Option<Instant>,
    pub lyric_start: Option<Instant>,
    pub previous: String,
}

impl Motion {
    pub fn reset_output(&mut self) {
        self.meter = None;
        self.retry = None;
    }
    pub fn tick(&mut self, now: Instant, playing: bool, visible: bool) -> bool {
        let transient = visible
            && (self
                .arrival
                .is_some_and(|t| now.duration_since(t) < Duration::from_millis(360))
                || self
                    .lyric_start
                    .is_some_and(|t| now.duration_since(t) < Duration::from_millis(240)));
        if !visible || !playing {
            self.reset_output();
            self.bars = [0.; 7];
            self.samples = [0.; 7];
            self.last = None;
            if !transient {
                return self.due.take().is_some();
            }
        }
        if self.due.is_some_and(|t| t > now) {
            return false;
        }
        self.due = Some(now + Duration::from_millis(if transient { 16 } else { 40 }));
        if playing {
            let elapsed = self
                .last
                .replace(now)
                .map_or(0., |t| now.duration_since(t).as_secs_f32().min(0.12));
            self.angle = (self.angle + elapsed * 0.48) % std::f32::consts::TAU;
            if self.meter.is_none() && self.retry.is_none_or(|t| now >= t) {
                self.meter = Meter::start();
                self.retry = Some(now + Duration::from_secs(3));
            }
            if let Some(m) = &self.meter {
                if let Ok(value) = m.samples.try_recv() {
                    self.samples.rotate_left(1);
                    self.samples[6] = value.clamp(0., 1.).sqrt();
                    // Faster attack than release, independent of the actual polling interval.
                    for (v, &target) in self.bars.iter_mut().zip(&self.samples) {
                        let rate = if target > *v { 40. } else { 16. };
                        *v += (target - *v) * -(-elapsed.max(0.005) * rate).exp_m1();
                        if *v < 0.002 {
                            *v = 0.;
                        }
                    }
                }
                if matches!(
                    m.request.try_send(()),
                    Err(mpsc::TrySendError::Disconnected(_))
                ) {
                    self.meter = None;
                }
            }
        }
        true
    }
}

pub(super) fn waveform(
    c: &GlassCanvas<'_>,
    cx: f32,
    cy: f32,
    bars: &[f32; 7],
    accent: Color,
    scale: f32,
) {
    for (i, level) in bars.iter().enumerate() {
        let dx = i as f32 - 3.;
        let h = (3. + level * (18. - dx.abs() * 2.)) * scale;
        c.fill_rounded_rect(
            RectF::new(cx + (dx * 4. - 1.2) * scale, cy - h * 0.5, 2.4 * scale, h),
            1.2 * scale,
            accent,
        );
    }
}

pub(super) fn headphones(c: &GlassCanvas<'_>, icon: RectF, ink: Color) {
    let (x, y, r) = (icon.cx(), icon.cy(), icon.w * 0.34);
    c.push_clip(RectF::new(icon.x, icon.y, icon.w, icon.h * 0.55));
    c.stroke_circle(x, y, r, ink, 2.);
    c.pop_clip();
    for dx in [-1., 1.] {
        c.fill_rounded_rect(
            RectF::new(x + dx * (r - 1.5) - 2.5, y - 1., 5., r * 0.95),
            2.2,
            ink,
        );
    }
}

pub(super) fn phase(start: Option<Instant>, seconds: f32) -> f32 {
    start.map_or(1., |s| {
        1. - (1. - s.elapsed().as_secs_f32() / seconds)
            .clamp(0., 1.)
            .powi(3)
    })
}

#[cfg(test)]
pub(crate) fn capture(c: &GlassCanvas<'_>) {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use windows::Win32::Graphics::Direct2D::*;
    static FRAME: AtomicUsize = AtomicUsize::new(0);
    let Some(dir) = std::env::var_os("MACDESK_ISLAND_FRAMES") else {
        return;
    };
    let idx = FRAME.fetch_add(1, Ordering::Relaxed);
    unsafe {
        let size = c.ctx.GetPixelSize();
        let props = D2D1_BITMAP_PROPERTIES1 {
            pixelFormat: c.ctx.GetPixelFormat(),
            dpiX: 96.,
            dpiY: 96.,
            bitmapOptions: D2D1_BITMAP_OPTIONS_CPU_READ | D2D1_BITMAP_OPTIONS_CANNOT_DRAW,
            ..Default::default()
        };
        let staging = c.ctx.CreateBitmap(size, None, 0, &props).unwrap();
        c.ctx.Flush(None, None).unwrap();
        staging.CopyFromRenderTarget(None, c.ctx, None).unwrap();
        let map = staging.Map(D2D1_MAP_OPTIONS_READ).unwrap();
        let pixels = std::slice::from_raw_parts(map.bits, (map.pitch * size.height) as usize);
        let mut data = Vec::new();
        for row in pixels.chunks_exact(map.pitch as usize) {
            data.extend_from_slice(&row[..size.width as usize * 4]);
        }
        staging.Unmap().unwrap();
        assert!(data.chunks_exact(4).any(|p| p[3] > 200));
        std::fs::write(
            Path::new(&dir).join(format!("{idx}-{}-{}.bgra", size.width, size.height)),
            data,
        )
        .unwrap();
    }
}

/// Retain the DirectWrite positions for the current line, including surrogate pairs.
/// A moving clip leaves the shaping and kerning unchanged during each syllable.
#[derive(Default)]
pub(super) struct LyricLayout {
    text: String,
    size: f32,
    bounds: Vec<f32>,
    from: f32,
    to: f32,
    start: Option<Instant>,
    line_start: Option<Instant>,
}
impl LyricLayout {
    /// Karaoke-highlighted single line with an explicit type size and alignment.
    #[allow(clippy::too_many_arguments)]
    pub fn draw_aligned(
        &mut self,
        c: &GlassCanvas<'_>,
        text: &str,
        r: RectF,
        units: Option<usize>,
        playing: bool,
        accent: Color,
        size: f32,
        align: TextAlign,
    ) {
        let white = Color::rgba(0.98, 0.98, 1., 0.98);
        let draw = |rect, color| {
            c.draw_text_ex(
                text,
                rect,
                size,
                TextWeight::Medium,
                color,
                align,
                false,
                true,
            )
        };
        if text.len() > 1024 {
            draw(r, white);
            return;
        }
        if self.text != text || self.size != size {
            self.text.clear();
            self.text.push_str(text);
            self.size = size;
            self.bounds = c.text_boundaries(
                text,
                RectF::new(0., 0., 16384., size * 1.6),
                size,
                TextWeight::Medium,
                false,
                true,
            );
            self.from = 0.;
            self.to = 0.;
            self.line_start = Some(Instant::now());
        }
        let width = self.bounds.last().copied().unwrap_or_default();
        if width < 1.0 {
            draw(r, white);
            return;
        }
        let target = units
            .and_then(|n| self.bounds.get(n))
            .copied()
            .unwrap_or(0.);
        if target != self.to {
            self.from = self.to;
            self.to = target;
            self.start = (playing && target > self.from).then(Instant::now);
        }
        let end = if playing {
            self.from + (self.to - self.from) * phase(self.start, 0.19)
        } else {
            self.to
        };
        let overflow = (width - r.w).max(0.);
        let pan = if units.is_some() {
            (end - r.w * 0.68).clamp(0., overflow)
        } else if playing {
            self.line_start.map_or(0., |t| {
                ((t.elapsed().as_secs_f32() - 0.5) * 47.).clamp(0., overflow)
            })
        } else {
            0.
        };
        let aligned_x = match align {
            TextAlign::Left => r.x,
            TextAlign::Right => r.right() - width,
            TextAlign::Center => r.cx() - width * 0.5,
        };
        let x = if overflow == 0. { aligned_x } else { r.x - pan };
        let rect = RectF::new(x - 2., r.y, width + 4., r.h);
        c.push_clip(r);
        draw(
            rect,
            if units.is_some() {
                Color::rgb_u8(218, 222, 234, 0.89)
            } else {
                white
            },
        );
        if end > 0. {
            c.push_clip(RectF::new(x, r.y, end, r.h));
            draw(rect, accent);
            c.pop_clip();
            let fade = phase(self.start, 0.19);
            if playing && fade < 1.0 {
                c.push_clip(RectF::new(x + (end - 9.).max(0.), r.y, end.min(9.), r.h));
                draw(rect, accent.lerp(white, (1. - fade) * 0.86));
                c.pop_clip();
            }
        }
        c.pop_clip();
    }
}

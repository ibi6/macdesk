//! All pointer coordinates are local logical pixels. No shell actions or icon
//! extraction are performed by this sample. Use only cached pinned bitmaps.
use super::{GlassCanvas, GpuDevice, MacDeskConfig, RectF, Theme, paint, sample::Sample};
use macdesk_core::dock_metrics::effective_dock_hover_style;

#[derive(Default)]
pub(crate) struct Tuning {
    sample: Sample,
    boxes: Vec<RectF>,
}
impl Tuning {
    pub(crate) fn stop(&mut self) {
        self.sample.stop();
        self.boxes.clear();
    }
    pub(crate) fn advance(&mut self, x: Option<f32>, speed: f32, dt: f32) -> bool {
        self.sample.advance(x, speed, dt)
    }
    pub(crate) fn press(&mut self, x: f32, y: f32) {
        if let Some(i) = self
            .boxes
            .iter()
            .position(|b| b.inset(-2., -3.).contains(x, y))
        {
            self.sample.press(i);
        }
    }
    pub(crate) fn draw(
        &mut self,
        c: &GlassCanvas<'_>,
        gpu: &GpuDevice,
        cfg: &MacDeskConfig,
        r: RectF,
        t: &Theme,
    ) {
        let d = &cfg.dock;
        let mut available = cfg
            .pins
            .iter()
            .filter_map(|pin| gpu.cached_icon_with_tint(&pin.path));
        let pinned: [Option<_>; 5] = std::array::from_fn(|_| available.next());
        let count = pinned.iter().flatten().count();
        let n = 5 + count;
        let div = n - 3;
        let row = self.sample.arrange(
            r.w,
            n,
            [Some(div), None],
            d.icon_size.clamp(28., 72.),
            d.icon_gap.clamp(2., 16.),
            d.magnify_size,
            d.magnify_range,
            effective_dock_hover_style(d),
        );
        let y = r.bottom() - d.bottom_offset.clamp(0., 20.) - 8.;
        let mut x = r.x + row.start;
        let h = row.base + 18.;
        let shelf = RectF::new(x - 14., y - h, row.width + 28., h);
        let rad = (h * 0.35).clamp(13., 28.);
        c.push_clip(r);
        c.fill_gradient_rounded_rect(
            shelf,
            rad,
            t.glass_bg_strong.with_alpha(0.76),
            t.glass_bg.with_alpha(0.68),
        );
        paint::rim(c, shelf, rad, t);
        self.boxes.clear();
        let win = cfg.icon_style == "win11";
        for (i, &(size, lift)) in self.sample.points.iter().enumerate() {
            if i == div {
                paint::divider(c, shelf, x + (14. - row.gap) * 0.5, t);
                x += 14.;
            }
            let b = RectF::new(x, y - 10. - size - lift, size, size);
            self.boxes.push(b);
            let id = if i < 2 {
                i
            } else if i >= div {
                i - div + 2
            } else {
                5
            };
            let item = if id == 5 {
                pinned[i - 2].as_ref()
            } else {
                None
            };
            let tint = paint::accent(item.and_then(|pair| pair.1), t);
            let active = i == n / 2;
            paint::light(
                c,
                shelf,
                b,
                tint,
                active,
                (lift / 10.).min(row.strength),
                t.dark,
            );
            if let Some((bitmap, _)) = item {
                c.draw_bitmap(bitmap, b.inset(1., 1.), 1.);
            } else {
                let key = if win {
                    [
                        "win11:explorer",
                        "",
                        "win11:downloads",
                        "win11:trash_empty",
                        "win11:settings",
                    ][id]
                } else {
                    [
                        "sys:finder",
                        "sys:launchpad",
                        "sys:downloads",
                        "sys:trash_empty",
                        "sys:settings",
                    ][id]
                };
                let texture = (!key.is_empty())
                    .then(|| gpu.get_cached_bitmap(key))
                    .flatten();
                if let Some(bitmap) = texture {
                    c.draw_bitmap(&bitmap, b, 1.);
                } else {
                    match id {
                        0 => c.draw_finder_icon(b),
                        1 if win => c.draw_win11_start_icon(b),
                        1 => paint::launcher(c, b),
                        2 => paint::downloads(c, b),
                        3 => c.draw_trash_icon(b, false),
                        _ => paint::settings(c, b),
                    }
                }
            }
            if active || i == 0 {
                paint::status(c, shelf, b, tint, active, t);
            }
            x += size + row.gap;
        }
        c.pop_clip();
    }
}

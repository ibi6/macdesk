use crate::device::{GpuDevice, TextAlign, TextWeight};
use crate::theme::{Color, Theme};
use windows::Win32::Graphics::Direct2D::Common::{
    D2D1_COLOR_F, D2D1_FIGURE_BEGIN_HOLLOW, D2D1_FIGURE_END_OPEN, D2D1_GRADIENT_STOP, D2D_RECT_F,
    D2D_SIZE_F,
};
use windows::Win32::Graphics::Direct2D::{
    ID2D1Bitmap1, ID2D1DeviceContext, ID2D1Factory, ID2D1RenderTarget, ID2D1SolidColorBrush,
    D2D1_ARC_SEGMENT, D2D1_ARC_SIZE_LARGE, D2D1_ARC_SIZE_SMALL, D2D1_CAP_STYLE_ROUND,
    D2D1_DRAW_TEXT_OPTIONS_CLIP, D2D1_ELLIPSE, D2D1_EXTEND_MODE_CLAMP, D2D1_GAMMA_2_2,
    D2D1_INTERPOLATION_MODE_HIGH_QUALITY_CUBIC, D2D1_LINEAR_GRADIENT_BRUSH_PROPERTIES,
    D2D1_ROUNDED_RECT, D2D1_STROKE_STYLE_PROPERTIES, D2D1_SWEEP_DIRECTION_CLOCKWISE,
};
use windows_numerics::Vector2;

#[derive(Debug, Clone, Copy, Default)]
pub struct RectF {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

impl RectF {
    pub const fn new(x: f32, y: f32, w: f32, h: f32) -> Self {
        Self { x, y, w, h }
    }

    pub fn right(self) -> f32 {
        self.x + self.w
    }

    pub fn bottom(self) -> f32 {
        self.y + self.h
    }

    pub fn cx(self) -> f32 {
        self.x + self.w * 0.5
    }

    pub fn cy(self) -> f32 {
        self.y + self.h * 0.5
    }

    pub fn contains(self, px: f32, py: f32) -> bool {
        px >= self.x && px <= self.x + self.w && py >= self.y && py <= self.y + self.h
    }

    pub fn inset(self, dx: f32, dy: f32) -> Self {
        Self {
            x: self.x + dx,
            y: self.y + dy,
            w: (self.w - dx * 2.0).max(0.0),
            h: (self.h - dy * 2.0).max(0.0),
        }
    }

    pub fn to_d2d(self) -> D2D_RECT_F {
        D2D_RECT_F {
            left: self.x,
            top: self.y,
            right: self.x + self.w,
            bottom: self.y + self.h,
        }
    }
}

pub struct GlassCanvas<'a> {
    pub gpu: &'a GpuDevice,
    pub ctx: &'a ID2D1DeviceContext,
    solid_brush: &'a ID2D1SolidColorBrush,
    pub width: f32,
    pub height: f32,
}

impl<'a> GlassCanvas<'a> {
    pub fn new(
        gpu: &'a GpuDevice,
        ctx: &'a ID2D1DeviceContext,
        solid_brush: &'a ID2D1SolidColorBrush,
        width: f32,
        height: f32,
    ) -> Self {
        Self {
            gpu,
            ctx,
            solid_brush,
            width,
            height,
        }
    }

    #[inline]
    fn set_solid(&self, color: Color) {
        unsafe {
            self.solid_brush.SetColor(&color.to_d2d());
        }
    }

    pub fn clear_transparent(&self) {
        unsafe {
            self.ctx.Clear(Some(&D2D1_COLOR_F {
                r: 0.0,
                g: 0.0,
                b: 0.0,
                a: 0.0,
            }));
        }
    }

    pub fn fill_rect(&self, rect: RectF, color: Color) {
        self.set_solid(color);
        unsafe {
            self.ctx.FillRectangle(&rect.to_d2d(), self.solid_brush);
        }
    }

    pub fn fill_rounded_rect(&self, rect: RectF, radius: f32, color: Color) {
        self.set_solid(color);
        unsafe {
            let rr = D2D1_ROUNDED_RECT {
                rect: rect.to_d2d(),
                radiusX: radius,
                radiusY: radius,
            };
            self.ctx.FillRoundedRectangle(&rr, self.solid_brush);
        }
    }

    pub fn stroke_rounded_rect(&self, rect: RectF, radius: f32, color: Color, stroke_w: f32) {
        self.set_solid(color);
        unsafe {
            let rr = D2D1_ROUNDED_RECT {
                rect: rect.to_d2d(),
                radiusX: radius,
                radiusY: radius,
            };
            self.ctx
                .DrawRoundedRectangle(&rr, self.solid_brush, stroke_w, None);
        }
    }

    pub fn fill_gradient_rounded_rect(
        &self,
        rect: RectF,
        radius: f32,
        top_color: Color,
        bottom_color: Color,
    ) {
        unsafe {
            let stops = [
                D2D1_GRADIENT_STOP {
                    position: 0.0,
                    color: top_color.to_d2d(),
                },
                D2D1_GRADIENT_STOP {
                    position: 1.0,
                    color: bottom_color.to_d2d(),
                },
            ];
            let Ok(coll) = ID2D1RenderTarget::CreateGradientStopCollection(
                self.ctx,
                &stops,
                D2D1_GAMMA_2_2,
                D2D1_EXTEND_MODE_CLAMP,
            ) else {
                self.fill_rounded_rect(rect, radius, top_color);
                return;
            };
            let props = D2D1_LINEAR_GRADIENT_BRUSH_PROPERTIES {
                startPoint: Vector2 { X: rect.x, Y: rect.y },
                endPoint: Vector2 {
                    X: rect.x,
                    Y: rect.bottom(),
                },
            };
            if let Ok(brush) = self.ctx.CreateLinearGradientBrush(&props, None, &coll) {
                let rr = D2D1_ROUNDED_RECT {
                    rect: rect.to_d2d(),
                    radiusX: radius,
                    radiusY: radius,
                };
                self.ctx.FillRoundedRectangle(&rr, &brush);
            }
        }
    }

    pub fn fill_circle(&self, cx: f32, cy: f32, r: f32, color: Color) {
        self.set_solid(color);
        unsafe {
            let el = D2D1_ELLIPSE {
                point: Vector2 { X: cx, Y: cy },
                radiusX: r,
                radiusY: r,
            };
            self.ctx.FillEllipse(&el, self.solid_brush);
        }
    }

    pub fn stroke_circle(&self, cx: f32, cy: f32, r: f32, color: Color, stroke_w: f32) {
        self.set_solid(color);
        unsafe {
            let el = D2D1_ELLIPSE {
                point: Vector2 { X: cx, Y: cy },
                radiusX: r,
                radiusY: r,
            };
            self.ctx.DrawEllipse(&el, self.solid_brush, stroke_w, None);
        }
    }

    pub fn draw_line(&self, x1: f32, y1: f32, x2: f32, y2: f32, color: Color, stroke_w: f32) {
        self.set_solid(color);
        unsafe {
            self.ctx.DrawLine(
                Vector2 { X: x1, Y: y1 },
                Vector2 { X: x2, Y: y2 },
                self.solid_brush,
                stroke_w,
                None,
            );
        }
    }

    /// Draws an authentic macOS Liquid Glass container with soft multi-ring elevation shadow,
    /// translucent vertical luminance gradient, specular top rim highlight, and outer hairline ring.
    pub fn draw_liquid_glass(&self, rect: RectF, radius: f32, theme: &Theme, strong: bool) {
        // Multi-layer soft ambient drop shadow
        let shadow_base = theme.glass_shadow.a;
        for (i, (dy, spread, mul)) in [
            (4.0, 5.0, 0.16),
            (2.5, 2.5, 0.24),
            (1.0, 1.0, 0.34),
        ]
        .iter()
        .enumerate()
        {
            let _ = i;
            let sr = RectF::new(
                rect.x - spread,
                rect.y + dy - spread * 0.4,
                rect.w + spread * 2.0,
                rect.h + spread * 1.4,
            );
            self.fill_rounded_rect(
                sr,
                radius + spread * 0.5,
                theme.glass_shadow.with_alpha(shadow_base * mul),
            );
        }

        // Frosted glass body with gentle top-to-bottom sheen
        let bg = if strong {
            theme.glass_bg_strong
        } else {
            theme.glass_bg
        };
        let top_c = if theme.dark {
            Color::rgba(
                (bg.r + 0.06).min(1.0),
                (bg.g + 0.06).min(1.0),
                (bg.b + 0.08).min(1.0),
                bg.a,
            )
        } else {
            Color::rgba(1.0, 1.0, 1.0, (bg.a + 0.05).min(0.97))
        };
        self.fill_gradient_rounded_rect(rect, radius, top_c, bg);

        // Specular top light catch strip
        let sheen = RectF::new(rect.x + 1.0, rect.y + 1.0, rect.w - 2.0, (rect.h * 0.42).min(24.0));
        self.fill_gradient_rounded_rect(
            sheen,
            (radius - 1.0).max(1.0),
            theme.glass_top_sheen.with_alpha(theme.glass_top_sheen.a * 0.55),
            Color::rgba(1.0, 1.0, 1.0, 0.0),
        );

        // Crisp inner glass rim + outer dark contrast hairline
        self.stroke_rounded_rect(rect.inset(0.5, 0.5), radius, theme.glass_border, 1.0);
        self.stroke_rounded_rect(rect, radius + 0.5, theme.glass_outer_ring, 0.85);
    }

    pub fn draw_text(
        &self,
        text: &str,
        rect: RectF,
        size: f32,
        weight: TextWeight,
        color: Color,
        align: TextAlign,
    ) {
        self.draw_text_ex(text, rect, size, weight, color, align, false, true);
    }

    #[allow(clippy::too_many_arguments)]
    pub fn draw_text_ex(
        &self,
        text: &str,
        rect: RectF,
        size: f32,
        weight: TextWeight,
        color: Color,
        align: TextAlign,
        wrap: bool,
        v_center: bool,
    ) {
        if text.is_empty() || rect.w <= 1.0 || rect.h <= 1.0 {
            return;
        }
        let Ok(fmt) = self.gpu.text_format(size, weight, align, wrap, v_center) else {
            return;
        };
        let wide: Vec<u16> = text.encode_utf16().collect();
        self.set_solid(color);
        unsafe {
            self.ctx.DrawText(
                &wide,
                &fmt,
                &rect.to_d2d(),
                self.solid_brush,
                D2D1_DRAW_TEXT_OPTIONS_CLIP,
                windows::Win32::Graphics::DirectWrite::DWRITE_MEASURING_MODE_NATURAL,
            );
        }
    }

    /// Draws a GPU-cached `ID2D1Bitmap1` with high-quality cubic scaling.
    pub fn draw_bitmap(&self, bmp: &ID2D1Bitmap1, dst: RectF, opacity: f32) {
        unsafe {
            let sz = bmp.GetSize();
            let src = D2D_RECT_F {
                left: 0.0,
                top: 0.0,
                right: sz.width,
                bottom: sz.height,
            };
            self.ctx.DrawBitmap(
                bmp,
                Some(&dst.to_d2d()),
                opacity,
                D2D1_INTERPOLATION_MODE_HIGH_QUALITY_CUBIC,
                Some(&src),
                None,
            );
        }
    }

    /// Draws a circular progress arc (for CPU/RAM/Battery/Pomodoro gauges).
    pub fn draw_arc_ring(
        &self,
        cx: f32,
        cy: f32,
        radius: f32,
        stroke_w: f32,
        progress_0_1: f32,
        track_color: Color,
        fill_color: Color,
    ) {
        self.stroke_circle(cx, cy, radius, track_color, stroke_w);
        let p = progress_0_1.clamp(0.0, 0.999);
        if p <= 0.005 {
            return;
        }
        let start_angle = -std::f32::consts::FRAC_PI_2;
        let end_angle = start_angle + p * std::f32::consts::TAU;
        let sx = cx + radius * start_angle.cos();
        let sy = cy + radius * start_angle.sin();
        let ex = cx + radius * end_angle.cos();
        let ey = cy + radius * end_angle.sin();

        unsafe {
            let Ok(geo) = self.gpu.d2d_factory.CreatePathGeometry() else {
                return;
            };
            let Ok(sink) = geo.Open() else { return };
            sink.BeginFigure(Vector2 { X: sx, Y: sy }, D2D1_FIGURE_BEGIN_HOLLOW);
            sink.AddArc(&D2D1_ARC_SEGMENT {
                point: Vector2 { X: ex, Y: ey },
                size: D2D_SIZE_F {
                    width: radius,
                    height: radius,
                },
                rotationAngle: 0.0,
                sweepDirection: D2D1_SWEEP_DIRECTION_CLOCKWISE,
                arcSize: if p > 0.5 {
                    D2D1_ARC_SIZE_LARGE
                } else {
                    D2D1_ARC_SIZE_SMALL
                },
            });
            sink.EndFigure(D2D1_FIGURE_END_OPEN);
            let _ = sink.Close();

            let style_props = D2D1_STROKE_STYLE_PROPERTIES {
                startCap: D2D1_CAP_STYLE_ROUND,
                endCap: D2D1_CAP_STYLE_ROUND,
                ..Default::default()
            };
            let stroke_style =
                ID2D1Factory::CreateStrokeStyle(&self.gpu.d2d_factory, &style_props, None).ok();
            self.set_solid(fill_color);
            self.ctx
                .DrawGeometry(&geo, self.solid_brush, stroke_w, stroke_style.as_ref());
        }
    }

    // ---------- Built-in Crisp Vector macOS Dock & Shell Icons ----------

    pub fn draw_finder_icon(&self, r: RectF) {
        let rad = r.w * 0.22;
        self.fill_gradient_rounded_rect(
            r,
            rad,
            Color::rgb_u8(72, 184, 255, 1.0),
            Color::rgb_u8(20, 115, 230, 1.0),
        );
        // Right light-blue face half
        let right_half = RectF::new(r.x + r.w * 0.50, r.y + r.h * 0.02, r.w * 0.48, r.h * 0.96);
        self.fill_gradient_rounded_rect(
            right_half,
            rad * 0.9,
            Color::rgb_u8(244, 250, 255, 1.0),
            Color::rgb_u8(204, 228, 255, 1.0),
        );
        let dark = Color::rgb_u8(13, 61, 122, 1.0);
        // Eyes
        self.fill_rounded_rect(
            RectF::new(r.x + r.w * 0.28, r.y + r.h * 0.30, r.w * 0.065, r.h * 0.14),
            r.w * 0.03,
            dark,
        );
        self.fill_rounded_rect(
            RectF::new(r.x + r.w * 0.65, r.y + r.h * 0.30, r.w * 0.065, r.h * 0.14),
            r.w * 0.03,
            dark,
        );
        // Smile line
        self.draw_line(
            r.x + r.w * 0.27,
            r.y + r.h * 0.68,
            r.x + r.w * 0.50,
            r.y + r.h * 0.75,
            dark,
            (r.w * 0.052).max(1.8),
        );
        self.draw_line(
            r.x + r.w * 0.50,
            r.y + r.h * 0.75,
            r.x + r.w * 0.73,
            r.y + r.h * 0.68,
            dark,
            (r.w * 0.052).max(1.8),
        );
    }

    pub fn draw_launchpad_icon(&self, r: RectF) {
        let rad = r.w * 0.22;
        self.fill_gradient_rounded_rect(
            r,
            rad,
            Color::rgb_u8(62, 68, 86, 1.0),
            Color::rgb_u8(28, 31, 42, 1.0),
        );
        let colors = [
            Color::rgb_u8(255, 95, 87, 1.0),
            Color::rgb_u8(255, 189, 46, 1.0),
            Color::rgb_u8(40, 200, 64, 1.0),
            Color::rgb_u8(50, 173, 230, 1.0),
            Color::rgb_u8(0, 122, 255, 1.0),
            Color::rgb_u8(175, 82, 222, 1.0),
            Color::rgb_u8(255, 45, 85, 1.0),
            Color::rgb_u8(255, 149, 0, 1.0),
            Color::rgb_u8(48, 209, 88, 1.0),
        ];
        let tile = r.w * 0.18;
        let gap = r.w * 0.07;
        let start_x = r.x + r.w * 0.16;
        let start_y = r.y + r.h * 0.16;
        for idx in 0..9 {
            let row = (idx / 3) as f32;
            let col = (idx % 3) as f32;
            self.fill_rounded_rect(
                RectF::new(
                    start_x + col * (tile + gap),
                    start_y + row * (tile + gap),
                    tile,
                    tile,
                ),
                tile * 0.26,
                colors[idx],
            );
        }
    }

    pub fn draw_downloads_icon(&self, r: RectF) {
        let rad = r.w * 0.20;
        // Folder back tab
        self.fill_rounded_rect(
            RectF::new(r.x + r.w * 0.06, r.y + r.h * 0.14, r.w * 0.42, r.h * 0.28),
            rad * 0.6,
            Color::rgb_u8(124, 212, 255, 1.0),
        );
        // Folder front body
        self.fill_gradient_rounded_rect(
            RectF::new(r.x + r.w * 0.06, r.y + r.h * 0.24, r.w * 0.88, r.h * 0.66),
            rad * 0.75,
            Color::rgb_u8(92, 197, 255, 1.0),
            Color::rgb_u8(27, 127, 224, 1.0),
        );
        self.fill_circle(r.cx(), r.y + r.h * 0.58, r.w * 0.19, Color::rgba(1.0, 1.0, 1.0, 0.24));
        let white = Color::rgba(1.0, 1.0, 1.0, 0.96);
        let sw = (r.w * 0.05).max(1.8);
        self.draw_line(r.cx(), r.y + r.h * 0.47, r.cx(), r.y + r.h * 0.68, white, sw);
        self.draw_line(r.cx() - r.w * 0.09, r.y + r.h * 0.60, r.cx(), r.y + r.h * 0.69, white, sw);
        self.draw_line(r.cx() + r.w * 0.09, r.y + r.h * 0.60, r.cx(), r.y + r.h * 0.69, white, sw);
    }

    pub fn draw_trash_icon(&self, r: RectF, has_items: bool) {
        let rad = r.w * 0.22;
        self.fill_gradient_rounded_rect(
            r,
            rad,
            Color::rgb_u8(232, 236, 244, 0.95),
            Color::rgb_u8(176, 184, 198, 0.95),
        );
        let body = RectF::new(r.x + r.w * 0.24, r.y + r.h * 0.28, r.w * 0.52, r.h * 0.56);
        self.fill_rounded_rect(body, r.w * 0.08, Color::rgb_u8(110, 118, 132, 0.88));
        // Lid
        self.fill_rounded_rect(
            RectF::new(r.x + r.w * 0.20, r.y + r.h * 0.19, r.w * 0.60, r.h * 0.08),
            r.w * 0.04,
            Color::rgb_u8(88, 96, 110, 0.95),
        );
        if has_items {
            self.fill_circle(r.cx() - r.w * 0.08, r.y + r.h * 0.36, r.w * 0.10, Color::rgba(1.0, 1.0, 1.0, 0.92));
            self.fill_circle(r.cx() + r.w * 0.09, r.y + r.h * 0.39, r.w * 0.09, Color::rgb_u8(230, 238, 250, 0.92));
        }
        // Rib lines
        for f in [0.36, 0.50, 0.64] {
            self.draw_line(
                r.x + r.w * f,
                r.y + r.h * 0.38,
                r.x + r.w * f,
                r.y + r.h * 0.76,
                Color::rgba(1.0, 1.0, 1.0, 0.42),
                (r.w * 0.032).max(1.2),
            );
        }
    }

    pub fn draw_settings_icon(&self, r: RectF) {
        let rad = r.w * 0.22;
        self.fill_gradient_rounded_rect(
            r,
            rad,
            Color::rgb_u8(226, 232, 240, 1.0),
            Color::rgb_u8(142, 152, 168, 1.0),
        );
        self.stroke_circle(r.cx(), r.cy(), r.w * 0.26, Color::rgb_u8(62, 70, 84, 1.0), (r.w * 0.09).max(2.5));
        self.fill_circle(r.cx(), r.cy(), r.w * 0.12, Color::rgb_u8(240, 244, 250, 1.0));
        self.stroke_circle(r.cx(), r.cy(), r.w * 0.12, Color::rgb_u8(62, 70, 84, 0.85), (r.w * 0.03).max(1.2));
    }

    pub fn draw_macdesk_logo(&self, cx: f32, cy: f32, size: f32, color: Color) {
        let r = size * 0.42;
        self.stroke_circle(cx, cy, r, color, 1.6);
        self.fill_circle(cx - r * 0.35, cy - r * 0.2, r * 0.22, color);
        self.fill_circle(cx + r * 0.35, cy + r * 0.2, r * 0.22, color);
    }

    pub fn draw_control_center_glyph(&self, cx: f32, cy: f32, color: Color) {
        // Two macOS mini toggle pills stacked
        let pill1 = RectF::new(cx - 7.5, cy - 6.0, 15.0, 5.2);
        let pill2 = RectF::new(cx - 7.5, cy + 1.0, 15.0, 5.2);
        self.stroke_rounded_rect(pill1, 2.6, color, 1.2);
        self.fill_circle(pill1.right() - 2.8, pill1.cy(), 2.2, color);
        self.fill_rounded_rect(pill2, 2.6, color.with_alpha(0.32));
        self.stroke_rounded_rect(pill2, 2.6, color, 1.2);
        self.fill_circle(pill2.x + 2.8, pill2.cy(), 2.2, color);
    }
}

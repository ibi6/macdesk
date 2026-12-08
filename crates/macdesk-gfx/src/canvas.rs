use crate::device::{GpuDevice, TextAlign, TextWeight};
use crate::theme::{Color, GlassStyle, Theme};
use std::cell::RefCell;
use std::collections::HashMap;
use windows::Win32::Graphics::Direct2D::Common::{
    D2D1_COLOR_F, D2D1_FIGURE_BEGIN_HOLLOW, D2D1_FIGURE_END_OPEN, D2D1_GRADIENT_STOP, D2D_RECT_F,
    D2D_SIZE_F,
};
use windows::Win32::Graphics::Direct2D::{
    ID2D1Bitmap1, ID2D1BitmapBrush1, ID2D1DeviceContext, ID2D1Factory, ID2D1LinearGradientBrush,
    ID2D1RenderTarget, ID2D1RoundedRectangleGeometry, ID2D1SolidColorBrush, D2D1_ARC_SEGMENT,
    D2D1_ARC_SIZE_LARGE, D2D1_ARC_SIZE_SMALL, D2D1_BITMAP_BRUSH_PROPERTIES1,
    D2D1_DRAW_TEXT_OPTIONS_CLIP, D2D1_ELLIPSE, D2D1_EXTEND_MODE_CLAMP, D2D1_EXTEND_MODE_WRAP,
    D2D1_GAMMA_2_2, D2D1_INTERPOLATION_MODE_LINEAR, D2D1_INTERPOLATION_MODE_NEAREST_NEIGHBOR,
    D2D1_LINEAR_GRADIENT_BRUSH_PROPERTIES, D2D1_ROUNDED_RECT, D2D1_SWEEP_DIRECTION_CLOCKWISE,
};
use windows_numerics::{Matrix3x2, Vector2};

#[inline]
fn color_key(c: Color) -> u32 {
    let r = (c.r.clamp(0.0, 1.0) * 255.0).round() as u32;
    let g = (c.g.clamp(0.0, 1.0) * 255.0).round() as u32;
    let b = (c.b.clamp(0.0, 1.0) * 255.0).round() as u32;
    let a = (c.a.clamp(0.0, 1.0) * 255.0).round() as u32;
    (r << 24) | (g << 16) | (b << 8) | a
}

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
    grad_cache: &'a RefCell<HashMap<(u32, u32), ID2D1LinearGradientBrush>>,
    noise_brush: &'a RefCell<Option<ID2D1BitmapBrush1>>,
    wall_brush: &'a RefCell<Option<(u64, ID2D1BitmapBrush1, f32, f32)>>,
    pub win_log_x: f32,
    pub win_log_y: f32,
    pub width: f32,
    pub height: f32,
}

impl<'a> GlassCanvas<'a> {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        gpu: &'a GpuDevice,
        ctx: &'a ID2D1DeviceContext,
        solid_brush: &'a ID2D1SolidColorBrush,
        grad_cache: &'a RefCell<HashMap<(u32, u32), ID2D1LinearGradientBrush>>,
        noise_brush: &'a RefCell<Option<ID2D1BitmapBrush1>>,
        wall_brush: &'a RefCell<Option<(u64, ID2D1BitmapBrush1, f32, f32)>>,
        win_log_x: f32,
        win_log_y: f32,
        width: f32,
        height: f32,
    ) -> Self {
        Self {
            gpu,
            ctx,
            solid_brush,
            grad_cache,
            noise_brush,
            wall_brush,
            win_log_x,
            win_log_y,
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

    /// Strokes a rounded rectangle with a vertical gradient (Apple's signature top-lit glass
    /// inner bevel: bright top catch-edge fading softly down the sides!). Reuses `grad_cache`.
    pub fn stroke_gradient_rounded_rect(
        &self,
        rect: RectF,
        radius: f32,
        top_color: Color,
        bottom_color: Color,
        stroke_w: f32,
    ) {
        let key = (color_key(top_color), color_key(bottom_color));
        let start_pt = Vector2 { X: rect.x, Y: rect.y };
        let end_pt = Vector2 {
            X: rect.x,
            Y: rect.bottom(),
        };
        let rr = D2D1_ROUNDED_RECT {
            rect: rect.to_d2d(),
            radiusX: radius,
            radiusY: radius,
        };

        let mut cache = self.grad_cache.borrow_mut();
        if let Some(brush) = cache.get(&key) {
            unsafe {
                brush.SetStartPoint(start_pt);
                brush.SetEndPoint(end_pt);
                self.ctx.DrawRoundedRectangle(&rr, brush, stroke_w, None);
            }
            return;
        }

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
                drop(cache);
                self.stroke_rounded_rect(rect, radius, top_color, stroke_w);
                return;
            };
            let props = D2D1_LINEAR_GRADIENT_BRUSH_PROPERTIES {
                startPoint: start_pt,
                endPoint: end_pt,
            };
            if let Ok(brush) = self.ctx.CreateLinearGradientBrush(&props, None, &coll) {
                self.ctx.DrawRoundedRectangle(&rr, &brush, stroke_w, None);
                if cache.len() >= 64 {
                    cache.clear();
                }
                cache.insert(key, brush);
            }
        }
    }

    pub fn fill_gradient_rounded_rect(
        &self,
        rect: RectF,
        radius: f32,
        top_color: Color,
        bottom_color: Color,
    ) {
        let key = (color_key(top_color), color_key(bottom_color));
        let start_pt = Vector2 { X: rect.x, Y: rect.y };
        let end_pt = Vector2 {
            X: rect.x,
            Y: rect.bottom(),
        };
        let rr = D2D1_ROUNDED_RECT {
            rect: rect.to_d2d(),
            radiusX: radius,
            radiusY: radius,
        };

        let mut cache = self.grad_cache.borrow_mut();
        if let Some(brush) = cache.get(&key) {
            unsafe {
                brush.SetStartPoint(start_pt);
                brush.SetEndPoint(end_pt);
                self.ctx.FillRoundedRectangle(&rr, brush);
            }
            return;
        }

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
                drop(cache);
                self.fill_rounded_rect(rect, radius, top_color);
                return;
            };
            let props = D2D1_LINEAR_GRADIENT_BRUSH_PROPERTIES {
                startPoint: start_pt,
                endPoint: end_pt,
            };
            if let Ok(brush) = self.ctx.CreateLinearGradientBrush(&props, None, &coll) {
                self.ctx.FillRoundedRectangle(&rr, &brush);
                if cache.len() >= 64 {
                    cache.clear();
                }
                cache.insert(key, brush);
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

    fn make_rounded_geo(&self, rect: RectF, radius: f32) -> Option<ID2D1RoundedRectangleGeometry> {
        let rr = D2D1_ROUNDED_RECT {
            rect: rect.to_d2d(),
            radiusX: radius,
            radiusY: radius,
        };
        unsafe { ID2D1Factory::CreateRoundedRectangleGeometry(&self.gpu.d2d_factory, &rr).ok() }
    }

    /// Fills `geo` with the pixel-aligned Gaussian-blurred desktop wallpaper backdrop.
    /// Returns `true` if a live blurred wallpaper was available and drawn.
    fn fill_frosted_wallpaper(&self, geo: &ID2D1RoundedRectangleGeometry, opacity: f32) -> bool {
        let Some((wall_gen, bmp, bw, bh)) = self.gpu.frosted_wallpaper() else {
            return false;
        };
        if bw == 0 || bh == 0 {
            return false;
        }
        let mut slot = self.wall_brush.borrow_mut();
        let needs_rebuild = slot.as_ref().is_none_or(|(g, _, _, _)| *g != wall_gen);
        if needs_rebuild {
            let props = D2D1_BITMAP_BRUSH_PROPERTIES1 {
                extendModeX: D2D1_EXTEND_MODE_CLAMP,
                extendModeY: D2D1_EXTEND_MODE_CLAMP,
                interpolationMode: D2D1_INTERPOLATION_MODE_LINEAR,
            };
            let created = unsafe {
                ID2D1DeviceContext::CreateBitmapBrush(self.ctx, &bmp, Some(&props), None).ok()
            };
            if let Some(brush) = created {
                *slot = Some((wall_gen, brush, bw as f32, bh as f32));
            } else {
                return false;
            }
        }
        let Some((_, ref brush, bwf, bhf)) = *slot else {
            return false;
        };
        let (scr_w, scr_h) = self.gpu.screen_logical_size();
        let mat = Matrix3x2 {
            M11: scr_w / bwf,
            M12: 0.0,
            M21: 0.0,
            M22: scr_h / bhf,
            M31: -self.win_log_x,
            M32: -self.win_log_y,
        };
        unsafe {
            brush.SetTransform(&mat);
            brush.SetOpacity(opacity.clamp(0.0, 1.0));
            self.ctx.FillGeometry(geo, brush, None);
        }
        true
    }

    /// Tiles the 128x128 procedural sandblasted frosted mineral acrylic noise 1:1 in screen space
    /// inside `geo`, giving genuine tactile frosted glass grain with zero shimmering!
    fn fill_frosted_noise(&self, geo: &ID2D1RoundedRectangleGeometry, opacity: f32) {
        let mut slot = self.noise_brush.borrow_mut();
        if slot.is_none() {
            let Some(bmp) = self.gpu.frosted_noise_bitmap() else {
                return;
            };
            let props = D2D1_BITMAP_BRUSH_PROPERTIES1 {
                extendModeX: D2D1_EXTEND_MODE_WRAP,
                extendModeY: D2D1_EXTEND_MODE_WRAP,
                interpolationMode: D2D1_INTERPOLATION_MODE_NEAREST_NEIGHBOR,
            };
            if let Ok(brush) =
                unsafe { ID2D1DeviceContext::CreateBitmapBrush(self.ctx, &bmp, Some(&props), None) }
            {
                *slot = Some(brush);
            }
        }
        let Some(ref brush) = *slot else {
            return;
        };
        let mat = Matrix3x2 {
            M11: 1.0,
            M12: 0.0,
            M21: 0.0,
            M22: 1.0,
            M31: -self.win_log_x,
            M32: -self.win_log_y,
        };
        unsafe {
            brush.SetTransform(&mat);
            brush.SetOpacity(opacity.clamp(0.0, 1.0));
            self.ctx.FillGeometry(geo, brush, None);
        }
    }

    /// Draws a full-bleed edge strip (e.g. non-split MenuBar or docked full-width Dock strip)
    /// respecting the active `GlassStyle` with clean white frosted acrylic or deep obsidian smoked glass!
    pub fn draw_glass_strip(&self, rect: RectF, theme: &Theme) {
        if let Some(geo) = self.make_rounded_geo(rect, 0.0) {
            match theme.glass_style {
                GlassStyle::Frosted => {
                    let wall_op = if theme.dark { 0.72 } else { 0.24 };
                    let has_wall = self.fill_frosted_wallpaper(&geo, wall_op);
                    let veil_a = if has_wall {
                        if theme.dark { 0.78 } else { 0.84 }
                    } else {
                        theme.glass_bg_strong.a
                    };
                    self.fill_rect(rect, theme.glass_bg_strong.with_alpha(veil_a));
                    self.fill_frosted_noise(&geo, if theme.dark { 0.08 } else { 0.14 });
                    if theme.dark {
                        self.draw_line(
                            rect.x,
                            rect.y + 0.5,
                            rect.right(),
                            rect.y + 0.5,
                            Color::rgba(1.0, 1.0, 1.0, 0.15),
                            1.0,
                        );
                        self.draw_line(
                            rect.x,
                            rect.bottom() - 0.5,
                            rect.right(),
                            rect.bottom() - 0.5,
                            Color::rgba(0.0, 0.0, 0.0, 0.55),
                            1.0,
                        );
                    }
                }
                GlassStyle::Liquid => {
                    let wall_op = if theme.dark { 0.60 } else { 0.22 };
                    let has_wall = self.fill_frosted_wallpaper(&geo, wall_op);
                    let veil_a = if has_wall {
                        if theme.dark { 0.66 } else { 0.66 }
                    } else {
                        theme.glass_bg_strong.a
                    };
                    self.fill_rect(rect, theme.glass_bg_strong.with_alpha(veil_a));
                    if theme.dark {
                        let sheen = RectF::new(rect.x, rect.y, rect.w, (rect.h * 0.34).min(14.0));
                        self.fill_gradient_rounded_rect(
                            sheen,
                            0.0,
                            Color::rgba(0.92, 0.97, 1.0, 0.12),
                            Color::rgba(1.0, 1.0, 1.0, 0.0),
                        );
                        self.draw_line(
                            rect.x,
                            rect.y + 0.5,
                            rect.right(),
                            rect.y + 0.5,
                            Color::rgba(0.95, 0.98, 1.0, 0.26),
                            1.0,
                        );
                        self.draw_line(
                            rect.x,
                            rect.bottom() - 0.5,
                            rect.right(),
                            rect.bottom() - 0.5,
                            Color::rgba(0.0, 0.0, 0.0, 0.62),
                            1.0,
                        );
                    }
                }
            }
        } else {
            self.fill_rect(rect, theme.glass_bg_strong);
        }
    }

    /// Draws a macOS translucent glass surface respecting `theme.glass_style`:
    /// - `GlassStyle::Frosted`: Clean, crisp Apple milky-white / luminous smoked-quartz dark glass —
    ///   vibrant Gaussian-blurred wallpaper jewel-tint + silky matte veil + whisper-fine satin grain
    ///   & directional top-lit inner bevel (zero muddy flat grey, zero heavy matte black slab).
    /// - `GlassStyle::Liquid`: Clear refractive Liquid Glass — deep black-sapphire / clear crystal body,
    ///   crisp specular top highlight, subtle caustic bottom reflection & luminous top-lit inner rim.
    pub fn draw_liquid_glass(&self, rect: RectF, radius: f32, theme: &Theme, strong: bool) {
        let bg = if strong {
            theme.glass_bg_strong
        } else {
            theme.glass_bg
        };

        match theme.glass_style {
            GlassStyle::Frosted => {
                // 1. Soft, calm diffused shadow (classic macOS frosted acrylic)
                let shadow_base = theme.glass_shadow.a;
                for (dy, spread, mul) in [(3.5, 4.0, 0.14), (1.5, 1.5, 0.22)] {
                    let sr = RectF::new(
                        rect.x - spread,
                        rect.y + dy - spread * 0.35,
                        rect.w + spread * 2.0,
                        rect.h + spread * 1.3,
                    );
                    self.fill_rounded_rect(
                        sr,
                        radius + spread * 0.45,
                        theme.glass_shadow.with_alpha(shadow_base * mul),
                    );
                }

                // 2. Vibrant Gaussian-blurred wallpaper glow behind the frosted acrylic
                //    (Dark Mode uses high blurred-wallpaper coverage so sharp background edges
                //    never bleed through harshly while smoked obsidian picks up rich ambient wallpaper glow!)
                let geo_opt = self.make_rounded_geo(rect, radius);
                let has_wall = if let Some(ref geo) = geo_opt {
                    let wall_opacity = if theme.dark {
                        if strong { 0.68 } else { 0.78 }
                    } else if strong {
                        0.20
                    } else {
                        0.28
                    };
                    self.fill_frosted_wallpaper(geo, wall_opacity)
                } else {
                    false
                };

                // 3. Clean milky-white (or luminous smoked-quartz obsidian) frosted matte body
                let veil_alpha = if has_wall {
                    if theme.dark {
                        if strong { 0.82 } else { 0.74 }
                    } else if strong {
                        0.88
                    } else {
                        0.78
                    }
                } else {
                    bg.a
                };
                let bot_c = bg.with_alpha(veil_alpha);
                let top_c = if theme.dark {
                    Color::rgba(
                        (bg.r + 0.032).min(1.0),
                        (bg.g + 0.035).min(1.0),
                        (bg.b + 0.046).min(1.0),
                        (veil_alpha + 0.015).min(0.95),
                    )
                } else {
                    Color::rgba(
                        (bg.r + 0.012).min(1.0),
                        (bg.g + 0.012).min(1.0),
                        (bg.b + 0.012).min(1.0),
                        (veil_alpha + 0.02).min(0.96),
                    )
                };
                self.fill_gradient_rounded_rect(rect, radius, top_c, bot_c);

                // 3b. Dark Frosted subtle top satin catch-light (gives genuine smoked-glass depth, zero glare)
                if theme.dark {
                    let catch_h = (rect.h * 0.24).min(16.0);
                    let catch_r = RectF::new(rect.x + 1.0, rect.y + 1.0, rect.w - 2.0, catch_h);
                    self.fill_gradient_rounded_rect(
                        catch_r,
                        (radius - 1.0).max(1.0),
                        Color::rgba(0.92, 0.96, 1.0, if strong { 0.045 } else { 0.068 }),
                        Color::rgba(1.0, 1.0, 1.0, 0.0),
                    );
                }

                // 4. Whisper-fine velvety satin frost micro-texture (silky matte finish, zero coarse grit!)
                if let Some(ref geo) = geo_opt {
                    let noise_op = if theme.dark {
                        if strong { 0.075 } else { 0.095 }
                    } else if strong {
                        0.12
                    } else {
                        0.16
                    };
                    self.fill_frosted_noise(geo, noise_op);
                }

                // 5. Top-lit satin inner glass bevel + crisp dark precision outer hairline
                if theme.dark {
                    self.stroke_gradient_rounded_rect(
                        rect.inset(0.5, 0.5),
                        radius,
                        Color::rgba(0.96, 0.98, 1.0, if strong { 0.30 } else { 0.35 }),
                        Color::rgba(0.88, 0.93, 1.0, if strong { 0.075 } else { 0.095 }),
                        1.0,
                    );
                    self.stroke_rounded_rect(rect, radius + 0.5, theme.glass_outer_ring, 0.9);
                } else {
                    self.stroke_rounded_rect(rect.inset(0.5, 0.5), radius, theme.glass_border, 1.0);
                    self.stroke_rounded_rect(rect, radius + 0.5, theme.glass_outer_ring, 0.8);
                }
            }
            GlassStyle::Liquid => {
                // 1. Deep multi-layer floating crystal elevation shadow
                let shadow_base = theme.glass_shadow.a;
                for (dy, spread, mul) in [(4.5, 5.5, 0.16), (2.5, 2.5, 0.25), (1.0, 1.0, 0.35)] {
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

                // 2. Clear crystal refraction bleed (NO matte sandblasted grain!)
                let has_wall = if let Some(ref geo) = self.make_rounded_geo(rect, radius) {
                    let wall_opacity = if theme.dark {
                        if strong { 0.56 } else { 0.64 }
                    } else if strong {
                        0.30
                    } else {
                        0.22
                    };
                    self.fill_frosted_wallpaper(geo, wall_opacity)
                } else {
                    false
                };

                // 3. Clear translucent liquid-refraction crystal body (luminous black-sapphire in Dark Mode!)
                let body_a = if has_wall {
                    if strong {
                        if theme.dark { 0.74 } else { 0.66 }
                    } else if theme.dark {
                        0.63
                    } else {
                        0.44
                    }
                } else {
                    bg.a
                };
                let bot_c = bg.with_alpha(body_a);
                let top_c = if theme.dark {
                    // Subtle cool sapphire lift at top — NEVER chalky grey fog!
                    Color::rgba(
                        (bg.r + 0.036).min(1.0),
                        (bg.g + 0.042).min(1.0),
                        (bg.b + 0.062).min(1.0),
                        (body_a + 0.025).min(0.92),
                    )
                } else {
                    Color::rgba(1.0, 1.0, 1.0, (body_a + 0.16).min(0.94))
                };
                self.fill_gradient_rounded_rect(rect, radius, top_c, bot_c);

                // 4. Signature Liquid Glass curved top specular sheen + subtle bottom caustic highlight
                let sheen_h = if theme.dark {
                    (rect.h * 0.28).min(19.0)
                } else {
                    (rect.h * 0.46).min(30.0)
                };
                let sheen = RectF::new(rect.x + 1.0, rect.y + 1.0, rect.w - 2.0, sheen_h);
                self.fill_gradient_rounded_rect(
                    sheen,
                    (radius - 1.0).max(1.0),
                    theme.glass_top_sheen.with_alpha(
                        theme.glass_top_sheen.a * if theme.dark { 0.96 } else { 0.85 },
                    ),
                    Color::rgba(1.0, 1.0, 1.0, 0.0),
                );
                let bottom_glow = RectF::new(
                    rect.x + 1.5,
                    rect.bottom() - (rect.h * 0.16).min(10.0),
                    rect.w - 3.0,
                    (rect.h * 0.16).min(10.0),
                );
                self.fill_gradient_rounded_rect(
                    bottom_glow,
                    (radius - 1.5).max(1.0),
                    Color::rgba(1.0, 1.0, 1.0, 0.0),
                    if theme.dark {
                        Color::rgba(0.76, 0.88, 1.0, 0.13)
                    } else {
                        Color::rgba(1.0, 1.0, 1.0, 0.22)
                    },
                );

                // 5. Crisp luminous top-lit inner glass rim + outer dark contrast ring
                if theme.dark {
                    self.stroke_gradient_rounded_rect(
                        rect.inset(0.5, 0.5),
                        radius,
                        Color::rgba(0.96, 0.98, 1.0, 0.48),
                        Color::rgba(0.78, 0.88, 1.0, 0.16),
                        1.2,
                    );
                    self.stroke_rounded_rect(rect, radius + 0.5, theme.glass_outer_ring, 1.0);
                } else {
                    self.stroke_rounded_rect(rect.inset(0.5, 0.5), radius, theme.glass_border, 1.3);
                    self.stroke_rounded_rect(rect, radius + 0.5, theme.glass_outer_ring, 0.95);
                }
            }
        }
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
        self.set_solid(color);
        // Zero-allocation stack UTF-16 buffer for 99% of UI labels/titles!
        let mut stack_buf = [0u16; 128];
        let mut heap_buf: Vec<u16> = Vec::new();
        let wide: &[u16] = if text.len() <= 128 {
            let mut n = 0usize;
            for u in text.encode_utf16() {
                if n < stack_buf.len() {
                    stack_buf[n] = u;
                    n += 1;
                } else {
                    heap_buf.extend_from_slice(&stack_buf);
                    heap_buf.push(u);
                }
            }
            if heap_buf.is_empty() {
                &stack_buf[..n]
            } else {
                &heap_buf
            }
        } else {
            heap_buf.extend(text.encode_utf16());
            &heap_buf
        };
        unsafe {
            self.ctx.DrawText(
                wide,
                &fmt,
                &rect.to_d2d(),
                self.solid_brush,
                D2D1_DRAW_TEXT_OPTIONS_CLIP,
                windows::Win32::Graphics::DirectWrite::DWRITE_MEASURING_MODE_NATURAL,
            );
        }
    }

    /// Draws a cached `ID2D1Bitmap1` with crisp hardware/SIMD bilinear scaling (3-4x faster than 16-tap cubic at 180Hz).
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
                D2D1_INTERPOLATION_MODE_LINEAR,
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

            self.set_solid(fill_color);
            self.ctx.DrawGeometry(
                &geo,
                self.solid_brush,
                stroke_w,
                self.gpu.round_stroke_style.as_ref(),
            );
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

use windows::Win32::Graphics::Direct2D::Common::D2D1_COLOR_F;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Color {
    pub r: f32,
    pub g: f32,
    pub b: f32,
    pub a: f32,
}

impl Color {
    pub const fn rgba(r: f32, g: f32, b: f32, a: f32) -> Self {
        Self { r, g, b, a }
    }

    pub const fn rgb_u8(r: u8, g: u8, b: u8, a: f32) -> Self {
        Self {
            r: r as f32 / 255.0,
            g: g as f32 / 255.0,
            b: b as f32 / 255.0,
            a,
        }
    }

    pub const fn with_alpha(self, a: f32) -> Self {
        Self { a, ..self }
    }

    pub fn lerp(self, other: Self, t: f32) -> Self {
        let t = t.clamp(0.0, 1.0);
        Self {
            r: self.r + (other.r - self.r) * t,
            g: self.g + (other.g - self.g) * t,
            b: self.b + (other.b - self.b) * t,
            a: self.a + (other.a - self.a) * t,
        }
    }

    pub const fn to_d2d(self) -> D2D1_COLOR_F {
        D2D1_COLOR_F {
            r: self.r,
            g: self.g,
            b: self.b,
            a: self.a,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GlassStyle {
    /// Classic velvety macOS Ventura/Sonoma frosted matte glass.
    Frosted,
    /// Glossy refractive macOS Liquid Glass (translucent crystal body, specular sheen & luminous rim).
    Liquid,
    /// Windows Fluent Acrylic (luminous backdrop diffusion + tactile mineral frost grain + crisp edge).
    Acrylic,
    /// Windows 11 Mica (calm grain-free satin surface tinted by ambient desktop wallpaper).
    Mica,
}

impl GlassStyle {
    pub fn from_config_str(s: &str) -> Self {
        match s.trim().to_ascii_lowercase().as_str() {
            "liquid" => Self::Liquid,
            "acrylic" => Self::Acrylic,
            "mica" => Self::Mica,
            _ => Self::Frosted,
        }
    }

    pub const fn as_config_str(self) -> &'static str {
        match self {
            Self::Frosted => "frosted",
            Self::Liquid => "liquid",
            Self::Acrylic => "acrylic",
            Self::Mica => "mica",
        }
    }

    pub const fn display_name_zh(self) -> &'static str {
        match self {
            Self::Frosted => "经典磨砂",
            Self::Liquid => "液态玻璃",
            Self::Acrylic => "亚克力",
            Self::Mica => "云母",
        }
    }

    pub const fn next(self) -> Self {
        match self {
            Self::Frosted => Self::Liquid,
            Self::Liquid => Self::Acrylic,
            Self::Acrylic => Self::Mica,
            Self::Mica => Self::Frosted,
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct Theme {
    pub dark: bool,
    pub glass_style: GlassStyle,
    pub glass_blur: f32,
    pub glass_opacity: f32,
    pub accent: Color,
    pub danger: Color,
    pub success: Color,
    pub warn: Color,
    pub purple: Color,
    pub glass_bg: Color,
    pub glass_bg_strong: Color,
    pub glass_top_sheen: Color,
    pub glass_border: Color,
    pub glass_outer_ring: Color,
    pub glass_shadow: Color,
    pub glass_hover: Color,
    pub glass_divider: Color,
    pub text: Color,
    pub text_muted: Color,
    pub text_tertiary: Color,
    pub dot_color: Color,
    pub page_bg: Color,
    pub card_bg: Color,
    pub input_bg: Color,
    pub surface_card: Color,
    pub surface_card_hover: Color,
    pub slider_track: Color,
    pub island_bg: Color,
    pub island_border: Color,
}

impl Theme {
    pub const LIGHT: Self = Self {
        dark: false,
        glass_style: GlassStyle::Frosted,
        glass_blur: 0.60,
        glass_opacity: 0.76,
        accent: Color::rgb_u8(0, 122, 255, 1.0),
        danger: Color::rgb_u8(255, 59, 48, 1.0),
        success: Color::rgb_u8(52, 199, 89, 1.0),
        warn: Color::rgb_u8(255, 149, 0, 1.0),
        purple: Color::rgb_u8(175, 82, 222, 1.0),
        glass_bg: Color::rgb_u8(246, 248, 252, 0.85),
        glass_bg_strong: Color::rgb_u8(249, 250, 253, 0.93),
        glass_top_sheen: Color::rgba(1.0, 1.0, 1.0, 0.50),
        glass_border: Color::rgba(1.0, 1.0, 1.0, 0.68),
        glass_outer_ring: Color::rgba(0.0, 0.0, 0.0, 0.12),
        glass_shadow: Color::rgba(0.0, 0.0, 0.0, 0.17),
        glass_hover: Color::rgba(0.0, 0.0, 0.0, 0.075),
        glass_divider: Color::rgba(0.0, 0.0, 0.0, 0.14),
        text: Color::rgb_u8(28, 28, 30, 1.0),
        text_muted: Color::rgb_u8(28, 28, 30, 0.68),
        text_tertiary: Color::rgb_u8(110, 110, 115, 0.85),
        dot_color: Color::rgb_u8(24, 24, 28, 0.80),
        page_bg: Color::rgb_u8(245, 245, 247, 0.96),
        card_bg: Color::rgb_u8(255, 255, 255, 0.92),
        input_bg: Color::rgb_u8(118, 118, 128, 0.14),
        surface_card: Color::rgba(0.0, 0.0, 0.0, 0.052),
        surface_card_hover: Color::rgba(0.0, 0.0, 0.0, 0.098),
        slider_track: Color::rgba(0.0, 0.0, 0.0, 0.13),
        island_bg: Color::rgb_u8(16, 16, 20, 0.94),
        island_border: Color::rgba(1.0, 1.0, 1.0, 0.18),
    };

    pub const DARK: Self = Self {
        dark: true,
        glass_style: GlassStyle::Frosted,
        glass_blur: 0.60,
        glass_opacity: 0.76,
        accent: Color::rgb_u8(10, 132, 255, 1.0),
        danger: Color::rgb_u8(255, 69, 58, 1.0),
        success: Color::rgb_u8(48, 209, 88, 1.0),
        warn: Color::rgb_u8(255, 159, 10, 1.0),
        purple: Color::rgb_u8(191, 90, 242, 1.0),
        glass_bg: Color::rgb_u8(12, 13, 18, 0.84),
        glass_bg_strong: Color::rgb_u8(14, 15, 21, 0.90),
        glass_top_sheen: Color::rgba(0.90, 0.95, 1.0, 0.14),
        glass_border: Color::rgba(1.0, 1.0, 1.0, 0.25),
        glass_outer_ring: Color::rgba(0.0, 0.0, 0.0, 0.72),
        glass_shadow: Color::rgba(0.0, 0.0, 0.0, 0.56),
        glass_hover: Color::rgba(1.0, 1.0, 1.0, 0.11),
        glass_divider: Color::rgba(1.0, 1.0, 1.0, 0.14),
        text: Color::rgb_u8(245, 246, 250, 1.0),
        text_muted: Color::rgb_u8(220, 224, 238, 0.72),
        text_tertiary: Color::rgb_u8(148, 154, 170, 0.84),
        dot_color: Color::rgba(1.0, 1.0, 1.0, 0.92),
        page_bg: Color::rgb_u8(15, 17, 23, 0.94),
        card_bg: Color::rgb_u8(30, 33, 44, 0.62),
        input_bg: Color::rgba(1.0, 1.0, 1.0, 0.10),
        surface_card: Color::rgba(1.0, 1.0, 1.0, 0.072),
        surface_card_hover: Color::rgba(1.0, 1.0, 1.0, 0.135),
        slider_track: Color::rgba(1.0, 1.0, 1.0, 0.18),
        island_bg: Color::rgb_u8(10, 11, 15, 0.95),
        island_border: Color::rgba(1.0, 1.0, 1.0, 0.22),
    };

    pub const fn for_mode(dark: bool) -> Self {
        Self::for_mode_and_style(dark, GlassStyle::Frosted)
    }

    pub const fn for_mode_and_style(dark: bool, style: GlassStyle) -> Self {
        let mut t = if dark { Self::DARK } else { Self::LIGHT };
        t.glass_style = style;
        match style {
            GlassStyle::Frosted => {}
            GlassStyle::Liquid => {
                if dark {
                    t.glass_bg = Color::rgb_u8(10, 12, 18, 0.74);
                    t.glass_bg_strong = Color::rgb_u8(12, 14, 21, 0.84);
                    t.glass_top_sheen = Color::rgba(0.90, 0.96, 1.0, 0.15);
                    t.glass_border = Color::rgba(0.94, 0.97, 1.0, 0.40);
                    t.glass_outer_ring = Color::rgba(0.0, 0.0, 0.0, 0.78);
                    t.glass_shadow = Color::rgba(0.0, 0.0, 0.0, 0.62);
                } else {
                    t.glass_bg = Color::rgb_u8(244, 248, 255, 0.60);
                    t.glass_bg_strong = Color::rgb_u8(248, 250, 255, 0.80);
                    t.glass_top_sheen = Color::rgba(1.0, 1.0, 1.0, 0.68);
                    t.glass_border = Color::rgba(1.0, 1.0, 1.0, 0.88);
                    t.glass_outer_ring = Color::rgba(0.0, 0.0, 0.0, 0.16);
                    t.glass_shadow = Color::rgba(0.0, 0.0, 0.0, 0.26);
                }
            }
            GlassStyle::Acrylic => {
                if dark {
                    t.glass_bg = Color::rgb_u8(24, 26, 35, 0.72);
                    t.glass_bg_strong = Color::rgb_u8(26, 28, 38, 0.82);
                    t.glass_top_sheen = Color::rgba(0.95, 0.97, 1.0, 0.12);
                    t.glass_border = Color::rgba(1.0, 1.0, 1.0, 0.34);
                    t.glass_outer_ring = Color::rgba(0.0, 0.0, 0.0, 0.68);
                    t.glass_shadow = Color::rgba(0.0, 0.0, 0.0, 0.52);
                } else {
                    t.glass_bg = Color::rgb_u8(250, 251, 254, 0.70);
                    t.glass_bg_strong = Color::rgb_u8(252, 253, 255, 0.83);
                    t.glass_top_sheen = Color::rgba(1.0, 1.0, 1.0, 0.56);
                    t.glass_border = Color::rgba(1.0, 1.0, 1.0, 0.78);
                    t.glass_outer_ring = Color::rgba(0.0, 0.0, 0.0, 0.13);
                    t.glass_shadow = Color::rgba(0.0, 0.0, 0.0, 0.19);
                }
            }
            GlassStyle::Mica => {
                if dark {
                    t.glass_bg = Color::rgb_u8(29, 31, 40, 0.85);
                    t.glass_bg_strong = Color::rgb_u8(31, 33, 43, 0.91);
                    t.glass_top_sheen = Color::rgba(1.0, 1.0, 1.0, 0.05);
                    t.glass_border = Color::rgba(1.0, 1.0, 1.0, 0.17);
                    t.glass_outer_ring = Color::rgba(0.0, 0.0, 0.0, 0.56);
                    t.glass_shadow = Color::rgba(0.0, 0.0, 0.0, 0.44);
                } else {
                    t.glass_bg = Color::rgb_u8(242, 245, 250, 0.86);
                    t.glass_bg_strong = Color::rgb_u8(245, 247, 251, 0.92);
                    t.glass_top_sheen = Color::rgba(1.0, 1.0, 1.0, 0.30);
                    t.glass_border = Color::rgba(1.0, 1.0, 1.0, 0.58);
                    t.glass_outer_ring = Color::rgba(0.0, 0.0, 0.0, 0.10);
                    t.glass_shadow = Color::rgba(0.0, 0.0, 0.0, 0.13);
                }
            }
        }
        t
    }

    pub fn for_config(dark: bool, style: GlassStyle, blur_pct: u8, opacity_pct: u8) -> Self {
        let mut t = Self::for_mode_and_style(dark, style);
        t.glass_blur = (blur_pct.min(100) as f32) / 100.0;
        t.glass_opacity = (opacity_pct.clamp(20, 100) as f32) / 100.0;
        t
    }
}

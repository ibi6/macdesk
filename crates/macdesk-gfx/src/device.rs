use anyhow::{anyhow, Context, Result};
use parking_lot::Mutex;
use std::collections::HashMap;
use windows::core::{Interface, PCWSTR};
use windows::Win32::Graphics::Direct2D::Common::{
    D2D1_ALPHA_MODE_PREMULTIPLIED, D2D1_PIXEL_FORMAT,
};
use windows::Win32::Graphics::Direct2D::{
    D2D1CreateFactory, ID2D1Bitmap1, ID2D1Device, ID2D1DeviceContext, ID2D1Factory, ID2D1Factory1,
    ID2D1StrokeStyle, D2D1_BITMAP_OPTIONS_NONE, D2D1_BITMAP_PROPERTIES1, D2D1_CAP_STYLE_ROUND,
    D2D1_DEVICE_CONTEXT_OPTIONS_NONE, D2D1_FACTORY_TYPE_SINGLE_THREADED,
    D2D1_STROKE_STYLE_PROPERTIES,
};
use windows::Win32::Graphics::Direct3D::{
    D3D_DRIVER_TYPE_HARDWARE, D3D_DRIVER_TYPE_UNKNOWN, D3D_DRIVER_TYPE_WARP,
    D3D_FEATURE_LEVEL_11_0, D3D_FEATURE_LEVEL_11_1,
};
use windows::Win32::Graphics::Direct3D11::{
    D3D11CreateDevice, ID3D11Device, D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_SDK_VERSION,
};
use windows::Win32::Graphics::DirectComposition::{DCompositionCreateDevice, IDCompositionDevice};
use windows::Win32::Graphics::DirectWrite::{
    DWriteCreateFactory, IDWriteFactory, IDWriteTextFormat, DWRITE_FACTORY_TYPE_SHARED,
    DWRITE_FONT_STRETCH_NORMAL, DWRITE_FONT_STYLE_NORMAL, DWRITE_FONT_WEIGHT_BOLD,
    DWRITE_FONT_WEIGHT_MEDIUM, DWRITE_FONT_WEIGHT_NORMAL, DWRITE_FONT_WEIGHT_SEMI_BOLD,
    DWRITE_PARAGRAPH_ALIGNMENT_CENTER, DWRITE_PARAGRAPH_ALIGNMENT_NEAR,
    DWRITE_TEXT_ALIGNMENT_CENTER, DWRITE_TEXT_ALIGNMENT_LEADING, DWRITE_TEXT_ALIGNMENT_TRAILING,
    DWRITE_TRIMMING, DWRITE_TRIMMING_GRANULARITY_CHARACTER, DWRITE_WORD_WRAPPING_NO_WRAP,
    DWRITE_WORD_WRAPPING_WRAP,
};
use windows::Win32::Graphics::Dxgi::Common::DXGI_FORMAT_B8G8R8A8_UNORM;
use windows::Win32::Graphics::Dxgi::{
    CreateDXGIFactory1, IDXGIAdapter1, IDXGIDevice, IDXGIDevice3, IDXGIFactory1, IDXGIFactory2,
    DXGI_ADAPTER_FLAG_SOFTWARE,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RendererMode {
    /// Zero hardware GPU drivers (Windows built-in SIMD WARP software D3D11 + DirectComposition):
    /// eliminates dual-GPU driver loading, cross-adapter PCIe copies, and dGPU wakeups on battery!
    Warp,
    /// Single hardware GPU strictly matched to the adapter that owns the primary desktop monitor
    /// (fixes dual-GPU cross-adapter copies on Optimus/MUX laptops with external displays).
    MatchedHardware,
}

impl RendererMode {
    pub fn from_str_opt(s: &str) -> Option<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "warp" | "cpu" | "software" => Some(Self::Warp),
            "hw" | "hardware" | "matched" | "gpu" => Some(Self::MatchedHardware),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TextAlign {
    Left,
    Center,
    Right,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TextWeight {
    Normal,
    Medium,
    SemiBold,
    Bold,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
struct TextFormatKey {
    size_tenths: u16,
    weight: TextWeight,
    align: TextAlign,
    wrap: bool,
    v_center: bool,
}

/// Shared singleton rendering device hosting Direct3D 11 + DXGI + DirectComposition + Direct2D 1.1 + DirectWrite.
/// Supports both zero-hardware-driver WARP and display-matched single-GPU hardware acceleration.
pub struct GpuDevice {
    pub d3d_device: ID3D11Device,
    pub dxgi_device: IDXGIDevice,
    pub dxgi_factory: IDXGIFactory2,
    pub d2d_factory: ID2D1Factory1,
    pub d2d_device: ID2D1Device,
    pub dcomp_device: IDCompositionDevice,
    pub dwrite_factory: IDWriteFactory,
    pub shared_upload_ctx: ID2D1DeviceContext,
    pub bake_ctx: ID2D1DeviceContext,
    pub round_stroke_style: Option<ID2D1StrokeStyle>,
    pub renderer_mode: RendererMode,
    pub renderer_name: String,
    text_formats: Mutex<HashMap<TextFormatKey, IDWriteTextFormat>>,
    icon_bitmaps: Mutex<HashMap<String, ID2D1Bitmap1>>,
    frosted_noise_bmp: Option<ID2D1Bitmap1>,
    frosted_wallpaper: Mutex<Option<(u64, ID2D1Bitmap1, u32, u32)>>,
    frosted_wallpaper_gen: std::sync::atomic::AtomicU64,
    screen_logical_size: Mutex<(f32, f32)>,
}

/// Generates a deterministic 128x128 tileable fine sandblasted frosted mineral acrylic noise bitmap
/// (premultiplied BGRA, 64 KB VRAM total, shared across all windows) — gives authentic tactile
/// matte frosted glass grain without hurting text legibility!
fn create_frosted_noise_bitmap(upload_ctx: &ID2D1DeviceContext) -> Option<ID2D1Bitmap1> {
    const N: u32 = 128;
    let mut pixels = vec![0u8; (N * N * 4) as usize];
    for y in 0..N {
        for x in 0..N {
            // Crisp high-frequency integer hash (zero repeating bands)
            let mut h = x.wrapping_mul(374_761_393) ^ y.wrapping_mul(668_265_263);
            h = (h ^ (h >> 13)).wrapping_mul(1_274_126_177);
            h ^= h >> 16;
            let v = (h & 0xFF) as u8;
            let idx = ((y * N + x) * 4) as usize;
            if v >= 132 {
                // Fine white frost micro-crystal highlight (premultiplied BGRA)
                let a = (((v - 132) as u16 * 30) / 123) as u8;
                pixels[idx] = a;
                pixels[idx + 1] = a;
                pixels[idx + 2] = a;
                pixels[idx + 3] = a;
            } else if v < 96 {
                // Subtle etched dark micro-pore (premultiplied black)
                let a = (((96 - v) as u16 * 16) / 96) as u8;
                pixels[idx] = 0;
                pixels[idx + 1] = 0;
                pixels[idx + 2] = 0;
                pixels[idx + 3] = a;
            }
        }
    }
    let props = D2D1_BITMAP_PROPERTIES1 {
        pixelFormat: D2D1_PIXEL_FORMAT {
            format: DXGI_FORMAT_B8G8R8A8_UNORM,
            alphaMode: D2D1_ALPHA_MODE_PREMULTIPLIED,
        },
        dpiX: 96.0,
        dpiY: 96.0,
        bitmapOptions: D2D1_BITMAP_OPTIONS_NONE,
        ..Default::default()
    };
    let sz = windows::Win32::Graphics::Direct2D::Common::D2D_SIZE_U {
        width: N,
        height: N,
    };
    unsafe {
        upload_ctx
            .CreateBitmap(sz, Some(pixels.as_ptr() as *const _), N * 4, &props)
            .ok()
    }
}

/// Finds the hardware DXGI adapter that actually drives the primary desktop monitor (`AttachedToDesktop`
/// covering `(0, 0)`). Prevents dual-GPU laptops with external monitors from rendering on a headless iGPU
/// and copying every frame cross-adapter over PCIe to the dGPU!
unsafe fn find_primary_output_adapter() -> Option<IDXGIAdapter1> {
    let f1: IDXGIFactory1 = unsafe { CreateDXGIFactory1().ok()? };
    let mut first_attached: Option<IDXGIAdapter1> = None;
    let mut first_hw: Option<IDXGIAdapter1> = None;
    for i in 0..16 {
        let Ok(adapter) = (unsafe { f1.EnumAdapters1(i) }) else {
            break;
        };
        let Ok(desc) = (unsafe { adapter.GetDesc1() }) else {
            continue;
        };
        if (desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32) != 0 {
            continue;
        }
        if first_hw.is_none() {
            first_hw = Some(adapter.clone());
        }
        for o in 0..8 {
            let Ok(output) = (unsafe { adapter.EnumOutputs(o) }) else {
                break;
            };
            if let Ok(od) = unsafe { output.GetDesc() } {
                if od.AttachedToDesktop.as_bool() {
                    if first_attached.is_none() {
                        first_attached = Some(adapter.clone());
                    }
                    let rc = od.DesktopCoordinates;
                    if rc.left <= 0 && rc.top <= 0 && rc.right > 0 && rc.bottom > 0 {
                        return Some(adapter);
                    }
                }
            }
        }
    }
    first_attached.or(first_hw)
}

impl GpuDevice {
    pub fn new() -> Result<Self> {
        Self::new_with_mode(RendererMode::Warp)
    }

    pub fn new_with_mode(mode: RendererMode) -> Result<Self> {
        unsafe {
            let levels = [D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0];
            let mut d3d_device: Option<ID3D11Device> = None;
            let mut actual_mode = mode;

            match mode {
                RendererMode::Warp => {
                    D3D11CreateDevice(
                        None,
                        D3D_DRIVER_TYPE_WARP,
                        windows::Win32::Foundation::HMODULE::default(),
                        D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                        Some(&levels),
                        D3D11_SDK_VERSION,
                        Some(&mut d3d_device),
                        None,
                        None,
                    )
                    .context("D3D11CreateDevice (WARP)")?;
                }
                RendererMode::MatchedHardware => {
                    let matched_adapter = find_primary_output_adapter();
                    let hr = if let Some(ref adapter) = matched_adapter {
                        D3D11CreateDevice(
                            adapter,
                            D3D_DRIVER_TYPE_UNKNOWN,
                            windows::Win32::Foundation::HMODULE::default(),
                            D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                            Some(&levels),
                            D3D11_SDK_VERSION,
                            Some(&mut d3d_device),
                            None,
                            None,
                        )
                    } else {
                        D3D11CreateDevice(
                            None,
                            D3D_DRIVER_TYPE_HARDWARE,
                            windows::Win32::Foundation::HMODULE::default(),
                            D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                            Some(&levels),
                            D3D11_SDK_VERSION,
                            Some(&mut d3d_device),
                            None,
                            None,
                        )
                    };
                    if hr.is_err() || d3d_device.is_none() {
                        actual_mode = RendererMode::Warp;
                        D3D11CreateDevice(
                            None,
                            D3D_DRIVER_TYPE_WARP,
                            windows::Win32::Foundation::HMODULE::default(),
                            D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                            Some(&levels),
                            D3D11_SDK_VERSION,
                            Some(&mut d3d_device),
                            None,
                            None,
                        )
                        .context("D3D11CreateDevice (MatchedHardware & WARP fallback)")?;
                    }
                }
            }

            let d3d_device = d3d_device.ok_or_else(|| anyhow!("missing ID3D11Device"))?;
            let dxgi_device: IDXGIDevice = d3d_device.cast()?;
            let dxgi_adapter = dxgi_device.GetAdapter()?;
            let dxgi_factory: IDXGIFactory2 = dxgi_adapter.GetParent()?;

            let adapter_desc = dxgi_adapter
                .GetDesc()
                .ok()
                .map(|d| {
                    let end = d
                        .Description
                        .iter()
                        .position(|&c| c == 0)
                        .unwrap_or(d.Description.len());
                    String::from_utf16_lossy(&d.Description[..end])
                })
                .unwrap_or_else(|| "Unknown".into());
            let renderer_name = match actual_mode {
                RendererMode::Warp => format!("WARP ({adapter_desc})"),
                RendererMode::MatchedHardware => format!("MatchedGPU ({adapter_desc})"),
            };

            let d2d_factory: ID2D1Factory1 =
                D2D1CreateFactory(D2D1_FACTORY_TYPE_SINGLE_THREADED, None)
                    .context("D2D1CreateFactory")?;
            let d2d_device = d2d_factory
                .CreateDevice(&dxgi_device)
                .context("CreateDevice(D2D)")?;
            let dcomp_device: IDCompositionDevice =
                DCompositionCreateDevice(&dxgi_device).context("DCompositionCreateDevice")?;
            let dwrite_factory: IDWriteFactory =
                DWriteCreateFactory(DWRITE_FACTORY_TYPE_SHARED).context("DWriteCreateFactory")?;
            let shared_upload_ctx = d2d_device
                .CreateDeviceContext(D2D1_DEVICE_CONTEXT_OPTIONS_NONE)
                .context("shared upload D2D ctx")?;
            let bake_ctx = d2d_device
                .CreateDeviceContext(D2D1_DEVICE_CONTEXT_OPTIONS_NONE)
                .context("glass panel bake D2D ctx")?;

            let style_props = D2D1_STROKE_STYLE_PROPERTIES {
                startCap: D2D1_CAP_STYLE_ROUND,
                endCap: D2D1_CAP_STYLE_ROUND,
                ..Default::default()
            };
            let round_stroke_style =
                ID2D1Factory::CreateStrokeStyle(&d2d_factory, &style_props, None).ok();
            let frosted_noise_bmp = create_frosted_noise_bitmap(&shared_upload_ctx);

            Ok(Self {
                d3d_device,
                dxgi_device,
                dxgi_factory,
                d2d_factory,
                d2d_device,
                dcomp_device,
                dwrite_factory,
                shared_upload_ctx,
                bake_ctx,
                round_stroke_style,
                renderer_mode: actual_mode,
                renderer_name,
                text_formats: Mutex::new(HashMap::with_capacity(32)),
                icon_bitmaps: Mutex::new(HashMap::with_capacity(64)),
                frosted_noise_bmp,
                frosted_wallpaper: Mutex::new(None),
                frosted_wallpaper_gen: std::sync::atomic::AtomicU64::new(0),
                screen_logical_size: Mutex::new((1920.0, 1080.0)),
            })
        }
    }

    pub fn text_format(
        &self,
        size: f32,
        weight: TextWeight,
        align: TextAlign,
        wrap: bool,
        v_center: bool,
    ) -> Result<IDWriteTextFormat> {
        let key = TextFormatKey {
            size_tenths: (size * 10.0).round().clamp(60.0, 2000.0) as u16,
            weight,
            align,
            wrap,
            v_center,
        };
        if let Some(existing) = self.text_formats.lock().get(&key) {
            return Ok(existing.clone());
        }

        let dw_weight = match weight {
            TextWeight::Normal => DWRITE_FONT_WEIGHT_NORMAL,
            TextWeight::Medium => DWRITE_FONT_WEIGHT_MEDIUM,
            TextWeight::SemiBold => DWRITE_FONT_WEIGHT_SEMI_BOLD,
            TextWeight::Bold => DWRITE_FONT_WEIGHT_BOLD,
        };

        let family: Vec<u16> = "Microsoft YaHei UI\0".encode_utf16().collect();
        let locale: Vec<u16> = "zh-CN\0".encode_utf16().collect();

        unsafe {
            let fmt = self.dwrite_factory.CreateTextFormat(
                PCWSTR(family.as_ptr()),
                None,
                dw_weight,
                DWRITE_FONT_STYLE_NORMAL,
                DWRITE_FONT_STRETCH_NORMAL,
                size,
                PCWSTR(locale.as_ptr()),
            )?;

            let ta = match align {
                TextAlign::Left => DWRITE_TEXT_ALIGNMENT_LEADING,
                TextAlign::Center => DWRITE_TEXT_ALIGNMENT_CENTER,
                TextAlign::Right => DWRITE_TEXT_ALIGNMENT_TRAILING,
            };
            let _ = fmt.SetTextAlignment(ta);
            let _ = fmt.SetParagraphAlignment(if v_center {
                DWRITE_PARAGRAPH_ALIGNMENT_CENTER
            } else {
                DWRITE_PARAGRAPH_ALIGNMENT_NEAR
            });
            let _ = fmt.SetWordWrapping(if wrap {
                DWRITE_WORD_WRAPPING_WRAP
            } else {
                DWRITE_WORD_WRAPPING_NO_WRAP
            });

            if !wrap {
                if let Ok(ellipsis) = self.dwrite_factory.CreateEllipsisTrimmingSign(&fmt) {
                    let trim = DWRITE_TRIMMING {
                        granularity: DWRITE_TRIMMING_GRANULARITY_CHARACTER,
                        delimiter: 0,
                        delimiterCount: 0,
                    };
                    let _ = fmt.SetTrimming(&trim, &ellipsis);
                }
            }

            self.text_formats.lock().insert(key, fmt.clone());
            Ok(fmt)
        }
    }

    /// Uploads a premultiplied BGRA32 icon bitmap ONCE onto the shared `ID2D1Device` so all windows
    /// can render it directly on the GPU with zero duplicate VRAM copies.
    pub fn get_or_upload_bgra(
        &self,
        key: &str,
        width: u32,
        height: u32,
        pixels: &[u8],
    ) -> Option<ID2D1Bitmap1> {
        if let Some(hit) = self.icon_bitmaps.lock().get(key) {
            return Some(hit.clone());
        }
        if width == 0 || height == 0 || pixels.len() < (width * height * 4) as usize {
            return None;
        }
        let props = D2D1_BITMAP_PROPERTIES1 {
            pixelFormat: D2D1_PIXEL_FORMAT {
                format: DXGI_FORMAT_B8G8R8A8_UNORM,
                alphaMode: D2D1_ALPHA_MODE_PREMULTIPLIED,
            },
            dpiX: 96.0,
            dpiY: 96.0,
            bitmapOptions: D2D1_BITMAP_OPTIONS_NONE,
            ..Default::default()
        };
        let sz = windows::Win32::Graphics::Direct2D::Common::D2D_SIZE_U { width, height };
        unsafe {
            let bmp = self
                .shared_upload_ctx
                .CreateBitmap(sz, Some(pixels.as_ptr() as *const _), width * 4, &props)
                .ok()?;
            let mut cache = self.icon_bitmaps.lock();
            if cache.len() >= 256 {
                cache.clear();
            }
            cache.insert(key.to_string(), bmp.clone());
            Some(bmp)
        }
    }

    pub fn get_cached_bitmap(&self, key: &str) -> Option<ID2D1Bitmap1> {
        self.icon_bitmaps.lock().get(key).cloned()
    }

    pub fn clear_bitmap_cache(&self) {
        self.icon_bitmaps.lock().clear();
    }

    /// Prunes stale dynamic `tray:*` GPU bitmaps whose HICON handle is no longer present,
    /// preventing unbounded VRAM growth across multi-day uptime. Returns number evicted.
    pub fn prune_stale_tray_bitmaps(&self, active_tray_keys: &std::collections::HashSet<String>) -> usize {
        let mut map = self.icon_bitmaps.lock();
        let before = map.len();
        map.retain(|k, _| !k.starts_with("tray:") || active_tray_keys.contains(k));
        before.saturating_sub(map.len())
    }

    pub fn cached_bitmap_count(&self) -> usize {
        self.icon_bitmaps.lock().len()
    }

    pub fn set_screen_logical_size(&self, w: f32, h: f32) {
        *self.screen_logical_size.lock() = (w.max(320.0), h.max(240.0));
    }

    pub fn screen_logical_size(&self) -> (f32, f32) {
        *self.screen_logical_size.lock()
    }

    pub fn frosted_noise_bitmap(&self) -> Option<ID2D1Bitmap1> {
        self.frosted_noise_bmp.clone()
    }

    /// Uploads the Gaussian-blurred vibrant desktop wallpaper ONCE to the shared `ID2D1Device`
    /// so every MacDesk window can sample pixel-aligned frosted glass refraction at 180Hz!
    pub fn set_frosted_wallpaper(&self, width: u32, height: u32, pixels: &[u8]) -> bool {
        if width == 0 || height == 0 || pixels.len() < (width * height * 4) as usize {
            return false;
        }
        let props = D2D1_BITMAP_PROPERTIES1 {
            pixelFormat: D2D1_PIXEL_FORMAT {
                format: DXGI_FORMAT_B8G8R8A8_UNORM,
                alphaMode: D2D1_ALPHA_MODE_PREMULTIPLIED,
            },
            dpiX: 96.0,
            dpiY: 96.0,
            bitmapOptions: D2D1_BITMAP_OPTIONS_NONE,
            ..Default::default()
        };
        let sz = windows::Win32::Graphics::Direct2D::Common::D2D_SIZE_U { width, height };
        let bmp_opt = unsafe {
            self.shared_upload_ctx
                .CreateBitmap(sz, Some(pixels.as_ptr() as *const _), width * 4, &props)
                .ok()
        };
        if let Some(bmp) = bmp_opt {
            let next_gen = self
                .frosted_wallpaper_gen
                .fetch_add(1, std::sync::atomic::Ordering::Relaxed)
                + 1;
            *self.frosted_wallpaper.lock() = Some((next_gen, bmp, width, height));
            true
        } else {
            false
        }
    }

    pub fn frosted_wallpaper(&self) -> Option<(u64, ID2D1Bitmap1, u32, u32)> {
        self.frosted_wallpaper.lock().clone()
    }

    pub fn frosted_wallpaper_gen(&self) -> u64 {
        self.frosted_wallpaper_gen
            .load(std::sync::atomic::Ordering::Relaxed)
    }

    pub fn commit_composition(&self) {
        unsafe {
            let _ = self.dcomp_device.Commit();
        }
    }

    pub fn trim_gpu_memory(&self) {
        unsafe {
            if let Ok(dev3) = self.dxgi_device.cast::<IDXGIDevice3>() {
                dev3.Trim();
            }
        }
    }
}

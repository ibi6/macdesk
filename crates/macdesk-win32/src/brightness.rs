use crate::util::to_wide;
use crate::windows::{get_gamma_brightness, set_gamma_brightness};
use parking_lot::Mutex;
use std::collections::HashMap;
use std::ffi::c_void;
use std::sync::OnceLock;
use windows::core::{BOOL, PCWSTR};
use windows::Win32::Devices::Display::{
    DestroyPhysicalMonitors, GetDisplayConfigBufferSizes, GetMonitorBrightness,
    GetNumberOfPhysicalMonitorsFromHMONITOR, GetPhysicalMonitorsFromHMONITOR,
    GetVCPFeatureAndVCPFeatureReply, QueryDisplayConfig, SetMonitorBrightness, SetVCPFeature,
    DISPLAYCONFIG_MODE_INFO, DISPLAYCONFIG_OUTPUT_TECHNOLOGY_DISPLAYPORT_EMBEDDED,
    DISPLAYCONFIG_OUTPUT_TECHNOLOGY_INTERNAL, DISPLAYCONFIG_OUTPUT_TECHNOLOGY_LVDS,
    DISPLAYCONFIG_OUTPUT_TECHNOLOGY_UDI_EMBEDDED, DISPLAYCONFIG_PATH_INFO, PHYSICAL_MONITOR,
    QDC_ONLY_ACTIVE_PATHS,
};
use windows::Win32::Foundation::{
    CloseHandle, ERROR_SUCCESS, GENERIC_READ, GENERIC_WRITE, HANDLE, LPARAM, POINT, RECT,
};
use windows::Win32::Graphics::Gdi::{
    EnumDisplayMonitors, GetMonitorInfoW, MonitorFromPoint, HDC, HMONITOR, MONITORINFO,
    MONITOR_DEFAULTTOPRIMARY,
};
use windows::Win32::Storage::FileSystem::{
    CreateFileW, FILE_FLAGS_AND_ATTRIBUTES, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
};
use windows::Win32::System::IO::DeviceIoControl;

const IOCTL_VIDEO_QUERY_SUPPORTED_BRIGHTNESS: u32 = 0x0023_0494;
const IOCTL_VIDEO_QUERY_DISPLAY_BRIGHTNESS: u32 = 0x0023_0498;
const IOCTL_VIDEO_SET_DISPLAY_BRIGHTNESS: u32 = 0x0023_049C;

const DISPLAYPOLICY_AC: u8 = 1;
const DISPLAYPOLICY_DC: u8 = 2;
const DISPLAYPOLICY_BOTH: u8 = 3;

const VCP_LUMINANCE: u8 = 0x10;
const MONITORINFOF_PRIMARY_FLAG: u32 = 1;

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct DisplayBrightness {
    uc_display_policy: u8,
    uc_ac_brightness: u8,
    uc_dc_brightness: u8,
}

#[derive(Debug, Clone, Copy)]
struct ActiveDisplayTopology {
    has_active_internal: bool,
    has_active_external: bool,
}

/// Queries active Windows display paths (<0.2ms) so a laptop plugged into an external monitor
/// in "Second Screen Only" / lid-closed mode NEVER falsely short-circuits onto the turned-off
/// internal `\\.\LCD` panel!
fn active_display_topology() -> ActiveDisplayTopology {
    let mut num_paths = 0u32;
    let mut num_modes = 0u32;
    unsafe {
        if GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, &mut num_paths, &mut num_modes)
            != ERROR_SUCCESS
            || num_paths == 0
        {
            return ActiveDisplayTopology {
                has_active_internal: true,
                has_active_external: true,
            };
        }
        let mut paths = vec![DISPLAYCONFIG_PATH_INFO::default(); num_paths as usize];
        let mut modes = vec![DISPLAYCONFIG_MODE_INFO::default(); num_modes.max(1) as usize];
        if QueryDisplayConfig(
            QDC_ONLY_ACTIVE_PATHS,
            &mut num_paths,
            paths.as_mut_ptr(),
            &mut num_modes,
            modes.as_mut_ptr(),
            None,
        ) != ERROR_SUCCESS
        {
            return ActiveDisplayTopology {
                has_active_internal: true,
                has_active_external: true,
            };
        }
        let mut has_internal = false;
        let mut has_external = false;
        for p in paths.iter().take(num_paths as usize) {
            let tech = p.targetInfo.outputTechnology;
            if tech == DISPLAYCONFIG_OUTPUT_TECHNOLOGY_INTERNAL
                || tech == DISPLAYCONFIG_OUTPUT_TECHNOLOGY_DISPLAYPORT_EMBEDDED
                || tech == DISPLAYCONFIG_OUTPUT_TECHNOLOGY_UDI_EMBEDDED
                || tech == DISPLAYCONFIG_OUTPUT_TECHNOLOGY_LVDS
            {
                has_internal = true;
            } else {
                has_external = true;
            }
        }
        ActiveDisplayTopology {
            has_active_internal: has_internal,
            has_active_external: has_external,
        }
    }
}

fn open_lcd_handle(write: bool) -> Option<HANDLE> {
    let path = to_wide(r"\\.\LCD");
    let access = if write {
        GENERIC_READ.0 | GENERIC_WRITE.0
    } else {
        GENERIC_READ.0
    };
    unsafe {
        let h = CreateFileW(
            PCWSTR(path.as_ptr()),
            access,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            None,
            OPEN_EXISTING,
            FILE_FLAGS_AND_ATTRIBUTES(0),
            None,
        )
        .ok()?;
        if h.is_invalid() {
            None
        } else {
            Some(h)
        }
    }
}

/// Cached ACPI/WMI hardware brightness level table for built-in laptop eDP/LCD panels.
fn lcd_supported_levels() -> &'static [u8] {
    static LEVELS: OnceLock<Vec<u8>> = OnceLock::new();
    LEVELS.get_or_init(|| {
        let Some(h) = open_lcd_handle(false) else {
            return Vec::new();
        };
        let mut buf = [0u8; 256];
        let mut ret = 0u32;
        let ok = unsafe {
            let r = DeviceIoControl(
                h,
                IOCTL_VIDEO_QUERY_SUPPORTED_BRIGHTNESS,
                None,
                0,
                Some(buf.as_mut_ptr() as *mut c_void),
                buf.len() as u32,
                Some(&mut ret),
                None,
            )
            .is_ok();
            let _ = CloseHandle(h);
            r
        };
        if ok && ret > 0 {
            let mut v = buf[..(ret as usize).min(buf.len())].to_vec();
            v.sort_unstable();
            v.dedup();
            v
        } else {
            Vec::new()
        }
    })
}

fn snap_to_lcd_level(pct: u8) -> u8 {
    let pct = pct.min(100);
    let levels = lcd_supported_levels();
    if levels.is_empty() {
        return pct;
    }
    *levels
        .iter()
        .min_by_key(|&&lvl| (lvl as i32 - pct as i32).abs())
        .unwrap_or(&pct)
}

/// Fast (<1ms) native kernel IOCTL query for laptop internal panels (`\\.\LCD`).
fn query_lcd_brightness() -> Option<i32> {
    let h = open_lcd_handle(false)?;
    let mut out = DisplayBrightness::default();
    let mut ret = 0u32;
    let ok = unsafe {
        let r = DeviceIoControl(
            h,
            IOCTL_VIDEO_QUERY_DISPLAY_BRIGHTNESS,
            None,
            0,
            Some(&mut out as *mut DisplayBrightness as *mut c_void),
            std::mem::size_of::<DisplayBrightness>() as u32,
            Some(&mut ret),
            None,
        )
        .is_ok();
        let _ = CloseHandle(h);
        r
    };
    if !ok || ret < 3 {
        return None;
    }
    let val = match out.uc_display_policy {
        DISPLAYPOLICY_AC => out.uc_ac_brightness,
        DISPLAYPOLICY_DC => out.uc_dc_brightness,
        _ => out.uc_ac_brightness.max(out.uc_dc_brightness),
    };
    Some((val as i32).clamp(0, 100))
}

/// Fast (<1ms) native kernel IOCTL brightness setter for laptop internal panels (`\\.\LCD`).
fn set_lcd_brightness(pct: u8) -> bool {
    let Some(h) = open_lcd_handle(true) else {
        return false;
    };
    let lvl = snap_to_lcd_level(pct);
    let inp = DisplayBrightness {
        uc_display_policy: DISPLAYPOLICY_BOTH,
        uc_ac_brightness: lvl,
        uc_dc_brightness: lvl,
    };
    let mut ret = 0u32;
    let ok = unsafe {
        let r = DeviceIoControl(
            h,
            IOCTL_VIDEO_SET_DISPLAY_BRIGHTNESS,
            Some(&inp as *const DisplayBrightness as *const c_void),
            std::mem::size_of::<DisplayBrightness>() as u32,
            None,
            0,
            Some(&mut ret),
            None,
        )
        .is_ok();
        let _ = CloseHandle(h);
        r
    };
    ok
}

/// Enumerates all active `HMONITOR`s with the primary monitor sorted first.
fn enum_all_hmonitors() -> Vec<HMONITOR> {
    unsafe extern "system" fn proc(
        hmon: HMONITOR,
        _hdc: HDC,
        _rect: *mut RECT,
        lparam: LPARAM,
    ) -> BOOL {
        let out = unsafe { &mut *(lparam.0 as *mut Vec<(HMONITOR, bool)>) };
        let mut mi = MONITORINFO {
            cbSize: std::mem::size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        let is_primary = unsafe { GetMonitorInfoW(hmon, &mut mi).as_bool() }
            && (mi.dwFlags & MONITORINFOF_PRIMARY_FLAG) != 0;
        out.push((hmon, is_primary));
        BOOL(1)
    }
    let mut list: Vec<(HMONITOR, bool)> = Vec::with_capacity(4);
    unsafe {
        let _ = EnumDisplayMonitors(
            None,
            None,
            Some(proc),
            LPARAM(&mut list as *mut Vec<(HMONITOR, bool)> as isize),
        );
    }
    list.sort_by_key(|(_, is_primary)| !*is_primary);
    let mut out: Vec<HMONITOR> = list.into_iter().map(|(h, _)| h).collect();
    if out.is_empty() {
        out.push(unsafe { MonitorFromPoint(POINT { x: 0, y: 0 }, MONITOR_DEFAULTTOPRIMARY) });
    }
    out
}

/// Caches DDC/CI `(min, max)` luminance range per `(hmon, phys_index)` so dragging the brightness
/// slider skips the redundant 40ms I2C read on every step and writes straight to the monitor!
fn ddc_range_cache() -> &'static Mutex<HashMap<(isize, usize), (u32, u32)>> {
    static CACHE: OnceLock<Mutex<HashMap<(isize, usize), (u32, u32)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::with_capacity(4)))
}

/// Clears cached DDC/CI ranges after display hotplug, DPI change, or power resume.
pub fn clear_ddc_cache() {
    ddc_range_cache().lock().clear();
}

unsafe fn read_phys_monitor_brightness(h: HANDLE) -> Option<(u32, u32, u32)> {
    let mut min_b = 0u32;
    let mut cur_b = 0u32;
    let mut max_b = 0u32;
    if unsafe { GetMonitorBrightness(h, &mut min_b, &mut cur_b, &mut max_b) } != 0 && max_b > min_b
    {
        return Some((min_b, cur_b, max_b));
    }
    // Fallback to raw MCCS VCP 0x10 (Luminance) for monitors whose high-level GetMonitorBrightness fails
    let mut vcur = 0u32;
    let mut vmax = 0u32;
    if unsafe { GetVCPFeatureAndVCPFeatureReply(h, VCP_LUMINANCE, None, &mut vcur, Some(&mut vmax)) }
        != 0
        && vmax > 0
    {
        return Some((0, vcur.min(vmax), vmax));
    }
    None
}

unsafe fn write_phys_monitor_brightness(h: HANDLE, val: u32) -> bool {
    if unsafe { SetMonitorBrightness(h, val) } != 0 {
        return true;
    }
    // Fallback to raw MCCS VCP 0x10 (Luminance)
    unsafe { SetVCPFeature(h, VCP_LUMINANCE, val) != 0 }
}

fn query_external_ddc_brightness() -> Option<i32> {
    unsafe {
        for hmon in enum_all_hmonitors() {
            let mut count = 0u32;
            if GetNumberOfPhysicalMonitorsFromHMONITOR(hmon, &mut count).is_err() || count == 0 {
                continue;
            }
            let mut mons = vec![PHYSICAL_MONITOR::default(); count as usize];
            if GetPhysicalMonitorsFromHMONITOR(hmon, &mut mons).is_err() {
                continue;
            }
            let mut found = None;
            for (idx, m) in mons.iter().enumerate() {
                if let Some((min_b, cur_b, max_b)) = read_phys_monitor_brightness(m.hPhysicalMonitor)
                {
                    ddc_range_cache()
                        .lock()
                        .insert((hmon.0 as isize, idx), (min_b, max_b));
                    let pct = (((cur_b.saturating_sub(min_b)) as f32 / (max_b - min_b) as f32)
                        * 100.0)
                        .round()
                        .clamp(0.0, 100.0) as i32;
                    found = Some(pct);
                    break;
                }
            }
            let _ = DestroyPhysicalMonitors(&mons);
            if found.is_some() {
                return found;
            }
        }
    }
    None
}

fn set_external_ddc_brightness(pct: u8) -> bool {
    let mut ddc_ok = false;
    unsafe {
        for hmon in enum_all_hmonitors() {
            let mut count = 0u32;
            if GetNumberOfPhysicalMonitorsFromHMONITOR(hmon, &mut count).is_err() || count == 0 {
                continue;
            }
            let mut mons = vec![PHYSICAL_MONITOR::default(); count as usize];
            if GetPhysicalMonitorsFromHMONITOR(hmon, &mut mons).is_err() {
                continue;
            }
            for (idx, m) in mons.iter().enumerate() {
                let key = (hmon.0 as isize, idx);
                let cached = ddc_range_cache().lock().get(&key).copied();
                let mut wrote = false;

                if let Some((min_b, max_b)) = cached {
                    let val = min_b
                        + (((max_b - min_b) as f32) * (pct as f32 / 100.0)).round() as u32;
                    if write_phys_monitor_brightness(m.hPhysicalMonitor, val) {
                        wrote = true;
                    } else {
                        ddc_range_cache().lock().remove(&key);
                    }
                }

                if !wrote {
                    if let Some((min_b, _cur_b, max_b)) =
                        read_phys_monitor_brightness(m.hPhysicalMonitor)
                    {
                        ddc_range_cache().lock().insert(key, (min_b, max_b));
                        let val = min_b
                            + (((max_b - min_b) as f32) * (pct as f32 / 100.0)).round() as u32;
                        if write_phys_monitor_brightness(m.hPhysicalMonitor, val) {
                            wrote = true;
                        }
                    }
                }

                if wrote {
                    ddc_ok = true;
                }
            }
            let _ = DestroyPhysicalMonitors(&mons);
        }
    }
    ddc_ok
}

/// Queries active display brightness in [0, 100]:
/// - External-only desktop or laptop in "Second Screen Only" -> reads real DDC/CI (VCP 0x10)
/// - Internal laptop panel only -> reads <1ms `\\.\LCD` IOCTL
/// - Multi-monitor (internal + external) -> reads primary display first
/// - Monitor without DDC/CI -> returns active software gamma brightness percentage
pub fn query_ddc_brightness() -> i32 {
    let topo = active_display_topology();
    if topo.has_active_external {
        if let Some(ext) = query_external_ddc_brightness() {
            return ext;
        }
    }
    if topo.has_active_internal {
        if let Some(lcd) = query_lcd_brightness() {
            return lcd;
        }
    }
    // Fallback: software gamma brightness (always responsive even if monitor OSD disabled DDC/CI)
    get_gamma_brightness() as i32
}

/// Sets active display brightness in [0, 100]:
/// - Updates built-in laptop panel via <1ms `\\.\LCD` ONLY when an internal display path is active.
/// - Updates all active external monitors via fast cached DDC/CI (`SetMonitorBrightness` + VCP 0x10).
/// - If hardware control is unavailable (e.g. DDC/CI disabled in OSD / adapter blocks I2C),
///   gracefully falls back to hardware Display LUT Gamma dimming (cooperating with Night Shift!).
pub fn set_ddc_brightness(pct: u8) -> bool {
    let pct = pct.min(100);
    let topo = active_display_topology();

    let mut hw_ok = false;
    if topo.has_active_internal {
        hw_ok |= set_lcd_brightness(pct);
    }
    if topo.has_active_external || !topo.has_active_internal {
        hw_ok |= set_external_ddc_brightness(pct);
    }

    if hw_ok {
        // Real hardware backlight succeeded -> keep gamma LUT at pure 100% (preserves Night Shift!)
        set_gamma_brightness(100);
        true
    } else {
        // Monitor does not support/enable DDC/CI -> smooth software LUT dimming fallback!
        set_gamma_brightness(pct);
        true
    }
}

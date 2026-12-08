use crate::util::to_wide;
use std::ffi::c_void;
use std::sync::OnceLock;
use windows::core::{BOOL, PCWSTR};
use windows::Win32::Devices::Display::{
    DestroyPhysicalMonitors, GetMonitorBrightness, GetNumberOfPhysicalMonitorsFromHMONITOR,
    GetPhysicalMonitorsFromHMONITOR, SetMonitorBrightness, PHYSICAL_MONITOR,
};
use windows::Win32::Foundation::{CloseHandle, GENERIC_READ, GENERIC_WRITE, HANDLE, LPARAM, POINT, RECT};
use windows::Win32::Graphics::Gdi::{
    EnumDisplayMonitors, MonitorFromPoint, HDC, HMONITOR, MONITOR_DEFAULTTOPRIMARY,
};
use windows::Win32::Storage::FileSystem::{
    CreateFileW, FILE_FLAGS_AND_ATTRIBUTES, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
};
use windows::Win32::System::IO::DeviceIoControl;
use windows::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_CMONITORS};

const IOCTL_VIDEO_QUERY_SUPPORTED_BRIGHTNESS: u32 = 0x0023_0494;
const IOCTL_VIDEO_QUERY_DISPLAY_BRIGHTNESS: u32 = 0x0023_0498;
const IOCTL_VIDEO_SET_DISPLAY_BRIGHTNESS: u32 = 0x0023_049C;

const DISPLAYPOLICY_AC: u8 = 1;
const DISPLAYPOLICY_DC: u8 = 2;
const DISPLAYPOLICY_BOTH: u8 = 3;

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct DisplayBrightness {
    uc_display_policy: u8,
    uc_ac_brightness: u8,
    uc_dc_brightness: u8,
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

fn enum_all_hmonitors() -> Vec<HMONITOR> {
    unsafe extern "system" fn proc(
        hmon: HMONITOR,
        _hdc: HDC,
        _rect: *mut RECT,
        lparam: LPARAM,
    ) -> BOOL {
        let out = unsafe { &mut *(lparam.0 as *mut Vec<HMONITOR>) };
        out.push(hmon);
        BOOL(1)
    }
    let mut list = Vec::with_capacity(4);
    unsafe {
        let _ = EnumDisplayMonitors(
            None,
            None,
            Some(proc),
            LPARAM(&mut list as *mut Vec<HMONITOR> as isize),
        );
    }
    if list.is_empty() {
        list.push(unsafe { MonitorFromPoint(POINT { x: 0, y: 0 }, MONITOR_DEFAULTTOPRIMARY) });
    }
    list
}

/// Queries display brightness in [0, 100], preferring <1ms native `\\.\LCD` IOCTL on laptops
/// and falling back cleanly to external monitor DDC/CI. Returns -1 if unsupported.
pub fn query_ddc_brightness() -> i32 {
    if let Some(lcd) = query_lcd_brightness() {
        return lcd;
    }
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
            let mut found = -1;
            for m in &mons {
                let mut min_b = 0u32;
                let mut cur_b = 0u32;
                let mut max_b = 0u32;
                if GetMonitorBrightness(m.hPhysicalMonitor, &mut min_b, &mut cur_b, &mut max_b) != 0
                    && max_b > min_b
                {
                    found = (((cur_b.saturating_sub(min_b)) as f32 / (max_b - min_b) as f32) * 100.0)
                        .round()
                        .clamp(0.0, 100.0) as i32;
                    break;
                }
            }
            let _ = DestroyPhysicalMonitors(&mons);
            if found >= 0 {
                return found;
            }
        }
        -1
    }
}

/// Sets display brightness in [0, 100]:
/// - On laptops with built-in LCD/eDP panels: uses <1ms native `\\.\LCD` IOCTL directly.
/// - On single-screen laptops, avoids the 120ms redundant DDC/CI penalty!
/// - On desktop monitors or multi-monitor setups: also updates external monitors via DDC/CI.
pub fn set_ddc_brightness(pct: u8) -> bool {
    let pct = pct.min(100);
    let lcd_ok = set_lcd_brightness(pct);
    let mon_count = unsafe { GetSystemMetrics(SM_CMONITORS) };
    if lcd_ok && mon_count <= 1 {
        return true;
    }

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
            for m in &mons {
                let mut min_b = 0u32;
                let mut cur_b = 0u32;
                let mut max_b = 0u32;
                if GetMonitorBrightness(m.hPhysicalMonitor, &mut min_b, &mut cur_b, &mut max_b) != 0
                    && max_b > min_b
                {
                    let val = min_b
                        + (((max_b - min_b) as f32) * (pct as f32 / 100.0)).round() as u32;
                    if SetMonitorBrightness(m.hPhysicalMonitor, val) != 0 {
                        ddc_ok = true;
                    }
                }
            }
            let _ = DestroyPhysicalMonitors(&mons);
        }
    }
    lcd_ok || ddc_ok
}

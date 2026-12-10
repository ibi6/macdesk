use crate::util::{from_wide_slice, to_wide};
use macdesk_core::state::{PeripheralBattery, PeripheralKind};
use parking_lot::Mutex;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::LazyLock;
use std::time::{Duration, Instant};
use windows::core::{GUID, PCWSTR};
use windows::Win32::Devices::DeviceAndDriverInstallation::{
    SetupDiDestroyDeviceInfoList, SetupDiEnumDeviceInterfaces, SetupDiGetClassDevsW,
    SetupDiGetDeviceInterfaceDetailW, DIGCF_DEVICEINTERFACE, DIGCF_PRESENT,
    SP_DEVICE_INTERFACE_DATA, SP_DEVICE_INTERFACE_DETAIL_DATA_W,
};
use windows::Win32::Devices::HumanInterfaceDevice::{
    HidD_FlushQueue, HidD_FreePreparsedData, HidD_GetAttributes, HidD_GetFeature, HidD_GetHidGuid,
    HidD_GetPreparsedData, HidD_GetProductString, HidD_SetFeature, HidP_GetButtonCaps,
    HidP_GetCaps, HidP_GetScaledUsageValue, HidP_GetUsageValue, HidP_GetValueCaps, HidP_Feature,
    HidP_Input, HidP_Output, HIDD_ATTRIBUTES, HIDP_BUTTON_CAPS, HIDP_CAPS, HIDP_VALUE_CAPS,
    PHIDP_PREPARSED_DATA,
};
use windows::Win32::Foundation::{
    CloseHandle, GetLastError, ERROR_IO_PENDING, HANDLE, INVALID_HANDLE_VALUE, WAIT_OBJECT_0,
};
use windows::Win32::Storage::FileSystem::{
    CreateFileW, ReadFile, WriteFile, FILE_FLAGS_AND_ATTRIBUTES, FILE_FLAG_OVERLAPPED,
    FILE_GENERIC_READ, FILE_GENERIC_WRITE, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
};
use windows::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};
use windows::Win32::System::Threading::{CreateEventW, WaitForSingleObject};
use windows::Win32::UI::WindowsAndMessaging::{
    RegisterDeviceNotificationW, UnregisterDeviceNotification, DBT_DEVTYP_DEVICEINTERFACE,
    DEVICE_NOTIFY_WINDOW_HANDLE, DEV_BROADCAST_DEVICEINTERFACE_W, HDEVNOTIFY,
};

const VID_LOGITECH: u16 = 0x046D;
const VID_RAZER: u16 = 0x1532;
const VID_SONY: u16 = 0x054C;
const VID_COMPX: u16 = 0x3554;
const VID_AULA_CB_WIRELESS: u16 = 0x089D;
const VID_AULA_CB_WIRED: u16 = 0x088D;

/// Generic Device Controls page / Battery Strength usage. Windows itself reads wireless HID
/// peripherals through this standard usage, so one vendor-agnostic backend covers the long tail of
/// 2.4G mice and keyboards (Rapoo VT3, CHERRY MX 3.0S, Keychron, …) that never publish a protocol.
const USAGE_PAGE_GENERIC_DEVICE_CONTROLS: u16 = 0x0006;
const USAGE_BATTERY_STRENGTH: u16 = 0x0020;

/// Wireless 2.4G mice aggressively enter idle RF sleep after 10-60s of stillness.
/// Keep a plugged-in dongle displayed as online during a 5-minute standby grace window
/// while triggering a wake-on-mouse-activity re-poll the moment the user moves the mouse!
const HID_SLEEP_GRACE_SECS: u64 = 5 * 60;

#[derive(Clone)]
struct CachedHidBattery {
    name: String,
    kind: PeripheralKind,
    percent: u8,
    charging: bool,
    source: String,
    updated_at: Instant,
    last_asleep: bool,
}

static HID_BATTERY_CACHE: LazyLock<Mutex<HashMap<String, CachedHidBattery>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static ANY_HID_ASLEEP: AtomicBool = AtomicBool::new(false);

/// Lock-free 1ns hint: true if any plugged-in 2.4G HID peripheral was asleep on the last scan.
pub fn has_sleeping_hid_peripherals() -> bool {
    ANY_HID_ASLEEP.load(Ordering::Relaxed)
}

/// RAII handle for `RegisterDeviceNotificationW(GUID_DEVINTERFACE_HID)` so Windows pushes
/// immediate `DBT_DEVICEARRIVAL` / `DBT_DEVICEREMOVECOMPLETE` messages on USB/2.4G/BT HID hotplug.
pub struct HidNotifyGuard(isize);

impl Drop for HidNotifyGuard {
    fn drop(&mut self) {
        if self.0 != 0 {
            unsafe {
                let _ = UnregisterDeviceNotification(HDEVNOTIFY(self.0 as *mut _));
            }
        }
    }
}

pub fn register_hid_device_notifications(hwnd_raw: isize) -> Option<HidNotifyGuard> {
    if hwnd_raw == 0 {
        return None;
    }
    unsafe {
        let mut filter = DEV_BROADCAST_DEVICEINTERFACE_W {
            dbcc_size: std::mem::size_of::<DEV_BROADCAST_DEVICEINTERFACE_W>() as u32,
            dbcc_devicetype: DBT_DEVTYP_DEVICEINTERFACE.0,
            dbcc_reserved: 0,
            dbcc_classguid: HidD_GetHidGuid(),
            dbcc_name: [0u16; 1],
        };
        let handle = RegisterDeviceNotificationW(
            HANDLE(hwnd_raw as *mut _),
            &mut filter as *mut _ as *const _,
            DEVICE_NOTIFY_WINDOW_HANDLE,
        )
        .ok()?;
        if handle.is_invalid() || handle.0.is_null() {
            None
        } else {
            Some(HidNotifyGuard(handle.0 as isize))
        }
    }
}

struct HidHandle(HANDLE);
impl Drop for HidHandle {
    fn drop(&mut self) {
        if !self.0.is_invalid() && self.0 != INVALID_HANDLE_VALUE {
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }
}

struct EventHandle(HANDLE);
impl Drop for EventHandle {
    fn drop(&mut self) {
        if !self.0.is_invalid() && !self.0.0.is_null() {
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }
}

struct HidInterfaceInfo {
    path: String,
    vid: u16,
    pid: u16,
    usage_page: u16,
    usage: u16,
    in_len: usize,
    out_len: usize,
    feat_len: usize,
    report_ids_in: Vec<u8>,
    report_ids_out: Vec<u8>,
    product: String,
    battery_caps: Vec<BatteryUsageCaps>,
}

/// A standard "Battery Strength" value collection advertised by a HID interface. Feature reports are
/// preferred (the device answers on demand); input reports are only read when nothing else exists.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct BatteryUsageCaps {
    report_id: u8,
    feature: bool,
    logical_max: i32,
}

fn is_battery_strength(usage_page: u16, usage: u16) -> bool {
    usage_page == USAGE_PAGE_GENERIC_DEVICE_CONTROLS && usage == USAGE_BATTERY_STRENGTH
}

fn value_cap_usage(cap: &HIDP_VALUE_CAPS) -> Option<u16> {
    if cap.IsRange {
        None
    } else {
        // SAFETY: `IsRange == false` means the union holds the single-usage variant.
        Some(unsafe { cap.Anonymous.NotRange.Usage })
    }
}

fn collect_battery_caps(caps: &[HIDP_VALUE_CAPS], feature: bool) -> Vec<BatteryUsageCaps> {
    let mut out = Vec::new();
    for cap in caps {
        if !value_cap_usage(cap).is_some_and(|usage| is_battery_strength(cap.UsagePage, usage)) {
            continue;
        }
        let entry = BatteryUsageCaps {
            report_id: cap.ReportID,
            feature,
            logical_max: cap.LogicalMax,
        };
        if !out.contains(&entry) {
            out.push(entry);
        }
    }
    out
}

/// Normalises a raw Battery Strength reading. Some devices use the documented 0..100 range, others
/// report 0..255 or 0..10; `logical_max` from the report descriptor gives the divisor.
pub(crate) fn battery_percent_from_raw(raw: i64, logical_max: i32) -> Option<u8> {
    if raw <= 0 {
        return None;
    }
    let max = if logical_max > 1 { logical_max as i64 } else { 100 };
    let pct = if max == 100 {
        raw
    } else {
        (raw * 100 + max / 2) / max
    };
    Some(pct.clamp(1, 100) as u8)
}

/// Friendly fallbacks for vendors whose product string is only "2.4G Wireless Receiver".
fn vendor_label(vid: u16) -> Option<&'static str> {
    match vid {
        0x24AE => Some("雷柏"),
        0x046A => Some("CHERRY"),
        0x04D9 => Some("Holtek"),
        0x05AC => Some("Apple"),
        0x0C45 => Some("SINO WEALTH"),
        _ => None,
    }
}

/// Issue #18 reported these exact devices; the model hint only fills in when the HID product
/// string is missing or a bare receiver name, never overriding a real name.
fn model_hint(vid: u16, pid: u16) -> Option<&'static str> {
    match (vid, pid) {
        (0x24AE, 0x1412) => Some("Rapoo VT3"),
        (0x046A, 0x00EA) | (0x046A, 0x00E3) => Some("CHERRY MX 3.0S"),
        _ => None,
    }
}

fn open_hid_meta(path: &str) -> Option<HidHandle> {
    let w = to_wide(path);
    let h = unsafe {
        CreateFileW(
            PCWSTR(w.as_ptr()),
            0,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            None,
            OPEN_EXISTING,
            FILE_FLAGS_AND_ATTRIBUTES(0),
            None,
        )
        .ok()?
    };
    if h.is_invalid() || h == INVALID_HANDLE_VALUE {
        None
    } else {
        Some(HidHandle(h))
    }
}

fn open_hid_rw_overlapped(path: &str) -> Option<HidHandle> {
    let w = to_wide(path);
    let h = unsafe {
        CreateFileW(
            PCWSTR(w.as_ptr()),
            FILE_GENERIC_READ.0 | FILE_GENERIC_WRITE.0,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            None,
            OPEN_EXISTING,
            FILE_FLAG_OVERLAPPED,
            None,
        )
        .ok()?
    };
    if h.is_invalid() || h == INVALID_HANDLE_VALUE {
        None
    } else {
        Some(HidHandle(h))
    }
}

fn open_hid_ro_overlapped(path: &str) -> Option<HidHandle> {
    let w = to_wide(path);
    let h = unsafe {
        CreateFileW(
            PCWSTR(w.as_ptr()),
            FILE_GENERIC_READ.0,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            None,
            OPEN_EXISTING,
            FILE_FLAG_OVERLAPPED,
            None,
        )
        .ok()?
    };
    if h.is_invalid() || h == INVALID_HANDLE_VALUE {
        None
    } else {
        Some(HidHandle(h))
    }
}

fn collect_report_ids(ppd: PHIDP_PREPARSED_DATA, caps: &HIDP_CAPS) -> (Vec<u8>, Vec<u8>) {
    let mut in_ids = Vec::new();
    let mut out_ids = Vec::new();
    unsafe {
        if caps.NumberInputValueCaps > 0 {
            let mut n = caps.NumberInputValueCaps;
            let mut v = vec![HIDP_VALUE_CAPS::default(); n as usize];
            if HidP_GetValueCaps(HidP_Input, v.as_mut_ptr(), &mut n, ppd).is_ok() {
                for c in &v[..n as usize] {
                    if !in_ids.contains(&c.ReportID) {
                        in_ids.push(c.ReportID);
                    }
                }
            }
        }
        if caps.NumberInputButtonCaps > 0 {
            let mut n = caps.NumberInputButtonCaps;
            let mut b = vec![HIDP_BUTTON_CAPS::default(); n as usize];
            if HidP_GetButtonCaps(HidP_Input, b.as_mut_ptr(), &mut n, ppd).is_ok() {
                for c in &b[..n as usize] {
                    if !in_ids.contains(&c.ReportID) {
                        in_ids.push(c.ReportID);
                    }
                }
            }
        }
        if caps.NumberOutputValueCaps > 0 {
            let mut n = caps.NumberOutputValueCaps;
            let mut v = vec![HIDP_VALUE_CAPS::default(); n as usize];
            if HidP_GetValueCaps(HidP_Output, v.as_mut_ptr(), &mut n, ppd).is_ok() {
                for c in &v[..n as usize] {
                    if !out_ids.contains(&c.ReportID) {
                        out_ids.push(c.ReportID);
                    }
                }
            }
        }
        if caps.NumberOutputButtonCaps > 0 {
            let mut n = caps.NumberOutputButtonCaps;
            let mut b = vec![HIDP_BUTTON_CAPS::default(); n as usize];
            if HidP_GetButtonCaps(HidP_Output, b.as_mut_ptr(), &mut n, ppd).is_ok() {
                for c in &b[..n as usize] {
                    if !out_ids.contains(&c.ReportID) {
                        out_ids.push(c.ReportID);
                    }
                }
            }
        }
    }
    (in_ids, out_ids)
}

/// Feature collections first (polled on demand), input collections as a fallback.
fn collect_all_battery_caps(ppd: PHIDP_PREPARSED_DATA, caps: &HIDP_CAPS) -> Vec<BatteryUsageCaps> {
    let mut out = Vec::new();
    unsafe {
        if caps.NumberFeatureValueCaps > 0 {
            let mut n = caps.NumberFeatureValueCaps;
            let mut v = vec![HIDP_VALUE_CAPS::default(); n as usize];
            if HidP_GetValueCaps(HidP_Feature, v.as_mut_ptr(), &mut n, ppd).is_ok() {
                out.extend(collect_battery_caps(&v[..n as usize], true));
            }
        }
        if caps.NumberInputValueCaps > 0 {
            let mut n = caps.NumberInputValueCaps;
            let mut v = vec![HIDP_VALUE_CAPS::default(); n as usize];
            if HidP_GetValueCaps(HidP_Input, v.as_mut_ptr(), &mut n, ppd).is_ok() {
                out.extend(collect_battery_caps(&v[..n as usize], false));
            }
        }
    }
    out
}

fn is_supported_vid(vid: u16) -> bool {
    matches!(
        vid,
        VID_LOGITECH
            | VID_RAZER
            | VID_SONY
            | VID_COMPX
            | VID_AULA_CB_WIRELESS
            | VID_AULA_CB_WIRED
    )
}

fn enumerate_supported_hid_interfaces() -> Vec<HidInterfaceInfo> {
    enumerate_hid_interfaces(true)
}

/// `only_relevant == false` keeps every present HID collection, which is what the diagnostics
/// example needs so an unsupported device can still be inspected (issue #18).
fn enumerate_hid_interfaces(only_relevant: bool) -> Vec<HidInterfaceInfo> {
    let mut out = Vec::new();
    unsafe {
        let hid_guid: GUID = HidD_GetHidGuid();
        let Ok(dev_info) = SetupDiGetClassDevsW(
            Some(&hid_guid),
            PCWSTR::null(),
            None,
            DIGCF_PRESENT | DIGCF_DEVICEINTERFACE,
        ) else {
            return out;
        };

        let mut idx = 0u32;
        loop {
            let mut if_data = SP_DEVICE_INTERFACE_DATA {
                cbSize: std::mem::size_of::<SP_DEVICE_INTERFACE_DATA>() as u32,
                ..Default::default()
            };
            if SetupDiEnumDeviceInterfaces(dev_info, None, &hid_guid, idx, &mut if_data).is_err() {
                break;
            }
            idx += 1;

            let mut req_size = 0u32;
            let _ = SetupDiGetDeviceInterfaceDetailW(
                dev_info,
                &if_data,
                None,
                0,
                Some(&mut req_size),
                None,
            );
            if req_size < 8 || req_size > 8192 {
                continue;
            }
            let mut buf = vec![0u8; req_size as usize];
            let detail_ptr = buf.as_mut_ptr() as *mut SP_DEVICE_INTERFACE_DETAIL_DATA_W;
            (*detail_ptr).cbSize = std::mem::size_of::<SP_DEVICE_INTERFACE_DETAIL_DATA_W>() as u32;
            if SetupDiGetDeviceInterfaceDetailW(
                dev_info,
                &if_data,
                Some(detail_ptr),
                req_size,
                None,
                None,
            )
            .is_err()
            {
                continue;
            }
            let path_ptr = &(*detail_ptr).DevicePath as *const u16;
            let max_u16 = (req_size as usize).saturating_sub(4) / 2;
            let slice = std::slice::from_raw_parts(path_ptr, max_u16);
            let path = from_wide_slice(slice);
            if path.is_empty() {
                continue;
            }

            // Known vendors are probed with their own protocol; everything else is only opened to
            // check whether the report descriptor advertises the standard Battery Strength usage.
            // A zero-access metadata handle costs microseconds, and this scan runs every 30s.
            let Some(h) = open_hid_meta(&path) else {
                continue;
            };
            let mut attr = HIDD_ATTRIBUTES {
                Size: std::mem::size_of::<HIDD_ATTRIBUTES>() as u32,
                ..Default::default()
            };
            if !HidD_GetAttributes(h.0, &mut attr) {
                continue;
            }
            let known_vendor = is_supported_vid(attr.VendorID);
            let mut ppd = PHIDP_PREPARSED_DATA::default();
            if !HidD_GetPreparsedData(h.0, &mut ppd) {
                continue;
            }
            let mut caps = HIDP_CAPS::default();
            let caps_ok = HidP_GetCaps(ppd, &mut caps).is_ok();
            let (report_ids_in, report_ids_out) = if caps_ok {
                collect_report_ids(ppd, &caps)
            } else {
                (Vec::new(), Vec::new())
            };
            // Unknown vendor: only keep the interface when it advertises the standard battery usage,
            // otherwise every HID keyboard in the machine would show up as a peripheral.
            let battery_caps = if caps_ok && !known_vendor {
                collect_all_battery_caps(ppd, &caps)
            } else {
                Vec::new()
            };
            let _ = HidD_FreePreparsedData(ppd);
            if !caps_ok || (only_relevant && !known_vendor && battery_caps.is_empty()) {
                continue;
            }

            let mut wprod = [0u16; 128];
            let product = if HidD_GetProductString(
                h.0,
                wprod.as_mut_ptr() as *mut _,
                (wprod.len() * 2) as u32,
            ) {
                from_wide_slice(&wprod).trim().to_string()
            } else {
                String::new()
            };

            out.push(HidInterfaceInfo {
                path,
                vid: attr.VendorID,
                pid: attr.ProductID,
                usage_page: caps.UsagePage,
                usage: caps.Usage,
                in_len: caps.InputReportByteLength as usize,
                out_len: caps.OutputReportByteLength as usize,
                feat_len: caps.FeatureReportByteLength as usize,
                report_ids_in,
                report_ids_out,
                product,
                battery_caps,
            });
        }

        let _ = SetupDiDestroyDeviceInfoList(dev_info);
    }
    out
}

fn hid_write_overlapped(h: HANDLE, data: &[u8], timeout_ms: u32) -> bool {
    unsafe {
        let Ok(ev) = CreateEventW(None, true, false, PCWSTR::null()) else {
            return false;
        };
        let _ev_guard = EventHandle(ev);
        let mut ov = OVERLAPPED {
            hEvent: ev,
            ..Default::default()
        };
        let mut written = 0u32;
        if WriteFile(h, Some(data), Some(&mut written), Some(&mut ov)).is_ok() {
            return written > 0;
        }
        if GetLastError() != ERROR_IO_PENDING {
            return false;
        }
        if WaitForSingleObject(ev, timeout_ms) == WAIT_OBJECT_0 {
            GetOverlappedResult(h, &ov, &mut written, false).is_ok() && written > 0
        } else {
            let _ = CancelIoEx(h, Some(&ov));
            let _ = GetOverlappedResult(h, &ov, &mut written, true);
            false
        }
    }
}

fn hid_read_overlapped(h: HANDLE, buf: &mut [u8], timeout_ms: u32) -> usize {
    unsafe {
        let Ok(ev) = CreateEventW(None, true, false, PCWSTR::null()) else {
            return 0;
        };
        let _ev_guard = EventHandle(ev);
        let mut ov = OVERLAPPED {
            hEvent: ev,
            ..Default::default()
        };
        let mut read = 0u32;
        if ReadFile(h, Some(buf), Some(&mut read), Some(&mut ov)).is_ok() {
            return read as usize;
        }
        if GetLastError() != ERROR_IO_PENDING {
            return 0;
        }
        if WaitForSingleObject(ev, timeout_ms) == WAIT_OBJECT_0 {
            if GetOverlappedResult(h, &ov, &mut read, false).is_ok() {
                read as usize
            } else {
                0
            }
        } else {
            let _ = CancelIoEx(h, Some(&ov));
            let _ = GetOverlappedResult(h, &ov, &mut read, true);
            0
        }
    }
}

/// Issues a single overlapped HID request, arming `ReadFile` BEFORE `WriteFile` so ultra-fast
/// 2.4G dongle replies are never missed between write completion and read submission.
fn hid_exchange<F>(
    h: HANDLE,
    req: &[u8],
    in_len: usize,
    timeout_ms: u32,
    mut predicate: F,
) -> Option<Vec<u8>>
where
    F: FnMut(&[u8]) -> bool,
{
    if in_len == 0 {
        return None;
    }
    unsafe {
        let _ = HidD_FlushQueue(h);
        let Ok(ev_r) = CreateEventW(None, true, false, PCWSTR::null()) else {
            return None;
        };
        let _ev_guard = EventHandle(ev_r);
        let mut ov_r = OVERLAPPED {
            hEvent: ev_r,
            ..Default::default()
        };
        let mut buf = vec![0u8; in_len];
        let mut read = 0u32;
        let mut read_pending = false;
        let mut read_ready = false;

        if ReadFile(h, Some(&mut buf), Some(&mut read), Some(&mut ov_r)).is_ok() {
            read_ready = true;
        } else if GetLastError() == ERROR_IO_PENDING {
            read_pending = true;
        }

        if !hid_write_overlapped(h, req, 150) {
            if read_pending {
                let _ = CancelIoEx(h, Some(&ov_r));
                let _ = GetOverlappedResult(h, &ov_r, &mut read, true);
            }
            return None;
        }

        let deadline = Instant::now() + Duration::from_millis(timeout_ms as u64);
        for attempt in 0..8 {
            let n = if attempt == 0 && (read_ready || read_pending) {
                if read_ready {
                    read as usize
                } else {
                    let rem = deadline.saturating_duration_since(Instant::now());
                    if rem.is_zero() {
                        let _ = CancelIoEx(h, Some(&ov_r));
                        let _ = GetOverlappedResult(h, &ov_r, &mut read, true);
                        return None;
                    }
                    if WaitForSingleObject(ev_r, rem.as_millis().clamp(20, 220) as u32)
                        == WAIT_OBJECT_0
                    {
                        if GetOverlappedResult(h, &ov_r, &mut read, false).is_ok() {
                            read as usize
                        } else {
                            0
                        }
                    } else {
                        let _ = CancelIoEx(h, Some(&ov_r));
                        let _ = GetOverlappedResult(h, &ov_r, &mut read, true);
                        0
                    }
                }
            } else {
                let rem = deadline.saturating_duration_since(Instant::now());
                if rem.is_zero() {
                    break;
                }
                buf.fill(0);
                hid_read_overlapped(h, &mut buf, rem.as_millis().clamp(20, 220) as u32)
            };
            if n == 0 {
                break;
            }
            if predicate(&buf[..n]) {
                buf.truncate(n);
                return Some(buf);
            }
        }
        None
    }
}

// =========================================================================
// Backend 1: Logitech HID++ 2.0 (Lightspeed / Logi Bolt / Unifying / Wired)
// =========================================================================
const HIDPP_SW_ID: u8 = 0x0A;

pub(crate) fn parse_hidpp_unified_battery(params: &[u8]) -> Option<(u8, bool)> {
    if params.len() < 3 {
        return None;
    }
    let pct = params[0];
    let status = params[2];
    if pct == 0 || pct > 100 {
        return None;
    }
    let charging = matches!(status, 1..=4);
    Some((pct, charging))
}

pub(crate) fn parse_hidpp_battery_status(params: &[u8]) -> Option<(u8, bool)> {
    if params.len() < 3 {
        return None;
    }
    let pct = params[0];
    let status = params[2];
    if pct == 0 || pct > 100 {
        return None;
    }
    let charging = matches!(status, 1..=4);
    Some((pct, charging))
}

fn hidpp_exchange(
    h: HANDLE,
    long_report: bool,
    dev_idx: u8,
    feat_idx: u8,
    func_id: u8,
    params: &[u8],
) -> Option<Vec<u8>> {
    let (report_id, len) = if long_report { (0x11u8, 20usize) } else { (0x10u8, 7usize) };
    let mut req = vec![0u8; len];
    req[0] = report_id;
    req[1] = dev_idx;
    req[2] = feat_idx;
    req[3] = ((func_id & 0x0F) << 4) | (HIDPP_SW_ID & 0x0F);
    let copy_n = params.len().min(len - 4);
    req[4..4 + copy_n].copy_from_slice(&params[..copy_n]);

    hid_exchange(h, &req, len, 130, |resp| {
        if resp.len() < 7 {
            return false;
        }
        if resp[1] != dev_idx {
            return false;
        }
        // HID++ 2.0 error frame (feat 0xFF or 0x8F) for our request -> abort early!
        if resp[2] == 0xFF || resp[2] == 0x8F {
            return true;
        }
        resp[2] == feat_idx && (resp[3] & 0x0F) == HIDPP_SW_ID
    })
    .filter(|resp| resp.len() >= 7 && resp[2] != 0xFF && resp[2] != 0x8F)
}

fn hidpp_get_feature_index(h: HANDLE, long_report: bool, dev_idx: u8, feature_id: u16) -> Option<u8> {
    let hi = (feature_id >> 8) as u8;
    let lo = (feature_id & 0xFF) as u8;
    let resp = hidpp_exchange(h, long_report, dev_idx, 0x00, 0x00, &[hi, lo, 0x00])?;
    let idx = resp[4];
    if idx == 0 { None } else { Some(idx) }
}

fn hidpp_query_device_name(h: HANDLE, long_report: bool, dev_idx: u8) -> Option<String> {
    let feat = hidpp_get_feature_index(h, long_report, dev_idx, 0x0005)?;
    let len_resp = hidpp_exchange(h, long_report, dev_idx, feat, 0x00, &[])?;
    let name_len = (len_resp[4] as usize).min(48);
    if name_len == 0 {
        return None;
    }
    let chunk_cap = if long_report { 16 } else { 3 };
    let mut bytes = Vec::with_capacity(name_len);
    let mut off = 0usize;
    while off < name_len {
        let resp = hidpp_exchange(h, long_report, dev_idx, feat, 0x01, &[off as u8])?;
        let take = (name_len - off).min(chunk_cap).min(resp.len().saturating_sub(4));
        if take == 0 {
            break;
        }
        bytes.extend_from_slice(&resp[4..4 + take]);
        off += take;
    }
    let s = String::from_utf8_lossy(&bytes)
        .trim_matches(char::from(0))
        .trim()
        .to_string();
    if s.is_empty() { None } else { Some(s) }
}

fn query_logitech_hidpp(iface: &HidInterfaceInfo) -> Vec<PeripheralBattery> {
    // Logitech HID++ vendor collection lives on UsagePage 0xFF00 (short 7B or long 20B)
    if iface.usage_page != 0xFF00 {
        return Vec::new();
    }
    let long_report = iface.out_len == 20 && iface.in_len == 20;
    let short_report = iface.out_len == 7 && iface.in_len == 7;
    if !long_report && !short_report {
        return Vec::new();
    }
    let Some(h) = open_hid_rw_overlapped(&iface.path) else {
        return Vec::new();
    };

    // Probe direct device (0xFF) first; if not a direct HID++ device, scan receiver slots 1..=6
    let mut results = Vec::new();
    let slots: &[u8] = &[0xFF, 1, 2, 3, 4, 5, 6];
    let mut found_direct = false;

    for &slot in slots {
        if found_direct && slot != 0xFF {
            break;
        }
        // Prefer Unified Battery (0x1004), fall back to Legacy Battery Status (0x1000)
        let bat_reading = if let Some(feat) = hidpp_get_feature_index(h.0, long_report, slot, 0x1004)
        {
            hidpp_exchange(h.0, long_report, slot, feat, 0x01, &[])
                .and_then(|r| parse_hidpp_unified_battery(&r[4..]))
        } else if let Some(feat) = hidpp_get_feature_index(h.0, long_report, slot, 0x1000) {
            hidpp_exchange(h.0, long_report, slot, feat, 0x00, &[])
                .and_then(|r| parse_hidpp_battery_status(&r[4..]))
        } else {
            None
        };

        let Some((percent, charging)) = bat_reading else {
            continue;
        };
        if slot == 0xFF {
            found_direct = true;
        }
        let name = hidpp_query_device_name(h.0, long_report, slot)
            .or_else(|| {
                let p = iface.product.trim();
                if p.is_empty() || p.to_ascii_lowercase().contains("receiver") {
                    None
                } else {
                    Some(p.to_string())
                }
            })
            .unwrap_or_else(|| "Logitech 2.4G 外设".into());
        let kind = infer_hid_kind(&name, PeripheralKind::Mouse);
        let id = format!("hid:logi:{:04x}:{slot}", iface.pid);
        results.push(PeripheralBattery {
            id,
            name,
            kind,
            percent,
            charging,
            connected: true,
            source: "2.4G".into(),
        });
    }
    results
}

// =========================================================================
// Backend 2: CompX 2.4G Mice (Report 0x08) & Keyboards (Report 0x13)
// =========================================================================
pub(crate) fn build_compx_mouse_battery_packet(len: usize, include_report_id_in_sum: bool) -> Vec<u8> {
    let n = len.max(17);
    let mut pkt = vec![0u8; n];
    pkt[0] = 0x08;
    pkt[1] = 0x04;
    let start = if include_report_id_in_sum { 0 } else { 1 };
    let sum: u8 = pkt[start..16].iter().fold(0u8, |a, &b| a.wrapping_add(b));
    pkt[16] = 0x55u8.wrapping_sub(sum);
    pkt
}

pub(crate) fn parse_compx_mouse_battery_reply(resp: &[u8]) -> Option<(u8, bool)> {
    if resp.len() < 8 || resp[0] != 0x08 || resp[1] != 0x04 {
        return None;
    }
    let pct = resp[6];
    if pct == 0 || pct > 100 {
        return None;
    }
    let charging = resp[7] != 0;
    Some((pct, charging))
}

pub(crate) fn build_compx_kb_battery_packet() -> [u8; 20] {
    let mut pkt = [0u8; 20];
    pkt[0] = 0x13;
    pkt[1] = 0x4A;
    let sum: u8 = pkt[..19].iter().fold(0u8, |a, &b| a.wrapping_add(b));
    pkt[19] = sum;
    pkt
}

pub(crate) fn parse_compx_kb_battery_reply(resp: &[u8]) -> Option<(u8, bool)> {
    if resp.len() < 20 || resp[0] != 0x13 || (resp[1] & 0x7F) != 0x4A {
        return None;
    }
    let sum: u8 = resp[..19].iter().fold(0u8, |a, &b| a.wrapping_add(b));
    if resp[19] != sum {
        return None;
    }
    let pct = resp[5];
    if pct == 0 || pct > 100 {
        return None;
    }
    let charging = resp[6] == 0x10;
    Some((pct, charging))
}

fn query_compx_24g(iface: &HidInterfaceInfo) -> Option<PeripheralBattery> {
    if iface.usage_page != 0xFF02 || iface.out_len < 17 || iface.in_len < 17 {
        return None;
    }
    let Some(h) = open_hid_rw_overlapped(&iface.path) else {
        return None;
    };

    let has_kb_13 = iface.report_ids_out.contains(&0x13) || iface.report_ids_in.contains(&0x13);
    let has_mouse_08 = iface.report_ids_out.contains(&0x08) || iface.report_ids_in.contains(&0x08);

    // Try CompX Keyboard (Report ID 0x13, 20 bytes) when advertised (1 retry on transient RF busy)
    if has_kb_13 && iface.out_len == 20 && iface.in_len == 20 {
        let pkt = build_compx_kb_battery_packet();
        for attempt in 0..2 {
            if let Some(resp) = hid_exchange(h.0, &pkt, 20, 200, |r| {
                r.len() >= 20 && r[0] == 0x13 && (r[1] & 0x7F) == 0x4A
            }) {
                if let Some((percent, charging)) = parse_compx_kb_battery_reply(&resp) {
                    let name = clean_hid_product_name(&iface.product, "2.4G 无线键盘");
                    return Some(PeripheralBattery {
                        id: format!("hid:compx-kb:{:04x}:{:04x}", iface.vid, iface.pid),
                        name,
                        kind: PeripheralKind::Keyboard,
                        percent,
                        charging,
                        connected: true,
                        source: "2.4G".into(),
                    });
                }
            }
            if attempt == 0 {
                std::thread::sleep(Duration::from_millis(20));
            }
        }
    }

    // Try CompX Mouse (Report ID 0x08, 17-20 bytes) when advertised or no explicit 0x13 keyboard ID
    if has_mouse_08 || !has_kb_13 {
        for include_id in [true, false] {
            let pkt = build_compx_mouse_battery_packet(iface.out_len, include_id);
            if let Some(resp) = hid_exchange(h.0, &pkt, iface.in_len, 160, |r| {
                r.len() >= 8 && r[0] == 0x08 && r[1] == 0x04
            }) {
                if let Some((percent, charging)) = parse_compx_mouse_battery_reply(&resp) {
                    let name = clean_hid_product_name(&iface.product, "2.4G 无线鼠标");
                    return Some(PeripheralBattery {
                        id: format!("hid:compx-ms:{:04x}:{:04x}", iface.vid, iface.pid),
                        name,
                        kind: PeripheralKind::Mouse,
                        percent,
                        charging,
                        connected: true,
                        source: "2.4G".into(),
                    });
                }
            }
        }
    }
    None
}

// =========================================================================
// Backend 3: CompX-CB CDevDM 33-Byte Mouse Protocol (AULA SC580 / 089D:062F)
// (Based on MIT-licensed PROTOCOL.md specification for 0x30 GetDeviceInfo)
// =========================================================================
pub(crate) enum AulaCbReply {
    Online {
        identity: String,
        percent: u8,
        charging: bool,
    },
    Asleep,
}

pub(crate) fn parse_aula_cb_power_reply(resp: &[u8]) -> Option<AulaCbReply> {
    if resp.len() < 16 || resp[1] != 0x30 {
        return None;
    }
    let status = resp[2];
    if status == 2 {
        return Some(AulaCbReply::Asleep);
    }
    if status != 0 {
        return None;
    }
    let online = resp[15] != 0;
    if !online {
        return Some(AulaCbReply::Asleep);
    }
    let pct = resp[14];
    if pct == 0 || pct > 100 {
        return None;
    }
    let charging = resp[13] == 1 || resp[13] == 2;
    let id_str: String = resp[5..9]
        .iter()
        .filter(|&&b| b.is_ascii_alphanumeric())
        .map(|&b| b as char)
        .collect();
    Some(AulaCbReply::Online {
        identity: id_str,
        percent: pct,
        charging,
    })
}

fn query_aula_cb_mouse(iface: &HidInterfaceInfo) -> Option<PeripheralBattery> {
    if iface.usage_page != 0xFF02 || iface.usage != 0x0000 || iface.out_len != 33 || iface.in_len != 33
    {
        return None;
    }
    let Some(h) = open_hid_rw_overlapped(&iface.path) else {
        return None;
    };
    let mut pkt = [0u8; 33];
    pkt[0] = 0x00; // report ID 0
    pkt[1] = 0x30; // GetDeviceInfo / GetPower
    pkt[2] = 0x00;
    pkt[3] = 0x01; // single packet
    pkt[4] = 0x00; // len 0

    for attempt in 0..2 {
        if let Some(resp) = hid_exchange(h.0, &pkt, 33, 220, |r| r.len() >= 16 && r[1] == 0x30) {
            if let Some(parsed) = parse_aula_cb_power_reply(&resp) {
                return match parsed {
                    AulaCbReply::Online {
                        identity,
                        percent,
                        charging,
                    } => {
                        let name = if identity == "M137" {
                            "AULA SC580".to_string()
                        } else {
                            clean_hid_product_name(&iface.product, "2.4G 无线鼠标")
                        };
                        let is_wired = iface.vid == VID_AULA_CB_WIRED;
                        Some(PeripheralBattery {
                            id: format!("hid:aulacb:{:04x}:{:04x}", iface.vid, iface.pid),
                            name,
                            kind: PeripheralKind::Mouse,
                            percent,
                            charging,
                            connected: true,
                            source: if is_wired { "有线" } else { "2.4G" }.into(),
                        })
                    }
                    AulaCbReply::Asleep => None,
                };
            }
        }
        if attempt == 0 {
            std::thread::sleep(Duration::from_millis(20));
        }
    }
    None
}

// =========================================================================
// Backend 4: Razer Public 90-Byte Feature Report Protocol (VID = 0x1532)
// =========================================================================
pub(crate) fn build_razer_feature_report(
    report_len: usize,
    tx_id: u8,
    cmd_class: u8,
    cmd_id: u8,
) -> Vec<u8> {
    // Windows HidD_SetFeature prepends 1-byte Report ID (0x00) => 91 bytes total when feat_len == 91
    let offset = if report_len >= 91 { 1 } else { 0 };
    let mut buf = vec![0u8; report_len.max(90 + offset)];
    buf[offset] = 0x00; // status: new command
    buf[offset + 1] = tx_id;
    buf[offset + 5] = 0x02; // data size
    buf[offset + 6] = cmd_class;
    buf[offset + 7] = cmd_id;
    let mut crc = 0u8;
    for &b in &buf[offset + 2..offset + 88] {
        crc ^= b;
    }
    buf[offset + 88] = crc;
    buf
}

pub(crate) fn parse_razer_battery_reply(buf: &[u8]) -> Option<u8> {
    let offset = if buf.len() >= 91 { 1 } else { 0 };
    if buf.len() < offset + 90 {
        return None;
    }
    // Status 0x02 = successful reply; command class 0x07, cmd 0x80
    if buf[offset] != 0x02 || buf[offset + 6] != 0x07 || buf[offset + 7] != 0x80 {
        return None;
    }
    let raw = buf[offset + 9] as u16;
    if raw == 0 {
        return None;
    }
    Some(((raw * 100 + 127) / 255).clamp(1, 100) as u8)
}

fn query_razer_feature(iface: &HidInterfaceInfo) -> Option<PeripheralBattery> {
    if iface.feat_len < 90 || iface.feat_len > 92 {
        return None;
    }
    let Some(h) = open_hid_rw_overlapped(&iface.path) else {
        return None;
    };
    let tx_ids: &[u8] = &[0x1F, 0x3F, 0xFF];
    for &tx_id in tx_ids {
        let req = build_razer_feature_report(iface.feat_len, tx_id, 0x07, 0x80);
        let ok = unsafe { HidD_SetFeature(h.0, req.as_ptr() as *const _, req.len() as u32) };
        if !ok {
            continue;
        }
        std::thread::sleep(Duration::from_millis(35));
        let mut resp = vec![0u8; iface.feat_len];
        if !unsafe { HidD_GetFeature(h.0, resp.as_mut_ptr() as *mut _, resp.len() as u32) } {
            continue;
        }
        if let Some(percent) = parse_razer_battery_reply(&resp) {
            // Query charging status (cmd 0x84)
            let mut charging = false;
            let req_chg = build_razer_feature_report(iface.feat_len, tx_id, 0x07, 0x84);
            if unsafe { HidD_SetFeature(h.0, req_chg.as_ptr() as *const _, req_chg.len() as u32) } {
                std::thread::sleep(Duration::from_millis(25));
                let mut r_chg = vec![0u8; iface.feat_len];
                if unsafe { HidD_GetFeature(h.0, r_chg.as_mut_ptr() as *mut _, r_chg.len() as u32) }
                {
                    let off = if r_chg.len() >= 91 { 1 } else { 0 };
                    if r_chg.len() >= off + 10
                        && r_chg[off] == 0x02
                        && r_chg[off + 7] == 0x84
                    {
                        charging = r_chg[off + 9] != 0;
                    }
                }
            }
            let name = clean_hid_product_name(&iface.product, "Razer 2.4G 外设");
            let kind = infer_hid_kind(&name, PeripheralKind::Mouse);
            return Some(PeripheralBattery {
                id: format!("hid:razer:{:04x}", iface.pid),
                name,
                kind,
                percent,
                charging,
                connected: true,
                source: "2.4G".into(),
            });
        }
    }
    None
}

// =========================================================================
// Backend 5: Sony DualSense / DualShock 4 Passive HID Input Report
// =========================================================================
pub(crate) fn parse_sony_gamepad_battery(pid: u16, report: &[u8]) -> Option<(u8, bool)> {
    if report.is_empty() {
        return None;
    }
    let is_dualsense = matches!(pid, 0x0CE6 | 0x0DF2);
    let is_ds4 = matches!(pid, 0x05C4 | 0x09CC);
    if is_dualsense {
        let bat_byte = match report[0] {
            0x01 if report.len() > 53 => report[53],
            0x31 if report.len() > 54 => report[54],
            _ => return None,
        };
        let state = (bat_byte >> 4) & 0x0F;
        let level = (bat_byte & 0x0F).min(10);
        let charging = state == 1;
        let pct = if state == 2 {
            100
        } else {
            ((level * 10) + 5).min(100)
        };
        Some((pct, charging))
    } else if is_ds4 {
        let bat_byte = match report[0] {
            0x01 if report.len() > 30 => report[30],
            0x11 if report.len() > 32 => report[32],
            _ => return None,
        };
        let cable = (bat_byte & 0x10) != 0;
        let level = (bat_byte & 0x0F).min(10);
        let pct = if cable && level >= 10 {
            100
        } else {
            ((level * 10) + 5).min(100)
        };
        Some((pct, cable && pct < 100))
    } else {
        None
    }
}

fn query_sony_gamepad(iface: &HidInterfaceInfo) -> Option<PeripheralBattery> {
    if iface.usage_page != 0x0001 || !matches!(iface.pid, 0x0CE6 | 0x0DF2 | 0x05C4 | 0x09CC) {
        return None;
    }
    if iface.in_len < 32 {
        return None;
    }
    let Some(h) = open_hid_ro_overlapped(&iface.path) else {
        return None;
    };
    let mut buf = vec![0u8; iface.in_len];
    let n = hid_read_overlapped(h.0, &mut buf, 90);
    if n == 0 {
        return None;
    }
    let (percent, charging) = parse_sony_gamepad_battery(iface.pid, &buf[..n])?;
    let name = if matches!(iface.pid, 0x0CE6 | 0x0DF2) {
        "DualSense 手柄".into()
    } else {
        "DualShock 4 手柄".into()
    };
    Some(PeripheralBattery {
        id: format!("hid:sony:{:04x}", iface.pid),
        name,
        kind: PeripheralKind::Gamepad,
        percent,
        charging,
        connected: true,
        source: if buf[0] == 0x01 { "有线" } else { "蓝牙" }.into(),
    })
}

fn generic_device_name(iface: &HidInterfaceInfo) -> String {
    let product = clean_hid_product_name(&iface.product, "");
    let low = product.to_ascii_lowercase();
    let placeholder = product.is_empty()
        || low == "hid-compliant device"
        || low == "composite device"
        || low.contains("receiver");
    if !placeholder {
        return product;
    }
    if let Some(model) = model_hint(iface.vid, iface.pid) {
        return model.to_string();
    }
    match vendor_label(iface.vid) {
        Some(vendor) => format!("{vendor} 无线设备"),
        None => "无线外设".to_string(),
    }
}

fn generic_kind(iface: &HidInterfaceInfo, name: &str) -> PeripheralKind {
    // Top-level usage of the interface that actually carries the battery report is usually the
    // vendor page, so fall back to the usage of the keyboard/mouse collections plus the name.
    if iface.usage_page == 0x0001 && iface.usage == 0x0006 {
        return PeripheralKind::Keyboard;
    }
    if iface.usage_page == 0x0001 && matches!(iface.usage, 0x0002 | 0x0001) {
        return PeripheralKind::Mouse;
    }
    infer_hid_kind(name, PeripheralKind::Device)
}

/// Vendor-agnostic backend: reads the standard Battery Strength value (Generic Device Controls
/// 0x06 / 0x20) that Windows itself uses for wireless HID peripherals. Needs no per-model protocol,
/// which is what lets Rapoo / CHERRY / Keychron class devices report without new code each time.
fn query_generic_battery(iface: &HidInterfaceInfo) -> Option<PeripheralBattery> {
    if iface.battery_caps.is_empty() {
        return None;
    }
    let Some(h) = open_hid_rw_overlapped(&iface.path) else {
        return None;
    };
    let mut ppd = PHIDP_PREPARSED_DATA::default();
    if !unsafe { HidD_GetPreparsedData(h.0, &mut ppd) } {
        return None;
    }

    let read_value = |kind, report: &[u8], logical_max: i32| -> Option<u8> {
        let mut raw = 0u32;
        if unsafe {
            HidP_GetUsageValue(
                kind,
                USAGE_PAGE_GENERIC_DEVICE_CONTROLS,
                None,
                USAGE_BATTERY_STRENGTH,
                &mut raw,
                ppd,
                report,
            )
        }
        .is_ok()
        {
            return battery_percent_from_raw(raw as i64, logical_max);
        }
        let mut scaled = 0i32;
        if unsafe {
            HidP_GetScaledUsageValue(
                kind,
                USAGE_PAGE_GENERIC_DEVICE_CONTROLS,
                None,
                USAGE_BATTERY_STRENGTH,
                &mut scaled,
                ppd,
                report,
            )
        }
        .is_ok()
        {
            return battery_percent_from_raw(scaled as i64, logical_max);
        }
        None
    };

    let mut percent: Option<u8> = None;
    for cap in iface.battery_caps.iter().filter(|c| c.feature) {
        if iface.feat_len == 0 || iface.feat_len < cap.report_id as usize + 1 {
            continue;
        }
        let mut buf = vec![0u8; iface.feat_len];
        buf[0] = cap.report_id;
        let ok = unsafe { HidD_GetFeature(h.0, buf.as_mut_ptr() as *mut _, buf.len() as u32) };
        if !ok {
            continue;
        }
        if let Some(pct) = read_value(HidP_Feature, &buf, cap.logical_max) {
            percent = Some(pct);
            break;
        }
    }
    if percent.is_none() {
        // Some dongles only publish the value in the periodic input report.
        for cap in iface.battery_caps.iter().filter(|c| !c.feature) {
            if iface.in_len == 0 {
                continue;
            }
            let mut buf = vec![0u8; iface.in_len];
            let n = hid_read_overlapped(h.0, &mut buf, 140);
            if n == 0 {
                continue;
            }
            if let Some(pct) = read_value(HidP_Input, &buf[..n], cap.logical_max) {
                percent = Some(pct);
                break;
            }
        }
    }
    unsafe {
        let _ = HidD_FreePreparsedData(ppd);
    }
    let percent = percent?;
    let name = generic_device_name(iface);
    Some(PeripheralBattery {
        id: format!("hid:gen:{:04x}:{:04x}", iface.vid, iface.pid),
        kind: generic_kind(iface, &name),
        name,
        percent,
        charging: false,
        connected: true,
        source: "2.4G".into(),
    })
}


/// Human-readable dump of every present HID collection plus any Battery Strength reading, so a
/// reporter can attach one command's output instead of guessing why a device is missing.
pub fn hid_battery_diagnostics() -> Vec<String> {
    let interfaces = enumerate_hid_interfaces(false);
    let mut lines = vec![format!("HID collections: {}", interfaces.len())];
    for iface in &interfaces {
        let caps: String = iface
            .battery_caps
            .iter()
            .map(|c| {
                format!(
                    "{}rid{} max{}",
                    if c.feature { "feat:" } else { "in:" },
                    c.report_id,
                    c.logical_max
                )
            })
            .collect::<Vec<_>>()
            .join(" ");
        lines.push(format!(
            "{:04x}:{:04x} up={:02x}/{:02x} in={} out={} feat={} battery=[{}] product=\"{}\"",
            iface.vid,
            iface.pid,
            iface.usage_page,
            iface.usage,
            iface.in_len,
            iface.out_len,
            iface.feat_len,
            caps,
            iface.product
        ));
        if !iface.battery_caps.is_empty() {
            match query_generic_battery(iface) {
                Some(dev) => lines.push(format!(
                    "    -> {} {}% ({})",
                    dev.name, dev.percent, dev.source
                )),
                None => lines.push("    -> battery usage advertised, no readable value".into()),
            }
        }
    }
    lines
}

fn clean_hid_product_name(raw: &str, fallback: &str) -> String {
    let s = raw.trim();
    let low = s.to_ascii_lowercase();
    if s.is_empty()
        || low == "2.4g wireless receiver"
        || low == "wireless-receiver"
        || low == "wireless receiver"
        || low == "usb receiver"
    {
        fallback.to_string()
    } else {
        s.to_string()
    }
}

fn infer_hid_kind(name: &str, default_kind: PeripheralKind) -> PeripheralKind {
    let low = name.to_ascii_lowercase();
    if low.contains("keyboard") || low.contains("keys") || low.contains("g915") || low.contains("键盘")
    {
        PeripheralKind::Keyboard
    } else if low.contains("headset")
        || low.contains("barracuda")
        || low.contains("blackshark")
        || low.contains("g733")
        || low.contains("耳机")
    {
        PeripheralKind::Headphones
    } else if low.contains("controller") || low.contains("dualsense") || low.contains("手柄") {
        PeripheralKind::Gamepad
    } else {
        default_kind
    }
}

/// Queries all mainstream 2.4G / USB HID wireless peripherals using clean-room MIT implementations
/// of public protocols (Logitech HID++ 2.0, CompX 2.4G mice/keyboards, AULA SC580/CB 33B, Razer
/// 90B feature reports, and Sony DualSense/DS4 passive reports), with a sleep-resilient cache so
/// idling 2.4G mice never flicker out of the Battery widget!
pub fn query_hid_peripheral_batteries() -> Vec<PeripheralBattery> {
    let interfaces = enumerate_supported_hid_interfaces();
    let mut live_results: Vec<PeripheralBattery> = Vec::new();
    let mut seen_ids: HashSet<String> = HashSet::new();
    let mut present_cache_prefixes: HashSet<String> = HashSet::new();
    let mut probed_razer_pids: HashSet<u16> = HashSet::new();
    let mut probed_sony_pids: HashSet<u16> = HashSet::new();
    let mut probed_generic: HashSet<(u16, u16)> = HashSet::new();

    for iface in &interfaces {
        match iface.vid {
            VID_LOGITECH => {
                present_cache_prefixes.insert(format!("hid:logi:{:04x}:", iface.pid));
                for dev in query_logitech_hidpp(iface) {
                    if seen_ids.insert(dev.id.clone()) {
                        live_results.push(dev);
                    }
                }
            }
            VID_COMPX => {
                present_cache_prefixes
                    .insert(format!("hid:compx-kb:{:04x}:{:04x}", iface.vid, iface.pid));
                present_cache_prefixes
                    .insert(format!("hid:compx-ms:{:04x}:{:04x}", iface.vid, iface.pid));
                if let Some(dev) = query_compx_24g(iface) {
                    if seen_ids.insert(dev.id.clone()) {
                        live_results.push(dev);
                    }
                }
            }
            VID_AULA_CB_WIRELESS | VID_AULA_CB_WIRED => {
                present_cache_prefixes
                    .insert(format!("hid:aulacb:{:04x}:{:04x}", iface.vid, iface.pid));
                if let Some(dev) = query_aula_cb_mouse(iface) {
                    if seen_ids.insert(dev.id.clone()) {
                        live_results.push(dev);
                    }
                }
            }
            VID_RAZER => {
                present_cache_prefixes.insert(format!("hid:razer:{:04x}", iface.pid));
                if iface.feat_len >= 90 && probed_razer_pids.insert(iface.pid) {
                    if let Some(dev) = query_razer_feature(iface) {
                        if seen_ids.insert(dev.id.clone()) {
                            live_results.push(dev);
                        }
                    }
                }
            }
            VID_SONY => {
                present_cache_prefixes.insert(format!("hid:sony:{:04x}", iface.pid));
                if iface.usage_page == 0x0001 && probed_sony_pids.insert(iface.pid) {
                    if let Some(dev) = query_sony_gamepad(iface) {
                        if seen_ids.insert(dev.id.clone()) {
                            live_results.push(dev);
                        }
                    }
                }
            }
            _ => {
                // Standard Battery Strength only: this is the vendor-agnostic path (issue #18).
                if iface.battery_caps.is_empty() {
                    continue;
                }
                present_cache_prefixes
                    .insert(format!("hid:gen:{:04x}:{:04x}", iface.vid, iface.pid));
                if probed_generic.insert((iface.vid, iface.pid)) {
                    if let Some(dev) = query_generic_battery(iface) {
                        if seen_ids.insert(dev.id.clone()) {
                            live_results.push(dev);
                        }
                    }
                }
            }
        }
    }

    // Update sleep-resilient cache & retain cached readings ONLY while the dongle is still plugged in!
    let mut cache = HID_BATTERY_CACHE.lock();
    let now = Instant::now();
    for dev in &live_results {
        cache.insert(
            dev.id.clone(),
            CachedHidBattery {
                name: dev.name.clone(),
                kind: dev.kind,
                percent: dev.percent,
                charging: dev.charging,
                source: dev.source.clone(),
                updated_at: now,
                last_asleep: false,
            },
        );
    }
    // Evict entries whose USB dongle was physically unplugged or expired (> 4h)
    cache.retain(|id, entry| {
        entry.updated_at.elapsed() < Duration::from_secs(4 * 3600)
            && present_cache_prefixes.iter().any(|pfx| id.starts_with(pfx))
    });
    let mut any_asleep = false;
    for (id, entry) in cache.iter_mut() {
        if !seen_ids.contains(id) {
            entry.last_asleep = true;
            any_asleep = true;
            live_results.push(resolve_cached_hid_device(
                id,
                entry,
                entry.updated_at.elapsed(),
            ));
        }
    }
    ANY_HID_ASLEEP.store(any_asleep, Ordering::Relaxed);
    live_results
}

fn resolve_cached_hid_device(
    id: &str,
    entry: &CachedHidBattery,
    elapsed: Duration,
) -> PeripheralBattery {
    let within_grace = elapsed < Duration::from_secs(HID_SLEEP_GRACE_SECS);
    PeripheralBattery {
        id: id.to_string(),
        name: entry.name.clone(),
        kind: entry.kind,
        percent: entry.percent,
        charging: if within_grace { entry.charging } else { false },
        connected: within_grace,
        source: if within_grace {
            entry.source.clone()
        } else {
            "休眠".into()
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_logitech_hidpp_and_compx_and_razer_and_aula_and_sony_packets() {
        // Logitech HID++ 2.0 Unified Battery (0x1004) & Battery Status (0x1000)
        assert_eq!(parse_hidpp_unified_battery(&[84, 4, 0, 0]), Some((84, false)));
        assert_eq!(parse_hidpp_unified_battery(&[62, 4, 1, 0]), Some((62, true)));
        assert_eq!(parse_hidpp_battery_status(&[100, 0, 3]), Some((100, true)));
        assert_eq!(parse_hidpp_unified_battery(&[0, 0, 0]), None);

        // CompX 2.4G Mouse (Report 0x08)
        let mpkt = build_compx_mouse_battery_packet(20, true);
        assert_eq!(mpkt[0], 0x08);
        assert_eq!(mpkt[1], 0x04);
        let sum: u8 = mpkt[..=16].iter().fold(0u8, |a, &b| a.wrapping_add(b));
        assert_eq!(sum, 0x55);
        let mut mresp = [0u8; 20];
        mresp[0] = 0x08;
        mresp[1] = 0x04;
        mresp[6] = 73;
        mresp[7] = 1;
        assert_eq!(parse_compx_mouse_battery_reply(&mresp), Some((73, true)));

        // CompX 2.4G Keyboard (Report 0x13, 20 bytes)
        let kpkt = build_compx_kb_battery_packet();
        assert_eq!(kpkt[0], 0x13);
        assert_eq!(kpkt[1], 0x4A);
        assert_eq!(kpkt[19], 0x5D);
        let kresp = [
            0x13, 0x4A, 0x01, 0x00, 0x02, 0x61, 0x01, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xC2,
        ];
        assert_eq!(parse_compx_kb_battery_reply(&kresp), Some((97, false)));

        // AULA SC580 / CompX-CB 33B (0x30 reply)
        let mut aresp = [0u8; 33];
        aresp[1] = 0x30;
        aresp[2] = 0x00;
        aresp[5..9].copy_from_slice(b"M137");
        aresp[13] = 0x00;
        aresp[14] = 88;
        aresp[15] = 0x01;
        match parse_aula_cb_power_reply(&aresp) {
            Some(AulaCbReply::Online {
                identity,
                percent,
                charging,
            }) => {
                assert_eq!(identity, "M137");
                assert_eq!(percent, 88);
                assert!(!charging);
            }
            _ => panic!("expected online SC580 reply"),
        }
        let mut asleep = [0u8; 33];
        asleep[1] = 0x30;
        asleep[2] = 0x02;
        assert!(matches!(parse_aula_cb_power_reply(&asleep), Some(AulaCbReply::Asleep)));

        // Razer 90B / 91B feature report + XOR checksum
        let rpkt = build_razer_feature_report(91, 0x1F, 0x07, 0x80);
        assert_eq!(rpkt.len(), 91);
        assert_eq!(rpkt[7], 0x07);
        assert_eq!(rpkt[8], 0x80);
        let mut rresp = vec![0u8; 91];
        rresp[1] = 0x02;
        rresp[7] = 0x07;
        rresp[8] = 0x80;
        rresp[10] = 204; // ~80%
        assert_eq!(parse_razer_battery_reply(&rresp), Some(80));

        // Sony DualSense USB input report
        let mut ds = vec![0u8; 64];
        ds[0] = 0x01;
        ds[53] = 0x16; // charging=1, level=6 => 65%
        assert_eq!(parse_sony_gamepad_battery(0x0CE6, &ds), Some((65, true)));

        // Sleep-resilient 2.4G grace window: stays online for 5 min while dongle is present,
        // then gracefully dims as "休眠" instead of flickering "未连接" every 30s!
        let cached = CachedHidBattery {
            name: "AULA SC580".into(),
            kind: PeripheralKind::Mouse,
            percent: 84,
            charging: false,
            source: "2.4G".into(),
            updated_at: Instant::now(),
            last_asleep: true,
        };
        let grace = resolve_cached_hid_device("hid:aulacb:089d:062f", &cached, Duration::from_secs(45));
        assert!(grace.connected);
        assert_eq!(grace.source, "2.4G");
        let deep = resolve_cached_hid_device("hid:aulacb:089d:062f", &cached, Duration::from_secs(400));
        assert!(!deep.connected);
        assert_eq!(deep.source, "休眠");
    }

    #[test]
    fn generic_battery_usage_and_percent_normalisation() {
        // Only the documented Generic Device Controls / Battery Strength pair counts.
        assert!(is_battery_strength(0x0006, 0x0020));
        assert!(!is_battery_strength(0x0006, 0x0021));
        assert!(!is_battery_strength(0xFF00, 0x0020));

        // 0 means "no reading yet" on every dongle seen so far.
        assert_eq!(battery_percent_from_raw(0, 100), None);
        assert_eq!(battery_percent_from_raw(84, 100), Some(84));
        assert_eq!(battery_percent_from_raw(255, 255), Some(100));
        assert_eq!(battery_percent_from_raw(204, 255), Some(80));
        // Logical max 10 (coarse level) still lands in 1..=100.
        assert_eq!(battery_percent_from_raw(7, 10), Some(70));
        assert_eq!(battery_percent_from_raw(120, 100), Some(100));
        assert_eq!(battery_percent_from_raw(-3, 100), None);
    }

    #[test]
    fn issue_18_devices_resolve_to_readable_names() {
        let iface = |vid, pid, product: &str| HidInterfaceInfo {
            path: String::new(),
            vid,
            pid,
            usage_page: 0x0001,
            usage: 0x0006,
            in_len: 8,
            out_len: 0,
            feat_len: 0,
            report_ids_in: Vec::new(),
            report_ids_out: Vec::new(),
            product: product.to_string(),
            battery_caps: Vec::new(),
        };

        // Bare receiver strings fall back to the reported model names.
        assert_eq!(generic_device_name(&iface(0x24AE, 0x1412, "2.4G Wireless Receiver")), "Rapoo VT3");
        assert_eq!(generic_device_name(&iface(0x046A, 0x00EA, "")), "CHERRY MX 3.0S");
        assert_eq!(generic_device_name(&iface(0x046A, 0x00E3, "USB Receiver")), "CHERRY MX 3.0S");
        // Unknown vendor: vendor label, then a plain fallback.
        assert_eq!(generic_device_name(&iface(0x24AE, 0x9999, "")), "雷柏 无线设备");
        assert_eq!(generic_device_name(&iface(0x1234, 0x9999, "")), "无线外设");
        // A real product string always wins.
        assert_eq!(
            generic_device_name(&iface(0x24AE, 0x1412, "Rapoo VT3 Mouse")),
            "Rapoo VT3 Mouse"
        );
        // Keyboard collections classify as keyboards, not the default mouse.
        assert_eq!(generic_kind(&iface(0x046A, 0x00EA, ""), "CHERRY MX 3.0S"), PeripheralKind::Keyboard);
    }

    #[test]
    fn query_hid_peripheral_batteries_runs_cleanly_on_host() {
        let list = query_hid_peripheral_batteries();
        for dev in &list {
            assert!(dev.percent <= 100);
            assert!(!dev.name.is_empty());
        }
    }
}

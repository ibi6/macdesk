#![windows_subsystem = "windows"]

//! Ultra-lightweight (<400KB binary, <1.5MB RAM, 0% idle CPU) standalone Crash Guard for MacDesk.
//!
//! Usage:
//!   macdesk-guard.exe --pid <parent_pid> --event <clean_exit_event_name> [--restore-autohide <0|1>] [--restore-gamma]
//!
//! Blocks zero-CPU on `WaitForMultipleObjects([parent_process_handle, clean_exit_event])`.
//! - If `clean_exit_event` fires: parent exited gracefully -> guard exits immediately without touching anything.
//! - If `parent_process_handle` signals first: parent crashed or was force-killed -> guard immediately restores
//!   Windows Taskbar visibility, secondary taskbars, auto-hide state, and neutral display gamma ramp.

use std::env;
use windows::core::PCWSTR;
use windows::Win32::Foundation::{CloseHandle, HANDLE, HWND, LPARAM, POINT, RECT, WAIT_OBJECT_0};
use windows::Win32::Graphics::Gdi::{
    GetDC, GetMonitorInfoW, MonitorFromPoint, ReleaseDC, SetWindowRgn, MONITORINFO,
    MONITOR_DEFAULTTOPRIMARY,
};
use windows::Win32::System::Threading::{
    OpenEventW, OpenProcess, WaitForMultipleObjects, INFINITE, PROCESS_SYNCHRONIZE,
    SYNCHRONIZATION_SYNCHRONIZE,
};
use windows::Win32::UI::ColorSystem::SetDeviceGammaRamp;
use windows::Win32::UI::Shell::{SHAppBarMessage, ABM_SETSTATE, ABS_AUTOHIDE, APPBARDATA};
use windows::Win32::UI::WindowsAndMessaging::{
    FindWindowExW, FindWindowW, ShowWindow, SystemParametersInfoW, SPIF_SENDCHANGE,
    SPI_SETWORKAREA, SW_SHOW,
};

fn to_wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn restore_taskbar(restore_autohide: Option<bool>) {
    unsafe {
        let tray_cls = to_wide("Shell_TrayWnd");
        if let Ok(hwnd) = FindWindowW(PCWSTR(tray_cls.as_ptr()), PCWSTR::null()) {
            if !hwnd.0.is_null() {
                // ALWAYS clear any 0x0 clip region BEFORE showing the taskbar!
                let _ = SetWindowRgn(hwnd, None, true);
                let _ = ShowWindow(hwnd, SW_SHOW);
                if let Some(auto_hide) = restore_autohide {
                    if auto_hide {
                        // Two-step ABM_SETSTATE resync ensures Win10/11 Explorer re-locks auto-hide
                        // after SetWindowRgn + SW_SHOW instead of staying stuck pinned on screen!
                        let mut off = APPBARDATA {
                            cbSize: std::mem::size_of::<APPBARDATA>() as u32,
                            hWnd: hwnd,
                            lParam: LPARAM(0),
                            ..Default::default()
                        };
                        SHAppBarMessage(ABM_SETSTATE, &mut off);
                    }
                    let mut abd = APPBARDATA {
                        cbSize: std::mem::size_of::<APPBARDATA>() as u32,
                        hWnd: hwnd,
                        lParam: LPARAM(if auto_hide { ABS_AUTOHIDE as isize } else { 0 }),
                        ..Default::default()
                    };
                    SHAppBarMessage(ABM_SETSTATE, &mut abd);
                }
            }
        }

        // Restore all secondary monitor taskbars
        let sec_cls = to_wide("Shell_SecondaryTrayWnd");
        let mut after = HWND::default();
        loop {
            match FindWindowExW(None, Some(after), PCWSTR(sec_cls.as_ptr()), PCWSTR::null()) {
                Ok(h) if !h.0.is_null() => {
                    let _ = SetWindowRgn(h, None, true);
                    let _ = ShowWindow(h, SW_SHOW);
                    after = h;
                }
                _ => break,
            }
        }

        // Restore Win10 Start button if hidden
        let btn_cls = to_wide("Button");
        for title in ["Start", "开始"] {
            let t = to_wide(title);
            if let Ok(h) = FindWindowW(PCWSTR(btn_cls.as_ptr()), PCWSTR(t.as_ptr())) {
                if !h.0.is_null() {
                    let _ = SetWindowRgn(h, None, true);
                    let _ = ShowWindow(h, SW_SHOW);
                }
            }
        }

        // Restore clean primary monitor work area so no top/bottom margin remains stuck
        let hmon = MonitorFromPoint(POINT { x: 0, y: 0 }, MONITOR_DEFAULTTOPRIMARY);
        let mut mi = MONITORINFO {
            cbSize: std::mem::size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if GetMonitorInfoW(hmon, &mut mi).as_bool() {
            let auto_hide = restore_autohide.unwrap_or(false);
            let mut rc = RECT {
                left: mi.rcMonitor.left,
                top: mi.rcMonitor.top,
                right: mi.rcMonitor.right,
                bottom: mi.rcMonitor.bottom - if auto_hide { 0 } else { 40 },
            };
            let _ = SystemParametersInfoW(
                SPI_SETWORKAREA,
                0,
                Some(&mut rc as *mut RECT as *mut _),
                SPIF_SENDCHANGE,
            );
        }
    }
}

fn restore_gamma_ramp() {
    unsafe {
        let mut ramp = [[0u16; 256]; 3];
        for i in 0..256 {
            let v = (i * 257) as u16;
            ramp[0][i] = v;
            ramp[1][i] = v;
            ramp[2][i] = v;
        }
        let hdc = GetDC(None);
        if !hdc.is_invalid() {
            let _ = SetDeviceGammaRamp(hdc, ramp.as_ptr() as *const _);
            ReleaseDC(None, hdc);
        }
    }
}

fn main() {
    let args: Vec<String> = env::args().collect();
    let mut parent_pid: u32 = 0;
    let mut event_name = String::new();
    let mut restore_autohide: Option<bool> = None;
    let mut restore_gamma = false;
    let mut restore_now = false;

    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--pid" if i + 1 < args.len() => {
                parent_pid = args[i + 1].parse().unwrap_or(0);
                i += 2;
            }
            "--event" if i + 1 < args.len() => {
                event_name = args[i + 1].clone();
                i += 2;
            }
            "--restore-autohide" if i + 1 < args.len() => {
                restore_autohide = Some(args[i + 1] == "1" || args[i + 1] == "true");
                i += 2;
            }
            "--restore-gamma" => {
                restore_gamma = true;
                i += 1;
            }
            "--restore-now" => {
                restore_now = true;
                i += 1;
            }
            _ => i += 1,
        }
    }

    if restore_now {
        restore_taskbar(restore_autohide.or(Some(false)));
        if restore_gamma {
            restore_gamma_ramp();
        }
        return;
    }

    if parent_pid == 0 {
        return;
    }

    unsafe {
        let Ok(proc_handle) = OpenProcess(PROCESS_SYNCHRONIZE, false, parent_pid) else {
            // Parent already gone before guard attached -> restore immediately for safety
            restore_taskbar(restore_autohide);
            if restore_gamma {
                restore_gamma_ramp();
            }
            return;
        };

        let clean_event: Option<HANDLE> = if !event_name.is_empty() {
            let wide = to_wide(&event_name);
            OpenEventW(SYNCHRONIZATION_SYNCHRONIZE, false, PCWSTR(wide.as_ptr())).ok()
        } else {
            None
        };

        let should_restore = match clean_event {
            Some(ev) => {
                let handles = [ev, proc_handle];
                let res = WaitForMultipleObjects(&handles, false, INFINITE);
                let _ = CloseHandle(ev);
                // Index 0 = clean exit event; Index 1 = parent died unexpectedly
                res != WAIT_OBJECT_0
            }
            None => {
                let handles = [proc_handle];
                let _ = WaitForMultipleObjects(&handles, false, INFINITE);
                true
            }
        };

        let _ = CloseHandle(proc_handle);

        if should_restore {
            restore_taskbar(restore_autohide);
            if restore_gamma {
                restore_gamma_ramp();
            }
        }
    }
}

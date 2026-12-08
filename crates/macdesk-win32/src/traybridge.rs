use crate::util::{friendly_app_name, from_wide_slice, hwnd_from_isize, hwnd_to_isize, to_wide};
use macdesk_core::state::TrayAppItem;
use std::path::Path;
use windows::core::{BOOL, PCWSTR, PWSTR};
use windows::Win32::Foundation::{CloseHandle, HWND, LPARAM, POINT, WPARAM};
use windows::Win32::System::Diagnostics::Debug::ReadProcessMemory;
use windows::Win32::System::Memory::{
    VirtualAllocEx, VirtualFreeEx, MEM_COMMIT, MEM_RELEASE, MEM_RESERVE, PAGE_READWRITE,
};
use windows::Win32::System::Threading::{
    GetCurrentProcessId, OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
    PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_VM_OPERATION, PROCESS_VM_READ, PROCESS_VM_WRITE,
};
use windows::Win32::UI::Shell::{
    Shell_NotifyIconW, NIF_ICON, NIF_MESSAGE, NIF_TIP, NIM_ADD, NIM_DELETE, NOTIFYICONDATAW,
};
use windows::Win32::UI::WindowsAndMessaging::{
    AllowSetForegroundWindow, BringWindowToTop, EnumWindows, FindWindowExW, FindWindowW,
    GetCursorPos, GetForegroundWindow, GetWindowLongPtrW, GetWindowTextLengthW,
    GetWindowThreadProcessId, IsIconic, IsWindow, IsWindowVisible, LoadIconW, PostMessageW,
    SendMessageTimeoutW, SetForegroundWindow, ShowWindowAsync, GWL_EXSTYLE, GWL_STYLE,
    IDI_APPLICATION, SMTO_ABORTIFHUNG, SW_RESTORE, SW_SHOW, WM_CONTEXTMENU, WM_LBUTTONDBLCLK,
    WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MOUSEMOVE, WM_RBUTTONDOWN, WM_RBUTTONUP, WS_CAPTION,
    WS_EX_TOOLWINDOW,
};

const TB_BUTTONCOUNT: u32 = 0x0418;
const TB_GETBUTTON: u32 = 0x0417;
const TB_GETBUTTONTEXTW: u32 = 0x044B;
const TBSTATE_HIDDEN: u8 = 0x08;
const NIN_SELECT: u32 = 0x0400;

#[repr(C, packed)]
#[derive(Default, Clone, Copy)]
struct TbButton64 {
    i_bitmap: i32,
    id_command: i32,
    fs_state: u8,
    fs_style: u8,
    b_reserved0: u16,
    b_reserved1: u32,
    dw_data: u64,
    i_string: i64,
}

#[repr(C)]
#[derive(Default, Clone, Copy)]
struct TrayData64 {
    hwnd: u64,
    uid: u32,
    callback_msg: u32,
    dw_state: u32,
    u_version: u32,
    h_icon: u64,
}

fn find_tray_toolbars() -> Vec<HWND> {
    let mut out = Vec::new();
    unsafe {
        // 1. Overflow tray popup ('^') FIRST — contains user background apps (WeChat, Clash, QQ, Steam...)
        let overflow_cls = to_wide("NotifyIconOverflowWindow");
        if let Ok(ov) = FindWindowW(PCWSTR(overflow_cls.as_ptr()), PCWSTR::null()) {
            let tb_cls = to_wide("ToolbarWindow32");
            if let Ok(tb) = FindWindowExW(Some(ov), None, PCWSTR(tb_cls.as_ptr()), PCWSTR::null()) {
                if !tb.0.is_null() {
                    out.push(tb);
                }
            }
        }
        // 2. Visible taskbar notification area
        let tray_cls = to_wide("Shell_TrayWnd");
        if let Ok(tray) = FindWindowW(PCWSTR(tray_cls.as_ptr()), PCWSTR::null()) {
            let notify_cls = to_wide("TrayNotifyWnd");
            let pager_cls = to_wide("SysPager");
            let tb_cls = to_wide("ToolbarWindow32");
            if let Ok(notify) =
                FindWindowExW(Some(tray), None, PCWSTR(notify_cls.as_ptr()), PCWSTR::null())
            {
                let tb_opt = FindWindowExW(
                    Some(notify),
                    None,
                    PCWSTR(pager_cls.as_ptr()),
                    PCWSTR::null(),
                )
                .ok()
                .filter(|p| !p.0.is_null())
                .and_then(|pager| {
                    FindWindowExW(Some(pager), None, PCWSTR(tb_cls.as_ptr()), PCWSTR::null()).ok()
                })
                .or_else(|| {
                    FindWindowExW(Some(notify), None, PCWSTR(tb_cls.as_ptr()), PCWSTR::null()).ok()
                });
                if let Some(tb) = tb_opt {
                    if !tb.0.is_null() {
                        out.push(tb);
                    }
                }
            }
        }
    }
    out
}

unsafe fn safe_send(hwnd: HWND, msg: u32, w: usize, l: isize) -> usize {
    unsafe {
        let mut res = 0usize;
        if SendMessageTimeoutW(
            hwnd,
            msg,
            WPARAM(w),
            LPARAM(l),
            SMTO_ABORTIFHUNG,
            300,
            Some(&mut res),
        )
        .0 != 0
        {
            res
        } else {
            0
        }
    }
}

pub fn list_tray_items() -> Vec<TrayAppItem> {
    let mut items = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let self_pid = unsafe { GetCurrentProcessId() };

    for tb in find_tray_toolbars() {
        unsafe {
            let mut explorer_pid = 0u32;
            GetWindowThreadProcessId(tb, Some(&mut explorer_pid));
            if explorer_pid == 0 {
                continue;
            }
            let Ok(hproc) = OpenProcess(
                PROCESS_VM_OPERATION | PROCESS_VM_READ | PROCESS_VM_WRITE,
                false,
                explorer_pid,
            ) else {
                continue;
            };
            let count = safe_send(tb, TB_BUTTONCOUNT, 0, 0) as isize;
            if count <= 0 || count > 256 {
                let _ = CloseHandle(hproc);
                continue;
            }
            let remote = VirtualAllocEx(hproc, None, 1024, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);
            if remote.is_null() {
                let _ = CloseHandle(hproc);
                continue;
            }

            for idx in 0..count {
                if safe_send(tb, TB_GETBUTTON, idx as usize, remote as isize) == 0 {
                    continue;
                }
                let mut btn = TbButton64::default();
                let mut read = 0usize;
                if ReadProcessMemory(
                    hproc,
                    remote,
                    &mut btn as *mut TbButton64 as *mut _,
                    std::mem::size_of::<TbButton64>(),
                    Some(&mut read),
                )
                .is_err()
                {
                    continue;
                }
                if (btn.fs_state & TBSTATE_HIDDEN) != 0 || btn.dw_data == 0 {
                    continue;
                }
                let mut td = TrayData64::default();
                if ReadProcessMemory(
                    hproc,
                    btn.dw_data as *const _,
                    &mut td as *mut TrayData64 as *mut _,
                    std::mem::size_of::<TrayData64>(),
                    Some(&mut read),
                )
                .is_err()
                {
                    continue;
                }
                let target_hwnd = hwnd_from_isize(td.hwnd as isize);
                if target_hwnd.0.is_null() || !IsWindow(Some(target_hwnd)).as_bool() {
                    continue;
                }
                let mut app_pid = 0u32;
                GetWindowThreadProcessId(target_hwnd, Some(&mut app_pid));
                if app_pid == 0 || app_pid == self_pid {
                    continue;
                }

                // Read tooltip text from iString pointer first, then TB_GETBUTTONTEXTW fallback
                let mut tip = String::new();
                let i_str = btn.i_string;
                if i_str > 0xFFFF {
                    let mut wbuf = vec![0u16; 220];
                    if ReadProcessMemory(
                        hproc,
                        i_str as *const _,
                        wbuf.as_mut_ptr() as *mut _,
                        wbuf.len() * 2,
                        Some(&mut read),
                    )
                    .is_ok()
                    {
                        tip = from_wide_slice(&wbuf).trim().to_string();
                    }
                }
                if tip.is_empty() {
                    let txt_len = safe_send(tb, TB_GETBUTTONTEXTW, btn.id_command as usize, remote as isize);
                    if txt_len > 0 && txt_len < 256 {
                        let mut wbuf = vec![0u16; txt_len + 1];
                        if ReadProcessMemory(
                            hproc,
                            remote,
                            wbuf.as_mut_ptr() as *mut _,
                            wbuf.len() * 2,
                            Some(&mut read),
                        )
                        .is_ok()
                        {
                            tip = from_wide_slice(&wbuf).trim().to_string();
                        }
                    }
                }

                let exe_path = query_pid_exe(app_pid);
                if td.callback_msg == 0 && exe_path.is_empty() {
                    continue;
                }
                let exe_stem = Path::new(&exe_path)
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .unwrap_or("")
                    .to_ascii_lowercase();
                let is_explorer = exe_stem == "explorer";

                // Filter out redundant Windows Explorer icons (Network / Battery / Volume / Action Center)
                // that MacDesk already renders natively in MenuBar & Control Center!
                // Keep genuinely useful hardware controls (USB Safely Remove & Bluetooth)!
                let low_tip = tip.to_ascii_lowercase();
                if is_explorer {
                    let keep_hw = low_tip.contains("安全删除")
                        || low_tip.contains("弹出")
                        || low_tip.contains("safely remove")
                        || low_tip.contains("eject")
                        || low_tip.contains("蓝牙")
                        || low_tip.contains("bluetooth");
                    if !keep_hw {
                        continue;
                    }
                }

                let id = format!("{}:{}", td.hwnd, td.uid);
                if !seen.insert(id.clone()) {
                    continue;
                }

                // Clean multi-line tooltip into crisp single-line title + status subtitle
                let lines: Vec<&str> = tip
                    .lines()
                    .map(str::trim)
                    .filter(|l| !l.is_empty())
                    .collect();
                let first_line = lines.first().copied().unwrap_or("");
                let title = if is_explorer {
                    if !first_line.is_empty() {
                        first_line.to_string()
                    } else {
                        "系统设备".into()
                    }
                } else if !first_line.is_empty() && first_line.chars().count() <= 22 {
                    first_line.to_string()
                } else {
                    friendly_app_name(
                        &exe_path,
                        if first_line.is_empty() {
                            "后台应用"
                        } else {
                            first_line
                        },
                    )
                };
                let status = if lines.len() > 1 {
                    lines[1..].join(" · ")
                } else if !first_line.is_empty() && !first_line.eq_ignore_ascii_case(&title) {
                    first_line.to_string()
                } else {
                    String::new()
                };
                let full_tip = if lines.is_empty() {
                    title.clone()
                } else {
                    lines.join(" · ")
                };

                let icon_key = if td.h_icon != 0 {
                    format!("tray:{}:{:x}", id, td.h_icon)
                } else {
                    exe_path.clone()
                };

                items.push(TrayAppItem {
                    id,
                    hwnd: hwnd_to_isize(target_hwnd),
                    uid: td.uid,
                    callback_msg: td.callback_msg,
                    u_version: if td.u_version == 4 { 4 } else { 0 },
                    pid: app_pid,
                    h_icon: td.h_icon as isize,
                    title,
                    status,
                    tooltip: full_tip,
                    exe_path,
                    icon_key,
                    is_system: is_explorer,
                });
            }

            let _ = VirtualFreeEx(hproc, remote, 0, MEM_RELEASE);
            let _ = CloseHandle(hproc);
        }
    }

    // Third-party apps FIRST, useful Windows hardware items (Bluetooth / USB Eject) at the end
    items.sort_by_key(|it| it.is_system);
    items
}

fn query_pid_exe(pid: u32) -> String {
    unsafe {
        let Ok(h) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
            return String::new();
        };
        let mut buf = [0u16; 512];
        let mut len = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(h, PROCESS_NAME_WIN32, PWSTR(buf.as_mut_ptr()), &mut len)
            .is_ok();
        let _ = CloseHandle(h);
        if ok {
            String::from_utf16_lossy(&buf[..len as usize])
        } else {
            String::new()
        }
    }
}

fn make_word_pair(lo: i32, hi: i32) -> usize {
    (((hi as u16) as usize) << 16) | ((lo as u16) as usize)
}

fn try_restore_pid_window(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    struct Ctx {
        pid: u32,
        best_vis: HWND,
        best_hid: HWND,
    }
    unsafe extern "system" fn enum_cb(hwnd: HWND, lp: LPARAM) -> BOOL {
        unsafe {
            let ctx = &mut *(lp.0 as *mut Ctx);
            let mut p = 0u32;
            GetWindowThreadProcessId(hwnd, Some(&mut p));
            if p != ctx.pid {
                return BOOL(1);
            }
            let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32;
            if (ex & WS_EX_TOOLWINDOW.0) != 0 {
                return BOOL(1);
            }
            let st = GetWindowLongPtrW(hwnd, GWL_STYLE) as u32;
            let has_title = GetWindowTextLengthW(hwnd) > 0;
            let has_cap = (st & WS_CAPTION.0) == WS_CAPTION.0;
            if !has_title && !has_cap {
                return BOOL(1);
            }
            if IsWindowVisible(hwnd).as_bool() {
                if ctx.best_vis.0.is_null() {
                    ctx.best_vis = hwnd;
                }
            } else if has_title && has_cap && ctx.best_hid.0.is_null() {
                ctx.best_hid = hwnd;
            }
            BOOL(1)
        }
    }
    let mut ctx = Ctx {
        pid,
        best_vis: HWND::default(),
        best_hid: HWND::default(),
    };
    unsafe {
        let _ = EnumWindows(Some(enum_cb), LPARAM(&mut ctx as *mut Ctx as isize));
        let target = if !ctx.best_vis.0.is_null() {
            ctx.best_vis
        } else {
            ctx.best_hid
        };
        if target.0.is_null() {
            return false;
        }
        let _ = AllowSetForegroundWindow(pid);
        let _ = ShowWindowAsync(
            target,
            if IsIconic(target).as_bool() {
                SW_RESTORE
            } else {
                SW_SHOW
            },
        );
        let _ = BringWindowToTop(target);
        let _ = SetForegroundWindow(target);
        true
    }
}

pub fn click_tray_item(item: &TrayAppItem, right_click: bool) {
    unsafe {
        let hwnd = hwnd_from_isize(item.hwnd);
        if hwnd.0.is_null() || !IsWindow(Some(hwnd)).as_bool() {
            return;
        }
        let mut pid = item.pid;
        if pid == 0 {
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
        }
        if pid != 0 {
            let _ = AllowSetForegroundWindow(pid);
        }
        let _ = SetForegroundWindow(hwnd);

        let mut pt = POINT::default();
        let _ = GetCursorPos(&mut pt);
        let wp_v3 = WPARAM(item.uid as usize);
        let wp_v4 = WPARAM(make_word_pair(pt.x, pt.y));
        let is_v4 = item.u_version == 4;

        let post_ev = |ev: u32| {
            if item.callback_msg == 0 {
                return;
            }
            if is_v4 {
                let lp = LPARAM(make_word_pair(ev as i32, item.uid as i32) as isize);
                let _ = PostMessageW(Some(hwnd), item.callback_msg, wp_v4, lp);
            } else {
                let _ = PostMessageW(Some(hwnd), item.callback_msg, wp_v3, LPARAM(ev as isize));
            }
        };

        if right_click {
            post_ev(WM_MOUSEMOVE);
            post_ev(WM_RBUTTONDOWN);
            post_ev(WM_RBUTTONUP);
            if is_v4 {
                post_ev(WM_CONTEXTMENU);
            }
        } else {
            post_ev(WM_MOUSEMOVE);
            post_ev(WM_LBUTTONDOWN);
            post_ev(WM_LBUTTONUP);
            post_ev(WM_LBUTTONDBLCLK);
            if is_v4 {
                post_ev(NIN_SELECT);
            }
            // If app didn't respond by activating its window within 80ms, restore its main window directly
            std::thread::sleep(std::time::Duration::from_millis(80));
            let fg = GetForegroundWindow();
            let mut fg_pid = 0u32;
            if !fg.0.is_null() {
                GetWindowThreadProcessId(fg, Some(&mut fg_pid));
            }
            if fg_pid != pid {
                let _ = try_restore_pid_window(pid);
            }
        }
    }
}

/// Manages MacDesk's own system tray icon so users can always open Settings or Quit cleanly.
pub struct OwnTrayIcon {
    hwnd: HWND,
    uid: u32,
    added: bool,
}

impl OwnTrayIcon {
    pub fn add(hwnd: HWND, callback_msg: u32, tip: &str) -> Self {
        let mut nid = NOTIFYICONDATAW {
            cbSize: std::mem::size_of::<NOTIFYICONDATAW>() as u32,
            hWnd: hwnd,
            uID: 0x4D44,
            uFlags: NIF_ICON | NIF_MESSAGE | NIF_TIP,
            uCallbackMessage: callback_msg,
            ..Default::default()
        };
        unsafe {
            if let Ok(icon) = LoadIconW(None, IDI_APPLICATION) {
                nid.hIcon = icon;
            }
        }
        let wide = to_wide(tip);
        let n = wide.len().min(nid.szTip.len());
        nid.szTip[..n].copy_from_slice(&wide[..n]);
        let added = unsafe { Shell_NotifyIconW(NIM_ADD, &nid).as_bool() };
        Self {
            hwnd,
            uid: 0x4D44,
            added,
        }
    }
}

impl Drop for OwnTrayIcon {
    fn drop(&mut self) {
        if self.added {
            let nid = NOTIFYICONDATAW {
                cbSize: std::mem::size_of::<NOTIFYICONDATAW>() as u32,
                hWnd: self.hwnd,
                uID: self.uid,
                ..Default::default()
            };
            unsafe {
                let _ = Shell_NotifyIconW(NIM_DELETE, &nid);
            }
        }
    }
}

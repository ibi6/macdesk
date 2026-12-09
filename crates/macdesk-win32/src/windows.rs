use crate::util::{
    friendly_app_name, from_wide_slice, get_current_wallpaper_path, hwnd_from_isize, hwnd_to_isize,
    is_os_dark_mode, set_os_dark_mode, to_wide,
};
use macdesk_core::config::OriginalSystemSnapshot;
use macdesk_core::dock_metrics::{evaluate_window_coverage, ScreenRect};
use macdesk_core::state::WindowInfo;
use parking_lot::Mutex;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicIsize, AtomicU32, Ordering};
use std::sync::OnceLock;
use windows::core::{BOOL, PCWSTR, PWSTR};
use windows::Win32::Foundation::{CloseHandle, FILETIME, HANDLE, HWND, LPARAM, POINT, RECT, WPARAM};
use windows::Win32::Graphics::Dwm::{
    DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS,
};
use windows::Win32::Graphics::Gdi::{
    BitBlt, CreateCompatibleDC, CreateDIBSection, CreateRectRgn, DeleteDC, DeleteObject, GetDC,
    GetMonitorInfoW, MonitorFromPoint, MonitorFromWindow, RedrawWindow, ReleaseDC, SelectObject,
    SetWindowRgn, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, MONITORINFO,
    MONITOR_DEFAULTTONEAREST, MONITOR_DEFAULTTOPRIMARY, RDW_ALLCHILDREN, RDW_ERASE, RDW_FRAME,
    RDW_INVALIDATE, SRCCOPY,
};
use windows::Win32::UI::ColorSystem::SetDeviceGammaRamp;
use windows::Win32::Security::{
    GetTokenInformation, TokenElevation, TOKEN_ELEVATION, TOKEN_QUERY,
};
use windows::Win32::System::Power::{
    SetSuspendState, SetThreadExecutionState, ES_CONTINUOUS, ES_DISPLAY_REQUIRED,
    ES_SYSTEM_REQUIRED,
};
use windows::Win32::System::Shutdown::{
    ExitWindowsEx, LockWorkStation, EWX_REBOOT, EWX_SHUTDOWN, SHTDN_REASON_MAJOR_OTHER,
};
use windows::Win32::System::Threading::{
    AttachThreadInput, GetCurrentProcess, GetCurrentProcessId, GetCurrentThreadId,
    GetProcessTimes, OpenProcess, OpenProcessToken, QueryFullProcessImageNameW, SetEvent,
    PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::Accessibility::{SetWinEventHook, UnhookWinEvent, HWINEVENTHOOK};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    keybd_event, GetAsyncKeyState, KEYBD_EVENT_FLAGS, KEYEVENTF_KEYUP, VK_B, VK_D, VK_LBUTTON,
    VK_LWIN, VK_MBUTTON, VK_RBUTTON, VK_RETURN,
};
use windows::Win32::UI::Shell::{
    SHAppBarMessage, SHQueryUserNotificationState, ShellExecuteW, ABE_BOTTOM, ABE_TOP,
    ABM_GETSTATE, ABM_NEW, ABM_QUERYPOS, ABM_REMOVE, ABM_SETPOS, ABM_SETSTATE, ABS_AUTOHIDE,
    APPBARDATA, QUNS_RUNNING_D3D_FULL_SCREEN,
};
use windows::Win32::UI::WindowsAndMessaging::{
    AllowSetForegroundWindow, BringWindowToTop, DispatchMessageW, EnumWindows, FindWindowExW,
    FindWindowW, GetAncestor, GetClassNameW, GetForegroundWindow, GetLastActivePopup,
    GetLayeredWindowAttributes, GetMessageW, GetWindow, GetWindowLongPtrW, GetWindowRect,
    GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId, IsHungAppWindow, IsIconic,
    IsWindow, IsWindowVisible, IsZoomed, OpenIcon, PostMessageW, PostThreadMessageW,
    SendMessageTimeoutW, SetForegroundWindow, SetWindowPos, ShowWindow, ShowWindowAsync,
    SwitchToThisWindow, SystemParametersInfoW, TranslateMessage, ASFW_ANY, EVENT_OBJECT_CREATE,
    EVENT_OBJECT_DESTROY, EVENT_OBJECT_HIDE, EVENT_OBJECT_LOCATIONCHANGE, EVENT_OBJECT_NAMECHANGE,
    EVENT_OBJECT_SHOW, EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_MINIMIZEEND,
    EVENT_SYSTEM_MINIMIZESTART, EVENT_SYSTEM_MOVESIZEEND, GA_ROOT, GA_ROOTOWNER, GWL_EXSTYLE,
    GWL_STYLE, GW_OWNER, HWND_BOTTOM, HWND_NOTOPMOST, HWND_TOP, HWND_TOPMOST,
    LAYERED_WINDOW_ATTRIBUTES_FLAGS, LWA_ALPHA, MSG, SC_RESTORE, SMTO_ABORTIFHUNG,
    SPIF_SENDCHANGE, SPI_SETWORKAREA, SWP_ASYNCWINDOWPOS, SWP_FRAMECHANGED, SWP_NOACTIVATE,
    SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, SWP_SHOWWINDOW, SW_HIDE, SW_MAXIMIZE, SW_MINIMIZE,
    SW_RESTORE, SW_SHOW, SW_SHOWNORMAL, SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS, WINEVENT_OUTOFCONTEXT,
    WINEVENT_SKIPOWNPROCESS, WM_CLOSE, WM_COMMAND, WM_QUIT, WM_SETTINGCHANGE, WM_SYSCOMMAND,
    WS_CAPTION, WS_CHILD, WS_EX_APPWINDOW, WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
    WS_EX_TOPMOST, WS_EX_TRANSPARENT, WS_THICKFRAME,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SnapLayout {
    Left,
    Right,
    Top,
    Bottom,
    Center,
    Maximize,
}

#[derive(Debug, Clone)]
pub struct WindowScanResult {
    pub windows: Vec<WindowInfo>,
    pub active_hwnd: isize,
    pub active_app_name: String,
    pub active_window_title: String,
    pub fullscreen_active: bool,
    pub primary_has_maximized: bool,
    pub dock_overlapped: bool,
}

pub fn get_primary_monitor_rects() -> (ScreenRect, ScreenRect) {
    unsafe {
        let hmon = MonitorFromPoint(POINT { x: 0, y: 0 }, MONITOR_DEFAULTTOPRIMARY);
        let mut mi = MONITORINFO {
            cbSize: std::mem::size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if GetMonitorInfoW(hmon, &mut mi).as_bool() {
            let mon = ScreenRect {
                left: mi.rcMonitor.left,
                top: mi.rcMonitor.top,
                right: mi.rcMonitor.right,
                bottom: mi.rcMonitor.bottom,
            };
            let work = ScreenRect {
                left: mi.rcWork.left,
                top: mi.rcWork.top,
                right: mi.rcWork.right,
                bottom: mi.rcWork.bottom,
            };
            return (mon, work);
        }
    }
    let fallback = ScreenRect {
        left: 0,
        top: 0,
        right: 1920,
        bottom: 1080,
    };
    (fallback, fallback)
}

static PID_EXE_CACHE: OnceLock<Mutex<HashMap<u32, (u64, String)>>> = OnceLock::new();

fn query_exe_path(pid: u32) -> String {
    let cache = PID_EXE_CACHE.get_or_init(|| Mutex::new(HashMap::with_capacity(64)));
    unsafe {
        let Ok(h) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
            return String::new();
        };
        let mut creation = FILETIME::default();
        let mut exit_ft = FILETIME::default();
        let mut kernel_ft = FILETIME::default();
        let mut user_ft = FILETIME::default();
        let creation_key =
            if GetProcessTimes(h, &mut creation, &mut exit_ft, &mut kernel_ft, &mut user_ft).is_ok()
            {
                let k = ((creation.dwHighDateTime as u64) << 32) | (creation.dwLowDateTime as u64);
                if k != 0 {
                    if let Some((cached_k, hit)) = cache.lock().get(&pid) {
                        if *cached_k == k {
                            let out = hit.clone();
                            let _ = CloseHandle(h);
                            return out;
                        }
                    }
                }
                k
            } else {
                0
            };
        let mut buf = [0u16; 512];
        let mut len = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(
            h,
            PROCESS_NAME_WIN32,
            PWSTR(buf.as_mut_ptr()),
            &mut len,
        )
        .is_ok();
        let _ = CloseHandle(h);
        if !ok {
            return String::new();
        }
        let resolved = String::from_utf16_lossy(&buf[..len as usize]);
        if !resolved.is_empty() && creation_key != 0 {
            let mut map = cache.lock();
            if map.len() > 256 {
                map.clear();
            }
            map.insert(pid, (creation_key, resolved.clone()));
        }
        resolved
    }
}

static DESKTOP_WIN_EVENT_HANDLE: AtomicIsize = AtomicIsize::new(0);
static WIN_HOOK_THREAD_ID: AtomicU32 = AtomicU32::new(0);

unsafe extern "system" fn desktop_winevent_proc(
    _hook: HWINEVENTHOOK,
    event: u32,
    hwnd: HWND,
    id_object: i32,
    id_child: i32,
    _thread: u32,
    _time: u32,
) {
    if id_object != 0 || id_child != 0 || hwnd.0.is_null() {
        return;
    }
    let relevant = if event == EVENT_OBJECT_LOCATIONCHANGE {
        // Detect programmatic fullscreen (F11 / Douyin / Bilibili / YouTube) and maximize/restore
        // transitions immediately while keeping background/off-focus location chatter at 0 wakeups!
        unsafe { hwnd == GetForegroundWindow() }
    } else {
        matches!(
            event,
            EVENT_SYSTEM_FOREGROUND
                | EVENT_SYSTEM_MOVESIZEEND
                | EVENT_SYSTEM_MINIMIZESTART
                | EVENT_SYSTEM_MINIMIZEEND
                | EVENT_OBJECT_CREATE
                | EVENT_OBJECT_DESTROY
                | EVENT_OBJECT_SHOW
                | EVENT_OBJECT_HIDE
                | EVENT_OBJECT_NAMECHANGE
        )
    };
    if !relevant {
        return;
    }
    // Reject child-control window churn (browsers/Electron/VSCode fire thousands of child
    // SHOW/HIDE/NAMECHANGE events that never affect top-level desktop windows).
    if event != EVENT_OBJECT_DESTROY {
        unsafe {
            let style = GetWindowLongPtrW(hwnd, GWL_STYLE) as u32;
            if (style & WS_CHILD.0) != 0 || GetAncestor(hwnd, GA_ROOT) != hwnd {
                return;
            }
        }
    }
    let raw = DESKTOP_WIN_EVENT_HANDLE.load(Ordering::Relaxed);
    if raw != 0 {
        unsafe {
            let _ = SetEvent(HANDLE(raw as *mut _));
        }
    }
}

/// Spawns a zero-CPU OS `SetWinEventHook` listener that signals `wake_event` ONLY when a top-level
/// desktop window changes foreground/visibility/title/size/lifecycle (replaces 450ms `EnumWindows` polling!).
pub fn spawn_desktop_window_event_hook(wake_event: HANDLE) -> Option<std::thread::JoinHandle<()>> {
    DESKTOP_WIN_EVENT_HANDLE.store(wake_event.0 as isize, Ordering::SeqCst);
    std::thread::Builder::new()
        .name("macdesk-win-hook".into())
        .spawn(move || unsafe {
            WIN_HOOK_THREAD_ID.store(GetCurrentThreadId(), Ordering::SeqCst);
            let flags = WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS;
            // Narrow event ranges to avoid subscribing to high-frequency accessibility chatter
            // (EVENT_OBJECT_REORDER/FOCUS/SELECTION/STATECHANGE/VALUECHANGE in browsers & IDEs).
            let hooks = [
                SetWinEventHook(
                    EVENT_SYSTEM_FOREGROUND,
                    EVENT_SYSTEM_FOREGROUND,
                    None,
                    Some(desktop_winevent_proc),
                    0,
                    0,
                    flags,
                ),
                SetWinEventHook(
                    EVENT_SYSTEM_MOVESIZEEND,
                    EVENT_SYSTEM_MOVESIZEEND,
                    None,
                    Some(desktop_winevent_proc),
                    0,
                    0,
                    flags,
                ),
                SetWinEventHook(
                    EVENT_SYSTEM_MINIMIZESTART,
                    EVENT_SYSTEM_MINIMIZEEND,
                    None,
                    Some(desktop_winevent_proc),
                    0,
                    0,
                    flags,
                ),
                SetWinEventHook(
                    EVENT_OBJECT_CREATE,
                    EVENT_OBJECT_HIDE,
                    None,
                    Some(desktop_winevent_proc),
                    0,
                    0,
                    flags,
                ),
                SetWinEventHook(
                    EVENT_OBJECT_LOCATIONCHANGE,
                    EVENT_OBJECT_NAMECHANGE,
                    None,
                    Some(desktop_winevent_proc),
                    0,
                    0,
                    flags,
                ),
            ];
            let mut msg = MSG::default();
            while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
            for h in hooks {
                if !h.is_invalid() {
                    let _ = UnhookWinEvent(h);
                }
            }
            WIN_HOOK_THREAD_ID.store(0, Ordering::SeqCst);
        })
        .ok()
}

/// Stops the `SetWinEventHook` message thread cleanly before closing its wake event handle.
pub fn stop_desktop_window_event_hook() {
    DESKTOP_WIN_EVENT_HANDLE.store(0, Ordering::SeqCst);
    let tid = WIN_HOOK_THREAD_ID.swap(0, Ordering::SeqCst);
    if tid != 0 {
        unsafe {
            let _ = PostThreadMessageW(tid, WM_QUIT, WPARAM(0), LPARAM(0));
        }
    }
}

fn get_window_title(hwnd: HWND) -> String {
    unsafe {
        let len = GetWindowTextLengthW(hwnd);
        if len <= 0 {
            return String::new();
        }
        let mut buf = vec![0u16; (len + 1) as usize];
        let n = GetWindowTextW(hwnd, &mut buf);
        if n > 0 {
            String::from_utf16_lossy(&buf[..n as usize])
        } else {
            String::new()
        }
    }
}

fn get_window_class(hwnd: HWND) -> String {
    unsafe {
        let mut buf = [0u16; 128];
        let n = GetClassNameW(hwnd, &mut buf);
        if n > 0 {
            String::from_utf16_lossy(&buf[..n as usize])
        } else {
            String::new()
        }
    }
}

fn is_cloaked(hwnd: HWND) -> bool {
    unsafe {
        let mut cloaked: u32 = 0;
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED,
            &mut cloaked as *mut u32 as *mut _,
            std::mem::size_of::<u32>() as u32,
        )
        .is_ok()
            && cloaked != 0
    }
}

pub fn scan_desktop_windows(
    own_hwnds: &HashSet<isize>,
    top_bar_h: i32,
    dock_zone_h: i32,
) -> WindowScanResult {
    let (mon_rect, _) = get_primary_monitor_rects();
    let self_pid = unsafe { GetCurrentProcessId() };
    let fg_hwnd = unsafe { GetForegroundWindow() };
    let fg_id = hwnd_to_isize(fg_hwnd);
    let fg_root_owner = if !fg_hwnd.0.is_null() {
        hwnd_to_isize(unsafe { GetAncestor(fg_hwnd, GA_ROOTOWNER) })
    } else {
        0
    };

    struct EnumCtx<'a> {
        self_pid: u32,
        own_hwnds: &'a HashSet<isize>,
        fg_id: isize,
        fg_root_owner: isize,
        mon_rect: ScreenRect,
        top_bar_h: i32,
        dock_zone_h: i32,
        windows: Vec<WindowInfo>,
        primary_has_maximized: bool,
        dock_overlapped: bool,
        fullscreen_active: bool,
    }

    unsafe extern "system" fn enum_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
        unsafe {
            let ctx = &mut *(lparam.0 as *mut EnumCtx);
            let hid = hwnd_to_isize(hwnd);
            if ctx.own_hwnds.contains(&hid) || !IsWindowVisible(hwnd).as_bool() {
                return BOOL(1);
            }
            let mut pid = 0u32;
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
            if pid == 0 || pid == ctx.self_pid {
                return BOOL(1);
            }

            let style = GetWindowLongPtrW(hwnd, GWL_STYLE) as u32;
            if (style & WS_CHILD.0) != 0 {
                return BOOL(1);
            }
            let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32;
            if (ex & WS_EX_TOOLWINDOW.0) != 0 && (ex & WS_EX_APPWINDOW.0) == 0 {
                return BOOL(1);
            }
            if (ex & WS_EX_NOACTIVATE.0) != 0 && (ex & WS_EX_APPWINDOW.0) == 0 {
                return BOOL(1);
            }
            // Filter click-through HUD overlays (e.g., GamePP / RTSS / FPS monitors / desktop lyrics)
            if (ex & WS_EX_LAYERED.0) != 0
                && (ex & WS_EX_TRANSPARENT.0) != 0
                && (ex & WS_EX_APPWINDOW.0) == 0
            {
                return BOOL(1);
            }
            // Filter completely invisible (alpha == 0) layered overlay host windows
            if (ex & WS_EX_LAYERED.0) != 0 {
                let mut alpha: u8 = 255;
                let mut lwa_flags = LAYERED_WINDOW_ATTRIBUTES_FLAGS(0);
                if GetLayeredWindowAttributes(hwnd, None, Some(&mut alpha), Some(&mut lwa_flags))
                    .is_ok()
                    && (lwa_flags.0 & LWA_ALPHA.0) != 0
                    && alpha == 0
                {
                    return BOOL(1);
                }
            }
            // Filter borderless topmost desktop HUD widgets without caption or resize frame
            // (GamePP hardware monitor bar, RTSS OSD, floating desktop balls/lyrics)
            if (ex & WS_EX_TOPMOST.0) != 0
                && (style & WS_CAPTION.0) == 0
                && (style & WS_THICKFRAME.0) == 0
                && (ex & WS_EX_APPWINDOW.0) == 0
            {
                return BOOL(1);
            }
            if let Ok(owner) = GetWindow(hwnd, GW_OWNER) {
                if !owner.0.is_null() && (ex & WS_EX_APPWINDOW.0) == 0 {
                    // Delphi VCL apps (e.g. AIDA64, Total Commander) own their main TForm via a
                    // hidden 0x0 TApplication window; keep the main TForm listed while open!
                    let delphi_main = get_window_class(owner) == "TApplication"
                        && !IsIconic(owner).as_bool()
                        && (style & WS_CAPTION.0) != 0;
                    if !delphi_main {
                        return BOOL(1);
                    }
                }
            }
            if is_cloaked(hwnd) {
                return BOOL(1);
            }

            let cls = get_window_class(hwnd);
            if matches!(
                cls.as_str(),
                "Progman"
                    | "WorkerW"
                    | "Shell_TrayWnd"
                    | "Shell_SecondaryTrayWnd"
                    | "Windows.UI.Core.CoreWindow"
                    | "ApplicationFrameInputSinkWindow"
                    | "IME"
                    | "MSCTFIME UI"
                    | "GDI+ Hook Window Class"
                    | "EdgeUiInputTopWndClass"
                    | "NativeHWNDHost"
                    | "Windows.UI.Input.InputSite.WindowClass"
            ) {
                return BOOL(1);
            }

            let title = get_window_title(hwnd);
            if title.is_empty() {
                return BOOL(1);
            }
            let title_low = title.to_ascii_lowercase();
            // Never list/focus internal hidden framework helper windows (e.g. Wails v3's `__wails_hidden_main_window` used by Arke!)
            if title_low.starts_with("__wails_hidden")
                || title_low.contains("wails_hidden")
                || matches!(
                    title.as_str(),
                    "Default IME"
                        | "MSCTFIME UI"
                        | "Program Manager"
                        | "Windows Input Experience"
                        | "Microsoft Text Input Application"
                )
            {
                return BOOL(1);
            }

            let minimized = IsIconic(hwnd).as_bool();
            let maximized = IsZoomed(hwnd).as_bool();
            let mut rc = RECT::default();
            let rect = if GetWindowRect(hwnd, &mut rc).is_ok() {
                Some(ScreenRect {
                    left: rc.left,
                    top: rc.top,
                    right: rc.right,
                    bottom: rc.bottom,
                })
            } else {
                None
            };

            if !minimized {
                if let Some(r) = rect {
                    // Filter out zero-size / tiny / offscreen hidden helper windows
                    if r.width() < 48 || r.height() < 48 || r.right <= -10000 || r.bottom <= -10000 {
                        return BOOL(1);
                    }
                    let covers_full_monitor = r.left <= ctx.mon_rect.left + 2
                        && r.top <= ctx.mon_rect.top + 2
                        && r.right >= ctx.mon_rect.right - 2
                        && r.bottom >= ctx.mon_rect.bottom - 2;
                    // True fullscreen covers the ENTIRE monitor (including top_bar_h=32px, which normal
                    // maximized windows NEVER cover!). Works even for Chromium/Electron/Douyin/video apps
                    // that keep WS_CAPTION set while in fullscreen mode or pop up owned player overlays!
                    let is_true_fullscreen = covers_full_monitor
                        && ((style & WS_CAPTION.0) == 0 || !maximized || ctx.top_bar_h > 0);
                    if is_true_fullscreen && (hid == ctx.fg_id || (ctx.fg_root_owner != 0 && hid == ctx.fg_root_owner)) {
                        ctx.fullscreen_active = true;
                    }
                    let cov = evaluate_window_coverage(
                        r,
                        maximized,
                        ctx.mon_rect,
                        ctx.top_bar_h,
                        ctx.dock_zone_h,
                        None,
                    );
                    if cov.touches_top_maximized {
                        ctx.primary_has_maximized = true;
                    }
                    if cov.overlaps_dock {
                        ctx.dock_overlapped = true;
                    }
                }
            }

            let exe_path = query_exe_path(pid);
            let is_borderless_or_topmost = (style & WS_CAPTION.0) == 0
                || (ex & WS_EX_TOPMOST.0) != 0
                || (ex & WS_EX_TRANSPARENT.0) != 0;
            if is_known_hud_overlay_window(&exe_path, &cls, &title, is_borderless_or_topmost) {
                return BOOL(1);
            }
            let app_name = friendly_app_name(&exe_path, &title);

            ctx.windows.push(WindowInfo {
                hwnd: hid,
                pid,
                title,
                exe_path,
                app_name,
                minimized,
                maximized,
                rect,
                is_active: hid == ctx.fg_id,
            });
            BOOL(1)
        }
    }

    let mut ctx = EnumCtx {
        self_pid,
        own_hwnds,
        fg_id,
        fg_root_owner,
        mon_rect,
        top_bar_h,
        dock_zone_h,
        windows: Vec::with_capacity(32),
        primary_has_maximized: false,
        dock_overlapped: false,
        fullscreen_active: false,
    };

    unsafe {
        let _ = EnumWindows(Some(enum_proc), LPARAM(&mut ctx as *mut EnumCtx as isize));

        // Only treat true exclusive D3D fullscreen games as fullscreen (NEVER QUNS_BUSY, which triggers falsely
        // on normal Win10 desktop/video/notification states and causes shell hide/show flickering!)
        if let Ok(state) = SHQueryUserNotificationState() {
            if state == QUNS_RUNNING_D3D_FULL_SCREEN {
                let fg_cls = get_window_class(fg_hwnd);
                if fg_cls != "Progman" && fg_cls != "WorkerW" && !own_hwnds.contains(&fg_id) {
                    ctx.fullscreen_active = true;
                }
            }
        }
    }

    let (active_app_name, active_window_title) = ctx
        .windows
        .iter()
        .find(|w| w.hwnd == fg_id)
        .map(|w| (w.app_name.clone(), w.title.clone()))
        .unwrap_or_else(|| ("访达".into(), String::new()));

    WindowScanResult {
        windows: ctx.windows,
        active_hwnd: fg_id,
        active_app_name,
        active_window_title,
        fullscreen_active: ctx.fullscreen_active,
        primary_has_maximized: ctx.primary_has_maximized,
        dock_overlapped: ctx.dock_overlapped,
    }
}

pub fn is_window_foreground(hwnd_id: isize) -> bool {
    if hwnd_id == 0 {
        return false;
    }
    unsafe {
        let hwnd = hwnd_from_isize(hwnd_id);
        let fg = GetForegroundWindow();
        if fg == hwnd {
            return true;
        }
        let popup = GetLastActivePopup(hwnd);
        !popup.0.is_null() && fg == popup
    }
}

/// Returns `true` if MacDesk is currently running with Administrator elevation.
pub fn is_current_process_elevated() -> bool {
    static ELEVATED: OnceLock<bool> = OnceLock::new();
    *ELEVATED.get_or_init(|| unsafe {
        let mut token = HANDLE::default();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).is_err() {
            return false;
        }
        let mut elev = TOKEN_ELEVATION::default();
        let mut ret_len = 0u32;
        let ok = GetTokenInformation(
            token,
            TokenElevation,
            Some(&mut elev as *mut TOKEN_ELEVATION as *mut _),
            std::mem::size_of::<TOKEN_ELEVATION>() as u32,
            &mut ret_len,
        )
        .is_ok();
        let _ = CloseHandle(token);
        ok && elev.TokenIsElevated != 0
    })
}

/// Checks whether the target window belongs to a higher-privilege (Administrator) process.
fn is_hwnd_elevated(hwnd: HWND) -> bool {
    unsafe {
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        if pid == 0 {
            return false;
        }
        let Ok(proc) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
            return !is_current_process_elevated();
        };
        let mut token = HANDLE::default();
        let elevated = if OpenProcessToken(proc, TOKEN_QUERY, &mut token).is_ok() {
            let mut elev = TOKEN_ELEVATION::default();
            let mut ret_len = 0u32;
            let ok = GetTokenInformation(
                token,
                TokenElevation,
                Some(&mut elev as *mut TOKEN_ELEVATION as *mut _),
                std::mem::size_of::<TOKEN_ELEVATION>() as u32,
                &mut ret_len,
            )
            .is_ok();
            let _ = CloseHandle(token);
            ok && elev.TokenIsElevated != 0
        } else {
            !is_current_process_elevated()
        };
        let _ = CloseHandle(proc);
        elevated
    }
}

/// Launches a new elevated instance of the current executable via Windows' standard UAC prompt.
/// Returns `true` if the user accepted UAC and the new elevated process was started.
pub fn relaunch_as_admin(args: &str) -> bool {
    let Ok(exe) = std::env::current_exe() else {
        return false;
    };
    let verb = to_wide("runas");
    let file = to_wide(&exe.to_string_lossy());
    let params = to_wide(args);
    unsafe {
        let res = ShellExecuteW(
            None,
            PCWSTR(verb.as_ptr()),
            PCWSTR(file.as_ptr()),
            if args.is_empty() {
                PCWSTR::null()
            } else {
                PCWSTR(params.as_ptr())
            },
            PCWSTR::null(),
            SW_SHOWNORMAL,
        );
        (res.0 as isize) > 32
    }
}

/// For Delphi VCL apps (e.g. AIDA64, Total Commander, Cheat Engine) whose taskbar window is a
/// hidden `0x0` `TApplication` owner window, locates the owned main `TForm` window so restoring
/// from the Dock brings the real GUI window back cleanly!
fn find_delphi_owned_main_form(app_hwnd: HWND) -> Option<HWND> {
    struct Ctx {
        owner: HWND,
        pid: u32,
        best: HWND,
        best_score: i32,
    }
    unsafe extern "system" fn enum_cb(w: HWND, lp: LPARAM) -> BOOL {
        unsafe {
            let ctx = &mut *(lp.0 as *mut Ctx);
            if w == ctx.owner {
                return BOOL(1);
            }
            let mut p = 0u32;
            GetWindowThreadProcessId(w, Some(&mut p));
            if p != ctx.pid {
                return BOOL(1);
            }
            let Ok(own) = GetWindow(w, GW_OWNER) else {
                return BOOL(1);
            };
            if own != ctx.owner {
                return BOOL(1);
            }
            let style = GetWindowLongPtrW(w, GWL_STYLE) as u32;
            let ex = GetWindowLongPtrW(w, GWL_EXSTYLE) as u32;
            if (style & WS_CHILD.0) != 0 || (ex & WS_EX_TOOLWINDOW.0) != 0 {
                return BOOL(1);
            }
            let title = get_window_title(w);
            let mut rc = RECT::default();
            let area_ok = GetWindowRect(w, &mut rc).is_ok()
                && (rc.right - rc.left) >= 120
                && (rc.bottom - rc.top) >= 80;
            let mut score = 0;
            if !title.is_empty() {
                score += 4;
            }
            if (style & WS_CAPTION.0) != 0 {
                score += 3;
            }
            if area_ok {
                score += 2;
            }
            if IsWindowVisible(w).as_bool() {
                score += 1;
            }
            if score > ctx.best_score {
                ctx.best_score = score;
                ctx.best = w;
            }
            BOOL(1)
        }
    }
    let mut pid = 0u32;
    unsafe {
        GetWindowThreadProcessId(app_hwnd, Some(&mut pid));
        if pid == 0 {
            return None;
        }
        let mut ctx = Ctx {
            owner: app_hwnd,
            pid,
            best: HWND::default(),
            best_score: 0,
        };
        let _ = EnumWindows(Some(enum_cb), LPARAM(&mut ctx as *mut Ctx as isize));
        if ctx.best.0.is_null() {
            None
        } else {
            Some(ctx.best)
        }
    }
}

unsafe fn restore_iconic_or_hidden_hwnd(w: HWND) {
    unsafe {
        if w.0.is_null() || !IsWindow(Some(w)).as_bool() {
            return;
        }
        let hung = IsHungAppWindow(w).as_bool();
        let iconic = IsIconic(w).as_bool();
        if iconic {
            // Delphi TApplication (e.g. AIDA64) specifically listens for WM_SYSCOMMAND(SC_RESTORE)
            // + WM_QUERYOPEN (via OpenIcon) to invoke Application.Restore() and un-hide its TForm!
            // Always prefer non-blocking async calls when a target window might be busy/hung so
            // a stalled third-party app can NEVER freeze MacDesk's UI thread!
            let _ = PostMessageW(Some(w), WM_SYSCOMMAND, WPARAM(SC_RESTORE as usize), LPARAM(0));
            let _ = ShowWindowAsync(w, SW_RESTORE);
            if !hung {
                let _ = OpenIcon(w);
            }
        } else if !IsWindowVisible(w).as_bool() {
            let _ = ShowWindowAsync(w, SW_SHOW);
        }
    }
}

/// Reliably restores and brings ANY desktop window to the very front & keyboard focus,
/// including Delphi `TApplication`-owned windows (AIDA64, Total Commander, etc.) and
/// triggers from `WS_EX_NOACTIVATE` Dock/MenuBar surfaces on Windows 10/11!
///
/// Returns `false` ONLY when a minimized window belongs to an Administrator (elevated) process
/// and Windows UIPI blocks our non-elevated process from restoring it.
pub fn focus_window(hwnd_id: isize) -> bool {
    unsafe {
        let base_hwnd = hwnd_from_isize(hwnd_id);
        if !IsWindow(Some(base_hwnd)).as_bool() {
            return true;
        }

        // 1. Handle Delphi VCL `TApplication` owner & owned-window chains cleanly (e.g. AIDA64!)
        let base_cls = get_window_class(base_hwnd);
        let owner_opt = GetWindow(base_hwnd, GW_OWNER)
            .ok()
            .filter(|h| !h.0.is_null() && *h != base_hwnd && IsWindow(Some(*h)).as_bool());
        let root_owner_opt = {
            let ro = GetAncestor(base_hwnd, GA_ROOTOWNER);
            if !ro.0.is_null() && ro != base_hwnd && Some(ro) != owner_opt && IsWindow(Some(ro)).as_bool() {
                Some(ro)
            } else {
                None
            }
        };

        let mut target_hwnd = base_hwnd;
        if base_cls == "TApplication" {
            // Restore TApplication itself first (sends SC_RESTORE so Delphi calls Application.Restore)
            restore_iconic_or_hidden_hwnd(base_hwnd);
            if let Some(main_form) = find_delphi_owned_main_form(base_hwnd) {
                restore_iconic_or_hidden_hwnd(main_form);
                target_hwnd = main_form;
            }
        } else {
            if let Some(own) = owner_opt {
                if IsIconic(own).as_bool() || get_window_class(own) == "TApplication" {
                    restore_iconic_or_hidden_hwnd(own);
                }
            }
            if let Some(ro) = root_owner_opt {
                if IsIconic(ro).as_bool() || get_window_class(ro) == "TApplication" {
                    restore_iconic_or_hidden_hwnd(ro);
                }
            }
        }

        let popup = GetLastActivePopup(target_hwnd);
        let hwnd = if !popup.0.is_null()
            && popup != target_hwnd
            && !IsIconic(target_hwnd).as_bool()
            && IsWindow(Some(popup)).as_bool()
            && IsWindowVisible(popup).as_bool()
        {
            popup
        } else {
            target_hwnd
        };

        restore_iconic_or_hidden_hwnd(hwnd);

        let _ = AllowSetForegroundWindow(ASFW_ANY);
        let fg = GetForegroundWindow();
        let cur_tid = GetCurrentThreadId();
        let fg_tid = if !fg.0.is_null() {
            GetWindowThreadProcessId(fg, None)
        } else {
            0
        };
        let target_tid = GetWindowThreadProcessId(hwnd, None);

        let fg_hung = !fg.0.is_null() && IsHungAppWindow(fg).as_bool();
        let target_hung = IsHungAppWindow(hwnd).as_bool();
        let att_fg = !fg_hung
            && fg_tid != 0
            && fg_tid != cur_tid
            && AttachThreadInput(cur_tid, fg_tid, true).as_bool();
        let att_tgt = !target_hung
            && target_tid != 0
            && target_tid != cur_tid
            && target_tid != fg_tid
            && AttachThreadInput(cur_tid, target_tid, true).as_bool();

        let _ = BringWindowToTop(hwnd);
        let _ = SetForegroundWindow(hwnd);

        // Fallback 1: Native Windows taskbar API (`SwitchToThisWindow`) handles iconic restore & WS_EX_NOACTIVATE
        if IsIconic(hwnd).as_bool() || GetForegroundWindow() != hwnd {
            SwitchToThisWindow(hwnd, true);
            if IsIconic(hwnd).as_bool() {
                let _ = ShowWindowAsync(hwnd, SW_RESTORE);
                if !target_hung {
                    let _ = OpenIcon(hwnd);
                }
            }
            let _ = BringWindowToTop(hwnd);
            let _ = SetForegroundWindow(hwnd);
        }

        // Fallback 2: Non-blocking Z-order raise for stubborn Chromium/WebView2/multi-window apps
        if GetForegroundWindow() != hwnd && !IsIconic(hwnd).as_bool() {
            let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32;
            let was_topmost = (ex & WS_EX_TOPMOST.0) != 0;
            if !was_topmost {
                let _ = SetWindowPos(
                    hwnd,
                    Some(HWND_TOPMOST),
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW | SWP_ASYNCWINDOWPOS,
                );
                let _ = SetWindowPos(
                    hwnd,
                    Some(HWND_NOTOPMOST),
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW | SWP_ASYNCWINDOWPOS,
                );
            } else {
                let _ = SetWindowPos(
                    hwnd,
                    Some(HWND_TOP),
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW | SWP_ASYNCWINDOWPOS,
                );
            }
            let _ = BringWindowToTop(hwnd);
            let _ = SetForegroundWindow(hwnd);
        }

        if att_tgt {
            let _ = AttachThreadInput(cur_tid, target_tid, false);
        }
        if att_fg {
            let _ = AttachThreadInput(cur_tid, fg_tid, false);
        }

        let still_iconic = IsIconic(hwnd).as_bool() || IsIconic(base_hwnd).as_bool();
        if still_iconic && !is_current_process_elevated() && is_hwnd_elevated(base_hwnd) {
            return false;
        }
        true
    }
}

pub fn minimize_window(hwnd_id: isize) {
    unsafe {
        let hwnd = hwnd_from_isize(hwnd_id);
        if IsWindow(Some(hwnd)).as_bool() {
            let _ = ShowWindowAsync(hwnd, SW_MINIMIZE);
        }
    }
}

pub fn close_window(hwnd_id: isize) {
    unsafe {
        let hwnd = hwnd_from_isize(hwnd_id);
        if IsWindow(Some(hwnd)).as_bool() {
            let _ = PostMessageW(Some(hwnd), WM_CLOSE, WPARAM(0), LPARAM(0));
        }
    }
}

pub fn send_window_to_bottom(hwnd_id: isize) {
    unsafe {
        let hwnd = hwnd_from_isize(hwnd_id);
        if IsWindow(Some(hwnd)).as_bool() {
            let _ = SetWindowPos(
                hwnd,
                Some(HWND_BOTTOM),
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
            );
        }
    }
}

pub fn toggle_pin_top(hwnd_id: isize) -> bool {
    unsafe {
        let hwnd = if hwnd_id != 0 {
            hwnd_from_isize(hwnd_id)
        } else {
            GetForegroundWindow()
        };
        if !IsWindow(Some(hwnd)).as_bool() {
            return false;
        }
        let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32;
        let currently_top = (ex & WS_EX_TOPMOST.0) != 0;
        let after = if currently_top {
            HWND_NOTOPMOST
        } else {
            HWND_TOPMOST
        };
        let _ = SetWindowPos(
            hwnd,
            Some(after),
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
        );
        !currently_top
    }
}

pub fn position_window_rect(hwnd_id: isize, target: ScreenRect) {
    unsafe {
        let hwnd = hwnd_from_isize(hwnd_id);
        if !IsWindow(Some(hwnd)).as_bool() || IsHungAppWindow(hwnd).as_bool() {
            return;
        }
        if IsIconic(hwnd).as_bool() || IsZoomed(hwnd).as_bool() {
            let _ = ShowWindow(hwnd, SW_RESTORE);
        }
        // Compensate DWM invisible shadow borders for pixel-flush snapping
        let mut raw = RECT::default();
        let mut ext = RECT::default();
        let (dl, dt, dr, db) = if GetWindowRect(hwnd, &mut raw).is_ok()
            && DwmGetWindowAttribute(
                hwnd,
                DWMWA_EXTENDED_FRAME_BOUNDS,
                &mut ext as *mut RECT as *mut _,
                std::mem::size_of::<RECT>() as u32,
            )
            .is_ok()
        {
            (
                ext.left - raw.left,
                ext.top - raw.top,
                raw.right - ext.right,
                raw.bottom - ext.bottom,
            )
        } else {
            (0, 0, 0, 0)
        };
        let x = target.left - dl;
        let y = target.top - dt;
        let w = (target.width() + dl + dr).max(160);
        let h = (target.height() + dt + db).max(120);
        let _ = SetWindowPos(hwnd, None, x, y, w, h, SWP_NOZORDER | SWP_NOACTIVATE);
    }
}

pub fn snap_foreground_window(layout: SnapLayout) {
    let hwnd = unsafe { GetForegroundWindow() };
    let hid = hwnd_to_isize(hwnd);
    if hid == 0 {
        return;
    }
    let (_, wa) = get_primary_monitor_rects();
    let w = wa.width();
    let h = wa.height();
    let rect = match layout {
        SnapLayout::Left => ScreenRect {
            left: wa.left,
            top: wa.top,
            right: wa.left + w / 2,
            bottom: wa.bottom,
        },
        SnapLayout::Right => ScreenRect {
            left: wa.left + w / 2,
            top: wa.top,
            right: wa.right,
            bottom: wa.bottom,
        },
        SnapLayout::Top => ScreenRect {
            left: wa.left,
            top: wa.top,
            right: wa.right,
            bottom: wa.top + h / 2,
        },
        SnapLayout::Bottom => ScreenRect {
            left: wa.left,
            top: wa.top + h / 2,
            right: wa.right,
            bottom: wa.bottom,
        },
        SnapLayout::Center => {
            let cw = ((w as f32) * 0.72).round() as i32;
            let ch = ((h as f32) * 0.78).round() as i32;
            let cx = wa.left + (w - cw) / 2;
            let cy = wa.top + (h - ch) / 2;
            ScreenRect {
                left: cx,
                top: cy,
                right: cx + cw,
                bottom: cy + ch,
            }
        }
        SnapLayout::Maximize => {
            unsafe {
                let _ = ShowWindow(hwnd, SW_MAXIMIZE);
            }
            return;
        }
    };
    position_window_rect(hid, rect);
}

pub fn get_taskbar_auto_hide() -> bool {
    unsafe {
        let cls = to_wide("Shell_TrayWnd");
        if let Ok(hwnd) = FindWindowW(PCWSTR(cls.as_ptr()), PCWSTR::null()) {
            let mut abd = APPBARDATA {
                cbSize: std::mem::size_of::<APPBARDATA>() as u32,
                hWnd: hwnd,
                ..Default::default()
            };
            let state = SHAppBarMessage(ABM_GETSTATE, &mut abd);
            return (state & ABS_AUTOHIDE as usize) != 0;
        }
    }
    false
}

unsafe fn set_taskbar_hwnd_visible(hwnd: HWND, show: bool) {
    unsafe {
        if hwnd.0.is_null() {
            return;
        }
        if show {
            // bRedraw = true + SWP_FRAMECHANGED + RedrawWindow ensures Win11 XAML taskbar
            // immediately repaints cleanly instead of staying invisible after restoring region!
            let _ = SetWindowRgn(hwnd, None, true);
            let _ = ShowWindowAsync(hwnd, SW_SHOW);
            let _ = SetWindowPos(
                hwnd,
                None,
                0,
                0,
                0,
                0,
                SWP_NOMOVE
                    | SWP_NOSIZE
                    | SWP_NOZORDER
                    | SWP_NOACTIVATE
                    | SWP_SHOWWINDOW
                    | SWP_FRAMECHANGED,
            );
            let _ = RedrawWindow(
                Some(hwnd),
                None,
                None,
                RDW_INVALIDATE | RDW_ERASE | RDW_FRAME | RDW_ALLCHILDREN,
            );
        } else {
            let rgn = CreateRectRgn(0, 0, 0, 0);
            if !rgn.is_invalid() {
                // Ownership of rgn transfers to Windows on success; free it on failure so no GDI leak!
                if SetWindowRgn(hwnd, Some(rgn), false) == 0 {
                    let _ = DeleteObject(rgn.into());
                }
            }
            let _ = ShowWindowAsync(hwnd, SW_HIDE);
        }
    }
}

fn toggle_start_buttons(show: bool) {
    unsafe {
        let btn_cls = to_wide("Button");
        for title in ["Start", "开始"] {
            let t = to_wide(title);
            if let Ok(h) = FindWindowW(PCWSTR(btn_cls.as_ptr()), PCWSTR(t.as_ptr())) {
                if !h.0.is_null() {
                    set_taskbar_hwnd_visible(h, show);
                }
            }
        }
    }
}

/// Fast periodic enforcement when `taskbar.mode == "hidden"` so Win10 Explorer can NEVER
/// resurface the 2px bottom trigger line or slide the taskbar back up when hovering the Dock.
/// Returns `true` if Explorer had resurfaced a taskbar window and we re-hid it.
pub fn ensure_taskbar_hidden() -> bool {
    let mut rehid = false;
    unsafe {
        let cls = to_wide("Shell_TrayWnd");
        if let Ok(hwnd) = FindWindowW(PCWSTR(cls.as_ptr()), PCWSTR::null()) {
            if !hwnd.0.is_null() && IsWindowVisible(hwnd).as_bool() {
                set_taskbar_hwnd_visible(hwnd, false);
                rehid = true;
            }
        }
        toggle_start_buttons(false);
    }
    rehid
}

static TASKBAR_CLIPPED_HIDDEN: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TaskbarAutoHideAction {
    LeaveUnchanged,
    EnableIfOff,
    ResyncEnabled,
    DisableIfOn,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TaskbarTransitionPlan {
    pub guard_hidden: bool,
    pub hide_windows: bool,
    pub restore_windows: bool,
    pub autohide_action: TaskbarAutoHideAction,
}

/// Pure decision function for Windows taskbar mode transitions (Issue #8):
/// 1) Never clears the user's Windows Settings auto-hide flag unless `explicit_disable_autohide` is true.
/// 2) Never runs `SetWindowRgn` / `SW_SHOW` on a healthy native/auto-hide taskbar unless MacDesk
///    actually hid it (`was_clipped_hidden`), avoiding Explorer state-machine desyncs.
/// 3) Whenever visibility/region IS restored while OS auto-hide is active, resyncs Explorer via
///    `ABM_SETSTATE(0) -> ABM_SETSTATE(ABS_AUTOHIDE)` so auto-retract keeps working without restarting explorer.exe.
pub fn plan_taskbar_transition(
    mode: &str,
    was_clipped_hidden: bool,
    os_autohide_now: bool,
    explicit_disable_autohide: bool,
) -> TaskbarTransitionPlan {
    match mode {
        "hidden" => TaskbarTransitionPlan {
            guard_hidden: true,
            hide_windows: true,
            restore_windows: false,
            autohide_action: TaskbarAutoHideAction::LeaveUnchanged,
        },
        "autohide" => {
            let autohide_action = if was_clipped_hidden && os_autohide_now {
                TaskbarAutoHideAction::ResyncEnabled
            } else if !os_autohide_now {
                TaskbarAutoHideAction::EnableIfOff
            } else {
                TaskbarAutoHideAction::LeaveUnchanged
            };
            TaskbarTransitionPlan {
                guard_hidden: false,
                hide_windows: false,
                restore_windows: was_clipped_hidden,
                autohide_action,
            }
        }
        _ => {
            let autohide_action = if explicit_disable_autohide {
                if os_autohide_now {
                    TaskbarAutoHideAction::DisableIfOn
                } else {
                    TaskbarAutoHideAction::LeaveUnchanged
                }
            } else if was_clipped_hidden && os_autohide_now {
                TaskbarAutoHideAction::ResyncEnabled
            } else {
                TaskbarAutoHideAction::LeaveUnchanged
            };
            TaskbarTransitionPlan {
                guard_hidden: false,
                hide_windows: false,
                restore_windows: was_clipped_hidden,
                autohide_action,
            }
        }
    }
}

unsafe fn set_explorer_autohide_state(hwnd: HWND, enabled: bool) {
    unsafe {
        let mut abd = APPBARDATA {
            cbSize: std::mem::size_of::<APPBARDATA>() as u32,
            hWnd: hwnd,
            lParam: LPARAM(if enabled { ABS_AUTOHIDE as isize } else { 0 }),
            ..Default::default()
        };
        SHAppBarMessage(ABM_SETSTATE, &mut abd);
    }
}

pub fn set_taskbar_mode(mode: &str) {
    // Default caller semantics: preserve OS auto-hide unless explicitly clearing it via
    // `set_taskbar_mode_explicit(mode, true)`.
    set_taskbar_mode_explicit(mode, false);
}

pub fn set_taskbar_mode_explicit(mode: &str, explicit_disable_autohide: bool) {
    // CRITICAL on Win11: disable the SetWinEventHook taskbar-hide guard BEFORE showing
    // Shell_TrayWnd so our own hook can NEVER race and re-clip/re-hide the restored taskbar!
    crate::osd_suppress::set_taskbar_guard_hidden(mode == "hidden");
    unsafe {
        let cls = to_wide("Shell_TrayWnd");
        let Ok(hwnd) = FindWindowW(PCWSTR(cls.as_ptr()), PCWSTR::null()) else {
            return;
        };
        if hwnd.0.is_null() {
            return;
        }
        let was_clipped_hidden =
            TASKBAR_CLIPPED_HIDDEN.load(Ordering::Acquire) || !IsWindowVisible(hwnd).as_bool();
        let os_autohide_now = get_taskbar_auto_hide();
        let plan = plan_taskbar_transition(
            mode,
            was_clipped_hidden,
            os_autohide_now,
            explicit_disable_autohide,
        );

        if plan.hide_windows {
            // Pure zero-broadcast non-blocking hide of the PRIMARY taskbar ONLY:
            // Avoid SHAppBarMessage(ABM_SETSTATE) here because it synchronously forces Explorer
            // to broadcast WM_SETTINGCHANGE to EVERY window on the desktop (200-500ms global hitch!).
            // Instead, 0x0 clip region + ShowWindowAsync(SW_HIDE) hides Shell_TrayWnd in <0.2ms,
            // while secondary monitors keep their native Shell_SecondaryTrayWnd intact (Issue #10)!
            TASKBAR_CLIPPED_HIDDEN.store(true, Ordering::Release);
            set_taskbar_hwnd_visible(hwnd, false);
            ensure_secondary_taskbars_visible();
            toggle_start_buttons(false);
            return;
        }

        if plan.restore_windows {
            TASKBAR_CLIPPED_HIDDEN.store(false, Ordering::Release);
            set_taskbar_hwnd_visible(hwnd, true);
            toggle_secondary_taskbars(true);
            toggle_start_buttons(true);
        }

        match plan.autohide_action {
            TaskbarAutoHideAction::LeaveUnchanged => {}
            TaskbarAutoHideAction::EnableIfOff => {
                set_explorer_autohide_state(hwnd, true);
            }
            TaskbarAutoHideAction::ResyncEnabled => {
                // Re-lock Explorer's internal Win10/11 auto-hide state machine after restoring
                // Shell_TrayWnd visibility/region so the taskbar auto-retracts cleanly without
                // ever needing an explorer.exe restart!
                set_explorer_autohide_state(hwnd, false);
                set_explorer_autohide_state(hwnd, true);
            }
            TaskbarAutoHideAction::DisableIfOn => {
                set_explorer_autohide_state(hwnd, false);
            }
        }
    }
}

fn ensure_secondary_taskbars_visible() {
    unsafe {
        let cls = to_wide("Shell_SecondaryTrayWnd");
        let mut after = HWND::default();
        loop {
            match FindWindowExW(None, Some(after), PCWSTR(cls.as_ptr()), PCWSTR::null()) {
                Ok(h) if !h.0.is_null() => {
                    if !IsWindowVisible(h).as_bool() {
                        set_taskbar_hwnd_visible(h, true);
                    }
                    after = h;
                }
                _ => break,
            }
        }
    }
}

fn toggle_secondary_taskbars(show: bool) {
    unsafe {
        let cls = to_wide("Shell_SecondaryTrayWnd");
        let mut after = HWND::default();
        loop {
            match FindWindowExW(None, Some(after), PCWSTR(cls.as_ptr()), PCWSTR::null()) {
                Ok(h) if !h.0.is_null() => {
                    set_taskbar_hwnd_visible(h, show);
                    after = h;
                }
                _ => break,
            }
        }
    }
}

pub fn register_appbar(hwnd_id: isize, top: bool, thickness: i32) {
    let (mon, _) = get_primary_monitor_rects();
    unsafe {
        let hwnd = hwnd_from_isize(hwnd_id);
        // Remove any prior registration for this HWND first so thickness/edge updates ALWAYS succeed cleanly!
        let mut rem = APPBARDATA {
            cbSize: std::mem::size_of::<APPBARDATA>() as u32,
            hWnd: hwnd,
            ..Default::default()
        };
        SHAppBarMessage(ABM_REMOVE, &mut rem);

        let mut abd = APPBARDATA {
            cbSize: std::mem::size_of::<APPBARDATA>() as u32,
            hWnd: hwnd,
            uEdge: if top { ABE_TOP } else { ABE_BOTTOM },
            rc: if top {
                RECT {
                    left: mon.left,
                    top: mon.top,
                    right: mon.right,
                    bottom: mon.top + thickness,
                }
            } else {
                RECT {
                    left: mon.left,
                    top: mon.bottom - thickness,
                    right: mon.right,
                    bottom: mon.bottom,
                }
            },
            ..Default::default()
        };
        SHAppBarMessage(ABM_NEW, &mut abd);
        SHAppBarMessage(ABM_QUERYPOS, &mut abd);
        if top {
            abd.rc.bottom = abd.rc.top + thickness;
        } else {
            abd.rc.top = abd.rc.bottom - thickness;
        }
        SHAppBarMessage(ABM_SETPOS, &mut abd);
    }
}

/// Refits any currently-maximized desktop windows that are still sitting underneath our top MenuBar
/// or bottom Dock (e.g. apps maximized before MacDesk started, or custom-chrome WebView2/Electron windows).
/// Uses non-blocking `ShowWindowAsync` so a slow/hung third-party app can NEVER stall MacDesk!
pub fn refit_maximized_windows_to_work_area(own_hwnds: &HashSet<isize>) {
    let (_, wa) = get_primary_monitor_rects();
    let primary_hmon =
        unsafe { MonitorFromPoint(POINT { x: 0, y: 0 }, MONITOR_DEFAULTTOPRIMARY).0 as isize };
    struct Ctx<'a> {
        own: &'a HashSet<isize>,
        self_pid: u32,
        primary_hmon: isize,
        wa: ScreenRect,
        targets: Vec<isize>,
    }
    unsafe extern "system" fn proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
        unsafe {
            let ctx = &mut *(lparam.0 as *mut Ctx);
            let hid = hwnd_to_isize(hwnd);
            if ctx.own.contains(&hid)
                || !IsWindowVisible(hwnd).as_bool()
                || !IsZoomed(hwnd).as_bool()
                || IsHungAppWindow(hwnd).as_bool()
            {
                return BOOL(1);
            }
            // NEVER restore/flicker maximized windows living on secondary monitors!
            if MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST).0 as isize != ctx.primary_hmon {
                return BOOL(1);
            }
            let mut pid = 0u32;
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
            if pid == 0 || pid == ctx.self_pid {
                return BOOL(1);
            }
            let mut ext = RECT::default();
            let got = DwmGetWindowAttribute(
                hwnd,
                DWMWA_EXTENDED_FRAME_BOUNDS,
                &mut ext as *mut RECT as *mut _,
                std::mem::size_of::<RECT>() as u32,
            )
            .is_ok()
                || GetWindowRect(hwnd, &mut ext).is_ok();
            if got && (ext.top < ctx.wa.top - 4 || ext.bottom > ctx.wa.bottom + 4) {
                ctx.targets.push(hid);
            }
            BOOL(1)
        }
    }
    let mut ctx = Ctx {
        own: own_hwnds,
        self_pid: unsafe { GetCurrentProcessId() },
        primary_hmon,
        wa,
        targets: Vec::new(),
    };
    unsafe {
        let _ = EnumWindows(Some(proc), LPARAM(&mut ctx as *mut Ctx as isize));
    }
    if ctx.targets.is_empty() {
        return;
    }
    let targets = ctx.targets;
    std::thread::spawn(move || unsafe {
        // Stagger refit one window at a time with enough settle time (75ms) + SWP_FRAMECHANGED
        // so Chromium/Edge/Electron multi-process frames ALWAYS recalculate non-client caption
        // button hitboxes (`−` `□` `×`) cleanly instead of desyncing WM_NCHITTEST!
        for &hid in &targets {
            let h = hwnd_from_isize(hid);
            if IsWindow(Some(h)).as_bool() && IsZoomed(h).as_bool() {
                let _ = ShowWindowAsync(h, SW_RESTORE);
                std::thread::sleep(std::time::Duration::from_millis(75));
                if IsWindow(Some(h)).as_bool() {
                    let _ = ShowWindowAsync(h, SW_MAXIMIZE);
                    std::thread::sleep(std::time::Duration::from_millis(35));
                    let _ = SetWindowPos(
                        h,
                        None,
                        0,
                        0,
                        0,
                        0,
                        SWP_NOMOVE
                            | SWP_NOSIZE
                            | SWP_NOZORDER
                            | SWP_NOACTIVATE
                            | SWP_FRAMECHANGED
                            | SWP_ASYNCWINDOWPOS,
                    );
                }
                std::thread::sleep(std::time::Duration::from_millis(24));
            }
        }
    });
}

pub fn unregister_appbar(hwnd_id: isize) {
    unsafe {
        let mut abd = APPBARDATA {
            cbSize: std::mem::size_of::<APPBARDATA>() as u32,
            hWnd: hwnd_from_isize(hwnd_id),
            ..Default::default()
        };
        SHAppBarMessage(ABM_REMOVE, &mut abd);
    }
}

/// Directly sets the primary monitor desktop work area via `SPI_SETWORKAREA` (with flags=0 so Win10
/// Explorer's `Shell_TrayWnd` does NOT receive `WM_SETTINGCHANGE` and reset the work area back to 0!).
/// All maximized windows (Win32, Chromium, Electron, Wails/WebView2 apps like Arke) query the updated
/// kernel `rcWork` directly and stay cleanly between the top MenuBar and bottom Dock!
/// Returns `true` if the work area actually changed.
pub fn set_primary_work_area_insets(
    top_px: i32,
    bottom_px: i32,
    preserve_native_taskbar_bottom: bool,
) -> bool {
    let (mon, cur_wa) = get_primary_monitor_rects();
    let target_top = (mon.top + top_px.max(0)).min(mon.bottom - 200);
    let target_bottom = if preserve_native_taskbar_bottom {
        cur_wa.bottom.min(mon.bottom).max(target_top + 200)
    } else {
        (mon.bottom - bottom_px.max(0)).max(target_top + 200)
    };
    if cur_wa.left == mon.left
        && cur_wa.right == mon.right
        && cur_wa.top == target_top
        && cur_wa.bottom == target_bottom
    {
        return false;
    }
    let mut rc = RECT {
        left: mon.left,
        top: target_top,
        right: mon.right,
        bottom: target_bottom,
    };
    let ok = unsafe {
        SystemParametersInfoW(
            SPI_SETWORKAREA,
            0,
            Some(&mut rc as *mut RECT as *mut _),
            SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS(0),
        )
        .is_ok()
    };
    if ok {
        notify_desktop_work_area_changed();
    }
    ok
}

/// Notifies ONLY the Windows desktop icon host (`Progman` / `SHELLDLL_DefView`) that the work area
/// changed so desktop files naturally reflow below the top 32px MenuBar, WITHOUT broadcasting to
/// `Shell_TrayWnd` (which would reset work area or cause a 300ms desktop-wide freeze!).
pub fn notify_desktop_work_area_changed() {
    unsafe {
        let pm_cls = to_wide("Progman");
        if let Ok(pm) = FindWindowW(PCWSTR(pm_cls.as_ptr()), PCWSTR::null()) {
            if !pm.0.is_null() {
                let _ = PostMessageW(
                    Some(pm),
                    WM_SETTINGCHANGE,
                    WPARAM(SPI_SETWORKAREA.0 as usize),
                    LPARAM(0),
                );
            }
        }
        if let Some(dv) = find_desktop_defview() {
            let _ = PostMessageW(
                Some(dv),
                WM_SETTINGCHANGE,
                WPARAM(SPI_SETWORKAREA.0 as usize),
                LPARAM(0),
            );
            let lv_cls = to_wide("SysListView32");
            if let Ok(lv) = FindWindowExW(Some(dv), None, PCWSTR(lv_cls.as_ptr()), PCWSTR::null()) {
                if !lv.0.is_null() {
                    let _ = PostMessageW(
                        Some(lv),
                        WM_SETTINGCHANGE,
                        WPARAM(SPI_SETWORKAREA.0 as usize),
                        LPARAM(0),
                    );
                }
            }
        }
    }
}

/// Restores the primary monitor work area back to standard Windows defaults on exit / restore.
pub fn restore_default_work_area(taskbar_auto_hide: bool) {
    let (mon, _) = get_primary_monitor_rects();
    let bottom_reserve = if taskbar_auto_hide {
        0
    } else {
        // Measure the real physical Shell_TrayWnd height (DPI-aware for Win11 150%/200%/4K!)
        unsafe {
            let cls = to_wide("Shell_TrayWnd");
            FindWindowW(PCWSTR(cls.as_ptr()), PCWSTR::null())
                .ok()
                .and_then(|h| {
                    let mut tr = RECT::default();
                    if !h.0.is_null() && GetWindowRect(h, &mut tr).is_ok() {
                        let th = tr.bottom - tr.top;
                        if (28..=140).contains(&th) && tr.bottom >= mon.bottom - 8 {
                            return Some(th);
                        }
                    }
                    None
                })
                .unwrap_or(48)
        }
    };
    let mut rc = RECT {
        left: mon.left,
        top: mon.top,
        right: mon.right,
        bottom: (mon.bottom - bottom_reserve).max(mon.top + 200),
    };
    unsafe {
        let _ = SystemParametersInfoW(
            SPI_SETWORKAREA,
            0,
            Some(&mut rc as *mut RECT as *mut _),
            SPIF_SENDCHANGE,
        );
    }
    notify_desktop_work_area_changed();
}

/// Opens the native Windows 10/11 system tray overflow menu (`Win+B` -> `Enter`), giving Win11
/// XAML tray users 1-click access to any app's native system tray context menu when needed.
pub fn open_native_system_tray() {
    unsafe {
        keybd_event(VK_LWIN.0 as u8, 0, KEYBD_EVENT_FLAGS(0), 0);
        keybd_event(VK_B.0 as u8, 0, KEYBD_EVENT_FLAGS(0), 0);
        keybd_event(VK_B.0 as u8, 0, KEYEVENTF_KEYUP, 0);
        keybd_event(VK_LWIN.0 as u8, 0, KEYEVENTF_KEYUP, 0);
        std::thread::sleep(std::time::Duration::from_millis(60));
        keybd_event(VK_RETURN.0 as u8, 0, KEYBD_EVENT_FLAGS(0), 0);
        keybd_event(VK_RETURN.0 as u8, 0, KEYEVENTF_KEYUP, 0);
    }
}

/// Identifies known gaming/hardware-monitoring HUD overlay windows (such as GamePP / 游戏加加,
/// RTSS / MSI Afterburner, NVIDIA Share Overlay, Overwolf, PresentMon) so they never pollute the Dock.
pub fn is_known_hud_overlay_window(
    exe_path: &str,
    class_name: &str,
    title: &str,
    is_borderless_or_topmost: bool,
) -> bool {
    let stem = std::path::Path::new(exe_path)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let cls_low = class_name.to_ascii_lowercase();
    let title_low = title.to_ascii_lowercase();

    // GamePP (游戏加加) desktop hardware monitor / FPS HUD / overlay windows
    let is_gamepp = stem.starts_with("gamepp")
        || cls_low.contains("gamepp")
        || title_low.contains("gamepp")
        || (title.contains("游戏加加") && is_borderless_or_topmost);
    if is_gamepp && (is_borderless_or_topmost || stem != "gamepp" && stem != "gamepp64") {
        return true;
    }
    // Always suppress dedicated GamePP HUD/overlay/monitor helper executables
    if matches!(
        stem.as_str(),
        "gamepphud"
            | "gameppmonitor"
            | "gameppoverlay"
            | "gameppserver"
            | "gameppservice"
            | "gameppdesk"
            | "gameppwidget"
            | "rtss"
            | "rtsshooksloader"
            | "rtsshooksloader64"
            | "nvidia share"
            | "nvidia overlay"
            | "nvdisplay.container"
            | "presentmon"
            | "fpsmonitor"
            | "gamebar"
            | "gamebarftserver"
    ) {
        return true;
    }
    // GamePP main process desktop monitoring HUD (often topmost or titled with FPS/监控/桌面监控)
    if (stem == "gamepp" || stem == "gamepp64")
        && (is_borderless_or_topmost
            || title_low.contains("fps")
            || title_low.contains("hud")
            || title_low.contains("overlay")
            || title.contains("监控")
            || title.contains("悬浮"))
    {
        return true;
    }
    false
}

static DISPLAY_GAMMA_STATE: OnceLock<Mutex<(bool, u8, u8)>> = OnceLock::new();

fn apply_display_gamma() {
    let (ns_enabled, warmth_pct, bri_pct) = *DISPLAY_GAMMA_STATE
        .get_or_init(|| Mutex::new((false, 0, 100)))
        .lock();
    unsafe {
        let w = if ns_enabled {
            (warmth_pct.clamp(0, 100) as f32) / 100.0
        } else {
            0.0
        };
        // Smooth warm amber curve matching macOS Night Shift, composed cleanly with optional
        // software gamma brightness fallback (28%..100% so screen never goes unreadable black).
        let bri_scale = if bri_pct >= 100 {
            1.0f32
        } else {
            0.28 + 0.72 * (bri_pct as f32 / 100.0)
        };
        let r_scale = 1.0f32 * bri_scale;
        let g_scale = (1.0 - 0.22 * w) * bri_scale;
        let b_scale = (1.0 - 0.56 * w) * bri_scale;

        let mut ramp = [[0u16; 256]; 3];
        for i in 0..256 {
            let base = (i * 257) as f32;
            ramp[0][i] = (base * r_scale).clamp(0.0, 65535.0) as u16;
            ramp[1][i] = (base * g_scale).clamp(0.0, 65535.0) as u16;
            ramp[2][i] = (base * b_scale).clamp(0.0, 65535.0) as u16;
        }
        let hdc = GetDC(None);
        if !hdc.is_invalid() {
            let _ = SetDeviceGammaRamp(hdc, ramp.as_ptr() as *const _);
            ReleaseDC(None, hdc);
        }
    }
}

pub fn set_night_shift(enabled: bool, warmth_pct: u8) {
    {
        let mut st = DISPLAY_GAMMA_STATE
            .get_or_init(|| Mutex::new((false, 0, 100)))
            .lock();
        st.0 = enabled;
        st.1 = warmth_pct.min(100);
    }
    apply_display_gamma();
}

pub fn set_gamma_brightness(pct: u8) {
    let pct = pct.min(100);
    {
        let mut st = DISPLAY_GAMMA_STATE
            .get_or_init(|| Mutex::new((false, 0, 100)))
            .lock();
        if st.2 == pct {
            return;
        }
        st.2 = pct;
    }
    apply_display_gamma();
}

pub fn get_gamma_brightness() -> u8 {
    DISPLAY_GAMMA_STATE
        .get_or_init(|| Mutex::new((false, 0, 100)))
        .lock()
        .2
}

fn find_desktop_defview() -> Option<HWND> {
    unsafe {
        let progman_cls = to_wide("Progman");
        let defview_cls = to_wide("SHELLDLL_DefView");
        if let Ok(pm) = FindWindowW(PCWSTR(progman_cls.as_ptr()), PCWSTR::null()) {
            if let Ok(dv) = FindWindowExW(Some(pm), None, PCWSTR(defview_cls.as_ptr()), PCWSTR::null()) {
                if !dv.0.is_null() {
                    return Some(dv);
                }
            }
        }
        let worker_cls = to_wide("WorkerW");
        let mut after = HWND::default();
        loop {
            match FindWindowExW(None, Some(after), PCWSTR(worker_cls.as_ptr()), PCWSTR::null()) {
                Ok(w) if !w.0.is_null() => {
                    if let Ok(dv) = FindWindowExW(Some(w), None, PCWSTR(defview_cls.as_ptr()), PCWSTR::null()) {
                        if !dv.0.is_null() {
                            return Some(dv);
                        }
                    }
                    after = w;
                }
                _ => break,
            }
        }
    }
    None
}

pub fn get_desktop_icons_visible() -> bool {
    unsafe {
        if let Some(dv) = find_desktop_defview() {
            let lv_cls = to_wide("SysListView32");
            if let Ok(lv) = FindWindowExW(Some(dv), None, PCWSTR(lv_cls.as_ptr()), PCWSTR::null()) {
                if !lv.0.is_null() {
                    return IsWindowVisible(lv).as_bool();
                }
            }
        }
    }
    true
}

pub fn set_desktop_icons_visible(visible: bool) {
    if get_desktop_icons_visible() == visible {
        return;
    }
    unsafe {
        if let Some(dv) = find_desktop_defview() {
            let mut _res = 0usize;
            let _ = SendMessageTimeoutW(
                dv,
                WM_COMMAND,
                WPARAM(0x7402),
                LPARAM(0),
                SMTO_ABORTIFHUNG,
                400,
                Some(&mut _res),
            );
        }
    }
}

pub fn set_keep_awake(enabled: bool) {
    unsafe {
        let flags = if enabled {
            ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED
        } else {
            ES_CONTINUOUS
        };
        SetThreadExecutionState(flags);
    }
}

pub fn show_desktop() {
    unsafe {
        keybd_event(VK_LWIN.0 as u8, 0, KEYBD_EVENT_FLAGS(0), 0);
        keybd_event(VK_D.0 as u8, 0, KEYBD_EVENT_FLAGS(0), 0);
        keybd_event(VK_D.0 as u8, 0, KEYEVENTF_KEYUP, 0);
        keybd_event(VK_LWIN.0 as u8, 0, KEYEVENTF_KEYUP, 0);
    }
}

pub fn power_action(action: &str) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    unsafe {
        match action {
            "lock" => {
                let _ = LockWorkStation();
            }
            "sleep" => {
                // Direct Win32 PowrProf call (avoids rundll32 calling-convention ABI bug that
                // accidentally passed hibernate=true on x64 systems!).
                let _ = SetSuspendState(false, false, false);
            }
            "restart" => {
                if std::process::Command::new("shutdown.exe")
                    .args(["/r", "/t", "0"])
                    .creation_flags(CREATE_NO_WINDOW)
                    .spawn()
                    .is_err()
                {
                    let _ = ExitWindowsEx(EWX_REBOOT, SHTDN_REASON_MAJOR_OTHER);
                }
            }
            "shutdown" => {
                if std::process::Command::new("shutdown.exe")
                    .args(["/s", "/t", "0"])
                    .creation_flags(CREATE_NO_WINDOW)
                    .spawn()
                    .is_err()
                {
                    let _ = ExitWindowsEx(EWX_SHUTDOWN, SHTDN_REASON_MAJOR_OTHER);
                }
            }
            _ => {}
        }
    }
}

/// Returns `true` if left, right, or middle mouse button is currently held down globally.
pub fn is_any_mouse_button_down() -> bool {
    unsafe {
        ((GetAsyncKeyState(VK_LBUTTON.0 as i32) as u16) & 0x8000) != 0
            || ((GetAsyncKeyState(VK_RBUTTON.0 as i32) as u16) & 0x8000) != 0
            || ((GetAsyncKeyState(VK_MBUTTON.0 as i32) as u16) & 0x8000) != 0
    }
}

pub fn get_current_username() -> String {
    std::env::var("USERNAME")
        .or_else(|_| std::env::var("USER"))
        .unwrap_or_else(|_| "用户".into())
}

pub fn snapshot_original_system_state() -> OriginalSystemSnapshot {
    let taskbar_visible = unsafe {
        let cls = to_wide("Shell_TrayWnd");
        FindWindowW(PCWSTR(cls.as_ptr()), PCWSTR::null())
            .map(|h| IsWindowVisible(h).as_bool())
            .unwrap_or(true)
    };
    OriginalSystemSnapshot {
        taskbar_auto_hide: get_taskbar_auto_hide(),
        taskbar_visible,
        dark_mode: is_os_dark_mode(),
        desktop_icons_visible: get_desktop_icons_visible(),
        wallpaper_path: get_current_wallpaper_path(),
    }
}

pub fn restore_original_system_state(orig: &OriginalSystemSnapshot) {
    crate::osd_suppress::set_taskbar_guard_hidden(false);
    set_gamma_brightness(100);
    set_night_shift(false, 0);
    set_keep_awake(false);
    set_desktop_icons_visible(orig.desktop_icons_visible);
    set_os_dark_mode(orig.dark_mode);
    // ALWAYS restore native Windows taskbar visible while faithfully restoring the user's
    // original OS auto-hide state (with Explorer auto-hide resync if enabled!).
    set_taskbar_mode_explicit(
        if orig.taskbar_auto_hide {
            "autohide"
        } else {
            "normal"
        },
        !orig.taskbar_auto_hide,
    );
    restore_default_work_area(orig.taskbar_auto_hide);
}

pub fn get_cursor_pos() -> (i32, i32) {
    unsafe {
        use windows::Win32::UI::WindowsAndMessaging::GetCursorPos;
        let mut pt = POINT::default();
        if GetCursorPos(&mut pt).is_ok() {
            (pt.x, pt.y)
        } else {
            (0, 0)
        }
    }
}

pub fn get_pixel_rgb(x: i32, y: i32) -> (u8, u8, u8) {
    let grid = sample_screen_grid_9x9(x, y);
    grid[40]
}

/// Captures a 9x9 desktop pixel neighborhood in ONE single `BitBlt` into a 32-bit DIBSection
/// (~0.2ms instead of 81 sequential DWM-flushing `GetPixel` calls taking 25-120ms!).
pub fn sample_screen_grid_9x9(cx: i32, cy: i32) -> [(u8, u8, u8); 81] {
    let mut out = [(0u8, 0u8, 0u8); 81];
    unsafe {
        let screen_dc = GetDC(None);
        if screen_dc.is_invalid() {
            return out;
        }
        let mem_dc = CreateCompatibleDC(Some(screen_dc));
        if mem_dc.is_invalid() {
            ReleaseDC(None, screen_dc);
            return out;
        }
        let bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: 9,
                biHeight: -9,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut bits: *mut core::ffi::c_void = std::ptr::null_mut();
        if let Ok(hbmp) = CreateDIBSection(Some(mem_dc), &bmi, DIB_RGB_COLORS, &mut bits, None, 0) {
            if !hbmp.is_invalid() && !bits.is_null() {
                let prev = SelectObject(mem_dc, hbmp.into());
                if BitBlt(mem_dc, 0, 0, 9, 9, Some(screen_dc), cx - 4, cy - 4, SRCCOPY).is_ok() {
                    let px = std::slice::from_raw_parts(bits as *const u8, 81 * 4);
                    for i in 0..81 {
                        let o = i * 4;
                        out[i] = (px[o + 2], px[o + 1], px[o]);
                    }
                }
                let _ = SelectObject(mem_dc, prev);
            }
            let _ = DeleteObject(hbmp.into());
        }
        let _ = DeleteDC(mem_dc);
        ReleaseDC(None, screen_dc);
    }
    out
}

pub fn copy_text_to_clipboard(text: &str) {
    unsafe {
        use windows::Win32::Foundation::GlobalFree;
        use windows::Win32::System::DataExchange::{
            CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData,
        };
        use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};
        if OpenClipboard(None).is_err() {
            return;
        }
        let _ = EmptyClipboard();
        let wide = to_wide(text);
        let bytes = wide.len() * 2;
        if let Ok(hmem) = GlobalAlloc(GMEM_MOVEABLE, bytes) {
            let ptr = GlobalLock(hmem);
            if !ptr.is_null() {
                std::ptr::copy_nonoverlapping(wide.as_ptr() as *const u8, ptr as *mut u8, bytes);
                let _ = GlobalUnlock(hmem);
                // CF_UNICODETEXT = 13; OS owns hmem ONLY on Ok!
                if SetClipboardData(13, Some(windows::Win32::Foundation::HANDLE(hmem.0))).is_err() {
                    let _ = GlobalFree(Some(hmem));
                }
            } else {
                let _ = GlobalFree(Some(hmem));
            }
        }
        let _ = CloseClipboard();
    }
}

/// Reads plain UTF-16 text from Windows clipboard (on-demand only, zero background polling).
pub fn get_clipboard_text() -> Option<String> {
    unsafe {
        use windows::Win32::Foundation::HGLOBAL;
        use windows::Win32::System::DataExchange::{
            CloseClipboard, GetClipboardData, OpenClipboard,
        };
        use windows::Win32::System::Memory::{GlobalLock, GlobalSize, GlobalUnlock};
        if OpenClipboard(None).is_err() {
            return None;
        }
        let mut result = None;
        // CF_UNICODETEXT = 13
        if let Ok(h) = GetClipboardData(13) {
            if !h.0.is_null() {
                let hmem = HGLOBAL(h.0);
                let byte_len = GlobalSize(hmem);
                let ptr = GlobalLock(hmem) as *const u16;
                if !ptr.is_null() {
                    if byte_len >= 2 {
                        let max_u16 = (byte_len / 2).min(4096);
                        let slice = std::slice::from_raw_parts(ptr, max_u16);
                        let end = slice.iter().position(|&c| c == 0).unwrap_or(slice.len());
                        let s = String::from_utf16_lossy(&slice[..end]).trim().to_string();
                        if !s.is_empty() {
                            result = Some(s);
                        }
                    }
                    let _ = GlobalUnlock(hmem);
                }
            }
        }
        let _ = CloseClipboard();
        result
    }
}

pub fn get_window_text_by_hwnd(hwnd_id: isize) -> String {
    let hwnd = hwnd_from_isize(hwnd_id);
    get_window_title(hwnd)
}

pub fn read_wide_to_str(buf: &[u16]) -> String {
    from_wide_slice(buf)
}

/// Captures a window's current ScreenRect so Cockpit `真窗` docking can restore it cleanly later.
pub fn get_window_screen_rect(hwnd_id: isize) -> Option<ScreenRect> {
    unsafe {
        let hwnd = hwnd_from_isize(hwnd_id);
        if !IsWindow(Some(hwnd)).as_bool() {
            return None;
        }
        let mut rc = RECT::default();
        if GetWindowRect(hwnd, &mut rc).is_ok() {
            Some(ScreenRect {
                left: rc.left,
                top: rc.top,
                right: rc.right,
                bottom: rc.bottom,
            })
        } else {
            None
        }
    }
}

/// Docks a real native window directly above the Stage Wall Cockpit at `target` coordinates (`真窗` mode!).
pub fn dock_real_window_topmost(hwnd_id: isize, target: ScreenRect) {
    position_window_rect(hwnd_id, target);
    unsafe {
        let hwnd = hwnd_from_isize(hwnd_id);
        if IsWindow(Some(hwnd)).as_bool() {
            let _ = SetWindowPos(
                hwnd,
                Some(HWND_TOPMOST),
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE,
            );
            focus_window(hwnd_id);
        }
    }
}

/// Releases a previously docked real window back to normal non-topmost z-order and original bounds.
pub fn undock_real_window(hwnd_id: isize, original_rect: Option<ScreenRect>) {
    unsafe {
        let hwnd = hwnd_from_isize(hwnd_id);
        if !IsWindow(Some(hwnd)).as_bool() {
            return;
        }
        let _ = SetWindowPos(
            hwnd,
            Some(HWND_NOTOPMOST),
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
        );
    }
    if let Some(rc) = original_rect {
        position_window_rect(hwnd_id, rc);
    }
}

/// Sends an inline quick-reply from a Stage Wall card directly into a target app window:
/// copies UTF-16 text to clipboard, focuses the target window, dispatches Ctrl+V + Enter via SendInput.
pub fn send_reply_to_window(hwnd_id: isize, text: &str, restore_hwnd: Option<isize>) {
    let trimmed = text.trim();
    if trimmed.is_empty() || hwnd_id == 0 {
        return;
    }
    copy_text_to_clipboard(trimmed);
    focus_window(hwnd_id);
    std::thread::sleep(std::time::Duration::from_millis(85));

    unsafe {
        use windows::Win32::UI::Input::KeyboardAndMouse::{
            SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYBD_EVENT_FLAGS,
            KEYEVENTF_KEYUP, VIRTUAL_KEY, VK_CONTROL, VK_RETURN,
        };
        let make = |vk: u16, up: bool| INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: VIRTUAL_KEY(vk),
                    wScan: 0,
                    dwFlags: if up {
                        KEYEVENTF_KEYUP
                    } else {
                        KEYBD_EVENT_FLAGS(0)
                    },
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        };
        // Ctrl+V paste
        let paste = [
            make(VK_CONTROL.0, false),
            make(b'V' as u16, false),
            make(b'V' as u16, true),
            make(VK_CONTROL.0, true),
        ];
        let _ = SendInput(&paste, std::mem::size_of::<INPUT>() as i32);
        std::thread::sleep(std::time::Duration::from_millis(65));
        // Enter submit
        let enter = [make(VK_RETURN.0, false), make(VK_RETURN.0, true)];
        let _ = SendInput(&enter, std::mem::size_of::<INPUT>() as i32);
    }

    if let Some(back) = restore_hwnd {
        std::thread::sleep(std::time::Duration::from_millis(90));
        focus_window(back);
    }
}

/// Pure geometry helper: returns how many physical pixels a visible, non-autohide bottom
/// Windows taskbar occupies so the MacDesk Dock can float cleanly above it instead of being covered.
pub fn compute_bottom_taskbar_lift_px(
    screen_h: i32,
    tb_top: i32,
    tb_bottom: i32,
    visible: bool,
    autohide: bool,
) -> i32 {
    if !visible || autohide || screen_h <= 0 {
        return 0;
    }
    let h = tb_bottom - tb_top;
    if tb_bottom >= screen_h - 6 && tb_top > screen_h / 2 && h >= 16 && h <= screen_h / 3 {
        h
    } else {
        0
    }
}

/// Queries the live physical height of the primary monitor's bottom Windows taskbar (`Shell_TrayWnd`),
/// returning `0` when the taskbar is hidden, auto-hidden, or docked on the top/left/right edge.
pub fn primary_bottom_taskbar_height_px() -> i32 {
    if TASKBAR_CLIPPED_HIDDEN.load(Ordering::Acquire) {
        return 0;
    }
    let (mon, _) = get_primary_monitor_rects();
    let screen_h = mon.height();
    if screen_h <= 0 {
        return 0;
    }
    let autohide = get_taskbar_auto_hide();
    unsafe {
        let cls = to_wide("Shell_TrayWnd");
        let Ok(hwnd) = FindWindowW(PCWSTR(cls.as_ptr()), PCWSTR::null()) else {
            return 0;
        };
        if hwnd.0.is_null() {
            return 0;
        }
        let visible = IsWindowVisible(hwnd).as_bool();
        let mut rc = RECT::default();
        if GetWindowRect(hwnd, &mut rc).is_err() {
            return 0;
        }
        compute_bottom_taskbar_lift_px(
            screen_h,
            rc.top - mon.top,
            rc.bottom - mon.top,
            visible,
            autohide,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hud_overlay_filter_blocks_gamepp_and_rtss_without_blocking_normal_apps() {
        // GamePP HUD & dedicated monitor helpers must be suppressed from Dock
        assert!(is_known_hud_overlay_window(
            r"C:\Program Files\GamePP\GamePP64.exe",
            "GamePPOverlayWnd",
            "游戏加加 桌面监控",
            true,
        ));
        assert!(is_known_hud_overlay_window(
            r"C:\Program Files\GamePP\GamePPHUD.exe",
            "MainWnd",
            "FPS",
            false,
        ));
        assert!(is_known_hud_overlay_window(
            r"C:\Program Files (x86)\RivaTuner Statistics Server\RTSS.exe",
            "RTSSWnd",
            "RivaTuner",
            false,
        ));
        // Normal user apps must NEVER be suppressed
        assert!(!is_known_hud_overlay_window(
            r"C:\Program Files\Google\Chrome\Application\chrome.exe",
            "Chrome_WidgetWin_1",
            "GitHub - Google Chrome",
            false,
        ));
        assert!(!is_known_hud_overlay_window(
            r"C:\Program Files\GamePP\GamePP64.exe",
            "StandardFrame",
            "游戏加加",
            false,
        ));
    }

    #[test]
    fn taskbar_transition_preserves_os_autohide_and_resyncs_explorer() {
        // 1. OS auto-hide ON + normal mode (preserving): NEVER clears ABS_AUTOHIDE and NEVER touches healthy window
        let p = plan_taskbar_transition("normal", false, true, false);
        assert!(!p.restore_windows);
        assert_eq!(p.autohide_action, TaskbarAutoHideAction::LeaveUnchanged);

        // 2. Restoring from MacDesk "hidden" -> "normal" while OS auto-hide ON: un-clips AND resyncs Explorer!
        let p = plan_taskbar_transition("normal", true, true, false);
        assert!(p.restore_windows);
        assert_eq!(p.autohide_action, TaskbarAutoHideAction::ResyncEnabled);

        // 3. Restoring from MacDesk "hidden" -> "autohide" while OS auto-hide already ON: resyncs Explorer!
        let p = plan_taskbar_transition("autohide", true, true, false);
        assert!(p.restore_windows);
        assert_eq!(p.autohide_action, TaskbarAutoHideAction::ResyncEnabled);

        // 4. Already-healthy OS auto-hide + switching to "autohide": no SetWindowRgn/SW_SHOW interference!
        let p = plan_taskbar_transition("autohide", false, true, false);
        assert!(!p.restore_windows);
        assert_eq!(p.autohide_action, TaskbarAutoHideAction::LeaveUnchanged);

        // 5. Explicit switch from MacDesk "autohide" -> "normal": disables ABS_AUTOHIDE cleanly
        let p = plan_taskbar_transition("normal", false, true, true);
        assert!(!p.restore_windows);
        assert_eq!(p.autohide_action, TaskbarAutoHideAction::DisableIfOn);
    }

    #[test]
    fn bottom_taskbar_lift_detects_visible_bottom_bar_only() {
        // Win10 1080p bottom bar (40px)
        assert_eq!(compute_bottom_taskbar_lift_px(1080, 1040, 1080, true, false), 40);
        // Win11 4K 200% DPI bottom bar (96px)
        assert_eq!(compute_bottom_taskbar_lift_px(2160, 2064, 2160, true, false), 96);
        // Auto-hide or hidden taskbar -> zero lift
        assert_eq!(compute_bottom_taskbar_lift_px(1080, 1040, 1080, true, true), 0);
        assert_eq!(compute_bottom_taskbar_lift_px(1080, 1040, 1080, false, false), 0);
        // Top-docked taskbar -> zero bottom lift
        assert_eq!(compute_bottom_taskbar_lift_px(1080, 0, 40, true, false), 0);
    }
}

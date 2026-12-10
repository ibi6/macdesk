//! Disposable native window for observing shell fullscreen/compatibility transitions.
//! Exits after six seconds; --fullscreen-cycle enters fullscreen at 2s and leaves at 4s.
#![windows_subsystem = "windows"]

use macdesk_win32::{util::to_wide, windows::get_primary_monitor_rects};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::WindowsAndMessaging::*;
use windows::core::PCWSTR;

static CYCLE: AtomicBool = AtomicBool::new(false);
static TICKS: AtomicU32 = AtomicU32::new(0);

unsafe extern "system" fn window_proc(hwnd: HWND, message: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    unsafe {
        match message {
            WM_TIMER => {
                let tick = TICKS.fetch_add(1, Ordering::Relaxed) + 1;
                if CYCLE.load(Ordering::Relaxed) && matches!(tick, 2 | 4) {
                    let fullscreen = tick == 2;
                    let style = if fullscreen {
                        WS_POPUP | WS_VISIBLE
                    } else {
                        WS_OVERLAPPEDWINDOW | WS_VISIBLE
                    };
                    SetWindowLongPtrW(hwnd, GWL_STYLE, style.0 as isize);
                    let (monitor, _) = get_primary_monitor_rects();
                    let (x, y, width, height) = if fullscreen {
                        (monitor.left, monitor.top, monitor.width(), monitor.height())
                    } else {
                        (120, 120, 640, 420)
                    };
                    let _ = SetWindowPos(
                        hwnd,
                        None,
                        x,
                        y,
                        width,
                        height,
                        SWP_FRAMECHANGED | SWP_NOZORDER,
                    );
                }
                if tick >= 6 {
                    let _ = DestroyWindow(hwnd);
                }
                LRESULT(0)
            }
            WM_DESTROY => {
                PostQuitMessage(0);
                LRESULT(0)
            }
            _ => DefWindowProcW(hwnd, message, wp, lp),
        }
    }
}

fn main() {
    CYCLE.store(
        std::env::args().any(|arg| arg == "--fullscreen-cycle"),
        Ordering::Relaxed,
    );
    unsafe {
        let module = GetModuleHandleW(None).unwrap();
        let class = to_wide("MacDeskNativeRegressionFixture");
        let title = to_wide("MacDesk compatibility fixture");
        assert_ne!(
            RegisterClassW(&WNDCLASSW {
                lpfnWndProc: Some(window_proc),
                hInstance: module.into(),
                lpszClassName: PCWSTR(class.as_ptr()),
                ..Default::default()
            }),
            0
        );
        let hwnd = CreateWindowExW(
            WS_EX_APPWINDOW,
            PCWSTR(class.as_ptr()),
            PCWSTR(title.as_ptr()),
            WS_OVERLAPPEDWINDOW | WS_VISIBLE,
            120,
            120,
            640,
            420,
            None,
            None,
            Some(module.into()),
            None,
        )
        .unwrap();
        let _ = SetForegroundWindow(hwnd);
        SetTimer(Some(hwnd), 1, 1000, None);
        let mut message = MSG::default();
        while GetMessageW(&mut message, None, 0, 0).as_bool() {
            let _ = TranslateMessage(&message);
            DispatchMessageW(&message);
        }
    }
}

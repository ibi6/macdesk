//! Issue #17 check: reveal the Windows overflow flyout, confirm Windows reports it as on screen,
//! hide it again and confirm it is gone. Run with the native taskbar visible:
//!
//!   cargo run -p macdesk-win32 --example native_tray_toggle -- open    # reveal
//!   cargo run -p macdesk-win32 --example native_tray_toggle -- close   # hide
//!
//! With no argument it runs open -> verify -> close -> verify.

use macdesk_core::logger::Logger;
use std::sync::Arc;

fn main() {
    let mode = std::env::args().nth(1).unwrap_or_default();
    let logger = Arc::new(Logger::new(std::env::temp_dir().join("macdesk-tray-probe"), false));

    if mode != "close" {
        let before = macdesk_win32::windows::native_system_tray_visible();
        let asked = macdesk_win32::windows::open_native_system_tray(logger.clone());
        std::thread::sleep(std::time::Duration::from_millis(600));
        let after = macdesk_win32::windows::native_system_tray_visible();
        println!("open: requested={asked} before={before} after={after}");
        if mode == "open" {
            return;
        }
        let closed = macdesk_win32::windows::close_native_system_tray();
        std::thread::sleep(std::time::Duration::from_millis(500));
        let gone = !macdesk_win32::windows::native_system_tray_visible();
        println!("close: closed={closed} gone={gone}");
        if after && gone {
            println!("PASS");
        } else {
            println!("FAIL");
        }
        return;
    }

    let closed = macdesk_win32::windows::close_native_system_tray();
    std::thread::sleep(std::time::Duration::from_millis(400));
    println!(
        "close: closed={closed} visible={}",
        macdesk_win32::windows::native_system_tray_visible()
    );
}

//! Multi-monitor transfer probe: launches Notepad (a UWP `ApplicationFrameWindow`), pushes it to
//! the secondary display and reports whether `move_window_to_monitor` / `force_move_window_to_monitor`
//! / `schedule_monitor_correction` really land it there. Needs 2+ displays; exits non-zero otherwise.
#![windows_subsystem = "console"]

use macdesk_core::dock_metrics::ScreenRect;
use macdesk_win32::windows::{
    force_move_window_to_monitor, get_primary_monitor_rects, move_window_to_monitor,
    scan_desktop_windows, schedule_monitor_correction, secondary_monitor_rects,
    window_is_on_monitor, window_monitor_work_area,
};
use std::process::Command;
use std::time::{Duration, Instant};

fn find_window(pid: u32) -> Option<isize> {
    scan_desktop_windows(&Default::default(), 0, 0)
        .windows
        .into_iter()
        .find(|w| w.pid == pid && w.hwnd != 0)
        .map(|w| w.hwnd)
}

fn wait_window(pid: u32, budget: Duration) -> Option<isize> {
    let deadline = Instant::now() + budget;
    while Instant::now() < deadline {
        if let Some(h) = find_window(pid) {
            return Some(h);
        }
        std::thread::sleep(Duration::from_millis(120));
    }
    None
}

fn main() {
    let (primary, _) = get_primary_monitor_rects();
    let secondary: Vec<ScreenRect> = secondary_monitor_rects(false, false)
        .into_iter()
        .map(|(rect, _)| rect)
        .collect();
    println!("primary={primary:?} secondary={secondary:?}");
    if secondary.is_empty() {
        println!("SKIP: single-display host");
        std::process::exit(2);
    }
    let target = secondary[0];

    let mut child = Command::new("notepad.exe").spawn().expect("spawn notepad");
    let pid = child.id();
    let Some(hwnd) = wait_window(pid, Duration::from_secs(10)) else {
        println!("FAIL: no Notepad window for pid {pid}");
        let _ = child.kill();
        std::process::exit(1);
    };
    println!("notepad hwnd={hwnd} start={:?}", window_monitor_work_area(hwnd));

    let first = move_window_to_monitor(hwnd, target);
    std::thread::sleep(Duration::from_millis(400));
    let moved = window_is_on_monitor(hwnd, target);
    println!("move_window_to_monitor -> {first} landed={moved} rect={:?}", window_monitor_work_area(hwnd));

    // Force path (the UWP/XAML fallback).
    move_window_to_monitor(hwnd, primary);
    std::thread::sleep(Duration::from_millis(300));
    let forced = force_move_window_to_monitor(hwnd, target);
    std::thread::sleep(Duration::from_millis(400));
    let forced_landed = window_is_on_monitor(hwnd, target);
    println!("force_move_window_to_monitor -> {forced} landed={forced_landed}");

    // Correction path: back to primary, then let the delayed pass pull it over again.
    move_window_to_monitor(hwnd, primary);
    std::thread::sleep(Duration::from_millis(300));
    schedule_monitor_correction(hwnd, target);
    std::thread::sleep(Duration::from_millis(1000));
    let corrected = window_is_on_monitor(hwnd, target);
    println!("schedule_monitor_correction landed={corrected}");

    let _ = child.kill();
    let ok = moved && forced_landed && corrected;
    println!("{}", if ok { "PASS" } else { "FAIL" });
    std::process::exit(if ok { 0 } else { 1 });
}

//! Issue #19 probe: times the Dock activation path (`focus_window`) against a live window so we
//! can see whether the reported "卡一会" is MacDesk blocking its own main loop, and which step
//! inside `focus_window` costs the most.
//!
//! Usage: `cargo run -p macdesk-win32 --example dock_focus_timing -- [pid]`
//! With no pid it targets the first non-shell visible window it finds.
#![windows_subsystem = "console"]

use macdesk_win32::windows::{focus_window, scan_desktop_windows};
use std::time::Instant;

fn main() {
    let want_pid: Option<u32> = std::env::args().nth(1).and_then(|s| s.parse().ok());

    let scan = scan_desktop_windows(&Default::default(), 0, 0);
    let candidate = scan
        .windows
        .iter()
        .filter(|w| w.hwnd != 0 && !w.title.is_empty())
        .find(|w| want_pid.map_or(true, |p| w.pid == p));

    let Some(w) = candidate else {
        println!("no target window found (pid={want_pid:?})");
        std::process::exit(1);
    };

    println!("target: hwnd={} pid={} title={:?}", w.hwnd, w.pid, w.title);
    println!("        minimized={} active={}", w.minimized, w.is_active);

    // Warm run (first call pays one-time COM/Win32 init), then 5 measured runs.
    let _ = focus_window(w.hwnd);

    let mut samples = Vec::new();
    for i in 0..5 {
        // Minimise then focus again so every run does the full restore path.
        macdesk_win32::windows::minimize_window(w.hwnd);
        std::thread::sleep(std::time::Duration::from_millis(700));

        let t0 = Instant::now();
        let ok = focus_window(w.hwnd);
        let ms = t0.elapsed().as_secs_f64() * 1000.0;
        samples.push(ms);
        println!("  run {i}: focus_window -> {ok} in {ms:.1} ms");
    }

    let mut sorted = samples.clone();
    sorted.sort_by(|a, b| a.partial_cmp(b).unwrap());
    println!(
        "\nfocus_window: min={:.1}ms median={:.1}ms max={:.1}ms",
        sorted[0],
        sorted[sorted.len() / 2],
        sorted[sorted.len() - 1]
    );
    println!("(a frame at 180Hz is 5.6ms; anything in the tens of ms blocks the main loop)");
}

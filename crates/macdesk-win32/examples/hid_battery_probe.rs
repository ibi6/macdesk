//! Issue #18 diagnostic: dumps every present HID collection, which standard Battery Strength
//! usages it advertises, and what MacDesk can actually read from it.
//!
//!   cargo run -p macdesk-win32 --example hid_battery_probe

fn main() {
    for line in macdesk_win32::hid_battery::hid_battery_diagnostics() {
        println!("{line}");
    }
    println!("---");
    for dev in macdesk_win32::hid_battery::query_hid_peripheral_batteries() {
        println!(
            "{} | {:?} | {}% | connected={} | source={}",
            dev.name, dev.kind, dev.percent, dev.connected, dev.source
        );
    }
}

//! Silent-upgrade probe: swaps a downloaded portable package into an install folder, including the
//! "old process is still running" case that the real updater hits. Exits 0 on success.
#![windows_subsystem = "console"]

use std::path::PathBuf;

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let mut install = None::<PathBuf>;
    let mut zip = None::<PathBuf>;
    let mut digest = None;
    let mut i = 1;
    while i + 1 < args.len() {
        match args[i].as_str() {
            "--install" => install = Some(PathBuf::from(&args[i + 1])),
            "--sha256" => {
                digest = macdesk_win32::updater::expected_sha256(&format!("sha256:{}", args[i + 1]))
            }
            "--zip" => zip = Some(PathBuf::from(&args[i + 1])),
            _ => {}
        }
        i += 2;
    }
    let (Some(install), Some(zip), Some(expected)) = (install, zip, digest) else {
        println!(
            "usage: portable_swap_check --install <dir> --zip <package.zip> --sha256 <64 hex digits>"
        );
        std::process::exit(2);
    };
    match macdesk_win32::updater::stage_portable_update(&zip, &install, expected) {
        Ok(exe) => {
            println!("OK swapped -> {}", exe.display());
            std::process::exit(0);
        }
        Err(err) => {
            println!("FAIL {err:#}");
            std::process::exit(1);
        }
    }
}

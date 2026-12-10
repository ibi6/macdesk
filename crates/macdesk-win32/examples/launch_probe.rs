//! Native launch regression fixture. Does not change the user's pins or settings.
use anyhow::{Context, Result, bail};
use macdesk_win32::launch::{launch, resolve_target};
use std::path::Path;

fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().collect();
    match args.get(1).map(String::as_str) {
        Some("--record") => {
            let output = args.get(2).context("missing output path")?;
            std::fs::write(
                output,
                serde_json::to_vec_pretty(&serde_json::json!({
                    "args": &args[3..], "cwd": std::env::current_dir()?,
                }))?,
            )?;
        }
        Some("--resolve") => println!(
            "{:#?}",
            resolve_target(args.get(2).context("missing target")?, "")?
        ),
        Some("--shortcut-fixture") => {
            shortcut_fixture(Path::new(args.get(2).context("missing directory")?))?
        }
        Some(target) => println!(
            "{:#?}",
            launch(target, args.get(2).map_or("", String::as_str))?
        ),
        None => bail!(
            "usage: launch_probe TARGET [RAW_ARGS] | --resolve TARGET | --shortcut-fixture DIR"
        ),
    }
    Ok(())
}

fn shortcut_fixture(dir: &Path) -> Result<()> {
    use macdesk_win32::util::to_wide;
    use windows::Win32::System::Com::{
        CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx,
        CoUninitialize, IPersistFile,
    };
    use windows::Win32::UI::Shell::{IShellLinkW, ShellLink};
    use windows::core::{Interface, PCWSTR};
    std::fs::create_dir_all(dir)?;
    let dir = std::path::absolute(dir)?;
    let exe = std::env::current_exe()?;
    for shortcut in [false, true] {
        let output = dir.join(if shortcut {
            "shortcut.json"
        } else {
            "direct.json"
        });
        let raw = format!(r#"--record "{}" "work one" --new-window"#, output.display());
        let target = if shortcut {
            let lnk = dir.join("argument test.lnk");
            unsafe {
                CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()?;
                let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)?;
                let persist: IPersistFile = link.cast()?;
                link.SetPath(PCWSTR(to_wide(&exe.to_string_lossy()).as_ptr()))?;
                link.SetArguments(PCWSTR(to_wide(&raw).as_ptr()))?;
                link.SetWorkingDirectory(PCWSTR(to_wide(&dir.to_string_lossy()).as_ptr()))?;
                persist.Save(PCWSTR(to_wide(&lnk.to_string_lossy()).as_ptr()), true)?;
                drop(persist);
                drop(link);
                CoUninitialize();
            }
            lnk
        } else {
            exe.clone()
        };
        launch(&target.to_string_lossy(), if shortcut { "" } else { &raw })?;
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(8);
        let record: serde_json::Value = loop {
            if let Ok(record) = std::fs::read(&output) {
                if let Ok(json) = serde_json::from_slice(&record) {
                    break json;
                }
            }
            if std::time::Instant::now() >= deadline {
                bail!("launch produced no fixture record");
            }
            std::thread::sleep(std::time::Duration::from_millis(30));
        };
        assert_eq!(
            record["args"],
            serde_json::json!(["work one", "--new-window"])
        );
        if shortcut {
            assert_eq!(Path::new(record["cwd"].as_str().unwrap()), dir);
        }
        println!(
            "{}: OK",
            if shortcut {
                "shortcut arguments + working directory"
            } else {
                "direct executable arguments"
            }
        );
    }
    assert!(launch(&dir.join("missing.exe").to_string_lossy(), "").is_err());
    println!("missing executable: error reported OK");
    Ok(())
}

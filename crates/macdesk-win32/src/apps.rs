use macdesk_core::state::AppCatalogItem;
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

/// Scans Start Menu programs for Launchpad app catalog (fast, pure filesystem, deduplicated).
pub fn scan_app_catalog() -> Vec<AppCatalogItem> {
    let mut roots: Vec<PathBuf> = Vec::new();
    if let Ok(pd) = std::env::var("ProgramData") {
        roots.push(PathBuf::from(pd).join("Microsoft\\Windows\\Start Menu\\Programs"));
    }
    if let Ok(ad) = std::env::var("APPDATA") {
        roots.push(PathBuf::from(ad).join("Microsoft\\Windows\\Start Menu\\Programs"));
    }

    let mut seen = HashSet::new();
    let mut items = Vec::with_capacity(128);
    for root in roots {
        walk_shortcuts(&root, 4, &mut seen, &mut items);
    }
    items.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    items
}

fn walk_shortcuts(
    dir: &Path,
    depth: usize,
    seen: &mut HashSet<String>,
    out: &mut Vec<AppCatalogItem>,
) {
    if depth == 0 {
        return;
    }
    let Ok(rd) = fs::read_dir(dir) else {
        return;
    };
    for entry in rd.flatten() {
        let p = entry.path();
        if p.is_dir() {
            walk_shortcuts(&p, depth - 1, seen, out);
            continue;
        }
        let ext = p
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if ext != "lnk" && ext != "exe" && ext != "url" {
            continue;
        }
        let name = p
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if name.is_empty() {
            continue;
        }
        let low = name.to_ascii_lowercase();
        if low.contains("uninstall")
            || low.contains("卸载")
            || low.contains("readme")
            || low.contains("help")
            || low.contains("帮助")
        {
            continue;
        }
        if !seen.insert(low) {
            continue;
        }
        let path_str = p.to_string_lossy().to_string();
        out.push(AppCatalogItem {
            name,
            icon_key: path_str.clone(),
            path: path_str,
        });
    }
}

pub fn list_recent_downloads(limit: usize) -> Vec<String> {
    let Some(dl) = dirs::download_dir() else {
        return Vec::new();
    };
    let Ok(rd) = fs::read_dir(dl) else {
        return Vec::new();
    };
    let mut entries: Vec<(std::time::SystemTime, String)> = rd
        .flatten()
        .filter_map(|e| {
            let p = e.path();
            let name = p.file_name()?.to_str()?;
            if name.starts_with('.') || name.eq_ignore_ascii_case("desktop.ini") {
                return None;
            }
            let mt = e.metadata().ok()?.modified().ok()?;
            Some((mt, p.to_string_lossy().to_string()))
        })
        .collect();
    entries.sort_by(|a, b| b.0.cmp(&a.0));
    entries.into_iter().take(limit).map(|(_, p)| p).collect()
}

/// Discovers recommended installed apps across standard paths AND Start Menu shortcuts (works on C:/D:/E: drives!).
pub fn discover_recommended_pins() -> Vec<macdesk_core::config::DockPin> {
    let local_app = dirs::data_local_dir().unwrap_or_default();
    let catalog = scan_app_catalog();

    // Helper: try direct candidate paths first, then match Start Menu shortcut names
    let find_app = |direct: &[PathBuf], keywords: &[&str]| -> Option<String> {
        for p in direct {
            if p.exists() {
                return Some(p.to_string_lossy().into_owned());
            }
        }
        for kw in keywords {
            let kw_low = kw.to_ascii_lowercase();
            if let Some(item) = catalog.iter().find(|it| {
                let n = it.name.to_ascii_lowercase();
                n == kw_low || n.contains(&kw_low)
            }) {
                if Path::new(&item.path).exists() {
                    return Some(item.path.clone());
                }
            }
        }
        None
    };

    let specs: Vec<(&str, Vec<PathBuf>, Vec<&str>)> = vec![
        (
            "Microsoft Edge",
            vec![
                PathBuf::from("C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"),
                PathBuf::from("C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe"),
            ],
            vec!["microsoft edge"],
        ),
        (
            "Google Chrome",
            vec![
                PathBuf::from("C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"),
                PathBuf::from("C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe"),
            ],
            vec!["google chrome"],
        ),
        (
            "终端",
            vec![
                local_app.join("Microsoft\\WindowsApps\\wt.exe"),
                PathBuf::from("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"),
            ],
            vec!["windows terminal", "终端"],
        ),
        (
            "VS Code",
            vec![
                local_app.join("Programs\\Microsoft VS Code\\Code.exe"),
                PathBuf::from("C:\\Program Files\\Microsoft VS Code\\Code.exe"),
            ],
            vec!["visual studio code"],
        ),
        (
            "微信",
            vec![
                PathBuf::from("C:\\Program Files\\Tencent\\WeChat\\WeChat.exe"),
                PathBuf::from("C:\\Program Files (x86)\\Tencent\\WeChat\\WeChat.exe"),
                PathBuf::from("D:\\Program Files\\Tencent\\WeChat\\WeChat.exe"),
                PathBuf::from("C:\\Program Files\\Tencent\\Weixin\\Weixin.exe"),
            ],
            vec!["微信", "wechat", "weixin"],
        ),
        (
            "QQ",
            vec![
                PathBuf::from("C:\\Program Files\\Tencent\\QQNT\\QQ.exe"),
                PathBuf::from("D:\\Program Files\\Tencent\\QQNT\\QQ.exe"),
            ],
            vec!["qq"],
        ),
        (
            "记事本",
            vec![PathBuf::from("C:\\Windows\\System32\\notepad.exe")],
            vec!["记事本", "notepad"],
        ),
        (
            "计算器",
            vec![PathBuf::from("C:\\Windows\\System32\\calc.exe")],
            vec!["计算器", "calculator"],
        ),
    ];

    let mut pins = Vec::new();
    let mut seen_paths = HashSet::new();
    for (idx, (name, direct, kws)) in specs.into_iter().enumerate() {
        if let Some(p) = find_app(&direct, &kws) {
            let low = p.to_ascii_lowercase();
            if seen_paths.insert(low) {
                pins.push(macdesk_core::config::DockPin {
                    id: format!("pin-rec-{idx}"),
                    name: name.into(),
                    path: p,
                    args: String::new(),
                    custom_icon: String::new(),
                });
            }
        }
    }
    pins
}

/// Discovers Dock pins on first launch:
/// 1) Read-only imports user's existing Electron MacDesk pins (`%APPDATA%\macdesk\config.json`) if present,
/// 2) Falls back to discovering real installed apps across all drives & Start Menu shortcuts.
pub fn discover_default_pins() -> Vec<macdesk_core::config::DockPin> {
    if let Some(roaming) = dirs::config_dir() {
        let electron_cfg = roaming.join("macdesk").join("config.json");
        if let Ok(raw) = fs::read_to_string(electron_cfg) {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) {
                if let Some(arr) = v.get("pins").and_then(|x| x.as_array()) {
                    let mut imported = Vec::new();
                    for (idx, item) in arr.iter().enumerate() {
                        let p = item.get("path").and_then(|x| x.as_str()).unwrap_or("").trim();
                        let name = item.get("name").and_then(|x| x.as_str()).unwrap_or("").trim();
                        if !p.is_empty() && Path::new(p).exists() {
                            imported.push(macdesk_core::config::DockPin {
                                id: item
                                    .get("id")
                                    .and_then(|x| x.as_str())
                                    .map(|s| s.to_string())
                                    .unwrap_or_else(|| format!("pin-imp-{idx}")),
                                name: if name.is_empty() {
                                    crate::util::friendly_app_name(p, "应用")
                                } else {
                                    name.to_string()
                                },
                                path: p.to_string(),
                                args: item
                                    .get("args")
                                    .and_then(|x| x.as_str())
                                    .unwrap_or("")
                                    .to_string(),
                                custom_icon: String::new(),
                            });
                        }
                    }
                    if !imported.is_empty() {
                        return imported;
                    }
                }
            }
        }
    }

    discover_recommended_pins()
}

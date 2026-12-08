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

/// Discovers Dock pins on first launch:
/// 1) Read-only imports user's existing Electron MacDesk pins (`%APPDATA%\macdesk\config.json`) if present,
/// 2) Falls back to discovering real installed apps (Edge, Chrome, VSCode, Terminal, WeChat, QQ, Notepad).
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

    let local_app = dirs::data_local_dir().unwrap_or_default();
    let candidates: Vec<(&str, PathBuf)> = vec![
        ("Microsoft Edge", PathBuf::from("C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe")),
        ("Google Chrome", PathBuf::from("C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe")),
        ("VS Code", local_app.join("Programs\\Microsoft VS Code\\Code.exe")),
        ("终端", local_app.join("Microsoft\\WindowsApps\\wt.exe")),
        ("微信", PathBuf::from("C:\\Program Files\\Tencent\\WeChat\\WeChat.exe")),
        ("QQ", PathBuf::from("C:\\Program Files\\Tencent\\QQNT\\QQ.exe")),
        ("记事本", PathBuf::from("C:\\Windows\\System32\\notepad.exe")),
    ];
    let mut pins = Vec::new();
    for (idx, (name, path)) in candidates.into_iter().enumerate() {
        if path.exists() {
            pins.push(macdesk_core::config::DockPin {
                id: format!("pin-auto-{idx}"),
                name: name.into(),
                path: path.to_string_lossy().into_owned(),
                args: String::new(),
                custom_icon: String::new(),
            });
        }
    }
    pins
}

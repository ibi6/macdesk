use crate::config::CompatibilityConfig;

fn normalize(path: &str) -> String {
    path.trim()
        .trim_matches('"')
        .replace('/', "\\")
        .to_ascii_lowercase()
}

fn matches_rule(path: &str, rule: &str) -> bool {
    let rule = normalize(rule);
    !rule.is_empty()
        && if rule.contains('\\') {
            path == rule
        } else {
            path.rsplit('\\').next() == Some(rule.as_str())
        }
}

pub fn native_compatibility_app(cfg: &CompatibilityConfig, executable: &str) -> bool {
    let path = normalize(executable);
    if !cfg.enabled || !path.ends_with(".exe") {
        return false;
    }
    // System shells must stay under MacDesk control. Launching Terminal or a
    // command shell must not make the dock/top bar yield as if a compatibility
    // application had become active.
    if matches!(
        path.rsplit('\\').next(),
        Some("windowsterminal.exe" | "wt.exe" | "powershell.exe" | "pwsh.exe" | "cmd.exe")
    ) {
        return false;
    }
    if cfg.normal_apps.iter().any(|rule| matches_rule(&path, rule)) {
        return false;
    }
    cfg.native_apps.iter().any(|rule| matches_rule(&path, rule))
        || (cfg.auto_glodon
            && path
                .split('\\')
                .any(|part| matches!(part, "glodon" | "广联达")))
}

pub fn toggle_native_app(cfg: &mut CompatibilityConfig, executable: &str) {
    let path = normalize(executable);
    if !path.ends_with(".exe") {
        return;
    }
    let was_native = native_compatibility_app(cfg, &path);
    cfg.native_apps.retain(|rule| !matches_rule(&path, rule));
    cfg.normal_apps.retain(|rule| !matches_rule(&path, rule));
    if was_native {
        cfg.normal_apps.push(path);
    } else {
        cfg.enabled = true;
        cfg.native_apps.push(path);
    }
}

pub fn native_system_surface(executable: &str, class: &str) -> bool {
    let executable = normalize(executable);
    let name = executable.rsplit('\\').next().unwrap_or("");
    match name {
        "explorer.exe" => matches!(
            class,
            "Shell_TrayWnd"
                | "Shell_SecondaryTrayWnd"
                | "NotifyIconOverflowWindow"
                | "TopLevelWindowForOverflowXamlIsland"
                | "XamlExplorerHostIslandWindow"
                | "XamlExplorerHostIslandWindow_WASDK"
        ),
        "startmenuexperiencehost.exe" | "searchhost.exe" | "shellexperiencehost.exe" => true,
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_tray_and_start_menu_preserve_compatibility_but_desktop_and_explorer_do_not() {
        assert!(native_system_surface(
            r"C:\Windows\explorer.exe",
            "NotifyIconOverflowWindow"
        ));
        assert!(native_system_surface(
            r"C:\Windows\StartMenuExperienceHost.exe",
            "Windows.UI.Core.CoreWindow"
        ));
        assert!(!native_system_surface(
            r"C:\Windows\explorer.exe",
            "Progman"
        ));
        assert!(!native_system_surface(
            r"C:\Windows\explorer.exe",
            "CabinetWClass"
        ));
        assert!(!native_system_surface(r"D:\Apps\chat.exe", "Shell_TrayWnd"));
    }

    #[test]
    fn compatibility_matches_exact_apps_and_glodon_directories_without_substring_collisions() {
        let mut cfg = CompatibilityConfig::default();
        assert!(native_compatibility_app(
            &cfg,
            r"C:\Program Files\Glodon\GCCP6\main.exe"
        ));
        assert!(native_compatibility_app(&cfg, r"D:\广联达\计量\main.exe"));
        assert!(!native_compatibility_app(
            &cfg,
            r"C:\Tools\GlodonNotes\main.exe"
        ));
        assert!(!native_compatibility_app(&cfg, r"C:\Glodon\readme.txt"));
        cfg.native_apps.push("chat.exe".into());
        assert!(native_compatibility_app(&cfg, "D:/Apps/CHAT.exe"));
        assert!(!native_compatibility_app(&cfg, r"D:\Apps\mychat.exe"));
    }

    #[test]
    fn compatibility_toggle_overrides_builtins_and_roundtrips_old_config_defaults() {
        let mut cfg = CompatibilityConfig::default();
        let path = r"C:\Glodon\main.exe";
        toggle_native_app(&mut cfg, path);
        assert!(!native_compatibility_app(&cfg, path));
        toggle_native_app(&mut cfg, path);
        assert!(native_compatibility_app(&cfg, path));
        cfg.enabled = false;
        assert!(!native_compatibility_app(&cfg, path));
        let old: crate::config::MacDeskConfig = serde_json::from_str("{}").unwrap();
        assert!(old.compatibility.enabled && old.compatibility.auto_glodon);
    }

    #[test]
    fn system_shells_never_enter_native_compatibility_mode() {
        let cfg = CompatibilityConfig::default();
        for path in [
            r"C:\Program Files\WindowsApps\Microsoft.WindowsTerminal_1.25.3131.0_x64__8wekyb3d8bbwe\WindowsTerminal.exe",
            r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe",
            r"C:\Windows\System32\cmd.exe",
        ] {
            assert!(!native_compatibility_app(&cfg, path));
        }
    }
}

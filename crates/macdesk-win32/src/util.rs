use std::ffi::OsStr;
use std::os::windows::ffi::OsStrExt;
use std::path::Path;
use windows::core::{PCWSTR, PWSTR};
use windows::Win32::Foundation::{HWND, MAX_PATH};
use windows::Win32::System::Registry::{
    RegCloseKey, RegOpenKeyExW, RegQueryValueExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER,
    KEY_READ, KEY_WRITE, REG_DWORD, REG_SZ,
};

pub fn to_wide(s: &str) -> Vec<u16> {
    OsStr::new(s)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

pub fn from_wide_slice(buf: &[u16]) -> String {
    let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    String::from_utf16_lossy(&buf[..len])
}

pub fn hwnd_from_isize(v: isize) -> HWND {
    HWND(v as *mut core::ffi::c_void)
}

pub fn hwnd_to_isize(h: HWND) -> isize {
    h.0 as isize
}

/// Fill `buf` from the Windows system-preferred CSPRNG (for local API tokens).
pub fn fill_random(buf: &mut [u8]) -> bool {
    use windows::Win32::Security::Cryptography::{BCryptGenRandom, BCRYPT_USE_SYSTEM_PREFERRED_RNG};
    if buf.is_empty() {
        return true;
    }
    let status = unsafe { BCryptGenRandom(None, buf, BCRYPT_USE_SYSTEM_PREFERRED_RNG) };
    status.is_ok()
}

pub fn shell_open(target: &str, args: &str) {
    crate::launch::launch_async(target, args, |_| {});
}

pub fn open_explorer(path: Option<&str>) {
    match path {
        Some(p) if !p.is_empty() => shell_open("explorer.exe", &format!("\"{p}\"")),
        _ => shell_open("explorer.exe", ""),
    }
}

pub fn open_recycle_bin() {
    shell_open("explorer.exe", "shell:RecycleBinFolder");
}

/// Launches common Windows taskbar/system tools cleanly on an STA COM thread:
/// `"taskmgr"` (Task Manager), `"terminal"` (Windows Terminal -> PowerShell fallback),
/// `"settings"` (Windows Settings), `"control"` (Control Panel), `"devmgmt"` (Device Manager).
pub fn system_tool_target(tool: &str) -> Option<String> {
    Some(match tool {
        "taskmgr" => "taskmgr.exe".into(),
        "project" => Path::new(&std::env::var_os("SystemRoot").unwrap_or_else(|| r"C:\Windows".into()))
            .join("System32").join("DisplaySwitch.exe").to_string_lossy().into_owned(),
        "settings" => "ms-settings:".into(),
        "control" => "control.exe".into(),
        "devmgmt" => "devmgmt.msc".into(),
        "terminal" => std::env::var_os("LOCALAPPDATA")
            .map(|p| Path::new(&p).join("Microsoft\\WindowsApps\\wt.exe"))
            .filter(|p| p.exists())
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_else(|| "powershell.exe".into()),
        _ => return None,
    })
}

pub fn launch_system_tool(tool: &str) {
    if let Some(target) = system_tool_target(tool) {
        shell_open(&target, "");
    }
}

pub fn show_in_folder(path: &str) {
    shell_open("explorer.exe", &format!("/select,\"{path}\""));
}

pub fn friendly_app_name(exe_path: &str, title: &str) -> String {
    let stem = Path::new(exe_path)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("");
    let low = stem.to_ascii_lowercase();
    if let Some(entry) = macdesk_core::app_kinds::friendly_entry_for_stem(&low) {
        if entry.friendly_uses_title {
            let cleaned = title.trim();
            return if cleaned.is_empty() {
                entry.friendly_name.unwrap_or("系统应用").to_string()
            } else {
                cleaned.to_string()
            };
        }
        if let Some(name) = entry.friendly_name {
            return name.to_string();
        }
    }
    if !stem.is_empty() {
        let mut chars = stem.chars();
        return match chars.next() {
            Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
            None => title.to_string(),
        };
    }
    title.to_string()
}

pub fn is_os_dark_mode() -> bool {
    unsafe {
        let subkey = to_wide("Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize");
        let mut hkey = HKEY::default();
        if RegOpenKeyExW(
            HKEY_CURRENT_USER,
            PCWSTR(subkey.as_ptr()),
            Some(0),
            KEY_READ,
            &mut hkey,
        )
        .is_err()
        {
            return false;
        }
        let val_name = to_wide("AppsUseLightTheme");
        let mut data: u32 = 1;
        let mut size = std::mem::size_of::<u32>() as u32;
        let ok = RegQueryValueExW(
            hkey,
            PCWSTR(val_name.as_ptr()),
            None,
            None,
            Some(&mut data as *mut u32 as *mut u8),
            Some(&mut size),
        )
        .is_ok();
        let _ = RegCloseKey(hkey);
        ok && data == 0
    }
}

pub fn set_os_dark_mode(dark: bool) -> bool {
    unsafe {
        let subkey = to_wide("Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize");
        let mut hkey = HKEY::default();
        if RegOpenKeyExW(
            HKEY_CURRENT_USER,
            PCWSTR(subkey.as_ptr()),
            Some(0),
            KEY_WRITE,
            &mut hkey,
        )
        .is_err()
        {
            return false;
        }
        let val: u32 = if dark { 0 } else { 1 };
        let bytes = val.to_le_bytes();
        let k1 = to_wide("AppsUseLightTheme");
        let k2 = to_wide("SystemUsesLightTheme");
        let r1 = RegSetValueExW(hkey, PCWSTR(k1.as_ptr()), Some(0), REG_DWORD, Some(&bytes)).is_ok();
        let r2 = RegSetValueExW(hkey, PCWSTR(k2.as_ptr()), Some(0), REG_DWORD, Some(&bytes)).is_ok();
        let _ = RegCloseKey(hkey);
        r1 && r2
    }
}

pub fn set_launch_at_login(enabled: bool) -> bool {
    unsafe {
        let subkey = to_wide("Software\\Microsoft\\Windows\\CurrentVersion\\Run");
        let mut hkey = HKEY::default();
        if RegOpenKeyExW(
            HKEY_CURRENT_USER,
            PCWSTR(subkey.as_ptr()),
            Some(0),
            KEY_WRITE,
            &mut hkey,
        )
        .is_err()
        {
            return false;
        }
        let name = to_wide("MacDeskNative");
        let ok = if enabled {
            if let Ok(exe) = std::env::current_exe() {
                let cmd = format!("\"{}\"", exe.display());
                let w = to_wide(&cmd);
                let bytes = std::slice::from_raw_parts(w.as_ptr() as *const u8, w.len() * 2);
                RegSetValueExW(hkey, PCWSTR(name.as_ptr()), Some(0), REG_SZ, Some(bytes)).is_ok()
            } else {
                false
            }
        } else {
            use windows::Win32::System::Registry::RegDeleteValueW;
            let _ = RegDeleteValueW(hkey, PCWSTR(name.as_ptr()));
            true
        };
        let _ = RegCloseKey(hkey);
        ok
    }
}

pub fn get_current_wallpaper_path() -> String {
    unsafe {
        use windows::Win32::UI::WindowsAndMessaging::{
            SystemParametersInfoW, SPI_GETDESKWALLPAPER, SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS,
        };
        let mut buf = vec![0u16; MAX_PATH as usize * 2];
        if SystemParametersInfoW(
            SPI_GETDESKWALLPAPER,
            buf.len() as u32,
            Some(buf.as_mut_ptr() as *mut _),
            SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS(0),
        )
        .is_ok()
        {
            from_wide_slice(&buf)
        } else {
            String::new()
        }
    }
}

pub fn pwstr_to_string(p: PWSTR) -> String {
    if p.0.is_null() {
        return String::new();
    }
    unsafe {
        let mut len = 0usize;
        while *p.0.add(len) != 0 && len < 4096 {
            len += 1;
        }
        String::from_utf16_lossy(std::slice::from_raw_parts(p.0, len))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uwp_application_frame_host_uses_window_title() {
        assert_eq!(
            friendly_app_name("C:\\Windows\\System32\\ApplicationFrameHost.exe", "设置"),
            "设置"
        );
        assert_eq!(
            friendly_app_name("C:\\Windows\\System32\\ApplicationFrameHost.exe", "  计算器  "),
            "计算器"
        );
        assert_eq!(
            friendly_app_name("C:\\Windows\\System32\\ApplicationFrameHost.exe", ""),
            "系统应用"
        );
    }

    #[test]
    fn common_app_friendly_names() {
        assert_eq!(friendly_app_name("C:\\WeChat\\WeChat.exe", ""), "微信");
        assert_eq!(friendly_app_name("C:\\Weixin\\Weixin.exe", ""), "微信");
        assert_eq!(friendly_app_name("C:\\QQ\\QQ.exe", ""), "QQ");
        assert_eq!(friendly_app_name("C:\\Discord\\Discord.exe", ""), "Discord");
        assert_eq!(
            friendly_app_name("C:\\DiscordDev\\DiscordDevelopment.exe", ""),
            "Discord Development"
        );
    }
}

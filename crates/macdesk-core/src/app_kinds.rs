//! Single source of truth for per-executable application capabilities.
//!
//! Every whitelist that keys off an executable name (tray-wake chat groups, live minimized
//! preview, browser window repair, browser media detection, DWM minimized thumbnail fallback,
//! Stage Wall chat/browser classification and friendly display names) is derived from
//! [`APP_KINDS`]. Each entry carries only a stem plus capability flags, so the subsets that
//! differ between call sites (e.g. `chromium.exe` is a browser for repair/media/DWM but not a
//! Stage Wall `Browser`; Discord channels support live preview but are not browsers) stay
//! explicit instead of collapsing into one boolean.
//!
//! Matching granularity is preserved per capability family:
//! - Tray chat and friendly names match the whole `file_stem` (tray chat trims it first;
//!   friendly names do not), case-insensitively.
//! - Live preview, browser repair and DWM thumbnail match a `*.exe` path suffix after
//!   `trim()` + ASCII lowercase, exactly like the original `ends_with("chrome.exe")` checks
//!   (so `mychrome.exe` still matches).
//! - Browser media and Stage Wall classification match the exact file name
//!   (`stem + ".exe"`, case-insensitive, no trim).
//!
//! Title-based matching (e.g. browser window suffixes, AI/Proxy keywords) and user-configured
//! whitelists are deliberately not part of this table.

use std::path::Path;

/// One executable stem and the capabilities it carries.
#[derive(Debug, Clone, Copy)]
pub struct AppEntry {
    /// Lowercase executable stem without the `.exe` extension.
    pub stem: &'static str,
    /// Display name for `friendly_app_name`; `None` falls back to capitalizing the stem.
    pub friendly_name: Option<&'static str>,
    /// UWP host processes whose friendly name comes from the window title (trimmed) when
    /// non-empty, else `friendly_name`.
    pub friendly_uses_title: bool,
    /// Canonical tray-chat group key, or `None` when not a tray-resident chat app.
    pub chat_group: Option<&'static str>,
    /// Display name of the Stage Wall top-bar wake icon for this chat app.
    pub wake_name: Option<&'static str>,
    /// Stage Wall wake-icon display order (`u8::MAX` = not a wake icon).
    pub wake_rank: u8,
    /// Supports the opt-in live minimized preview (Chromium subset + Discord channels).
    pub live_preview: bool,
    /// Browser window repair scope (Chromium subset, suffix match).
    pub browser_repair: bool,
    /// Browser media detection scope (exact file name match).
    pub browser_media: bool,
    /// DWM minimized thumbnail fallback scope (Chromium subset, suffix match).
    pub dwm_thumb: bool,
    /// Classified as `StageCategory::Chat`.
    pub stage_chat: bool,
    /// Classified as `StageCategory::Browser`.
    pub stage_browser: bool,
}

const NONE: AppEntry = AppEntry {
    stem: "",
    friendly_name: None,
    friendly_uses_title: false,
    chat_group: None,
    wake_name: None,
    wake_rank: u8::MAX,
    live_preview: false,
    browser_repair: false,
    browser_media: false,
    dwm_thumb: false,
    stage_chat: false,
    stage_browser: false,
};

/// The capability table. Stems are lowercase and unique.
pub static APP_KINDS: &[AppEntry] = &[
    // UWP hosts: friendly name comes from the window title.
    AppEntry {
        stem: "applicationframehost",
        friendly_name: Some("系统应用"),
        friendly_uses_title: true,
        ..NONE
    },
    AppEntry {
        stem: "wwahost",
        friendly_name: Some("系统应用"),
        friendly_uses_title: true,
        ..NONE
    },
    AppEntry {
        stem: "shellexperiencehost",
        friendly_name: Some("系统应用"),
        friendly_uses_title: true,
        ..NONE
    },
    // Shell / system utilities.
    AppEntry {
        stem: "explorer",
        friendly_name: Some("文件资源管理器"),
        ..NONE
    },
    AppEntry {
        stem: "notepad",
        friendly_name: Some("记事本"),
        ..NONE
    },
    AppEntry {
        stem: "taskmgr",
        friendly_name: Some("任务管理器"),
        ..NONE
    },
    AppEntry {
        stem: "systemsettings",
        friendly_name: Some("系统设置"),
        ..NONE
    },
    // Dev / terminal friendly names (Stage Dev classification stays in stage_model).
    AppEntry {
        stem: "code",
        friendly_name: Some("VS Code"),
        ..NONE
    },
    AppEntry {
        stem: "windowsterminal",
        friendly_name: Some("终端"),
        ..NONE
    },
    AppEntry {
        stem: "wt",
        friendly_name: Some("终端"),
        ..NONE
    },
    AppEntry {
        stem: "powershell",
        friendly_name: Some("PowerShell"),
        ..NONE
    },
    AppEntry {
        stem: "pwsh",
        friendly_name: Some("PowerShell"),
        ..NONE
    },
    AppEntry {
        stem: "cloudmusic",
        friendly_name: Some("网易云音乐"),
        ..NONE
    },
    AppEntry {
        stem: "qqmusic",
        friendly_name: Some("QQ 音乐"),
        ..NONE
    },
    AppEntry {
        stem: "steam",
        friendly_name: Some("Steam"),
        ..NONE
    },
    // Browsers.
    AppEntry {
        stem: "chrome",
        friendly_name: Some("Google Chrome"),
        live_preview: true,
        browser_repair: true,
        browser_media: true,
        dwm_thumb: true,
        stage_browser: true,
        ..NONE
    },
    AppEntry {
        stem: "msedge",
        friendly_name: Some("Microsoft Edge"),
        live_preview: true,
        browser_repair: true,
        browser_media: true,
        dwm_thumb: true,
        stage_browser: true,
        ..NONE
    },
    AppEntry {
        stem: "firefox",
        friendly_name: Some("Firefox"),
        browser_media: true,
        stage_browser: true,
        ..NONE
    },
    AppEntry {
        stem: "brave",
        live_preview: true,
        browser_repair: true,
        browser_media: true,
        dwm_thumb: true,
        stage_browser: true,
        ..NONE
    },
    AppEntry {
        stem: "opera",
        live_preview: true,
        browser_repair: true,
        browser_media: true,
        dwm_thumb: true,
        stage_browser: true,
        ..NONE
    },
    AppEntry {
        stem: "vivaldi",
        live_preview: true,
        browser_repair: true,
        browser_media: true,
        dwm_thumb: true,
        stage_browser: true,
        ..NONE
    },
    AppEntry {
        stem: "chromium",
        live_preview: true,
        browser_repair: true,
        browser_media: true,
        dwm_thumb: true,
        ..NONE
    },
    AppEntry {
        stem: "opera_gx",
        browser_media: true,
        ..NONE
    },
    AppEntry {
        stem: "arc",
        browser_media: true,
        stage_browser: true,
        ..NONE
    },
    AppEntry {
        stem: "zen",
        browser_media: true,
        ..NONE
    },
    AppEntry {
        stem: "qqbrowser",
        stage_browser: true,
        ..NONE
    },
    // Tray-resident chat apps (tray wake group + Stage Wall wake icon + Stage Chat).
    AppEntry {
        stem: "weixin",
        friendly_name: Some("微信"),
        chat_group: Some("wechat"),
        wake_name: Some("微信"),
        wake_rank: 0,
        stage_chat: true,
        ..NONE
    },
    AppEntry {
        stem: "wechat",
        friendly_name: Some("微信"),
        chat_group: Some("wechat"),
        wake_name: Some("微信"),
        wake_rank: 0,
        stage_chat: true,
        ..NONE
    },
    AppEntry {
        stem: "qq",
        friendly_name: Some("QQ"),
        chat_group: Some("qq"),
        wake_name: Some("QQ"),
        wake_rank: 1,
        stage_chat: true,
        ..NONE
    },
    AppEntry {
        stem: "qqnt",
        friendly_name: Some("QQ"),
        chat_group: Some("qq"),
        wake_name: Some("QQ"),
        wake_rank: 1,
        stage_chat: true,
        ..NONE
    },
    AppEntry {
        stem: "tim",
        chat_group: Some("tim"),
        wake_name: Some("TIM"),
        wake_rank: 2,
        stage_chat: true,
        ..NONE
    },
    AppEntry {
        stem: "dingtalk",
        friendly_name: Some("钉钉"),
        chat_group: Some("dingtalk"),
        wake_name: Some("钉钉"),
        wake_rank: 3,
        stage_chat: true,
        ..NONE
    },
    AppEntry {
        stem: "feishu",
        friendly_name: Some("飞书"),
        chat_group: Some("feishu"),
        wake_name: Some("飞书"),
        wake_rank: 4,
        stage_chat: true,
        ..NONE
    },
    AppEntry {
        stem: "lark",
        friendly_name: Some("飞书"),
        chat_group: Some("feishu"),
        wake_name: Some("飞书"),
        wake_rank: 4,
        stage_chat: true,
        ..NONE
    },
    AppEntry {
        stem: "wxwork",
        chat_group: Some("wxwork"),
        wake_name: Some("企业微信"),
        wake_rank: 5,
        stage_chat: true,
        ..NONE
    },
    AppEntry {
        stem: "telegram",
        chat_group: Some("telegram"),
        wake_name: Some("Telegram"),
        wake_rank: 6,
        stage_chat: true,
        ..NONE
    },
    AppEntry {
        stem: "discord",
        friendly_name: Some("Discord"),
        chat_group: Some("discord"),
        wake_name: Some("Discord"),
        wake_rank: 7,
        live_preview: true,
        stage_chat: true,
        ..NONE
    },
    AppEntry {
        stem: "discorddevelopment",
        friendly_name: Some("Discord Development"),
        chat_group: Some("discorddevelopment"),
        wake_name: Some("Discord Development"),
        wake_rank: 7,
        live_preview: true,
        stage_chat: true,
        ..NONE
    },
    AppEntry {
        stem: "discordptb",
        friendly_name: Some("Discord PTB"),
        chat_group: Some("discordptb"),
        wake_name: Some("Discord PTB"),
        wake_rank: 7,
        live_preview: true,
        stage_chat: true,
        ..NONE
    },
    AppEntry {
        stem: "discordcanary",
        friendly_name: Some("Discord Canary"),
        chat_group: Some("discordcanary"),
        wake_name: Some("Discord Canary"),
        wake_rank: 7,
        live_preview: true,
        stage_chat: true,
        ..NONE
    },
    AppEntry {
        stem: "slack",
        chat_group: Some("slack"),
        wake_name: Some("Slack"),
        wake_rank: 8,
        stage_chat: true,
        ..NONE
    },
    // Chat apps without a tray-wake icon (Stage Chat only).
    AppEntry {
        stem: "teams",
        stage_chat: true,
        ..NONE
    },
    AppEntry {
        stem: "ms-teams",
        stage_chat: true,
        ..NONE
    },
    AppEntry {
        stem: "outlook",
        stage_chat: true,
        ..NONE
    },
];

fn lookup_stem(stem: &str) -> Option<&'static AppEntry> {
    APP_KINDS.iter().find(|entry| entry.stem == stem)
}

/// `file_stem` of `exe_path`, trimmed and ASCII-lowercased (tray-chat matching granularity).
fn tray_stem(exe_path: &str) -> Option<String> {
    let stem = Path::new(exe_path).file_stem()?.to_str()?;
    Some(stem.trim().to_ascii_lowercase())
}

/// Maps known tray-resident IM / chat executable stems to a canonical app group key.
pub fn tray_chat_group_for_exe_path(exe_path: &str) -> Option<&'static str> {
    let stem = tray_stem(exe_path)?;
    lookup_stem(&stem).and_then(|entry| entry.chat_group)
}

/// `(group, display name)` for chat apps that keep a Stage Wall top-bar wake icon.
pub fn stage_tray_wake_chat(exe_path: &str) -> Option<(&'static str, &'static str)> {
    let stem = tray_stem(exe_path)?;
    let entry = lookup_stem(&stem)?;
    match (entry.chat_group, entry.wake_name) {
        (Some(group), Some(name)) => Some((group, name)),
        _ => None,
    }
}

/// Display order of Stage Wall's top-bar background chat icons; unknown groups sort last.
pub fn stage_tray_wake_rank(group: &str) -> u8 {
    APP_KINDS
        .iter()
        .find(|entry| entry.chat_group == Some(group))
        .map(|entry| entry.wake_rank)
        .unwrap_or(u8::MAX)
}

/// Suffix matching used by the original `ends_with("chrome.exe")` checks:
/// `trim()` + ASCII lowercase, then match `<stem>.exe` at the end of the path. Because both
/// sides are ASCII, `lower.ends_with("<stem>.exe")` is equivalent to stripping the trailing
/// `.exe` and checking the remainder ends with `<stem>`.
fn matches_exe_suffix(exe_path: &str, pred: impl Fn(&AppEntry) -> bool) -> bool {
    let lower = exe_path.trim().to_ascii_lowercase();
    let Some(base) = lower.strip_suffix(".exe") else {
        return false;
    };
    APP_KINDS
        .iter()
        .any(|entry| pred(entry) && base.ends_with(entry.stem))
}

/// Chromium/Electron apps that keep rendering a composited surface while restored hidden.
pub fn supports_live_minimized_preview(exe_path: &str) -> bool {
    matches_exe_suffix(exe_path, |entry| entry.live_preview)
}

/// Browser windows eligible for the Stage Wall browser-window repair path.
pub fn supports_browser_repair(exe_path: &str) -> bool {
    matches_exe_suffix(exe_path, |entry| entry.browser_repair)
}

/// Chromium browsers whose last composited surface DWM can thumbnail when minimized.
pub fn supports_dwm_thumbnail(exe_path: &str) -> bool {
    matches_exe_suffix(exe_path, |entry| entry.dwm_thumb)
}

/// Whether `name` is exactly `<stem>.exe`, ignoring ASCII case (no trim, no suffix matching).
fn filename_is_exe(name: &str, stem: &str) -> bool {
    name.len() == stem.len() + 4
        && name.is_char_boundary(stem.len())
        && name[..stem.len()].eq_ignore_ascii_case(stem)
        && name[stem.len()..].eq_ignore_ascii_case(".exe")
}

/// Exact file-name browser check used by browser media detection (no trim, no suffix match).
pub fn is_browser_media_exe_path(exe_path: &str) -> bool {
    let name = Path::new(exe_path)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(exe_path);
    APP_KINDS
        .iter()
        .any(|entry| entry.browser_media && filename_is_exe(name, entry.stem))
}

fn file_name_of(exe_path: &str) -> &str {
    Path::new(exe_path)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("")
}

/// Stage Wall `StageCategory::Chat` executable classification (exact file name).
pub fn is_stage_chat_exe(exe_path: &str) -> bool {
    let base = file_name_of(exe_path);
    APP_KINDS
        .iter()
        .any(|entry| entry.stage_chat && filename_is_exe(base, entry.stem))
}

/// Stage Wall `StageCategory::Browser` executable classification (exact file name).
pub fn is_stage_browser_exe(exe_path: &str) -> bool {
    let base = file_name_of(exe_path);
    APP_KINDS
        .iter()
        .any(|entry| entry.stage_browser && filename_is_exe(base, entry.stem))
}

/// Table lookup for `friendly_app_name`; `stem_lower` is the ASCII-lowercased `file_stem`
/// without trimming (so `"WeChat .exe"` does not match).
pub fn friendly_entry_for_stem(stem_lower: &str) -> Option<&'static AppEntry> {
    APP_KINDS.iter().find(|entry| {
        entry.stem == stem_lower && (entry.friendly_name.is_some() || entry.friendly_uses_title)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    // ---- Reference implementations copied verbatim from the pre-table call sites ----

    fn legacy_tray_chat_group(exe_path: &str) -> Option<&'static str> {
        let stem = Path::new(exe_path)
            .file_stem()
            .and_then(|s| s.to_str())?
            .trim()
            .to_ascii_lowercase();
        match stem.as_str() {
            "weixin" | "wechat" => Some("wechat"),
            "qq" | "qqnt" => Some("qq"),
            "tim" => Some("tim"),
            "dingtalk" => Some("dingtalk"),
            "feishu" | "lark" => Some("feishu"),
            "wxwork" => Some("wxwork"),
            "telegram" => Some("telegram"),
            "discord" => Some("discord"),
            "discorddevelopment" => Some("discorddevelopment"),
            "discordptb" => Some("discordptb"),
            "discordcanary" => Some("discordcanary"),
            "slack" => Some("slack"),
            _ => None,
        }
    }

    fn legacy_stage_tray_wake_chat(exe_path: &str) -> Option<(&'static str, &'static str)> {
        match legacy_tray_chat_group(exe_path)? {
            "wechat" => Some(("wechat", "微信")),
            "qq" => Some(("qq", "QQ")),
            "tim" => Some(("tim", "TIM")),
            "dingtalk" => Some(("dingtalk", "钉钉")),
            "feishu" => Some(("feishu", "飞书")),
            "wxwork" => Some(("wxwork", "企业微信")),
            "telegram" => Some(("telegram", "Telegram")),
            "discord" => Some(("discord", "Discord")),
            "discorddevelopment" => Some(("discorddevelopment", "Discord Development")),
            "discordptb" => Some(("discordptb", "Discord PTB")),
            "discordcanary" => Some(("discordcanary", "Discord Canary")),
            "slack" => Some(("slack", "Slack")),
            _ => None,
        }
    }

    fn legacy_stage_tray_wake_rank(group: &str) -> u8 {
        match group {
            "wechat" => 0,
            "qq" => 1,
            "tim" => 2,
            "dingtalk" => 3,
            "feishu" => 4,
            "wxwork" => 5,
            "telegram" => 6,
            "discord" | "discorddevelopment" | "discordptb" | "discordcanary" => 7,
            "slack" => 8,
            _ => u8::MAX,
        }
    }

    fn legacy_browser_repair(path: &str) -> bool {
        let exe = path.trim().to_ascii_lowercase();
        [
            "chrome.exe",
            "msedge.exe",
            "brave.exe",
            "chromium.exe",
            "opera.exe",
            "vivaldi.exe",
        ]
        .iter()
        .any(|name| exe.ends_with(name))
    }

    fn legacy_live_preview(exe_path: &str) -> bool {
        let exe = exe_path.trim().to_ascii_lowercase();
        [
            "chrome.exe",
            "msedge.exe",
            "brave.exe",
            "opera.exe",
            "vivaldi.exe",
            "chromium.exe",
            "discord.exe",
            "discorddevelopment.exe",
            "discordptb.exe",
            "discordcanary.exe",
        ]
        .iter()
        .any(|name| exe.ends_with(name))
    }

    fn legacy_dwm_thumb(exe_path: &str) -> bool {
        let exe = exe_path.trim().to_ascii_lowercase();
        [
            "chrome.exe",
            "msedge.exe",
            "brave.exe",
            "opera.exe",
            "vivaldi.exe",
            "chromium.exe",
        ]
        .iter()
        .any(|name| exe.ends_with(name))
    }

    fn legacy_browser_media(exe_path: &str) -> bool {
        const BROWSER_EXES: &[&str] = &[
            "msedge.exe",
            "chrome.exe",
            "firefox.exe",
            "brave.exe",
            "vivaldi.exe",
            "opera.exe",
            "opera_gx.exe",
            "chromium.exe",
            "arc.exe",
            "zen.exe",
        ];
        let stem = Path::new(exe_path)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(exe_path);
        BROWSER_EXES.iter().any(|b| stem.eq_ignore_ascii_case(b))
    }

    fn legacy_friendly(exe_path: &str, title: &str) -> String {
        let stem = Path::new(exe_path)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("");
        let low = stem.to_ascii_lowercase();
        match low.as_str() {
            "applicationframehost" | "wwahost" | "shellexperiencehost" => {
                let cleaned = title.trim();
                if !cleaned.is_empty() {
                    cleaned.to_string()
                } else {
                    "系统应用".into()
                }
            }
            "explorer" => "文件资源管理器".into(),
            "msedge" => "Microsoft Edge".into(),
            "chrome" => "Google Chrome".into(),
            "firefox" => "Firefox".into(),
            "code" => "VS Code".into(),
            "wechat" | "weixin" => "微信".into(),
            "qq" | "qqnt" => "QQ".into(),
            "windowsterminal" | "wt" => "终端".into(),
            "powershell" | "pwsh" => "PowerShell".into(),
            "notepad" => "记事本".into(),
            "cloudmusic" => "网易云音乐".into(),
            "qqmusic" => "QQ 音乐".into(),
            "feishu" | "lark" => "飞书".into(),
            "dingtalk" => "钉钉".into(),
            "discord" => "Discord".into(),
            "discorddevelopment" => "Discord Development".into(),
            "discordptb" => "Discord PTB".into(),
            "discordcanary" => "Discord Canary".into(),
            "steam" => "Steam".into(),
            "taskmgr" => "任务管理器".into(),
            "systemsettings" => "系统设置".into(),
            _ if !stem.is_empty() => {
                let mut chars = stem.chars();
                match chars.next() {
                    Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
                    None => title.to_string(),
                }
            }
            _ => title.to_string(),
        }
    }

    fn legacy_stage_category(exe_path: &str, title: &str) -> &'static str {
        let base = Path::new(exe_path)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        let title_low = title.to_ascii_lowercase();
        const CHAT_EXES: &[&str] = &[
            "wechat.exe",
            "weixin.exe",
            "qq.exe",
            "qqnt.exe",
            "tim.exe",
            "dingtalk.exe",
            "feishu.exe",
            "lark.exe",
            "telegram.exe",
            "discord.exe",
            "discorddevelopment.exe",
            "discordptb.exe",
            "discordcanary.exe",
            "slack.exe",
            "teams.exe",
            "ms-teams.exe",
            "outlook.exe",
            "wxwork.exe",
        ];
        const BROWSER_EXES: &[&str] = &[
            "chrome.exe",
            "msedge.exe",
            "firefox.exe",
            "brave.exe",
            "arc.exe",
            "opera.exe",
            "vivaldi.exe",
            "qqbrowser.exe",
        ];
        // Only the Chat/Browser arms are reproduced; anything else is "other".
        if title_low.contains("claude") {
            return "ai";
        }
        if CHAT_EXES.contains(&base.as_str()) {
            return "chat";
        }
        if BROWSER_EXES.contains(&base.as_str()) {
            return "browser";
        }
        "other"
    }

    fn new_friendly(exe_path: &str, title: &str) -> String {
        let stem = Path::new(exe_path)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("");
        let low = stem.to_ascii_lowercase();
        if let Some(entry) = friendly_entry_for_stem(&low) {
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

    /// Representative paths: every known stem, case variants, paths with/without directories,
    /// whitespace, suffix traps, partial stems and look-alike helpers.
    fn corpus() -> Vec<String> {
        let stems = [
            "applicationframehost", "wwahost", "shellexperiencehost", "explorer", "msedge",
            "chrome", "firefox", "code", "wechat", "weixin", "qq", "qqnt", "windowsterminal",
            "wt", "powershell", "pwsh", "notepad", "cloudmusic", "qqmusic", "feishu", "lark",
            "dingtalk", "discord", "discorddevelopment", "discordptb", "discordcanary", "steam",
            "taskmgr", "systemsettings", "tim", "wxwork", "telegram", "slack", "brave", "opera",
            "vivaldi", "chromium", "opera_gx", "arc", "zen", "teams", "ms-teams", "outlook",
            "qqbrowser",
            // Look-alikes / helpers / unknown apps.
            "mychrome", "notchrome", "chromehelper", "chrome.exe", "wechatappex", "qqex",
            "discordhelper", "discordpty", "operagx", "msoffice", "msedgewebview2", "code-insiders",
            "cursor", "clash-verge", "unknownapp", "", " ", "x",
        ];
        let mut out = Vec::new();
        for stem in stems {
            out.push(format!("{stem}.exe"));
            out.push(format!("C:\\Apps\\{stem}.exe"));
            out.push(format!("C:\\Program Files\\{stem}.EXE"));
            out.push(format!("{}.exe", uppercase_first(stem)));
            out.push(format!("  C:\\Apps\\{stem}.exe  "));
            out.push(format!("C:\\Apps\\{stem}"));
            out.push(format!("C:\\Apps\\{stem}.exe.bak"));
        }
        out.extend(
            [
                r"C:\Program Files\Google\Chrome\Application\chrome.exe",
                r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
                r"C:\Apps\myChrome.exe",
                r"C:\Apps\MYCHROME.EXE",
                r"C:\Apps\DiscordDevelopment.exe",
                r"C:\Apps\discorddevelopment.exe",
                r"C:\Apps\DiscordPTB.exe",
                r"C:\Apps\DiscordCanary.exe",
                r"C:\Apps\Opera_GX.exe",
                r"C:\Apps\opera_gx.exe",
                r"C:\Apps\OperaGX.exe",
                r"C:\Apps\Zen.exe",
                r"C:\Apps\zen.exe",
                r"C:\Apps\WeChatAppEx.exe",
                r"C:\Apps\QQEX.exe",
                r"C:\Apps\DiscordHelper.exe",
                r"C:\Apps\msedgewebview2.exe",
                r"C:\Windows\System32\notepad.exe",
                "chrome.exe ",
                " chrome.exe",
                "chrome.exe.exe",
                ".exe",
                "",
                "C:\\Apps\\",
                "C:\\Apps\\WeChat .exe",
                "C:\\Apps\\WeChat\t.exe",
            ]
            .into_iter()
            .map(String::from),
        );
        out
    }

    fn uppercase_first(s: &str) -> String {
        let mut chars = s.chars();
        match chars.next() {
            Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
            None => String::new(),
        }
    }

    #[test]
    fn stems_are_lowercase_and_unique() {
        let mut seen = std::collections::HashSet::new();
        for entry in APP_KINDS {
            assert!(!entry.stem.is_empty(), "empty stem in table");
            assert_eq!(
                entry.stem,
                entry.stem.to_ascii_lowercase(),
                "stem must be lowercase: {}",
                entry.stem
            );
            assert!(seen.insert(entry.stem), "duplicate stem: {}", entry.stem);
            assert_eq!(
                entry.chat_group.is_some(),
                entry.wake_name.is_some(),
                "chat_group and wake_name must be paired for {}",
                entry.stem
            );
            if entry.chat_group.is_none() {
                assert_eq!(entry.wake_rank, u8::MAX, "{}", entry.stem);
            }
        }
    }

    #[test]
    fn every_capability_matches_legacy_reference_over_corpus() {
        for path in corpus() {
            let p = path.as_str();
            assert_eq!(
                tray_chat_group_for_exe_path(p),
                legacy_tray_chat_group(p),
                "tray_chat_group {p:?}"
            );
            assert_eq!(
                stage_tray_wake_chat(p),
                legacy_stage_tray_wake_chat(p),
                "stage_tray_wake_chat {p:?}"
            );
            assert_eq!(
                supports_live_minimized_preview(p),
                legacy_live_preview(p),
                "live_preview {p:?}"
            );
            assert_eq!(
                supports_browser_repair(p),
                legacy_browser_repair(p),
                "browser_repair {p:?}"
            );
            assert_eq!(
                supports_dwm_thumbnail(p),
                legacy_dwm_thumb(p),
                "dwm_thumb {p:?}"
            );
            assert_eq!(
                is_browser_media_exe_path(p),
                legacy_browser_media(p),
                "browser_media {p:?}"
            );
            assert_eq!(
                is_stage_chat_exe(p),
                legacy_stage_category(p, "") == "chat",
                "stage_chat {p:?}"
            );
            assert_eq!(
                is_stage_browser_exe(p),
                legacy_stage_category(p, "") == "browser",
                "stage_browser {p:?}"
            );
            for title in ["", "  设置  ", "记事本", "WeChat"] {
                assert_eq!(
                    new_friendly(p, title),
                    legacy_friendly(p, title),
                    "friendly {p:?} title={title:?}"
                );
            }
        }
        for group in [
            "wechat", "qq", "tim", "dingtalk", "feishu", "wxwork", "telegram", "discord",
            "discorddevelopment", "discordptb", "discordcanary", "slack", "steam", "",
        ] {
            assert_eq!(
                stage_tray_wake_rank(group),
                legacy_stage_tray_wake_rank(group),
                "wake_rank {group:?}"
            );
        }
    }

    #[test]
    fn representative_expectations() {
        // Tray chat: trimmed stem match, helpers excluded.
        assert_eq!(
            tray_chat_group_for_exe_path(r"D:\Tencent\Weixin\Weixin.exe"),
            Some("wechat")
        );
        assert_eq!(
            tray_chat_group_for_exe_path(r"C:\Program Files\Tencent\WeChat\WeChat.exe"),
            Some("wechat")
        );
        assert_eq!(tray_chat_group_for_exe_path(r"D:\qq\QQ.exe"), Some("qq"));
        assert_eq!(tray_chat_group_for_exe_path(r"D:\qq\QQNT.exe"), Some("qq"));
        assert_eq!(
            tray_chat_group_for_exe_path(r"D:\Tencent\WeChat\WeChatAppEx.exe"),
            None
        );
        assert_eq!(tray_chat_group_for_exe_path(r"D:\qq\QQEX.exe"), None);
        assert_eq!(
            stage_tray_wake_chat(r"C:\Apps\DiscordDevelopment.exe"),
            Some(("discorddevelopment", "Discord Development"))
        );
        assert_eq!(stage_tray_wake_chat(r"C:\Apps\Steam.exe"), None);
        assert_eq!(stage_tray_wake_rank("discordcanary"), stage_tray_wake_rank("discord"));
        assert_eq!(stage_tray_wake_rank("steam"), u8::MAX);

        // Suffix-matched capabilities keep the original `ends_with` granularity.
        assert!(supports_browser_repair(r"C:\Apps\myChrome.exe"));
        assert!(supports_browser_repair(r"C:\Apps\MYCHROME.EXE"));
        assert!(!supports_browser_repair(r"C:\Apps\chromehelper.exe"));
        assert!(!supports_browser_repair(r"C:\Apps\firefox.exe"));
        assert!(supports_browser_repair(r"C:\Program Files\Google\Chrome\Application\chrome.exe"));
        assert!(supports_browser_repair(r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"));

        assert!(supports_live_minimized_preview(r"C:\Apps\Discord.exe"));
        assert!(supports_live_minimized_preview(r"C:\Apps\DiscordDevelopment.exe"));
        assert!(supports_live_minimized_preview(r"C:\Apps\DiscordPTB.exe"));
        assert!(supports_live_minimized_preview(r"C:\Apps\DiscordCanary.exe"));
        assert!(!supports_live_minimized_preview(r"C:\Apps\DiscordHelper.exe"));
        assert!(!supports_live_minimized_preview(r"C:\Apps\firefox.exe"));
        assert!(!supports_live_minimized_preview(r"C:\Apps\Slack.exe"));

        assert!(supports_dwm_thumbnail(r"C:\Apps\Brave\brave.exe"));
        assert!(!supports_dwm_thumbnail(r"C:\Apps\Discord.exe"));
        assert!(!supports_dwm_thumbnail(r"C:\Windows\System32\notepad.exe"));

        // Browser media: exact file name, includes opera_gx/arc/zen, excludes helpers and
        // untrimmed/partial names.
        for exe in [
            "msedge.exe",
            "chrome.exe",
            "firefox.exe",
            "brave.exe",
            "vivaldi.exe",
            "opera.exe",
            "opera_gx.exe",
            "chromium.exe",
            "arc.exe",
            "zen.exe",
        ] {
            assert!(is_browser_media_exe_path(exe), "{exe}");
            assert!(is_browser_media_exe_path(&format!(r"C:\Apps\{}", uppercase_first(exe))), "{exe}");
        }
        assert!(!is_browser_media_exe_path(r"C:\Apps\mychrome.exe"));
        assert!(!is_browser_media_exe_path(r"C:\Apps\opera_gx_helper.exe"));
        assert!(!is_browser_media_exe_path(" chrome.exe"));
        assert!(!is_browser_media_exe_path(r"C:\Apps\chrome.exe.bak"));
        assert!(!is_browser_media_exe_path(r"C:\Apps\qqbrowser.exe"));

        // Stage classification: broader Chat/Browser sets than the other capabilities.
        assert!(is_stage_chat_exe(r"C:\Apps\Teams.exe"));
        assert!(is_stage_chat_exe(r"C:\Apps\ms-teams.exe"));
        assert!(is_stage_chat_exe(r"C:\Apps\Outlook.exe"));
        assert!(!is_stage_chat_exe(r"C:\Apps\myWeChat.exe"));
        assert!(is_stage_browser_exe(r"C:\Apps\qqbrowser.exe"));
        assert!(is_stage_browser_exe(r"C:\Apps\Arc.exe"));
        assert!(!is_stage_browser_exe(r"C:\Apps\chromium.exe"));
        assert!(!is_stage_browser_exe(r"C:\Apps\opera_gx.exe"));

        // Friendly names.
        assert_eq!(new_friendly(r"C:\Windows\System32\ApplicationFrameHost.exe", "设置"), "设置");
        assert_eq!(new_friendly(r"C:\Windows\System32\ApplicationFrameHost.exe", ""), "系统应用");
        assert_eq!(new_friendly(r"C:\WeChat\WeChat.exe", ""), "微信");
        assert_eq!(new_friendly(r"C:\DiscordDev\DiscordDevelopment.exe", ""), "Discord Development");
        assert_eq!(new_friendly(r"C:\Apps\WXWork.exe", ""), "WXWork");
        assert_eq!(new_friendly(r"C:\Apps\opera_gx.exe", ""), "Opera_gx");
        assert_eq!(new_friendly(r"C:\Apps\WeChat .exe", ""), "WeChat ");
    }
}

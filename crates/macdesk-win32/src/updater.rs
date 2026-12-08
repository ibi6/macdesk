use crate::winhttp::{http_download_to_file, http_get_with_headers};
use anyhow::Result;
use macdesk_core::state::UpdateStatus;
use serde::Deserialize;
use std::cmp::Ordering;
use std::path::PathBuf;

pub const GITHUB_REPO: &str = "ibi6/macdesk";
pub const GITHUB_URL: &str = "https://github.com/ibi6/macdesk";
pub const GITHUB_RELEASES_URL: &str = "https://github.com/ibi6/macdesk/releases";
pub const GITHUB_ISSUES_URL: &str = "https://github.com/ibi6/macdesk/issues";

#[derive(Debug, Deserialize)]
struct GhAsset {
    #[serde(default)]
    name: String,
    #[serde(default)]
    size: u64,
    #[serde(default)]
    browser_download_url: String,
}

#[derive(Debug, Deserialize)]
struct GhRelease {
    #[serde(default)]
    tag_name: String,
    #[serde(default)]
    body: String,
    #[serde(default)]
    html_url: String,
    #[serde(default)]
    assets: Vec<GhAsset>,
}

fn parse_semver(raw: &str) -> (u64, u64, u64, String) {
    let s = raw.trim().trim_start_matches(['v', 'V']);
    let (core, pre) = match s.split_once('-') {
        Some((c, p)) => (c, p.to_string()),
        None => (s, String::new()),
    };
    let mut parts = core.split('.');
    let major = parts.next().and_then(|x| x.parse::<u64>().ok()).unwrap_or(0);
    let minor = parts.next().and_then(|x| x.parse::<u64>().ok()).unwrap_or(0);
    let patch = parts.next().and_then(|x| x.parse::<u64>().ok()).unwrap_or(0);
    (major, minor, patch, pre)
}

/// Compares two SemVer strings (e.g. `"v2.1.0"` vs `"2.0.0"`). Stable > prerelease.
pub fn compare_versions(a: &str, b: &str) -> Ordering {
    let (ma, mia, pa, prea) = parse_semver(a);
    let (mb, mib, pb, preb) = parse_semver(b);
    (ma, mia, pa).cmp(&(mb, mib, pb)).then_with(|| {
        match (prea.is_empty(), preb.is_empty()) {
            (true, true) => Ordering::Equal,
            (true, false) => Ordering::Greater,
            (false, true) => Ordering::Less,
            (false, false) => prea.cmp(&preb),
        }
    })
}

pub fn apply_mirror(url: &str, mirror_prefix: &str) -> String {
    let p = mirror_prefix.trim();
    if p.is_empty() || (!p.starts_with("http://") && !p.starts_with("https://")) {
        return url.to_string();
    }
    let low = url.to_ascii_lowercase();
    if !low.starts_with("https://github.com/")
        && !low.starts_with("https://objects.githubusercontent.com/")
        && !low.starts_with("https://release-assets.githubusercontent.com/")
    {
        return url.to_string();
    }
    if p.ends_with('/') {
        format!("{p}{url}")
    } else {
        format!("{p}/{url}")
    }
}

fn pick_best_asset(assets: &[GhAsset]) -> Option<&GhAsset> {
    assets
        .iter()
        .filter(|a| !a.browser_download_url.is_empty())
        .min_by_key(|a| {
            let low = a.name.to_ascii_lowercase();
            if low.contains("rust") && low.ends_with(".exe") {
                0
            } else if (low.contains("setup") || low.contains("installer")) && low.ends_with(".exe") {
                1
            } else if low.ends_with(".exe") {
                2
            } else if low.ends_with(".zip") {
                3
            } else {
                4
            }
        })
}

/// Checks GitHub Releases (`ibi6/macdesk`) via native Windows `winhttp.dll` (obeys system proxy!).
pub fn check_github_update(current_version: &str, mirror_prefix: &str) -> UpdateStatus {
    let checked_at = chrono::Local::now().format("%H:%M:%S").to_string();
    let api_url = format!("https://api.github.com/repos/{GITHUB_REPO}/releases/latest");
    let headers = "Accept: application/vnd.github+json\r\n";

    let mut parsed_rel: Option<GhRelease> = None;
    let mut last_err = String::new();

    match http_get_with_headers(&api_url, headers, 9_000) {
        Ok(body) => match serde_json::from_str::<GhRelease>(&body) {
            Ok(rel) if !rel.tag_name.is_empty() => parsed_rel = Some(rel),
            Ok(_) => last_err = "GitHub 返回的发布信息不含版本号".into(),
            Err(e) => last_err = format!("解析发布信息失败: {e}"),
        },
        Err(e) => {
            last_err = e.to_string();
            // Fallback 1: direct github.com/releases/latest JSON (exempt from api.github.com 60/hr IP rate limit -> fixes HTTP 403!)
            // Fallback 2: mirrored URL when direct access is blocked
            let direct_web = format!("{GITHUB_URL}/releases/latest");
            let mut candidates = vec![direct_web.clone()];
            let mirrored = apply_mirror(&direct_web, mirror_prefix);
            if mirrored != direct_web {
                candidates.push(mirrored);
            }
            for url in candidates {
                if let Ok(body) = http_get_with_headers(&url, "Accept: application/json\r\n", 9_000) {
                    if let Ok(mut rel) = serde_json::from_str::<GhRelease>(&body) {
                        if !rel.tag_name.is_empty() {
                            if rel.assets.is_empty() {
                                let clean = rel.tag_name.trim().trim_start_matches(['v', 'V']);
                                let fname = format!("MacDesk-{clean}-x64-Portable.zip");
                                rel.assets.push(GhAsset {
                                    name: fname.clone(),
                                    size: 0,
                                    browser_download_url: format!(
                                        "{GITHUB_URL}/releases/download/{}/{fname}",
                                        rel.tag_name.trim()
                                    ),
                                });
                            }
                            if rel.html_url.is_empty() {
                                rel.html_url = format!("{GITHUB_URL}/releases/tag/{}", rel.tag_name.trim());
                            }
                            parsed_rel = Some(rel);
                            last_err.clear();
                            break;
                        }
                    }
                }
            }
        }
    }

    match parsed_rel {
        Some(rel) => {
            let latest = rel.tag_name.trim().trim_start_matches(['v', 'V']).to_string();
            let has_update = compare_versions(&latest, current_version) == Ordering::Greater;
            let best = pick_best_asset(&rel.assets);
            let notes_clean = rel
                .body
                .lines()
                .map(str::trim)
                .filter(|l| !l.is_empty())
                .take(4)
                .collect::<Vec<_>>()
                .join(" · ");
            let status_text = if has_update {
                format!("发现新版本 v{latest}（当前 v{current_version}）")
            } else {
                format!("已是最新版本 v{current_version}（GitHub 最新 v{latest}）")
            };
            UpdateStatus {
                checking: false,
                downloading: false,
                has_update,
                current_version: current_version.to_string(),
                latest_version: latest,
                release_notes: notes_clean,
                release_url: if rel.html_url.is_empty() {
                    GITHUB_RELEASES_URL.into()
                } else {
                    rel.html_url
                },
                asset_name: best.map(|a| a.name.clone()).unwrap_or_default(),
                asset_url: best.map(|a| a.browser_download_url.clone()).unwrap_or_default(),
                asset_size: best.map(|a| a.size).unwrap_or(0),
                downloaded_path: String::new(),
                checked_at,
                status_text,
                error: String::new(),
            }
        }
        None => UpdateStatus {
            checking: false,
            downloading: false,
            has_update: false,
            current_version: current_version.to_string(),
            latest_version: String::new(),
            release_notes: String::new(),
            release_url: GITHUB_RELEASES_URL.into(),
            asset_name: String::new(),
            asset_url: String::new(),
            asset_size: 0,
            downloaded_path: String::new(),
            checked_at,
            status_text: "检查更新失败".into(),
            error: last_err,
        },
    }
}

/// Downloads a GitHub release asset cleanly to `%APPDATA%\MacDesk-RS\updates\<name>`.
pub fn download_release_asset(
    asset_url: &str,
    asset_name: &str,
    mirror_prefix: &str,
) -> Result<PathBuf> {
    let dir = macdesk_core::config::ConfigStore::default_data_dir().join("updates");
    let safe_name = asset_name
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
        .collect::<String>();
    let fname = if safe_name.is_empty() {
        "MacDesk-Update.exe".to_string()
    } else {
        safe_name
    };
    let dest = dir.join(fname);
    let effective_url = apply_mirror(asset_url, mirror_prefix);
    http_download_to_file(&effective_url, &dest, "", 30_000)?;
    Ok(dest)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn semver_ordering_handles_v_prefix_and_prerelease() {
        assert_eq!(compare_versions("v2.1.0", "2.0.0"), Ordering::Greater);
        assert_eq!(compare_versions("2.0.0", "2.0.0-beta.1"), Ordering::Greater);
        assert_eq!(compare_versions("1.2.0", "2.0.0"), Ordering::Less);
        assert_eq!(compare_versions("v2.0.0", "2.0.0"), Ordering::Equal);
    }

    #[test]
    fn mirror_applies_only_to_github_urls() {
        assert_eq!(
            apply_mirror("https://github.com/ibi6/macdesk/releases/latest", "https://gh-proxy.com"),
            "https://gh-proxy.com/https://github.com/ibi6/macdesk/releases/latest"
        );
        assert_eq!(
            apply_mirror("https://example.com/file.exe", "https://gh-proxy.com"),
            "https://example.com/file.exe"
        );
    }
}

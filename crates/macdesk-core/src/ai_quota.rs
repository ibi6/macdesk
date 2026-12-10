use crate::config::AiQuotaConfig;
use serde::{Deserialize, Serialize};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::{Instant, SystemTime};

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct AiQuotaWindow {
    pub id: String,
    pub label: String,
    pub used_pct: f64,
    pub remaining_pct: f64,
    pub resets_at_ms: Option<i64>,
    pub expired: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct AiProviderQuota {
    pub id: String,
    pub label: String,
    pub source_kind: String, // claude | codex | antigravity | copilot | cursor | opencode | windsurf | omp | relay
    pub used_pct: Option<f64>,
    pub remaining_pct: Option<f64>,
    pub remaining_usd: Option<f64>,
    pub used_usd: Option<f64>,
    pub tokens_today: u64,
    pub model: String,
    pub plan_type: String,
    #[serde(default)]
    pub logged_in: bool,
    #[serde(default)]
    pub auth_label: String,
    pub status: String, // ok | low | empty | expired | error
    pub detail: String,
    pub windows: Vec<AiQuotaWindow>,
    pub recent_lines: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct AiQuotaSnapshot {
    pub has_data: bool,
    pub primary_is_low: bool,
    pub compact_text: String,
    pub primary_pct: Option<u8>,
    pub primary_badge: String,
    pub primary_subtitle: String,
    pub summary_line: String,
    pub providers: Vec<AiProviderQuota>,
    #[serde(default)]
    pub all_providers: Vec<AiProviderQuota>,
    pub updated_at_ms: i64,
}

const MAX_TAIL_BYTES: u64 = 256 * 1024;

fn tail_read_string(path: &Path, max_bytes: u64) -> Option<String> {
    let mut f = File::open(path).ok()?;
    let len = f.metadata().ok()?.len();
    let start = len.saturating_sub(max_bytes);
    if start > 0 {
        f.seek(SeekFrom::Start(start)).ok()?;
    }
    let mut buf = Vec::with_capacity((len - start).min(max_bytes) as usize);
    f.read_to_end(&mut buf).ok()?;
    let mut s = String::from_utf8_lossy(&buf).into_owned();
    if start > 0 {
        if let Some(nl) = s.find('\n') {
            s = s[nl + 1..].to_string();
        }
    }
    Some(s)
}

fn parse_ts_ms(v: Option<&serde_json::Value>) -> Option<i64> {
    let v = v?;
    if let Some(n) = v.as_f64() {
        if n > 1e12 {
            return Some(n.round() as i64);
        }
        if n > 1e9 {
            return Some((n * 1000.0).round() as i64);
        }
    }
    if let Some(s) = v.as_str() {
        if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(s) {
            return Some(dt.timestamp_millis());
        }
        if let Ok(n) = s.parse::<f64>() {
            if n > 1e12 {
                return Some(n.round() as i64);
            }
            if n > 1e9 {
                return Some((n * 1000.0).round() as i64);
            }
        }
    }
    None
}

fn parse_pct(v: Option<&serde_json::Value>) -> Option<f64> {
    let n = v?.as_f64()?;
    if !n.is_finite() || n < -0.5 || n > 100.5 {
        return None;
    }
    Some(n.clamp(0.0, 100.0))
}

/// Applies rate-limit window expiration: once `resets_at_ms <= now_ms`, the window has reset
/// back to 0% used / 100% remaining even if the CLI hasn't written a new session file yet!
fn apply_window_reset(
    used_pct: f64,
    remaining_pct: f64,
    resets_at_ms: Option<i64>,
    now_ms: i64,
) -> (f64, f64, bool) {
    let expired = resets_at_ms.is_some_and(|r| r <= now_ms);
    if expired {
        (0.0, 100.0, true)
    } else {
        (used_pct.clamp(0.0, 100.0), remaining_pct.clamp(0.0, 100.0), false)
    }
}

fn has_newly_expired_window(p: &AiProviderQuota, now_ms: i64) -> bool {
    p.windows
        .iter()
        .any(|w| !w.expired && w.resets_at_ms.is_some_and(|r| r <= now_ms))
}

fn format_reset_eta(resets_at_ms: Option<i64>, now_ms: i64, expired: bool) -> String {
    if expired {
        return "已重置".into();
    }
    let Some(r) = resets_at_ms else {
        return String::new();
    };
    let rem_s = ((r - now_ms) / 1000).max(0);
    if rem_s >= 86_400 {
        format!("{}天{}时后重置", rem_s / 86_400, (rem_s % 86_400) / 3600)
    } else if rem_s >= 3600 {
        format!("{}时{}分后重置", rem_s / 3600, (rem_s % 3600) / 60)
    } else if rem_s >= 60 {
        format!("{}分后重置", rem_s / 60)
    } else {
        "即将重置".into()
    }
}

fn format_window_detail(
    w: &AiQuotaWindow,
    short_tag: &str,
    show_used_pct: bool,
    now_ms: i64,
) -> String {
    let pct = if show_used_pct {
        w.used_pct
    } else {
        w.remaining_pct
    };
    let mode = if show_used_pct { "已用" } else { "剩余" };
    let eta = format_reset_eta(w.resets_at_ms, now_ms, w.expired);
    if eta.is_empty() {
        format!("{short_tag} {mode} {pct:.0}%")
    } else {
        format!("{short_tag} {mode} {pct:.0}% ({eta})")
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct FileStamp {
    path: PathBuf,
    mtime: Option<SystemTime>,
    len: u64,
}

fn stamp_of(path: &Path) -> Option<FileStamp> {
    let meta = fs::metadata(path).ok()?;
    Some(FileStamp {
        path: path.to_path_buf(),
        mtime: meta.modified().ok(),
        len: meta.len(),
    })
}

fn stamp_vec(paths: &[PathBuf]) -> Vec<Option<FileStamp>> {
    paths.iter().map(|p| stamp_of(p)).collect()
}

/// Stateful incremental AI quota collector with `(path, mtime, len)` gating and `refresh_sec` respect.
/// Achieves ZERO disk reads and ZERO JSON parses when local AI session/auth files haven't changed,
/// while STILL rolling expired 5h/7d windows back to 100% remaining automatically at reset time!
#[derive(Default)]
pub struct AiQuotaCollector {
    last_check: Option<Instant>,
    last_cfg_key: String,
    claude_stamps: Vec<Option<FileStamp>>,
    claude_cached: Option<AiProviderQuota>,
    codex_stamps: Vec<Option<FileStamp>>,
    codex_cached: Option<AiProviderQuota>,
    agy_stamps: Vec<Option<FileStamp>>,
    agy_cached: Option<AiProviderQuota>,
    extras_stamps: Vec<Option<FileStamp>>,
    extras_cached: Vec<AiProviderQuota>,
    last_snapshot: Option<AiQuotaSnapshot>,
}

impl AiQuotaCollector {
    pub fn collect_if_due(
        &mut self,
        cfg: &AiQuotaConfig,
        force: bool,
    ) -> Option<AiQuotaSnapshot> {
        if !cfg.enabled && !force {
            return None;
        }
        let min_interval = std::time::Duration::from_secs(cfg.refresh_sec.clamp(10, 600) as u64);
        let cfg_key = format!(
            "{}|{}|{}|{}|{}",
            cfg.source, cfg.status_file, cfg.codex_root, cfg.show_used_pct, cfg.low_threshold
        );
        let cfg_changed = cfg_key != self.last_cfg_key;
        if !force
            && !cfg_changed
            && self
                .last_check
                .is_some_and(|t| t.elapsed() < min_interval)
        {
            return None;
        }
        self.last_check = Some(Instant::now());
        self.last_cfg_key = cfg_key;

        let now_ms = chrono::Utc::now().timestamp_millis();
        let mut any_changed = cfg_changed || self.last_snapshot.is_none() || force;

        // 1. Claude Code (statusline + local login credentials + history, mtime+len gated)
        if cfg.source == "auto" || cfg.source == "claude-code" {
            let mut watch = Vec::with_capacity(5);
            if let Some(p) = first_existing_claude_path(cfg) {
                watch.push(p);
            }
            if let Some(home) = dirs::home_dir() {
                watch.push(home.join(".claude").join(".credentials.json"));
                watch.push(home.join(".claude.json"));
                watch.push(home.join(".claude").join("settings.json"));
                watch.push(home.join(".claude").join("history.jsonl"));
            }
            let cur_stamps = stamp_vec(&watch);
            let window_expired = self
                .claude_cached
                .as_ref()
                .is_some_and(|p| has_newly_expired_window(p, now_ms));
            if force || cfg_changed || window_expired || cur_stamps != self.claude_stamps {
                self.claude_stamps = cur_stamps;
                self.claude_cached = read_claude_source(cfg, now_ms);
                any_changed = true;
            }
        } else if self.claude_cached.take().is_some() {
            self.claude_stamps.clear();
            any_changed = true;
        }

        // 2. Codex CLI (newest rollout + ~/.codex/auth.json + config.toml, mtime+len gated)
        if cfg.source == "auto" || cfg.source == "codex" {
            let mut watch = Vec::with_capacity(4);
            if let Some(p) = find_newest_codex_file(cfg) {
                watch.push(p);
            }
            if let Some(codex_home) = resolve_codex_home(cfg) {
                watch.push(codex_home.join("auth.json"));
                watch.push(codex_home.join("config.toml"));
            }
            let cur_stamps = stamp_vec(&watch);
            let window_expired = self
                .codex_cached
                .as_ref()
                .is_some_and(|p| has_newly_expired_window(p, now_ms));
            if force || cfg_changed || window_expired || cur_stamps != self.codex_stamps {
                self.codex_stamps = cur_stamps;
                self.codex_cached = read_codex_source(cfg, now_ms);
                any_changed = true;
            }
        } else if self.codex_cached.take().is_some() {
            self.codex_stamps.clear();
            any_changed = true;
        }

        // 3. Antigravity / Gemini (live agy-bar quota-cache + usage-summary + oauth + history)
        //    + Additional Local Logged-In AI Tools (Copilot, OpenCode, Cursor, Windsurf, OMP)
        if cfg.source == "auto" {
            if let Some(home) = dirs::home_dir() {
                let agy_bar = home.join(".gemini").join("config").join("agy-bar");
                let agy_watch = vec![
                    agy_bar.join("quota-cache.json"),
                    agy_bar.join("usage-summary.json"),
                    home.join(".gemini").join("antigravity-cli").join("history.jsonl"),
                    home.join(".gemini").join("antigravity-cli").join("antigravity-oauth-token"),
                    home.join(".gemini").join("oauth_creds.json"),
                    home.join(".gemini").join("google_accounts.json"),
                ];
                let cur_agy = stamp_vec(&agy_watch);
                let agy_expired = self
                    .agy_cached
                    .as_ref()
                    .is_some_and(|p| has_newly_expired_window(p, now_ms));
                if force || cfg_changed || agy_expired || cur_agy != self.agy_stamps {
                    self.agy_stamps = cur_agy;
                    self.agy_cached = read_antigravity_source(cfg, now_ms);
                    any_changed = true;
                }

                let mut extra_watch = Vec::with_capacity(8);
                if let Some(local) = dirs::data_local_dir() {
                    extra_watch.push(local.join("github-copilot").join("apps.json"));
                    extra_watch.push(local.join("github-copilot").join("hosts.json"));
                }
                extra_watch.push(home.join(".config").join("github-copilot").join("apps.json"));
                extra_watch.push(home.join(".config").join("github-copilot").join("hosts.json"));
                extra_watch.push(home.join(".local").join("share").join("opencode").join("auth.json"));
                extra_watch.push(home.join(".local").join("share").join("opencode").join("opencode.db"));
                if let Some(roaming) = dirs::config_dir() {
                    extra_watch.push(
                        roaming
                            .join("Cursor")
                            .join("User")
                            .join("globalStorage")
                            .join("state.vscdb"),
                    );
                }
                extra_watch.push(home.join(".codeium").join("config.json"));
                extra_watch.push(home.join(".codeium").join("windsurf"));
                extra_watch.push(home.join(".omp"));

                let cur_extra = stamp_vec(&extra_watch);
                if force || cfg_changed || cur_extra != self.extras_stamps {
                    self.extras_stamps = cur_extra;
                    self.extras_cached = collect_extra_logged_in_tools();
                    any_changed = true;
                }
            }
        } else {
            if self.agy_cached.take().is_some() {
                self.agy_stamps.clear();
                any_changed = true;
            }
            if !self.extras_cached.is_empty() {
                self.extras_cached.clear();
                self.extras_stamps.clear();
                any_changed = true;
            }
        }

        if !any_changed {
            return None;
        }

        let mut providers = Vec::with_capacity(8);
        if let Some(p) = &self.claude_cached {
            providers.push(p.clone());
        }
        if let Some(p) = &self.codex_cached {
            providers.push(p.clone());
        }
        if let Some(p) = &self.agy_cached {
            providers.push(p.clone());
        }
        providers.extend(self.extras_cached.iter().cloned());

        let snap = build_ai_quota_snapshot(cfg, providers, now_ms);
        self.last_snapshot = Some(snap.clone());
        Some(snap)
    }
}

fn first_existing_claude_path(cfg: &AiQuotaConfig) -> Option<PathBuf> {
    let home = dirs::home_dir()?;
    let claude_dir = home.join(".claude");
    let mut candidates: Vec<PathBuf> = Vec::with_capacity(6);
    if !cfg.status_file.trim().is_empty() {
        candidates.push(PathBuf::from(cfg.status_file.trim()));
    }
    candidates.push(claude_dir.join("macdesk-statusline.json"));
    candidates.push(claude_dir.join("macdesk-status.json"));
    candidates.push(claude_dir.join("statusline.json"));
    candidates.push(claude_dir.join("status.json"));
    if let Some(roaming) = dirs::config_dir() {
        candidates.push(roaming.join("macdesk").join("claude-status.json"));
    }
    candidates.into_iter().find(|p| p.exists())
}

fn resolve_codex_home(cfg: &AiQuotaConfig) -> Option<PathBuf> {
    if !cfg.codex_root.trim().is_empty() {
        let p = PathBuf::from(cfg.codex_root.trim());
        if p.file_name().and_then(|s| s.to_str()) == Some("sessions") {
            return p.parent().map(Path::to_path_buf).or(Some(p));
        }
        return Some(p);
    }
    Some(dirs::home_dir()?.join(".codex"))
}

fn resolve_codex_sessions_root(cfg: &AiQuotaConfig) -> Option<PathBuf> {
    if !cfg.codex_root.trim().is_empty() {
        return Some(PathBuf::from(cfg.codex_root.trim()));
    }
    Some(dirs::home_dir()?.join(".codex").join("sessions"))
}

fn find_newest_codex_file(cfg: &AiQuotaConfig) -> Option<PathBuf> {
    let root = resolve_codex_sessions_root(cfg)?;
    if !root.exists() {
        return None;
    }
    find_recent_codex_files(&root, 1).into_iter().next()
}

fn collect_extra_logged_in_tools() -> Vec<AiProviderQuota> {
    let mut out = Vec::new();
    let Some(home) = dirs::home_dir() else {
        return out;
    };
    let local_app = dirs::data_local_dir();
    let roaming_app = dirs::config_dir();
    if let Some(p) = read_copilot_source_from(&home, local_app.as_deref()) {
        out.push(p);
    }
    if let Some(p) = read_opencode_source_from(&home) {
        out.push(p);
    }
    if let Some(p) = read_cursor_source_from(roaming_app.as_deref()) {
        out.push(p);
    }
    if let Some(p) = read_windsurf_source_from(&home) {
        out.push(p);
    }
    if let Some(p) = read_omp_source_from(&home) {
        out.push(p);
    }
    out
}

/// Auto-discovers and reads ALL real local AI tools installed & logged in on this PC:
/// 1) Claude Code (`~/.claude/macdesk-statusline.json`, `.credentials.json`, `~/.claude.json`, `settings.json`)
/// 2) Codex CLI (`~/.codex/auth.json`, `config.toml`, `sessions/YYYY/MM/DD/rollout-*.jsonl`)
/// 3) Antigravity / Gemini CLI (`~/.gemini/antigravity-cli`, `oauth_creds.json`, `google_accounts.json`)
/// 4) GitHub Copilot / OpenCode / Cursor / Windsurf / OMP local login presence
/// Strictly read-only metadata/presence: NEVER extracts, stores, logs, or transmits raw tokens or API keys!
pub fn collect_local_ai_quota(cfg: &AiQuotaConfig) -> AiQuotaSnapshot {
    let mut providers = Vec::new();
    let now_ms = chrono::Utc::now().timestamp_millis();

    if cfg.source == "auto" || cfg.source == "claude-code" {
        if let Some(p) = read_claude_source(cfg, now_ms) {
            providers.push(p);
        }
    }

    if cfg.source == "auto" || cfg.source == "codex" {
        if let Some(p) = read_codex_source(cfg, now_ms) {
            providers.push(p);
        }
    }

    if cfg.source == "auto" {
        if let Some(p) = read_antigravity_source(cfg, now_ms) {
            providers.push(p);
        }
        providers.extend(collect_extra_logged_in_tools());
    }

    build_ai_quota_snapshot(cfg, providers, now_ms)
}

fn provider_sort_rank(p: &AiProviderQuota) -> u8 {
    if !p.windows.is_empty() {
        return match p.source_kind.as_str() {
            "antigravity" => 0,
            "codex" => 1,
            "claude" => 2,
            _ => 3,
        };
    }
    if p.source_kind == "relay" {
        return if p.status == "error" { 6 } else { 4 };
    }
    if p.used_pct.is_some() || p.remaining_usd.is_some() {
        return 5;
    }
    if p.logged_in && !matches!(p.source_kind.as_str(), "omp" | "cursor" | "windsurf") {
        return 7;
    }
    8
}

/// Merges live API relay balance results with local auto-discovered AI providers and rebuilds the snapshot.
pub fn merge_ai_quota_providers(
    cfg: &AiQuotaConfig,
    mut local_providers: Vec<AiProviderQuota>,
    relay_providers: Vec<AiProviderQuota>,
) -> AiQuotaSnapshot {
    local_providers.retain(|p| p.source_kind != "relay");
    local_providers.extend(relay_providers);
    let now_ms = chrono::Utc::now().timestamp_millis();
    build_ai_quota_snapshot(cfg, local_providers, now_ms)
}

#[cfg(test)]
mod display_preferences_tests {
    use super::*;

    #[test]
    fn compact_quota_only_warns_for_its_displayed_source() {
        let mut cfg = AiQuotaConfig::default();
        cfg.primary_provider = "codex".into();
        let codex = AiProviderQuota {
            id: "codex".into(),
            label: "Codex".into(),
            source_kind: "codex".into(),
            used_pct: Some(0.0),
            remaining_pct: Some(100.0),
            ..Default::default()
        };
        let other = AiProviderQuota {
            id: "antigravity".into(),
            source_kind: "antigravity".into(),
            status: "low".into(),
            remaining_pct: Some(8.0),
            ..Default::default()
        };
        let providers = vec![codex, other];
        let full = build_ai_quota_snapshot(&cfg, providers.clone(), 0);
        assert_eq!(full.compact_text, "Codex 余100%");
        assert!(!full.primary_is_low);

        cfg.primary_provider = "antigravity".into();
        cfg.show_used_pct = true;
        assert!(build_ai_quota_snapshot(&cfg, providers, 0).primary_is_low);
    }

    #[test]
    fn custom_order_primary_and_visibility_survive_snapshot_rebuilds() {
        let codex = AiProviderQuota { id: "codex".into(), label: "Codex".into(), source_kind: "codex".into(), remaining_pct: Some(64.0), logged_in: true, ..Default::default() };
        let claude = AiProviderQuota { id: "claude".into(), label: "Claude".into(), source_kind: "claude".into(), windows: vec![AiQuotaWindow::default()], ..Default::default() };
        let mut cfg = AiQuotaConfig::default();
        cfg.provider_order = vec!["codex".into(), "claude".into()];
        let first = build_ai_quota_snapshot(&cfg, vec![claude, codex], 0);
        assert_eq!(first.providers[0].id, "codex");
        assert!(first.compact_text.starts_with("Codex"));
        cfg.hidden_providers = vec!["codex".into()];
        let hidden = build_ai_quota_snapshot(&cfg, first.all_providers, 0);
        assert_eq!(hidden.providers.len(), 1);
        assert_eq!(hidden.all_providers.len(), 2);
        cfg.hidden_providers.clear();
        cfg.primary_provider = "codex".into();
        cfg.compact_mode = "quota".into();
        let restored = build_ai_quota_snapshot(&cfg, hidden.all_providers, 0);
        assert_eq!(restored.compact_text, "Codex 余64%");
        cfg.compact_mode = "name".into();
        let named = build_ai_quota_snapshot(&cfg, restored.all_providers, 0);
        assert_eq!(named.compact_text, "Codex");
        cfg.hidden_providers = vec!["codex".into(), "claude".into()];
        let empty = build_ai_quota_snapshot(&cfg, named.all_providers, 0);
        assert!(empty.providers.is_empty());
        assert_eq!(empty.all_providers.len(), 2);
        assert_eq!(empty.compact_text, "AI 已隐藏");
    }

    #[test]
    fn old_configs_gain_display_and_typography_defaults_without_losing_content() {
        let cfg: crate::config::MacDeskConfig = serde_json::from_str(r#"{"widgets":{"items":[{"id":"memo","kind":"note","subtitle":"保留我的备忘录"}]}}"#).unwrap();
        assert!(cfg.ai_quota.provider_order.is_empty());
        assert_eq!(cfg.ai_quota.compact_mode, "full");
        assert_eq!(cfg.widgets.items[0].subtitle, "保留我的备忘录");
        assert_eq!(cfg.widgets.items[0].font_size, 14.0);
        let roundtrip: crate::config::MacDeskConfig = serde_json::from_str(&serde_json::to_string(&cfg).unwrap()).unwrap();
        assert_eq!(cfg, roundtrip);
    }
}

pub fn build_ai_quota_snapshot(
    cfg: &AiQuotaConfig,
    mut providers: Vec<AiProviderQuota>,
    now_ms: i64,
) -> AiQuotaSnapshot {
    providers.sort_by_key(provider_sort_rank);
    if !cfg.provider_order.is_empty() {
        providers.sort_by_key(|p| cfg.provider_order.iter().position(|id| id == &p.id).unwrap_or(usize::MAX));
    }
    let all_providers = providers.clone();
    providers.retain(|p| !cfg.hidden_providers.contains(&p.id));

    let has_data = !providers.is_empty();

    // Pick the richest live provider: real quota windows -> live relay balance -> logged-in tool -> first available
    let primary = providers.iter().find(|p| p.id == cfg.primary_provider)
        .or_else(|| (!cfg.provider_order.is_empty()).then(|| providers.first()).flatten())
        .or_else(|| providers
        .iter()
        .find(|p| !p.windows.is_empty())
        .or_else(|| {
            providers
                .iter()
                .find(|p| p.source_kind == "relay" && p.status != "error" && (p.remaining_usd.is_some() || p.used_pct.is_some()))
        })
        .or_else(|| providers.iter().find(|p| p.used_pct.is_some()))
        .or_else(|| providers.iter().find(|p| p.logged_in))
        .or_else(|| providers.first()));

    let primary_is_low = primary.is_some_and(|p| {
        if !p.windows.is_empty() {
            p.windows.iter().take(2).any(|w| {
                !w.expired && w.remaining_pct <= f64::from(cfg.low_threshold)
            })
        } else if p.source_kind == "relay" && p.remaining_usd.is_some() {
            p.status == "low"
        } else {
            p.remaining_pct
                .or_else(|| p.used_pct.map(|used| 100.0 - used))
                .is_some_and(|remaining| remaining <= f64::from(cfg.low_threshold))
        }
    });

    let (compact_text, primary_pct, primary_badge, primary_subtitle) = if let Some(p) = primary {
        let tag: String = if p.source_kind == "relay" {
            let short: String = p.label.chars().take(8).collect();
            if short.is_empty() {
                "中转".into()
            } else {
                short
            }
        } else {
            short_provider_tag(&p.source_kind).into()
        };
        let pct_prefix = if cfg.show_used_pct { "用" } else { "余" };

        let dual = if p.windows.len() >= 2 {
            let p1 = if cfg.show_used_pct {
                p.windows[0].used_pct
            } else {
                p.windows[0].remaining_pct
            };
            let p2 = if cfg.show_used_pct {
                p.windows[1].used_pct
            } else {
                p.windows[1].remaining_pct
            };
            if (p1 - p2).abs() < 0.5 {
                Some(format!("{pct_prefix}{p1:.0}%"))
            } else {
                Some(format!("{pct_prefix}{p1:.0}%/{p2:.0}%"))
            }
        } else {
            None
        };

        let main_pct = if cfg.show_used_pct {
            p.used_pct.map(|u| u.round().clamp(0.0, 100.0) as u8)
        } else {
            p.remaining_pct
                .or_else(|| p.used_pct.map(|u| 100.0 - u))
                .map(|r| r.round().clamp(0.0, 100.0) as u8)
        };

        let compact = if cfg.compact_mode == "name" {
            p.label.clone()
        } else if cfg.compact_mode == "quota" {
            if let Some(d) = &dual { format!("{tag} {d}") }
            else if let Some(pct) = main_pct { format!("{tag} {pct_prefix}{pct}%") }
            else if let Some(rem) = p.remaining_usd {
                format!("{tag} {}{rem:.1}", if p.plan_type == "CNY" { "¥" } else { "$" })
            } else { format!("{tag} —") }
        } else if let Some(d) = &dual {
            format!("{tag} {d}")
        } else if p.source_kind == "relay" {
            if let Some(rem) = p.remaining_usd {
                let sym = if p.plan_type == "CNY" { "¥" } else { "$" };
                format!("{tag} {sym}{rem:.1}")
            } else if let Some(pct) = main_pct {
                format!("{tag} {pct_prefix}{pct}%")
            } else {
                format!("{tag} 在线")
            }
        } else if let Some(pct) = main_pct {
            if let Some(cost) = p.used_usd {
                format!("{tag} {pct_prefix}{pct}% ${cost:.1}")
            } else {
                format!("{tag} {pct_prefix}{pct}%")
            }
        } else if p.logged_in {
            format!("{tag} 已登录")
        } else if p.tokens_today > 0 {
            format!("{tag} {}K", p.tokens_today / 1000)
        } else {
            format!("{tag} 在线")
        };

        let badge = if let Some(d) = dual {
            d
        } else if let Some(rem) = p.remaining_usd {
            let sym = if p.plan_type == "CNY" { "¥" } else { "$" };
            format!("{sym}{rem:.2}")
        } else if let Some(cost) = p.used_usd {
            format!("${cost:.2}")
        } else if !p.plan_type.is_empty() {
            p.plan_type.clone()
        } else if p.logged_in {
            "已登录".into()
        } else {
            p.source_kind.to_uppercase()
        };

        let subtitle = if !p.model.is_empty() {
            format!("{} | {}", p.label, shorten_model(&p.model))
        } else {
            p.label.clone()
        };
        (compact, main_pct, badge, subtitle)
    } else {
        (
            if all_providers.is_empty() { "AI 未发现" } else { "AI 已隐藏" }.into(),
            None,
            "LOCAL".into(),
            if all_providers.is_empty() { "未检测到本机已登录 AI" } else { "可在 AI 显示与排序中恢复来源" }.into(),
        )
    };

    let summary_line = if providers.is_empty() {
        "未检测到本机 Claude / Codex / Antigravity / Copilot / 中转站".into()
    } else {
        providers
            .iter()
            .take(3)
            .map(|p| format!("{}: {}", p.label, p.detail))
            .collect::<Vec<_>>()
            .join(" | ")
    };

    AiQuotaSnapshot {
        has_data,
        primary_is_low,
        compact_text,
        primary_pct,
        primary_badge,
        primary_subtitle,
        summary_line,
        providers,
        all_providers,
        updated_at_ms: now_ms,
    }
}

fn short_provider_tag(kind: &str) -> &'static str {
    match kind {
        "claude" => "Claude",
        "codex" => "Codex",
        "antigravity" => "AGY",
        "copilot" => "Copilot",
        "cursor" => "Cursor",
        "opencode" => "OpenCode",
        "windsurf" => "Windsurf",
        "omp" => "OMP",
        _ => "AI",
    }
}

fn shorten_model(m: &str) -> String {
    let s = m.rsplit('/').next().unwrap_or(m);
    if s.chars().count() > 22 {
        format!("{}...", s.chars().take(19).collect::<String>())
    } else {
        s.to_string()
    }
}

/// Passively checks local Claude Code login files without EVER reading or returning secret tokens.
fn inspect_claude_login(home: &Path, now_ms: i64) -> (bool, String, String, String) {
    let mut logged_in = false;
    let mut auth_label = String::new();
    let mut plan_hint = String::new();
    let mut model_hint = String::new();

    // 1. ~/.claude/.credentials.json (non-secret subscriptionType / expiresAt only)
    let creds = home.join(".claude").join(".credentials.json");
    if let Ok(raw) = fs::read_to_string(&creds) {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
            if let Some(oauth) = val.get("claudeAiOauth").and_then(|v| v.as_object()) {
                let not_expired = oauth
                    .get("expiresAt")
                    .and_then(|v| parse_ts_ms(Some(v)))
                    .is_none_or(|exp| exp > now_ms);
                logged_in = true;
                if let Some(sub) = oauth.get("subscriptionType").and_then(|v| v.as_str()) {
                    let up = sub.trim().to_ascii_uppercase();
                    if !up.is_empty() {
                        plan_hint = up;
                    }
                }
                auth_label = if not_expired {
                    if plan_hint.is_empty() {
                        "本机已登录 (OAuth)".into()
                    } else {
                        format!("本机已登录 ({plan_hint})")
                    }
                } else {
                    "本机凭据待刷新".into()
                };
            }
        }
    }

    // 2. ~/.claude.json (`oauthAccount` object presence only)
    if !logged_in {
        let state_file = home.join(".claude.json");
        if let Ok(raw) = fs::read_to_string(&state_file) {
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
                if val.get("oauthAccount").is_some_and(|v| v.is_object()) {
                    logged_in = true;
                    auth_label = "本机已登录 (Claude 账号)".into();
                }
            }
        }
    }

    // 3. ~/.claude/settings.json (non-secret model hint ONLY — do NOT treat a custom local/3rd-party
    //    ANTHROPIC_BASE_URL relay as an official Claude.ai login!)
    let settings = home.join(".claude").join("settings.json");
    if let Ok(raw) = fs::read_to_string(&settings) {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
            if let Some(m) = val.get("model").and_then(|v| v.as_str()) {
                if !m.trim().is_empty() {
                    model_hint = m.trim().to_string();
                }
            }
        }
    }

    (logged_in, auth_label, plan_hint, model_hint)
}

fn file_age_secs(path: &Path, now_ms: i64) -> Option<i64> {
    let mt = fs::metadata(path).ok()?.modified().ok()?;
    let m_ms = mt.duration_since(SystemTime::UNIX_EPOCH).ok()?.as_millis() as i64;
    Some(((now_ms - m_ms) / 1000).max(0))
}

fn read_claude_source(cfg: &AiQuotaConfig, now_ms: i64) -> Option<AiProviderQuota> {
    let home = dirs::home_dir()?;
    read_claude_source_from(&home, dirs::config_dir().as_deref(), cfg, now_ms)
}

fn read_claude_source_from(
    home: &Path,
    roaming_cfg: Option<&Path>,
    cfg: &AiQuotaConfig,
    now_ms: i64,
) -> Option<AiProviderQuota> {
    let claude_dir = home.join(".claude");
    let (login_detected, login_label, login_plan, login_model) = inspect_claude_login(home, now_ms);

    let mut candidates: Vec<PathBuf> = Vec::new();
    if !cfg.status_file.trim().is_empty() {
        candidates.push(PathBuf::from(cfg.status_file.trim()));
    }
    candidates.push(claude_dir.join("macdesk-statusline.json"));
    candidates.push(claude_dir.join("macdesk-status.json"));
    candidates.push(claude_dir.join("statusline.json"));
    candidates.push(claude_dir.join("status.json"));
    if let Some(roaming) = roaming_cfg {
        candidates.push(roaming.join("macdesk").join("claude-status.json"));
    }

    for path in candidates {
        let Ok(raw) = fs::read_to_string(&path) else {
            continue;
        };
        let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) else {
            continue;
        };
        if !val.is_object() {
            continue;
        }

        let mut windows = Vec::new();
        if let Some(rl) = val.get("rate_limits").and_then(|v| v.as_object()) {
            for (k, label) in [
                ("five_hour", "5 小时窗口"),
                ("seven_day", "7 天窗口"),
                ("seven_day_sonnet", "Sonnet 7 天"),
                ("seven_day_opus", "Opus 7 天"),
            ] {
                if let Some(entry) = rl.get(k) {
                    let rem = parse_pct(entry.get("remaining_percentage"));
                    let used = parse_pct(
                        entry
                            .get("used_percentage")
                            .or_else(|| entry.get("used_percent")),
                    )
                    .or_else(|| {
                        entry
                            .get("utilization")
                            .and_then(|u| u.as_f64())
                            .map(|x| if x <= 1.0 { x * 100.0 } else { x })
                    });
                    let (raw_u, raw_r) = match (used, rem) {
                        (Some(u), Some(r)) => (u, r),
                        (Some(u), None) => (u, (100.0 - u).clamp(0.0, 100.0)),
                        (None, Some(r)) => ((100.0 - r).clamp(0.0, 100.0), r),
                        (None, None) => continue,
                    };
                    let resets_at_ms =
                        parse_ts_ms(entry.get("resets_at").or_else(|| entry.get("resetsAt")));
                    let (used_pct, remaining_pct, expired) =
                        apply_window_reset(raw_u, raw_r, resets_at_ms, now_ms);
                    windows.push(AiQuotaWindow {
                        id: k.into(),
                        label: label.into(),
                        used_pct,
                        remaining_pct,
                        resets_at_ms,
                        expired,
                    });
                }
            }
        }

        let ctx_used = parse_pct(val.pointer("/context_window/used_percentage"))
            .or_else(|| parse_pct(val.get("used_pct")));
        let total_in = val
            .pointer("/context_window/total_input_tokens")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        let total_out = val
            .pointer("/context_window/total_output_tokens")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        let cost_usd = val
            .pointer("/cost/total_cost_usd")
            .and_then(|v| v.as_f64())
            .or_else(|| val.get("cost_usd").and_then(|v| v.as_f64()));
        let model = val
            .pointer("/model/display_name")
            .and_then(|v| v.as_str())
            .or_else(|| val.pointer("/model/id").and_then(|v| v.as_str()))
            .map(str::to_string)
            .filter(|s| !s.is_empty())
            .or_else(|| (!login_model.is_empty()).then_some(login_model.clone()))
            .unwrap_or_else(|| "Claude Code".into());
        let session_name = val
            .get("session_name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let cache_hit = val
            .pointer("/prompt_cache/hit_ratio")
            .and_then(|v| v.as_f64());

        // Guard against stale statusline files (e.g. a 3-day-old non-Claude relay session when the
        // user is NOT logged into official Claude): skip files older than 12h that carry no rate_limits!
        let stale_no_quota = windows.is_empty()
            && !login_detected
            && file_age_secs(&path, now_ms).is_some_and(|age| age > 12 * 3600);
        if stale_no_quota {
            continue;
        }

        // Only treat real rate-limit windows as account quota (NEVER confuse context window % with account quota!)
        let (used_pct, remaining_pct) = if let Some(w) = windows.first() {
            (Some(w.used_pct), Some(w.remaining_pct))
        } else {
            (None, None)
        };

        let is_low = windows
            .iter()
            .any(|w| !w.expired && w.remaining_pct <= cfg.low_threshold as f64);

        let mut parts = Vec::new();
        if let Some(w) = windows.first() {
            parts.push(format_window_detail(w, "5h", cfg.show_used_pct, now_ms));
            if let Some(w2) = windows.get(1) {
                parts.push(format_window_detail(w2, "7d", cfg.show_used_pct, now_ms));
            }
        } else if let Some(u) = ctx_used {
            parts.push(format!("本轮上下文 {:.0}%", u));
        }
        if let Some(c) = cost_usd {
            parts.push(format!("费用 ${c:.2}"));
        }
        if let Some(hr) = cache_hit {
            parts.push(format!("缓存 {:.0}%", hr * 100.0));
        }
        let detail = if parts.is_empty() {
            if !login_label.is_empty() {
                login_label.clone()
            } else {
                "本地会话已连接".into()
            }
        } else {
            parts.join(" | ")
        };

        let mut recent_lines = Vec::new();
        if !session_name.is_empty() {
            recent_lines.push(format!("会话: {session_name}"));
        }
        recent_lines.push(format!("模型: {}", shorten_model(&model)));
        recent_lines.push(detail.clone());

        let plan_type = val
            .get("effort")
            .and_then(|e| e.get("level"))
            .and_then(|s| s.as_str())
            .map(|s| s.to_uppercase())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| login_plan.clone());

        let official_session = login_detected || !windows.is_empty();
        let label = if official_session {
            "Claude Code".into()
        } else {
            "Claude Code (中转)".into()
        };

        return Some(AiProviderQuota {
            id: "claude-code".into(),
            label,
            source_kind: "claude".into(),
            used_pct,
            remaining_pct,
            remaining_usd: None,
            used_usd: cost_usd,
            tokens_today: total_in + total_out,
            model,
            plan_type,
            logged_in: official_session,
            auth_label: if !login_label.is_empty() {
                login_label
            } else if official_session {
                "本地会话已连接".into()
            } else {
                "中转会话".into()
            },
            status: if is_low { "low".into() } else { "ok".into() },
            detail,
            windows,
            recent_lines,
        });
    }

    // Fallback: auto-detected logged-in Claude Code even with ZERO manual statusline setup!
    if login_detected {
        let hist = claude_dir.join("history.jsonl");
        let recent_count = tail_read_string(&hist, 16 * 1024)
            .map(|s| s.lines().filter(|l| !l.trim().is_empty()).count())
            .unwrap_or(0);
        let detail = if recent_count > 0 {
            format!("{login_label} | 最近 {recent_count} 条对话 | 可配 statusline 同步 5h/7d 额度")
        } else {
            format!("{login_label} | 免登录直连，配置 statusline 可读实时额度")
        };
        return Some(AiProviderQuota {
            id: "claude-code".into(),
            label: "Claude Code".into(),
            source_kind: "claude".into(),
            used_pct: None,
            remaining_pct: None,
            remaining_usd: None,
            used_usd: None,
            tokens_today: 0,
            model: if login_model.is_empty() {
                "Claude Code".into()
            } else {
                login_model
            },
            plan_type: if login_plan.is_empty() {
                "已登录".into()
            } else {
                login_plan
            },
            logged_in: true,
            auth_label: login_label,
            status: "ok".into(),
            detail: detail.clone(),
            windows: Vec::new(),
            recent_lines: vec![detail],
        });
    }

    None
}

/// Passively inspects `~/.codex/auth.json` and `~/.codex/config.toml` strictly for login status & model name.
/// NEVER reads, stores, or exposes any OAuth token or API key string!
fn inspect_codex_login(codex_home: &Path) -> (bool, String, String, String) {
    let mut logged_in = false;
    let mut auth_label = String::new();
    let mut plan_hint = String::new();
    let mut model_hint = String::new();

    let auth_path = codex_home.join("auth.json");
    if let Ok(raw) = fs::read_to_string(&auth_path) {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
            let mode = val
                .get("auth_mode")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase();
            let has_tokens = val
                .get("tokens")
                .and_then(|v| v.as_object())
                .is_some_and(|o| !o.is_empty());
            let has_api_key = val
                .get("OPENAI_API_KEY")
                .and_then(|v| v.as_str())
                .is_some_and(|s| !s.trim().is_empty());
            if has_tokens || mode == "chatgpt" {
                logged_in = true;
                auth_label = "本机已登录 (ChatGPT)".into();
                plan_hint = "CHATGPT".into();
            } else if has_api_key || mode == "apikey" || mode == "api_key" {
                logged_in = true;
                auth_label = "本机已登录 (API Key)".into();
                plan_hint = "API".into();
            }
        }
    }

    let config_toml = codex_home.join("config.toml");
    if let Ok(raw) = fs::read_to_string(&config_toml) {
        for line in raw.lines() {
            let t = line.trim();
            if t.starts_with('[') {
                break; // only inspect top-level keys
            }
            if let Some(rest) = t.strip_prefix("model") {
                let rest = rest.trim_start();
                if let Some(val_part) = rest.strip_prefix('=') {
                    let cleaned = val_part
                        .split('#')
                        .next()
                        .unwrap_or("")
                        .trim()
                        .trim_matches('"')
                        .trim_matches('\'');
                    if !cleaned.is_empty() {
                        model_hint = cleaned.to_string();
                        break;
                    }
                }
            }
        }
    }

    (logged_in, auth_label, plan_hint, model_hint)
}

/// Traverses `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` (descending) and tail-reads the last 256KB
/// to extract live Codex rate limits (`primary` 5h + `secondary` 7d), plan type, & tokens,
/// automatically rolling expired windows back to 0% used / 100% remaining and auto-detecting `~/.codex/auth.json`!
fn read_codex_source(cfg: &AiQuotaConfig, now_ms: i64) -> Option<AiProviderQuota> {
    let codex_home = resolve_codex_home(cfg)?;
    let sessions_root = resolve_codex_sessions_root(cfg)?;
    read_codex_source_from(&codex_home, &sessions_root, cfg, now_ms)
}

fn read_codex_source_from(
    codex_home: &Path,
    sessions_root: &Path,
    cfg: &AiQuotaConfig,
    now_ms: i64,
) -> Option<AiProviderQuota> {
    let (login_detected, login_label, login_plan, config_model) = inspect_codex_login(codex_home);

    let mut total_tokens: u64 = 0;
    let mut ctx_used: Option<f64> = None;
    let mut model = String::new();
    let mut plan_type = String::new();
    let mut windows: Vec<AiQuotaWindow> = Vec::new();
    let mut recent_lines: Vec<String> = Vec::new();

    if sessions_root.exists() {
        let candidates = find_recent_codex_files(sessions_root, 6);
        for file_path in candidates {
            let Some(tail) = tail_read_string(&file_path, MAX_TAIL_BYTES) else {
                continue;
            };
            let mut file_tokens: u64 = 0;
            let mut file_ctx: Option<f64> = None;
            let mut file_model = String::new();
            let mut file_plan = String::new();
            let mut file_windows: Vec<AiQuotaWindow> = Vec::new();
            let mut file_recent: Vec<String> = Vec::new();

            for line in tail.lines().rev() {
                let trimmed = line.trim();
                if trimmed.is_empty() || !trimmed.starts_with('{') {
                    continue;
                }
                let Ok(v) = serde_json::from_str::<serde_json::Value>(trimmed) else {
                    continue;
                };
                let payload = v.get("payload").unwrap_or(&v);

                if file_model.is_empty() {
                    if let Some(m) = payload
                        .get("model")
                        .or_else(|| payload.pointer("/info/model"))
                        .and_then(|x| x.as_str())
                    {
                        file_model = m.to_string();
                    }
                }

                if file_recent.len() < 4 {
                    if let Some(msg) = payload.get("message").and_then(|x| x.as_str()) {
                        let s: String = msg.lines().next().unwrap_or("").chars().take(72).collect();
                        if !s.is_empty() {
                            file_recent.push(s);
                        }
                    }
                }

                if let Some(t) = payload
                    .pointer("/info/total_token_usage/total_tokens")
                    .and_then(|x| x.as_u64())
                {
                    file_tokens = file_tokens.max(t);
                }

                if file_ctx.is_none() {
                    if let (Some(win_sz), Some(last_tok)) = (
                        payload
                            .pointer("/info/model_context_window")
                            .and_then(|x| x.as_f64()),
                        payload
                            .pointer("/info/last_token_usage/total_tokens")
                            .and_then(|x| x.as_f64()),
                    ) {
                        if win_sz > 0.0 {
                            file_ctx = Some(((last_tok / win_sz) * 100.0).clamp(0.0, 100.0));
                        }
                    }
                }

                if file_windows.is_empty() {
                    if let Some(rl) = payload.get("rate_limits").and_then(|x| x.as_object()) {
                        if let Some(pt) = rl.get("plan_type").and_then(|x| x.as_str()) {
                            file_plan = pt.to_uppercase();
                        }
                        for (id, default_label) in
                            [("primary", "5 小时窗口"), ("secondary", "7 天窗口")]
                        {
                            if let Some(wobj) = rl.get(id) {
                                let used = parse_pct(
                                    wobj.get("used_percent")
                                        .or_else(|| wobj.get("usedPercent")),
                                );
                                let rem = parse_pct(
                                    wobj.get("remaining_percent")
                                        .or_else(|| wobj.get("remainingPercent")),
                                );
                                let (raw_u, raw_r) = match (used, rem) {
                                    (Some(u), _) => (u, (100.0 - u).clamp(0.0, 100.0)),
                                    (None, Some(r)) => ((100.0 - r).clamp(0.0, 100.0), r),
                                    _ => continue,
                                };
                                let mins = wobj
                                    .get("window_minutes")
                                    .and_then(|x| x.as_u64())
                                    .unwrap_or(0);
                                let label = match mins {
                                    300 => "5 小时窗口".into(),
                                    10080 => "7 天窗口".into(),
                                    1440 => "24 小时窗口".into(),
                                    _ => default_label.into(),
                                };
                                let resets_at_ms = parse_ts_ms(
                                    wobj.get("resets_at").or_else(|| wobj.get("resetsAt")),
                                );
                                let (used_pct, remaining_pct, expired) =
                                    apply_window_reset(raw_u, raw_r, resets_at_ms, now_ms);
                                file_windows.push(AiQuotaWindow {
                                    id: id.into(),
                                    label,
                                    used_pct,
                                    remaining_pct,
                                    resets_at_ms,
                                    expired,
                                });
                            }
                        }
                    }
                }

                if !file_windows.is_empty() && file_tokens > 0 {
                    break;
                }
            }

            // Preserve newest session's token/model metadata even if rate_limits lives in the 2nd newest file
            if total_tokens == 0 && file_tokens > 0 {
                total_tokens = file_tokens;
            }
            if ctx_used.is_none() && file_ctx.is_some() {
                ctx_used = file_ctx;
            }
            if model.is_empty() && !file_model.is_empty() {
                model = file_model;
            }
            if recent_lines.is_empty() && !file_recent.is_empty() {
                recent_lines = file_recent;
            }
            if !file_windows.is_empty() {
                windows = file_windows;
                if !file_plan.is_empty() {
                    plan_type = file_plan;
                }
                break;
            }
        }
    }

    if windows.is_empty() && total_tokens == 0 && !login_detected {
        return None;
    }

    if model.is_empty() {
        model = if !config_model.is_empty() {
            config_model
        } else {
            "Codex".into()
        };
    }
    if plan_type.is_empty() {
        plan_type = login_plan;
    }

    // CRITICAL: NEVER mislabel session context window % (`ctx_used`) as account quota %!
    let (used_pct, remaining_pct) = if let Some(w) = windows.first() {
        (Some(w.used_pct), Some(w.remaining_pct))
    } else {
        (None, None)
    };

    let is_low = windows
        .iter()
        .any(|w| !w.expired && w.remaining_pct <= cfg.low_threshold as f64);

    let detail = if windows.len() >= 2 {
        format!(
            "{} | {}",
            format_window_detail(&windows[0], "5h", cfg.show_used_pct, now_ms),
            format_window_detail(&windows[1], "7d", cfg.show_used_pct, now_ms),
        )
    } else if let Some(w) = windows.first() {
        let short = if w.id == "primary" { "5h" } else { &w.label };
        let base = format_window_detail(w, short, cfg.show_used_pct, now_ms);
        if total_tokens > 0 {
            format!("{base} | {}K tok", total_tokens / 1000)
        } else {
            base
        }
    } else if let Some(ctx) = ctx_used {
        let auth_prefix = if !login_label.is_empty() {
            format!("{login_label} | ")
        } else {
            String::new()
        };
        format!(
            "{auth_prefix}本轮上下文 {:.0}% | {}K tok (暂无账号额度快照)",
            ctx,
            total_tokens / 1000
        )
    } else if total_tokens > 0 {
        let auth_prefix = if !login_label.is_empty() {
            format!("{login_label} | ")
        } else {
            String::new()
        };
        format!("{auth_prefix}本轮会话 {}K tokens", total_tokens / 1000)
    } else {
        format!("{login_label} | 发起一次对话后同步 5h/7d 实时额度")
    };

    if recent_lines.is_empty() {
        recent_lines.push(detail.clone());
    }

    Some(AiProviderQuota {
        id: "codex".into(),
        label: "Codex CLI".into(),
        source_kind: "codex".into(),
        used_pct,
        remaining_pct,
        remaining_usd: None,
        used_usd: None,
        tokens_today: total_tokens,
        model,
        plan_type,
        logged_in: login_detected || !windows.is_empty(),
        auth_label: if !login_label.is_empty() {
            login_label
        } else {
            "本地会话已连接".into()
        },
        status: if is_low { "low".into() } else { "ok".into() },
        detail,
        windows,
        recent_lines,
    })
}

/// Fast descending YYYY/MM/DD traversal for Codex `rollout-*.jsonl` files (never walks full history!).
fn find_recent_codex_files(root: &Path, limit: usize) -> Vec<PathBuf> {
    let mut files: Vec<(std::time::SystemTime, PathBuf)> = Vec::new();
    let Ok(entries) = fs::read_dir(root) else {
        return Vec::new();
    };
    let mut years = Vec::new();
    for e in entries.flatten() {
        let p = e.path();
        let name = e.file_name().to_string_lossy().into_owned();
        if p.is_file() && name.ends_with(".jsonl") {
            if let Ok(mt) = e.metadata().and_then(|m| m.modified()) {
                files.push((mt, p));
            }
        } else if p.is_dir() && name.len() == 4 && name.chars().all(|c| c.is_ascii_digit()) {
            years.push((name, p));
        }
    }
    years.sort_by(|a, b| b.0.cmp(&a.0));

    let mut visited_days = 0usize;
    'outer: for (_, ydir) in years {
        let mut months: Vec<(String, PathBuf)> = fs::read_dir(&ydir)
            .ok()
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|e| {
                let p = e.path();
                let n = e.file_name().to_string_lossy().into_owned();
                if p.is_dir() && n.len() == 2 && n.chars().all(|c| c.is_ascii_digit()) {
                    Some((n, p))
                } else {
                    None
                }
            })
            .collect();
        months.sort_by(|a, b| b.0.cmp(&a.0));
        for (_, mdir) in months {
            let mut days: Vec<(String, PathBuf)> = fs::read_dir(&mdir)
                .ok()
                .into_iter()
                .flatten()
                .flatten()
                .filter_map(|e| {
                    let p = e.path();
                    let n = e.file_name().to_string_lossy().into_owned();
                    if p.is_dir() && n.len() == 2 && n.chars().all(|c| c.is_ascii_digit()) {
                        Some((n, p))
                    } else {
                        None
                    }
                })
                .collect();
            days.sort_by(|a, b| b.0.cmp(&a.0));
            for (_, ddir) in days {
                visited_days += 1;
                if let Ok(rd) = fs::read_dir(&ddir) {
                    for e in rd.flatten() {
                        let p = e.path();
                        if p.extension().and_then(|s| s.to_str()) == Some("jsonl") {
                            if let Ok(mt) = e.metadata().and_then(|m| m.modified()) {
                                files.push((mt, p));
                            }
                        }
                    }
                }
                if visited_days >= 6 {
                    break 'outer;
                }
            }
        }
    }

    files.sort_by(|a, b| b.0.cmp(&a.0));
    files.into_iter().take(limit).map(|(_, p)| p).collect()
}

fn read_antigravity_source(cfg: &AiQuotaConfig, now_ms: i64) -> Option<AiProviderQuota> {
    let home = dirs::home_dir()?;
    read_antigravity_source_from(&home, cfg, now_ms)
}

fn parse_agy_bucket(
    id: &str,
    label: &str,
    obj: &serde_json::Value,
    now_ms: i64,
) -> Option<AiQuotaWindow> {
    if obj.get("disabled").and_then(|v| v.as_bool()) == Some(true) {
        return None;
    }
    let frac = obj
        .get("remaining_fraction")
        .or_else(|| obj.get("remaining"))
        .and_then(|v| v.as_f64())
        .filter(|n| n.is_finite())?;
    let raw_r = (frac.clamp(0.0, 1.0)) * 100.0;
    let raw_u = (100.0 - raw_r).clamp(0.0, 100.0);

    // Go zero-epoch ("1970-01-01T00:00:00Z", <= 86_400_000 ms) is an unused sentinel, NOT expired!
    let resets_at_ms = parse_ts_ms(obj.get("reset_ts").or_else(|| obj.get("reset_time")))
        .filter(|&ts| ts > 86_400_000);
    let (used_pct, remaining_pct, expired) = apply_window_reset(raw_u, raw_r, resets_at_ms, now_ms);

    Some(AiQuotaWindow {
        id: id.into(),
        label: label.into(),
        used_pct,
        remaining_pct,
        resets_at_ms,
        expired,
    })
}

fn read_antigravity_source_from(
    home: &Path,
    cfg: &AiQuotaConfig,
    now_ms: i64,
) -> Option<AiProviderQuota> {
    let gemini_dir = home.join(".gemini");
    let agy_dir = gemini_dir.join("antigravity-cli");
    let agy_bar_dir = gemini_dir.join("config").join("agy-bar");

    // Pure existence + non-zero length check ONLY (never read token files!)
    let has_agy_oauth =
        fs::metadata(agy_dir.join("antigravity-oauth-token")).is_ok_and(|m| m.len() > 0);
    let has_gemini_oauth = fs::metadata(gemini_dir.join("oauth_creds.json"))
        .is_ok_and(|m| m.len() > 0)
        || fs::metadata(gemini_dir.join("google_accounts.json")).is_ok_and(|m| m.len() > 0);
    let logged_in = has_agy_oauth || has_gemini_oauth;

    if !agy_dir.exists() && !agy_bar_dir.exists() && !logged_in {
        return None;
    }

    // 1. Live passive quota cache (`~/.gemini/config/agy-bar/quota-cache.json`)
    let mut windows: Vec<AiQuotaWindow> = Vec::new();
    let mut extra_3p_note = String::new();
    let mut active_model = String::new();
    let mut tokens_today: u64 = 0;
    let mut cost_today: Option<f64> = None;

    let quota_cache = agy_bar_dir.join("quota-cache.json");
    if let Ok(raw) = fs::read_to_string(&quota_cache) {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
            let buckets = val.get("buckets").and_then(|v| v.as_object()).or_else(|| {
                let key = val.get("accountKey").and_then(|k| k.as_str())?;
                val.get("accounts")?.get(key)?.get("buckets")?.as_object()
            });
            if let Some(bmap) = buckets {
                let g5 = bmap
                    .get("gemini-5h")
                    .and_then(|v| parse_agy_bucket("gemini-5h", "Gemini 5h", v, now_ms));
                let gw = bmap
                    .get("gemini-weekly")
                    .and_then(|v| parse_agy_bucket("gemini-weekly", "Gemini 7d", v, now_ms));
                let p5 = bmap
                    .get("3p-5h")
                    .and_then(|v| parse_agy_bucket("3p-5h", "3P 5h", v, now_ms));
                let pw = bmap
                    .get("3p-weekly")
                    .and_then(|v| parse_agy_bucket("3p-weekly", "3P 7d", v, now_ms));

                if let Some(w) = g5 {
                    windows.push(w);
                }
                if let Some(w) = gw {
                    windows.push(w);
                }
                // Check 3P (Claude/third-party) quota bucket summary
                if let Some(ref w3w) = pw {
                    if !w3w.expired && w3w.remaining_pct < 0.5 {
                        extra_3p_note = format!(
                            "3P 7d 已耗尽 ({})",
                            format_reset_eta(w3w.resets_at_ms, now_ms, w3w.expired)
                        );
                    } else if let Some(ref w3_5) = p5 {
                        extra_3p_note = format_window_detail(w3_5, "3P 5h", cfg.show_used_pct, now_ms);
                    }
                } else if let Some(ref w3_5) = p5 {
                    extra_3p_note = format_window_detail(w3_5, "3P 5h", cfg.show_used_pct, now_ms);
                }
                if windows.is_empty() {
                    if let Some(w) = p5 {
                        windows.push(w);
                    }
                    if let Some(w) = pw {
                        windows.push(w);
                    }
                }
            }
        }
    }

    // 2. Latest active AGY session metadata (`model` + fallback `quota`)
    let sessions_dir = agy_bar_dir.join("sessions");
    if let Ok(rd) = fs::read_dir(&sessions_dir) {
        let newest = rd
            .flatten()
            .filter_map(|e| {
                let p = e.path();
                if p.extension().and_then(|s| s.to_str()) == Some("json") {
                    let mt = e.metadata().ok()?.modified().ok()?;
                    Some((mt, p))
                } else {
                    None
                }
            })
            .max_by_key(|(mt, _)| *mt);
        if let Some((_, p)) = newest {
            if let Ok(raw) = fs::read_to_string(&p) {
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) {
                    if let Some(m) = v.get("model").and_then(|x| x.as_str()) {
                        if !m.trim().is_empty() {
                            active_model = m.trim().to_string();
                        }
                    }
                    if windows.is_empty() {
                        if let Some(qmap) = v.get("quota").and_then(|x| x.as_object()) {
                            for (id, lbl) in [("gemini-5h", "Gemini 5h"), ("gemini-weekly", "Gemini 7d")] {
                                if let Some(b) = qmap.get(id) {
                                    if let Some(w) = parse_agy_bucket(id, lbl, b, now_ms) {
                                        windows.push(w);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // 3. Today's token/cost summary (`~/.gemini/config/agy-bar/usage-summary.json`)
    let summary_path = agy_bar_dir.join("usage-summary.json");
    if let Ok(raw) = fs::read_to_string(&summary_path) {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) {
            let today_str = chrono::Local::now().format("%Y-%m-%d").to_string();
            let same_day = v
                .get("date")
                .and_then(|d| d.as_str())
                .is_none_or(|d| d == today_str);
            if same_day {
                tokens_today = v.get("todayTokens").and_then(|x| x.as_u64()).unwrap_or(0);
                cost_today = v.get("todayCostUsd").and_then(|x| x.as_f64());
            }
        }
    }

    let hist = agy_dir.join("history.jsonl");
    let mut recent_lines = Vec::new();
    let mut count = 0usize;
    if let Some(tail) = tail_read_string(&hist, 32 * 1024) {
        for line in tail.lines().rev() {
            if !line.trim().is_empty() {
                count += 1;
                if recent_lines.len() < 3 {
                    if let Ok(v) = serde_json::from_str::<serde_json::Value>(line) {
                        if let Some(t) = v
                            .get("prompt")
                            .or_else(|| v.get("display"))
                            .or_else(|| v.get("text"))
                            .and_then(|x| x.as_str())
                        {
                            let s: String =
                                t.lines().next().unwrap_or("").chars().take(60).collect();
                            if !s.is_empty() {
                                recent_lines.push(s);
                            }
                        }
                    }
                }
            }
        }
    }

    let auth_label = if has_agy_oauth {
        "本机已登录 (Antigravity OAuth)".to_string()
    } else if has_gemini_oauth {
        "本机已登录 (Google OAuth)".to_string()
    } else {
        "本机 CLI 已就绪".to_string()
    };

    let (used_pct, remaining_pct) = if let Some(w) = windows.first() {
        (Some(w.used_pct), Some(w.remaining_pct))
    } else {
        (None, None)
    };
    let is_low = windows
        .iter()
        .any(|w| !w.expired && w.remaining_pct <= cfg.low_threshold as f64);

    let detail = if !windows.is_empty() {
        let mut parts = Vec::new();
        parts.push(format_window_detail(&windows[0], "5h", cfg.show_used_pct, now_ms));
        if let Some(w2) = windows.get(1) {
            parts.push(format_window_detail(w2, "7d", cfg.show_used_pct, now_ms));
        }
        if !extra_3p_note.is_empty() {
            parts.push(extra_3p_note);
        }
        parts.join(" | ")
    } else if count > 0 {
        format!("{auth_label} | 最近 {count} 条对话记录")
    } else {
        auth_label.clone()
    };

    Some(AiProviderQuota {
        id: "antigravity".into(),
        label: if agy_dir.exists() || agy_bar_dir.exists() {
            "Antigravity".into()
        } else {
            "Gemini CLI".into()
        },
        source_kind: "antigravity".into(),
        used_pct,
        remaining_pct,
        remaining_usd: None,
        used_usd: cost_today,
        tokens_today,
        model: if active_model.is_empty() {
            "Gemini / AGY".into()
        } else {
            active_model
        },
        plan_type: if logged_in || !windows.is_empty() {
            "已登录".into()
        } else {
            "LOCAL".into()
        },
        logged_in: logged_in || !windows.is_empty(),
        auth_label,
        status: if is_low { "low".into() } else { "ok".into() },
        detail,
        windows,
        recent_lines,
    })
}

/// Passively detects logged-in GitHub Copilot via standard local config files
/// (reads non-secret `user` display name only; NEVER reads `oauth_token`!).
fn read_copilot_source_from(home: &Path, local_appdata: Option<&Path>) -> Option<AiProviderQuota> {
    let mut candidates = Vec::with_capacity(4);
    if let Some(local) = local_appdata {
        candidates.push(local.join("github-copilot").join("apps.json"));
        candidates.push(local.join("github-copilot").join("hosts.json"));
    }
    candidates.push(home.join(".config").join("github-copilot").join("apps.json"));
    candidates.push(home.join(".config").join("github-copilot").join("hosts.json"));

    for p in candidates {
        let Ok(raw) = fs::read_to_string(&p) else {
            continue;
        };
        let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) else {
            continue;
        };
        let Some(obj) = val.as_object() else {
            continue;
        };
        if obj.is_empty() {
            continue;
        }
        let user = obj
            .values()
            .find_map(|entry| entry.get("user").and_then(|u| u.as_str()))
            .unwrap_or("")
            .trim()
            .to_string();
        let auth_label = if user.is_empty() {
            "本机已登录 (GitHub)".into()
        } else {
            format!("本机已登录 (@{user})")
        };
        let detail = format!("{auth_label} | IDE / CLI 凭据就绪");
        return Some(AiProviderQuota {
            id: "copilot".into(),
            label: "GitHub Copilot".into(),
            source_kind: "copilot".into(),
            used_pct: None,
            remaining_pct: None,
            remaining_usd: None,
            used_usd: None,
            tokens_today: 0,
            model: "Copilot".into(),
            plan_type: "已登录".into(),
            logged_in: true,
            auth_label,
            status: "ok".into(),
            detail: detail.clone(),
            windows: Vec::new(),
            recent_lines: vec![detail],
        });
    }
    None
}

fn read_opencode_source_from(home: &Path) -> Option<AiProviderQuota> {
    let oc_dir = home.join(".local").join("share").join("opencode");
    let has_auth = fs::metadata(oc_dir.join("auth.json")).is_ok_and(|m| m.len() > 2);
    let has_db = fs::metadata(oc_dir.join("opencode.db")).is_ok_and(|m| m.len() > 0);
    if !has_auth && !has_db {
        return None;
    }
    let auth_label: String = if has_auth {
        "本机已登录 (OpenCode Auth)".into()
    } else {
        "本机已就绪 (本地会话库)".into()
    };
    Some(AiProviderQuota {
        id: "opencode".into(),
        label: "OpenCode".into(),
        source_kind: "opencode".into(),
        used_pct: None,
        remaining_pct: None,
        remaining_usd: None,
        used_usd: None,
        tokens_today: 0,
        model: "OpenCode CLI".into(),
        plan_type: if has_auth { "已登录".into() } else { "CLI".into() },
        logged_in: has_auth,
        auth_label: auth_label.clone(),
        status: "ok".into(),
        detail: auth_label.clone(),
        windows: Vec::new(),
        recent_lines: vec![auth_label],
    })
}

fn read_cursor_source_from(roaming_appdata: Option<&Path>) -> Option<AiProviderQuota> {
    let db = roaming_appdata?
        .join("Cursor")
        .join("User")
        .join("globalStorage")
        .join("state.vscdb");
    if !fs::metadata(&db).is_ok_and(|m| m.len() > 0) {
        return None;
    }
    let detail = "本机已检测到 Cursor IDE 本地配置".to_string();
    Some(AiProviderQuota {
        id: "cursor".into(),
        label: "Cursor".into(),
        source_kind: "cursor".into(),
        used_pct: None,
        remaining_pct: None,
        remaining_usd: None,
        used_usd: None,
        tokens_today: 0,
        model: "Cursor IDE".into(),
        plan_type: "IDE".into(),
        logged_in: true,
        auth_label: "本机已就绪".into(),
        status: "ok".into(),
        detail: detail.clone(),
        windows: Vec::new(),
        recent_lines: vec![detail],
    })
}

fn read_windsurf_source_from(home: &Path) -> Option<AiProviderQuota> {
    let codeium = home.join(".codeium");
    if !codeium.join("windsurf").exists() && !codeium.join("config.json").exists() {
        return None;
    }
    let detail = "本机已检测到 Windsurf / Codeium 本地配置".to_string();
    Some(AiProviderQuota {
        id: "windsurf".into(),
        label: "Windsurf".into(),
        source_kind: "windsurf".into(),
        used_pct: None,
        remaining_pct: None,
        remaining_usd: None,
        used_usd: None,
        tokens_today: 0,
        model: "Windsurf".into(),
        plan_type: "IDE".into(),
        logged_in: true,
        auth_label: "本机已就绪".into(),
        status: "ok".into(),
        detail: detail.clone(),
        windows: Vec::new(),
        recent_lines: vec![detail],
    })
}

fn read_omp_source_from(home: &Path) -> Option<AiProviderQuota> {
    let omp_dir = home.join(".omp");
    if !omp_dir.exists() {
        return None;
    }
    Some(AiProviderQuota {
        id: "omp".into(),
        label: "OMP CLI".into(),
        source_kind: "omp".into(),
        used_pct: None,
        remaining_pct: None,
        remaining_usd: None,
        used_usd: None,
        tokens_today: 0,
        model: "OMP Agent".into(),
        plan_type: "CLI".into(),
        logged_in: true,
        auth_label: "原生通道已就绪".into(),
        status: "ok".into(),
        detail: "OMP 原生 CLI 通道已就绪".into(),
        windows: Vec::new(),
        recent_lines: vec!["OMP 原生 CLI 执行通道已就绪，随时接收指令".into()],
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_test_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "macdesk-ai-test-{tag}-{}",
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        let _ = fs::create_dir_all(&dir);
        dir
    }

    #[test]
    fn parses_real_claude_and_codex_layouts() {
        let cfg = AiQuotaConfig::default();
        let snap = collect_local_ai_quota(&cfg);
        let _ = snap.compact_text;
    }

    #[test]
    fn expired_codex_window_resets_stale_3pct_to_100pct_remaining() {
        let root = temp_test_dir("codex-reset");
        let sessions = root.join("sessions").join("2026").join("12").join("09");
        fs::create_dir_all(&sessions).unwrap();
        fs::write(
            root.join("auth.json"),
            r#"{"auth_mode":"chatgpt","tokens":{"placeholder":true}}"#,
        )
        .unwrap();

        let now_ms = 1_796_800_000_000i64;
        let past_reset_sec = (now_ms - 3_600_000) / 1000; // 1 hour ago -> ALREADY RESET!
        let future_reset_sec = (now_ms + 86_400_000 * 3) / 1000; // 3 days left
        let line = format!(
            r#"{{"payload":{{"model":"gpt-5-codex","info":{{"total_token_usage":{{"total_tokens":12000}}}},"rate_limits":{{"plan_type":"plus","primary":{{"used_percent":3,"window_minutes":300,"resets_at":{past_reset_sec}}},"secondary":{{"used_percent":3,"window_minutes":10080,"resets_at":{future_reset_sec}}}}}}}}}"#
        );
        fs::write(sessions.join("rollout-001.jsonl"), line).unwrap();

        let cfg = AiQuotaConfig::default(); // show_used_pct = false (remaining %)
        let p = read_codex_source_from(&root, &root.join("sessions"), &cfg, now_ms)
            .expect("codex provider");
        assert!(p.logged_in);
        assert_eq!(p.windows.len(), 2);
        // Primary 5h window expired -> MUST reset from stale 3% used to 0% used / 100% remaining!
        assert!(p.windows[0].expired);
        assert_eq!(p.windows[0].used_pct, 0.0);
        assert_eq!(p.windows[0].remaining_pct, 100.0);
        assert_eq!(p.used_pct, Some(0.0));
        assert_eq!(p.remaining_pct, Some(100.0));
        // Secondary 7d window still active -> remains 97% remaining
        assert!(!p.windows[1].expired);
        assert_eq!(p.windows[1].remaining_pct, 97.0);
        assert!(p.detail.contains("5h 剩余 100% (已重置)"));
        assert!(p.detail.contains("7d 剩余 97%"));

        let snap = build_ai_quota_snapshot(&cfg, vec![p], now_ms);
        assert_eq!(snap.compact_text, "Codex 余100%/97%");
        assert_eq!(snap.primary_pct, Some(100));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn codex_context_usage_never_masquerades_as_account_quota() {
        let root = temp_test_dir("codex-ctx");
        let sessions = root.join("sessions").join("2026").join("12").join("09");
        fs::create_dir_all(&sessions).unwrap();
        fs::write(
            root.join("auth.json"),
            r#"{"auth_mode":"chatgpt","tokens":{"placeholder":true}}"#,
        )
        .unwrap();
        // Rollout with ONLY context usage (6K / 200K = 3%) and NO rate_limits block
        let line = r#"{"payload":{"model":"gpt-5-codex","info":{"model_context_window":200000,"last_token_usage":{"total_tokens":6000},"total_token_usage":{"total_tokens":6000}}}}"#;
        fs::write(sessions.join("rollout-002.jsonl"), line).unwrap();

        let cfg = AiQuotaConfig::default();
        let p = read_codex_source_from(&root, &root.join("sessions"), &cfg, 1_796_800_000_000)
            .expect("codex provider");
        assert!(p.logged_in);
        assert!(p.windows.is_empty());
        assert_eq!(p.used_pct, None);
        assert_eq!(p.remaining_pct, None);
        assert!(p.detail.contains("本轮上下文 3%"));

        let snap = build_ai_quota_snapshot(&cfg, vec![p], 1_796_800_000_000);
        assert_eq!(snap.compact_text, "Codex 已登录");
        assert_eq!(snap.primary_pct, None);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn detects_logged_in_codex_and_claude_without_sessions_or_statusline() {
        let home = temp_test_dir("auto-login");
        let codex_home = home.join(".codex");
        let claude_dir = home.join(".claude");
        fs::create_dir_all(&codex_home).unwrap();
        fs::create_dir_all(&claude_dir).unwrap();

        fs::write(
            codex_home.join("auth.json"),
            r#"{"auth_mode":"chatgpt","tokens":{"ok":true}}"#,
        )
        .unwrap();
        fs::write(codex_home.join("config.toml"), "model = \"gpt-5.3-codex\"\n").unwrap();
        fs::write(
            claude_dir.join(".credentials.json"),
            r#"{"claudeAiOauth":{"subscriptionType":"max","expiresAt":1899999999000}}"#,
        )
        .unwrap();

        let now_ms = 1_796_800_000_000i64;
        let cfg = AiQuotaConfig::default();

        let codex = read_codex_source_from(&codex_home, &codex_home.join("sessions"), &cfg, now_ms)
            .expect("auto-detected logged-in codex");
        assert!(codex.logged_in);
        assert_eq!(codex.model, "gpt-5.3-codex");
        assert!(codex.auth_label.contains("ChatGPT"));

        let claude = read_claude_source_from(&home, None, &cfg, now_ms)
            .expect("auto-detected logged-in claude");
        assert!(claude.logged_in);
        assert_eq!(claude.plan_type, "MAX");
        assert!(claude.auth_label.contains("MAX"));

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn parses_agy_quota_cache_and_resets_expired_buckets() {
        let home = temp_test_dir("agy-quota");
        let agy_bar = home.join(".gemini").join("config").join("agy-bar");
        fs::create_dir_all(&agy_bar).unwrap();
        let now_ms = 1_796_800_000_000i64;
        let past_ts = now_ms - 600_000;
        let future_ts = now_ms + 86_400_000 * 3;
        let cache = format!(
            r#"{{"version":2,"buckets":{{"gemini-5h":{{"remaining_fraction":0.86,"reset_ts":{past_ts}}},"gemini-weekly":{{"remaining_fraction":0.63,"reset_ts":{future_ts}}},"3p-weekly":{{"remaining_fraction":0,"reset_ts":{future_ts}}}}}}}"#
        );
        fs::write(agy_bar.join("quota-cache.json"), cache).unwrap();

        let cfg = AiQuotaConfig::default();
        let agy = read_antigravity_source_from(&home, &cfg, now_ms).expect("agy provider");
        assert!(agy.logged_in);
        assert_eq!(agy.windows.len(), 2);
        // Expired 5h bucket auto-resets to 100% remaining
        assert!(agy.windows[0].expired);
        assert_eq!(agy.windows[0].remaining_pct, 100.0);
        // Weekly bucket stays 63% remaining
        assert!((agy.windows[1].remaining_pct - 63.0).abs() < 0.1);
        assert!(agy.detail.contains("3P 7d 已耗尽"));

        let snap = build_ai_quota_snapshot(&cfg, vec![agy], now_ms);
        assert_eq!(snap.compact_text, "AGY 余100%/63%");

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn ignores_claude_custom_base_url_without_official_login() {
        let home = temp_test_dir("claude-no-login");
        let claude_dir = home.join(".claude");
        fs::create_dir_all(&claude_dir).unwrap();
        // Custom localhost relay in settings.json does NOT count as official Claude.ai login!
        fs::write(
            claude_dir.join("settings.json"),
            r#"{"env":{"ANTHROPIC_BASE_URL":"http://127.0.0.1:8080","ANTHROPIC_AUTH_TOKEN":"x"}}"#,
        )
        .unwrap();

        let cfg = AiQuotaConfig::default();
        assert!(read_claude_source_from(&home, None, &cfg, 1_796_800_000_000).is_none());

        let _ = fs::remove_dir_all(&home);
    }
}

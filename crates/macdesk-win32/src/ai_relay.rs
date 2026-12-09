use crate::winhttp::http_get_with_headers;
use chrono::{Datelike, Local};
use macdesk_core::ai_quota::AiProviderQuota;
use macdesk_core::config::AiRelayConfig;
use serde_json::Value;
use std::fs;

const RELAY_TIMEOUT_MS: i32 = 7_500;

/// Normalizes a user-supplied relay base URL by trimming whitespace, trailing slashes,
/// and any trailing `/v1` or `/v1beta` suffix so billing endpoints compose cleanly.
pub fn normalize_relay_origin(raw: &str) -> String {
    let mut s = raw.trim().trim_end_matches('/').to_string();
    if !s.starts_with("http://") && !s.starts_with("https://") {
        if !s.is_empty() {
            s = format!("https://{s}");
        }
    }
    for suffix in ["/v1/chat/completions", "/v1/messages", "/v1", "/api/v1"] {
        if s.to_ascii_lowercase().ends_with(suffix) {
            let keep = s.len() - suffix.len();
            s.truncate(keep);
            s = s.trim_end_matches('/').to_string();
            break;
        }
    }
    s
}

/// Extracts clean host display label (e.g. `api.deepseek.com`) without exposing paths or credentials.
pub fn relay_host_label(raw: &str) -> String {
    let s = normalize_relay_origin(raw);
    let after_scheme = s
        .strip_prefix("https://")
        .or_else(|| s.strip_prefix("http://"))
        .unwrap_or(&s);
    after_scheme
        .split('/')
        .next()
        .unwrap_or(after_scheme)
        .to_string()
}

fn is_localhost_url(url: &str) -> bool {
    let host = relay_host_label(url).to_ascii_lowercase();
    host.starts_with("127.0.0.1")
        || host.starts_with("localhost")
        || host.starts_with("[::1]")
        || host.starts_with("0.0.0.0")
}

/// Queries live balance/quota for a user-configured AI API relay or official API platform.
/// Automatically supports:
/// - DeepSeek (`/user/balance`)
/// - SiliconFlow 硅基流动 (`/v1/user/info`)
/// - Moonshot / Kimi (`/v1/users/me/balance`)
/// - OpenRouter (`/api/v1/key` & `/api/v1/credits`)
/// - Universal One-API / New-API / Veloera / Sub2API / OpenAI-compatible relays
///   (`/v1/dashboard/billing/subscription` + `/usage`, and `/api/usage/token`)
pub fn query_relay_quota(
    relay: &AiRelayConfig,
    show_used_pct: bool,
    low_threshold: u8,
) -> AiProviderQuota {
    let origin = normalize_relay_origin(&relay.base_url);
    let host = relay_host_label(&origin);
    let label = if relay.name.trim().is_empty() {
        if host.is_empty() {
            "API 中转站".into()
        } else {
            host.clone()
        }
    } else {
        relay.name.trim().to_string()
    };

    if origin.is_empty() || relay.api_key.trim().is_empty() {
        return relay_error_provider(relay, &label, &host, "未配置接口地址或 API Key");
    }

    let auth_hdr = format!(
        "Authorization: Bearer {}\r\nAccept: application/json\r\n",
        relay.api_key.trim()
    );
    let host_low = host.to_ascii_lowercase();

    // 1. DeepSeek Official
    if host_low.contains("deepseek.com") {
        let url = format!("{origin}/user/balance");
        if let Ok(body) = http_get_with_headers(&url, &auth_hdr, RELAY_TIMEOUT_MS) {
            if let Some(p) = parse_deepseek_balance(&body, relay, &label, &host) {
                return p;
            }
        }
    }

    // 2. SiliconFlow (硅基流动)
    if host_low.contains("siliconflow.") {
        let url = format!("{origin}/v1/user/info");
        if let Ok(body) = http_get_with_headers(&url, &auth_hdr, RELAY_TIMEOUT_MS) {
            if let Some(p) = parse_siliconflow_info(&body, relay, &label, &host) {
                return p;
            }
        }
    }

    // 3. Moonshot / Kimi
    if host_low.contains("moonshot.") {
        let url = format!("{origin}/v1/users/me/balance");
        if let Ok(body) = http_get_with_headers(&url, &auth_hdr, RELAY_TIMEOUT_MS) {
            if let Some(p) = parse_moonshot_balance(&body, relay, &label, &host) {
                return p;
            }
        }
    }

    // 4. OpenRouter
    if host_low.contains("openrouter.ai") {
        let key_url = format!("{origin}/api/v1/key");
        if let Ok(body) = http_get_with_headers(&key_url, &auth_hdr, RELAY_TIMEOUT_MS) {
            if let Some(p) =
                parse_openrouter_key(&body, relay, &label, &host, show_used_pct, low_threshold)
            {
                return p;
            }
        }
        let cred_url = format!("{origin}/api/v1/credits");
        if let Ok(body) = http_get_with_headers(&cred_url, &auth_hdr, RELAY_TIMEOUT_MS) {
            if let Some(p) =
                parse_openrouter_credits(&body, relay, &label, &host, show_used_pct, low_threshold)
            {
                return p;
            }
        }
    }

    // 5. Universal One-API / New-API / OpenAI-compatible billing endpoints
    let sub_url = format!("{origin}/v1/dashboard/billing/subscription");
    let mut last_err = String::new();
    match http_get_with_headers(&sub_url, &auth_hdr, RELAY_TIMEOUT_MS) {
        Ok(sub_body) => {
            let now = Local::now();
            let start_date = format!("{:04}-{:02}-01", now.year(), now.month());
            let tomorrow = (now + chrono::Duration::days(1)).format("%Y-%m-%d");
            let usage_url = format!(
                "{origin}/v1/dashboard/billing/usage?start_date={start_date}&end_date={tomorrow}"
            );
            let usage_body = http_get_with_headers(&usage_url, &auth_hdr, RELAY_TIMEOUT_MS).ok();
            if let Some(p) = parse_oneapi_billing(
                &sub_body,
                usage_body.as_deref(),
                relay,
                &label,
                &host,
                show_used_pct,
                low_threshold,
            ) {
                return p;
            }
        }
        Err(e) => {
            last_err = e.to_string();
        }
    }

    // 6. Newer New-API / Veloera / Sub2API token balance endpoint (`/api/usage/token`)
    let tok_url = format!("{origin}/api/usage/token");
    match http_get_with_headers(&tok_url, &auth_hdr, RELAY_TIMEOUT_MS) {
        Ok(body) => {
            if let Some(p) =
                parse_newapi_token_usage(&body, relay, &label, &host, show_used_pct, low_threshold)
            {
                return p;
            }
        }
        Err(e) if last_err.is_empty() => {
            last_err = e.to_string();
        }
        _ => {}
    }

    // 7. Generic DeepSeek/Moonshot-style fallback for custom mirrors
    if !host_low.contains("deepseek.com") {
        let bal_url = format!("{origin}/user/balance");
        if let Ok(body) = http_get_with_headers(&bal_url, &auth_hdr, RELAY_TIMEOUT_MS) {
            if let Some(p) = parse_deepseek_balance(&body, relay, &label, &host) {
                return p;
            }
        }
    }

    let reason = if last_err.contains("401") || last_err.contains("403") {
        "鉴权失败或该中转站未开启 Key 查余额接口"
    } else if last_err.contains("404") {
        "该中转站未暴露标准余额查询端点"
    } else if last_err.is_empty() {
        "未能解析中转站返回格式"
    } else {
        "连接超时或网络不可达"
    };
    relay_error_provider(relay, &label, &host, reason)
}

fn relay_error_provider(
    relay: &AiRelayConfig,
    label: &str,
    host: &str,
    reason: &str,
) -> AiProviderQuota {
    AiProviderQuota {
        id: format!("relay:{}", relay.id),
        label: label.to_string(),
        source_kind: "relay".into(),
        used_pct: None,
        remaining_pct: None,
        remaining_usd: None,
        used_usd: None,
        tokens_today: 0,
        model: host.to_string(),
        plan_type: "中转站".into(),
        logged_in: false,
        auth_label: "查询失败".into(),
        status: "error".into(),
        detail: reason.to_string(),
        windows: Vec::new(),
        recent_lines: vec![reason.to_string()],
    }
}

fn json_f64(v: Option<&Value>) -> Option<f64> {
    let v = v?;
    v.as_f64()
        .or_else(|| v.as_str().and_then(|s| s.trim().parse::<f64>().ok()))
        .filter(|n| n.is_finite())
}

fn currency_sym(code: &str) -> &'static str {
    match code.trim().to_ascii_uppercase().as_str() {
        "CNY" | "RMB" => "¥",
        "EUR" => "€",
        _ => "$",
    }
}

pub fn parse_deepseek_balance(
    body: &str,
    relay: &AiRelayConfig,
    label: &str,
    host: &str,
) -> Option<AiProviderQuota> {
    let v: Value = serde_json::from_str(body).ok()?;
    let infos = v.get("balance_infos")?.as_array()?;
    let first = infos.first()?;
    let total = json_f64(first.get("total_balance"))?;
    let granted = json_f64(first.get("granted_balance")).unwrap_or(0.0);
    let topped = json_f64(first.get("topped_up_balance")).unwrap_or(0.0);
    let curr = first
        .get("currency")
        .and_then(|x| x.as_str())
        .unwrap_or("CNY");
    let sym = currency_sym(curr);
    let is_avail = v
        .get("is_available")
        .and_then(|x| x.as_bool())
        .unwrap_or(total > 0.0);
    let detail = if granted > 0.0 || topped > 0.0 {
        format!("余额 {sym}{total:.2} | 充值 {sym}{topped:.2} | 赠金 {sym}{granted:.2}")
    } else {
        format!("可用余额 {sym}{total:.2}")
    };
    Some(AiProviderQuota {
        id: format!("relay:{}", relay.id),
        label: label.to_string(),
        source_kind: "relay".into(),
        used_pct: None,
        remaining_pct: None,
        remaining_usd: Some(total),
        used_usd: None,
        tokens_today: 0,
        model: host.to_string(),
        plan_type: curr.to_uppercase(),
        logged_in: true,
        auth_label: "余额已同步".into(),
        status: if !is_avail || total <= 1.0 {
            "low".into()
        } else {
            "ok".into()
        },
        detail: detail.clone(),
        windows: Vec::new(),
        recent_lines: vec![detail],
    })
}

pub fn parse_siliconflow_info(
    body: &str,
    relay: &AiRelayConfig,
    label: &str,
    host: &str,
) -> Option<AiProviderQuota> {
    let v: Value = serde_json::from_str(body).ok()?;
    let data = v.get("data").unwrap_or(&v);
    let total = json_f64(data.get("totalBalance")).or_else(|| json_f64(data.get("balance")))?;
    let charge = json_f64(data.get("chargeBalance")).unwrap_or(0.0);
    let gift = json_f64(data.get("balance")).unwrap_or(0.0);
    let detail = format!("总余额 ¥{total:.2} | 充值 ¥{charge:.2} | 赠金 ¥{gift:.2}");
    Some(AiProviderQuota {
        id: format!("relay:{}", relay.id),
        label: label.to_string(),
        source_kind: "relay".into(),
        used_pct: None,
        remaining_pct: None,
        remaining_usd: Some(total),
        used_usd: None,
        tokens_today: 0,
        model: host.to_string(),
        plan_type: "CNY".into(),
        logged_in: true,
        auth_label: "余额已同步".into(),
        status: if total <= 1.0 { "low".into() } else { "ok".into() },
        detail: detail.clone(),
        windows: Vec::new(),
        recent_lines: vec![detail],
    })
}

pub fn parse_moonshot_balance(
    body: &str,
    relay: &AiRelayConfig,
    label: &str,
    host: &str,
) -> Option<AiProviderQuota> {
    let v: Value = serde_json::from_str(body).ok()?;
    let data = v.get("data").unwrap_or(&v);
    let avail = json_f64(data.get("available_balance"))?;
    let cash = json_f64(data.get("cash_balance")).unwrap_or(0.0);
    let voucher = json_f64(data.get("voucher_balance")).unwrap_or(0.0);
    let sym = if host.ends_with(".ai") { "$" } else { "¥" };
    let curr = if host.ends_with(".ai") { "USD" } else { "CNY" };
    let detail = format!("可用余额 {sym}{avail:.2} | 现金 {sym}{cash:.2} | 代金券 {sym}{voucher:.2}");
    Some(AiProviderQuota {
        id: format!("relay:{}", relay.id),
        label: label.to_string(),
        source_kind: "relay".into(),
        used_pct: None,
        remaining_pct: None,
        remaining_usd: Some(avail),
        used_usd: None,
        tokens_today: 0,
        model: host.to_string(),
        plan_type: curr.into(),
        logged_in: true,
        auth_label: "余额已同步".into(),
        status: if avail <= 1.0 { "low".into() } else { "ok".into() },
        detail: detail.clone(),
        windows: Vec::new(),
        recent_lines: vec![detail],
    })
}

pub fn parse_openrouter_key(
    body: &str,
    relay: &AiRelayConfig,
    label: &str,
    host: &str,
    show_used_pct: bool,
    low_threshold: u8,
) -> Option<AiProviderQuota> {
    let v: Value = serde_json::from_str(body).ok()?;
    let data = v.get("data")?;
    let usage = json_f64(data.get("usage")).unwrap_or(0.0);
    let limit = json_f64(data.get("limit"));
    let remaining = json_f64(data.get("limit_remaining"))
        .or_else(|| limit.map(|l| (l - usage).max(0.0)));

    let (used_pct, rem_pct, detail, is_low) = if let (Some(l), Some(rem)) = (limit, remaining) {
        if l > 0.0 {
            let rp = ((rem / l) * 100.0).clamp(0.0, 100.0);
            let up = (100.0 - rp).clamp(0.0, 100.0);
            let pct_s = if show_used_pct {
                format!("已用 {up:.0}%")
            } else {
                format!("剩余 {rp:.0}%")
            };
            (
                Some(up),
                Some(rp),
                format!("剩余 ${rem:.2} / ${l:.2} | {pct_s} | 已用 ${usage:.2}"),
                rp <= low_threshold as f64,
            )
        } else {
            (None, None, format!("已用 ${usage:.2}"), false)
        }
    } else {
        (None, None, format!("无限额 Key | 累计已用 ${usage:.2}"), false)
    };

    Some(AiProviderQuota {
        id: format!("relay:{}", relay.id),
        label: label.to_string(),
        source_kind: "relay".into(),
        used_pct,
        remaining_pct: rem_pct,
        remaining_usd: remaining,
        used_usd: Some(usage),
        tokens_today: 0,
        model: host.to_string(),
        plan_type: "USD".into(),
        logged_in: true,
        auth_label: "OpenRouter 已同步".into(),
        status: if is_low { "low".into() } else { "ok".into() },
        detail: detail.clone(),
        windows: Vec::new(),
        recent_lines: vec![detail],
    })
}

pub fn parse_openrouter_credits(
    body: &str,
    relay: &AiRelayConfig,
    label: &str,
    host: &str,
    show_used_pct: bool,
    low_threshold: u8,
) -> Option<AiProviderQuota> {
    let v: Value = serde_json::from_str(body).ok()?;
    let data = v.get("data")?;
    let total = json_f64(data.get("total_credits"))?;
    let used = json_f64(data.get("total_usage")).unwrap_or(0.0);
    let rem = (total - used).max(0.0);
    let (up, rp) = if total > 0.0 {
        let r = ((rem / total) * 100.0).clamp(0.0, 100.0);
        (Some(100.0 - r), Some(r))
    } else {
        (None, None)
    };
    let pct_s = match (up, rp) {
        (Some(u), _) if show_used_pct => format!("已用 {u:.0}%"),
        (_, Some(r)) => format!("剩余 {r:.0}%"),
        _ => String::new(),
    };
    let detail = if pct_s.is_empty() {
        format!("剩余 ${rem:.2} / ${total:.2}")
    } else {
        format!("剩余 ${rem:.2} / ${total:.2} | {pct_s}")
    };
    let is_low = rp.is_some_and(|r| r <= low_threshold as f64);
    Some(AiProviderQuota {
        id: format!("relay:{}", relay.id),
        label: label.to_string(),
        source_kind: "relay".into(),
        used_pct: up,
        remaining_pct: rp,
        remaining_usd: Some(rem),
        used_usd: Some(used),
        tokens_today: 0,
        model: host.to_string(),
        plan_type: "USD".into(),
        logged_in: true,
        auth_label: "OpenRouter 已同步".into(),
        status: if is_low { "low".into() } else { "ok".into() },
        detail: detail.clone(),
        windows: Vec::new(),
        recent_lines: vec![detail],
    })
}

pub fn parse_oneapi_billing(
    sub_body: &str,
    usage_body: Option<&str>,
    relay: &AiRelayConfig,
    label: &str,
    host: &str,
    show_used_pct: bool,
    low_threshold: u8,
) -> Option<AiProviderQuota> {
    let sub: Value = serde_json::from_str(sub_body).ok()?;
    let hard_limit = json_f64(sub.get("hard_limit_usd"))
        .or_else(|| json_f64(sub.get("system_hard_limit_usd")))?;

    let used_usd = usage_body
        .and_then(|b| serde_json::from_str::<Value>(b).ok())
        .and_then(|u| json_f64(u.get("total_usage")))
        .map(|cents| cents / 100.0)
        .unwrap_or(0.0);

    // One-API / New-API often returns 100,000,000 USD for unlimited keys
    if hard_limit >= 10_000_000.0 {
        let detail = format!("无限额度 Key | 已用 ${used_usd:.2}");
        return Some(AiProviderQuota {
            id: format!("relay:{}", relay.id),
            label: label.to_string(),
            source_kind: "relay".into(),
            used_pct: None,
            remaining_pct: None,
            remaining_usd: None,
            used_usd: Some(used_usd),
            tokens_today: 0,
            model: host.to_string(),
            plan_type: "无限".into(),
            logged_in: true,
            auth_label: "中转站已同步".into(),
            status: "ok".into(),
            detail: detail.clone(),
            windows: Vec::new(),
            recent_lines: vec![detail],
        });
    }

    let rem_usd = (hard_limit - used_usd).max(0.0);
    let (up, rp) = if hard_limit > 0.0 {
        let r = ((rem_usd / hard_limit) * 100.0).clamp(0.0, 100.0);
        (Some(100.0 - r), Some(r))
    } else {
        (None, None)
    };
    let is_low = rp.is_some_and(|r| r <= low_threshold as f64) || rem_usd <= 0.1;
    let pct_s = match (up, rp) {
        (Some(u), _) if show_used_pct => format!("已用 {u:.0}%"),
        (_, Some(r)) => format!("剩余 {r:.0}%"),
        _ => String::new(),
    };
    let detail = if pct_s.is_empty() {
        format!("剩余 ${rem_usd:.2} / ${hard_limit:.2}")
    } else {
        format!("剩余 ${rem_usd:.2} / ${hard_limit:.2} | {pct_s}")
    };

    Some(AiProviderQuota {
        id: format!("relay:{}", relay.id),
        label: label.to_string(),
        source_kind: "relay".into(),
        used_pct: up,
        remaining_pct: rp,
        remaining_usd: Some(rem_usd),
        used_usd: Some(used_usd),
        tokens_today: 0,
        model: host.to_string(),
        plan_type: "USD".into(),
        logged_in: true,
        auth_label: "中转站已同步".into(),
        status: if is_low { "low".into() } else { "ok".into() },
        detail: detail.clone(),
        windows: Vec::new(),
        recent_lines: vec![detail],
    })
}

pub fn parse_newapi_token_usage(
    body: &str,
    relay: &AiRelayConfig,
    label: &str,
    host: &str,
    show_used_pct: bool,
    low_threshold: u8,
) -> Option<AiProviderQuota> {
    let v: Value = serde_json::from_str(body).ok()?;
    let data = v.get("data").unwrap_or(&v);
    let unlimited = data
        .get("unlimited_quota")
        .and_then(|x| x.as_bool())
        .unwrap_or(false);
    let raw_granted = json_f64(data.get("total_granted"));
    let raw_used = json_f64(data.get("total_used")).unwrap_or(0.0);
    let raw_avail = json_f64(data.get("total_available"));
    if !unlimited && raw_granted.is_none() && raw_avail.is_none() {
        return None;
    }

    // New-API / One-API internal quota unit is 500,000 points = $1.00 USD
    let scale = if raw_granted.unwrap_or(0.0) > 10_000.0
        || raw_avail.unwrap_or(0.0) > 10_000.0
        || raw_used > 10_000.0
    {
        500_000.0
    } else {
        1.0
    };
    let used_usd = raw_used / scale;

    if unlimited {
        let detail = format!("无限额度 Key | 已用 ${used_usd:.2}");
        return Some(AiProviderQuota {
            id: format!("relay:{}", relay.id),
            label: label.to_string(),
            source_kind: "relay".into(),
            used_pct: None,
            remaining_pct: None,
            remaining_usd: None,
            used_usd: Some(used_usd),
            tokens_today: 0,
            model: host.to_string(),
            plan_type: "无限".into(),
            logged_in: true,
            auth_label: "New-API 已同步".into(),
            status: "ok".into(),
            detail: detail.clone(),
            windows: Vec::new(),
            recent_lines: vec![detail],
        });
    }

    let granted_usd = raw_granted.map(|g| g / scale).unwrap_or(0.0);
    let rem_usd = raw_avail
        .map(|a| a / scale)
        .unwrap_or_else(|| (granted_usd - used_usd).max(0.0));
    let total_usd = granted_usd.max(rem_usd + used_usd);

    let (up, rp) = if total_usd > 0.0 {
        let r = ((rem_usd / total_usd) * 100.0).clamp(0.0, 100.0);
        (Some(100.0 - r), Some(r))
    } else {
        (None, None)
    };
    let is_low = rp.is_some_and(|r| r <= low_threshold as f64) || rem_usd <= 0.1;
    let pct_s = match (up, rp) {
        (Some(u), _) if show_used_pct => format!("已用 {u:.0}%"),
        (_, Some(r)) => format!("剩余 {r:.0}%"),
        _ => String::new(),
    };
    let detail = if pct_s.is_empty() {
        format!("剩余 ${rem_usd:.2} / ${total_usd:.2}")
    } else {
        format!("剩余 ${rem_usd:.2} / ${total_usd:.2} | {pct_s}")
    };

    Some(AiProviderQuota {
        id: format!("relay:{}", relay.id),
        label: label.to_string(),
        source_kind: "relay".into(),
        used_pct: up,
        remaining_pct: rp,
        remaining_usd: Some(rem_usd),
        used_usd: Some(used_usd),
        tokens_today: 0,
        model: host.to_string(),
        plan_type: "USD".into(),
        logged_in: true,
        auth_label: "New-API 已同步".into(),
        status: if is_low { "low".into() } else { "ok".into() },
        detail: detail.clone(),
        windows: Vec::new(),
        recent_lines: vec![detail],
    })
}

/// Opt-in helper (invoked ONLY when user clicks "自动发现本机中转站" in Settings):
/// Imports configured remote API relay URLs & keys from standard env vars or `~/.claude/settings.json`
/// (skipping localhost proxies) so users don't have to copy-paste them manually.
pub fn discover_local_relays() -> Vec<AiRelayConfig> {
    let mut found: Vec<AiRelayConfig> = Vec::new();
    let mut push_unique = |name: &str, base_url: &str, api_key: &str| {
        let origin = normalize_relay_origin(base_url);
        let key = api_key.trim();
        if origin.is_empty() || key.is_empty() || is_localhost_url(&origin) {
            return;
        }
        if found
            .iter()
            .any(|r| normalize_relay_origin(&r.base_url).eq_ignore_ascii_case(&origin))
        {
            return;
        }
        found.push(AiRelayConfig {
            id: format!("relay-{}", found.len() + 1),
            name: name.to_string(),
            base_url: origin,
            api_key: key.to_string(),
            enabled: true,
        });
    };

    // Standard official platform env vars
    for (env_key, name, url) in [
        ("DEEPSEEK_API_KEY", "DeepSeek 官方", "https://api.deepseek.com"),
        ("SILICONFLOW_API_KEY", "硅基流动", "https://api.siliconflow.cn"),
        ("MOONSHOT_API_KEY", "Moonshot Kimi", "https://api.moonshot.cn"),
        ("OPENROUTER_API_KEY", "OpenRouter", "https://openrouter.ai"),
    ] {
        if let Ok(k) = std::env::var(env_key) {
            push_unique(name, url, &k);
        }
    }

    // Custom OpenAI-compatible relay env vars
    if let (Ok(u), Ok(k)) = (std::env::var("OPENAI_BASE_URL"), std::env::var("OPENAI_API_KEY")) {
        let host = relay_host_label(&u);
        if !host.eq_ignore_ascii_case("api.openai.com") {
            push_unique(&format!("中转 ({host})"), &u, &k);
        }
    }
    if let (Ok(u), Ok(k)) = (
        std::env::var("ANTHROPIC_BASE_URL"),
        std::env::var("ANTHROPIC_AUTH_TOKEN").or_else(|_| std::env::var("ANTHROPIC_API_KEY")),
    ) {
        let host = relay_host_label(&u);
        if !host.eq_ignore_ascii_case("api.anthropic.com") {
            push_unique(&format!("中转 ({host})"), &u, &k);
        }
    }

    // ~/.claude/settings.json remote relay (skips 127.0.0.1 / official anthropic.com)
    if let Some(home) = dirs::home_dir() {
        let settings = home.join(".claude").join("settings.json");
        if let Ok(raw) = fs::read_to_string(&settings) {
            if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                if let (Some(u), Some(k)) = (
                    v.pointer("/env/ANTHROPIC_BASE_URL").and_then(|x| x.as_str()),
                    v.pointer("/env/ANTHROPIC_AUTH_TOKEN")
                        .or_else(|| v.pointer("/env/ANTHROPIC_API_KEY"))
                        .and_then(|x| x.as_str()),
                ) {
                    let host = relay_host_label(u);
                    if !host.eq_ignore_ascii_case("api.anthropic.com") {
                        push_unique(&format!("Claude 中转 ({host})"), u, k);
                    }
                }
            }
        }
    }

    found
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dummy_relay(url: &str) -> AiRelayConfig {
        AiRelayConfig {
            id: "r1".into(),
            name: "测试中转".into(),
            base_url: url.into(),
            api_key: "sk-test".into(),
            enabled: true,
        }
    }

    #[test]
    fn normalizes_relay_origins() {
        assert_eq!(
            normalize_relay_origin("https://relay.example.com/v1/"),
            "https://relay.example.com"
        );
        assert_eq!(
            normalize_relay_origin("api.deepseek.com/v1"),
            "https://api.deepseek.com"
        );
        assert_eq!(relay_host_label("https://api.siliconflow.cn/v1"), "api.siliconflow.cn");
    }

    #[test]
    fn parses_oneapi_and_newapi_and_domestic_balances() {
        let r = dummy_relay("https://relay.example.com");
        let one = parse_oneapi_billing(
            r#"{"hard_limit_usd": 50.0}"#,
            Some(r#"{"total_usage": 1250.0}"#), // $12.50 used in cents
            &r,
            "OneAPI",
            "relay.example.com",
            false,
            20,
        )
        .expect("oneapi");
        assert_eq!(one.remaining_usd, Some(37.5));
        assert_eq!(one.remaining_pct, Some(75.0));
        assert!(one.detail.contains("$37.50 / $50.00"));

        let newapi = parse_newapi_token_usage(
            r#"{"code":true,"data":{"total_granted":10000000,"total_used":2500000,"total_available":7500000,"unlimited_quota":false}}"#,
            &r,
            "NewAPI",
            "relay.example.com",
            false,
            20,
        )
        .expect("newapi");
        assert_eq!(newapi.remaining_usd, Some(15.0)); // 7.5M / 500k = $15
        assert_eq!(newapi.remaining_pct, Some(75.0));

        let ds = parse_deepseek_balance(
            r#"{"is_available":true,"balance_infos":[{"currency":"CNY","total_balance":"42.80","granted_balance":"10.00","topped_up_balance":"32.80"}]}"#,
            &r,
            "DeepSeek",
            "api.deepseek.com",
        )
        .expect("deepseek");
        assert!(ds.detail.contains("¥42.80"));

        let sf = parse_siliconflow_info(
            r#"{"data":{"balance":"12.50","chargeBalance":"20.00","totalBalance":"32.50"}}"#,
            &r,
            "硅基流动",
            "api.siliconflow.cn",
        )
        .expect("siliconflow");
        assert!(sf.detail.contains("¥32.50"));

        let or = parse_openrouter_key(
            r#"{"data":{"usage":4.0,"limit":20.0,"limit_remaining":16.0}}"#,
            &r,
            "OpenRouter",
            "openrouter.ai",
            false,
            20,
        )
        .expect("openrouter");
        assert_eq!(or.remaining_pct, Some(80.0));
        assert!(or.detail.contains("$16.00 / $20.00"));
    }
}

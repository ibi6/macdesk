use crate::util::to_wide;
use crate::winhttp::http_get_text_timeout;
use macdesk_core::state::ProxyStatus;
use parking_lot::Mutex;
use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::sync::OnceLock;
use std::time::{Duration, Instant};
use windows::core::PCWSTR;
use windows::Win32::System::Registry::{
    RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER, KEY_READ,
};

struct ProxyDiscoverCache {
    discovered_at: Instant,
    candidates: Vec<(String, String)>,
}

static PROXY_CACHE: OnceLock<Mutex<Option<ProxyDiscoverCache>>> = OnceLock::new();

fn cached_clash_controllers() -> Vec<(String, String)> {
    let lock = PROXY_CACHE.get_or_init(|| Mutex::new(None));
    let mut guard = lock.lock();
    if let Some(c) = guard.as_ref() {
        if c.discovered_at.elapsed() < Duration::from_secs(120) {
            return c.candidates.clone();
        }
    }
    let mut found = Vec::new();
    discover_clash_controllers(&mut found);
    *guard = Some(ProxyDiscoverCache {
        discovered_at: Instant::now(),
        candidates: found.clone(),
    });
    found
}

/// Discovers Clash / FlClash / Clash Verge / Mihomo local controller API OR Windows System Proxy
/// and measures real latency in milliseconds without blocking the UI thread.
pub fn probe_proxy_status(custom_controller: &str, custom_secret: &str) -> ProxyStatus {
    // 1. Try explicit or common local Mihomo/Clash controller endpoints
    let mut candidates: Vec<(String, String)> = Vec::new();
    if !custom_controller.trim().is_empty() {
        candidates.push((
            normalize_ctrl(custom_controller),
            custom_secret.trim().to_string(),
        ));
    }
    candidates.extend(cached_clash_controllers());
    for port in [9090, 9097, 19090] {
        candidates.push((format!("http://127.0.0.1:{port}"), String::new()));
    }

    for (base, secret) in candidates {
        if base.is_empty() {
            continue;
        }
        // Quick non-blocking TCP pre-check (80ms) so unreachable ports return immediately
        if !tcp_reachable(&base, 80) {
            continue;
        }
        let sec = if secret.is_empty() {
            None
        } else {
            Some(secret.as_str())
        };
        let t0 = Instant::now();
        if let Ok(cfg_body) = http_get_text_timeout(&format!("{base}/configs"), sec, 1_500) {
            if let Ok(cfg_json) = serde_json::from_str::<serde_json::Value>(&cfg_body) {
                let raw_mode = cfg_json
                    .get("mode")
                    .and_then(|v| v.as_str())
                    .unwrap_or("rule")
                    .to_ascii_lowercase();
                let mode_label = match raw_mode.as_str() {
                    "global" => "全局",
                    "direct" => "直连",
                    _ => "规则",
                };

                let mut delay_ms = Some(t0.elapsed().as_millis().max(1) as u32);
                let mut active_node = String::new();

                if let Ok(p_body) = http_get_text_timeout(&format!("{base}/proxies"), sec, 1_800) {
                    if let Ok(p_json) = serde_json::from_str::<serde_json::Value>(&p_body) {
                        if let Some(map) = p_json.get("proxies").and_then(|v| v.as_object()) {
                            let group = [
                                "Proxy",
                                "PROXY",
                                "节点选择",
                                "手动切换",
                                "自动选择",
                                "GLOBAL",
                            ]
                            .iter()
                            .find_map(|g| map.get(*g))
                            .or_else(|| {
                                map.values().find(|v| {
                                    v.get("now").and_then(|n| n.as_str()).is_some()
                                        && matches!(
                                            v.get("type").and_then(|t| t.as_str()),
                                            Some("Selector" | "URLTest" | "Fallback")
                                        )
                                })
                            });
                            if let Some(g) = group {
                                let mut cur = g
                                    .get("now")
                                    .and_then(|n| n.as_str())
                                    .unwrap_or("")
                                    .to_string();
                                for _ in 0..4 {
                                    if let Some(entry) = map.get(&cur) {
                                        if let Some(hist) =
                                            entry.get("history").and_then(|h| h.as_array())
                                        {
                                            if let Some(d) = hist
                                                .iter()
                                                .rev()
                                                .find_map(|h| h.get("delay").and_then(|x| x.as_u64()))
                                            {
                                                if d > 0 && d < 60000 {
                                                    delay_ms = Some(d as u32);
                                                }
                                            }
                                        }
                                        if let Some(next) = entry.get("now").and_then(|n| n.as_str())
                                        {
                                            if next != cur && map.contains_key(next) {
                                                cur = next.to_string();
                                                continue;
                                            }
                                        }
                                    }
                                    break;
                                }
                                active_node = cur;
                            }
                        }
                    }
                }

                return ProxyStatus {
                    active: true,
                    controllable: true,
                    controller_url: base,
                    secret,
                    mode: raw_mode,
                    mode_label: mode_label.into(),
                    node_name: active_node,
                    delay_ms,
                    server: String::new(),
                };
            }
        }
    }

    // 2. Fallback: Windows System Proxy registry (e.g. 127.0.0.1:7890) + real TCP connect latency
    let (enabled, server) = query_windows_system_proxy();
    if enabled && !server.is_empty() {
        let delay_ms = measure_proxy_tcp_ms(&server);
        return ProxyStatus {
            active: true,
            controllable: false,
            controller_url: String::new(),
            secret: String::new(),
            mode: "rule".into(),
            mode_label: "规则".into(),
            node_name: server.clone(),
            delay_ms,
            server,
        };
    }

    ProxyStatus {
        active: false,
        controllable: false,
        controller_url: String::new(),
        secret: String::new(),
        mode: "direct".into(),
        mode_label: "直连".into(),
        node_name: String::new(),
        delay_ms: None,
        server: String::new(),
    }
}

fn normalize_ctrl(raw: &str) -> String {
    let s = raw.trim().trim_end_matches('/');
    if s.is_empty() {
        return String::new();
    }
    let u = if s.starts_with("http://") || s.starts_with("https://") {
        s.to_string()
    } else if s.starts_with(':') {
        format!("http://127.0.0.1{s}")
    } else {
        format!("http://{s}")
    };
    u.replace("http://0.0.0.0", "http://127.0.0.1")
        .replace("http://[::]", "http://127.0.0.1")
}

fn resolve_first_addr(host_port: &str) -> Option<SocketAddr> {
    if let Ok(addr) = host_port.parse::<SocketAddr>() {
        return Some(addr);
    }
    host_port.to_socket_addrs().ok()?.next()
}

fn tcp_reachable(url: &str, timeout_ms: u64) -> bool {
    let stripped = url
        .trim_start_matches("http://")
        .trim_start_matches("https://")
        .split('/')
        .next()
        .unwrap_or("");
    let Some(addr) = resolve_first_addr(stripped) else {
        return false;
    };
    TcpStream::connect_timeout(&addr, Duration::from_millis(timeout_ms)).is_ok()
}

fn measure_proxy_tcp_ms(server: &str) -> Option<u32> {
    let target = server
        .split(';')
        .next()
        .unwrap_or(server)
        .trim()
        .trim_start_matches("http=")
        .trim_start_matches("https=")
        .trim_start_matches("http://");
    let addr = resolve_first_addr(target)?;
    let t0 = Instant::now();
    if TcpStream::connect_timeout(&addr, Duration::from_millis(300)).is_ok() {
        Some(t0.elapsed().as_millis().max(1) as u32)
    } else {
        None
    }
}

fn discover_clash_controllers(out: &mut Vec<(String, String)>) {
    let mut files = Vec::new();
    if let Some(app) = dirs::config_dir() {
        files.push((true, app.join("FlClash\\config.json")));
        files.push((true, app.join("com.follow.clash\\config.json")));
        files.push((
            false,
            app.join("io.github.clash-verge-rev.clash-verge-rev\\clash-verge.yaml"),
        ));
    }
    if let Some(home) = dirs::home_dir() {
        files.push((false, home.join(".config\\clash\\config.yaml")));
        files.push((false, home.join(".config\\mihomo\\config.yaml")));
    }

    for (is_json, path) in files {
        let Ok(txt) = std::fs::read_to_string(&path) else {
            continue;
        };
        if is_json {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&txt) {
                let ctrl = v
                    .get("external-controller")
                    .or_else(|| v.pointer("/clashConfig/external-controller"))
                    .or_else(|| v.pointer("/patchClashConfig/external-controller"))
                    .and_then(|x| x.as_str())
                    .unwrap_or("");
                let sec = v
                    .get("secret")
                    .or_else(|| v.pointer("/clashConfig/secret"))
                    .and_then(|x| x.as_str())
                    .unwrap_or("");
                if !ctrl.is_empty() {
                    out.push((normalize_ctrl(ctrl), sec.to_string()));
                }
            }
        } else {
            let mut ctrl = String::new();
            let mut sec = String::new();
            for line in txt.lines() {
                let t = line.trim();
                if let Some(rest) = t.strip_prefix("external-controller:") {
                    ctrl = rest.trim().trim_matches(&['"', '\''][..]).to_string();
                } else if let Some(rest) = t.strip_prefix("secret:") {
                    sec = rest.trim().trim_matches(&['"', '\''][..]).to_string();
                }
            }
            if !ctrl.is_empty() {
                out.push((normalize_ctrl(&ctrl), sec));
            }
        }
    }
}

pub fn query_windows_system_proxy() -> (bool, String) {
    unsafe {
        let subkey = to_wide("Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings");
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
            return (false, String::new());
        }

        let k_en = to_wide("ProxyEnable");
        let mut en: u32 = 0;
        let mut en_sz = 4u32;
        let has_en = RegQueryValueExW(
            hkey,
            PCWSTR(k_en.as_ptr()),
            None,
            None,
            Some(&mut en as *mut u32 as *mut u8),
            Some(&mut en_sz),
        )
        .is_ok();

        let k_srv = to_wide("ProxyServer");
        let mut buf = vec![0u16; 256];
        let mut srv_sz = (buf.len() * 2) as u32;
        let has_srv = RegQueryValueExW(
            hkey,
            PCWSTR(k_srv.as_ptr()),
            None,
            None,
            Some(buf.as_mut_ptr() as *mut u8),
            Some(&mut srv_sz),
        )
        .is_ok();
        let _ = RegCloseKey(hkey);

        let srv = if has_srv {
            crate::util::from_wide_slice(&buf)
        } else {
            String::new()
        };
        (has_en && en == 1 && !srv.is_empty(), srv)
    }
}

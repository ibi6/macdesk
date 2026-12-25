//! Nearby Wi-Fi networks. Scanning runs only when the Control Center asks for it.
//! Passwords are handed to Windows and never written to config or logs.

use std::sync::Mutex;
use windows::Win32::Foundation::{ERROR_SUCCESS, HANDLE};
use windows::Win32::NetworkManagement::WiFi::{
    WlanCloseHandle, WlanConnect, WlanEnumInterfaces, WlanGetAvailableNetworkList, WlanOpenHandle,
    WlanScan, WLAN_CONNECTION_PARAMETERS, WLAN_INTERFACE_INFO_LIST,
    dot11_BSS_type_any, WLAN_AVAILABLE_NETWORK_LIST, WLAN_CONNECTION_MODE,
    wlan_connection_mode_profile,
};

#[derive(Debug, Clone, Default)]
pub struct WifiNetwork {
    pub ssid: String,
    pub signal: u8,
    pub secured: bool,
    pub connected: bool,
    pub saved: bool,
}

#[derive(Debug, Clone, Default)]
pub struct WifiSnapshot {
    pub available: bool,
    pub radio_on: bool,
    pub networks: Vec<WifiNetwork>,
    pub error: String,
}

static LAST: Mutex<WifiSnapshot> = Mutex::new(WifiSnapshot {
    available: false,
    radio_on: false,
    networks: Vec::new(),
    error: String::new(),
});

struct Wlan(HANDLE);

impl Drop for Wlan {
    fn drop(&mut self) {
        unsafe {
            let _ = WlanCloseHandle(self.0, None);
        }
    }
}

fn open() -> Option<(Wlan, windows::core::GUID)> {
    unsafe {
        let mut handle = HANDLE::default();
        let mut version = 0u32;
        if WlanOpenHandle(2, None, &mut version, &mut handle) != ERROR_SUCCESS.0 {
            return None;
        }
        let wlan = Wlan(handle);
        let mut list: *mut WLAN_INTERFACE_INFO_LIST = std::ptr::null_mut();
        if WlanEnumInterfaces(wlan.0, None, &mut list) != ERROR_SUCCESS.0 || list.is_null() {
            return None;
        }
        let info = &*list;
        let guid = if info.dwNumberOfItems > 0 {
            Some(info.InterfaceInfo[0].InterfaceGuid)
        } else {
            None
        };
        windows::Win32::NetworkManagement::WiFi::WlanFreeMemory(list as _);
        guid.map(|guid| (wlan, guid))
    }
}

fn ssid_text(ssid: &windows::Win32::NetworkManagement::WiFi::DOT11_SSID) -> String {
    let n = ssid.uSSIDLength.min(32) as usize;
    String::from_utf8_lossy(&ssid.ucSSID[..n]).into_owned()
}

pub fn snapshot() -> WifiSnapshot {
    LAST.lock().unwrap().clone()
}

pub fn refresh() -> WifiSnapshot {
    let next = scan_now();
    *LAST.lock().unwrap() = next.clone();
    next
}

fn scan_now() -> WifiSnapshot {
    let Some((wlan, guid)) = open() else {
        return WifiSnapshot {
            error: "这台电脑没有可用的无线网卡".into(),
            ..Default::default()
        };
    };
    unsafe {
        let _ = WlanScan(wlan.0, &guid, None, None, None);
        let mut list: *mut WLAN_AVAILABLE_NETWORK_LIST = std::ptr::null_mut();
        if WlanGetAvailableNetworkList(wlan.0, &guid, 0, None, &mut list) != ERROR_SUCCESS.0
            || list.is_null()
        {
            return WifiSnapshot {
                available: true,
                radio_on: true,
                error: "暂时读不到附近的无线网络".into(),
                ..Default::default()
            };
        }
        let raw = &*list;
        let mut networks = Vec::new();
        // windows-rs declares Network as a 1-element array; the real list is longer.
        let first = raw.Network.as_ptr();
        for i in 0..raw.dwNumberOfItems {
            let net = &*first.add(i as usize);
            let ssid = ssid_text(&net.dot11Ssid);
            if ssid.is_empty() || networks.iter().any(|n: &WifiNetwork| n.ssid == ssid) {
                continue;
            }
            networks.push(WifiNetwork {
                ssid,
                signal: (net.wlanSignalQuality / 25).clamp(1, 4) as u8,
                secured: net.bSecurityEnabled.as_bool(),
                connected: net.dwFlags & 1 != 0,
                saved: net.dwFlags & 2 != 0,
            });
        }
        windows::Win32::NetworkManagement::WiFi::WlanFreeMemory(list as _);
        networks.sort_by(|a, b| b.connected.cmp(&a.connected).then(b.signal.cmp(&a.signal)));
        WifiSnapshot {
            available: true,
            radio_on: true,
            networks,
            error: String::new(),
        }
    }
}

fn profile_xml(ssid: &str, password: Option<&str>) -> String {
    let escaped = ssid
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;");
    match password {
        Some(password) => {
            let key = password
                .replace('&', "&amp;")
                .replace('<', "&lt;")
                .replace('>', "&gt;");
            format!(
                r#"<?xml version="1.0"?><WLANProfile xmlns="http://www.microsoft.com/networking/WLAN/profile/v1"><name>{escaped}</name><SSIDConfig><SSID><name>{escaped}</name></SSID></SSIDConfig><connectionType>ESS</connectionType><connectionMode>auto</connectionMode><MSM><security><authEncryption><authentication>WPA2PSK</authentication><encryption>AES</encryption><useOneX>false</useOneX></authEncryption><sharedKey><keyType>passPhrase</keyType><protected>false</protected><keyMaterial>{key}</keyMaterial></sharedKey></security></MSM></WLANProfile>"#
            )
        }
        None => format!(
            r#"<?xml version="1.0"?><WLANProfile xmlns="http://www.microsoft.com/networking/WLAN/profile/v1"><name>{escaped}</name><SSIDConfig><SSID><name>{escaped}</name></SSID></SSIDConfig><connectionType>ESS</connectionType><connectionMode>auto</connectionMode><MSM><security><authEncryption><authentication>open</authentication><encryption>none</encryption><useOneX>false</useOneX></authEncryption></security></MSM></WLANProfile>"#
        ),
    }
}

pub fn connect(ssid: &str, password: Option<&str>) -> Result<(), String> {
    let Some((wlan, guid)) = open() else {
        return Err("这台电脑没有可用的无线网卡".into());
    };
    unsafe {
        if let Some(password) = password {
            let xml = profile_xml(ssid, Some(password));
            let wide: Vec<u16> = xml.encode_utf16().chain(std::iter::once(0)).collect();
            let mut reason = 0u32;
            let set = windows::Win32::NetworkManagement::WiFi::WlanSetProfile(
                wlan.0,
                &guid,
                0,
                windows::core::PCWSTR(wide.as_ptr()),
                None,
                true,
                None,
                &mut reason,
            );
            if set != ERROR_SUCCESS.0 {
                return Err("无法保存这个无线网络".into());
            }
        }
        let profile: Vec<u16> = ssid.encode_utf16().chain(std::iter::once(0)).collect();
        let params = WLAN_CONNECTION_PARAMETERS {
            wlanConnectionMode: WLAN_CONNECTION_MODE(wlan_connection_mode_profile.0),
            strProfile: windows::core::PCWSTR(profile.as_ptr()),
            pDot11Ssid: std::ptr::null_mut(),
            pDesiredBssidList: std::ptr::null_mut(),
            dot11BssType: dot11_BSS_type_any,
            dwFlags: 0,
        };
        if WlanConnect(wlan.0, &guid, &params, None) != ERROR_SUCCESS.0 {
            return Err("连接失败，请检查密码后再试".into());
        }
    }
    let _ = refresh();
    Ok(())
}

pub fn disconnect() -> Result<(), String> {
    let Some((wlan, guid)) = open() else {
        return Err("这台电脑没有可用的无线网卡".into());
    };
    unsafe {
        if windows::Win32::NetworkManagement::WiFi::WlanDisconnect(wlan.0, &guid, None)
            != ERROR_SUCCESS.0
        {
            return Err("断开无线网络失败".into());
        }
    }
    let _ = refresh();
    Ok(())
}

//! Recent documents and custom jump-list tasks for a Dock app.

use crate::util::to_wide;
use std::path::Path;
use windows::core::{Interface, GUID, HSTRING, PCWSTR};
use windows::Win32::Storage::EnhancedStorage::PKEY_Title;
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_INPROC_SERVER,
    COINIT_APARTMENTTHREADED, IPersistFile, STGM_READ,
};
use windows::Win32::System::Com::StructuredStorage::PropVariantToStringAlloc;
use windows::Win32::UI::Shell::Common::IObjectArray;
use windows::Win32::UI::Shell::PropertiesSystem::IPropertyStore;
use windows::Win32::UI::Shell::{
    ApplicationDocumentLists, IApplicationDocumentLists, IShellLinkW, SHLoadIndirectString,
    ShellLink, ADLT_RECENT,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JumpItem {
    pub title: String,
    pub target: String,
    pub args: String,
}

fn app_ids(exe: &str, aumid: &str) -> Vec<String> {
    let mut ids = Vec::new();
    if !aumid.is_empty() {
        ids.push(aumid.to_owned());
    }
    if !exe.is_empty() {
        ids.push(exe.to_owned());
        if let Some(name) = Path::new(exe).file_name().and_then(|n| n.to_str()) {
            ids.push(name.to_owned());
        }
    }
    ids
}

unsafe fn link_title(link: &IShellLinkW) -> Option<String> {
    unsafe {
        let store: IPropertyStore = link.cast().ok()?;
        let value = store.GetValue(&PKEY_Title).ok()?;
        let raw = PropVariantToStringAlloc(&value).ok()?;
        let text = raw.to_string().unwrap_or_default();
        CoTaskMemFree(Some(raw.0 as _));
        if text.starts_with('@') {
            let mut buf = [0u16; 256];
            SHLoadIndirectString(&HSTRING::from(text.as_str()), &mut buf, None).ok()?;
            let n = buf.iter().position(|&c| c == 0).unwrap_or(0);
            let resolved = String::from_utf16_lossy(&buf[..n]);
            return (!resolved.is_empty()).then_some(resolved);
        }
        (!text.is_empty()).then_some(text)
    }
}

unsafe fn link_item(link: &IShellLinkW) -> Option<JumpItem> {
    unsafe {
        let mut path = [0u16; 1024];
        let _ = link.GetPath(&mut path, std::ptr::null_mut(), 0);
        let target = String::from_utf16_lossy(&path[..path.iter().position(|&c| c == 0).unwrap_or(0)]);
        let mut args = [0u16; 1024];
        let _ = link.GetArguments(&mut args);
        let args = String::from_utf16_lossy(&args[..args.iter().position(|&c| c == 0).unwrap_or(0)]);
        let title = link_title(link).or_else(|| {
            Path::new(&target)
                .file_name()
                .and_then(|n| n.to_str())
                .map(str::to_owned)
        })?;
        (!target.is_empty()).then_some(JumpItem { title, target, args })
    }
}

fn recent_for_id(app_id: &str, limit: u32) -> Vec<JumpItem> {
    unsafe {
        let Ok(lists) = CoCreateInstance::<_, IApplicationDocumentLists>(
            &ApplicationDocumentLists,
            None,
            CLSCTX_INPROC_SERVER,
        ) else {
            return Vec::new();
        };
        if lists.SetAppID(&HSTRING::from(app_id)).is_err() {
            return Vec::new();
        }
        let Ok(array) = lists.GetList::<IObjectArray>(ADLT_RECENT, limit) else {
            return Vec::new();
        };
        let count = array.GetCount().unwrap_or(0);
        let mut out = Vec::new();
        for i in 0..count {
            if let Ok(link) = array.GetAt::<IShellLinkW>(i) {
                if let Some(item) = link_item(&link) {
                    if !out.iter().any(|old: &JumpItem| old.target.eq_ignore_ascii_case(&item.target) && old.args == item.args)
                    {
                        out.push(item);
                    }
                }
            }
        }
        out
    }
}

fn custom_tasks(app_id: &str) -> Vec<JumpItem> {
    let hash = app_hash(app_id);
    let path = dirs::data_dir()
        .unwrap_or_default()
        .join(format!(
            "Microsoft\\Windows\\Recent\\CustomDestinations\\{hash:x}.customDestinations-ms"
        ));
    let Ok(bytes) = std::fs::read(&path) else {
        return Vec::new();
    };
    if bytes.len() > 4 << 20 {
        return Vec::new();
    }
    const HEAD: [u8; 20] = [
        0x4C, 0, 0, 0, 1, 0x14, 2, 0, 0, 0, 0, 0, 0xC0, 0, 0, 0, 0, 0, 0, 0x46,
    ];
    let mut out = Vec::new();
    let mut i = 0;
    while i + 20 <= bytes.len() {
        if bytes[i..i + 20] != HEAD {
            i += 1;
            continue;
        }
        if let Some(item) = load_link_bytes(&bytes[i..]) {
            out.push(item);
        }
        i += 20;
        if out.len() >= 8 {
            break;
        }
    }
    out
}

fn app_hash(id: &str) -> u64 {
    let mut crc = u64::MAX;
    for b in id.to_uppercase().encode_utf16().flat_map(|u| u.to_le_bytes()) {
        crc ^= b as u64;
        for _ in 0..8 {
            crc = if crc & 1 != 0 {
                (crc >> 1) ^ 0x92C6_4265_D321_39A4
            } else {
                crc >> 1
            };
        }
    }
    crc
}

fn load_link_bytes(bytes: &[u8]) -> Option<JumpItem> {
    let tmp = std::env::temp_dir().join(format!(
        "macdesk-jump-{}-{}.lnk",
        std::process::id(),
        bytes.len()
    ));
    std::fs::write(&tmp, bytes).ok()?;
    let item = unsafe {
        let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER).ok()?;
        let persist: IPersistFile = link.cast().ok()?;
        let wide = to_wide(&tmp.to_string_lossy());
        persist.Load(PCWSTR(wide.as_ptr()), STGM_READ).ok()?;
        link_item(&link)
    };
    let _ = std::fs::remove_file(&tmp);
    item
}

/// Recent files first, then custom tasks. Empty when the app has no jump list.
pub fn items_for_app(exe: &str, aumid: &str, limit: usize) -> Vec<JumpItem> {
    unsafe {
        let initialized = CoInitializeEx(None, COINIT_APARTMENTTHREADED).is_ok();
        let mut out = Vec::new();
        for id in app_ids(exe, aumid) {
            for item in recent_for_id(&id, limit as u32).into_iter().chain(custom_tasks(&id)) {
                if !out.iter().any(|old: &JumpItem| {
                    old.title == item.title && old.target.eq_ignore_ascii_case(&item.target)
                }) {
                    out.push(item);
                }
                if out.len() >= limit {
                    break;
                }
            }
            if out.len() >= limit {
                break;
            }
        }
        if initialized {
            CoUninitialize();
        }
        out
    }
}

pub fn launch_item(item: &JumpItem) -> anyhow::Result<()> {
    crate::launch::launch(&item.target, &item.args).map(|_| ())
}

#[allow(dead_code)]
fn _keep_guid(_: GUID) {}

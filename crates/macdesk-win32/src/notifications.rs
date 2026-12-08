use crate::util::to_wide;
use macdesk_core::state::NotificationItem;
use std::ffi::{CStr, CString};
use std::fs;
use std::path::PathBuf;
use std::sync::OnceLock;
use windows::core::{PCSTR, PCWSTR};
use windows::Win32::System::LibraryLoader::{GetProcAddress, LoadLibraryW};

type FnSqliteOpenV2 = unsafe extern "system" fn(
    filename: *const i8,
    pp_db: *mut *mut core::ffi::c_void,
    flags: i32,
    vfs: *const i8,
) -> i32;
type FnSqlitePrepareV2 = unsafe extern "system" fn(
    db: *mut core::ffi::c_void,
    sql: *const i8,
    n_byte: i32,
    pp_stmt: *mut *mut core::ffi::c_void,
    pz_tail: *mut *const i8,
) -> i32;
type FnSqliteStep = unsafe extern "system" fn(stmt: *mut core::ffi::c_void) -> i32;
type FnSqliteColText = unsafe extern "system" fn(stmt: *mut core::ffi::c_void, col: i32) -> *const i8;
type FnSqliteColInt64 = unsafe extern "system" fn(stmt: *mut core::ffi::c_void, col: i32) -> i64;
type FnSqliteFinalize = unsafe extern "system" fn(stmt: *mut core::ffi::c_void) -> i32;
type FnSqliteClose = unsafe extern "system" fn(db: *mut core::ffi::c_void) -> i32;

struct WinSqliteApi {
    open_v2: FnSqliteOpenV2,
    prepare_v2: FnSqlitePrepareV2,
    step: FnSqliteStep,
    col_text: FnSqliteColText,
    col_int64: FnSqliteColInt64,
    finalize: FnSqliteFinalize,
    close: FnSqliteClose,
}

unsafe impl Send for WinSqliteApi {}
unsafe impl Sync for WinSqliteApi {}

static SQLITE_API: OnceLock<Option<WinSqliteApi>> = OnceLock::new();

fn load_winsqlite() -> Option<&'static WinSqliteApi> {
    SQLITE_API
        .get_or_init(|| unsafe {
            let sys_root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into());
            let dll_path = format!("{sys_root}\\System32\\winsqlite3.dll");
            let wide = to_wide(&dll_path);
            let hmod = LoadLibraryW(PCWSTR(wide.as_ptr())).ok()?;
            macro_rules! sym {
                ($name:literal, $ty:ty) => {{
                    let p = GetProcAddress(hmod, PCSTR(concat!($name, "\0").as_ptr()))?;
                    std::mem::transmute::<_, $ty>(p)
                }};
            }
            Some(WinSqliteApi {
                open_v2: sym!("sqlite3_open_v2", FnSqliteOpenV2),
                prepare_v2: sym!("sqlite3_prepare_v2", FnSqlitePrepareV2),
                step: sym!("sqlite3_step", FnSqliteStep),
                col_text: sym!("sqlite3_column_text", FnSqliteColText),
                col_int64: sym!("sqlite3_column_int64", FnSqliteColInt64),
                finalize: sym!("sqlite3_finalize", FnSqliteFinalize),
                close: sym!("sqlite3_close", FnSqliteClose),
            })
        })
        .as_ref()
}

/// Reads Windows 10/11 Toast notifications from `%LOCALAPPDATA%\Microsoft\Windows\Notifications\wpndatabase.db`
/// via OS built-in `winsqlite3.dll` using a private snapshot copy (zero WPN lock contention, zero binary bloat).
pub fn read_windows_notifications(limit: usize) -> Vec<NotificationItem> {
    let Some(api) = load_winsqlite() else {
        return Vec::new();
    };
    let Some(local_app) = dirs::data_local_dir() else {
        return Vec::new();
    };
    let src_dir = local_app.join("Microsoft\\Windows\\Notifications");
    let src_db = src_dir.join("wpndatabase.db");
    if !src_db.exists() {
        return Vec::new();
    }

    let snap_dir = std::env::temp_dir().join("macdesk-rs-wpn-snap");
    let _ = fs::create_dir_all(&snap_dir);
    let snap_db = snap_dir.join("wpn.db");
    for suffix in ["", "-wal", "-shm"] {
        let src = PathBuf::from(format!("{}{}", src_db.display(), suffix));
        let dst = PathBuf::from(format!("{}{}", snap_db.display(), suffix));
        if src.exists() {
            let _ = fs::copy(&src, &dst);
        } else {
            let _ = fs::remove_file(&dst);
        }
    }

    let Ok(c_path) = CString::new(snap_db.to_string_lossy().as_bytes()) else {
        return Vec::new();
    };
    let mut out = Vec::new();

    unsafe {
        let mut db: *mut core::ffi::c_void = std::ptr::null_mut();
        // SQLITE_OPEN_READONLY = 1
        if (api.open_v2)(c_path.as_ptr(), &mut db, 1, std::ptr::null()) != 0 || db.is_null() {
            return out;
        }
        let sql = format!(
            "SELECT n.Id, COALESCE(h.PrimaryId,''), COALESCE(CAST(n.Payload AS TEXT),''), n.ArrivalTime \
             FROM Notification n LEFT JOIN NotificationHandler h ON n.HandlerId = h.RecordId \
             WHERE n.Type='toast' ORDER BY n.ArrivalTime DESC LIMIT {}",
            limit.clamp(1, 40)
        );
        if let Ok(c_sql) = CString::new(sql) {
            let mut stmt: *mut core::ffi::c_void = std::ptr::null_mut();
            if (api.prepare_v2)(db, c_sql.as_ptr(), -1, &mut stmt, std::ptr::null_mut()) == 0
                && !stmt.is_null()
            {
                // SQLITE_ROW = 100
                while (api.step)(stmt) == 100 {
                    let id = (api.col_int64)(stmt, 0);
                    let app_raw = col_str(api, stmt, 1);
                    let xml = col_str(api, stmt, 2);
                    let ft = (api.col_int64)(stmt, 3);
                    let unix_sec = ((ft / 10_000_000) - 11_644_473_600).max(0);
                    let (title, body) = parse_toast_xml(&xml);
                    if title.is_empty() && body.is_empty() {
                        continue;
                    }
                    out.push(NotificationItem {
                        id,
                        app_name: map_friendly_notif_app(&app_raw),
                        title,
                        body,
                        timestamp_sec: unix_sec,
                    });
                }
                let _ = (api.finalize)(stmt);
            }
        }
        let _ = (api.close)(db);
    }
    out
}

unsafe fn col_str(api: &WinSqliteApi, stmt: *mut core::ffi::c_void, idx: i32) -> String {
    unsafe {
        let p = (api.col_text)(stmt, idx);
        if p.is_null() {
            String::new()
        } else {
            CStr::from_ptr(p).to_string_lossy().into_owned()
        }
    }
}

fn parse_toast_xml(xml: &str) -> (String, String) {
    let mut texts = Vec::new();
    let mut rest = xml;
    while let Some(start) = rest.find("<text") {
        let after_tag = &rest[start..];
        let Some(gt) = after_tag.find('>') else { break };
        let content_start = &after_tag[gt + 1..];
        let Some(end) = content_start.find("</text>") else {
            break;
        };
        let raw = decode_xml_entities(&content_start[..end]);
        if !raw.is_empty() {
            texts.push(raw);
        }
        rest = &content_start[end + 7..];
    }
    match texts.len() {
        0 => (String::new(), String::new()),
        1 => (texts[0].clone(), String::new()),
        _ => (texts[0].clone(), texts[1..].join(" ")),
    }
}

fn decode_xml_entities(s: &str) -> String {
    s.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&#39;", "'")
        .replace("&amp;", "&")
        .trim()
        .to_string()
}

fn map_friendly_notif_app(raw: &str) -> String {
    let low = raw.to_ascii_lowercase();
    const MAP: &[(&str, &str)] = &[
        ("wechat", "微信"),
        ("weixin", "微信"),
        ("tencent.qq", "QQ"),
        ("qqmusic", "QQ 音乐"),
        ("cloudmusic", "网易云音乐"),
        ("feishu", "飞书"),
        ("lark", "飞书"),
        ("dingtalk", "钉钉"),
        ("msedge", "Microsoft Edge"),
        ("chrome", "Google Chrome"),
        ("steam", "Steam"),
        ("securityhealth", "Windows 安全中心"),
        ("systemtoast", "Windows 系统"),
    ];
    for (needle, name) in MAP {
        if low.contains(needle) {
            return (*name).into();
        }
    }
    raw.split(&['\\', '!', '.'][..])
        .rfind(|s| !s.is_empty())
        .unwrap_or("系统通知")
        .to_string()
}

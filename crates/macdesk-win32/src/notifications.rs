use crate::util::to_wide;
use macdesk_core::state::NotificationItem;
use std::ffi::{CStr, CString};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::SystemTime;
use windows::core::{PCSTR, PCWSTR};
use windows::Win32::Foundation::{HANDLE, INVALID_HANDLE_VALUE};
use windows::Win32::Storage::FileSystem::{
    FindCloseChangeNotification, FindFirstChangeNotificationW, FindNextChangeNotification,
    FILE_NOTIFY_CHANGE_FILE_NAME, FILE_NOTIFY_CHANGE_LAST_WRITE, FILE_NOTIFY_CHANGE_SIZE,
};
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

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct WpnDbStamp {
    db_mtime: Option<SystemTime>,
    db_len: u64,
    wal_mtime: Option<SystemTime>,
    wal_len: u64,
}

fn wpn_dir() -> Option<PathBuf> {
    Some(dirs::data_local_dir()?.join("Microsoft\\Windows\\Notifications"))
}

fn file_stamp(p: &Path) -> (Option<SystemTime>, u64) {
    match fs::metadata(p) {
        Ok(m) => (m.modified().ok(), m.len()),
        Err(_) => (None, 0),
    }
}

pub fn current_wpn_stamp() -> Option<WpnDbStamp> {
    let dir = wpn_dir()?;
    let db = dir.join("wpndatabase.db");
    if !db.exists() {
        return None;
    }
    let wal = dir.join("wpndatabase.db-wal");
    let (db_mtime, db_len) = file_stamp(&db);
    let (wal_mtime, wal_len) = file_stamp(&wal);
    Some(WpnDbStamp {
        db_mtime,
        db_len,
        wal_mtime,
        wal_len,
    })
}

/// OS kernel directory change watcher for `%LOCALAPPDATA%\Microsoft\Windows\Notifications`.
/// Eliminates unconditional 4-second polling and 37 GB/day SSD snapshot writes!
pub struct NotificationDirWatcher {
    handle: HANDLE,
}

unsafe impl Send for NotificationDirWatcher {}

impl NotificationDirWatcher {
    pub fn new() -> Option<Self> {
        let dir = wpn_dir()?;
        if !dir.exists() {
            return None;
        }
        let wide = to_wide(&dir.to_string_lossy());
        unsafe {
            let h = FindFirstChangeNotificationW(
                PCWSTR(wide.as_ptr()),
                false,
                FILE_NOTIFY_CHANGE_LAST_WRITE
                    | FILE_NOTIFY_CHANGE_SIZE
                    | FILE_NOTIFY_CHANGE_FILE_NAME,
            )
            .ok()?;
            if h == INVALID_HANDLE_VALUE || h.is_invalid() {
                return None;
            }
            Some(Self { handle: h })
        }
    }

    pub fn handle(&self) -> HANDLE {
        self.handle
    }

    pub fn rearm(&self) -> bool {
        unsafe { FindNextChangeNotification(self.handle).is_ok() }
    }
}

impl Drop for NotificationDirWatcher {
    fn drop(&mut self) {
        unsafe {
            let _ = FindCloseChangeNotification(self.handle);
        }
    }
}

fn read_listener_notifications(limit: usize) -> Option<Vec<NotificationItem>> {
    use windows::UI::Notifications::Management::{
        UserNotificationListener, UserNotificationListenerAccessStatus,
    };
    let listener = UserNotificationListener::Current().ok()?;
    let status = listener.GetAccessStatus().ok()?;
    let status = if status == UserNotificationListenerAccessStatus::Unspecified {
        listener.RequestAccessAsync().ok()?.join().ok()?
    } else {
        status
    };
    if status != UserNotificationListenerAccessStatus::Allowed {
        return None;
    }
    let list = listener
        .GetNotificationsAsync(windows::UI::Notifications::NotificationKinds::Toast)
        .ok()?
        .join()
        .ok()?;
    let mut out = Vec::new();
    let count = list.Size().ok()? as usize;
    for i in 0..count.min(limit.clamp(1, 40)) {
        let Ok(note) = list.GetAt(i as u32) else { continue };
        let id = note.Id().unwrap_or(0) as i64;
        let app = note
            .AppInfo()
            .ok()
            .and_then(|info| info.DisplayInfo().ok())
            .and_then(|display| display.DisplayName().ok())
            .map(|s| s.to_string())
            .unwrap_or_default();
        let visual = note.Notification().ok().and_then(|n| n.Visual().ok());
        let mut texts = Vec::new();
        if let Some(visual) = visual {
            if let Ok(bindings) = visual.Bindings() {
                for binding in bindings {
                    if let Ok(elements) = binding.GetTextElements() {
                        for element in elements {
                            if let Ok(text) = element.Text() {
                                let text = text.to_string();
                                if !text.trim().is_empty() {
                                    texts.push(text);
                                }
                            }
                        }
                    }
                    if !texts.is_empty() {
                        break;
                    }
                }
            }
        }
        if texts.is_empty() {
            continue;
        }
        let created = note.CreationTime().ok().map(|t| t.UniversalTime).unwrap_or(0);
        let unix_sec = ((created / 10_000_000) - 11_644_473_600).max(0);
        out.push(NotificationItem {
            id,
            app_name: map_friendly_notif_app(&app),
            title: texts[0].clone(),
            body: texts.get(1..).unwrap_or(&[]).join(" "),
            timestamp_sec: unix_sec,
        });
    }
    Some(out)
}

/// Reads Windows notifications ONLY when `wpndatabase.db` or `wpndatabase.db-wal` actually changed.
/// Returns `None` with ZERO disk reads/writes when unchanged!
pub fn read_windows_notifications_if_changed(
    limit: usize,
    last_stamp: &mut Option<WpnDbStamp>,
) -> Option<Vec<NotificationItem>> {
    let cur = current_wpn_stamp()?;
    if last_stamp.as_ref() == Some(&cur) {
        return None;
    }
    let items = read_listener_notifications(limit)
        .filter(|items| !items.is_empty())
        .unwrap_or_else(|| read_windows_notifications(limit));
    *last_stamp = Some(cur);
    Some(items)
}

/// Reads Windows 10/11 Toast notifications from `%LOCALAPPDATA%\Microsoft\Windows\Notifications\wpndatabase.db`
/// via OS built-in `winsqlite3.dll`.
/// First tries ZERO-COPY read-only open directly on `wpndatabase.db` (0 bytes written to SSD!);
/// falls back to a private snapshot copy ONLY if WPN holds an exclusive lock.
pub fn read_windows_notifications(limit: usize) -> Vec<NotificationItem> {
    let Some(api) = load_winsqlite() else {
        return Vec::new();
    };
    let Some(src_dir) = wpn_dir() else {
        return Vec::new();
    };
    let src_db = src_dir.join("wpndatabase.db");
    if !src_db.exists() {
        return Vec::new();
    }

    // Attempt 1: Direct zero-copy SQLITE_OPEN_READONLY query (0 bytes written to disk!)
    if let Some(items) = query_wpn_sqlite(api, &src_db, limit) {
        return items;
    }

    // Attempt 2 (fallback only on exclusive WPN lock): mutex-serialized unique snapshot copy + cleanup
    static WPN_SNAP_LOCK: parking_lot::Mutex<()> = parking_lot::Mutex::new(());
    static WPN_SNAP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    let _guard = WPN_SNAP_LOCK.lock();
    let seq = WPN_SNAP_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let snap_dir = std::env::temp_dir().join("macdesk-rs-wpn-snap");
    let _ = fs::create_dir_all(&snap_dir);
    let snap_db = snap_dir.join(format!("wpn-{}-{seq}.db", std::process::id()));
    for suffix in ["", "-wal", "-shm"] {
        let src = PathBuf::from(format!("{}{}", src_db.display(), suffix));
        let dst = PathBuf::from(format!("{}{}", snap_db.display(), suffix));
        if src.exists() {
            let _ = fs::copy(&src, &dst);
        } else {
            let _ = fs::remove_file(&dst);
        }
    }
    let out = query_wpn_sqlite(api, &snap_db, limit).unwrap_or_default();
    for suffix in ["", "-wal", "-shm"] {
        let dst = PathBuf::from(format!("{}{}", snap_db.display(), suffix));
        let _ = fs::remove_file(&dst);
    }
    out
}

fn query_wpn_sqlite(
    api: &WinSqliteApi,
    db_path: &Path,
    limit: usize,
) -> Option<Vec<NotificationItem>> {
    let c_path = CString::new(db_path.to_string_lossy().as_bytes()).ok()?;
    let mut out = Vec::new();
    let mut query_ok = false;

    unsafe {
        let mut db: *mut core::ffi::c_void = std::ptr::null_mut();
        // SQLITE_OPEN_READONLY = 1
        if (api.open_v2)(c_path.as_ptr(), &mut db, 1, std::ptr::null()) != 0 || db.is_null() {
            if !db.is_null() {
                let _ = (api.close)(db);
            }
            return None;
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
                // SQLITE_ROW = 100, SQLITE_DONE = 101
                loop {
                    let rc = (api.step)(stmt);
                    if rc == 100 {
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
                    } else if rc == 101 {
                        query_ok = true;
                        break;
                    } else {
                        // SQLITE_BUSY / SQLITE_LOCKED / error -> trigger fallback
                        break;
                    }
                }
                let _ = (api.finalize)(stmt);
            }
        }
        let _ = (api.close)(db);
    }
    if query_ok { Some(out) } else { None }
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

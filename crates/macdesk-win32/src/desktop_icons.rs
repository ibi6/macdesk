//! Remember desktop icon positions around work-area changes, then put them back.

use crate::windows::find_desktop_list_view;
use parking_lot::Mutex;
use std::collections::HashMap;
use windows::Win32::Foundation::{CloseHandle, HWND, LPARAM, WPARAM};
use windows::Win32::System::Memory::{
    VirtualAllocEx, VirtualFreeEx, MEM_COMMIT, MEM_RELEASE, MEM_RESERVE, PAGE_READWRITE,
};
use windows::Win32::System::Threading::{
    OpenProcess, PROCESS_QUERY_INFORMATION, PROCESS_VM_OPERATION, PROCESS_VM_READ, PROCESS_VM_WRITE,
};
use windows::Win32::UI::WindowsAndMessaging::{GetWindowThreadProcessId, SendMessageW};

const LVM_GETITEMCOUNT: u32 = 0x1004;
const LVM_GETITEMTEXTW: u32 = 0x1073;
const LVM_GETITEMPOSITION: u32 = 0x1010;
const LVM_SETITEMPOSITION32: u32 = 0x1031;

#[derive(Clone, Copy)]
struct Point {
    x: i32,
    y: i32,
}

static SAVED: Mutex<Option<HashMap<String, Point>>> = Mutex::new(None);

unsafe fn read_icon_rows(lv: HWND) -> Vec<(i32, String, Point)> {
    unsafe {
        let mut pid = 0u32;
        GetWindowThreadProcessId(lv, Some(&mut pid));
        let Ok(process) = OpenProcess(
            PROCESS_QUERY_INFORMATION | PROCESS_VM_OPERATION | PROCESS_VM_READ | PROCESS_VM_WRITE,
            false,
            pid,
        ) else {
            return Vec::new();
        };
        let count = SendMessageW(lv, LVM_GETITEMCOUNT, Some(WPARAM(0)), Some(LPARAM(0))).0 as i32;
        let mut out = Vec::new();
        if count <= 0 || count > 4096 {
            let _ = CloseHandle(process);
            return out;
        }
        let remote = VirtualAllocEx(
            process,
            None,
            1024,
            MEM_COMMIT | MEM_RESERVE,
            PAGE_READWRITE,
        );
        if remote.is_null() {
            let _ = CloseHandle(process);
            return out;
        }
        for i in 0..count {
            let mut item = [0u8; 88];
            item[0..4].copy_from_slice(&1u32.to_le_bytes());
            item[4..8].copy_from_slice(&i.to_le_bytes());
            let text_ptr = (remote as usize + 64) as u64;
            item[24..32].copy_from_slice(&text_ptr.to_le_bytes());
            item[32..36].copy_from_slice(&260u32.to_le_bytes());
            let _ = windows::Win32::System::Diagnostics::Debug::WriteProcessMemory(
                process,
                remote,
                item.as_ptr() as _,
                item.len(),
                None,
            );
            let _ = SendMessageW(lv, LVM_GETITEMTEXTW, Some(WPARAM(i as usize)), Some(LPARAM(remote as isize)));
            let mut text = [0u16; 260];
            let _ = windows::Win32::System::Diagnostics::Debug::ReadProcessMemory(
                process,
                (remote as usize + 64) as _,
                text.as_mut_ptr() as _,
                text.len() * 2,
                None,
            );
            let name =
                String::from_utf16_lossy(&text[..text.iter().position(|&c| c == 0).unwrap_or(0)]);
            let _ = SendMessageW(
                lv,
                LVM_GETITEMPOSITION,
                Some(WPARAM(i as usize)),
                Some(LPARAM(remote as isize)),
            );
            let mut pos = [0u8; 8];
            let _ = windows::Win32::System::Diagnostics::Debug::ReadProcessMemory(
                process,
                remote,
                pos.as_mut_ptr() as _,
                8,
                None,
            );
            if !name.is_empty() {
                out.push((
                    i,
                    name,
                    Point {
                        x: i32::from_le_bytes(pos[0..4].try_into().unwrap()),
                        y: i32::from_le_bytes(pos[4..8].try_into().unwrap()),
                    },
                ));
            }
        }
        let _ = VirtualFreeEx(process, remote, 0, MEM_RELEASE);
        let _ = CloseHandle(process);
        out
    }
}

unsafe fn write_icons(lv: HWND, saved: &HashMap<String, Point>) {
    unsafe {
        let mut pid = 0u32;
        GetWindowThreadProcessId(lv, Some(&mut pid));
        let Ok(process) = OpenProcess(
            PROCESS_QUERY_INFORMATION | PROCESS_VM_OPERATION | PROCESS_VM_READ | PROCESS_VM_WRITE,
            false,
            pid,
        ) else {
            return;
        };
        let remote = VirtualAllocEx(process, None, 8, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);
        if remote.is_null() {
            let _ = CloseHandle(process);
            return;
        }
        for (i, name, now) in read_icon_rows(lv) {
            let Some(old) = saved.get(&name) else {
                continue;
            };
            if old.x == now.x && old.y == now.y {
                continue;
            }
            let mut pos = [0u8; 8];
            pos[0..4].copy_from_slice(&old.x.to_le_bytes());
            pos[4..8].copy_from_slice(&old.y.to_le_bytes());
            let _ = windows::Win32::System::Diagnostics::Debug::WriteProcessMemory(
                process,
                remote,
                pos.as_ptr() as _,
                8,
                None,
            );
            let _ = SendMessageW(
                lv,
                LVM_SETITEMPOSITION32,
                Some(WPARAM(i as usize)),
                Some(LPARAM(remote as isize)),
            );
        }
        let _ = VirtualFreeEx(process, remote, 0, MEM_RELEASE);
        let _ = CloseHandle(process);
    }
}

pub fn remember() {
    let Some(lv) = find_desktop_list_view() else {
        return;
    };
    let icons = unsafe { read_icon_rows(lv) }
        .into_iter()
        .map(|(_, name, point)| (name, point))
        .collect::<HashMap<_, _>>();
    if !icons.is_empty() {
        *SAVED.lock() = Some(icons);
    }
}

pub fn restore() {
    let Some(saved) = SAVED.lock().clone() else {
        return;
    };
    let Some(lv) = find_desktop_list_view() else {
        return;
    };
    unsafe { write_icons(lv, &saved) };
}

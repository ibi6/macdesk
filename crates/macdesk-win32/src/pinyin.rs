//! Convert Chinese app names to pinyin with the system ICU library. No dictionary is shipped.

use std::collections::HashMap;
use std::sync::Mutex;
use windows::core::{s, w};
use windows::Win32::System::LibraryLoader::{
    GetProcAddress, LoadLibraryExW, LOAD_LIBRARY_SEARCH_SYSTEM32,
};

const POLYPHONES: &str = "乐le/yue 长chang/zhang 行xing/hang 重zhong/chong 调diao/tiao 会hui/kuai 传chuan/zhuan 藏cang/zang 率lv/shuai 单dan/shan 朝chao/zhao 校xiao/jiao 觉jue/jiao 大da/dai 都dou/du 还hai/huan 便bian/pian 参can/shen 曾ceng/zeng 差cha/chai 弹dan/tan 度du/duo 给gei/ji 盛sheng/cheng 识shi/zhi 省sheng/xing 说shuo/shui 宿su/xiu 提ti/di 降jiang/xiang 角jiao/jue 解jie/xie 露lu/lou 落luo/la 模mo/mu 屏ping/bing 强qiang/jiang 色se/shai 熟shu/shou 数shu/shuo 属shu/zhu 折zhe/she 着zhe/zhao/zhuo 扎za/zha 择ze/zhai 粘zhan/nian 系xi/ji 血xue/xie 薄bao/bo 圈quan/juan 卡ka/qia 车che/ju 查cha/zha 奇qi/ji 夹jia/ga 堡bao/bu 泊bo/po 秘mi/bi 脉mai/mo 什shen/shi 钥yao/yue 银yin 行xing/hang";

type Open = unsafe extern "C" fn(
    *const u16,
    i32,
    i32,
    *const u16,
    i32,
    *mut core::ffi::c_void,
    *mut i32,
) -> *mut core::ffi::c_void;
type Trans = unsafe extern "C" fn(
    *const core::ffi::c_void,
    *mut u16,
    *mut i32,
    i32,
    i32,
    *mut i32,
    *mut i32,
);

static ICU: Mutex<Option<Option<(usize, Trans)>>> = Mutex::new(None);
static CACHE: Mutex<Option<HashMap<String, String>>> = Mutex::new(None);

fn load() -> Option<(usize, Trans)> {
    unsafe {
        let module = LoadLibraryExW(w!("icu.dll"), None, LOAD_LIBRARY_SEARCH_SYSTEM32).ok()?;
        let open: Open = std::mem::transmute(GetProcAddress(module, s!("utrans_openU"))?);
        let trans: Trans = std::mem::transmute(GetProcAddress(module, s!("utrans_transUChars"))?);
        let id: Vec<u16> = "Han-Latin; NFD; [[:Mn:]-[\u{308}]] Remove; NFC"
            .encode_utf16()
            .collect();
        let mut err = 0;
        let handle = open(
            id.as_ptr(),
            id.len() as i32,
            0,
            std::ptr::null(),
            0,
            std::ptr::null_mut(),
            &mut err,
        );
        (err <= 0 && !handle.is_null()).then_some((handle as usize, trans))
    }
}

fn latin(text: &str) -> Option<String> {
    let mut slot = ICU.lock().unwrap();
    let (handle, trans) = (*slot.get_or_insert_with(load))?;
    let mut buf: Vec<u16> = text.encode_utf16().collect();
    let (mut len, mut limit, mut err) = (buf.len() as i32, buf.len() as i32, 0);
    buf.resize(buf.len() * 8 + 16, 0);
    unsafe {
        trans(
            handle as _,
            buf.as_mut_ptr(),
            &mut len,
            buf.len() as i32,
            0,
            &mut limit,
            &mut err,
        );
    }
    (err <= 0).then(|| String::from_utf16_lossy(&buf[..(len.max(0) as usize).min(buf.len())]))
}

fn normalize(raw: &str) -> String {
    raw.replace('ü', "v")
        .chars()
        .filter(|c| c.is_ascii_lowercase())
        .collect()
}

/// Space-separated readings for each Han character. Extra pronunciations are joined with `/`.
pub fn reading(name: &str) -> String {
    {
        let cache = CACHE.lock().unwrap();
        if let Some(hit) = cache.as_ref().and_then(|map| map.get(name)) {
            return hit.clone();
        }
    }
    let chars: Vec<char> = name.chars().filter(|c| macdesk_core::pinyin::han(*c)).collect();
    let value = if chars.is_empty() {
        String::new()
    } else {
        let joined = chars.iter().map(|c| c.to_string()).collect::<Vec<_>>().join(" ");
        let converted = latin(&joined).unwrap_or_default();
        let parts: Vec<&str> = converted.split(' ').collect();
        if parts.len() != chars.len() {
            String::new()
        } else {
            chars
                .iter()
                .zip(parts)
                .map(|(ch, raw)| {
                    let mut readings = Vec::new();
                    let primary = normalize(raw);
                    if !primary.is_empty() {
                        readings.push(primary.clone());
                    }
                    if let Some(extra) = POLYPHONES.split(' ').find_map(|item| item.strip_prefix(*ch)) {
                        for item in extra.split('/') {
                            let item = normalize(item);
                            if !item.is_empty() && !readings.iter().any(|old| old == &item) {
                                readings.push(item);
                            }
                        }
                    }
                    if readings.is_empty() {
                        "?".into()
                    } else {
                        readings.join("/")
                    }
                })
                .collect::<Vec<_>>()
                .join(" ")
        }
    };
    CACHE
        .lock()
        .unwrap()
        .get_or_insert_with(HashMap::new)
        .insert(name.to_owned(), value.clone());
    value
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn icu_reads_common_app_names() {
        let wechat = reading("微信");
        assert!(wechat.contains("wei") && wechat.contains("xin"), "{wechat}");
        assert!(reading("Word").is_empty());
        assert_eq!(
            macdesk_core::pinyin::hit("微信", &wechat, "wx"),
            Some(0)
        );
    }
}

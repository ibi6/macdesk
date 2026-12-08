use crate::util::hwnd_from_isize;
use macdesk_core::dock_metrics::ScreenRect;
use std::collections::HashMap;
use windows::Win32::Foundation::RECT;
use windows::Win32::Graphics::Dwm::{
    DwmQueryThumbnailSourceSize, DwmRegisterThumbnail, DwmUnregisterThumbnail,
    DwmUpdateThumbnailProperties, DWM_THUMBNAIL_PROPERTIES, DWM_TNP_OPACITY,
    DWM_TNP_RECTDESTINATION, DWM_TNP_RECTSOURCE, DWM_TNP_SOURCECLIENTAREAONLY, DWM_TNP_VISIBLE,
};

#[derive(Debug, Clone, Copy)]
pub struct ThumbSlot {
    pub src_hwnd: isize,
    pub dst_rect: ScreenRect,
    /// Optional normalized source crop `(x0, y0, x1, y1)` in `[0.0, 1.0]` for Cockpit `自定景框`!
    pub src_crop: Option<(f32, f32, f32, f32)>,
}

/// Hardware-composited DWM live window thumbnail manager for Dock hover previews & Stage Wall Cockpit.
#[derive(Default)]
pub struct DwmThumbManager {
    thumbs: HashMap<isize, isize>, // src_hwnd -> HTHUMBNAIL
}

impl DwmThumbManager {
    pub fn clear(&mut self) {
        unsafe {
            for (_, th) in self.thumbs.drain() {
                let _ = DwmUnregisterThumbnail(th);
            }
        }
    }

    pub fn sync_slots(&mut self, dest_hwnd: isize, slots: &[(isize, ScreenRect)]) {
        let wrapped: Vec<ThumbSlot> = slots
            .iter()
            .map(|&(src_hwnd, dst_rect)| ThumbSlot {
                src_hwnd,
                dst_rect,
                src_crop: None,
            })
            .collect();
        self.sync_slots_ex(dest_hwnd, &wrapped);
    }

    pub fn sync_slots_ex(&mut self, dest_hwnd: isize, slots: &[ThumbSlot]) {
        let dest = hwnd_from_isize(dest_hwnd);
        let live: std::collections::HashSet<isize> = slots.iter().map(|s| s.src_hwnd).collect();

        self.thumbs.retain(|src, th| {
            if !live.contains(src) {
                unsafe {
                    let _ = DwmUnregisterThumbnail(*th);
                }
                false
            } else {
                true
            }
        });

        for slot in slots {
            let th = match self.thumbs.get(&slot.src_hwnd).copied() {
                Some(existing) => existing,
                None => unsafe {
                    match DwmRegisterThumbnail(dest, hwnd_from_isize(slot.src_hwnd)) {
                        Ok(h) => {
                            self.thumbs.insert(slot.src_hwnd, h);
                            h
                        }
                        Err(_) => continue,
                    }
                },
            };

            let src_size = unsafe { DwmQueryThumbnailSourceSize(th).ok() };
            let (rc_src, use_src, fitted) = if let (Some(crop), Some(sz)) = (slot.src_crop, src_size)
            {
                if sz.cx > 20 && sz.cy > 20 {
                    let r = RECT {
                        left: (sz.cx as f32 * crop.0.clamp(0.0, 0.9)).round() as i32,
                        top: (sz.cy as f32 * crop.1.clamp(0.0, 0.9)).round() as i32,
                        right: (sz.cx as f32 * crop.2.clamp(0.1, 1.0)).round() as i32,
                        bottom: (sz.cy as f32 * crop.3.clamp(0.1, 1.0)).round() as i32,
                    };
                    let sw = (r.right - r.left).max(1) as f32;
                    let sh = (r.bottom - r.top).max(1) as f32;
                    (r, true, fit_dims(sw, sh, slot.dst_rect))
                } else {
                    (RECT::default(), false, slot.dst_rect)
                }
            } else if let Some(sz) = src_size {
                if sz.cx > 0 && sz.cy > 0 {
                    (
                        RECT::default(),
                        false,
                        fit_dims(sz.cx as f32, sz.cy as f32, slot.dst_rect),
                    )
                } else {
                    (RECT::default(), false, slot.dst_rect)
                }
            } else {
                (RECT::default(), false, slot.dst_rect)
            };

            let mut flags = DWM_TNP_RECTDESTINATION
                | DWM_TNP_VISIBLE
                | DWM_TNP_OPACITY
                | DWM_TNP_SOURCECLIENTAREAONLY;
            if use_src {
                flags |= DWM_TNP_RECTSOURCE;
            }

            let props = DWM_THUMBNAIL_PROPERTIES {
                dwFlags: flags,
                rcDestination: RECT {
                    left: fitted.left,
                    top: fitted.top,
                    right: fitted.right,
                    bottom: fitted.bottom,
                },
                rcSource: rc_src,
                opacity: 255,
                fVisible: true.into(),
                fSourceClientAreaOnly: false.into(),
            };
            unsafe {
                let _ = DwmUpdateThumbnailProperties(th, &props);
            }
        }
    }
}

impl Drop for DwmThumbManager {
    fn drop(&mut self) {
        self.clear();
    }
}

fn fit_dims(sw: f32, sh: f32, dst: ScreenRect) -> ScreenRect {
    let dw = dst.width().max(1) as f32;
    let dh = dst.height().max(1) as f32;
    let scale = (dw / sw).min(dh / sh);
    let rw = (sw * scale).round() as i32;
    let rh = (sh * scale).round() as i32;
    let ox = dst.left + ((dst.width() - rw) / 2);
    let oy = dst.top + ((dst.height() - rh) / 2);
    ScreenRect {
        left: ox,
        top: oy,
        right: ox + rw,
        bottom: oy + rh,
    }
}

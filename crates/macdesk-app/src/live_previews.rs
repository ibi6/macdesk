//! UI ownership of hidden Dock previews. A late frame or completion belongs to a
//! specific capture session, never to whichever window happens to reuse the handle.
use crate::views::popovers::ActivePopover;
use crate::worker::{LiveKind, LiveRequest, WorkerCommand};
use macdesk_core::compatibility::native_compatibility_app;
use macdesk_core::config::{DockConfig, MacDeskConfig};
use macdesk_core::state::AppSnapshot;
use std::collections::HashSet;

#[derive(Default)]
pub struct DockPreviews {
    current: Option<LiveRequest>,
    attempted: HashSet<(isize, u32)>,
}

impl DockPreviews {
    pub fn owns(&self, request: &LiveRequest) -> bool {
        self.current
            .as_ref()
            .is_some_and(|current| current.same(request))
    }

    pub fn ended(&mut self, request: &LiveRequest) -> bool {
        if !self.owns(request) {
            return false;
        }
        self.current = None;
        self.attempted.insert((request.hwnd, request.pid));
        true
    }

    /// Activation needs the original window state before focusing, minimizing or closing it.
    pub fn stop_for_action(&mut self, hwnd: isize) {
        if let Some(request) = self.current.take_if(|req| req.hwnd == hwnd) {
            request.cancel();
            macdesk_win32::window_preview::restore_offscreen_preview(hwnd);
            self.attempted.insert((hwnd, request.pid));
        }
    }

    pub fn reconcile(
        &mut self,
        cfg: &MacDeskConfig,
        secondary: Option<&DockConfig>,
        snap: &AppSnapshot,
        active: &ActivePopover,
        locked: bool,
        send: impl FnOnce(WorkerCommand),
    ) -> bool {
        let dock = secondary.unwrap_or(&cfg.dock);
        let deck = match active {
            ActivePopover::DockPreview { hwnds, .. }
                if dock.enabled
                    && dock.show_preview
                    && dock.experimental_live_minimized
                    && !locked
                    && !snap.shell_suspended() =>
            {
                &hwnds[..hwnds.len().min(5)]
            }
            _ => &[][..],
        };
        let wanted = |hwnd, pid| {
            deck.iter().any(|item| item.0 == hwnd)
                && !snap.windows.iter().any(|w| w.hwnd == hwnd && w.pid != pid)
        };
        self.attempted.retain(|&(hwnd, pid)| wanted(hwnd, pid));
        if let Some(request) = self.current.as_ref() {
            if wanted(request.hwnd, request.pid) {
                return false;
            }
            request.cancel();
        }
        let stopped = self.current.take().is_some();
        for &(hwnd, _, _) in deck {
            let Some(win) = snap.windows.iter().find(|w| w.hwnd == hwnd) else {
                continue;
            };
            if !win.minimized
                || win.pid == 0
                || self.attempted.contains(&(hwnd, win.pid))
                || native_compatibility_app(&cfg.compatibility, &win.exe_path)
                || !macdesk_win32::window_preview::supports_live_minimized_preview(&win.exe_path)
            {
                continue;
            }
            let request = LiveRequest::new(LiveKind::Dock, hwnd, win.pid);
            self.current = Some(request.clone());
            send(WorkerCommand::StartLive(request));
            return true;
        }
        stopped
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use macdesk_core::state::WindowInfo;

    fn fixture() -> (MacDeskConfig, AppSnapshot, ActivePopover) {
        let mut cfg: MacDeskConfig = serde_json::from_str("{}").unwrap();
        cfg.dock.enabled = true;
        cfg.dock.show_preview = true;
        cfg.dock.secondary_enabled = true;
        cfg.dock.experimental_live_minimized = true;
        cfg.dock.normalize_preview_modes();
        let mut snap = AppSnapshot::default();
        snap.windows.push(WindowInfo {
            hwnd: 42,
            pid: 321,
            minimized: true,
            exe_path: r"C:\Apps\chrome.exe".into(),
            ..Default::default()
        });
        let panel = ActivePopover::DockPreview {
            source_uid: "app".into(),
            anchor_x: 0.0,
            app_name: "Chrome".into(),
            hwnds: vec![(42, "test".into(), false)],
        };
        (cfg, snap, panel)
    }

    #[test]
    fn late_end_does_not_untrack_the_next_hover_or_skip_its_stop() {
        let (cfg, snap, panel) = fixture();
        let mut host = DockPreviews::default();
        let mut starts = Vec::new();
        let mut tick = |host: &mut DockPreviews, panel: &ActivePopover| {
            host.reconcile(&cfg, None, &snap, panel, false, |cmd| {
                if let WorkerCommand::StartLive(req) = cmd {
                    starts.push(req);
                }
            });
        };
        tick(&mut host, &panel);
        tick(&mut host, &ActivePopover::None);
        tick(&mut host, &panel);
        let old = starts[0].clone();
        let new = starts[1].clone();
        assert!(old.stopped() && !new.stopped());
        assert!(!host.ended(&old));
        assert!(host.owns(&new));
        host.reconcile(&cfg, None, &snap, &ActivePopover::None, false, |_| panic!());
        assert!(new.stopped());
        assert!(host.current.is_none());
    }

    #[test]
    fn secondary_live_preview_honors_all_six_inheritance_combinations() {
        let (mut cfg, snap, panel) = fixture();
        for primary in [false, true] {
            for setting in [None, Some(false), Some(true)] {
                cfg.dock.show_preview = primary;
                cfg.dock.secondary.show_preview = setting;
                let secondary = cfg.dock.for_secondary();
                for (source, expected) in [
                    (None, primary),
                    (Some(&secondary), setting.unwrap_or(primary)),
                ] {
                    let mut host = DockPreviews::default();
                    let mut starts = 0;
                    host.reconcile(&cfg, source, &snap, &panel, false, |_| starts += 1);
                    assert_eq!(starts, usize::from(expected));
                    host.reconcile(&cfg, source, &snap, &panel, true, |_| panic!());
                    assert!(host.current.is_none());
                }
            }
        }
    }
}

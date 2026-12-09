use macdesk_core::state::MediaState;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use windows::Foundation::TypedEventHandler;
use windows::Media::Control::{
    CurrentSessionChangedEventArgs, GlobalSystemMediaTransportControlsSession,
    GlobalSystemMediaTransportControlsSessionManager,
    GlobalSystemMediaTransportControlsSessionPlaybackStatus, MediaPropertiesChangedEventArgs,
    PlaybackInfoChangedEventArgs,
};
use windows::Win32::Foundation::HANDLE;
use windows::Win32::System::Threading::SetEvent;
use windows::Win32::UI::Input::KeyboardAndMouse::{
    keybd_event, KEYBD_EVENT_FLAGS, KEYEVENTF_KEYUP, VK_MEDIA_NEXT_TRACK, VK_MEDIA_PLAY_PAUSE,
    VK_MEDIA_PREV_TRACK,
};

/// Persistent WinRT SMTC watcher: obtains `SessionManager` ONCE and binds OS event callbacks
/// (`CurrentSessionChanged` / `PlaybackInfoChanged` / `MediaPropertiesChanged`) to signal `wake_event`
/// — ZERO periodic `RequestAsync().join()` polling, with full `EventRegistrationToken` revocation on Drop!
pub struct MediaWatcher {
    mgr: GlobalSystemMediaTransportControlsSessionManager,
    mgr_token: Option<i64>,
    bound_app_id: String,
    wake_raw: isize,
    alive: Arc<AtomicBool>,
    session_guard: Option<(GlobalSystemMediaTransportControlsSession, Option<i64>, Option<i64>)>,
}

unsafe impl Send for MediaWatcher {}

impl MediaWatcher {
    pub fn new(wake_event: HANDLE) -> Option<Self> {
        let mgr = GlobalSystemMediaTransportControlsSessionManager::RequestAsync()
            .ok()?
            .join()
            .ok()?;
        let wake_raw = wake_event.0 as isize;
        let alive = Arc::new(AtomicBool::new(true));
        let alive_cb = alive.clone();
        let mgr_token = mgr
            .CurrentSessionChanged(&TypedEventHandler::<
                GlobalSystemMediaTransportControlsSessionManager,
                CurrentSessionChangedEventArgs,
            >::new(move |_, _| {
                if alive_cb.load(Ordering::Acquire) {
                    unsafe {
                        let _ = SetEvent(HANDLE(wake_raw as *mut _));
                    }
                }
                Ok(())
            }))
            .ok();
        Some(Self {
            mgr,
            mgr_token,
            bound_app_id: String::new(),
            wake_raw,
            alive,
            session_guard: None,
        })
    }

    fn detach_session(&mut self) {
        if let Some((sess, t_play, t_prop)) = self.session_guard.take() {
            if let Some(t) = t_play {
                let _ = sess.RemovePlaybackInfoChanged(t);
            }
            if let Some(t) = t_prop {
                let _ = sess.RemoveMediaPropertiesChanged(t);
            }
        }
        self.bound_app_id.clear();
    }

    pub fn read_state(&mut self) -> MediaState {
        let Ok(session) = self.mgr.GetCurrentSession() else {
            self.detach_session();
            return MediaState::default();
        };
        let app_name = session
            .SourceAppUserModelId()
            .map(|s| s.to_string())
            .unwrap_or_default();
        if app_name != self.bound_app_id || self.session_guard.is_none() {
            self.detach_session();
            let w1 = self.wake_raw;
            let a1 = self.alive.clone();
            let t_play = session
                .PlaybackInfoChanged(&TypedEventHandler::<
                    GlobalSystemMediaTransportControlsSession,
                    PlaybackInfoChangedEventArgs,
                >::new(move |_, _| {
                    if a1.load(Ordering::Acquire) {
                        unsafe {
                            let _ = SetEvent(HANDLE(w1 as *mut _));
                        }
                    }
                    Ok(())
                }))
                .ok();
            let w2 = self.wake_raw;
            let a2 = self.alive.clone();
            let t_prop = session
                .MediaPropertiesChanged(&TypedEventHandler::<
                    GlobalSystemMediaTransportControlsSession,
                    MediaPropertiesChangedEventArgs,
                >::new(move |_, _| {
                    if a2.load(Ordering::Acquire) {
                        unsafe {
                            let _ = SetEvent(HANDLE(w2 as *mut _));
                        }
                    }
                    Ok(())
                }))
                .ok();
            self.bound_app_id = app_name.clone();
            self.session_guard = Some((session.clone(), t_play, t_prop));
        }
        read_session_state(&session, app_name)
    }
}

impl Drop for MediaWatcher {
    fn drop(&mut self) {
        self.alive.store(false, Ordering::Release);
        self.detach_session();
        if let Some(t) = self.mgr_token.take() {
            let _ = self.mgr.RemoveCurrentSessionChanged(t);
        }
    }
}

fn read_session_state(
    session: &windows::Media::Control::GlobalSystemMediaTransportControlsSession,
    app_name: String,
) -> MediaState {
    let playing = session
        .GetPlaybackInfo()
        .and_then(|p| p.PlaybackStatus())
        .map(|s| s == GlobalSystemMediaTransportControlsSessionPlaybackStatus::Playing)
        .unwrap_or(false);

    let (title, artist) = session
        .TryGetMediaPropertiesAsync()
        .ok()
        .and_then(|o| o.join().ok())
        .map(|props| {
            (
                props.Title().map(|s| s.to_string()).unwrap_or_default(),
                props.Artist().map(|s| s.to_string()).unwrap_or_default(),
            )
        })
        .unwrap_or_default();

    let (pos_sec, dur_sec) = session
        .GetTimelineProperties()
        .ok()
        .map(|tl| {
            let pos = tl.Position().map(|d| d.Duration as f64 / 10_000_000.0).unwrap_or(0.0);
            let end = tl.EndTime().map(|d| d.Duration as f64 / 10_000_000.0).unwrap_or(0.0);
            (pos.max(0.0), end.max(0.0))
        })
        .unwrap_or((0.0, 0.0));

    MediaState {
        active: !title.is_empty() || playing,
        playing,
        title,
        artist,
        app_name,
        pos_sec,
        dur_sec,
    }
}

pub fn query_media_state() -> MediaState {
    let Ok(op) = GlobalSystemMediaTransportControlsSessionManager::RequestAsync() else {
        return MediaState::default();
    };
    let Ok(mgr) = op.join() else {
        return MediaState::default();
    };
    let Ok(session) = mgr.GetCurrentSession() else {
        return MediaState::default();
    };
    let app_name = session
        .SourceAppUserModelId()
        .map(|s| s.to_string())
        .unwrap_or_default();
    read_session_state(&session, app_name)
}

pub fn media_control(action: &str) {
    if let Ok(op) = GlobalSystemMediaTransportControlsSessionManager::RequestAsync() {
        if let Ok(mgr) = op.join() {
            if let Ok(session) = mgr.GetCurrentSession() {
                let ok = match action {
                    "toggle" | "playpause" => session.TryTogglePlayPauseAsync().ok().and_then(|o| o.join().ok()).unwrap_or(false),
                    "next" => session.TrySkipNextAsync().ok().and_then(|o| o.join().ok()).unwrap_or(false),
                    "prev" => session.TrySkipPreviousAsync().ok().and_then(|o| o.join().ok()).unwrap_or(false),
                    _ => false,
                };
                if ok {
                    return;
                }
            }
        }
    }
    // Fallback to OS media key events
    let vk = match action {
        "toggle" | "playpause" => VK_MEDIA_PLAY_PAUSE.0 as u8,
        "next" => VK_MEDIA_NEXT_TRACK.0 as u8,
        "prev" => VK_MEDIA_PREV_TRACK.0 as u8,
        _ => return,
    };
    unsafe {
        keybd_event(vk, 0, KEYBD_EVENT_FLAGS(0), 0);
        keybd_event(vk, 0, KEYEVENTF_KEYUP, 0);
    }
}

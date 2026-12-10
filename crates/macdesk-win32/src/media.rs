use macdesk_core::state::MediaState;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use windows::Foundation::TypedEventHandler;
use windows::Media::Control::{
    CurrentSessionChangedEventArgs, GlobalSystemMediaTransportControlsSession,
    GlobalSystemMediaTransportControlsSessionManager,
    GlobalSystemMediaTransportControlsSessionPlaybackStatus, MediaPropertiesChangedEventArgs,
    PlaybackInfoChangedEventArgs, SessionsChangedEventArgs, TimelinePropertiesChangedEventArgs,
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
    sessions_token: Option<i64>,
    wake_raw: isize,
    alive: Arc<AtomicBool>,
    sessions: Vec<WatchedSession>,
}

struct WatchedSession {
    session: GlobalSystemMediaTransportControlsSession,
    playback: Option<i64>,
    properties: Option<i64>,
    timeline: Option<i64>,
    metadata_dirty: Arc<AtomicBool>,
    metadata: Option<MediaMetadata>,
    metadata_retry_at: Option<Instant>,
}

#[derive(Default)]
struct MediaMetadata {
    title: String,
    artist: String,
    app_name: String,
}

impl Drop for WatchedSession {
    fn drop(&mut self) {
        if let Some(token) = self.playback {
            let _ = self.session.RemovePlaybackInfoChanged(token);
        }
        if let Some(token) = self.properties {
            let _ = self.session.RemoveMediaPropertiesChanged(token);
        }
        if let Some(token) = self.timeline {
            let _ = self.session.RemoveTimelinePropertiesChanged(token);
        }
    }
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
        let alive_cb = alive.clone();
        let sessions_token = mgr.SessionsChanged(&TypedEventHandler::<
            GlobalSystemMediaTransportControlsSessionManager, SessionsChangedEventArgs,
        >::new(move |_, _| {
            if alive_cb.load(Ordering::Acquire) {
                unsafe { let _ = SetEvent(HANDLE(wake_raw as *mut _)); }
            }
            Ok(())
        })).ok();
        Some(Self {
            mgr,
            mgr_token,
            sessions_token,
            wake_raw,
            alive,
            sessions: Vec::new(),
        })
    }

    pub fn read_state(&mut self) -> MediaState {
        let sessions = available_sessions(&self.mgr);
        self.sessions.retain(|watched| sessions.contains(&watched.session));
        for session in &sessions {
            if self.sessions.iter().any(|seen| &seen.session == session) {
                continue;
            }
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
            let metadata_dirty = Arc::new(AtomicBool::new(true));
            let on_metadata_changed = metadata_dirty.clone();
            let t_prop = session
                .MediaPropertiesChanged(&TypedEventHandler::<
                    GlobalSystemMediaTransportControlsSession,
                    MediaPropertiesChangedEventArgs,
                >::new(move |_, _| {
                    if a2.load(Ordering::Acquire) {
                        on_metadata_changed.store(true, Ordering::Release);
                        unsafe {
                            let _ = SetEvent(HANDLE(w2 as *mut _));
                        }
                    }
                    Ok(())
                }))
                .ok();
            let wake = self.wake_raw;
            let alive = self.alive.clone();
            let timeline = session.TimelinePropertiesChanged(&TypedEventHandler::<
                GlobalSystemMediaTransportControlsSession, TimelinePropertiesChangedEventArgs,
            >::new(move |_, _| {
                if alive.load(Ordering::Acquire) {
                    unsafe { let _ = SetEvent(HANDLE(wake as *mut _)); }
                }
                Ok(())
            })).ok();
            self.sessions.push(WatchedSession {
                session: session.clone(), playback: t_play, properties: t_prop, timeline,
                metadata_dirty, metadata: None, metadata_retry_at: None,
            });
        }
        let Some(watched) = sessions.first().and_then(|selected|
            self.sessions.iter_mut().find(|watched| &watched.session == selected)) else {
            return MediaState::default();
        };

        // Playback and seek events carry no new title or artist. Keep the last metadata
        // so those events do not wait on another asynchronous query to the player.
        let now = Instant::now();
        let metadata_changed = watched.metadata_dirty.swap(false, Ordering::AcqRel);
        let retry_due = watched.metadata_retry_at.is_some_and(|deadline| now >= deadline);
        if metadata_changed || retry_due
            || (watched.properties.is_none() && watched.metadata_retry_at.is_none())
        {
            if let Some(metadata) = read_media_metadata(&watched.session) {
                watched.metadata = Some(metadata);
                watched.metadata_retry_at = None;
            } else {
                watched.metadata_retry_at = Some(now + Duration::from_secs(1));
            }
        }
        let empty = MediaMetadata::default();
        read_session_state(&watched.session, watched.metadata.as_ref().unwrap_or(&empty))
    }
}

impl Drop for MediaWatcher {
    fn drop(&mut self) {
        self.alive.store(false, Ordering::Release);
        self.sessions.clear();
        if let Some(t) = self.mgr_token.take() {
            let _ = self.mgr.RemoveCurrentSessionChanged(t);
        }
        if let Some(t) = self.sessions_token.take() {
            let _ = self.mgr.RemoveSessionsChanged(t);
        }
    }
}

fn is_playing(session: &GlobalSystemMediaTransportControlsSession) -> bool {
    session
        .GetPlaybackInfo()
        .and_then(|p| p.PlaybackStatus())
        .map(|s| s == GlobalSystemMediaTransportControlsSessionPlaybackStatus::Playing)
        .unwrap_or(false)
}

fn available_sessions(mgr: &GlobalSystemMediaTransportControlsSessionManager) -> Vec<GlobalSystemMediaTransportControlsSession> {
    let mut sessions: Vec<_> = mgr.GetSessions().map(|all| all.into_iter().collect()).unwrap_or_default();
    let current = mgr.GetCurrentSession().ok();
    if let Some(session) = &current {
        if !sessions.contains(session) {
            sessions.push(session.clone());
        }
    }
    sessions.sort_by_cached_key(|session| (!is_playing(session), current.as_ref() != Some(session)));
    sessions
}

fn read_media_metadata(session: &GlobalSystemMediaTransportControlsSession) -> Option<MediaMetadata> {
    let app_name = session.SourceAppUserModelId().map(|id| id.to_string()).unwrap_or_default();
    let props = session.TryGetMediaPropertiesAsync().ok()?.join().ok()?;
    Some(MediaMetadata {
        title: props.Title().map(|s| s.to_string()).unwrap_or_default(),
        artist: props.Artist().map(|s| s.to_string()).unwrap_or_default(),
        app_name,
    })
}

fn read_session_state(session: &GlobalSystemMediaTransportControlsSession, metadata: &MediaMetadata) -> MediaState {
    let playing = is_playing(session);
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
        active: !metadata.title.is_empty() || playing,
        playing,
        title: metadata.title.clone(),
        artist: metadata.artist.clone(),
        app_name: metadata.app_name.clone(),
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
    available_sessions(&mgr).first().map(|session| {
        let metadata = read_media_metadata(session).unwrap_or_default();
        read_session_state(session, &metadata)
    }).unwrap_or_default()
}

pub fn media_control(action: &str) {
    if let Ok(op) = GlobalSystemMediaTransportControlsSessionManager::RequestAsync() {
        if let Ok(mgr) = op.join() {
            if let Some(session) = available_sessions(&mgr).first() {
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

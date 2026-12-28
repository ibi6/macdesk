//! Both locally discovered items and the online feed enter this queue. Claim a
//! cache path before starting I/O and keep it claimed through the final decode.
use super::{IconBitmap, WallpaperItem, WorkerEvent, extract_wallpaper_thumb_bgra};
use crossbeam_channel::Sender;
use parking_lot::{Condvar, Mutex};
use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

const RETRY_DELAY: Duration = Duration::from_secs(3);

struct Job {
    key: String,
    original: String,
    remote: Option<(PathBuf, String)>,
    after: Instant,
}

impl Job {
    fn new(item: &WallpaperItem, now: Instant) -> Self {
        let remote = item.remote.then(|| {
            let dir = Path::new(&item.path)
                .parent()
                .unwrap_or_else(|| Path::new("."));
            (
                dir.join(".cache").join(format!("{}.jpg", item.id)),
                item.thumbnail_url.clone(),
            )
        });
        Self {
            key: item.thumb_key.clone(),
            original: item.path.clone(),
            remote,
            after: now,
        }
    }

    fn cache_key(&self) -> String {
        match &self.remote {
            Some((path, _)) => path.to_string_lossy().to_ascii_lowercase(),
            None => self.original.to_ascii_lowercase(),
        }
    }

    fn load(&self) -> Option<IconBitmap> {
        let decode = |path: &str| extract_wallpaper_thumb_bgra(path, 260, 146);
        let Some((path, url)) = &self.remote else {
            return decode(&self.original);
        };
        if Path::new(&self.original).is_file()
            && let Some(image) = decode(&self.original)
        {
            return Some(image);
        }
        let cache = path.to_string_lossy();
        if path.is_file()
            && let Some(image) = decode(&cache)
        {
            return Some(image);
        }
        if !macdesk_win32::wallhaven::is_allowed_thumbnail_url(url) {
            return None;
        }
        macdesk_win32::winhttp::http_download_to_file(
            url,
            path,
            concat!("User-Agent: MacDesk/", env!("CARGO_PKG_VERSION"), "\r\n"),
            8_000,
        )
        .ok()?;
        decode(&cache)
    }
}

#[derive(Default)]
struct State {
    running: bool,
    jobs: VecDeque<Job>,
    // None = queued or decoding. Some(t) = failed, retry no earlier than t.
    paths: HashMap<String, Option<Instant>>,
}

impl State {
    fn enqueue(&mut self, mut job: Job) {
        let key = job.cache_key();
        match self.paths.get(&key) {
            Some(None) => return,
            Some(Some(retry)) => job.after = job.after.max(*retry),
            None => {}
        }
        self.paths.insert(key, None);
        self.jobs.push_back(job);
    }
}

#[derive(Default)]
pub(super) struct Queue {
    state: Mutex<State>,
    changed: Condvar,
}

impl Queue {
    pub fn request(
        self: &Arc<Self>,
        items: &[WallpaperItem],
        seen: Arc<Mutex<std::collections::HashSet<String>>>,
        events: Sender<WorkerEvent>,
        wake: impl Fn() + Send + 'static,
    ) {
        let mut state = self.state.lock();
        let now = Instant::now();
        state
            .paths
            .retain(|_, retry| retry.is_none_or(|at| at > now));
        {
            let ready = seen.lock();
            for item in items {
                if !ready.contains(&item.thumb_key) {
                    state.enqueue(Job::new(item, now));
                }
            }
        }
        if state.running {
            self.changed.notify_one();
            return;
        }
        if state.jobs.is_empty() {
            return;
        }
        state.running = true;
        let queue = self.clone();
        let spawn = std::thread::Builder::new()
            .name("macdesk-wallpaper-thumbs".into())
            .spawn(move || {
                while let Some(job) = queue.next() {
                    let image = job.load();
                    queue.finish(&job, image.is_some(), &seen, Instant::now());
                    if let Some(image) = image {
                        let _ = events.send(WorkerEvent::IconReady(job.key, Arc::new(image)));
                        wake();
                    }
                }
            });
        if spawn.is_err() {
            // No keys were marked ready. The next page visit restarts the pending queue.
            state.running = false;
        }
    }

    fn next(&self) -> Option<Job> {
        let mut state = self.state.lock();
        loop {
            let now = Instant::now();
            if let Some(index) = state.jobs.iter().position(|job| job.after <= now) {
                return state.jobs.remove(index);
            }
            let Some(next) = state.jobs.iter().map(|job| job.after).min() else {
                state.running = false;
                return None;
            };
            // A retry requested during the cooldown is delayed, not lost. Fresh work
            // can wake this worker immediately. Failures alone never start a retry loop.
            self.changed
                .wait_for(&mut state, next.saturating_duration_since(now));
        }
    }

    fn finish(
        &self,
        job: &Job,
        success: bool,
        seen: &Mutex<std::collections::HashSet<String>>,
        now: Instant,
    ) {
        let mut state = self.state.lock();
        if success {
            seen.lock().insert(job.key.clone());
            state.paths.remove(&job.cache_key());
        } else {
            state.paths.insert(job.cache_key(), Some(now + RETRY_DELAY));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reopening_after_a_failed_download_delivers_one_decoded_thumbnail() {
        use crossbeam_channel::{RecvTimeoutError, unbounded};
        use std::fs;
        let root = std::env::temp_dir().join(format!("macdesk-wall-retry-{}", std::process::id()));
        fs::create_dir(&root).unwrap();
        let file = root.join("recovered.png");
        // No valid network URL. A later local download becomes available while the
        // retry is cooling down. Both reopens must share the same decoding task.
        let item = WallpaperItem {
            id: "offline".into(),
            path: file.to_string_lossy().into_owned(),
            remote: true,
            thumb_key: "wall:offline".into(),
            ..Default::default()
        };
        let items = [item];
        let queue = Arc::new(Queue::default());
        let seen = Arc::new(Mutex::default());
        let (tx, rx) = unbounded();
        queue.request(&items, seen.clone(), tx, || {});
        assert!(matches!(
            rx.recv_timeout(Duration::from_secs(3)),
            Err(RecvTimeoutError::Disconnected)
        ));
        assert!(seen.lock().is_empty());
        assert!(queue.state.lock().paths.values().any(Option::is_some));

        let (tx, rx) = unbounded();
        queue.request(&items, seen.clone(), tx.clone(), || {});
        queue.request(&items, seen.clone(), tx, || {});
        fs::write(&file, include_bytes!("../../../../assets/macdesk.png")).unwrap();
        let WorkerEvent::IconReady(key, image) = rx
            .recv_timeout(RETRY_DELAY + Duration::from_secs(5))
            .unwrap()
        else {
            panic!("expected the recovered thumbnail")
        };
        assert_eq!(key, items[0].thumb_key);
        assert!(image.width > 0 && image.height > 0);
        assert_eq!(
            image.pixels.len(),
            (image.width * image.height * 4) as usize
        );
        assert!(seen.lock().contains(&key));
        assert!(matches!(
            rx.recv_timeout(Duration::from_secs(3)),
            Err(RecvTimeoutError::Disconnected)
        ));
        let (tx, rx) = unbounded();
        queue.request(&items, seen, tx, || {});
        assert!(matches!(
            rx.recv_timeout(Duration::from_secs(1)),
            Err(RecvTimeoutError::Disconnected)
        ));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn concurrent_catalog_and_reopen_share_path_then_failure_can_retry() {
        let item = WallpaperItem {
            id: "one".into(),
            path: "C:\\Pictures\\one.jpg".into(),
            remote: true,
            thumb_key: "wall:one".into(),
            ..Default::default()
        };
        let queue = Queue::default();
        let seen = Mutex::default();
        let now = Instant::now();
        queue.state.lock().enqueue(Job::new(&item, now));
        let job = queue.next().unwrap();
        let mut alias = item.clone();
        alias.path.make_ascii_lowercase();
        queue.state.lock().enqueue(Job::new(&alias, now));
        assert!(queue.state.lock().jobs.is_empty());
        queue.finish(&job, false, &seen, now);
        assert!(seen.lock().is_empty());
        queue.state.lock().enqueue(Job::new(&item, now));
        queue.state.lock().enqueue(Job::new(&alias, now));
        let mut state = queue.state.lock();
        assert_eq!(state.jobs.len(), 1);
        let retry = state.jobs.pop_front().unwrap();
        assert_eq!(retry.after, now + RETRY_DELAY);
        drop(state);
        queue.finish(&retry, true, &seen, retry.after);
        assert!(seen.lock().contains(&item.thumb_key));
        assert!(queue.state.lock().paths.is_empty());
    }
}

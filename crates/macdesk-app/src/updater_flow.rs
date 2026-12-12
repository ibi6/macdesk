//! Pure state transitions for checking, downloading, deferring, and installing updates.
//!
//! The worker and UI perform I/O. This module owns update intent and package
//! identity so a late worker result cannot be applied to a newer release.

use std::path::PathBuf;
use std::time::{Duration, Instant};

use macdesk_core::config::UpdateReminder;
use macdesk_core::state::UpdateStatus;

pub const REMINDER_DELAY: Duration = Duration::from_secs(30 * 60);
const STARTUP_DELAY: Duration = Duration::from_secs(5);
const CHECK_INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);
const RETRY_MINUTES: [u64; 4] = [5, 15, 30, 60];

// GitHub can expose the tag before the package or official checksum is ready.
// Only a complete check can settle a saved reminder or supersede its cache.
fn check_is_complete(result: &UpdateStatus) -> bool {
    result.error.is_empty() && (!result.has_update || result.can_download())
}

/// The UI asks for the same deadline when dispatching actions and when going idle.
/// Count from completion so a slow request or a long sleep never creates a backlog.
#[derive(Debug)]
pub struct CheckSchedule {
    due: Instant,
    retry: usize,
}

impl CheckSchedule {
    pub fn new(boot: Instant) -> Self {
        Self {
            due: boot + STARTUP_DELAY,
            retry: 0,
        }
    }

    pub fn remaining(
        &self,
        now: Instant,
        enabled: bool,
        status: &UpdateStatus,
    ) -> Option<Duration> {
        if !enabled || status.checking || status.downloading || status.installing {
            return None;
        }
        Some(self.due.saturating_duration_since(now))
    }

    /// Manual checks also satisfy a pending automatic check.
    pub fn completed(&mut self, now: Instant, result: &UpdateStatus) {
        let delay = if check_is_complete(result) {
            self.retry = 0;
            CHECK_INTERVAL
        } else {
            let minutes = RETRY_MINUTES[self.retry];
            self.retry = (self.retry + 1).min(RETRY_MINUTES.len() - 1);
            Duration::from_secs(minutes * 60)
        };
        self.due = now + delay;
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstallRequest {
    pub id: u64,
    pub package: PathBuf,
    pub expected: [u8; 32],
}

#[derive(Debug, Clone)]
pub struct InstallFailure {
    pub error: String,
    pub keep_package: bool,
}

#[derive(Debug, Clone)]
pub enum UpdateEvent {
    Checked(Box<UpdateStatus>),
    Downloaded {
        asset: AssetIdentity,
        result: Result<String, String>,
    },
    Installed {
        id: u64,
        result: Result<PathBuf, InstallFailure>,
    },
}

#[derive(Debug, Clone, PartialEq)]
pub enum Effect {
    Download(AssetIdentity),
    CloseCard,
    OfferCard {
        version: String,
    },
    Notice {
        title: &'static str,
        subtitle: String,
        seconds: u64,
    },
    RevealPackage,
    PackageArrived,
    DiscardPackage {
        path: String,
    },
    Install(InstallRequest),
    StatusChanged,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Intent {
    Reveal,
    Silent,
    Install,
    /// The release changed while the old worker was still running.
    Superseded,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AssetIdentity {
    pub id: u64,
    pub url: String,
    pub name: String,
    pub sha256: [u8; 32],
}

#[derive(Debug)]
struct DeferredOffer {
    saved: UpdateReminder,
    due: Instant,
}

impl DeferredOffer {
    fn matches(&self, release: &UpdateStatus) -> bool {
        release.can_download()
            && self.saved.version == release.latest_version
            && Some(self.saved.sha256) == release.asset_sha256
    }
}

#[derive(Debug, Default)]
pub struct UpdateFlow {
    status: UpdateStatus,
    prompted: bool,
    offer_pending: bool,
    install_after_check: bool,
    download_id: u64,
    install_id: u64,
    restart: Option<PathBuf>,
    deferred: Option<DeferredOffer>,
    active: Option<(AssetIdentity, Intent)>,
}

impl UpdateFlow {
    pub fn new() -> Self {
        let version = env!("CARGO_PKG_VERSION");
        Self {
            status: UpdateStatus {
                current_version: version.into(),
                release_url: macdesk_win32::updater::GITHUB_RELEASES_URL.into(),
                status_text: format!("当前版本 v{version}（点击检查 GitHub 最新版本）"),
                ..Default::default()
            },
            ..Default::default()
        }
    }

    pub fn status(&self) -> &UpdateStatus {
        &self.status
    }

    /// Convert wall time once at startup. Clock changes cannot extend the live
    /// countdown, and a bogus far-future timestamp cannot suppress new offers.
    pub fn restore_reminder(&mut self, saved: &UpdateReminder, now: Instant, unix_ms: i64) {
        let remaining = saved.due_unix_ms.saturating_sub(unix_ms);
        if (1..=REMINDER_DELAY.as_millis() as i64).contains(&remaining) {
            self.deferred = Some(DeferredOffer {
                saved: saved.clone(),
                due: now + Duration::from_millis(remaining as u64),
            });
        }
    }

    pub fn saved_reminder(&self) -> Option<&UpdateReminder> {
        self.deferred.as_ref().map(|offer| &offer.saved)
    }

    pub fn cancel_offers(&mut self) -> Vec<Effect> {
        self.offer_pending = false;
        self.prompted = false;
        self.deferred = None;
        vec![Effect::CloseCard]
    }

    pub fn begin_check(&mut self) -> bool {
        if self.status.checking || self.status.installing {
            return false;
        }
        self.status.checking = true;
        self.status.error.clear();
        if !self.status.downloading {
            self.status.status_text = "正在连接 GitHub 检查最新版本...".into();
        }
        true
    }

    pub fn checked(&mut self, fresh: UpdateStatus, allow_offer: bool) -> Vec<Effect> {
        self.checked_at(fresh, allow_offer, Instant::now())
    }

    fn checked_at(&mut self, fresh: UpdateStatus, allow_offer: bool, now: Instant) -> Vec<Effect> {
        if self.status.installing {
            return Vec::new();
        }
        let mut effects = Vec::new();

        // A failed check must not erase a verified release, a package, or an
        // active transfer. Keep the error visible until the next good check.
        if !fresh.error.is_empty()
            && self.status.has_update
            && (fresh.latest_version.is_empty()
                || fresh.latest_version == self.status.latest_version)
        {
            self.status.checking = false;
            self.status.checked_at = fresh.checked_at;
            self.status.status_text = fresh.status_text;
            self.status.error = fresh.error;
            // A failed recheck cannot authorize a queued install. Keep the package for a retry.
            self.install_after_check = false;
            if let Some((_, intent @ Intent::Install)) = &mut self.active {
                *intent = Intent::Silent;
            }
            effects.push(Effect::StatusChanged);
            return effects;
        }

        let same_release = self.status.can_download()
            && fresh.can_download()
            && self.status.latest_version == fresh.latest_version
            && self.status.asset_url == fresh.asset_url
            && self.status.asset_name == fresh.asset_name
            && self.status.asset_sha256 == fresh.asset_sha256;
        let mut fresh = fresh;
        fresh.checking = false;
        fresh.installing = false;
        fresh.downloading = self.active.is_some();
        fresh.downloaded_path.clear();
        let old_package = std::mem::take(&mut self.status.downloaded_path);
        if same_release {
            fresh.downloaded_path = old_package;
            if fresh.downloading && self.status.error.is_empty() {
                fresh.status_text = std::mem::take(&mut self.status.status_text);
            }
        } else {
            if self.prompted {
                effects.push(Effect::CloseCard);
            }
            let complete = check_is_complete(&fresh);
            if complete && self.deferred.as_ref().is_some_and(|d| !d.matches(&fresh)) {
                self.deferred = None;
            }
            self.prompted = false;
            self.offer_pending = false;
            self.install_after_check = false;
            if let Some((_, intent)) = &mut self.active {
                *intent = Intent::Superseded;
            }
            if complete && !old_package.is_empty() {
                effects.push(Effect::DiscardPackage { path: old_package });
            }
        }
        self.status = fresh;
        if self.install_after_check {
            self.install_after_check = false;
            effects.extend(self.start_install());
        } else if allow_offer && self.status.can_download() && !self.prompted {
            if self.deferred.is_none() {
                self.offer_pending = true;
            } else if !same_release
                && self
                    .deferred
                    .as_ref()
                    .is_some_and(|d| d.matches(&self.status) && d.due > now)
            {
                // Resume only once, after receiving fresh official metadata.
                effects.extend(self.start_download(Intent::Silent));
            }
        }
        if !effects.contains(&Effect::StatusChanged) {
            effects.push(Effect::StatusChanged);
        }
        effects
    }

    fn start_download(&mut self, intent: Intent) -> Vec<Effect> {
        if self.status.installing
            || self.active.is_some()
            || !self.status.downloaded_path.is_empty()
            || !self.status.can_download()
        {
            return Vec::new();
        }
        let Some(sha256) = self.status.asset_sha256 else {
            return Vec::new();
        };
        self.download_id += 1;
        let asset = AssetIdentity {
            id: self.download_id,
            url: self.status.asset_url.clone(),
            name: self.status.asset_name.clone(),
            sha256,
        };
        self.active = Some((asset.clone(), intent));
        self.status.downloading = true;
        self.status.error.clear();
        let label = if intent == Intent::Silent {
            "正在后台下载"
        } else {
            "正在下载"
        };
        self.status.status_text = format!("{label} {}...", self.status.asset_name);
        vec![Effect::Download(asset), Effect::StatusChanged]
    }

    pub fn defer(&mut self, now: Instant, unix_ms: i64) -> Vec<Effect> {
        if self.status.installing || !self.status.can_download() {
            return Vec::new();
        }
        let Some(sha256) = self.status.asset_sha256 else {
            return Vec::new();
        };
        self.offer_pending = false;
        self.install_after_check = false;
        self.deferred = Some(DeferredOffer {
            saved: UpdateReminder {
                version: self.status.latest_version.clone(),
                sha256,
                due_unix_ms: unix_ms.saturating_add(REMINDER_DELAY.as_millis() as i64),
            },
            due: now + REMINDER_DELAY,
        });
        if let Some((_, intent @ (Intent::Install | Intent::Reveal))) = &mut self.active {
            *intent = Intent::Silent;
        }
        self.start_download(Intent::Silent)
    }

    pub fn download_for_user(&mut self) -> Vec<Effect> {
        self.start_download(Intent::Reveal)
    }

    pub fn install(&mut self, blocked: Option<&str>) -> Vec<Effect> {
        if self.status.installing || self.status.checking || self.active.is_some() {
            return Vec::new();
        }
        if !self.status.can_download() {
            return vec![Effect::Notice {
                title: "无法自动安装更新",
                subtitle: "缺少便携包或官方 SHA-256 摘要，请打开发布页手动下载并校验。".into(),
                seconds: 12,
            }];
        }
        self.deferred = None;
        self.offer_pending = false;
        self.prompted = true;
        let cached = !self.status.downloaded_path.is_empty();
        if let Some(reason) = blocked {
            let (mut effects, message) = if cached {
                (vec![Effect::RevealPackage], "已打开所在文件夹")
            } else {
                (
                    self.start_download(Intent::Reveal),
                    "下载完成后会打开所在文件夹",
                )
            };
            effects.push(Effect::Notice {
                title: "当前目录无法自动覆盖",
                subtitle: format!("{reason}。{message}，请解压到独立目录使用新版"),
                seconds: 12,
            });
            effects
        } else if cached {
            let mut effects = self.start_install();
            effects.push(Effect::StatusChanged);
            effects
        } else {
            self.start_download(Intent::Install)
        }
    }

    pub fn download_finished(
        &mut self,
        request: AssetIdentity,
        outcome: Result<String, String>,
    ) -> Vec<Effect> {
        // Only a matching worker may consume the active intent. A duplicate event
        // must never discard a newer download saved under the same name.
        let Some((asset, intent)) = &self.active else {
            return Vec::new();
        };
        if *asset != request {
            return Vec::new();
        }
        let intent = *intent;
        self.active = None;
        self.status.downloading = false;
        let mut effects = Vec::new();
        if intent == Intent::Superseded {
            if let Ok(path) = outcome {
                effects.push(Effect::DiscardPackage { path });
            }
            if self
                .deferred
                .as_ref()
                .is_some_and(|d| d.matches(&self.status))
            {
                effects.extend(self.start_download(Intent::Silent));
            }
            if !effects.contains(&Effect::StatusChanged) {
                effects.push(Effect::StatusChanged);
            }
            return effects;
        }

        match outcome {
            Ok(path) => {
                self.status.downloaded_path = path;
                self.status.error.clear();
                self.status.status_text = format!("下载完成：{}", self.status.downloaded_path);
                match intent {
                    Intent::Install if self.status.checking => {
                        self.install_after_check = true;
                    }
                    Intent::Install => effects.extend(self.start_install()),
                    Intent::Silent => effects.push(Effect::PackageArrived),
                    Intent::Reveal => effects.push(Effect::RevealPackage),
                    Intent::Superseded => unreachable!(),
                }
            }
            Err(error) => {
                self.status.status_text = "下载更新包失败".into();
                self.status.error = error;
                // The scheduled reminder remains armed. A silent transfer must
                // not replace another overlay with an unsolicited error popup.
                if intent != Intent::Silent {
                    effects.push(Effect::Notice {
                        title: "下载更新包失败",
                        subtitle: self.status.error.clone(),
                        seconds: 12,
                    });
                }
            }
        }
        effects.push(Effect::StatusChanged);
        effects
    }

    fn start_install(&mut self) -> Vec<Effect> {
        let Some(expected) = self.status.asset_sha256 else {
            return Vec::new();
        };
        self.install_id += 1;
        self.status.installing = true;
        self.status.error.clear();
        self.status.status_text = "正在校验并安装更新，完成后将自动重启".into();
        vec![
            Effect::CloseCard,
            Effect::Install(InstallRequest {
                id: self.install_id,
                package: PathBuf::from(&self.status.downloaded_path),
                expected,
            }),
        ]
    }

    pub fn install_finished(
        &mut self,
        id: u64,
        result: Result<PathBuf, InstallFailure>,
    ) -> Vec<Effect> {
        if !self.status.installing || self.install_id != id || self.restart.is_some() {
            return Vec::new();
        }
        match result {
            Ok(exe) => {
                self.status.downloaded_path.clear();
                self.status.has_update = false;
                self.status.status_text = "更新已安装，关闭当前浮窗后将重启".into();
                self.restart = Some(exe);
                vec![Effect::StatusChanged]
            }
            Err(failure) => {
                if !failure.keep_package {
                    self.status.downloaded_path.clear();
                }
                self.failure("升级未完成", failure.error)
            }
        }
    }

    pub fn take_restart(&mut self, overlay_visible: bool) -> Option<PathBuf> {
        if overlay_visible {
            None
        } else {
            self.restart.take()
        }
    }

    pub fn restart_failed(&mut self, error: String) -> Vec<Effect> {
        self.failure("已安装更新，请退出并重新打开 MacDesk", error)
    }

    fn failure(&mut self, title: &'static str, error: String) -> Vec<Effect> {
        self.status.installing = false;
        self.status.status_text = title.into();
        self.status.error = format!("{title}（{error}）");
        vec![
            Effect::Notice {
                title,
                subtitle: error,
                seconds: 12,
            },
            Effect::StatusChanged,
        ]
    }

    pub fn reminder_in(&self, now: Instant) -> Option<Duration> {
        if (!self.offer_pending && self.deferred.is_none())
            || self.status.checking
            || self.status.installing
            || !self.status.can_download()
        {
            return None;
        }
        if self.offer_pending {
            return Some(Duration::ZERO);
        }
        self.deferred
            .as_ref()
            .filter(|offer| offer.matches(&self.status))
            .map(|offer| offer.due.saturating_duration_since(now))
    }

    pub fn tick(&mut self, now: Instant, blocked: bool) -> Vec<Effect> {
        if blocked || self.reminder_in(now) != Some(Duration::ZERO) {
            return Vec::new();
        }
        self.offer_pending = false;
        self.deferred = None;
        self.prompted = true;
        vec![
            Effect::OfferCard {
                version: self.status.latest_version.clone(),
            },
            Effect::StatusChanged,
        ]
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn digest(value: u8) -> [u8; 32] {
        [value; 32]
    }

    fn release(version: &str, url: &str, name: &str, sha: Option<[u8; 32]>) -> UpdateStatus {
        UpdateStatus {
            has_update: true,
            latest_version: version.into(),
            asset_url: url.into(),
            asset_name: name.into(),
            asset_sha256: sha,
            ..UpdateStatus::default()
        }
    }

    fn available() -> UpdateFlow {
        let mut flow = UpdateFlow::new();
        flow.checked(
            release(
                "9.9.9",
                "https://example.invalid/a.zip",
                "a.zip",
                Some(digest(1)),
            ),
            true,
        );
        flow.tick(Instant::now(), false);
        flow
    }

    fn installing(effects: &[Effect]) -> bool {
        effects
            .iter()
            .any(|effect| matches!(effect, Effect::Install(_)))
    }

    fn downloads(effects: &[Effect]) -> usize {
        effects
            .iter()
            .filter(|effect| matches!(effect, Effect::Download(_)))
            .count()
    }

    fn finish(flow: &mut UpdateFlow, result: Result<String, String>) -> Vec<Effect> {
        let request = flow.active.as_ref().unwrap().0.clone();
        flow.download_finished(request, result)
    }

    #[test]
    fn startup_check_and_idle_deadlines_skip_disabled_and_busy_periods() {
        let boot = Instant::now();
        let checks = CheckSchedule::new(boot);
        let status = UpdateStatus::default();
        assert_eq!(
            checks.remaining(boot, true, &status),
            Some(Duration::from_secs(5))
        );
        let late = boot + Duration::from_secs(12 * 3600);
        assert_eq!(checks.remaining(late, false, &status), None);
        for busy in [
            UpdateStatus {
                checking: true,
                ..Default::default()
            },
            UpdateStatus {
                downloading: true,
                ..Default::default()
            },
            UpdateStatus {
                installing: true,
                ..Default::default()
            },
        ] {
            assert_eq!(checks.remaining(late, true, &busy), None);
        }
        assert_eq!(checks.remaining(late, true, &status), Some(Duration::ZERO));
    }

    #[test]
    fn automatic_retries_are_capped_and_reset_by_a_successful_check() {
        let mut now = Instant::now();
        let mut checks = CheckSchedule::new(now);
        let failed = UpdateStatus {
            error: "offline".into(),
            ..Default::default()
        };
        for minutes in [5, 15, 30, 60, 60, 60] {
            checks.completed(now, &failed);
            let wait = Duration::from_secs(minutes * 60);
            assert_eq!(checks.remaining(now, true, &failed), Some(wait));
            now += wait;
            assert_eq!(checks.remaining(now, true, &failed), Some(Duration::ZERO));
        }
        let ok = UpdateStatus::default();
        checks.completed(now, &ok);
        assert_eq!(
            checks.remaining(now, true, &ok),
            Some(Duration::from_secs(6 * 3600))
        );
        checks.completed(now, &failed);
        assert_eq!(
            checks.remaining(now, true, &failed),
            Some(Duration::from_secs(5 * 60))
        );
    }

    #[test]
    fn incomplete_release_is_rechecked_without_offering_an_unverified_package() {
        let now = Instant::now();
        let mut checks = CheckSchedule::new(now);
        let mut flow = UpdateFlow::new();
        let mut fresh = available().status;
        fresh.asset_sha256 = None;
        checks.completed(now, &fresh);
        flow.checked(fresh, true);
        assert_eq!(
            checks.remaining(now, true, flow.status()),
            Some(Duration::from_secs(300))
        );
        assert!(flow.tick(now, false).is_empty());
        let ready = available().status;
        checks.completed(now, &ready);
        flow.checked(ready, true);
        assert_eq!(
            checks.remaining(now, true, flow.status()),
            Some(CHECK_INTERVAL)
        );
        assert!(!flow.tick(now, false).is_empty());
    }

    #[test]
    fn manual_check_replaces_startup_and_overdue_deadlines() {
        let boot = Instant::now();
        let mut checks = CheckSchedule::new(boot);
        let mut flow = UpdateFlow::new();
        assert!(flow.begin_check());
        let wake = boot + STARTUP_DELAY;
        assert_eq!(checks.remaining(wake, true, flow.status()), None);
        let fresh = UpdateStatus::default();
        checks.completed(wake, &fresh);
        flow.checked(fresh, true);
        assert_eq!(
            checks.remaining(wake, true, flow.status()),
            Some(CHECK_INTERVAL)
        );
        let late = wake + CHECK_INTERVAL * 5;
        assert_eq!(
            checks.remaining(late, true, flow.status()),
            Some(Duration::ZERO)
        );
        checks.completed(late, flow.status());
        assert_eq!(
            checks.remaining(late, true, flow.status()),
            Some(CHECK_INTERVAL)
        );
    }

    fn deferred_release() -> (UpdateStatus, UpdateReminder) {
        let mut flow = available();
        let fresh = flow.status().clone();
        flow.defer(Instant::now(), 0);
        (fresh, flow.saved_reminder().unwrap().clone())
    }

    #[test]
    fn incomplete_metadata_keeps_the_deadline_but_cannot_authorize_a_transfer() {
        let (ready, saved) = deferred_release();
        let mut partial = ready.clone();
        partial.asset_sha256 = None;
        let now = Instant::now();
        for restarted in [true, false] {
            let mut flow = UpdateFlow::new();
            if restarted {
                flow.restore_reminder(&saved, now, 0);
            } else {
                flow.checked_at(ready.clone(), true, now);
                flow.tick(now, false);
                flow.defer(now, 0);
                finish(&mut flow, Ok("cached.zip".into()));
            }
            let effects = flow.checked_at(partial.clone(), true, now);
            assert_eq!(flow.saved_reminder(), Some(&saved));
            assert!(!flow.status().can_download());
            assert!(flow.reminder_in(now).is_none());
            assert_eq!(downloads(&effects), 0);
            assert!(!installing(&effects));
            assert!(
                !effects
                    .iter()
                    .any(|e| matches!(e, Effect::DiscardPackage { .. }))
            );
            let later = now + Duration::from_secs(300);
            let effects = flow.checked_at(ready.clone(), true, later);
            assert_eq!(downloads(&effects), 1);
            assert!(!installing(&effects));
            assert_eq!(flow.reminder_in(later), Some(Duration::from_secs(25 * 60)));
        }
    }

    #[test]
    fn offline_restart_waits_for_metadata_and_resumes_only_the_remaining_time() {
        let (fresh, saved) = deferred_release();
        let boot = Instant::now();
        let mut flow = UpdateFlow::new();
        flow.restore_reminder(&saved, boot, 10 * 60_000);
        assert_eq!(flow.reminder_in(boot), None);
        let offline = UpdateStatus {
            error: "offline".into(),
            ..Default::default()
        };
        assert_eq!(downloads(&flow.checked_at(offline, true, boot)), 0);
        assert_eq!(flow.saved_reminder(), Some(&saved));
        assert_eq!(flow.reminder_in(boot), None);
        let online = boot + Duration::from_secs(5 * 60);
        let effects = flow.checked_at(fresh.clone(), true, online);
        assert_eq!(downloads(&effects), 1);
        assert_eq!(flow.reminder_in(online), Some(Duration::from_secs(15 * 60)));
        let arrived = finish(&mut flow, Ok("cached.zip".into()));
        assert!(arrived.contains(&Effect::PackageArrived));
        assert!(!installing(&arrived));
        assert_eq!(downloads(&flow.checked_at(fresh, true, online)), 0);
        let due = boot + Duration::from_secs(20 * 60);
        assert!(flow.tick(due - Duration::from_millis(1), false).is_empty());
        assert!(flow.tick(due, true).is_empty());
        assert_eq!(flow.saved_reminder(), Some(&saved));
        assert!(flow.tick(due, false).contains(&Effect::OfferCard {
            version: "9.9.9".into()
        }));
        assert!(flow.tick(due, false).is_empty());
        assert!(flow.saved_reminder().is_none());
    }

    #[test]
    fn expired_or_corrupt_reminder_never_suppresses_a_new_offer() {
        let (fresh, mut saved) = deferred_release();
        let boot = Instant::now();
        for due in [0, -1, i64::MIN, i64::MAX, 1_800_001] {
            saved.due_unix_ms = due;
            let mut flow = UpdateFlow::new();
            flow.restore_reminder(&saved, boot, 0);
            assert_eq!(flow.saved_reminder(), None);
            assert_eq!(downloads(&flow.checked_at(fresh.clone(), true, boot)), 0);
            assert_eq!(flow.reminder_in(boot), Some(Duration::ZERO));
        }
    }

    #[test]
    fn reconnect_after_deadline_offers_immediately_without_starting_a_transfer() {
        let (fresh, saved) = deferred_release();
        let boot = Instant::now();
        let mut flow = UpdateFlow::new();
        flow.restore_reminder(&saved, boot, 29 * 60_000);
        let late = boot + Duration::from_secs(300);
        assert!(flow.tick(late, false).is_empty());
        assert_eq!(downloads(&flow.checked_at(fresh, true, late)), 0);
        assert!(!flow.tick(late, false).is_empty());
        assert_eq!(flow.saved_reminder(), None);
    }

    #[test]
    fn restored_defer_does_not_follow_a_changed_or_withdrawn_package() {
        let (fresh, saved) = deferred_release();
        let boot = Instant::now();
        for replacement in [
            UpdateStatus {
                latest_version: "10.0.0".into(),
                ..fresh.clone()
            },
            UpdateStatus {
                asset_sha256: Some(digest(2)),
                ..fresh.clone()
            },
            UpdateStatus::default(),
        ] {
            let mut flow = UpdateFlow::new();
            flow.restore_reminder(&saved, boot, 0);
            let expected = replacement.can_download().then_some(Duration::ZERO);
            let effects = flow.checked_at(replacement, true, boot);
            assert_eq!(downloads(&effects), 0);
            assert!(!installing(&effects));
            assert_eq!(flow.reminder_in(boot), expected);
            assert!(flow.saved_reminder().is_none());
        }
    }

    #[test]
    fn disabling_automatic_checks_cancels_pending_and_deferred_cards() {
        let (fresh, saved) = deferred_release();
        let now = Instant::now();
        for restore in [false, true] {
            let mut flow = UpdateFlow::new();
            if restore {
                flow.restore_reminder(&saved, now, 0);
            }
            flow.checked_at(fresh.clone(), true, now);
            assert!(flow.reminder_in(now).is_some());
            assert_eq!(flow.cancel_offers(), vec![Effect::CloseCard]);
            assert!(flow.saved_reminder().is_none());
            assert!(flow.begin_check());
            flow.checked_at(fresh.clone(), false, now);
            assert!(flow.tick(now + REMINDER_DELAY, false).is_empty());
            assert_eq!(flow.reminder_in(now), None);
            assert!(flow.status().can_download());
        }
    }

    #[test]
    fn pending_card_waits_for_recheck_and_manual_install_clears_the_saved_deadline() {
        let mut flow = available();
        let fresh = flow.status().clone();
        let now = Instant::now();
        flow.defer(now, 0);
        finish(&mut flow, Ok("cached.zip".into()));
        assert!(flow.begin_check());
        assert_eq!(flow.reminder_in(now + REMINDER_DELAY), None);
        assert!(flow.tick(now + REMINDER_DELAY, false).is_empty());
        flow.checked(fresh, true);
        assert!(flow.saved_reminder().is_some());
        assert!(installing(&flow.install(None)));
        assert!(flow.saved_reminder().is_none());
    }

    #[test]
    fn same_release_is_offered_once_and_keeps_package() {
        let mut flow = UpdateFlow::new();
        let status = release(
            "9.9.9",
            "https://example.invalid/a.zip",
            "a.zip",
            Some(digest(1)),
        );
        flow.checked(status.clone(), true);
        assert!(
            flow.tick(Instant::now(), false)
                .contains(&Effect::OfferCard {
                    version: "9.9.9".into()
                })
        );
        assert_eq!(flow.checked(status, true), vec![Effect::StatusChanged]);
        flow.download_for_user();
        finish(&mut flow, Ok("C:/downloads/a.zip".into()));
        let mut same = release(
            "9.9.9",
            "https://example.invalid/a.zip",
            "a.zip",
            Some(digest(1)),
        );
        same.status_text = "检查完成".into();
        let effects = flow.checked(same, true);
        assert_eq!(flow.status().downloaded_path, "C:/downloads/a.zip");
        assert!(
            !effects
                .iter()
                .any(|e| matches!(e, Effect::DiscardPackage { .. }))
        );
    }

    #[test]
    fn newer_release_supersedes_old_transfer() {
        let mut flow = available();
        assert_eq!(downloads(&flow.download_for_user()), 1);
        flow.checked(
            release(
                "9.9.10",
                "https://example.invalid/b.zip",
                "b.zip",
                Some(digest(2)),
            ),
            true,
        );
        assert!(
            flow.tick(Instant::now(), false)
                .iter()
                .any(|e| matches!(e, Effect::OfferCard { .. }))
        );
        let old = finish(&mut flow, Ok("old.zip".into()));
        assert!(old.contains(&Effect::DiscardPackage {
            path: "old.zip".into()
        }));
        assert_eq!(downloads(&flow.install(None)), 1);
    }

    #[test]
    fn republished_asset_invalidates_cached_package() {
        let mut flow = available();
        flow.download_for_user();
        finish(&mut flow, Ok("old.zip".into()));
        let effects = flow.checked(
            release(
                "9.9.9",
                "https://example.invalid/a.zip",
                "a.zip",
                Some(digest(2)),
            ),
            true,
        );
        assert!(effects.contains(&Effect::DiscardPackage {
            path: "old.zip".into()
        }));
        assert!(flow.status().downloaded_path.is_empty());
    }

    #[test]
    fn missing_digest_never_starts_automatic_download() {
        let mut flow = UpdateFlow::new();
        flow.checked(
            release("9.9.9", "https://example.invalid/a.zip", "a.zip", None),
            true,
        );
        assert!(flow.download_for_user().is_empty());
        assert!(flow.install(None).iter().any(|effect| matches!(
            effect,
            Effect::Notice {
                title: "无法自动安装更新",
                ..
            }
        )));
        assert!(flow.defer(Instant::now(), 0).is_empty());
    }

    #[test]
    fn deferred_download_reminds_after_thirty_minutes() {
        let now = Instant::now();
        let mut flow = available();
        assert_eq!(downloads(&flow.defer(now, 0)), 1);
        assert!(
            flow.tick(now + REMINDER_DELAY - Duration::from_secs(1), false)
                .is_empty()
        );
        assert!(
            flow.tick(now + REMINDER_DELAY, false)
                .contains(&Effect::OfferCard {
                    version: "9.9.9".into()
                })
        );
    }

    #[test]
    fn rechecking_during_install_keeps_one_download_and_the_install_intent() {
        let mut flow = available();
        let same = flow.status().clone();
        assert_eq!(downloads(&flow.install(None)), 1);
        assert!(flow.begin_check());
        assert!(!flow.begin_check());
        assert_eq!(flow.checked(same, true), vec![Effect::StatusChanged]);
        assert!(flow.status().downloading);
        assert!(flow.download_for_user().is_empty());
        assert!(flow.install(None).is_empty());
        assert!(installing(&finish(&mut flow, Ok("a.zip".into()))));
    }

    #[test]
    fn failed_recheck_preserves_a_verified_download_and_a_deferred_reminder() {
        let now = Instant::now();
        let mut flow = available();
        flow.defer(now, 0);
        flow.begin_check();
        flow.checked(
            UpdateStatus {
                error: "offline".into(),
                ..Default::default()
            },
            true,
        );
        assert!(flow.status().downloading && flow.status().can_download());
        assert!(!flow.status().checking);
        let effects = finish(&mut flow, Ok("a.zip".into()));
        assert!(effects.contains(&Effect::PackageArrived));
        assert!(!effects.contains(&Effect::RevealPackage));
        assert!(flow.tick(now + REMINDER_DELAY, true).is_empty());
        assert!(
            flow.tick(now + REMINDER_DELAY, false)
                .contains(&Effect::OfferCard {
                    version: "9.9.9".into()
                })
        );
        assert!(installing(&flow.install(None)));
    }

    #[test]
    fn deferring_a_busy_install_cancels_auto_install_even_on_retry() {
        let mut flow = available();
        let now = Instant::now();
        flow.install(None);
        assert_eq!(downloads(&flow.defer(now, 0)), 0);
        let effects = finish(&mut flow, Err("offline".into()));
        assert_eq!(effects, vec![Effect::StatusChanged]);
        assert_eq!(flow.status().error, "offline");
        assert!(
            flow.tick(now + REMINDER_DELAY, false)
                .contains(&Effect::OfferCard {
                    version: "9.9.9".into()
                })
        );
        assert_eq!(downloads(&flow.defer(now + REMINDER_DELAY, 0)), 1);
        assert_eq!(
            finish(&mut flow, Ok("a.zip".into())),
            vec![Effect::PackageArrived, Effect::StatusChanged]
        );
    }

    #[test]
    fn deferring_a_new_release_does_not_install_the_superseded_one() {
        let mut flow = available();
        flow.install(None);
        let old = flow.active.as_ref().unwrap().0.clone();
        let mut next = flow.status().clone();
        next.asset_sha256 = Some(digest(2));
        flow.checked(next, true);
        flow.defer(Instant::now(), 0);
        let effects = finish(&mut flow, Ok("a.zip".into()));
        assert!(effects.contains(&Effect::DiscardPackage {
            path: "a.zip".into()
        }));
        assert_eq!(downloads(&effects), 1);
        assert!(!installing(&effects));
        assert!(flow.download_finished(old, Ok("a.zip".into())).is_empty());
        assert!(flow.status().downloading);
        assert!(finish(&mut flow, Ok("a.zip".into())).contains(&Effect::PackageArrived));
    }

    #[test]
    fn blocked_install_reveals_the_package_instead_of_overwriting_the_build() {
        let mut flow = available();
        assert_eq!(downloads(&flow.install(Some("dev"))), 1);
        assert!(finish(&mut flow, Ok("a.zip".into())).contains(&Effect::RevealPackage));
        let effects = flow.install(Some("dev"));
        assert!(effects.contains(&Effect::RevealPackage));
        assert!(!installing(&effects));
        assert_eq!(downloads(&effects), 0);
    }

    #[test]
    fn failed_download_can_be_retried() {
        let mut flow = available();
        flow.download_for_user();
        let failure = finish(&mut flow, Err("network down".into()));
        assert!(
            failure
                .iter()
                .any(|effect| matches!(effect, Effect::Notice { .. }))
        );
        assert_eq!(downloads(&flow.download_for_user()), 1);
    }

    #[test]
    fn a_completed_install_waits_for_the_editor_and_reports_restart_failure() {
        let mut flow = available();
        flow.install(None);
        finish(&mut flow, Ok("a.zip".into()));
        flow.install_finished(flow.install_id, Ok("macdesk.exe".into()));
        assert!(!flow.status().can_download());
        assert!(flow.status().downloaded_path.is_empty());
        assert!(flow.take_restart(true).is_none());
        assert!(!flow.begin_check());
        assert_eq!(flow.take_restart(false), Some("macdesk.exe".into()));
        assert!(flow.take_restart(false).is_none());
        let effects = flow.restart_failed("spawn failed".into());
        assert!(!flow.status().installing);
        assert!(flow.status().error.contains("重新打开"));
        assert!(effects.iter().any(|e| matches!(e, Effect::Notice { .. })));
    }

    #[test]
    fn pending_reminder_tracks_idle_wakeup_and_waits_for_other_overlays() {
        let mut flow = available();
        let now = Instant::now();
        flow.defer(now, 0);
        assert_eq!(flow.reminder_in(now), Some(REMINDER_DELAY));
        let due = now + REMINDER_DELAY;
        assert!(flow.tick(due, true).is_empty());
        assert_eq!(flow.reminder_in(due), Some(Duration::ZERO));
        assert!(!flow.tick(due, false).is_empty());
        assert!(flow.reminder_in(due).is_none());
    }

    #[test]
    fn install_failure_clears_package_and_allows_retry() {
        let mut flow = available();
        flow.download_for_user();
        finish(&mut flow, Ok("a.zip".into()));
        flow.install(None);
        flow.install_finished(
            flow.install_id,
            Err(InstallFailure {
                error: "checksum mismatch".into(),
                keep_package: false,
            }),
        );
        assert!(flow.status().downloaded_path.is_empty());
        assert_eq!(downloads(&flow.install(None)), 1);
    }

    #[test]
    fn first_offer_waits_for_the_editor_and_is_shown_once() {
        let mut flow = UpdateFlow::new();
        let now = Instant::now();
        let effects = flow.checked(available().status, true);
        assert_eq!(effects, vec![Effect::StatusChanged]);
        assert!(flow.tick(now, true).is_empty());
        assert_eq!(flow.reminder_in(now), Some(Duration::ZERO));
        assert!(flow.tick(now, false).contains(&Effect::OfferCard {
            version: "9.9.9".into()
        }));
        assert!(flow.tick(now, false).is_empty());
    }

    #[test]
    fn download_before_recheck_waits_for_the_matching_release() {
        for changed in [true, false] {
            let mut flow = available();
            let mut fresh = flow.status().clone();
            flow.install(None);
            assert!(flow.begin_check());
            assert!(!installing(&finish(&mut flow, Ok("a.zip".into()))));
            if changed {
                fresh.asset_sha256 = Some(digest(9));
            }
            let effects = flow.checked(fresh, true);
            assert_eq!(installing(&effects), !changed);
            assert_eq!(flow.status().installing, !changed);
            assert_eq!(flow.status().downloaded_path.is_empty(), changed);
        }
    }

    #[test]
    fn failed_recheck_keeps_the_download_without_installing_in_either_order() {
        for download_first in [true, false] {
            let mut flow = available();
            flow.install(None);
            flow.begin_check();
            if download_first {
                finish(&mut flow, Ok("a.zip".into()));
            }
            flow.checked(
                UpdateStatus {
                    error: "offline".into(),
                    ..Default::default()
                },
                true,
            );
            if !download_first {
                finish(&mut flow, Ok("a.zip".into()));
            }
            assert_eq!(flow.status().downloaded_path, "a.zip");
            assert!(!flow.status().installing);
            assert!(installing(&flow.install(None)));
        }
    }

    #[test]
    fn retry_of_the_same_asset_ignores_a_late_duplicate_completion() {
        let mut flow = available();
        flow.download_for_user();
        let first = flow.active.as_ref().unwrap().0.clone();
        finish(&mut flow, Err("interrupted".into()));
        flow.install(None);
        assert!(
            flow.download_finished(first, Ok("old.zip".into()))
                .is_empty()
        );
        assert!(flow.status().downloading);
        assert!(installing(&finish(&mut flow, Ok("new.zip".into()))));
    }

    #[test]
    fn temporary_install_failure_preserves_package_and_ignores_stale_results() {
        let mut flow = available();
        flow.install(None);
        let effects = finish(&mut flow, Ok("a.zip".into()));
        let id = flow.install_id;
        assert!(effects.contains(&Effect::Install(InstallRequest {
            id,
            package: "a.zip".into(),
            expected: digest(1)
        })));
        assert!(!flow.begin_check());
        assert!(flow.checked(UpdateStatus::default(), true).is_empty());
        assert!(flow.install(None).is_empty());
        assert!(flow.download_for_user().is_empty());
        assert!(flow.defer(Instant::now(), 0).is_empty());
        assert!(flow.reminder_in(Instant::now()).is_none());
        flow.install_finished(
            id,
            Err(InstallFailure {
                error: "busy".into(),
                keep_package: true,
            }),
        );
        assert!(!flow.status().installing);
        assert_eq!(flow.status().downloaded_path, "a.zip");
        assert!(installing(&flow.install(None)));
        assert!(flow.install_finished(id, Ok("stale.exe".into())).is_empty());
        assert!(flow.take_restart(false).is_none());
        assert!(flow.status().installing);
        flow.install_finished(flow.install_id, Ok("new.exe".into()));
        assert_eq!(flow.take_restart(false), Some("new.exe".into()));
    }
}

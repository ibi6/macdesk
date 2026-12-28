//! The previous executable remains a monitor only after run() has dropped the UI,
//! worker threads, desktop guard and single-instance handle. The new executable
//! acknowledges startup by clearing the existing pending marker after a good commit.
use anyhow::{Context, Result, bail, ensure};
use macdesk_core::logger::Logger;
use macdesk_win32::updater::{
    awaiting_confirmation, confirm_portable_update, rollback_portable_update, update_pending,
};
use std::path::{Path, PathBuf};
use std::process::{Child, Command};
use std::sync::Arc;
use std::time::{Duration, Instant};

pub struct Handoff {
    child: Child,
    dir: PathBuf,
    instance: String,
    logger: Arc<Logger>,
}

fn launch(dir: &Path) -> std::io::Result<Child> {
    Command::new(dir.join("macdesk.exe"))
        .current_dir(dir)
        .arg("--relaunch")
        .spawn()
}

impl Handoff {
    pub fn start(exe: &Path, instance: &str, logger: Arc<Logger>) -> Result<Self> {
        let dir = exe.parent().context("缺少更新目录")?.to_owned();
        ensure!(
            exe == dir.join("macdesk.exe") && update_pending(&dir),
            "找不到待确认的更新"
        );
        let child = match launch(&dir) {
            Ok(child) => child,
            Err(err) => {
                // The current shell still holds the instance lock and stays usable.
                rollback_portable_update(&dir)
                    .with_context(|| format!("无法启动新版（{err}），恢复上一版失败"))?;
                bail!("无法启动新版（{err}），已恢复上一版");
            }
        };
        logger.info(
            "updater",
            format!("已启动更新进程，等待交接 pid={}", child.id()),
        );
        Ok(Self {
            child,
            dir,
            instance: instance.to_owned(),
            logger,
        })
    }

    pub fn finish(mut self) -> Result<()> {
        let result = self.monitor(Duration::from_secs(30), |dir| {
            let _child = launch(dir).context("已恢复上一版，但无法重新启动")?;
            Ok(())
        });
        if let Err(err) = &result {
            self.logger.error(
                "updater",
                format!("更新交接失败，目录 {}，{err:#}", self.dir.display()),
            );
        }
        result
    }

    fn monitor(
        &mut self,
        timeout: Duration,
        restart_old: impl FnOnce(&Path) -> Result<()>,
    ) -> Result<()> {
        let deadline = Instant::now() + timeout;
        loop {
            let status = self.child.try_wait().context("无法检查新版进程")?;
            if !awaiting_confirmation(&self.dir)? {
                self.logger.info("updater", "新版已完成首帧提交");
                return Ok(());
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            // A normal early exit can be a successful UAC handoff. Give its elevated
            // successor the same chance to acknowledge startup before considering rollback.
            if let Some(status) = status
                && (!status.success() || remaining.is_zero())
            {
                self.logger
                    .warn("updater", format!("首帧确认前退出（{status}），尝试回滚"));
                break;
            }
            if remaining.is_zero() {
                // An alive but slow process may own windows and be writing its configuration.
                // Never replace its files or forcibly end it on a timer.
                bail!("新版仍在运行但未确认启动，已保留更新标记和上一版文件");
            }
            std::thread::sleep(remaining.min(Duration::from_millis(80)));
        }

        // Exclude a second launch (including an elevated child) during a rollback.
        let Some(lock) = crate::acquire_instance(&self.instance, Duration::ZERO)? else {
            bail!("另一个实例仍在启动，已保留上一版文件");
        };
        if !awaiting_confirmation(&self.dir)? {
            return Ok(());
        }
        rollback_portable_update(&self.dir).context("无法恢复上一版")?;
        self.logger.warn("updater", "新版启动失败，已恢复上一版");
        drop(lock);
        restart_old(&self.dir)
    }
}

pub struct PendingConfirmation {
    dir: PathBuf,
    retry_at: Option<Instant>,
    attempts: u8,
}

impl PendingConfirmation {
    pub fn for_install(dir: PathBuf) -> Option<Self> {
        update_pending(&dir).then_some(Self {
            dir,
            retry_at: None,
            attempts: 0,
        })
    }
}

pub fn confirm_first_frame(
    pending: &mut Option<PendingConfirmation>,
    committed: bool,
    device_lost: bool,
    log: &Logger,
) {
    let Some(state) = pending.as_mut() else {
        return;
    };
    let now = Instant::now();
    if device_lost || state.retry_at.map_or(!committed, |at| now < at) {
        return;
    }
    // Once a frame committed, a transient sharing violation must not require another
    // visual change. Retry on a later UI tick, without sleeping or logging every frame.
    state.attempts += 1;
    match confirm_portable_update(&state.dir) {
        Ok(()) => log.info("updater", "首帧提交成功，已确认便携版更新"),
        Err(err) if state.attempts < 20 => {
            if state.attempts == 1 {
                log.warn("updater", format!("暂时无法写入启动确认，将重试，{err:#}"));
            }
            state.retry_at = Some(now + Duration::from_millis(500));
            return;
        }
        Err(err) => log.error("updater", format!("写入启动确认失败，{err:#}")),
    }
    *pending = None;
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::process::Stdio;

    /// Spawned by the parent test with a private directory and mutex. No normal shell,
    /// desktop hook, account, installation or real updater executable is involved.
    #[test]
    fn handoff_child() {
        let Ok(mode) = std::env::var("MACDESK_HANDOFF_FIXTURE") else {
            return;
        };
        let name = std::env::var("MACDESK_HANDOFF_INSTANCE").unwrap();
        assert!(name.starts_with("Local\\MacDeskRS_TestHandoff_"));
        let dir = std::env::temp_dir().join(name.trim_start_matches("Local\\"));
        let _instance = crate::acquire_instance(&name, Duration::from_secs(8))
            .unwrap()
            .unwrap();
        fs::write(dir.join("started"), b"lock acquired").unwrap();
        if mode == "fail" {
            std::process::exit(17);
        }
        assert_eq!(mode, "ready");
        let log = Logger::new(dir.join("test-logs"), false);
        let mut pending = PendingConfirmation::for_install(dir.clone());
        confirm_first_frame(&mut pending, false, false, &log);
        confirm_first_frame(&mut pending, true, true, &log);
        assert!(update_pending(&dir));
        use std::os::windows::fs::OpenOptionsExt;
        let held = fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(dir.join(".macdesk-update-pending"))
            .unwrap();
        confirm_first_frame(&mut pending, true, false, &log);
        assert_eq!(pending.as_ref().unwrap().attempts, 1);
        drop(held);
        pending.as_mut().unwrap().retry_at = Some(Instant::now());
        confirm_first_frame(&mut pending, false, false, &log);
        assert!(!awaiting_confirmation(&dir).unwrap());
        assert!(pending.is_none());
    }

    #[test]
    fn relaunch_waits_outside_ui_detects_late_failure_and_preserves_a_slow_child() {
        for mode in ["ready", "fail"] {
            let base = format!("MacDeskRS_TestHandoff_{}_{mode}", std::process::id());
            let instance = format!("Local\\{base}");
            let dir = std::env::temp_dir().join(base);
            fs::create_dir(&dir).unwrap();
            let backup = dir.join(".macdesk-backup");
            fs::create_dir(&backup).unwrap();
            for file in ["macdesk.exe", "macdesk-guard.exe"] {
                fs::write(dir.join(file), b"new").unwrap();
                fs::write(backup.join(file), b"old").unwrap();
            }
            fs::write(dir.join(".macdesk-update-pending"), b"pending").unwrap();
            let old = crate::acquire_instance(&instance, Duration::ZERO)
                .unwrap()
                .unwrap();
            let child = Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "update_handoff::tests::handoff_child"])
                .env("MACDESK_HANDOFF_FIXTURE", mode)
                .env("MACDESK_HANDOFF_INSTANCE", &instance)
                .stdout(Stdio::null())
                .spawn()
                .unwrap();
            let mut handoff = Handoff {
                child,
                instance,
                dir: dir.clone(),
                logger: Arc::new(Logger::new(dir.join("logs"), false)),
            };
            assert!(
                handoff
                    .monitor(Duration::ZERO, |_| panic!("live child rollback"))
                    .is_err()
            );
            assert!(update_pending(&dir));
            assert!(!dir.join("started").exists());
            drop(old);
            let mut restarted = false;
            handoff
                .monitor(Duration::from_secs(8), |path| {
                    assert_eq!(fs::read(path.join("macdesk.exe"))?, b"old");
                    restarted = true;
                    Ok(())
                })
                .unwrap();
            let status = handoff.child.wait().unwrap();
            assert!(dir.join("started").is_file());
            assert_eq!(status.code(), Some(if mode == "fail" { 17 } else { 0 }));
            assert_eq!(restarted, mode == "fail");
            assert!(!awaiting_confirmation(&dir).unwrap());
            for file in ["macdesk.exe", "macdesk-guard.exe"] {
                assert_eq!(
                    fs::read(dir.join(file)).unwrap(),
                    if restarted { b"old" } else { b"new" }
                );
            }
            drop(handoff);
            fs::remove_dir_all(dir).unwrap();
        }
    }
}

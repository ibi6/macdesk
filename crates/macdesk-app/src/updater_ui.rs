//! Run updater I/O here so the state transitions stay independent of Windows.
use crate::updater_flow::{Effect, InstallFailure, UpdateFlow};
use crate::views::overlays::{ActiveOverlay, OverlayHost};
use crate::worker::{BackgroundRuntime, WorkerCommand};
use macdesk_core::config::ConfigStore;
use macdesk_core::logger::Logger;
use macdesk_win32::updater::{can_replace_install_dir, install_dir};
use macdesk_win32::util::show_in_folder;
use std::collections::VecDeque;
use std::time::{Duration, Instant};

/// Give development builds a download-only path before starting the transfer.
pub fn update_install_blocker() -> Option<String> {
    install_dir()
        .and_then(|dir| can_replace_install_dir(&dir))
        .err()
        .map(|err| format!("{err:#}"))
}

pub fn run_update_effects(
    effects: Vec<Effect>,
    flow: &mut UpdateFlow,
    bg: &BackgroundRuntime,
    logger: &Logger,
    overlays: &mut OverlayHost,
    store: &mut ConfigStore,
) {
    // Queue the preference even when a cached package means there is no I/O effect.
    if store.data.updates.reminder.as_ref() != flow.saved_reminder() {
        store.data.updates.reminder = flow.saved_reminder().cloned();
        crate::queue_save_cfg(bg, store);
    }
    let mut pending = VecDeque::from(effects);
    while let Some(effect) = pending.pop_front() {
        match effect {
            Effect::Download(asset) => {
                let command = WorkerCommand::DownloadUpdate {
                    asset,
                    mirror: store.data.updates.mirror.clone(),
                };
                if let Err(err) = bg.cmd_tx.send(command)
                    && let WorkerCommand::DownloadUpdate { asset, .. } = err.0
                {
                    pending.extend(flow.download_finished(asset, Err("后台服务已停止".into())));
                }
            }
            Effect::CloseCard => {
                if matches!(overlays.active, ActiveOverlay::Update { .. }) {
                    overlays.close();
                }
            }
            Effect::OfferCard { version } => {
                logger.info("updater", format!("提醒升级 v{version}"));
                overlays.open(ActiveOverlay::Update {
                    version,
                    notes: flow.status().release_notes.clone(),
                });
            }
            Effect::Notice {
                title,
                subtitle,
                seconds,
            } => {
                // Opening another overlay clears the current editor's composition buffer.
                if !matches!(
                    overlays.active,
                    ActiveOverlay::None | ActiveOverlay::Update { .. }
                ) {
                    logger.info("updater", format!("{title}（{subtitle}）"));
                    continue;
                }
                overlays.open(ActiveOverlay::Notice {
                    title: title.into(),
                    subtitle,
                    expires_at: Instant::now() + Duration::from_secs(seconds),
                });
            }
            Effect::DiscardPackage { path } => {
                if let Err(err) = std::fs::remove_file(&path)
                    && err.kind() != std::io::ErrorKind::NotFound
                {
                    logger.warn("updater", format!("清理失效更新包失败 {path}（{err}）"));
                }
            }
            Effect::RevealPackage => {
                let path = &flow.status().downloaded_path;
                logger.info("updater", format!("升级包已下载: {path}"));
                show_in_folder(path);
            }
            Effect::PackageArrived => {
                let path = &flow.status().downloaded_path;
                logger.info("updater", format!("升级包已在后台下载完成: {path}"));
            }
            Effect::Install(request) => {
                let id = request.id;
                if bg
                    .cmd_tx
                    .send(WorkerCommand::InstallUpdate(request))
                    .is_err()
                {
                    pending.extend(flow.install_finished(
                        id,
                        Err(InstallFailure {
                            error: "后台服务已停止".into(),
                            keep_package: true,
                        }),
                    ));
                }
            }
            Effect::StatusChanged => overlays.dirty = true,
        }
    }
}

//! Validate test switches before choosing the instance lock or opening a profile.
use anyhow::{Context, Result, ensure};
use std::path::{Path, PathBuf};

#[derive(Debug, Default)]
pub struct TestRun {
    pub smoke_secs: Option<u64>,
    pub bench_dock: bool,
    pub desktop: bool,
    profile: Option<PathBuf>,
}

impl TestRun {
    pub fn parse(args: &[String]) -> Result<Self> {
        let mut run = Self::default();
        let mut test_windows = false;
        let mut args = args.iter().map(String::as_str);
        while let Some(arg) = args.next() {
            match arg {
                "--smoke-test" => {
                    ensure!(run.smoke_secs.is_none(), "重复指定 --smoke-test");
                    let secs = args
                        .next()
                        .context("缺少测试时长")?
                        .parse::<u64>()
                        .context("--smoke-test 需要正整数秒数")?;
                    ensure!(secs > 0, "测试时长必须大于零");
                    run.smoke_secs = Some(secs);
                }
                "--test-data-dir" => {
                    ensure!(run.profile.is_none(), "重复指定 --test-data-dir");
                    let dir = args
                        .next()
                        .filter(|s| !s.is_empty() && !s.starts_with("--"))
                        .context("缺少 --test-data-dir 目录")?;
                    run.profile = Some(dir.into());
                }
                "--test-desktop" => run.desktop = true,
                "--bench-dock" => run.bench_dock = true,
                "--test-shell" | "--test-widgets" => test_windows = true,
                s if s.starts_with("--test-")
                    || s.starts_with("--smoke-test=")
                    || s.starts_with("--bench-dock=") =>
                {
                    anyhow::bail!("无效测试参数 {s}")
                }
                _ => {}
            }
        }
        if run.desktop {
            ensure!(
                run.smoke_secs.is_some_and(|secs| (5..=300).contains(&secs))
                    && run.profile.as_deref().is_some_and(Path::is_dir)
                    && !run.bench_dock,
                "--test-desktop 需要 --smoke-test 5 至 300 秒及已存在的独立 --test-data-dir"
            );
        } else if run.profile.is_some() || test_windows {
            ensure!(
                run.isolated(),
                "测试配置和窗口参数需要 --smoke-test 或 --bench-dock"
            );
        }
        Ok(run)
    }

    pub fn isolated(&self) -> bool {
        (self.smoke_secs.is_some() || self.bench_dock) && !self.desktop
    }

    pub fn data_dir(self, live: PathBuf) -> Result<PathBuf> {
        if !self.isolated() && !self.desktop {
            return Ok(live);
        }
        let dir = self.profile.unwrap_or_else(|| {
            std::env::temp_dir().join(format!("MacDesk-RS-test-{}", std::process::id()))
        });
        std::fs::create_dir_all(&dir)?;
        let dir = dir.canonicalize()?;
        if live.try_exists()? {
            ensure!(
                dir != live.canonicalize()?,
                "测试配置目录不能使用日常配置目录"
            );
        }
        Ok(dir)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(args: &[&str]) -> Result<TestRun> {
        TestRun::parse(&args.iter().map(|s| s.to_string()).collect::<Vec<_>>())
    }

    #[test]
    fn malformed_tests_never_fall_back_to_the_live_desktop() {
        for args in [
            &["--smoke-test"][..],
            &["--smoke-test", "invalid"],
            &["--smoke-test", "0"],
            &["--smoke-test=5"],
            &["--smoke-test", "5", "--smoke-test", "6"],
            &["--test-data-dir", "."],
            &["--test-widgets"],
            &["--test-shell"],
            &["--smoke-test", "8", "--test-data-dir", "--settings"],
            &["--test-desktop", "--smoke-test", "8"],
            &[
                "--test-desktop",
                "--smoke-test",
                "4",
                "--test-data-dir",
                ".",
            ],
            &[
                "--test-desktop",
                "--smoke-test",
                "301",
                "--test-data-dir",
                ".",
            ],
            &[
                "--test-desktop",
                "--smoke-test",
                "8",
                "--test-data-dir",
                ".",
                "--bench-dock",
            ],
        ] {
            assert!(parse(args).is_err(), "{args:?}");
        }
    }

    #[test]
    fn test_profiles_cannot_alias_the_live_directory() {
        let live = std::env::current_dir().unwrap();
        for mode in ["--test-desktop", "--test-shell"] {
            let run = parse(&[mode, "--smoke-test", "5", "--test-data-dir", "."]).unwrap();
            assert!(run.data_dir(live.clone()).is_err());
        }
        assert_eq!(
            parse(&["--relaunch", "--settings"])
                .unwrap()
                .data_dir(live.clone())
                .unwrap(),
            live
        );
        assert!(parse(&["--bench-dock"]).unwrap().isolated());
        assert!(
            parse(&["--smoke-test", "8", "--settings"])
                .unwrap()
                .isolated()
        );
    }
}

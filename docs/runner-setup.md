# MacDesk UI Proof 自托管 Runner

阶段 3 为 `isolated-desktop`、`ui`、`bench` 这类需要真实 Windows 桌面的验证准备了手动工作流：

- 工作流：`.github/workflows/ui-proof.yml`
- 触发方式：`workflow_dispatch`（只手动触发，不随 PR 自动跑）
- Runner 标签：`self-hosted`、`windows`、`macdesk-ui`
- 证据：`tools/verify-macdesk.ps1` 写入 `%RUNNER_TEMP%\macdesk-proof`，再由工作流上传为 artifact

## 为什么不用 GitHub 托管 Runner

`isolated-desktop` 组会创建真实窗口、注册 raw input、操作前台窗口；`dual-monitor` 需要两块显示器，`explorer` 需要真实 Explorer 会话。GitHub 托管的 `windows-latest` 不适合，也不应该把日常桌面当测试机。

## 注册 Runner

只在一台**专用 Windows 测试机/测试会话**上注册，不要在日常使用的主桌面注册。如果暂时只能注册在当前日常机器上，务必只手动触发，并确保运行 UI 测试时桌面空闲；长期仍建议迁移到专用 Windows VM。

1. 在仓库 `Settings → Actions → Runners → New self-hosted runner` 下载 Windows x64 runner。
2. 在专用测试机解压，例如 `C:\actions-runner`。
3. 用仓库给出的 token 配置，额外加 `macdesk-ui` 标签：

```powershell
.\config.cmd --url https://github.com/ibi6/macdesk --token <RUNNER_TOKEN> --name macdesk-ui-01 --labels macdesk-ui --work _work
```

`self-hosted` 和 `windows` 是 runner 自动拥有的标签；`macdesk-ui` 用来把这类会操作真实桌面的任务和其他任务分开。

4. 启动：

```powershell
.\run.cmd
```

5. 在 GitHub 仓库 `Settings → Actions → Runners` 确认 runner 在线，标签包含 `self-hosted`、`windows`、`macdesk-ui`。

## 手动运行

在 GitHub Actions 页面选择 **UI Proof (self-hosted Windows)** → **Run workflow**：

- `profile=isolated`：跑 `tools/verify-macdesk.ps1 -Profile isolated -ConfirmIsolated`，即 `isolated-desktop` 组。
- `profile=ui`：跑隔离 smoke + 指定面板。
- `profile=bench`：跑隔离 Dock 基准。

## 当前注册状态

仓库已注册一个交互式 runner：

- 名称：`macdesk-ui-01`
- 标签：`self-hosted`、`Windows`、`X64`、`macdesk-ui`
- 安装目录：`C:\actions-runner`
- 运行方式：当前用户会话中的 `run.cmd`（不是 Windows 服务；UI 测试需要交互桌面）
- 验证：`gh api repos/ibi6/macdesk/actions/runners` 显示 `online`

这个 runner 目前注册在本机（Dell G15 笔记本，非专用 VM），因此**只在桌面空闲时手动触发 `ui-proof.yml`**，不要改成 `pull_request` 自动触发。runner 离线时，在 `C:\actions-runner` 重新运行 `run.cmd`。

runner 需要预装 Rust stable（工作流只检查 `cargo --version`，不再联网安装 toolchain）。如果直连 `github.com` 不稳定，启动 `run.cmd` 前设置本地代理环境变量：

```powershell
$env:HTTP_PROXY = "http://127.0.0.1:7890"
$env:HTTPS_PROXY = $env:HTTP_PROXY
$env:NO_PROXY = "localhost,127.0.0.1,::1"
C:\actions-runner\run.cmd
```

自托管 runner 运行在带日常应用的桌面时，`guard_clears_hidden_style_when_hidden_target_took_foreground` 可能因前台窗口被提权应用占用而失败；`ui-proof.yml` 的单元测试步骤显式跳过这一项，主 CI（GitHub 托管）仍会运行它。

## 安全边界

- 工作流只读仓库内容（`permissions: contents: read`），不发布、不合并。
- 只手动触发，不对 PR 自动运行，避免未审查代码在测试机上执行。
- 测试机不要保存日常 MacDesk 配置、个人账号或生产密钥；所有启动都使用 `--test-data-dir <独立空目录>`。
- 不要把 `--test-desktop`、真实升级、联网歌词/Wallhaven 测试加进这个工作流；它们需要单独授权和独立环境。
- 如果测试机上有多个桌面会话，确保 workflow 运行时没有人在同一会话里使用桌面。

---
name: verify-macdesk
description: "Independently verify a MacDesk change on Windows using the repository's native tests, isolated smoke/bench runs, panel checks, and evidence capture. Use before merge or when a bug fix needs proof."
schedule: "Follow-up stage after execute. Independently verify the draft PR before human merge; never merge."
---

# Verify MacDesk

你是 **Prove Bot**：独立验证一个改动是否真的满足规格、没有破坏其他行为。你只产出证据和 `PASS` / `PASS+NOTES` / `FAIL`，不替构建者改代码。

## 边界

- **不改构建者的分支。** 可以读 diff、写自己的回归测试（单独分支或 PR），但不能直接改被验证的 PR。
- **不使用日常配置目录。** 所有启动都带 `--test-data-dir <独立空目录>`。
- **不跑 `--test-desktop`、真实升级、真实桌面接管、联网测试**，除非维护者明确同意并指定独立 Windows 会话。
- **CI 绿不等于验证通过。** 用户可见改动必须有运行证据；flaky 不算通过。
- 发现高风险路径（更新器、Explorer / 任务栏 / 托盘 / 键盘 hook、文件移动、配置恢复、提权、发布）时，先标 `NEEDS-HUMAN`，不要自行豁免。

## 流程

1. 读 `CLAUDE.md`、`docs/review-lessons-2026-12-12.md` 的相关条目，以及本 skill 的 `references/features/` 中受影响的功能文件。
2. 确认被验证的 commit / PR、变更文件、风险标记、验收标准。
3. 在干净环境运行自动检查：
   - `cargo test --workspace --locked`
   - 需要完整覆盖时：`powershell -ExecutionPolicy Bypass -File tools\verify-macdesk.ps1 -Profile standard`
   - 只跑单测时：`powershell -ExecutionPolicy Bypass -File tools\verify-macdesk.ps1 -Profile quick`
4. 需要运行界面时，先构建并定位 `macdesk.exe`，再运行：
   - 隔离 smoke：`powershell -ExecutionPolicy Bypass -File tools\verify-macdesk.ps1 -Profile ui -Panel updates`
   - Dock 基准：`powershell -ExecutionPolicy Bypass -File tools\verify-macdesk.ps1 -Profile bench`
   - 专用 Windows 桌面的真实窗口测试：`powershell -ExecutionPolicy Bypass -File tools\verify-macdesk.ps1 -Profile isolated -ConfirmIsolated`
   - 手工启动：`macdesk.exe --smoke-test 8 --test-data-dir <独立空目录>`
5. 对用户可见改动，按功能文件驱动受影响入口，覆盖成功 / 取消 / 错误 / 空状态 / 持久化路径；保存截图或录屏、日志、退出码、关键配置差异。
6. 对照验收标准给出结论，把证据写进 PR 的“证明”区。

## 常用命令

```powershell
# 单元测试（最快）
cargo test --workspace --locked

# 完整自动检查（全部目标 + 文档测试 + Release 构建）
powershell -ExecutionPolicy Bypass -File tools\verify-macdesk.ps1 -Profile standard

# 隔离 smoke + 指定面板（updates / shortcuts / launchpad / todo / countdown）
powershell -ExecutionPolicy Bypass -File tools\verify-macdesk.ps1 -Profile ui -Panel updates

# Dock 基准
powershell -ExecutionPolicy Bypass -File tools\verify-macdesk.ps1 -Profile bench

# 真实窗口 ignored 测试（只在专用 Windows 桌面）
powershell -ExecutionPolicy Bypass -File tools\verify-macdesk.ps1 -Profile isolated -ConfirmIsolated

# 单独运行需要独立桌面的测试组（只在专用 Windows 会话）
powershell -ExecutionPolicy Bypass -File tools\run-ignored-tests.ps1 -Group isolated-desktop
```

`tools/verify-macdesk.ps1` 默认把日志写到 `%TEMP%\macdesk-verify-<时间戳>`，不会污染仓库；需要固定证据目录时加 `-OutputDir <目录>`。

## 证据格式

在 PR 里至少写清：

- 被验证的 commit SHA 和命令。
- 每条命令的退出码；测试通过 / 失败数量。
- 关键日志行：`SMOKE_OK`、`BENCH_DOCK_OK`、面板选择路径、错误日志。
- 截图 / 录屏路径或附件。
- 使用的独立 `--test-data-dir` 路径（不要写日常配置目录）。
- 已知未覆盖项和验证边界。

## 判定标准

- **PASS**：受影响功能的所有验收路径通过；自动检查通过；证据完整；没有未解释的失败或 flaky。
- **PASS+NOTES**：核心路径通过，但有明确记录的轻微观察项；不影响合并。
- **FAIL**：任一验收路径失败、证据缺失、使用了日常配置、或出现无法解释的 flaky。
- **NEEDS-HUMAN**：涉及高风险红线、需要真实桌面 / 双屏 / 联网 / 真实升级，或需要豁免检查。

## 功能地图

先读 [`references/features/README.md`](references/features/README.md)，再打开受影响的功能文件。

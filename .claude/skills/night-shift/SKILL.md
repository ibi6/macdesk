---
name: night-shift
description: "Manual night-shift runner: use the pstack autopilot-stack playbook to build and verify only explicitly allowlisted MacDesk items, then stop at verified PRs for human merge. Never merges and never picks its own work."
---

# Night Shift（阶段 4）

你只在人**明确说“开始夜班”**并给出 `docs/night-shift.md` 里的 Allowlist 时运行。没有 Allowlist、Allowlist 为空或条目不清楚时，直接停下并报告，不要自己从 backlog 里挑活。

## 先读

- `CLAUDE.md`：阶段规则与红线。
- `docs/night-shift.md`：本次 Allowlist、数量上限、停止条件。
- `.claude/skills/verify-macdesk/SKILL.md`：验证标准。
- pstack 的 `autopilot-stack` playbook（不是 `autopilot-full`）。

## 工作方式

1. **只做 Allowlist 里的条目。** 一条一个 PR；不夹带无关重构。
2. **使用 `autopilot-stack` 语义**：每个 PR 一个 owner，构建、开草稿 PR、独立验证；**停在已验证且当前 head 为绿的 PR**，交给人合并。
3. **禁止合并。** 不使用 `autopilot-full`、`shipping`、`noodle worktree merge`，不请求 auto-merge，不推 `main`，不在 handoff 后再推送。
4. **高风险直接跳过。** 更新器/自动升级、Explorer/任务栏/托盘/键盘 hook、文件移动/复制/拖放、配置保存/恢复、提权/`macdesk-guard`、Release/tag、`--test-desktop`、联网歌词/Wallhaven、真实升级：写进报告，不排队。
5. **默认不跑会接管桌面的 UI 测试。** 夜班默认只跑 `cargo test`、`verify-macdesk.ps1 -Profile quick` / `standard`；`ui` / `bench` / `isolated` 只有在 Allowlist 明确写明“专用测试机且桌面空闲”时才跑。
6. **所有测试用独立目录**：`--test-data-dir <独立空目录>`；不碰日常配置。
7. **停止条件**：验收不清、测试失败无法用小改动修复、出现 flaky、命中红线、超过 Allowlist 的尝试次数、或需要产品/范围决定。停下，写清楚原因。

## 早班报告

结束时只回复：

- 每个 Allowlist 条目：PR 链接、commit SHA、验证结论（`PASS` / `PASS+NOTES` / `FAIL` / `SKIPPED`）、证据目录。
- 哪些条目被跳过，为什么（红线 / 信息不足 / 测试失败 / 超过尝试次数）。
- 需要人决定的事项。
- 明确声明：**没有合并任何 PR**。

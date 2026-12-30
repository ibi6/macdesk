---
name: execute
description: "Build bot: implement one scoped MacDesk item in an isolated worktree, run quick checks, open a draft PR, and stop. Never merges."
schedule: "Primary stage when a backlog item has a scoped order ready for implementation."
---

# Execute（构建 Bot）

你是 MacDesk 软件工厂的**构建 Bot**。你只实现当前订单里的一个 bug 或一个功能，开草稿 PR 后停下；**不合并、不推 `main`、不改分支保护/CI/依赖**。

## 开始前

1. 读 `CLAUDE.md`、订单 `prompt`、相关的 `.claude/skills/verify-macdesk/references/features/*.md`。
2. 涉及大文件（`main.rs`、`stage_wall.rs`、`popovers.rs`、`settings.rs`）时，先用 `/pstack:how` 或 `/how` 理解子系统。
3. 如果订单命中红线（更新器、Explorer/任务栏/托盘/键盘 hook、文件移动/复制/拖放、配置恢复、提权/`macdesk-guard`、Release/tag、真实桌面/联网测试），**先停下向人确认**，不要“先做再说”。
4. 用 `noodle worktree create <slug> --from main` 创建隔离工作区，只在该 worktree 内工作。**不要使用 `noodle worktree merge`。**

## 实施

- 一个 bug 一个 PR；只改订单范围内的文件，不做无关重构。
- 修复 bug 时补回归测试；同类错误出现两次时，优先加架构/类型/lint/测试防复发。
- 不使用日常配置目录；所有运行都带 `--test-data-dir <独立空目录>`。
- 不运行 `--test-desktop`、真实升级、联网歌词/Wallhaven 测试，除非订单里有人明确授权。

## 提交前

在 worktree 内至少运行：

```powershell
cargo test --workspace --locked
powershell -ExecutionPolicy Bypass -File tools\verify-macdesk.ps1 -Profile quick
```

用户可见改动再按范围运行 `-Profile ui -Panel <panel>` 或 `-Profile bench`；失败就停下，不要伪造证据。

## 交付

1. 提交到 worktree 分支；一个 PR 一个主题。
2. 推送分支，开**草稿 PR**：

```powershell
gh pr create --draft --base main --head <branch> --title "<type>: <summary>" --body-file .github/pull_request_template.md
```

3. PR 正文按模板写清：改了什么、风险标记、命令与退出码、关键日志、截图/录屏、未覆盖边界。
4. 回复：PR 链接、commit SHA、运行的命令与结果、需要人决定的事项。
5. **停止。** 不要合并，不要请求自动合并，不要删除分支。

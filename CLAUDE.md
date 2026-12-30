# MacDesk 软件工厂规则（阶段 2）

本文件约束所有参与 MacDesk 的 Agent。阶段 1 已启用“验证先行”；阶段 2 接入 pstack 工作法和 Noodle 受监督调度。所有合并仍由人批准，任何 Bot 不得自动合并。

## 不可违反的规则

1. **不直接推 `main`。** 所有改动走分支 + PR；一个 bug 一个 PR，不夹带无关重构。
2. **没有证明不合并。** CI 绿不等于验证通过；flaky 不算通过。
3. **合并必须由人明确同意。** 以 PR 上的 `approved:merge` 标签或维护者明确回复为准。任何 Bot 不得自动合并。
4. **高风险改动先停下问人，不要“先做再说”：**
   - 更新器 / 自动升级 / 替换程序文件
   - Explorer / 任务栏 / 托盘 hook / 键盘 hook / 前台窗口 / DWM
   - 文件移动 / 复制 / 拖放 / 便携替换
   - 配置保存 / 恢复 / `config.json.bak` / 测试目录隔离
   - 提权 / 管理员启动 / `macdesk-guard`
   - Release / tag / 发布流程
   - 真实桌面接管 `--test-desktop`、联网测试（歌词 / Wallhaven）、真实升级
5. **不修改 `.github/workflows`、分支保护、依赖 / `Cargo.lock`、许可证**，除非人明确同意。
6. **不使用日常配置目录做测试。** 始终用 `--test-data-dir <独立空目录>` 或临时目录。
7. **不把用户个人信息、联系方式、私信内容带进仓库。** 公开反馈只保留复现所需信息。
8. **不执行 `--test-desktop`、真实升级、真实桌面接管**，除非在独立 Windows 测试会话且人已同意。

## 验证先行（阶段 1 起）

Prove 使用 `.claude/skills/verify-macdesk/SKILL.md`。最低证据：

- `cargo test --workspace --locked`
- `powershell -ExecutionPolicy Bypass -File tools\verify-macdesk.ps1 -Profile quick`
- 用户可见改动：`tools/verify-macdesk.ps1 -Profile ui`，或手工 smoke / bench + 截图或录屏 + 日志 + 退出码
- 涉及更新器 / 文件操作：失败分支、旧数据保留、备份 / 恢复结果

## 阶段 2：pstack 与 Noodle

- **pstack**：Claude Code 里用 `/pstack:poteto-mode` 进入工作法；`/pstack:setup-pstack` 只写用户级 `~/.claude/rules/pstack-models.md`，不写进仓库。
- **只允许 `autopilot-stack` 语义**：构建 + 验证，停在已验证的 PR，交给人合并。`autopilot-full`、`shipping` 或任何自动合并都必须在人明确授权后才可用。
- **Noodle 受监督模式**：`.noodle.toml` 使用 `mode = "supervised"`，并发为 1。`schedule` 只拆活不写代码；`execute` 只开草稿 PR；`verify-macdesk` 独立证明；`cleanup` 只清理已合并的 Bot 产物。
- **禁止 `noodle worktree merge` 和直接推 `main`**。Noodle 的自动合并必须保持关闭；合并只能由人执行或明确授权。
- 领班不写代码；构建不自证；验证不改构建分支；清理不删用户内容。
- 阶段 2 不改业务代码；分支保护要求 PR + `Windows x64 tests & build check (Rust)`。

## 读代码的顺序

- 先读 `docs/review-lessons-2026-12-12.md` 的“维护经验”“如何复验”。
- 大文件（`main.rs`、`stage_wall.rs`、`popovers.rs`、`settings.rs`）先用 `/how` 理解子系统，再改。
- 相关功能文件在 `.claude/skills/verify-macdesk/references/features/`。

## 同一个错误只犯一次

- 修复 bug 时补回归测试。
- 同类错误出现两次：优先用架构 / 类型 / lint / CI 防复发，其次测试，最后文档。
- 规则与执行方式记录在本文件的“规则表”；改规则表需要人同意。

## 规则表

| 规则 | 执行方式 |
|---|---|
| 不直推 `main` | 分支 + PR；`main` 已启用分支保护，必需检查 `Windows x64 tests & build check (Rust)` |
| 一个 bug 一个 PR | PR 模板检查 |
| 没有证明不合并 | `verify-macdesk` + PR 模板 + 人审批 |
| 高风险改动先问人 | PR 模板风险标记 + 本文件红线 |
| 测试不碰日常配置 | `--test-data-dir` + `tools/verify-macdesk.ps1` |
| 不自动合并 | Noodle `supervised` + 禁止 `noodle worktree merge` + 只用 `autopilot-stack` 语义 |
| 构建与验证分离 | Noodle 流水线 `execute` → `verify-macdesk`；验证不改构建分支 |

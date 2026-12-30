# MacDesk 夜间班（Night Shift）

阶段 4 只开启**受控夜班**：人在睡前明确点名 Allowlist，Agent 用 pstack 的 `autopilot-stack` 构建和验证，停在已验证的 PR；**不合并、不发布、不自己挑活**。

## 启动前必须由人确认

- 今晚要做的条目已写进下面的 Allowlist。
- 条目范围清楚，验收标准可验证。
- 不包含 `CLAUDE.md` 里的红线路径。
- 默认只跑 `quick` / `standard`；需要 `ui` / `bench` / `isolated` 时，Allowlist 必须明确写明“专用测试机且桌面空闲”。
- 数量上限：未写明时默认最多 3 个 PR。

## 睡前提示词

```text
/pstack:poteto-mode 使用 autopilot-stack playbook，只处理 docs/night-shift.md 的 Allowlist 条目。
停在已验证、当前 head 为绿的 PR，不要合并，不要发布，不要推 main。
早上按 night-shift 的格式给我报告。
```

**不要使用** `autopilot-full`、`shipping`、`noodle worktree merge` 或任何 auto-merge。夜班不改变“合并必须人同意”的规则。

## Allowlist

> 只填人明确批准今晚做的条目；不要写“把 backlog 都做了”。

| ID | 条目 / PR / Issue | 范围与验收 | 风险 | 最大尝试 |
|---|---|---|---|---|
| A | CI 性能测试 flaky：`canvas::tests::glass_panel_cache_bakes_static_panels_and_speeds_up_warps` | 复现并判断是测试噪声还是缓存路径真实回归；只改测试方法或缓存路径，不能只放宽断言。验收：目标测试连续 20 次通过，PR 附前后基准。 | 低 | 3 |
| B | 窗口恢复测试偶发超时：`windows::tests::foreground_handoff_preserves_maximize_state_across_window_threads` | 复现 `BUGS.md #122` 的并发超时；只修测试夹具/有界等待，不改生产恢复语义。验收：连续 10 次 `cargo test --workspace --locked` 不超时，目标测试 20 次通过。 | 中 | 2 |

## 早班检查

1. 看每个 PR 的 `PASS` / `PASS+NOTES` / `FAIL` / `SKIPPED` 结论和证据。
2. 确认没有合并、没有发布、没有推 `main`、没有改红线路径。
3. 检查 CI 与验证证据是否对应当前 head。
4. 只有你明确批准后才合并；有疑问的 PR 直接打回。
5. 把重复错误交给 `/pstack:correct`，不要只修这一次。

## 以后要不要开自动合并

`autopilot-full` / “明早前全部合并”属于**单独授权**，不在阶段 4 默认范围内。即使以后给出长期授权，也必须限定仓库、路径、数量、预算和停止条件；登录/支付/权限/密钥、更新器、文件操作、Release 等高危路径永远不进入自动合并。

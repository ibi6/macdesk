# 启动台（launchpad）

## 子功能

- `Alt + F1` 打开启动台；按应用名或文件名搜索，支持多关键词与精确匹配优先。
- 滚轮翻页、方向键移动高亮、`Enter` 打开高亮项。
- `+` 添加应用、右键固定到程序坞、分类页与“全部”页去重。
- 只使用测试配置中的 `launchpad.customApps` 时，将选中路径写入日志而不真正执行程序。

## 用户怎么到达

- 按 `Alt + F1`，或在台前驾驶舱顶部子栏点“＋ 启动应用”。
- 在程序坞 / 启动台中使用 `+` 或右键固定应用。

## 怎么驱动

```powershell
# 隔离启动台面板
powershell -ExecutionPolicy Bypass -File tools\verify-macdesk.ps1 -Profile ui -Panel launchpad

# 手工等价命令
$env:MACDESK_QA_PANEL = "launchpad"
macdesk.exe --test-shell --smoke-test 8 --test-data-dir <独立空目录>
```

- 相关 ignored 测试：`imported_launchpad_keeps_animated_controls_and_selection_in_sync`。
- 手工覆盖：搜索无结果 → 清空 → 多关键词；翻页后方向键 + `Enter`；隐藏一项后选中路径；固定到程序坞。
- 证据：日志中的选中路径、启动台截图、退出码、`SMOKE_OK`；核对测试目录中的 `launchpad.customApps` 未被写坏。

## 常见坑

- `MACDESK_QA_PANEL=launchpad` 只读测试配置，不执行真实程序；不要用它验证“应用真的启动了”。
- 正常启动不读取测试开关；只给测试进程设置该环境变量。
- 多关键词搜索时，名称 / 文件名精确匹配优先；只测单关键词容易漏掉排序问题。
- 启动台可能有多页；翻页后高亮、页码和回车必须指向同一项。
- 测试配置里没有 `launchpad.customApps` 时，先补测试夹具，不要改用日常配置。

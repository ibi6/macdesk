# MacDesk 验证功能地图

每个功能文件回答四件事：

1. **子功能**：这个区域包含哪些用户可观察行为。
2. **用户怎么到达**：用户从桌面、快捷键或设置页如何进入。
3. **怎么驱动**：用仓库现有测试参数 / 脚本 / 手工操作验证，以及要留下的证据。
4. **常见坑**：容易误判、误用日常配置或需要独立 Windows 会话的地方。

## 文件索引

| 文件 | 范围 |
|---|---|
| [settings.md](settings.md) | 偏好设置、Ctrl+K、更新与关于、快捷键、日志与配置恢复 |
| [dock.md](dock.md) | 程序坞、悬停放大、右键菜单、窗口预览、Dock 基准 |
| [dynamic-island.md](dynamic-island.md) | 灵动岛、媒体 / 歌词、专注钟、文件暂存架、OSD、隐私指示 |
| [launchpad.md](launchpad.md) | 启动台、搜索、翻页、回车选择、固定应用 |
| [stage-wall.md](stage-wall.md) | 台前驾驶舱、空间 / 聚焦 / 连排、多屏、窗口接管与还原 |
| [widgets.md](widgets.md) | 桌面小组件、尺寸 / 配色 / 锁定、待办 / 倒数日编辑 |
| [updater.md](updater.md) | 更新检查、下载、SHA-256、延后提醒、便携替换与重启 |

## 回归扫荡顺序

`settings` → `dock` → `dynamic-island` → `launchpad` → `stage-wall` → `widgets` → `updater`

## 约定

- 只写行为级入口，不写实现细节；功能变化时在同一个 PR 里更新对应文件。
- 先跑 `tools/verify-macdesk.ps1 -Profile quick`，再按改动范围选择 `-Profile ui` / `-Profile bench` / `-Profile standard`。
- 需要真实桌面的 ignored 测试用 `tools/run-ignored-tests.ps1 -Group isolated-desktop`，只在专用 Windows 会话运行。
- 所有启动都带 `--test-data-dir <独立空目录>`；不使用日常配置目录。
- 证据至少包括：命令、退出码、关键日志、截图 / 录屏、测试配置目录差异。

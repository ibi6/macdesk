# 程序坞（dock）

## 子功能

- 图标放大 / 波浪弹簧动效、固定应用 / 临时运行 / 系统工具三区。
- 程序坞内拖拽排序、全盘推荐应用补全、跨进程前台置顶聚焦。
- 多窗口角标、DWM 实时缩略图、最小化窗口静态 / 动态预览。
- 右键菜单：任务管理器、终端、显示桌面、Windows 设置、临时任务栏等。
- 全屏游戏自动避让；多显示器 / 每屏帧率下的 Dock 行为。

## 用户怎么到达

- 默认桌面边缘的 Dock；悬停图标、左键启动 / 聚焦、右键打开菜单。
- 从启动台固定应用，或在 Dock 内直接拖拽排序。
- 最小化窗口后悬停 Dock 图标查看预览。

## 怎么驱动

```powershell
# Dock 合成基准
powershell -ExecutionPolicy Bypass -File tools\verify-macdesk.ps1 -Profile bench

# 手工等价命令
macdesk.exe --bench-dock --smoke-test 14 --test-data-dir <独立空目录>

# 需要独立桌面的 Dock / 预览测试
powershell -ExecutionPolicy Bypass -File tools\run-ignored-tests.ps1 -Group isolated-desktop
```

- 相关 ignored 测试：
  - `hover_sweep_and_gap_hits`
  - `rapid_hover_restores_minimized_window_before_next_capture`
  - `minimized_chrome_outside_the_cockpit_monitor_uses_hidden_live_frames`
  - `minimized_last_frames_end_to_end`
  - `single_post_restore_sync_binds_restored_rcsource_without_retries`
- 证据：`BENCH_DOCK_OK` 日志、退出码 0、Dock 截图 / 录屏；涉及最小化预览时附悬停前后对比。
- 手工覆盖：启动应用、切换多窗口、右键菜单、拖拽排序、最小化 / 恢复、全屏游戏避让。

## 常见坑

- DWM 缩略图和真实窗口交互依赖真实桌面；不要在 GitHub 托管 runner 或日常会话里强行跑。
- “最小化窗口截图预览”和“动态预览（实验性）”互斥，默认静态开、动态关。
- 动态预览只同时处理一个窗口；移开 / 关闭后要确认恢复最小化。
- 默认 WARP 软件渲染；GPU 模式和每屏帧率要单独记录环境，不能拿历史帧率当通用保证。
- `--bench-dock` 的帧率只代表合成基准，不代表真实桌面负载。
- 全屏游戏避让可能受多屏和 DWM 状态影响；多屏场景需要 `dual-monitor` 组或人工验收。

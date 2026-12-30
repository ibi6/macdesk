# 偏好设置（settings）

## 子功能

- 偏好设置窗口：外观 / 主题、快速设置、快捷键、台前与 AI、更新与关于、运行日志等页面。
- `Ctrl + K` 全局搜索；输入法预编辑文本也会参与匹配。
- 每块显示器独立的动画帧率上限（30 / 60 / 90 / 120 / 跟随屏幕）。
- 更新与关于：自动检查开关、手动检查、稍后 / 后台下载、提醒恢复。
- 运行日志页：打开配置目录、恢复上一版 `config.json.bak`、复制隐藏密钥后的安全 JSON。
- 快捷键：录制、冲突检查、重新启用后的组合键保存。

## 用户怎么到达

- 从托盘 / 菜单 / 程序坞打开 MacDesk 偏好设置。
- 设置窗口内使用左侧导航或 `Ctrl + K` 搜索页面与设置项。
- 隔离验证时通过 `--settings` 直接打开设置页。

## 怎么驱动

```powershell
# 隔离打开设置页（推荐用脚本）
powershell -ExecutionPolicy Bypass -File tools\verify-macdesk.ps1 -Profile ui -Panel updates

# 手工等价命令
$env:MACDESK_QA_PANEL = "updates"
macdesk.exe --settings --smoke-test 15 --test-data-dir <独立空目录>
```

- `MACDESK_QA_PANEL` 可选：`updates`、`shortcuts`。
- 只给测试进程设置 `MACDESK_QA_PANEL`，不要改用户环境变量。
- 相关 ignored 测试（`isolated-desktop` 组）：
  - `settings_rows_follow_parent_toggles_in_rendered_ui`
  - `redesigned_control_center_pages_keep_controls_visible_and_actions_intact`
  - `redesigned_pages_keep_navigation_and_controls_reachable`
  - `reflow_controls`
  - `isolated_appearance_editor`
  - `widget_editors_keep_fields_and_save_actions_reachable`
- 证据：设置页截图、退出码、`SMOKE_OK` 日志、测试目录中的配置差异（如开关前后）。
- 涉及更新检查时，先确认处于隔离模式；隔离模式会停用定时检查。

## 常见坑

- 不要用日常配置目录测试开关；用 `--test-data-dir` 并核对日常配置未被修改。
- 设置窗口可缩放，验证要覆盖重排 / 滚动后控件仍可达。
- 快捷键冲突只覆盖 MacDesk 内部组合键；系统级快捷键不在自动验证范围。
- 更新页的“立即检查”会读公开版本；未经同意不要触发下载或安装。
- `config.json.bak` 恢复会改测试目录中的配置；只在隔离目录验证。

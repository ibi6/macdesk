# 台前驾驶舱（stage-wall）

## 子功能

- `Alt + Space` 打开全屏多窗指挥舱；空间 / 聚焦 / 连排三种视图。
- 真实窗口实时嵌入互动；聚焦视图冻结模板、新窗口填空位、满后滚动。
- 单排 / 双排、横竖屏布局、主窗左右 / 上下、锁定大小、恢复自动。
- 多显示器独立台前、切换主屏 / 副屏、连锁启动模式、窗口跨屏转移。
- 退出 / 接管 / 窗口关闭后的原始桌面布局还原。

## 用户怎么到达

- 按 `Alt + Space`（按鼠标所在屏触发对应显示器台前）。
- 在偏好设置「台前与 AI」中调整布局、主屏 / 副屏、连锁启动等。
- 在台前卡片上点击、拖拽、关闭，或点“→副屏 / →主屏”。

## 怎么驱动

```powershell
# 先跑隔离 smoke，确认应用能正常启动和退出
powershell -ExecutionPolicy Bypass -File tools\verify-macdesk.ps1 -Profile ui -Panel updates

# 台前相关 ignored 测试（只在独立 Windows 桌面）
powershell -ExecutionPolicy Bypass -File tools\run-ignored-tests.ps1 -Group isolated-desktop
```

- 相关 ignored 测试：
  - `fullscreen_exit_restores_mouse_with_secondary_stage`
  - `stage_preview_lifecycle`
  - `maximized_reflow_and_user_takeover`
  - `reflow_lifecycle`
  - `minimized_focus_aspect_reads_restore_placement_not_parked_rect`
  - `released_hero_thumbnail_rebinds_to_the_restored_source_size`
  - `invalidate_re_measures_resized_source_geometry`
- 双屏拖拽：`cross_display_drag_end_releases_slot_instead_of_clamping`（`dual-monitor` 组，需要两块显示器）。
- 手工覆盖：进入 / 退出台前、空间 / 聚焦 / 连排、锁定大小、拖拽窗口、关闭主窗、切屏、退出后核对原窗口位置。
- 证据：进入前 / 退出后的窗口位置截图或录屏、退出码、`SMOKE_OK` 日志；多屏要标明显示器配置。

## 常见坑

- 台前会接管真实窗口；不要在未授权的情况下对日常桌面运行 `--test-desktop` 或手工接管。
- 多屏、DWM、全屏游戏、窗口 cloaked 状态都会影响结果；不能只用单屏夹具推断多屏行为。
- 聚焦模式冻结模板：新窗口只填空位；验证“满后滚动”和“已有卡片零位移”。
- 退出 / 崩溃后必须恢复原始布局；测试后核对窗口位置和最大化状态。
- 副屏台前只管理自身显示器窗口；主屏台前打开时才管理全部窗口。
- 跨屏拖拽和“→副屏 / →主屏”是不同路径，分别覆盖。

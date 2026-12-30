# 桌面小组件（widgets）

## 子功能

- 10 款桌面小组件：时钟、农历日历、性能环、媒体卡、AI 额度、倒数日、待办、备忘录、天气、电池与外设。
- 每张卡片独立右键菜单：`1×1 / 2×1 / 2×2` 尺寸、7 色玻璃配色、编辑、锁定防误拖。
- 拖动相邻边缘磁吸对齐；小组件库连续添加；桌面数量实时显示。
- 待办编辑：文字、重要标记、完成状态一起保存；32 个完成位；满额时保留未提交输入。
- 倒数日：严格日期校验、当天状态、默认下一年元旦。

## 用户怎么到达

- 桌面小组件区域；右键卡片打开尺寸 / 配色 / 编辑 / 锁定菜单。
- 从小组件库添加卡片；在偏好设置或小组件编辑器中修改。
- 待办 / 倒数日面板读取测试配置中第一张对应类型的卡片。

## 怎么驱动

```powershell
# 待办 / 倒数日隔离面板
powershell -ExecutionPolicy Bypass -File tools\verify-macdesk.ps1 -Profile ui -Panel todo
powershell -ExecutionPolicy Bypass -File tools\verify-macdesk.ps1 -Profile ui -Panel countdown

# 手工等价命令
$env:MACDESK_QA_PANEL = "todo"
macdesk.exe --test-shell --smoke-test 8 --test-data-dir <独立空目录>

# 需要独立桌面的小组件测试
powershell -ExecutionPolicy Bypass -File tools\run-ignored-tests.ps1 -Group isolated-desktop
```

- 相关 ignored 测试：
  - `gallery_and_scaled_widget_frames`
  - `redesigned_widget_actions_keep_original_todo_indices`
  - `imported_widget_calendar_buttons_preserve_layout_and_preview_is_read_only`
  - `widget_editors_keep_fields_and_save_actions_reachable`
- 手工覆盖：添加 / 删除、改尺寸、改配色、锁定 / 解锁、拖动磁吸、编辑待办、编辑倒数日、满额保存。
- 证据：卡片截图、测试目录配置差异、退出码、`SMOKE_OK`；待办 / 倒数日附保存后的文本与日期。

## 常见坑

- `MACDESK_QA_PANEL=todo` / `countdown` 读取测试配置里的第一张对应卡片；测试前先确认夹具存在。
- 待办只有 32 个完成位；满额时要保留未提交输入，腾出空位后再保存。
- 倒数日拒绝 `2028-02-30` 等非法日期；验证“拒绝 → 改正 → 保存”整条路径。
- 小组件预览应为只读；不要因为预览操作改写测试配置。
- 卡片位置 / 尺寸与 DPI、多屏有关；截图时记录显示器与缩放。
- 不要用日常配置验证“锁定 / 配色 / 删除”等会写配置的操作。

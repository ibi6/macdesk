# 社区反馈核对与本地修复（2026-12-10）

核对基线：`main` 的 `d9845b7` / MacDesk 1.7.3；GitHub 远端 main 在读取时也是该提交。本轮只做本地 Git 修改，不推送、不发布、不回复或关闭远端 issue。

## 读取范围

- [B 站视频 BV1uekozvEEZ](https://www.bilibili.com/video/BV1uekozvEEZ/)：公开接口标注 253 条；按热门、最新两种顺序读取到末页，再展开楼中楼，得到 **77 条主评论 + 175 条回复 = 252 条可见评论**。接口未返回另外 1 条，不能声称已读完 253 条。
- [GitHub issues](https://github.com/ibi6/macdesk/issues)：读取 #1–#14 的正文及现有回复。6 项仍开放，但开放状态不等于功能尚未实现。
- 原始公开接口快照保存在仓库外的 `E:\win桌面\feedback-2026-12-10`，不将评论者资料或联系方式带入源码仓库。

## 本轮修复

### Dock 恢复最大化窗口（issue #13）

来源：[issue #13](https://github.com/ibi6/macdesk/issues/13)。

- 用临时原生 Win32 窗口复现：最大化 → 最小化 → 项目恢复函数 → 窗口变成普通尺寸。原回归测试失败。
- 恢复侧读取 `WINDOWPLACEMENT`，遵循 `WPF_RESTORETOMAXIMIZED`。普通窗口只请求一次 `SW_RESTORE`；`SC_RESTORE` / `OpenIcon` 兼容消息仅保留给需要它们的 Delphi `TApplication` owner。
- 完整 `focus_window` 路径还存在第二处缺陷：`SwitchToThisWindow` 兜底再次恢复窗口，能取消刚恢复的最大化。已移除该重复恢复，用只调整前台和 Z 序的兜底。
- 托盘唤醒共用同一恢复函数，去掉提前调用 `SW_SHOWNORMAL`，避免已最大化窗口被重新窗口化。
- 多窗口应用记住本次运行内最近激活的窗口；点击时优先真实前台，其次最近激活的窗口，避免固定选择 `windows[0]`。关闭的窗口从记录中移除。

### 托盘单击语义（B 站 PixPin 反馈）

来源：[评论 322697069905](https://www.bilibili.com/video/BV1uekozvEEZ/#reply322697069905)。

- 原实现发出单击后等待 75ms，只要目标进程没有成为前台，就追加双击和强制窗口恢复。截图、快捷操作等托盘工具并不需要自己的进程成为前台，因而该判断会误触额外动作。
- 顶栏/托盘面板操作现在只转发一次原生手势，不追加双击，不重新启动 exe，也不通过窗口恢复冒充托盘点击。左键不强制切换前台；操作前先收起 MacDesk 托盘弹窗。
- Dock 的应用唤醒仍可恢复对应窗口，与原生托盘点击分开处理。
- Windows 11 无可读 legacy callback 的图标：尝试在 Explorer 原生托盘/溢出区中精确匹配可访问按钮，通过 Invoke / ShowContextMenu 调用。歧义匹配或不可用时给出提示，要求使用原生托盘，不随意启动应用或猜测回调消息。
- UI Automation 设置连接和事务超时，仅扫描已存在的原生托盘窗口；隐藏的 Win11 溢出项若未暴露可调用按钮，仍需从原生托盘操作。这不是完整的 Win11 隐藏托盘交互支持。

## GitHub issues 核对

| Issue | 当前判断 | 本轮处理 |
| --- | --- | --- |
| [#14 顶栏自动隐藏](https://github.com/ibi6/macdesk/issues/14) | 已有常驻 / 自动隐藏 / 智能避让，作者也已回复入口；全屏避让另有逻辑 | 核对设置、视图和现有测试，不重复添加 |
| [#13 最小化后丢失最大化](https://github.com/ibi6/macdesk/issues/13) | 当前代码可复现缺陷 | 本轮修复并加入原生窗口回归测试 |
| [#12 隐藏托盘与固定顶栏](https://github.com/ibi6/macdesk/issues/12) | 1.6.1 已有实现；点击交互仍有上述缺陷 | 修正点击行为，明确 Win11 回退边界 |
| [#11 外观与 Windows 图标](https://github.com/ibi6/macdesk/issues/11) | 1.6.0 已有主题预设、默认不透明设置页和 Win11 图标选项 | 核对实现，不因 issue 仍开放而重复改造 |
| [#10 副屏任务栏](https://github.com/ibi6/macdesk/issues/10)、[#9 副屏触发显示桌面](https://github.com/ibi6/macdesk/issues/9) | 已关闭；当前代码有仅隐藏主屏任务栏、限制主屏热角及停留判定 | 保留现有回归测试 |
| [#8 Windows 任务栏自动隐藏](https://github.com/ibi6/macdesk/issues/8) | 已关闭；已有自动隐藏状态保存和 Explorer 状态同步 | 保留现有回归测试 |
| [#7 联系方式](https://github.com/ibi6/macdesk/issues/7) | 推广合作咨询，不是软件缺陷 | 不代替作者联系或公开回复 |
| [#6 禁用 Windows 重复功能](https://github.com/ibi6/macdesk/issues/6) | 缺少具体要禁用的功能，作者已追问，尚无补充 | 不擅自禁用系统功能 |
| [#5 Dock 自定义](https://github.com/ibi6/macdesk/issues/5)、[#4 快捷键](https://github.com/ibi6/macdesk/issues/4)、[#3 托盘缺失](https://github.com/ibi6/macdesk/issues/3)、[#2 布局](https://github.com/ibi6/macdesk/issues/2)、[#1 缩放和任务栏](https://github.com/ibi6/macdesk/issues/1) | 已关闭，相关设置和回归测试已存在 | 本轮完整测试继续覆盖，不将其状态视为全部设备实测通过 |

## B 站其余反馈与缺口

| 反馈 | 与当前版本对照 |
| --- | --- |
| 磨砂 / 深色玻璃 / GPU 加速 | 已有四种材质、深浅主题及 WARP / 硬件渲染切换 |
| 4K / 超宽屏错位、HUD 混入 Dock | 已有 DPI 重排、图标自适应、HUD 过滤及相关测试 |
| 每日待办无法编辑、蓝牙电量 | 已有组件编辑和蓝牙/BLE/HID/XInput 电量实现；不等于所有外设都支持 |
| 换壁纸打乱图标、缩略图顶部圆角 | 1.7.3 已修改壁纸 COM 路径和缩略图圆角；未新增针对这些问题的现场复现 |
| [副屏无 Dock、广联达冲突](https://www.bilibili.com/video/BV1uekozvEEZ/#reply322610007937) | **副屏 Dock 仍未实现**；当前视图按主屏创建。广联达缺少版本、具体模块和冲突表现，不能据此编写可信修复 |
| [chat 窗口黑屏](https://www.bilibili.com/video/BV1uekozvEEZ/#reply322663876993) | 应用名称、版本、入口不清楚，作者追问后暂无补充；未确认复现，也不宣称已修复 |
| [顶栏设置常驻却偶尔消失](https://www.bilibili.com/video/BV1uekozvEEZ/#reply322697069905) | 常驻逻辑存在，但真全屏和台前驾驶舱会主动隐藏顶栏；尚无足够证据确定反馈属于哪种触发，不能用关闭全屏避让掩盖问题 |
| 鼠标卡顿、更新后变卡 | 已有 Raw Input、按需重绘、玻璃缓存等改动；本轮未在评论者的机器上复现，不宣称所有卡顿已消失 |
| 资源占用和宣传口径 | 当前是依托 Explorer 的桌面外壳；README 的旧体积/内存/180Hz 数字不应当作所有模式的实测保证 |
| Linux、替代 Explorer、全局红绿灯按钮 | 属于独立平台或跨应用功能扩展，本轮不把这些愿望列为已修复的现有缺陷 |

## 验证记录

- 修复前：原生窗口“最大化 → 最小化 → 恢复”测试失败。
- 修复首处后：直接恢复辅助函数通过，但完整 `focus_window` 路径仍失败；由此定位重复恢复兜底。
- 移除重复恢复后：完整原生窗口恢复回归通过。
- `cargo test --workspace --locked`：**66 项通过，0 失败**。新增的测试覆盖同线程/跨线程原生窗口恢复、Dock 多窗口选择、legacy/v4 托盘回调及精确名称匹配。
- `cargo build --workspace --release --locked --target-dir target/community-feedback`：通过，无编译警告；再次运行确认产物与最终源码一致。
- 运行该目录的 `macdesk.exe --smoke-test 8`：8 秒后正常退出，日志出现 `SMOKE_OK`，退出码 0；配置文件 SHA-256 未变，原主程序及守护进程仍存活。
- 隔离启动样本使用 WARP：私有提交内存 23.71 MB、工作集 47.45 MB。该单次隔离样本不代表长时间运行、所有视图或硬件 GPU 模式的占用。新主程序为 2,796,032 字节，守护进程为 130,048 字节。
- README 已明确 Explorer 依赖、默认软件渲染及历史指标边界，去掉将旧体积/内存/帧率当作当前通用保证的表述。
- 本地测试产物位于 `target/community-feedback/release`，当前桌面仍运行原路径下的 1.7.3，未替换正在使用的程序。
- 本机为 Windows 10 19045；没有 Windows 11、多屏、广联达或 PixPin 的完整实机交互证据，不把回调协议测试冒充那些环境下的端到端验收。

# 社区反馈核对与本地修复（2026-12-10）

核对基线：`main` 的 `d9845b7` / MacDesk 1.7.3；GitHub 远端 main 在读取时也是该提交。调查与开发阶段按要求只做本地 Git 修改；后续已获明确授权发布 v1.7.4 并回复相关 issue，#6 暂不处理。分阶段验证记录保留当时的运行状态。

## 读取范围

- [B 站视频 BV1uekozvEEZ](https://www.bilibili.com/video/BV1uekozvEEZ/)：公开接口标注 253 条；按热门、最新两种顺序读取到末页，再展开楼中楼，得到 **77 条主评论 + 175 条回复 = 252 条可见评论**。接口未返回另外 1 条，不能声称已读完 253 条。
- [GitHub issues](https://github.com/ibi6/macdesk/issues)：读取 #1–#14 的正文及现有回复。6 项仍开放，但开放状态不等于功能尚未实现。
- 原始公开接口快照保存在仓库外的 `E:\win桌面\feedback-2026-12-10`，不将评论者资料或联系方式带入源码仓库。

## 首轮修复（a76ed36）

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
- 首轮 UI Automation 只扫描已存在的原生托盘窗口；后续已补上精确展开隐藏托盘、刷新匹配及 WASDK 宿主支持，见下方续修记录。不可访问或存在歧义的项目仍保留明确的原生托盘回退入口。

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
| [副屏无 Dock、广联达冲突](https://www.bilibili.com/video/BV1uekozvEEZ/#reply322610007937) | **副屏 Dock 按用户要求暂不开发**。广联达已加入可撤回的原生兼容模式，并排除强制嵌窗、实时预览和工作区重排；目标软件未安装，原评论的具体冲突仍不能作实机修复保证 |
| [chat 窗口黑屏](https://www.bilibili.com/video/BV1uekozvEEZ/#reply322663876993) | 已用原生窗口复现“无标题 Chromium 宿主被误判为主窗”，修复误唤起；最小化预览显示恢复提示，另可启用按应用原生兼容。原评论未说明 chat 的具体软件，不能把夹具回归等同于该软件现场复测 |
| [顶栏设置常驻却偶尔消失](https://www.bilibili.com/video/BV1uekozvEEZ/#reply322697069905) | 已修复全屏检测依赖性能采样、漏掉纯样式变化、普通最大化及副屏 D3D 状态误判等路径，并记录全屏避让原因；真正全屏仍正常避让，不以关闭功能掩盖问题 |
| 鼠标卡顿、更新后变卡 | 已有 Raw Input、按需重绘、玻璃缓存等改动；本轮未在评论者的机器上复现，不宣称所有卡顿已消失 |
| 资源占用和宣传口径 | 当前是依托 Explorer 的桌面外壳；README 的旧体积/内存/180Hz 数字不应当作所有模式的实测保证 |
| Linux、替代 Explorer、全局红绿灯按钮 | 属于独立平台或跨应用功能扩展，本轮不把这些愿望列为已修复的现有缺陷 |

## 首轮验证记录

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

## 续修：顶栏、后台窗口、广联达兼容与 Win11 托盘

### 顶栏和全屏恢复

- 前台窗口几何检查从 CPU/内存/网速采样中分离：正常约每秒检查一次，已让出桌面时每 500ms 检查一次，锁屏时暂停。关闭性能显示和小组件后也能识别同一 HWND 退出 F11。
- 窗口签名包含样式位，防止位置和尺寸不变的全屏切换被漏掉。
- 使用 DWM 可见边界判断覆盖；带标题栏和缩放边框的普通最大化窗口不会仅因覆盖屏幕被判成全屏。D3D 通知状态还必须满足前台窗口实际覆盖主屏，避免副屏游戏让主屏顶栏消失。
- 日志记录全屏避让启用/退出和顶栏模式，不记录窗口标题。

### 后台聊天窗口与黑色预览

- 原生回归夹具创建无标题的 `Chrome_WidgetWin_1` 宿主：修复前恢复评分为 **4740**，会被强制显示；修复后为 **0**。相同规则也用于台前驾驶舱发现后台聊天窗口，拒绝通用 Chromium/Qt 无标题宿主，同时保留已知微信主窗类的兼容。
- 最小化窗口的 Dock 预览改为“点击恢复”提示，避免拿空白 DWM 缩略图冒充实时画面。
- 对特殊渲染软件可在 Dock 右键启用原生兼容模式：台前驾驶舱只提供原生打开，不移动、缩放或嵌入该窗口，也不注册其 DWM 实时缩略图。

### 应用原生兼容模式

- 新增「偏好设置 → 应用兼容性」：总开关、广联达自动兼容、已添加应用的恢复常规按钮、Windows 原生托盘入口。
- 默认识别安装路径中的完整 `Glodon` / `广联达` 目录；其他安装目录或其他软件可通过 Dock 右键手动添加，快捷方式先解析到目标 exe。匹配使用完整路径或精确 exe 名称，避免子串误判；内置规则可按应用退出或整体关闭。
- 兼容应用在前台时暂停 MacDesk 键盘拦截、热角和悬浮界面，让出音量 OSD、任务栏及工作区；离开后恢复进入前的临时任务栏状态和配置。系统托盘、开始菜单等短暂系统界面不会令该模式抖动退出；切回桌面或其他应用会退出。
- 即使兼容应用在后台，也不会被工作区修正线程强制“还原 → 最大化”，避免干扰 CAD/特殊渲染窗口。
- 不改动广联达安装文件、工程、授权组件或驱动。本机没有目标广联达环境，因此交付的是桌面集成层的兼容规避机制，不能声称已定位评论者机器上的全部冲突。

### 原生托盘交互

- 独立 `native_tray` 模块支持 classic overflow、Win11 XAML 及 WASDK 宿主；跨宿主匹配会去重，只在真正系统托盘祖先范围内选图标，排除任务栏应用按钮。
- 图标尚未出现在可访问树时，精确找到系统隐藏图标箭头，仅展开一次，短暂刷新后匹配目标并调用一次。已展开时不反向收起；同名歧义或无法调用时不猜测目标、不重启 exe。
- 使用属性缓存减少跨进程调用；左键支持 Invoke / LegacyIAccessible，右键使用 ShowContextMenu。回归验证隐藏项展开、可见项直接操作、歧义拒绝和有界超时。
- 「打开原生托盘」也移除 `Win+B → Enter`，避免误激活首个图标；改为 COM 后台线程精确展开并确认原生溢出窗可见。正常运行下必要时临时显示原生任务栏。
- 实际设置入口测试发现原 STA 命令线程上的 UIA 调用没有返回；按 [Microsoft 的线程建议](https://learn.microsoft.com/en-us/windows/win32/winauto/uiauto-threading) 改为独立 MTA 线程。调用者最多等待三秒，同一时间只允许一项请求；查询有截止时间，超时后不继续触发新动作，避免拖住配置保存、音量等命令。
- 尚无 Win11 真机，协议流程测试和 Windows 10 验证不能代替所有 Win11 版本的验收。

### 续修验证

- `cargo test --workspace --locked`：75 项通过，0 失败。
- 新增仅用于回归的 `window_fixture` 示例，六秒后自动退出，可自动进入/退出全屏；`--test-data-dir` 仅允许在 smoke/benchmark 模式覆盖配置目录，使统计关闭和兼容模式场景不必改动用户配置。
- `cargo build --workspace --bins --examples --release --locked --target-dir target/community-feedback`：通过；包含主程序、守护进程及回归夹具。
- 使用独立配置各启动 10 秒：关闭 CPU/网速统计和小组件时，夹具进入/退出全屏均被日志记录；复制到 `Glodon` 目录的夹具在前台时启用原生兼容，退出后恢复。两次均输出 `SMOKE_OK` 并正常结束。
- 实际打开隔离设置窗口，检查「应用兼容性」页的排版与完整入口；总开关关闭/重新开启均有正确反馈，配置保存后恢复为开启。通过「更新与关于 → 安全退出 MacDesk」正常退出该测试实例。
- 设置测试前后，用户原配置 SHA-256 一致；原主程序 PID 17232 和守护进程 PID 17056 均继续运行。新产物未替换当前桌面程序。
- MTA 修正后再跑 90 秒设置测试，出现 `SMOKE_OK` 并干净退出。两次原生托盘展开均返回明确失败提示，随后关闭/恢复自动兼容开关仍成功写入隔离配置，证明命令队列不会被 UIA 卡住；没有取得原生溢出区成功展开的端到端证据，不将该项标记为实机验收通过。

## 再次续修：原生托盘展开

- 保留上面的失败记录作为修复前基线。加入本地 Debug 诊断后确认：任务栏隐藏时 `Shell_TrayWnd` 的 UIA 子项数为 **0**；仅补充可访问名称无法解决这一场景。
- 补齐旧托盘 `Notification Chevron` / `通知 Chevron` 和控件 ID 的识别。Windows 10 另走原生按钮路径：只查找主任务栏 `TrayNotifyWnd` 下 ID 为 1502 的 `Button`，验证属于同一 Explorer 进程后，发送一次有 300ms 超时的标准按钮点击；不点击任务栏应用按钮。
- 调用后继续检查真实 `NotifyIconOverflowWindow` 可见状态，已展开时直接成功，避免再次点击将其收起。Win11 XAML/WASDK 继续使用原先限定范围内的 UIA 路径。
- **本机实测成功**：从隔离设置页点击「打开 Windows 原生托盘」，日志先记录 `classic chevron clicked=true`，随后记录 `Windows 原生托盘已展开`；该进程 150 秒后 `SMOKE_OK` 并正常退出。用户配置哈希未变，原桌面进程继续运行。
- 回归用例先在旧识别逻辑下失败，再验证补齐名称和控件 ID；Win11 路径仍缺实际设备验证。

## AI 额度显示与小组件编辑

- 新增「偏好设置 → AI 显示与排序」及额度面板的「自定义」入口：逐项显隐、上下排序、顶栏主来源选择、完整状态/名称与额度/仅名称三种格式，并显示当前顶栏预览。变化同步到额度面板、灵动岛及额度小组件。
- 原始已发现来源单独保留；隐藏不丢失来源，可从设置恢复。旧配置默认沿用原来的自动选择和显示方式，新显示偏好持久化到配置。
- 修复小组件没有处理底层 `DoubleClick` 事件的问题。备忘录、待办、天气、倒数日可双击进入编辑，位置锁定也允许编辑；待办单击复选框完成/取消，正文保留双击编辑。
- 备忘录和待办编辑器增加字体（雅黑/系统/等宽）、11–22 DIP 字号、加粗选择；保存后应用，取消不改动配置。正文默认增大至 14 DIP，便签行距随字号调整，待办删除线按实际字体测量。
- 独立图形回归实际选择 Codex 为主来源，将其移至首位、隐藏 Antigravity 并改为「仅名称」；设置预览、额度面板和额度组件均同步，面板「自定义」可正确返回设置。
- 实际双击备忘录，输入两行中文，选择等宽字体、16 DIP 和加粗并保存；组件立即显示新正文和样式。待办单击复选框变为 1/2 完成，双击正文进入编辑；修改字体后取消，磁盘仍保持原来的 14 DIP / 微软雅黑 / 未加粗。
- 首次图形回归持续 360 秒，输出 `SMOKE_OK` 并正常退出。重启后 Codex 主来源、顺序、隐藏项和显示格式均保持；备忘录正文及 16 DIP 加粗样式保持。再将隔离配置的位置锁定设为开启，实际确认仍能双击进入编辑，编辑器保留所选字体和字号。
- 最终 `cargo test --workspace --locked --quiet`：**78 项通过，0 失败**；`cargo check --workspace --bins --examples --locked` 和 release 主程序/示例构建通过。新增测试覆盖来源隐藏后恢复、自定义排序与主来源、显示格式、旧配置和备忘录内容的迁移。
- 最终产物重启运行 90 秒后再次 `SMOKE_OK` 并正常退出；所有隔离回归结束，用户原配置 SHA-256 保持一致，原桌面主程序与守护进程继续运行。

## 桌面时钟秒数不刷新（B 站评论截图）

来源：评论截图「桌面小组件数字时钟，宽幅2和大号2，秒的数字不会动，只有鼠标放上去才会刷新」。

- 原因：桌面时钟在 `wide`(2×1) / `large`(2×2) 尺寸下绘制 `HH:MM:SS`，但主循环只在**分钟变化**时把 `clock` 小组件标脏；秒变化只刷新顶栏。组件窗口只有悬停/拖动等输入事件才会重绘，于是秒数字冻结。
- 修复：新增 `size_shows_clock_seconds`（仅 `wide`/`large`）与 `WidgetsView::clock_shows_seconds`（还要求 slot 实际可见）。秒变化时对 clock slot 标脏；空闲休眠在存在此类组件时按秒边界唤醒，与顶栏秒针共用同一套 1000ms 截止时间。小组件库的时钟预览同步按秒重绘（`preview_shows_seconds`）。
- `small`(1×1) 不显示秒，仍按分钟刷新，不额外唤醒。
- 像素级验证（`PrintWindow` + `PW_RENDERFULLCONTENT` 抓组件窗口，全程不移动鼠标）：
  - `wide`：两次相邻抓帧差异 447 px，差异包围盒 `x 185–207 / y 60–93`，正好是 `:SS` 数字区域；`large` 差异包围盒 `x 221–250 / y 69–110`。
  - `small` 对照组：两次抓帧 0 px 差异，确认没有多余闪烁或整卡重绘。
  - 每个隔离实例均 `SMOKE_OK` 正常退出。
- 开销：独立配置实测空闲占用（16 秒采样）`wide` 时钟 0.4%–1.0% 单核，`small` 0.26%，内存稳定在 50MB 并随后回收到约 18–19MB；相邻抓帧的像素差异只落在秒数字区域，卡片其余部分（含毛玻璃底）外观无变化。
- 本机实测：用用户真实配置（`wide` 时钟位于 1560,892）启动新产物，两次抓帧差异 368 px，包围盒 `x 184–208 / y 60–94`，悬停无关，确认端到端生效。
- `cargo test --workspace --quiet`：**99 项通过，0 失败，3 项忽略**；新增用例覆盖尺寸与秒数显示的对应关系。
- 上一提交 `e5c7703`（隐藏托盘溢出清理）已随本次 release 构建并投入本机运行（v1.7.4，LowMemory 渲染），但未在本轮重新做托盘展开的端到端验收，Win11 XAML 路径仍缺真机证据。


## 副屏 Dock 唤醒窗口跟随 + 一键自动升级

### 副屏 Dock 打开已运行应用不跟屏（用户实测反馈）

- 复现判断：`dock.launchOnSourceMonitor` 已存在且默认开启，`DockOnMonitor` 会包住图标点击产生的启动/聚焦/最小化/循环动作。真正的缺口是四处边界：
  1. `activate_entry` 里「前台就最小化」没看屏：窗口在主屏、点副屏 Dock 会直接缩下去（用户看到的"没反应"）。
  2. Dock 预览卡、Dock 右键菜单里的窗口项在 popovers 内部发出，未带屏信息。
  3. Chromium/Electron/Office 激活后会重放自己记住的位置，覆盖只做一次的 `SetWindowPlacement`。
  4. UWP `ApplicationFrameWindow` 可能忽略 `WINDOWPLACEMENT`。
- 修复：
  - 新增 `dock_click_minimises(foreground, minimized, on_this_monitor, prefer_source_monitor)`：只有窗口本来就在这块 Dock 所在屏且在前台时才最小化，否则搬过来。
  - 新增 `PopoversView::dock_window_menu_target` + `wrap_actions_on_monitor`：预览卡/右键菜单的窗口动作按 Dock 所在屏补上 `DockOnMonitor`。
  - `windows.rs` 抽出 `monitor_transfer_rect`，新增 `force_move_window_to_monitor`（UWP/ XAML 回退）与 `schedule_monitor_correction`（聚焦后 90/260/520ms 三次校正，仍不对则强制搬）。
- 双屏实测（`--example monitor_transfer_check`，本机 0/1920 与 -1920/-384 两块屏）：UWP 记事本三条路径全部 `landed=true`，输出 `PASS`。
- `cargo test --workspace --quiet`：**103 项通过，0 失败，3 项忽略**；新增「跨屏前台窗口应搬运而非最小化」「预览卡/右键菜单动作补屏信息」两个用例。

### 一键自动升级（issue #15，sheepSSR）

- 原有能力：自动检查 GitHub 最新版本、下载 zip 到 `%APPDATA%\MacDesk-RS\updates\`、设置页只能「打开安装包位置」手动解压。
- 新增：
  - 发现新版本后弹出居中玻璃卡片：`发现新版本 vX.Y.Z` + release notes +「稍后」/「立即升级」；同一版本每次运行只提示一次。
  - 「立即升级」→ 复用后台下载 → 下载完成即覆盖替换 → 自动以 `--relaunch` 启动新版本并退出旧进程。
  - 替换实现（`updater::stage_portable_update`）：用系统自带 `System32\tar.exe` 解压到临时目录，先备份到 `.macdesk-backup/` 再覆盖（运行中的 exe 只能改名不能覆盖，改名为备份后写入新文件），失败自动回滚，成功后删除更新包。
  - 安全边界：`can_replace_install_dir` 拒绝含 `Cargo.toml` 的源码目录和 `target\release|debug` 构建产物，也拒绝缺少 `macdesk-guard.exe` 的非便携目录，避免把开发目录当安装目录覆盖。
- 实测：
  - 把 `dist/MacDesk-1.7.4-x64-Portable` 复制到临时目录并**在运行中**执行覆盖：退出码 0、exe 哈希变化、guard 同步替换、zip 已删除、`.macdesk-backup` 保留旧文件，旧进程随后 `SMOKE_OK` 干净退出。
  - 用 `MACDESK_FAKE_UPDATE=1`（QA 钩子）在隔离实例渲染弹窗并截图核对：470×219 居中卡片，标题、当前版本说明、三行更新说明、两个按钮均完整可读；另加一层 scrim 避免背景正文透出干扰。
- 已知限制：下载没有百分比进度（只显示「下载中...」并禁用按钮）；未校验 SHA256（依赖 HTTPS + GitHub 源）；开发构建只提示下载、不自动覆盖；真正便携版的「弹窗→点击→覆盖→重启」全链路仍需下一个版本发布时实机点一次。

## issue #16 休眠按钮 / #17 原生托盘没有关闭入口 / #18 无线设备电量

### #16 电源菜单加「休眠」（IannTao）

- 电源瓷砖原来是固定 4 个（锁屏/睡眠/重启/关机），改为按需拼接：Windows 真有休眠能力时插入「休眠」变成 5 个，否则维持 4 个。
- 能力判定 `windows::hibernate_available()` 读 `HKLM\SYSTEM\CurrentControlSet\Control\Power\HibernateEnabled`，与系统电源菜单一致；`powercfg /h off` 的机器不会出现这个按钮，避免点了只是睡眠。
- 动作 `PowerAction("hibernate")` 走 `shutdown.exe /h`（自身会启用 SeShutdownPrivilege，非管理员也能休眠），失败再退回 `SetSuspendState(true,false,false)`。
- 新增 `PowerGlyph::Hibernate`（小月牙 + Z），与睡眠的纯月牙区分；5 瓷砖在 320pt 内容宽内每格 56.8pt，标题/次级文字都不截断。
- 实测：本机 `HibernateEnabled=0`，用 QA 钩子 `MACDESK_QA_PANEL=powermenu`（仅 `--smoke-test` 实例）强制渲染 5 瓷砖并截图核对，锁屏/睡眠/休眠/重启/关机 一行排开、无重叠。真机休眠动作没有执行（会把机器挂起，不做破坏性验证）。

### #17 打开原生托盘后找不到地方关闭（IannTao）

- 根因：`AppAction::OpenNativeTray` 只做「reveal」，弹出的溢出面板由 Explorer 拥有、没有关闭按钮，而我们为它临时抬起的任务栏也没有回收路径（只有 Alt+T 或程序坞右键里的另一项）。
- 新增 `native_tray::close_native_tray_overflow()`（`ShowWindowAsync(SW_HIDE)`）与 `windows::{native_system_tray_visible, close_native_system_tray}`。
- 同一入口改成开关：设置 → 应用兼容性里的按钮按实时状态显示「打开 / 关闭 Windows 原生托盘」，程序坞右键、快捷入口发出的 `OpenNativeTray` 在面板已展开时也执行关闭。
- 自动回收：主循环每 220ms 探测一次面板可见性；面板一旦自己关掉（Esc / 点桌面 / Explorer 重启），把为它抬起的隐藏任务栏原样收回，用户不会卡在「任务栏一直亮着」的状态。
- 实测：`cargo run -p macdesk-win32 --example native_tray_toggle` → `open: requested=true before=false after=true` / `close: closed=true gone=true` / `PASS`；隔离实例截图核对按钮文案与右侧提示（「会临时显示被替换的任务栏；关闭托盘后自动恢复」）。

### #18 无线设备电量（IannTao，附 Rapoo VT3 / CHERRY MX 3.0S VID-PID）

- 加了一个**厂商无关**后端：读 HID 标准 `Battery Strength`（Generic Device Controls 0x0006 / 0x0020）的 feature 集合，没有 feature 再读一次 input 报告；百分比按 report descriptor 的 `LogicalMax` 归一化。这样新设备大多不用再写协议。
- VID/PID 名称提示按 issue 给的映射落地（`model_hint`）：`24AE:1412 → Rapoo VT3`、`046A:00EA/00E3 → CHERRY MX 3.0S`，只在产品字符串为空/是「Wireless Receiver」时生效，不覆盖真实名称；另加厂商中文名兜底（雷柏 / CHERRY / Holtek / Apple / SINO WEALTH）。
- 扫描策略调整：已知厂商仍走各自协议；未知厂商只保留「报告描述符里真有标准电量用途」的接口，避免把满机器的 HID 键盘都当外设。本机 20 个 HID 集合全量扫描（debug 构建）耗时 65ms，正式构建更快，且 30s 才跑一次。
- 新增诊断：`cargo run -p macdesk-win32 --example hid_battery_probe` 打印每个 HID 集合的 VID/PID、usage、报告长度、电量用途与读取结果。
- 未验证：本机没有 Rapoo VT3 / CHERRY MX 3.0S 硬件，标准电量后端在真实设备上的读数需要报告人跑一次上面的诊断确认。

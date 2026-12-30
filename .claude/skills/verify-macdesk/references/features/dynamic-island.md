# 灵动岛（dynamic-island）

## 子功能

- 分翼悬浮 / 顶栏下方 / 顶部刘海三种形态。
- 媒体控制与封面 / 歌名、增强型 LRC 歌词与译文、蓝牙耳机连接和音频输出切换提示。
- 番茄专注钟、文件暂存架（支持拖出）、通知角标、麦克风 / 摄像头隐私指示灯。
- 音量 / 亮度 OSD 接管；Win10 原生黑框 OSD 屏蔽。
- PURE 皮肤及展开 / 收起动效。

## 用户怎么到达

- 顶部灵动岛区域：点击展开媒体页，或悬停 / 触发媒体、专注钟、文件暂存架。
- 在偏好设置中选择灵动岛形态、皮肤和歌词相关选项。
- 播放 / 暂停媒体、切换音频输出、插入或拔出蓝牙耳机时自动出现提示。

## 怎么驱动

```powershell
# 隔离启动，先确认基本运行与退出
powershell -ExecutionPolicy Bypass -File tools\verify-macdesk.ps1 -Profile ui -Panel updates

# 手工等价命令
macdesk.exe --smoke-test 8 --test-data-dir <独立空目录>

# 需要独立桌面的灵动岛渲染测试
powershell -ExecutionPolicy Bypass -File tools\run-ignored-tests.ps1 -Group isolated-desktop
```

- 相关 ignored 测试：`island_live_render_sequence`。
- 手工覆盖：三种形态切换、展开 / 收起、播放 / 暂停、歌词行高亮、专注钟开始 / 取消、文件暂存架拖出、音量 / 亮度 OSD。
- 证据：灵动岛各状态截图或短视频、退出码、`SMOKE_OK` 日志；涉及配置时附测试目录差异。

## 常见坑

- 歌词联网白名单默认关闭；联网歌词测试属于 `network` 组，未经同意不要跑。
- 歌词来源可能依赖外部服务；离线时只验证本地歌词 / 空态，不要把网络失败当功能失败。
- 媒体控制依赖系统 SMTC / 音频状态；测试环境没有媒体会话时，先构造或记录“无媒体”空态。
- OSD 接管会碰 Win10 原生音量 / 亮度黑框；不要在日常会话里反复触发。
- 灵动岛贴顶显示，截图时要包含顶部区域；多屏时记录所在显示器。
- PURE 皮肤的展开动画涉及命中区域，验证时同时检查点击 / 悬停是否落在正确控件上。

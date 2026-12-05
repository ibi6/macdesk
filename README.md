# MacDesk

一款专为 **Windows 10 / 11** 打造的轻量化桌面美化与效率外壳套件，集成了 **180Hz 零回流程序坞 (Dock)**、**5 标签 OLED 灵动岛 (Dynamic Island)**、**顶部毛玻璃菜单栏与控制中心**、**液态玻璃启动台**、**桌面小组件**、**硬件级护眼夜览** 与 **原生快捷键生态**。

- **极致轻量**：3 进程架构（主进程 + 单共享渲染进程 + 原生系统助手），日常内存占用仅约 **80 MB**（空闲裁剪后低至 ~35–50 MB）。
- **180Hz 丝滑物理手感**：程序坞采用纯 `translate3d + scale3d` 零回流合成器波浪，灵动岛由 180Hz 解析解阻尼弹簧驱动，支持半途折返 0ms 响应。
- **防卡死高韧性设计**：无锁零分配低级键盘钩子（异步 `SendInput` 杜绝钩子重入死锁）、Win32 异步队列超时防卡死、`IsHungAppWindow` 冻结应用屏蔽、渲染进程看门狗自动防吞点击与崩溃自愈。
- **纯源码透明安全**：仓库不包含任何预编译 `.exe`；全部 C# 原生模块源码开源在 [`src/native-helpers/`](src/native-helpers/)，首次启动自动调用 Windows 自带 .NET 编译器按需构建至本地 `bin/`；退出或意外崩溃均有守护进程自动无损恢复原 Windows 任务栏与色温。

---

## 环境要求

- **操作系统**：Windows 10 / Windows 11（64 位，内置 .NET Framework 4.x `csc.exe`，无需额外安装 SDK）
- **运行时**：[Node.js](https://nodejs.org/) `>= 18.0.0`

## 安装与启动

```bash
git clone https://github.com/ibi6/macdesk.git
cd macdesk
npm install
```

### 启动方式

1. **无黑框日常启动（推荐）**：直接双击项目根目录的 [`启动MacDesk.vbs`](启动MacDesk.vbs)
2. **命令行启动**：
   ```bash
   npm start
   # 启动并直接打开偏好设置面板
   npm run start:settings
   ```
3. **带调试日志启动**：双击 [`tools/启动MacDesk(调试日志).bat`](tools/启动MacDesk%28调试日志%29.bat)
4. **应急恢复 Windows 任务栏**：正常退出会自动还原任务栏；如遇极端强杀进程导致任务栏未恢复，双击 [`tools/恢复Windows任务栏.bat`](tools/恢复Windows任务栏.bat) 即可一键复原。

---

## 核心功能

### 1. 180Hz 零回流程序坞 (Dock)
- **零回流合成器波浪与渐进感应带**：图标按峰值分辨率预排版、动画全程仅用 `translate3d + scale3d` 驱动图标、分隔线和玻璃底座，实现 **0 次 CSS 布局回流、0 次底座阴影重算**，高刷屏满帧 **180 FPS** 稳定运行；靠近程序坞外围感应带时波浪柔和渐起，移走平滑回落。
- **256px 原生高清图标引擎**：自动提取高分图标并将 UWP 方块图标规整为统一圆角风格；支持自定义任意程序图标与底座不透明度（45%–95%）。
- **高频桌面交互**：拖放 `.exe` / `.lnk` 固定到程序坞、拖放文件到废纸篓移入回收站、中键或 `Shift + 左键` 新开窗口、滚轮快速切多窗口、悬停窗口缩略图预览（带单飞缓存节流）、下载堆栈浮窗、全屏游戏与视频自动避让。

### 2. 5 标签 OLED 灵动岛 (Dynamic Island)
- **三种布局形态**：支持 **分翼悬浮（默认，与菜单栏零冲突）**、**顶栏下方悬浮**、**内凹刘海**。
- **180Hz 液态弹簧物理交互**：瞄准 0ms 磁吸微胀、自然展开、离开柔和回缩，收缩中途再次移入 0ms 原地反向弹开不卡顿。
- **SMTC + CoreAudio 双引擎媒体识别**：支持多音源切换、可拖拽进度条与 ±10s 快进快退、点击封面直达播放器；无 SMTC 的桌面播放器自动通过音频峰值识别标题与图标，频谱随静音/暂停实时静止。
- **5 标签展开中枢**：
  - **媒体**：封面氛围微光、播放控制、进度条、快捷音量与独立混音器入口
  - **暂存架**：拖入任意文件/图片暂存，支持直接从卡片拖出到微信 / QQ / 浏览器 / 桌面，一键切换最近下载
  - **专注**：内置番茄钟与自动保存灵动速记
  - **通知**：实时同步 Windows / 微信 / QQ 通知，并监测麦克风与摄像头隐私占用（橙/绿指示点）
  - **快捷**：8 宫格快捷开关 + 音量/亮度双滑块 + CPU/内存/网速/电量状态条
- **胶囊手势**：左键智能展开、右键播放/暂停、中键静音、滚轮调节音量；实时承接音量、亮度、电源插拔/低电量、网络切换与可点击通知横幅。

### 3. 顶部毛玻璃菜单栏、控制中心与自定义视觉风格
- **自定义品牌风格与顶栏 Logo**：默认采用纯净无第三方商标的 **MacDesk 风格**；在偏好设置中支持一键切换视觉方案，提供 4 款内置顶栏图标，也支持上传自定义 PNG / SVG / ICO 并开启黑白自动适配深浅色。
- **系统托盘收纳浮窗（[`ui/popovers/traypop.html`](ui/popovers/traypop.html)）**：隐藏 Windows 原生任务栏后，点击顶栏图标即可枚举全部真实后台托盘应用，支持左键唤出、双击打开与右键调用原软件菜单。
- **Bartender 风格图标折叠 & 效率浮窗**：一键折叠次要状态指标；音量图标支持滚轮调音/右键静音与独立应用混音器；点击时钟弹出独立月历与秒表浮窗；内置番茄钟（含和弦提示音）与系统级屏幕常亮防休眠。
- **外接屏真 DDC/CI 硬件调光 + 笔记本双屏联动**：通过 `dxva2.dll` + WMI 异步调节屏幕亮度，不支持 DDC/CI 的显示器自动平滑回退至融合护眼夜览的硬件 Gamma LUT 调光。

### 4. 启动台、窗口分屏、取色器与可定制桌面小组件
- **液态玻璃悬浮启动台 (`Alt + F1`)**：悬浮于程序坞上方，支持分页网格、即时搜索、自定义添加与右键固定到程序坞。
- **应用切换器 (`Alt + \``)**：居中毛玻璃大图标切换栏，支持方向键/`Tab` 选窗、`Enter` 切入、`Q` 关闭、`M` 最小化。
- **像素贴合分屏与任意窗口置顶**：自动补偿 Windows 隐形 DWM 阴影边，支持二分屏、四分屏、三分屏、76% 黄金居中与窗口置顶。
- **屏幕像素取色放大镜 (`Alt + Shift + C`)**：9x9 像素网格放大镜，左键复制 `HEX`、`Shift + 左键` 复制 `RGB`。
- **9 款壁纸层桌面小组件（[`ui/shell/widgets.html`](ui/shell/widgets.html)）**：贴附于桌面壁纸层绝不遮挡常规窗口，支持模拟时钟、今日日历、实时天气、倒数日、玻璃相框、CPU/内存/电量性能环、媒体播放卡、待办清单与自动保存备忘录自由增删排序。
- **动态日夜壁纸与生态工具集成**：内置 8 款高分生成壁纸与日夜自动切换；首次运行自动备份原始桌面状态并支持一键无损还原与配置 JSON 导入导出；内置 `winget` 生态推荐面板（TranslucentTB / QuickLook / Flow Launcher / PowerToys / Lively / Windhawk / EarTrumpet）。

---

## 常用快捷键

| 快捷键 | 功能 |
| :--- | :--- |
| `Alt + F1` | 打开 / 关闭液态玻璃启动台（可在设置页自定义） |
| `Alt + \`` | 打开居中应用切换器 |
| `Alt + Shift + C` | 启动屏幕像素取色放大镜 |
| `Alt + T` | 临时显示 / 隐藏 Windows 原生任务栏 |
| `Ctrl + Alt + ← / → / ↑ / ↓` | 当前窗口左 / 右 / 上 / 下半屏贴合 |
| `Ctrl + Alt + C` | 当前窗口 76% 黄金居中 |
| `Ctrl + Alt + Enter` | 当前窗口铺满工作区 |
| `Ctrl + Alt + T` | 置顶 / 取消置顶当前窗口 |

---

## 目录结构

```text
macdesk/
├── 启动MacDesk.vbs                    # 日常无黑框一键启动入口
├── package.json                       # 项目配置与脚本
├── package-lock.json                  # 依赖锁文件
├── LICENSE                            # MIT 开源协议
├── README.md                          # 项目说明文档
├── assets/                            # 应用图标资源 (macdesk.ico / macdesk.png)
├── tools/                             # 调试与应急维护脚本
│   ├── 启动MacDesk(调试日志).bat      # 控制台日志启动并打开设置页
│   └── 恢复Windows任务栏.bat          # 异常退出一键恢复原生任务栏
├── src/                               # Electron 主进程与系统核心模块
│   ├── main.js                        # 主进程、窗口编排、自适应光标驱动与看门狗
│   ├── preload.js                     # 安全 IPC 桥接 (contextIsolation)
│   ├── config.js                      # 持久化配置 (%APPDATA%\macdesk\config.json)
│   ├── native.js                      # Win32 API 异步超时队列封装 (koffi)
│   ├── system.js                      # 主题微调、状态快照还原与 winget 集成
│   ├── icons.js                       # 256px 图标提取服务与 StartApps 缓存
│   ├── keyhook.js                     # 键盘钩子调度（优先复用 sysctrl 内嵌钩子）
│   ├── notifications.js               # Windows 原生通知数据库只读快照同步
│   ├── sysctrl.js                     # 音量/亮度/SMTC/CoreAudio/隐私/崩溃守护桥接
│   ├── traybridge.js                  # 系统托盘枚举与原生右键菜单桥接
│   └── native-helpers/                # C# 原生辅助程序源码（首次运行自动编译到 bin/）
│       ├── icon-extractor.cs          # IShellItemImageFactory 256px 图标提取器
│       ├── keyhook.cs                 # 独立备用低级键盘钩子
│       ├── sysctrl.cs                 # CoreAudio / DDC-CI / WMI / SMTC / 零分配键盘钩子
│       └── traybridge.cs              # 系统托盘图标读取与消息转发
└── ui/                                # 渲染界面（按职责分层）
    ├── shared/                        # 公共玻璃样式与高分壁纸生成引擎
    │   ├── common.css
    │   └── wallpapers-gen.js
    ├── shell/                         # 常驻桌面外壳
    │   ├── menubar.html / menubar.js  # 顶部毛玻璃菜单栏
    │   ├── dock.html / dock.js        # 180Hz 零回流程序坞
    │   ├── island.html                # 5 标签 OLED 物理弹簧灵动岛
    │   └── widgets.html               # 壁纸层桌面小组件
    ├── popovers/                      # 顶栏与程序坞交互浮窗
    │   ├── control-center.html        # 控制中心
    │   ├── sound.html                 # 音频设备切换与分应用混音器
    │   ├── notifications.html         # 通知中心浮窗
    │   ├── calendar.html              # 月历与秒表浮窗
    │   ├── timer.html                 # 番茄专注时钟浮窗
    │   ├── traypop.html               # 后台托盘应用收纳浮窗
    │   ├── downloads.html             # 最近下载堆栈浮窗
    │   ├── dock-preview.html          # 多窗口缩略图预览浮窗
    │   └── power-menu.html            # 电源与快捷控制浮窗
    ├── overlays/                      # 快捷工具浮层
    │   ├── launchpad.html             # 液态玻璃启动台
    │   ├── switcher.html              # 应用切换器
    │   ├── colorpicker.html           # 屏幕像素取色放大镜
    │   ├── osd.html                   # 音量/亮度/状态悬浮 HUD
    │   └── widget-gallery.html        # 可视化小组件库
    └── settings/                      # 偏好设置主面板
        ├── settings.html
        └── settings.js
```

---

## 声明与开源协议

- **独立项目声明**：MacDesk 为面向 Windows 平台的独立开源桌面美化工具，与 Apple Inc. 及其旗下产品无任何官方隶属关系。
- **系统安全说明**：所有系统外观与任务栏修改均在首次运行时自动保存原始快照，可在设置页一键还原，退出时自动恢复原状态。
- **License**：本项目基于 [MIT License](LICENSE) 开源。

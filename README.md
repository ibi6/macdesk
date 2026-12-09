<div align="center">
  <img src="assets/macdesk.png" width="84" height="84" alt="MacDesk Logo" />
  <h1>MacDesk</h1>
  <p><strong>纯 Rust + DirectComposition 180Hz 原生渲染的 Windows 10 / 11 液态玻璃桌面外壳与效率套件</strong></p>
  <p>
    <img src="https://img.shields.io/badge/Version-v1.6.1-007aff?style=flat-square" alt="Version v1.6.1" />
    <img src="https://img.shields.io/badge/Platform-Windows%2010%20%2F%2011-0078D6?style=flat-square&logo=windows" alt="Windows 10/11" />
    <img src="https://img.shields.io/badge/Engine-Pure%20Rust%20%2B%20D3D11%20%2F%20DComp-e45a28?style=flat-square&logo=rust" alt="Pure Rust + DirectComposition" />
    <img src="https://img.shields.io/badge/Binary-~1.6%20MB-34c759?style=flat-square" alt="Binary ~1.6 MB" />
    <img src="https://img.shields.io/badge/License-MIT-34c759?style=flat-square" alt="MIT License" />
  </p>
  <p>
    <a href="https://github.com/ibi6/macdesk/releases/latest">下载便携版</a> &nbsp;/&nbsp;
    <a href="#v130-纯-rust-重构亮点">架构飞跃</a> &nbsp;/&nbsp;
    <a href="#核心特性">核心特性</a> &nbsp;/&nbsp;
    <a href="#快捷键">快捷键</a> &nbsp;/&nbsp;
    <a href="#从源码构建">从源码构建</a>
  </p>
</div>

<br />

MacDesk v1.3.0 完成了从 Electron 到 **纯 Rust + 原生 GPU 渲染管线（Direct3D 11 + DXGI Flip-Model + DirectComposition + Direct2D 1.1 + DirectWrite）** 的彻底重构。零 Chromium、零 Node.js、零 WebView2、零 .NET CLR，毫秒级冷启动，在保持 **~1.6 MB 体积** 与 **~18–26 MB 常驻内存** 的同时，提供原生 180Hz 丝滑液态玻璃桌面体验。

> 原 Electron + C# v1.2.0 历史代码完整保留在 [`legacy-electron`](https://github.com/ibi6/macdesk/tree/legacy-electron) 分支。

---

## v1.3.0 纯 Rust 重构亮点

| 指标 | Electron v1.2.0 | Pure Rust v1.3.0 |
| :--- | :--- | :--- |
| **便携包体积** | `136.7 MB` | **`< 1 MB`（主程序 ~1.6 MB）** |
| **常驻工作集内存** | `150–260 MB` | **`18–26 MB`（空闲自动回收）** |
| **冷启动速度** | 数秒 | **秒开（毫秒级）** |
| **渲染与动效管线** | Chromium 多进程 | **原生 DirectComposition 180Hz VSync 弹簧物理** |
| **崩溃守护进程** | PowerShell / Node | **独立 `macdesk-guard.exe`（124 KB，零占用监听）** |

---

## 核心特性

| 模块 | 简介 |
| :--- | :--- |
| **程序坞 (Dock)** | 180Hz 高斯波浪弹簧放大、纯 Rust 高清圆角图标规整、标准 macOS 三区隔离（固定应用 \| 临时运行 \| 系统工具）、程序坞直接拖拽排序、全盘推荐应用一键补全、可靠跨进程前台置顶聚焦、多窗口角标与 DWM 实时缩略图预览、完整 macOS 右键上下文菜单与全屏游戏自动避让。 |
| **灵动岛 (Dynamic Island)** | 分翼悬浮 / 顶栏下方 / 顶部刘海三种形态；内置 SMTC 媒体播放控制、番茄专注钟、文件暂存架（支持 OLE 拖出至微信/QQ/桌面）、通知角标与麦克风/摄像头隐私指示灯、音量/亮度 OSD 接管（同时彻底屏蔽 Win10 原生黑框 OSD）。 |
| **顶部菜单栏与控制中心** | 分翼悬浮玻璃顶栏 + 顶/底安全工作区预留（最大化窗口完整露出标题栏与关闭按钮，退出/崩溃自动还原）、实时 CPU/内存/网速/电量/代理延迟/AI 额度显示、控制中心矢量图标快捷磁贴、CoreAudio 主音量与独立应用混音器（滚轮微调 + 百分比显示）、笔记本原生 `\\.\LCD` <1ms 硬件亮度 + 外接屏 DDC/CI、护眼夜览与 Win10 任务栏彻底隐藏。 |
| **系统后台托盘** | 直接读取 Explorer 通知区与溢出区真实 `HICON` 图标（黑白双底精准 Alpha 抠图），自动过滤冗余系统图标；支持**列表 / 网格双视图**、滚轮翻页、**左键唤起窗口 + 右键呼出应用原生托盘菜单**。 |
| **液态玻璃悬浮启动台** | `Alt + F1` 呼出悬停在程序坞正上方的深色液态玻璃面板，不遮黑全屏、底部程序坞完整可见；内置中英文/程序名实时搜索、`Enter` 首项启动、右侧 `+` 添加自定义应用、右键图标固定到程序坞与 `‹ 1 / N ›` 滚轮分页。 |
| **Win 键极简电源菜单** | 单按 `Win` 键在程序坞正上方弹出极简电源卡片（锁屏 `L` / 睡眠 `S` / 重启与关机二次防误触确认 + 偏好设置 / 换壁纸 / 台前调度 / 显示桌面），原生 `Win+D / Win+E / Win+Shift+S` 等组合键 100% 透传不受影响。 |
| **台前驾驶舱 (Stage Wall)** | `Alt + Space` 全屏星空多窗指挥舱，支持 **空间 / 聚焦 / 连排** 与 **实景画面 / 原生会话流** 切换、实时 DWM 硬件缩略图、自定景框、`真窗` 置顶嵌入交互、以及每张卡片底部直接输入快捷回复；顶部实时展示本地 AI 额度与 Clash/Mihomo 代理延迟。 |
| **AI 额度监控套件** | 自动读取本机 Claude Code、Codex CLI、Antigravity、OMP 会话与额度数据，顶栏紧凑状态条 + 详情监控浮窗 + 桌面小组件联动展示。 |
| **自定义桌面小组件 & 壁纸中心** | 9 款壁纸层（`HWND_BOTTOM`）可自由添加、拖拽、切 `1×1 / 2×1` 尺寸与排序的桌面小组件（时钟、农历日历、性能环、媒体卡、AI 额度、倒数日、可勾选待办、备忘录、天气）；设置内置「壁纸与桌面」画廊，自动扫描已有 macOS 壁纸并内置 3 套纯 Rust 1080P 渐变壁纸，支持本地选图、一键还原原壁纸与隐藏桌面图标。 |
| **GitHub 更新与实时日志** | 内置零依赖原生 `winhttp.dll` GitHub Releases 检查与一键下载（支持直连 / `gh-proxy` / `ghfast` 镜像加速）、纯内存环形缓冲实时日志终端（按级别高亮、支持 Debug 开关与一键复制脱敏诊断报告）。 |

---

## 快速开始

### 直接下载便携版（推荐）

前往 [Releases 最新版本](https://github.com/ibi6/macdesk/releases/latest) 下载 **`MacDesk-1.6.1-x64-Portable.zip`**（仅支持 Windows 10 / 11 64 位，解压即用，无需安装任何运行库）：

1. 解压压缩包，双击运行 **`macdesk.exe`** 即可启动。
2. 正常退出时自动完整恢复 Windows 原生任务栏与色温；若遇到异常退出，`macdesk-guard.exe` 会在毫秒内自动复原，也可随时双击同目录的 **`恢复Windows任务栏.bat`** 手动还原。

> 若首次运行弹出 Windows SmartScreen 提示（开源项目未购买商业代码签名证书），点击「更多信息」→「仍要运行」即可。

---

## 快捷键

| 快捷键 | 功能 |
| :--- | :--- |
| `Win`（单按） | 在程序坞正上方弹出 / 收起极简电源与快捷菜单（可在设置中切换） |
| `Alt + F1` | 打开 / 关闭液态玻璃悬浮启动台 (Launchpad) |
| `Alt + Space` | 打开 / 关闭台前驾驶舱 (Stage Wall) |
| `Alt + \`` | 打开居中应用切换器 (App Switcher) |
| `Alt + Shift + C` | 启动 9x9 放大镜屏幕取色器（点击复制 `#RRGGBB`） |
| `Alt + T` | 临时显示 / 隐藏 Windows 原生任务栏 |
| `Win + A` | 快速打开 / 收起控制中心（保留 `Win+D/E/R/Shift+S` 等原生组合键） |
| `Ctrl + Alt + 方向键 / C / Enter` | 窗口半屏贴合 / 黄金居中 / 铺满工作区 |
| `Ctrl + Alt + T` | 置顶 / 取消置顶当前活动窗口 |

---

## 从源码构建

### 环境要求
- Windows 10 / 11 (x64)
- Rust stable toolchain (`x86_64-pc-windows-msvc`) + Visual Studio Build Tools / Windows SDK

### 编译与测试
```powershell
git clone https://github.com/ibi6/macdesk.git
cd macdesk

# 运行全部单元测试
cargo test --workspace

# 构建零警告优化 Release 版本
cargo build --workspace --release

# 运行（产物位于 target\release\macdesk.exe 与 macdesk-guard.exe）
.\target\release\macdesk.exe
```

---

## 项目结构

```text
macdesk/
├── Cargo.toml                     # Rust 5-Crate Workspace 配置
├── assets/                        # 应用图标 (macdesk.png / macdesk.ico)
├── tools/
│   └── 恢复Windows任务栏.bat       # 一键应急恢复任务栏与色温脚本
└── crates/
    ├── macdesk-core/              # 配置持久化、高斯波浪/弹簧物理、农历、AI 额度解析、纯内存环形日志
    ├── macdesk-win32/             # Win32/COM/WinRT 原生系统桥接（任务栏/托盘/音频/亮度/媒体/热键/壁纸/更新）
    ├── macdesk-gfx/               # D3D11 + DXGI + DirectComposition + Direct2D 1.1 + DirectWrite 渲染引擎
    ├── macdesk-guard/             # 124 KB 独立崩溃守护进程（异常退出瞬间还原任务栏与色温）
    └── macdesk-app/               # 主进程与全部原生视图（Dock / 菜单栏 / 灵动岛 / 启动台 / 驾驶舱 / 小组件 / 设置）
```

---

## License

[MIT](LICENSE)

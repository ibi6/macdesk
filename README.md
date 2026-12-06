<div align="center">
  <img src="assets/macdesk.png" width="84" height="84" alt="MacDesk Logo" />
  <h1>MacDesk</h1>
  <p><strong>面向 Windows 10 / 11 的轻量级液态玻璃桌面外壳与效率套件</strong></p>
  <p>
    <img src="https://img.shields.io/badge/Platform-Windows%2010%20%2F%2011-0078D6?style=flat-square&logo=windows" alt="Windows 10/11" />
    <img src="https://img.shields.io/badge/Runtime-Electron%20%2B%20Native%20C%23-1c1c1e?style=flat-square" alt="Electron + C#" />
    <img src="https://img.shields.io/badge/License-MIT-34c759?style=flat-square" alt="MIT License" />
  </p>
  <p>
    <a href="https://github.com/ibi6/macdesk/releases/latest">下载安装包</a> &nbsp;/&nbsp;
    <a href="#核心特性">核心特性</a> &nbsp;/&nbsp;
    <a href="#快速开始">快速开始</a> &nbsp;/&nbsp;
    <a href="#快捷键">快捷键</a> &nbsp;/&nbsp;
    <a href="#项目结构">项目结构</a>
  </p>
</div>

<br />

MacDesk 将程序坞、灵动岛、顶部菜单栏、控制中心、悬浮启动台与桌面小组件融为一体，在保持极低资源占用与系统安全可逆的前提下，为 Windows 桌面带来细腻流畅的交互体验。

---

## 核心特性

| 模块 | 简介 |
| :--- | :--- |
| **程序坞 (Dock)** | 柔和弹簧波浪放大、原生高清图标规整、拖放固定与废纸篓回收、多窗口滚轮切换与悬停缩略图预览，全屏游戏/视频自动避让。 |
| **灵动岛 (Dynamic Island)** | 支持分翼悬浮、顶栏下方与内凹刘海三种形态；内置媒体双引擎识别、文件暂存架（支持拖出至微信/QQ/桌面）、番茄专注钟与速记、通知同步与麦克风/摄像头隐私监测、快捷控制面板。 |
| **菜单栏与控制中心** | 支持隐藏原生任务栏后的后台托盘收纳、次要状态图标折叠、音量/亮度硬件联动调节、独立应用混音器、护眼夜览、Windows 原生通知弹窗窗口级静默屏蔽，以及顶栏图标自定义（内置多款样式并支持上传 PNG/SVG/ICO）。 |
| **AI 额度监控套件** | 独立顶栏状态条、双列监控浮窗、桌面小组件与偏好设置专页；支持 Claude Code 无损状态栏接入、Codex CLI 异步增量会话解析，以及 New API / One API / OpenAI 兼容中转站余额监控与低余额提醒。 |
| **效率浮层** | 液态玻璃悬浮启动台、居中应用切换器、像素级贴合智能分屏、任意窗口置顶、9x9 放大镜屏幕取色与屏幕触发角。 |
| **桌面小组件与壁纸** | 10 款壁纸层桌面小组件自由组合（时钟、日历、天气、倒数日、相框、性能环、媒体卡、AI 额度监控、待办、备忘录）；内置 **GPU 硬件解码高清动态视频壁纸引擎**（10 款免版权 1080P 精选断点续传缓存、本地 MP4/MOV/MKV 拖拽导入、多显示器单屏/全屏/跨屏拼接、日夜自动切换与定时轮播、全屏/最大化/电池智能省电暂停，兼容 Win10 与 Win11 24H2）及 8 款高分生成静态壁纸。 |
| **更新与维护** | 内置软件检查更新（GitHub Releases 双通道自动防限流回退）、流式下载中心（实时进度/网速/取消/SHA-256 校验与镜像加速）、一键导出脱敏故障诊断报告与低占用轮转日志。 |
| **轻量与安全可逆** | 精简 3 进程架构、低内存与异步非阻塞主循环；纯源码本地按需编译、首次运行自动备份原始桌面状态，退出或异常均自动恢复原生 Windows 任务栏。 |

---

## 快速开始

### 直接下载安装包（推荐）

前往 [Releases 最新版本](https://github.com/ibi6/macdesk/releases/latest) 下载适合你的版本（仅支持 Windows 10 / 11 64 位，无需安装 Node.js）：

- **安装版（推荐）**：下载 `MacDesk-Setup-1.1.0-x64.exe`，双击安装即可创建桌面与开始菜单快捷方式，自带卸载程序。
- **便携免安装版**：下载 `MacDesk-1.1.0-x64-Portable.zip`，解压后直接运行 `MacDesk.exe`。

> 若首次运行弹出 Windows SmartScreen 提示（因开源项目未购买商业代码签名证书），点击「更多信息」→「仍要运行」即可。正常退出时会自动恢复原生任务栏；如遇异常退出未恢复，可运行安装目录 `resources/tools/恢复Windows任务栏.bat` 一键复原。

<details>
<summary>从源码运行或自行打包</summary>

#### 环境要求
- Windows 10 / 11（64 位，内置 .NET Framework，无需额外安装 SDK）
- [Node.js](https://nodejs.org/) `>= 22.12.0`

#### 运行与打包
```bash
git clone https://github.com/ibi6/macdesk.git
cd macdesk
npm ci

# 语法与回归测试检查
npm run check
npm test

# 源码运行（也可直接双击根目录的 启动MacDesk.vbs 无黑框启动）
npm start

# 自行构建 Windows 安装程序与便携包（输出至 dist/）
npm run dist
# 仅打安装版（跳过 ZIP 二次压缩，更快）或仅解包目录调试
npm run dist:setup
npm run dist:fast
```

- 调试日志启动：[`tools/启动MacDesk(调试日志).bat`](tools/启动MacDesk%28调试日志%29.bat)
- 应急恢复任务栏：[`tools/恢复Windows任务栏.bat`](tools/恢复Windows任务栏.bat)
- 源码仓库不包含预编译二进制，[`src/native-helpers/`](src/native-helpers/) 下的原生 C# 模块会在首次启动或执行 `npm run dist` 时自动构建。
- 发布前检查：在干净的 Windows 环境使用最低支持版本（Node.js `22.12.0`）依次运行 `npm ci`、`npm run check`、`npm test` 与 `npm run dist`，并使用 `Get-FileHash dist\MacDesk-* -Algorithm SHA256` 核对安装版与便携包的 SHA-256 哈希与发布页一致。

</details>

---

## 快捷键

| 快捷键 | 功能 |
| :--- | :--- |
| `Alt + F1` | 打开 / 关闭悬浮启动台（可在设置中自定义） |
| `Alt + \`` | 打开应用切换器 |
| `Alt + Shift + C` | 启动屏幕像素取色器 |
| `Alt + T` | 临时显示 / 隐藏 Windows 原生任务栏 |
| `Ctrl + Alt + 方向键` | 窗口左 / 右 / 上 / 下半屏贴合 |
| `Ctrl + Alt + C` | 窗口黄金比例居中 |
| `Ctrl + Alt + Enter` | 窗口铺满工作区 |
| `Ctrl + Alt + T` | 置顶 / 取消置顶当前窗口 |

---

## 项目结构

<details>
<summary>展开查看完整目录树</summary>

```text
macdesk/
├── 启动MacDesk.vbs                    # 无黑框启动入口
├── package.json
├── LICENSE
├── assets/                            # 应用图标与内置高清动态壁纸离线缩略图
├── tools/                             # 调试启动与任务栏应急恢复脚本
├── src/                               # Electron 主进程与系统桥接
│   ├── main.js                        # 主进程、窗口编排与守护逻辑
│   ├── preload.js                     # 上下文隔离 IPC 桥接
│   ├── config.js                      # 本地配置持久化与备份恢复
│   ├── native.js                      # Win32 异步调用封装
│   ├── system.js                      # 系统外观微调与生态工具集成
│   ├── icons.js                       # 原生高清图标提取与缓存
│   ├── keyhook.js                     # 全局快捷键与媒体键调度
│   ├── notifications.js               # Windows 通知只读同步
│   ├── ai-quota.js                    # AI 额度与中转站余额多源聚合监控
│   ├── live-wallpaper.js              # 内置高清动态视频壁纸目录、流式下载缓存与播放桥接
│   ├── updater.js                     # 软件检查更新、流式下载与脱敏诊断导出
│   ├── logger.js                      # 低占用轮转日志系统
│   ├── perf-guard.js                  # 主循环防卡顿与性能归因守卫
│   ├── sysctrl.js                     # 音频、亮度、媒体、原生弹窗屏蔽与崩溃守护桥接
│   ├── traybridge.js                  # 后台托盘应用读取桥接
│   └── native-helpers/                # C# 原生模块源码（含 livewall.cs，首次启动自动构建）
└── ui/                                # 渲染界面
    ├── shared/                        # 公共玻璃样式与壁纸引擎
    ├── shell/                         # 菜单栏、程序坞、灵动岛与桌面小组件
    ├── popovers/                      # 控制中心、混音器、AI 额度监控、托盘、日历等浮窗
    ├── overlays/                      # 启动台、切换器、取色器、OSD 等浮层
    └── settings/                      # 偏好设置面板
```

</details>

---

## 说明与协议

- MacDesk 为面向 Windows 的独立开源桌面美化工具，与 Apple Inc. 及其旗下产品无任何隶属关系。
- 本项目基于 [MIT License](LICENSE) 开源。

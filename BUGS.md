# MacDesk 本地性能与稳定性检查

基线 ac4dbd4，2026-12-20，Windows x64，WARP，默认隔离配置。

1. 预览开启时三轮预热后约 11 秒缺页事件 167502、167810、167676，关闭最小化预览对照为 1255。每 350 ms 抓取前台窗口并复制完整 DIB，即使缩略图未变化。缺页包括软缺页。
2. window_preview 的 PrintWindow 失败、裁剪失败和黑帧拒绝均可在 DeleteDC 前提前返回。SelectObject 失败未检查，读取 DIB 前缺少显式 GDI 同步。
3. worker 在锁屏时仍可能执行事件预览并保留待捕获队列。预览到期前不足 1 ms 的等待被向下取整为零。
4. 内置 Dock 基准的 360 帧被看门狗当作一次慢帧，三轮均可复现，干扰卡顿分析。anim_overlays 的初值从未被读取。

复现命令为 macdesk.exe --bench-dock --smoke-test 14 --test-data-dir <独立空目录>。对照仅在测试配置关闭 minimizedPreview。资源释放与锁屏路径来自源码检查。
5. 补查发现 PrintWindow 回退任务只按窗口去重，没有总量上限，线程创建失败会留下占位，且迟到的结果可覆盖更新帧或重新填充已关闭的预览。
6. 资源测试在 DeleteDC 后立即读取句柄类型仍返回 3，需验证 GDI 批处理和实际资源计数。
7. GetObjectW 空缓冲区在释放位图后仍报告结构大小 32。改为直接核验实际释放调用结果。

## 复测结果

1. 直接借用位图缩放，三次相同后间隔从 350 ms 调至 1050 ms。三轮基准缺页中位数 167676 → 122364。纯空闲交叉测试旧版两次共 542893 次 / 33.95 秒，新版 374258 次 / 33.56 秒。CPU 均值 0.2602% → 0.2407%，波动较大。新版一轮工作集 83.16 MB，未证实内存下降，需长测。
2. 位图与 DC 由 Drop 统一释放。单测直接检查两个 GDI 删除调用成功。解压包运行 65 秒正常退出，12 次采样 GDI 对象均为 40。
3. 锁屏时跳过新预览请求及事件采集，清理待处理队列，等待最少 1 ms。未在用户真实会话主动锁屏。
4. 单帧计时排除合成基准，三轮未再出现相应误报。Dock P95 中位数 1.166 → 1.050 ms，只表示合成基准。
5. 后台回退并发上限 4，自动归还占位，丢弃已关闭或已有缓存的迟到结果。并发和重复请求测试通过，未主动挂起第三方程序。
6. 至 7. 独立调用确认已释放 DC 仍可返回类型 3。改为检查选中对象和实际释放结果，测试通过。

cargo test --locked --workspace --lib --bins 共 281 通过、4 个在线测试忽略。旧程序占用默认发布路径，使用新链接的 x64 程序打包，原运行实例保持不变。

## 第二轮测量

同机隔离 22 秒，10 个窗口，WARP。启动后一直没有主动打开 Dock 预览。

8. 窗口扫描 27 次，只有 1 次签名变化，累计 74017 微秒。固定 800 ms 兜底扫描在稳定桌面上重复执行。
9. 前台截图 57 次，累计 1722350 微秒。57 次上传到 GPU，但本轮没有请求任何最小化预览，后台变化会唤醒 UI，GPU 还会持有至多 16 份预览。
10. 每次截图平均耗时约 30 ms，截图和桌面事件处理共用工作线程。移动线程涉及 Win32 对象与事件顺序，本轮优先减少重复传递，保持原截图质量及频率。

## 第二轮复测结果

8. 事件钩子线程存活、连续三次签名相同且无 cloaked 窗口时，兜底扫描周期由 800 ms 调至 1600 ms。系统事件仍独立触发。两次 22 秒同为 1 次变化、57 次截图，扫描从 27 降到 16。漏掉系统通知时可能多等 800 ms。
9. 保留最近帧的内存缓存，在请求最小化预览后按需上传，关闭预览释放 GPU 纹理。上述两轮 GPU 预览上传 57 → 0。WARP 上传、释放和缓存复用单测通过。未实测真实鼠标悬停与物理显卡。
10. 抓取耗时 1722350 → 1775649 微秒，仍为后续瓶颈。两轮预热后的缺页事件 212622 → 306412，窗口数 10 → 11。未证实缺页减少。
四轮交叉测试 v1 指第一轮包，v2 指第二轮包。CPU 均值 0.231% → 0.228%，工作集均值 71.52 → 63.23 MB，窗口及负载不同。283 项通过，4 项在线测试忽略。发布构建成功，交付包解压后主程序校验一致，两轮隔离测试正常退出。

## 第三轮截图与空闲占用

11. 独立缩放基准在 1265×801、1080p、4K 上每帧中位数 6736、6027、5991 微秒。逐像素重复计算浮点坐标与权重。隔离试验使用 12 位定点权重后为 603、540、543 微秒，六组尺寸与旧实现单通道最大差值 1。
12. 第二轮程序在 50 秒内抓取 148 次，低内存模式 131 次。前台内容持续变化时即使没有输入，也很难进入降频状态。低内存模式关掉预览对照在 26–48 秒测得 CPU 0.035%，证明降低抓取频率有价值。
13. 低内存模式的启动后一次性空闲回收被后台动画重置计时。关闭预览对照直到 40 秒才观察到工作集下降。保留回收冷却与动画期间禁止回收，区分用户活动和被动动画。

## 第三轮复测结果

11. 缩放改为预计算横向采样位置和 12 位定点双线性插值。原分辨率、透明度处理和截图方式保留，图像数值比较及边界测试通过。单次 GDI 取图耗时仍随桌面负载波动。
12. 会话无输入 5 秒后每 3 秒抓取一次，恢复输入时约每 350 毫秒检查，窗口事件仍可触发抓取。默认 WARP 的两次 50 秒对照中，截图调用 148 → 17，截图总耗时 3.016 → 0.730 秒，桌面活动不同，不能视作单次截图加速比例。
13. 仅优化已有低内存模式，保留一次性工作集回收和 90 秒冷却，未切换用户配置。后台动画结束后不再重新计时。空闲回收可以推迟，无法保证 50 MB 硬上限。

工作区单元测试 284 通过，4 项在线测试忽略。独立发布构建完成，解压校验一致。保留最小化预览，按 20 个逻辑处理器折算 CPU，每 2 秒采样，第 26 秒后统计。默认版 50 秒 CPU 0.0389%，工作集平均 57.24 MiB。低内存版 70 秒 CPU 0.0759%，工作集平均 20.72 MiB。交付包低内存模式 100 秒 CPU 0.0496%，平均工作集 27.21 MiB，最高采样 61.34 MiB，平均私有提交 34.95 MiB。均正常退出。仅隔离配置短测，不代表真实会话和全天负载。

## 2026-12-20 第三轮回归与外部 PR 静态复核

14. 本地待复现，未修改程序。views/popovers.rs:3756 最多显示 5 个窗口。worker.rs:100、1695–1740 对无缓存截图限制 4 个并发，第 5 个在前 4 个仍运行时没有排队或完成后补发。预览中不支持 DWM 回退的窗口可能保留准备提示。复现条件为同应用 5 个已最小化且无缓存的窗口，前 4 个抓取同时占位。已有单测确认第 5 个占位被拒绝，尚未实机复现完整交互。

以下仅涉及外部 PR #28 的 944cb18，未合入本地。
15. window_preview.rs:373–496 在缓存缺失时临时还原和缩放第三方窗口，未绑定台前会话生命周期，阻塞抓取期间用户接管或关闭台前可能与还原冲突。
16. worker.rs:1680–1718、stage_wall.rs:4741–4762、4840–4848 按窗口临时起线程，没有全局并发上限，失败未通知 UI，已请求标记可能阻止重试。按 HWND 缓存命中后不检查请求的宽高比。
17. 本地 main.rs:1935–1945、5338–5341 仅对 Dock 上传并释放预览。直接接入 PR 的台前卡片需要补齐独立消费与释放规则。git apply --check 对 main.rs、worker.rs 报冲突。

本地重新运行工作区 lib 和 bins 测试 284 通过、4 忽略。第三轮交付包独立配置运行两次 Dock 基准和 10 秒烟测，开预览截图 27 次，关闭为 0 次，均退出码 0。未启动 PR 代码，未测试实际双屏隐藏任务栏或拖移真实文件。

## v1.8.4 发布检查

15. 本地收纳盒处理同名文件时在编号大于 500 后即使候选名已存在也会退出搜索。rename 或 copy 可能覆盖已有文件，并且先检查再移动存在竞态。发版前应使用系统级禁止覆盖的移动操作，耗尽候选名称后失败并保留源文件。

## v1.8.4 发布复测

14. 第 5 张预览现在可以等待空位，最多 4 个工作线程和 5 个等待窗口，重复请求去重。槽位复用和排队测试通过，未在真实五窗口场景手工验证。
15. 收纳盒移动改用不允许覆盖的 MoveFileExW。同名候选耗尽立即返回失败。独立临时文件测试验证 Windows API 发生重名冲突时两个文件均保留，另选名称可移入。名称生成及停止条件单测通过。
16. 正式包低内存模式 70 秒复测，前台状态有 10 次变化及 182 次抓取。第 26 秒后平均 CPU 0.183%，工作集平均 63.23 MiB，最大采样 66.66 MiB。本轮未达到此前空闲目标，未验证全程无输入，不等同于静止桌面。继续观察。

提交 cccadb3，v1.8.4。工作区 287 项通过、5 项忽略。Actions 50624701168 成功，下载文件 SHA-256 与清单及 GitHub 一致。正式包最小化预览开启、关闭各 12 秒截图 42、0 次，均正常退出。

## v1.8.4 收纳盒拖放落点

17. 源码核查发现 WM_DROPFILES 只传文件路径，dock.rs 用屏幕底边停留时记录的 last_local_x 判断落点。该值可能为空或过期，文件可能被固定到程序坞。待实机复现：新启动后不先停留在底边，直接从资源管理器拖测试文件到第一个盒子，核对原路径、目标目录及提示。
18. dock.rs 中先 find 第一个 FolderBox 再 filter 横坐标，第二个及后续盒子不会成为移动目标。待实机复现：添加两个不同目录，分别拖入独立测试文件到两个图标，核对实际目标。两项均未修复。

## 收纳盒本地修订与后台验证

17–18 已改为在 WM_DROPFILES 读取客户区坐标，在 OLE Drop 将屏幕坐标转为窗口坐标，按窗口 DPI 匹配全部盒子的实际矩形。高亮与松手共用 box_at。原 v1.8.4 隔离测试中，两次拖放都只产生固定项，源文件未移动。

本地构建已通过。工作区 289 通过、5 跳过。独立 Windows 桌面验证新建、重名、非法名称、保存与移除不删文件。外部进程直接发送 HDROP 句柄未能验证文件移动，改用同进程的 WM_DROPFILES 检查两组坐标及多文件路径。Windows Shell IDataObject 通过实际 IDropTarget 回调验收进入、移动、离开、松手。分项调用 move_into_box 后，已校验同名两份内容和取消保留源文件。

待前台复测：真实拖放到第一和第二个图标、悬停放大和跨图标高亮、取消/离开清除提示、同名保留、空白处固定、首次引导及右键入口。通过前不关闭 17–18，不录制替换影片。
19. 隔离实例在右键菜单仍打开的情况下达到 smoke 超时后未退出，需复核。 第二次实录退出时也发生，测试进程只剩 main 与 macdesk-event-hub 两个命名线程在等待。

## 收纳盒前台复测

17、18 已复测通过。鼠标真实拖动测试窗口提供的文件，右键下载图标进入新建，输入名称创建两个目录，首次提示出现。第一个、第二个盒子都出现目标名称和蓝框，文件分别进入正确目录。按 Esc 文件原地保留，重复拖入片头.txt 后生成片头 (2).txt，分别读取校验内容。打开第二个盒子显示两项。打包后开启悬停放大从第一个图标跨到第二个图标，文件只出现在第二个盒子。未覆盖多显示器、混合 DPI 和资源管理器作为拖动源的情况。

19 已加入 COM 感知的线程等待，保留工作线程 join 和句柄关闭顺序。复测菜单、录制拖放、打包后创建及悬停切换均正常退出。工作区 289 项通过，5 项跳过。

20. 收纳盒名称框用正文拼接提示、拼音和竖线，Windows 没有获得插入点，候选窗可能停在屏幕底端。空框光标在示例后面，退格和输入只在末尾生效。验证空框、中文组词、取消、移动和切换焦点。
20. 已修复。复用 DirectWrite 输入控件与系统 IME 插入点定位。实测 jie 候选栏出现在框下，空格上屏无误建，Home 插入与 End 退格后回车创建「图片」成功。全工作区 289 通过，5 跳过。已确认修正版在用户配置下打开收纳盒页面，空框插入点居左。

21. 待复现。2026-12-20 22:44:52、22:45:04，launch 日志两次记录「截图」启动失败，ShellExecuteExW 返回 0x80040154。其间盒内 PNG 打开成功。目录存在。分别检查面板打开目录、右键在资源管理器打开、设置页打开目录三处入口，确认触发路径及 Windows 文件夹关联。尚未确认具体入口和根因。
22. 外设查询首次执行后 peripherals_in_flight 没有复位，后续连接状态刷新被跳过，影响灵动岛蓝牙耳机提示。需验证连续查询和故障恢复。
23. 新增封面解码验收中，Windows StorageFile 拒绝测试资源路径中混用的斜杠，返回 0x800700A1。仅测试夹具使用该路径。
22–23 已修复。连续两次查询均返回并复位，实际 PNG 经 WinRT 解码得到 96×96 BGRA 像素。独立桌面已验证模拟设备提示渲染，真实蓝牙连接与输出切换未实测。

## M0 性能基线与归因
24. 启动及每次打开偏好设置、启动台均会请求 LoadCatalog。缓存已就绪后仍会遍历整个目录、重复发送并尝试上传全部图标，且提取缓存和纹理同时持有。Bcontrol 与 Bcatalog 关闭设置后的第 17–24 秒工作集分别约 37.9 和 100.5 MiB，包含设置、壁纸和目录等多项差异。需单独归因并保护首屏、分类、搜索和翻页。
25. 最小化预览每次收到帧都对所有像素做串行指纹计算，延迟回退帧也有同样成本。480×270 相同帧的独立 Rust 测试每次约 227 微秒，直接完整字节比较约 19 微秒。需要保留尺寸比较、末尾像素、LRU、过期帧处理和原图质量。
26. 日常视觉预览版 300 秒含 2 次前台切换，平均合计 CPU 0.119%，主进程平均工作集 96.28 MiB，峰值 120.50 MiB。隔离模式跳过目录预加载、守护及常规系统接入，不能用其低读数替代日常数据。继续分项验证。

27. M0 首次打开启动台的单次测量，视觉预览版 12.4 ms，候选版 87.6 ms。以发送点击至窗口可见为准，尚未测到完整出图。需交错复测，核对延迟是否可复现。

24. 候选版关闭设置后工作集 85.71 MiB，对照 100.85 MiB。翻页搜索重开后 102.31 对 106.20 MiB。仅设置场景末尾纹理 60，对照 107。按需提取后收益收窄。默认配置长测和逐图核验仍待完成。
25. 尺寸与完整像素判重、缓存命中和淘汰测试通过。相同帧微基准中位数 227.285 降到 19.177 微秒。未测得整机 CPU 降幅。
26. 继续保留，三轮默认稳态未验收。
27. 交错启动各 4 次，窗口可见中位数原版 13.25、候选版 12.05 毫秒，候选最大 14.6 毫秒。首次长尾未复现，保留待测完整出图。

## v1.8.5 第二轮检查

28. 设置主页打开即请求在线壁纸和缩略图，未访问壁纸页也会启动后台任务。验证主页和进入壁纸页两条路径。
29. 灵动岛媒体展开高度刚过 211 时底部按钮可能超出胶囊。通知显示中撤销或切换勿扰仍可能残留。需同步控制绘制与命中。
30. 隐藏顶栏时歌词调度与渲染可见性条件不同，隐藏后仍可能产生刷新。仅显示小组件时要保留同步。
31. 版本清单为 1.8.4，候选包需递增，验证两种旧包和同版本判断。

32. Dock 两侧扩展命中区重合时先取数组前项，即使鼠标已进入下一图标。按图标中心距离选取并回归分隔符、仪表和普通拖放。
33. release1 在核心库已开始编译后新增 MediaState.seekable，Windows 层读取到旧元数据，E0560。待完整重新编译验证。

33. 重新编译成功，release2 工作区通过 303 项。新增界面操作用例另行执行。

34. 发布脚本包含 macdesk_trayhook.dll，但安装器的替换列表只有主程序、守护、脚本和说明。若包内携带 DLL，需要与其他文件同一事务处理；无 DLL 的旧包应保持兼容。只在隔离的合成安装目录验证。
35. 悬停开合期间，旧计时可能在手动收起后立即再次激活。灵动岛无焦点时键盘消息可能发往播放器，拖动需额外检查 Esc 及前台切换。

28–35 第二轮。Release 工作区通过 304 项，额外在独立桌面复测外观编辑、媒体拖动、20 次反向开合、10 次切歌和 240 帧序列。两份 1.8.4 原包分别在合成安装目录启动，使用新版更新器升级至 1.8.5，主程序、守护、托盘与恢复脚本一致，重启保留两个同名文件和配置。锁定 DLL 时回退通过。28 待对照壁纸页，29–30、35 保留真实焦点和媒体回归，32 待扫动。
36. 五窗口合成用例在独立桌面第一次 PrintWindow 取到空帧。先核对测试窗 WM_PAINT 与 WM_PRINT 的绘制消息，再认定是否为应用问题。

37. 独立桌面在 100%、150%、200% 渲染时钟、天气、性能后发现气象等待状态仍有底部提示，时钟日期和性能标签过小，浅色主题内存值偏淡。

36. 拆分测试后，等待绘制完成的独立桌面五个窗口正常态 150/150 像素匹配，P50 为 11.15 ms、P95 为 94.97 ms。最小化后控件返回空帧，恢复初期可能返回白帧。现有 UI 只判断上次扫描状态，回退线程返回时未确认窗口是否仍最小化。保留空帧拒绝及最近有效缓存，补查实际状态并避免迟到写入。
38. 1.8.5 在独立桌面进入壁纸页及单独调用 Wallhaven 集成测试均连接失败或超时，三项歌词在线请求通过。检查外部目录可达性和离线本地回退，未核实前保留。

37. 三个绘制比例的深浅六帧重新渲染并检查，日期、性能和天气等待状态通过，未替换系统 DPI。
38. 相同 API 使用系统 WinHTTP 请求成功。调整本模块的目录、缩略图与原图请求，保留 HTTPS 地址校验。RC3 在线目录测试通过，设置页实际加载 6 张缩略图。未点击原图或设置壁纸。
39. RC3 隔离测试指定 --test-data-dir 后打开壁纸页，6 张缩略图仍进入默认 MacDesk-RS 壁纸缓存。预期测试读写仅用隔离壁纸目录。保留已有缓存，复测时比对默认缓存时间与摘要。

39. RC4 已在加载测试配置前指定独立壁纸目录，测试时跳过旧目录扫描。复测首页 0 张、壁纸页 6 张 JPEG，默认缓存文件名、修改时间与 SHA-256 不变。RC3 已产生的 6 张缓存保留。

40. RC4 启动后第 65 秒隔离样本工作集 51,425,280 字节。日常旧版单次主程序约 87 MB。启动预扫描最多提前解码 48 个图标，CPU 缓存和 GPU 纹理重复，重面板关闭后无 CPU 缓存回收。以十进制 50 MB 按稳态 300 秒峰值复测，不主动清空工作集。
41. 预览复查发现前台屏幕截图没有验证采样时的实际前台和空白内容，延迟截图可能覆盖好帧。缓存仅按 HWND 索引，恢复期间旧纹理仍可保留，未命中时界面可能一直提示准备中。补测快速最小化和窗口销毁。

42. 预览开关启用时，事件线程在全屏状态仍可能唤醒截图。锁屏未清理已有缩略图，采集中跨过关闭或锁屏再返回时可能写回旧帧。复测缓存清空和暂停后的写入。

41–42. 五个独立原生位图窗口各测试六次最小化和恢复。每轮先读取可见图像，最小化后反向取缓存，校验颜色、上传与释放。150/150 正确，单独运行 2.77 秒。CPU 缓存核对窗口进程，UI 核对当前帧，清空后拦截旧代回写。锁屏清理已有帧，全屏暂停滚动采集。无历史帧且拒绝绘制的程序保留恢复入口。未在实际用户窗口执行最小化。

43. RC5 正式编译产物三轮默认隔离稳态峰值 51,695,616、51,523,584、51,658,752 字节。关闭设置后 46,567,424 字节，启动台两次开合后 72,577,024 字节。检查 Shell 扫描及图标解码后的常驻资源。独立快速构建结果与 Cargo 产物分列。
44. RC5 在线 Wallhaven 目录超时，歌词三例正常。保留离线回退，单测重新验证网络可用性。

43. 独立环境分别复测空固定栏、6 个默认固定项和已保存的同一配置，前两者 20 秒工作集为 44.29、50.74 MB，已保存配置同样超过 50 MB。验证 Windows GUI 子进程管道往返 256,000 字节一致，试验短时隔离 Shell 组件的内存。
44. 原始在线用例单独复测 1.36 秒通过，未改网络设置，保留外部服务波动记录。

45. 隔离 Shell 后 RC6 有 6 个默认图标的 30 秒样本为 46.59 MB，启动台关闭后为 51.09 MB。首次打开共 3 个子进程，预加载与当前页请求重复。批量数量超过 CPU 缓存上限时，先插入后取回也可能漏发。复测迟到的图标、共享键和重开。

45. RC7 同一页的图标合并一次请求。独立测试两次打开启动台，记录 1 个目录子进程和每次打开各 1 个解码子进程。卸载非共享纹理后保留 1 张系统纹理，关闭窗口工作集为 48.53、48.56 MB。共享图标保留测试通过。
46. 独立桌面并行编译期间 R71 启动前 3 秒记录绘制 218 ms。需另测无编译负载的首次开启、图标可用耗时及重开；不能仅凭窗口可见耗时判定流畅。

47. RC7 长序列中重开需要再调用 Shell，第二、三次外部处理时间约 690、686 ms。窗口先出现，图标可能迟到。Windows Cabinet XPRESS 对 48 张原分辨率图标实测从 2,408,448 字节压到 435,740 字节，逐像素解压一致。试验加上限的内存缓存，重开不再调用 Shell。

47. RC8 连开 10 次，首次外部处理 1206 ms，后九次均命中缓存。6/6 固定项及 48/48 首页图标非空。
48. RC8 默认隔离三轮中一次稳态峰值 50,663,424 字节，启动台十次关闭后静置仍有 50,458,624 字节。需降低驻留并复跑，继续禁止清空工作集。

49. RC9 并行试测时图形玻璃缓存用例单轮直接与缓存均为 0.135 ms，未满足加速断言。登记原值，串行复测并保留原断言。首次打包脚本未建 rc9 目录，未生成 ZIP，单独修正测试路径。

48. RC9 仅改为尺寸优化，启动台第七次关闭后 52.54 MB，不采用。RC10 将启动壁纸解码与基图缓存移到一次性进程，交互调节保留进程内缓存。

41–42. RC10 五窗六轮采集与最小化缓存核色通过，句柄复用、关闭后写回与缓存清理回归通过。真实应用冷启动无帧和全屏切换待验收。
49. 原图形模块串行复测 RC9 与 RC10 各 8 项通过。RC10 打包校验和两种旧版目录升级通过。

50. RC10 三个隔离实例同时段工作集增至 50 MB 以上。标准 Release 的 RC11 首次关闭启动台后接近 49 MB。单独向 RC11 实验进程嵌入 SegmentHeap 清单，20 秒主进程为 44.99 MB，另测启动台首次关闭后为 47.82 MB。继续验证标准构建下的稳态峰值与绘制回归。

51. RC12 在独立桌面可以启动，提取嵌入清单后 Windows SDK mt.exe -validate_manifest 报 10100ba，缺少 assemblyIdentity。补齐标识并重新验证嵌入资源、版本及回归。

51. RC13 清单从包内同一主程序提取，经 Windows SDK mt.exe 校验通过，标识版本为 1.8.5.0，架构 amd64，确认启用 SegmentHeap。

43、45、47. RC13 独立测试识别 95 项应用，6/6 固定项、48/48 首屏图标均解码为非空像素，9 次重开未再观察到解码子进程。
46. RC13 首次打开启动台 4.1 ms 观察到窗口，约 194 ms 后观察到外部处理结束，未核定全部图标实际呈现时间。

52. RC13 空固定栏且关闭小组件，连续开合启动台 10 次后第 270、300、360 秒为 50,274,304、50,077,696、50,241,536 字节。与新配置不打开面板的空闲测量分列。避免通过强制清空工作集或取消缓存造成反复重解码。

40、48、50. RC13 主进程独立桌面三轮默认空闲稳态峰值 47.18、46.99、46.96 MB，均通过。未使用低内存模式，未强制清空工作集。启动台压力见 52，实机仍待测。

53. GitHub #29。程序坞已运行应用的“新建窗口 / 打开”仍走 LaunchPath，无参数时托盘聊天唤醒成功就跳过启动。微信可能仅切回旧窗口。需区分显式新开和普通激活，覆盖菜单、中键、Shift、拖动、快捷方式、参数和来源屏幕。

54. #29 隔离桌面三个用例均在分开发送 Shift 按下、横移 32、松开后出现第 5 个实例。检查缺失真实按键状态时的拖动兜底，区分消息注入和实际点击。
55. RC14 三首在线歌词通过，Wallhaven 元数据请求超时。保留原断言，单独重试。

53–54. RC15 已区分新开与托盘唤醒。Shift 拖动不再通过物理松键兜底触发启动。三种测试入口各自新开一次，普通点击和横向拖动均无额外启动。固定项与 .lnk 参数分别验证。使用独立桌面测试应用，真实微信待确认。

55. 独立 HTTP 请求取得 24 条记录，RC15 与对照 RC13 的隔离壁纸页均超时，两次均未修改日常缓存。暂未定位 WinHTTP 超时原因。

56. PR #28 基于 219c5ba，合并至本地 RC15 有 3 文件 4 处冲突。台前最小化卡片走 DWM 容易黑边或窄条，单独套用作者的渲染逻辑仍会被 Dock 上传条件与清理逻辑拦截。
57. PR 原始临时还原会调整窗口尺寸，阻塞抓图后未再次验证接管就写回，且未验证具体源屏遮罩。隔离原型验证原尺寸非激活还原和重新最小化保持位置一致，改成主动触发并增加身份与覆盖检查。

58. 台前 Focus 主卡与 Strip 模式原有自动挂载逻辑可能绕过最小化预览，待验证在没有用户选择时不还原。检查跨屏坐标换算、关闭后排队任务及主动移动后的写回。

56–58. 已本地整合 944cb18 卡片逻辑，保留独立 GPU 资源和原有 4 槽限流。RC16 独立桌面测试在同一屏内模拟边界，验证正常退出重新最小化、用户接管和移动后不写回、源窗口超出遮罩时拒绝还原、Focus 和 Strip 模式不自动挂载最小化窗口。真实 Discord 和混合 DPI 多屏尚待验收。

55. RC17 复查时应用的 Wallhaven 在线测试 8.03 秒后超时。WinHTTP 默认直连，用户系统手动代理关闭。使用相同 URL 和 User-Agent 的独立 WinHTTP 请求显式指定进程环境中的本机代理，1.06 秒返回 HTTP 200 和 24 条记录。该环境下两条网络路径结果不同。未改应用及系统代理策略，应用用例保留未通过。

59. [Issue #30](https://github.com/ibi6/macdesk/issues/30) · GiantWiki 在 v1.8.3 实机复现，v1.8.5 的 b713fe9 仍有相同逻辑。仅副屏台前保持打开，主屏进入再退出无边框全屏，主屏顶栏与两屏程序坞可能无法唤出，副屏台前仍响应。退出全屏时误将副屏台前视为暂停条件，注销后主循环仍缓存注册成功，导致轮询兜底失效。预期恢复全局鼠标监听，主屏台前、锁屏、全屏或原生兼容期间继续暂停，主动暂停期间不能引入 16 毫秒轮询。

59. 本地修复并复测。提取 b713fe9 的全屏切换分支，在独立桌面调用 Windows 注册接口，退出全屏时无副屏台前的对照组注册数为 1，有副屏台前时注册数为 0，但两组旧缓存均为 true。修复后四处状态转换共用同一判断，光标和睡眠路径读取实际注册结果。16 种状态组合与 Windows 注册目标回读通过。另在独立桌面用测试主循环注入副屏布局、全屏事件和光标坐标，连续 8 次退出全屏均恢复监听，主屏顶栏、主副屏程序坞在对应位置均解除鼠标穿透。未在 Windows 11 26H2 真实双屏游戏环境实测。

60. [PR #28 清晰度反馈](https://github.com/ibi6/macdesk/pull/28#issuecomment-7903332428)。GiantWiki 报告 8 张卡片中 4 张文字难以辨认。v1.8.5 的台前与程序坞共用最大 480×320 的取帧，较大的卡片即使能获取清晰源图也被放大。已缓存时没有补取大图的机会。需保持原来的低开销小图缓存，为台前按物理视口独立取帧，失败时保留已有画面，不能自动还原真实窗口。

61. 当前普通启动后遇到管理员窗口需要从设置再次重启。按需改为普通启动时默认通过 Windows 的 runas 请求一次权限，取消时仍可普通使用，允许设置关闭。辅助进程和测试模式不得请求权限，不能转发未识别的启动参数。

62. 台前大图改造回归发现程序坞对正在抓取的同一窗口重复排队，四槽测试预期等待 1 项，实际 2 项。需区分台前和程序坞的在途请求。

63. 默认提权时若将普通启动标为更新重启，会跳过顶栏和程序坞都已关闭时的设置自救。需区分等待父进程与真正重启。

60、62 本地已修复。按台前卡片物理尺寸取帧，按请求身份丢弃迟到的图片。区分正在抓取台前或程序坞的槽位，程序坞重复请求合并，保留跨用途请求。原失败用例、双向排队、缩放和五窗口六轮核色复测通过。

61、63 本地已处理。提权子进程等待原实例退出，仅在真实重启时传递 --relaunch。旧配置默认开启，显式关闭后读回保持关闭。测试模式、已提权进程和子进程不再请求权限。未操作真实 UAC。

64. [PR #28 多窗口实时监看](https://github.com/ibi6/macdesk/pull/28#issuecomment-7903428533)。当前台前只允许单个手动实时预览，聚焦侧栏和平铺中的其他最小化窗口画面静止。需默认关闭的独立开关、可见卡片并发 DWM 预览、关闭或离开可见区恢复、接管不回写、禁止串屏。Chrome 视频、Steam 黑屏和八窗口文字可读性需单列验证。

65. 提取隔离桌面测试消息泵后遗漏局部 Windows 消息导入，导致测试构建失败。

66. [Issue #31](https://github.com/ibi6/macdesk/issues/31) 报告 Windows 10 微信收到消息无提醒。当前通知列表读取 Windows 通知中心的 toast 记录，未获知是否存在系统通知、微信版本、最小化或托盘状态及期望提醒位置，尚未复现，不认定具体根因。

67. 台前自动还原先于扫描快照时，首次渲染可能仍停在旧图。快速退出再打开时，上一轮尚未释放的窗口也可能错过新请求。需短时复查并避免空闲持续重绘，跨屏接管应主动释放所有权。

64、65、67 已在本地实现并复测。旧配置默认关闭，按可见卡片分配临时还原任务，同一窗口跨屏互斥，最多同时持有 32 个任务。还原后短时检查 DWM 注册，退出和关闭开关时释放。手动接管、用户移动或前台切换后不强制最小化。拒绝跨出遮盖范围、原生兼容、挂起或置顶的窗口。共享测试消息泵已补齐导入。隔离桌面 6 轮多窗口测试全部通过，仅验证预览注册和系统窗口状态。PR 提到的 Chrome、Steam 与实际可读性仍待实机验收。

68. #31 排查发现灵动岛只比较通知 ID，原 ID 到达时间更新时不会提醒；同条通知重复扫描、撤销、解锁和勿扰恢复不能重播。尚不能认定为反馈者的根因。

69. #31 另一条缺失路径。Windows 任务栏闪烁事件 HSHELL_FLASH 未处理，只有闪烁且没有系统 toast 时灵动岛没有信号。需要限定微信进程、抑制连续闪烁、前台/锁屏/勿扰/全屏禁用，真实通知优先。隔离桌面无法复现 Explorer 原生广播，已验证注入带窗口句柄的 SHELLHOOK 事件能送达。

68、69 本地候选修复已通过模拟回归。处理同 ID 到达秒数更新，以及 WeChat.exe 和 Weixin.exe 的 HSHELL_FLASH，优先显示系统通知并合并连续闪烁。两个目标进程名和两组对照通过，勿扰、前台抑制逻辑、清空通知、锁屏及全屏路径已检查。第 66 项继续开放，需反馈者确认微信版本、通知中心是否有记录、任务栏或仅托盘是否闪烁。当前无原生 Win10 微信消息实测。

70. 隔离桌面从实际设置页开启实时预览后，空间 8 窗和聚焦 1+7 均能动态绘制，退出后最小化个数恢复，但完整 WINDOWPLACEMENT 对比不一致。进一步区分正常位置与系统分配的最小化图标位置。记录见 spatial74、focus74、off74。

71. 同时跑多组回归时，120 秒隔离空闲试验记录两次帧看门狗告警（430 ms、261 ms）。需单独复测确认频率，不能据此推断日常卡顿。

70. 已定位为 Windows 重排最小化图标位置 ptMinPosition。spatial75、focus75、off75 对比显示仅此字段横坐标有变化，showCmd、flags、ptMaxPosition、rcNormalPosition 全部一致。未写回用户的最小化图标坐标，保留系统分配。实际重开位置另验。

71. 并发执行三份桌面程序时，focus75 首次打开还记录一次 451 ms 的帧耗时，其中渲染和提交 447 ms。程序与开关关闭的对照均正常退出。单独执行的结果另列。

71. 单独执行 120 秒空闲、聚焦和空间模式在 idle77、focus78、spatial78 日志中未再记录帧耗时告警。并发压力下的长帧保留观察。idle77 首次采样脚本按命令行匹配进程失败，已按启动返回的 PID 回读取 Windows 进程生命周期峰值与末段数据。

72. 八窗口动态测试中主进程工作集高于日常空闲目标，设置页同时打开，WARP 渲染。聚焦约 73 MB、空间约 83 MB。只代表测试场景，不应将空闲值当作全场景上限。测试工具第一轮逐窗重开时误绘已销毁窗口，已改为全部测完再释放测试窗口。

70、71、72 复核。focus80、spatial80 逐个实际重开均 8/8 匹配。单独测试未出现长帧。空闲达标，设置与台前同时开启的工作集约 82 MB，仍保留观察。

73. 微信提醒体验优化。系统微信通知原来沿用所有应用未读总数，任务栏闪烁只显示短提示，点击不会定位微信，提示消失后缺少程序坞标记。需区分来源、合并提醒、避免隐私泄露和多开误选。通知关闭时应尊重总开关和灵动岛提醒开关。

73. 本地实现提醒合并、4.5 秒微信专属横幅、按进程匹配的点击操作和 90 秒程序坞红点。系统通知数量只计微信记录。普通通知、隐私、勿扰、锁屏、撤销、超时、匹配前台、重复弹跳及多开歧义测试通过。仅托盘闪烁且没有任务栏事件或系统通知的情况仍待实机确认。

74. #31 反馈微信 4.2.1.57 无系统通知或明显闪烁。本机同版微信辅助功能树仅见 MMUIRenderSubWindow，未暴露可独立读取的未读计数。补充已有窗口标题和托盘提示的明确未读标记、已启用托盘监听的重复图标切换信号。首次快照、普通图标更新、聊天标题中的数字、勿扰及锁屏期间均不应补发提醒。若微信不提供任何可观察状态，不能断言能够发现消息。

74. 本地候选修复已打包。Release 常规测试 332 项通过，14 项默认跳过，另选 6 项隔离测试通过。隔离桌面使用模拟微信进程，验证仅标题未读增加和任务栏闪烁均能触发横幅并点击恢复窗口，勿扰、初始未读和无关数字均未误触发。托盘图标交替仅验证判定逻辑。多开、管理员设置和预览包启动检查通过。Windows 10 微信 4.2.1.57 真实收信仍待验收。

75. PR #32 整合前审查。重排配置变化时原实现直接清空预览句柄，后台恢复与真实窗口首次挂载可能重叠。同步等待跨进程窗口线程也可能阻塞界面。需验证重排单独关闭、切换模式、排除名单、用户接管和退出恢复。

76. 新增联排回归用例误把 4 个测试窗口全部当成同一页。联排每页仅 3 个，排除 1 个应用后只应挂载其余 2 个。需逐项比对实际可见窗口和翻页恢复状态。

77. 审查自动挂载发现，联排和空间模式可能在下一帧重新挂载用户刚手动最小化的卡片。退出重排时上一次窗口扫描也可能暂时保留还原状态。需让用户最小化优先，并按实际窗口状态决定是否挂载。

78. 临时重排采用固定目标宽度时，靠近屏幕右侧或竖屏底部的预览源可能延伸到相邻显示器。应限制在驾驶舱覆盖区域内，空间不足时保留原尺寸，不移动窗口。

75–78. 预览工作线程释放后才允许挂载真实窗口，切换时不在界面线程等待。修正联排断言并增加翻页、手动最小化跨模式和可用范围约束测试。隔离桌面及尺寸单测均已通过。不同 DPI 的实际双屏仍需实机验证。

79. 仅副屏台前打开时，从主屏拖入并被副屏台前金框挂载的窗口，拖动结束会被槽位约束无条件夹回原槽位；副屏卡片又因主屏台前未打开而没有「→主屏」按钮，导致无法移回主屏。另外，未挂载窗口拖入副屏的过程中也可能被台前提前挂载。预期拖到另一块显示器松手即退出当前台前接管并保留落点，副屏台前始终提供回主屏入口。

79. 本地修复。所有原生移动/缩放均跟踪拖动状态，台前在拖动中不抢挂载、不重挂载、不恢复旧快照；移动结束若窗口已落到另一显示器则释放源槽位，按用户接管遗忘旧快照并只恢复原置顶状态（若目标台前已接管则保留其置顶）；同屏越界仍夹回金框。仅副屏打开时「→主屏」按钮仍可用。全仓测试 340 项通过、19 项跳过；另显式运行双屏约束钩子回归通过。README 与回归用例同步更新。

80. Issue #33 启动台许多应用显示通用空白文档图标。与 v1.8.0 修过的「启动台图标缓存被 GPU LRU 驱逐后反复重抓」不是同一件事。v1.8.6 的 `extract_direct_shell_image` 对 IconLocation 为 .ico,0 的快捷方式先走 IShellItemImageFactory；Win10 19045 上它对 .ico 返回带 alpha 的通用文档图标，直接短路了后续回退。修复：.ico 路径先用 PrivateExtractIconsW 提取真实图标，失败再走 Shell。本机 Win11 26300 不复现（旧版也出真图标），以合成 ICO + 指向它的 LNK 加回归测试；macdesk-win32 109 项通过，release 重建后 Git Bash/WSL/Discord 等 .ico 快捷方式输出真图标（哈希相对旧产物变化、可见像素数一致）。Win10 真机验收待测。

81. 台前性能优化（本地，未提交/未推送）。依据实机日志（stage 开时 34 条看门狗告警、20 条渲染/提交≥150ms、最高 910ms）与 fast-anything profile（preview_cost、合成 thumb_sync_bench），第一批落地：DwmThumbManager 相同 slots 500ms 内去重同步（非 ok 不缓存）、reconcile_real_windows 用 tick 的 250ms 健康校验结果加 450ms 信任窗口、sync_auto_live 每帧最多启动 2 个自动预览租约（50→800ms 分波，等待预算 6 次）、mount_retry 5 轮后转缩略图兜底。第二批落地：① `StageWallView::render` 记录 total/prep/canvas(含 canvas_draw)/dwm_sync/reconcile，main 补记 DComp commit，任一阶段≥50ms 写 `台前渲染分段` WARN；隔离 8 窗 Focus/Spatial 合成场景最高 total 16.5ms（canvas 15.4、draw 15.1、dwm 0.8、reconcile 0），未复现 200–900ms 尖峰。② `StageLivePreview` 从每租约线程改为单 `macdesk-stage-live` supervisor（Mutex+Condvar、100ms 巡检、取消/接管原子信号、epoch 防丢唤醒），接管不恢复、普通释放仅在窗口未被前台接管/移动时恢复；隔离 `stage_reflow` 与 `multi_live_preview_lifecycle` 通过。③ `combined_windows` 返回 `Vec<&WindowInfo>`，生命周期绑定 `snap` 而非 `self`，render/handle_events 不再每帧克隆全部 WindowInfo。④ DWM 源尺寸/边框几何按缩略图缓存 500ms，仅槽位目标变化时复用；`thumb_sync_bench 8 300` 稳态 0ms、移动槽位 118.3ms/300 次≈394µs/次（此前记录约 710µs/次）；`fast-anything` 新 session `mxzjavm9-4343c3711f` 601 次 sync self 0.122s（此前 0.193s）。⑤ Dock 抓帧保留 BitBlt（StretchBlt 已实测更慢并回退，未重试、未引入 WGC）：连续 6 帧不变后采样间隔 350→1050→2100ms，内容变化/聚焦/移动结束立即恢复 350ms，输入空闲 5s 后仍为 3s。⑥ 依据①和重排测试结果（Strip 过渡 debug 最大 114.4ms：prep 71.8、canvas 22.1、dwm 2.2、reconcile 20.4）本轮不把 `mount_real_window_in_stage` 移出 UI 线程、也不限制 Spatial/Strip `force_real`，保留分段日志用于真实场景定位。另修复 `window_left_this_monitor` 在合成驾驶舱尺寸与物理屏不一致时误释放窗口（测试环境 1920x1080 vs 实际屏）。验证：win32 lib 111 passed/5 ignored；app 186 passed/12 ignored；隔离桌面通过 stage_reflow、multi_live_preview_lifecycle、reflow_lifecycle、stage_preview_lifecycle、minimized_focus_aspect_reads_restore_placement_not_parked_rect、reflow_controls、isolated_appearance_editor、hover_sweep_and_gap_hits、island_live_render_sequence、gallery_and_scaled_widget_frames、raw_mouse fullscreen exit。`wechat_shell_flash_fixture` 未带 `MACDESK_EXPECT_CHAT`/Weixin.exe 夹具运行而未通过；`minimized_last_frames_end_to_end` 需外部 5 窗夹具未跑；Win10 .ico 真机验收仍待测。已打候选包 `dist\MacDesk-1.8.6-stage-perf-ico`（包内主程序 SHA-256 `6d49cc2a870c791849b13d75a351e032923c0e5094c7f7668bdfc4f90ac2bd47`）；隔离 smoke 8 秒退出码 0、日志 SMOKE_OK（elapsed 8.03s）。按用户要求先交 dist 实测，PR 暂不开。

82. 用户实测 dist `MacDesk-1.8.6-stage-perf-ico` 后反馈三项（2026-12-23 11:00）：① 进入台前后退出疑似卡顿。日志证据：10:55–10:56 帧看门狗 275–506ms 全部 `stage=true windows=10`，主屏+副屏同时开（连锁新开 2 块），但没有 `台前渲染分段` 行——原日志只覆盖主屏；退出时间未记录。修复/补测：主循环现同时为主屏与每个副屏记录 `台前渲染分段[主屏/副屏@x,y]`；关闭日志新增 `close_ms=`；`StageLivePreview` supervisor 对同一批 drop 的 auto-live 租约用 scoped 线程并行恢复（UI 不等待），隔离 8 窗合成 close 调用 1.6ms，自动预览窗口全部重新最小化 63.1→10.0ms（debug/WARP 静态夹具）。曾尝试把 `restore_all_real_windows` 的真窗快照也并行，但目标 HWND 属于调用线程时会在 join 中死锁（reflow_lifecycle 超时），已回退为串行；reflow_lifecycle 与 stage_reflow 重新通过。② 浏览器播放视频→最小化→Dock 缩略图不动。用户确认已打开实验性开关；核对配置 `experimentalLivePreviews=true`/`experimentalLiveResize=true`，二者只属 `stageWall`，只影响台前 DWM 动态缩略图；Dock 的“最小化窗口截图预览”本来就是最小化前最后一帧静态截图（浏览器最小化后也不再绘制新帧），不是本轮改动回归；设置标题改为「台前多窗口实时预览 · 实验性」避免误解，未新增 Dock 动态预览（需临时还原/新捕获方案，另评）。③ 首次启动后启动台图标要打开才逐渐加载。新增启动后 1.5s 一次后台预热：主循环发 `LoadCatalog`，收到目录后按 `warm_catalog_keys` 取前两页（48 个）发 `PreloadLaunchpadIcons`，worker 用独立 `macdesk-launchpad-warm` 线程解到共享 `PackedIcons`（≤64 项/512KB，不上传 GPU、不发 IconReady）；`is_test_run` 默认跳过，`MACDESK_QA_PREWARM=1` 可冒烟验证。release 隔离 smoke：`后台预热启动台图标完成: 48 个`（boot 后约 2.9s），`SMOKE_OK` 9.01s。常规测试仍 win32 111 passed/5 ignored、app 186 passed/12 ignored。新候选包 `dist\MacDesk-1.8.6-stage-exit-warm`（主程序 SHA-256 `1d1358316fe706354ef9eacaad1a3be8254ada8b2434cbd30e5e483c95eabeb4`）。仍按用户要求暂不 commit/push/PR；Win10 #33 真机验收仍待反馈。

83. 用户复测 `MacDesk-1.8.6-stage-exit-warm` 反馈（2026-12-23 11:41）：进入/退出台前后打开启动台，第 3 页以后仍需现抓；Dock 最小化截图仍是静态；要求 Dock 设置页增加实验性开关（悬停时临时还原窗口做动态预览），并把启动台预热扩到全部页面。落地：① 全页预热：`launchpad::all_catalog_keys` 收集全部非隐藏目录图标（含分类页），`PackedIcons` 上限升至 512 项/8MB；worker 的 `PreloadLaunchpadIcons` 后台线程最多拆 3 个并行短时解码进程，只写压缩 `PackedIcons`、不建 GPU 纹理。本机目录 188 个应用，release 隔离 smoke：`后台预热启动台图标完成: 本次 188 个，缓存 188 项/1601.5KB`（boot 后约 3.6s），`SMOKE_OK` 10.01s；打开第 3 页以后仍有解压/上传但不再现抓 Shell 图标。② Dock 实验性动态预览：`DockConfig.experimental_live_minimized` 默认 false；Dock 设置页新增卡片开关「悬停时临时还原窗口 · 动态预览」（key `dock.experimentalLiveMinimized`，搜索词 动态预览/临时还原/最小化/悬停/实时预览）。`StageLivePreview::start_dock_preview` 复用单 supervisor，用 cover=0 的 Dock 模式：只接受正常非置顶、非挂起、非 cloaked 的最小化窗口，ShowWindow 临时还原并置底，不改尺寸/位置；Dock 预览打开期间主循环按 popover 的稳定 hwnd 列表维护租约，popover 在租约忙碌时直接注册 DWM 缩略图（缓存的最后一帧只作占位）；关闭/移开预览 drop 后恢复最小化，用户点击接管/移动后不抢回。需同时开启悬停实时预览与最小化截图预览；默认关闭。隔离集成测试 `stage_reflow::dock_hover_restores_temporarily_without_stealing_user_moves` 与 `maximized_reflow_and_user_takeover` 均通过；尚未做真实浏览器视频悬停验收。单元/常规：core 37、win32 111（5 ignored）、app 188（12 ignored）通过。新候选包 `dist\MacDesk-1.8.6-stage-dock-warm`（主程序 SHA-256 `b328d4d25a36d0b2fe514c01b5d7809f6a758c2f0dc394edf15559ed0b4d1e13`）。仍暂不 commit/push/PR。

84. 用户指出 Dock 设置里「悬停实时预览」与动态预览的关系易混淆。实际 `dock.showPreview` 只控制悬停是否显示预览卡片：未最小化窗口使用 DWM 实时缩略图，最小化窗口原实现为最后一帧静态截图；新实验开关才负责临时还原后动态播放。界面文案澄清：`悬停实时预览` → `悬停显示窗口预览`；`最小化窗口截图预览` → `最小化窗口静态截图预览`，说明改为“未最小化窗口显示实时缩略图；最小化窗口默认显示最后一帧静态截图”；实验卡片改为 `最小化窗口动态预览（实验性）`，说明“悬停时临时还原窗口实时播放画面；移开或关闭预览后恢复最小化”。搜索关键词同步加入“窗口预览/静态截图/临时还原”。app 188 passed/12 ignored；最终候选包 `dist\MacDesk-1.8.6-stage-dock-warm-v2`（macdesk.exe SHA-256 `4c043e8fadaa8cd6e209576526cab4154ef690c2913fdc4fdf376f676e5082a1`），release 隔离 smoke 9.01s `SMOKE_OK`，预热 188 项/1601.5KB。按用户要求提交 PR；PR 说明仅做简单测试/隔离验证，真实 Win10 #33 与真实浏览器 Dock 动态预览待反馈。

85. 用户反馈设置中「活跃帧率 180 FPS」质疑帧率无上限（2026-12-23 18:21）。核对：当时确无帧率上限设置；遥测把空闲/限流唤醒轮次按 1/180 秒计入平滑值，初始值也写死 180，不能代表真实提交帧率。修复：`MacDeskConfig` 新增 `frameRateLimit`（`display|30|60|90|120`，默认 `display`）；快速设置新增「帧率上限」卡片（搜索词含帧率/FPS/刷新率/多屏/跟随屏幕），切换即时保存、无需重启。新增 `frame_pacing.rs`，用 `monitor_refresh_rates()`（`EnumDisplaySettingsW` 逐屏查询，当前机器识别主屏 3840x2160@160Hz、竖屏副屏 2160x3840@144Hz，每 2 秒刷新）和当前动画所在显示器决定 pacing：跟随屏幕按正在动画的屏幕取上限，慢屏仍由自身 DWM 呈现节流；显式档位低于最快屏时按渲染开始时刻 post-commit sleep 限帧；达到/超过最快屏时走 DwmFlush；未登记动画的渲染兜底按最快屏或配置上限，WARP/LowMemory 动画保留 ≤100 FPS 护栏。遥测改为 1 秒墙钟窗口统计真实 presented commit，排除遥测自刷新帧，无帧显示「空闲」并显示当前上限。验证：全仓单测 app 204 passed/12 ignored、core 43、gfx 8、guard 1、win32 111 passed/5 ignored，新增 config / frame_pacing / settings 选档单测；release 构建通过；隔离 hw smoke 退出码 0，日志显示 160Hz/144Hz 被分别识别，默认配置持久化 `frameRateLimit=display`；独立 benchmark 测得 `thread::sleep` 16.667→平均 17.0ms（约 59 FPS）、8.333→8.52ms、33.333→33.54ms。候选包 `dist\MacDesk-1.8.6-frame-limit`（macdesk.exe SHA-256 `d5f14ece222013ff929badee518c4bfffd67d2f6d59a37f794694f1b7c0f7817`）。未修改或重启运行中的旧实例，未 commit/push；真实动画档位的体感与实际 FPS 仍待实机验收。

86. 用户实测新包反馈（2026-12-23 19:00）：①「小窗会导致软件到处飞」，逻辑仍与 v1.8.3 不一致；② 帧率上限应每块屏幕分别设置。日志证据：用户 18:55 启动含上一轮改动的包，18:56 连续出现 `StartDockLivePreview` / `begin_offscreen_preview` / `DockLivePreviewFrame` / `StopDockLivePreview`，Dock 悬停小窗把最小化窗口临时恢复到屏幕外再恢复；`git diff v1.8.3` 对照 `popovers.rs` 的 `ActivePopover::DockPreview` 渲染块确认被改成了 live/offscreen 分支。修复（Dock）：按 v1.8.3 原样恢复 `supports_minimized_dwm_thumbnail` 与 `DockPreview` 渲染块（脚本对比 151 行零差异）：非最小化用 DWM 缩略图，最小化用最后一帧静态预览（Chromium 无缓存时用 DWM 兜底），始终不恢复/移动真实窗口；删除 `begin_offscreen_preview`/`restore_offscreen_preview`/`offscreen_preview_*` 与 `OFFSCREEN_PREVIEWS`，删除 worker 的 `StartDockLivePreview`/`StopDockLivePreview`/`DockLivePreviewFrame`/`DockLivePreviewEnded` 与 `macdesk-dock-live` 线程，删除 main 的 `reconcile_dock_live_previews`/`stop_dock_live_preview` 及 `dock_live_*` 状态；移除 `DockConfig.experimental_live_minimized` 与 Dock 页实验开关，设置文案恢复为「最小化窗口截图预览」及 v1.8.3 说明。旧配置里的 `experimentalLiveMinimized:true` 被 serde 忽略并在下次保存时移除（隔离 smoke 验证）；Dock 预览不再存在任何真实窗口移动路径。修复（每屏帧率）：`MacDeskConfig.frame_rate_limit` 替换为 `frameRateLimits: HashMap<device, "display"|"30"|"60"|"90"|"120">`，键用稳定 Windows 显示器源名（如 `\\.\DISPLAY1`）；`monitor_refresh_rates()` 改为 `monitor_modes() -> Vec<MonitorMode { device, rect, refresh_hz }>`；快速设置按检测到的每块屏分别显示「主屏/副屏 N · 宽×高 · 刷新率」卡片与五档按钮，即时保存。运行时新增 `MonitorCadence`：每块屏按自己的 `min(档位, 刷新率)` 计算目标节拍，主循环即使被另一块更快屏驱动，也会跳过未到期的 tick，相位校正避免慢屏漂移；全局循环 pacing 取当前活动屏允许值的最大值，未登记渲染按所有屏最快允许值兜底；遥测显示「上限按屏设置」。本机 160Hz 主屏 + 144Hz 竖屏副屏。验证：全仓单测 app 207 passed/12 ignored、core 43、gfx 8、guard 1、win32 111 passed/5 ignored；新增 config/frame_pacing/settings 用例覆盖每屏独立档位、混合刷新率、慢屏在快循环下 30FPS、空闲唤醒、旧 live 配置键忽略、v1.8.3 Chromium 兜底；release 构建成功；隔离 hw smoke（预置 DISPLAY1=60/DISPLAY2=120、旧 live 开关 true）退出码 0，日志读到 160Hz/144Hz，配置保留两屏不同值并移除旧开关，`[qa]` 行数 0；打包后 smoke 退出码 0。GitNexus 已 --force --index-only --max-file-size 4096 重建（122 files / 6197 nodes / 31089 edges，`resolve_frame_pacing` 已入图），`detect_changes(scope=all)` 统计整个未提交工作树（含前序字幕/台前改动）changed_count=152/affected_processes=40/risk=critical，非仅本轮改动。候选包 `dist\MacDesk-1.8.6-perscreen-static-dock`，macdesk.exe SHA-256 `3e449d7c5bcda3785714043f887e01847d8bf0d93f43b405086e776d33cea15a`。未改动或重启用户运行中的实例，未 commit/push；每屏限帧与静态小窗的真实鼠标交互仍待用户实机验收。

87. 用户纠正（2026-12-23 19:26）：上一轮把「小窗」误判成 Dock 悬停预览，实际指**台前驾驶舱的最小化卡片小窗**；用户说的是自己 fork 的 v1.8.3（PR28），不是上游 ibi6 的 v1.8.3 tag。git 核对（已 fetch origin）：`refs/pull/28/head` = `944cb18`，父提交 upstream v1.8.3 `219c5ba`；fork 实际交付包 `dist\MacDesk-1.8.3-stage-discord-thumb` 的 exe SHA-256 `CF12F241BB0A804D8AC543D131C3BAE857DD3BCEDB4E2D7EE4069A03D999C502` 与此前 KB 记录一致。944cb18 行为：最小化卡片不使用 DWM 最小化表示，先取缓存帧；缺帧时按卡片宽高比冷抓一次（非激活 `ShowWindow` + 临时 `SetWindowPos` 重排、`PrintWindow`、精确 `SetWindowPlacement` 恢复最小化），并让 BitBlt 滚动缓存避开 in-flight 捕获。PR28 未合入上游；上游 `2ef6c04`（v1.8.5）只吸收 `StageCardContentMode`/等比 fit 等部分，未吸收冷抓。后续完整实时还原/重排/黑名单是 fork 在 v1.8.5 之上的 `514ffc4..4af83e9`（`origin/feat/stage-wall-experimental-live-preview`），不是 1.8.3/PR28。修复：把 944cb18 的 `capture_minimized_window_preview`（含 `MinimizedPlacementGuard`）移植回当前 `window_preview.rs`；worker 的 StageCapture 最小化分支改用该冷抓（按卡片 bounds 宽高比），失败再退回 `capture_window_print_fit`；事件枢纽在 `PreviewJobs.active` 含该 HWND 时跳过滚动 BitBlt/延迟缓存，避免冷抓期间把台前遮罩缓存成应用画面。Stage Wall 渲染恢复 PR28 分支：最小化卡片有帧则 fit 居中显示，缺帧显示“正在准备最小化前预览…”，不显示“临时还原预览”按钮；移除 `CockpitHit::LivePreview` 手动入口。强制关闭后续 `experimental_live_previews` / `experimental_live_resize` 的自动 restore、reflow、force_real 与自动真窗（`let live=false; reflow=false; force_real=false`），并删除设置页“台前多窗口实时预览”“按卡片重排”“排除名单”整个实验 UI 与搜索词；旧配置字段保留兼容但运行时忽略。上一轮 Dock 离线小窗回退保留（仅去掉 Dock 预览移动真实窗口，不属于本轮 PR28 主题）。验证：全仓 app 207/12 ignored、core 43、gfx 8、guard 1、win32 111/5 ignored；release 构建通过；新候选包 `dist\MacDesk-1.8.6-perscreen-pr28`（SHA-256 `1a18aa05087d412b9ec1159382ba05cc47f036c8cccb95e990fc55cbfbc8f921`）隔离 smoke（预置两屏 60/120、旧 Stage 实验和 Dock 实验开关均 true）退出 0、日志正常、无 QA 小窗日志。尚未做真实最小化 Discord/Chrome 的台前冷抓实机验收；若用户要的是后续持续实时监看而非 fork 1.8.3 PR28，需要另行确认，因为两者行为和副作用不同。

88. 用户指出（2026-12-23 19:54）：上一轮把 Dock 页的「最小化窗口动态预览（实验性）」开关连同功能一起删掉，导致想要的可选动态预览无处开启。纠正：Dock 动态预览是用户此前明确要求保留的 opt-in 功能，不在台前 PR28 回退范围内；误删。恢复：① `DockConfig.experimental_live_minimized` 字段/默认 false、Dock 页卡片「最小化窗口动态预览（实验性）」与 `dock.experimentalLiveMinimized` 开关、搜索词（动态预览/临时还原/实时预览）；文案改为真实行为“悬停时临时还原该应用窗口播放实时画面；移开/关闭恢复最小化；默认关闭”。② 恢复 `window_preview.rs` 的 `supports_live_minimized_preview`、`begin_offscreen_preview`、`offscreen_preview_*`、`restore_offscreen_preview`、`forget_offscreen_preview`；worker 恢复 `StartDockLivePreview`/`StopDockLivePreview`、`DockLivePreviewFrame`/`DockLivePreviewEnded` 与 `macdesk-dock-live` 线程；main 恢复 `reconcile_dock_live_previews`/`stop_dock_live_preview`、`dock_live_*` 状态、聚焦/最小化/关闭前同步恢复和事件处理；popovers 恢复 `offscreen_live`/`live_dwm` 渲染分支。③ 为避免再次“窗口到处飞”：同一时间只允许一个 offscreen 动态预览源（`reconcile_dock_live_previews` 在 `live.is_empty()` 时才启动下一个；切换/离开先恢复前一个），仍只对 Chrome/Edge/Brave/Opera/Vivaldi/Chromium/Discord 生效；动态开关不再依赖 `minimizedPreview`（静态截图关掉也能单独开动态预览），仅要求悬停窗口预览开启；设置文案不再写“不还原真实窗口”。台前 PR28 冷抓与禁用 v1.8.5 持续自动还原/重排的改动保持不变。验证：全仓测试 app 207/12 ignored、core 43、gfx 8、guard 1、win32 111/5 ignored 通过；release 构建通过；隔离 smoke 预置 `experimentalLiveMinimized=true/minimizedPreview=false` 及两屏 60/120，退出 0、配置读回正确；新候选包 `dist\MacDesk-1.8.6-perscreen-pr28-docklive`（macdesk.exe SHA-256 `e0fdc85553da58f3189d8ae8328b68255d365ed9185460b5c74086ca8be9c4fc`）。未重启用户实例；真实 Dock 悬停动态预览仍需实机验收（单源限制可降低窗口闪动，但不能完全消除 Chromium 离屏还原的系统副作用）。

89. 用户实测最新包（2026-12-23 21:30）：Dock 动态预览开关已出现并能看截屏，但小窗内部视频黑屏、HDR 过曝。核对运行进程：PID 53512 本次确实运行 `dist\MacDesk-1.8.6-perscreen-pr28-docklive\macdesk.exe`（21:34 启动），配置 `showPreview=true / minimizedPreview=false / experimentalLiveMinimized=true`；日志 21:49 打开过主屏台前。根因：Dock 动态预览与台前 PR28 冷抓两条路径最终都用 GDI `PrintWindow`/`BitBlt`，Chromium 硬件视频叠加层不进 GDI 重定向表面，所以视频区域黑；HDR 显示器的 scRGB 内容被按普通 BGRA 读取，没有经 DWM 做 SDR tone mapping，所以高光过曝。修复：新增 `WgcWindowCapture`（`window_preview.rs`，D3D11 device + `Windows.Graphics.Capture` 窗口会话，B8G8R8A8UIntNormalized SDR 池，显式不开启 HDR capture，所以由 DWM 输出 tone-mapped SDR；staging 纹理 Map 读回后沿用现有 fit/黑帧过滤，Close 释放 session/pool；`capture_window_print_fit` 保留为 WGC 不可用/失败回退）。台前 PR28 `capture_minimized_window_preview` 在 topmost 台前遮罩下还原窗口后改用 WGC，再回退 PrintWindow。Dock 动态：原先把窗口移到虚拟屏外，实测 WGC 对屏幕外窗口视频仍黑；改为 `begin_offscreen_preview` 在窗口仍最小化时加 `WS_EX_LAYERED|WS_EX_TRANSPARENT` 并 `LWA_ALPHA=0`，再以 `SW_SHOWNOACTIVATE` 在原位置还原——对用户不可见且鼠标穿透，WGC 能把硬件视频作为 on-screen 窗口抓出；保存原 WINDOWPLACEMENT 与原 exstyle，`still_valid` 检查非最小化、无前台、样式仍在且正常矩形未变，`restore_offscreen_preview` 先恢复原最小化 placement 再清分层/穿透样式，`forget_offscreen_preview` 在用户接管时也恢复原 exstyle，避免窗口保持透明；不对原本已分层窗口启用。worker Dock live 线程复用同一个 WGC 会话每 ~140ms 抓帧，失败才回退 PrintWindow。`macdesk-win32/Cargo.toml` 增加 `Graphics_Capture / Graphics_DirectX_Direct3D11 / Win32_Graphics_Direct3D* / Win32_Graphics_Dxgi* / Win32_System_WinRT*` features，无新 crate。验证：全仓测试 app 207/12 ignored、core 43、gfx 8、guard 1、win32 111/5 ignored 全部通过；release 构建成功；隔离 smoke（预置两屏 60/120、旧开关 true、Dock 动态 true、静态截图 false）退出 0。临时 WGC probe 实测（本地生成 640x360 testsrc2 MP4 + Edge --app；探针已删除）：直接最小化 WGC/PrintWindow 均 None；最小化后离屏还原 + WGC 的视频区域非黑比例仅 1.5%（平均 RGB ~8-9，确为黑屏）；改 on-screen 还原 + WGC 为 96.9%（mean ~52）；最终“原位分层 alpha0+穿透”隐藏还原 + WGC 同为 96.9%（mean ~49-55），探针结束 `iconic=True layered=False transparent=False`。未做真实 HDR 屏幕仪器/视觉验收；SDR capture path 由 WGC 处理，PrintWindow 回退仍可能有 HDR 过曝。候选包 `dist\MacDesk-1.8.6-wgc-preview`，macdesk.exe SHA-256 `5d7f479b6360e9d4c7d3ad2c8eea8359a8291e3e55c214ca8672f1780f72b8f7`。未重启用户实例，未 commit/push。

90. 用户实测 22:07 启动的 `wgc-preview` 包（首次确认真正运行 WGC 包，PID 50308）：动态抓帧有了，但仍过曝；并指出「窗口动态截屏帧率」和「最小化窗口大小」没有设置。排查：① 原实现用 WGC `B8G8R8A8UIntNormalized` 帧池，微软 Learn《Screen capture》明确说明 Windows HD Color 开启时 8-bit 池会在捕获前裁掉/压扁 HDR 高光，应使用 `R16G16B16A16Float` 并在捕获管线自行 HDR→SDR tone mapping；开源 crossdesk #303 / nndesk #4 / glide #69 同样做法：HDR 桌面 DWM 以线性 scRGB FP16 合成，1.0=80 nit，SDR 白电平 = `DISPLAYCONFIG_SDR_WHITE_LEVEL/1000`（本机 HDR10 `G2084_NONE_P2020`，SDRWhiteLevel=3500 → 3.5x=280 nit）。② 本机临时 probe 校准：WGC FP16 对普通 GDI/WinForms 白窗原始 R=G=B=3.5（输出 tone map 后 253~255），蓝窗 BackColor(25,90,170) 原始 scRGB [0.0340,0.3577,1.4063] → 映射后精确 [25,90,170]；Edge 白页原始 3.5 → 253；说明管线/BGR 错位/解码已校准。修复（`window_preview.rs`）：`wgc_color_mode` 通过 DXGI `IDXGIOutput6::GetDesc1` 比较 `MonitorFromWindow`，ColorSpace 为 `RGB_FULL_G10_NONE_P709` 或 `RGB_FULL_G2084_NONE_P2020` 判定 HDR；`monitor_sdr_white_scale` 用 `QueryDisplayConfig(QDC_ONLY_ACTIVE_PATHS)` + `DISPLAYCONFIG_SOURCE_DEVICE_NAME` 匹配 monitor 的 GDI 名，再 `DISPLAYCONFIG_SDR_WHITE_LEVEL` 取白点倍率（clamp 0.5..8，失败 2.5）。HDR 时优先 `DirectXPixelFormat::R16G16B16A16Float` 帧池，失败回退 BGRA8；SDR 输出仍 BGRA8。新增 `f16_to_f32`、`linear_to_srgb_u8`、`tone_map_scrgb_channel`（先除 SDR 白倍率，0.95 前恒等，>0.95 指数肩部压到 1.0，避免高光硬裁）和 `convert_hdr_frame`（FP16 RGBA 双线性先缩到 ≤480x320 再 tone map，省 CPU；沿用黑帧/空白过滤）。③ 设置：`DockConfig` 新增 `experimental_live_fps: u32`（默认 10，clamp 2..30；Dock 页「动态预览帧率」5/10/15/20 fps）与 `minimized_preview_width: f32`（默认 224，clamp 160..300；Dock 页「最小化预览窗口大小（卡片宽度）」slider，px 显示）。worker Dock live 循环每轮读 fps 并用 `dock_live_frame_interval` 计算间隔（10fps=100ms，20fps=50ms）；popovers `show` 与渲染按 `minimizedPreviewWidth` 计算气泡宽高、卡片宽/高（默认仍 224×142 卡片、252×192 单卡气泡），可用范围 160~300。搜索词新增 动态预览帧率/截屏帧率/预览大小/预览窗口大小/卡片宽度。④ 测试：全仓 app 208 passed/12 ignored、core 43、gfx 8、guard 1、win32 113 passed/5 ignored 全通过（新增 FP16 解码、scRGB tone-map 已知蓝白值、FPS 间隔、设置 roundtrip/搜索词测试）。release 构建成功；隔离 smoke 预置 fps=15、width=260、live=true、minimizedPreview=false、两屏 60/120，退出 0，配置读回正确；exe 含新 UI 文案。候选包 `dist\MacDesk-1.8.6-wgc-hdr-dockfit`，SHA-256 `67118f5b4a8db4e0f508221cc22518e7efd95ae44a174d557c59cd91d1554ebd`；切换脚本已指向该包。边界：未用真实 HDR 视频实际测量高光；tone-map 依据微软文档/社区实现并用已知 SDR 色窗与 Edge 白页校准；真实 HDR 视频/Discord 仍需实机验收。未重启用户实例，未 commit/push。

91. 用户指出（22:31）卡片只调宽度、高度仍锁比例等于没给完整尺寸。修复：`DockConfig` 新增 `minimized_preview_height: f32`（JSON `minimizedPreviewHeight`，默认 142，clamp 100..260）；Dock 页新增独立滑块「最小化预览窗口高度（卡片高度）」显示 px。`popovers.rs` DockPreview 气泡高改为 `36 + card_h + 14`，卡片宽、高分别取 `minimizedPreviewWidth` 与 `minimizedPreviewHeight`，不再用宽反推高；缩略图仍按自身宽高比在卡片 thumb box 内 fit（不拉伸，留边）。设置搜索词增加 卡片高度/窗口高度。settings 测试补默认值、Height apply_slider、roundtrip 与搜索词；全仓测试 app 208/12 ignored、core 43、gfx 8、guard 1、win32 113/5 ignored 全部通过。release 构建成功；隔离 smoke 预置 width=260/height=210/fps=15 退出 0、配置读回正确；exe 含高度滑块文案。新候选包 `dist\MacDesk-1.8.6-hdr-dockfit-wh`，SHA-256 `c9f9e96ff58666bb756f01eeb49e792b517bb15dff65c68f7f6382a31bfe6d37`；启动脚本已指向该包。未重启用户实例，未 commit/push。

92. 用户反馈（22:35）：新版 Chrome 没法弹出前台，点 Dock Chrome 图标有时会弹出新标签页。实机枚举：Google Chrome 唯一窗口 hwnd=23857472 pid=31404（启动 07:05，标题「Echo大坚果儿的抖音直播间 - 抖音直播 - Google Chrome」）可见、非最小化，但窗口/正常 placement 均为 rect=-21333,-21333,-20689,-21246（宽 644、高 87，完全在虚拟屏外）。根因：`windows.rs` 枚举快照时把 `!minimized` 且 `right <= -10000 || bottom <= -10000` 的窗口当屏外辅助窗口丢弃（原本只想过滤 -32000 占位/小窗口），这个真实 Chrome 窗口因此从 `snap.windows` 消失；Dock 认为 Chrome 没有窗口，点击 `activate_entry` 走 `LaunchPath(chrome.exe)`，Chrome 单实例接手后表现为新标签页/新窗口而旧窗口仍屏外；同时 `window_is_on_monitor` 仅比较 `MonitorFromWindow(..., DEFAULTTONEAREST)`，对屏外窗口也可能误判“已在目标屏”，`move_window_to_monitor` 在 source==target 时直接返回，不会搬回。修复（`windows.rs`）：① 抽出 `window_rect_is_ignorable_helper`，只忽略「非最小化且尺寸 <48 或坐标在 -30000/30000 之外的 -32000 占位与极小 helper」；Chrome 的 644x87 @ -21333 保留进快照，Dock 识别为运行中且显示「窗口在屏幕外，点击恢复」提示（popovers 不再注册指向屏外窗口的 DWM thumbnail）。② `window_is_on_monitor` 改为用目标显示器 `rcMonitor` 与窗口真实矩形相交判定；最小化窗口用保存的 restore placement，避免 -32000 live rect 影响。③ `move_window_to_monitor` 在 source==target 但真实矩形不相交时不再早退；`monitor_transfer_rect` 检测 `rcNormalPosition` 不与任何显示器相交时，直接重建为目标屏工作区居中的 1100x760（工作区不足时收缩，高度/宽度下限 320/240），不保留 644x87 的坏尺寸。④ `focus_live_app_window` 在调用方未指定目标显示器但窗口完全 in no display 时回退主屏，确保点击仍能恢复。⑤ 新增 `window_is_entirely_offscreen`。测试：新增 `offscreen_real_window_rect_is_kept_for_dock_recovery` 与 `lost_offscreen_window_moves_back_at_comfortable_size`（实际创建 644x87 @ -21333 静态窗口，断言检测为屏外、移回主屏后与主屏矩形相交且宽高 ≥600）；全仓 app 208/12 ignored、core 43、gfx 8、guard 1、win32 115 passed/5 ignored 全部通过。release 构建成功；隔离 smoke（width=240/height=180/fps=15）exit 0、配置读回正确。新候选包 `dist\MacDesk-1.8.6-chrome-offscreen-fix`，SHA-256 `d78301db542108b702cb19677e93dab1544391d2e0cc42f86c68fc2a7cb44e5d`；启动脚本已指向该包。未重启用户实例，未 commit/push。

93. 用户截图反馈（22:48）：搬回屏幕的 Chrome 只剩一条工具栏/书签栏（Homarr 窗口「dashboard 看板 • Homarr」，实际 645×88）。排查：屏外旧窗口 hwnd=23857472 已能被搬到目标屏（实测 move_window_to_monitor 后为 1100x760），但 Chrome 进程里还另有一个之前在屏上的小窗口 hwnd=3216920，rect=128,200,773,288（645×88），继承自异常旧窗口尺寸；旧修复只处理完全屏外窗口，不会修正在屏但过小的窗口。修复：`windows.rs` 新增 `browser_exe_path`、`browser_window_needs_repair`（宽<480 或高<300）、`repair_undersized_browser_windows(pid) -> usize`：仅对 Chrome/Edge/Brave/Chromium/Opera/Vivaldi 进程，扫描可见、非最小化/最大化、非 tool/topmost 的普通窗口，缩到目标显示器工作区内 1100×760 居中（SetWindowPos，NOZORDER|NOACTIVATE）；`focus_live_app_window` 在移动/聚焦前调用它，确保点 Dock 图标时同时修好同进程里所有过小浏览器窗口。实机验证：对 pid=31404 调用返回 repaired=1，Homarr 窗口 3216920 从 645×88 变为 1100×760；屏外抖音窗口 23857472 也已在屏内可用。测试新增 `undersized_browser_strip_is_repaired_but_normal_window_is_not` 以及已有 offscreen 恢复测试；全仓 app 208/12 ignored、core 43、gfx 8、guard 1、win32 116/5 ignored 全部通过。release 构建成功；隔离 smoke 退出 0。新候选包 `dist\MacDesk-1.8.6-chrome-tiny-fix`，SHA-256 `a5b4d990c7efe7afed7b7072f7ab586333006c6a2dddb36783672efab470bd9a`；启动脚本已指向该包。未重启 MacDesk 实例，未 commit/push。

94. 用户纠正（22:53/22:59）：台前模式（Stage Wall 驾驶舱）和 Dock 是两个独立部分；“窗口到处飞”是 Dock 引起的，台前动态监控不应被连带关闭；Chrome 弹前台是应用窗口恢复，不等于台前动态监控。恢复台前动态监控为独立 opt-in：`stage_wall.rs` 的 `let live` 重新读取 `cfg.stage_wall.experimental_live_previews`；继续强制 `reflow=false`、`force_real=false`、`policy=None`（不自动改窗口尺寸/不按卡片重排/不启用 all-real Strip-Spatial，保留 PR28 台前卡片冷抓）。设置 → 台前与 AI 新增独立切换卡片「台前多窗口动态预览（实验性）」key `stageWall.experimentalLivePreviews`（默认关闭；说明明确：仅在空间/聚焦、在驾驶舱覆盖范围内临时还原可见最小化窗口做 DWM 实时缩略图，不改尺寸/不重排，退出或接管恢复最小化）；搜索词 tab 6 新增动态监控/多窗口实时预览/实时预览/动态预览/实验性。Dock 的隐藏式 WGC 动态预览、帧率/宽高设置及 Chrome 屏外/过小窗口修复保持不变。验证：全仓 app 208/12 ignored、core 43、gfx 8、guard 1、win32 116/5 ignored 通过；release 构建成功；隔离 smoke 预置 `stageWall.experimentalLivePreviews/resize=true` + Dock live=true 退出 0、配置读回不变，exe 含新文案。新候选包 `dist\MacDesk-1.8.6-stage-live-restore`，SHA-256 `640dbb61b46c5f872baba7cbc5d8963bb694ff6bd2ac7f94f6c367fbe87d3ad2`；启动脚本已指向该包。未做真实最小化浏览器/台前动态缩略图实机验收；未重启用户实例、未 commit/push。

95. 用户实测 `stage-live-restore`（23:07–23:10）反馈：台前动态监控恢复后，切布局/调整台前卡片大小后 Explorer 卡片内出现带阴影的小窗/嵌套画面、Chrome 右侧卡片视频模糊不正确，主屏日志出现 `台前渲染分段 reconcile 27–162ms` WARN 与 250ms 级帧看门狗；另观察到 Stage 两个 topmost 窗口低于同样 topmost 的 DSH/Chrome/Explorer 应用窗。排查与修复（台前专属，未动 Dock WGC/HDR/帧率/宽高、Chrome 恢复与字幕 API）：
    - **DWM 几何缓存冻结**：`DwmThumbManager` 的 source size / `visible_frame` 以 500ms TTL 缓存在 `render` 内，但 live 租约首次 `is_live` 后 `auto_retry` 结束、台前回到 idle，没有下一次 render 来触发过期重查；临时还原过渡期第一次读到的瞬时 source geometry 会被一直沿用。source size 偏大/rcSource 不匹配会让真实源只占卡片局部（Explorer 小窗），偏小则只采样源窗口局部再放大（Chrome 视频发糊）。修复：`DwmThumbManager::invalidate_geometry()` 清空几何并在下一次 sync 强制重推属性（保留 `last_dst`/`is_live`，不重置租约波次预算）；台前在 open、布局切换、点击/聚焦、Focus 拖拽结束、屏幕指标变化、live 源集合变化、外部源 rect/minimized 签名变化后安排有界刷新（首轮 140ms，随后 240ms 一轮，共 3 轮），`tick` 到期强制失效并仅请求一次 render，之后彻底回到 idle；刷新时若 DWM 仍取不到 source size，保留旧属性等下一轮，不闪拉伸矩形。新增隔离 Win32 用例验证 320→700 宽源窗 resize 后重新量到新 size 并重算 letterbox。
    - **过渡态冷抓叠层**：live 租约已建立/待分波启动但源仍最小化时，卡片曾走 PR28 `MinimizedFrame` 请求冷抓并绘制小图。新增 `StageCardContentMode::LivePending`：`auto_live` 存在但源仍 iconic、或本波尚未启动的 minimized 卡片显示“正在恢复实时预览…”，不请求也不绘制冷抓帧；仅在 live 失败进入 `auto_attempted`、用户接管/抑制或 live 关闭后才回退 PR28 冷抓。`DwmLive` 仍只用当前 `vp` 构造 `thumb_slots`。
    - **`needs_z_sync` 写而不读**：打开、切布局、点击、聚焦、切屏等 20 处都置位，但全文件从未读取，`reconcile_real_windows` 每帧直接 `needs_z_sync=false`；导致 Stage 在同样 topmost 的 app 窗之下也不再重排。修复：`reconcile` 消费该标志；打开/布局/点击等事件先用 `stage_has_foreign_topmost_above` 判断是否有外部 topmost 压在台前（跳过自身 HUD/Stage 与已挂载真窗），需要时 `raise_stage_above_foreign_topmost`，再把已挂载真窗按原顺序恢复到台前之上（若外部 topmost 原先压在真窗之上，则反向逐个抬真窗）；普通点击不再无谓 raise，避免闪一帧。`focus_window_inner` 的 TOPMOST→NOTOPMOST 双 `SWP_ASYNCWINDOWPOS` 若目标队列忙/丢消息会遗留 topmost：增加后台 240ms 清理线程，确认仍 topmost 且未被台前挂载为真窗时同步清 NOTOPMOST（不阻塞 UI）。出于 IME 候选窗/真窗右键菜单/系统弹层安全考虑，不加每秒全局 z-order 抢占。
    - **reconcile 同步跨进程阻塞**：日志反证 22:50–22:52 旧包（live 已关）同样有 reconcile 100–346ms，说明主因是 Focus 真窗挂载路径一直存在：Focus 拖拽/几何变化每帧调用 `mount_real_window_in_stage` 做同步 `SetWindowPos`+DWM/窗口查询，目标 Chromium/视频忙时 UI 线程一次阻塞 50–160ms。修复：已挂载真窗在 250ms 健康 tick 的 450ms 信任窗内（或正在拖拽 Stage 自己的 Focus resize handle、已确认非用户拖窗）走几何-only 快速路径：复用挂载时缓存的 DWM 隐形边框 insets，`reposition_mounted_window_in_stage` 用 `SWP_NOZORDER|SWP_NOACTIVATE|SWP_ASYNCWINDOWPOS` 投递到目标线程并立即返回；挂载时缓存 `mounted_insets`，释放/恢复/关台前清理；初次挂载、用户激活、信任过期/健康失败、Deferred/UIPI 仍走完整同步校验与挂载。`sync_auto_live` 的每帧 2 个租赁、分波重试、500ms 同槽去重与 450ms 信任窗均保留。
    - 验证：全仓 `cargo test --workspace`：app 210 passed/12 ignored，core 43，gfx 8，guard 1，win32 118 passed/6 ignored，0 失败。新增/执行的真实 Win32 测试：`async_stage_reposition_returns_before_a_busy_target_pumps`（目标线程睡 350ms 时异步定位 <200ms 返回并稍后生效）、隔离 `invalidate_re_measures_resized_source_geometry`、隔离 `multi_live_preview_lifecycle`（8 路 Spatial/Focus live 全注册；Focus 真窗 + 7 路 DWM；close 1.8ms、自动重最小化 12.7ms；渲染分段无 ≥50ms 帧）与 `stage_preview_lifecycle`（PR28 冷抓）通过。`reflow_lifecycle` 仍按旧实验重排断言，在 #94 已强制 `reflow=false` 的前提下失败于窗口未被 resize，属 #94 遗留口径，本轮没有重新开启自动改窗口尺寸。release `cargo build --workspace --release` 成功；包内/隔离桌面 smoke `macdesk.exe --smoke-test 6 --settings --renderer=hw --test-data-dir <空目录>` 退出码 0，`SMOKE_OK elapsed=6.00s`、正常退出。GitNexus `analyze --force --index-only --max-file-size 4096` 重建成功（6309 nodes / 31516 edges），`invalidate_geometry`、`schedule_dwm_refresh` 已入图；`detect_changes(scope=all)` 为整个未提交工作树 changed_count=281 / 19 files / 128 processes / risk=critical（含前序字幕、台前、Dock 与本次改动，并非本轮单改）。新候选包 `dist\MacDesk-1.8.6-stage-live-fix`，macdesk.exe SHA-256 `3eb8008fa944e913c6068a1bf254ea331d543cb094c9b89b3f68d6bdea006356`；切换脚本已指向该包。未重启用户正在运行的 PID 44412，未 commit/push。仍需实机确认：真实桌面下 Explorer 小窗/Chrome 视频是否完全消失、Focus/Spatial 切换与拖拽 resize 后视觉正确性、真实 topmost 应用与 IME/右键菜单共存、忙碌目标异步定位手感、以及多屏混合 DPI / HDR 下的真实浏览器视频；未做真实桌面长期性能采样，只以隔离 8 窗分段与异步定位实测作证。

96. 用户复测 `stage-live-fix`（23:53）反馈“Explorer 小窗再重新修改大小还没有修复，视频现在又变成黑屏了”。复核：当前实际运行 PID 47092（23:51 启动，日志含新包启动），无崩溃；主/副屏稳定态下 Explorer 卡片实际已完整铺满（用户截图时可能处于调整大小/恢复过渡），但录像分析发现此前截屏工具未声明 DPI 感知只抓到 4K 屏左上 2/3，已改用 `SetProcessDPIAware` 全物理分辨率截图纠正判断。独立置顶 STATIC 探针用原生 DWM 对当前 Explorer 39588874/10883866 与 Chrome 视频窗 3216920 注册缩略图：Explorer 全窗正常，视频窗隔 1.8s 两帧画面变化（正常播放），且 Stage 卡片在视频恢复播放后也能显示实时画面；说明 DWM/Chromium 路径本身可抓，黑屏是播放/恢复过渡状态而非永久 DWM 失效，但代码仍有让缩略图抓到过渡态窗口的窗口期。修复：
    - `StageWallView` 新增 `live_ready_at`：auto_live 源窗从 `IsIconic` 变为非最小化后先保持 `LivePending` 220ms（`LIVE_RESTORE_SETTLE_HOLD`），再进入 `DwmLive` 绑定 DWM；配合 DWM 3 轮刷新避免绑定到还原动画中的 taskbar 大小帧/小窗带阴影快照。
    - `dwm_thumb.rs`：`thumbnail_source_size_plausible` 拒绝与 `GetWindowRect` 明显不匹配（<55% 或 >180%）的 `DwmQueryThumbnailSourceSize`（最小化/还原动画瞬时值），已有缩略图保持旧属性、下次刷新重试；`visible_frame_source_rect` 拒绝宽高 <50% 或 >180% 的异常 extended frame，以及单边 inset >25% 的异常裁剪，避免把整窗裁成一小条。
    - 修复 `stage_has_foreign_topmost_above` 误判：原来把 1×1 topmost `ThumbnailDeviceHelperWnd` 与**另一块屏**的 topmost 窗口也算作压住当前 Stage，导致每次 pointer down（包括拖拽 resize 手柄）都同步抬 Stage + 抬真窗，造成 z-order 抖动/阻塞并可能重置 DWM 缩略图。现仅统计与当前 Stage 矩形相交、宽高 ≥32px、非本进程且非已挂载真窗的可见 topmost 窗口。
    - 可观测性：boot 日志增加 `exe=<实际路径>`；Stage render 以 250ms 节流写 `[stage-diag]`，包含 layout/dpi/resizing/auto_live/mounted/cards（每窗模式+vp）/thumbs（dst、crop、debug_entry 的 live/dst/src/sz/vis/force）；`reconcile` ≥20ms 或发生 full mount/慢 z 时写明细（full/fast 次数、目标窗口、耗时与 flags）；`main` 通过正常 logger 输出 `stage-diag` scope。
    - 验证：全仓 `cargo test --workspace` 通过（app 210/12 ignored、core 43、gfx 8、guard 1、win32 118/6 ignored，0 失败）；隔离 `multi_live_preview_lifecycle` 与 `invalidate_re_measures_resized_source_geometry` 通过；release 构建成功；fix2 包隔离 smoke 退出 0、`SMOKE_OK elapsed=6.00s`。新候选包 `dist\MacDesk-1.8.6-stage-live-fix2`，macdesk.exe SHA-256 `2dbdf7b0f1eef3a6a2d8ce0ef7610f65415d795de6a9b37cdbfcc43b98b22d19`；切换脚本已指向该包。未重启当前 PID 47092，未 commit/push。仍需实机确认：运行 fix2 后调整 Focus/Spatial 卡片大小、播放/暂停/切歌时 Explorer 小窗与 Chrome 黑屏是否消失；若复现，日志 `[stage-diag]` 将直接给出卡片模式与 DWM 几何，可据此定位是 DWM 过渡/视频覆盖层还是其他源窗状态。

97. 用户实测 fix2（00:17，PID 56824，boot 日志含 `exe=...stage-live-fix2\macdesk.exe`）：Chrome 视频正常了，但“文件资源管理器切换时还是大小很小，黑边很大，然后重绘制大小，导致特别明显的闪动”。`[stage-diag]` 证据：
    - 主屏 Focus 侧栏卡视口 `382x222`（1.72），窗口 MikuAI（0x1816a0，1771x1442，1.23）DWM rcDestination 573x333 内只 fit 到 409x333，左右各 82px 黑边；Explorer（0xa6131a，1782x990，1.8）fit 到 573x319，上下留边。
    - 副屏 Focus 侧栏卡视口 `689x501`（1.375），Explorer 1782x990 在 rcDestination 1034x752 内只 fit 到 1034x575，上下各 88px 黑边（明显小窗观感）。
    - 切换英雄窗会改变剩余窗口集合的中位宽高比：`focus_ctx` 把 `focused_hero_hwnd` 也算作模板重建条件，导致侧栏卡片高度在 539↔501 之间重算、位置整列重排；DWM destination 随 render 一次性变化，视觉上就是“先小图/大黑边，再重绘大小并闪动”。
    - 修复：① `ThumbSlot` 新增 `cover`；Stage 卡片传 `cover=true`，`DwmThumbManager::sync_slots_ex` 用 `cover_source_rect` 按目标卡宽高比中心裁切源可见区域，并令 `rcDestination = 完整卡片视口`（铺满、不拉伸、无黑边）；Dock 的 `sync_slots` 与 `thumb_sync_bench` 保持 `cover=false`（原 aspect-fit），`自定景框` 在裁剪框内再 cover 到卡片比例。② `handle_events` 的 `focus_ctx` 去掉 `focused_hero_hwnd`：只切英雄窗时保留 `FocusLayoutTemplate`（卡片宽高/行位置冻结），只换窗口内容和槽位；只在布局模式/搜索/过滤/区域/选项变化时重建模板。新增 `cover_crop_fills_card_aspect_by_trimming_only_the_excess_axis` 单测。
    - 验证：全仓 `cargo test --workspace` 0 失败（app 210/12 ignored、core 43、gfx 8、guard 1、win32 119/6 ignored）；隔离 `multi_live_preview_lifecycle` 与 `invalidate_re_measures_resized_source_geometry` 通过；release 构建成功；fix3 包隔离 smoke 退出 0、`SMOKE_OK elapsed=6.03s`。新候选包 `dist\MacDesk-1.8.6-stage-live-fix3`，macdesk.exe SHA-256 `9295653e5efa400772b4bec42545218f33eb50387b439a92ab5ae4de1f390a8c`；切换脚本已指向该包。未重启当前 PID 56824，未 commit/push。仍需实机确认：切 Focus/Spatial 英雄窗/卡片时 Explorer 是否铺满无大黑边、闪动是否消失；cover 模式会裁掉源窗口边缘部分内容（与 Dock 的 complete-window fit 不同），若某类卡片需要完整窗口而非铺满需再调。

98. 用户实测 fix3（00:30，PID 59444）反馈 Chrome 视频与 Explorer 缩略图尺寸已正常，但“在浏览器和文件资源管理器切换时界面会闪 Chrome，似乎 Chrome 的初始移动位置不是前台模式内部，而是图2这一条的位置（hero 卡片 header 横条），位置不对导致重新移位而闪动”。`[stage-diag]` 证据：每次切换英雄窗都是 `release-restore` 旧真窗（44–83ms）→ `full mount` 新真窗（15–191ms），且两步都发生在 `gpu.commit_composition()` 提交新 Stage 画面之前。`reconcile_real_windows` 先释放旧英雄窗（恢复到桌面并置为非 topmost），此时 DirectComposition 仍是旧画面，屏幕只剩旧 hero 的 header 横条与空白 viewport；新英雄窗挂载并提交新画面要再等 100–250ms，即形成“旧 header 条/空白 → 新窗出现”的闪动。
    - 修复：调整 `reconcile_real_windows` 顺序——先挂载/定位新的 desired 真窗（同一 Focus 模板下目标槽位相同，会覆盖在旧英雄窗上方），再释放不再 desired 的旧真窗（置于新窗/Stage 之下并恢复原桌面 placement），最后仍做 z-order 与 confinement 同步；不再出现旧窗先消失后的空 hero 帧。`to_release` 的拖动 hold、跨屏释放与快照恢复逻辑保持原语义，仅顺序后移。
    - 验证：全仓 `cargo test --workspace` 0 失败（app 210/12 ignored、core 43、gfx 8、guard 1、win32 119/6 ignored）；release 构建成功；fix4 包隔离 smoke 退出 0、`SMOKE_OK elapsed=6.04s`。新候选包 `dist\MacDesk-1.8.6-stage-live-fix4`，macdesk.exe SHA-256 `07825ae69c9dfc31cefb7ba6a1b8f3a6ec3e5bec0f2219fef3fc8d649a9e2ff5`；切换脚本已指向该包。未重启当前 PID 59444，未 commit/push。仍需实机确认：浏览器↔Explorer 切换时旧 header 横条/空 hero 帧是否消失，连续切换是否仍平滑。

99. 用户实测 fix4（00:43，PID 5420）仍反馈切换闪动，并质疑未持续使用 GitNexus。复核日志顺序已是 `full 新窗 → release 旧窗`，但旧窗的 `release-restore`（约 50ms）仍在主机 `gpu.commit_composition()` 之前执行；新真窗已经盖住旧窗口时，DirectComposition 还显示旧 Stage 帧的旧 hero header 横条，直到提交新帧后才更新，所以仍会看到约一个 `release-restore` 时长的旧标题条/内容错位闪动。修复：`StageWallView` 新增 `pending_real_releases` 与 `flush_deferred_releases()`；`reconcile_real_windows` 对不再 desired 的旧真窗只做逻辑摘除（清 confinement、mounted_rects/order/manual，移出 original_snapshots 并放入 pending），不再当场调用 `restore_real_window_snapshot`；主机在 `gpu.commit_composition()` 之后立即 flush pending，把旧窗恢复桌面 placement 并取消 topmost。z-order 误判检查把 pending 旧窗也视作已挂载保留，不触发无谓重排；`restore_all_real_windows`/close/drop 也会先 flush pending。新增单测 `outgoing_hero_is_detached_then_restored_only_when_flushed` 验证 reconcile 后旧窗仍在原地、flush 后才恢复。验证：全仓 `cargo test --workspace` 0 失败（app 211/12 ignored、core 43、gfx 8、guard 1、win32 119/6 ignored）；release 构建成功；fix5 包隔离 smoke 退出 0、`SMOKE_OK elapsed=6.00s`。新候选包 `dist\MacDesk-1.8.6-stage-live-fix5`，macdesk.exe SHA-256 `09715ac9ff9e20eb59ec760235de2e803fc2348646a95bbb9cdb7cf813d32581`；切换脚本已指向该包。未重启当前 PID 5420，未 commit/push。关于 GitNexus：本轮已对 `reconcile_real_windows` 重新 `context` 并 `trace` 到 `mount_real_window_in_stage`/`restore_real_window_snapshot`；图谱因调用边解析缺口（trace 止于 StageConfinementState，context 未含这两个调用边）返回 no_path，改用源码调用点核对并补测试；此前 fix3/fix4 修改前确未逐次重新 impact/trace，属流程遗漏。

100. 用户实测/录屏（08:59–09:23）纠正了「昨天改动引入」的误判方向：真正原因是 `mount_real_window_in_stage` 对最大化/最小化窗口仍先 `ShowWindow(SW_SHOWNORMAL/SW_RESTORE)`，由 DWM 在**旧桌面几何**播放最大化/最小化还原 storyboard（覆盖 topmost 驾驶舱），随后 `SetWindowPos` 才把它移到主窗槽位；Chrome（原桌面最大化）表现为整屏半透明幽灵后缩入主窗，DiscordDevelopment（原最小化）表现为从任务栏飞回旧还原矩形后再跳主窗位，即用户所说的“位置不对 → 2 次移位 → 闪烁”。该 `ShowWindow` 调用自 12-09 就存在，不是昨天新增；昨天只是把切换时序/缩略图/模板问题逐一暴露出来。修复（`macdesk-win32/src/windows.rs`）：
    - `mount_real_window_in_stage`：`IsIconic||IsZoomed` 时不再 `ShowWindow`；用 `SetWindowPlacement(flags=0, showCmd=SW_SHOWNORMAL/SW_SHOWNOACTIVATE, rcNormalPosition=target)` 一步直接还原到主窗目标矩形（无旧几何动画）；此时窗口尚未置顶，再用正常态 `dwm_invisible_border_insets` 算出的窗口外框做 `SetWindowPos` 精确校正，最后 readback-checked 置顶；若窗口原本已是 `WS_EX_TOPMOST`，放置前先临时降为 `HWND_NOTOPMOST`，避免 1–16px 边距校正暴露成第二次可见移位。
    - 新增 `suspend_window_animations()` / `WindowAnimationGuard`（`parking_lot::Mutex` 串行 + RAII）：在挂载/还原动画相关窗口的极短时间窗内 `SystemParametersInfoW(SPI_SETANIMATION, iMinAnimate=0)` 暂停系统最小化/最大化动画，guard drop 时恢复用户原值（不写注册表、不持久化）；`restore_real_window_snapshot` 对 `was_iconic||was_zoomed` 的旧主窗还原同样加 guard，避免旧窗再最小化/最大化动画盖过新帧。
    - 修复后候选包：`dist\MacDesk-1.8.6-stage-live-fix6`（先只做 SetWindowPlacement）、`fix7`（加动画暂停守卫）、`fix8`（再加 topmost 降级保护）。`fix8` macdesk.exe SHA-256 `36680A3C9922566A8B048728E447A0609BC964A1DECAF7AA8890A62D9A01B4FF`；切换脚本已指向 fix8。
    - 证据：60fps ddagrab 录屏（`target\probe\run4.mp4` fix5、`run5.mp4` fix6、`run6.mp4` fix6 minimized Discord、`run7.mp4` fix7 minimized Discord）逐帧对比：fix5/6 切 Chrome 时可见整屏 Chrome 幽灵（run4 f180–190）；fix6 切 Discord 最小化时可见 Discord 先出现在旧还原矩形（run6 f56）；fix7 切 Discord 时新窗直接出现在主窗矩形（run7 f57），不再有旧位置动画。附加采样（`run8.csv`）在受污染 topmost 初态下测到 `SetWindowPlacement` 原始矩形 33→24 的可见 9px 修正，促成 fix8 的 topmost 降级保护。
    - 验证：新增/通过单测 `stage_mounts_a_maximized_window_directly_into_the_target_without_staying_zoomed`、`window_animation_guard_restores_the_user_preference`，原有 `stage_mount_restores_a_minimized_window_instead_of_trusting_the_cached_slot` 通过；全仓 `cargo test --workspace` 0 失败（app 211 passed/12 ignored、core 43、gfx 8、guard 1、win32 121 passed/6 ignored；日志 `target\probe\cargo-test-full.log`）。fix7 实机窗口采样确认 Discord 最小化挂载后 rect 一步为 24,216,3208,2141、top=True；fix8 的实机复测被用户同时操作/关闭设置窗打断，未完成最终录像验收。未 commit/push。
    - 未闭环/残余：fix7 录屏在 Discord 切换后约 250ms 出现 1 帧主窗区只剩 Stage 卡片底色（`run7_frames/f0071.jpg`，前后帧正常），原因可能是 DWM 刷新或桌面复制抓帧瞬时缺层，需在 fix8 实机稳态下确认；切到 Explorer 等普通窗口时新主窗起初 1–2 帧黑色未绘制区是被挂载窗口自身 resize 重绘，不是位置移位；测试期间曾多次强杀处于 Stage 打开状态的 MacDesk，导致 Chrome/Discord 遗留 topmost/最大化状态，已用 `target\probe\cleanup-state.ps1` 降回 NOTOPMOST 并最小化 Discord，用户配置 `startAsAdmin` 等未改。

101. 用户 09:48 反馈三项：① 聚焦模式下文件管理器从主窗退回侧栏小窗时重绘尺寸、明显闪动和大黑边；② Discord 开发版的应用行为逻辑应与正式版一致；③ Discord 开发版窗口渲染顺序在 Dock 上方造成遮挡。逐项实测与修复：
    - **① DWM 缩略图沿用旧主窗几何**：Focus 模板/槽位未重排；`render` 先 `sync_slots_ex`，`commit_composition` 后才 `flush_deferred_releases` 恢复旧 hero。提交帧给旧 hero 的侧栏卡绑定时源窗还是主窗尺寸，`DwmThumbManager` 缓存了 hero 尺寸的 `rcSource`（日志 `09:45:06.163`：Explorer `d0eb6` 源 `3166x1916`、`rcSource=(9,39,3157,1868)`；释放后 `06.578` 才变为 `1782x990`），旧 `rcSource` 落到恢复后更小的源窗上只剩左上区域，形成约 0.2–0.4s 黑边后再跳到铺满；既有 `run8.mp4` 逐帧可见卡片内容只占左上约 56%×51%（219ms）。修复：`DwmThumbManager` 新增定向 `invalidate_source(hwnd)`、`sync_slots_ex` 返回是否全部应用成功；`StageWallView` 保存最近渲染的 `last_thumb_slots`，`flush_deferred_releases` 恢复完成后立即对被释放源定向失效并重新 `sync_slots_ex`，随后仅做 16/32/64ms 的有界 DWM-only 重试，再以原 140/240ms settle render 兜底，不阻塞 UI、不改变 commit→flush 顺序与 Focus 模板。验证：全 workspace 388 项通过；新增隔离测试 `released_hero_thumbnail_rebinds_to_the_restored_source_size` 通过。
    - **② Discord 开发版与正式版行为统一**：代码未给开发版单独业务规则，而是各识别名单只写 `discord.exe`，导致 `DiscordDevelopment.exe` 被归为普通应用，托盘聊天唤醒走 `Other` 而非原生托盘点击、Stage 顶栏不显示后台唤醒图标、Stage 分类落到 `App`、Dock 实验性动态预览白名单遗漏。修复：`stage_model` 的 `CHAT_EXES`、`window_preview::supports_live_minimized_preview`、`windows::tray_chat_group_for_exe_path` / `stage_tray_wake_chat` / `stage_tray_wake_rank` 补齐 `discorddevelopment`（并同时纳入 `discordptb` / `discordcanary`），`friendly_app_name` 显示名统一为 Discord / Discord Development 等；保留各渠道独立组键和独立托盘 pin（`exe:discord` / `exe:discorddevelopment`），不合并可能导致两个客户端同时运行时丢图标/触发配置迁移。新增对应单测覆盖分类、顶栏图标、托盘组键与动态预览支持。
    - **③ Discord 开发版残留 `WS_EX_TOPMOST`**：只读探测发现开发版主窗 `0x10C00`（pid 13976）处于隐藏态却带 `WS_EX_TOPMOST`；来源是此前测试强杀 MacDesk 后遗留，旧 `cleanup-state.ps1` 只匹配 Chrome/Mozilla/Cabinet 类，未覆盖 `Zed::Window`。旧 `focus_window_inner` 对已 topmost 窗口只做 `HWND_TOP` 保持 topmost，Dock 也只在首次显示时置顶，导致显示后压在 Dock 上方。修复（`windows.rs`）：聚焦前清除隐藏/最小化窗口上的残留 topmost；`focus_window_inner` 为自身 240ms 内的瞬时置顶登记标记，`snapshot_real_window` 不再把隐藏/最小化或瞬时置顶固化为 `was_topmost`，`restore_real_window_snapshot` 也只在真正可见、非最小化且原本 topmost 时恢复 TOPMOST；已手动将当前 `0x10C00` 降为 NOTOPMOST（探测 `top=False` 确认），保留真正可见的置顶应用不变。新增 `stale_hidden_or_transient_topmost_is_not_preserved_by_stage` 单测。
    - 构建与验证：`cargo test --workspace --no-fail-fast` 0 失败（app 212 passed/12 ignored、core 43、gfx 8、guard 1、win32 124 passed/7 ignored）；`cargo build --release --workspace` 成功；新候选包 `dist\MacDesk-1.8.6-stage-focus-dc-fix`，`macdesk.exe` SHA-256 `23A0EDB717A7A26835C7B910578D2FE48B84B871AB1F70FE31BFC60D179395AF`；隔离 smoke 退出 0（`SMOKE_OK elapsed=6.03s`）；切换脚本已指向新包并在停止旧实例前先关闭台前，避免旧版被强杀再次遗留 topmost。未 commit/push。当前用户 PID 19844 仍在运行旧 fix8（10:08 仍在副屏使用 Stage），未重启打断；切换后仍需实机确认：Explorer hero→侧栏切换无黑边/跳变、DiscordDevelopment 顶栏/托盘点击/Dock 预览行为及开发版窗口不再遮挡 Dock。

102. 用户要求不盲信 #101 根因、实机取证 + 基线对照解决「Focus 下 Explorer 从主窗退回侧栏小图/黑边/先小后大跳变」；另有用户中途反馈的 Spatial 非真窗卡片画面显示不全。复核与修正结论：
    - **#101 实机反证纠正**：① 新包日志里 `sz` 来自 `entry.geometry.source_size`（`render` 内 `sync_slots_ex` 采的 `DwmQueryThumbnailSourceSize` 缓存），`debug_entry` 字符串在 `render` 里拼好、`main.rs` 在 flush 后才写 logger，所以日志行时间戳虽在 flush 后，`sz` 仍是 commit/恢复前采的值；`10:15:08.085` 实际已是 `1782x990`，1–2s 相邻行间隔是 Explorer 当 hero 的停留时间，不是侧栏停留 2 秒未刷新。② 独立在**新开真实 Explorer 窗口**上实测 `restore_real_window_snapshot` 的 `SetWindowPlacement`：跨进程阻塞约 45–50ms（Explorer 处理 `WM_SIZE` 布局），函数返回后 0ms `DwmQueryThumbnailSourceSize` 就已是 `1782x990`（与 `DWMWA_EXTENDED_FRAME_BOUNDS` 尺寸一致），不存在 DWM 查询值滞后 0.2s。③ 先前 KB/#101 把 `run8.mp4` 说成「Explorer 56%×51%」有误：`run8.csv` 记录的是 `0x10c00`（DiscordDev）和 `0xca0ebe`（Chrome），不是 Explorer。④ **取证工具陷阱（重大纠偏）**：`ffmpeg ddagrab`（Desktop Duplication）抓 Stage 窗口上的 Explorer 缩略图会出现「白底稀疏图标/紫色斜条/错位」的抓层伪影——同一时刻同一屏幕区域，GDI `BitBlt`（`SRCCOPY` 或 `SRCCOPY|CAPTUREBLT`）与 PIL `ImageGrab` 抓到的是完整正常的 Explorer 文件列表，而 ddagrab 同时刻抓到白底碎片。凡评估 Stage 上 DWM 缩略图视觉，必须用 GDI `BitBlt` 逐帧抓屏，不能用 ddagrab。
    - **真正根因与回归引入点**：#99 把旧 hero 物理恢复延后到 `commit_composition()` 之后（`pending_real_releases`→`flush`），同时 `render` 里 `sync_slots_ex` 在 `reconcile_real_windows` 之前执行。于是退回侧栏第一帧提交前就把 Explorer 缩略图以 `fVisible=true` + 按 hero 尺寸 `3166x1916` 算出的 `rcSource` 推给了 DWM（DwmUpdateThumbnailProperties 立即作用于 DWM，不等 DComp commit）；commit 后 `flush` 花约 50ms 把 Explorer 缩回 `1782x990`，DWM 在源缩小后仍用越界的 hero `rcSource` 合成（16 宫格色源实验证实在源缩到 1800x999 后保留 hero `rcSource` 时 DWM 把内容画在左上角约 56%×53%，其余纯黑），等 flush 后补推正确 `rcSource` 黑边帧已上屏，接着「突然铺满」跳变。#101 的 flush 后立即 `sync_slots_ex` 和 16/32/64ms 重试全发生在 50ms 的 `SetWindowPlacement` 返回之后，救不了恢复阻塞期间 DWM 已经合成上屏的黑边小图帧。
    - **最小修复（Option B，删除 #101 事后重推兜底）**：`reconcile_real_windows` 保留 #98「先挂载 desired 新真窗盖住 hero 槽位」顺序，对 `to_release` 旧真窗改为当场调用 `restore_real_window_snapshot` 同步恢复（`SetWindowPos(NOTOPMOST)` 后旧窗立即落到全屏 topmost Stage 窗口下方，缩小过程对用户不可见）；`render` 把 `reconcile_real_windows` 放到 `sync_slots_ex` **之前**（每帧只调一次），`flush_deferred_releases` 简化为安全 drain（常规路径 `pending_real_releases` 为空）。删除 #101 的 `last_thumb_slots`、16/32/64ms 重试及本轮中途尝试过又废弃的 `visible` 隐藏方案（实测 `reconcile+restore` 共 105–399ms 隐藏期会换成空底色卡闪烁，经对抗复核否定）。`dwm_thumb.rs` 保留 `invalidate_source` 和 `debug_entry` 新增实时 `livesz` 查询（且 render 诊断 `debug_entry` 只算一次复用于哈希与输出）；`main.rs` 主/副屏 `take_diagnostics()` 都在每轮循环 drain（不再积压非 render 帧诊断）。
    - **Spatial 非真窗显示不全（#97 引入的回归）**：根因不是冷抓而是 Spatial 非真窗非最小化卡片走 `DwmLive` 且 #97 硬编码 `cover: true` 中心裁切（Explorer `1782x990` 在 1.35 卡片里左右各裁约 220px、在 1.0 卡片里各裁约 400px，标签栏/目录树/最小化关闭按钮被裁出界；SIFT 实测缩放 0.9297 与 `1232/1325=0.9298` 吻合）。修复：`stage_live_thumb_cover(layout_mode)` 使 Spatial `cover=false`（恢复 HEAD `b7760e2` 的完整窗口 aspect-fit，留边铺已绘的 `pal.vp_bg` 卡片底色），Focus/Strip 保持 `cover=true`；`src_crop` 自定景框不动。
    - **实机视觉验证（真实桌面 + GDI `BitBlt` 60Hz 逐帧无损原图采集，非提权隔离 harness 驱动真实 `StageWallView`，与真实点击 `CardSelectViewport` 逐行一致的切换语义含清 `uipi_fallback_hwnds`；自开 Explorer/Chrome 测试窗口测完 100% 关闭确认）**：同条件 A/B 中，旧 #101 顺序 18 次退回有 17 次出现 3–4 帧局部小图+暗边随后跳满卡（`edge%` 从 8.44% 掉到 ~2.8%，同位置帧间均差峰值最高 166）。最终代码 32 次 Explorer hero→侧栏切换（共 64 次切换，约 61s）：32/32 次、共 1237 帧 `DwmLive` 侧栏图 `min/median edge%` 全部恒为 `8.43%`、纯黑像素 `0.00%`、异常帧 `0/32`，同位置相邻帧跳变（修正跨间隔采样后）无突跳；64 次切换的 hero header 区域平均亮度稳定 `39.6–40.6`（基线 40.1），`final-hero-header-sheet.png` 可见 header 文字单次干净切换无空条闪动。证据在 `target\probe\e2e-final-clean\`（`final-card-sw*.png`、`final-hero-header-sheet.png`、`gdi-explorer-card-60fps.mp4`、`gdi-meta.csv`），基线对照在 `target\probe\e2e-gdi-legacy\`。测试窗口自开自关，全部 `IsWindow=False` 确认销毁。
    - **测试/构建/GitNexus/包**：`cargo test --workspace --no-fail-fast` 0 失败（app 213/13 ignored、core 43、gfx 8、guard 1、win32 124/8 ignored）；`cargo test -p macdesk-win32 dwm_thumb -- --include-ignored` 8/8 通过（含新 `single_post_restore_sync_binds_restored_rcsource_without_retries` 与 `released_hero_thumbnail_rebinds...`）；非 ignore 新单测 `outgoing_hero_is_physically_restored_in_reconcile_before_flush` 与 `stage_live_thumb_cover_keeps_spatial_previews_complete` 通过；`cargo build --release --workspace` 成功 0 警告。新候选包 `dist\MacDesk-1.8.6-stage-focus-sync-fix`，`macdesk.exe` SHA-256 `139D9F7CA50C2F0BBD740B6F1B265CFFBA909DFB1D584A0143C2EDE08744B1EF`，隔离 `--smoke-test 8` 退出码 0、日志 `SMOKE_OK elapsed=8.03s`；切换脚本 `dist\启动最新版-切换并运行WGC预览.cmd` 的 `TARGET` 已指向该包（未执行切换）。GitNexus `--force --index-only --max-file-size 4096` 重建（6391 nodes / 31863 edges），`detect_changes(scope=all)` 相对 HEAD 整棵未提交树 21 files / 366 symbols / risk critical（含 #81–#101 前序改动）。未 commit/push。用户运行中的高权限实例 PID 48996 未强杀/未重启（非提权 shell 对其 PostMessage 受 UIPI 拦截 `err=5`），其 Explorer `0xd0eb6` 与 DiscordDev `0x10c00` 均验证 `topmost=False` 且窗口健在。
    - **未解决/待用户切换后实机验收**：① 反向（Explorer 从侧栏去当 hero）偶发 1 帧槽位轮换底色帧（32 次中 3 次各 1 帧，约 17ms，在 `peer_to_explorer` 方向），不在本次退回侧栏主症状内，如实保留；② 原最小化/最大化窗口当 hero 再退回时走 `was_iconic/was_zoomed` 恢复分支，未单独做 GDI 逐帧专项验收；③ 新包替换用户 PID 48996 后的真实鼠标点击观感、Chrome/Firefox/抖音/DiscordDev 顶栏托盘与 Dock 避让实测需用户切包确认；④ #97 曾报告的旧 header 横条在 GDI 32 周期中未见异常，但不同机器负载下挂载耗时变长时的观感仍需用户亲测。


103. 用户 12:18 复测 `stage-focus-sync-fix`：空间模式已正常；① 聚焦模式小窗仍显示不全，尤其窗口边框看不到；② 切换到联排模式和联排滚动时闪动明显。实机日志（用户 PID 47176，`%APPDATA%\MacDesk-RS\logs\macdesk-rs.log`）与代码核对：
    - **聚焦小窗不全**：#102 只把 Spatial 的 `stage_live_thumb_cover` 设为 false，Focus 仍为 true。DWM 日志中 Focus 侧栏 `140358` 源 `2094x2007` 落入 `689x532` 卡时 `rcSource` 被中心裁成 2085x1801（纵向裁掉上下约 10%），窗口边框和顶部/底部 chrome 不可见。修复：`stage_live_thumb_cover` 对所有 Stage 布局返回 false，Focus 侧栏与 Spatial 一样完整窗口等比适配，留边填 `pal.vp_bg`，不再裁切；`cover` 仅保留给 Dock 自定景框语义。
    - **联排切换/滚动闪动**：日志显示每推一格滚轮 `scroll_offset += 1`，Strip 会换入 1 个新真窗、把 2 个已挂载真窗横移一列并释放 1 个旧真窗，单帧 `reconcile` 70–154ms；随后因释放时清空 `mount_verified_at` 又在 17–80ms 后触发第二帧 `full=2` 重定位（合计约 200ms）。点击/滚轮还会误置 `needs_z_sync=true`，一次空点击/模式切换触发 `z requested=true` 367.7ms 全局 topmost 扫描/重排。修复：① 联排滚轮/翻页/左右键改为整页步进（3 窗一页，与页指示对齐）；滚轮 70ms 防抖合并，跨 tick 一次性推进，渲染时夹取最大偏移。② Strip 每张真窗卡额外注册一张同目标矩形的 DWM 底图（`cover=false`），真窗恢复/下移后旧 Stage 帧仍有画面，不露空白卡。③ 新增 win32 `prepare_real_window_in_stage` / `promote_prepared_real_window_in_stage`：Strip 新页真窗先在 Stage 下方就位，reconcile 的 topmost 同步排除待抬升窗口；`commit_composition()` 后 `flush_deferred_releases()` 先切新 DWM 底图（`sync_slots_ex` 改为先注册/更新新槽再注销旧槽，避免旧底图先消失）再批量抬升新真窗，抬升失败回退 UIPI/DWM；优先激活的用户点击在抬升后恢复前台。④ PointerDown/Up、滚轮、Page、左右键不再置 `needs_z_sync`，Stage→真窗层级仍靠 reconcile 收尾的 `sync_stage_below_real_windows` 每帧维护；仅布局切换/Tab 保留外部 topmost 检查。⑤ 修复 trust 时间戳：reconcile 全部挂载成功且非拖拽中时刷新 `mount_verified_at`，避免释放后清空造成下一帧全量重定位；独立 250ms 健康检查仍保留。
    - **验证**：新增 `stage_live_previews_show_complete_windows_in_every_layout`、`strip_paging_steps_whole_pages_and_wheel_coalesces_into_one_tick`、`strip_real_windows_are_prepared_below_and_promoted_after_commit`、`strip_page_switch_prepares_new_page_and_restores_old_page_atomically`；全仓 `cargo test --workspace --no-fail-fast` 0 失败（app 216 passed/13 ignored、core 43、gfx 8、guard 1、win32 124 passed/8 ignored）；`cargo build --workspace --release` 成功。候选包 `dist\MacDesk-1.8.6-stage-strip-fix`，`macdesk.exe` SHA-256 `7DD4736F0FB36B621876D8C88D83273F6C7E527DB0F5CB24D10968E402A1F82F`；空测试目录 smoke `--smoke-test 8 --renderer=warp` 退出 0、`SMOKE_OK elapsed=8.00s`；切换脚本 TARGET 已指向该包，未执行切换，未重启用户实例，未 commit/push。
    - **未闭环**：未在真实桌面用 60Hz GDI 逐帧录像验收新包的 Focus 小窗边框和 Strip 切换观感（用户实例仍在旧包 `stage-focus-sync-fix`）；新包需用户切换后确认：Focus 侧栏完整窗口带边框、联排点击模式切换及各页翻页/滚轮切换无空白或错位闪动；真实 DWM 底图在 Chrome/Explorer 上的观感与性能仍需实机观察。

104. 用户 12:42–13:00 反馈四项：① Dock 开着“悬停显示窗口预览”但关闭“最小化窗口动态预览（实验性）”后，最小化窗口的悬浮预览卡显示“窗口在屏幕外，点击恢复到当前屏幕”；② Dock 的“动态预览帧率”应在打开“最小化窗口动态预览（实验性）”后才显示；③ 白名单、未知应用先询问、应用列表、本机字幕接口都应在打开“自动匹配歌词”后才显示；④ 台前驾驶舱里 Chrome 不是真窗时显示“窗口已最小化·点击卡片恢复”，但“台前多窗口动态预览（实验性）”已开启。另用户追问“为什么现在又好了，是不是替换脚本残留导致白修”。
    - **① Dock 最小化卡片误报屏外**：`popovers.rs` 的 `DockPreview` 在 #92 屏外 Chrome 修复中把 `window.minimized || window_is_entirely_offscreen(hwnd)` 一起当作“屏外”，而所有最小化窗口 live rect 都在 (-32000,-32000)，所以一律进入屏外提示、永远到不了缓存帧/DWM 分支。修复：把卡片分支决定提取为纯函数 `dock_preview_card_kind(...)`：只有“非最小化、非原生、非 offscreen-live 且完全屏外”才 `ParkedOffscreen`；最小化窗口在静态/动态预览开启时走 `Thumbnail`（缓存帧或 Chromium DWM 兜底），都关时走 `Placeholder`；普通可见窗走 `DwmThumbnail`。新增单测 `minimized_windows_keep_cached_preview_instead_of_offscreen_notice` 覆盖 7 种组合（含用户场景：minimized=true, entirely_offscreen=true, live=false, static=true → Thumbnail）。
    - **② Dock 帧率行门控**：`SettingsView::dock_live_fps_row_visible()` 仅当 `dock.experimental_live_minimized` 为真；渲染用该函数包裹“动态预览帧率”compact choices，关闭时连点击区一起不生成，关闭再开保留已选 fps。
    - **③ 灵动岛设置门控**：`SettingsView::lyrics_advanced_rows_visible()` 仅当 `island.auto_lyrics` 为真；包裹“按来源应用白名单”、其下的“未知应用先询问”、当前来源允许/拒绝卡、已允许/已拒绝列表、“本机字幕接口”及“复制字幕接口连接信息”整块。自动匹配歌词关闭时这些控件与点击区全部不渲染，子开关的配置值原样保留。新增两个非忽略单测 `dock_live_fps_row_is_gated_by_experimental_live_preview`、`lyrics_whitelist_ask_and_subtitle_api_rows_are_gated_by_auto_lyrics`，并新增并在真实桌面跑过忽略测试 `settings_rows_follow_parent_toggles_in_rendered_ui`（Warp 渲染 SettingsView 后检查 hits：默认无 fps 行、开实验开关才有；autoLyrics 开时 3 个开关/复制/两个列表的 ForgetApp hit 均存在，关闭后全部消失、父开关与无关岛屿行仍在；1 passed）。
    - **④ 台前 Chrome 非真窗占位（两个叠加根因）**：
      (a) **失败一次即永久拉黑**：`sync_auto_live` 原先在 `start_auto` 成功返回时就 `auto_attempted.insert((id,pid))`；随后租约若在 DWM 变 live 前结束（`finished()`、被 `live_remaining` 清掉、DWM 注册失败等），该窗口在本次台前会话内再也不会被尝试。实机日志：12:42:11.587 `auto_live=[2090e68,ca0ebe]`，12:42:11.860 `auto_live=[]`、`2090e68/ca0ebe/28a0984/900ec0` 全 `MinimizedFrame`，`auto_retry_attempt=None`（被拉黑后连重试都不再排）；12:43:56 重开台前，Chrome `ca0ebe` 再次 `LivePending→MinimizedFrame`。修复：新增 `auto_failures: HashMap<(hwnd,pid),(count,next_retry)>` 与纯策略 `auto_lease_failure_policy`（第 1 次失败等 400ms、第 2 次 800ms 重试、第 3 次才 `GiveUp` 进 `auto_attempted`）；launch 成功不再写 `auto_attempted`；租约结束未 live 时按策略记录；退避中保持 `waiting` 让既有 50→1600ms tick 唤醒；窗口成为真窗、用户点击卡片/最小化卡片、关闭/重开台前、布局策略变化都清除该窗口的失败/拉黑状态。新增单测 `failed_auto_live_leases_retry_with_backoff_then_give_up`。
      (b) **跨屏最小化窗口被本驾驶舱覆盖不到**：`covered_source` 要求临时还原位置必须被台前窗口盖住，否则会暴露在桌面。用户主屏驾驶舱单独打开时会列出副屏窗口（`filter_to_monitor=false`），Chrome `ca0ebe` 的恢复矩形在副屏 (-2136,-9,-24,2007 物理)，主屏驾驶舱 (3840×2160, 0,0) 盖不到 → 租约必然失败/结束，即使重试也不会成功。日志佐证：12:42–12:45 Chrome 最小化在副屏时主屏 render 为 `ca0ebe:MinimizedFrame`；12:47–12:50 副屏驾驶舱里同窗口为 `ca0ebe:DwmLive`；12:52–12:58 主屏 render 变成 `ca0ebe:DwmLive` 且 `auto_live=[]`（此时 Chrome 已不是最小化、是可见普通窗，直接 DWM 缩略图即可），实测当前 `ca0ebe iconic=False`——这就是用户看到“现在又好了”的原因，不是脚本残留旧 exe（正在运行的 PID 26192 启动于 12:35:02，boot 日志 exe=dist\MacDesk-1.8.6-stage-strip-fix\macdesk.exe，哈希与包 build-info 一致，且只有一个 macdesk 进程）。
      修复：新增隐藏原位抓帧兜底（复用 Dock 已验证的 `begin_offscreen_preview`/`WgcWindowCapture` 链路）：worker 抽出 `spawn_hidden_live(stage_owned,...)`，新增 `WorkerCommand::StartStageHiddenLive/StopStageHiddenLive`、`WorkerEvent::StageHiddenLiveFrame/StageHiddenLiveEnded`，Stage 模式用 `stage_wall.experimental_live_previews` 门控、10fps、不写 Dock 预览缓存；worker 的 `stage_hidden_live` 线程表独立于 `dock_live`，Shutdown/UpdateConfig 关闭时停止。`StageWallView` 在 `automatic`（非 Strip）且非真窗的最小化 Chromium/Electron 卡片满足“本驾驶舱 monitor rect 不包含其 restore rect，或 DWM 租约已 GiveUp”时记入 `hidden_live_wanted`，卡片显示隐藏抓帧位图或“正在恢复实时预览…”；`sync_auto_live` 跳过本驾驶舱盖不到的窗口（不浪费租约、不计失败），`live_expected` 同样要求被本屏覆盖；隐藏抓帧来源快照变成非最小化时以 `offscreen_preview_active` 继续认定最小化态。`main.rs` 新增 `StageHiddenLiveState` 与 `reconcile_stage_hidden_live`，在每次 Stage render 前（先同步 `restore_offscreen_preview` 再发 Stop，防止将 alpha-0 窗口当 hero 挂载）和 render 后（按新卡片布局启动/停止抓帧）各调一次；`StageHiddenLiveFrame` 做 `gpu.create_preview_bitmap` 后喂给 `receive_hidden_live_frame`（只接受活动租约的 pid）；`Ended` 清位图并按 400/800/1600/15000ms 退避；`StageWallView` render 对将成真窗的 id 也主动 `restore_offscreen_preview`，覆盖无 pending 的布局切换。新增并在真实桌面跑过忽略测试 `minimized_chrome_outside_the_cockpit_monitor_uses_hidden_live_frames`（1920×1080 驾驶舱 + 最小化 fixture 位于 2600,120 → `auto_live` 空、`hidden_live_wanted` 含该窗口、render 不触碰源窗、收帧/清帧/关实验开关后 wanted 清空；1 passed）。
    - **切换脚本核对与加固**：现有 cmd 原本未校验“旧实例是否确实退出”；本次改写 `dist\启动最新版-切换并运行WGC预览.cmd`：先 close-stage.ps1，再 CloseMainWindow 并最多等 3s，再 Stop-Process -Force，再等 900ms 检查剩余 macdesk 进程，若仍有残留则报错且**不启动**；启动后 3s 打印 running pid/started 与日志最后一条 `[boot]` exe 路径，便于核对实际运行的包。注意 12:35 的旧脚本已正确启动 `stage-strip-fix`（boot 日志与进程数均证实），本次问题不是旧 exe 残留。
    - **验证/包**：`cargo test --workspace --no-fail-fast` 0 失败（app 220 passed/15 ignored、core 43、gfx 8、guard 1、win32 124 passed/8 ignored、集成 2 ignored）；`cargo build --workspace --release` 成功 0 warning；新包 `dist\MacDesk-1.8.6-ui-gates-stage-hidden-live`，`macdesk.exe` SHA-256 `4D3365B86293E5223786BE7959D1F0F9E42A606CB464CD1839B9822F7DDBE519`（与 target\release 一致且新于全部修改源码）；隔离 smoke `--smoke-test 8 --renderer=warp --test-data-dir target\probe\smoke-ui-gates-stage-hidden-live` exit 0、`SMOKE_OK elapsed=8.04s`、正常退出，读回配置 autoLyrics=true、subtitleApi.enabled=false、dock.experimentalLiveMinimized=false、stageWall.experimentalLivePreviews=false 未被改动；切换脚本 TARGET 已指向新包但未执行，用户实例 PID 26192 未重启、未 commit/push。
    - **未闭环**：真实 Chrome 最小化在副屏且只开主屏驾驶舱时的新隐藏抓帧视觉/帧率、点击卡片从隐藏抓帧切真窗、Dock 与台前同时使用同一 Chrome 的边界、以及 ①②③ 在实际设置窗口的观感均待用户切换新包后确认；若复现实测请查看 `%APPDATA%\MacDesk-RS\logs\macdesk-rs.log` 的 `[stage-diag]`（新状态标签 `HiddenLive`）与 `[preview] 启动台前隐藏动态抓帧` 行。

105. 用户追问“官方 Dock 最小化预览是怎么做的、是不是错误回退丢了”，随后要求把「最小化窗口截图预览」与「最小化窗口动态预览（实验性）」设为互斥项、默认不开启实验性动态预览（2026-12-24 13:12–13:32）。
    - **官方对照**：`upstream/main`（`e96e7ed`，v1.8.6 发布提交）与 tag `v1.8.3`（`219c5ba`）都是两个独立开关：`悬停实时预览`（我们改名为「悬停显示窗口预览」）只控制 Dock 悬停是否弹预览卡；`最小化窗口截图预览`（`dock.minimizedPreview`，官方默认 **true**）才控制最小化窗口显示最后一帧；官方 `ShowDockPreview` 只在 `dock.minimized_preview` 为真时发 `RequestWindowPreview`，worker 静态抓帧也同一门控；`popovers.rs` 的 `if !native_only && cfg.dock.minimized_preview { 缓存帧或占位 } else { “窗口已最小化 · 点击恢复” }`。官方 v1.8.3 无帧时显示“正在准备最小化前预览…”，v1.8.6 改为“窗口已最小化，点击恢复”+ Chromium DWM 兜底。没有“只开悬停预览就自动显示最后一帧”的官方逻辑；#86 回退到 v1.8.3 时该条件与官方逐行一致，未丢官方代码。用户当时两类都关（`dockShowPreview=true / dockMinimizedPreview=false / dockExperimentalLiveMinimized=false`），因此只显示占位。
    - **互斥模式改造**：`DockConfig` 新增 `normalize_preview_modes()`（实验性开→静态截图关；实验性关→静态截图开，即默认静态开、实验性关）与 `toggle_preview_mode(live)`（切换任一项时另一项取反，保证永远恰好一项开启；关掉当前项会自动切到另一项）。`ConfigStore::load_from` 在 Dock 归一化处调用 `normalize_preview_modes()`：旧配置两类都关会升级为静态模式，两类都开则动态模式生效。`SettingsView::apply_toggle` 的 `dock.minimizedPreview` / `dock.experimentalLiveMinimized` 改调 `toggle_preview_mode`；设置页说明改为“与动态预览二选一，开启本项会关闭动态预览/截图预览”。README 同步说明互斥规则。`dock_live_fps_row_visible` 仍只看 `experimental_live_minimized`，所以静态模式下不显示帧率行，动态模式下才显示。
    - **测试**：`macdesk-core` 新增 `minimized_preview_modes_are_mutually_exclusive_with_static_default`（默认值、旧配置归一化、来回切换、序列化、`ConfigStore::load_from` 两类旧配置读入）；更新 `dock_live_minimized_preview_is_opt_in_and_round_trips`（开动态→静态关；关动态→静态开；切静态→动态反向；legacy 读回断言；持久化断言改为静态 false）；更新 `dock_live_fps_row_is_gated_by_experimental_live_preview` 与真实桌面渲染测试 `settings_rows_follow_parent_toggles_in_rendered_ui`（先 apply_toggle 开动态再检查 fps 行存在，切回静态后 fps 行消失）。全仓 `cargo test --workspace --no-fail-fast` 0 失败（app 220 passed/15 ignored、core 44 passed、gfx 8、guard 1、win32 124 passed/8 ignored），渲染 ignore 测试单独跑过 1 passed；`cargo build --workspace --release` 成功 0 warning。
    - **包与验证**：新包 `dist\MacDesk-1.8.6-ui-gates-dock-modes`，`macdesk.exe` SHA-256 `F9F75B1B5031D5D9EE985201C89C1DB678735F47E881A2D2757D191DE55DEF03`（与 target\release 一致且晚于所有修改源码）；隔离 smoke `--smoke-test 8 --renderer=warp --test-data-dir target\probe\smoke-ui-gates-dock-modes` exit 0、`SMOKE_OK elapsed=8.00s`，读回配置 `minimizedPreview=True / experimentalLiveMinimized=False / showPreview=True`。切换脚本 TARGET 已改为新包（保留旧实例残留校验与启动后 boot 路径打印），未执行；用户实例 PID 47356 未重启，未 commit/push。
    - **未闭环/注意**：用户旧配置文件里仍是 `minimizedPreview=false / experimentalLiveMinimized=false`，新包启动时会在内存归一化为静态截图模式（文件在下一次保存时写回），需切换新包并重启后生效。互斥后，开启实验性动态预览会关闭静态截图，因此不支持动态预览的非 Chromium 最小化窗口在该模式下只能显示占位；若要两者都关只能关闭「悬停显示窗口预览」。

## 2026-12-28 性能与稳定性复核

以下记录检查时的七项问题，修复与复测见本节末尾。核对了本地 `4d8d02c` 和远端 `f7c2d6a`，行号以远端为准。隔离测试复用了相关 Rust 函数或分支，外部输入由测试提供。未接管桌面、替换安装包或访问在线壁纸服务。

106. **更新重启会阻塞主线程，且检查不到新版初始化失败。** `main.rs:801–819, 949–976, 6088–6126`。旧进程持有单实例锁，在界面线程轮询子进程 12 秒。新版要先拿到同一把锁才能加载配置。使用独立命名锁和两个测试进程，旧进程等待 12025 毫秒后未发现失败，子进程等了 12050 毫秒才拿到锁，随后按测试设定退出，退出码为 7。
    - 建议由独立进程负责交接和回滚。旧版完成桌面恢复后退出，新版完成初始化和首帧显示后报告就绪。验收要覆盖正常交接、取得锁后启动失败、超时和回滚失败，检查界面响应及实际运行版本。

107. **快速重复悬停可能漏停 Dock 动态预览。** `main.rs:496–559, 2581–2587`，`worker.rs:192–204, 2519–2549`。启用实验性动态预览，模拟同一最小化窗口的两次进入和离开。第一轮结束事件若在第二轮启动后才到，界面按窗口句柄移除了第二轮记录。正常顺序产生两次启动、两次停止，迟到顺序产生两次启动、一次停止。实窗是否持续隐藏仍需验证。
    - 每轮请求分配独立编号，启动、帧、结束和停止都核对编号。验收时打乱事件顺序，确认离开后无活动抓帧任务，窗口已恢复到原先的最小化状态。

108. **慢截图的 3 秒退避可被正常输入提前取消。** `worker.rs:503–533, 576–630, 4295–4308`。模拟截图耗时为 200 或 250 毫秒、输入空闲时间持续低于 5 秒时，虽然下次计划时间为 3 秒后，调度器在 350 毫秒唤醒时就再次截图。原因是慢截图和用户空闲共用 `idle`。现有测试把慢截图后的提前采样当作恢复输入。
    - 分开记录输入空闲状态和慢截图冷却期限。验收要分别覆盖持续输入、真实空闲后恢复输入、切换前台窗口三种情况，确保同一窗口在持续输入时仍遵守冷却期限。

109. **停止动态预览会拖住共用命令线程。** `worker.rs:206–261, 2541–2549, 2574–2582`，`window_preview.rs:392–395, 827–839`。停止操作同步等待抓帧线程退出。模拟取帧等待 550 毫秒且无新帧，停止命令等待了 548 毫秒。真实路径还可能继续调用 `PrintWindow`，后续保存配置、托盘操作等命令需要排队。
    - 让等待支持取消，在回退抓帧前复查停止信号，交由专用任务回收线程并确认窗口恢复。同一窗口的新任务要等旧任务释放租约。验收时在无新帧期间停止预览并立即发出其他命令，确认其无需等待抓帧结束。

110. **动态预览逐帧排队，界面休眠时缺少主动唤醒。** `worker.rs:192–198, 243–252, 1380–1382, 1426–1438`，`main.rs:2566–2618, 6992–6998`。动态帧和结束事件直接进入无界队列，没有调用现成的界面唤醒函数。按每秒 20 帧、每帧 480 × 320 像素模拟，约一秒不消费时积压 20 帧，像素共 12288000 字节。这是模拟积压量，实际占用取决于画面尺寸与界面唤醒频率。
    - 每个活动预览只保存最新帧，首次有待处理帧时合并唤醒界面。结束事件单独可靠投递。验收时保持鼠标不动并暂停消费一秒，确认恢复后立即显示最新帧，每路至多保留一帧待处理画面。

111. **壁纸缩略图会重复下载，失败后重新打开页面也可能不重试。** `worker.rs:819–879, 1685–1767`，`winhttp.rs:124–140`。在线目录发布后，首张图仍在下载时重新进入壁纸页，目录线程和缩略图队列会请求同一个缓存路径，临时文件名也相同。模拟两路都失败后，已处理集合仍有一个键，再次进入时新增任务为零。
    - 两条入口共用按缓存路径去重的队列，区分下载中、成功和失败。失败释放占位并设置重试间隔。验收时反复切换页面，每个路径同时只下载一次，模拟断网后恢复应能补图。

112. **副屏单独开启悬停预览时，动态抓帧仍受主屏开关限制。** `config.rs:349–363`，`dock.rs:1040–1058`，`main.rs:505–517, 5972, 6182–6192`。复用 `for_secondary` 和 `reconcile_dock_live_previews`，在动态模式下测试主屏开关与副屏继承、关、开共六种组合。仅主屏关闭、副屏明确开启时不一致。副屏允许悬停，但动态抓帧只读主屏开关，未发出启动命令。未做双屏实测。
    - 根据面板来源屏幕读取生效配置。验收时分别覆盖副屏继承、独立开启和独立关闭。静态缓存还供多窗口点击和台前使用，调整后台采样频率时需保留这两种用途。

### 修复与复测

- 106 联调时，`run` 改为返回可选交接任务后，Shell 批处理子进程仍直接返回空结果，导致编译失败。该分支应完成原任务后退出，无需启动更新交接。
- 隔离验收中，`guard_clears_hidden_style_when_hidden_target_took_foreground` 获取前台窗口返回空句柄，未到达接管逻辑。该项需要单独在可获前台焦点的桌面验证。
- 隔离验收中，`reflow_lifecycle` 在 `stage_wall.rs:8095` 仍期待预览会改变窗口尺寸。与第 94 项记录一致，当前程序禁用了自动改尺寸，须保留这项保护。
  - 校正尺寸断言后，固定渲染四次的测试代码没有执行 `tick`，有时租约已创建而 DWM 尚未就绪。改用同组多窗口用例的有界等待流程，逐一验证原尺寸、实际最小化状态和活动预览。
- 106 边界复核发现，首帧时标记文件若暂时被占用，单次确认无法生效。另一个场景是新版首次带入可选文件，上一版没有同名文件可覆盖，需防止回滚后留用新版的 DLL。
- 108、109 边界复核发现，旧窗口的延迟最小化事件可能推迟新前台窗口的采样。若连续回退到 `PrintWindow`，每帧新建线程也会增加开销。
- 验证结果（2026-12-28）：常规测试 `cargo test --locked --workspace --lib --bins --no-fail-fast` 472 通过、26 忽略、0 失败（app 238、core 50、gfx 8、guard 3、preview-lease 21、win32 152）；更新模块 19 项测试通过，其中两个独立进程用例覆盖正常交接、取得锁后失败、超时、回滚和重新启动。隔离桌面实窗测试通过：`rapid_hover_restores_minimized_window_before_next_capture`、`multi_live_preview_lifecycle`、`reflow_lifecycle`、`stage_preview_lifecycle`、`minimized_chrome_outside_the_cockpit_monitor_uses_hidden_live_frames`、`minimized_focus_aspect_reads_restore_placement_not_parked_rect`、`island_live_render_sequence`、`reflow_controls`、`isolated_appearance_editor`、`gallery_and_scaled_widget_frames`、`stage_reflow::maximized_reflow_and_user_takeover`，以及此前同批的 `hover_sweep_and_gap_hits`、`fullscreen_exit_restores_mouse_with_secondary_stage`、`settings_rows_follow_parent_toggles_in_rendered_ui`、`invalidate_re_measures_resized_source_geometry`、`released_hero_thumbnail_rebinds_to_the_restored_source_size`、`single_post_restore_sync_binds_restored_rcsource_without_retries`。`minimized_last_frames_end_to_end` 和 `wechat_shell_flash_fixture` 依赖外部夹具环境变量（`MACDESK_PREVIEW_FIXTURES` / `MACDESK_EXPECT_CHAT`），本轮未单独运行。`guard_clears_hidden_style_when_hidden_target_took_foreground` 已单独在可获前台焦点的桌面跑通。
- 包与验证：`dist\MacDesk-1.8.8-x64-7fix-preview.zip` 内 4 个文件与构建产物逐字节一致（`macdesk.exe` SHA-256 `2af05e99d6e663dc9d77f84215829ca605326c7808169cbf4b8250d29db4d9c7`）。`portable_swap_check` 模拟升级验证了旧版备份、新版替换、待确认标记和本地 `config.json` 保留；隔离桌面启动最终包 `--smoke-test 5 --renderer=warp` exit 0、`SMOKE_OK`，测试模式不会确认真实更新（标记、备份和本地配置保持不变）。WARP 包启动与 Dock 基准通过。
- 未闭环/注意：未做双屏实测、长时间运行和真实运行实例的端到端升级；日常安装目录和当前运行的 `macdesk.exe` 未替换、未重启。修改已提交并推送到分支 `fix/preview-update-stability`（`da527e4`），未直接推送 `main`。

## 2026-12-28 资源管理器拖放与提权启动

113. **从资源管理器拖文件/文件夹到微信或 agent 终端无反应，只能复制粘贴。** 本机实测 `explorer.exe` 为 Medium（0x2000），`macdesk.exe`、`Weixin.exe` 及 `herdr-core` 派生的 `OpenConsole`/`pwsh` 终端均为 High（0x3000）。Windows UIPI 阻止从低完整性进程向高完整性窗口拖放；MacDesk 以管理员身份运行（默认 `start_as_admin=true`）时通过 `ShellExecuteExW` 启动的应用会继承 High。微信本身是否接受文件夹拖入仍取决于微信，需单独实测。
    - 修复：MacDesk 提权时，普通 Shell 启动目标改由隐藏子进程 `--standard-shell` 用桌面外壳（`explorer.exe`）的 Medium 令牌执行 `ShellExecuteExW` 并回传 PID，失败时回退原提权启动路径；打包应用仍走原激活接口。另对 `accept_drops` 窗口放行 `WM_DROPFILES` 与 `WM_COPYGLOBALDATA`，使管理员模式下的灵动岛暂存架仍可接收资源管理器拖入。
    - 复测：新增启动参数编码/显示器参数/外壳令牌复制测试，`macdesk-win32` launch 测试 8 项通过；`macdesk.exe --standard-shell` 子进程用 `cmd.exe /c exit 0` 验证返回 PID；全仓常规测试 474 通过、26 忽略、0 失败。当前会话为 Medium，无法自行启动 High 进程，提权启动到 Medium 的真实路径和从资源管理器拖入高权限微信/终端需重启相关应用后用新包实测。
    - 包：`dist\MacDesk-1.8.8-x64-7fix-drag-preview.zip`，`macdesk.exe` SHA-256 `ab15f31a8213697f6405970e32b12606a223913ccf7ea249e37e699963df89b9`；隔离桌面 `--smoke-test 5 --renderer=warp` 退出码 0、`SMOKE_OK`。

## 2026-12-29 设置界面视觉与动效

设置界面不是 WebView/egui/iced，而是项目自带的 Rust + Direct2D/DirectWrite/DirectComposition 画布（`macdesk-gfx`）即时绘制。本次在不改动控件布局与命中区域的前提下重做了视觉与动效：

- 侧栏选中项改为随标签切换滑动的高亮胶囊 + 渐隐悬停；13 个标签图标改为矢量绘制（替代字母占位），页头使用同款大图标与柔光。
- 分段选项统一为分段轨道 + 滑动选中胶囊 + 悬停胶囊（`draw_segmented_control`），覆盖表单、页头 Dock/主副屏切换和每屏帧率行。
- 开关（`draw_mac_switch_anim`）旋钮滑动/轨道颜色插值/悬停放大，滑块（`draw_mac_slider_anim`）数值平滑、悬停光晕与拖拽放大；所有开关/滑块接入 `SettingsMotion` 状态并在主循环 `settings.tick()` 驱动重绘。
- 切换标签/打开设置时内容区滑入淡入（D2D 图层透明度 + 位移），滚轮改为平滑滚动，搜索框聚焦有光晕过渡，工作区加入缓慢漂移的柔光。
- 卡片改为纵向渐变与高光描边，窗口按钮/仓库卡片悬停颜色平滑过渡。
- 验证：`cargo test --locked --workspace --lib --bins --no-fail-fast` 475 通过、26 忽略、0 失败（app 239、core 50、gfx 8、guard 3、preview-lease 21、win32 154）；新增 `settings_motion_interpolates_and_settles`；隔离桌面 `settings_rows_follow_parent_toggles_in_rendered_ui`、`reflow_controls` 通过；隔离桌面启动 release 版并截取深/浅色设置页确认渲染正常。
- 包：`dist\MacDesk-1.8.8-x64-7fix-drag-ui-preview.zip`（包含拖放修复与设置界面改动），`macdesk.exe` SHA-256 `456ad4af851b4c54190180945d0c566869baa778a0678729b5746c4cfa5ed9cb`。未提交。

## 2026-12-29 设置窗口整体重排

114. **原生设置页面布局不统一，窄窗口中部分控件拥挤。** 用户要求重写整体界面，保留 Rust 原生渲染。首轮隔离桌面检查全部 13 页发现：程序坞三列开关、顶栏双列开关仍沿用紧密布局；快捷键标题重复；壁纸目录为空时缺少空状态；侧栏折叠动画中的完整点击区域可能超出可见裁剪部分。先登记，再集中修复并复验桌面和最小支持窗口尺寸。
    - 本轮全仓测试另遇到已有的 `guard_clears_hidden_style_when_hidden_target_took_foreground` 夹具前置条件失败，`GetForegroundWindow` 返回空句柄；隔离桌面单线程复测同样未能取得前台焦点。未改动预览租约模块，不将该项报告为通过。
    - 已修复：13 页共用无分割线的整块表单、统一 14px 以上字号与靛蓝控件；搜索移至折叠侧栏，内容动画不再带动搜索/窗口按钮；新增桌面方案示意、日志与运行指标大数字，移除逐行卡片、装饰光晕、重复标题和说明段落。程序坞/顶栏开关改为单列，长选项按可用宽度上下排布；侧栏点击区域与折叠动画裁剪同步；空壁纸目录显示明确空状态；滚动条按实际内容高度计算。
    - 验证：设置常规专项 11 项通过；隔离桌面实窗专项 4 项通过（含新增 `redesigned_pages_keep_navigation_and_controls_reachable`），覆盖 13 页、深浅主题、920×680 与 1440×960、滚动范围、搜索跳转、开关点击与保存、折叠中的命中区域。Release 截图检查覆盖 1120×800 深浅色及 920×680 浅色。全仓常规结果 474 通过、27 忽略、1 项上述前台焦点夹具失败。
    - 交付：`dist\MacDesk-1.8.8-settings-redesign.zip`，内含 5 个文件，逐个回读 ZIP 条目与源文件 SHA-256 一致；`macdesk.exe` SHA-256 `c6aa6203e654258ff74f78b5a513ce38e81e7100cdde8442b567deb1d853a58c`。打包后隔离桌面 `--smoke-test 5 --settings --renderer=warp` 退出码 0。附 `查看新版设置.cmd` 使用隔离配置启动 4 分钟预览。未提交或推送。
    - 密度反馈：用户反馈新版过于宽松。复核发现普通行步长 80px、分组标题总占高 70px、首页方案示意高 192px，页头还统一预留了二级导航高度。按原任务继续收紧这些区域，保留正常字号和交互尺寸，随后复验首屏与点击区域。
    - 密度调整完成：普通行步长收至 54px，分组标题总占高 44px，首页方案示意高 128px，侧栏收至 220px；仅有二级导航的页面预留对应高度，其余页面的设置内容上移 48px；快捷键行与长选项同步收紧。设置常规专项 11 项与隔离实窗 4 项通过，深浅色和 920×680 截图复验通过。`dist\MacDesk-1.8.8-settings-compact.zip` 逐文件哈希校验通过，最终包隔离启动 `SMOKE_OK`。未提交或推送。
    - 用户随后反馈浅色版过白：仅调整设置窗口的浅色调色板，背景改为 `#E9EDF3`、内容面板 `#F3F5F8`、控件底色 `#E3E8F0`；保留紧凑布局、文字与主色对比，深色主题不变。
    - 柔和浅色版：Release 构建、首页及程序坞实窗截图检查通过，最终包隔离启动 `SMOKE_OK`；`dist\MacDesk-1.8.8-settings-soft.zip` 内 5 个文件逐个 SHA-256 校验通过。截图 `dist\settings-soft-light.png`，预览使用独立配置。未提交或推送。

## 2026-12-29 导入用户提供的设置源码

- 来源：用户提供 `C:\Users\Administrator\Downloads\MacDesk-Settings-Only.zip`，基于 `f7c2d6a`。用包内 `settings.rs`、`settings/skin.rs` 和 5 张 `assets/prefs` 图片替换此前设置设计；配置滑块、开关、选项处理函数经比对与当前版本一致，未修改用户设计。
- 接入：应用包内 Canvas 圆角裁图和 WIC 图片解码补丁；手工合入设置预览的目录/图标/时钟刷新和关闭后的缓存释放；移除旧设置动效调度调用。当前仓库其余预览、更新、拖放改动保留。
- 回归：全仓常规 475 通过、27 忽略、1 项明确跳过（此前无法取得前台焦点的 `guard_clears_hidden_style_when_hidden_target_took_foreground`），0 失败。4 项隔离实窗专项通过，包含全 13 页、深浅主题、860×640 与 1440×960、搜索与保存、滚动范围、5 张图片真实解码及缓存释放。
- 交付验证：设置生产代码经文本比对与上传版本一致，皮肤和 5 张图片 SHA-256 逐字节一致；Release 实窗截图检查通过（1100×790 浅/深色、860×640 窄窗口）。`dist\MacDesk-1.8.8-settings-imported.zip` 内 5 个文件与源产物逐个哈希一致，最终包隔离启动 `SMOKE_OK`，`macdesk.exe` SHA-256 `7a56dcfe3bdd71a5f5909e30b96a7b1ff7a4568caa917496ced5f88d0010ada9`。未提交或推送。

## 2026-12-29 小组件重写检查

115. **组件库大号预览与真实桌面尺寸比例不同。** 桌面大号为 340×320，旧组件库直接以 294×212 绘制，日历、待办等布局与添加后不一致。应按真实逻辑尺寸绘制，再等比例缩放预览。
116. **组件库未适配紧凑工作区。** 固定 660×468，更新屏幕信息只居中，不按工作区约束大小，缩放或工作区不足时可能遮住底部操作。
117. **添加组件超过可见槽位上限仍显示添加成功。** 桌面最多创建 16 个槽位，添加入口持续追加配置，超出后新增组件不可见。应在组件库和动作分发处共同检查上限并明确反馈。
118. **组件库部分实时预览未随数据更新失效。** StatsUpdated 和 AI 额度更新仅刷新桌面卡片等视图；小号时钟也不走秒级刷新，组件库内容可能直到鼠标操作才更新。应按当前预览类型响应现有数据事件和分钟变化。

本轮先完成上述登记，再统一调整组件卡片、组件库和编辑界面并复测。

- 首轮专项验收：新增待办点击区域测试未先显示测试窗口，绘制闭包未执行，得到空点击列表；属于测试夹具前置条件，需显示窗口后重跑。另复核到新卡片最小正文字号为 14px，而编辑器原控件仍允许减至 11px，需统一显示和保存范围。
- 截图复核发现编辑器主题的局部接入命中了相邻的启动台绘制分支，编辑器仍显示旧白底。需把主题替换严格限定到 WidgetEditor 分支，并恢复相邻分支原样；图库默认窗口也收至 820×580，减少预览周围空白。
- 深色截图复核：浅蓝主按钮配白字对比不足，统一改为深色文字，浅色主题主按钮继续使用白字。
- 添加端到端截图复核：待办图库预览默认设置完成位 1，而新建组件完成位为 0，导致预览隐藏首条优先任务；需统一为未完成初始状态。

### 本轮修复与验证

- 115–118 已修复：10 类卡片共用新的渲染模块与样式；保留现有尺寸、位置、配置字段和待办序列化；组件库按真实尺寸等比例预览、适配工作区并支持键盘选择；添加入口与主动作分发同时限制 16 个槽位；按当前预览类型响应数据与时钟事件；编辑窗口统一控件、底色和最小字号。用户提供的设置界面源文件保持不变。
- 全仓回归 475 通过、29 忽略、1 项明确跳过（已有前台焦点夹具），0 失败。3 项隔离实窗专项通过：全类型/尺寸/主题及紧凑窗口可达性、待办原索引与预览只读、四种编辑器实际点击保存。原待办 IME、复制粘贴、32 位完成状态及拖拽吸附/位置修复回归通过。
- 端到端：独立测试进程从实际组件库添加时钟和待办，确认组件窗口可见、配置项已写入测试目录。浅/深色卡片及备忘录、待办编辑器截图检查通过；主按钮对比度检查为浅色 4.63、深色 6.65。
- 交付：`dist\MacDesk-1.8.8-widgets-rewrite.zip` 内 5 个文件逐条 SHA-256 校验一致；最终包隔离启动 `SMOKE_OK`，`macdesk.exe` SHA-256 `9290f1b9a87f1191295947820c22ea03ae5fbc4f9629051cff95f1421fb5ad3f`。附 `查看新版小组件.cmd`，使用独立配置启动 4 分钟预览。未提交或推送；真实双屏拖拽与长期运行未覆盖。

## 2026-12-29 小组件卡片视觉重做（第二轮）

119. **首轮重写后的桌面卡片像浅色表单，内容挤在上半部。** 用户截图反馈卡片不好看：浅色卡在深色壁纸上偏白、标题与数值权重接近，媒体、AI 额度、系统性能等卡片下方大面积留白。本轮重做 10 类卡片的构图与层次，桌面与组件库仍共用 `widget_cards.rs` 渲染。

### 改动

- 卡片表面：改为带主色微染的纵向渐变（浅色 `#F3F6FB→#E4EAF3` 混入主色 6%/2.5%，深色 `#232B3A→#171D28` 混入 16%/4%），叠加双层柔和阴影与顶部高光描边，替换偏白的平面底。
- 信息层级：标题降为 14px 次级文字；核心数值放大（时钟 44–64px、倒数日按位数自适应、性能 30–34px、温度 48–72px）；辅助信息统一 14px；主色用于强调与进度。
- 各卡片重新排布：时钟补上日期/农历/今日进度条；日历小号改为大号日期 + 星期/农历并修正省略号裁切，大号增加星期行与今日圆点；性能增加三列分隔线、进度条与上传速率，大号补充 CPU/内存/网络明细；媒体增加渐变封面、歌词/提示、进度条与时间，大号改为 88px 封面；AI 额度大号改为环形仪表，宽幅/小号增加额度条与服务列表；待办大号增加完成进度条；电池增加图标底片、分隔线与进度条；天气新增矢量天气图标、湿度/风速/温差，空闲状态补充提示。
- 媒体空闲副标题统一为“媒体控制”；桌面悬停描边改为主题主色半透明，浅色主题下可见。

### 验证

- 全仓 `cargo test --locked --workspace --lib --bins --no-fail-fast`：476 通过、29 忽略、0 失败（此前无法取得前台焦点的 `guard_clears_hidden_style_when_hidden_target_took_foreground` 本轮通过）。
- 隔离实窗专项 3 项通过：`gallery_and_scaled_widget_frames`、`redesigned_widget_actions_keep_original_todo_indices`、`widget_editors_keep_fields_and_save_actions_reachable`。
- 视觉检查：WARP 渲染 10 类 × 3 尺寸 × 深浅色 60 帧 + 7 类空闲态 28 帧，逐张检查重叠/裁切；修复小号日历日期被省略号截断、负数温度与多位倒数日宽度；实窗截图检查浅色桌面（真实数据）与组件库浅色/大号预览。
- 交付：`dist\MacDesk-1.8.8-widgets-v2.zip`，5 个文件逐条 SHA-256 与包内一致；包内 `macdesk.exe` SHA-256 `28c57f85c66c15781efc845d30ed030bfeb426a4693fac027c26b96edaa22587`；最终包隔离启动 `--smoke-test 5 --renderer=warp` 退出码 0、日志 `SMOKE_OK`。预览图 `dist\widgets-redesign-light.png`、`dist\widgets-redesign-dark.png`。未提交或推送；真实双屏与长期运行未覆盖。

## 2026-12-29 导入用户提供的 Dock Studio 源码

- 来源：用户提供 `C:\Users\Administrator\Downloads\MacDesk-Dock-Studio.zip`（适配 v1.8.8 `f7c2d6a` + 此前设置页）。按 README 使用 `from-settings.patch` 合并：`main.rs`、`views/dock.rs` 与新增 `views/dock/{motion,paint,sample,tuning}.rs`、`views/settings.rs`、`views/settings/skin.rs`、`macdesk-gfx/src/device.rs` 与新增 `dock_tint.rs`。
- 合并：`git apply --reject` 共 15 个 hunk，14 个干净应用；`settings.rs` 第 15 个 hunk（用 `dock_motion_options_round_trip` 替换此前设置导入时补的 `redesigned_pages_keep_navigation_and_controls_reachable` 回归测试）与本地保留的回归测试冲突，手工补回新测试并保留旧测试；未覆盖用户 Dock/设置生产代码。`canvas.rs`、`icons.rs` 与 `assets/prefs` 沿用此前设置导入结果（逐字节一致），未合入可选的 `tools` 目录。
- 回归：全仓 `cargo test --locked --workspace --lib --bins --no-fail-fast` 486 通过、29 忽略、0 失败（app 247、core 50、gfx 11、guard 3、preview-lease 21、win32 154）；`views::dock` 23 项、`dock_tint` 3 项通过；隔离实窗专项 `redesigned_pages_keep_navigation_and_controls_reachable`、`settings_rows_follow_parent_toggles_in_rendered_ui`、`reflow_controls` 通过。
- 实窗检查：Release 浅/深色设置「程序坞 Dock」三页（外观与图标 / 动效调校 / 性能仪表）截图正常；动效调校页点击“轻弹”与拖动图标间距后配置写回 `hoverStyle=pop`、`iconGap=7.0`；预览面板随悬停放大；实际 Dock 窗口截图正常。
- 交付：`dist\MacDesk-1.8.8-dock-studio.zip`，5 个文件逐条 SHA-256 与包内一致；包内 `macdesk.exe` SHA-256 `89479b7d225f91da9aae6688e749ebe3ffd43f225190c82f92ac8ff092522a06`；最终包隔离启动 `--smoke-test 5 --renderer=warp` 退出码 0、日志 `SMOKE_OK`。截图 `dist\dock-studio-motion-light.png`、`dist\dock-studio-motion-dark.png`、`dist\dock-studio-appearance-light.png`、`dist\dock-studio-meters-light.png`。未提交或推送；未在 Windows 实机验证系统托盘、任务栏避让、混合缩放与显卡渲染性能（与 README 一致），真实双屏与长期运行未覆盖。

## 2026-12-29 四个用户源码包联合接入

120. **小组件包与本地重写冲突，直接替换会丢失已验证的保护。** `MacDesk-Widgets.patch` 的图库、卡片与本地重写重叠；包内图库未保留 16 个槽位限制、工作区缩放、键盘选择和按数据失效方法，默认待办预览勾选位也与新建状态不同。先记录，按包内设计接入并合回上述保护及原回归测试。
121. **小组件预览新增日历按钮需保持只读。** 新绘制模块增加翻月命中区域，统一预览入口需避免将桌面命中区域返回给图库，保留既有只读约束。待实窗复测。

- 顶栏 `menubar-on-dock.patch` 与灵动岛 `MacDesk-Island.patch` 检查并应用通过；Dock 核心生产文件与本地一致，保留已有修复，不重复应用。

- 首轮编译：顶栏补丁移除旧统计变量后，图库保留的失效调用仍引用旧名；新卡片依赖此前已移除的 `draw_media_tile`。已统一统计变化判断并从原包恢复该绘制函数；图库拖动捕获接口改用本仓库的 `set_capture`。性能采样历史在数值不变时也须随采样更新，已标记。

- 合入后的 8 项实窗专项首轮通过：设置三项、图库尺寸/数量上限、待办原索引、四种编辑器、灵动岛渲染序列、新增日历实际按钮/锁定后翻月/只读预览/布局不变/缓存释放。全仓首轮 501 通过、29 忽略、1 失败；失败为既有前台焦点夹具 `guard_clears_hidden_style_when_hidden_target_took_foreground`，`GetForegroundWindow` 返回空句柄，未改动该模块。

122. **收尾回归中的窗口恢复夹具偶发超时。** 第二轮常规回归 `foreground_handoff_preserves_maximize_state_across_window_threads` 在 `windows.rs:6564` 报 `restore timed out (background=true, maximized=false, finished=false)`；首轮该项通过。未改动 `windows.rs`，先登记，再单线程复测，不能将该轮报告为全绿。既有 `guard_clears_hidden_style_when_hidden_target_took_foreground` 单独复测仍因无法取得前台句柄失败，收尾回归明确跳过该项。

### 四合一接入结果

- 120–121 接入保护已恢复：保留 16 槽位上限与连续添加预留、工作区缩放、键盘选择、图库实时数据刷新、待办预览初始状态及只读命中。使用用户小组件包的 `widgets/studio.rs`、`widgets/dynamics.rs`、图库布局与桌面交互，保留本地编辑器修复。旧 `widget_cards.rs` 不再参与编译。
- 来源比对：顶栏 3 个生产文件、灵动岛 4 个文件及 Dock 5 个核心文件与用户包文本一致；小组件的差异仅为接入保护、实时采样刷新与新增回归测试。Cargo 依赖及版本未改。
- 最终 8 项实窗专项全部通过。收尾全仓 500 通过、30 忽略、1 项明确跳过、1 项恢复夹具超时；首轮常规结果为 501 通过、29 忽略、1 项既有焦点失败。未将首轮通过与收尾失败混称全绿。
- Release 与独立 trayhook 的 locked 构建通过。真实进程从图库添加 7 类卡片，分别核对持久化与窗口可见；浅/深色各 40 秒实窗运行 `SMOKE_OK`。灵动岛展开及状态序列、顶栏和 Dock 截图已检查。真实双屏、混合 DPI、外部媒体服务、蓝牙设备及长时间运行未覆盖。
- 交付：`dist/MacDesk-1.8.8-native-studio.zip`，7 个条目与构建/打包源文件逐一核对一致；EXE SHA-256 `840611cf86d806e37fae96c86f2adaf5273cde753e2a31de3652ec8ffc7d8fa5`，ZIP SHA-256 `eeb66ac95016ab4f568d069d6c2c008b34a6f4e06f1774edded104000a2f6a81`。最终包 5 秒启动 `SMOKE_OK`，独立预览已通过 cmd 启动（4 张卡片与设置窗口，240 秒自动退出），不替换日常运行程序或配置。未提交/推送。
- 会话台账：按用户指定执行 `log-turn.sh`，返回脚本不存在，未写入台账。

- 122 单线程复测通过：`foreground_handoff_preserves_maximize_state_across_window_threads` 1 passed，耗时 0.22 秒；保留收尾并发回归中的超时记录。仍未通过的是既有前台焦点夹具。最终预览确认设置、顶栏、Dock、灵动岛及 4 张卡片窗口实际可见。

## 2026-12-29 控制中心与顶栏左侧重写

123. **控制中心背景透字、模块套框且字号过小。** 用户截图中桌面卡片文字透入面板，输出设备和任务栏混为一组，应用与网络信息拥挤；顶栏左侧重复图标加文字且有硬分割线。本轮改为实色柔灰面板、正常字号、下方分类切换与简洁图标入口。
124. **控制中心内容高度未按工作区限制，网络密码提示不计入窗口高度。** 原高度按设备/会话/网络数量累加，高 DPI 和小屏可能伸出屏幕；密码提示额外 28px 没有纳入窗口计算。改为受屏幕限制的滚动内容，并统一绘制与命中坐标。
125. **未取得显示器亮度时显示虚构的 75%。** `brightness < 0` 时旧界面仍显示 75% 并允许拖动。应显示不可调节，不发送亮度操作，保留系统可用后的正常滑块。

上述问题先登记，再统一修改与实窗复测。

126. **控制中心首轮重写方向不符合用户要求。** 用户明确要求按 macOS 原版控制中心实现，舍弃首轮表单/标签页首页。现已对照 Apple macOS 26 控制中心指南与实图，改为连接胶囊、媒体大磁贴、图标圆钮、专注、独立显示与声音模块；设备、应用混音和 Windows 任务栏仅在二级页保留。AirDrop 不伪装为 Windows 原生能力，使用附近共享系统入口；蓝牙与屏幕投射接 Windows 设置。
- 参考：https://support.apple.com/zh-cn/guide/mac-help/mchl50f94f8f/26/mac/26 ，实图 https://cdn.mos.cms.futurecdn.net/pqPP6j5NaVET9fBv9on5pT.png 。媒体卡需接入已有系统媒体事件与封面缓存，不能仅绘制静态演示。

127. **macOS 版实拍收尾：专注月牙图标轮廓不够清楚，深色壁纸上页脚按钮对比偏低。** 先记录，再将月牙改为圆形相减的矢量构图，页脚按钮加轻量玻璃底片，保持 14px 正常字号。

128. **预览归档名被版本号中的点截断。** Python `Path.with_suffix(".zip")` 把 `MacDesk-1.8.8-native-studio` 当作带扩展名的路径，实际生成 `MacDesk-1.8.zip`，导致先前四合一 ZIP 链接缺少同名文件。已核对错误归档内为完整 native-studio 包，改用明确归档文件名并验证旧、新两个链接；不覆盖旧包内容。

### 控制中心最终交付

- 123–127 已按最终 macOS 26 结构修复：连接胶囊、媒体大卡、台前/投影圆钮、外观/夜览、专注、独立显示/声音；首页去掉大标题与任务栏表单。二级页保留所有原有输出设备、混音、网络连接、常亮和任务栏操作。默认 368px 宽，按工作区限制高度并滚动，返回与重新打开均回首页。
- 图形底层增加仅用于控制中心的壁纸玻璃底板：先铺不透明底色，再采样现有模糊壁纸缓存，避免后方窗口文字透入；正常字号至少 14px。顶栏左侧改为单色标志、应用名和图标入口，无硬分割线，原生点击行为保留。
- 媒体：沿用现有 SMTC 事件和播放控制，封面复用 `island:cover` 缓存；控制中心单独打开时也可请求封面，曲目/播放状态与封面事件会使面板失效。无媒体时不派发空播放控制。
- 验证：最终应用常规回归 263 通过、22 忽略、0 失败；图形库 11 通过；新增实窗专项 1 通过，覆盖 6 页、深浅色、320/640/1280 屏宽、1x/2x DPI、滚动首尾、返回、主音量、应用静音、媒体按钮动作与网络输入/提交。未对真实播放器、蓝牙连接、附近共享传输或实际投影切换做硬件验收；蓝牙/共享为 Windows 设置入口，投影使用已确认存在的 System32/DisplaySwitch.exe。
- 最终包：`dist/MacDesk-1.8.8-macos-control-center.zip` 7 个条目逐个与源文件核对一致。EXE SHA-256 `cad484723b04fd96998d174a72fda5460cb0498c7cae1026cf30d8cd91cfaebd`，ZIP SHA-256 `5f3a1da84e3607d51200cbf91981f2fd0906773268672e345533542a9bc6c834`。包内真实进程深浅色各运行 30 秒，完成首页与二级页点击和截图，均 `SMOKE_OK` 并正常退出。附「查看macOS控制中心.cmd」，使用独立配置自动打开控制中心与顶栏，240 秒退出。
- 128 归档名已修正并已验证：先前 `MacDesk-1.8.zip` 确认为 native-studio 原包后更名为 `MacDesk-1.8.8-native-studio.zip`；7 个条目及原 SHA-256 均不变。新包使用明确 ZIP 路径，两份交付链接现均存在。
- 截图：`dist/mac-control-center-light.png`、`mac-control-center-dark.png`、`mac-control-center-audio.png`、`mac-menubar-left.png`。源码及截图未提交或推送。

## 2026-12-29 控制中心材质与配色返修

129. **壁纸色过强、白色亮边和底片叠加使控制中心呈灰蓝塑料质感。** 用户再次反馈控制中心不好看、颜色不行。复核发现 `draw_control_center_backdrop` 以 100% 不透明度采样壁纸，再叠冷色罩层；所有连接图标强制白圆底与蓝色前景，关闭状态不够明确。先登记，统一改为中性银灰/石墨基础、低比例壁纸透色、弱边框与按真实状态着色，同时保持 macOS 排布和现有功能。

### 129 材质返修结果

- 浅色使用中性银灰、深色使用中性石墨。壁纸采样从 100% 降至 12%/10%，再叠中性罩层；去掉冷蓝罩层、明显渐变和亮白描边。图标底片收至 32px，关闭/设置入口用灰色，蓝色只用于有明确状态的控件；不再把蓝牙及共享设置入口画成已开启。
- 标题改用 Medium、正文使用 Normal，保留 14px 最小字号；媒体空闲控制淡化，播放状态保持原操作。保留 macOS 布局、配置和原有操作，媒体按钮从 26px 调为 30px。
- 视觉：浅、深色分别使用真实程序截图核对。相同背景取样位置 `(184,95)` 的 RGB 从浅色 `(177,195,204)` 变为 `(226,229,232)`，深色从 `(100,114,121)` 变为 `(47,51,54)`；旧版明显灰蓝染色已收敛。
- 验证：263 项应用回归、11 项图形测试及原生控制中心实窗专项通过；专项覆盖 6 页、深浅色、窄屏和 1x/2x DPI、滚动、分类返回、音量/混音、媒体动作、网络输入。正式包浅/深色各 10 秒隔离启动，均 SMOKE_OK。
- 交付：`dist/MacDesk-1.8.8-control-center-materials.zip`，9 个条目逐个与源文件校验一致；EXE SHA-256 `373baf1ce4bb9e9ba094961f4b403e898b5184c7b90ccc44a50348d6bc069f47`，ZIP SHA-256 `6c9084867942249e4c79b922fc5b8d82b0adab61beb850ba61f7a2329d98793f`。提供浅银灰和深石墨两个独立配置启动入口，240 秒自动退出；截图 `dist/control-center-material-silver.png`、`dist/control-center-material-graphite.png`。未提交/推送。

## 2026-12-29 用户启动台源码接入

- 来源：`MacDesk-Launchpad-Source.zip`，按 README 仅应用七文件补丁，全部 hunk 干净合入，保留本地控制中心、设置、小组件等改动。没有覆盖包内完整工程、个人配置、数据库或开机项。

130. **包内启动台仍有 10–12px 辅助文案和应用名称。** 顶部数量、底部操作说明、搜索框、分类和应用名称仍沿用小字号，不符合本会话正常字号要求。先登记，保留布局和动效，收尾统一移除非必要旁注并调整正文、输入和菜单字号。

131. **启动台原生窗口专项首轮末页点击未得到预期应用动作。** 常规 269 项及启动台 16 项通过；新增隔离桌面专项在快速翻页后点击末页第 7 个图标时断言失败。先登记，需区分窗口消息坐标、测试缩放设置与真实命中问题，尚不判定产品原因。

- 131 诊断：普通缩放的深浅色流程均通过，失败出现在 1.5x。测试仅修改了 `ComposedWindow.dpi_scale`，未给窗口消息解码器同步 DPI，导致消息坐标被错误解析。改用 Windows `WM_DPICHANGED` 同步两端，再运行原生专项；未因此修改生产命中逻辑。

132. **Release 浅色进程验收首次未在 Enter 后 600ms 内隐藏启动台。** 隔离桌面并行运行深浅色进程，浅色截图已生成，但提前判定未关闭后终止了测试实例。先登记，检查实际动作日志、截图和退出动画调度，区分首次渲染耗时与输入/关闭问题。

### 启动台接入结果

- 使用原包 `launchpad/motion.rs` 与七文件补丁的生产逻辑：395ms 展开、215ms 收回、中途反向、翻页/悬停、共用绘制与命中变换、按条件缓存搜索、减少动态效果。保留本地控制中心、设置、小组件、Dock、顶栏及灵动岛，不覆盖完整工程。
- 130：搜索、分类、应用名称、右键菜单和操作反馈改为 14px 正常字号；移除标题数量、分类括号数量和底部灰字操作旁注。布局与动效保留。
- 131：以 Windows DPI 消息同步夹具后，原生专项全部通过；覆盖深浅色、1920×1080@1x、1280×720@1.5x、800×600@2x、快速翻页后立即 Enter、末页 7 个命中、退场不可点击、拼音搜索、右键固定、中途反向及减少动效退出。缩放通过消息模拟，未做真实多显示器或中文候选窗硬件验收。
- 132：两色首轮均收到正确选择日志，深色进程完整 18 秒通过；浅色改为串行、按窗口状态限时等待后重测，实测 411ms 隐藏，18 秒正常退出并 `SMOKE_OK`。保留首次并行固定 600ms 断言失败记录，未将该问题虚称为生产代码修复。
- 验证：应用常规 269 通过、23 忽略；启动台 16 项在其中。图形库 11 通过。新增启动台实窗专项及原控制中心实窗专项各 1 项通过。`cargo build --locked --release --workspace`、`git diff --check` 通过。未重跑与本次无关的全仓焦点夹具。
- 交付：`dist/MacDesk-1.8.8-launchpad.zip`，5 个条目逐个回读校验一致。EXE SHA-256 `a792efac2b208fee714be17ae5e27108113e68e8b0b120d44b2c4730aa71653b`，ZIP SHA-256 `ce5792fd113022d40764ce5b52fe9d83c8c1a91e4f163abd44f6b082e3f9bcc1`。包内程序独立配置隔离运行 5 秒，退出码 0、`SMOKE_OK`。截图 `dist/launchpad-imported-light.png`、`dist/launchpad-imported-dark.png`。未替换当前日常进程或配置，未提交/推送。


## 2026-12-29 内置界面图标统一

133. **顶栏、设置侧栏的内置图标各自手绘，比例、线宽和轮廓不一致。** 用户三张截图涉及叠层标志、启动台/台前/齿轮、侧栏 13 页和右侧托盘/通知/控制中心。控制中心图形由两枚填充开关叠加，通知轮廓由折线拼接，缩小后显得拥挤。先登记，复用 Lucide 的 24px 圆角线性图形，转换为现有 Direct2D 路径，统一 18/20px 显示并缓存几何数据。
- 依赖验证：官方 npm lucide-static@1.96.0 下载后 SHA-512 完整性校验通过；19 个 SVG 经 fontTools 4.69.1 转为 Move/Line/Cubic/Close 指令通过。仅生成工具需要 fontTools，正式程序不增加字体、SVG 运行库或网络请求。GitHub API 限流后切换官方 npm 包。

134. **图标缓存首轮编译选中了 Factory1 的同名新版接口。** 新模块传入基础版 StrokeStyle/PathGeometry 类型，但 Rust 方法解析返回新版接口。先记录，统一显式调用现有项目已使用的 ID2D1Factory 基础接口后复测。

135. **新图标的几何边界夹具把空心路径当作填充图形取界。** 19 图标在 18/20px、1/1.5/2x 的实际像素渲染测试通过，但 GetBounds 对 Command 空心图形返回无穷边界；先登记，按实际描边使用 GetWidenedBounds 验证边缘和缓存，避免误报。

136. **首轮图标实拍中启动台与台前均为单外框，邻接显示不易区分。** 先记录，将启动台改为四枚独立圆角方格，台前保留窗口布局轮廓。

## 2026-12-29 用户台前调度源码接入

- 来源 MacDesk-Stage-Source.zip，按说明仅合入三文件补丁，所有 hunk 检查与应用通过。保留控制中心、图标统一、设置、小组件和启动台既有改动。
- 新增台前卡片 Flight 动效、精细滚轮累积与连排合并、窗口 PID/路径身份变化检测、复核点击目标、重复关闭去重及绘制失败退避。首轮台前专项 54 通过、6 忽略，含原包 9 项动效/输入测试；尚待实窗验收。

137. **包内完整工程保留了过时的重排测试预期。** 与源码逐行比较发现差异仅在 reflow_lifecycle 旧测试：包内期待实验预览重排真实窗口，本地已改为只监控、保持位置的回归约束。保留本地测试；stage_wall.rs 的生产部分和 flight.rs 与用户包完全一致，三文件补丁反向检查通过。

138. **首轮预览误把配置隔离当作桌面隔离。** Python subprocess.STARTUPINFO 的动态 lpDesktop 属性没有被其 Windows 实现消费；首轮预览作用于当前桌面并切换了真实窗口。进程已正常退出。第一次读回的普通窗口尺寸需扣除不可见边框；后续 DWM 可见边框核对中 Orca 1322×900、微信 1253×784 与进入前一致，Firefox 尺寸之后发生变化，未强制覆盖当前用户操作。未保存完整进入前位置与最小化快照，不能宣称逐项还原已验证。
- 138：临时测试工具改为原生 CreateProcessW，传入真正的 STARTUPINFOW.lpDesktop；两层子进程及最终程序窗口线程均读回正确的独立桌面名称。最终包深浅色各运行 18 秒，经过顶栏图标打开控制中心、台前入口打开后 Tab 切换三模式及 Esc 退出，均 SMOKE_OK，日志 windows=0、cards=[]、mounted=[]，不涉及日常窗口。三项台前专项随后以测试二进制直接启动到该桌面复跑，全通过。

### 台前与图标最终交付

- 图标：截图涉及的顶栏标志、启动台、台前、设置、托盘、通知、控制中心及侧栏 13 页使用统一 Lucide 矢量。顶栏 18px、侧栏 20px；UI 内标志统一为 Command 符号，侧栏改为平色底片。通知用圆点并保持固定命中宽度。启动台用四枚独立方格，与台前窗口布局符号区分。保留已有点击、滚轮和配置逻辑。
- 绘制：19 个符号仅各缓存一份 Direct2D 几何，颜色和 DPI 不进入缓存键，无 SVG 运行库、外部字体或新增运行时网络请求。保留来源 SVG、npm 包完整性信息、ISC/MIT 许可证和可重复生成工具；许可证随二进制包分发。134 基础接口调用和 135 描边边界测试已修正；最终 1/1.5/2x、18/20px 实际像素、原变换恢复及缓存复用检查通过。
- 台前：保留原包卡片动效、滚轮累积/合并、窗口身份复核、重复关闭去重及渲染失败退避。278 项应用常规测试（23 忽略）、13 项图形测试通过；台前 54 项在应用测试中。三项台前实窗专项最终在原生独立桌面通过，涵盖多窗实时预览、聚焦接管、连排、关闭后还原。设置全页与控制中心专项在图标接入阶段通过。真实混合 DPI 双屏、热插拔、锁屏/休眠恢复和长期运行未覆盖。
- Release locked 工作区构建与 git diff --check 通过。交付 dist/MacDesk-1.8.8-stage-icons.zip，六个条目全部回读校验一致；EXE SHA-256 70e7407fb78597a2b544362f6ac808d1ada146b11e5e7e36e212d0db085e34d8，ZIP SHA-256 39473b87ed47aab758bd4727f92cad8480aa228601874470eddaf3a6a578fa37。设置与顶栏截图使用最终原生独立桌面验证结果，存于 dist/ui-icons-*.png。尚未替换日常运行实例，未提交/推送。


## 2026-12-29 用户 Shell 交互源码整合

- 用户明确选择全部合入，包括替换控制中心。按包内 README 顺序先 01-Other-Nine.patch 再 02-ControlCenter.patch；独立控制中心补丁不重复应用。
139. **Shell 补丁与本地控制中心、图标接入存在上下文冲突。** 01 检查在 main.rs、views/mod.rs、popovers.rs 失败，其他文件检查通过。先登记，基于用户 Stage 源码还原补丁基线并在对话目录验证 01+02，再按差异合回；保留本地修复与图标模块。

140. **新控制中心在未知亮度时仍返回滑块命中区域。** home 将负亮度画为破折号，但 brightness 仍置为 Some；更多页还保留 75% 回退。会丢失本地“不可调时不发动作”的保护。先记录，合入时同时修正首页、更多页和滚轮入口。
141. **Shell 新绘制模块仍有 9–12px 辅助文案。** 新控制中心、切换器、通知与引导包含小字号说明，先记录；按本会话要求保留主体布局，将正文设为正常字号，并移除不必要的操作旁注。

142. **首轮本地编译发现主入口合并截断。** 冲突解析正则跨过多个标记，导致 main.rs 尾部缺失并报未闭合。只发生在源码合并，未生成或运行此版本。改为逐行状态机解析，从完整候选重建，逐块检查三处冲突和保留的更新/预览代码后重跑编译。

## 2026-12-29 内置图标重设计交付

- 顶栏：控制中心双胶囊、启动台九宫格、台前左侧叠卡与右侧主窗、设置齿轮、托盘胶囊箭头和通知铃铛重新绘制；设置侧栏改为彩色圆角底片与白色矢量图形，控制中心同步更新台前、投影与新月路径。保留现有行为与共享矢量缓存。
- 上一阶段应用常规测试 289 项、图形测试 14 项通过，locked release 工作区构建通过。本阶段核对构建产物与图标截图，未继续修改生产代码。
- 包内程序使用原生 CreateProcessW 指定独立测试桌面，以独立配置串行运行深浅色各 12 秒，打开设置和控制中心并截图；两次均退出码 0、记录 SMOKE_OK 与 clean shutdown，日志 windows=0，不操作日常窗口。
- 交付：`dist/MacDesk-1.8.8-icons-redesigned.zip`，6 个文件全部回读校验一致，EXE 与 target/release 构建逐字节哈希一致。EXE SHA-256 `f831956f12bb6187d5ba9deb0f6c417d8b468d6ed2a03bb43b12f25008463c40`，ZIP SHA-256 `ad0d3d680624d806a520e4c216f2c79d442c1f64d99ce45f109bcbb1432508dc`。深浅色设置与控制中心、浅色顶栏截图为 `dist/redesigned-*.png`。
- 日常切换尚未完成：原 macdesk PID 54156 及 guard PID 30772 仍在运行，配置 startAsAdmin=true，电脑工具未列出其可操作窗口；重复启动 --settings 也未取得窗口。本阶段未强制终止旧版或修改管理员设置。需要用户正常退出旧版后启动新包。改动未提交/推送。

143. **控制中心浅色过亮且再次透出背景文字。** 用户实图中整块面板呈近白色，磁贴叠加高亮白底，背景网页文字仍可辨。检查发现 Shell 合入后控制中心重新走共享 draw_liquid_glass，绕过已有专用背板；首页磁贴还使用 251/253/255 的高亮渐变。先登记，统一恢复专用不透明背板，并将控制中心背景和磁贴调为低亮度中性灰；保留布局、图标与点击逻辑，实窗复验后交付。

- 143 修复：所有控制中心页面重新使用专用不透明背板，浅色基底改为 RGB 199/203/207，壁纸透色仅 4%，避免后窗文字混入。首页磁贴降至柔灰色、弱描边，悬停只轻微提亮；深色统一为中性石墨。只改控制中心路由、专用背板和磁贴绘制，不改共享面板配色。
- 验证：应用 289 项与图形库 14 项常规测试通过；独立 Windows 桌面上的控制中心专项 1 项通过，覆盖四页、深浅色、窄屏、DPI、媒体/音量/混音与 Wi-Fi 输入动作；locked release 工作区构建通过。包内真实程序在读回名称确认的隔离桌面串行运行深浅色各 12 秒，设置与控制中心实拍，均退出 0、SMOKE_OK 与 clean shutdown，windows=0。
- 交付：`dist/MacDesk-1.8.8-calm-control-center.zip`，六个文件逐个回读验证一致，EXE 与源构建一致；EXE SHA-256 `3cf03fdf2d2d09fe1c7b6734533eb26011bc47b3e708efd4abb1de2bcfc27a07`，ZIP SHA-256 `7208a4f339656ad7cf842b477272c866336c5d42edbd0314fa92bf9e0884cfff`。截图 `dist/control-center-calm-light.png`、`dist/control-center-calm-dark.png`。未切换日常管理员实例，未提交/推送。

144. **顶栏与设置主标仍缺少统一识别性，小图标细节拥挤。** 用户两张截图要求重设计顶栏入口及设置左上角主图标。当前主标直接使用 Command，启动台九枚微格在 18px 下接近圆点，设置齿轮过厚，蓝色底片高光偏强。先登记，统一主标为原创 M 折线；入口改成轻量圆角轮廓，设置主标底片改为低饱和靛蓝，复用现有绘制和命中逻辑。

- 144 结果：共享 MacDesk 主标改为圆角 M 折线，顶栏、设置与原有使用共享主标的预览/引导同步；设置顶部 34px 底片改为低饱和靛蓝平色、弱描边和阴影。启动台复用四枚圆角空心方格，台前用两枚预览和主窗轮廓，设置复用缓存的轻量空心齿轮。不改变原有命中坐标和操作，保留 143 柔灰控制中心。
- 验证：303 项常规测试（应用 289、图形 14）通过；设置全页与控制中心两项实窗专项在独立桌面通过，覆盖导航、窄屏、深浅色与既有动作。locked release 工作区构建通过；包内真实程序在读回桌面名称的隔离桌面串行运行深浅色各 12 秒，顶栏、设置与控制中心实拍并核对，均 SMOKE_OK 与正常退出。
- 交付：`dist/MacDesk-1.8.8-identity.zip` 六个文件逐项回读核对一致；EXE SHA-256 `dd3dfcb2624428335cc3a4ba380bc6fe0d3990887eb05997e017ba5f001a4174`，ZIP SHA-256 `d1c243e64df7367dccee6b2f5d7ee03b834138b5aeed8fada262b31185e65566`。截图 `dist/identity-menubar-{light,dark}.png`、`dist/identity-settings-{light,dark}.png`。未切换日常实例，未提交/推送。台账脚本已连续确认缺失，停止重试，未写入独立台账。

145. **M 字母主标未达到用户要求，改按已选定的银灰立体方案实施。** 用户否定上一版并从三份视觉稿中明确选择「苹果系统风：银灰材质、细腻立体层次」。先登记：主标应使用双层斜切窗口造型，设置与应用资源采用银灰立体版本，18px 顶栏用简化双层轮廓；保留柔灰控制中心。独立生成的透明位图两次都有边缘杂点，停止该路径，改用可维护的 SVG 原生绘制，生成资源前验证透明边缘与不同尺寸。

146. **银灰方案实窗收尾发现控制中心台前与投射图标过于相近。** 共享台前图形改为错位窗口后，与投射原有的双窗轮廓邻接显示不易区分。先登记，标记阶段结束后将投射入口改为已有 Display 显示器符号，保留台前叠窗和全部动作，再重跑控制中心专项与最终包启动。

- 145 结果：正式图标从 `assets/branding/macdesk-silver.svg` 原生渲染为 512px 透明 PNG 和八档 ICO；银灰外壳、前后窗口的明暗与浅阴影对应用户选定方向。设置页首次 WIC 解码并进入 `sys:macdesk-silver` 受保护缓存；程序资源同步到新 ICO。顶栏使用不分配几何资源的双层斜窗矢量版本，启动台为四枚实心圆角方格，台前为错位窗口轮廓。原来的两个 AI 透明位图存在边缘杂点，未进入工程或交付包。
- 146 已修复：控制中心投射入口使用显示器符号，台前保留双窗，实际截图可区分；功能动作及 143 的柔灰背板保持。
- 验证：银灰接入阶段应用 289 项与图形库 14 项常规测试通过，图形夹具增加了双窗主标的 1/1.5/2x 实际像素与原变换恢复检查；设置专项确认银灰图片确实解码上传成功。最后一处投射图形调整后重新编译测试程序、复跑设置和控制中心两项独立桌面专项，均通过。最终 locked release 工作区构建通过，EXE 内嵌的 16/20/24/32/48/64/128/256px 八档图标资源与 ICO 源文件逐项字节相等。
- 最终包：`dist/MacDesk-1.8.8-silver-icons.zip` 六个文件全部回读一致；EXE SHA-256 `f89261ca264fa291ad19f79076b32394a9424a142437b3b0f4ea30e28f814471`，ZIP SHA-256 `75f4116814283cc71e3ab559325499ce5ff46d40ff5531bf3d2701f331b2e1fd`。包内程序在读回名称确认的隔离桌面串行运行深浅色各 12 秒，两次均 SMOKE_OK、退出码 0 和 clean shutdown，windows=0。最终实拍 `dist/silver-menubar-{light,dark}.png`、`dist/silver-settings-{light,dark}.png`、`dist/silver-control-center-light.png`。首轮未交付中间包已移至本会话临时目录归档。未切换日常实例，未提交/推送；台账脚本仍缺失，按两次失败熔断停止重试。

147. **误将 MacDesk 原品牌图标替换为银灰叠窗。** 用户提供原版蓝色桌面图标并明确纠正，先登记。该纠正覆盖 145 的主标替换决定：程序资源恢复 `assets/macdesk.ico`，设置与顶栏统一使用 `assets/macdesk.png` 的原版蓝色桌面标志；保留其他入口的精简图形和柔灰控制中心。复用现有 GPU 图标缓存，构建前验证派生像素来源与透明度，构建后逐项核对嵌入 ICO 与原文件。

148. **MacDesk 自身托盘图标硬编码为 Windows 默认程序图标。** 继续定位用户截图发现 `OwnTrayIcon::add` 固定调用 `LoadIconW(None, IDI_APPLICATION)`，程序 EXE 图标更新不会影响此入口。先登记，改成优先加载当前 EXE 的 1 号图标资源，资源缺失时再回退系统默认。主标最终应为蓝色还是银灰已发起澄清，确认前不交付有歧义的主标版本。

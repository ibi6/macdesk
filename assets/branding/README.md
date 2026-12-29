# MacDesk 原版主标

当前程序主标使用 `assets/macdesk.png` 的原版蓝色桌面标志，程序资源使用 `assets/macdesk.ico`。用户已明确纠正此前误替换的叠窗主标。

`macdesk-original-128.bgra` 是从原版 PNG 派生的 128px 预乘 BGRA 数据，顶栏、设置和其他主标位置共用 `sys:macdesk-original` GPU 缓存，保持原图颜色。生成命令：

```powershell
python tools/icons/prepare-original-brand.py
```

## 银灰设计探索

以下文件为此前的设计探索，当前程序不引用。主标决定以原版蓝色图标为准。

- `macdesk-silver.svg`：可编辑矢量源。
- `macdesk-silver.png`：512px 透明探索图标。
- `macdesk-silver.ico`：16/20/24/32/48/64/128/256px 探索资源。

开发时使用 `@resvg/resvg-js@2.6.2` 渲染 SVG，渲染器仅需安装在开发目录：

```powershell
node tools/icons/render-brand.cjs '渲染器目录/node_modules/@resvg/resvg-js'
python -c "from PIL import Image; Image.open('assets/branding/macdesk-silver.png').save('assets/branding/macdesk-silver.ico',format='ICO',sizes=[(16,16),(20,20),(24,24),(32,32),(48,48),(64,64),(128,128),(256,256)])"
```

正式构建只引用原版 ICO 和原版 PNG 派生的 BGRA 数据。

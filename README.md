# PicSee 图片浏览器

基于 Electron 的轻量看图软件，支持 Windows 与 Linux x86/ARM64。

提供选图比对功能，支持 CR2 等 RAW 图片预览，支持旋转保存、格式转换、批量压缩等功能。

对操作体验进行了特别优化，特别是大图、长图的使用体验。

![1.00](res/desc.jpg)

## 功能特性

**浏览模式**（右键菜单或状态栏切换，`Alt+B/N/M/X`）

| 模式 | 说明                         |
| -- | -------------------------- |
| 相框 | 等比完整显示                     |
| 原图 | 按原图大小、以点击位置为中心展示，可拖动、缩放、平移 |
| 漫画 | 多图纵向连排，滚轮 / 方向键翻滚，适合看长图    |
| 筛选 | 两图并排对比，单击同步放大进行比对筛选        |

**浏览操作**：滚轮或 `←` / `→` 翻页 · `Ctrl+滚轮` 或工具栏缩放 · GIF 播放/暂停 · 全屏

**旋转与标注**：左旋/右旋（`Ctrl+←` / `Ctrl+→`）并支持旋转后保存 · 标记 · 截屏（截图自动保存到图片目录的 `picsee截图`，并自动在新窗口打开进入标记绘图） · 标记绘图（见下文「标记绘图」）

**格式与压缩**：bmp、png、jpg/jfif、gif、webp、avif、svg、ico、tiff 多格式浏览 · CR2 等 RAW 预览 · 格式转换（JPG/BMP/PNG/GIF/TIFF/WebP） · 单张或整个文件夹批量压缩 · 图标生成（见下文「图标生成」） · 添加水印（见下文「添加水印」）

**文件管理**：删除、复制、移动、打开所在文件夹

## 标记绘图

右键菜单「标记绘图」开启后，直接在画面上圈画标注（仅相框模式 / 原图模式可用）。

- **绘制工具**：自由绘制、方框、圆形、直线，点按钮切换；方框与圆形按住 `Shift` 画正方形 / 正圆，直线自动吸附水平 / 垂直，按住 `Shift` 约束为水平 / 垂直 / 45°
- **文字标注**：输入文字后点击画面放置
- **样式**：颜色、线条粗细、文字字号可调，面板收起后自动记住
- **编辑**：回退逐笔撤销，清除清空全部
- **保存**：按原图分辨率导出，可选 PNG 无损或 JPG 压缩，不受窗口大小影响；保存后直接在当前窗口重新打开保存结果，不另开窗口

右键菜单「数据」可直接打开应用数据目录和默认截图目录（`图片/picsee截图`）。

## 图标生成

右键菜单「生成图标」，用当前图片制作圆形或圆角正方形图标。

- 可设尺寸（16–256px）、边距、圆角半径，支持预览
- 确定后在原图上拖动遮罩选择取景范围，居中裁剪不变形
- 输出 `.ico`（可选同时输出 `.png`），图形外侧透明，保存在图片目录的 `iconed` 文件夹

## 添加水印

右键菜单「添加水印」进入水印模式，水印直接显示在图片上，用当前图片生成带水印的副本。

- 按住水印文字才能拖动调整位置（位置下拉自动切到「自定义」）；也可直接点选下中 / 下左 / 下右 / 全屏重复，全屏重复模式不支持拖动
- 顶部操作条居中显示，窗口不够宽时自动加宽窗口；实时调整文字、日期、位置、不透明度、粗细与颜色；水印画布跟随图片缩放、旋转、平移，按屏幕像素密度绘制，显示清晰
- 文字支持用 `\n` 换行，每行在水印范围内居中；文字线条粗细可调（100 最细，900 最粗）
- 可勾选附加日期（优先 EXIF 拍摄时间，其次从文件名解析，支持 `20230615`、`2023-06-15`、10 位 epoch 秒 / 13 位 epoch 毫秒等写法，最后用文件修改时间），文字里用 `{date}` 指定日期位置；没有 `{date}` 占位符时不会显示日期，也不再自动追加到文字末尾，勾选日期时如果文字中没有 `{date}` 会自动补上，取消勾选会自动移除占位符，手动增删文字里的 `{date}` 时复选框会自动同步；文件名或修改时间推测出的日期会显示在底部状态栏
- 默认只显示日期、位置下右；参数（文字 / 日期 / 位置 / 不透明度 / 粗细 / 颜色 / 拖动位置）会记住上次的选择
- 保存按原图分辨率输出到图片目录的 `watermarked` 文件夹，JPG / PNG / WebP 保持原格式，RAW 输出 JPG；再次右键「退出添加水印」或按 `Esc` 退出水印模式（操作条不再放退出按钮）

## 支持的图片格式

| 类别  | 格式                                                   |
| --- | ---------------------------------------------------- |
| 常规  | bmp、png、jpg、jpeg、jfif、gif、webp、avif、svg、ico、tiff、tif |
| RAW | crw、cr2、nef、raf、arw、rw2、dng、orf                      |

## 快捷键

| 快捷键            | 功能           | 快捷键                 | 功能                   |
| -------------- | ------------ | ------------------- | -------------------- |
| `Ctrl+O`       | 打开图片         | `Ctrl+C`            | 复制到 `_copied` 并放入剪贴板 |
| `Ctrl+X`       | 移动到 `_moved` | `Ctrl+P`            | 标记当前图片               |
| `Ctrl+A`       | 格式转换         | `Ctrl+S`            | 旋转后保存                |
| `Ctrl+F`       | 全屏           | `Ctrl+D` / `Delete` | 删除                   |
| `Ctrl+Shift+D` | 截屏           | `Ctrl+←` / `Ctrl+→` | 左旋 / 右旋              |
| `空格`           | GIF 播放/暂停    | `Alt+B`             | 相框模式                 |
| `Alt+N`        | 原图模式         | `Alt+M`             | 漫画模式                 |
| `Alt+X`        | 筛选模式         | `←` / `→`           | 上一张 / 下一张            |

## 开发

要求 Node.js + npm。

```bash
npm install         # 安装依赖
npm run build:native  # 编译 RAW 解码插件（产出 native/build/Release/picsee_raw.node）
npm start           # 本地运行（已内联 build:native，直接跑也可以）
```

`build:native` 的编译前置条件：

| 平台                   | 前置条件                                                          |
| -------------------- | ------------------------------------------------------------- |
| Windows x64          | Visual Studio Build Tools 2022（含“使用 C++ 的桌面开发”工作负载）+ Python 3 |
| Linux x86_64 / ARM64 | `build-essential`（gcc/g++、make）+ Python 3                     |

RAW 解码插件的源码全部内置在仓库 `native/deps/` 下（LibRaw / zlib / libjpeg-turbo），
编译过程不联网、不下载预编译二进制。若插件缺失或编译失败，应用仍可运行，
但 RAW 会退化为“内嵌预览兜底”出图。

## 构建打包

| 平台           | 命令                  | 产物目录                        |
| ------------ | ------------------- | --------------------------- |
| Windows x64  | `npm run dist`      | `dist/win-unpacked`         |
| Linux x86_64 | `npm run linux.x86` | `dist/linux-unpacked`       |
| Linux ARM64  | `npm run arm`       | `dist/linux-arm64-unpacked` |

三个打包脚本都会先执行 `npm run build:native`，原生插件必须在目标平台（同架构）上构建，
例如 `linux-arm64` 需在 arm64 机器上构建。插件会被 `asarUnpack` 解包到
`resources/app.asar.unpacked/native/build/Release/`，运行时从该路径加载。

打包前需先关闭正在运行的 picsee。版本号、变更记录、打包、增量更新等运维操作可使用 `dev.sh`，详见 `./dev.sh help`。

## 项目结构

```
picsee/
├── main.js                    # 主进程：窗口、文件列表、RAW 解码调度、IPC
├── preload.js                 # 预加载脚本
├── renderer.js                # 渲染进程：模式渲染、交互、菜单、快捷键
├── index.html                 # 主界面
├── styles.css                 # 样式
├── util/                      # EXIF / 图片日期解析、RAW 线程池/旋转、JPEG 重编码、插件加载
├── render/                    # 独立功能模块（只通过全局对象与 renderer.js 交互）
│   ├── icon-gen.js            # 图标生成：参数弹窗、取景遮罩、ICO/PNG 输出
│   ├── draw.js                # 标记绘图：操作条、笔画与文字标注、参数记忆
│   └── watermark.js           # 添加水印：操作条、拖动定位、文字 / 日期 / 位置 / 不透明度 / 颜色、参数记忆与输出
├── rawcache-worker.js         # RAW 解码 worker
├── native/                    # RAW 解码 N-API 插件
│   ├── binding.gyp            # node-gyp 构建脚本
│   ├── gen-jpeg-config.js     # 由官方模板生成 libjpeg 配置头
│   ├── list-raw-sources.js    # 显式展开 vendored 源码清单供 gyp 编译
│   ├── src/picsee_raw.cc      # 插件源码：直连 LibRaw C API
│   └── deps/                  # 内置官方源码（LibRaw / zlib / libjpeg-turbo）
├── res/                       # 图标与默认图片
└── change_log.txt             # 变更日志
```

## 依赖组件

| 组件                                          | 版本     | 用途                                                        |
| ------------------------------------------- | ------ | --------------------------------------------------------- |
| [Electron](https://www.electronjs.org/)     | 22.x   | 跨平台桌面运行时                                                  |
| [LibRaw](https://www.libraw.org/)           | 0.22.2 | RAW 解码（源码内置于 `native/deps/LibRaw`，经自研 N-API 插件调用）         |
| [libjpeg-turbo](https://libjpeg-turbo.org/) | 3.2.0  | LibRaw 解 JPEG 有损压缩 RAW（源码内置于 `native/deps/libjpeg-turbo`） |
| [zlib](https://zlib.net/)                   | 1.3.1  | LibRaw 解 deflate 压缩 DNG（源码内置于 `native/deps/zlib`）         |
| [sharp](https://sharp.pixelplumbing.com/)   | 0.32.6 | RAW 缓存 JPG 的缩放与编码                                         |

## 第三方许可

| 组件            | 许可协议                                                                 |
| ------------- | -------------------------------------------------------------------- |
| LibRaw        | LGPL-2.1 或 CDDL-1.0 二选一（本项目采用 CDDL-1.0，以允许静态链接，源码随仓库提供）              |
| libjpeg-turbo | IJG / BSD-3-Clause / zlib（详见 `native/deps/libjpeg-turbo/LICENSE.md`） |
| zlib          | zlib License（详见 `native/deps/zlib/LICENSE`）                          |
| sharp         | Apache-2.0                                                           |

## 许可证

MIT：<https://github.com/xunxun10/picsee/blob/main/LICENSE>

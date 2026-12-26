<div align="center">

<img src="res/icon.png" alt="PicSee" width="96" height="96" />

# PicSee 图片浏览器

**轻量、顺手的看图与图片处理工具**

支持 Windows 与 Linux，快速浏览常见图片和 RAW，并内置标注、水印、内容填充、AI 修复放大、液化、磨皮、调色、构图与图标生成等编辑能力。

[![License](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![Version](https://img.shields.io/badge/version-1.1.4-blue.svg)](https://github.com/xunxun10/picsee/releases)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20Linux-9cf.svg)](#下载)
[![Stars](https://img.shields.io/github/stars/xunxun10/picsee?style=social)](https://github.com/xunxun10/picsee/stargazers)

<p>
  <a href="#界面预览">界面预览</a> ·
  <a href="#功能">功能</a> ·
  <a href="#内容编辑说明">内容编辑</a> ·
  <a href="#支持格式">支持格式</a> ·
  <a href="#下载">下载</a> ·
  <a href="#快捷键">快捷键</a> ·
  <a href="#开发与构建">开发与构建</a> ·
  <a href="#第三方许可">第三方许可</a>
</p>

</div>

## 界面预览

<p align="center">
  <img src="res/desc.gif" alt="PicSee 界面演示" width="900" />
</p>

## 功能

### 浏览
- 相框、原图、漫画、筛选四种模式，随手切换
- 缩放、拖动、旋转保存、全屏、GIF 播放控制、双图对比
- 状态栏显示尺寸、文件大小、EXIF 等信息，支持拖放打开
- 支持常见图片格式与 CR2 等 RAW 预览，按 EXIF 自动摆正

### 内容编辑
- **标注**：自由绘制、方框、圆形、直线、箭头与文字
- **水印**：文字 / 日期水印，实时调整样式与位置
- **填充**：涂抹去除杂物或水印，支持参考区域、颜色范围、复制、多次应用与普通 / 加强模式
- **AI 填充**：只处理涂抹区域，支持云端千问图像编辑与本地 ComfyUI（Flux Fill / Qwen-Image 2.1），支持参考图、提示词翻译与历史记录，可查看 AI 返回图并调整范围重贴
- **AI 增强**：本地 AI 支持整图 / 局部高清修复与多种 2 倍放大策略
- **液化**：手动推拉变形，支持自动识别人脸并调整五官
- **磨皮**：自动识别皮肤，磨皮、去斑、提亮 / 压暗
- **调色**：通透去灰、去偏色、打光、明暗与局部蒙版
- **构图**：镜头畸变校正、水平调平与裁切
- 编辑过程随时对比原图，统一保存，原图自动备份

### 其他小功能
- **图标生成**：可调尺寸、边距、形状与圆角，原图取景输出透明 ICO / PNG
- **截屏**：自动保存并放入剪贴板，支持新窗口标注
- **处理与压缩**：多格式转换、单张或整个文件夹压缩（含微信压缩）
- **文件管理**：复制、移动、删除、标记及截图 / 数据目录快捷入口

## 内容编辑说明

右键图片或点击底部入口进入内容编辑，左侧图标可在标注、水印、填充、液化、磨皮、调色、构图之间切换，已有效果会保留。点「保存」后按原图分辨率合成并写回原图位置，同时自动备份原图；`Enter` / `Ctrl+S` 保存，`Esc` 退出；按住 `O` 可随时对比编辑前的原图。编辑期间浏览和文件类快捷键会暂时锁定，避免误操作。

## 支持格式

| 类别 | 格式 |
| --- | --- |
| 常规 | bmp、png、jpg / jpeg / jfif、gif、webp、avif、svg、ico、tiff / tif |
| RAW | crw、cr2、nef、raf、arw、rw2、dng、orf |

## 下载

前往 [Releases](https://github.com/xunxun10/picsee/releases) 下载对应平台的压缩包，解压后即可运行。

## 快捷键

| 操作 | 快捷键 |
| --- | --- |
| 打开图片 | `Ctrl+O` |
| 复制 / 移动到目录并放入剪贴板 | `Ctrl+C` / `Ctrl+X` |
| 删除 | `Ctrl+D` / `Delete` |
| 标记当前图片 | `Ctrl+P` |
| 格式及大小转换 | `Ctrl+A` |
| 旋转 / 旋转保存 | `Ctrl+←` / `Ctrl+→`，`Ctrl+S` |
| 截屏 | `Ctrl+Shift+A` / `Ctrl+Alt+A` |
| 全屏 | `Ctrl+F` |
| 相框 / 原图 / 漫画 / 筛选模式 | `Alt+B` / `Alt+N` / `Alt+M` / `Alt+X` |
| 退出筛选模式 | `Esc` |
| 上一张 / 下一张 | `←` / `→` |
| GIF 播放 / 暂停 | `空格` |
| 按住查看编辑前原图 | `O` |

## 开发与构建

需要 Node.js、npm 及对应平台的 C++ 编译环境：

- Windows x64：Visual Studio Build Tools 2022（含「使用 C++ 的桌面开发」工作负载）+ Python 3
- Linux x86_64 / ARM64：`build-essential`（gcc / g++ / make）+ Python 3

```bash
npm install
npm run build:native   # 编译原生插件（RAW 解码 + 内容填充）
npm start              # 本地运行
npm run dist           # Windows x64
npm run linux.x86      # Linux x86_64
npm run arm            # Linux ARM64
```

三个打包命令都会先编译原生插件，插件必须在目标平台（同架构）上构建，例如 Linux ARM64 需在 arm64 环境编译；打包前请先关闭正在运行的 PicSee。RAW 解码依赖已随仓库内置，编译过程无需联网；原生插件不可用时软件仍可运行，RAW 会退化为内嵌预览。

## 依赖组件

| 组件 | 版本 | 用途 |
| --- | --- | --- |
| [Electron](https://www.electronjs.org/) | 22.x | 跨平台桌面运行时 |
| [LibRaw](https://www.libraw.org/) | 0.22.2 | RAW 解码 |
| [libjpeg-turbo](https://libjpeg-turbo.org/) | 3.2.0 | LibRaw 的 JPEG 有损压缩 RAW 解码 |
| [zlib](https://zlib.net/) | 1.3.1 | LibRaw 的 deflate 压缩 DNG 解码 |
| [sharp](https://sharp.pixelplumbing.com/) | 0.32.6 | RAW 缓存 JPG 的缩放与编码 |
| [twgl.js](https://github.com/greggman/twgl.js) | 7.0.0 | WebGL2 渲染辅助 |
| [MediaPipe Face Landmarker](https://ai.google.dev/edge/mediapipe/solutions/vision/face_landmarker) | 1.2.0 | 人脸关键点识别 |
| [onnxruntime-web](https://github.com/microsoft/onnxruntime) | 1.19.2 | 本地语义分割推理 |
| [SegFormer-B0 (ADE20K)](https://huggingface.co/Xenova/segformer-b0-finetuned-ade-512-512) | int8 | 天空 / 水面 / 人物语义分割 |

## 第三方许可

| 组件 | 许可 |
| --- | --- |
| LibRaw | LGPL-2.1 或 CDDL-1.0 二选一（本项目采用 CDDL-1.0，源码随仓库提供） |
| libjpeg-turbo | IJG / BSD-3-Clause / zlib（[许可文本](native/deps/libjpeg-turbo/LICENSE.md)） |
| zlib | zlib License（[许可文本](native/deps/zlib/LICENSE)） |
| sharp | Apache-2.0 |
| twgl.js | MIT（[许可文本](render/vendor/twgl.LICENSE.md)） |
| MediaPipe Face Landmarker | Apache-2.0 |
| onnxruntime-web | MIT（Microsoft） |
| SegFormer-B0 | NVIDIA Source Code License，**仅限非商业用途**（训练数据 ADE20K 同样限制为非商业 / 研究用途，[声明](res/seg/NOTICE.md)） |

各第三方组件的完整许可文本随仓库及发布包提供。

## 许可证

MIT：<https://github.com/xunxun10/picsee/blob/main/LICENSE>

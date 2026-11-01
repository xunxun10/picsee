# 内置人脸识别资源来源

本目录下的 4 个文件来自 Google 官方的 MediaPipe Tasks Vision（人脸关键点检测），
版本 **`@mediapipe/tasks-vision@1.2.0`**：

| 文件 | 上游来源 | 大小 |
|---|---|---|
| `vision_bundle.js` | npm 包 `@mediapipe/tasks-vision@1.2.0/vision_bundle.js`（IIFE 版，全局变量 `Vision`） | 156 KB |
| `vision_wasm_internal.js` | npm 包 `@mediapipe/tasks-vision@1.2.0/wasm/vision_wasm_internal.js`（SIMD 加载器） | 334 KB |
| `vision_wasm_internal.wasm` | npm 包 `@mediapipe/tasks-vision@1.2.0/wasm/vision_wasm_internal.wasm`（SIMD 运行时） | 14.5 MB |
| `face_landmarker.task` | `https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task` | 3.6 MB |

- 项目主页：<https://github.com/google-ai-edge/mediapipe>
- 文档：<https://ai.google.dev/edge/mediapipe/solutions/vision/face_landmarker>
- 许可：**Apache License 2.0**（代码与模型均为 Apache-2.0），可商用、可再分发；
  许可证全文见 <https://www.apache.org/licenses/LICENSE-2.0>。
- 只内置 **SIMD** 发行版，不含 `vision_wasm_nosimd_internal.*`（无 WebAssembly SIMD 的
  CPU 上由 `render/face-liquify.js` 在启动时检测并隐藏人脸入口）。
- 这些文件**随安装包一起分发、不做联网下载**；升级 MediaPipe 版本时需要同步替换这 4 个
  文件并回归人脸液化（关键点索引与 `FilesetResolver` 的路径规则可能变化）。

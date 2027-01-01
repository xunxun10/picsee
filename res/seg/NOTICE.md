# 内置语义分割资源来源

本目录用于天空 / 水面 / 倒影 / 人体的自动选区；文件随安装包分发，不在运行时联网下载。

| 文件 | 来源 | 大小 | SHA256 |
|---|---|---|---|
| `segformer-b0-ade20k.onnx` | `Xenova/segformer-b0-finetuned-ade-512-512` 的 `onnx/model_quantized.onnx`（由 `nvidia/segformer-b0-finetuned-ade-512-512` 转换并做 int8 量化） | 4.3 MB | `9a98d6daf3d926869ab8cc4c2ed7374a2bc23b889bb7ca3b0915d15e3c4756bb` |
| `pphumansegv2-lite.onnx` | `clickup/pp-humansegv2-lite-onnx` 的 `model.onnx`（PaddleSeg PP-HumanSegV2-Lite 192×192 推理模型，fp32，输入 `x` 1×3×192×192 RGB 归一化到 [-1,1]，输出 2 类 softmax） | 12 MB | `ce826915e2cf2513d0728f5310240804c9ad954374b8e19452cee803c08f8758` |
| `ort-wasm-simd-threaded.wasm` | npm 包 `onnxruntime-web@1.19.2/dist/` | 11 MB | `1bf0b9ed7ad025cf9ca88ce6da29e54df3f128a169f8241d71823e81f078d578` |
| `ort-wasm-simd-threaded.mjs` | npm 包 `onnxruntime-web@1.19.2/dist/` | 24 KB | `d870a377322c3053fb97432d548423f165dd15e2af232947592fc07b0d2f3639` |
| `render/vendor/ort.wasm.min.js` | npm 包 `onnxruntime-web@1.19.2/dist/`（已内置） | 46 KB | `98e831517582c08fc1b729def487a8b0152c83fc641746137eb4c7ad46032f1c` |

## 许可

- **ONNX Runtime**：MIT License，版权归 Microsoft Corporation。
  <https://github.com/microsoft/onnxruntime/blob/main/LICENSE>
  第三方组件（XNNPACK、protobuf、Eigen 等）的许可见
  <https://github.com/microsoft/onnxruntime/blob/main/ThirdPartyNotices.txt>。
- **SegFormer 权重**：NVIDIA Source Code License for SegFormer，**仅限非商业用途**。
  <https://github.com/NVlabs/SegFormer/blob/master/LICENSE>
  训练数据 ADE20K（SceneParse150）同样限制为研究 / 非商业用途。
  如果以后需要商业发行，请替换为许可允许商用的分割模型。
- **PP-HumanSegV2-Lite 权重**：PaddleSeg 的 PP-HumanSegV2-Lite 人体分割模型，Apache License 2.0，
  可商用、可再分发。<https://github.com/PaddlePaddle/PaddleSeg/blob/release/2.9/LICENSE>
  权重来源：`https://huggingface.co/clickup/pp-humansegv2-lite-onnx`（由 PaddleSeg 官方
  `human_pp_humansegv2_lite_192x192_inference_model_with_softmax` 导出，权重未改动）。
  仅用于调色「人体识别」，只在第一次识别人体时按需加载。

## 升级注意

1. 升级 `onnxruntime-web` 时，同时替换 `ort.wasm.min.js`、`ort-wasm-simd-threaded.mjs`
   和 `ort-wasm-simd-threaded.wasm`，并重新核对 SHA256。
2. 升级分割模型时确认输入仍是 `pixel_values`、输出仍是 `logits`，类别表仍为 ADE20K 150 类
   （天空 = 2，水面 = 21 / 26 / 60 / 109 / 113 / 128）。
3. 只在第一次进入天空 / 水面 / 皮肤模式时加载，正常看图启动不会读取这些文件；
   人体识别单独使用 `pphumansegv2-lite.onnx`（输入 `x` 1×3×192×192，输出 2 通道 softmax，
   通道 1 为人体），只在第一次识别人体时加载。

## ONNX Runtime 许可证全文

```text
MIT License

Copyright (c) Microsoft Corporation

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## SegFormer 许可证全文

```text
NVIDIA Source Code License for SegFormer

1. Definitions

“Licensor” means any person or entity that distributes its Work.

“Software” means the original work of authorship made available under this License.

“Work” means the Software and any additions to or derivative works of the Software that are made available under
this License.

The terms “reproduce,” “reproduction,” “derivative works,” and “distribution” have the meaning as provided under
U.S. copyright law; provided, however, that for the purposes of this License, derivative works shall not include
works that remain separable from, or merely link (or bind by name) to the interfaces of, the Work.

Works, including the Software, are “made available” under this License by including in or with the Work either
(a) a copyright notice referencing the applicability of this License to the Work, or (b) a copy of this License.

2. License Grant

2.1 Copyright Grant. Subject to the terms and conditions of this License, each Licensor grants to you a perpetual,
worldwide, non-exclusive, royalty-free, copyright license to reproduce, prepare derivative works of, publicly
display, publicly perform, sublicense and distribute its Work and any resulting derivative works in any form.

3. Limitations

3.1 Redistribution. You may reproduce or distribute the Work only if (a) you do so under this License, (b) you
include a complete copy of this License with your distribution, and (c) you retain without modification any
copyright, patent, trademark, or attribution notices that are present in the Work.

3.2 Derivative Works. You may specify that additional or different terms apply to the use, reproduction, and
distribution of your derivative works of the Work (“Your Terms”) only if (a) Your Terms provide that the use
limitation in Section 3.3 applies to your derivative works, and (b) you identify the specific derivative works
that are subject to Your Terms. Notwithstanding Your Terms, this License (including the redistribution
requirements in Section 3.1) will continue to apply to the Work itself.

3.3 Use Limitation. The Work and any derivative works thereof only may be used or intended for use
non-commercially. Notwithstanding the foregoing, NVIDIA and its affiliates may use the Work and any derivative
works commercially. As used herein, “non-commercially” means for research or evaluation purposes only.

3.4 Patent Claims. If you bring or threaten to bring a patent claim against any Licensor (including any claim,
cross-claim or counterclaim in a lawsuit) to enforce any patents that you allege are infringed by any Work, then
your rights under this License from such Licensor (including the grant in Section 2.1) will terminate immediately.

3.5 Trademarks. This License does not grant any rights to use any Licensor’s or its affiliates’ names, logos,
or trademarks, except as necessary to reproduce the notices described in this License.

3.6 Termination. If you violate any term of this License, then your rights under this License (including the
grant in Section 2.1) will terminate immediately.

4. Disclaimer of Warranty.

THE WORK IS PROVIDED “AS IS” WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, EITHER EXPRESS OR IMPLIED, INCLUDING
WARRANTIES OR CONDITIONS OF M ERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE, TITLE OR NON-INFRINGEMENT. YOU
BEAR THE RISK OF UNDERTAKING ANY ACTIVITIES UNDER THIS LICENSE.

5. Limitation of Liability.

EXCEPT AS PROHIBITED BY APPLICABLE LAW, IN NO EVENT AND UNDER NO LEGAL THEORY, WHETHER IN TORT (INCLUDING
NEGLIGENCE), CONTRACT, OR OTHERWISE SHALL ANY LICENSOR BE LIABLE TO YOU FOR DAMAGES, INCLUDING ANY DIRECT,
INDIRECT, SPECIAL, INCIDENTAL, OR CONSEQUENTIAL DAMAGES ARISING OUT OF OR RELATED TO THIS LICENSE, THE USE OR
INABILITY TO USE THE WORK (INCLUDING BUT NOT LIMITED TO LOSS OF GOODWILL, BUSINESS INTERRUPTION, LOST PROFITS OR
DATA, COMPUTER FAILURE OR MALFUNCTION, OR ANY OTHER COMM ERCIAL DAMAGES OR LOSSES), EVEN IF THE LICENSOR HAS BEEN
ADVISED OF THE POSSIBILITY OF SUCH DAMAGES.
```

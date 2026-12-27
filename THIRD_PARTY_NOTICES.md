# 第三方组件与许可说明

本项目采用 MIT License（见 `LICENSE`）。以下为本项目分发/依赖的第三方组件，各自遵循上游许可；原始许可文本与版权声明保留在对应文件或上游包中。

| 组件 | 用途 | 许可 |
|---|---|---|
| ExcelJS | 浏览器端读写 Excel | MIT |
| JSZip 3.10.1 | 数据包 zip 打包/解包 | MIT or GPLv3（双许可，本项目按 MIT 使用） |
| pdf-lib | 生成 A5 票据 PDF | MIT |
| PDF.js | 读取发票 PDF 文本层 | Apache-2.0 |
| ONNX Runtime Web 1.17.3 | 浏览器/WebView 离线 OCR 推理 | MIT |
| PaddleOCR PP-OCRv5 mobile 模型（det / rec）与 cls 模型 | Android / HarmonyOS Web 兜底离线 OCR（检测、方向分类、识别完整流程） | Apache-2.0（PaddleOCR 上游） |
| PaddleOCR.js 检测/识别后处理思路参考 | DB 后处理、框裁切与 CTC 解码实现参考（本项目用纯 JS 重写） | Apache-2.0 |
| Capacitor 6（Core / Android / CLI / App / Camera / Filesystem / Share） | Android 原生壳 | MIT |
| Flask | Windows 版本地 Web 服务 | BSD-3-Clause |
| openpyxl | Windows 版 Excel 读写 | MIT |
| Pillow | 图片处理 | HPND |
| pypdf | PDF 处理 | BSD-3-Clause |
| RapidOCR 3.10.1 + PP-OCRv6 small 模型 / onnxruntime | Windows 10/11 便携版离线 OCR（det + cls + rec） | Apache-2.0 / MIT |
| rapidocr_onnxruntime 1.3.24 / onnxruntime 1.16.3 | Windows 7 兼容版保留的原离线 OCR 引擎 | Apache-2.0 / MIT |
| PyInstaller | Windows 可执行文件打包 | GPL-2.0-or-later（含 bootloader exception） |

注意：

- 本项目仅对自身编写的代码与文档授予 MIT License；上述第三方组件仍受其各自许可证约束。
- 各种第三方许可的完整条款请以对应项目仓库及随包文件为准；再分发时请保留原版权与许可声明。
- Windows 版本的 Python 依赖由源码运行环境提供；Android 依赖版本见 `android/package.json` 与 `android/pnpm-lock.yaml`；鸿蒙工程依赖见 `harmony/oh-package.json5` 与 `harmony/oh-package-lock.json5`。

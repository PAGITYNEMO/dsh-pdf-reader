# PDF 阅读器（DSH 插件）

让 DSH 的模型直接读取 PDF：逐页提取正文，附带标题、作者和目录，支持页码范围与输出上限；没有文本层的扫描件会自动 OCR（中英文）。插件以 Host 工具 `pdf_read` 的形式注册到当前 profile，所有会话和子代理都能调用。

## 功能

- `pdf_read` 工具：按页返回文本，页与页之间带 `--- Page N ---` 标记。
- 页码范围：`all`、`3`、`1-5`、`1,4,7-9`（超出末页会截断并提示）。
- 输出上限：默认 30000 字符；达到上限时返回继续阅读的页码。
- 目录与元数据：有书签的 PDF 会列出目录及页码；有标题/作者时一并返回。
- 扫描件 OCR：
  - 默认 `ocr="auto"`：逐页检查文本层，缺失或过薄时用 PDFium 渲染该页、Tesseract 识别。
  - 混合文档逐页判断，数字页不会白跑 OCR。
  - 内置 `chi_sim`（简体中文）与 `eng`（英文）语言数据，默认 `chi_sim+eng`。
  - `ocr="always"` 可强制重做 OCR（文本层乱码时有用）；`ocr="never"` 只用文本层。
- 加密 PDF：用 `password` 参数打开；仅 owner 密码的 PDF 无需密码。
- 中文：内置 CJK CMap 与标准字体数据，支持 `Identity-H`、预定义 CMap 和 ToUnicode 字体。
- 失败可读：文件不存在、不是 PDF、密码错误、超过 128 MB 等都有明确错误信息。

## 安装

要求 DSH `0.3.0-rc.2` 或兼容的 `0.3.x`。在 DSH 中打开 **插件 → 添加插件**，
输入仓库地址 `https://github.com/PAGITYNEMO/dsh-pdf-reader`，安装后点**立即启用**。
命令行等价写法：

```powershell
dsh plugin --profile desktop add --ignore-scripts github:PAGITYNEMO/dsh-pdf-reader
```

`--ignore-scripts` 会跳过 `tesseract.js` 的可选 postinstall（仅 opencollective 捐赠提示），
不影响 OCR。若通过 DSH 插件页安装，pnpm 可能提示拦截了 `tesseract.js@7.0.0` 的构建脚本，
此时选择**允许这些脚本并重试**即可。

也可以先克隆再作为本地插件安装：

```powershell
git clone https://github.com/PAGITYNEMO/dsh-pdf-reader.git
cd dsh-pdf-reader
npm install --omit=dev --ignore-scripts   # 仅安装 OCR 的 tesseract.js@7.0.0
```

然后在 DSH 插件页从本地目录添加，或向代理请求
`plugin_manager action=install_bundle target="<克隆目录的绝对路径>"`。
安装后 `pdf_read` 会出现在工具列表中；插件管理页会显示“PDF 阅读器”和图标。
卸载/禁用 bundle 即可移除工具。

PDFium 的 WASM、pdf.js、CMap、标准字体、Tesseract 中英文语言数据和
`tesseract.js@7.0.0` 的版本均由仓库锁定。首次使用 OCR 时若采用本地克隆安装，
请确认上一步的 `npm install` 已成功；通过 DSH 的 GitHub 安装方式会由 pnpm
自动安装该依赖。识别在本机完成，运行时不联网。

## 使用

```text
pdf_read path="C:\docs\report.pdf" pages="1-3"
pdf_read path="C:\docs\scan.pdf"
pdf_read path="C:\docs\scan.pdf" pages="1-5" ocr="always" ocr_lang="chi_sim"
pdf_read path="C:\docs\manual.pdf" pages="all" max_chars=60000
pdf_read path="C:\docs\protected.pdf" pages="1" password="reader"
```

路径可以是绝对路径，也可以是相对会话工作目录的路径；读取走 profile 的 `fs` 服务，与其他文件工具一致。

从本地目录安装时，`install_bundle` 以链接（junction）方式把目录接入 profile，因此克隆目录需要保留在原位；移动或删除后需要从新位置重新安装。若把整个目录复制到别处使用，请在副本里补装运行依赖（`npm install --omit=dev --ignore-scripts`，或 `pnpm install --prod --ignore-scripts`）。

## 限制

- 只提取文本：不导出图片、不渲染页面、不读取批注或表单字段。
- OCR 面向印刷体：手写体、艺术字、竖排、复杂表格的识别质量有限；低分辨率扫描会掉字。
- OCR 单次调用有 75 秒时间预算；超出时返回已完成的页并从下一页续读。
- 单个文件上限 128 MB；单次调用文本上限 200000 字符。
- 阅读顺序以 PDF 内容流为主；极少数排版异常的 PDF 可能出现跨栏或跨页顺序不理想。

## 结构

| 路径 | 作用 |
| --- | --- |
| `index.js` | Cordis 入口，注册 `pdf_read` |
| `lib/tool.js` | 工具定义、参数校验、文件读取、结果渲染 |
| `lib/read.js` | 页码解析、逐页文本重建、OCR 策略、目录、错误映射 |
| `lib/ocr.js` | Tesseract worker 的启动与识别 |
| `lib/raster.js` | PDFium 页面渲染为灰度 PNG |
| `lib/png.js` | 无依赖的灰度 PNG 编码 |
| `lib/vendor.js` | 加载内置 pdf.js，文本模式所需的最小 DOM 垫片 |
| `vendor/` | pdf.js 5.4.296、PDFium 3.0.1（WASM）及许可证 |
| `lang/` | Tesseract 语言数据（`chi_sim`、`eng`）及许可证 |
| `locale/` | 插件管理页的中英文标题与描述 |

## 第三方

- 文本提取：[pdf.js](https://github.com/mozilla/pdf.js) 5.4.296（Apache-2.0）。
- 页面渲染：[PDFium](https://pdfium.googlesource.com/pdfium/)（BSD-3-Clause），经 [@hyzyla/pdfium](https://github.com/hyzyla/pdfium) 3.0.1（MIT）加载。
- OCR：[Tesseract.js](https://github.com/naptha/tesseract.js) 7.0.0（Apache-2.0）与 `tesseract.js-core` 7.0.0；语言数据来自 [tessdata_fast](https://github.com/tesseract-ocr/tessdata_fast)（Apache-2.0）。

完整说明与许可证副本见 `THIRD-PARTY-NOTICES.md`、`vendor/` 和 `lang/`。

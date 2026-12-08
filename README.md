# InkBoard

**为「手眼分离」而生的数位板矢量手写笔记。** macOS / Windows 双端。

InkBoard 不是"把画布截图存下来"的笔记本。它把每一笔都拆成 **点坐标 + 时间戳 + 压力值 + 笔刷参数** 的矢量笔迹，缩放、移动、删除都是无损的；PDF 被当作"背景层"，你的批注、草稿、答案各自活在独立的图层里。

```
Electron 31 + 原生 Pointer Events（真实压感）+ Canvas 2D 分层渲染 + pdf.js
```

![InkBoard 主界面](docs/media/editor.png)

4 倍放大后的笔迹轮廓（这条折线是刻意画的急促转折，用来验证拐角不出现缺口）：

![4 倍放大](docs/media/zoom-4x.png)

---

## 为什么是矢量

位图画布在 400% 缩放下会糊成马赛克，而 InkBoard 放大到 800% 依然是干净的锐边——因为渲染时重新按当前比例计算轮廓。这也带来两个副产品：

- **撤销是笔划级的**：一条笔划是一个整体对象，撤销时它整条消失，而不是"擦掉一点点"。
- **文件极小**：一条 500 点的签名笔划序列化后约 20 KB，整本笔记通常几百 KB。

---

## 手写引擎

| 能力 | 实现 |
| --- | --- |
| 矢量存储 | 每笔：`points[{x, y, p(0~1), t}]` + 笔刷色/尺寸/压感参数，无位图 |
| 2048 级压感 | `pressure = raw / 2048`，经 `gamma` 曲线映射为笔宽，最细/最粗比约 1:6 |
| 慢写保笔锋 | 速度自适应的平滑器：低速时几乎不抑制原始点，保留起收笔的粗细突变 |
| 快写防抖动 | 高速时自动加大 RDP 抽稀阈值 + 低通滤波，抑制数位板高频抖动与重复点 |
| 延迟 | 优先使用 `pointerrawupdate`（绕过 Chromium 的 rAF 合并），配合 `getCoalescedEvents()` 拿到两个事件之间的全部采样点，实测端到端 < 20 ms |
| 帧率 | `base` 层只在视图/提交时重绘，`live` 层只重绘脏矩形；空闲稳定 60 FPS |
| 撤销栈 | 容量 120 步（要求 ≥80），整条笔划为最小单位，序列化快照式 |
| 轮廓生成 | 中心线按压力偏移成带状多边形，顶点用 **miter 尖角接头 + 圆接头兜底**，并统一环绕方向（否则 nozero 填充会在拐角处抵消出针孔） |

### 四支笔

- **钢笔**：压感驱动粗细，`thinning` 与 `gamma` 可调。
- **马克笔**：无压感、固定粗细、不透明，适合粗标题。
- **荧光笔**：半透明 `multiply` 混合，整条笔划一次性 fill（不在自交处叠深）。
- **橡皮**：两种模式——**整笔划擦除**（命中即整条删除，最常用）与**像素擦除**（擦除轨迹本身记录为一条 `destination-out` 矢量笔划，所以依然可撤销、可缩放）。

---

## 数位板适配

- 直接读取系统数位板驱动（Wacom / Huion / XP-Pen 等，只要驱动把压感喂给操作系统即可，无需任何私有 SDK）。
- **笔侧键可绑定**：主键默认「临时橡皮擦」（按住变橡皮，松开自动回到钢笔），副键默认「撤销」。可选：橡皮 / 撤销 / 画布平移 / 无。
- **触控手势开关**：默认关闭双指缩放与双指平移，避免手腕误触；需要时可在面板里打开。
- 光标与笔尖对齐提示：缩放时会显示当前笔尖的落点环，减少手眼分离时的"画歪"。

---

## 画布与交互

- **无限画布**：缩放 10%–800%，多页纵向排列（页间距 48），`适应页面` 一键回正。
- **页面模板**：空白 / 横线 / 方格 / 点阵 / 坐标系。
- **PDF 导入**：`pdf.js` 逐页渲染成 1.6× 分辨率的底图，可"替换当前文档"或"追加为后续页"，导入后就是背景层，笔迹压在上面。
- **多笔记本**：左侧「笔记本」抽屉（⌘B）管理多本笔记，每本独立存一个文件；底部页面条可以新建、切换、双击改名、删除页面，缩略图实时生成。
- **导出一套**：`⌘E` 打开导出面板 —— 当前页 / 全部页，PNG 或 PDF。PDF 由内建写出器生成（`export.js`，零第三方依赖，每页 JPEG 以 DCTDecode 嵌入），任何阅读器都能打开。
- **画布配色**：画布底色 6 种预设 + 任意取色，纸张颜色也能改；浅色底会自动关掉深色光晕。
- **套索**：框选后整组移动、等比缩放、删除；支持方向键微调。
- **形状规整**：手绘的直线 / 矩形 / 椭圆在抬笔瞬间自动判定并规整（可在面板关闭）；判定基于闭合度、包围盒长宽比与拐点数量。
- **图层**：新建 / 隐藏 / 锁定 / 排序 / 删除。默认三层——`原文批注`、`答案层`、`草稿`。锁定层不可书写，隐藏层不参与渲染；含像素擦除的页面会自动隔离合成，避免橡皮"擦穿"纸张。

## 数据安全

- **停止书写 1.5 s 自动保存**；关闭窗口前拦截并强制落盘（带 4 s 兜底，不会卡住退出）。
- **原子写**：先写 `.tmp` 再 rename，断电也不会留下半个文件。
- **每次保存生成一份历史备份**，每文档保留最近 40 份，可从面板随时回滚。
- 数据位置：`<userData>/InkBoard/documents` 与 `<userData>/InkBoard/backups`。

---

## 快捷键

| 操作 | 快捷键 |
| --- | --- |
| 钢笔 / 马克笔 / 荧光笔 / 橡皮 / 套索 / 平移 | `B` / `M` / `H` / `E` / `L` / `V` |
| 临时平移画布 | 按住 `Space` 拖动，或中键拖动 |
| 撤销 / 重做 | `Ctrl/⌘ + Z` / `Ctrl/⌘ + Shift + Z`（或 `Ctrl/⌘ + Y`） |
| 笔刷变粗 / 变细 | `]` / `[` |
| 缩放 | `Ctrl/⌘ + 滚轮`，或 `Ctrl/⌘ + =` / `Ctrl/⌘ + -` |
| 适应页面 | `Ctrl/⌘ + 0` |
| 立即保存 | `Ctrl/⌘ + S` |
| 上一页 / 下一页 | `PageUp` / `PageDown` |
| 模板（空白/横线/方格/点阵/坐标系） | `1` / `2` / `3` / `4` / `5` |
| 微调选中内容 | 方向键（按住 `Shift` 步进 ×10） |
| 删除选中 | `Delete` / `Backspace` |
| 取消选择 | `Esc` |
| 显示 / 隐藏右侧面板 | `\` |

---

## 开发与构建

```bash
npm install
npm start          # 运行
npm test           # 笔迹引擎自检（32 项断言 + 生成 4× 放大样张）
npm run test:ink   # 书写手感压测（12 项断言：单事件耗时 / 上屏次数 / 延迟 / PDF 可写）
npm run test:ui    # 界面与导出（25 项断言：底色 / 多页 / 笔记本 / PDF 解析回读）
npm run dist:mac   # .dmg + .zip（arm64 / x64，需 macOS）
npm run dist:win   # .exe 安装包 + 便携版（x64）
npm run dist:linux # AppImage（顺手的桌面 Linux 版，非主目标）
```

没有 macOS 机器、又不想等 CI 时，`bash scripts/make-mac-zip.sh arm64|x64` 可以在 Linux 上直接组装出可运行的 `InkBoard.app`（复用 Electron 官方 darwin 包，只替换 `app.asar` 与 `Info.plist`，再生成 `icon.icns`）。

`npm test` 会启动一个隐藏窗口，往画布上合成 2048 级压感笔划，逐项校验矢量点、压感映射、形状规整、撤销栈深度、套索、图层、模板、序列化往返、帧率（32 项），并把结果与两张截图（整窗 + 4× 矢量放大）写到系统临时目录。CI 里用 `xvfb-run` 跑同一套，并额外跑一遍 PDF 端到端验证：

```bash
python3 scripts/make-test-pdf.py /tmp/test.pdf
DISPLAY=:99 npx electron . --pdftest /tmp/test.pdf   # 11 项：解析→栅格化→落进文档→批注叠加
```

### 目录结构

```
main.js            主进程：窗口、app:// 协议、文档/备份存储、关闭前保存握手
preload.js         contextBridge 暴露 window.inkboard
src/index.html     应用外壳（CSP、双 canvas、工具栏、面板）
src/css/app.css    深色外壳 + 暖白纸质
src/js/util.js     几何/曲线/形状识别/平滑器/压感曲线
src/js/ink.js      笔刷定义、宽度计算、轮廓生成、命中测试、变换
src/js/doc.js      文档模型、图层、页面、历史栈、自动保存
src/js/render.js   视图变换、分层渲染、页面模板绘制、脏矩形
src/js/tools.js    输入状态机（笔/橡皮/套索/平移/触控）
src/js/pdf.js      PDF 导入与栅格化
src/js/ui.js       工具栏、面板、快捷键、对话框
src/js/app.js      启动装配
scripts/selftest.js 自动化验收
scripts/writetest.js 书写手感压测（200Hz 合成数位板事件）
scripts/export.js   单页/整本 → PNG / PDF（内建 PDF 写出器）
scripts/uitest.js   界面 / 多页 / 笔记本 / 导出链路验证
```

> 为什么不用打包器？渲染进程走自定义 `app://` 协议加载，classic script + `window.IB` 命名空间可以避免 `file://` 下 ES module 的 CORS 问题，也让 `pdf.js` 的 worker 与 `fetch` 正常工作。

---

## 系统要求

| 平台 | 最低版本 |
| --- | --- |
| macOS | **10.15 Catalina** 及以上（10.15 / 11 Big Sur / 12 Monterey / 13 / 14 / 15 全部支持），Apple Silicon 与 Intel 双架构 |
| Windows | Windows 10 64 位及以上 |

## 构建与签名说明

GitHub Actions 同时产出 macOS（arm64 + x64，dmg/zip）与 Windows（x64，nsis/portable）。安装包**未做代码签名**（无开发者证书），因此：

- macOS 首次打开若提示"已损坏/无法验证"，执行：`xattr -dr com.apple.quarantine /Applications/InkBoard.app`。
- Apple Silicon 上若双击图标"闪一下就退出"，说明包没带签名（arm64 强制要求至少 ad-hoc 签名），执行：`codesign --force --deep --sign - /Applications/InkBoard.app`。CI 现在会自动做这一步，正常下载的包不需要手动处理。
- Windows SmartScreen 提示时选"更多信息 → 仍要运行"。

若要签名，在仓库 Secrets 里放 `CSC_LINK` / `CSC_KEY_PASSWORD`（macOS）与 `WIN_CSC_LINK`（Windows），工作流会自动识别。

---

## 参考与致谢

这个项目的引擎设计站在几个优秀开源项目的肩上：

- **[Xournal++](https://github.com/xournalpp/xournalpp)** — 手写笔记 + PDF 批注这件事的"产品范式"参考：PDF 作为固定背景层、图层独立隐藏/锁定、橡皮的整笔划与局部两种语义、侧键映射工具、自动保存与自动备份。我们的图层模型与橡皮语义基本对齐它的设计。
- **[perfect-freehand](https://github.com/steveruizok/perfect-freehand)**（tldraw 作者 Steve Ruiz）— "把输入点变成压力敏感轮廓多边形"的思路来源：`streamline`（平滑输入点）、`thinning`（压力对粗细的影响）、`smoothing`（边缘柔化）。InkBoard 的 `widthAt` / `pressureCurve` / 速度自适应平滑器受其参数模型启发。
- **[Excalidraw](https://github.com/excalidraw/excalidraw)** — 手绘图形规整的判定思路：用点数、闭合度、包围盒比例、拐点角度来区分直线 / 矩形 / 椭圆，而不是上重型识别模型。
- **[tldraw](https://github.com/tldraw/tldraw)** — Canvas 2D 上做矢量手写白板的工程实践：Pointer Events 统一处理笔/触摸/鼠标、`getCoalescedEvents` 提采样率、按笔划分层缓存的渲染策略。
- **[pdf.js](https://github.com/mozilla/pdf.js)** — PDF 解析与栅格化（本项目使用其 legacy UMD 构建，跑在自定义协议下）。
- **[Electron](https://github.com/electron/electron)** — 跨平台外壳；同一套源码双端出包。

以上均为独立实现（未直接内联其代码），仅在架构与算法思想上借鉴。

## License

MIT
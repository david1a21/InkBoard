# InkBoard

**为「手眼分离」而生的数位板矢量手写笔记。** macOS / Windows 桌面端 + iOS / Android 手机端。

InkBoard 不是"把画布截图存下来"的笔记本。它把每一笔都拆成 **点坐标 + 时间戳 + 压力值 + 笔刷参数** 的矢量笔迹，缩放、移动、删除都是无损的；PDF 被当作"背景层"，你的批注、草稿、答案各自活在独立的图层里。

```
Electron 31 + 原生 Pointer Events（真实压感）+ Canvas 2D 分层渲染 + pdf.js
```

![InkBoard 主界面](docs/media/editor.png)

4 倍放大后的笔迹轮廓（这条折线是刻意画的急促转折，用来验证拐角不出现缺口）：

![4 倍放大](docs/media/zoom-4x.png)

v1.2 的六种笔、文字工具与全屏沉浸：

![六种画笔](docs/media/brushes.png)

![文字工具](docs/media/text.png)

![全屏](docs/media/zen.png)

---

## 手机端（iOS / Android）

手机和平板上的 InkBoard 不是"另一个应用"，而是**同一份核心的另一层壳**：`src/js` 里的笔迹、渲染、文档、存储全部原样复用，只重写"谁来接收手指"和"界面长什么样"。所以手机写下的笔记和电脑端是**同一个 JSON 格式**，开启云同步后两端看到的是同一批笔记本。

| | 桌面端 | 手机端 |
| --- | --- | --- |
| 定位 | 全套编辑（套索、图层、PDF 导入、PPTX/PNG/PDF 导出） | 随身记笔记（写、擦、翻页、缩略图、云同步） |
| 输入 | 数位板压感 + 鼠标 + 键盘 | 单指书写、双指缩放/平移、Apple Pencil / 手写笔压感 |
| 外壳 | Electron 31 | Capacitor 7（原生 WebView 容器） |

手机端的手势约定很简单：**一根手指写字，两根手指缩放和翻页**。用了笔之后的 1.2 秒内，手指会优先当作平移，避免落在屏幕上蹭出一道线。

构建方式是"网页资源 + 原生工程"，所以 iOS 端不需要 Apple 开发者账号也能出包：

```bash
node scripts/build-mobile.js      # 把共享核心 + 手机外壳拼成 apps/mobile/www
cd apps/mobile
npm install
npx cap sync android              # 或 npx cap sync ios（需 macOS）
npx cap open android              # 用 Android Studio 跑
```

CI 里已经挂好两条流水线：`.github/workflows/mobile-android.yml` 出可直接安装的 APK，`.github/workflows/mobile-ios.yml` 在 macOS runner 上用 `CODE_SIGNING_ALLOWED=NO` 编出**未签名 ipa**。未签名的 ipa 想装进 iPhone，得你自己用 Sideloadly / AltStore 之类工具签一次（免费 Apple ID 就够）。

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

### 六支笔

| 笔 | 性格 | 参数 |
| --- | --- | --- |
| **钢笔** | 默认，起收笔有明显粗细反差 | `minRatio .18` · `gamma 1.25` |
| **针管笔** | 细而等粗，写小字、画表格 | 宽度与压感无关 |
| **铅笔** | 带颗粒感，越压越黑 | `minRatio .46` · `gamma 1.05` · `grain .34` |
| **毛笔** | 压感极强，重按出飞白 | `minRatio .05` · `gamma 1.9` |
| **马克笔** | 实色、等粗，适合标题 | 宽度与压感无关 |
| **荧光笔** | 半透明 `multiply`，整条一次性 fill（不在自交处叠深） | `multiply .34` |

- **铅笔的颗粒是确定性的**：用点索引算一个伪随机宽度抖动（`sin(i*12.9898+4.1414)*43758.5453`），同一个索引永远同一个宽度，所以实时增量绘制和抬笔后整笔重绘长得一模一样，不会"闪一下"。
- **橡皮**：两种模式——**整笔划擦除**（命中即整条删除，最常用）与**像素擦除**（擦除轨迹本身记录为一条 `destination-out` 矢量笔划，所以依然可撤销、可缩放）。

### 手感可调

面板「画笔」页给了三档预设，一键切换，也可以自己拧滑杆：

- **精准**：平滑 0.28 / 压感 1.00 —— 手稳、想要真实笔锋时用；
- **标准**：平滑 0.50 / 压感 1.15 —— 默认；
- **顺滑**：平滑 0.72 / 压感 1.28 —— 数位板抖、或者本来就想要圆润线条。

几个实现上的细节，都是"写起来顺手/不顺手"的分界线：

- **抬笔把笔迹补到真实落点**：平滑滤波会让笔迹落后笔尖几个像素，收笔那一刻主动补一个原始采样点，连笔和点画才不会"差一小截"。
- **抬笔后按 Catmull-Rom 细分中心线**（`ink.densify`，按点数自动选 3/2/1 步），曲线更顺、拐角不缺肉；铅笔和关掉平滑的笔划走 1 步，保证点索引不变、颗粒不闪。
- **荧光笔能边写边长**：`multiply` 的笔刷不能增量上屏，必须整条重绘——但重绘前一定要让 Path2D 缓存失效，否则写到一半就"卡住不再增长"（v1.2 修掉的真 bug）。
- **工具条上的笔图标跟随前景色**，弹层里才显示笔刷真实颜色，深色栏上不会出现"看不见的深墨色图标"。

---

## 数位板适配

- 直接读取系统数位板驱动（Wacom / Huion / XP-Pen 等，只要驱动把压感喂给操作系统即可，无需任何私有 SDK）。
- **笔侧键可绑定**：主键默认「临时橡皮擦」（按住变橡皮，松开自动回到钢笔），副键默认「撤销」。可选：橡皮 / 撤销 / 画布平移 / 无。
- **触控手势开关**：默认关闭双指缩放与双指平移，避免手腕误触；需要时可在面板里打开。
- 光标与笔尖对齐提示：缩放时会显示当前笔尖的落点环，减少手眼分离时的"画歪"。

---

## 画布与交互

- **无限画布**：缩放 10%–800%，多页纵向排列（页间距 48），`适应页面` 一键回正。
- **图形与思维导图**：笔尖按住半秒弹出一圈形状（矩形 / 圆角框 / 椭圆 / 三角 / 菱形 / 箭头 / 直线 / 便签），朝某个方向甩一下松手就插入；也可按 `S` 直接呼出、按 `N` 建导图。图是矢量的，八个控制点调大小，双击进去改字。图形铺在笔迹**下面**当底稿，所以在框里手写不会被白底盖住；笔还握着时点框内部是写字、贴着边框才是挪框。导图自动左右分栏、父节点垂直居中、长到页边自动挪回纸内；`Tab` 加子节点 / `Enter` 加同级 / 拖节点换父级 / 外侧小圆折叠 / 右键换五套配色。图形和导图都进 PNG、PDF、PPTX、Word 的页面版导出，也进全文查找。
- **页面模板**：空白 / 单行本 / 方格 / 点阵 / 坐标系。**默认是空白，不带任何线**；想要本子那种感觉，切到「单行本」还能自己调行距（28–80）和左侧页边线（红色竖线），两个都在 面板 → 页面 里，随时关掉。
- **PDF 导入**：`pdf.js` 逐页渲染成 1.6× 分辨率的底图，可"替换当前文档"或"追加为后续页"，导入后就是背景层，笔迹压在上面。
- **多笔记本**：左侧「笔记本」抽屉（⌘B）管理多本笔记，每本独立存一个文件；底部页面条可以新建、切换、双击改名、删除页面，缩略图实时生成。**页面条可一键隐藏**（`⌃⇧P`，或面板 → 页面 → 「显示底部页面缩略条」），藏掉后画布会向下铺满整窗，需要时再用顶栏页码或 `PageUp` / `PageDown` 翻页。
- **文字工具**（`T`）：点画布任意位置直接输入，五种字体栈（系统 / 无衬线 / 衬线 / 楷体 / 等宽）、字号、加粗、斜体、左中右对齐、独立颜色；点已有文字进入编辑，按住拖动可以搬位置（挪动不足 4 px 视为"想改字"）。文字是矢量对象，随页面存盘，也一起进 PNG / PDF / 缩略图导出。
- **精简界面**：顶栏只剩「文档标题 + 保存状态 / 撤销重做 / 页码 / 缩放 / 导出 / 全屏 / 设置」这一行；右侧所有功能收进齿轮打开的**设置抽屉**，分「画笔 / 页面 / 外观 / 资料」四页，`⌘,` 或 `\` 开关。
- **全屏沉浸**：`F11` 或 `⌃⌘F`，顶栏与页面条高度压到 0、抽屉收起，**左侧画笔条和 HUD 保留**，右下角留一个「退出全屏」胶囊。`Esc` 也能退。
- **导出一套**：`⌘E` 打开导出面板 —— 当前页 / 全部页，PNG / PDF / **PPTX**。PDF 由内建写出器生成（`export.js`，零第三方依赖，每页 JPEG 以 DCTDecode 嵌入）；PPTX 由 `pptx.js` 现场拼 OOXML + ZIP（同样是零第三方依赖，每页一张满幅幻灯片，PowerPoint / Keynote / WPS / Google Slides 都能打开），另有 **16:9 放映版**把整本转成宽屏、页面等比居中不拉伸。
- **画布配色**：画布底色 6 种预设 + 任意取色，纸张颜色也能改；浅色底会自动关掉深色光晕。
- **套索**：框选后整组移动、等比缩放、删除；支持方向键微调。圈到的范围跨图层、跨文字也认，复制出来的副本会自己处于选中状态。
- **英文自动纠错（可关）**：手写认出来的英文单词会再过一遍两万词的词表——字形模型分不清的 i/l、o/0、u/v 会被纠正（`teh → the`、`physica1 → physical`），专有名词（Renaissance / Habsburg / Bretton）不会被硬改，纠过的词在面板里标蓝，点开第一项就是「原样」可以反悔。设置里「输入与手势 → 英文自动纠错」能关。
- **手写识别（可关）**：套索圈住手写 → 工具条「识别」，圈里的笔迹切成一个个字，给出候选，点一下换字，最后一键换成能复制、能搜索的文本。全程离线：3817 个常用字 + 字母数字的骨架库按需加载（第一次约 160ms），认过的字会记进你自己的笔迹模板库，越用越准。设置里「输入与手势 → 手写识别」可以关掉。
- **学习卡（间隔重复）**：套索圈住要背的那一段 → 工具条「卡片」，圈住的内容自动当答案，正面写要回想的问题；复习时只有到期的卡出现，答错这一轮再来，答对隔 1 天 → 3 天 → 7 天。卡片跟着笔记存档走，也能导出 CSV 给 Anki。
- **PDF 目录**：导入 PDF 时一并读出它自带的书签大纲，面板 → 页面 →「打开目录」按章节跳转，条目右侧标着页码。
- **手绘直线自动变直（默认关闭）**：打开后，手绘的直线 / 矩形 / 椭圆会在抬笔瞬间被判定并修正成标准图形（判定基于闭合度、包围盒长宽比与拐点数量）。**默认是关的** —— 写字时笔迹被悄悄改正很出戏；要用就去 面板 → 画笔 里打开那个开关。
- **笔可以直接点界面**：工具条、面板、弹层不再吃笔尖事件。数位板模式下换笔、拖滑块、点按钮全都正常，不会"点一下多出一个小圆点"。
- **云同步（可选，两种后端）**：
  - **WebDAV**：用自己的网盘目录（坚果云 / 群晖 / Nextcloud / 任意标准 WebDAV）当同步盘，不用注册新账号。填服务器地址、远端文件夹、账号、**应用密码**（坚果云要用应用密码，不是登录密码）。
  - **Cloudflare**：自己的 Workers KV + `worker/` 里那个几十行的接口，填同步地址和一个口令。KV **不用绑银行卡**（1GB 存储、每天 10 万次读，个人够用），笔记只存在你自己账号里。地址建议挂在 Pages 站点上（`https://<项目>.pages.dev/api`），因为 `workers.dev` 在国内常被 DNS 污染。搭法见 [`worker/README.md`](worker/README.md)。
  - 两种都先「测试连接」再「立即同步」；双向合并规则：本地有远端没有就上传，远端有本地没有就下载，时间戳说远端更新时**先比内容**（只是时间戳不同不会白覆盖一遍），真的不一样才按新的赢、旧的先备份。可选「保存后自动同步」，20 秒内只跑一次。网络请求在主进程用 `fetch` 发，绕开 CORS；密码/口令只存在本机 localStorage。
- **图层（可选，默认不用管）**：新文档只有一层「笔记」，抬笔就写，不用先想"这笔该落在哪层"。需要时在面板 → 页面 → **进阶：图层** 里新建 / 隐藏 / 锁定 / 排序 / 删除；旧文档原有的多层结构照常打开。锁定层不可书写，隐藏层不参与渲染；含像素擦除的页面会自动隔离合成，避免橡皮"擦穿"纸张。

## 界面布局：经典 / Xournal

两套布局共用同一份 DOM，只切 `body.layout-xo` 这个 class，工具条和页面条靠 flex 方向换位置：

- **经典**（默认）：工具栏在左侧竖排，页面缩略条在底部横排
- **Xournal**：工具栏横排到顶部，页面缩略条在左侧竖排，缩略图放大到 74×100（Retina 下按 196px 出图）

设置在「外观 → 界面布局」，偏好存在 `localStorage['inkboard.ui'].layout`。切换后会自动 `resize()` + `refreshRect()` + 重新居中当前页，因为画布可用宽度变了。Xournal 布局下 `IB.render.gutterTop = 56`，`fitPage` / `centerOnPage` 按「可用高度 = cssH - gutterTop」居中，页面顶端不会被顶部那条工具挡住。

性能 HUD（延迟 / 帧率 / 压感）默认关闭，`⌘⇧H` 或设置里「显示性能 HUD」随时开；点 HUD 本身也能收起。老笔记里早期默认写进去的 `showHud: true` 会在升级时被关一次（`hudV2` 标记），之后手动打开就不再覆盖。

## 更新机制：改一行不用重装

安装包里有 Chromium 和 Node，一百多兆；而平时改的往往只是界面里的一两个文件。所以界面层（`src/**`）走**文件级热更新**：

- 站点上放一份 `code/manifest.json`，列出每个文件的 sha256
- 启动时（可在设置里关）拉一次清单，和本地实际内容逐个比 hash
- 只下载 hash 不一致的文件，通常是十几 KB；写完重启即生效
- 出问题点「回滚」，覆盖目录一删就回到安装包自带的版本

怎么知道有更新：启动 3.5 秒后静默比一次（只拉清单，不下文件）。真有差异时**顶栏齿轮左边冒出一个循环箭头图标**，带一颗铜点，底部飘一句「1 个文件 · 10 KB」；点箭头直接打开设置并滚到更新区，一个按钮下完重启生效。同一个版本只提醒一次（记在 `localStorage['inkboard.update.seen']`），不会每次开机都烦你。

**`shell` 字段不是版本号自动同步**：清单里 `shell` 的语义是「这份界面代码要求的最低安装包版本」，客户端拿它和自己的安装包版本比，更高才会提示「建议装新包」。它由 `make-code-manifest.js` 用 `main.js` / `preload.js` / `updater.js` 三个文件的合并 hash 当指纹来判定，指纹写在 `docs/code/shell.json`：指纹没变就沿用上次的壳版本，只有真改了主程序才涨到当前版本。这样改一行 CSS 绝不会把用户骗去重下一百多兆。（反过来说，真改了主程序请顺手把 `package.json` 版本号升上去，否则同版本号下 `cmpVer` 比不出来。）

覆盖文件放在 `<userData>/InkBoard/code/src/...`，`main.js` 的 `app://` 协议对 `src/` 前缀优先取这个目录，缺的回落到安装包，所以只覆盖一个文件也能正常跑。主进程（`main.js` / `preload.js` / `updater.js`）热更新覆盖不到，那种改动仍然要装新包，清单里的 `shell` 字段会把这件事标出来。

```bash
npm run code      # 生成 docs/code/manifest.json 与静态文件
npm run deploy    # 生成 + 发到 Cloudflare Pages（CI 里推到 main 会自动做）
npm run test:update
```

## 数据安全

- **停止书写 1.5 s 自动保存**，落盘放到浏览器空闲时跑（`requestIdleCallback`），书写高峰不跟渲染抢主线程；关闭窗口前拦截并强制落盘（带 4 s 兜底，不会卡住退出）。
- **原子写**：先写 `.tmp` 再 rename，断电也不会留下半个文件。
- **每次保存生成一份历史备份**，每文档保留最近 40 份，可从面板随时回滚。
- 数据位置：`<userData>/InkBoard/documents` 与 `<userData>/InkBoard/backups`。

---

## 快捷键

| 操作 | 快捷键 |
| --- | --- |
| 钢笔 / 马克笔 / 荧光笔 | `B` / `M` / `H` |
| 循环换下一支笔 | `X` |
| 橡皮 / 文字 / 套索 / 平移 | `E` / `T` / `L` / `V` |
| 临时平移画布 | 按住 `Space` 拖动，或中键拖动 |
| 撤销 / 重做 | `Ctrl/⌘ + Z` / `Ctrl/⌘ + Shift + Z`（或 `Ctrl/⌘ + Y`） |
| 笔刷变粗 / 变细 | `]` / `[` |
| 缩放 | `Ctrl/⌘ + 滚轮`，或 `Ctrl/⌘ + =` / `Ctrl/⌘ + -` |
| 适应页面 | `Ctrl/⌘ + 0` |
| 立即保存 | `Ctrl/⌘ + S` |
| 上一页 / 下一页 | `PageUp` / `PageDown` |
| 显示 / 隐藏底部页面条 | `Ctrl/⌘ + Shift + P` |
| 模板（空白/横线/方格/点阵/坐标系） | `1` / `2` / `3` / `4` / `5` |
| 图形工具 / 思维导图工具 | `S` / `N` |
| 导图加子节点 / 加同级 | `Tab` / `Enter` |
| 删掉选中的图形或节点 | `Delete` |
| 微调选中内容 | 方向键（按住 `Shift` 步进 ×10） |
| 删除选中 | `Delete` / `Backspace` |
| 取消选择 | `Esc` |
| 设置抽屉 | `Ctrl/⌘ + ,` 或 `\` |
| 全屏沉浸 | `F11` 或 `Ctrl/⌘ + ⌃ + F` |
| 导出 | `Ctrl/⌘ + E` |
| 笔记本抽屉 | `Ctrl/⌘ + B` |

---

## 开发与构建

```bash
npm install
npm start          # 运行
npm test           # 笔迹引擎自检（32 项断言 + 生成 4× 放大样张）
npm run test:ink   # 书写手感压测（12 项断言：单事件耗时 / 上屏次数 / 延迟 / PDF 可写）
npm run test:ui    # 界面与导出（25 项断言：底色 / 多页 / 笔记本 / PDF 解析回读）
npm run test:feature  # v1.2 新功能（56 项断言：六种笔 / 文字 / 全屏 / 抽屉 / 手感预设）
npm run dist:mac   # .dmg + .zip（arm64 / x64，需 macOS）
npm run dist:win   # .exe 安装包 + 便携版（x64）
npm run dist:linux # AppImage（顺手的桌面 Linux 版，非主目标）

# 手机端
node scripts/build-mobile.js                    # 生成 apps/mobile/www（桌面端核心 + 手机外壳）
python3 scripts/make-mobile-icons.py            # 从 build/icon.png 生成两端图标与启动图
cd apps/mobile && npm install && npx cap sync android
```

手机端的触摸输入层（`apps/mobile/web/js/mtools.js`）不依赖桌面那套 1000 多行的 `tools.js`——后者带着 hover、光标、套索、选择框这些手机上永远用不到的东西。但两边共用同一份 `render.js`，所以"实时层不掉帧、抬笔不空一帧"这些在桌面端踩平的坑，手机上自动继承。

没有 macOS 机器、又不想等 CI 时，`bash scripts/make-mac-zip.sh arm64|x64` 可以在 Linux 上直接组装出可运行的 `InkBoard.app`（复用 Electron 官方 darwin 包，只替换 `app.asar` 与 `Info.plist`，再生成 `icon.icns`）。

`npm run test:feature` 是新加的一套端到端验收，同样在真窗口里用合成指针事件走完整链路：六支笔是否都能真画出笔迹、压感反差、铅笔颗粒每帧一致、荧光笔重绘是否跟得上、弹层选笔、顶栏是否被砍到 9 个控件、设置抽屉四个标签、手感预设、文字的创建/渲染/命中/拖拽/改格式/撤销/存盘往返/空文字不落库，以及全屏是否藏起顶栏却保留画笔条。它还会顺手把三张截图（画笔弹层、文字工具、全屏）写到临时目录，落地页用的就是这三张。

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
src/js/shapes.js   矢量图形 + 思维导图（布局、命中、控制点、内联编辑、序列化）
src/js/render.js   视图变换、分层渲染、页面模板绘制、脏矩形
src/js/tools.js    输入状态机（六种笔/橡皮/文字/套索/平移/触控）
src/js/text.js     文字对象：字体栈、换行、测量、绘制、命中、序列化
src/js/pdf.js      PDF 导入与栅格化
src/js/ui.js       工具栏、面板、快捷键、对话框
src/js/app.js      启动装配
scripts/selftest.js 自动化验收
scripts/writetest.js 书写手感压测（200Hz 合成数位板事件）
scripts/export.js   单页/整本 → PNG / PDF（内建 PDF 写出器）
scripts/uitest.js   界面 / 多页 / 笔记本 / 导出链路验证
scripts/featuretest.js 功能验收（v1.4 共 91 项）
scripts/build-mobile.js 拼装手机端 www（共享核心 + 手机外壳）
scripts/make-mobile-icons.py 手机端图标 / 启动图生成
apps/mobile/web/   手机端外壳：index.html + mobile.css + idb/mtools/msync/mapp
apps/mobile/android Capacitor Android 工程（图标、明文 HTTP、版本号跟 package.json）
apps/mobile/ios     Capacitor iOS 工程（未签名 ipa 流水线用）
```

> 为什么不用打包器？渲染进程走自定义 `app://` 协议加载，classic script + `window.IB` 命名空间可以避免 `file://` 下 ES module 的 CORS 问题，也让 `pdf.js` 的 worker 与 `fetch` 正常工作。

---

## 系统要求

| 平台 | 最低版本 |
| --- | --- |
| macOS | **10.15 Catalina** 及以上（10.15 / 11 Big Sur / 12 Monterey / 13 / 14 / 15 全部支持），Apple Silicon 与 Intel 双架构 |
| Windows | Windows 10 64 位及以上 |
| iPhone / iPad | iOS 14 及以上（未签名包需自行侧载签名） |
| Android | Android 6.0（API 23）及以上 |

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
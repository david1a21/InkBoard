# InkBoard · Tauri 实验壳

这是一份与 Electron 版**并行保留**的实验工程，不改动 `../main.js`、`../preload.js`、`../src/` 和 Electron 打包配置。
它用系统自带的 WebView（macOS WKWebView / Windows WebView2 / Linux WebKitGTK）直接加载仓库里同一份 `src/` 界面，
通过 `bridge.js` 在内存中注入一个与 `preload.js` 同名同形的 `window.inkboard`，因此现有界面代码零改动即可运行。

## 运行

```bash
cd tauri
npm install
npm run dev          # 开发运行（读取 ../src 与 ../vendor，支持 userData/code 热更新覆盖目录）
npm run build        # 打正式安装包（体积预期比 Electron 小一个数量级）
```

Linux 需要系统依赖：`libwebkit2gtk-4.1-dev build-essential libssl-dev libayatana-appindicator3-dev librsvg2-dev patchelf`。

## 已接入 / 暂未接入

| 能力 | 状态 |
| --- | --- |
| 界面加载（app:// 协议读现有 `src/` + `vendor/`） | ✅ |
| 笔记保存 / 列表 / 读取 / 删除 / 墓碑 / 备份 | ✅ 与 Electron 同数据目录 |
| PDF 原字节外置（pdfPut / pdfGet / pdfDel / pdfList） | ✅ |
| 文件导入导出对话框、窗口控制、退出握手 | ✅ |
| 热更新覆盖目录（userData/code） | ✅ 协议层已支持，自动更新流程暂未接 |
| 云同步 / LibreOffice / 应用内更新 | ⏳ 预留 stub，界面会提示未接入 |
| 剪贴板图片 | ⏳ 待接 arboard |
| macOS 原生压感桥（NSEvent → IPC → tools.js） | 🧪 代码已写好（ObjC + Rust），待在 Mac 真机编译与 Wacom 实测 |

## 已测体积（Linux，2026-12-17）

- release 可执行文件：约 16 MB（strip 后约 11 MB）
- `.deb` 安装包（含 `src/` 与 `vendor/` 资源）：**5.35 MB**
- 对照：同版本 Electron AppImage 约 75 MB，macOS zip 解压后约 280 MB

## 数据目录

与 Electron 版一致，直接读取旧笔记：
- Linux: `~/.config/InkBoard/InkBoard`
- macOS: `~/Library/Application Support/InkBoard/InkBoard`
- Windows: `%APPDATA%\InkBoard\InkBoard`

可用环境变量 `INKBOARD_DATA_ROOT` 覆盖数据目录，`INKBOARD_APP_ROOT` 覆盖 `src/` 根目录。

/* InkBoard - main.js
 * Electron 主进程：窗口、自定义 app:// 协议、文档存储、历史备份、关闭前强制保存。
 */
'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell, Menu, protocol, net, clipboard } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const { pathToFileURL } = require('node:url');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const syncMod = require('./src/sync.js');
const updater = require('./updater.js');

const isMac = process.platform === 'darwin';
/* 历史备份的两道闸：份数 + 体积。
   只按份数限不够——一本 5MB 的笔记留 40 份就是 200MB，本子越写越大，这个数会一直涨。 */
const MAX_BACKUPS = 40;
const MAX_BACKUP_BYTES = 200 * 1024 * 1024;

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'app',
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true, bypassCSP: true }
  }
]);

let win = null;
let flushResolve = null;

/* ---------------- 存储路径 ---------------- */
/* 自检脚本要量「真实常驻内存」就绕不开强制 GC：
   不然测出来的全是还没回收的垃圾，不是产品。只在这几个测试开关下启用。 */
if (process.argv.some((a) => /^--(pdfsidecar|memtest|pantest)$/.test(a))) {
  try { app.commandLine.appendSwitch('js-flags', '--expose-gc'); } catch (_) { }
}

function dataRoot() {
  return path.join(app.getPath('userData'), 'InkBoard');
}
function docsDir() { return path.join(dataRoot(), 'documents'); }
function backupsDir() { return path.join(dataRoot(), 'backups'); }
function pdfsDir() { return path.join(dataRoot(), 'pdfs'); }
function metaDir() { return path.join(dataRoot(), 'meta'); }

async function ensureDirs() {
  await fsp.mkdir(docsDir(), { recursive: true });
  await fsp.mkdir(backupsDir(), { recursive: true });
  await fsp.mkdir(metaDir(), { recursive: true });
}

function safeId(id) {
  return String(id || 'doc').replace(/[^\w\-.]/g, '_').slice(0, 80);
}

/* ---------------- 删除记录（tombstone） ----------------
   删掉的笔记本如果只是本地没了，云同步下一轮就会把远端那份「当成新笔记」下载回来，
   表现就是「删了还在」。所以删除要在本地留一张墓碑：同步时按它删远端，
   并且在远端清单里见到这个 id 时坚决不再下载。
   墓碑本身有寿命（30 天），过期就当远端也已经干净了。 */
const TOMB_DAYS = 30;
function tombFile() { return path.join(dataRoot(), 'deleted.json'); }
async function readTomb() {
  try {
    const arr = JSON.parse(await fsp.readFile(tombFile(), 'utf8'));
    return Array.isArray(arr) ? arr : [];
  } catch (_) { return []; }
}
async function writeTomb(arr) {
  const cut = Date.now() - TOMB_DAYS * 864e5;
  const keep = (arr || []).filter((t) => t && t.id && Number(t.at) > cut);
  try {
    await fsp.mkdir(dataRoot(), { recursive: true });
    await fsp.writeFile(tombFile(), JSON.stringify(keep), 'utf8');
  } catch (_) { }
  return keep;
}
async function tombAdd(id) {
  const arr = await readTomb();
  const sid = String(id);
  const i = arr.findIndex((t) => String(t.id) === sid);
  const rec = { id: sid, at: Date.now() };
  if (i >= 0) arr[i] = rec; else arr.push(rec);
  return writeTomb(arr);
}
async function tombDrop(ids) {
  const set = new Set((ids || []).map(String));
  if (!set.size) return readTomb();
  const arr = await readTomb();
  return writeTomb(arr.filter((t) => !set.has(String(t.id))));
}

/* ---------------- 创建窗口 ---------------- */
function createWindow() {
  // 开发用：INKBOARD_WINDOW=390x844 可以把窗口开成手机尺寸做适配检查
  const winSize = (process.env.INKBOARD_WINDOW || '').match(/^(\d+)x(\d+)$/);
  win = new BrowserWindow({
    width: winSize ? Number(winSize[1]) : 1440,
    height: winSize ? Number(winSize[2]) : 920,
    minWidth: winSize ? 320 : 980,
    minHeight: winSize ? 400 : 640,
    backgroundColor: '#14120F',
    title: 'InkBoard',
    titleBarStyle: isMac ? 'hiddenInset' : 'default',
    trafficLightPosition: isMac ? { x: 18, y: 20 } : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
      // 数位板：保持高精度指针事件
      enableBlinkFeatures: 'PointerEventV1'
    }
  });

  win.loadURL('app://bundle/src/index.html');
  if (process.argv.includes('--dev')) win.webContents.openDevTools({ mode: 'detach' });

  // 关闭前强制保存
  let closing = false;
  win.on('close', (e) => {
    if (closing) return;
    e.preventDefault();
    closing = true;
    const done = () => { try { win.destroy(); } catch (_) { } };
    const timer = setTimeout(done, 4000);
    flushResolve = () => { clearTimeout(timer); done(); };
    try { win.webContents.send('app:flush'); } catch (_) { clearTimeout(timer); done(); }
  });

  if (process.argv.includes('--dev')) {
    win.webContents.on('console-message', (_e, level, message) => console.log('[renderer]', message));
  }
  win.on('closed', () => { win = null; });

  // 全屏状态同步给渲染进程（用户按 ⌃⌘F / 系统绿灯按钮也要跟上）
  win.on('enter-full-screen', () => { try { win.webContents.send('ui:fullscreen', true); } catch (_) { } });
  win.on('leave-full-screen', () => { try { win.webContents.send('ui:fullscreen', false); } catch (_) { } });
  win.webContents.on('context-menu', (e) => e.preventDefault());

  // 开发用：--pptxout <out.pptx> [--pptx169] 生成一份 PPTX 到磁盘（校验 OOXML / ZIP 是否合法）
  if (process.argv.includes('--pptxout')) {
    const outPptx = process.argv[process.argv.indexOf('--pptxout') + 1] || '/tmp/out.pptx';
    const aspect = process.argv.includes('--pptx169') ? '16:9' : 'fit';
    win.webContents.once('did-finish-load', async () => {
      await new Promise((r) => setTimeout(r, 1400));
      try {
        const code = `(async () => {
          IB.app.newDoc();
          const mk = (y) => IB.ink.create({ brush: 'pen', color: '#22252C', size: 8,
            points: Array.from({length: 60}, (_, i) => ({ x: 160 + i * 14, y: y + Math.sin(i/3)*36, p: 0.6, t: i*8 })) });
          IB.doc.addStrokes(0, IB.doc.activeLayerId, [mk(300), mk(420)], { incremental: false });
          const o = await IB.pptx.buildPptx([0], { scale: 1.4, aspect: '${aspect}' });
          return IB.exporter.bytesToB64(o.bytes) + '|' + o.slideW + 'x' + o.slideH;
        })()`;
        const res = await win.webContents.executeJavaScript(code, true);
        const parts = String(res).split('|');
        fs.writeFileSync(outPptx, Buffer.from(parts[0], 'base64'));
        console.log('PPTX_OK ' + outPptx + ' ' + fs.statSync(outPptx).size + ' slide=' + parts[1]);
      } catch (e) {
        console.error('PPTX_ERR', (e && e.stack) || e);
      }
      setTimeout(() => { try { win.destroy(); } catch (_) { } app.quit(); }, 300);
    });
  }

  // 开发用：--docxout <out.docx> [--docx-text] 生成一份 DOCX 到磁盘（校验 OOXML / ZIP 是否合法）
  if (process.argv.includes('--docxout')) {
    const outDocx = process.argv[process.argv.indexOf('--docxout') + 1] || '/tmp/out.docx';
    const mode = process.argv.includes('--docx-text') ? 'text' : 'pages';
    win.webContents.once('did-finish-load', async () => {
      await new Promise((r) => setTimeout(r, 1400));
      try {
        const code = `(async () => {
          IB.app.newDoc();
          const mk = (y) => IB.ink.create({ brush: 'pen', color: '#22252C', size: 8,
            points: Array.from({length: 60}, (_, i) => ({ x: 160 + i * 14, y: y + Math.sin(i/3)*36, p: 0.6, t: i*8 })) });
          IB.doc.addStrokes(0, IB.doc.activeLayerId, [mk(300), mk(420)], { incremental: false });
          IB.doc.addText(0, IB.doc.activeLayerId, IB.text.create({ x: 140, y: 560, w: 460,
            text: '这一行是文字元素，应当以真文字进入 Word。', size: 30, color: '#22252C' }));
          const o = await IB.docx.buildDocx([0, 0], { mode: '${mode}', scale: 1.4 });
          return IB.exporter.bytesToB64(o.bytes) + '|' + o.pages + '|' + o.images;
        })()`;
        const res = await win.webContents.executeJavaScript(code, true);
        const parts = String(res).split('|');
        fs.writeFileSync(outDocx, Buffer.from(parts[0], 'base64'));
        console.log('DOCX_OK ' + outDocx + ' ' + fs.statSync(outDocx).size + ' pages=' + parts[1] + ' images=' + parts[2]);
      } catch (e) {
        console.error('DOCX_ERR', (e && e.stack) || e);
      }
      setTimeout(() => { try { win.destroy(); } catch (_) { } app.quit(); }, 300);
    });
  }

  // 开发用：--docxin <in.docx> 读入一份 Word 并打印解析结果（校验导入链路）
  if (process.argv.includes('--docxin')) {
    const inDocx = process.argv[process.argv.indexOf('--docxin') + 1];
    win.webContents.once('did-finish-load', async () => {
      await new Promise((r) => setTimeout(r, 1400));
      try {
        const b64 = fs.readFileSync(inDocx).toString('base64');
        const code = `(async () => {
          IB.app.newDoc();
          const bytes = IB.storage.b64ToBytes(${JSON.stringify(b64)});
          const pages = await IB.docx.readDocx(bytes, IB.doc.doc.paper, () => {});
          const info = IB.docx.applyToDoc(pages, 'append');
          const d = IB.doc.doc;
          IB.render.layout(); IB.render.fitPage(info.firstIndex); IB.render.invalidate();
          const pg = d.pages[info.firstIndex] || {};
          const stored = (pg.texts && pg.texts[IB.doc.activeLayerId]) || [];
          return { pages: pages.length, docPages: d.pages.length, stored: stored.length,
            first: (pages[0] && pages[0].texts || []).slice(0, 3).map(t => (t.text || '').slice(0, 40) + '|' + Math.round(t.size) + '|' + t.align + '|' + t.font + '|w=' + Math.round(t.w) + '|x=' + Math.round(t.x) + '|y=' + Math.round(t.y)) };
        })()`;
        const res = await win.webContents.executeJavaScript(code, true);
        console.log('DOCXIN_OK ' + JSON.stringify(res));
      } catch (e) {
        console.error('DOCXIN_ERR', (e && e.stack) || e);
      }
      setTimeout(() => { try { win.destroy(); } catch (_) { } app.quit(); }, 300);
    });
  }

  // 开发用：--mobprobe <file.js> [--mobshot out.png] 在手机视口里跑手机端（apps/mobile/www）
  if (process.argv.includes('--mobprobe')) {
    const probeFile = process.argv[process.argv.indexOf('--mobprobe') + 1];
    const shotIdx = process.argv.indexOf('--mobshot');
    const shotFile = shotIdx > 0 ? process.argv[shotIdx + 1] : '';
    const mw = new BrowserWindow({
      width: 390, height: 844, show: true,
      // webSecurity 关掉只为在开发机上模拟「原生壳里 CapacitorHttp 不走 CORS」的行为
      webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, webSecurity: false }
    });
    mw.webContents.once('did-finish-load', async () => {
      await new Promise((r) => setTimeout(r, 1800));
      try {
        const code = fs.readFileSync(probeFile, 'utf8');
        const res = await mw.webContents.executeJavaScript(code, true);
        console.log('MOB_RESULT ' + JSON.stringify(res, null, 2));
        if (shotFile) {
          await new Promise((r) => setTimeout(r, 320));
          const img = await mw.webContents.capturePage();
          fs.writeFileSync(shotFile, img.toPNG());
          console.log('MOB_SHOT ' + shotFile);
        }
      } catch (e) {
        console.error('MOB_ERR', e && e.stack || e);
      }
      setTimeout(() => { try { mw.destroy(); } catch (_) { } app.quit(); }, 400);
    });
    mw.loadFile(path.join(__dirname, 'apps', 'mobile', 'www', 'index.html'));
    return;
  }

  // 开发探针：--probe <file.js> 在渲染进程执行一段脚本并打印返回值（排查布局/状态用）
  if (process.argv.includes('--probe')) {
    win.webContents.once('did-finish-load', async () => {
      await new Promise((r) => setTimeout(r, 1500));
      const idx = process.argv.indexOf('--probe');
      const file = process.argv[idx + 1];
      try {
        const code = fs.readFileSync(file, 'utf8');
        const out = await win.webContents.executeJavaScript(code, true);
        console.log('PROBE_RESULT ' + JSON.stringify(out, null, 2));
      } catch (e) {
        console.error('PROBE_ERR', e && e.stack || e);
      }
      setTimeout(() => { try { win.destroy(); } catch (_) { } app.quit(); }, 300);
    });
  }

  // 截图：--uishot <out.png> <setup.js> 在渲染进程跑一段布置脚本后整窗截图（写文档用）
  if (process.argv.includes('--uishot')) {
    win.webContents.once('did-finish-load', async () => {
      await new Promise((r) => setTimeout(r, 1500));
      const i = process.argv.indexOf('--uishot');
      const out = process.argv[i + 1] || path.join(os.tmpdir(), 'ink-shot.png');
      const setup = process.argv[i + 2];
      try {
        if (setup) {
          const code = fs.readFileSync(setup, 'utf8');
          await win.webContents.executeJavaScript(code, true);
        if (process.argv.includes('--heavy')) await win.webContents.executeJavaScript('window.__PT_N=700', true);
        }
        await new Promise((r) => setTimeout(r, 700));
        const img = await win.webContents.capturePage();
        fs.writeFileSync(out, img.toPNG());
        console.log('PROBE_SHOT ' + out);
      } catch (e) {
        console.error('PROBE_ERR', e && e.stack || e);
      }
      setTimeout(() => { try { win.destroy(); } catch (_) { } app.quit(); }, 300);
    });
  }

  // PDF 导入链路验证：--pdftest [file.pdf]（仅开发用）
  if (process.argv.includes('--pdftest')) {
    win.webContents.once('did-finish-load', async () => {
      await new Promise((r) => setTimeout(r, 1200));
      const idx = process.argv.indexOf('--pdftest');
      const pdfPath = process.argv[idx + 1] && !process.argv[idx + 1].startsWith('--')
        ? process.argv[idx + 1]
        : path.join(os.tmpdir(), 'test.pdf');
      win.webContents.on('console-message', (_e, level, message) => console.log('[pdf]', message));
      try {
        const b64 = fs.readFileSync(pdfPath).toString('base64');
        await win.webContents.executeJavaScript('window.__PDFB64__=' + JSON.stringify(b64) + ';true', true);
        const code = fs.readFileSync(path.join(__dirname, 'scripts', 'pdftest.js'), 'utf8');
        const res = await win.webContents.executeJavaScript(code, true);
        console.log('PDFTEST_RESULT ' + JSON.stringify(res, null, 2));
        const img = await win.webContents.capturePage();
        const shot = path.join(os.tmpdir(), 'ink-pdftest.png');
        fs.writeFileSync(shot, img.toPNG());
        console.log('PDFTEST_SHOT ' + shot);
      } catch (e) {
        console.error('PDFTEST_ERR', e && e.stack || e);
      }
      setTimeout(() => { try { win.destroy(); } catch (_) { } app.quit(); }, 600);
    });
  }

  // 删除笔记本回归：--deltest（删了又冒出来的那个 bug）
  if (process.argv.includes('--deltest')) {
    win.webContents.once('did-finish-load', async () => {
      await new Promise((r) => setTimeout(r, 1800));
      try {
        const code = fs.readFileSync(path.join(__dirname, 'scripts', 'deltest.js'), 'utf8');
        const res = await win.webContents.executeJavaScript(code, true);
        console.log('DELTEST_RESULT ' + JSON.stringify(res, null, 2));
      } catch (e) {
        console.error('DELTEST_ERR', e && e.stack || e);
      }
      setTimeout(() => { try { win.destroy(); } catch (_) { } app.quit(); }, 400);
    });
  }

  // 界面 / 导出 / 笔记本链路验证：--uitest（仅开发用，中间过程会截图）
  if (process.argv.includes('--uitest')) {
    win.webContents.once('did-finish-load', async () => {
      await new Promise((r) => setTimeout(r, 1500));
      const grab = async (name) => {
        const img = await win.webContents.capturePage();
        const p = path.join(os.tmpdir(), name);
        fs.writeFileSync(p, img.toPNG());
        console.log('UITEST_SHOT ' + p);
      };
      try {
        const code = fs.readFileSync(path.join(__dirname, 'scripts', 'uitest.js'), 'utf8');
        await win.webContents.executeJavaScript(code + '\nIB.__uitest.step1()', true);
        await grab('ink-ui-editor.png');
        await win.webContents.executeJavaScript('document.getElementById("bookDrawer").classList.add("open");IB.__uitest.stepBooks()', true);
        await grab('ink-ui-books.png');
        await win.webContents.executeJavaScript('document.getElementById("bookDrawer").classList.remove("open");IB.ui.showExport();true', true);
        await new Promise((r) => setTimeout(r, 350));
        await grab('ink-ui-export.png');
        const res = await win.webContents.executeJavaScript('({ step1: IB.__uitest.r1, books: IB.__uitest.r2 })', true);
        const all = [].concat(res.step1.checks, res.books.checks);
        const errs = [].concat(res.step1.errors, res.books.errors);
        console.log('UITEST_RESULT ' + JSON.stringify({
          summary: all.filter((c) => c.pass).length + '/' + all.length + ' 通过',
          checks: all, errors: errs
        }, null, 2));
      } catch (e) {
        console.error('UITEST_ERR', e && e.stack || e);
      }
      setTimeout(() => { try { win.destroy(); } catch (_) { } app.quit(); }, 600);
    });
  }

  // v1.2 功能验收：--featuretest（画笔 / 文字 / 全屏，中间过程截图）
  if (process.argv.includes('--featuretest')) {
    win.webContents.once('did-finish-load', async () => {
      await new Promise((r) => setTimeout(r, 1600));
      const grab = async (name) => {
        const img = await win.webContents.capturePage();
        const p = path.join(os.tmpdir(), name);
        fs.writeFileSync(p, img.toPNG());
        console.log('FEATURETEST_SHOT ' + p);
      };
      try {
        const code = fs.readFileSync(path.join(__dirname, 'scripts', 'featuretest.js'), 'utf8');
        await win.webContents.executeJavaScript(code + '\nIB.__ft.stepBrush()', true);
        await win.webContents.executeJavaScript(
          'IB.tools.setTool("pen");document.getElementById("btnBrush").click();' +
          'document.getElementById("toast").classList.remove("show");true', true);
        await new Promise((r) => setTimeout(r, 320));
        await grab('ink-ft-brush.png');
        await win.webContents.executeJavaScript('IB.ui.closePops();true', true);

        await win.webContents.executeJavaScript('IB.__ft.stepText()', true);
        await win.webContents.executeJavaScript(
          'IB.ui.openTextEditor(IB.doc.texts(IB.doc.page(),IB.doc.activeLayerId)[0]);true', true);
        await new Promise((r) => setTimeout(r, 420));
        await grab('ink-ft-text.png');
        await win.webContents.executeJavaScript('IB.ui.commitTextEditor();IB.tools.setTool("pen");true', true);

        await win.webContents.executeJavaScript('IB.__ft.stepPages()', true);
        await win.webContents.executeJavaScript('document.getElementById("toast").classList.remove("show");true', true);
        await new Promise((r) => setTimeout(r, 200));
        const r5 = await win.webContents.executeJavaScript('IB.__ft.stepLive()', true);
        const r7 = await win.webContents.executeJavaScript('IB.__ft.stepV13()', true);
        const r3 = await win.webContents.executeJavaScript('IB.__ft.stepZen()', true);
        await win.webContents.executeJavaScript('IB.ui.setZen(true);true', true);
        await new Promise((r) => setTimeout(r, 420));
        await grab('ink-ft-zen.png');
        await win.webContents.executeJavaScript('IB.ui.setZen(false);true', true);

        const res = await win.webContents.executeJavaScript('({ a: IB.__ft.r1, b: IB.__ft.r2, c: IB.__ft.r3, d: IB.__ft.r4, e: IB.__ft.r5, f: IB.__ft.v13 })', true);
        const all = [].concat(res.a.checks, res.b.checks, res.d.checks, res.e.checks, res.f.checks, res.c.checks);
        const errs = [].concat(res.a.errors, res.b.errors, res.c.errors, res.d.errors || [], res.e.errors || [], res.f.errors || []);
        console.log('FEATURETEST_RESULT ' + JSON.stringify({
          summary: all.filter((c) => c.pass).length + '/' + all.length + ' 通过',
          failed: errs,
          checks: all
        }, null, 2));
      } catch (e) {
        console.error('FEATURETEST_ERR', e && e.stack || e);
      }
      setTimeout(() => { try { win.destroy(); } catch (_) { } app.quit(); }, 800);
    });
  }

  // 双页并排验收：--spreadtest（仅开发用）
  if (process.argv.includes('--spreadtest')) {
    win.webContents.once('did-finish-load', async () => {
      await new Promise((r) => setTimeout(r, 1600));
      try {
        const code = fs.readFileSync(path.join(__dirname, 'scripts', 'spreadtest.js'), 'utf8');
        await win.webContents.executeJavaScript(code, true);
        if (process.argv.includes('--heavy')) await win.webContents.executeJavaScript('window.__PT_N=700', true);
        const res = await win.webContents.executeJavaScript('IB.__spt.run()', true);
        /* 回到双页再截一张：这张才是要看的画面 */
        await win.webContents.executeJavaScript(
          'IB.render.setCols(2); IB.render.fitPage(0); IB.doc.pageIndex = 0; IB.render.centerOnPage(0); true', true);
        await new Promise((r) => setTimeout(r, 420));
        const shot = path.join(os.tmpdir(), 'ink-spreadtest.png');
        fs.writeFileSync(shot, (await win.webContents.capturePage()).toPNG());
        console.log('SPREADTEST_SHOT ' + shot);
        console.log('SPREADTEST_RESULT ' + JSON.stringify(res, null, 2));
      } catch (e) {
        console.error('SPREADTEST_ERR', e && e.stack || e);
      }
      setTimeout(() => { try { win.destroy(); } catch (_) { } app.quit(); }, 700);
    });
  }

  // PDF 字节外置验收：--pdfsidecar <file.pdf>（仅开发用）
  if (process.argv.includes('--pdfsidecar')) {
    win.webContents.once('did-finish-load', async () => {
      await new Promise((r) => setTimeout(r, 1200));
      const target = process.argv[process.argv.indexOf('--pdfsidecar') + 1] || '/tmp/linktest.pdf';
      try {
        const pm = (tag) => {
          try {
            const m = app.getAppMetrics();
            const r = m.map((x) => x.type + ':' + Math.round((x.memory && x.memory.workingSetSize || 0) / 1024));
            console.log('SIDECAR_MEM ' + tag + ' ' + r.join(' '));
          } catch (e) { console.log('SIDECAR_MEM ' + tag + ' err=' + e.message); }
        };
        await pm('before');
        const buf = await fsp.readFile(target);
        await win.webContents.executeJavaScript('window.__PDFB64=' + JSON.stringify(buf.toString('base64')), true);
        const code = fs.readFileSync(path.join(__dirname, 'scripts', 'pdfsidecartest.js'), 'utf8');
        await win.webContents.executeJavaScript(code, true);
        const mode = process.argv.includes('--blob') ? 'blob' : 'file';
        const res = await win.webContents.executeJavaScript('IB.__pst.run(' + JSON.stringify(mode) + ')', true);
        /* 磁盘上到底有没有那份原件 */
        let disk = [];
        try {
          const names = await fsp.readdir(pdfsDir());
          for (const n of names) {
            if (!/\.pdf$/.test(n)) continue;
            const st = await fsp.stat(path.join(pdfsDir(), n));
            disk.push({ name: n, size: st.size });
          }
        } catch (e) { disk.push({ error: String(e.message) }); }
        console.log('SIDECAR_DISK ' + JSON.stringify(disk));
        console.log('SIDECAR_SRC ' + JSON.stringify({ file: target, size: buf.length }));
        await new Promise((r) => setTimeout(r, 900));
        await pm('after');
        console.log('SIDECAR_RESULT ' + JSON.stringify(res, null, 2));
      } catch (e) {
        console.error('SIDECAR_ERR', e && e.stack || e);
      }
      setTimeout(() => { try { win.destroy(); } catch (_) { } app.quit(); }, 500);
    });
  }

  // 内存诊断：--memtest（仅开发用）
  if (process.argv.includes('--memtest')) {
    win.webContents.once('did-finish-load', async () => {
      await new Promise((r) => setTimeout(r, 1500));
      const pm = async (tag) => {
        try {
          const i = await win.webContents.getProcessMemoryInfo();
          console.log('MEM ' + tag + ' private=' + Math.round(i.private / 1024) + 'MB ws=' + Math.round(i.workingSetSize / 1024) + 'MB');
        } catch (_) { }
      };
      try {
        await pm('before');
        const code = fs.readFileSync(path.join(__dirname, 'scripts', 'memtest.js'), 'utf8');
        await win.webContents.executeJavaScript(code, true);
        const res = await win.webContents.executeJavaScript('IB.__mt.run()', true);
        await pm('after');
        console.log('MEMTEST_RESULT ' + JSON.stringify(res, null, 2));
      } catch (e) {
        console.error('MEMTEST_ERR', e && e.stack || e);
      }
      setTimeout(() => { try { win.destroy(); } catch (_) { } app.quit(); }, 500);
    });
  }

  // 平移流畅度验收：--pantest（仅开发用）
  if (process.argv.includes('--pantest')) {
    win.webContents.once('did-finish-load', async () => {
      await new Promise((r) => setTimeout(r, 1500));
      try {
        const code = fs.readFileSync(path.join(__dirname, 'scripts', 'pantest.js'), 'utf8');
        await win.webContents.executeJavaScript(code, true);
        if (process.argv.includes('--heavy')) await win.webContents.executeJavaScript('window.__PT_N=700', true);
        const res = await win.webContents.executeJavaScript('IB.__pt.run()', true);
        await new Promise((r) => setTimeout(r, 320));
        const shot = path.join(os.tmpdir(), 'ink-pantest.png');
        fs.writeFileSync(shot, (await win.webContents.capturePage()).toPNG());
        console.log('PANTEST_SHOT ' + shot);
        console.log('PANTEST_RESULT ' + JSON.stringify(res, null, 2));
      } catch (e) {
        console.error('PANTEST_ERR', e && e.stack || e);
      }
      setTimeout(() => { try { win.destroy(); } catch (_) { } app.quit(); }, 700);
    });
  }

  // 只截一张界面图：--shot（仅开发用）
  if (process.argv.includes('--shot')) {
    win.webContents.once('did-finish-load', async () => {
      await new Promise((r) => setTimeout(r, 1900));
      try {
        const i = process.argv.indexOf('--shot');
        const name = process.argv[i + 1] || 'ink-shot.png';
        if (process.argv.includes('--expanded')) {
          await win.webContents.executeJavaScript('document.getElementById("btnToolMore").click(); true', true);
          await new Promise((r) => setTimeout(r, 420));
        }
        if (process.argv.includes('--xo')) {
          await win.webContents.executeJavaScript('IB.ui.setLayout("xo"); IB.render.fitPage(0); true', true);
          await new Promise((r) => setTimeout(r, 520));
        }
        if (process.argv.includes('--insertpop')) {
          await win.webContents.executeJavaScript('document.getElementById("btnInsert").click(); true', true);
          await new Promise((r) => setTimeout(r, 420));
        }
        const shot = path.join(os.tmpdir(), name);
        fs.writeFileSync(shot, (await win.webContents.capturePage()).toPNG());
        console.log('SHOT ' + shot);
      } catch (e) {
        console.error('SHOT_ERR', e && e.stack || e);
      }
      setTimeout(() => { try { win.destroy(); } catch (_) { } app.quit(); }, 500);
    });
  }

  // 拖动排序验收：--dragtest（仅开发用）
  if (process.argv.includes('--dragtest')) {
    win.webContents.once('did-finish-load', async () => {
      await new Promise((r) => setTimeout(r, 1600));
      try {
        const code = fs.readFileSync(path.join(__dirname, 'scripts', 'dragtest.js'), 'utf8');
        await win.webContents.executeJavaScript(code, true);
        if (process.argv.includes('--heavy')) await win.webContents.executeJavaScript('window.__PT_N=700', true);
        const res = await win.webContents.executeJavaScript('IB.__dgt.run()', true);
        /* 截图摆成「正拖着第 2 页」的样子：半透明的卡 + 铜色插入线 */
        await win.webContents.executeJavaScript('(function(){' +
          'const cs=document.querySelectorAll("#pageList .page-card:not([data-book])");' +
          'if(cs[1])cs[1].classList.add("dragging");' +
          'if(cs[2])cs[2].classList.add("drop-before");' +
          'var tt=document.getElementById("toast");if(tt)tt.classList.remove("show");' +
          'return true})()', true);
        await new Promise((r) => setTimeout(r, 320));
        const shot = path.join(os.tmpdir(), 'ink-dragtest.png');
        fs.writeFileSync(shot, (await win.webContents.capturePage()).toPNG());
        console.log('DRAGTEST_SHOT ' + shot);
        console.log('DRAGTEST_RESULT ' + JSON.stringify(res, null, 2));
      } catch (e) {
        console.error('DRAGTEST_ERR', e && e.stack || e);
      }
      setTimeout(() => { try { win.destroy(); } catch (_) { } app.quit(); }, 700);
    });
  }

  // PDF 文字层 / 链接验收：--pdftexttest [file.pdf]（仅开发用，截图文字层）
  if (process.argv.includes('--pdftexttest')) {
    win.webContents.once('did-finish-load', async () => {
      await new Promise((r) => setTimeout(r, 1500));
      try {
        const i = process.argv.indexOf('--pdftexttest');
        const file = process.argv[i + 1] || path.join(os.tmpdir(), 'linktest.pdf');
        const b64 = fs.readFileSync(file).toString('base64');
        const code = fs.readFileSync(path.join(__dirname, 'scripts', 'pdftexttest.js'), 'utf8');
        await win.webContents.executeJavaScript(code, true);
        if (process.argv.includes('--heavy')) await win.webContents.executeJavaScript('window.__PT_N=700', true);
        const res = await win.webContents.executeJavaScript(
          'IB.__ptt.run(' + JSON.stringify(b64) + ')', true);
        /* 截一张「双页并排 + 右页选中一段」的画面 */
        await win.webContents.executeJavaScript('(async()=>{' +
          'IB.render.setCols(2); IB.tools.setTool("hand"); IB.render.fitPage(0);' +
          'await new Promise(r=>setTimeout(r,900));' +
          'const pg=document.querySelectorAll("#pdfTextLayer .pt-page")[1];' +
          'const sp=pg&&pg.querySelectorAll(".pt-s")[1];' +
          'if(sp){const s=getSelection();s.removeAllRanges();const rg=document.createRange();' +
          'rg.selectNodeContents(sp);s.addRange(rg);}' +
          'return true;})()', true);
        await new Promise((r) => setTimeout(r, 400));
        const img = await win.webContents.capturePage();
        const shot = path.join(os.tmpdir(), 'ink-pdftexttest.png');
        fs.writeFileSync(shot, img.toPNG());
        console.log('PDFTEXTTEST_SHOT ' + shot);
        console.log('PDFTEXTTEST_RESULT ' + JSON.stringify(res, null, 2));
      } catch (e) {
        console.error('PDFTEXTTEST_ERR', e && e.stack || e);
      }
      setTimeout(() => { try { win.destroy(); } catch (_) { } app.quit(); }, 700);
    });
  }

  // 书写手感压力测试：--writetest [file.pdf]（仅开发用）
  if (process.argv.includes('--writetest')) {
    win.webContents.once('did-finish-load', async () => {
      await new Promise((r) => setTimeout(r, 1500));
      const idx = process.argv.indexOf('--writetest');
      const pdfPath = process.argv[idx + 1] && !process.argv[idx + 1].startsWith('--')
        ? process.argv[idx + 1]
        : path.join(os.tmpdir(), 'test.pdf');
      try {
        if (fs.existsSync(pdfPath)) {
          const b64 = fs.readFileSync(pdfPath).toString('base64');
          await win.webContents.executeJavaScript('window.__PDFB64__=' + JSON.stringify(b64) + ';true', true);
        }
        win.webContents.on('console-message', (_e, level, message) => console.log('[wt]', message));
        const code = fs.readFileSync(path.join(__dirname, 'scripts', 'writetest.js'), 'utf8');
        const res = await win.webContents.executeJavaScript(code, true);
        console.log('WRITETEST_RESULT ' + JSON.stringify(res, null, 2));
        const img = await win.webContents.capturePage();
        const shot = path.join(os.tmpdir(), 'ink-writetest.png');
        fs.writeFileSync(shot, img.toPNG());
        console.log('WRITETEST_SHOT ' + shot);
      } catch (e) {
        console.error('WRITETEST_ERR', e && e.stack || e);
      }
      setTimeout(() => { try { win.destroy(); } catch (_) { } app.quit(); }, 600);
    });
  }

  // 自检模式：注入脚本跑通引擎，截图后退出（仅开发用）
  if (process.argv.includes('--selftest')) {
    win.webContents.once('did-finish-load', async () => {
      await new Promise((r) => setTimeout(r, 1500));
      try {
        const code = fs.readFileSync(path.join(__dirname, 'scripts', 'selftest.js'), 'utf8');
        const res = await win.webContents.executeJavaScript(code, true);
        console.log('SELFTEST_RESULT ' + JSON.stringify(res, null, 2));
        if (res && res.zoomPng) {
          const b64 = String(res.zoomPng).split(',')[1];
          const zoomPath = path.join(os.tmpdir(), 'ink-zoom.png');
          fs.writeFileSync(zoomPath, Buffer.from(b64, 'base64'));
          delete res.zoomPng;
        }
        const img = await win.webContents.capturePage();
        const shotPath = path.join(os.tmpdir(), 'ink-selftest.png');
        fs.writeFileSync(shotPath, img.toPNG());
        console.log('SELFTEST_SHOT ' + shotPath);
      } catch (e) {
        console.error('SELFTEST_ERR', e && e.stack || e);
      }
      setTimeout(() => { try { win.destroy(); } catch (_) { } app.quit(); }, 600);
    });
  }
}

/* ---------------- 协议处理 ---------------- */
function registerProtocol() {
  protocol.handle('app', async (req) => {
    const url = new URL(req.url);
    const rel = decodeURIComponent(url.pathname).replace(/^\/+/, '');
    const target = path.join(__dirname, rel);

    /* 热更新：userData 里覆盖目录有同名文件就用它，没有才回落到安装包。
       只对 src/ 生效，main.js 这些主进程文件永远从包里走。 */
    let use = target;
    if (rel.startsWith('src/')) {
      const over = path.join(updater.codeDir(dataRoot()), rel);
      if (over.startsWith(updater.codeDir(dataRoot())) && fs.existsSync(over)) use = over;
    }
    if (!use.startsWith(__dirname) && !use.startsWith(updater.codeDir(dataRoot()))) {
      return new Response('forbidden', { status: 403 });
    }
    try {
      return await net.fetch(pathToFileURL(use).toString());
    } catch (e) {
      return new Response('not found: ' + rel, { status: 404 });
    }
  });
}

/* ---------------- IPC：存储 ---------------- */
/* 系统剪贴板里的图片：右键「粘贴」和 Ctrl+V 的兜底。
   渲染进程的 paste 事件拿不到内容的情况不少见（截图工具、微信、网页复制图片），
   主进程直接问系统最靠谱。 */
ipcMain.handle('clipboard:readImage', async () => {
  try {
    const img = clipboard.readImage();
    if (img && !img.isEmpty()) return img.toDataURL();
  } catch (_) { }
  /* 从访达 / 资源管理器里「复制」一张图片时，剪贴板里放的是文件地址而不是位图，
     上面的 readImage 一定是空的 —— 用户看到的就是「明明复制了照片，却说剪贴板没东西」。
     这里把文件路径挑出来，直接读成图片交给界面。 */
  try {
    const cands = [];
    const push = function (s) {
      if (!s) return;
      String(s).split(/\r?\n/).forEach(function (line) {
        line = line.trim().replace(/^file:\/\//i, '');
        try { line = decodeURIComponent(line); } catch (_) { }
        if (line) cands.push(line);
      });
    };
    push(clipboard.read('public.file-url'));
    push(clipboard.read('text/uri-list'));
    push(clipboard.read('FileNameW'));
    push(clipboard.read('text/plain'));
    const IMG = /\.(png|jpe?g|webp|gif|bmp|avif|heic|heif|tiff?)$/i;
    for (let i = 0; i < cands.length; i++) {
      const p = cands[i];
      if (!IMG.test(p)) continue;
      try {
        const st = await fsp.stat(p);
        if (!st.isFile() || st.size > 40 * 1024 * 1024) continue;
        const buf = await fsp.readFile(p);
        const ext = path.extname(p).toLowerCase();
        const mime = ext === '.png' ? 'image/png'
          : ext === '.webp' ? 'image/webp'
            : ext === '.gif' ? 'image/gif'
              : ext === '.bmp' ? 'image/bmp'
                : ext === '.avif' ? 'image/avif'
                  : 'image/jpeg';
        return 'data:' + mime + ';base64,' + buf.toString('base64');
      } catch (_) { continue; }
    }
  } catch (_) { }
  return '';
});

ipcMain.handle('app:info', () => ({
  platform: process.platform,
  version: app.getVersion(),
  dataDir: dataRoot()
}));

/* ---------------- IPC：界面层热更新 ---------------- */
function updOpts(extra) {
  return Object.assign({
    root: dataRoot(),
    appDir: __dirname,
    base: (extra && extra.base) || process.env.INKBOARD_UPDATE_BASE || updater.DEFAULT_BASE
  }, extra || {});
}

ipcMain.handle('update:state', () => {
  const st = updater.readState(dataRoot());
  return {
    shell: app.getVersion(),
    code: st.version,
    codeAt: st.at,
    codeCount: st.count,
    active: updater.active(dataRoot()),
    base: updater.DEFAULT_BASE
  };
});

ipcMain.handle('update:check', async (_e, arg) => {
  try {
    const plan = await updater.check(updOpts(arg));
    return {
      ok: true,
      version: plan.version,
      shell: plan.shell,
      builtAt: plan.builtAt,
      total: plan.total,
      changed: plan.changed.map((c) => c.rel),
      bytes: plan.bytes,
      applied: plan.applied,
      upToDate: plan.upToDate
    };
  } catch (e) {
    return { ok: false, msg: String((e && e.message) || e) };
  }
});

ipcMain.handle('update:apply', async (_e, arg) => {
  try {
    const opts = updOpts(arg);
    const plan = await updater.check(opts);
    if (!plan.changed.length) {
      await updater.apply(opts, plan);
      return { ok: true, written: 0, bytes: 0, version: plan.version, msg: '已经是最新代码' };
    }
    const r = await updater.apply(opts, plan);
    return { ok: true, written: r.written, bytes: r.bytes, version: plan.version };
  } catch (e) {
    return { ok: false, msg: String((e && e.message) || e) };
  }
});

ipcMain.handle('update:reset', async () => {
  try {
    await updater.reset(dataRoot());
    return { ok: true };
  } catch (e) {
    return { ok: false, msg: String((e && e.message) || e) };
  }
});

/* 更新完要重启：保住文档（渲染层会先 flush 一次），然后 relaunch */
ipcMain.handle('update:restart', () => {
  try { win.webContents.send('app:flush'); } catch (_) { }
  setTimeout(() => { app.relaunch(); app.exit(0); }, 700);
  return { ok: true };
});

/* ---------------- PDF 原始字节外置 ----------------
 * 以前 PDF 以 base64 存在笔记 JSON 里：base64 本身 1.34 倍，JS 字符串又是 UTF-16，
 * 一份 40MB 的 PDF 在内存里要吃掉 100MB 以上，而且每次自动保存都要再 stringify 一遍。
 * 现在原始字节单独落盘，笔记里只留 { file, size }，内存里最多只有当前打开的这一份。
 */
ipcMain.handle('pdf:put', async (_e, payload) => {
  await ensureDirs();
  await fsp.mkdir(pdfsDir(), { recursive: true });
  const id = safeId(payload && payload.id);
  const buf = Buffer.from(payload.bytes);
  const name = id + '.pdf';
  const file = path.join(pdfsDir(), name);
  const tmp = file + '.tmp';
  await fsp.writeFile(tmp, buf);
  await fsp.rename(tmp, file);           // 原子替换
  return { file: 'pdfs/' + name, size: buf.length };
});

ipcMain.handle('pdf:get', async (_e, rel) => {
  const name = path.basename(String(rel || ''));
  const file = path.join(pdfsDir(), name);
  try {
    const buf = await fsp.readFile(file);
    return { ok: true, bytes: buf };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  }
});

ipcMain.handle('pdf:del', async (_e, rel) => {
  const name = path.basename(String(rel || ''));
  try { await fsp.rm(path.join(pdfsDir(), name), { force: true }); return true; } catch (_) { return false; }
});

/* 列出所有外置 PDF（设置里的「清理」用） */
ipcMain.handle('pdf:list', async () => {
  try {
    const names = await fsp.readdir(pdfsDir());
    const out = [];
    for (const n of names) {
      if (!/\.pdf$/.test(n)) continue;
      try { const st = await fsp.stat(path.join(pdfsDir(), n)); out.push({ file: 'pdfs/' + n, size: st.size }); } catch (_) { }
    }
    return out;
  } catch (_) { return []; }
});

/* 同一本笔记的并发保存排队：两条保存同时写同一个 .json，
   后一条可能 rename 到一半、或者把用户刚写完的内容盖回去。 */
const saveLocks = new Map();
function withSaveLock(key, fn) {
  const prev = saveLocks.get(key) || Promise.resolve();
  const next = prev.then(fn, fn);
  saveLocks.set(key, next.catch(() => { }));
  return next;
}

/* 写一本笔记：临时文件用唯一名字（并发保存不会互相抢），再原子替换 */
async function writeDoc(id, json, meta) {
  const file = path.join(docsDir(), id + '.json');
  const tmp = file + '.' + process.pid + '.' + Date.now() + '.' + Math.random().toString(36).slice(2, 8) + '.tmp';
  await fsp.writeFile(tmp, json, 'utf8');
  await fsp.rename(tmp, file);          // 原子替换，避免写一半损坏
  await writeMeta(id, meta, json.length);
  const backup = await writeBackup(id, json);
  return { path: file, size: Buffer.byteLength(json), backup, at: Date.now() };
}

ipcMain.handle('storage:save', async (_e, payload) => {
  await ensureDirs();
  const data = payload.data;
  const id = safeId(data.id);
  return withSaveLock(id, () => writeDoc(id, JSON.stringify(data), data));
});

ipcMain.handle('storage:saveJson', async (_e, payload) => {
  await ensureDirs();
  const meta = payload.meta || {};
  const id = safeId(meta.id);
  /* 渲染进程已经把字符串转好：主进程只负责落盘，不再 stringify 一遍 */
  return withSaveLock(id, () => writeDoc(id, payload.json, meta));
});


/* 一张小卡片，只存列表要用的字段。
   以前 storage:list 得把每个笔记本的全文读出来再 JSON.parse，
   笔记一多（几十本、每本几 MB）打开列表就要几百毫秒，现在读这个就行。 */
async function writeMeta(id, data, size) {
  try {
    const meta = {
      id: data.id,
      title: data.title || '',
      updatedAt: data.updatedAt || Date.now(),
      pages: data.pages == null ? 0 : (typeof data.pages === 'number' ? data.pages : data.pages.length),
      size: size || 0
    };
    await fsp.writeFile(path.join(metaDir(), id + '.json'), JSON.stringify(meta), 'utf8');
  } catch (_) { }
}

/* 备份别每次都写：一份几百 KB 到几 MB，写两遍盘等于保存耗时翻倍。
   同一本 4 分钟内最多留一份，反而比"每 1.5 秒一份、只留 40 份"能找回更早的版本。
   内容跟上一次备份一模一样（只是动了视图/翻页）时干脆不占位。 */
const BACKUP_MIN_MS = 4 * 60 * 1000;
const lastBackupAt = new Map();
const lastBackupHash = new Map();

/* 旧的先走：先保证不超过 40 份，再保证单本备份总量不超过 200MB。
   至少留 3 份，免得一本特别大的笔记把自己的历史全清光。 */
async function pruneBackups(dir) {
  let names = [];
  try { names = (await fsp.readdir(dir)).filter((f) => f.endsWith('.json')); } catch (_) { return { kept: 0, total: 0 }; }
  const recs = [];
  for (const f of names) {
    try {
      const st = await fsp.stat(path.join(dir, f));
      recs.push({ f, size: st.size, t: st.mtimeMs });
    } catch (_) { }
  }
  recs.sort((a, b) => a.t - b.t);
  let total = recs.reduce((n, r) => n + r.size, 0);
  let drop = 0;
  while (recs.length - drop > MAX_BACKUPS) total -= recs[drop++].size;
  while (total > MAX_BACKUP_BYTES && recs.length - drop > 3) total -= recs[drop++].size;
  for (let i = 0; i < drop; i++) {
    try { await fsp.unlink(path.join(dir, recs[i].f)); } catch (_) { }
  }
  return { kept: recs.length - drop, total: Math.max(0, total) };
}

async function backupStats(dir) {
  let names = [];
  try { names = (await fsp.readdir(dir)).filter((f) => f.endsWith('.json')); } catch (_) { return { count: 0, total: 0 }; }
  let total = 0;
  for (const f of names) {
    try { total += (await fsp.stat(path.join(dir, f))).size; } catch (_) { }
  }
  return { count: names.length, total };
}

async function writeBackup(id, json) {
  try {
    const now = Date.now();
    if (now - (lastBackupAt.get(id) || 0) < BACKUP_MIN_MS) return null;
    const h = crypto.createHash('sha1').update(json).digest('hex');
    if (h === lastBackupHash.get(id)) { lastBackupAt.set(id, now); return null; }
    lastBackupAt.set(id, now);
    lastBackupHash.set(id, h);
    const dir = path.join(backupsDir(), safeId(id));
    await fsp.mkdir(dir, { recursive: true });
    const ts = new Date();
    const p2 = (n) => (n < 10 ? '0' + n : '' + n);
    const name = ts.getFullYear() + p2(ts.getMonth() + 1) + p2(ts.getDate()) + '-' +
      p2(ts.getHours()) + p2(ts.getMinutes()) + p2(ts.getSeconds()) + '-' + String(ts.getMilliseconds()).padStart(3, '0') + '.json';
    const file = path.join(dir, name);
    await fsp.writeFile(file, json, 'utf8');
    await pruneBackups(dir);
    return file;
  } catch (e) {
    return null;
  }
}

ipcMain.handle('storage:list', async () => {
  await ensureDirs();
  const files = (await fsp.readdir(docsDir())).filter((f) => f.endsWith('.json'));
  const out = [];
  for (const f of files) {
    const id = f.replace(/\.json$/, '');
    let meta = null;
    try {
      meta = JSON.parse(await fsp.readFile(path.join(metaDir(), id + '.json'), 'utf8'));
    } catch (_) { meta = null; }
    if (meta && meta.id) { out.push(meta); continue; }
    /* 老数据没有索引卡：读一次全文补上，之后就走索引了 */
    try {
      const txt = await fsp.readFile(path.join(docsDir(), f), 'utf8');
      const d = JSON.parse(txt);
      const st = await fsp.stat(path.join(docsDir(), f));
      const m = { id: d.id, title: d.title || '', updatedAt: d.updatedAt || 0, size: st.size, pages: (d.pages || []).length };
      out.push(m);
      writeMeta(id, d, st.size);
    } catch (_) { }
  }
  out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return out;
});

ipcMain.handle('storage:load', async (_e, id) => {
  const file = path.join(docsDir(), safeId(id) + '.json');
  /* 文件可能刚被删掉（列表还是旧的、云同步刚清过），
     这种情况返回 null，别把 ENOENT 甩到界面上炸一片红 */
  try {
    const txt = await fsp.readFile(file, 'utf8');
    return JSON.parse(txt);
  } catch (_) { return null; }
});

ipcMain.handle('storage:delete', async (_e, id) => {
  const sid = safeId(id);
  try { await fsp.unlink(path.join(docsDir(), sid + '.json')); } catch (_) { }
  try { await fsp.unlink(path.join(metaDir(), sid + '.json')); } catch (_) { }
  lastBackupAt.delete(sid);
  lastBackupHash.delete(sid);
  /* 备份跟着本子一起走：删掉的笔记没人会去翻它的快照，留着只是占盘 */
  try { await fsp.rm(path.join(backupsDir(), sid), { recursive: true, force: true }); } catch (_) { }
  /* 记一笔：让云同步知道这本是「被删了」，不是「这台机器上还没有」 */
  try { await tombAdd(sid); } catch (_) { }
  return true;
});

ipcMain.handle('storage:deleted', async () => readTomb());

/* 干跑的同步判定：只回答「这份远端清单里，哪些会被下载回来」。
   删除链路和它的自检都要靠这个，避免真去连一次网。 */
ipcMain.handle('sync:dry', async (_e, payload) => {
  const p = payload || {};
  const tomb = new Set(((p.tomb && p.tomb.length ? p.tomb : await readTomb()) || []).map((t) => String(t.id)));
  const remote = Array.isArray(p.remote) ? p.remote : [];
  const files = (await fsp.readdir(docsDir())).filter((f) => f.endsWith('.json'));
  const localIds = new Set(files.map((f) => path.basename(f, '.json')));
  const pick = remote.filter((r) => !localIds.has(String(r.id)) && !tomb.has(String(r.id)));
  const blocked = remote.filter((r) => tomb.has(String(r.id))).map((r) => String(r.id));
  return { wouldDownload: pick.length > 0, picks: pick.map((r) => String(r.id)), blocked: blocked };
});

ipcMain.handle('storage:backups', async (_e, id) => {
  const dir = path.join(backupsDir(), safeId(id));
  try {
    const files = (await fsp.readdir(dir)).filter((f) => f.endsWith('.json')).sort().reverse();
    const out = [];
    let total = 0;
    for (const f of files) {
      const st = await fsp.stat(path.join(dir, f));
      total += st.size;
      if (out.length < 60) out.push({ name: f, size: st.size, at: st.mtimeMs, path: path.join(dir, f) });
    }
    return { items: out, total: total, count: files.length, dir: dir };
  } catch (_) { return { items: [], total: 0, count: 0, dir: dir }; }
});

/* 手动瘦身：只留最近 N 份 / 整本清空。界面上那两行按钮走这里。 */
ipcMain.handle('storage:backupsTrim', async (_e, payload) => {
  const p = payload || {};
  const dir = path.join(backupsDir(), safeId(p.id));
  const keep = Math.max(1, Math.min(MAX_BACKUPS, Number(p.keep) || 10));
  try {
    const files = (await fsp.readdir(dir)).filter((f) => f.endsWith('.json')).sort().reverse();
    for (const f of files.slice(keep)) {
      try { await fsp.unlink(path.join(dir, f)); } catch (_) { }
    }
  } catch (_) { }
  return backupStats(dir);
});

ipcMain.handle('storage:backupsPurge', async (_e, id) => {
  const dir = path.join(backupsDir(), safeId(id));
  try { await fsp.rm(dir, { recursive: true, force: true }); } catch (_) { }
  lastBackupHash.delete(safeId(id));
  return { count: 0, total: 0 };
});

/* 把备份目录直接摊在文件管理器里，用户想自己翻/自己删都行 */
ipcMain.handle('storage:revealBackups', async (_e, id) => {
  const dir = path.join(backupsDir(), safeId(id));
  try { await fsp.mkdir(dir, { recursive: true }); } catch (_) { }
  await shell.openPath(dir);
  return dir;
});

ipcMain.handle('storage:restore', async (_e, file) => {
  const txt = await fsp.readFile(file, 'utf8');
  return JSON.parse(txt);
});

ipcMain.handle('storage:reveal', async (_e, id) => {
  shell.showItemInFolder(path.join(docsDir(), safeId(id) + '.json'));
  return true;
});

/* ---------------- IPC：文件导入导出 ---------------- */
/* ---------------- IPC：云同步（WebDAV） ---------------- */
function syncCfg(raw) {
  const cfg = Object.assign({}, raw || {});
  cfg.provider = cfg.provider === 'cf' ? 'cf' : 'webdav';
  cfg.url = String(cfg.url || '').trim().replace(/\/+$/, '');
  if (cfg.provider === 'cf') {
    /* Cloudflare 只认 https 的 Worker 地址 + 一个同步口令，别的一概不用填 */
    cfg.token = String(cfg.token || '').trim();
    if (!/^https:\/\//i.test(cfg.url)) throw new Error('Worker 地址要以 https:// 开头');
    if (!cfg.token) throw new Error('先填同步口令（Worker 里配的 SYNC_TOKEN）');
    return cfg;
  }
  cfg.dir = String(cfg.dir || 'InkBoard').replace(/^\/+|\/+$/g, '') || 'InkBoard';
  if (!/^https?:\/\//i.test(cfg.url)) throw new Error('服务器地址要以 http:// 或 https:// 开头');
  const segs = cfg.dir.split('/').filter(Boolean).map(encodeURIComponent);
  cfg.dirUrl = cfg.url + '/' + segs.join('/');
  return cfg;
}

ipcMain.handle('sync:test', async (_e, raw) => {
  const cfg = syncCfg(raw);
  const res = await syncMod.test(cfg);
  return res;
});

ipcMain.handle('sync:run', async (_e, raw) => {
  const cfg = syncCfg(raw);
  await ensureDirs();
  // 直接读本地文档目录，少传一大坨 JSON 过 IPC
  const files = (await fsp.readdir(docsDir())).filter((f) => f.endsWith('.json'));
  const localDocs = [];
  for (const f of files) {
    try {
      const txt = await fsp.readFile(path.join(docsDir(), f), 'utf8');
      const d = JSON.parse(txt);
      if (!d || !d.id) continue;
      localDocs.push({ id: String(d.id), title: d.title || '未命名', updatedAt: d.updatedAt || 0, json: txt });
    } catch (_) { }
  }
  const tomb = await readTomb();
  const res = await syncMod.run(cfg, localDocs, {
    docsDir: docsDir(),
    backupsDir: backupsDir(),
    tomb: tomb,
    writeLocal: async function (name, text) {
      const target = path.join(docsDir(), name);
      const tmp = target + '.tmp';
      await fsp.writeFile(tmp, text, 'utf8');
      await fsp.rename(tmp, target);
    }
  });
  /* 远端已经清干净、或者远端本来就没有的那些墓碑，可以退场了 */
  if (res && Array.isArray(res.tombDone) && res.tombDone.length) {
    try { await tombDrop(res.tombDone); } catch (_) { }
  }
  res.list = await (async () => {
    const out = [];
    const names = (await fsp.readdir(docsDir())).filter((f) => f.endsWith('.json'));
    for (const f of names) {
      try {
        const d = JSON.parse(await fsp.readFile(path.join(docsDir(), f), 'utf8'));
        out.push({ id: d.id, title: d.title, updatedAt: d.updatedAt, pages: (d.pages || []).length });
      } catch (_) { }
    }
    out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    return out;
  })();
  return res;
});

/* 打开 PDF 里的外链。只放行 http/https/mailto：
   别的协议（file:、自定义 scheme）落到 shell 里等于在本机执行陌生人给的东西。 */
ipcMain.handle('link:open', async (_e, url) => {
  const u = String(url || '').trim();
  if (!/^(https?:|mailto:)/i.test(u)) return { ok: false, error: 'blocked' };
  try { await shell.openExternal(u); return { ok: true }; }
  catch (e) { return { ok: false, error: String(e && e.message || e) }; }
});

ipcMain.handle('file:export', async (_e, payload) => {
  const { data, suggestedName, filters } = payload;
  const res = await dialog.showSaveDialog(win, {
    defaultPath: path.join(app.getPath('documents'), suggestedName || 'InkBoard导出'),
    filters: filters || [{ name: 'InkBoard 文档', extensions: ['inkboard'] }]
  });
  if (res.canceled || !res.filePath) return { canceled: true };
  await fsp.writeFile(res.filePath, data, typeof data === 'string' ? 'utf8' : undefined);
  return { canceled: false, path: res.filePath };
});

ipcMain.handle('file:open', async (_e, opts) => {
  const res = await dialog.showOpenDialog(win, {
    properties: ['openFile'],
    filters: (opts && opts.filters) || [{ name: 'InkBoard 文档', extensions: ['inkboard', 'json'] }]
  });
  if (res.canceled || !res.filePaths.length) return { canceled: true };
  const p = res.filePaths[0];
  const buf = await fsp.readFile(p);
  /* raw: 只回二进制。PDF 走这条——以前不管多大都要先转 base64，
     40MB 的文件在渲染进程里白占 55MB 字符串，紧接着又要转回 Uint8Array。 */
  if (opts && opts.raw) return { canceled: false, path: p, name: path.basename(p), bytes: buf };
  return { canceled: false, path: p, name: path.basename(p), data: buf.toString('base64') };
});

ipcMain.handle('file:saveBytes', async (_e, payload) => {
  const res = await dialog.showSaveDialog(win, {
    defaultPath: path.join(app.getPath('documents'), payload.name || 'InkBoard导出'),
    filters: payload.filters || [{ name: 'PDF 文档', extensions: ['pdf'] }]
  });
  if (res.canceled || !res.filePath) return { canceled: true };
  await fsp.writeFile(res.filePath, Buffer.from(String(payload.b64 || ''), 'base64'));
  return { canceled: false, path: res.filePath };
});

ipcMain.handle('file:chooseDir', async () => {
  const res = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] });
  if (res.canceled || !res.filePaths.length) return { canceled: true };
  return { canceled: false, dir: res.filePaths[0] };
});

ipcMain.handle('file:writeInto', async (_e, payload) => {
  const dir = payload.dir;
  const name = String(payload.name || 'page.png').replace(/[\\/:*?"<>|]/g, '_');
  await fsp.mkdir(dir, { recursive: true });
  const file = path.join(dir, name);
  await fsp.writeFile(file, Buffer.from(String(payload.b64 || ''), 'base64'));
  return { ok: true, path: file };
});

ipcMain.handle('file:saveImage', async (_e, payload) => {
  const res = await dialog.showSaveDialog(win, {
    defaultPath: path.join(app.getPath('pictures'), payload.name || 'InkBoard-page.png'),
    filters: [{ name: 'PNG 图片', extensions: ['png'] }]
  });
  if (res.canceled || !res.filePath) return { canceled: true };
  const b64 = String(payload.dataUrl).split(',')[1] || '';
  await fsp.writeFile(res.filePath, Buffer.from(b64, 'base64'));
  return { canceled: false, path: res.filePath };
});

/* ---------------- IPC：LibreOffice 文档引擎 ----------------
   「Office 文档」这一块不是把 LibreOffice 的窗口硬塞进 InkBoard（原生窗口嵌不进来，
   跨平台也没法稳），而是让 LibreOffice 当后台排版引擎：
   用户把 .docx / .pptx / .xlsx 拖进来 → soffice --headless 转成 PDF →
   InkBoard 把每一页当纸铺上，笔直接压在上面批注。
   要改原文就一键跳回真正的 LibreOffice，改完存盘回来点「重新排版」，笔迹原样保留。 */

const OFFICE_ROOT = () => path.join(dataRoot(), 'office');

/* 找 soffice：先看用户自己指定的，再看各平台常见安装位置，最后靠 PATH */
async function findSoffice() {
  const cands = [];
  if (process.env.INKBOARD_SOFFICE) cands.push(process.env.INKBOARD_SOFFICE);
  if (isMac) {
    cands.push('/Applications/LibreOffice.app/Contents/MacOS/soffice');
    cands.push(path.join(os.homedir(), 'Applications/LibreOffice.app/Contents/MacOS/soffice'));
  } else if (process.platform === 'win32') {
    cands.push('C:\\Program Files\\LibreOffice\\program\\soffice.exe');
    cands.push('C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe');
  } else {
    cands.push('/usr/bin/soffice', '/usr/bin/libreoffice', '/usr/lib/libreoffice/program/soffice',
      '/opt/libreoffice/program/soffice', '/snap/bin/libreoffice');
  }
  for (let i = 0; i < cands.length; i++) {
    try { await fsp.access(cands[i], fs.constants.X_OK); return cands[i]; } catch (_) { }
  }
  return '';
}

function runSoffice(bin, args, timeoutMs) {
  return new Promise(function (resolve) {
    let done = false;
    const finish = function (code, out, err) { if (!done) { done = true; resolve({ code: code, out: out || '', err: err || '' }); } };
    let child;
    try {
      child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], env: Object.assign({}, process.env, { HOME: process.env.HOME || os.tmpdir() }) });
    } catch (e) { return finish(-1, '', e.message); }
    let out = '', err = '';
    child.stdout.on('data', function (d) { out += String(d); if (out.length > 8000) out = out.slice(-8000); });
    child.stderr.on('data', function (d) { err += String(d); if (err.length > 8000) err = err.slice(-8000); });
    child.on('error', function (e) { finish(-1, out, err + ' ' + e.message); });
    child.on('close', function (code) { finish(code, out, err); });
    const timer = setTimeout(function () {
      try { child.kill('SIGKILL'); } catch (_) { }
      finish(-2, out, err + ' timeout');
    }, timeoutMs || 90000);
    timer.unref && timer.unref();
    child.on('close', function () { clearTimeout(timer); });
  });
}

/* soffice 同时只允许一个实例（同一个 user profile 会互相抢锁），所以转换排成队 */
let officeQueue = Promise.resolve();
function officeSerial(fn) {
  const next = officeQueue.then(fn, fn);
  officeQueue = next.catch(function () { });
  return next;
}

/* 每份源文件留一个固定目录：换机器/重新排版靠它找回原件 */
function officeSlug(name) {
  const base = String(name || 'doc').replace(/\.[^.]+$/, '').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 40) || 'doc';
  return base + '-' + crypto.createHash('sha1').update(String(name || '') + Date.now()).digest('hex').slice(0, 6);
}

ipcMain.handle('office:status', async () => {
  const bin = await findSoffice();
  return { ok: !!bin, bin: bin, platform: process.platform };
});

/* 转换：入参 { name, b64 }，出参 { ok, pdfB64, srcPath, pdfPath, ms }
   源文件同时归档到 userData/InkBoard/office/<slug>/<原名>，方便「用 LibreOffice 打开」 */
ipcMain.handle('office:convert', async (_e, payload) => {
  const name = String((payload && payload.name) || 'document.docx');
  const b64 = String((payload && payload.b64) || '');
  if (!b64) return { ok: false, error: '没有拿到文件内容' };
  const ext = (name.match(/\.([a-z0-9]+)$/i) || [, ''])[1].toLowerCase();
  const bin = await findSoffice();
  if (!bin) return { ok: false, error: 'no-libreoffice' };
  return officeSerial(async function () {
    const t0 = Date.now();
    const slug = officeSlug(name);
    const workDir = path.join(OFFICE_ROOT(), slug);
    const inDir = path.join(workDir, 'src');
    const outDir = path.join(workDir, 'pdf');
    await fsp.mkdir(inDir, { recursive: true });
    await fsp.mkdir(outDir, { recursive: true });
    const srcPath = path.join(inDir, name);
    await fsp.writeFile(srcPath, Buffer.from(b64, 'base64'));
    /* 独立的 profile：多开 InkBoard、或用户自己正开着 LibreOffice 时也不会撞锁 */
    const profile = pathToFileURL(path.join(workDir, 'profile')).href;
    /* 注意：老版本的 soffice（7.3 及以前）不认 --nouno，会直接把整条命令判成用法错误，
       一个字都不转。--nolockcheck 同理是为了多开时不撞锁，这两个才是安全的组合。 */
    const mkArgs = function (filter) {
      return [
        '--headless', '--norestore', '--nolockcheck', '--nofirststartwizard',
        '-env:UserInstallation=' + profile,
        '--convert-to', filter,
        '--outdir', outDir,
        srcPath
      ];
    };
    let res = await runSoffice(bin, mkArgs('pdf:writer_pdf_Export'), 120000);
    let pdfPath = path.join(outDir, name.replace(/\.[^.]+$/, '') + '.pdf');
    let okFile = false;
    try { const st = await fsp.stat(pdfPath); okFile = st.size > 0; } catch (_) { }
    /* calc / impress 的导出 filter 跟 writer 不是一个，第一次没出文件就按扩展名再试一次 */
    if (!okFile) {
      const altFilter = (ext === 'xlsx' || ext === 'xls' || ext === 'csv' || ext === 'ods') ? 'pdf:calc_pdf_Export'
        : (ext === 'pptx' || ext === 'ppt' || ext === 'odp') ? 'pdf:impress_pdf_Export' : 'pdf';
      res = await runSoffice(bin, mkArgs(altFilter), 120000);
      try { const st = await fsp.stat(pdfPath); okFile = st.size > 0; } catch (_) { }
    }
    if (!okFile) {
      return { ok: false, error: 'convert-failed', detail: (res.err || res.out || '').slice(-600) };
    }
    const buf = await fsp.readFile(pdfPath);
    return {
      ok: true,
      pdfB64: buf.toString('base64'),
      srcPath: srcPath,
      pdfPath: pdfPath,
      dir: workDir,
      name: path.basename(srcPath),
      ms: Date.now() - t0
    };
  });
});

/* 用系统的 LibreOffice（或用户关联的默认程序）打开原件，改完存盘再回 InkBoard 重新排版 */
ipcMain.handle('office:open', async (_e, p) => {
  const target = String(p || '');
  if (!target) return { ok: false, error: 'no-path' };
  try { await fsp.access(target); } catch (_) { return { ok: false, error: 'missing' }; }
  const err = await shell.openPath(target);
  return { ok: !err, error: err || '' };
});

/* 读回原件字节：重新排版时用，路径来自我们自己的 office 目录 */
ipcMain.handle('office:readPath', async (_e, p) => {
  const target = String(p || '');
  if (!target || !target.startsWith(OFFICE_ROOT())) return { ok: false, error: 'denied' };
  try {
    const buf = await fsp.readFile(target);
    if (buf.length > 200 * 1024 * 1024) return { ok: false, error: 'too-large' };
    return { ok: true, b64: buf.toString('base64') };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('office:reveal', async (_e, p) => {
  try { shell.showItemInFolder(String(p || '')); return true; } catch (_) { return false; }
});

ipcMain.handle('office:clean', async (_e, dir) => {
  try {
    const d = String(dir || '');
    if (d && d.indexOf(OFFICE_ROOT()) === 0) await fsp.rm(d, { recursive: true, force: true });
    return true;
  } catch (_) { return false; }
});

/* ---------------- IPC：退出握手 ---------------- */
ipcMain.on('app:flush-done', () => {
  if (flushResolve) { flushResolve(); flushResolve = null; }
});
ipcMain.on('window:close', () => { if (win) win.close(); });
ipcMain.on('window:minimize', () => { if (win) win.minimize(); });
ipcMain.on('window:maximize', () => { if (win) { win.isMaximized() ? win.unmaximize() : win.maximize(); } });

ipcMain.handle('app:setTitle', (_e, title) => {
  if (win) win.setTitle(title || 'InkBoard');
  return true;
});

/* ---------------- IPC：全屏 ---------------- */
ipcMain.handle('window:fullscreen', (_e, on) => {
  if (!win) return false;
  const next = on == null ? !win.isFullScreen() : !!on;
  win.setFullScreen(next);
  return next;
});

/* ---------------- 菜单 ---------------- */
function buildMenu() {
  const send = (ch, payload) => win && win.webContents.send(ch, payload);
  const template = [
    ...(isMac ? [{
      label: app.name,
      submenu: [
        { role: 'about' }, { type: 'separator' },
        { label: '设置…', accelerator: 'Cmd+,', click: () => send('menu', 'settings') },
        { type: 'separator' }, { role: 'hide' }, { role: 'hideOthers' }, { type: 'separator' }, { role: 'quit' }
      ]
    }] : []),
    {
      label: '文件',
      submenu: [
        { label: '新建笔记', accelerator: 'CmdOrCtrl+N', click: () => send('menu', 'new') },
        { label: '打开…', accelerator: 'CmdOrCtrl+O', click: () => send('menu', 'open') },
        { label: '保存', accelerator: 'CmdOrCtrl+S', click: () => send('menu', 'save') },
        { type: 'separator' },
        { label: '导入 PDF…', accelerator: 'CmdOrCtrl+Shift+P', click: () => send('menu', 'import-pdf') },
        { label: '导出…', accelerator: 'CmdOrCtrl+E', click: () => send('menu', 'export') },
        { label: '导出全部页 PDF…', click: () => send('menu', 'export-pdf') },
        { label: '导出当前页 PNG…', click: () => send('menu', 'export-png') },
        { type: 'separator' },
        { label: '历史备份…', click: () => send('menu', 'backups') },
        ...(isMac ? [] : [{ type: 'separator' }, { role: 'quit', label: '退出' }])
      ]
    },
    {
      label: '编辑',
      submenu: [
        { label: '撤销', accelerator: 'CmdOrCtrl+Z', click: () => send('menu', 'undo') },
        { label: '重做', accelerator: 'CmdOrCtrl+Shift+Z', click: () => send('menu', 'redo') },
        { type: 'separator' },
        { label: '删除所选', accelerator: 'Delete', click: () => send('menu', 'delete') }
      ]
    },
    {
      label: '视图',
      submenu: [
        { label: '放大', accelerator: 'CmdOrCtrl+=', click: () => send('menu', 'zoom-in') },
        { label: '缩小', accelerator: 'CmdOrCtrl+-', click: () => send('menu', 'zoom-out') },
        { label: '适应页面', accelerator: 'CmdOrCtrl+0', click: () => send('menu', 'zoom-fit') },
        { type: 'separator' },
        { label: '全屏', accelerator: 'Ctrl+Cmd+F', click: () => send('menu', 'fullscreen') },
        { label: '设置面板', accelerator: 'CmdOrCtrl+,', click: () => send('menu', 'settings') },
        { type: 'separator' },
        { label: '显示底部页面缩略条', accelerator: 'CmdOrCtrl+Shift+P', click: () => send('menu', 'toggle-strip') },
        { label: '笔记本与页面', accelerator: 'CmdOrCtrl+B', click: () => send('menu', 'notebooks') },
        { label: '新建页面', accelerator: 'CmdOrCtrl+Shift+N', click: () => send('menu', 'new-page') },
        { type: 'separator' },
        { label: '上一页', accelerator: 'PageUp', click: () => send('menu', 'prev-page') },
        { label: '下一页', accelerator: 'PageDown', click: () => send('menu', 'next-page') },
        { type: 'separator' },
        { role: 'toggleDevTools', label: '开发者工具' },
        { role: 'reload', label: '重新载入' }
      ]
    },
    { role: 'windowMenu' }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/* ---------------- 生命周期 ---------------- */
app.whenReady().then(async () => {
  await ensureDirs();
  registerProtocol();
  buildMenu();
  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => { if (!isMac) app.quit(); });

// 第二实例聚焦已有窗口
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) app.quit();
else app.on('second-instance', () => { if (win) { win.show(); win.focus(); } });
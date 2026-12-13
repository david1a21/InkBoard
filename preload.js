/* InkBoard - preload.js
 * 只暴露必要的 IPC 能力，渲染进程无 Node 权限。
 */
'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('inkboard', {
  info: () => ipcRenderer.invoke('app:info'),
  // 系统剪贴板里的图片（没有就返回空串）
  clipImage: () => ipcRenderer.invoke('clipboard:readImage'),
  save: (data) => ipcRenderer.invoke('storage:save', { data }),
  // 大文档走这条：渲染进程自己 stringify 一次，主进程直接落盘，
  // 省掉整份对象的跨进程克隆和主进程再 stringify 一遍
  saveJson: (meta, json) => ipcRenderer.invoke('storage:saveJson', { meta, json }),
  list: () => ipcRenderer.invoke('storage:list'),
  load: (id) => ipcRenderer.invoke('storage:load', id),
  remove: (id) => ipcRenderer.invoke('storage:delete', id),
  /* 删除记录（墓碑）：给「云同步别把删掉的搬回来」用，也给删除链路的自检用 */
  deletedList: () => ipcRenderer.invoke('storage:deleted'),
  syncDryRun: (payload) => ipcRenderer.invoke('sync:dry', payload),
  backups: (id) => ipcRenderer.invoke('storage:backups', id),
  backupsTrim: (id, keep) => ipcRenderer.invoke('storage:backupsTrim', { id, keep }),
  backupsPurge: (id) => ipcRenderer.invoke('storage:backupsPurge', id),
  revealBackups: (id) => ipcRenderer.invoke('storage:revealBackups', id),
  restore: (file) => ipcRenderer.invoke('storage:restore', file),
  reveal: (id) => ipcRenderer.invoke('storage:reveal', id),
  /* PDF 原始字节走单独文件：不占笔记 JSON，也不常驻内存 */
  pdfPut: (id, bytes) => ipcRenderer.invoke('pdf:put', { id, bytes }),
  pdfGet: (rel) => ipcRenderer.invoke('pdf:get', rel),
  pdfDel: (rel) => ipcRenderer.invoke('pdf:del', rel),
  pdfList: () => ipcRenderer.invoke('pdf:list'),
  exportFile: (payload) => ipcRenderer.invoke('file:export', payload),
  /* 打开 PDF 里的外链（只放行 http/https/mailto） */
  openLink: (url) => ipcRenderer.invoke('link:open', url),
  openFile: (opts) => ipcRenderer.invoke('file:open', opts),
  saveImage: (payload) => ipcRenderer.invoke('file:saveImage', payload),
  saveBytes: (payload) => ipcRenderer.invoke('file:saveBytes', payload),
  chooseDir: () => ipcRenderer.invoke('file:chooseDir'),
  writeInto: (payload) => ipcRenderer.invoke('file:writeInto', payload),
  /* LibreOffice 当后台排版引擎：状态探测 / 转 PDF / 打开原件 */
  officeStatus: () => ipcRenderer.invoke('office:status'),
  officeConvert: (payload) => ipcRenderer.invoke('office:convert', payload),
  officeOpen: (p) => ipcRenderer.invoke('office:open', p),
  readPath: (p) => ipcRenderer.invoke('office:readPath', p),
  officeReveal: (p) => ipcRenderer.invoke('office:reveal', p),
  officeClean: (dir) => ipcRenderer.invoke('office:clean', dir),
  setTitle: (t) => ipcRenderer.invoke('app:setTitle', t),
  fullscreen: (on) => ipcRenderer.invoke('window:fullscreen', on),
  onFullscreen: (cb) => ipcRenderer.on('ui:fullscreen', (_e, on) => cb(on)),
  close: () => ipcRenderer.send('window:close'),
  minimize: () => ipcRenderer.send('window:minimize'),
  maximize: () => ipcRenderer.send('window:maximize'),
  updateState: () => ipcRenderer.invoke('update:state'),
  updateCheck: (arg) => ipcRenderer.invoke('update:check', arg),
  updateApply: (arg) => ipcRenderer.invoke('update:apply', arg),
  updateReset: () => ipcRenderer.invoke('update:reset'),
  updateRestart: () => ipcRenderer.invoke('update:restart'),
  syncTest: (cfg) => ipcRenderer.invoke('sync:test', cfg),
  syncRun: (cfg) => ipcRenderer.invoke('sync:run', cfg),
  onMenu: (cb) => ipcRenderer.on('menu', (_e, action) => cb(action)),
  onFlush: (cb) => ipcRenderer.on('app:flush', () => cb()),
  flushDone: () => ipcRenderer.send('app:flush-done')
});
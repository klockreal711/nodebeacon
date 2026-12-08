'use strict';
/* 渲染进程只拿到这一个受控入口，拿不到 Node / Electron 本体 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktopAPI', {
  isDesktop: true,
  getSettings: () => ipcRenderer.invoke('app:getSettings'),
  setSettings: (patch) => ipcRenderer.invoke('app:setSettings', patch),
  quit: () => ipcRenderer.invoke('app:quit'),
  minimize: () => ipcRenderer.invoke('app:minimize'),
  version: () => ipcRenderer.invoke('app:version'),
  // 只用系统默认程序打开 mailto 等外部链接，主进程白名单校验
  openExternal: (url) => ipcRenderer.invoke('app:openExternal', url),
});

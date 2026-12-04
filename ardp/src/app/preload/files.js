'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

const on = (channel) => (fn) => ipcRenderer.on(channel, (_e, ...args) => fn(...args));

// this window looks through two sets of files, left and right, changes them and copies between them
contextBridge.exposeInMainWorld('ardpFiles', {
  about: () => ipcRenderer.invoke('files:about'),
  list: (side, path) => ipcRenderer.invoke('files:list', side, path),
  act: (side, op, args) => ipcRenderer.invoke('files:act', side, op, args),
  copy: (order) => ipcRenderer.invoke('files:copy', order),
  // files dragged in from the desktop are known to the page by name only. where they are is looked up here
  drop: (files, side, folder) => ipcRenderer.invoke('files:drop', [...files].map((file) => webUtils.getPathForFile(file)).filter(Boolean), side, folder),
  stop: () => ipcRenderer.send('files:stop'),
  onProgress: on('files:progress'),
  window: (action) => ipcRenderer.send('window:action', action),
  onWindow: on('window:state'),
});

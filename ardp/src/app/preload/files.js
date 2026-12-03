'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const on = (channel) => (fn) => ipcRenderer.on(channel, (_e, ...args) => fn(...args));

// this window can ask what is in a folder of the other computer, and nothing more
contextBridge.exposeInMainWorld('ardpFiles', {
  about: () => ipcRenderer.invoke('files:about'),
  list: (path) => ipcRenderer.invoke('files:list', path),
  window: (action) => ipcRenderer.send('window:action', action),
  onWindow: on('window:state'),
});

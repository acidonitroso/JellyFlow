const { contextBridge } = require('electron');

contextBridge.exposeInMainWorld('jellyflowDesktop', {
  isElectron: true,
  platform: process.platform,
});

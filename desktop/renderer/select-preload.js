const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('pick', {
  onShot: (cb) => ipcRenderer.on('shot', (_e, url) => cb(url)),
  done: (rect) => ipcRenderer.send('select:done', rect),
  cancel: () => ipcRenderer.send('select:cancel'),
});

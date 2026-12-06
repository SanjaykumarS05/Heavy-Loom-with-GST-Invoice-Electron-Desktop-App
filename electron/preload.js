const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktopApp', {
  isElectron: true,
  platform: process.platform,
  selectBackupFile: () => ipcRenderer.invoke('backup:select-file'),
  openBackupFolder: () => ipcRenderer.invoke('backup:open-folder'),
  restartApp: () => ipcRenderer.invoke('app:restart'),
});

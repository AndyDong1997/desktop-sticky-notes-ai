const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('stickyAPI', {
  loadState: () => ipcRenderer.invoke('state:load'),
  saveState: (state) => ipcRenderer.invoke('state:save', state),
  setAlwaysOnTop: (enabled) => ipcRenderer.invoke('window:always-on-top', enabled),
  setModalAppearance: (enabled) => ipcRenderer.send('window:modal-appearance', enabled),
  getAutoLaunch: () => ipcRenderer.invoke('startup:get'),
  setAutoLaunch: (enabled) => ipcRenderer.invoke('startup:set', enabled),
  getSyncInfo: () => ipcRenderer.invoke('sync:info'),
  validateSyncPeer: (ip) => ipcRenderer.invoke('sync:validate-peer', ip),
  runSync: () => ipcRenderer.invoke('sync:run'),
  onSyncUpdated: (callback) => ipcRenderer.on('sync:updated', callback),
  chooseStorageDirectory: () => ipcRenderer.invoke('storage:choose-directory'),
  openStorageDirectory: (storagePath) => ipcRenderer.invoke('storage:open-directory', storagePath),
  validateAI: (settings) => ipcRenderer.invoke('ai:validate', settings),
  edgeEnter: () => ipcRenderer.send('window:edge-enter'),
  edgeLeave: () => ipcRenderer.send('window:edge-leave'),
  runAI: (payload) => ipcRenderer.invoke('ai:run', payload)
});

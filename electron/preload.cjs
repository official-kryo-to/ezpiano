/** The bridge between the ezpiano page and the desktop app (window.ezpianoDesktop). */
const { contextBridge, ipcRenderer, webUtils } = require('electron')

const listen = (channel) => (fn) => {
  const handler = (_e, payload) => fn(payload)
  ipcRenderer.on(channel, handler)
  return () => ipcRenderer.removeListener(channel, handler)
}

contextBridge.exposeInMainWorld('ezpianoDesktop', {
  info: () => ipcRenderer.invoke('app:info'),
  pickVideo: () => ipcRenderer.invoke('video:pick'),
  pathForFile: (file) => webUtils.getPathForFile(file),
  openVideo: (path) => ipcRenderer.invoke('video:open', path),
  detect: (keyboard) => ipcRenderer.invoke('video:detect', keyboard),
  extractAudio: (path) => ipcRenderer.invoke('video:audio', path),
  cancel: () => ipcRenderer.invoke('video:cancel'),
  downloadYouTube: (url) => ipcRenderer.invoke('youtube:download', url),
  readFile: (path) => ipcRenderer.invoke('file:read', path),
  onProgress: listen('video:progress'),
  onUpdate: listen('update'),
  installUpdate: () => ipcRenderer.invoke('update:install'),
})

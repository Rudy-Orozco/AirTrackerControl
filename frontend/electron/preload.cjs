/**
 * Runs in the page before it loads (desktop app only). Gives the page a small,
 * safe bridge for page zoom and quitting, which a web page can't otherwise do:
 * window.desktop.zoom(step), .zoomFactor(), .onZoom(callback), .quit(), and
 * .updateStatus(), .checkForUpdates(), .installUpdate(), .deferUpdate() and
 * .onUpdateStatus(callback), and .recording for recordings of the feed.
 * (CommonJS: Electron's sandboxed preload scripts can't be ES modules.)
 */
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('desktop', {
  /** +1 zooms in a step, -1 out, 0 back to 100%. Resolves to the new zoom factor. */
  zoom: (direction) => ipcRenderer.invoke('zoom', direction),
  zoomFactor: () => ipcRenderer.invoke('zoom', null),
  /** Called with the zoom factor whenever it changes (buttons, keys or Ctrl+scroll). */
  onZoom: (callback) => {
    const listener = (_event, factor) => callback(factor)
    ipcRenderer.on('zoom', listener)
    return () => ipcRenderer.removeListener('zoom', listener)
  },
  /** Shuts the app down. */
  quit: () => ipcRenderer.invoke('quit'),
  /** Where updating has got to (see updateStatus in electron/main.mjs). */
  updateStatus: () => ipcRenderer.invoke('update-status'),
  /** Looks for a new release now; resolves to the status after. */
  checkForUpdates: () => ipcRenderer.invoke('check-for-updates'),
  /** Installs a downloaded update now (the app restarts). */
  installUpdate: () => ipcRenderer.invoke('install-update'),
  /** Puts off a downloaded update's countdown, while there are deferrals left; resolves to the status after. */
  deferUpdate: () => ipcRenderer.invoke('defer-update'),
  /** Called with the status whenever it changes. */
  onUpdateStatus: (callback) => {
    const listener = (_event, status) => callback(status)
    ipcRenderer.on('update-status', listener)
    return () => ipcRenderer.removeListener('update-status', listener)
  },
  /** Recordings of the aircraft feed, for playback (see electron/recordings.mjs). */
  recording: {
    status: () => ipcRenderer.invoke('recording-status'),
    onStatus: (callback) => {
      const listener = (_event, status) => callback(status)
      ipcRenderer.on('recording-status', listener)
      return () => ipcRenderer.removeListener('recording-status', listener)
    },
    start: (options) => ipcRenderer.invoke('recording-start', options),
    stop: () => ipcRenderer.invoke('recording-stop'),
    add: (snapshot) => ipcRenderer.send('recording-add', snapshot),
    addWeather: (piece) => ipcRenderer.send('recording-add-weather', piece),
    weatherIndex: (id) => ipcRenderer.invoke('recording-weather-index', id),
    weatherFrame: (id, file) => ipcRenderer.invoke('recording-weather-frame', id, file),
    list: () => ipcRenderer.invoke('recording-list'),
    chunk: (id, index) => ipcRenderer.invoke('recording-chunk', id, index),
    remove: (id) => ipcRenderer.invoke('recording-delete', id),
    reveal: (id) => ipcRenderer.invoke('recording-reveal', id),
  },
})

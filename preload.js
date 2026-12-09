const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("posApi", {
  getAll: () => ipcRenderer.invoke("pos:getAll"),
  saveAll: (nextState) => ipcRenderer.invoke("pos:saveAll", nextState),
  unlockApp: (code) => ipcRenderer.invoke("pos:unlockApp", code),
  authorizeClient: (creds) => ipcRenderer.invoke("pos:authorizeClient", creds),
  logoutClient: () => ipcRenderer.invoke("pos:logoutClient"),
  syncNow: () => ipcRenderer.invoke("pos:syncNow"),
  getPrinters: () => ipcRenderer.invoke("pos:getPrinters"),
  printReceipt: (payload) => ipcRenderer.invoke("pos:printReceipt", payload)
});

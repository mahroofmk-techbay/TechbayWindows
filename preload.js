const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("posApi", {
  getAll: () => ipcRenderer.invoke("pos:get-all"),
  saveAll: (nextState) => ipcRenderer.invoke("pos:save-all", nextState),
  unlockApp: (code) => ipcRenderer.invoke("pos:unlock-app", code),
  authorizeClient: (creds) => ipcRenderer.invoke("pos:authorize-client", creds),
  logoutClient: () => ipcRenderer.invoke("pos:logout-client"),
  syncNow: () => ipcRenderer.invoke("pos:sync-now"),
  getPrinters: () => ipcRenderer.invoke("pos:get-printers"),
  printReceipt: (payload) => ipcRenderer.invoke("pos:print-receipt", payload)
});

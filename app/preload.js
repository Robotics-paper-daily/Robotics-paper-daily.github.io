// Preload for both the main shell window and the settings window. Exposes a
// single privileged surface (window.paperBridge) over IPC. contextIsolation is
// on, so the page's main world only ever sees this frozen object — never node.

const { contextBridge, ipcRenderer } = require("electron");

// Never expose the privileged surface inside report/web subframes. The live
// report runs in a unique-origin sandbox and talks to the shell through a
// narrow, schema-checked postMessage RPC instead.
if (process.isMainFrame) {
// Fan-out so the sidebar renderer and any other subscriber can both listen.
const progressSubs = new Set();
ipcRenderer.on("paper:progress", (_e, evt) => {
  for (const cb of progressSubs) {
    try {
      cb(evt);
    } catch {}
  }
});
// Local full-text translation jobs use their own channel so they never drive
// the 帮我读 (reading-job) buttons.
const translateSubs = new Set();
ipcRenderer.on("translate:progress", (_e, evt) => {
  for (const cb of translateSubs) {
    try {
      cb(evt);
    } catch {}
  }
});

contextBridge.exposeInMainWorld("paperBridge", {
  // jobs
  read: (payload) => ipcRenderer.invoke("paper:read", payload),
  cancel: (jobId) => ipcRenderer.invoke("paper:cancel", jobId),
  listJobs: () => ipcRenderer.invoke("job:list"),
  openFolder: (jobId) => ipcRenderer.invoke("job:openFolder", jobId),
  openInObsidian: (jobId) => ipcRenderer.invoke("job:openInObsidian", jobId),
  // already-read indicator + manual 已读 toggle (writes the note's checkbox)
  readPapers: () => ipcRenderer.invoke("vault:readPapers"),
  openNote: (relNoExt) => ipcRenderer.invoke("vault:openNote", relNoExt),
  setReadStatus: (relNoExt, read) => ipcRenderer.invoke("vault:setReadStatus", relNoExt, read),
  // in-app note reader: selector = {rel, baseId} | {jobId} | {token} | {baseId}
  viewNote: (selector) => ipcRenderer.invoke("note:view", selector),
  // diagnostics log (<userData>/logs): failures and automatic retries only
  diagLog: (entry) => ipcRenderer.invoke("diag:log", entry),
  openDiagnosticsFolder: () => ipcRenderer.invoke("diag:openFolder"),
  // settings / env
  getSettings: () => ipcRenderer.invoke("settings:get"),
  setSettings: (patch) => ipcRenderer.invoke("settings:set", patch),
  probeEnv: (draft, options) => ipcRenderer.invoke("env:probe", draft, options),
  listTraeModels: () => ipcRenderer.invoke("trae:models"),
  codexModelChoice: (draft) => ipcRenderer.invoke("codex:modelChoice", draft),
  openSettings: () => ipcRenderer.invoke("settings:open"),
  getZoteroSession: () => ipcRenderer.invoke("zotero:getSession"),
  getZoteroCredentialStatus: () => ipcRenderer.invoke("zotero:credentialStatus"),
  verifyAndSaveZoteroCredentials: (apiKey) =>
    ipcRenderer.invoke("zotero:verifyAndSaveCredentials", apiKey),
  clearZoteroCredentials: () => ipcRenderer.invoke("zotero:clearCredentials"),
  getZoteroSetupStatus: (draftRoot) => ipcRenderer.invoke("zotero:setupStatus", draftRoot),
  consumeReportGesture: (payload) => ipcRenderer.invoke("report:consumeGesture", payload),
  pickVault: () => ipcRenderer.invoke("settings:pickVault"),
  pickCodex: () => ipcRenderer.invoke("settings:pickCodex"),
  pickClaude: () => ipcRenderer.invoke("settings:pickClaude"),
  pickTrae: () => ipcRenderer.invoke("settings:pickTrae"),
  pickPython: () => ipcRenderer.invoke("settings:pickPython"),
  pickZoteroAttachmentRoot: () => ipcRenderer.invoke("settings:pickZoteroAttachmentRoot"),
  // Local linked-file storage. The main process derives and validates the
  // destination; renderer code can only provide the arXiv PDF URL.
  zoteroWriteLinkedPdf: (payload) => ipcRenderer.invoke("zotero:writeLinkedPdf", payload),
  // The Chinese translation of a paper as a second linked attachment ({ baseId } only).
  zoteroWriteLinkedTranslation: (payload) => ipcRenderer.invoke("zotero:writeLinkedTranslation", payload),
  // arxiv metadata (read-modal 加入 Zotero, link/ID path)
  arxivMeta: (idOrUrl) => ipcRenderer.invoke("arxiv:meta", idOrUrl),
  // local full-text translation (arXiv LaTeX → Chinese PDF)
  translateStart: (payload) => ipcRenderer.invoke("translate:start", payload),
  translateCancel: (jobId) => ipcRenderer.invoke("translate:cancel", jobId),
  translateList: () => ipcRenderer.invoke("translate:list"),
  translateOutputs: (baseIds) => ipcRenderer.invoke("translate:outputs", baseIds),
  translateRecent: () => ipcRenderer.invoke("translate:recent"),
  translateOpenFolder: (arxivId) => ipcRenderer.invoke("translate:openFolder", arxivId),
  translateOpenFile: (arxivId, name) => ipcRenderer.invoke("translate:openFile", arxivId, name),
  translateRemove: (arxivId) => ipcRenderer.invoke("translate:remove", arxivId),
  translateModels: (draft) => ipcRenderer.invoke("translate:models", draft),
  translateProbe: (draft) => ipcRenderer.invoke("translate:probe", draft),
  translateSaveKey: (apiKey) => ipcRenderer.invoke("translate:saveKey", apiKey),
  translateClearKey: () => ipcRenderer.invoke("translate:clearKey"),
  pickTexDir: () => ipcRenderer.invoke("settings:pickTexDir"),
  onTranslateProgress: (cb) => {
    translateSubs.add(cb);
    return () => translateSubs.delete(cb);
  },
  // in-app tabs + external links
  openExternal: (url) => ipcRenderer.invoke("open-external", url),
  onOpenTab: (cb) => {
    const h = (_e, url) => {
      try {
        cb(url);
      } catch {}
    };
    ipcRenderer.on("open-tab", h);
    return () => ipcRenderer.removeListener("open-tab", h);
  },
  onZoteroCredentialsChanged: (cb) => {
    const h = (_e, status) => {
      try {
        cb(status);
      } catch {}
    };
    ipcRenderer.on("zotero:credentialsChanged", h);
    return () => ipcRenderer.removeListener("zotero:credentialsChanged", h);
  },
  // progress subscription; returns an unsubscribe fn (created in this world)
  onProgress: (cb) => {
    progressSubs.add(cb);
    return () => progressSubs.delete(cb);
  },
});
}

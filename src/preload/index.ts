import { contextBridge, ipcRenderer } from 'electron';
import type { ApiResult, CloudSyncApi, Dashboard } from '../shared/types';

async function call<T>(channel: string, ...args: unknown[]): Promise<T> {
  const result = await ipcRenderer.invoke(channel, ...args) as ApiResult<T>;
  if (!result.ok) {
    const error = new Error(result.error.message) as Error & { code?: string };
    error.code = result.error.code;
    throw error;
  }
  return result.data;
}

const api: CloudSyncApi = {
  getDashboard: () => call('dashboard:get'),
  refresh: () => call('dashboard:refresh'),
  onDashboard: (callback: (dashboard: Dashboard) => void) => {
    const listener = (_event: unknown, dashboard: Dashboard) => callback(dashboard);
    ipcRenderer.on('dashboard:update', listener);
    return () => ipcRenderer.removeListener('dashboard:update', listener);
  },
  generateHostCode: () => call('pairing:generate'),
  redeemHostCode: (code) => call('pairing:redeem', code),
  cancelHostCode: () => call('pairing:cancel'),
  clearPairingReport: () => call('pairing:clear-report'),
  copyHostCode: (expected) => call('pairing:copy', expected),
  copyText: (text) => call('clipboard:write', text),
  removePeer: (deviceId) => call('peers:remove', deviceId),
  chooseFolders: () => call('dialog:choose-folders'),
  preflightFolders: (paths) => call('folders:preflight', paths),
  addFolder: (input) => call('folders:add', input),
  previewAccept: (folderId, senderId, mode, selectedPath) => call('offers:preview-accept', folderId, senderId, mode, selectedPath),
  chooseAcceptDirectory: (mode) => call('dialog:choose-accept-dir', mode),
  acceptOffer: (input) => call('offers:accept', input),
  rejectOffer: (folderId, senderId) => call('offers:reject', folderId, senderId),
  restoreIgnored: () => call('offers:restore-ignored'),
  setTaskPaused: (taskId, paused) => call('tasks:set-paused', taskId, paused),
  rescanTask: (taskId) => call('tasks:rescan', taskId),
  openTaskFolder: (taskId) => call('tasks:open-folder', taskId),
  updateTask: (taskId, input) => call('tasks:update', taskId, input),
  removeTask: (taskId) => call('tasks:remove', taskId),
  listVersions: (taskId) => call('versions:list', taskId),
  saveVersionCopy: (taskId, relativePath, versionTime) => call('versions:save-copy', taskId, relativePath, versionTime),
  restoreVersion: (taskId, relativePath, versionTime) => call('versions:restore', taskId, relativePath, versionTime),
  getActivity: (query) => call('activity:get', query ?? {}),
  updatePrefs: (input) => call('prefs:update', input),
  checkClock: () => call('clock:check'),
  exportDiagnostics: () => call('diagnostics:export'),
  retryEngine: () => call('engine:retry'),
  quitApp: () => call('app:quit'),
};

contextBridge.exposeInMainWorld('cloudSync', api);

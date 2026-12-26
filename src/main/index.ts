import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, Notification, shell, Tray } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { AppService } from './core/appService';
import { engineBinaryName } from './core/engineManager';
import { AppError, toAppError } from './core/errors';
import { StaticNetwork, TailscaleCliNetwork } from './core/network';
import type { ActivityQuery, AddFolderInput, ApiResult, Dashboard, UpdatePrefsInput, UpdateTaskInput } from '../shared/types';

const APP_ID = 'com.cloudsync.desktop';
const dataDir = process.env.CLOUDSYNC_DATA_DIR
  ? path.resolve(process.env.CLOUDSYNC_DATA_DIR)
  : path.join(app.getPath('appData'), 'CloudSync');
app.setPath('userData', dataDir);

if (process.platform === 'win32') app.setAppUserModelId(APP_ID);

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let service: AppService | null = null;
let isQuitting = false;
let shutdownComplete = false;
let shuttingDown = false;
let hasShownTrayHint = false;
let currentDashboard: Dashboard | null = null;
let previousIncomingKeys = new Set<string>();
let previousConflictCount = 0;
let lastConflictNotificationAt = 0;
let firstDashboardSeen = false;

function assetsDir(): string {
  return app.isPackaged ? path.join(process.resourcesPath, 'assets') : path.join(app.getAppPath(), 'assets');
}

function engineBinaryPath(): string {
  const platformDir = process.platform === 'win32' ? 'win' : 'mac';
  if (app.isPackaged) return path.join(process.resourcesPath, 'engine', platformDir, engineBinaryName());
  return path.join(app.getAppPath(), 'vendor', 'engine', platformDir, engineBinaryName());
}

function showWindow(): void {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function createWindow(): BrowserWindow {
  const iconPath = path.join(assetsDir(), 'icon.png');
  const win = new BrowserWindow({
    width: 1180,
    height: 800,
    minWidth: 940,
    minHeight: 640,
    show: false,
    title: '私有同步',
    backgroundColor: '#f4f7fb',
    autoHideMenuBar: true,
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    webPreferences: {
      preload: path.join(app.getAppPath(), 'dist', 'preload', 'index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
    },
  });
  win.setMenuBarVisibility(false);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, url) => {
    const allowed = url.startsWith('file://') || (!app.isPackaged && url.startsWith('http://127.0.0.1:5173'));
    if (!allowed) event.preventDefault();
  });
  win.once('ready-to-show', () => win.show());
  win.on('close', (event) => {
    if (isQuitting) return;
    event.preventDefault();
    win.hide();
    if (!hasShownTrayHint) {
      hasShownTrayHint = true;
      try {
        if (Notification.isSupported()) {
          new Notification({ title: '私有同步仍在后台运行', body: '同步会继续在后台进行。可从系统托盘或菜单栏重新打开，或选择完全退出。' }).show();
        }
      } catch { /* notifications are optional */ }
    }
  });
  win.on('closed', () => { if (mainWindow === win) mainWindow = null; });

  const devUrl = !app.isPackaged ? process.env.CLOUDSYNC_DEV_SERVER_URL : undefined;
  if (devUrl) void win.loadURL(devUrl);
  else void win.loadFile(path.join(app.getAppPath(), 'dist', 'renderer', 'index.html'));
  return win;
}

async function setAllTasksPaused(paused: boolean): Promise<void> {
  if (!service) return;
  try {
    const dashboard = await service.getDashboard();
    for (const task of dashboard.tasks) {
      if (task.paused !== paused) await service.setTaskPaused(task.id, paused);
    }
  } catch { /* tray action errors are visible in the main window */ }
}

function rebuildTrayMenu(): void {
  if (!tray) return;
  const d = currentDashboard;
  let status = '正在启动同步引擎…';
  if (d) {
    if (d.device.error) status = '同步引擎需要处理';
    else if (!d.device.ready) status = '等待 Tailscale 联网';
    else status = d.peers.some((p) => p.connected) ? '已连接，正在同步' : '等待对方设备联网';
  }
  const menu = Menu.buildFromTemplate([
    { label: '私有同步', enabled: false },
    { label: status, enabled: false },
    { type: 'separator' },
    { label: '打开主窗口', click: () => showWindow() },
    { label: '暂停全部任务', click: () => { void setAllTasksPaused(true); } },
    { label: '恢复全部任务', click: () => { void setAllTasksPaused(false); } },
    { type: 'separator' },
    { label: '完全退出私有同步', click: () => app.quit() },
  ]);
  tray.setContextMenu(menu);
  tray.setToolTip(`私有同步 · ${status}`);
}

function createTray(): void {
  let image: Electron.NativeImage;
  if (process.platform === 'darwin') {
    // Monochrome template image adapts automatically to light/dark menu bars.
    image = nativeImage.createFromPath(path.join(assetsDir(), 'trayTemplate.png'));
    if (!image.isEmpty()) image.setTemplateImage(true);
  } else {
    image = nativeImage.createFromPath(path.join(assetsDir(), 'tray.png'));
    if (!image.isEmpty()) image = image.resize({ width: 18, height: 18 });
  }
  tray = new Tray(image.isEmpty() ? nativeImage.createEmpty() : image);
  tray.on('click', () => showWindow());
  tray.on('double-click', () => showWindow());
  rebuildTrayMenu();
}

function notifyDashboard(dashboard: Dashboard): void {
  currentDashboard = dashboard;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('dashboard:update', dashboard);
  }
  rebuildTrayMenu();
  const incomingKeys = new Set(dashboard.incoming.map((o) => `${o.folderId}:${o.senderId}`));
  const conflictCount = dashboard.conflicts.length;
  if (firstDashboardSeen && dashboard.prefs.notifications && !mainWindow?.isFocused()) {
    try {
      if (Notification.isSupported()) {
        for (const offer of dashboard.incoming) {
          const key = `${offer.folderId}:${offer.senderId}`;
          if (!previousIncomingKeys.has(key)) {
            new Notification({ title: '收到新的共享邀请', body: `${offer.senderName} 想共享「${offer.label}」，请在私有同步中确认。` }).show();
          }
        }
        const now = Date.now();
        if (conflictCount > previousConflictCount && now - lastConflictNotificationAt > 30_000) {
          lastConflictNotificationAt = now;
          new Notification({ title: '发现新的同步冲突', body: '主文件与冲突副本均已保留，请打开「冲突与恢复」核对。' }).show();
        }
      }
    } catch { /* notifications are optional */ }
  }
  previousIncomingKeys = incomingKeys;
  previousConflictCount = conflictCount;
  firstDashboardSeen = true;
}

function isTrustedSender(event: Electron.IpcMainInvokeEvent): boolean {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return false;
  const url = event.senderFrame?.url ?? '';
  return url.startsWith('file://') || (!app.isPackaged && url.startsWith('http://127.0.0.1:5173/'));
}

function handle<T>(channel: string, fn: (...args: unknown[]) => Promise<T> | T): void {
  ipcMain.handle(channel, async (event, ...args): Promise<ApiResult<T>> => {
    if (!isTrustedSender(event)) {
      return { ok: false, error: { code: 'FORBIDDEN', message: '拒绝未授权的本机调用' } };
    }
    try {
      const data = await fn(...args);
      return { ok: true, data };
    } catch (error) {
      const appError = toAppError(error);
      return { ok: false, error: { code: appError.code, message: appError.message } };
    }
  });
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value) throw new AppError('INPUT_INVALID', `${label}无效`);
  return value;
}

function applyAutoStart(enabled: boolean): void {
  if (!app.isPackaged) return;
  try {
    app.setLoginItemSettings({
      openAtLogin: enabled,
      path: process.execPath,
      args: [],
    });
  } catch {
    // Some managed systems block login item changes; the preference is still stored.
  }
}

function registerIpc(): void {
  handle('dashboard:get', async () => {
    if (!service) throw new AppError('STARTUP_FAILED', '程序尚未完成初始化');
    return service.getDashboard();
  });
  handle('dashboard:refresh', async () => service!.refresh());
  handle('pairing:generate', async () => service!.generateHostCode());
  handle('pairing:redeem', async (code) => service!.redeemHostCode(requireString(code, '主机识别码')));
  handle('pairing:cancel', async () => service!.cancelHostCode());
  handle('pairing:clear-report', async () => service!.clearPairingReport());
  handle('pairing:copy', async (expected) => {
    const code = requireString(expected, '主机识别码');
    const dashboard = await service!.getDashboard();
    const current = dashboard.pairing.hostCode;
    if (!current || current !== code) {
      throw new AppError('PAIR_CHANGED', '主机识别码已更新或已过期，请复制最新识别码。');
    }
    try {
      await clipboard.writeText(code);
      if ((await clipboard.readText()) !== code) throw new Error('clipboard readback mismatch');
    } catch {
      throw new AppError('COPY_FAILED', '无法写入剪贴板，请手动选中识别码复制。');
    }
  });
  handle('clipboard:write', async (text) => {
    const value = requireString(text, '文本');
    try {
      await clipboard.writeText(value);
      if ((await clipboard.readText()) !== value) throw new Error('clipboard readback mismatch');
    } catch {
      throw new AppError('COPY_FAILED', '无法写入剪贴板，请手动选中文本复制。');
    }
  });
  handle('peers:remove', async (deviceId) => service!.removePeer(requireString(deviceId, '设备 ID')));

  handle('dialog:choose-folders', async () => {
    if (!mainWindow) return [];
    const result = await dialog.showOpenDialog(mainWindow, {
      title: '选择要同步的文件夹（可多选）',
      buttonLabel: '选择这些文件夹',
      properties: ['openDirectory', 'multiSelections', 'dontAddToRecent'],
    });
    return result.canceled ? [] : result.filePaths;
  });
  handle('folders:preflight', async (paths) => {
    if (!Array.isArray(paths) || paths.some((p) => typeof p !== 'string')) throw new AppError('INPUT_INVALID', '目录列表无效');
    return service!.preflightFolders(paths as string[]);
  });
  handle('folders:add', async (input) => service!.addFolder(input as AddFolderInput));

  handle('dialog:choose-accept-dir', async (mode) => {
    if (!mainWindow) return null;
    const isParent = mode === 'parent';
    const result = await dialog.showOpenDialog(mainWindow, {
      title: isParent ? '选择存放共享的父目录（将自动创建子文件夹）' : '选择一个空文件夹直接作为同步目录',
      buttonLabel: isParent ? '使用此父目录' : '使用此空文件夹',
      properties: ['openDirectory', 'createDirectory', 'dontAddToRecent'],
    });
    return result.canceled ? null : result.filePaths[0] ?? null;
  });
  handle('offers:preview-accept', async (folderId, senderId, mode, selectedPath) => {
    if (mode !== 'parent' && mode !== 'direct') throw new AppError('INPUT_INVALID', '保存方式无效');
    return service!.previewAccept(requireString(folderId, '共享 ID'), requireString(senderId, '发送设备'), mode, requireString(selectedPath, '目标目录'));
  });
  handle('offers:accept', async (input) => service!.acceptOffer(input as Parameters<AppService['acceptOffer']>[0]));
  handle('offers:reject', async (folderId, senderId) => service!.rejectOffer(requireString(folderId, '共享 ID'), requireString(senderId, '发送设备')));
  handle('offers:restore-ignored', async () => service!.restoreIgnored());

  handle('tasks:set-paused', async (taskId, paused) => service!.setTaskPaused(requireString(taskId, '任务 ID'), paused === true));
  handle('tasks:rescan', async (taskId) => service!.rescanTask(requireString(taskId, '任务 ID')));
  handle('tasks:open-folder', async (taskId) => {
    const localPath = service!.getTaskLocalPath(requireString(taskId, '任务 ID'));
    const message = await shell.openPath(localPath);
    if (message) throw new AppError('OPEN_FAILED', `无法打开文件夹：${message}`);
  });
  handle('tasks:update', async (taskId, input) => service!.updateTask(requireString(taskId, '任务 ID'), input as UpdateTaskInput));
  handle('tasks:remove', async (taskId) => service!.removeTask(requireString(taskId, '任务 ID')));

  handle('versions:list', async (taskId) => service!.listVersions(requireString(taskId, '任务 ID')));
  handle('versions:save-copy', async (taskId, relativePath, versionTime) => {
    if (!mainWindow) return null;
    const id = requireString(taskId, '任务 ID');
    const rel = requireString(relativePath, '文件路径');
    const time = requireString(versionTime, '版本时间');
    const baseName = path.basename(rel);
    const ext = path.extname(baseName);
    const stem = baseName.slice(0, baseName.length - ext.length);
    const suggested = `${stem} (历史版本 ${time.slice(0, 10)})${ext}`.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_');
    const result = await dialog.showSaveDialog(mainWindow, {
      title: '另存历史版本副本（请保存到同步目录之外）',
      buttonLabel: '保存副本',
      defaultPath: path.join(app.getPath('downloads'), suggested),
    });
    if (result.canceled || !result.filePath) return null;
    return service!.saveVersionCopy(id, rel, time, result.filePath);
  });
  handle('versions:restore', async (taskId, relativePath, versionTime) => {
    return service!.restoreVersion(requireString(taskId, '任务 ID'), requireString(relativePath, '文件路径'), requireString(versionTime, '版本时间'));
  });

  handle('activity:get', async (query) => service!.getActivity((query && typeof query === 'object' ? query : {}) as ActivityQuery));
  handle('clock:check', async () => service!.checkClockNow());
  handle('prefs:update', async (input) => {
    const update = (input && typeof input === 'object' ? input : {}) as UpdatePrefsInput;
    const dashboard = await service!.updatePrefs(update);
    if (update.autoStart !== undefined) applyAutoStart(update.autoStart === true);
    return dashboard;
  });
  handle('diagnostics:export', async () => {
    if (!mainWindow) return null;
    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const result = await dialog.showSaveDialog(mainWindow, {
      title: '导出脱敏诊断信息',
      buttonLabel: '导出',
      defaultPath: path.join(app.getPath('documents'), `cloudsync-diagnostics-${stamp}.json`),
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    if (result.canceled || !result.filePath) return null;
    return service!.exportDiagnostics(result.filePath);
  });
  handle('engine:retry', async () => service!.retryEngine());
  handle('app:quit', async () => {
    setImmediate(() => app.quit());
  });
}

async function createService(): Promise<void> {
  const loopbackTest = !app.isPackaged && process.env.CLOUDSYNC_TEST_LOOPBACK === '1';
  const network = loopbackTest ? new StaticNetwork('127.0.0.1') : new TailscaleCliNetwork();
  const svc = new AppService({
    dataDir,
    binaryPath: engineBinaryPath(),
    appVersion: app.getVersion(),
    network,
    loopbackTest,
    syncPortOverride: loopbackTest && process.env.CLOUDSYNC_TEST_SYNC_PORT ? Number(process.env.CLOUDSYNC_TEST_SYNC_PORT) : undefined,
    disableClockCheck: process.env.CLOUDSYNC_DISABLE_NTP === '1',
    fsWatcherDelayS: loopbackTest ? 1 : 5,
    // Production uses the user-selected interval from prefs (see syncIntervalSeconds in AppService).
    rescanIntervalS: loopbackTest ? 20 : undefined,
    refreshIntervalMs: loopbackTest ? 500 : 2000,
    networkPollIntervalMs: 8000,
    onUpdate: (dashboard) => notifyDashboard(dashboard),
  });
  service = svc;
  try {
    await svc.initialize();
    const dashboard = await svc.getDashboard();
    // Re-point an existing login item at this executable (for example after switching
    // from an installed copy to a portable folder that shares the same data directory).
    if (dashboard.prefs.autoStart) applyAutoStart(true);
    if (dashboard) notifyDashboard(dashboard);
  } catch (error) {
    const message = toAppError(error).message;
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('dashboard:update', null);
    }
    dialog.showErrorBox('私有同步无法启动', `${message}\n\n应用数据目录：${dataDir}\n请保留该目录，不要删除其中的使用记录和引擎配置。`);
  }
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
  app.on('activate', () => {
    if (!mainWindow) mainWindow = createWindow();
    showWindow();
  });
  app.on('window-all-closed', () => {
    // Keep running in the tray / menu bar until the user explicitly quits.
  });
  app.on('before-quit', (event) => {
    isQuitting = true;
    if (shutdownComplete) return;
    event.preventDefault();
    if (shuttingDown) return;
    shuttingDown = true;
    void (async () => {
      try { await service?.shutdown(); } catch { /* exiting anyway */ }
      shutdownComplete = true;
      app.quit();
    })();
  });
  app.whenReady().then(async () => {
    mainWindow = createWindow();
    createTray();
    registerIpc();
    await createService();
  }).catch((error) => {
    dialog.showErrorBox('私有同步启动失败', toAppError(error).message);
    app.exit(1);
  });
}

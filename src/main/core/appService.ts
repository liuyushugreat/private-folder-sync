import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  AcceptOfferInput,
  AcceptPreview,
  ActivityDirection,
  ActivityEntry,
  ActivityQuery,
  ActivityResult,
  AddFolderInput,
  ClockStatus,
  ConflictView,
  Dashboard,
  FolderCandidate,
  IgnoredOffer,
  IncomingOffer,
  PairDeviceInfo,
  PairingActionResult,
  PairingErrorReport,
  PairingLink,
  PairingReportEndpoint,
  PairingView,
  TaskPeerView,
  TaskStatus,
  TaskSyncMode,
  TaskView,
  UpdatePrefsInput,
  UpdateTaskInput,
  VersionFile,
  VersionHistoryEntry,
  VersionList,
} from '../../shared/types';
import {
  CONFLICT_THRESHOLD_MAX_SECONDS,
  CONFLICT_THRESHOLD_MIN_SECONDS,
  SYNC_INTERVAL_OPTIONS,
} from '../../shared/types';
import { RELEASE_NOTES } from '../../shared/releaseNotes';
import { ActivityLog } from './activity';
import {
  buildRestrictedDevice,
  makePairingPayload,
} from './configPatcher';
import { EngineManager, getFreePort, type EngineRuntime } from './engineManager';
import { AppError, errorMessage } from './errors';
import type { NetworkProvider, NetworkState } from './network';
import {
  HOST_CODE_TTL_MS,
  encodeHostCode,
  parseHostCode,
  randomPairingToken,
  timingSafeTokenEqual,
} from './pairingCode';
import { redeemWithHost } from './pairingClient';
import { PairingServer, type PairingRequestContext } from './pairingServer';
import {
  assertDestinationOutsideSync,
  checkEmptyTarget,
  deriveArchivePath,
  ensureDirectoryWritable,
  isPrivateTailscaleIpv4,
  isValidDeviceId,
  normalizePath,
  pathsOverlap,
  preflightFolder,
  sanitizeFolderLabel,
  safeJoin,
  validateEntryName,
  validatePort,
  type ExistingLocation,
} from './pathSafety';
import { StateStore, type AppState, type TaskMeta } from './store';
import { SyncthingClient, SyncthingApiError } from './syncthingClient';
import { PeerRateTracker, assignTaskTransferSpeeds } from './transferRate';
import { cleanupSyncthingTempFiles } from './tempCleanup';
import { checkClockDrift, clockStateLabel, type NtpSample } from './clockCheck';
import {
  appendSyncDecisionLog,
  evaluateSyncDecision,
  findLatestArchivedVersion,
  nextConflictCopyPath,
  sha256File,
} from './syncPolicy';
import type {
  StCompletion,
  StConfig,
  StConnections,
  StDbStatus,
  StDeviceConfig,
  StEvent,
  StFolderConfig,
  StFolderError,
  StPendingFolder,
} from './syncthingTypes';

export interface AppServiceOptions {
  dataDir: string;
  binaryPath: string;
  appVersion: string;
  network: NetworkProvider;
  /** Test-only: permits loopback pairing/binding so two engines can be exercised on one machine. */
  loopbackTest?: boolean;
  syncPortOverride?: number;
  fsWatcherDelayS?: number;
  rescanIntervalS?: number;
  refreshIntervalMs?: number;
  networkPollIntervalMs?: number;
  /** Override NTP servers and query implementation for tests. */
  ntpServers?: string[];
  ntpQuery?: (host: string) => Promise<NtpSample>;
  clockCheckIntervalMs?: number;
  clockCheckInitialDelayMs?: number;
  disableClockCheck?: boolean;
  onUpdate?: (dashboard: Dashboard) => void;
}

interface DesiredBind {
  host: string;
  port: number;
  mode: 'tailscale' | 'loopback';
}

const ACTIVE_SYNC_STATES = new Set(['syncing', 'sync-preparing', 'sync-waiting']);
const ACTIVE_SCAN_STATES = new Set(['scanning', 'scan-waiting', 'waiting-to-scan', 'cleaning']);
const PAIRING_DEFAULT_PORT = 22001;
const PAIR_LINK_TIMEOUT_MS = 25_000;
const CLOCK_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

const TASK_SYNC_MODES: readonly TaskSyncMode[] = ['latest', 'source', 'receive'];

/** Maps the app-level sync mode to the Syncthing folder type. */
export function folderTypeForSyncMode(mode: TaskSyncMode | undefined): string {
  if (mode === 'source') return 'sendonly';
  if (mode === 'receive') return 'receiveonly';
  return 'sendreceive';
}

function syncModeOrDefault(value: unknown): TaskSyncMode {
  return TASK_SYNC_MODES.includes(value as TaskSyncMode) ? value as TaskSyncMode : 'latest';
}

interface PendingPairLink {
  deviceId: string;
  role: 'host' | 'guest';
  startedAt: number;
  deadline: number;
  remote: { name: string; tailscaleIp: string; syncPort: number; appVersion: string | null };
}

interface ActiveHostCode {
  code: string;
  token: Buffer;
  hostIp: string;
  hostPort: number;
  expiresAt: number;
  usedByDeviceId: string | null;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isoNow(): string {
  return new Date().toISOString();
}

function sanitizeText(value: string): string {
  return value.replace(/[\u0000-\u001f]/g, ' ').trim();
}

function formatStamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function parseDeviceAddress(address: string | undefined): { ip: string; port: number } | null {
  if (!address) return null;
  const match = address.match(/^tcp4:\/\/([^:]+):(\d+)$/);
  if (!match) return null;
  return { ip: match[1], port: Number(match[2]) };
}

function folderErrorsToList(raw: StFolderError | null | undefined): string[] {
  if (!raw || !Array.isArray(raw.errors)) return [];
  const result: string[] = [];
  for (const entry of raw.errors) {
    if (typeof entry === 'string') result.push(entry);
    else if (entry && typeof entry === 'object') {
      const pathPart = entry.path ? `${entry.path}：` : '';
      result.push(`${pathPart}${entry.error ?? '未知错误'}`);
    }
  }
  return result;
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(99, Math.round(value)));
}

function formatBytesText(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value >= 100 || index === 0 ? Math.round(value) : value.toFixed(1)} ${units[index]}`;
}

export class AppService {
  private readonly options: AppServiceOptions;
  private readonly store: StateStore;
  private readonly activity: ActivityLog;
  private readonly engine: EngineManager;
  private readonly network: NetworkProvider;
  private readonly dataDir: string;
  private state!: AppState;
  private runtime: EngineRuntime | null = null;
  private currentBind: DesiredBind | null = null;
  private networkInfo: NetworkState = { available: false, ip: null, message: '正在检查 Tailscale…' };
  private engineError: string | null = null;
  private stopped = false;
  private refreshTimer: NodeJS.Timeout | null = null;
  private networkTimer: NodeJS.Timeout | null = null;
  private conflictTimer: NodeJS.Timeout | null = null;
  private refreshPromise: Promise<Dashboard> | null = null;
  private refreshAgain = false;
  private dashboard: Dashboard | null = null;
  private lastNotifiedFingerprint = '';
  private eventLoopToken = 0;
  private lastEventId = 0;
  private lastEngineAttempt = 0;
  private lastLoggedNetworkMode: string | null = null;
  private wasSynced = new Set<string>();
  private sawTransferWork = new Set<string>();
  private lastLoggedTaskStatus = new Map<string, string>();
  private lastTaskViews = new Map<string, TaskView>();
  private conflictCache = new Map<string, ConflictView[]>();
  private conflictDirty = new Set<string>();
  private conflictScanRunning = false;
  private clockStatus: ClockStatus = {
    enabled: false, state: 'disabled', statusLabel: '未启用', offsetMs: null, server: null, checkedAt: null,
    message: '尚未进行时钟偏差检查。',
  };
  private clockTimer: NodeJS.Timeout | null = null;
  private clockInFlight: Promise<void> | null = null;
  private lastClockLogKey = '';
  private policyJobs: Promise<void> = Promise.resolve();
  private policySeen = new Set<string>();
  private incomingFirstSeen = new Map<string, string>();
  private peerConnectedState = new Map<string, boolean>();
  private readonly transferRates = new PeerRateTracker();
  private readonly interruptedTasks = new Set<string>();
  private readonly pendingTempCleanup = new Set<string>();
  private readonly resumeInFlight = new Set<string>();
  private networkInterrupted = false;
  private stateDirty = false;
  private unsubActivity: (() => void) | null = null;
  private pairingServer: PairingServer | null = null;
  private pairingServerHost: string | null = null;
  private pairingServerPort: number | null = null;
  private pairingServerError: string | null = null;
  private pairingServerStarting: Promise<void> | null = null;
  private hostCode: ActiveHostCode | null = null;
  private pendingLinks = new Map<string, PendingPairLink>();

  constructor(options: AppServiceOptions) {
    this.options = options;
    this.dataDir = normalizePath(options.dataDir);
    this.store = new StateStore(this.dataDir, os.hostname() || '我的电脑');
    this.activity = new ActivityLog(this.dataDir);
    this.engine = new EngineManager({ dataDir: this.dataDir, binaryPath: options.binaryPath });
    this.network = options.network;
    this.engine.onUnexpectedExit = (message) => {
      if (this.stopped) return;
      this.engineError = message;
      this.runtime = null;
      this.currentBind = null;
      const pending = [...this.lastTaskViews.values()].filter((view) => this.hasPendingTransfer(view));
      for (const view of pending) {
        this.interruptedTasks.add(view.id);
        this.pendingTempCleanup.add(view.id);
      }
      const pendingItems = pending.reduce((sum, view) => sum + view.needItems, 0);
      const pendingBytes = pending.reduce((sum, view) => sum + view.needBytes, 0);
      const detail = pending.length
        ? `受影响任务 ${pending.length} 个，共 ${pendingItems} 个待传项目（约 ${formatBytesText(pendingBytes)}）未完成。`
        : '';
      void this.activity.append({
        kind: 'engine', direction: 'system', result: 'error',
        message: `同步引擎意外退出，传输失败已记录。${detail}程序将自动重启引擎，自检后继续续传，不会生成重复碎片。`,
      });
      void this.refresh();
    };
  }

  async initialize(): Promise<void> {
    const loaded = await this.store.load();
    this.state = this.store.get();
    await this.activity.load();
    this.unsubActivity = this.activity.onChange(() => { void this.refresh(); });
    if (loaded.recoveredFromBackup) {
      await this.activity.append({ kind: 'storage', direction: 'system', result: 'warning', message: '主状态文件损坏，已从最近一次完整备份恢复使用记录。' });
    }
    if (loaded.migratedFromVersion !== null && loaded.migratedFromVersion < this.state.schemaVersion) {
      await this.activity.append({ kind: 'storage', direction: 'system', result: 'info', message: '升级时已保留并迁移原有使用记录。' });
    }
    await this.recordVersionSeen();
    await this.monitorNetwork(true);
    const refreshMs = this.options.refreshIntervalMs ?? 2000;
    const networkMs = this.options.networkPollIntervalMs ?? 8000;
    this.refreshTimer = setInterval(() => { void this.refresh(); }, refreshMs);
    this.networkTimer = setInterval(() => { void this.monitorNetwork(); }, networkMs);
    this.refreshTimer.unref?.();
    this.networkTimer.unref?.();
    this.clockStatus = this.clockEnabled()
      ? {
          enabled: true, state: 'checking', statusLabel: '检测中', offsetMs: null, server: null, checkedAt: null,
          message: '正在连接 NTP 服务器检查本机时钟偏差（仅告警，不修改系统时钟或文件时间）…',
        }
      : this.disabledClockStatus();
    this.scheduleClockChecks();
    await this.refresh();
  }

  async shutdown(): Promise<void> {
    this.stopped = true;
    this.eventLoopToken += 1;
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    if (this.networkTimer) clearInterval(this.networkTimer);
    if (this.conflictTimer) clearTimeout(this.conflictTimer);
    if (this.clockTimer) clearTimeout(this.clockTimer);
    this.unsubActivity?.();
    await this.networkCheck?.catch(() => undefined);
    await this.stopPairingServer();
    try { await this.engine.stop(); } catch { /* shutting down */ }
    this.runtime = null;
    try { await this.activity.flush(); } catch { /* ignore */ }
    try { await this.store.save(); } catch { /* ignore */ }
  }

  /** Records the first launch time of each app version on this computer and logs version upgrades. */
  private async recordVersionSeen(): Promise<void> {
    const current = this.options.appVersion;
    if (!current) return;
    if (this.state.versionHistory.some((entry) => entry.version === current)) return;
    const previous = this.state.versionHistory.length
      ? this.state.versionHistory[this.state.versionHistory.length - 1].version
      : null;
    this.state.versionHistory.push({ version: current, firstSeenAt: isoNow() });
    await this.store.save();
    if (previous && previous !== current) {
      await this.log({
        kind: 'settings', direction: 'system', result: 'info',
        message: `程序已从 ${previous} 更新到 ${current}，原有配对、同步任务、历史版本和活动记录已保留。`,
      });
    } else if (!previous) {
      await this.log({
        kind: 'settings', direction: 'system', result: 'info',
        message: `已记录本机程序版本 ${current}。`,
      });
    }
  }

  private buildVersionHistory(): VersionHistoryEntry[] {
    const seen = new Map(this.state.versionHistory.map((entry) => [entry.version, entry.firstSeenAt]));
    const current = this.options.appVersion;
    const entries: VersionHistoryEntry[] = RELEASE_NOTES.map((note) => ({
      version: note.version,
      releaseDate: note.date,
      title: note.title,
      changes: [...note.changes],
      firstSeenAt: seen.get(note.version) ?? null,
      current: note.version === current,
    }));
    if (current && !entries.some((entry) => entry.version === current)) {
      entries.unshift({
        version: current,
        releaseDate: '',
        title: '当前运行的版本',
        changes: [],
        firstSeenAt: seen.get(current) ?? null,
        current: true,
      });
    }
    return entries;
  }

  private clockEnabled(): boolean {
    if (this.options.disableClockCheck) return false;
    if (!this.state.prefs.ntpCheckEnabled) return false;
    return !this.options.loopbackTest || !!this.options.ntpQuery;
  }

  private disabledClockStatus(): ClockStatus {
    return {
      enabled: false,
      state: 'disabled',
      statusLabel: '未启用',
      offsetMs: null,
      server: null,
      checkedAt: null,
      message: '时钟偏差检查未启用；不会修改系统时钟或文件修改时间。',
    };
  }

  private scheduleClockChecks(): void {
    if (this.clockTimer) {
      clearTimeout(this.clockTimer);
      this.clockTimer = null;
    }
    if (this.stopped || !this.clockEnabled()) return;
    const interval = this.options.clockCheckIntervalMs ?? CLOCK_CHECK_INTERVAL_MS;
    const initialDelay = this.options.clockCheckInitialDelayMs ?? 1200;
    const run = (): void => {
      if (this.stopped) return;
      void this.runClockCheck(false).catch(() => undefined);
      this.clockTimer = setTimeout(run, interval);
      this.clockTimer.unref?.();
    };
    this.clockTimer = setTimeout(run, initialDelay);
    this.clockTimer.unref?.();
  }

  private async runClockCheck(force = false): Promise<void> {
    if (!this.clockEnabled()) {
      this.clockStatus = this.disabledClockStatus();
      return;
    }
    if (this.clockInFlight) {
      await this.clockInFlight;
      return;
    }
    if (force) {
      this.clockStatus = {
        enabled: true, state: 'checking', statusLabel: '检测中', offsetMs: null, server: null, checkedAt: null,
        message: '正在重新检测本机时钟偏差（仅告警，不修改系统时钟或文件时间）…',
      };
    }
    this.clockInFlight = (async () => {
      const result = await checkClockDrift({ servers: this.options.ntpServers, query: this.options.ntpQuery });
      if (this.stopped) return;
      this.clockStatus = {
        enabled: true,
        state: result.state,
        statusLabel: clockStateLabel(result.state),
        offsetMs: result.offsetMs,
        server: result.server,
        checkedAt: result.checkedAt,
        message: result.message,
      };
      await this.logClockState();
    })().catch(() => undefined).finally(() => { this.clockInFlight = null; });
    await this.clockInFlight;
    if (!this.stopped) void this.refresh().catch(() => undefined);
  }

  private async logClockState(): Promise<void> {
    const status = this.clockStatus;
    const key = status.state === 'ok' || status.state === 'unknown'
      ? status.state
      : `${status.state}:${status.offsetMs ?? ''}`;
    if (key === this.lastClockLogKey) return;
    this.lastClockLogKey = key;
    if (status.state === 'ok') {
      await this.log({ kind: 'clock', direction: 'system', result: 'info', message: `时钟偏差检查正常：${status.message}` });
    } else if (status.state === 'notice') {
      await this.log({ kind: 'clock', direction: 'system', result: 'warning', message: `时钟偏差提醒：${status.message}` });
    } else if (status.state === 'warning') {
      await this.log({ kind: 'clock', direction: 'system', result: 'warning', message: `时钟偏差告警：${status.message}` });
    } else if (status.state === 'unknown') {
      await this.log({ kind: 'clock', direction: 'system', result: 'info', message: status.message });
    }
  }

  async checkClockNow(): Promise<Dashboard> {
    await this.runClockCheck(true);
    return this.refresh();
  }

  private async describeNetwork(): Promise<NetworkState> {
    if (this.options.loopbackTest) {
      return { available: true, ip: '127.0.0.1', message: '本机回环测试模式（仅用于自动测试，不会在正式版本启用）' };
    }
    try {
      return await this.network.describe();
    } catch (error) {
      return { available: false, ip: null, message: `无法检查 Tailscale：${errorMessage(error)}` };
    }
  }

  private async desiredBind(): Promise<DesiredBind> {
    if (this.options.loopbackTest) {
      const port = this.options.syncPortOverride ?? this.state.engine.syncPort;
      return { host: '127.0.0.1', port, mode: 'loopback' };
    }
    const ip = this.networkInfo.ip;
    if (ip && isPrivateTailscaleIpv4(ip)) {
      const port = this.options.syncPortOverride ?? this.state.engine.syncPort;
      return { host: ip, port, mode: 'tailscale' };
    }
    // Keep the engine available for identity and local management while
    // Tailscale is down, but listen only on an ephemeral loopback port.
    const port = await getFreePort('127.0.0.1');
    return { host: '127.0.0.1', port, mode: 'loopback' };
  }

  private async startOrUpdateEngine(): Promise<boolean> {
    if (this.stopped) return false;
    this.lastEngineAttempt = Date.now();
    const desired = await this.desiredBind();
    if (this.runtime && this.engine.isRunning() && this.currentBind
      && this.currentBind.host === desired.host && this.currentBind.port === desired.port) {
      return true;
    }
    try {
      if (this.engine.isRunning() || this.runtime) {
        this.eventLoopToken += 1;
        await this.engine.stop();
        this.runtime = null;
        this.currentBind = null;
      }
      const runtime = await this.engine.start({
        bindHost: desired.host,
        syncPort: desired.port,
        deviceName: this.state.prefs.deviceName,
      });
      this.runtime = runtime;
      this.currentBind = desired;
      this.engineError = null;
      await this.reconcileWithConfig();
      await this.initializeEventCursor();
      this.startEventLoop();
      this.markAllConflictsDirty();
      await this.ensurePairingServer();
      if (this.interruptedTasks.size > 0) {
        this.resumeTasks([...this.interruptedTasks], '同步引擎重启后自检');
      }
      if (this.lastLoggedNetworkMode !== desired.mode) {
        if (desired.mode === 'tailscale') {
          await this.activity.append({ kind: 'network', direction: 'system', result: 'success', message: `Tailscale 已连接，同步只监听 ${desired.host}:${desired.port}。` });
        } else if (!this.options.loopbackTest) {
          await this.activity.append({ kind: 'network', direction: 'system', result: 'warning', message: 'Tailscale 未连接：当前仅本机回环监听，不会与任何设备同步；恢复后自动继续。' });
        }
        this.lastLoggedNetworkMode = desired.mode;
      }
      return true;
    } catch (error) {
      this.engineError = errorMessage(error);
      this.runtime = null;
      this.currentBind = null;
      await this.stopPairingServer();
      await this.engine.stop().catch(() => undefined);
      return false;
    }
  }

  private networkCheck: Promise<void> | null = null;

  private monitorNetwork(force = false): Promise<void> {
    // Timer, modal and copy can all ask at the same time. Rebind just once.
    return this.networkCheck ??= this.checkAndBind(force).finally(() => { this.networkCheck = null; });
  }

  private async checkAndBind(force: boolean): Promise<void> {
    if (this.stopped) return;
    const previousIp = this.networkInfo.ip;
    const next = await this.describeNetwork();
    if (this.stopped) return;
    this.networkInfo = next;
    const ipChanged = previousIp !== this.networkInfo.ip;
    const wentOffline = !!previousIp && !next.ip;
    const cameOnline = !previousIp && !!next.ip;
    if (wentOffline) await this.recordNetworkInterruption();
    const running = this.engine.isRunning() && !!this.runtime;
    const offlineMode = !this.options.loopbackTest && !this.networkInfo.ip;
    const needsBindSwitch = !running
      ? force || ipChanged || Date.now() - this.lastEngineAttempt > 25_000
      : ipChanged
        || (this.currentBind?.mode === 'loopback' && !offlineMode)
        || (this.currentBind?.mode === 'tailscale' && this.currentBind.host !== this.networkInfo.ip);
    if (!needsBindSwitch) {
      if (ipChanged) await this.refresh();
      return;
    }
    if (this.options.loopbackTest && running) return;
    const ok = await this.startOrUpdateEngine();
    if (!ok && running) {
      await this.activity.append({
        kind: 'network', direction: 'system', result: 'error', message: `重新绑定网络失败：${this.engineError ?? '未知错误'}`,
      });
    }
    if (cameOnline && this.networkInterrupted) {
      this.networkInterrupted = false;
      await this.log({
        kind: 'network', direction: 'system', result: 'info',
        message: 'Tailscale 网络已恢复，正在自检并续传中断的传输…',
      });
      this.resumeTasks([...this.interruptedTasks], '网络恢复后自检');
    }
    await this.ensurePairingServer();
    await this.refresh();
  }

  private hasPendingTransfer(view: TaskView): boolean {
    return view.status === 'syncing' || view.needItems > 0 || view.needBytes > 0;
  }

  /** Records a network interruption for tasks that were mid-transfer and schedules a self-check on reconnect. */
  private async recordNetworkInterruption(): Promise<void> {
    const pending = [...this.lastTaskViews.values()].filter((view) => this.hasPendingTransfer(view));
    this.networkInterrupted = pending.length > 0;
    for (const view of pending) {
      this.interruptedTasks.add(view.id);
      this.pendingTempCleanup.add(view.id);
      await this.log({
        taskId: view.id, taskLabel: view.label, kind: 'network', direction: 'system', result: 'warning',
        message: `Tailscale 网络断开，传输失败已记录：还有 ${view.needItems} 个待传项目（约 ${formatBytesText(view.needBytes)}）未完成。恢复联网后会自动自检并续传，不会生成重复碎片。`,
      });
    }
  }

  private resumeTasks(ids: string[], context: string): void {
    const unique = [...new Set(ids)].filter(
      (id) => !this.resumeInFlight.has(id) && this.state.tasks.some((task) => task.id === id),
    );
    if (!unique.length || !this.runtime) return;
    for (const id of unique) this.resumeInFlight.add(id);
    void (async () => {
      try {
        const runtime = this.runtime;
        if (!runtime) return;
        let scanned = 0;
        for (const id of unique) {
          try {
            await runtime.client.scanFolder(id);
            scanned += 1;
            this.interruptedTasks.delete(id);
          } catch {
            // Keep it marked so a later reconnect or engine restart tries again.
          }
        }
        if (scanned > 0) {
          await this.log({
            kind: 'network', direction: 'system', result: 'info',
            message: `${context}：已对 ${scanned} 个未完成任务执行自检并继续续传。`,
          });
        }
      } finally {
        for (const id of unique) this.resumeInFlight.delete(id);
      }
    })();
  }

  private async handlePeerTransitions(
    transitions: Array<{ deviceId: string; name: string; connected: boolean; previous: boolean }>,
    previousViews: Map<string, TaskView>,
    tasks: TaskView[],
  ): Promise<void> {
    for (const transition of transitions) {
      if (!transition.connected && transition.previous) {
        const affected = tasks
          .filter((task) => task.sharedWith.includes(transition.deviceId))
          .map((task) => previousViews.get(task.id))
          .filter((view): view is TaskView => !!view && this.hasPendingTransfer(view));
        for (const view of affected) {
          this.interruptedTasks.add(view.id);
          this.pendingTempCleanup.add(view.id);
          // A full Tailscale outage already logged this task; avoid duplicate entries.
          if (this.networkInterrupted) continue;
          await this.log({
            taskId: view.id, taskLabel: view.label, kind: 'network', direction: 'system', result: 'warning',
            message: `与「${transition.name}」的连接中断，传输失败已记录：还有 ${view.needItems} 个待传项目（约 ${formatBytesText(view.needBytes)}）未完成。重新连接后会自动自检并续传，不会生成重复碎片。`,
          });
        }
      } else if (transition.connected && !transition.previous) {
        const affectedIds = tasks
          .filter((task) => task.sharedWith.includes(transition.deviceId))
          .filter((task) => this.interruptedTasks.has(task.id) || this.hasPendingTransfer(task))
          .map((task) => task.id);
        const interrupted = affectedIds.filter((id) => this.interruptedTasks.has(id));
        if (interrupted.length > 0) {
          this.resumeTasks(interrupted, `与「${transition.name}」重新连接后自检`);
        }
      }
    }
  }

  private async cleanupTaskTempFiles(task: TaskMeta): Promise<void> {
    const result = await cleanupSyncthingTempFiles(task.localPath);
    if (result.count > 0) {
      await this.log({
        taskId: task.id, taskLabel: task.label, kind: 'scan', direction: 'system', result: 'info',
        message: `已清理 ${result.count} 个中断传输残留的临时文件（${formatBytesText(result.bytes)}），未改动任何正式文件。`,
      });
    }
  }

  /** Periodic full-scan interval applied to every task (test runs may override it). */
  private syncIntervalSeconds(): number {
    if (this.options.rescanIntervalS !== undefined) return this.options.rescanIntervalS;
    const minutes = Math.max(1, Math.round(this.state.prefs.syncIntervalMinutes));
    return minutes * 60;
  }

  private async applySyncIntervalToFolders(): Promise<void> {
    if (!this.runtime) return;
    const client = this.runtime.client;
    const target = this.syncIntervalSeconds();
    try {
      const config = await client.getConfig();
      for (const folder of config.folders) {
        if (folder.rescanIntervalS === target) continue;
        await client.putFolder(folder.id, { ...folder, rescanIntervalS: target });
      }
    } catch {
      // The interval is persisted in state; the next engine start reconciles it again.
    }
  }

  private async reconcileWithConfig(): Promise<void> {
    if (!this.runtime) return;
    const client = this.runtime.client;
    const selfId = this.runtime.myId;
    let config = await client.getConfig();
    const self = config.devices.find((d) => d.deviceID === selfId);
    if (self && self.name !== this.state.prefs.deviceName) {
      await client.putDevice(selfId, { ...self, name: this.state.prefs.deviceName });
      config = await client.getConfig();
    }
    // Keep existing tasks on the configured periodic check interval and sync mode after upgrades or setting changes.
    const targetRescan = this.syncIntervalSeconds();
    for (const folder of config.folders) {
      const task = this.state.tasks.find((t) => t.id === folder.id);
      const desiredType = folderTypeForSyncMode(task?.syncMode ?? 'latest');
      const needsRescan = folder.rescanIntervalS !== targetRescan;
      const needsType = folder.type !== desiredType;
      if (!needsRescan && !needsType) continue;
      try {
        await client.putFolder(folder.id, {
          ...folder,
          rescanIntervalS: needsRescan ? targetRescan : folder.rescanIntervalS,
          type: needsType ? desiredType : folder.type,
        });
      } catch {
        // Individual folder failures are surfaced through the task errors on refresh.
      }
    }

    const nextPeers = new Map(this.state.peers.map((p) => [p.deviceId, p]));
    const peers = [];
    for (const device of config.devices) {
      if (device.deviceID === selfId) continue;
      const parsed = parseDeviceAddress(device.addresses?.[0]);
      const existing = nextPeers.get(device.deviceID);
      const network = device.allowedNetworks?.[0];
      const fallbackIp = network?.endsWith('/32') ? network.slice(0, -3) : existing?.tailscaleIp ?? '';
      const ip = parsed?.ip ?? fallbackIp;
      if (!ip) continue;
      peers.push({
        deviceId: device.deviceID,
        name: sanitizeText(device.name || existing?.name || '未命名设备').slice(0, 64),
        tailscaleIp: ip,
        syncPort: parsed?.port ?? existing?.syncPort ?? 22000,
        pairedAt: existing?.pairedAt ?? isoNow(),
        lastSeenAt: existing?.lastSeenAt ?? null,
      });
    }
    this.state.peers = peers;

    const folderIds = new Set(config.folders.map((folder) => folder.id));
    this.state.tasks = this.state.tasks.filter((task) => folderIds.has(task.id));
    for (const folder of config.folders) {
      const sharedWith = (folder.devices ?? []).map((d) => d.deviceID).filter((id) => id !== selfId);
      const archivePath = folder.versioning?.fsPath || deriveArchivePath(folder.path);
      const existing = this.state.tasks.find((task) => task.id === folder.id);
      if (existing) {
        existing.label = folder.label || existing.label;
        existing.localPath = folder.path;
        existing.archivePath = archivePath;
        existing.sharedWith = sharedWith;
        existing.syncMode = syncModeOrDefault(existing.syncMode);
      } else {
        this.state.tasks.push({
          id: folder.id,
          label: folder.label || path.basename(folder.path) || folder.id,
          localPath: folder.path,
          archivePath,
          createdAt: isoNow(),
          sharedWith,
          everSynced: false,
          lastSyncedAt: null,
          syncMode: folder.type === 'sendonly' ? 'source' : folder.type === 'receiveonly' ? 'receive' : 'latest',
          warnings: [],
        });
      }
    }
    this.stateDirty = true;
    await this.store.save();
  }

  private async initializeEventCursor(): Promise<void> {
    if (!this.runtime) return;
    try {
      const events = await this.runtime.client.getEvents(0, 100_000, 0);
      this.lastEventId = events.length ? events[events.length - 1].id : 0;
    } catch {
      this.lastEventId = 0;
    }
  }

  private startEventLoop(): void {
    if (!this.runtime) return;
    this.eventLoopToken += 1;
    const token = this.eventLoopToken;
    const runtime = this.runtime;
    void (async () => {
      while (!this.stopped && token === this.eventLoopToken && this.runtime === runtime) {
        let events: StEvent[] = [];
        try {
          events = await runtime.client.getEvents(this.lastEventId, 100, 15);
        } catch (error) {
          if (token !== this.eventLoopToken || this.stopped) break;
          if (error instanceof SyncthingApiError && (error.status === 401 || error.status === 403)) break;
          await delay(1000);
          continue;
        }
        if (token !== this.eventLoopToken || this.runtime !== runtime) break;
        for (const event of events) {
          if (event.id <= this.lastEventId) continue;
          this.lastEventId = event.id;
          await this.handleEvent(event, runtime);
        }
      }
    })();
  }

  private taskLabel(taskId: unknown): { id: string | null; label: string | null } {
    if (typeof taskId !== 'string') return { id: null, label: null };
    const task = this.state.tasks.find((t) => t.id === taskId);
    return { id: taskId, label: task?.label ?? null };
  }

  private async log(input: { taskId?: string | null; taskLabel?: string | null; kind: string; direction: ActivityDirection; result: ActivityResult; message: string }): Promise<void> {
    await this.activity.append(input);
  }

  private enqueueIncomingPolicyCheck(taskId: string, taskLabel: string | null, item: string): void {
    if (this.stopped) return;
    this.policyJobs = this.policyJobs
      .then(() => this.inspectIncomingUpdate(taskId, taskLabel, item))
      .catch(() => undefined);
  }

  /**
   * Runs after Syncthing replaced a local file with an incoming version. The old
   * local content is still available in the staggered version archive, so the app
   * can compare SHA-256 first, then UTC modification times, and keep both copies
   * when the timestamps are too close to call or the incoming version is older.
   */
  private async inspectIncomingUpdate(taskId: string, taskLabel: string | null, item: string): Promise<void> {
    const task = this.state.tasks.find((t) => t.id === taskId);
    if (!task) return;
    const rel = item.replace(/\\/g, '/');
    let target: string;
    try { target = safeJoin(task.localPath, rel); } catch { return; }
    let newStat: Awaited<ReturnType<typeof fs.stat>>;
    try { newStat = await fs.stat(target); } catch { return; }
    if (!newStat.isFile()) return;
    const seenKey = `${taskId}:${rel}:${Math.round(newStat.mtimeMs)}:${newStat.size}`;
    if (this.policySeen.has(seenKey)) return;
    this.policySeen.add(seenKey);
    if (this.policySeen.size > 4000) {
      const oldest = this.policySeen.values().next().value;
      if (typeof oldest === 'string') this.policySeen.delete(oldest);
    }
    const archived = await findLatestArchivedVersion(task.archivePath, rel);
    if (!archived) return;
    let oldStat: Awaited<ReturnType<typeof fs.stat>>;
    try { oldStat = await fs.stat(archived.filePath); } catch { return; }
    if (!oldStat.isFile()) return;
    let oldHash: string;
    let newHash: string;
    try {
      [oldHash, newHash] = await Promise.all([sha256File(archived.filePath), sha256File(target)]);
    } catch {
      return;
    }
    const thresholdMs = this.state.prefs.conflictThresholdSeconds * 1000;
    const lastSyncedMs = task.lastSyncedAt ? Date.parse(task.lastSyncedAt) : null;
    const validLastSynced = lastSyncedMs !== null && Number.isFinite(lastSyncedMs) ? lastSyncedMs : null;
    const result = evaluateSyncDecision({
      oldHash,
      newHash,
      oldMtimeMs: oldStat.mtimeMs,
      newMtimeMs: newStat.mtimeMs,
      hashFirst: this.state.prefs.hashFirst,
      thresholdMs,
      lastSyncedMs: validLastSynced,
    });
    let conflictFile: string | null = null;
    if (result.preserveOldAsConflict) {
      try {
        conflictFile = await this.createConflictCopyFromArchive(task, target, archived.filePath, oldStat);
        this.conflictDirty.add(task.id);
        this.scheduleConflictScan();
        if (this.runtime) {
          const conflictRel = path.relative(task.localPath, conflictFile).split(path.sep).join('/');
          void this.runtime.client.scanFolder(task.id, conflictRel).catch(() => undefined);
        }
      } catch {
        conflictFile = null;
      }
    }
    try {
      await appendSyncDecisionLog(this.dataDir, {
        at: isoNow(),
        taskId: task.id,
        taskLabel: taskLabel ?? task.label,
        relativePath: rel,
        direction: 'in',
        oldMtimeUtc: new Date(oldStat.mtimeMs).toISOString(),
        newMtimeUtc: new Date(newStat.mtimeMs).toISOString(),
        oldHash,
        newHash,
        hashEqual: result.hashEqual,
        deltaMs: result.deltaMs,
        thresholdMs,
        hashFirst: this.state.prefs.hashFirst,
        lastSyncedAtUtc: validLastSynced !== null ? new Date(validLastSynced).toISOString() : null,
        decision: result.decision,
        conflictFile: conflictFile ? path.basename(conflictFile) : null,
      });
    } catch {
      // The decision log must never break synchronization.
    }
    if (result.decision === 'near-time-conflict' || result.decision === 'older-overwritten') {
      const title = result.decision === 'near-time-conflict'
        ? '两端修改时间接近且内容不同，判定为近似时间冲突'
        : '收到的版本 UTC 修改时间早于被替换的本机版本';
      const detail = conflictFile
        ? `已保留主文件，并另存冲突副本 ${path.basename(conflictFile)}。`
        : '未能另存冲突副本，请立即在「冲突与恢复 → 历史版本」中核对。';
      await this.log({
        taskId: task.id, taskLabel: taskLabel ?? task.label, kind: 'policy', direction: 'in', result: 'warning',
        message: `${title}：${rel}。旧版本 UTC ${new Date(oldStat.mtimeMs).toISOString()}（SHA-256 ${oldHash.slice(0, 12)}…），收到版本 UTC ${new Date(newStat.mtimeMs).toISOString()}（SHA-256 ${newHash.slice(0, 12)}…），相差 ${Math.abs(result.deltaMs)} 毫秒。${detail}`,
      });
    }
  }

  private async createConflictCopyFromArchive(
    task: TaskMeta,
    targetPath: string,
    archivedFilePath: string,
    oldStat: { atime: Date; mtime: Date },
  ): Promise<string> {
    const dir = path.dirname(targetPath);
    const shortId = (this.runtime?.myId ?? 'local').replace(/[^A-Za-z0-9]/g, '').slice(0, 7) || 'local';
    const dest = await nextConflictCopyPath(dir, path.basename(targetPath), Date.now(), shortId);
    const staging = path.join(dir, `.cloudsync-conflict-${crypto.randomBytes(5).toString('hex')}.tmp`);
    try {
      await fs.copyFile(archivedFilePath, staging);
      await fs.utimes(staging, oldStat.atime, oldStat.mtime).catch(() => undefined);
      await fs.rename(staging, dest);
    } catch (error) {
      await fs.rm(staging, { force: true }).catch(() => undefined);
      throw error;
    }
    return dest;
  }

  private async handleEvent(event: StEvent, runtime: EngineRuntime): Promise<void> {
    const data = (event.data ?? {}) as Record<string, unknown>;
    if (event.type === 'ItemFinished') {
      const task = this.taskLabel(data.folder);
      if (!task.id) return;
      const item = typeof data.item === 'string' ? data.item : '未知项目';
      const action = typeof data.action === 'string' ? data.action : 'update';
      const error = typeof data.error === 'string' && data.error ? data.error : null;
      if (error) {
        await this.log({ ...task, kind: 'file', direction: 'system', result: 'error', message: `文件处理失败：${item}（${error}）` });
      } else if (data.type === 'file') {
        const verb = action === 'delete' ? '收到删除' : '收到更新';
        await this.log({ ...task, kind: action === 'delete' ? 'delete' : 'update', direction: 'in', result: 'success', message: `${verb}：${item}` });
        // Conflict copies are already the losing branch produced by the engine; don't judge them again.
        if (action !== 'delete' && !item.includes('.sync-conflict-')) {
          this.enqueueIncomingPolicyCheck(task.id, task.label, item);
        }
      }
      this.conflictDirty.add(task.id);
      this.scheduleConflictScan();
      return;
    }
    if (event.type === 'LocalIndexUpdated' || event.type === 'RemoteIndexUpdated') {
      if (typeof data.folder === 'string') {
        this.conflictDirty.add(data.folder);
        this.scheduleConflictScan();
      }
      return;
    }
    if (event.type === 'StateChanged') {
      if (typeof data.folder === 'string' && (data.to === 'idle' || data.to === 'error')) {
        this.conflictDirty.add(data.folder);
        this.scheduleConflictScan();
      }
      if (data.to === 'error' && typeof data.folder === 'string') {
        const task = this.taskLabel(data.folder);
        await this.log({ ...task, kind: 'status', direction: 'system', result: 'error', message: '同步引擎报告此任务进入错误状态，请查看错误详情。' });
      }
      return;
    }
    if (event.type === 'DeviceConnected' || event.type === 'DeviceDisconnected') {
      const deviceId = typeof data.device === 'string' ? data.device : null;
      if (!deviceId) return;
      const peer = this.state.peers.find((p) => p.deviceId === deviceId);
      if (!peer) return;
      const connected = event.type === 'DeviceConnected';
      if (this.peerConnectedState.get(deviceId) !== connected) {
        this.peerConnectedState.set(deviceId, connected);
        await this.log({
          kind: 'device', direction: 'system', result: connected ? 'success' : 'info',
          message: `${peer.name}${connected ? ' 已连接' : ' 已断开连接'}`,
        });
      }
      return;
    }
    if (event.type === 'PendingFoldersChanged' || event.type === 'PendingDevicesChanged') {
      void this.refresh();
      return;
    }
    if (event.type === 'FolderErrors') {
      const task = this.taskLabel(data.folder);
      if (task.id) {
        await this.log({ ...task, kind: 'status', direction: 'system', result: 'error', message: '同步引擎报告文件夹错误，请查看任务卡片中的错误详情。' });
      }
    }
  }

  private markAllConflictsDirty(): void {
    for (const task of this.state.tasks) this.conflictDirty.add(task.id);
    this.scheduleConflictScan();
  }

  private scheduleConflictScan(delayMs = 900): void {
    if (this.conflictTimer || this.stopped) return;
    this.conflictTimer = setTimeout(() => {
      this.conflictTimer = null;
      void this.flushConflictScans();
    }, delayMs);
    this.conflictTimer.unref?.();
  }

  private async flushConflictScans(): Promise<void> {
    if (this.conflictScanRunning || this.stopped) return;
    this.conflictScanRunning = true;
    let changed = false;
    try {
      while (this.conflictDirty.size > 0 && this.runtime) {
        const taskId = [...this.conflictDirty][0];
        this.conflictDirty.delete(taskId);
        const task = this.state.tasks.find((t) => t.id === taskId);
        if (!task) { this.conflictCache.delete(taskId); continue; }
        try {
          const conflicts = await this.scanConflicts(task);
          const before = JSON.stringify(this.conflictCache.get(taskId) ?? []);
          const after = JSON.stringify(conflicts);
          this.conflictCache.set(taskId, conflicts);
          if (before !== after) changed = true;
        } catch {
          // Keep the last known list; folder errors are reported separately.
        }
      }
    } finally {
      this.conflictScanRunning = false;
    }
    if (changed) await this.refresh();
  }

  private async scanConflicts(task: TaskMeta): Promise<ConflictView[]> {
    const conflicts: ConflictView[] = [];
    let visited = 0;
    const walk = async (dir: string, relative: string): Promise<void> => {
      if (visited > 150_000) return;
      let entries: import('node:fs').Dirent[];
      try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        if (visited > 150_000) return;
        visited += 1;
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          if (entry.name === '.stfolder' || entry.name === '.stversions') continue;
          await walk(path.join(dir, entry.name), relative ? `${relative}/${entry.name}` : entry.name);
        } else if (entry.isFile() && entry.name.includes('.sync-conflict-')) {
          const full = path.join(dir, entry.name);
          try {
            const stat = await fs.stat(full);
            conflicts.push({
              taskId: task.id,
              relativePath: relative ? `${relative}/${entry.name}` : entry.name,
              name: entry.name,
              size: stat.size,
              modifiedAt: stat.mtime.toISOString(),
            });
          } catch { /* file vanished while scanning */ }
        }
      }
    };
    await walk(task.localPath, '');
    return conflicts;
  }

  private async buildOfflineDashboard(): Promise<Dashboard> {
    const tasks: TaskView[] = this.state.tasks.map((task) => {
      const cached = this.lastTaskViews.get(task.id);
      const conflicts = this.conflictCache.get(task.id) ?? [];
      const paused = cached?.paused ?? false;
      const status: TaskStatus = paused ? 'paused' : this.engineError ? 'error' : 'waiting_network';
      return {
        id: task.id,
        label: task.label,
        localPath: task.localPath,
        archivePath: task.archivePath,
        paused,
        createdAt: task.createdAt,
        sharedWith: task.sharedWith,
        status,
        statusLabel: paused ? '已暂停' : this.engineError ? '同步引擎需要处理' : '等待同步引擎',
        detail: paused ? '此任务不会扫描或传输，其他任务不受影响。' : this.engineError ?? '正在连接同步引擎…',
        progress: null,
        needItems: 0,
        needBytes: 0,
        needDeletes: 0,
        localFiles: cached?.localFiles ?? 0,
        localBytes: cached?.localBytes ?? 0,
        globalFiles: cached?.globalFiles ?? 0,
        globalBytes: cached?.globalBytes ?? 0,
        peers: task.sharedWith.map((id) => {
          const peer = this.state.peers.find((p) => p.deviceId === id);
          return {
            deviceId: id,
            name: peer?.name ?? '已配对设备',
            connected: false,
            remoteState: 'unknown' as const,
            needItems: 0,
            needDeletes: 0,
            needBytes: 0,
            statusLabel: '离线',
          };
        }),
        errors: this.engineError ? [this.engineError] : [],
        conflicts,
        lastSyncedAt: task.lastSyncedAt,
        versioningDays: this.state.prefs.versioningDays,
        syncMode: task.syncMode,
        warnings: task.warnings,
        downloadBps: 0,
        uploadBps: 0,
      };
    });
    const realIp = this.options.loopbackTest ? '127.0.0.1' : this.networkInfo.ip;
    const loopReady = this.options.loopbackTest;
    return {
      appVersion: this.options.appVersion,
      versionHistory: this.buildVersionHistory(),
      engineVersion: this.runtime?.version ?? null,
      dataDir: this.dataDir,
      platform: process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'other',
      device: {
        id: this.runtime?.myId ?? null,
        name: this.state.prefs.deviceName,
        tailscaleIp: realIp,
        syncPort: this.state.engine.syncPort,
        ready: loopReady || !!this.networkInfo.ip,
        statusLabel: this.engineError ? '同步引擎需要处理' : loopReady ? '测试回环模式' : realIp ? 'Tailscale 已连接' : '等待 Tailscale',
        error: this.engineError,
      },
      engine: {
        running: !!this.runtime,
        port: this.runtime?.guiPort ?? null,
        mode: this.runtime ? (this.currentBind?.mode ?? 'stopped') : 'stopped',
      },
      prefs: { ...this.state.prefs },
      clock: { ...this.clockStatus },
      tasks,
      incoming: [],
      ignored: this.state.ignoredOffers.map((o) => ({ ...o })),
      conflicts: tasks.flatMap((t) => t.conflicts),
      peers: this.state.peers.map((p) => ({
        deviceId: p.deviceId, name: p.name, tailscaleIp: p.tailscaleIp, syncPort: p.syncPort,
        pairedAt: p.pairedAt, connected: false, lastSeenAt: p.lastSeenAt,
      })),
      pairing: this.buildPairingView(new Map()),
      activity: this.activity.recent(12),
      tailscale: {
        available: loopReady || !!realIp,
        ip: realIp,
        message: this.options.loopbackTest ? '回环测试模式' : this.networkInfo.message,
      },
      updatedAt: isoNow(),
    };
  }

  async refresh(): Promise<Dashboard> {
    if (this.refreshPromise) {
      this.refreshAgain = true;
      return this.refreshPromise;
    }
    this.refreshPromise = (async () => {
      try {
        let result = await this.doRefresh();
        while (this.refreshAgain) {
          this.refreshAgain = false;
          result = await this.doRefresh();
        }
        return result;
      } finally {
        this.refreshPromise = null;
      }
    })();
    return this.refreshPromise;
  }

  private async doRefresh(): Promise<Dashboard> {
    if (this.stopped) return this.dashboard ?? this.buildOfflineDashboard();
    if (!this.runtime || !this.engine.isRunning()) {
      if (!this.engineError && this.engine.getLastExitInfo()) this.engineError = this.engine.getLastExitInfo();
      const dashboard = await this.buildOfflineDashboard();
      this.publish(dashboard);
      return dashboard;
    }
    const runtime = this.runtime;
    const client = runtime.client;
    let config: StConfig;
    let connections: StConnections;
    let pending: Record<string, StPendingFolder>;
    try {
      [config, connections, pending] = await Promise.all([
        client.getConfig(),
        client.getConnections(),
        client.getPendingFolders(),
      ]);
    } catch (error) {
      if (!this.engine.isRunning()) {
        this.engineError = this.engine.getLastExitInfo() ?? '同步引擎意外退出';
        this.runtime = null;
      } else {
        this.engineError = `读取同步状态失败：${errorMessage(error)}`;
      }
      const dashboard = await this.buildOfflineDashboard();
      this.publish(dashboard);
      return dashboard;
    }
    this.engineError = null;
    const selfId = runtime.myId;
    const now = isoNow();
    this.transferRates.update(connections, Date.now());

    // Peer presence and last-seen.
    const peerTransitions: Array<{ deviceId: string; name: string; connected: boolean; previous: boolean }> = [];
    for (const peer of this.state.peers) {
      const connected = !!connections.connections[peer.deviceId]?.connected;
      const previous = this.peerConnectedState.get(peer.deviceId);
      if (previous !== connected) {
        this.peerConnectedState.set(peer.deviceId, connected);
        if (connected) {
          peer.lastSeenAt = now;
          this.stateDirty = true;
        }
        if (previous !== undefined) {
          peerTransitions.push({ deviceId: peer.deviceId, name: peer.name, connected, previous });
        }
      }
    }
    const previousViews = new Map(this.lastTaskViews);

    const tasks: TaskView[] = [];
    for (const task of this.state.tasks) {
      const folder = config.folders.find((f) => f.id === task.id);
      if (!folder) {
        tasks.push(this.missingFolderView(task));
        continue;
      }
      const peerIds = folder.devices.map((d) => d.deviceID).filter((id) => id !== selfId);
      const peerResults = await Promise.allSettled(
        peerIds.map((id) => client.getCompletion(folder.id, id)),
      );
      const [statusResult, errorsResult] = await Promise.allSettled([
        client.getDbStatus(folder.id),
        client.getFolderErrors(folder.id),
      ]);
      const status = statusResult.status === 'fulfilled' ? statusResult.value : null;
      const folderErrors = errorsResult.status === 'fulfilled' ? folderErrorsToList(errorsResult.value) : [];
      const peerViews: TaskPeerView[] = peerIds.map((id, index) => {
        const peer = this.state.peers.find((p) => p.deviceId === id);
        const device = config.devices.find((d) => d.deviceID === id);
        const conn = connections.connections[id];
        const connected = !!conn?.connected;
        const comp = peerResults[index].status === 'fulfilled' ? peerResults[index].value as StCompletion : null;
        const remoteState = (connected && comp?.remoteState ? comp.remoteState : 'unknown') as TaskPeerView['remoteState'];
        let statusLabel = '离线';
        if (connected) {
          if (remoteState === 'valid') statusLabel = '已连接';
          else if (remoteState === 'paused') statusLabel = '对方已暂停';
          else if (remoteState === 'notSharing') statusLabel = '尚未接受共享';
          else statusLabel = '等待确认';
        }
        return {
          deviceId: id,
          name: peer?.name ?? device?.name ?? '已配对设备',
          connected,
          remoteState,
          needItems: comp?.needItems ?? 0,
          needDeletes: comp?.needDeletes ?? 0,
          needBytes: comp?.needBytes ?? 0,
          completion: comp?.completion,
          statusLabel,
        };
      });
      const conflicts = this.conflictCache.get(task.id) ?? [];
      const view = this.assembleTaskView({
        task, folder, status, folderErrors, peerViews, conflicts,
        tailscaleIp: this.options.loopbackTest ? '127.0.0.1' : this.networkInfo.ip,
        loopbackTest: !!this.options.loopbackTest,
        runtime,
      });
      tasks.push(view);
      this.lastTaskViews.set(task.id, view);

      if (view.status === 'syncing' && (view.needItems > 0 || view.needBytes > 0 || view.needDeletes > 0)) {
        this.sawTransferWork.add(task.id);
        this.pendingTempCleanup.add(task.id);
      }
      if (view.status === 'synced') {
        this.interruptedTasks.delete(task.id);
        if (this.pendingTempCleanup.has(task.id)) {
          this.pendingTempCleanup.delete(task.id);
          void this.cleanupTaskTempFiles(task).catch(() => undefined);
        }
        if (!this.wasSynced.has(task.id)) {
          this.wasSynced.add(task.id);
          // Reconnecting to an already-synced task without any transfer keeps
          // the previous confirmation time (important across restarts/upgrades).
          const shouldStamp = !task.everSynced || !task.lastSyncedAt || this.sawTransferWork.has(task.id);
          task.everSynced = true;
          if (shouldStamp) {
            task.lastSyncedAt = now;
            view.lastSyncedAt = now;
            this.stateDirty = true;
            this.sawTransferWork.delete(task.id);
            await this.log({ taskId: task.id, taskLabel: task.label, kind: 'sync', direction: 'system', result: 'success', message: '两端已完成同步，所有已知待传项目为零。' });
          }
        }
      } else {
        this.wasSynced.delete(task.id);
      }
      const previousLogged = this.lastLoggedTaskStatus.get(task.id);
      if (previousLogged !== view.status) {
        if (view.status === 'needs_attention') {
          await this.log({ taskId: task.id, taskLabel: task.label, kind: 'status', direction: 'system', result: view.conflicts.length ? 'warning' : 'error', message: view.detail });
        }
        this.lastLoggedTaskStatus.set(task.id, view.status);
      }
    }

    assignTaskTransferSpeeds(tasks, (deviceId) => this.transferRates.get(deviceId));
    await this.handlePeerTransitions(peerTransitions, previousViews, tasks);

    // Incoming folder offers: only from explicitly paired devices, never auto-accepted.
    const incoming: IncomingOffer[] = [];
    const validKeys = new Set<string>();
    const configuredFolderIds = new Set(config.folders.map((f) => f.id));
    for (const [folderId, offer] of Object.entries(pending ?? {})) {
      if (configuredFolderIds.has(folderId)) continue;
      const offeredBy = offer?.offeredBy ?? {};
      for (const [senderId, info] of Object.entries(offeredBy)) {
        const peer = this.state.peers.find((p) => p.deviceId === senderId);
        if (!peer) continue;
        if (this.state.ignoredOffers.some((o) => o.folderId === folderId && o.senderId === senderId)) continue;
        const key = `${folderId}:${senderId}`;
        validKeys.add(key);
        if (!this.incomingFirstSeen.has(key)) this.incomingFirstSeen.set(key, now);
        incoming.push({
          folderId,
          label: sanitizeText(info?.label || folderId) || folderId,
          senderId,
          senderName: peer.name,
          firstSeenAt: this.incomingFirstSeen.get(key) ?? now,
        });
      }
    }
    for (const key of [...this.incomingFirstSeen.keys()]) if (!validKeys.has(key)) this.incomingFirstSeen.delete(key);

    const peers = this.state.peers.map((p) => ({
      deviceId: p.deviceId,
      name: p.name,
      tailscaleIp: p.tailscaleIp,
      syncPort: p.syncPort,
      pairedAt: p.pairedAt,
      connected: !!connections.connections[p.deviceId]?.connected,
      lastSeenAt: p.lastSeenAt,
    }));
    await this.processPairingLinks(connections);
    const ip = this.options.loopbackTest ? '127.0.0.1' : this.networkInfo.ip;
    const loopReady = this.options.loopbackTest;
    const networkReady = loopReady || !!ip;
    const dashboard: Dashboard = {
      appVersion: this.options.appVersion,
      versionHistory: this.buildVersionHistory(),
      engineVersion: runtime.version,
      dataDir: this.dataDir,
      platform: process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'other',
      device: {
        id: selfId,
        name: this.state.prefs.deviceName,
        tailscaleIp: ip,
        syncPort: runtime.bindHost === '127.0.0.1' && !loopReady ? this.state.engine.syncPort : runtime.syncPort,
        ready: networkReady,
        statusLabel: networkReady ? (loopReady ? '测试回环模式' : 'Tailscale 已连接') : '等待 Tailscale',
        error: null,
      },
      engine: {
        running: true,
        port: runtime.guiPort,
        mode: runtime.bindHost === '127.0.0.1' ? 'loopback' : 'tailscale',
      },
      prefs: { ...this.state.prefs },
      clock: { ...this.clockStatus },
      tasks,
      incoming,
      ignored: this.state.ignoredOffers.map((o) => ({ ...o })),
      conflicts: tasks.flatMap((t) => t.conflicts),
      peers,
      pairing: this.buildPairingView(new Map(this.state.peers.map((p) => [p.deviceId, !!connections.connections[p.deviceId]?.connected]))),
      activity: this.activity.recent(12),
      tailscale: {
        available: networkReady,
        ip,
        message: this.options.loopbackTest ? '回环测试模式' : this.networkInfo.message,
      },
      updatedAt: now,
    };
    if (this.stateDirty) {
      this.stateDirty = false;
      await this.store.save();
    }
    this.publish(dashboard);
    return dashboard;
  }

  private missingFolderView(task: TaskMeta): TaskView {
    return {
      id: task.id,
      label: task.label,
      localPath: task.localPath,
      archivePath: task.archivePath,
      paused: false,
      createdAt: task.createdAt,
      sharedWith: task.sharedWith,
      status: 'error',
      statusLabel: '任务配置缺失',
      detail: '同步引擎中找不到此任务的配置。本机文件未被改动；可在「更多」中解除此任务后重新添加。',
      progress: null,
      needItems: 0,
      needBytes: 0,
      needDeletes: 0,
      localFiles: 0,
      localBytes: 0,
      globalFiles: 0,
      globalBytes: 0,
      peers: [],
      errors: ['同步引擎中找不到此任务配置'],
      conflicts: [],
      lastSyncedAt: task.lastSyncedAt,
      versioningDays: this.state.prefs.versioningDays,
      syncMode: task.syncMode,
      warnings: task.warnings,
      downloadBps: 0,
      uploadBps: 0,
    };
  }

  private assembleTaskView(input: {
    task: TaskMeta;
    folder: StFolderConfig;
    status: StDbStatus | null;
    folderErrors: string[];
    peerViews: TaskPeerView[];
    conflicts: ConflictView[];
    tailscaleIp: string | null;
    loopbackTest: boolean;
    runtime: EngineRuntime;
  }): TaskView {
    const { task, folder, status, folderErrors, peerViews, conflicts, tailscaleIp, loopbackTest } = input;
    const errors: string[] = [...folderErrors];
    if (!status) errors.push('无法读取此任务的同步状态，请稍后重试或重启程序');
    else {
      if (status.error) errors.push(status.error);
      if (status.watchError) errors.push(`文件监听异常：${status.watchError}`);
      if ((status.errors ?? 0) > 0 || (status.pullErrors ?? 0) > 0) {
        errors.push(`同步引擎报告 ${Math.max(status.errors ?? 0, status.pullErrors ?? 0)} 个错误，请检查文件占用、权限、磁盘空间或具体错误项`);
      }
    }
    const connectedPeers = peerViews.filter((p) => p.connected);
    const validPeers = connectedPeers.filter((p) => p.remoteState === 'valid');
    const localNeedItems = Number(status?.needTotalItems ?? 0) || (
      Number(status?.needFiles ?? 0) + Number(status?.needDirectories ?? 0) + Number(status?.needSymlinks ?? 0) + Number(status?.needDeletes ?? 0)
    );
    const localNeedBytes = Number(status?.needBytes ?? 0);
    const outgoingItems = validPeers.reduce((sum, p) => sum + p.needItems + p.needDeletes, 0);
    const outgoingBytes = validPeers.reduce((sum, p) => sum + p.needBytes, 0);
    const needItems = localNeedItems + outgoingItems;
    const needBytes = localNeedBytes + outgoingBytes;
    const needDeletes = (status?.needDeletes ?? 0) + validPeers.reduce((sum, p) => sum + p.needDeletes, 0);
    const maxAge = Number(folder.versioning?.params?.maxAge ?? this.state.prefs.versioningDays * 86400);
    const versioningDays = Number.isFinite(maxAge) && maxAge > 0 ? Math.max(1, Math.round(maxAge / 86400)) : this.state.prefs.versioningDays;
    const paused = folder.paused === true;
    const stateName = status?.state ?? 'unknown';

    let kind: TaskStatus;
    let statusLabel: string;
    let detail: string;
    let progress: number | null = null;

    const networkReady = loopbackTest || (!!tailscaleIp && isPrivateTailscaleIpv4(tailscaleIp));
    if (paused) {
      kind = 'paused';
      statusLabel = '已暂停';
      detail = '此任务不会扫描或传输，其他任务不受影响。';
    } else if (!networkReady) {
      kind = 'waiting_network';
      statusLabel = '等待联网';
      detail = '本机 Tailscale 未连接，同步已暂停；恢复后会自动继续，不会回退到普通局域网或公网。';
    } else if (errors.length > 0 || stateName === 'error') {
      kind = 'needs_attention';
      statusLabel = '需要处理';
      detail = errors[0] ?? '同步引擎报告错误，请查看详情。';
    } else if (peerViews.length === 0) {
      kind = 'waiting_peer';
      statusLabel = '等待共享';
      detail = '此文件夹尚未共享给已配对设备，本机文件不会传出。可在「更多」中共享给设备。';
    } else if (connectedPeers.length === 0) {
      if (!task.everSynced) {
        kind = 'waiting_accept';
        statusLabel = '等待对方接受';
        detail = '对方尚未联网或尚未接受共享。两台电脑同时在线并接受后才会开始传输。';
      } else {
        kind = 'waiting_peer';
        statusLabel = '等待对方联网';
        detail = '对方当前离线。离线期间的改动会在两台电脑同时在线后自动补齐。';
      }
    } else if (validPeers.length === 0) {
      if (peerViews.some((p) => p.remoteState === 'notSharing')) {
        kind = 'waiting_accept';
        statusLabel = '等待对方接受';
        detail = task.everSynced ? '对方未共享此任务，可能已解除或暂停了共享。' : '对方尚未接受此共享。接受后才会开始传输。';
      } else if (peerViews.some((p) => p.remoteState === 'paused')) {
        kind = 'waiting_peer';
        statusLabel = '对方已暂停';
        detail = '对方已暂停此任务，恢复后会自动继续。';
      } else {
        kind = 'waiting_accept';
        statusLabel = '等待对方确认';
        detail = '已连接对方设备，正在确认双方共享配置。';
      }
    } else if (ACTIVE_SCAN_STATES.has(stateName)) {
      kind = 'scanning';
      statusLabel = '扫描中';
      detail = '正在检查本地文件变化，请稍候…';
    } else if (ACTIVE_SYNC_STATES.has(stateName) || needItems > 0 || needBytes > 0) {
      kind = 'syncing';
      statusLabel = '同步中';
      const parts: string[] = [];
      if (needItems > 0) parts.push(`${needItems} 个待传项目`);
      if (needBytes > 0) parts.push(`约 ${formatBytesText(needBytes)}`);
      if (needDeletes > 0) parts.push(`${needDeletes} 个删除待同步`);
      detail = parts.length ? parts.join(' · ') : '正在准备传输…';
      let doneWeight = 0;
      let totalWeight = 0;
      const globalBytes = status?.globalBytes ?? 0;
      if (localNeedBytes > 0) {
        const localProgress = globalBytes > 0 ? Math.max(0, Math.min(1, (globalBytes - localNeedBytes) / globalBytes)) : 0;
        totalWeight += localNeedBytes;
        doneWeight += localNeedBytes * localProgress;
      }
      for (const peer of validPeers) {
        if (peer.needBytes > 0) {
          const fraction = Math.max(0, Math.min(1, (peer.completion ?? 0) / 100));
          totalWeight += peer.needBytes;
          doneWeight += peer.needBytes * fraction;
        }
      }
      progress = totalWeight > 0 ? clampPercent((doneWeight / totalWeight) * 100) : null;
    } else if (conflicts.length > 0) {
      kind = 'needs_attention';
      statusLabel = '有冲突待处理';
      detail = `发现 ${conflicts.length} 个冲突副本，主文件与副本均已保留。请在「冲突与恢复」中核对。`;
    } else if (stateName === 'idle') {
      kind = 'synced';
      statusLabel = '已同步';
      detail = '0 个待传 · 0 个失败';
    } else {
      kind = 'syncing';
      statusLabel = '同步中';
      detail = '正在等待同步引擎完成当前操作…';
    }

    return {
      id: task.id,
      label: task.label,
      localPath: task.localPath,
      archivePath: task.archivePath,
      paused,
      createdAt: task.createdAt,
      sharedWith: folder.devices.map((d) => d.deviceID).filter((id) => id !== input.runtime.myId),
      status: kind,
      statusLabel,
      detail,
      progress: kind === 'syncing' ? progress : null,
      needItems: kind === 'synced' ? 0 : needItems,
      needBytes: kind === 'synced' ? 0 : needBytes,
      needDeletes: kind === 'synced' ? 0 : needDeletes,
      localFiles: status?.localFiles ?? 0,
      localBytes: status?.localBytes ?? 0,
      globalFiles: status?.globalFiles ?? 0,
      globalBytes: status?.globalBytes ?? 0,
      peers: peerViews,
      errors,
      conflicts,
      lastSyncedAt: task.lastSyncedAt,
      versioningDays,
      syncMode: task.syncMode,
      warnings: task.warnings,
      downloadBps: 0,
      uploadBps: 0,
    };
  }

  private publish(dashboard: Dashboard): void {
    this.dashboard = dashboard;
    const fingerprint = JSON.stringify({ ...dashboard, updatedAt: '', activity: dashboard.activity.slice(0, 8) });
    if (fingerprint !== this.lastNotifiedFingerprint) {
      this.lastNotifiedFingerprint = fingerprint;
      try { this.options.onUpdate?.(dashboard); } catch { /* listener must not break refresh */ }
    }
  }

  async getDashboard(): Promise<Dashboard> {
    return this.dashboard ?? this.refresh();
  }

  getActivity(query: ActivityQuery = {}): ActivityEntry[] {
    return this.activity.query(query);
  }

  private existingLocations(): ExistingLocation[] {
    return this.state.tasks.map((t) => ({ id: t.id, label: t.label, localPath: t.localPath, archivePath: t.archivePath }));
  }

  private requireRuntime(): { runtime: EngineRuntime; client: SyncthingClient } {
    if (!this.runtime || !this.engine.isRunning()) {
      throw new AppError('ENGINE_OFFLINE', this.engineError ?? '同步引擎尚未就绪，请稍后重试');
    }
    return { runtime: this.runtime, client: this.runtime.client };
  }

  private pairingAttempt: { role: 'host' | 'guest'; startedAt: number } | null = null;

  private selfReportEndpoint(): PairingReportEndpoint {
    const ip = this.options.loopbackTest ? '127.0.0.1' : this.networkInfo.ip;
    return {
      name: this.state.prefs.deviceName,
      deviceId: this.runtime?.myId ?? null,
      tailscaleIp: ip,
      syncPort: this.runtime?.syncPort ?? null,
      appVersion: this.options.appVersion,
      platform: process.platform,
    };
  }

  private endpointFromInfo(info: PairDeviceInfo): PairingReportEndpoint {
    return {
      name: info.name,
      deviceId: info.deviceId,
      tailscaleIp: info.tailscaleIp,
      syncPort: info.syncPort,
      appVersion: info.appVersion,
      platform: info.platform ?? null,
    };
  }

  private validatePeerInfo(raw: unknown, allowLoopback: boolean): PairDeviceInfo {
    const obj = raw && typeof raw === 'object' ? raw as Record<string, unknown> : null;
    if (!obj) throw new AppError('PAIR_REQUEST_INVALID', '设备信息缺失');
    if (typeof obj.deviceId !== 'string' || !isValidDeviceId(obj.deviceId)) {
      throw new AppError('PAIR_REQUEST_INVALID', '同步设备 ID 格式无效');
    }
    if (typeof obj.name !== 'string' || !sanitizeText(obj.name) || obj.name.length > 64 || /[\u0000-\u001f]/.test(obj.name)) {
      throw new AppError('PAIR_REQUEST_INVALID', '设备名称无效');
    }
    if (typeof obj.tailscaleIp !== 'string' || (!isPrivateTailscaleIpv4(obj.tailscaleIp) && !(allowLoopback && obj.tailscaleIp === '127.0.0.1'))) {
      throw new AppError('PAIR_REQUEST_INVALID', 'Tailscale 地址无效（只接受 100.64.0.0/10）');
    }
    if (typeof obj.syncPort !== 'number' || !validatePort(obj.syncPort)) {
      throw new AppError('PAIR_REQUEST_INVALID', '同步端口无效');
    }
    return {
      deviceId: obj.deviceId,
      name: sanitizeText(obj.name).slice(0, 64),
      tailscaleIp: obj.tailscaleIp,
      syncPort: obj.syncPort,
      appVersion: typeof obj.appVersion === 'string' ? obj.appVersion.slice(0, 32) : '未知',
      platform: typeof obj.platform === 'string' ? obj.platform.slice(0, 32) : undefined,
    };
  }

  private async recordPairingFailure(input: {
    role: PairingErrorReport['role'];
    stage: string;
    code: string;
    summary: string;
    detail?: string;
    hints?: string[];
    remote?: PairingReportEndpoint | null;
    context?: Record<string, string | number | boolean | null>;
  }): Promise<PairingErrorReport> {
    const report: PairingErrorReport = {
      at: isoNow(),
      role: input.role,
      stage: input.stage,
      code: input.code,
      summary: input.summary,
      detail: (input.detail ?? '').slice(0, 2000),
      hints: input.hints ?? [],
      local: this.selfReportEndpoint(),
      remote: input.remote ?? null,
      context: {
        appVersion: this.options.appVersion,
        platform: process.platform,
        engineRunning: this.engine.isRunning(),
        engineMode: this.currentBind?.mode ?? 'stopped',
        tailscaleAvailable: this.networkInfo.available,
        networkMessage: this.networkInfo.message.slice(0, 200),
        pairingServerReady: this.pairingServer?.running ?? false,
        pairingServerPort: this.pairingServerPort,
        syncPort: this.runtime?.syncPort ?? null,
        ...(input.context ?? {}),
      },
    };
    this.state.pairing.lastReport = report;
    this.stateDirty = true;
    try { await this.store.save(); } catch { /* report is still kept in memory */ }
    await this.log({ kind: 'pair', direction: 'system', result: 'error', message: `配对失败：${report.summary}（${report.code}）` });
    return report;
  }

  private async clearPairingReportState(): Promise<void> {
    if (this.state.pairing.lastReport === null) return;
    this.state.pairing.lastReport = null;
    this.stateDirty = true;
    await this.store.save().catch(() => undefined);
  }

  private ensurePairingServer(): Promise<void> {
    return this.pairingServerStarting ??= this.doEnsurePairingServer().finally(() => { this.pairingServerStarting = null; });
  }

  private async doEnsurePairingServer(): Promise<void> {
    if (this.stopped) return;
    const host = this.options.loopbackTest
      ? '127.0.0.1'
      : (this.networkInfo.ip && isPrivateTailscaleIpv4(this.networkInfo.ip)
        && this.currentBind?.mode === 'tailscale' && this.runtime && this.engine.isRunning() ? this.networkInfo.ip : null);
    if (!host) {
      await this.stopPairingServer();
      if (this.runtime && this.engine.isRunning()) {
        this.pairingServerError = this.networkInfo.ip ? '正在切换同步地址，请稍后重试' : (this.networkInfo.message || 'Tailscale 未连接');
      } else {
        this.pairingServerError = this.engineError ?? '同步引擎尚未就绪';
      }
      return;
    }
    if (this.pairingServer?.running && this.pairingServerHost === host) return;
    if (this.pairingServer) await this.stopPairingServer();
    const server = new PairingServer((context) => this.handlePairingRequest(context));
    try {
      const started = await server.start(host, PAIRING_DEFAULT_PORT);
      this.pairingServer = server;
      this.pairingServerHost = started.host;
      this.pairingServerPort = started.port;
      this.pairingServerError = null;
    } catch (error) {
      await server.stop().catch(() => undefined);
      this.pairingServerError = `配对服务无法监听 ${host} 地址：${errorMessage(error)}`;
    }
  }

  private async stopPairingServer(): Promise<void> {
    const server = this.pairingServer;
    this.pairingServer = null;
    this.pairingServerHost = null;
    this.pairingServerPort = null;
    this.hostCode = null;
    this.pairingAttempt = null;
    this.pendingLinks.clear();
    if (server) await server.stop().catch(() => undefined);
  }

  private async checkPairingReady(): Promise<{ ok: true; ip: string; runtime: EngineRuntime } | { ok: false; reason: string }> {
    if (!this.runtime || !this.engine.isRunning()) {
      return { ok: false, reason: this.engineError ?? '同步引擎尚未就绪' };
    }
    const runtime = this.runtime;
    const ip = this.options.loopbackTest ? '127.0.0.1' : this.networkInfo.ip;
    if (!ip || (!this.options.loopbackTest && !isPrivateTailscaleIpv4(ip))) {
      return { ok: false, reason: this.networkInfo.message || 'Tailscale 未连接，请先连接 Tailscale。' };
    }
    if (runtime.bindHost !== ip || (!this.options.loopbackTest && this.currentBind?.mode !== 'tailscale')) {
      return { ok: false, reason: '正在切换同步地址，请稍后重试。' };
    }
    try {
      const status = await runtime.client.getSystemStatus();
      const listener = status.connectionServiceStatus?.[runtime.listenAddress];
      if (listener?.error) return { ok: false, reason: `同步端口 ${runtime.syncPort} 监听失败：${listener.error}` };
      if (!listener) return { ok: false, reason: '正在等待同步引擎监听本机地址，请稍后重试。' };
    } catch (error) {
      return { ok: false, reason: `无法读取同步引擎状态：${errorMessage(error)}` };
    }
    return { ok: true, ip, runtime };
  }

  private buildPairingView(connected: Map<string, boolean>): PairingView {
    const ip = this.options.loopbackTest ? '127.0.0.1' : this.networkInfo.ip;
    const links: PairingLink[] = this.state.peers.map((peer) => ({
      deviceId: peer.deviceId,
      localName: this.state.prefs.deviceName,
      localTailscaleIp: ip,
      peerName: peer.name,
      peerTailscaleIp: peer.tailscaleIp,
      peerSyncPort: peer.syncPort,
      connected: connected.get(peer.deviceId) === true,
      pairedAt: peer.pairedAt,
      lastSeenAt: peer.lastSeenAt,
    }));
    if (this.hostCode && this.hostCode.expiresAt <= Date.now()) this.hostCode = null;
    const codeActive = !!this.hostCode && !!this.runtime && this.engine.isRunning();
    const serverReady = !!this.pairingServer?.running && !!ip && this.pairingServerHost === ip
      && !!this.runtime && this.engine.isRunning();
    let serverError = this.pairingServerError;
    if (!serverReady && !serverError) {
      if (!this.runtime || !this.engine.isRunning()) serverError = this.engineError ?? '同步引擎尚未就绪';
      else if (!ip || (!this.options.loopbackTest && !isPrivateTailscaleIpv4(ip))) serverError = this.networkInfo.message || 'Tailscale 未连接';
      else if (this.currentBind?.host !== ip) serverError = '正在切换同步地址，请稍后重试';
      else serverError = '配对服务尚未就绪，请稍后重试';
    }
    const report = this.state.pairing.lastReport ?? null;
    const linking = this.pairingAttempt !== null || this.pendingLinks.size > 0;
    const anyConnected = links.some((link) => link.connected);
    let phase: PairingView['phase'];
    let statusLabel: string;
    if (linking) {
      phase = 'linking';
      statusLabel = '正在建立配对连接…';
    } else if (anyConnected) {
      phase = 'connected';
      statusLabel = '配对链接成功';
    } else if (report) {
      phase = 'error';
      statusLabel = '配对未成功';
    } else if (codeActive) {
      phase = 'host_ready';
      statusLabel = '等待另一台电脑输入识别码';
    } else if (links.length > 0) {
      phase = 'paired_offline';
      statusLabel = '已配对，等待对方联网';
    } else {
      phase = 'idle';
      statusLabel = '尚未配对';
    }
    return {
      phase,
      statusLabel,
      serverReady,
      serverPort: serverReady ? this.pairingServerPort : null,
      serverError,
      hostCode: codeActive ? this.hostCode!.code : null,
      hostCodeExpiresAt: codeActive ? new Date(this.hostCode!.expiresAt).toISOString() : null,
      links,
      report,
    };
  }

  private async processPairingLinks(connections: StConnections): Promise<void> {
    const ip = this.options.loopbackTest ? '127.0.0.1' : this.networkInfo.ip;
    for (const [deviceId, pending] of [...this.pendingLinks]) {
      const conn = connections.connections[deviceId] as (StConnections['connections'][string] & { error?: unknown; status?: unknown }) | undefined;
      const peer = this.state.peers.find((p) => p.deviceId === deviceId);
      if (conn?.connected) {
        this.pendingLinks.delete(deviceId);
        this.state.pairing.lastReport = null;
        this.stateDirty = true;
        await this.log({
          kind: 'pair', direction: 'system', result: 'success',
          message: `配对链接成功：本机「${this.state.prefs.deviceName}」(${ip ?? '未知地址'}) 已与「${peer?.name ?? pending.remote.name}」(${peer?.tailscaleIp ?? pending.remote.tailscaleIp}) 建立连接。`,
        });
      } else if (Date.now() > pending.deadline) {
        this.pendingLinks.delete(deviceId);
        const seconds = Math.max(1, Math.round((Date.now() - pending.startedAt) / 1000));
        const connStatus = typeof conn?.status === 'string' ? conn.status : null;
        const connError = typeof conn?.error === 'string' ? conn.error : null;
        const remoteIp = peer?.tailscaleIp ?? pending.remote.tailscaleIp;
        const remotePort = peer?.syncPort ?? pending.remote.syncPort;
        await this.recordPairingFailure({
          role: pending.role,
          stage: 'link',
          code: 'PAIR_LINK_TIMEOUT',
          summary: `已交换配对信息，但 ${seconds} 秒内未能建立加密连接`,
          detail: connError
            ? `Syncthing 连接错误：${connError}`
            : `尚未连接到 ${remoteIp}:${remotePort}（连接状态：${connStatus ?? 'unknown'}）`,
          hints: [
            '确认两台电脑的 Tailscale 都在线，可执行 tailscale ping <对方 Tailscale IP> 测试连通性。',
            `检查两台电脑的防火墙或安全软件是否允许私有同步在 Tailscale 网络上通信（同步端口通常为 22000，配对端口通常为 22001）。`,
            '确认两台电脑都已升级到 1.1.0 或更高版本。',
            '如果问题持续，可在主机上重新生成识别码后再试一次。',
          ],
          remote: {
            name: peer?.name ?? pending.remote.name,
            deviceId,
            tailscaleIp: remoteIp,
            syncPort: remotePort,
            appVersion: pending.remote.appVersion,
            platform: null,
          },
          context: {
            connectionStatus: connStatus,
            connectionError: connError,
            expectedPeerAddress: `tcp4://${remoteIp}:${remotePort}`,
          },
        });
      }
    }
    // If a timed-out peer eventually connects, clear the stale failure report.
    for (const peer of this.state.peers) {
      const report = this.state.pairing.lastReport;
      if (connections.connections[peer.deviceId]?.connected && report?.code === 'PAIR_LINK_TIMEOUT' && report.remote?.deviceId === peer.deviceId) {
        this.state.pairing.lastReport = null;
        this.stateDirty = true;
        await this.log({
          kind: 'pair', direction: 'system', result: 'success',
          message: `配对链接成功：已与「${peer.name}」(${peer.tailscaleIp}) 建立连接。`,
        });
      }
    }
  }

  private pairHintsForCode(code: string): string[] {
    switch (code) {
      case 'PAIR_CODE_INVALID':
        return ['请核对主机识别码是否输入完整、正确（字母 O/I 与数字 0/1 已自动兼容），建议直接从主机复制。', '如果主机重新生成过识别码，旧识别码会立即失效，请使用最新的识别码。'];
      case 'PAIR_CODE_EXPIRED':
        return ['主机识别码有效期为 10 分钟；请在主机上重新点击「生成主机识别码」，再把新识别码输入本机。'];
      case 'PAIR_CODE_USED':
        return ['该主机识别码已被另一台设备使用；请在主机上重新生成新的识别码。'];
      case 'PAIR_SELF':
        return ['请在一台电脑上生成识别码，然后到另一台电脑输入，不要在同一台电脑上使用自己的识别码。'];
      case 'PAIR_SOURCE_MISMATCH':
        return ['请确认主机识别码来自当前主机且两台电脑 Tailscale 网络正常；重新在主机上生成识别码后再试。'];
      case 'PAIR_RATE_LIMITED':
        return ['尝试次数过多，请等待约 1 分钟后在主机上重新生成识别码再试。'];
      default:
        return ['请在主机上重新生成识别码后重试。', '如果问题持续，请确认两台电脑都已升级到 1.1.0 或更高版本，并复制完整错误报告用于排查。'];
    }
  }

  private classifyPairConnectError(error: unknown, hostIp: string, port: number): { code: string; summary: string; detail: string; hints: string[]; errno: string | null } {
    const errno = typeof (error as NodeJS.ErrnoException | null)?.code === 'string' ? String((error as NodeJS.ErrnoException).code) : null;
    const raw = errorMessage(error);
    const baseHints = [
      '确认主机上的私有同步正在运行，且刚刚生成了识别码（10 分钟内有效）。',
      '确认两台电脑的 Tailscale 都在线并登录同一账号；可执行 tailscale ping <主机 Tailscale IP> 测试连通性。',
      `检查主机防火墙或安全软件是否允许入站 TCP 端口 ${port}（主机配对端口）和同步端口（默认 22000）。`,
      '确认主机已升级到 1.1.0 或更高版本（旧版本没有主机配对服务）。',
    ];
    if (errno === 'ECONNREFUSED') return { code: 'PAIR_UNREACHABLE', summary: `无法连接主机 ${hostIp}:${port}：连接被拒绝`, detail: `${errno}: ${raw}`, hints: baseHints, errno };
    if (errno === 'ETIMEDOUT') return { code: 'PAIR_TIMEOUT', summary: `连接主机 ${hostIp}:${port} 超时`, detail: `${errno}: ${raw}`, hints: baseHints, errno };
    if (errno === 'EHOSTUNREACH' || errno === 'ENETUNREACH' || errno === 'EHOSTDOWN' || errno === 'ENETDOWN') {
      return { code: 'PAIR_HOST_UNREACHABLE', summary: `无法通过 Tailscale 到达主机 ${hostIp}`, detail: `${errno}: ${raw}`, hints: baseHints, errno };
    }
    return { code: 'PAIR_CONNECT_FAILED', summary: `连接主机 ${hostIp}:${port} 失败：${raw}`, detail: `${errno ? `${errno}: ` : ''}${raw}`, hints: baseHints, errno };
  }

  private async addOrUpdatePeer(info: PairDeviceInfo, client: SyncthingClient): Promise<void> {
    const config = await client.getConfig();
    if (!config.devices.some((d) => d.deviceID === info.deviceId)) {
      const defaults = await client.getDeviceDefaults();
      const device = buildRestrictedDevice(defaults, makePairingPayload({
        deviceId: info.deviceId, name: info.name, tailscaleIp: info.tailscaleIp, syncPort: info.syncPort, appVersion: info.appVersion,
      })) as unknown as StDeviceConfig;
      await client.postDevice(device);
    }
    const existing = this.state.peers.find((p) => p.deviceId === info.deviceId);
    if (existing) {
      existing.name = info.name;
      existing.tailscaleIp = info.tailscaleIp;
      existing.syncPort = info.syncPort;
    } else {
      this.state.peers.push({
        deviceId: info.deviceId,
        name: info.name,
        tailscaleIp: info.tailscaleIp,
        syncPort: info.syncPort,
        pairedAt: isoNow(),
        lastSeenAt: null,
      });
    }
  }

  private async handlePairingRequest(context: PairingRequestContext): Promise<{ status: number; body: unknown }> {
    const allowLoop = !!this.options.loopbackTest;
    const remoteIp = context.remoteIp;
    const reject = async (
      status: number, code: string, message: string, summary: string, remote: PairingReportEndpoint,
      detail?: string, hints?: string[],
    ): Promise<{ status: number; body: unknown }> => {
      await this.recordPairingFailure({
        role: 'host', stage: 'handshake', code, summary, detail: detail ?? message,
        hints: hints ?? this.pairHintsForCode(code), remote,
        context: { remoteIp, userAgent: context.userAgent || null, hostPairingPort: this.pairingServerPort },
      }).catch(() => undefined);
      return { status, body: { ok: false, error: { code, message } } };
    };
    const ipOk = isPrivateTailscaleIpv4(remoteIp) || (allowLoop && remoteIp === '127.0.0.1');
    if (!ipOk) {
      return reject(403, 'PAIR_SOURCE_INVALID', '只接受来自 Tailscale 私有地址的配对请求',
        `拒绝了来自非 Tailscale 地址 ${remoteIp || '未知'} 的配对请求`,
        { name: '未知来源', deviceId: null, tailscaleIp: remoteIp || null, syncPort: null, appVersion: null, platform: null },
        `remoteIp=${remoteIp || 'unknown'}`);
    }
    let requester: PairDeviceInfo;
    try {
      requester = this.validatePeerInfo(context.requester, allowLoop);
    } catch (error) {
      const message = errorMessage(error);
      return reject(400, 'PAIR_REQUEST_INVALID', message, `收到来自 ${remoteIp} 的配对请求，但设备信息无效：${message}`,
        { name: '未知设备', deviceId: null, tailscaleIp: remoteIp, syncPort: null, appVersion: null, platform: null }, message);
    }
    const remote = this.endpointFromInfo(requester);
    if (requester.tailscaleIp !== remoteIp) {
      return reject(403, 'PAIR_SOURCE_MISMATCH', '请求来源地址与声明的 Tailscale 地址不一致',
        `配对请求来源 ${remoteIp} 与对方声明的 Tailscale 地址 ${requester.tailscaleIp} 不一致`, remote,
        `socket=${remoteIp}; claimed=${requester.tailscaleIp}`);
    }
    if (!this.runtime || !this.engine.isRunning()) {
      return reject(503, 'PAIR_HOST_ENGINE_OFFLINE', '主机同步引擎尚未就绪，请稍后重试',
        `主机同步引擎未运行，无法接受来自「${requester.name}」的配对请求`, remote);
    }
    const { runtime, client } = this.requireRuntime();
    if (requester.deviceId === runtime.myId) {
      return reject(400, 'PAIR_SELF', '不能与本机自己配对', `拒绝了「${requester.name}」使用本机识别码在本机配对`, remote);
    }
    const active = this.hostCode;
    if (!active || active.expiresAt <= Date.now()) {
      if (active && active.expiresAt <= Date.now()) this.hostCode = null;
      return reject(403, 'PAIR_CODE_EXPIRED', '主机识别码已过期或主机尚未生成识别码，请在主机上重新生成',
        `收到来自「${requester.name}」(${remoteIp}) 的配对请求，但主机当前没有有效识别码`, remote,
        active ? '识别码已过期' : '主机尚未生成识别码');
    }
    if (!timingSafeTokenEqual(active.token, context.token)) {
      return reject(403, 'PAIR_CODE_INVALID', '主机识别码不正确，请在主机上核对或重新生成',
        `「${requester.name}」(${remoteIp}) 输入的主机识别码不正确`, remote, `token mismatch; remote=${remoteIp}`);
    }
    if (active.usedByDeviceId && active.usedByDeviceId !== requester.deviceId) {
      return reject(403, 'PAIR_CODE_USED', '该主机识别码已被另一台设备使用，请在主机上重新生成',
        `「${requester.name}」(${remoteIp}) 尝试使用已被其他设备使用过的主机识别码`, remote);
    }
    try {
      await this.addOrUpdatePeer(requester, client);
    } catch (error) {
      const message = errorMessage(error);
      return reject(500, 'PAIR_HOST_ENGINE_ERROR', `主机保存配对设备失败：${message}`,
        `主机无法保存来自「${requester.name}」的配对信息：${message}`, remote, message);
    }
    active.usedByDeviceId = requester.deviceId;
    this.pendingLinks.set(requester.deviceId, {
      deviceId: requester.deviceId,
      role: 'host',
      startedAt: Date.now(),
      deadline: Date.now() + PAIR_LINK_TIMEOUT_MS,
      remote: { name: requester.name, tailscaleIp: requester.tailscaleIp, syncPort: requester.syncPort, appVersion: requester.appVersion },
    });
    this.state.pairing.lastReport = null;
    this.stateDirty = true;
    await this.store.save().catch(() => undefined);
    await this.log({
      kind: 'pair', direction: 'system', result: 'success',
      message: `已接受来自「${requester.name}」(${remoteIp}) 的配对请求，正在建立加密连接。`,
    });
    setImmediate(() => { void this.refresh().catch(() => undefined); });
    const hostPayload: PairDeviceInfo = {
      deviceId: runtime.myId,
      name: this.state.prefs.deviceName,
      tailscaleIp: active.hostIp,
      syncPort: runtime.syncPort,
      appVersion: this.options.appVersion,
      platform: process.platform,
    };
    return { status: 200, body: { ok: true, host: hostPayload } };
  }

  async generateHostCode(): Promise<PairingActionResult> {
    try {
      await this.ensurePairingServer();
      const ready = await this.checkPairingReady();
      if (!ready.ok) {
        const report = await this.recordPairingFailure({
          role: 'host', stage: 'generate', code: 'PAIR_HOST_NOT_READY', summary: ready.reason,
          detail: `同步引擎运行=${this.engine.isRunning()}；Tailscale=${this.networkInfo.available}；${this.networkInfo.message}`,
          hints: ['确认本机 Tailscale 已连接并登录。', '如果同步引擎尚未就绪，请稍候重试或点击顶部「重试引擎」。'],
        });
        return { ok: false, dashboard: await this.refresh(), message: report.summary };
      }
      if (!this.pairingServer?.running || !this.pairingServerPort || this.pairingServerHost !== ready.ip) {
        const reason = this.pairingServerError ?? '配对服务尚未就绪，请稍后重试。';
        const report = await this.recordPairingFailure({
          role: 'host', stage: 'generate', code: 'PAIR_SERVER_NOT_READY', summary: reason,
          detail: `期望监听 ${ready.ip}:${PAIRING_DEFAULT_PORT}；实际=${this.pairingServerHost ?? '无'}:${this.pairingServerPort ?? '无'}`,
          hints: ['检查端口是否被其他程序占用后重试。', '检查防火墙或安全软件是否阻止私有同步监听 Tailscale 地址。'],
        });
        return { ok: false, dashboard: await this.refresh(), message: report.summary };
      }
      const token = randomPairingToken();
      const code = encodeHostCode({ hostIp: ready.ip, pairingPort: this.pairingServerPort, token });
      this.hostCode = {
        code, token, hostIp: ready.ip, hostPort: this.pairingServerPort,
        expiresAt: Date.now() + HOST_CODE_TTL_MS, usedByDeviceId: null,
      };
      await this.clearPairingReportState();
      await this.log({
        kind: 'pair', direction: 'system', result: 'success',
        message: `已生成主机识别码，10 分钟内有效。配对服务监听 ${ready.ip}:${this.pairingServerPort}（仅 Tailscale 地址可访问）。`,
      });
      return { ok: true, dashboard: await this.refresh(), message: '主机识别码已生成，请发送到另一台电脑输入。' };
    } catch (error) {
      const message = errorMessage(error);
      await this.recordPairingFailure({
        role: 'host', stage: 'generate', code: 'PAIR_GENERATE_FAILED',
        summary: `生成主机识别码失败：${message}`, detail: message,
      });
      return { ok: false, dashboard: await this.refresh(), message };
    }
  }

  async cancelHostCode(): Promise<Dashboard> {
    this.hostCode = null;
    return this.refresh();
  }

  async clearPairingReport(): Promise<Dashboard> {
    this.state.pairing.lastReport = null;
    this.stateDirty = true;
    await this.store.save().catch(() => undefined);
    return this.refresh();
  }

  async redeemHostCode(rawCode: string): Promise<PairingActionResult> {
    const input = String(rawCode ?? '').trim();
    const role = 'guest' as const;
    try {
      let decoded;
      try {
        decoded = parseHostCode(input, !!this.options.loopbackTest);
      } catch (error) {
        const appError = error instanceof AppError ? error : new AppError('PAIR_CODE_INVALID', errorMessage(error));
        const report = await this.recordPairingFailure({
          role, stage: 'code', code: appError.code, summary: appError.message,
          detail: `输入长度=${input.length}；输入预览=${input ? input.slice(0, 48) : '空'}`,
          hints: this.pairHintsForCode(appError.code),
        });
        return { ok: false, dashboard: await this.refresh(), message: report.summary };
      }
      await this.ensurePairingServer();
      const ready = await this.checkPairingReady();
      const remoteHint: PairingReportEndpoint = {
        name: '主机', deviceId: null, tailscaleIp: decoded.hostIp, syncPort: null, appVersion: null, platform: null,
      };
      if (!ready.ok) {
        const report = await this.recordPairingFailure({
          role, stage: 'connect', code: 'PAIR_LOCAL_NOT_READY', summary: `本机尚未就绪：${ready.reason}`,
          detail: ready.reason,
          hints: ['确认本机 Tailscale 已连接并登录。', '确认同步引擎正常运行，必要时点击顶部「重试引擎」。'],
          remote: remoteHint, context: { hostPairingPort: decoded.pairingPort },
        });
        return { ok: false, dashboard: await this.refresh(), message: report.summary };
      }
      if (decoded.hostIp === ready.ip && this.pairingServerPort === decoded.pairingPort) {
        const report = await this.recordPairingFailure({
          role, stage: 'code', code: 'PAIR_SELF',
          summary: '这是本机自己生成的主机识别码，请在另一台电脑上输入。',
          detail: `主机地址 ${decoded.hostIp}:${decoded.pairingPort} 就是本机配对服务。`,
          hints: this.pairHintsForCode('PAIR_SELF'),
          remote: {
            name: this.state.prefs.deviceName, deviceId: ready.runtime.myId, tailscaleIp: decoded.hostIp,
            syncPort: decoded.pairingPort, appVersion: this.options.appVersion, platform: process.platform,
          },
        });
        return { ok: false, dashboard: await this.refresh(), message: report.summary };
      }
      await this.clearPairingReportState();
      const selfInfo: PairDeviceInfo = {
        deviceId: ready.runtime.myId,
        name: this.state.prefs.deviceName,
        tailscaleIp: ready.ip,
        syncPort: ready.runtime.syncPort,
        appVersion: this.options.appVersion,
        platform: process.platform,
      };
      this.pairingAttempt = { role: 'guest', startedAt: Date.now() };
      let response;
      try {
        response = await redeemWithHost({
          hostIp: decoded.hostIp, port: decoded.pairingPort, tokenHex: decoded.tokenHex,
          requester: selfInfo, localAddress: ready.ip, timeoutMs: 8000,
        });
      } catch (error) {
        this.pairingAttempt = null;
        const classified = this.classifyPairConnectError(error, decoded.hostIp, decoded.pairingPort);
        const report = await this.recordPairingFailure({
          role, stage: 'connect', code: classified.code, summary: classified.summary, detail: classified.detail,
          hints: classified.hints, remote: remoteHint,
          context: { hostPairingPort: decoded.pairingPort, errno: classified.errno },
        });
        return { ok: false, dashboard: await this.refresh(), message: report.summary };
      }
      const bodyObj = response.body && typeof response.body === 'object' ? response.body as Record<string, unknown> : null;
      if (response.status !== 200 || !bodyObj || bodyObj.ok !== true) {
        this.pairingAttempt = null;
        const hostErr = bodyObj && bodyObj.error && typeof bodyObj.error === 'object' ? bodyObj.error as Record<string, unknown> : null;
        const hostCode = typeof hostErr?.code === 'string' ? hostErr.code : `PAIR_HTTP_${response.status}`;
        const hostMessage = typeof hostErr?.message === 'string' ? hostErr.message : `主机返回 HTTP ${response.status}`;
        const report = await this.recordPairingFailure({
          role, stage: 'handshake', code: hostCode, summary: `主机拒绝了配对请求：${hostMessage}`,
          detail: `HTTP ${response.status}${response.raw ? `；响应=${response.raw.slice(0, 400)}` : ''}`,
          hints: this.pairHintsForCode(hostCode), remote: remoteHint,
          context: { hostPairingPort: decoded.pairingPort, httpStatus: response.status },
        });
        return { ok: false, dashboard: await this.refresh(), message: report.summary };
      }
      let hostInfo: PairDeviceInfo;
      try {
        hostInfo = this.validatePeerInfo(bodyObj.host, !!this.options.loopbackTest);
        if (hostInfo.tailscaleIp !== decoded.hostIp) {
          throw new AppError('PAIR_RESPONSE_INVALID', `主机返回的 Tailscale 地址 ${hostInfo.tailscaleIp} 与识别码中的 ${decoded.hostIp} 不一致`);
        }
        if (hostInfo.deviceId === ready.runtime.myId) {
          throw new AppError('PAIR_SELF', '主机返回的设备 ID 与本机相同，已中止配对');
        }
      } catch (error) {
        this.pairingAttempt = null;
        const appError = error instanceof AppError ? error : new AppError('PAIR_RESPONSE_INVALID', errorMessage(error));
        const report = await this.recordPairingFailure({
          role, stage: 'verify', code: appError.code, summary: `主机返回的配对信息无效：${appError.message}`,
          detail: `响应=${response.raw.slice(0, 400)}`,
          hints: ['确认两台电脑都已升级到 1.1.0 或更高版本，且主机识别码来自当前主机。'],
          remote: remoteHint,
        });
        return { ok: false, dashboard: await this.refresh(), message: report.summary };
      }
      try {
        await this.addOrUpdatePeer(hostInfo, ready.runtime.client);
      } catch (error) {
        this.pairingAttempt = null;
        const message = errorMessage(error);
        const report = await this.recordPairingFailure({
          role, stage: 'register', code: 'PAIR_LOCAL_ADD_FAILED', summary: `保存配对信息失败：${message}`,
          detail: message,
          hints: ['请稍后重试；若仍失败，点击「重试引擎」后重新输入主机识别码。'],
          remote: this.endpointFromInfo(hostInfo),
        });
        return { ok: false, dashboard: await this.refresh(), message: report.summary };
      }
      this.pairingAttempt = null;
      this.pendingLinks.set(hostInfo.deviceId, {
        deviceId: hostInfo.deviceId,
        role: 'guest',
        startedAt: Date.now(),
        deadline: Date.now() + PAIR_LINK_TIMEOUT_MS,
        remote: { name: hostInfo.name, tailscaleIp: hostInfo.tailscaleIp, syncPort: hostInfo.syncPort, appVersion: hostInfo.appVersion },
      });
      this.state.pairing.lastReport = null;
      this.stateDirty = true;
      await this.store.save().catch(() => undefined);
      await this.log({
        kind: 'pair', direction: 'system', result: 'success',
        message: `已用主机识别码与「${hostInfo.name}」(${hostInfo.tailscaleIp}) 完成配对信息交换，正在建立加密连接。`,
      });
      return { ok: true, dashboard: await this.refresh(), message: '配对信息已确认，正在建立加密连接…' };
    } catch (error) {
      this.pairingAttempt = null;
      const message = errorMessage(error);
      const report = await this.recordPairingFailure({
        role, stage: 'handshake', code: 'PAIR_UNEXPECTED', summary: `配对过程出现未预期错误：${message}`,
        detail: error instanceof Error && error.stack ? error.stack.slice(0, 1200) : message,
        hints: ['请复制此报告用于排查，并重试一次。'],
      });
      return { ok: false, dashboard: await this.refresh(), message: report.summary };
    }
  }

  async removePeer(deviceId: string): Promise<Dashboard> {
    const { client } = this.requireRuntime();
    const peer = this.state.peers.find((p) => p.deviceId === deviceId);
    if (!peer) throw new AppError('PEER_NOT_FOUND', '找不到要取消配对的设备。');
    const config = await client.getConfig();
    // Remove this peer from every folder first; files and history stay on disk.
    for (const folder of config.folders) {
      if (folder.devices.some((d) => d.deviceID === deviceId)) {
        const updated: StFolderConfig = {
          ...folder,
          devices: folder.devices.filter((d) => d.deviceID !== deviceId),
        };
        await client.putFolder(folder.id, updated);
        const task = this.state.tasks.find((t) => t.id === folder.id);
        if (task) task.sharedWith = updated.devices.map((d) => d.deviceID).filter((id) => id !== this.runtime?.myId);
      }
    }
    await client.deleteDevice(deviceId);
    this.state.peers = this.state.peers.filter((p) => p.deviceId !== deviceId);
    this.peerConnectedState.delete(deviceId);
    this.pendingLinks.delete(deviceId);
    if (this.hostCode?.usedByDeviceId === deviceId) this.hostCode.usedByDeviceId = null;
    if (this.state.pairing.lastReport?.remote?.deviceId === deviceId) this.state.pairing.lastReport = null;
    await this.store.save();
    await this.log({ kind: 'pair', direction: 'system', result: 'info', message: `已取消与「${peer.name}」的配对并撤销共享授权；两端现有文件与历史版本不会被删除。` });
    return this.refresh();
  }

  async preflightFolders(paths: string[]): Promise<FolderCandidate[]> {
    if (!Array.isArray(paths)) throw new AppError('INPUT_INVALID', '未选择目录');
    if (paths.length > 30) throw new AppError('INPUT_INVALID', '一次最多添加 30 个目录');
    const results: FolderCandidate[] = [];
    for (const item of paths) results.push(await preflightFolder(item, this.existingLocations(), this.dataDir));
    return results;
  }

  private buildFolderConfig(
    defaults: StFolderConfig,
    input: { id: string; label: string; localPath: string; archivePath: string; peerIds: string[]; versioningDays: number; syncMode?: TaskSyncMode },
    selfId: string,
  ): StFolderConfig {
    const deviceIds = [selfId, ...input.peerIds.filter((id, i, arr) => id !== selfId && arr.indexOf(id) === i)];
    return {
      ...defaults,
      id: input.id,
      label: input.label,
      filesystemType: 'basic',
      path: input.localPath,
      type: folderTypeForSyncMode(input.syncMode),
      devices: deviceIds.map((deviceID) => ({ deviceID, introducedBy: '', encryptionPassword: '' })),
      rescanIntervalS: this.syncIntervalSeconds(),
      fsWatcherEnabled: true,
      fsWatcherDelayS: this.options.fsWatcherDelayS ?? 5,
      fsWatcherTimeoutS: 0,
      ignorePerms: true,
      autoNormalize: true,
      versioning: {
        ...(defaults.versioning ?? {}),
        type: 'staggered',
        params: { maxAge: String(Math.max(1, Math.round(input.versioningDays)) * 86400) },
        cleanupIntervalS: 3600,
        fsPath: input.archivePath,
        fsType: 'basic',
      },
      paused: false,
      markerName: '.stfolder',
      maxConflicts: 10,
      syncXattrs: false,
      sendXattrs: false,
      syncOwnership: false,
      sendOwnership: false,
      junctionsAsDirs: false,
    };
  }

  async addFolder(input: AddFolderInput): Promise<Dashboard> {
    const { runtime, client } = this.requireRuntime();
    const label = sanitizeText(input.label).slice(0, 64);
    if (!label) throw new AppError('LABEL_REQUIRED', '请填写任务名称');
    const candidate = await preflightFolder(input.path, this.existingLocations(), this.dataDir);
    if (!candidate.valid) throw new AppError('PREFLIGHT_FAILED', candidate.errors[0] ?? '目录未通过安全检查');
    if (candidate.warnings.length > 0 && !input.acknowledgeWarnings) {
      throw new AppError('ACK_REQUIRED', '请先阅读并确认目录风险提示');
    }
    const peerIds = [...new Set(input.peerIds ?? [])];
    const config = await client.getConfig();
    for (const peerId of peerIds) {
      if (!this.state.peers.some((p) => p.deviceId === peerId) || !config.devices.some((d) => d.deviceID === peerId)) {
        throw new AppError('PEER_NOT_FOUND', '选择的共享设备不在已配对列表中，请重新配对。');
      }
    }
    let id = '';
    do {
      const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 16) || 'folder';
      id = `${slug}-${crypto.randomBytes(4).toString('hex')}`;
    } while (this.state.tasks.some((t) => t.id === id) || config.folders.some((f) => f.id === id));

    const archiveExisted = await fs.lstat(candidate.archivePath).then(() => true).catch(() => false);
    await ensureDirectoryWritable(candidate.archivePath);
    const defaults = await client.getFolderDefaults();
    const folder = this.buildFolderConfig(defaults, {
      id,
      label,
      localPath: candidate.path,
      archivePath: candidate.archivePath,
      peerIds,
      versioningDays: this.state.prefs.versioningDays,
      syncMode: 'latest',
    }, runtime.myId);
    try {
      await client.postFolder(folder);
    } catch (error) {
      if (!archiveExisted) await fs.rm(candidate.archivePath, { recursive: true, force: true }).catch(() => undefined);
      throw new AppError('FOLDER_CREATE_FAILED', `创建同步任务失败：${errorMessage(error)}`);
    }
    this.state.tasks.push({
      id,
      label,
      localPath: candidate.path,
      archivePath: candidate.archivePath,
      createdAt: isoNow(),
      sharedWith: peerIds,
      everSynced: false,
      lastSyncedAt: null,
      syncMode: 'latest',
      warnings: candidate.warnings,
    });
    await this.store.save();
    await this.log({
      taskId: id, taskLabel: label, kind: 'task', direction: 'out', result: 'success',
      message: peerIds.length > 0 ? `创建同步任务「${label}」，并共享给 ${peerIds.length} 台已配对设备。` : `创建同步任务「${label}」，尚未共享给其他设备。`,
    });
    this.markAllConflictsDirty();
    return this.refresh();
  }

  private async findPendingOffer(folderId: string, senderId: string): Promise<{ label: string; senderName: string }> {
    const { client } = this.requireRuntime();
    if (!this.state.peers.some((p) => p.deviceId === senderId)) {
      throw new AppError('PEER_NOT_FOUND', '共享邀请来自未配对的设备，已拒绝。请先完成双向配对。');
    }
    const pending = await client.getPendingFolders();
    const offer = pending[folderId]?.offeredBy?.[senderId];
    if (!offer) throw new AppError('OFFER_GONE', '这条共享邀请已失效，请等待对方重新共享或刷新后重试。');
    const peer = this.state.peers.find((p) => p.deviceId === senderId);
    return { label: sanitizeText(offer.label || folderId) || folderId, senderName: peer?.name ?? '已配对设备' };
  }

  async previewAccept(folderId: string, senderId: string, mode: 'parent' | 'direct', selectedPath: string): Promise<AcceptPreview> {
    if (!['parent', 'direct'].includes(mode)) throw new AppError('INPUT_INVALID', '请选择保存方式');
    if (!selectedPath || !path.isAbsolute(selectedPath)) throw new AppError('INPUT_INVALID', '请先选择本机文件夹');
    const offer = await this.findPendingOffer(folderId, senderId);
    let targetPath: string;
    if (mode === 'parent') {
      const parent = normalizePath(selectedPath);
      const stat = await fs.stat(parent).catch(() => null);
      if (!stat?.isDirectory()) throw new AppError('TARGET_INVALID', '选择的父目录不存在或不是文件夹');
      targetPath = path.join(parent, sanitizeFolderLabel(offer.label, sanitizeFolderLabel(folderId, '同步文件夹')));
    } else {
      targetPath = normalizePath(selectedPath);
    }
    const existing = this.existingLocations();
    const check = await checkEmptyTarget(targetPath, existing, this.dataDir);
    const preview: AcceptPreview = {
      folderId,
      label: offer.label,
      senderId,
      senderName: offer.senderName,
      targetPath,
      archivePath: check.archivePath,
      valid: check.errors.length === 0,
      errors: check.errors,
      warnings: check.warnings,
      suggestion: null,
    };
    if (preview.valid) return preview;

    // Nested sync folders are rejected on purpose. When the chosen location overlaps
    // an existing task, offer a ready-to-use sibling folder next to that task root so
    // the user does not have to guess a valid path.
    const conflicting = existing.find((task) =>
      pathsOverlap(targetPath, task.localPath)
      || pathsOverlap(targetPath, task.archivePath)
      || pathsOverlap(check.archivePath, task.localPath)
      || pathsOverlap(check.archivePath, task.archivePath)
      || pathsOverlap(selectedPath, task.localPath));
    if (!conflicting) return preview;
    const candidateParent = path.dirname(conflicting.localPath);
    const parentStat = await fs.stat(candidateParent).catch(() => null);
    if (!parentStat?.isDirectory()) return preview;
    const baseLabel = sanitizeFolderLabel(offer.label, sanitizeFolderLabel(folderId, '同步文件夹'));
    const candidateNames = [baseLabel, `${baseLabel}-shared`, `${baseLabel}-2`];
    for (const name of candidateNames) {
      const candidateTarget = path.join(candidateParent, name);
      if (candidateTarget === targetPath) continue;
      const candidateCheck = await checkEmptyTarget(candidateTarget, existing, this.dataDir);
      if (candidateCheck.errors.length > 0) continue;
      preview.suggestion = {
        mode: 'parent',
        selectedPath: candidateParent,
        targetPath: candidateTarget,
        reason: `不能把共享文件夹放进已有任务「${conflicting.label}」的同步目录（${conflicting.localPath}）内，否则同一批文件会被两个任务重复同步；改存到 ${candidateParent} 下会自动新建「${name}」文件夹。`,
      };
      break;
    }
    return preview;
  }

  async acceptOffer(input: AcceptOfferInput): Promise<Dashboard> {
    const { runtime, client } = this.requireRuntime();
    if (!input.acknowledge) throw new AppError('ACK_REQUIRED', '请先确认首次同步提示（双向删除与历史版本保留策略）');
    const preview = await this.previewAccept(input.folderId, input.senderId, input.mode, input.selectedPath);
    if (!preview.valid) throw new AppError('TARGET_INVALID', preview.errors[0] ?? '目标目录不符合要求');
    const config = await client.getConfig();
    if (config.folders.some((f) => f.id === preview.folderId)) throw new AppError('ALREADY_ACCEPTED', '此共享已经接受过了。');
    const targetExisted = await fs.lstat(preview.targetPath).then(() => true).catch(() => false);
    const archiveExisted = await fs.lstat(preview.archivePath).then(() => true).catch(() => false);
    let createdTarget = false;
    let createdArchive = false;
    try {
      if (!targetExisted) {
        await fs.mkdir(preview.targetPath, { recursive: false });
        createdTarget = true;
      }
      const entries = await fs.readdir(preview.targetPath);
      if (entries.length > 0) throw new AppError('TARGET_NOT_EMPTY', '目标目录不是空目录，已停止接受共享。');
      await ensureDirectoryWritable(preview.archivePath);
      createdArchive = !archiveExisted;
      const defaults = await client.getFolderDefaults();
      const folder = this.buildFolderConfig(defaults, {
        id: preview.folderId,
        label: preview.label.slice(0, 64),
        localPath: preview.targetPath,
        archivePath: preview.archivePath,
        peerIds: [preview.senderId],
        versioningDays: this.state.prefs.versioningDays,
        syncMode: 'latest',
      }, runtime.myId);
      await client.postFolder(folder);
      this.state.tasks.push({
        id: preview.folderId,
        label: preview.label.slice(0, 64),
        localPath: preview.targetPath,
        archivePath: preview.archivePath,
        createdAt: isoNow(),
        sharedWith: [preview.senderId],
        everSynced: false,
        lastSyncedAt: null,
        syncMode: 'latest',
        warnings: preview.warnings,
      });
      this.state.ignoredOffers = this.state.ignoredOffers.filter((o) => !(o.folderId === preview.folderId && o.senderId === preview.senderId));
      await this.store.save();
      await this.log({
        taskId: preview.folderId, taskLabel: preview.label, kind: 'task', direction: 'in', result: 'success',
        message: `接受来自「${preview.senderName}」的共享「${preview.label}」，保存到 ${preview.targetPath}。`,
      });
      this.markAllConflictsDirty();
      return this.refresh();
    } catch (error) {
      if (createdTarget) await fs.rm(preview.targetPath, { recursive: true, force: true }).catch(() => undefined);
      if (createdArchive) await fs.rm(preview.archivePath, { recursive: true, force: true }).catch(() => undefined);
      throw error instanceof AppError ? error : new AppError('ACCEPT_FAILED', `接受共享失败：${errorMessage(error)}`);
    }
  }

  async rejectOffer(folderId: string, senderId: string): Promise<Dashboard> {
    const offer = await this.findPendingOffer(folderId, senderId);
    if (!this.state.ignoredOffers.some((o) => o.folderId === folderId && o.senderId === senderId)) {
      this.state.ignoredOffers.push({ folderId, senderId, label: offer.label, ignoredAt: isoNow() });
      await this.store.save();
    }
    await this.log({ kind: 'task', direction: 'in', result: 'info', message: `已拒绝来自「${offer.senderName}」的共享「${offer.label}」。不会写入任何文件。` });
    return this.refresh();
  }

  async restoreIgnored(): Promise<Dashboard> {
    if (this.state.ignoredOffers.length) {
      this.state.ignoredOffers = [];
      await this.store.save();
      await this.log({ kind: 'task', direction: 'system', result: 'info', message: '已恢复显示之前拒绝的共享邀请。' });
    }
    return this.refresh();
  }

  private async getFolderForTask(taskId: string): Promise<StFolderConfig> {
    const { client } = this.requireRuntime();
    const task = this.state.tasks.find((t) => t.id === taskId);
    if (!task) throw new AppError('TASK_NOT_FOUND', '找不到此同步任务');
    try {
      return await client.getFolder(taskId);
    } catch (error) {
      if (error instanceof SyncthingApiError && error.status === 404) {
        throw new AppError('TASK_NOT_FOUND', '同步引擎中找不到此任务配置');
      }
      throw error;
    }
  }

  async setTaskPaused(taskId: string, paused: boolean): Promise<Dashboard> {
    const { client } = this.requireRuntime();
    const folder = await this.getFolderForTask(taskId);
    await client.putFolder(taskId, { ...folder, paused });
    const task = this.state.tasks.find((t) => t.id === taskId);
    await this.log({
      taskId, taskLabel: task?.label, kind: 'task', direction: 'system', result: 'info',
      message: paused ? `已暂停任务「${task?.label}」，其他任务不受影响。` : `已恢复任务「${task?.label}」，将自动补齐差异。`,
    });
    return this.refresh();
  }

  async rescanTask(taskId: string): Promise<Dashboard> {
    const { client } = this.requireRuntime();
    const task = this.state.tasks.find((t) => t.id === taskId);
    if (!task) throw new AppError('TASK_NOT_FOUND', '找不到此同步任务');
    await client.scanFolder(taskId);
    await this.log({ taskId, taskLabel: task.label, kind: 'scan', direction: 'out', result: 'info', message: '已请求重新扫描本地文件变化（不会强制覆盖对方）。' });
    return this.refresh();
  }

  getTaskLocalPath(taskId: string): string {
    const task = this.state.tasks.find((t) => t.id === taskId);
    if (!task) throw new AppError('TASK_NOT_FOUND', '找不到此同步任务');
    return task.localPath;
  }

  async updateTask(taskId: string, input: UpdateTaskInput): Promise<Dashboard> {
    const { runtime, client } = this.requireRuntime();
    const folder = await this.getFolderForTask(taskId);
    const task = this.state.tasks.find((t) => t.id === taskId);
    if (!task) throw new AppError('TASK_NOT_FOUND', '找不到此同步任务');
    let label = folder.label;
    if (input.label !== undefined) {
      label = sanitizeText(input.label).slice(0, 64);
      if (!label) throw new AppError('LABEL_REQUIRED', '任务名称不能为空');
    }
    let devices = folder.devices;
    let peerIds: string[] | null = null;
    if (input.peerIds !== undefined) {
      peerIds = [...new Set(input.peerIds)];
      const config = await client.getConfig();
      for (const id of peerIds) {
        if (!this.state.peers.some((p) => p.deviceId === id) || !config.devices.some((d) => d.deviceID === id)) {
          throw new AppError('PEER_NOT_FOUND', '选择的共享设备不在已配对列表中');
        }
      }
      devices = [runtime.myId, ...peerIds].map((deviceID) => ({ deviceID, introducedBy: '', encryptionPassword: '' }));
    }
    let syncMode = syncModeOrDefault(task.syncMode);
    if (input.syncMode !== undefined) {
      if (!TASK_SYNC_MODES.includes(input.syncMode)) throw new AppError('INVALID_SYNC_MODE', '请选择有效的同步模式');
      syncMode = input.syncMode;
    }
    const folderType = folderTypeForSyncMode(syncMode);
    await client.putFolder(taskId, { ...folder, label, devices, type: folderType });
    const renamed = label !== task.label;
    const modeChanged = syncMode !== syncModeOrDefault(task.syncMode);
    task.label = label;
    task.sharedWith = peerIds ?? folder.devices.map((d) => d.deviceID).filter((id) => id !== runtime.myId);
    task.syncMode = syncMode;
    await this.store.save();
    if (renamed) await this.log({ taskId, taskLabel: label, kind: 'task', direction: 'system', result: 'info', message: `任务已改名为「${label}」。` });
    if (peerIds) await this.log({ taskId, taskLabel: label, kind: 'task', direction: 'system', result: 'info', message: peerIds.length ? `已更新共享设备（${peerIds.length} 台）。` : '已停止共享给其他设备，本机文件和历史版本仍保留。' });
    if (modeChanged) {
      const messages: Record<TaskSyncMode, string> = {
        latest: `任务「${label}」已恢复为「双向 · 最新修改优先」：两端按哈希与 UTC 修改时间取较新版本，近似时间冲突时保留副本。`,
        source: `任务「${label}」已设为「固定本机为主（只发送）」：本机不再接收对方改动，只把本机版本发送给对方。单向覆盖请在另一台电脑把此任务设为「仅接收（从机）」。`,
        receive: `任务「${label}」已设为「仅接收（从机）」：只接收对方较新版本，本机改动不会发送给对方。要固定 A→B 单向覆盖，请在 A 电脑选择「固定本机为主（只发送）」。`,
      };
      await this.log({ taskId, taskLabel: label, kind: 'policy', direction: 'system', result: modeChanged ? 'warning' : 'info', message: messages[syncMode] });
    }
    return this.refresh();
  }

  async removeTask(taskId: string): Promise<Dashboard> {
    const { client } = this.requireRuntime();
    const folder = await this.getFolderForTask(taskId);
    const task = this.state.tasks.find((t) => t.id === taskId);
    if (!task) throw new AppError('TASK_NOT_FOUND', '找不到此同步任务');
    // Pause first so no transfer continues while the folder is being removed.
    await client.putFolder(taskId, { ...folder, paused: true });
    await client.deleteFolder(taskId);
    this.state.tasks = this.state.tasks.filter((t) => t.id !== taskId);
    this.conflictCache.delete(taskId);
    this.conflictDirty.delete(taskId);
    this.lastTaskViews.delete(taskId);
    this.wasSynced.delete(taskId);
    this.sawTransferWork.delete(taskId);
    this.lastLoggedTaskStatus.delete(taskId);
    await this.store.save();
    await this.log({
      taskId, taskLabel: task.label, kind: 'task', direction: 'system', result: 'warning',
      message: `已解除任务「${task.label}」。本机文件、历史版本目录均保留，不再与任何设备同步；对方需自行解除该任务。`,
    });
    return this.refresh();
  }

  async listVersions(taskId: string): Promise<VersionList> {
    const { client } = this.requireRuntime();
    const task = this.state.tasks.find((t) => t.id === taskId);
    if (!task) throw new AppError('TASK_NOT_FOUND', '找不到此同步任务');
    const raw = await client.getVersions(taskId);
    const files: VersionFile[] = Object.entries(raw ?? {})
      .map(([relativePath, versions]) => ({
        path: relativePath,
        versions: [...(versions ?? [])].sort((a, b) => Date.parse(b.versionTime) - Date.parse(a.versionTime)),
      }))
      .filter((f) => f.versions.length > 0)
      .sort((a, b) => a.path.localeCompare(b.path, 'zh-CN'));
    return { taskId, archivePath: task.archivePath, files };
  }

  private async resolveArchiveFile(task: TaskMeta, relativePath: string, versionTime: string): Promise<string> {
    const { client } = this.requireRuntime();
    const raw = await client.getVersions(task.id);
    const versions = raw?.[relativePath] ?? [];
    if (!versions.some((v) => v.versionTime === versionTime)) {
      throw new AppError('VERSION_NOT_FOUND', '找不到该历史版本，可能已被保留策略清理或已恢复。');
    }
    const baseArchivePath = safeJoin(task.archivePath, relativePath);
    const dir = path.dirname(baseArchivePath);
    const baseName = path.basename(baseArchivePath);
    const ext = path.extname(baseName);
    const stem = baseName.slice(0, baseName.length - ext.length);
    const stamp = formatStamp(new Date(versionTime));
    const candidate = path.join(dir, `${stem}~${stamp}${ext}`);
    try {
      const stat = await fs.lstat(candidate);
      if (stat.isFile()) return candidate;
    } catch { /* try a suffix search below */ }
    try {
      const entries = await fs.readdir(dir);
      const found = entries.find((name) => name.startsWith(stem) && name.includes(`~${stamp}`) && name.endsWith(ext));
      if (found) return path.join(dir, found);
    } catch { /* fallthrough */ }
    throw new AppError('ARCHIVE_FILE_MISSING', '归档文件不存在或已被保留策略清理，无法读取此版本。');
  }

  async saveVersionCopy(taskId: string, relativePath: string, versionTime: string, destination: string): Promise<string> {
    if (!destination || !path.isAbsolute(destination)) throw new AppError('DESTINATION_INVALID', '请选择有效的保存位置');
    const task = this.state.tasks.find((t) => t.id === taskId);
    if (!task) throw new AppError('TASK_NOT_FOUND', '找不到此同步任务');
    const dest = normalizePath(destination);
    assertDestinationOutsideSync(dest, this.existingLocations());
    const source = await this.resolveArchiveFile(task, relativePath, versionTime);
    const destStat = await fs.stat(dest).catch(() => null);
    if (destStat?.isDirectory()) throw new AppError('DESTINATION_INVALID', '保存位置是文件夹，请选择文件名');
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.copyFile(source, dest);
    await this.log({ taskId, taskLabel: task.label, kind: 'version-copy', direction: 'system', result: 'success', message: `已另存历史版本副本：${path.basename(relativePath)}（保存到同步目录之外）。` });
    return dest;
  }

  private async nextArchiveFilePath(task: TaskMeta, relativePath: string): Promise<string> {
    const base = safeJoin(task.archivePath, relativePath);
    const dir = path.dirname(base);
    const baseName = path.basename(base);
    const ext = path.extname(baseName);
    const stem = baseName.slice(0, baseName.length - ext.length);
    let stampMs = Date.now();
    for (let i = 0; i < 86_400; i += 1) {
      const candidate = path.join(dir, `${stem}~${formatStamp(new Date(stampMs))}${ext}`);
      const exists = await fs.lstat(candidate).then(() => true).catch(() => false);
      if (!exists) return candidate;
      stampMs += 1000;
    }
    throw new AppError('ARCHIVE_FAILED', '无法为当前文件生成不重复的历史版本归档名，请稍后重试。');
  }

  async restoreVersion(taskId: string, relativePath: string, versionTime: string): Promise<Dashboard> {
    const { client } = this.requireRuntime();
    const task = this.state.tasks.find((t) => t.id === taskId);
    if (!task) throw new AppError('TASK_NOT_FOUND', '找不到此同步任务');
    const folder = await this.getFolderForTask(taskId);
    if (folder.paused) {
      throw new AppError('TASK_PAUSED', '任务已暂停，请先恢复同步后再恢复历史版本。');
    }
    // Validate the requested version against the engine's archive listing, then copy it ourselves.
    // We deliberately do not use Syncthing's in-place Restore: its archive step names the replaced
    // file with the current second, which can overwrite a just-archived version and restore the
    // wrong content. Copying into place and scanning makes the restored content a new local change.
    const source = await this.resolveArchiveFile(task, relativePath, versionTime);
    const target = safeJoin(task.localPath, relativePath);
    const targetStat = await fs.lstat(target).catch(() => null);
    if (targetStat && !targetStat.isFile()) {
      throw new AppError('RESTORE_FAILED', '目标位置不是普通文件，无法恢复历史版本。');
    }
    try {
      if (targetStat) {
        const archiveCopy = await this.nextArchiveFilePath(task, relativePath);
        await fs.mkdir(path.dirname(archiveCopy), { recursive: true });
        await fs.copyFile(target, archiveCopy);
        await fs.utimes(archiveCopy, targetStat.atime, targetStat.mtime).catch(() => { /* mtime is best-effort */ });
      }
      await fs.mkdir(path.dirname(target), { recursive: true });
      const staging = path.join(path.dirname(target), `.cloudsync-restore-${crypto.randomBytes(6).toString('hex')}.tmp`);
      try {
        await fs.copyFile(source, staging);
        const now = new Date();
        await fs.utimes(staging, now, now);
        await fs.rename(staging, target);
      } catch (error) {
        await fs.rm(staging, { force: true }).catch(() => {});
        throw error;
      }
      // Force an immediate scan of just this file so the new content enters the index and wins
      // over the previous global version instead of waiting for the file watcher delay.
      await client.scanFolder(taskId, relativePath.replace(/\\/g, '/'));
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError('RESTORE_FAILED', `恢复历史版本失败：${errorMessage(error)}`);
    }
    await this.log({
      taskId, taskLabel: task.label, kind: 'restore', direction: 'system', result: 'warning',
      message: `已恢复历史版本：${relativePath}。该内容会作为新版本同步到其他设备，对方原版本按策略归档。`,
    });
    this.conflictDirty.add(taskId);
    this.scheduleConflictScan();
    return this.refresh();
  }

  async updatePrefs(input: UpdatePrefsInput): Promise<Dashboard> {
    if (input.deviceName !== undefined) {
      const name = sanitizeText(input.deviceName).slice(0, 64);
      if (!name) throw new AppError('NAME_REQUIRED', '设备名称不能为空');
      if (name !== this.state.prefs.deviceName) {
        this.state.prefs.deviceName = name;
        if (this.runtime) {
          const { client } = this.runtime;
          const self = await client.getDevice(this.runtime.myId);
          await client.putDevice(this.runtime.myId, { ...self, name });
        }
        await this.log({ kind: 'settings', direction: 'system', result: 'info', message: `设备名称已更新为「${name}」。` });
      }
    }
    if (input.autoStart !== undefined) this.state.prefs.autoStart = input.autoStart === true;
    if (input.notifications !== undefined) this.state.prefs.notifications = input.notifications === true;
    if (input.versioningDays !== undefined) {
      const days = Number(input.versioningDays);
      if (!Number.isInteger(days) || days < 1 || days > 3650) throw new AppError('INVALID_DAYS', '历史版本保留天数应在 1 到 3650 天之间');
      this.state.prefs.versioningDays = days;
    }
    let intervalChanged = false;
    if (input.syncIntervalMinutes !== undefined) {
      const minutes = Number(input.syncIntervalMinutes);
      if (!(SYNC_INTERVAL_OPTIONS as readonly number[]).includes(minutes)) {
        throw new AppError('INVALID_SYNC_INTERVAL', '请选择有效的同步检查间隔');
      }
      if (minutes !== this.state.prefs.syncIntervalMinutes) {
        this.state.prefs.syncIntervalMinutes = minutes;
        intervalChanged = true;
      }
    }
    let hashFirstChanged = false;
    if (input.hashFirst !== undefined) {
      const next = input.hashFirst === true;
      if (next !== this.state.prefs.hashFirst) {
        this.state.prefs.hashFirst = next;
        hashFirstChanged = true;
      }
    }
    let thresholdChanged = false;
    if (input.conflictThresholdSeconds !== undefined) {
      const seconds = Number(input.conflictThresholdSeconds);
      if (!Number.isInteger(seconds)
        || seconds < CONFLICT_THRESHOLD_MIN_SECONDS
        || seconds > CONFLICT_THRESHOLD_MAX_SECONDS) {
        throw new AppError(
          'INVALID_CONFLICT_THRESHOLD',
          `近似时间冲突阈值应在 ${CONFLICT_THRESHOLD_MIN_SECONDS} 到 ${CONFLICT_THRESHOLD_MAX_SECONDS} 秒之间（0 表示停用额外冲突保护）`,
        );
      }
      if (seconds !== this.state.prefs.conflictThresholdSeconds) {
        this.state.prefs.conflictThresholdSeconds = seconds;
        thresholdChanged = true;
      }
    }
    let ntpChanged: boolean | null = null;
    if (input.ntpCheckEnabled !== undefined) {
      const next = input.ntpCheckEnabled === true;
      if (next !== this.state.prefs.ntpCheckEnabled) {
        this.state.prefs.ntpCheckEnabled = next;
        ntpChanged = next;
      }
    }
    await this.store.save();
    if (intervalChanged) {
      await this.applySyncIntervalToFolders();
      await this.log({
        kind: 'settings', direction: 'system', result: 'info',
        message: `自动同步检查间隔已设为每 ${this.state.prefs.syncIntervalMinutes} 分钟（文件变动仍会实时触发同步）。`,
      });
    }
    if (hashFirstChanged) {
      await this.log({
        kind: 'settings', direction: 'system', result: 'info',
        message: this.state.prefs.hashFirst
          ? '已开启哈希优先校验：收到覆盖更新时先比对 SHA-256，内容一致视为同一文件。'
          : '已关闭哈希优先校验：收到覆盖更新时直接按 UTC 修改时间判定。',
      });
    }
    if (thresholdChanged) {
      const seconds = this.state.prefs.conflictThresholdSeconds;
      await this.log({
        kind: 'settings', direction: 'system', result: 'info',
        message: seconds > 0
          ? `近似时间冲突阈值已设为 ${seconds} 秒：旧版本在最近确认同步后被本机修改且两端 UTC 时间相差不超过 ${seconds} 秒时，保留主文件并另存冲突副本。`
          : '近似时间冲突阈值已设为 0 秒：停用额外冲突保护，仅在引擎判定并发冲突时保留副本。',
      });
    }
    if (ntpChanged !== null) {
      if (ntpChanged) {
        this.lastClockLogKey = '';
        this.clockStatus = this.clockEnabled()
          ? {
              enabled: true, state: 'checking', statusLabel: '检测中', offsetMs: null, server: null, checkedAt: null,
              message: '正在连接 NTP 服务器检查本机时钟偏差（仅告警，不修改系统时钟或文件时间）…',
            }
          : this.disabledClockStatus();
        this.scheduleClockChecks();
        if (this.clockEnabled()) void this.runClockCheck(true).catch(() => undefined);
        await this.log({
          kind: 'settings', direction: 'system', result: 'info',
          message: '已开启时钟偏差检查（NTP 仅告警，不会修改系统时钟或文件修改时间）。',
        });
      } else {
        if (this.clockTimer) {
          clearTimeout(this.clockTimer);
          this.clockTimer = null;
        }
        this.clockStatus = this.disabledClockStatus();
        await this.log({ kind: 'settings', direction: 'system', result: 'info', message: '已关闭时钟偏差检查。' });
      }
    }
    return this.refresh();
  }

  async exportDiagnostics(destination: string): Promise<string> {
    const dashboard = await this.getDashboard();
    const diagnostics = {
      exportedAt: isoNow(),
      appVersion: this.options.appVersion,
      platform: process.platform,
      arch: process.arch,
      engineVersion: dashboard.engineVersion,
      engineRunning: dashboard.engine.running,
      engineMode: dashboard.engine.mode,
      tailscaleAvailable: dashboard.tailscale.available,
      taskCount: dashboard.tasks.length,
      peerCount: dashboard.peers.length,
      incomingCount: dashboard.incoming.length,
      tasks: dashboard.tasks.map((t) => ({
        status: t.status,
        paused: t.paused,
        sharedPeerCount: t.sharedWith.length,
        connectedPeerCount: t.peers.filter((p) => p.connected).length,
        pendingItems: t.needItems,
        pendingBytes: t.needBytes,
        pendingDeletes: t.needDeletes,
        localFiles: t.localFiles,
        globalFiles: t.globalFiles,
        conflictCount: t.conflicts.length,
        errorCount: t.errors.length,
        versioningDays: t.versioningDays,
      })),
      settings: {
        autoStart: dashboard.prefs.autoStart,
        notifications: dashboard.prefs.notifications,
        versioningDays: dashboard.prefs.versioningDays,
        syncIntervalMinutes: dashboard.prefs.syncIntervalMinutes,
        hashFirst: dashboard.prefs.hashFirst,
        conflictThresholdSeconds: dashboard.prefs.conflictThresholdSeconds,
        ntpCheckEnabled: dashboard.prefs.ntpCheckEnabled,
        clockState: dashboard.clock.state,
        clockOffsetMs: dashboard.clock.offsetMs,
        taskSyncModes: dashboard.tasks.map((t) => t.syncMode),
      },
      privacyNote: '此诊断文件不包含本机目录、文件名、设备 ID、Tailscale 地址或管理密钥。',
    };
    const dest = normalizePath(destination);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.writeFile(dest, JSON.stringify(diagnostics, null, 2), 'utf8');
    await this.log({ kind: 'diagnostics', direction: 'system', result: 'info', message: '已导出诊断信息（已隐藏路径、文件名和设备标识）。' });
    return dest;
  }

  async retryEngine(): Promise<Dashboard> {
    this.engineError = null;
    this.lastEngineAttempt = 0;
    if (this.engine.isRunning()) {
      this.eventLoopToken += 1;
      await this.engine.stop();
      this.runtime = null;
      this.currentBind = null;
    }
    await this.monitorNetwork(true);
    if (this.engineError) {
      await this.log({ kind: 'engine', direction: 'system', result: 'error', message: `启动同步引擎失败：${this.engineError}` });
    }
    return this.refresh();
  }

  /** Exposed for automated tests and diagnostics. */
  getRuntimeInfo(): { running: boolean; bindHost: string | null; bindPort: number | null; guiPort: number | null; myId: string | null } {
    return {
      running: this.engine.isRunning(),
      bindHost: this.currentBind?.host ?? null,
      bindPort: this.currentBind?.port ?? null,
      guiPort: this.runtime?.guiPort ?? null,
      myId: this.runtime?.myId ?? null,
    };
  }
}

import fs from 'node:fs/promises';
import path from 'node:path';
import {
  CONFLICT_THRESHOLD_MAX_SECONDS,
  CONFLICT_THRESHOLD_MIN_SECONDS,
  DEFAULT_CONFLICT_THRESHOLD_SECONDS,
  DEFAULT_SYNC_INTERVAL_MINUTES,
  SYNC_INTERVAL_OPTIONS,
  type PairingErrorReport,
  type PairingReportEndpoint,
  type TaskSyncMode,
} from '../../shared/types';
import { AppError } from './errors';

export interface PeerMeta {
  deviceId: string;
  name: string;
  tailscaleIp: string;
  syncPort: number;
  pairedAt: string;
  lastSeenAt: string | null;
}

export interface TaskMeta {
  id: string;
  label: string;
  localPath: string;
  archivePath: string;
  createdAt: string;
  sharedWith: string[];
  everSynced: boolean;
  lastSyncedAt: string | null;
  syncMode: TaskSyncMode;
  warnings: string[];
}

export interface IgnoredOfferMeta {
  folderId: string;
  senderId: string;
  label: string;
  ignoredAt: string;
}

export interface VersionSeenMeta {
  version: string;
  firstSeenAt: string;
}

export interface AppState {
  schemaVersion: 1;
  createdAt: string;
  prefs: {
    deviceName: string;
    autoStart: boolean;
    notifications: boolean;
    versioningDays: number;
    syncIntervalMinutes: number;
    hashFirst: boolean;
    conflictThresholdSeconds: number;
    ntpCheckEnabled: boolean;
  };
  engine: {
    syncPort: number;
  };
  peers: PeerMeta[];
  tasks: TaskMeta[];
  ignoredOffers: IgnoredOfferMeta[];
  pairing: {
    lastReport: PairingErrorReport | null;
  };
  versionHistory: VersionSeenMeta[];
}

export function defaultState(deviceName: string): AppState {
  return {
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    prefs: {
      deviceName,
      autoStart: false,
      notifications: true,
      versioningDays: 30,
      syncIntervalMinutes: DEFAULT_SYNC_INTERVAL_MINUTES,
      hashFirst: true,
      conflictThresholdSeconds: DEFAULT_CONFLICT_THRESHOLD_SECONDS,
      ntpCheckEnabled: true,
    },
    engine: {
      syncPort: 22000,
    },
    peers: [],
    tasks: [],
    ignoredOffers: [],
    pairing: {
      lastReport: null,
    },
    versionHistory: [],
  };
}

function asString(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim() ? value : fallback;
}

function normalizeReportEndpoint(raw: unknown): PairingReportEndpoint | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  return {
    name: typeof value.name === 'string' ? value.name.slice(0, 128) : '',
    deviceId: typeof value.deviceId === 'string' ? value.deviceId.slice(0, 64) : null,
    tailscaleIp: typeof value.tailscaleIp === 'string' ? value.tailscaleIp.slice(0, 64) : null,
    syncPort: typeof value.syncPort === 'number' && Number.isFinite(value.syncPort) ? value.syncPort : null,
    appVersion: typeof value.appVersion === 'string' ? value.appVersion.slice(0, 64) : null,
    platform: typeof value.platform === 'string' ? value.platform.slice(0, 32) : null,
  };
}

function normalizePairingReport(raw: unknown): PairingErrorReport | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.code !== 'string' || typeof value.summary !== 'string' || typeof value.at !== 'string') return null;
  const local = normalizeReportEndpoint(value.local) ?? {
    name: '', deviceId: null, tailscaleIp: null, syncPort: null, appVersion: null, platform: null,
  };
  const context: Record<string, string | number | boolean | null> = {};
  if (value.context && typeof value.context === 'object') {
    for (const [key, item] of Object.entries(value.context as Record<string, unknown>)) {
      if (typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean' || item === null) {
        context[key.slice(0, 64)] = typeof item === 'string' ? item.slice(0, 500) : item;
      }
    }
  }
  return {
    at: value.at.slice(0, 64),
    role: value.role === 'host' || value.role === 'guest' ? value.role : 'system',
    stage: typeof value.stage === 'string' ? value.stage.slice(0, 64) : 'unknown',
    code: value.code.slice(0, 96),
    summary: value.summary.slice(0, 500),
    detail: typeof value.detail === 'string' ? value.detail.slice(0, 2000) : '',
    hints: Array.isArray(value.hints)
      ? (value.hints as unknown[]).filter((h): h is string => typeof h === 'string').map((h) => h.slice(0, 500)).slice(0, 12)
      : [],
    local,
    remote: normalizeReportEndpoint(value.remote),
    context,
  };
}

/**
 * Migrates older or partial state without discarding user-visible records.
 * A future schema is rejected so a newer install is never silently downgraded.
 */
export function migrateState(raw: unknown, fallbackName: string): AppState {
  if (!raw || typeof raw !== 'object') throw new AppError('STATE_INVALID', '本地状态文件格式无效，已停止加载以保护数据');
  const input = raw as Record<string, unknown>;
  const version = typeof input.schemaVersion === 'number' ? input.schemaVersion : 0;
  if (version > 1) {
    throw new AppError('STATE_TOO_NEW', '本地记录来自更新版本的私有同步，请安装新版程序，不要用旧版覆盖');
  }
  const defaults = defaultState(fallbackName);
  const prefs = (input.prefs && typeof input.prefs === 'object' ? input.prefs : {}) as Record<string, unknown>;
  const engine = (input.engine && typeof input.engine === 'object' ? input.engine : {}) as Record<string, unknown>;
  const versioningDays = typeof prefs.versioningDays === 'number' && prefs.versioningDays >= 1 && prefs.versioningDays <= 3650
    ? Math.round(prefs.versioningDays)
    : defaults.prefs.versioningDays;
  const syncIntervalMinutes = typeof prefs.syncIntervalMinutes === 'number'
    && (SYNC_INTERVAL_OPTIONS as readonly number[]).includes(prefs.syncIntervalMinutes)
    ? prefs.syncIntervalMinutes
    : defaults.prefs.syncIntervalMinutes;
  const conflictThresholdSeconds = typeof prefs.conflictThresholdSeconds === 'number'
    && Number.isInteger(prefs.conflictThresholdSeconds)
    && prefs.conflictThresholdSeconds >= CONFLICT_THRESHOLD_MIN_SECONDS
    && prefs.conflictThresholdSeconds <= CONFLICT_THRESHOLD_MAX_SECONDS
    ? prefs.conflictThresholdSeconds
    : defaults.prefs.conflictThresholdSeconds;
  const syncPort = typeof engine.syncPort === 'number' && Number.isInteger(engine.syncPort) && engine.syncPort >= 1024 && engine.syncPort <= 65535
    ? engine.syncPort
    : defaults.engine.syncPort;

  const peers: PeerMeta[] = Array.isArray(input.peers)
    ? input.peers
        .filter((p): p is Record<string, unknown> => !!p && typeof p === 'object')
        .filter((p) => typeof p.deviceId === 'string' && typeof p.tailscaleIp === 'string')
        .map((p) => ({
          deviceId: p.deviceId as string,
          name: asString(p.name, '未命名设备'),
          tailscaleIp: p.tailscaleIp as string,
          syncPort: typeof p.syncPort === 'number' ? p.syncPort : 22000,
          pairedAt: asString(p.pairedAt, new Date().toISOString()),
          lastSeenAt: typeof p.lastSeenAt === 'string' ? p.lastSeenAt : null,
        }))
    : [];

  const tasks: TaskMeta[] = Array.isArray(input.tasks)
    ? input.tasks
        .filter((t): t is Record<string, unknown> => !!t && typeof t === 'object')
        .filter((t) => typeof t.id === 'string' && typeof t.localPath === 'string' && typeof t.archivePath === 'string')
        .map((t) => ({
          id: t.id as string,
          label: asString(t.label, path.basename(t.localPath as string) || '同步任务'),
          localPath: t.localPath as string,
          archivePath: t.archivePath as string,
          createdAt: asString(t.createdAt, new Date().toISOString()),
          sharedWith: Array.isArray(t.sharedWith) ? (t.sharedWith as unknown[]).filter((x): x is string => typeof x === 'string') : [],
          everSynced: t.everSynced === true,
          lastSyncedAt: typeof t.lastSyncedAt === 'string' ? t.lastSyncedAt : null,
          syncMode: t.syncMode === 'source' || t.syncMode === 'receive' ? t.syncMode : 'latest',
          warnings: Array.isArray(t.warnings) ? (t.warnings as unknown[]).filter((x): x is string => typeof x === 'string') : [],
        }))
    : [];

  const ignoredOffers: IgnoredOfferMeta[] = Array.isArray(input.ignoredOffers)
    ? input.ignoredOffers
        .filter((o): o is Record<string, unknown> => !!o && typeof o === 'object')
        .filter((o) => typeof o.folderId === 'string' && typeof o.senderId === 'string')
        .map((o) => ({
          folderId: o.folderId as string,
          senderId: o.senderId as string,
          label: asString(o.label, o.folderId as string),
          ignoredAt: asString(o.ignoredAt, new Date().toISOString()),
        }))
    : [];

  const versionHistory: VersionSeenMeta[] = Array.isArray(input.versionHistory)
    ? input.versionHistory
        .filter((v): v is Record<string, unknown> => !!v && typeof v === 'object')
        .filter((v) => typeof v.version === 'string' && typeof v.firstSeenAt === 'string')
        .map((v) => ({ version: (v.version as string).slice(0, 64), firstSeenAt: v.firstSeenAt as string }))
    : [];

  return {
    schemaVersion: 1,
    createdAt: asString(input.createdAt, defaults.createdAt),
    prefs: {
      deviceName: asString(prefs.deviceName, defaults.prefs.deviceName).slice(0, 64),
      autoStart: prefs.autoStart === true,
      notifications: prefs.notifications !== false,
      versioningDays,
      syncIntervalMinutes,
      hashFirst: prefs.hashFirst !== false,
      conflictThresholdSeconds,
      ntpCheckEnabled: prefs.ntpCheckEnabled !== false,
    },
    engine: { syncPort },
    peers,
    tasks,
    ignoredOffers,
    pairing: {
      lastReport: normalizePairingReport(
        input.pairing && typeof input.pairing === 'object' ? (input.pairing as Record<string, unknown>).lastReport : null,
      ),
    },
    versionHistory,
  };
}

export class StateStore {
  readonly dataDir: string;
  readonly statePath: string;
  private readonly backupPath: string;
  private state: AppState | null = null;
  private writeChain: Promise<void> = Promise.resolve();
  private preserveBackupOnNextSave = false;

  constructor(dataDir: string, private readonly fallbackName: string) {
    this.dataDir = dataDir;
    this.statePath = path.join(dataDir, 'state.json');
    this.backupPath = path.join(dataDir, 'state.backup.json');
  }

  async load(): Promise<{ state: AppState; recoveredFromBackup: boolean; migratedFromVersion: number | null }> {
    await fs.mkdir(this.dataDir, { recursive: true });
    let raw: unknown = null;
    let fromBackup = false;
    let text: string | null = null;
    try {
      text = await fs.readFile(this.statePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (text === null) {
      try {
        const backup = await fs.readFile(this.backupPath, 'utf8');
        text = backup;
        fromBackup = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    if (text === null) {
      this.state = defaultState(this.fallbackName);
      await this.save();
      return { state: this.state, recoveredFromBackup: false, migratedFromVersion: null };
    }
    try {
      raw = JSON.parse(text);
    } catch {
      if (!fromBackup) {
        // Try the last known-good snapshot before reporting corruption.
        try {
          const backup = JSON.parse(await fs.readFile(this.backupPath, 'utf8')) as unknown;
          raw = backup;
          fromBackup = true;
        } catch {
          throw new AppError('STATE_CORRUPT', '本地状态文件损坏且备份不可用，请保留应用数据目录并联系维护者');
        }
      } else {
        throw new AppError('STATE_CORRUPT', '本地状态备份损坏，请保留应用数据目录并联系维护者');
      }
    }
    const sourceVersion = raw && typeof raw === 'object' && typeof (raw as Record<string, unknown>).schemaVersion === 'number'
      ? ((raw as Record<string, unknown>).schemaVersion as number)
      : null;
    const migrated = migrateState(raw, this.fallbackName);
    this.state = migrated;
    if (sourceVersion !== null && sourceVersion < migrated.schemaVersion) {
      const snapshot = path.join(this.dataDir, `state.v${sourceVersion}.backup.json`);
      try {
        await fs.writeFile(snapshot, text, { encoding: 'utf8', mode: 0o600 });
      } catch {
        // A migration snapshot is best-effort; the original backup is kept by save().
      }
    }
    if (fromBackup || (sourceVersion !== null && sourceVersion < migrated.schemaVersion)) {
      this.preserveBackupOnNextSave = fromBackup;
      await this.save();
    }
    return { state: migrated, recoveredFromBackup: fromBackup, migratedFromVersion: sourceVersion };
  }

  get(): AppState {
    if (!this.state) throw new AppError('STATE_NOT_READY', '本地状态尚未加载');
    return this.state;
  }

  async mutate<T>(mutator: (state: AppState) => T | Promise<T>): Promise<T> {
    const state = this.get();
    const result = await mutator(state);
    await this.save();
    return result;
  }

  async save(): Promise<void> {
    const state = this.get();
    const payload = JSON.stringify(state, null, 2);
    this.writeChain = this.writeChain.then(async () => {
      await fs.mkdir(this.dataDir, { recursive: true });
      const tmp = `${this.statePath}.tmp-${process.pid}`;
      await fs.writeFile(tmp, payload, { encoding: 'utf8', mode: 0o600 });
      // Keep the previous complete state as a rollback snapshot. When the main
      // file was just recovered from that snapshot, never overwrite it with the
      // damaged file.
      if (!this.preserveBackupOnNextSave) {
        try {
          await fs.copyFile(this.statePath, this.backupPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
      this.preserveBackupOnNextSave = false;
      await fs.rename(tmp, this.statePath);
    });
    return this.writeChain;
  }
}

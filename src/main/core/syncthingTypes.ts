export interface StDeviceConfig {
  deviceID: string;
  name: string;
  addresses: string[];
  allowedNetworks: string[];
  autoAcceptFolders: boolean;
  compression?: string;
  certName?: string;
  introducer?: boolean;
  skipIntroductionRemovals?: boolean;
  introducedBy?: string;
  paused?: boolean;
  maxSendKbps?: number;
  maxRecvKbps?: number;
  ignoredFolders?: string[];
  maxRequestKiB?: number;
  untrusted?: boolean;
  remoteGUIPort?: number;
  numConnections?: number;
  group?: string;
  [key: string]: unknown;
}

export interface StFolderDeviceRef {
  deviceID: string;
  introducedBy?: string;
  encryptionPassword?: string;
  [key: string]: unknown;
}

export interface StVersioningConfig {
  type: string;
  params: Record<string, string>;
  cleanupIntervalS: number;
  fsPath: string;
  fsType: string;
  [key: string]: unknown;
}

export interface StFolderConfig {
  id: string;
  label: string;
  filesystemType: string;
  path: string;
  type: string;
  devices: StFolderDeviceRef[];
  rescanIntervalS: number;
  fsWatcherEnabled: boolean;
  fsWatcherDelayS: number;
  ignorePerms: boolean;
  autoNormalize?: boolean;
  minDiskFree?: { value: number; unit: string };
  versioning: StVersioningConfig;
  paused: boolean;
  markerName: string;
  maxConflicts?: number;
  syncXattrs?: boolean;
  sendXattrs?: boolean;
  syncOwnership?: boolean;
  sendOwnership?: boolean;
  [key: string]: unknown;
}

export interface StGuiConfig {
  enabled: boolean;
  address: string;
  apikey: string;
  useTLS?: boolean;
  tls?: boolean;
  user?: string;
  password?: string;
  authMode?: string;
  [key: string]: unknown;
}

export interface StOptionsConfig {
  listenAddresses: string[];
  globalAnnounceEnabled: boolean;
  localAnnounceEnabled: boolean;
  relaysEnabled: boolean;
  natEnabled: boolean;
  startBrowser: boolean;
  urAccepted: number;
  crashReportingEnabled: boolean;
  autoUpgradeIntervalH: number;
  stunKeepaliveStartS: number;
  [key: string]: unknown;
}

export interface StConfig {
  version?: number;
  devices: StDeviceConfig[];
  folders: StFolderConfig[];
  gui: StGuiConfig;
  options: StOptionsConfig;
  [key: string]: unknown;
}

export interface StSystemStatus {
  myID: string;
  uptime?: number;
  guiAddressUsed?: string;
  pathSeparator?: string;
  connectionServiceStatus?: Record<string, { error?: string | null; lanAddresses?: string[]; wanAddresses?: string[] }>;
  [key: string]: unknown;
}

export interface StVersionInfo {
  version?: string;
  os?: string;
  arch?: string;
  [key: string]: unknown;
}

export interface StConnectionInfo {
  connected: boolean;
  paused?: boolean;
  address?: string;
  type?: string;
  clientVersion?: string;
  isLocal?: boolean;
  at?: string;
  startedAt?: string;
  inBytesTotal?: number;
  outBytesTotal?: number;
  crypto?: string;
  [key: string]: unknown;
}

export interface StConnections {
  connections: Record<string, StConnectionInfo>;
  total?: { at?: string; inBytesTotal?: number; outBytesTotal?: number };
  [key: string]: unknown;
}

export interface StDbStatus {
  errors?: number;
  pullErrors?: number;
  globalFiles?: number;
  globalDirectories?: number;
  globalBytes?: number;
  globalTotalItems?: number;
  localFiles?: number;
  localDirectories?: number;
  localBytes?: number;
  localTotalItems?: number;
  needFiles?: number;
  needDirectories?: number;
  needDeletes?: number;
  needBytes?: number;
  needTotalItems?: number;
  inSyncFiles?: number;
  inSyncBytes?: number;
  state?: string;
  stateChanged?: string;
  error?: string;
  version?: number;
  sequence?: number;
  remoteSequence?: Record<string, number>;
  ignorePatterns?: boolean;
  watchError?: string;
  [key: string]: unknown;
}

export interface StCompletion {
  completion?: number;
  globalBytes?: number;
  needBytes?: number;
  globalItems?: number;
  needItems?: number;
  needDeletes?: number;
  remoteState?: 'unknown' | 'paused' | 'notSharing' | 'valid' | string;
  sequence?: number;
  [key: string]: unknown;
}

export interface StFolderError {
  errors?: Array<{ path?: string; error?: string }> | string[] | null;
  [key: string]: unknown;
}

export interface StPendingFolder {
  offeredBy?: Record<string, { time?: string; label?: string; receiveEncrypted?: boolean; remoteEncrypted?: boolean }>;
  [key: string]: unknown;
}

export interface StEvent {
  id: number;
  globalID?: number;
  time?: string;
  type: string;
  data?: Record<string, unknown>;
}

export interface StVersionEntry {
  versionTime: string;
  modTime: string;
  size: number;
  [key: string]: unknown;
}

export class SyncthingApiError extends Error {
  readonly status: number;
  readonly detail: string;

  constructor(status: number, detail: string) {
    super(`同步引擎请求失败（${status}）：${detail.slice(0, 300)}`);
    this.name = 'SyncthingApiError';
    this.status = status;
    this.detail = detail;
  }
}

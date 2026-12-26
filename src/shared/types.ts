export type TaskStatus =
  | 'synced'
  | 'syncing'
  | 'scanning'
  | 'paused'
  | 'waiting_peer'
  | 'waiting_accept'
  | 'waiting_network'
  | 'needs_attention'
  | 'error';

export type ActivityDirection = 'in' | 'out' | 'system';
export type ActivityResult = 'success' | 'info' | 'warning' | 'error';

/** Selectable automatic sync check intervals (minutes). */
export const SYNC_INTERVAL_OPTIONS = [1, 3, 5, 10, 15, 30] as const;
export type SyncIntervalMinutes = (typeof SYNC_INTERVAL_OPTIONS)[number];
export const DEFAULT_SYNC_INTERVAL_MINUTES: SyncIntervalMinutes = 5;

/** Per-task conflict/sync mode: bi-directional latest wins, fixed source, or receive-only follower. */
export type TaskSyncMode = 'latest' | 'source' | 'receive';
export const CONFLICT_THRESHOLD_MIN_SECONDS = 0;
export const CONFLICT_THRESHOLD_MAX_SECONDS = 60;
export const DEFAULT_CONFLICT_THRESHOLD_SECONDS = 2;

export interface Prefs {
  deviceName: string;
  autoStart: boolean;
  notifications: boolean;
  versioningDays: number;
  syncIntervalMinutes: number;
  /** Compare SHA-256 before comparing UTC modification times. */
  hashFirst: boolean;
  /** Near-equal UTC modification times (seconds) are treated as a conflict when the old local file was edited after the last confirmed sync. 0 disables the extra guard. */
  conflictThresholdSeconds: number;
  /** Check local clock drift against public NTP servers; only warns, never changes the clock or file times. */
  ntpCheckEnabled: boolean;
}

export type ClockCheckState = 'disabled' | 'checking' | 'ok' | 'notice' | 'warning' | 'unknown';

export interface ClockStatus {
  enabled: boolean;
  state: ClockCheckState;
  statusLabel: string;
  offsetMs: number | null;
  server: string | null;
  checkedAt: string | null;
  message: string;
}

export interface TaskPeerView {
  deviceId: string;
  name: string;
  connected: boolean;
  remoteState: 'valid' | 'paused' | 'notSharing' | 'unknown';
  needItems: number;
  needDeletes: number;
  needBytes: number;
  completion?: number;
  statusLabel: string;
}

export interface ConflictView {
  taskId: string;
  relativePath: string;
  name: string;
  size: number;
  modifiedAt: string | null;
}

export interface TaskView {
  id: string;
  label: string;
  localPath: string;
  archivePath: string;
  paused: boolean;
  createdAt: string;
  sharedWith: string[];
  status: TaskStatus;
  statusLabel: string;
  detail: string;
  progress: number | null;
  needItems: number;
  needBytes: number;
  needDeletes: number;
  localFiles: number;
  localBytes: number;
  globalFiles: number;
  globalBytes: number;
  peers: TaskPeerView[];
  errors: string[];
  conflicts: ConflictView[];
  lastSyncedAt: string | null;
  versioningDays: number;
  syncMode: TaskSyncMode;
  warnings: string[];
  /** Current transfer speed from/to peers while this task is syncing, in bytes per second. */
  downloadBps: number;
  uploadBps: number;
}

export interface PeerInfo {
  deviceId: string;
  name: string;
  tailscaleIp: string;
  syncPort: number;
  pairedAt: string;
  connected: boolean;
  lastSeenAt: string | null;
}

export interface IncomingOffer {
  folderId: string;
  label: string;
  senderId: string;
  senderName: string;
  firstSeenAt: string;
}

export interface IgnoredOffer {
  folderId: string;
  senderId: string;
  label: string;
  ignoredAt: string;
}

export interface ActivityEntry {
  id: string;
  at: string;
  taskId: string | null;
  taskLabel: string | null;
  kind: string;
  direction: ActivityDirection;
  result: ActivityResult;
  message: string;
}

export interface PairingPayload {
  protocol: 'cloudsync-pair-v1';
  deviceId: string;
  name: string;
  tailscaleIp: string;
  syncPort: number;
  appVersion: string;
}

export interface PairingInfo {
  code: string;
  deviceId: string;
  name: string;
  tailscaleIp: string | null;
  syncPort: number;
  ready: boolean;
  reason: string | null;
}

export interface PairingPreview {
  deviceId: string;
  name: string;
  tailscaleIp: string;
  syncPort: number;
  appVersion: string;
  alreadyPaired: boolean;
}

/** Device information exchanged during the one-way host-code pairing handshake. */
export interface PairDeviceInfo {
  deviceId: string;
  name: string;
  tailscaleIp: string;
  syncPort: number;
  appVersion: string;
  platform?: string;
}

export interface PairingLink {
  deviceId: string;
  localName: string;
  localTailscaleIp: string | null;
  peerName: string;
  peerTailscaleIp: string;
  peerSyncPort: number;
  connected: boolean;
  pairedAt: string;
  lastSeenAt: string | null;
}

export interface PairingReportEndpoint {
  name: string;
  deviceId: string | null;
  tailscaleIp: string | null;
  syncPort: number | null;
  appVersion: string | null;
  platform: string | null;
}

export interface PairingErrorReport {
  at: string;
  role: 'host' | 'guest' | 'system';
  stage: string;
  code: string;
  summary: string;
  detail: string;
  hints: string[];
  local: PairingReportEndpoint;
  remote: PairingReportEndpoint | null;
  context: Record<string, string | number | boolean | null>;
}

export interface PairingView {
  phase: 'idle' | 'host_ready' | 'linking' | 'connected' | 'paired_offline' | 'error';
  statusLabel: string;
  serverReady: boolean;
  serverPort: number | null;
  serverError: string | null;
  hostCode: string | null;
  hostCodeExpiresAt: string | null;
  links: PairingLink[];
  report: PairingErrorReport | null;
}

export interface PairingActionResult {
  ok: boolean;
  dashboard: Dashboard;
  message: string;
}

export interface FolderCandidate {
  path: string;
  name: string;
  suggestedLabel: string;
  valid: boolean;
  errors: string[];
  warnings: string[];
  fileCount: number;
  totalBytes: number;
  archivePath: string;
}

export interface AcceptSuggestion {
  mode: 'parent' | 'direct';
  selectedPath: string;
  targetPath: string;
  reason: string;
}

export interface AcceptPreview {
  folderId: string;
  label: string;
  senderId: string;
  senderName: string;
  targetPath: string;
  archivePath: string;
  valid: boolean;
  errors: string[];
  warnings: string[];
  suggestion: AcceptSuggestion | null;
}

export interface VersionEntry {
  versionTime: string;
  modTime: string;
  size: number;
}

export interface VersionFile {
  path: string;
  versions: VersionEntry[];
}

export interface VersionList {
  taskId: string;
  archivePath: string;
  files: VersionFile[];
}

export interface VersionHistoryEntry {
  version: string;
  releaseDate: string;
  title: string;
  changes: string[];
  /** First time this app version ran on this computer; null for versions upgraded before tracking existed. */
  firstSeenAt: string | null;
  current: boolean;
}

export interface Dashboard {
  appVersion: string;
  versionHistory: VersionHistoryEntry[];
  engineVersion: string | null;
  dataDir: string;
  platform: 'win32' | 'darwin' | 'other';
  device: {
    id: string | null;
    name: string;
    tailscaleIp: string | null;
    syncPort: number;
    ready: boolean;
    statusLabel: string;
    error: string | null;
  };
  engine: {
    running: boolean;
    port: number | null;
    mode: 'tailscale' | 'loopback' | 'stopped';
  };
  prefs: Prefs;
  clock: ClockStatus;
  tasks: TaskView[];
  incoming: IncomingOffer[];
  ignored: IgnoredOffer[];
  conflicts: ConflictView[];
  peers: PeerInfo[];
  pairing: PairingView;
  activity: ActivityEntry[];
  tailscale: {
    available: boolean;
    ip: string | null;
    message: string;
  };
  updatedAt: string;
}

export interface ActivityQuery {
  taskId?: string | null;
  direction?: ActivityDirection | 'all';
  limit?: number;
}

export interface AddFolderInput {
  path: string;
  label: string;
  peerIds: string[];
  acknowledgeWarnings: boolean;
}

export interface AcceptOfferInput {
  folderId: string;
  senderId: string;
  mode: 'parent' | 'direct';
  selectedPath: string;
  acknowledge: boolean;
}

export interface UpdateTaskInput {
  label?: string;
  peerIds?: string[];
  syncMode?: TaskSyncMode;
}

export interface UpdatePrefsInput {
  deviceName?: string;
  autoStart?: boolean;
  notifications?: boolean;
  versioningDays?: number;
  syncIntervalMinutes?: number;
  hashFirst?: boolean;
  conflictThresholdSeconds?: number;
  ntpCheckEnabled?: boolean;
}

export interface CloudSyncApi {
  getDashboard(): Promise<Dashboard>;
  refresh(): Promise<Dashboard>;
  onDashboard(callback: (dashboard: Dashboard) => void): () => void;
  generateHostCode(): Promise<PairingActionResult>;
  redeemHostCode(code: string): Promise<PairingActionResult>;
  cancelHostCode(): Promise<Dashboard>;
  clearPairingReport(): Promise<Dashboard>;
  copyHostCode(expected: string): Promise<void>;
  copyText(text: string): Promise<void>;
  removePeer(deviceId: string): Promise<Dashboard>;
  chooseFolders(): Promise<string[]>;
  preflightFolders(paths: string[]): Promise<FolderCandidate[]>;
  addFolder(input: AddFolderInput): Promise<Dashboard>;
  previewAccept(folderId: string, senderId: string, mode: 'parent' | 'direct', selectedPath: string): Promise<AcceptPreview>;
  chooseAcceptDirectory(mode: 'parent' | 'direct'): Promise<string | null>;
  acceptOffer(input: AcceptOfferInput): Promise<Dashboard>;
  rejectOffer(folderId: string, senderId: string): Promise<Dashboard>;
  restoreIgnored(): Promise<Dashboard>;
  setTaskPaused(taskId: string, paused: boolean): Promise<Dashboard>;
  rescanTask(taskId: string): Promise<Dashboard>;
  openTaskFolder(taskId: string): Promise<void>;
  updateTask(taskId: string, input: UpdateTaskInput): Promise<Dashboard>;
  removeTask(taskId: string): Promise<Dashboard>;
  listVersions(taskId: string): Promise<VersionList>;
  saveVersionCopy(taskId: string, relativePath: string, versionTime: string): Promise<string | null>;
  restoreVersion(taskId: string, relativePath: string, versionTime: string): Promise<Dashboard>;
  getActivity(query?: ActivityQuery): Promise<ActivityEntry[]>;
  updatePrefs(input: UpdatePrefsInput): Promise<Dashboard>;
  checkClock(): Promise<Dashboard>;
  exportDiagnostics(): Promise<string | null>;
  retryEngine(): Promise<Dashboard>;
  quitApp(): Promise<void>;
}

export interface ApiErrorShape {
  code: string;
  message: string;
}

export type ApiResult<T> = { ok: true; data: T } | { ok: false; error: ApiErrorShape };

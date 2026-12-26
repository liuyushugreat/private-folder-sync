<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type {
  ActivityDirection,
  ActivityEntry,
  ClockCheckState,
  ConflictView,
  Dashboard,
  FolderCandidate,
  IncomingOffer,
  TaskSyncMode,
  TaskView,
  VersionEntry,
  VersionFile,
  VersionList,
} from '../shared/types';
import {
  CONFLICT_THRESHOLD_MAX_SECONDS,
  CONFLICT_THRESHOLD_MIN_SECONDS,
  SYNC_INTERVAL_OPTIONS,
} from '../shared/types';
import Icon from './components/Icon.vue';
import PairingPanel from './components/PairingPanel.vue';
import AddFolderModal from './components/AddFolderModal.vue';
import AcceptModal from './components/AcceptModal.vue';
import TaskDetailModal from './components/TaskDetailModal.vue';
import ConfirmModal from './components/ConfirmModal.vue';
import { copyText, errorMessage, formatBytes, formatFull, formatTime, shortFolderId, statusTone } from './utils';

type Tab = 'tasks' | 'incoming' | 'recovery' | 'activity' | 'settings';

type ModalState =
  | { type: 'add'; candidates: FolderCandidate[] }
  | { type: 'accept'; offer: IncomingOffer }
  | { type: 'detail'; taskId: string };

interface ConfirmState {
  title: string;
  message: string;
  confirmLabel: string;
  danger: boolean;
  details: string[];
}

const dashboard = ref<Dashboard | null>(null);
const loading = ref(true);
const fatalError = ref('');
const activeTab = ref<Tab>('tasks');
const modal = ref<ModalState | null>(null);
const confirmState = ref<ConfirmState | null>(null);
const confirmBusy = ref(false);
let confirmAction: (() => Promise<void>) | null = null;
const toast = ref<{ message: string; kind: 'success' | 'error' } | null>(null);
let toastTimer: ReturnType<typeof setTimeout> | null = null;
const actionBusy = ref<string | null>(null);
const workingMessage = ref('');
let unsubscribe: (() => void) | null = null;

// Recovery / history state
const recoveryTaskId = ref('');
const versions = ref<VersionList | null>(null);
const versionsLoading = ref(false);
const versionsError = ref('');

// Activity state
const activity = ref<ActivityEntry[]>([]);
const activityLoading = ref(false);
const activityTaskId = ref<string>('all');
const activityDirection = ref<ActivityDirection | 'all'>('all');
let activityTimer: ReturnType<typeof setTimeout> | null = null;

// Settings state
const deviceName = ref('');
const versioningDays = ref(30);
const syncIntervalMinutes = ref<number>(5);
const conflictThresholdSeconds = ref(2);
const checkingClock = ref(false);

const TABS: Array<{ id: Tab; label: string; icon: string }> = [
  { id: 'tasks', label: '同步任务', icon: 'folder' },
  { id: 'incoming', label: '收到的共享', icon: 'inbox' },
  { id: 'recovery', label: '冲突与恢复', icon: 'history' },
  { id: 'activity', label: '活动记录', icon: 'clock' },
  { id: 'settings', label: '设置', icon: 'settings' },
];

const peerMap = computed(() => new Map((dashboard.value?.peers ?? []).map((p) => [p.deviceId, p])));
const connectedPeers = computed(() => (dashboard.value?.peers ?? []).filter((p) => p.connected));
const includedWarningsCount = computed(() => (dashboard.value?.tasks ?? []).filter((t) => t.warnings.length > 0).length);
const recoveryTask = computed(() => dashboard.value?.tasks.find((t) => t.id === recoveryTaskId.value) ?? null);
const recoveryTasks = computed(() => dashboard.value?.tasks ?? []);
const conflictsByTask = computed(() => {
  const map = new Map<string, ConflictView[]>();
  for (const conflict of dashboard.value?.conflicts ?? []) {
    const list = map.get(conflict.taskId) ?? [];
    list.push(conflict);
    map.set(conflict.taskId, list);
  }
  return [...map.entries()].map(([taskId, list]) => ({
    taskId,
    label: dashboard.value?.tasks.find((t) => t.id === taskId)?.label ?? '同步任务',
    conflicts: list,
  }));
});

const pageTitle = computed(() => {
  switch (activeTab.value) {
    case 'tasks': return '我的同步文件夹';
    case 'incoming': return '收到的共享';
    case 'recovery': return '冲突与恢复';
    case 'activity': return '活动记录';
    case 'settings': return '设置与设备';
  }
  return '';
});

const pageSubtitle = computed(() => {
  switch (activeTab.value) {
    case 'tasks': return '每个目录独立同步；两台电脑同时在线时自动双向补齐改动。';
    case 'incoming': return '只显示来自已配对设备的邀请。接受前不会写入任何文件。';
    case 'recovery': return '冲突副本不会被自动删除；历史版本默认最长保留 30 天。';
    case 'activity': return '记录配对、共享、收到更新、错误与恢复操作，升级后仍会保留。';
    case 'settings': return '升级只替换程序文件，设备身份、任务、历史版本和活动记录都会保留。';
  }
  return '';
});

function tabBadge(tab: Tab): number {
  if (!dashboard.value) return 0;
  if (tab === 'incoming') return dashboard.value.incoming.length;
  if (tab === 'recovery') return dashboard.value.conflicts.length;
  return 0;
}

function notify(message: string, kind: 'success' | 'error' = 'success'): void {
  toast.value = { message, kind };
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.value = null; }, kind === 'error' ? 5200 : 3200);
}

function setDashboard(next: Dashboard): void {
  dashboard.value = next;
  fatalError.value = '';
}

async function loadDashboard(): Promise<void> {
  try {
    setDashboard(await window.cloudSync.getDashboard());
  } catch (error) {
    fatalError.value = errorMessage(error);
  } finally {
    loading.value = false;
  }
}

async function manualRefresh(): Promise<void> {
  if (actionBusy.value === 'refresh') return;
  actionBusy.value = 'refresh';
  try {
    setDashboard(await window.cloudSync.refresh());
  } catch (error) {
    notify(errorMessage(error), 'error');
  } finally {
    actionBusy.value = null;
  }
}

function scheduleActivityLoad(): void {
  if (activityTimer) clearTimeout(activityTimer);
  activityTimer = setTimeout(() => { void loadActivity(); }, 250);
}

async function loadActivity(): Promise<void> {
  activityLoading.value = true;
  try {
    activity.value = await window.cloudSync.getActivity({
      taskId: activityTaskId.value === 'all' ? null : activityTaskId.value,
      direction: activityDirection.value,
      limit: 300,
    });
  } catch (error) {
    notify(errorMessage(error), 'error');
  } finally {
    activityLoading.value = false;
  }
}

async function loadVersions(): Promise<void> {
  versionsError.value = '';
  if (!recoveryTaskId.value) {
    versions.value = null;
    return;
  }
  versionsLoading.value = true;
  try {
    versions.value = await window.cloudSync.listVersions(recoveryTaskId.value);
  } catch (error) {
    versions.value = null;
    versionsError.value = errorMessage(error);
  } finally {
    versionsLoading.value = false;
  }
}

function syncSettingsFields(): void {
  if (!dashboard.value) return;
  deviceName.value = dashboard.value.prefs.deviceName;
  versioningDays.value = dashboard.value.prefs.versioningDays;
  syncIntervalMinutes.value = dashboard.value.prefs.syncIntervalMinutes;
  conflictThresholdSeconds.value = dashboard.value.prefs.conflictThresholdSeconds;
}

function taskSyncModeLabel(mode: TaskSyncMode): string {
  if (mode === 'source') return '固定本机为主 · 只发送';
  if (mode === 'receive') return '仅接收 · 从机';
  return '双向 · 最新修改优先';
}

function clockTone(state: ClockCheckState): string {
  if (state === 'warning') return 'callout-error';
  if (state === 'notice' || state === 'unknown') return 'callout-warn';
  if (state === 'ok') return 'callout-info';
  return 'callout-info';
}

function openPair(): void {
  activeTab.value = 'tasks';
  void nextTick(() => {
    document.getElementById('pairing-panel')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
}

async function openAdd(): Promise<void> {
  if (!dashboard.value) return;
  if (!dashboard.value.engine.running || dashboard.value.device.error) {
    notify('同步引擎尚未就绪，请先处理顶部提示。', 'error');
    return;
  }
  try {
    const paths = await window.cloudSync.chooseFolders();
    if (!paths.length) return;
    workingMessage.value = `正在检查 ${paths.length} 个文件夹…`;
    const candidates = await window.cloudSync.preflightFolders(paths);
    modal.value = { type: 'add', candidates };
  } catch (error) {
    notify(errorMessage(error), 'error');
  } finally {
    workingMessage.value = '';
  }
}

function openAccept(offer: IncomingOffer): void {
  modal.value = { type: 'accept', offer };
}

function openDetail(taskId: string): void {
  modal.value = { type: 'detail', taskId };
}

function openRecovery(taskId?: string): void {
  activeTab.value = 'recovery';
  if (taskId) recoveryTaskId.value = taskId;
  void loadVersions();
}

async function taskAction(task: TaskView, action: 'pause' | 'resume' | 'rescan' | 'open'): Promise<void> {
  actionBusy.value = `${task.id}:${action}`;
  try {
    if (action === 'open') {
      await window.cloudSync.openTaskFolder(task.id);
    } else if (action === 'rescan') {
      setDashboard(await window.cloudSync.rescanTask(task.id));
      notify('已请求重新扫描本地变化');
    } else {
      const paused = action === 'pause';
      setDashboard(await window.cloudSync.setTaskPaused(task.id, paused));
      notify(paused ? `已暂停「${task.label}」` : `已恢复「${task.label}」`);
    }
  } catch (error) {
    notify(errorMessage(error), 'error');
  } finally {
    actionBusy.value = null;
  }
}

async function rejectOffer(offer: IncomingOffer): Promise<void> {
  actionBusy.value = `offer:${offer.folderId}`;
  try {
    setDashboard(await window.cloudSync.rejectOffer(offer.folderId, offer.senderId));
    notify('已拒绝共享邀请，不会写入任何文件');
  } catch (error) {
    notify(errorMessage(error), 'error');
  } finally {
    actionBusy.value = null;
  }
}

async function restoreIgnored(): Promise<void> {
  try {
    setDashboard(await window.cloudSync.restoreIgnored());
    notify('已恢复显示之前拒绝的邀请');
  } catch (error) {
    notify(errorMessage(error), 'error');
  }
}

async function saveVersionCopy(taskId: string, file: VersionFile, version: VersionEntry): Promise<void> {
  try {
    const saved = await window.cloudSync.saveVersionCopy(taskId, file.path, version.versionTime);
    if (saved) notify(`副本已保存到同步目录之外：${saved}`);
  } catch (error) {
    notify(errorMessage(error), 'error');
  }
}

function askRestoreVersion(taskId: string, file: VersionFile, version: VersionEntry): void {
  askConfirm({
    title: '恢复历史版本',
    message: `将把「${file.path}」恢复到 ${formatFull(version.versionTime)} 的版本（${formatBytes(version.size)}）。`,
    confirmLabel: '确认恢复此版本',
    danger: false,
    details: [
      '恢复后，该内容会成为新的本地版本并自动同步到其他设备。',
      '其他设备上被替换的版本会按各自的保留策略归档。',
      '建议先使用「另存副本」保留当前内容，再执行恢复。',
    ],
  }, async () => {
    setDashboard(await window.cloudSync.restoreVersion(taskId, file.path, version.versionTime));
    notify('已恢复历史版本，正在同步到其他设备', 'success');
    await loadVersions();
  });
}

function askConfirm(config: ConfirmState, action: () => Promise<void>): void {
  confirmState.value = config;
  confirmAction = action;
}

async function runConfirm(): Promise<void> {
  if (!confirmAction) return;
  confirmBusy.value = true;
  try {
    await confirmAction();
    confirmState.value = null;
    confirmAction = null;
  } catch (error) {
    notify(errorMessage(error), 'error');
  } finally {
    confirmBusy.value = false;
  }
}

function askRemovePeer(deviceId: string, name: string): void {
  askConfirm({
    title: `取消与「${name}」的配对？`,
    message: '将撤销此设备的共享授权并断开连接，但不会删除任何一端的文件或历史版本。',
    confirmLabel: '确认取消配对',
    danger: true,
    details: [
      '这台设备会从所有任务的共享列表中移除。',
      '两端现有文件和历史版本保持不变。',
      '以后可以重新粘贴配对信息再次配对。',
    ],
  }, async () => {
    setDashboard(await window.cloudSync.removePeer(deviceId));
    notify(`已取消与「${name}」的配对`);
  });
}

async function saveDeviceName(): Promise<void> {
  const name = deviceName.value.trim();
  if (!name) { notify('设备名称不能为空', 'error'); return; }
  try {
    setDashboard(await window.cloudSync.updatePrefs({ deviceName: name }));
    notify('设备名称已更新');
  } catch (error) { notify(errorMessage(error), 'error'); }
}

async function togglePref(key: 'autoStart' | 'notifications' | 'hashFirst' | 'ntpCheckEnabled'): Promise<void> {
  if (!dashboard.value) return;
  try {
    setDashboard(await window.cloudSync.updatePrefs({ [key]: !dashboard.value.prefs[key] }));
    if (key === 'autoStart') notify(dashboard.value?.prefs.autoStart ? '已开启登录时自动启动' : '已关闭登录时自动启动');
    else if (key === 'hashFirst') notify(dashboard.value?.prefs.hashFirst ? '已开启哈希优先校验' : '已关闭哈希优先校验');
    else if (key === 'ntpCheckEnabled') notify(dashboard.value?.prefs.ntpCheckEnabled ? '已开启时钟偏差检查（仅告警）' : '已关闭时钟偏差检查');
  } catch (error) { notify(errorMessage(error), 'error'); }
}

async function saveConflictThreshold(): Promise<void> {
  const seconds = Number(conflictThresholdSeconds.value);
  if (!Number.isInteger(seconds)
    || seconds < CONFLICT_THRESHOLD_MIN_SECONDS
    || seconds > CONFLICT_THRESHOLD_MAX_SECONDS) {
    notify(`近似时间冲突阈值应在 ${CONFLICT_THRESHOLD_MIN_SECONDS} 到 ${CONFLICT_THRESHOLD_MAX_SECONDS} 秒之间`, 'error');
    return;
  }
  try {
    setDashboard(await window.cloudSync.updatePrefs({ conflictThresholdSeconds: seconds }));
    notify(seconds > 0 ? `近似时间冲突阈值已设为 ${seconds} 秒` : '已停用额外近似时间冲突保护');
  } catch (error) {
    notify(errorMessage(error), 'error');
    syncSettingsFields();
  }
}

async function checkClockNow(): Promise<void> {
  checkingClock.value = true;
  try {
    setDashboard(await window.cloudSync.checkClock());
    const clock = dashboard.value?.clock;
    if (clock && (clock.state === 'warning' || clock.state === 'notice')) notify(clock.message, 'error');
    else notify(clock?.state === 'ok' ? '本机时钟偏差正常' : '已完成时钟检查');
  } catch (error) {
    notify(errorMessage(error), 'error');
  } finally {
    checkingClock.value = false;
  }
}

async function saveVersioningDays(): Promise<void> {
  const days = Number(versioningDays.value);
  if (!Number.isInteger(days) || days < 1 || days > 3650) { notify('历史版本保留天数应在 1 到 3650 天之间', 'error'); return; }
  try {
    setDashboard(await window.cloudSync.updatePrefs({ versioningDays: days }));
    notify('默认历史版本保留天数已更新，新添加的任务生效');
  } catch (error) { notify(errorMessage(error), 'error'); }
}

function onSyncIntervalChange(event: Event): void {
  const target = event.target as HTMLSelectElement | null;
  syncIntervalMinutes.value = Number(target?.value ?? 5);
  void saveSyncInterval();
}

async function saveSyncInterval(): Promise<void> {
  if (!dashboard.value) return;
  const minutes = Number(syncIntervalMinutes.value);
  try {
    setDashboard(await window.cloudSync.updatePrefs({ syncIntervalMinutes: minutes }));
    notify(`自动同步检查间隔已设为每 ${minutes} 分钟`, 'success');
  } catch (error) {
    notify(errorMessage(error), 'error');
    syncSettingsFields();
  }
}

async function exportDiagnostics(): Promise<void> {
  try {
    const saved = await window.cloudSync.exportDiagnostics();
    if (saved) notify(`脱敏诊断信息已导出：${saved}`);
  } catch (error) { notify(errorMessage(error), 'error'); }
}

async function retryEngine(): Promise<void> {
  actionBusy.value = 'engine';
  try {
    setDashboard(await window.cloudSync.retryEngine());
    notify('已重新尝试启动同步引擎');
  } catch (error) { notify(errorMessage(error), 'error'); } finally { actionBusy.value = null; }
}

function askQuit(): void {
  askConfirm({
    title: '完全退出私有同步？',
    message: '退出后本机将停止同步；再次打开程序或登录系统后会自动恢复任务。',
    confirmLabel: '完全退出',
    danger: true,
    details: ['关闭主窗口不会停止同步；只有这里或托盘菜单中的「完全退出」才会停止同步引擎。'],
  }, async () => { await window.cloudSync.quitApp(); });
}

async function copyValue(value: string, label: string): Promise<void> {
  if (await copyText(value)) notify(`${label}已复制`);
  else notify('复制失败，请手动选中复制', 'error');
}

function taskForModal(): TaskView | null {
  const current = modal.value;
  if (current?.type !== 'detail' || !dashboard.value) return null;
  return dashboard.value.tasks.find((t) => t.id === current.taskId) ?? null;
}

function directionLabel(direction: ActivityDirection): string {
  return direction === 'in' ? '接收' : direction === 'out' ? '发出' : '系统';
}

function activityIcon(entry: ActivityEntry): string {
  if (entry.direction === 'in') return 'arrowDown';
  if (entry.direction === 'out') return 'arrowUp';
  return entry.result === 'error' ? 'alert' : 'settings';
}

watch(activeTab, (tab) => {
  if (tab === 'recovery') {
    if (!recoveryTaskId.value || !dashboard.value?.tasks.some((t) => t.id === recoveryTaskId.value)) {
      recoveryTaskId.value = dashboard.value?.tasks[0]?.id ?? '';
    }
    void loadVersions();
  } else if (tab === 'activity') {
    void loadActivity();
  } else if (tab === 'settings') {
    syncSettingsFields();
  }
});

watch(recoveryTaskId, () => {
  if (activeTab.value === 'recovery') void loadVersions();
});

watch(activityTaskId, () => { if (activeTab.value === 'activity') void loadActivity(); });
watch(activityDirection, () => { if (activeTab.value === 'activity') void loadActivity(); });

watch(() => dashboard.value?.tasks.map((t) => t.id).join(','), () => {
  const tasks = dashboard.value?.tasks ?? [];
  if (recoveryTaskId.value && !tasks.some((t) => t.id === recoveryTaskId.value)) {
    recoveryTaskId.value = tasks[0]?.id ?? '';
  }
  const current = modal.value;
  if (current?.type === 'detail' && !tasks.some((t) => t.id === current.taskId)) modal.value = null;
});

watch(() => dashboard.value?.updatedAt, () => {
  if (activeTab.value === 'activity') scheduleActivityLoad();
});

watch(() => dashboard.value?.prefs.deviceName, (value) => {
  if (value && activeTab.value !== 'settings') deviceName.value = value;
});

onMounted(async () => {
  unsubscribe = window.cloudSync.onDashboard((next) => {
    if (next) {
      const wasFatal = !!fatalError.value;
      setDashboard(next);
      loading.value = false;
      if (wasFatal) notify('程序已恢复连接');
    }
  });
  await loadDashboard();
  syncSettingsFields();
});

onBeforeUnmount(() => {
  unsubscribe?.();
  if (toastTimer) clearTimeout(toastTimer);
  if (activityTimer) clearTimeout(activityTimer);
});
</script>

<template>
  <div v-if="loading && !dashboard" class="center-screen">
    <div class="loading-card"><span class="spinner spinner-lg"></span><strong>正在启动私有同步…</strong><span>检查 Tailscale 并连接本机同步引擎</span></div>
  </div>

  <div v-else-if="fatalError && !dashboard" class="center-screen">
    <div class="fatal-card">
      <span class="fatal-icon"><Icon name="alert" :size="28" /></span>
      <h1>私有同步无法启动</h1>
      <p>{{ fatalError }}</p>
      <p class="muted small">请保留应用数据目录中的使用记录与引擎配置，不要删除它们。修复问题后点击重试。</p>
      <div class="row gap-sm center">
        <button class="btn btn-primary" type="button" @click="loadDashboard"><Icon name="rotate" :size="16" />重试</button>
        <button class="btn btn-secondary" type="button" @click="askQuit">退出程序</button>
      </div>
    </div>
  </div>

  <div v-else-if="dashboard" class="app-shell">
    <header class="topbar">
      <div class="brand">
        <span class="brand-mark" aria-hidden="true">
          <svg viewBox="0 0 40 40" width="38" height="38">
            <defs>
              <linearGradient id="brandGradient" x1="0" y1="0" x2="1" y2="1">
                <stop offset="0%" stop-color="#2563eb" />
                <stop offset="100%" stop-color="#0d9488" />
              </linearGradient>
            </defs>
            <rect width="40" height="40" rx="12" fill="url(#brandGradient)" />
            <path d="M11 16.5c2.2-4.2 6.2-6.5 10.7-6.5 4.3 0 7.8 2.1 9.8 5.7" fill="none" stroke="#fff" stroke-width="2.6" stroke-linecap="round" />
            <path d="M31 9.5v6.2h-6.2" fill="none" stroke="#fff" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" />
            <path d="M29 23.5c-2.2 4.2-6.2 6.5-10.7 6.5-4.3 0-7.8-2.1-9.8-5.7" fill="none" stroke="#fff" stroke-width="2.6" stroke-linecap="round" />
            <path d="M9 30.5v-6.2h6.2" fill="none" stroke="#fff" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
        </span>
        <div class="brand-text"><strong>私有同步</strong><span>CloudSync</span></div>
        <span class="version-badge" data-testid="app-version-badge" :title="`当前运行版本 v${dashboard.appVersion}`">v{{ dashboard.appVersion }}</span>
      </div>

      <div class="header-device">
        <span class="device-pill" :title="dashboard.device.id || ''">
          <Icon name="device" :size="15" />
          <span class="device-name">{{ dashboard.device.name }}</span>
          <span v-if="dashboard.device.tailscaleIp" class="mono device-ip">{{ dashboard.device.tailscaleIp }}</span>
          <span class="presence-dot" :class="dashboard.device.ready && dashboard.engine.running ? 'online' : 'warn'"></span>
        </span>
        <template v-if="connectedPeers.length">
          <span class="connector">⇄</span>
          <span v-for="peer in connectedPeers.slice(0, 2)" :key="peer.deviceId" class="device-pill peer-pill">
            <span class="presence-dot online"></span>{{ peer.name }}
          </span>
        </template>
        <span v-else-if="dashboard.peers.length === 0" class="device-pill muted-pill"><Icon name="users" :size="14" />尚未配对设备</span>
        <span v-else class="device-pill muted-pill"><Icon name="wifiOff" :size="14" />对方设备离线</span>
      </div>

      <div class="header-actions">
        <button class="icon-btn" type="button" title="刷新状态" aria-label="刷新状态" :disabled="actionBusy === 'refresh'" @click="manualRefresh">
          <Icon name="refresh" :size="18" :class="{ spin: actionBusy === 'refresh' }" />
        </button>
        <button class="btn btn-secondary" type="button" @click="openPair"><Icon name="users" :size="16" />配对设备</button>
        <button class="btn btn-primary" type="button" :disabled="!dashboard.engine.running" @click="openAdd"><Icon name="plus" :size="16" />添加文件夹</button>
      </div>
    </header>

    <div v-if="dashboard.device.error" class="banner banner-error">
      <Icon name="alert" :size="18" />
      <div class="banner-text"><strong>同步引擎需要处理</strong><span>{{ dashboard.device.error }}</span></div>
      <button class="btn btn-sm btn-secondary" type="button" :disabled="actionBusy === 'engine'" @click="retryEngine"><Icon name="rotate" :size="14" />重试引擎</button>
    </div>
    <div v-else-if="!dashboard.tailscale.available" class="banner banner-warn">
      <Icon name="wifiOff" :size="18" />
      <div class="banner-text"><strong>等待 Tailscale 联网</strong><span>{{ dashboard.tailscale.message }} 当前只在本机回环监听，不会回退到普通局域网或公网；Tailscale 恢复后自动继续同步。</span></div>
    </div>

    <main class="main-content">
      <section class="page-heading">
        <div>
          <h1>{{ pageTitle }}</h1>
          <p>{{ pageSubtitle }}</p>
        </div>
        <div class="heading-meta">
          <span class="meta-chip"><Icon name="shield" :size="14" />仅使用 Tailscale</span>
          <span class="meta-chip"><Icon name="lock" :size="14" />本机保存</span>
        </div>
      </section>

      <nav class="tabs" aria-label="功能导航">
        <button
          v-for="tab in TABS"
          :key="tab.id"
          class="tab"
          :class="{ active: activeTab === tab.id }"
          type="button"
          @click="activeTab = tab.id"
        >
          <Icon :name="tab.icon" :size="16" />
          <span>{{ tab.label }}</span>
          <span v-if="tabBadge(tab.id) > 0" class="tab-badge" :class="{ warn: tab.id === 'recovery' }">{{ tabBadge(tab.id) }}</span>
        </button>
      </nav>

      <!-- 同步任务 -->
      <section v-if="activeTab === 'tasks'" class="tab-panel">
        <PairingPanel :dashboard="dashboard" @updated="setDashboard" @notify="notify" />

        <div v-if="dashboard.tasks.length === 0" class="onboarding-card">
          <div class="onboarding-copy">
            <span class="eyebrow">开始使用</span>
            <h2>把两台电脑的文件夹连起来</h2>
            <p>不需要云盘，不需要公网 IP。Windows 与 Mac 都登录同一个 Tailscale 网络后，在这里选目录、配对一次，之后正常编辑文件即可。</p>
            <div class="row gap-sm wrap">
              <button class="btn btn-primary" type="button" @click="openPair"><Icon name="users" :size="16" />配对设备</button>
              <button class="btn btn-secondary" type="button" :disabled="!dashboard.engine.running" @click="openAdd"><Icon name="plus" :size="16" />添加第一个文件夹</button>
            </div>
          </div>
          <ol class="steps">
            <li><span class="step-num">1</span><div><strong>主机生成识别码，另一台输入</strong><p>在任意一台电脑生成主机识别码，另一台电脑输入后会自动配对；成功后上方模块会显示两台电脑的名称和 IP。</p></div></li>
            <li><span class="step-num">2</span><div><strong>选择要同步的文件夹</strong><p>可以一次选择多个目录。程序会先做安全检查，再共享给已配对设备。</p></div></li>
            <li><span class="step-num">3</span><div><strong>另一台选择保存位置</strong><p>对方在「收到的共享」里接受，只接受空目录或新建目录；随后自动同步所有子文件夹。</p></div></li>
          </ol>
        </div>

        <div v-else class="task-list">
          <article v-for="task in dashboard.tasks" :key="task.id" class="task-card" :class="`task-${task.status}`">
            <div class="task-top">
              <div class="task-title-wrap">
                <span class="folder-tile" :class="`tile-${statusTone(task.status)}`"><Icon name="folder" :size="23" /></span>
                <div class="task-title-text">
                  <div class="row gap-xs wrap">
                    <h2>{{ task.label }}</h2>
                    <span v-if="task.syncMode !== 'latest'" class="chip chip-warn" data-testid="task-mode-chip">{{ taskSyncModeLabel(task.syncMode) }}</span>
                  </div>
                  <button class="path-link mono" type="button" :title="`打开 ${task.localPath}`" @click="taskAction(task, 'open')">{{ task.localPath }}</button>
                </div>
              </div>
              <div class="task-top-right">
                <span class="status-pill" :class="`tone-${statusTone(task.status)}`">
                  <span class="status-dot"></span>{{ task.statusLabel }}
                  <template v-if="task.status === 'syncing' && task.progress !== null"> · {{ task.progress }}%</template>
                </span>
                <button class="icon-btn" type="button" title="任务详情、共享与历史版本" aria-label="任务详情" @click="openDetail(task.id)"><Icon name="more" :size="20" /></button>
              </div>
            </div>

            <div v-if="task.status === 'syncing' || task.status === 'scanning'" class="progress-wrap">
              <div class="progress-track"><div class="progress-fill" :class="{ indeterminate: task.progress === null }" :style="task.progress !== null ? { width: `${task.progress}%` } : undefined"></div></div>
            </div>

            <p class="task-detail">{{ task.detail }}</p>

            <div class="task-meta-row">
              <div class="peer-dots">
                <template v-if="task.peers.length">
                  <span v-for="peer in task.peers" :key="peer.deviceId" class="peer-mini" :title="`${peer.name} · ${peer.statusLabel}`">
                    <span class="presence-dot" :class="peer.connected ? (peer.remoteState === 'valid' ? 'online' : 'warn') : 'offline'"></span>
                    <span>{{ peer.name }}</span>
                    <small>{{ peer.statusLabel }}</small>
                  </span>
                </template>
                <span v-else class="peer-mini muted"><Icon name="users" :size="14" />尚未共享</span>
              </div>
              <div class="task-stats">
                <span v-if="task.downloadBps > 0" class="stat speed-stat" data-testid="download-speed" title="当前下载速率">↓ {{ formatBytes(task.downloadBps) }}/s</span>
                <span v-if="task.uploadBps > 0" class="stat speed-stat" data-testid="upload-speed" title="当前上传速率">↑ {{ formatBytes(task.uploadBps) }}/s</span>
                <span v-if="task.needBytes > 0" class="stat size-stat" data-testid="need-size" :title="`需要更新传输的文件预估大小：约 ${formatBytes(task.needBytes)}`">待传约 {{ formatBytes(task.needBytes) }}</span>
                <span v-if="task.needItems > 0" class="stat strong">{{ task.needItems }} 个待传</span>
                <span v-else class="stat">0 个待传</span>
                <span class="stat">{{ task.errors.length }} 个失败</span>
                <span class="stat">{{ task.localFiles.toLocaleString() }} 个本地文件</span>
                <span v-if="task.lastSyncedAt" class="stat muted-stat" :title="formatFull(task.lastSyncedAt)">最近确认 {{ formatTime(task.lastSyncedAt) }}</span>
              </div>
            </div>

            <div v-if="task.errors.length" class="task-errors">
              <Icon name="alert" :size="16" />
              <div>
                <strong>需要处理：</strong><span>{{ task.errors[0] }}</span>
                <small v-if="task.errors.length > 1">另有 {{ task.errors.length - 1 }} 条错误，请打开任务详情查看。</small>
              </div>
            </div>
            <div v-if="task.conflicts.length" class="task-conflict">
              <Icon name="history" :size="16" />
              <span>发现 {{ task.conflicts.length }} 个冲突副本，主文件和副本均已保留。</span>
              <button class="link-btn" type="button" @click="openRecovery(task.id)">查看冲突</button>
            </div>

            <div class="task-actions">
              <button class="btn btn-secondary btn-sm" type="button" :disabled="actionBusy === `${task.id}:open`" @click="taskAction(task, 'open')"><Icon name="external" :size="15" />打开文件夹</button>
              <button class="btn btn-secondary btn-sm" type="button" :disabled="actionBusy === `${task.id}:rescan` || task.paused" @click="taskAction(task, 'rescan')"><Icon name="refresh" :size="15" :class="{ spin: actionBusy === `${task.id}:rescan` }" />立即检查</button>
              <button class="btn btn-secondary btn-sm" type="button" :disabled="actionBusy === `${task.id}:${task.paused ? 'resume' : 'pause'}`" @click="taskAction(task, task.paused ? 'resume' : 'pause')">
                <Icon :name="task.paused ? 'play' : 'pause'" :size="15" />{{ task.paused ? '恢复同步' : '暂停' }}
              </button>
              <button class="btn btn-ghost btn-sm" type="button" @click="openDetail(task.id)"><Icon name="history" :size="15" />共享与历史版本<Icon name="chevronRight" :size="14" /></button>
            </div>
          </article>
        </div>

        <div v-if="includedWarningsCount > 0" class="note-row">
          <Icon name="info" :size="15" />有 {{ includedWarningsCount }} 个任务位于其他网盘管理的路径下，请在任务详情中查看风险提示，并避免两个同步引擎同时写入同一目录。
        </div>
      </section>

      <!-- 收到的共享 -->
      <section v-else-if="activeTab === 'incoming'" class="tab-panel">
        <div v-if="dashboard.incoming.length === 0" class="empty-card">
          <span class="empty-icon"><Icon name="inbox" :size="28" /></span>
          <h2>暂时没有新的共享邀请</h2>
          <p>当另一台已配对电脑把文件夹共享给本机时，会出现在这里。接受前不会向本机写入任何文件。</p>
          <button class="btn btn-secondary" type="button" @click="activeTab = 'tasks'">返回同步任务</button>
        </div>
        <div v-else class="offer-list">
          <article v-for="offer in dashboard.incoming" :key="`${offer.folderId}:${offer.senderId}`" class="offer-card">
            <div class="offer-main">
              <span class="avatar">{{ offer.senderName.slice(0, 1) }}</span>
              <div class="offer-text">
                <h2>{{ offer.label }}</h2>
                <p>来自「{{ offer.senderName }}」 · 共享 ID <code>{{ shortFolderId(offer.folderId) }}</code></p>
                <p class="muted small">首次看到：{{ formatFull(offer.firstSeenAt) }} · 接受前不会写入任何文件</p>
              </div>
            </div>
            <div class="offer-actions">
              <button class="btn btn-ghost btn-sm" type="button" :disabled="actionBusy === `offer:${offer.folderId}`" @click="rejectOffer(offer)">拒绝</button>
              <button class="btn btn-primary" type="button" @click="openAccept(offer)"><Icon name="check" :size="16" />接受并选择位置…</button>
            </div>
          </article>
        </div>
        <div v-if="dashboard.ignored.length" class="ignored-box">
          <div>
            <strong>已拒绝 {{ dashboard.ignored.length }} 条共享邀请</strong>
            <p>拒绝的邀请不会写入文件，也不会自动接受。对方重新共享后仍可在这里恢复显示。</p>
          </div>
          <button class="btn btn-secondary btn-sm" type="button" @click="restoreIgnored">恢复显示</button>
        </div>
      </section>

      <!-- 冲突与恢复 -->
      <section v-else-if="activeTab === 'recovery'" class="tab-panel recovery-layout">
        <div class="recovery-col">
          <section class="panel">
            <div class="panel-head">
              <div>
                <h3>冲突副本</h3>
                <p>两端同时修改同一文件时，主文件和含 <code>sync-conflict</code> 的副本都会保留，不会被自动删除或合并。</p>
              </div>
              <span class="chip" :class="dashboard.conflicts.length ? 'chip-warn' : 'chip-ok'">{{ dashboard.conflicts.length }} 个冲突</span>
            </div>
            <div v-if="conflictsByTask.length === 0" class="empty-inline">
              <Icon name="check" :size="18" />当前没有待处理的冲突副本。
            </div>
            <div v-else class="conflict-groups">
              <div v-for="group in conflictsByTask" :key="group.taskId" class="conflict-group">
                <div class="conflict-group-head">
                  <strong>{{ group.label }}</strong>
                  <button class="link-btn" type="button" @click="taskAction(dashboard.tasks.find((t) => t.id === group.taskId)!, 'open')"><Icon name="external" :size="14" />打开所在文件夹</button>
                </div>
                <div v-for="conflict in group.conflicts" :key="conflict.relativePath" class="conflict-row">
                  <span class="file-icon"><Icon name="file" :size="17" /></span>
                  <div class="conflict-info">
                    <span class="mono small break">{{ conflict.relativePath }}</span>
                    <small>{{ formatBytes(conflict.size) }} · 修改于 {{ formatFull(conflict.modifiedAt) }}</small>
                  </div>
                </div>
                <p class="muted small">请对比主文件与冲突副本，把确认后的内容写回主文件。确认合并完成后，可在文件夹中手动移除冲突副本（移除会同步到另一端）。</p>
              </div>
            </div>
          </section>

          <section class="panel">
            <div class="panel-head">
              <div>
                <h3>历史版本</h3>
                <p>只归档因对方修改或删除而被替换的本机旧文件。刚创建、尚未传出就被本机删除的文件可能无法找回。</p>
              </div>
            </div>
            <div v-if="dashboard.tasks.length === 0" class="empty-inline">还没有同步任务，因此没有历史版本。</div>
            <template v-else>
              <div class="row gap-sm wrap" style="margin-bottom: 12px;">
                <select v-model="recoveryTaskId" class="select" aria-label="选择任务">
                  <option v-for="task in recoveryTasks" :key="task.id" :value="task.id">{{ task.label }}</option>
                </select>
                <button class="btn btn-secondary btn-sm" type="button" :disabled="versionsLoading || !recoveryTaskId" @click="loadVersions">
                  <Icon name="refresh" :size="15" :class="{ spin: versionsLoading }" />刷新版本
                </button>
                <span v-if="recoveryTask" class="muted small">保留 {{ recoveryTask.versioningDays }} 天</span>
              </div>
              <div v-if="recoveryTask" class="archive-path"><Icon name="folder" :size="15" /><span class="mono small break">{{ recoveryTask.archivePath }}</span></div>
              <div v-if="versionsLoading" class="loading-line"><span class="spinner"></span>正在读取历史版本…</div>
              <div v-else-if="versionsError" class="callout callout-error"><Icon name="alert" :size="18" /><div>{{ versionsError }}</div></div>
              <div v-else-if="versions && versions.files.length === 0" class="empty-inline">这个任务目前没有可恢复的历史版本。当对方替换或删除文件后，旧版本会出现在这里。</div>
              <div v-else-if="versions" class="version-files">
                <div v-for="file in versions.files" :key="file.path" class="version-file">
                  <div class="version-file-head"><Icon name="file" :size="17" /><span class="mono small break">{{ file.path }}</span></div>
                  <div v-for="ver in file.versions" :key="ver.versionTime" class="version-row">
                    <div class="version-meta">
                      <strong>归档于 {{ formatFull(ver.versionTime) }}</strong>
                      <small>{{ formatBytes(ver.size) }} · 修改时间 {{ formatFull(ver.modTime) }}</small>
                    </div>
                    <div class="row gap-xs">
                      <button class="btn btn-secondary btn-sm" type="button" @click="saveVersionCopy(recoveryTaskId, file, ver)"><Icon name="download" :size="14" />另存副本</button>
                      <button class="btn btn-secondary btn-sm" type="button" @click="askRestoreVersion(recoveryTaskId, file, ver)"><Icon name="history" :size="14" />恢复此版本</button>
                    </div>
                  </div>
                </div>
              </div>
            </template>
          </section>
        </div>
      </section>

      <!-- 活动记录 -->
      <section v-else-if="activeTab === 'activity'" class="tab-panel">
        <section class="panel">
          <div class="activity-toolbar">
            <div class="row gap-sm wrap">
              <select v-model="activityTaskId" class="select" aria-label="按任务筛选">
                <option value="all">全部任务</option>
                <option v-for="task in dashboard.tasks" :key="task.id" :value="task.id">{{ task.label }}</option>
              </select>
              <select v-model="activityDirection" class="select" aria-label="按方向筛选">
                <option value="all">全部方向</option>
                <option value="in">接收</option>
                <option value="out">发出</option>
                <option value="system">系统</option>
              </select>
              <button class="btn btn-secondary btn-sm" type="button" :disabled="activityLoading" @click="loadActivity"><Icon name="refresh" :size="15" :class="{ spin: activityLoading }" />刷新</button>
            </div>
            <span class="muted small">显示最近 {{ activity.length }} 条，升级后保留历史</span>
          </div>
          <div v-if="activity.length === 0 && !activityLoading" class="empty-inline">暂无符合条件的活动记录。</div>
          <div v-else class="activity-list">
            <div v-for="entry in activity" :key="entry.id" class="activity-row">
              <span class="activity-icon" :class="[`dir-${entry.direction}`, `res-${entry.result}`]"><Icon :name="activityIcon(entry)" :size="16" /></span>
              <div class="activity-main">
                <div class="activity-message">{{ entry.message }}</div>
                <div class="activity-sub">
                  <span v-if="entry.taskLabel" class="activity-task">{{ entry.taskLabel }}</span>
                  <span class="dir-label">{{ directionLabel(entry.direction) }}</span>
                  <span :title="formatFull(entry.at)">{{ formatTime(entry.at) }}</span>
                </div>
              </div>
              <span class="result-tag" :class="`res-${entry.result}`">{{ entry.result === 'success' ? '成功' : entry.result === 'error' ? '失败' : entry.result === 'warning' ? '注意' : '记录' }}</span>
            </div>
          </div>
        </section>
      </section>

      <!-- 设置 -->
      <section v-else-if="activeTab === 'settings'" class="tab-panel settings-grid">
        <section class="panel version-panel" data-testid="version-panel">
          <div class="panel-head">
            <div><h3>版本与更新记录</h3><p>当前运行版本，以及每个版本在本机首次运行（即更新生效）的时间与更新内容。升级只替换程序文件，不会删除已有记录。</p></div>
            <span class="version-current" data-testid="current-version">v{{ dashboard.appVersion }}</span>
          </div>
          <ol class="version-list">
            <li v-for="item in dashboard.versionHistory" :key="item.version" class="version-item" :class="{ current: item.current }" :data-version="item.version">
              <div class="version-item-head">
                <div class="row gap-xs wrap">
                  <strong class="version-number">v{{ item.version }}</strong>
                  <span v-if="item.current" class="chip chip-ok">当前版本</span>
                  <span v-if="item.releaseDate" class="muted small">发布 {{ item.releaseDate }}</span>
                </div>
                <span class="version-seen" :class="{ unrecorded: !item.firstSeenAt }" :data-testid="`version-seen-${item.version}`">
                  {{ item.firstSeenAt ? `本机更新于 ${formatFull(item.firstSeenAt)}` : `本机更新时间未记录（升级到 ${dashboard.appVersion} 之前的版本）` }}
                </span>
              </div>
              <div class="version-title">{{ item.title }}</div>
              <ul v-if="item.changes.length" class="version-changes">
                <li v-for="(change, idx) in item.changes" :key="idx">{{ change }}</li>
              </ul>
            </li>
          </ol>
        </section>

        <section class="panel" data-testid="policy-panel">
          <div class="panel-head">
            <div><h3>同步判定与时钟</h3><p>先比对文件 SHA-256，再比较文件自带的 UTC 修改时间（不受本机时区影响）；NTP 只提示时钟偏差，不会修改系统时间或文件修改时间。</p></div>
          </div>
          <div class="pref-row">
            <div><strong>哈希优先校验</strong><small>收到覆盖更新时先比对旧版本与新文件的 SHA-256；哈希一致视为同一文件，不触发覆盖判定或冲突。</small></div>
            <button class="switch" :class="{ on: dashboard.prefs.hashFirst }" type="button" role="switch" :aria-checked="dashboard.prefs.hashFirst" aria-label="哈希优先校验" data-testid="hash-first-switch" @click="togglePref('hashFirst')"><span></span></button>
          </div>
          <div class="pref-row">
            <div><strong>近似时间冲突阈值</strong><small>两端 UTC 修改时间相差不超过该秒数、内容不同，且旧版本在最近确认同步后被本机修改过时，保留主文件并另存 <code>.sync-conflict-</code> 冲突副本；设为 0 停用额外保护。</small></div>
            <div class="row gap-xs">
              <input v-model.number="conflictThresholdSeconds" class="input input-sm" type="number" :min="CONFLICT_THRESHOLD_MIN_SECONDS" :max="CONFLICT_THRESHOLD_MAX_SECONDS" style="width: 84px;" aria-label="近似时间冲突阈值（秒）" data-testid="conflict-threshold-input" />
              <span class="muted small">秒</span>
              <button class="btn btn-secondary btn-sm" type="button" :disabled="conflictThresholdSeconds === dashboard.prefs.conflictThresholdSeconds" data-testid="save-conflict-threshold" @click="saveConflictThreshold">保存</button>
            </div>
          </div>
          <div class="pref-row">
            <div><strong>时钟偏差检查（NTP）</strong><small>定时向 ntp.aliyun.com / pool.ntp.org 查询标准时间，偏差超过 30 秒提醒、超过 5 分钟告警；不会自动修改系统时钟或文件时间。</small></div>
            <button class="switch" :class="{ on: dashboard.prefs.ntpCheckEnabled }" type="button" role="switch" :aria-checked="dashboard.prefs.ntpCheckEnabled" aria-label="时钟偏差检查" data-testid="ntp-switch" @click="togglePref('ntpCheckEnabled')"><span></span></button>
          </div>
          <div class="callout" :class="clockTone(dashboard.clock.state)" data-testid="clock-status" style="margin-top: 10px; align-items: center; justify-content: space-between;">
            <div>
              <strong>{{ dashboard.clock.statusLabel }}</strong>
              <span v-if="dashboard.clock.offsetMs !== null"> · 偏差 {{ dashboard.clock.offsetMs >= 0 ? '+' : '−' }}{{ Math.abs(dashboard.clock.offsetMs) }} 毫秒</span>
              <span v-if="dashboard.clock.server"> · {{ dashboard.clock.server }}</span>
              <span v-if="dashboard.clock.checkedAt"> · 检测于 {{ formatFull(dashboard.clock.checkedAt) }}</span>
              <div>{{ dashboard.clock.message }}</div>
            </div>
            <button class="btn btn-secondary btn-sm" type="button" :disabled="checkingClock || !dashboard.prefs.ntpCheckEnabled" data-testid="clock-recheck" @click="checkClockNow">{{ checkingClock ? '检测中…' : '立即检测' }}</button>
          </div>
          <div class="pref-row" style="margin-top: 6px;">
            <div><strong>覆盖前备份</strong><small>已被替换或删除的旧文件在覆盖前自动归档到 <code>*.cloudsync-versions</code>（分阶段保留 {{ dashboard.prefs.versioningDays }} 天），可在「冲突与恢复 → 历史版本」中找回。</small></div>
            <span class="chip chip-ok">已启用</span>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <div><h3>本机设备</h3><p>设备名称仅用于在另一台电脑上识别；设备 ID 是配对时核对的身份。</p></div>
            <span class="chip" :class="dashboard.device.ready ? 'chip-ok' : 'chip-warn'">{{ dashboard.device.statusLabel }}</span>
          </div>
          <div class="field">
            <label for="device-name">设备名称</label>
            <div class="row gap-sm">
              <input id="device-name" v-model="deviceName" class="input" type="text" maxlength="64" placeholder="例如：我的 Windows 台式机" />
              <button class="btn btn-secondary" type="button" :disabled="deviceName.trim() === dashboard.prefs.deviceName" @click="saveDeviceName">保存</button>
            </div>
          </div>
          <dl class="kv-list compact">
            <div><dt>同步设备 ID</dt><dd class="mono small break">{{ dashboard.device.id || '引擎启动后生成' }} <button v-if="dashboard.device.id" class="link-btn" type="button" @click="copyValue(dashboard.device.id!, '设备 ID')"><Icon name="copy" :size="13" />复制</button></dd></div>
            <div><dt>Tailscale 地址</dt><dd class="mono">{{ dashboard.device.tailscaleIp || '未连接' }} · 同步端口 {{ dashboard.device.syncPort }}</dd></div>
            <div><dt>程序版本</dt><dd>{{ dashboard.appVersion }} · 同步引擎 {{ dashboard.engineVersion || '未运行' }}</dd></div>
            <div><dt>应用数据目录</dt><dd class="mono small break">{{ dashboard.dataDir }}</dd></div>
          </dl>
          <div class="row gap-sm wrap" style="margin-top: 12px;">
            <button class="btn btn-primary btn-sm" type="button" @click="openPair"><Icon name="users" :size="15" />配对设备</button>
            <button class="btn btn-secondary btn-sm" type="button" @click="retryEngine"><Icon name="rotate" :size="15" />重启同步引擎</button>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <div><h3>已配对设备</h3><p>取消配对会撤销共享授权，但不会删除任何一端的文件或历史版本。</p></div>
            <span class="chip">{{ dashboard.peers.length }} 台</span>
          </div>
          <div v-if="dashboard.peers.length === 0" class="empty-inline">还没有已配对设备。在上方「设备配对」模块生成主机识别码，到另一台电脑输入即可配对。</div>
          <div v-else class="peer-list">
            <div v-for="peer in dashboard.peers" :key="peer.deviceId" class="peer-row">
              <span class="avatar">{{ peer.name.slice(0, 1) }}</span>
              <div class="peer-info">
                <div class="row gap-xs"><strong>{{ peer.name }}</strong><span class="presence" :class="peer.connected ? 'online' : 'offline'">{{ peer.connected ? '已连接' : '离线' }}</span></div>
                <div class="mono small">{{ peer.tailscaleIp }}:{{ peer.syncPort }}</div>
                <div class="mono tiny muted" :title="peer.deviceId">{{ peer.deviceId }}</div>
              </div>
              <button class="btn btn-ghost btn-sm danger-text" type="button" @click="askRemovePeer(peer.deviceId, peer.name)">取消配对</button>
            </div>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <div><h3>同步偏好</h3><p>关闭主窗口后程序仍会在托盘或菜单栏运行；只有「完全退出」才停止同步。</p></div>
          </div>
          <div class="pref-row">
            <div><strong>登录时自动启动</strong><small>登录系统后在后台启动私有同步并恢复任务（保留暂停状态）。</small></div>
            <button class="switch" :class="{ on: dashboard.prefs.autoStart }" type="button" role="switch" :aria-checked="dashboard.prefs.autoStart" aria-label="登录时自动启动" @click="togglePref('autoStart')"><span></span></button>
          </div>
          <div class="pref-row">
            <div><strong>桌面通知</strong><small>收到新的共享邀请或发现冲突副本时提醒。</small></div>
            <button class="switch" :class="{ on: dashboard.prefs.notifications }" type="button" role="switch" :aria-checked="dashboard.prefs.notifications" aria-label="桌面通知" @click="togglePref('notifications')"><span></span></button>
          </div>
          <div class="pref-row">
            <div><strong>自动同步检查间隔</strong><small>按所选间隔自动扫描并同步一次；文件发生改动时仍会实时触发同步（约 5 秒内）。</small></div>
            <select class="input input-sm sync-interval-select" data-testid="sync-interval-select" aria-label="自动同步检查间隔" :value="syncIntervalMinutes" @change="onSyncIntervalChange">
              <option v-for="minutes in SYNC_INTERVAL_OPTIONS" :key="minutes" :value="minutes">{{ minutes }} 分钟</option>
            </select>
          </div>
          <div class="pref-row">
            <div><strong>历史版本保留天数</strong><small>分阶段保留，较早版本会逐渐稀疏；只对之后新添加的任务生效。</small></div>
            <div class="row gap-xs">
              <input v-model.number="versioningDays" class="input input-sm" type="number" min="1" max="3650" style="width: 92px;" aria-label="历史版本保留天数" />
              <span class="muted small">天</span>
              <button class="btn btn-secondary btn-sm" type="button" :disabled="versioningDays === dashboard.prefs.versioningDays" @click="saveVersioningDays">保存</button>
            </div>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <div><h3>数据安全与维护</h3><p>重要资料请始终保留独立备份。同步不是备份，也不能替代版本控制。</p></div>
          </div>
          <ul class="safety-list">
            <li><Icon name="shield" :size="16" /><span>同步流量只使用 Tailscale 地址，管理接口只监听 127.0.0.1，不开启局域网发现、公共中继或自动端口映射。</span></li>
            <li><Icon name="history" :size="16" /><span>历史版本保存在每个同步目录旁的 <code>*.cloudsync-versions</code> 目录中；程序升级或卸载不会删除它们。</span></li>
            <li><Icon name="save" :size="16" /><span>程序升级时，设备身份、同步任务、活动记录都保存在独立的用户数据目录，不会被安装包覆盖。</span></li>
            <li><Icon name="alert" :size="16" /><span>首版会传播已同步文件的删除，无法在传输前逐项审批批量删除；请先做好独立备份。</span></li>
          </ul>
          <div class="row gap-sm wrap" style="margin-top: 12px;">
            <button class="btn btn-secondary btn-sm" type="button" @click="exportDiagnostics"><Icon name="download" :size="15" />导出脱敏诊断信息</button>
            <button class="btn btn-ghost btn-sm danger-text" type="button" @click="askQuit"><Icon name="power" :size="15" />完全退出程序</button>
          </div>
        </section>
      </section>
    </main>

    <!-- Modals -->
    <AddFolderModal
      v-if="modal?.type === 'add'"
      :peers="dashboard.peers"
      :candidates="modal.candidates"
      @close="modal = null"
      @updated="setDashboard"
      @notify="notify"
    />
    <AcceptModal
      v-if="modal?.type === 'accept'"
      :offer="modal.offer"
      @close="modal = null"
      @updated="setDashboard"
      @notify="notify"
    />
    <TaskDetailModal
      v-if="modal?.type === 'detail' && taskForModal()"
      :task="taskForModal()!"
      :peers="dashboard.peers"
      @close="modal = null"
      @updated="setDashboard"
      @notify="notify"
      @open-recovery="openRecovery"
    />
    <ConfirmModal
      v-if="confirmState"
      :title="confirmState.title"
      :message="confirmState.message"
      :confirm-label="confirmState.confirmLabel"
      :danger="confirmState.danger"
      :details="confirmState.details"
      :busy="confirmBusy"
      @close="confirmState = null; confirmAction = null"
      @confirm="runConfirm"
    />

    <div v-if="toast" class="toast" :class="`toast-${toast.kind}`" role="status">
      <Icon :name="toast.kind === 'error' ? 'alert' : 'check'" :size="17" /><span>{{ toast.message }}</span>
    </div>
    <div v-if="workingMessage" class="working-pill"><span class="spinner"></span>{{ workingMessage }}</div>
  </div>
</template>

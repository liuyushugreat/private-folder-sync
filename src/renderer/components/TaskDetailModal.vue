<script setup lang="ts">
import { ref, watch } from 'vue';
import type { Dashboard, PeerInfo, TaskSyncMode, TaskView } from '../../shared/types';
import Modal from './Modal.vue';
import Icon from './Icon.vue';
import { errorMessage, formatFull } from '../utils';

const props = defineProps<{ task: TaskView; peers: PeerInfo[] }>();
const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'updated', dashboard: Dashboard): void;
  (e: 'notify', message: string, kind?: 'success' | 'error'): void;
  (e: 'open-recovery', taskId: string): void;
}>();

const label = ref(props.task.label);
const selectedPeerIds = ref<string[]>([...props.task.sharedWith]);
const syncMode = ref<TaskSyncMode>(props.task.syncMode ?? 'latest');
const busy = ref(false);
const error = ref('');
const showRemove = ref(false);
const removeAck = ref(false);

watch(() => props.task.syncMode, (value) => { syncMode.value = value ?? 'latest'; });

async function saveSyncMode(): Promise<void> {
  busy.value = true; error.value = '';
  try {
    const dashboard = await window.cloudSync.updateTask(props.task.id, { syncMode: syncMode.value });
    emit('updated', dashboard);
    emit('notify', syncMode.value === 'latest'
      ? '同步模式已恢复为双向 · 最新修改优先'
      : syncMode.value === 'source'
        ? '已设为固定本机为主（只发送）；请到另一台电脑选择「仅接收（从机）」'
        : '已设为仅接收（从机）；本机改动不再发送给对方');
  } catch (e) { error.value = errorMessage(e); } finally { busy.value = false; }
}

function togglePeer(id: string): void {
  const index = selectedPeerIds.value.indexOf(id);
  if (index >= 0) selectedPeerIds.value.splice(index, 1);
  else selectedPeerIds.value.push(id);
}

async function saveName(): Promise<void> {
  const next = label.value.trim();
  if (!next) { error.value = '任务名称不能为空'; return; }
  if (next === props.task.label) { emit('notify', '任务名称没有变化'); return; }
  busy.value = true; error.value = '';
  try {
    const dashboard = await window.cloudSync.updateTask(props.task.id, { label: next });
    emit('updated', dashboard);
    emit('notify', '任务名称已更新');
  } catch (e) { error.value = errorMessage(e); } finally { busy.value = false; }
}

async function saveSharing(): Promise<void> {
  busy.value = true; error.value = '';
  try {
    // Unwrap the Vue reactive array before crossing contextBridge/IPC.
    const dashboard = await window.cloudSync.updateTask(props.task.id, { peerIds: [...selectedPeerIds.value] });
    emit('updated', dashboard);
    emit('notify', selectedPeerIds.value.length ? '共享设备已更新' : '已停止共享；本机文件与历史版本仍保留');
  } catch (e) { error.value = errorMessage(e); } finally { busy.value = false; }
}

async function removeTask(): Promise<void> {
  if (!removeAck.value) return;
  busy.value = true; error.value = '';
  try {
    const dashboard = await window.cloudSync.removeTask(props.task.id);
    emit('updated', dashboard);
    emit('notify', '已解除任务；本机文件与历史版本已保留');
    emit('close');
  } catch (e) { error.value = errorMessage(e); } finally { busy.value = false; }
}

function openRecovery(): void {
  emit('open-recovery', props.task.id);
  emit('close');
}
</script>

<template>
  <Modal :title="props.task.label" subtitle="任务设置、共享设备与数据安全" icon="folder" size="lg" @close="emit('close')">
    <div class="stack">
      <section class="panel">
        <dl class="kv-list">
          <div><dt>本机同步目录</dt><dd class="mono small">{{ props.task.localPath }}</dd></div>
          <div><dt>历史版本目录</dt><dd class="mono small">{{ props.task.archivePath }}</dd></div>
          <div><dt>当前状态</dt><dd><span class="status-text" :class="`tone-${props.task.status}`">{{ props.task.statusLabel }}</span> · {{ props.task.detail }}</dd></div>
          <div><dt>最近确认同步</dt><dd>{{ props.task.lastSyncedAt ? formatFull(props.task.lastSyncedAt) : '尚未完成首次同步' }}</dd></div>
          <div><dt>历史版本保留</dt><dd>{{ props.task.versioningDays }} 天（分阶段保留，较早版本会逐渐稀疏）</dd></div>
          <div><dt>同步模式</dt><dd>{{ props.task.syncMode === 'source' ? '固定本机为主（只发送）' : props.task.syncMode === 'receive' ? '仅接收（从机）' : '双向 · 最新修改优先' }}</dd></div>
        </dl>
        <ul v-if="props.task.warnings.length" class="issue-list warn-list" style="margin-top: 10px;">
          <li v-for="warn in props.task.warnings" :key="warn"><Icon name="alert" :size="15" />{{ warn }}</li>
        </ul>
      </section>

      <section class="panel">
        <div class="panel-head">
          <div><h3>任务名称</h3><p>只改变本机显示名称，不会重命名同步目录，也不会改变两端配对关系。</p></div>
        </div>
        <div class="row gap-sm">
          <input v-model="label" class="input" type="text" maxlength="64" aria-label="任务名称" />
          <button class="btn btn-secondary" type="button" :disabled="busy" @click="saveName">保存名称</button>
        </div>
      </section>

      <section class="panel">
        <div class="panel-head">
          <div>
            <h3>同步模式</h3>
            <p>默认「双向 · 最新修改优先」：先比对文件哈希，再按文件自带的 UTC 修改时间取较新版本；近似时间冲突时保留主文件与冲突副本。升级或旧任务默认为双向模式。</p>
          </div>
        </div>
        <div class="row gap-sm wrap">
          <select v-model="syncMode" class="input" aria-label="同步模式" data-testid="sync-mode-select">
            <option value="latest">双向 · 最新修改优先（默认）</option>
            <option value="source">固定本机为主（只发送，不接收对方改动）</option>
            <option value="receive">仅接收（从机，本地改动不发送）</option>
          </select>
          <button class="btn btn-secondary" type="button" :disabled="busy || syncMode === (props.task.syncMode ?? 'latest')" data-testid="save-sync-mode" @click="saveSyncMode">保存同步模式</button>
        </div>
        <p class="muted small" style="margin-top: 8px;">
          <template v-if="syncMode === 'latest'">两端对等双向同步，较新的 UTC 修改时间覆盖较旧版本。</template>
          <template v-else-if="syncMode === 'source'">本机固定为主机：只把本机版本发送给对方，不接收对方改动。要固定 A → B 单向覆盖，请在 A 电脑选此项、在 B 电脑选「仅接收（从机）」。</template>
          <template v-else>本机作为从机：只接收对方较新版本并覆盖本机，本机改动不会发给对方。要固定 A → B 单向覆盖，请在 A 电脑选「固定本机为主（只发送）」。</template>
        </p>
      </section>

      <section class="panel">
        <div class="panel-head">
          <div>
            <h3>共享给已配对设备</h3>
            <p v-if="props.peers.length === 0">还没有已配对设备，请先点击主界面「配对设备」。</p>
            <p v-else>取消勾选只会撤销本机对这台设备的共享授权，不会删除两端的现有文件；对方仍需自行解除任务。</p>
          </div>
        </div>
        <div v-if="props.peers.length" class="peer-pick-list">
          <label v-for="peer in props.peers" :key="peer.deviceId" class="peer-pick" :class="{ selected: selectedPeerIds.includes(peer.deviceId) }">
            <input type="checkbox" :checked="selectedPeerIds.includes(peer.deviceId)" @change="togglePeer(peer.deviceId)" />
            <span class="avatar avatar-sm">{{ peer.name.slice(0, 1) }}</span>
            <span class="peer-pick-text">
              <strong>{{ peer.name }}</strong>
              <span class="mono">{{ peer.tailscaleIp }}:{{ peer.syncPort }}</span>
            </span>
            <span class="presence" :class="peer.connected ? 'online' : 'offline'">{{ peer.connected ? '已连接' : '离线' }}</span>
          </label>
        </div>
        <div v-if="props.peers.length" class="row end" style="margin-top: 12px;">
          <button class="btn btn-secondary" type="button" :disabled="busy" @click="saveSharing">保存共享设置</button>
        </div>
      </section>

      <section class="panel recovery-link-card">
        <div>
          <h3>冲突与历史版本</h3>
          <p>查看冲突副本、另存历史版本到同步目录之外，或恢复某个历史版本。</p>
        </div>
        <button class="btn btn-secondary" type="button" @click="openRecovery"><Icon name="history" :size="16" />打开冲突与恢复</button>
      </section>

      <div v-if="error" class="callout callout-error"><Icon name="alert" :size="18" /><div>{{ error }}</div></div>

      <section class="panel danger-panel">
        <div v-if="!showRemove" class="row between">
          <div>
            <h3>解除同步</h3>
            <p>停止此任务在本机的同步并撤销共享授权。本机同步目录、历史版本目录和两端现有文件都会保留。</p>
          </div>
          <button class="btn btn-danger-outline" type="button" @click="showRemove = true">解除同步…</button>
        </div>
        <template v-else>
          <h3>确认解除「{{ props.task.label }}」？</h3>
          <ul class="issue-list warn-list">
            <li><Icon name="alert" :size="15" />本机文件不会被删除，但此任务将不再自动更新。</li>
            <li><Icon name="alert" :size="15" />历史版本目录会保留，方便以后手动找回文件。</li>
            <li><Icon name="alert" :size="15" />另一台电脑上的任务不会自动消失，请到那台电脑上也解除或停止共享。</li>
          </ul>
          <label class="ack-line">
            <input v-model="removeAck" type="checkbox" />
            <span>我已了解以上后果，确认解除此同步任务。</span>
          </label>
          <div class="row gap-sm" style="margin-top: 12px;">
            <button class="btn btn-secondary" type="button" :disabled="busy" @click="showRemove = false; removeAck = false">取消</button>
            <button class="btn btn-danger" type="button" :disabled="busy || !removeAck" @click="removeTask">
              <Icon name="trash" :size="15" />{{ busy ? '正在解除…' : '确认解除同步' }}
            </button>
          </div>
        </template>
      </section>
    </div>
    <template #footer>
      <span class="muted small">解除同步不会删除文件</span>
      <button class="btn btn-secondary" type="button" @click="emit('close')">关闭</button>
    </template>
  </Modal>
</template>

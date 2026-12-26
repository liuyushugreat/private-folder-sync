<script setup lang="ts">
import { computed, ref } from 'vue';
import type { Dashboard, FolderCandidate, PeerInfo } from '../../shared/types';
import Modal from './Modal.vue';
import Icon from './Icon.vue';
import { errorMessage, formatBytes } from '../utils';

const props = defineProps<{ peers: PeerInfo[]; candidates: FolderCandidate[] }>();
const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'updated', dashboard: Dashboard): void;
  (e: 'notify', message: string, kind?: 'success' | 'error'): void;
}>();

interface Item extends FolderCandidate {
  include: boolean;
  label: string;
}

const items = ref<Item[]>(props.candidates.map((c) => ({ ...c, include: c.valid, label: c.suggestedLabel })));
const selectedPeerIds = ref<string[]>(props.peers.map((p) => p.deviceId));
const acknowledgeWarnings = ref(false);
const busy = ref(false);
const error = ref('');

const includedItems = computed(() => items.value.filter((i) => i.include && i.valid));
const hasWarnings = computed(() => includedItems.value.some((i) => i.warnings.length > 0));
const canSubmit = computed(() => !busy.value && includedItems.value.length > 0 && (!hasWarnings.value || acknowledgeWarnings.value));

function togglePeer(id: string): void {
  const index = selectedPeerIds.value.indexOf(id);
  if (index >= 0) selectedPeerIds.value.splice(index, 1);
  else selectedPeerIds.value.push(id);
}

async function submit(): Promise<void> {
  if (!canSubmit.value) return;
  busy.value = true;
  error.value = '';
  let latest: Dashboard | null = null;
  let successCount = 0;
  const failures: Array<{ path: string; label: string; message: string }> = [];
  for (const item of includedItems.value) {
    try {
      const label = item.label.trim();
      if (!label) throw new Error('请填写任务名称');
      latest = await window.cloudSync.addFolder({
        path: item.path,
        label,
        // Unwrap Vue reactive proxies: contextBridge/IPC can only clone plain arrays.
        peerIds: [...selectedPeerIds.value],
        acknowledgeWarnings: acknowledgeWarnings.value === true,
      });
      successCount += 1;
    } catch (e) {
      failures.push({ path: item.path, label: item.label, message: errorMessage(e) });
    }
  }
  busy.value = false;
  if (latest) emit('updated', latest);
  if (failures.length === 0) {
    emit('notify', successCount > 1 ? `已创建 ${successCount} 个同步任务` : '同步任务已创建');
    emit('close');
    return;
  }
  const failedPaths = new Set(failures.map((f) => f.path));
  items.value = items.value.filter((i) => failedPaths.has(i.path));
  for (const item of items.value) {
    const failure = failures.find((f) => f.path === item.path);
    if (failure) {
      item.valid = false;
      item.errors = [failure.message];
      item.include = false;
    }
  }
  error.value = `${successCount > 0 ? `已成功创建 ${successCount} 个任务；` : ''}有 ${failures.length} 个目录未能添加：${failures.map((f) => f.message).join('；')}`;
}
</script>

<template>
  <Modal title="添加同步文件夹" subtitle="每个选中的目录都会成为一个独立任务，可以分别暂停、恢复或共享。" icon="folder" size="lg" @close="emit('close')">
    <div class="stack">
      <div class="callout callout-info">
        <Icon name="info" :size="18" />
        <div>默认双向同步：任一端新增、修改或删除，都会在另一端生效。已同步文件的删除会传播；接收端会按历史版本策略保留被替换或删除的旧文件。</div>
      </div>

      <div v-if="items.length === 0" class="empty-inline">没有可添加的文件夹。</div>
      <section v-for="(item, index) in items" :key="item.path" class="candidate-card" :class="{ invalid: !item.valid, excluded: !item.include }">
        <div class="candidate-top">
          <label class="check-line">
            <input v-model="item.include" type="checkbox" :disabled="!item.valid" />
            <span class="folder-glyph"><Icon name="folder" :size="20" /></span>
            <span class="candidate-path">{{ item.path }}</span>
          </label>
          <span v-if="item.valid" class="chip chip-ok"><Icon name="check" :size="13" />检查通过</span>
          <span v-else class="chip chip-error"><Icon name="alert" :size="13" />无法添加</span>
        </div>

        <div class="candidate-body">
          <div class="field">
            <label :for="`folder-label-${index}`">任务名称（仅用于界面显示，两端可以不同）</label>
            <input :id="`folder-label-${index}`" v-model="item.label" class="input" type="text" maxlength="64" :disabled="!item.valid || !item.include" />
          </div>
          <div v-if="item.valid" class="candidate-stats">
            <span><strong>{{ item.fileCount.toLocaleString() }}</strong> 个文件</span>
            <span><strong>{{ formatBytes(item.totalBytes) }}</strong> 预计大小</span>
            <span>历史版本目录：<code>{{ item.archivePath }}</code></span>
          </div>
          <ul v-if="item.errors.length" class="issue-list error-list">
            <li v-for="err in item.errors" :key="err"><Icon name="alert" :size="15" />{{ err }}</li>
          </ul>
          <ul v-if="item.warnings.length" class="issue-list warn-list">
            <li v-for="warn in item.warnings" :key="warn"><Icon name="alert" :size="15" />{{ warn }}</li>
          </ul>
        </div>
      </section>

      <section class="panel">
        <div class="panel-head">
          <div>
            <h3>共享给已配对设备</h3>
            <p v-if="peers.length === 0">还没有已配对设备。可以先创建本地任务，配对后在任务「更多」中再共享。</p>
            <p v-else>对方接受前不会写入任何文件；接受时只能选择空目录或新建目录。</p>
          </div>
        </div>
        <div v-if="peers.length" class="peer-pick-list">
          <label v-for="peer in peers" :key="peer.deviceId" class="peer-pick" :class="{ selected: selectedPeerIds.includes(peer.deviceId) }">
            <input type="checkbox" :checked="selectedPeerIds.includes(peer.deviceId)" @change="togglePeer(peer.deviceId)" />
            <span class="avatar avatar-sm">{{ peer.name.slice(0, 1) }}</span>
            <span class="peer-pick-text">
              <strong>{{ peer.name }}</strong>
              <span class="mono">{{ peer.tailscaleIp }}:{{ peer.syncPort }}</span>
            </span>
            <span class="presence" :class="peer.connected ? 'online' : 'offline'">{{ peer.connected ? '已连接' : '离线' }}</span>
          </label>
        </div>
      </section>

      <label v-if="hasWarnings" class="ack-line">
        <input v-model="acknowledgeWarnings" type="checkbox" />
        <span>我已阅读并确认以上风险提示。若目录同时受百度同步盘、OneDrive 等网盘管理，我会先做好独立备份，并避免两个同步引擎同时写入。</span>
      </label>

      <div v-if="error" class="callout callout-error"><Icon name="alert" :size="18" /><div>{{ error }}</div></div>

      <div class="hint-box">
        <Icon name="shield" :size="17" />
        <div>安全预检会检查符号链接、跨平台非法文件名、大小写重名、非空目标和与现有任务的重叠。检查失败的项目不会创建任何任务。</div>
      </div>
    </div>
    <template #footer>
      <span class="muted small">已选 {{ includedItems.length }} 个文件夹</span>
      <div class="row gap-sm">
        <button class="btn btn-secondary" type="button" :disabled="busy" @click="emit('close')">取消</button>
        <button class="btn btn-primary" type="button" :disabled="!canSubmit" @click="submit">
          <Icon name="plus" :size="16" />{{ busy ? '正在创建…' : `创建 ${includedItems.length || ''} 个同步任务` }}
        </button>
      </div>
    </template>
  </Modal>
</template>

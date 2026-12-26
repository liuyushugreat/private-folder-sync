<script setup lang="ts">
import { nextTick, ref, watch } from 'vue';
import type { AcceptPreview, Dashboard, IncomingOffer } from '../../shared/types';
import Modal from './Modal.vue';
import Icon from './Icon.vue';
import { errorMessage, shortFolderId } from '../utils';

const props = defineProps<{ offer: IncomingOffer }>();
const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'updated', dashboard: Dashboard): void;
  (e: 'notify', message: string, kind?: 'success' | 'error'): void;
}>();

const mode = ref<'parent' | 'direct'>('parent');
const selectedPath = ref('');
const preview = ref<AcceptPreview | null>(null);
const checking = ref(false);
const busy = ref(false);
const error = ref('');
const acknowledge = ref(false);

async function chooseDirectory(): Promise<void> {
  error.value = '';
  const picked = await window.cloudSync.chooseAcceptDirectory(mode.value);
  if (!picked) return;
  selectedPath.value = picked;
  await refreshPreview();
}

async function refreshPreview(): Promise<void> {
  if (!selectedPath.value) {
    preview.value = null;
    return;
  }
  checking.value = true;
  error.value = '';
  try {
    preview.value = await window.cloudSync.previewAccept(props.offer.folderId, props.offer.senderId, mode.value, selectedPath.value);
  } catch (e) {
    preview.value = null;
    error.value = errorMessage(e);
  } finally {
    checking.value = false;
  }
}

watch(mode, () => {
  selectedPath.value = '';
  preview.value = null;
  acknowledge.value = false;
  error.value = '';
});

function isOverlapError(message: string): boolean {
  return message.includes('重叠');
}

async function useSuggestion(): Promise<void> {
  const suggestion = preview.value?.suggestion;
  if (!suggestion || checking.value || busy.value) return;
  error.value = '';
  if (mode.value !== suggestion.mode) {
    mode.value = suggestion.mode;
    await nextTick();
  }
  selectedPath.value = suggestion.selectedPath;
  acknowledge.value = false;
  await refreshPreview();
}

async function accept(): Promise<void> {
  if (!preview.value?.valid || !acknowledge.value) return;
  busy.value = true;
  error.value = '';
  try {
    const dashboard = await window.cloudSync.acceptOffer({
      folderId: props.offer.folderId,
      senderId: props.offer.senderId,
      mode: mode.value,
      selectedPath: selectedPath.value,
      acknowledge: acknowledge.value,
    });
    emit('updated', dashboard);
    emit('notify', `已接受共享「${props.offer.label}」，开始首次同步`);
    emit('close');
  } catch (e) {
    error.value = errorMessage(e);
    await refreshPreview();
  } finally {
    busy.value = false;
  }
}

async function reject(): Promise<void> {
  busy.value = true;
  error.value = '';
  try {
    const dashboard = await window.cloudSync.rejectOffer(props.offer.folderId, props.offer.senderId);
    emit('updated', dashboard);
    emit('notify', '已拒绝这条共享邀请，不会写入任何文件');
    emit('close');
  } catch (e) {
    error.value = errorMessage(e);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <Modal title="接受共享文件夹" subtitle="接受前不会写入任何文件；只有确认后才会在本机创建同步目录。" icon="inbox" size="lg" @close="emit('close')">
    <div class="stack">
      <section class="offer-summary">
        <span class="avatar">{{ offer.senderName.slice(0, 1) }}</span>
        <div>
          <h3>{{ offer.label }}</h3>
          <p>来自「{{ offer.senderName }}」 · 共享 ID <code>{{ shortFolderId(offer.folderId) }}</code></p>
        </div>
        <span class="chip">已配对设备</span>
      </section>

      <section class="panel">
        <div class="panel-head">
          <div>
            <h3>选择本机保存位置</h3>
            <p>Windows 与 Mac 的路径可以完全不同，不需要保持目录名一致。</p>
          </div>
        </div>
        <div class="mode-grid">
          <button class="mode-card" :class="{ active: mode === 'parent' }" type="button" @click="mode = 'parent'">
            <span class="radio-dot"></span>
            <span>
              <strong>放到父目录（推荐）</strong>
              <small>选择父文件夹，自动新建「{{ offer.label }}」子文件夹，不会与已有目录合并。</small>
            </span>
          </button>
          <button class="mode-card" :class="{ active: mode === 'direct' }" type="button" @click="mode = 'direct'">
            <span class="radio-dot"></span>
            <span>
              <strong>直接使用此空文件夹</strong>
              <small>不再追加一层目录。仅接受空文件夹或新建文件夹，不合并已有内容。</small>
            </span>
          </button>
        </div>
        <div class="row gap-sm" style="margin-top: 14px;">
          <button class="btn btn-secondary" type="button" :disabled="checking || busy" @click="chooseDirectory">
            <Icon name="folder" :size="16" />{{ selectedPath ? '重新选择…' : mode === 'parent' ? '选择父目录…' : '选择空文件夹…' }}
          </button>
          <span v-if="selectedPath" class="selected-path" :title="selectedPath"><Icon name="check" :size="14" />{{ selectedPath }}</span>
        </div>
      </section>

      <div v-if="checking" class="loading-line"><span class="spinner"></span>正在检查目标目录…</div>
      <section v-if="preview" class="preview-card" :class="{ invalid: !preview.valid }">
        <div class="preview-head">
          <span class="preview-icon"><Icon :name="preview.valid ? 'check' : 'alert'" :size="18" /></span>
          <div>
            <strong>{{ preview.valid ? '目标目录检查通过' : '目标目录无法使用' }}</strong>
            <span>最终保存路径（两端相对结构从此目录开始）</span>
          </div>
        </div>
        <div class="path-display">{{ preview.targetPath }}</div>
        <dl class="kv-list compact">
          <div><dt>历史版本目录</dt><dd class="mono small">{{ preview.archivePath }}</dd></div>
          <div><dt>版本保留</dt><dd>分阶段保留，最长 30 天（较早版本会逐渐稀疏）</dd></div>
        </dl>
        <ul v-if="preview.errors.length" class="issue-list error-list">
          <li v-for="err in preview.errors" :key="err"><Icon name="alert" :size="15" />{{ err }}</li>
        </ul>
        <ul v-if="preview.warnings.length" class="issue-list warn-list">
          <li v-for="warn in preview.warnings" :key="warn"><Icon name="alert" :size="15" />{{ warn }}</li>
        </ul>
        <div v-if="!preview.valid && preview.suggestion" class="accept-suggestion" data-testid="accept-suggestion">
          <div class="accept-suggestion-text">
            <strong>建议改存到：<code>{{ preview.suggestion.targetPath }}</code></strong>
            <span>{{ preview.suggestion.reason }}</span>
          </div>
          <button class="btn btn-primary btn-sm" type="button" data-testid="use-accept-suggestion" :disabled="checking || busy" @click="useSuggestion">
            <Icon name="check" :size="14" />使用此位置
          </button>
        </div>
      </section>

      <div v-if="preview && !preview.valid && preview.errors.some(isOverlapError) && !preview.suggestion" class="callout callout-warn">
        <Icon name="info" :size="18" />
        <div>不能把共享文件夹放进已有同步任务的目录内部，否则同一批文件会被两个任务重复同步。请点击「重新选择…」选择已有任务之外的位置。</div>
      </div>

      <div v-if="error" class="callout callout-error"><Icon name="alert" :size="18" /><div>{{ error }}</div></div>

      <div v-if="preview?.valid" class="confirm-box">
        <label class="ack-line">
          <input v-model="acknowledge" type="checkbox" />
          <span>我了解：这是<strong>双向同步</strong>；已同步文件的删除会传播到另一端；首版只接受空目录或新建目录；旧版本保存在历史版本目录中，默认最长保留 30 天，重要资料仍应做独立备份。</span>
        </label>
        <ul v-if="preview.warnings.length" class="issue-list warn-list" style="margin-top: 8px;">
          <li v-for="warn in preview.warnings" :key="warn"><Icon name="alert" :size="15" />{{ warn }}</li>
        </ul>
      </div>
      <div v-else-if="!selectedPath" class="hint-box">
        <Icon name="info" :size="17" />
        <div>请先点击上方按钮选择本机目录。检查通过后，还需要勾选确认才会开始接收文件。</div>
      </div>
    </div>
    <template #footer>
      <button class="btn btn-ghost danger-text" type="button" :disabled="busy" @click="reject">拒绝邀请</button>
      <div class="row gap-sm">
        <button class="btn btn-secondary" type="button" :disabled="busy" @click="emit('close')">暂不接受</button>
        <button class="btn btn-primary" type="button" :disabled="busy || !preview?.valid || !acknowledge" @click="accept">
          <Icon name="check" :size="16" />{{ busy ? '正在接受…' : '确认接受并开始同步' }}
        </button>
      </div>
    </template>
  </Modal>
</template>

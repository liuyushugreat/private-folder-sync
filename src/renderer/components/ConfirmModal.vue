<script setup lang="ts">
import Modal from './Modal.vue';
import Icon from './Icon.vue';

const props = withDefaults(defineProps<{
  title: string;
  message: string;
  confirmLabel?: string;
  danger?: boolean;
  busy?: boolean;
  details?: string[];
}>(), {
  confirmLabel: '确认',
  danger: false,
  busy: false,
  details: () => [],
});
const emit = defineEmits<{ (e: 'close'): void; (e: 'confirm'): void }>();
</script>

<template>
  <Modal :title="props.title" icon="alert" size="sm" @close="emit('close')">
    <div class="stack">
      <p class="confirm-message">{{ props.message }}</p>
      <ul v-if="props.details.length" class="issue-list" :class="props.danger ? 'error-list' : 'warn-list'">
        <li v-for="line in props.details" :key="line"><Icon name="alert" :size="15" />{{ line }}</li>
      </ul>
    </div>
    <template #footer>
      <button class="btn btn-secondary" type="button" :disabled="props.busy" @click="emit('close')">取消</button>
      <button class="btn" :class="props.danger ? 'btn-danger' : 'btn-primary'" type="button" :disabled="props.busy" @click="emit('confirm')">
        {{ props.busy ? '正在处理…' : props.confirmLabel }}
      </button>
    </template>
  </Modal>
</template>

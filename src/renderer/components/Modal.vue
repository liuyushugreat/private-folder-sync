<script setup lang="ts">
import { onBeforeUnmount, onMounted } from 'vue';
import Icon from './Icon.vue';

const props = withDefaults(defineProps<{ title: string; subtitle?: string; size?: 'sm' | 'md' | 'lg'; icon?: string }>(), {
  subtitle: '',
  size: 'md',
  icon: 'folder',
});
const emit = defineEmits<{ (e: 'close'): void }>();

function onKey(event: KeyboardEvent): void {
  if (event.key === 'Escape') emit('close');
}

onMounted(() => window.addEventListener('keydown', onKey));
onBeforeUnmount(() => window.removeEventListener('keydown', onKey));
</script>

<template>
  <div class="modal-backdrop" role="presentation" @mousedown.self="emit('close')">
    <section class="modal" :class="`modal-${props.size}`" role="dialog" aria-modal="true" :aria-label="props.title">
      <header class="modal-head">
        <div class="modal-title-wrap">
          <span class="modal-icon"><Icon :name="props.icon" :size="20" /></span>
          <div>
            <h2>{{ props.title }}</h2>
            <p v-if="props.subtitle">{{ props.subtitle }}</p>
          </div>
        </div>
        <button class="icon-btn" type="button" aria-label="关闭" @click="emit('close')"><Icon name="x" /></button>
      </header>
      <div class="modal-body">
        <slot />
      </div>
      <footer v-if="$slots.footer" class="modal-foot">
        <slot name="footer" />
      </footer>
    </section>
  </div>
</template>

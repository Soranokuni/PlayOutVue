<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { vTooltip } from '../../lib/tooltip';
import { t } from '../../i18n';
import AppIcon from '../ui/AppIcon.vue';
import BaseButton from '../ui/BaseButton.vue';

/** What a button of the Brand Kit did, next to that button. It brings itself into view. */
defineProps<{ isProblem: boolean; text: string; detail: string; lines: string[] }>();
const emit = defineEmits<{ (e: 'close'): void }>();

const root = ref<HTMLElement | null>(null);
onMounted(() => root.value?.scrollIntoView({ block: 'nearest' }));
</script>

<template>
  <div ref="root" class="bn" :class="{ 'is-problem': isProblem }" :role="isProblem ? 'alert' : 'status'" data-testid="brand-note">
    <AppIcon :name="isProblem ? 'alert' : 'check'" :size="16" />
    <div class="bn-text">
      <span v-tooltip="detail" :tabindex="detail ? 0 : undefined">{{ text }}</span>
      <ul v-if="lines.length" class="bn-lines">
        <li v-for="line in lines" :key="line">{{ line }}</li>
      </ul>
    </div>
    <BaseButton variant="icon" size="sm" icon="close" :label="t('brand.closeNote')" @click="emit('close')" />
  </div>
</template>

<style scoped>
.bn {
  display: flex;
  align-items: flex-start;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--border-medium);
  border-radius: var(--radius-md);
  background: var(--bg-tertiary);
  color: var(--text-primary);
  font-size: var(--fs-sm);
}
.bn.is-problem {
  border-color: var(--status-error);
}
.bn-text {
  flex: 1;
  min-width: 0;
}
.bn-lines {
  overflow-y: auto;
  max-height: 100px;
  margin: 0;
  padding: 0;
  color: var(--text-secondary);
  font-size: var(--fs-xs);
  list-style: none;
}
</style>

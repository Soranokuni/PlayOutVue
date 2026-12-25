<script setup lang="ts" generic="T extends string">
/** One choice out of a few short ones, in a row. */
defineProps<{
  modelValue: T | null;
  options: ReadonlyArray<{ value: T; label: string }>;
  /** Names the group for screen readers. */
  label: string;
}>();

const emit = defineEmits<{ (e: 'update:modelValue', value: T): void }>();
</script>

<template>
  <div class="segmented" role="group" :aria-label="label">
    <button
      v-for="option in options"
      :key="option.value"
      type="button"
      class="btn btn--ghost btn--sm segment"
      :class="{ 'is-active': option.value === modelValue }"
      :aria-pressed="option.value === modelValue"
      @click="emit('update:modelValue', option.value)"
    >
      {{ option.label }}
    </button>
  </div>
</template>

<style scoped>
.segmented {
  display: inline-flex;
  gap: var(--space-0);
  max-width: 100%;
  padding: var(--space-0);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  background: var(--surface-inset);
}

.segment {
  flex: none;
  height: calc(var(--control-h-sm) - 6px);
  padding: 0 var(--space-2);
  border: 0;
  border-radius: var(--radius-sm);
}

.segment.is-active,
.segment.is-active:hover:not(:disabled) {
  background: var(--accent-primary);
  color: var(--text-on-accent);
}
</style>

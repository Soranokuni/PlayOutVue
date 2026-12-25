<script setup lang="ts">
import { computed, ref } from 'vue';
import { ask } from '@tauri-apps/plugin-dialog';
import BaseButton from './ui/BaseButton.vue';
import { deleteSecret, isKey, secrets, type SecretId } from '../services/secrets';
import { describeErrorMessage } from '../lib/describeError';
import { showToast } from '../lib/toasts';

/**
 * A key in Settings. A saved one is never shown: it can be replaced or deleted. The text typed
 * here is saved with the rest of the dialog.
 */
const props = defineProps<{
  secret: SecretId;
  label: string;
  placeholder: string;
  /** What stops working without it, for the question before Delete. */
  withoutIt: string;
}>();
const draft = defineModel<string>({ required: true });

const inputId = computed(() => `secret-${props.secret}`);
const status = computed(() => secrets.value[props.secret]);
const revealed = ref(false);

const remove = async () => {
  const confirmed = await ask(`${props.withoutIt} The key cannot be brought back.`, {
    title: `Delete the ${props.label}`,
    kind: 'warning',
  });
  if (!confirmed) return;
  try {
    await deleteSecret(props.secret);
    draft.value = '';
    showToast(`${props.label} deleted.`, 'info');
  } catch (error) {
    showToast(`Could not delete the ${props.label}.`, 'error', describeErrorMessage(error, ''));
  }
};
</script>

<template>
  <div class="field">
    <label class="field-label" :for="inputId">{{ label }}</label>
    <div class="input-with-button">
      <input
        :id="inputId"
        v-model.trim="draft"
        class="input"
        :class="{ 'input--invalid': !isKey(draft) }"
        :type="revealed ? 'text' : 'password'"
        autocomplete="off"
        spellcheck="false"
        :placeholder="status.exists ? 'Saved. Type a new one to replace it.' : placeholder"
        :data-testid="inputId"
      />
      <BaseButton v-if="draft" variant="secondary" @click="revealed = !revealed">{{ revealed ? 'Hide' : 'Show' }}</BaseButton>
      <BaseButton v-if="status.exists" variant="secondary" icon="trash" @click="remove">Delete</BaseButton>
    </div>
    <p v-if="!isKey(draft)" class="field-error">A key is one word, without spaces or Greek letters.</p>
    <p v-if="status.problem" class="field-error">{{ status.problem }}</p>
    <p class="field-hint"><slot /></p>
  </div>
</template>

<style scoped>
.input-with-button {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}

.input-with-button .input {
  flex: 1 1 auto;
  min-width: 0;
}
</style>

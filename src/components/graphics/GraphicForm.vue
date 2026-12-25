<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useSettingsStore } from '../../stores/settings';
import {
  saveGraphic,
  updateGraphic,
  type FavoriteNumber,
  type Graphic,
  type GraphicKind,
} from '../../services/graphicsBank';
import { sayAboutGraphic } from '../../composables/graphicsAirActions';
import { activeModalName } from '../../composables/useOperatorShortcuts';
import { contrastWithWhite } from '../../lib/contrast';
import { rawErrorText } from '../../lib/describeError';
import { nameOnScreen } from '../../lib/graphicsAir';
import { t } from '../../i18n';
import BaseButton from '../ui/BaseButton.vue';
import BaseModal from '../ui/BaseModal.vue';
import ModalFooterActions from '../ui/ModalFooterActions.vue';
import SegmentedControl from '../ui/SegmentedControl.vue';
import GraphicPicture from './GraphicPicture.vue';

/** A plain new graphic, until CG Studio can make one. It goes to the bank, never on air. */
const props = defineProps<{ graphics: Graphic[]; folder: string }>();
const emit = defineEmits<{ (e: 'close'): void; (e: 'saved', graphic: Graphic): void }>();

const MODAL = 'graphic-form';
/** The limit of `playout/overlay.html`; of a name in the bank. */
const MAX_TEXT = 300;
const MAX_NAME = 120;

const settings = useSettingsStore();

const kind = ref<GraphicKind>('lower_third');
const title = ref('');
const subtitle = ref('');
/** Empty: the colour that the kind has. */
const color = ref('');
const folder = ref(props.folder);
const favorite = ref<'0' | '1' | '2' | '3' | '4'>('0');
const isSaving = ref(false);
const problem = ref('');

const kinds = computed<Array<{ value: GraphicKind; label: string }>>(() => [
  { value: 'lower_third', label: t('form.kind.lowerThird') },
  { value: 'next_up', label: t('form.kind.nextUp') },
  { value: 'breaking', label: t('form.kind.breaking') },
  { value: 'overlay', label: t('form.kind.corner') },
]);
const favorites = computed(() => [
  { value: '0' as const, label: t('form.noFavorite') },
  ...(['1', '2', '3', '4'] as const).map((value) => ({ value, label: value })),
]);

const folders = computed(() => [...new Set(props.graphics.map((graphic) => graphic.folder).filter(Boolean))]);
const lookColors = computed(() => {
  const look = settings.cgAdvisoryConfig;
  const found = [look.logoBase, look.accentColor, look.accentMid].filter((one) => /^#[0-9a-f]{6}$/i.test(String(one)));
  return [...new Set(found.map((one) => String(one).toLowerCase()))];
});

const content = computed(() => ({
  kind: kind.value,
  data: { title: title.value.trim(), subtitle: subtitle.value.trim() },
  style: { color: color.value },
}));
const isHardToRead = computed(() => !!color.value && contrastWithWhite(color.value) < 3);
const name = computed(() => (content.value.data.title || content.value.data.subtitle).slice(0, MAX_NAME));
const loser = computed(() => props.graphics.find((graphic) => graphic.favorite === Number(favorite.value)));

const save = async () => {
  if (!name.value || isSaving.value) return;
  isSaving.value = true;
  problem.value = '';
  let saved: Graphic;
  try {
    saved = await saveGraphic({ ...content.value, name: name.value, folder: folder.value.trim(), templateId: 'playout/overlay' });
  } catch (error) {
    problem.value = rawErrorText(error) || '-';
    isSaving.value = false;
    return;
  }
  try {
    if (favorite.value !== '0') await updateGraphic(saved.id, { favorite: Number(favorite.value) as FavoriteNumber });
    sayAboutGraphic(t('form.saved', { name: nameOnScreen(saved, []) }), 'success', { hint: saved.name });
  } catch (error) {
    sayAboutGraphic(t('form.savedNoFavorite', { name: nameOnScreen(saved, []) }), 'warning', { detail: rawErrorText(error), hint: saved.name });
  }
  emit('saved', saved);
};

// The name stops the shortcuts of the app, and lets Escape close the form.
onMounted(() => {
  activeModalName.value = MODAL;
});
onUnmounted(() => {
  if (activeModalName.value === MODAL) activeModalName.value = null;
});
watch(activeModalName, (open) => {
  if (open !== MODAL) emit('close');
});
</script>

<template>
  <BaseModal open :title="t('form.title')" :subtitle="t('form.subtitle')" :dismiss-on-backdrop="false" @close="emit('close')">
    <div class="gf">
      <div class="gf-fields">
        <label class="field">
          <span class="field-label">{{ t('form.kind') }}</span>
          <select v-model="kind" class="select" data-testid="form-kind">
            <option v-for="one in kinds" :key="one.value" :value="one.value">{{ one.label }}</option>
          </select>
        </label>
        <label class="field">
          <span class="field-label">{{ t('form.text') }}</span>
          <input v-model="title" class="input" type="text" :maxlength="MAX_TEXT" data-testid="form-title" />
        </label>
        <label class="field">
          <span class="field-label">{{ t('form.smallText') }}</span>
          <input v-model="subtitle" class="input" type="text" :maxlength="MAX_TEXT" data-testid="form-subtitle" />
        </label>
        <div class="field" role="group" :aria-label="t('form.color')">
          <span class="field-label">{{ t('form.color') }}</span>
          <div class="gf-colors">
            <button type="button" class="btn btn--sm" :class="{ 'is-picked': !color }" :aria-pressed="!color" @click="color = ''">
              {{ t('form.colorOfKind') }}
            </button>
            <button
              v-for="one in lookColors"
              :key="one"
              type="button"
              class="btn btn--sm gf-swatch"
              :class="{ 'is-picked': color === one }"
              :aria-pressed="color === one"
              :aria-label="t('form.colorFromLook', { color: one })"
              :title="t('form.colorFromLook', { color: one })"
              :style="{ background: one }"
              @click="color = one"
            ></button>
            <input
              class="gf-picker"
              type="color"
              :value="color || lookColors[0] || '#334155'"
              :aria-label="t('form.colorOther')"
              :title="t('form.colorOther')"
              data-testid="form-color"
              @input="color = ($event.target as HTMLInputElement).value"
            />
          </div>
          <span v-if="isHardToRead" class="gf-warning" role="status" data-testid="form-hard-to-read">{{ t('form.hardToRead') }}</span>
        </div>
      </div>

      <div class="gf-side">
        <GraphicPicture class="gf-picture" :content="content" />
        <label class="field">
          <span class="field-label">{{ t('form.folder') }}</span>
          <input v-model="folder" class="input" type="text" list="graphic-folders" :maxlength="MAX_NAME" data-testid="form-folder" />
          <datalist id="graphic-folders"><option v-for="one in folders" :key="one" :value="one"></option></datalist>
        </label>
        <div class="field">
          <span class="field-label">{{ t('form.favorite') }}</span>
          <SegmentedControl v-model="favorite" class="gf-favorite" :options="favorites" :label="t('form.favorite')" />
          <span v-if="loser" class="field-hint">{{ t('form.favoriteTaken', { number: favorite, name: loser.name }) }}</span>
        </div>
      </div>
    </div>
    <p v-if="problem" class="field-error" role="alert">{{ t('form.notSaved') }} {{ problem }}</p>

    <template #footer>
      <ModalFooterActions>
        <template #secondary>
          <BaseButton @click="emit('close')">{{ t('common.cancel') }}</BaseButton>
        </template>
        <template #primary>
          <BaseButton variant="primary" icon="save" :disabled="!name" :loading="isSaving" data-testid="form-save" @click="save">
            {{ t('form.save') }}
          </BaseButton>
        </template>
      </ModalFooterActions>
    </template>
  </BaseModal>
</template>

<style scoped>
.gf {
  display: flex;
  gap: var(--space-4);
}
.gf-fields,
.gf-side {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  min-width: 0;
}
.gf-fields {
  flex: 1;
}
.gf-side {
  width: 300px;
}
.gf-picture {
  --picture-w: 300;
}
.gf-colors {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
}
.gf-swatch {
  width: var(--control-h-sm);
  padding: 0;
}
.gf-colors .is-picked {
  border-color: var(--accent-primary);
  box-shadow: var(--focus-ring);
}
.gf-picker {
  width: 44px;
  height: var(--control-h-sm);
  padding: 0;
  border: 1px solid var(--border-medium);
  border-radius: var(--radius-md);
  background: transparent;
  cursor: pointer;
}
.gf-warning {
  color: var(--status-warning);
  font-size: var(--fs-xs);
}
.gf-favorite {
  align-self: flex-start;
}
</style>

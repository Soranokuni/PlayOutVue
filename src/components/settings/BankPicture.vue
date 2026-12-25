<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { assetData } from '../../services/graphicsBank';
import { t } from '../../i18n';

/**
 * A picture of the bank, in its own proportions. Always an `<img>`: an SVG in one runs nothing and
 * loads nothing. The data URL goes with the component, so there is nothing to release.
 */
const props = defineProps<{ sha256: string; name: string }>();

const url = ref('');
const isLost = ref(false);
let isGone = false;

onMounted(async () => {
  try {
    const { mime, base64 } = await assetData(props.sha256);
    if (!isGone) url.value = `data:${mime};base64,${base64}`;
  } catch {
    isLost.value = true;
  }
});
onBeforeUnmount(() => {
  isGone = true;
});
</script>

<template>
  <span v-if="isLost" class="bp-lost">{{ name }}<br />{{ t('brand.pictureLost') }}</span>
  <img v-else-if="url" class="bp-image" :src="url" :alt="name" draggable="false" @error="isLost = true" />
</template>

<style scoped>
.bp-image {
  max-width: 100%;
  max-height: 100%;
  min-width: 0;
  min-height: 0;
  object-fit: contain;
}
.bp-lost {
  overflow: hidden;
  max-height: 100%;
  font-size: var(--fs-xs);
  text-align: center;
  overflow-wrap: anywhere;
}
</style>

<script lang="ts">
/** A kit can have 100 MB of pictures: they are not all read together. */
const MAX_READS = 4;
let reads = 0;
const waiting: (() => void)[] = [];
const readNext = () => {
  while (reads < MAX_READS && waiting.length) {
    reads++;
    waiting.shift()!();
  }
};
</script>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { assetData } from '../../services/graphicsBank';
import { t } from '../../i18n';

/**
 * A picture of the bank, in its own proportions. Always an `<img>`: an SVG in one runs nothing and
 * loads nothing. It is read when it first comes near the view. The data URL goes with the
 * component, so there is nothing to release.
 */
const props = defineProps<{ sha256: string; name: string }>();

const url = ref('');
const isLost = ref(false);
const place = ref<HTMLElement | null>(null);
let observer: IntersectionObserver | null = null;
let isReading = false;
let isGone = false;

const endRead = () => {
  if (!isReading) return;
  isReading = false;
  reads--;
  readNext();
};
const read = async () => {
  isReading = true;
  try {
    const { mime, base64 } = await assetData(props.sha256);
    if (!isGone) url.value = `data:${mime};base64,${base64}`;
  } catch {
    isLost.value = true;
  } finally {
    endRead();
  }
};
const see = () => {
  observer?.disconnect();
  waiting.push(read);
  readNext();
};

onMounted(() => {
  if (typeof IntersectionObserver === 'undefined') {
    see();
    return;
  }
  // The margin counts only from the element that scrolls.
  observer = new IntersectionObserver(
    (entries) => {
      if (entries.some((entry) => entry.isIntersecting)) see();
    },
    { root: place.value!.closest('.settings-pane'), rootMargin: '200px' },
  );
  observer.observe(place.value!);
});
onBeforeUnmount(() => {
  isGone = true;
  observer?.disconnect();
  const at = waiting.indexOf(read);
  if (at >= 0) waiting.splice(at, 1);
  endRead();
});
</script>

<template>
  <span v-if="isLost" class="bp-lost">{{ name }}<br />{{ t('brand.pictureLost') }}</span>
  <img v-else-if="url" class="bp-image" :src="url" :alt="name" draggable="false" @error="isLost = true" />
  <span v-else ref="place"></span>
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

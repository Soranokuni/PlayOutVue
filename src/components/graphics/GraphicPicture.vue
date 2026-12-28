<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useSettingsStore } from '../../stores/settings';
import { drawPreview, fitOf, overlayPreview } from '../../lib/graphicsAir';

/**
 * A graphic as it looks on air, small, drawn with the code of its page over a neutral picture. It
 * is drawn when it is first scrolled into view; until then nothing is read for it.
 */
export interface PictureContent {
  kind: string;
  data: Record<string, unknown>;
  style: Record<string, unknown>;
}

export type Fit = ReturnType<typeof fitOf>;

/** `beside`: what is up at the same time, in other places. */
const props = defineProps<{ content?: PictureContent; beside?: PictureContent[] }>();
const emit = defineEmits<{ (e: 'seen'): void; (e: 'fit', fit: Fit): void }>();

const settings = useSettingsStore();
const frame = ref<HTMLElement | null>(null);
const screen = ref<HTMLElement | null>(null);
const isSeen = ref(false);
let observer: IntersectionObserver | null = null;

const see = () => {
  observer?.disconnect();
  isSeen.value = true;
  emit('seen');
};

let draws = 0;
const draw = async () => {
  const mine = ++draws;
  const content = props.content;
  if (!isSeen.value) return;
  if (!content) {
    screen.value?.replaceChildren();
    return;
  }
  const previewOf = (one: PictureContent) => overlayPreview(one.kind, one.data, one.style, settings.cgAdvisoryConfig);
  const [preview, below] = [previewOf(content), (props.beside ?? []).map(previewOf)];
  // The texts are measured, so the letters they need have to be there.
  await document.fonts?.load('700 88px Inter', [preview, ...below].map((one) => one.title + one.subtitle).join('')).catch(() => {});
  if (mine !== draws || !screen.value) return;
  drawPreview(screen.value, preview, below);
  emit('fit', fitOf(screen.value));
};

watch([isSeen, () => props.content, () => props.beside, () => settings.cgAdvisoryConfig], draw, { flush: 'post' });

onMounted(() => {
  if (typeof IntersectionObserver === 'undefined') {
    see();
    return;
  }
  observer = new IntersectionObserver((entries) => {
    if (entries.some((entry) => entry.isIntersecting)) see();
  });
  observer.observe(frame.value!);
});

onBeforeUnmount(() => {
  draws += 1;
  observer?.disconnect();
});
</script>

<template>
  <span ref="frame" class="picture">
    <span ref="screen" class="picture-screen" aria-hidden="true"></span>
    <slot />
  </span>
</template>

<style scoped>
/* `--picture-w` is the width in pixels, without a unit: a scale cannot be made from lengths. */
.picture {
  position: relative;
  display: block;
  width: calc(var(--picture-w) * 1px);
  aspect-ratio: 16 / 9;
  overflow: hidden;
  border-radius: var(--radius-sm);
  background: var(--still);
  contain: strict;
}

.picture-screen {
  position: absolute;
  top: 0;
  left: 0;
  width: 1920px;
  height: 1080px;
  transform: scale(calc(var(--picture-w) / 1920));
  transform-origin: 0 0;
  text-align: left;
  pointer-events: none;
}
</style>

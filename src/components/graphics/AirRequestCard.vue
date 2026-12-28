<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue';
import { t } from '../../i18n';
import { contrastWithWhite } from '../../lib/contrast';
import { graphicLayerOf, isSamePlace, type AirGraphic } from '../../lib/graphicsAir';
import { vTooltip } from '../../lib/tooltip';
import { minutes } from '../../lib/minutes';
import { usePanelLayout } from '../../composables/usePanelLayout';
import { graphicsOnAir, onGraphicsAir } from '../../services/graphicsAir';
import { getGraphic } from '../../services/graphicsBank';
import { airRequests, openedRequest, programName, type AirRequest } from '../../services/mcpRequests';
import { answerWithAir, answerWithNo, answerWithSave } from '../../composables/airRequestActions';
import { useSettingsStore } from '../../stores/settings';
import AppIcon from '../ui/AppIcon.vue';
import BaseModal from '../ui/BaseModal.vue';
import GraphicPicture, { type Fit, type PictureContent } from './GraphicPicture.vue';

/**
 * A program asks for a graphic to go on air. The card sits under the library, so it covers no
 * control, and it never takes the focus. Only the mouse says yes: a key that was meant for
 * something else cannot.
 */
const props = defineProps<{ rail: boolean }>();
const settings = useSettingsStore();
const { leftWidth, libraryCollapsed, toggleLibraryCollapsed } = usePanelLayout();

/** The buttons of a card that has just come in answer to nothing: the click was for the one before it. */
const ARM_AFTER_MS = 800;
/** A window lower than this shows one line, and the card on a click. */
const TALL_PX = 900;

const request = computed(() => airRequests.value[0] ?? null);
const others = computed(() => airRequests.value.length - 1);
const content = computed<PictureContent | null>(() => (request.value ? request.value.subject : null));

const now = ref(performance.now());
const isArmed = ref(false);
const isBig = ref(false);
/** How the texts came out in the picture. */
const fit = ref<Fit | null>(null);
const height = ref(window.innerHeight);
let tick: ReturnType<typeof setInterval> | undefined;
let arm: ReturnType<typeof setTimeout> | undefined;

watch(() => request.value?.id, (id) => {
  clearInterval(tick);
  isBig.value = false;
  fit.value = null;
  if (!id) return;
  now.value = performance.now();
  tick = setInterval(() => { now.value = performance.now(); }, 500);
}, { immediate: true });

const leftSeconds = computed(() => Math.max(0, Math.ceil(((request.value?.endsAt ?? 0) - now.value) / 1000)));
const left = computed(() => minutes(leftSeconds.value));
/** The answer on its way. Its second click is not an answer to anything. */
const answered = ref<string | null>(null);
const canAnswer = computed(() => isArmed.value && answered.value !== request.value?.id && request.value?.state === 'waiting' && leftSeconds.value > 0);
const isLine = computed(() => {
  if (openedRequest.value === request.value?.id) return false;
  return settings.airRequestView === 'auto' ? height.value < TALL_PX : settings.airRequestView === 'line';
});

// Also when the card opens from its line, or the library unfolds: a second click is for what was there.
watch([() => request.value?.id, isLine, libraryCollapsed], () => {
  clearTimeout(arm);
  isArmed.value = false;
  if (request.value) arm = setTimeout(() => { isArmed.value = true; }, ARM_AFTER_MS);
}, { immediate: true });

const who = computed(() => programName(request.value?.client ?? ''));

const onAir = shallowRef<AirGraphic[]>([]);
const contents = shallowRef(new Map<string, PictureContent>());
const keyOf = (graphic: AirGraphic) => `${graphic.id} ${graphic.version}`;
const readOnAir = async (next: AirGraphic[]) => {
  onAir.value = next;
  const read = await Promise.all(next.map(async (graphic) => {
    const known = contents.value.get(keyOf(graphic));
    return [keyOf(graphic), known ?? (await getGraphic(graphic.id, graphic.version).catch(() => null))] as const;
  }));
  if (onAir.value !== next) return;
  contents.value = new Map(read.filter((entry): entry is [string, PictureContent] => !!entry[1]));
};
const picturesOf = (graphics: AirGraphic[]) => graphics.flatMap((graphic) => contents.value.get(keyOf(graphic)) ?? []);

const layer = computed(() => (request.value ? graphicLayerOf(request.value.subject.kind) : null));
const isDown = computed(() => request.value?.wish === 'down');
const leaves = computed(() => onAir.value.filter((up) => layer.value && isSamePlace(up.layer, layer.value) && (isDown.value || up.id !== request.value?.subject.id)));
const stays = computed(() => onAir.value.filter((up) => !layer.value || !isSamePlace(up.layer, layer.value)));
const after = computed(() => [...picturesOf(stays.value), ...(isDown.value || !content.value ? [] : [content.value])]);
const before = computed(() => picturesOf(onAir.value));

const warning = computed(() => {
  if (isDown.value || !request.value) return '';
  const color = request.value.subject.style.color;
  if (fit.value === 'cut') return t('ask.cut');
  if (typeof color === 'string' && color && contrastWithWhite(color) < 3) return t('form.hardToRead');
  return fit.value === 'small' ? t('ask.small') : '';
});

const width = computed(() => Math.min(360, leftWidth.value - 26) * (height.value < 760 ? 0.78 : 1));
const bigWidth = computed(() => Math.min(1100, Math.round(window.innerWidth * 0.8)));

const answer = async (how: (asked: AirRequest) => Promise<void>) => {
  const asked = request.value;
  if (!canAnswer.value || !asked) return;
  answered.value = asked.id;
  await how(asked);
  if (answered.value === asked.id) answered.value = null;
};
/** A key gives a click without a count. */
const yes = (event: MouseEvent) => {
  if (event.detail !== 0) void answer((asked) => answerWithAir(asked, onAir.value));
};
const save = () => void answer(answerWithSave);
const no = () => void answer(answerWithNo);

const onResize = () => { height.value = window.innerHeight; };
let stop: (() => void) | null = null;
let isGone = false;
onMounted(async () => {
  window.addEventListener('resize', onResize);
  let hasHeard = false;
  const unlisten = await onGraphicsAir((next) => { hasHeard = true; void readOnAir(next); });
  if (isGone) return unlisten();
  stop = unlisten;
  const first = await graphicsOnAir();
  // What came meanwhile is newer.
  if (!hasHeard) void readOnAir(first);
});
onUnmounted(() => {
  isGone = true;
  window.removeEventListener('resize', onResize);
  clearInterval(tick);
  clearTimeout(arm);
  stop?.();
});
</script>

<template>
  <button
    v-if="request && props.rail"
    type="button"
    class="btn ar-rail"
    data-testid="air-request-rail"
    :aria-label="t('ask.count', { count: airRequests.length })"
    v-tooltip="t('ask.count', { count: airRequests.length })"
    @click="toggleLibraryCollapsed"
  >
    <b>{{ airRequests.length }}</b>
    <AppIcon name="graphic" :size="16" />
  </button>

  <button v-else-if="request && isLine" type="button" class="btn ar ar-line" data-testid="air-request-line" @click="openedRequest = request.id">
    <span class="ar-who">{{ who }}</span>
    <span class="ar-line-text">
      <b>{{ request.subject.name }}</b>
      <span>{{ isDown ? t('ask.wantsDown') : t('ask.wantsUp') }}</span>
    </span>
    <em v-if="others">+{{ others }}</em>
    <span class="ar-left">{{ t('ask.ends', { left }) }}</span>
    <u>{{ t('ask.look') }}</u>
  </button>

  <section v-else-if="request" :key="request.id" class="ar" role="region" aria-live="polite" :aria-label="t('ask.count', { count: airRequests.length })" data-testid="air-request">
    <header>
      <span class="ar-who">{{ who }}</span>
      <div>
        <b>{{ isDown ? t('ask.wantsDown') : t('ask.wantsUp') }}</b>
        <span v-tooltip="request.subject.name">{{ request.subject.name }}</span>
      </div>
      <em v-if="others" v-tooltip="t('ask.more', { count: others })">+{{ others }}</em>
      <span class="ar-left" :class="{ 'is-soon': leftSeconds <= 15 }">{{ t('ask.ends', { left }) }}</span>
    </header>
    <p v-if="request.message" class="ar-say">«{{ request.message }}»</p>
    <button type="button" class="btn ar-big" :aria-label="t('ask.big')" v-tooltip="t('ask.big')" @click="isBig = true">
      <GraphicPicture :content="after[after.length - 1]" :beside="after.slice(0, -1)" :style="{ '--picture-w': width }" @fit="fit = $event">
        <span class="ar-tag">{{ isDown ? t('ask.ifDown') : t('bar.ifYouAirIt') }}</span>
      </GraphicPicture>
    </button>
    <div class="ar-now">
      <GraphicPicture v-if="height >= 760" :content="before[before.length - 1]" :beside="before.slice(0, -1)" :style="{ '--picture-w': 112, flex: 'none' }">
        <span class="ar-tag">{{ t('ask.now') }}</span>
      </GraphicPicture>
      <p>
        <span>{{ leaves.length ? t('ask.leaves', { names: leaves.map((up) => up.name).join(', ') }) : t('ask.nothingLeaves') }}</span>
        <span v-if="warning" class="ar-warning" data-testid="air-request-warning"><AppIcon name="alert" :size="12" />{{ warning }}</span>
      </p>
    </div>
    <footer>
      <button type="button" class="btn ar-yes" data-testid="air-request-yes" :disabled="!canAnswer" @click="yes">
        {{ request.state === 'going' ? t('ask.going') : isDown ? t('ask.takeDown') : t('ask.toAir') }}
      </button>
      <button v-if="!isDown" type="button" class="btn btn--secondary" data-testid="air-request-save" :disabled="!canAnswer" v-tooltip="t('ask.saveHint')" @click="save">{{ t('form.save') }}</button>
      <button type="button" class="btn btn--ghost" data-testid="air-request-no" :disabled="!canAnswer" @click="no">{{ t('ask.no') }}</button>
    </footer>
    <BaseModal :open="isBig" size="xl" :title="request.subject.name" :kicker="who" @close="isBig = false">
      <GraphicPicture :content="after[after.length - 1]" :beside="after.slice(0, -1)" :style="{ '--picture-w': bigWidth, margin: 'auto' }" />
    </BaseModal>
  </section>
</template>

<style scoped>
.ar {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-3);
  border: 0;
  border-top: 2px solid var(--accent-purple);
  border-radius: 0 0 var(--radius-xl) var(--radius-xl);
  background: var(--surface-panel-header);
  color: var(--text-primary);
  font-family: var(--font-ui);
  font-size: var(--fs-xs);
}
.ar header { display: flex; align-items: center; gap: var(--space-2); }
.ar header div { flex: 1; min-width: 0; line-height: 1.35; }
.ar header div b, .ar header div span { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ar header div b { font-size: var(--fs-sm); }
.ar header div span { color: var(--text-secondary); }
.ar em { font-style: normal; font-weight: var(--fw-bold); color: var(--accent-purple); }
.ar-who { flex: none; max-width: 45%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding: var(--space-1) var(--space-2); border-radius: var(--radius-sm); background: var(--accent-purple); color: var(--bg-primary); font-weight: var(--fw-bold); }
.ar-left { font-family: var(--font-mono); color: var(--text-secondary); white-space: nowrap; }
.ar-left.is-soon { color: var(--status-warning); }
/* What a program wrote: three lines, whatever its length. */
.ar-say { margin: 0; color: var(--text-secondary); line-height: 1.4; overflow-wrap: anywhere; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 3; overflow: hidden; }
.ar-big { align-self: center; height: auto; padding: 0; border: 0; background: none; cursor: zoom-in; }
.ar-tag { position: absolute; left: 0; top: 0; padding: var(--space-1); border-radius: 0 0 var(--radius-sm) 0; background: var(--still-scrim); color: var(--still-text); font: var(--fw-bold) var(--fs-xs)/var(--lh-none) var(--font-ui); }
.ar-now { display: flex; gap: var(--space-2); }
.ar-now p { margin: 0; min-width: 0; line-height: 1.4; }
.ar-now p > span { display: block; overflow-wrap: anywhere; }
.ar-now p > .ar-warning { display: flex; gap: var(--space-1); margin-top: var(--space-1); color: var(--status-warning); line-height: 1.3; }
.ar footer { display: flex; gap: var(--space-2); }
.ar footer .btn { height: var(--control-h-md); padding: 0 var(--space-2); font-size: var(--fs-xs); }
.ar-yes { flex: 1; border-color: transparent; background: var(--status-onair); color: var(--text-on-danger); }
.ar-yes:hover:not(:disabled) { border-color: transparent; background: color-mix(in srgb, var(--status-onair) 86%, var(--text-on-danger)); }
.ar-line { flex-direction: row; align-items: center; width: 100%; height: auto; padding: var(--space-2) var(--space-3); text-align: left; cursor: pointer; }
.ar-line-text { flex: 1; min-width: 0; line-height: 1.25; }
.ar-line-text b, .ar-line-text span { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ar-rail { display: grid; place-items: center; gap: var(--space-1); width: 32px; height: auto; margin: var(--space-2) auto; padding: var(--space-2) 0; border: 1px solid var(--accent-purple); border-radius: var(--radius-md); background: var(--bg-active); color: var(--text-primary); cursor: pointer; }
</style>

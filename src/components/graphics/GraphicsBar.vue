<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useSettingsStore } from '../../stores/settings';
import { useRundownStore } from '../../stores/rundown';
import { isPlayoutConnected, isPlayoutPlaying } from '../../services/playout';
import type { Graphic } from '../../services/graphicsBank';
import { graphicLayerOf, nameOnScreen } from '../../lib/graphicsAir';
import { vTooltip } from '../../lib/tooltip';
import { useGraphicsBar } from '../../composables/useGraphicsBar';
import { setGraphicsBarView } from '../../composables/graphicsBarControl';
import { t, type MessageKey } from '../../i18n';
import AppIcon from '../ui/AppIcon.vue';
import BaseButton from '../ui/BaseButton.vue';
import Kbd from '../ui/Kbd.vue';
import SegmentedControl from '../ui/SegmentedControl.vue';
import GraphicForm from './GraphicForm.vue';
import GraphicPicture from './GraphicPicture.vue';

/**
 * The graphics bar. One click arms a graphic for 6 s, the second takes it, a click on one that is
 * on air takes it off. It exists only while it is open: closed, nothing of it is loaded.
 */
const settings = useSettingsStore();
const rundown = useRundownStore();

/** A tab is a folder; '★' is the favourites. No folder of the bank has an empty name. */
const FAVORITES = '★';
const tab = ref(FAVORITES);
const query = ref('');
const showForm = ref(false);

const showFavorites = () => {
  tab.value = FAVORITES;
  query.value = '';
};

const { graphics, isLoaded, bankProblem, load, onAir, onAirIds, armed, replaced, busy, press, lower, contents, readContent } =
  useGraphicsBar(showFavorites);

const isNames = computed(() => settings.graphicsBarView === 'names');

/** In the order they were first used. */
const folders = computed(() => {
  const oldestFirst = [...graphics.value].sort((a, b) => a.createdAt - b.createdAt);
  return [...new Set(oldestFirst.map((graphic) => graphic.folder))].sort((a, b) => Number(!a) - Number(!b));
});
const tabs = computed(() => [
  { value: FAVORITES, label: t('bar.favorites') },
  ...folders.value.map((folder) => ({ value: folder, label: folder || t('bar.noFolder') })),
]);

// A folder that has gone, or a bank without favourites, must not look like an empty bank.
watch(graphics, (list, before) => {
  const isGone = tab.value !== FAVORITES && !folders.value.includes(tab.value);
  const isFirst = !before.length && tab.value === FAVORITES && !list.some((graphic) => graphic.favorite);
  if (isGone || isFirst) tab.value = list.some((graphic) => graphic.favorite) ? FAVORITES : (folders.value[0] ?? FAVORITES);
});

const plain = (text: string) =>
  text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/ς/g, 'σ');

const cards = computed(() => {
  const words = plain(query.value).split(/\s+/).filter(Boolean);
  if (words.length) {
    return graphics.value.filter((graphic) => {
      const text = plain([graphic.name, graphic.folder, ...graphic.tags].join(' '));
      return words.every((word) => text.includes(word));
    });
  }
  if (tab.value !== FAVORITES) return graphics.value.filter((graphic) => graphic.folder === tab.value);
  return graphics.value.filter((graphic) => graphic.favorite).sort((a, b) => a.favorite! - b.favorite!);
});

const nothing = computed<MessageKey | null>(() => {
  if (!isLoaded.value || cards.value.length) return null;
  if (query.value.trim()) return 'bar.noMatch';
  return graphics.value.length ? 'bar.noFavorites' : 'bar.empty';
});

const placeOf = (graphic: Graphic): { label: string; exact: string } => {
  if (graphicLayerOf(graphic.kind) !== 38) return { label: t('card.place.title'), exact: t('card.place.title') };
  // With the badge at the bottom the corner is free up to the top.
  return String(settings.cgAdvisoryConfig.anchorPosition).startsWith('bottom')
    ? { label: t('card.place.cornerFree'), exact: t('card.place.cornerFreeExact') }
    : { label: t('card.place.corner'), exact: t('card.place.cornerExact') };
};

/** Under the card of the armed graphic, when something goes away for it. */
const replacesIn = (graphic: Graphic) =>
  armed.value?.id === graphic.id && replaced.value.length
    ? t('card.replaces', { name: replaced.value.map((up) => nameOnScreen(up, [...onAir.value, graphic])).join(', ') })
    : '';
const hintOf = (graphic: Graphic) =>
  [graphic.name, placeOf(graphic).exact, ...(replacesIn(graphic) ? replaced.value.map((up) => t('card.replaces', { name: up.name })) : [])].join('\n');

const rating = computed(() => {
  const playlist = rundown.onAirPlaylist;
  const row = isPlayoutConnected.value && isPlayoutPlaying.value ? playlist?.items[playlist.currentPlayingIndex] : undefined;
  return row && row.complianceRating !== 'none' ? row.complianceRating : null;
});
const hasLogo = computed(() => isPlayoutConnected.value && settings.cg.stationIdEnabled);

/** Enter and Space on a button come as a click without detail. They only arm. */
const onCard = (graphic: Graphic, event: MouseEvent) => press(graphic, event.detail === 0);

const pickTab = (value: string) => {
  tab.value = value;
  query.value = '';
};

/** The wheel moves a row sideways. */
const onWheel = (event: WheelEvent) => {
  const row = event.currentTarget as HTMLElement;
  if (row.scrollWidth <= row.clientWidth || !event.deltaY) return;
  event.preventDefault();
  row.scrollLeft += event.deltaY;
};

const bar = ref<HTMLElement | null>(null);

/** Moves the row sideways, and nothing else, until the item shows. */
const bringIntoView = (row: string, item: string) => {
  const box = bar.value?.querySelector(row);
  const found = box?.querySelector(item);
  if (!box || !found) return;
  const [outer, inner] = [box.getBoundingClientRect(), found.getBoundingClientRect()];
  const [left, right] = [inner.left - outer.left, inner.right - outer.right];
  const by = left < 0 ? left : Math.min(left, Math.max(0, right));
  if (by) box.scrollBy({ left: by, behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
};

watch([() => armed.value?.id, replaced], () => armed.value && bringIntoView('.gb-cards', '.is-armed'), { flush: 'post' });

// Also when the row gets narrower for a chip, or the names of the tabs change with the language.
const showTab = () => bringIntoView('.gb-folders', '.is-active');
watch([tab, query], showTab, { flush: 'post' });
let tabsObserver: ResizeObserver | null = null;
onMounted(() => {
  if (typeof ResizeObserver === 'undefined') return;
  tabsObserver = new ResizeObserver(showTab);
  const row = bar.value!.querySelector('.gb-folders')!;
  tabsObserver.observe(row);
  tabsObserver.observe(row.firstElementChild!);
});
onBeforeUnmount(() => tabsObserver?.disconnect());

// A chip that goes away with the focus gives it to the next one, or to the button that closes the bar.
watch(onAir, async (now, before) => {
  const chips = () => [...(bar.value?.querySelectorAll<HTMLElement>('.gb-chip') ?? [])];
  const index = chips().indexOf(document.activeElement as HTMLElement);
  if (index < 0 || now.some((up) => up.layer === before[index]?.layer)) return;
  await nextTick();
  (chips()[index] ?? bar.value?.querySelector<HTMLElement>('.gb-close'))?.focus({ preventScroll: true });
});

/** Enter that is held down does not go on to what gets the focus next. */
const onHeldEnter = (event: KeyboardEvent) => {
  if (event.repeat) event.preventDefault();
};

const onSaved = (graphic: Graphic) => {
  showForm.value = false;
  pickTab(graphic.folder);
  void load();
};
</script>

<template>
  <section ref="bar" class="gb" :class="{ 'is-names': isNames }" data-command-scope="graphics" :aria-label="t('bar.title')">
    <div v-if="isNames && armed" class="gb-preview" data-testid="graphic-preview">
      <GraphicPicture :content="contents.get(armed.id)">
        <span class="gb-preview-tag">{{ t('bar.ifYouAirIt') }}</span>
      </GraphicPicture>
    </div>

    <div class="gb-top" @keydown.enter="onHeldEnter">
      <div class="gb-folders" @wheel="onWheel">
        <SegmentedControl :model-value="query.trim() ? null : tab" :options="tabs" :label="t('bar.folders')" @update:model-value="pickTab" />
      </div>
      <div class="gb-find" :class="{ 'is-used': query }">
        <input v-model="query" class="input gb-search" type="search" :placeholder="t('bar.search')" :aria-label="t('bar.search')" />
        <AppIcon name="search" :size="14" />
      </div>
      <div class="gb-now" data-testid="graphics-now">
        <span v-if="!isPlayoutConnected" class="gb-no-engine"><AppIcon name="alert" :size="14" />{{ t('bar.noEngine') }}</span>
        <span v-else class="gb-now-label">{{ t('bar.onAirNow') }}</span>
        <span v-if="hasLogo" v-tooltip="t('bar.logoHint')" class="gb-locked"><AppIcon name="lock" :size="12" />{{ t('bar.logo') }}</span>
        <span v-if="rating" v-tooltip="t('bar.ratingHint')" class="gb-locked" :style="{ borderColor: `var(--rating-${rating})` }">
          <AppIcon name="lock" :size="12" />{{ t('bar.rating', { rating: rating.toUpperCase() }) }}
        </span>
        <button
          v-for="graphic in onAir"
          :key="graphic.layer"
          v-tooltip="{ text: t('bar.lower', { name: graphic.name }) }"
          type="button"
          class="btn gb-chip"
          :aria-label="t('bar.lower', { name: graphic.name })"
          @click="lower(graphic)"
        >
          <span class="gb-dot" aria-hidden="true"></span>
          <span class="gb-chip-name">{{ nameOnScreen(graphic, onAir) }}</span>
          <AppIcon name="close" :size="12" />
        </button>
        <span v-if="onAir.length" v-tooltip="{ text: t('bar.allDownHint'), shortcut: 'Ctrl+0' }"><Kbd>Ctrl+0</Kbd></span>
      </div>
      <BaseButton
        v-tooltip="{ text: t('bar.close'), shortcut: 'Ctrl+G' }"
        class="gb-close"
        variant="icon"
        size="sm"
        icon="chevron-down"
        :label="t('bar.close')"
        @click="setGraphicsBarView('closed')"
      />
    </div>

    <div v-if="bankProblem" class="gb-cards gb-problem" role="alert">
      <AppIcon name="alert" />
      <span v-tooltip="{ text: bankProblem }">{{ t('bar.bankProblem') }} <small>{{ bankProblem }}</small></span>
      <BaseButton size="sm" icon="refresh" @click="load">{{ t('common.retry') }}</BaseButton>
    </div>

    <div v-else class="gb-cards custom-scroll" @wheel="onWheel">
      <button
        v-for="graphic in cards"
        :key="graphic.id"
        v-tooltip="{ text: hintOf(graphic) }"
        type="button"
        class="btn gb-card"
        :class="{ 'is-onair': onAirIds.has(graphic.id), 'is-armed': armed?.id === graphic.id }"
        :aria-busy="busy.has(graphic.id) || undefined"
        :data-graphic-id="graphic.id"
        @click="onCard(graphic, $event)"
      >
        <GraphicPicture v-if="!isNames" :content="contents.get(graphic.id)" @seen="readContent(graphic)">
          <span v-if="onAirIds.has(graphic.id)" class="gb-state is-onair">{{ t('card.onAir') }}</span>
          <span v-else-if="armed?.id === graphic.id" class="gb-state is-armed">{{ t('card.again') }}</span>
        </GraphicPicture>
        <span class="gb-name">
          <template v-if="isNames">
            <span v-if="onAirIds.has(graphic.id)" class="gb-state is-onair">{{ t('card.onAir') }}</span>
            <span v-else-if="armed?.id === graphic.id" class="gb-state is-armed">{{ t('card.again') }}</span>
          </template>
          <span class="gb-name-text">{{ graphic.name }}</span>
        </span>
        <span class="gb-place">
          <b v-if="replacesIn(graphic)" class="gb-replaces">{{ replacesIn(graphic) }}</b>
          <span v-else-if="!isNames" class="gb-place-text">{{ placeOf(graphic).label }}</span>
          <Kbd v-if="graphic.favorite">Ctrl+{{ graphic.favorite }}</Kbd>
        </span>
      </button>
      <p v-if="nothing" class="gb-nothing">{{ t(nothing) }}</p>
      <button type="button" class="btn gb-card gb-new" @click="showForm = true">
        <AppIcon name="plus" :size="isNames ? 14 : 20" /><span>{{ t('bar.new') }}</span>
      </button>
    </div>

    <GraphicForm
      v-if="showForm"
      :graphics="graphics"
      :folder="tab === FAVORITES ? '' : tab"
      @close="showForm = false"
      @saved="onSaved"
    />
  </section>
</template>

<style scoped>
.gb {
  --picture-w: 164;
  /* The borders and paddings of a card, its picture, its name and its place. */
  --card-h: calc(4px + 2 * var(--space-1) + var(--picture-w) * 0.5625px + var(--fs-xs) * var(--lh-body) + 20px + 2 * var(--space-0));
  position: relative;
  flex: none;
  padding: var(--space-2) var(--space-3);
  border-top: 1px solid var(--border-medium);
  background: var(--surface-panel-header);
}

.gb-top {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin-bottom: var(--space-2);
}

/* When there is no room, first the search shrinks to its icon, then the chips get shorter, and only
   then the tabs are cut: the wheel reaches the rest. The large factors make them give way in turn. */
.gb-folders {
  flex: 0 1 auto;
  min-width: 96px;
  overflow-x: auto;
  scrollbar-width: none;
}
.gb-folders :deep(.segmented) {
  max-width: none;
}

.gb-find {
  position: relative;
  flex: 0 10000000 190px;
  min-width: var(--control-h-sm);
  margin-right: auto;
  container-type: inline-size;
}
.gb-find:focus-within,
.gb-find.is-used {
  flex-shrink: 0;
}
.gb-find .app-icon {
  position: absolute;
  top: 50%;
  left: calc((var(--control-h-sm) - 14px) / 2);
  transform: translateY(-50%);
  color: var(--text-secondary);
  pointer-events: none;
}
.gb-search {
  display: block;
  height: var(--control-h-sm);
  padding: 0 var(--space-1) 0 var(--control-h-sm);
}
/* No room for the words: only the icon. */
@container (max-width: 130px) {
  .gb-search {
    width: var(--control-h-sm);
    padding-right: 0;
    cursor: pointer;
  }
}

/* Its parts stand in the row themselves, so that each gives way in its turn. */
.gb-now {
  display: contents;
  font-size: var(--fs-xs);
}
.gb-now > * {
  flex: none;
}
.gb-now-label {
  color: var(--text-secondary);
  white-space: nowrap;
}
.gb-no-engine {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  color: var(--status-warning);
  white-space: nowrap;
}

.gb-locked {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  padding: var(--space-0) var(--space-2);
  border: 1px solid var(--border-medium);
  border-radius: var(--radius-sm);
  line-height: var(--lh-tight);
  white-space: nowrap;
}
.gb-locked .app-icon {
  color: var(--text-secondary);
}

.gb-now > .gb-chip {
  flex: 0 1000 auto;
  min-width: 90px;
}
.gb-chip {
  gap: var(--space-1);
  height: 22px;
  padding: 0 var(--space-2);
  border-color: var(--status-onair);
  border-radius: var(--radius-sm);
  background: color-mix(in srgb, var(--status-onair) 16%, transparent);
  font-size: var(--fs-xs);
}
.gb-chip:hover:not(:disabled) {
  border-color: var(--status-onair);
  background: var(--status-onair);
  color: var(--text-on-danger);
}
.gb-chip .app-icon {
  flex: none;
}
.gb-chip-name {
  flex: 0 1 auto;
  min-width: 0;
  max-width: 130px;
  overflow: hidden;
  text-overflow: ellipsis;
  line-height: var(--lh-tight);
}
.gb-dot {
  flex: none;
  width: 6px;
  height: 6px;
  border-radius: var(--radius-pill);
  background: currentColor;
}

.gb-cards {
  display: flex;
  gap: var(--space-2);
  /* Always a scrollbar, so that the bar has one height. */
  overflow: scroll hidden;
  padding-bottom: var(--space-1);
}
.gb-cards::-webkit-scrollbar-track {
  background: transparent;
}

.gb-card {
  flex: none;
  flex-direction: column;
  align-items: stretch;
  justify-content: flex-start;
  gap: var(--space-0);
  width: calc((var(--picture-w) + 12) * 1px);
  height: var(--card-h);
  padding: var(--space-1);
  border: 2px solid transparent;
  border-radius: var(--radius-lg);
  background: var(--surface-row);
  text-align: left;
}
.gb-card:hover:not(:disabled) {
  border-color: transparent;
  background: var(--bg-hover);
}
/* The ring of the family is drawn outside, where the row cuts it. */
.gb-card:focus-visible {
  outline: 2px solid var(--accent-primary);
  outline-offset: -4px;
  box-shadow: none;
}
.gb-card.is-armed,
.gb-card.is-armed:hover:not(:disabled) {
  border-color: var(--status-armed);
  background: var(--surface-row);
}
.gb-card.is-onair,
.gb-card.is-onair:hover:not(:disabled) {
  border-color: var(--status-onair);
}
.gb-card[aria-busy='true'] {
  opacity: var(--opacity-muted);
}

.gb-state {
  font-size: var(--fs-xs);
  font-weight: var(--fw-bold);
  line-height: var(--lh-none);
  white-space: nowrap;
}
.gb-state.is-onair {
  position: absolute;
  top: 0;
  left: 0;
  padding: var(--space-1) var(--space-2);
  border-radius: 0 0 var(--radius-sm) 0;
  background: var(--status-onair);
  color: var(--text-on-danger);
}
.gb-state.is-armed {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  background: var(--still-scrim);
  color: var(--still-text);
  text-shadow: var(--still-text-shadow);
}

.gb-name {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-width: 0;
  padding: 0 var(--space-0);
  font-size: var(--fs-xs);
  line-height: var(--lh-body);
}
.gb-name-text {
  overflow: hidden;
  text-overflow: ellipsis;
}

.gb-place {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-1);
  min-width: 0;
  height: 20px;
  padding: 0 var(--space-0);
  color: var(--text-secondary);
  font-size: var(--fs-xs);
  font-weight: var(--fw-regular);
  line-height: var(--lh-tight);
}
.gb-place .kbd {
  flex: none;
}
.gb-place-text,
.gb-replaces {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
.gb-replaces {
  color: var(--status-armed);
  font-weight: var(--fw-semibold);
}

.gb-new {
  align-items: center;
  justify-content: center;
  width: 120px;
  border: 1px dashed var(--border-medium);
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--fs-xs);
  white-space: normal;
  text-align: center;
  line-height: var(--lh-body);
}
.gb-new:hover:not(:disabled) {
  border-color: var(--border-strong);
}

.gb-nothing {
  align-self: center;
  margin: 0;
  padding: 0 var(--space-2);
  color: var(--text-secondary);
  font-size: var(--fs-sm);
}

.gb-problem {
  align-items: center;
  color: var(--status-warning);
  font-size: var(--fs-sm);
}
/* As high as the cards that are not there. */
.gb-problem::before {
  content: '';
  height: var(--card-h);
}
.gb-problem span {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.gb-problem small {
  color: var(--text-secondary);
  font-size: var(--fs-xs);
}

/* Names only: one row of buttons. The picture shows above the bar, for the armed one. */
.is-names {
  --card-h: 34px;
}
.is-names .gb-card {
  flex-direction: row;
  align-items: center;
  gap: var(--space-2);
  width: auto;
  max-width: 340px;
  padding: 0 var(--space-2);
}
.is-names .gb-card.is-armed {
  max-width: 100%;
}
.is-names .gb-name {
  padding: 0;
}
.is-names .gb-place {
  flex: none;
  max-width: 180px;
}
/* What goes away is read in full when there is room, and gives way before the name of the card. */
.is-names .gb-place:has(.gb-replaces) {
  flex: 0 1000 auto;
  min-width: 180px;
  max-width: none;
}
.is-names .gb-state {
  position: static;
  flex: none;
  padding: var(--space-1);
  border-radius: var(--radius-sm);
}
.is-names .gb-state.is-armed {
  background: var(--status-armed);
  color: var(--text-on-warning);
  text-shadow: none;
}

.gb-preview {
  --picture-w: 300;
  position: absolute;
  right: var(--space-3);
  bottom: calc(100% + var(--space-2));
  z-index: var(--z-panel);
  border-radius: var(--radius-sm);
  outline: 2px solid var(--status-armed);
  box-shadow: var(--shadow-3);
}
.gb-preview-tag {
  position: absolute;
  top: 0;
  left: 0;
  padding: var(--space-1) var(--space-2);
  border-radius: 0 0 var(--radius-sm) 0;
  background: var(--still-scrim);
  color: var(--still-text);
  font-size: var(--fs-xs);
  font-weight: var(--fw-bold);
  line-height: var(--lh-none);
}

/* Like the rest of this panel, by its own width: the library beside it can be wide or folded. */
@container rundown-panel (max-width: 960px) {
  .gb {
    --picture-w: 136;
  }
  .gb-now-label,
  .gb-locked {
    display: none;
  }
}
</style>

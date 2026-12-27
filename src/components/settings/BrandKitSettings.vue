<script lang="ts">
/** Until it has settled, a kit that is read may be the one before it. */
let lastWrite: Promise<unknown> = Promise.resolve();
</script>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { open } from '@tauri-apps/plugin-dialog';
import {
  brandVersions,
  exportBrand,
  getBrand,
  importBrand,
  removeBrandLogo,
  restoreBrand,
  setBrand,
  type Brand,
  type BrandData,
  type BrandFont,
  type BrandLogo,
} from '../../services/brandKit';
import type { GraphicVersion, ImportedAsset } from '../../services/graphicsBank';
import { useSettingsStore } from '../../stores/settings';
import { moveFocus } from '../../lib/moveFocus';
import { refusalText } from '../../lib/refusalText';
import { showToast } from '../../lib/toasts';
import { vTooltip } from '../../lib/tooltip';
import { t, tn } from '../../i18n';
import AppIcon from '../ui/AppIcon.vue';
import BaseButton from '../ui/BaseButton.vue';
import DangerConfirm from '../ui/DangerConfirm.vue';
import EmptyState from '../ui/EmptyState.vue';
import BankPicture from './BankPicture.vue';
import BrandKitNote from './BrandKitNote.vue';

/**
 * Settings, Graphics: the Brand Kit. It is kept in the graphics bank and nothing on air reads it.
 *
 * Logos, import and restore happen at once; colours, fonts and positions wait for Save. One call
 * that changes something runs at a time. What the operator changed and did not save stays through
 * all of them except a restore, which asks.
 */
const props = defineProps<{
  /**
   * The changed parts, in an object of the parent, so that they outlive a look at another section.
   * It is written here: a call that ends after this screen is gone could not emit any more.
   */
  unsaved: { parts: Partial<BrandData> | null };
}>();
/** The one that this screen opened with, also when the parent has started a new one. */
const edits = props.unsaved;

const FAMILIES: BrandFont['family'][] = ['Inter', 'Montserrat', 'Roboto', 'Roboto Mono'];
/** The limit of the bank for a name of a colour and a role of a font. */
const MAX_NAME = 60;
/** More are refused by the bank (src-tauri/src/graphics/brand.rs). */
const MAX_COLORS = 64;
const MAX_FONTS = 20;
type Action = 'save' | 'import' | 'export' | 'remove' | 'restore';
const NEW_COLOR = '#808080';

const settings = useSettingsStore();

const state = ref<'loading' | 'ready' | 'refused'>('loading');
const brand = ref<Brand | null>(null);
const draft = ref<BrandData>({ colors: [], fonts: [], positions: { action_pct: 0, title_pct: 0 } });
const versions = ref<GraphicVersion[]>([]);
const areVersionsLost = ref(false);
const busy = ref<Action | ''>('');
const question = ref<{ logo: BrandLogo } | { version: number } | null>(null);
/** Shown next to the button that it answers. */
const note = ref<{ isProblem: boolean; text: string; detail: string; lines: string[] } | null>(null);
const noteAt = ref<Action | ''>('');
/** Why the kit could not be read. */
const problem = ref('');
/** The pictures are read again after an import: it repairs a damaged one. */
const imports = ref(0);
const root = ref<HTMLElement | null>(null);
/** The button that opened the question. */
let asker: HTMLElement | null = null;
let isGone = false;

const copy = <T,>(value: T): T => JSON.parse(JSON.stringify(value));
const isSame = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

const unsavedParts = computed<Partial<BrandData> | null>(() => {
  const saved = brand.value?.data;
  if (!saved) return null;
  const { colors, fonts, positions } = draft.value;
  const parts: Partial<BrandData> = {
    ...(!isSame(colors, saved.colors) && { colors }),
    ...(!isSame(fonts, saved.fonts) && { fonts }),
    ...(!isSame(positions, saved.positions) && { positions }),
  };
  return Object.keys(parts).length ? copy(parts) : null;
});
watch(unsavedParts, (parts) => {
  edits.parts = parts;
});

/*
 * The focus stays in this screen. On the body, the shortcuts would go to the rundown behind it.
 */
const pressed = (event: Event) => event.currentTarget as HTMLElement;
const isFocusLost = () => {
  const active = document.activeElement;
  return !!root.value && (!active || active === document.body || active.matches(':disabled'));
};
/** Called before a change, returns what to call after it: focuses `button`, or what is next to it. */
const focusNear = (button: Element | null) => {
  const group = [...(button?.closest('.bk-actions, .bk-part')?.querySelectorAll<HTMLElement>('button, summary') ?? [])];
  const at = group.findIndex((one) => one === button);
  const near = at < 0 ? [] : [...group.slice(at), ...group.slice(0, at).reverse()];
  return () => {
    const importButton = root.value?.querySelector<HTMLElement>('[data-testid="brand-import"]') ?? null;
    return [...near, importButton, root.value].some((one) => moveFocus(one));
  };
};
/** For a button that goes away with what it changes. */
const changeFrom = async (button: Element | null, change: () => void) => {
  const focus = focusNear(button);
  change();
  await nextTick();
  focus();
};
const removeRow = (rows: unknown[], i: number, event: Event) => changeFrom(pressed(event), () => rows.splice(i, 1));
const addRow = async <T,>(rows: T[], row: T, event: Event) => {
  const part = pressed(event).closest('.bk-part');
  rows.push(row);
  await nextTick();
  // It was the last one that fits, and the button is off.
  if (isFocusLost()) moveFocus([...(part?.querySelectorAll('.bk-row') ?? [])].at(-1)?.querySelector<HTMLElement>('[type="text"]') ?? null);
};
const closeNote = () => changeFrom(document.activeElement, () => (note.value = null));

/** Takes what the bank holds now. A part that is no longer as in `settled` was edited, and stays. */
const accept = (next: Brand, settled: BrandData) => {
  const pick = <K extends keyof BrandData>(part: K): BrandData[K] =>
    isSame(draft.value[part], settled[part]) ? copy(next.data[part]) : draft.value[part];
  const kept = { colors: pick('colors'), fonts: pick('fonts'), positions: pick('positions') };
  brand.value = next;
  draft.value = kept;
  // Now, and not by the watch: it does not run when this screen is gone, or when nothing was unsaved.
  edits.parts = unsavedParts.value;
  if (!isGone) void readVersions();
};

let versionsTurn = 0;
const readVersions = async () => {
  const turn = ++versionsTurn;
  const found = await brandVersions().catch(() => null);
  if (isGone || turn !== versionsTurn) return;
  const focus = focusNear(document.activeElement);
  const hadFocus = root.value?.contains(document.activeElement);
  versions.value = found ?? [];
  areVersionsLost.value = !found;
  await nextTick();
  if (hadFocus && isFocusLost()) focus();
};

const refused = (why: unknown) => {
  const { text, detail } = refusalText(why);
  // Nobody would see the note, and the logos would seem to have come in.
  if (isGone) showToast(`Brand Kit: ${text}`, 'error', { hint: detail });
  else note.value = { isProblem: true, text, detail, lines: [] };
};
const say = (text: string, lines: string[] = []) => (note.value = { isProblem: false, text, detail: '', lines });

const load = async () => {
  state.value = 'loading';
  try {
    await lastWrite;
    const next = await getBrand();
    if (isGone) return;
    draft.value = { ...copy(next.data), ...copy(edits.parts ?? {}) };
    accept(next, next.data);
    state.value = 'ready';
  } catch (why) {
    if (isGone) return;
    problem.value = refusalText(why).detail;
    state.value = 'refused';
  }
};

/** Runs one thing at a time. A second click on the same button is not a second call. */
const run = async (what: Action, button: HTMLElement | null, work: () => Promise<void>) => {
  if (busy.value) return;
  const focus = focusNear(button);
  busy.value = noteAt.value = what;
  note.value = null;
  // Every button that starts something is off until it ends.
  void nextTick(() => isFocusLost() && moveFocus(root.value));
  try {
    await work();
  } catch (why) {
    refused(why);
  } finally {
    busy.value = '';
    await nextTick();
    if (isFocusLost() || (root.value && document.activeElement === root.value)) focus();
  }
};
/** `settle` also runs when this screen is gone, and before the next one reads the kit. */
const write = <T,>(call: Promise<T>, settle: (answer: T) => void): Promise<T> => {
  const settled = call.then((answer) => {
    settle(answer);
    return answer;
  });
  lastWrite = settled.catch(() => {});
  return settled;
};

const save = (event: Event) =>
  run('save', pressed(event), async () => {
    const sent = copy(draft.value);
    await write(setBrand(sent), (next) => accept(next, sent));
    if (isGone) return;
    say(t('brand.saved'));
  });

const discard = (event: Event) =>
  changeFrom(pressed(event), () => {
    if (brand.value) draft.value = copy(brand.value.data);
    note.value = null;
  });

const askFirst = (about: NonNullable<typeof question.value>, event: Event) => {
  asker = pressed(event);
  question.value = about;
};

const answerYes = () => {
  const asked = question.value;
  question.value = null;
  if (!asked || !brand.value) return;
  if ('logo' in asked) {
    const { sha256, name } = asked.logo;
    void run('remove', asker, async () => {
      await write(removeBrandLogo(sha256), (next) => accept(next, brand.value!.data));
      if (isGone) return;
      say(t('brand.logoRemoved', { name }));
    });
  } else {
    const { version } = asked;
    void run('restore', asker, async () => {
      const before = copy(draft.value);
      await write(restoreBrand(version), (next) => accept(next, isGone ? draft.value : before));
      if (isGone) return;
      say(t('brand.restored', { version }));
    });
  }
};

const pickFolder = async (title: string) => {
  const folder = await open({ title, multiple: false, directory: true });
  return typeof folder === 'string' && !isGone ? folder : null;
};

const WARNINGS = { no_alpha: 'brand.warnNoAlpha', no_view_box: 'brand.warnNoViewBox' } as const;
const warningsOf = (asset: ImportedAsset) => asset.warnings.map((warning) => `${asset.source}: ${t(WARNINGS[warning])}`);

const importFolder = (event: Event) =>
  run('import', pressed(event), async () => {
    const folder = await pickFolder(t('brand.import'));
    if (!folder) return;
    const { imported } = await write(importBrand(folder), ({ brand: next }) => {
      accept(next, brand.value!.data);
      imports.value++;
    });
    if (isGone) return;
    const came = tn('brand.imported', imported.length);
    say(unsavedParts.value ? `${came} ${t('brand.editsKept')}` : came, imported.flatMap(warningsOf));
  });

const exportFolder = (event: Event) =>
  run('export', pressed(event), async () => {
    const folder = await pickFolder(t('brand.export'));
    if (!folder) return;
    const count = await exportBrand(folder);
    if (isGone) return;
    const went = tn('brand.exported', count);
    say(unsavedParts.value ? `${went} ${t('brand.editsNotExported')}` : went);
  });

const positionNames = computed(() => Object.keys(draft.value.positions) as (keyof BrandData['positions'])[]);
const positionLabel = (name: string) =>
  name === 'action_pct' ? t('brand.positionAction') : name === 'title_pct' ? t('brand.positionTitle') : name.replace(/_pct$/, '');
const insetOf = (value: unknown) => `${Math.min(50, Math.max(0, Number(value) || 0))}%`;

const whenOf = (version: GraphicVersion) =>
  new Date(version.createdAt).toLocaleString(settings.locale === 'el' ? 'el-GR' : 'en-GB', { dateStyle: 'short', timeStyle: 'short' });

const questionText = computed(() => {
  const asked = question.value;
  if (!asked) return { title: '', message: '', warning: '', yes: '' };
  return 'logo' in asked
    ? { title: t('brand.removeTitle'), message: t('brand.removeText', { name: asked.logo.name }), warning: '', yes: t('brand.remove') }
    : {
        title: t('brand.restoreTitle', { version: asked.version }),
        message: t('brand.restoreText'),
        warning: unsavedParts.value ? t('brand.restoreLosesEdits') : '',
        yes: t('brand.restore'),
      };
});

onMounted(load);
onBeforeUnmount(() => {
  isGone = true;
});
</script>

<template>
  <div ref="root" class="bk" tabindex="-1">
    <p class="bk-hint">{{ t('brand.hint') }}</p>

    <p v-if="state === 'loading'" class="bk-hint" role="status">{{ t('brand.loading') }}</p>

    <EmptyState v-else-if="state === 'refused'" v-tooltip="problem" compact icon="alert" :title="t('bar.bankProblem')" data-testid="brand-refused">
      <template #action>
        <BaseButton size="sm" icon="refresh" @click="changeFrom(pressed($event), load)">{{ t('common.retry') }}</BaseButton>
      </template>
    </EmptyState>

    <template v-else-if="brand">
      <div class="bk-part">
        <h4 class="bk-title">{{ t('brand.logos') }}</h4>
        <EmptyState v-if="!brand.logos.length" compact icon="graphic" :title="t('brand.noLogos')" :hint="t('brand.noLogosHint')" />
        <ul v-else class="bk-logos">
          <li v-for="logo in brand.logos" :key="`${logo.sha256}:${imports}`" class="bk-logo" data-testid="brand-logo">
            <div class="bk-ground" :class="{ 'is-dark': logo.background === 'dark' }">
              <BankPicture :sha256="logo.sha256" :name="logo.name" />
            </div>
            <div class="bk-about">
              <div class="bk-name">
                <span class="bk-name-text" :title="logo.name">{{ logo.name }}</span>
                <span class="bk-lock" role="img" :aria-label="t('brand.official')" :title="t('brand.official')"><AppIcon name="lock" :size="14" /></span>
                <BaseButton
                  variant="icon"
                  size="sm"
                  icon="close"
                  :label="t('brand.removeLabel', { name: logo.name })"
                  :disabled="!!busy"
                  @click="askFirst({ logo }, $event)"
                />
              </div>
              <span v-if="logo.medium" class="bk-line">{{ logo.medium }}</span>
              <span v-if="logo.note" class="bk-line">{{ logo.note }}</span>
              <span v-if="logo.minPx" class="bk-line">{{ t('brand.minWidth', { px: logo.minPx }) }}</span>
            </div>
          </li>
        </ul>
        <BrandKitNote v-if="note && noteAt === 'remove'" v-bind="note" @close="closeNote" />
      </div>

      <div class="bk-part">
        <h4 class="bk-title">{{ t('brand.colors') }}</h4>
        <div v-for="(color, i) in draft.colors" :key="i" class="bk-row" data-testid="brand-color">
          <input v-model="color.value" class="bk-swatch" type="color" :aria-label="t('brand.colorPick')" />
          <input v-model="color.name" class="input" type="text" :maxlength="MAX_NAME" :placeholder="t('brand.colorName')" :aria-label="t('brand.colorName')" />
          <input v-model.trim="color.value" class="input bk-short bk-mono" type="text" maxlength="7" spellcheck="false" :aria-label="t('brand.colorValue')" />
          <BaseButton variant="icon" size="sm" icon="close" :label="t('brand.removeLabel', { name: color.name || color.value })" @click="removeRow(draft.colors, i, $event)" />
        </div>
        <BaseButton
          size="sm"
          variant="ghost"
          icon="plus"
          :disabled="draft.colors.length >= MAX_COLORS"
          :title="draft.colors.length >= MAX_COLORS ? t('brand.colorsFull', { max: MAX_COLORS }) : ''"
          @click="addRow(draft.colors, { name: '', value: NEW_COLOR }, $event)"
        >
          {{ t('brand.addColor') }}
        </BaseButton>
      </div>

      <div class="bk-part">
        <h4 class="bk-title">{{ t('brand.fonts') }}</h4>
        <div v-for="(font, i) in draft.fonts" :key="i" class="bk-row" data-testid="brand-font">
          <select v-model="font.family" class="select bk-family" :aria-label="t('brand.fontFamily')">
            <option v-for="family in FAMILIES" :key="family" :value="family">{{ family }}</option>
          </select>
          <input v-model="font.role" class="input" type="text" :maxlength="MAX_NAME" :placeholder="t('brand.fontRole')" :aria-label="t('brand.fontRole')" />
          <BaseButton variant="icon" size="sm" icon="close" :label="t('brand.removeLabel', { name: font.role || font.family })" @click="removeRow(draft.fonts, i, $event)" />
        </div>
        <BaseButton
          size="sm"
          variant="ghost"
          icon="plus"
          :disabled="draft.fonts.length >= MAX_FONTS"
          :title="draft.fonts.length >= MAX_FONTS ? t('brand.fontsFull', { max: MAX_FONTS }) : ''"
          @click="addRow(draft.fonts, { family: 'Inter', role: '' }, $event)"
        >
          {{ t('brand.addFont') }}
        </BaseButton>
      </div>

      <div class="bk-part">
        <h4 class="bk-title">{{ t('brand.positions') }}</h4>
        <p class="bk-hint">{{ t('brand.positionsHint') }}</p>
        <div class="bk-positions">
          <div class="bk-fields">
            <label v-for="name in positionNames" :key="name" class="bk-row">
              <span class="bk-label">{{ positionLabel(name) }}</span>
              <input v-model.number="draft.positions[name]" class="input bk-short" type="number" min="0" max="50" step="0.5" :data-testid="`brand-${name}`" />
              <span class="bk-line">%</span>
            </label>
          </div>
          <div class="bk-frame" aria-hidden="true">
            <span v-for="name in positionNames" :key="name" class="bk-area" :class="`is-${name}`" :style="{ inset: insetOf(draft.positions[name]) }"></span>
          </div>
        </div>
      </div>

      <div class="bk-actions">
        <BaseButton variant="primary" icon="save" :disabled="!unsavedParts || !!busy" :loading="busy === 'save'" data-testid="brand-save" @click="save">
          {{ t('brand.save') }}
        </BaseButton>
        <BaseButton v-if="unsavedParts" variant="ghost" :disabled="!!busy" data-testid="brand-discard" @click="discard">{{ t('brand.discard') }}</BaseButton>
      </div>

      <BrandKitNote v-if="note && noteAt === 'save'" v-bind="note" @close="closeNote" />

      <details v-if="brand.version" class="bk-part">
        <summary class="bk-title bk-summary">{{ t('brand.versions') }}</summary>
        <p v-if="areVersionsLost" class="bk-hint">{{ t('brand.versionsLost') }}</p>
        <ul class="bk-versions">
          <li v-for="one in versions" :key="one.version" class="bk-row" data-testid="brand-version">
            <span class="bk-label">{{ t('brand.version', { version: one.version }) }}</span>
            <span class="bk-line">{{ whenOf(one) }}</span>
            <span class="bk-line bk-note-of" :title="one.note">{{ one.note }}</span>
            <span v-if="one.version === brand.version" class="bk-line">{{ t('brand.versionNow') }}</span>
            <BaseButton v-else size="sm" variant="ghost" icon="restore" :disabled="!!busy" @click="askFirst({ version: one.version }, $event)">{{ t('brand.restore') }}</BaseButton>
          </li>
        </ul>
        <BrandKitNote v-if="note && noteAt === 'restore'" v-bind="note" @close="closeNote" />
      </details>

      <div class="bk-part">
        <div class="bk-actions">
          <BaseButton icon="folder-open" :disabled="!!busy" :loading="busy === 'import'" data-testid="brand-import" @click="importFolder">{{ t('brand.import') }}</BaseButton>
          <BaseButton icon="folder" :disabled="!!busy" :loading="busy === 'export'" data-testid="brand-export" @click="exportFolder">{{ t('brand.export') }}</BaseButton>
        </div>
        <p class="bk-hint">{{ t('brand.importHint') }}</p>
        <BrandKitNote v-if="note && (noteAt === 'import' || noteAt === 'export')" v-bind="note" @close="closeNote" />
      </div>
    </template>

    <DangerConfirm
      :open="!!question"
      :title="questionText.title"
      :message="questionText.message"
      :warning="questionText.warning"
      :confirm-label="questionText.yes"
      :cancel-label="t('common.cancel')"
      @confirm="answerYes"
      @cancel="question = null"
    />
  </div>
</template>

<style scoped>
.bk,
.bk-fields,
.bk-about,
.bk-part {
  display: flex;
  flex-direction: column;
  min-width: 0;
}
.bk {
  gap: var(--space-5);
  outline: none;
}
.bk-part {
  gap: var(--space-2);
}
.bk-part > .btn {
  align-self: flex-start;
}
.bk-title {
  margin: 0;
  color: var(--text-primary);
  font-size: var(--fs-sm);
  font-weight: var(--fw-semibold);
}
.bk-hint {
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--fs-xs);
  line-height: var(--lh-body);
}

.bk-logos,
.bk-versions {
  margin: 0;
  padding: 0;
  list-style: none;
}
.bk-logos {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
  gap: var(--space-3);
}
.bk-logo {
  overflow: hidden;
  min-width: 0;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-lg);
}
.bk-ground {
  display: flex;
  align-items: center;
  justify-content: center;
  height: 120px;
  padding: var(--space-5);
  background: var(--ground-light);
  color: var(--ground-dark);
}
.bk-ground.is-dark {
  background: var(--ground-dark);
  color: var(--ground-light);
}
.bk-about {
  gap: var(--space-0);
  padding: var(--space-2) var(--space-3);
}
.bk-name {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  font-size: var(--fs-sm);
  font-weight: var(--fw-semibold);
}
.bk-name-text,
.bk-note-of {
  overflow: hidden;
  flex: 1;
  min-width: 0;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.bk-lock {
  display: flex;
  color: var(--text-muted);
}
.bk-line {
  color: var(--text-secondary);
  font-size: var(--fs-xs);
  overflow-wrap: anywhere;
}

.bk-row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}
.bk-swatch {
  flex-shrink: 0;
  width: 44px;
  height: var(--control-h-md);
  padding: 0;
  border: 1px solid var(--border-medium);
  border-radius: var(--radius-md);
  background: transparent;
  cursor: pointer;
}
.bk-short {
  flex-shrink: 0;
  width: 100px;
}
.bk-mono {
  font-family: var(--font-mono);
}
.bk-family {
  flex-shrink: 0;
  width: 160px;
}
.bk-label {
  min-width: 100px;
  font-size: var(--fs-sm);
}

.bk-positions {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--space-4);
}
.bk-fields {
  gap: var(--space-2);
}
.bk-frame {
  position: relative;
  flex-shrink: 0;
  width: 240px;
  aspect-ratio: 16 / 9;
  border: 1px solid var(--border-strong);
}
.bk-area {
  position: absolute;
  border: 1px dotted var(--text-muted);
}
.bk-area.is-action_pct {
  border: 1px solid var(--text-secondary);
}
.bk-area.is-title_pct {
  border: 1px dashed var(--text-secondary);
}

.bk-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}
.bk-summary {
  cursor: pointer;
}
.bk-versions {
  overflow-y: auto;
  max-height: 200px;
  /* Room for the focus ring of its buttons, which it would cut. */
  padding: var(--space-1);
}
</style>

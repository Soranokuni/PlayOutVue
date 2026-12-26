import { computed, onMounted, onUnmounted, ref, shallowReactive, shallowRef } from 'vue';
import { isPlayoutConnected } from '../services/playout';
import { graphicsOnAir, onGraphicsAir } from '../services/graphicsAir';
import {
  getGraphic,
  listGraphics,
  onBankChanged,
  type FavoriteNumber,
  type Graphic,
  type GraphicContent,
} from '../services/graphicsBank';
import { graphicLayerOf, isSamePlace, type AirGraphic } from '../lib/graphicsAir';
import { rawErrorText } from '../lib/describeError';
import { t } from '../i18n';
import { attachGraphicsBar, detachGraphicsBar } from './graphicsBarControl';
import { lowerFromAir, sayAboutGraphic, takeToAir, waitingCame } from './graphicsAirActions';

/** How long an armed graphic waits for the second press. */
export const ARM_MS = 6000;
/** The second click of a double click is not a second decision. */
export const DOUBLE_CLICK_MS = 300;

/**
 * The state of the open graphics bar: what the bank has, what is on air, what is armed. The first
 * press arms and the second takes, and a card pressed with the keyboard only ever arms.
 */
export function useGraphicsBar(onFavorite: () => void) {
  const graphics = shallowRef<Graphic[]>([]);
  const isLoaded = ref(false);
  const bankProblem = ref('');

  const lastHeard = shallowRef<AirGraphic[]>([]);
  /** Nobody can say what is on air while there is no engine. */
  const onAir = computed(() => (isPlayoutConnected.value ? lastHeard.value : []));
  const onAirIds = computed(() => new Set(onAir.value.map((graphic) => graphic.id)));

  const armed = shallowRef<Graphic | null>(null);
  const inPlaceOf = (graphic: Graphic, from: AirGraphic[]) => {
    const layer = graphicLayerOf(graphic.kind);
    return layer ? from.filter((up) => isSamePlace(up.layer, layer)) : [];
  };
  /** What the armed one takes the place of. */
  const replaced = computed(() => {
    const next = armed.value;
    return next ? inPlaceOf(next, onAir.value).filter((up) => up.id !== next.id) : [];
  });

  let armTimer: ReturnType<typeof setTimeout> | undefined;
  const disarm = () => {
    clearTimeout(armTimer);
    if (!armed.value) return false;
    armed.value = null;
    return true;
  };

  const contents = shallowReactive(new Map<string, GraphicContent>());
  /** Only for a picture: reads the texts of a graphic, once for each version. */
  const readContent = async (graphic: Graphic) => {
    if (contents.get(graphic.id)?.content.version === graphic.currentVersion) return;
    try {
      contents.set(graphic.id, await getGraphic(graphic.id, graphic.currentVersion));
    } catch (error) {
      console.warn('[Graphics] no picture for', graphic.id, error);
    }
  };

  const arm = (graphic: Graphic) => {
    disarm();
    armed.value = graphic;
    armTimer = setTimeout(disarm, ARM_MS);
    void readContent(graphic);
  };

  /** Ids with an order under way. */
  const busy = shallowReactive(new Set<string>());
  let last = { id: '', at: -Infinity };
  const isDoubleClick = (id: string) => last.id === id && performance.now() - last.at < DOUBLE_CLICK_MS;
  const order = async (id: string, run: () => Promise<void>) => {
    busy.add(id);
    await run();
    busy.delete(id);
    last = { id, at: performance.now() };
  };

  let lowerAt = -Infinity;
  const lower = (graphic: AirGraphic) => {
    // The one next to it moves under the pointer when a chip goes.
    if (busy.has(graphic.id) || performance.now() - lowerAt < DOUBLE_CLICK_MS) return;
    lowerAt = performance.now();
    void order(graphic.id, () => lowerFromAir(graphic, onAir.value));
  };

  const press = (graphic: Graphic, byKeyboard = false) => {
    if (busy.has(graphic.id)) return;
    const up = onAir.value.find((other) => other.id === graphic.id);
    const isArmed = armed.value?.id === graphic.id;
    if (!up && !isArmed) {
      last = { id: graphic.id, at: performance.now() };
      arm(graphic);
    } else if (byKeyboard || isDoubleClick(graphic.id)) {
      return;
    } else if (up) {
      lower(up);
    } else {
      const { version, name } = { version: armed.value!.currentVersion, name: graphic.name };
      disarm();
      void order(graphic.id, () => takeToAir(graphic.id, version, name, onAir.value));
    }
  };

  let early: FavoriteNumber | null = null;
  const favorite = (number: FavoriteNumber) => {
    if (!isLoaded.value) {
      early = number;
      return;
    }
    if (bankProblem.value) {
      sayAboutGraphic(t('bar.bankProblem'), 'error', { hint: bankProblem.value });
      return;
    }
    const graphic = graphics.value.find((one) => one.favorite === number);
    if (!graphic) {
      sayAboutGraphic(t('air.noFavorite', { number }), 'info');
      return;
    }
    onFavorite();
    press(graphic);
  };

  let loads = 0;
  const load = async () => {
    const mine = ++loads;
    try {
      const list = await listGraphics();
      if (mine !== loads) return;
      graphics.value = list.filter((graphic) => graphicLayerOf(graphic.kind) !== null);
      bankProblem.value = '';
      for (const graphic of graphics.value) if (contents.has(graphic.id)) void readContent(graphic);
    } catch (error) {
      if (mine !== loads) return;
      disarm();
      graphics.value = [];
      bankProblem.value = rawErrorText(error) || '-';
    }
    isLoaded.value = true;
    const pressed = early;
    early = null;
    if (pressed) favorite(pressed);
  };

  let hasHeard = false;
  const hearAir = (list: AirGraphic[]) => {
    waitingCame(list);
    const next = armed.value;
    const on = (from: AirGraphic[]) => next && inPlaceOf(next, from).map((up) => `${up.id} ${up.version}`).sort().join();
    // The place of the armed one changed under the operator's hand: what the card said is not true any more.
    // The first list is not a change. It can come after a graphic is armed, and then the card says more.
    if (hasHeard && on(list) !== on(lastHeard.value)) disarm();
    hasHeard = true;
    lastHeard.value = list;
  };

  const control = { favorite, disarm };
  const stops: Array<() => void> = [];
  let isGone = false;
  const hear = async (listening: Promise<() => void>) => {
    try {
      const stop = await listening;
      if (isGone) stop();
      else stops.push(stop);
    } catch (error) {
      console.warn('[Graphics] the bar cannot follow the changes', error);
    }
  };

  onMounted(async () => {
    early = attachGraphicsBar(control);
    await Promise.all([
      hear(onGraphicsAir(hearAir)),
      hear(
        onBankChanged((id) => {
          if (id === null || id === armed.value?.id) disarm();
          void load();
        }),
      ),
    ]);
    if (isGone) return;
    void load();
    try {
      const list = await graphicsOnAir();
      if (!hasHeard) hearAir(list);
    } catch (error) {
      console.warn('[Graphics] what is on air is not known', error);
    }
  });

  onUnmounted(() => {
    isGone = true;
    detachGraphicsBar(control);
    disarm();
    stops.forEach((stop) => stop());
  });

  return { graphics, isLoaded, bankProblem, load, onAir, onAirIds, armed, replaced, busy, press, lower, contents, readContent };
}

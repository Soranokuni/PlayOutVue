import { comesOnLayer, graphicsOnAir, lowerAllGraphics, lowerGraphic, takeGraphic, type TakenGraphic } from '../services/graphicsAir';
import { isSamePlace, nameOnScreen, type AirGraphic, type GraphicLayer } from '../lib/graphicsAir';
import { rawErrorText } from '../lib/describeError';
import { showToast, type ToastOptions, type ToastTone } from '../lib/toasts';
import { t, tn } from '../i18n';
import { focusGraphicsButton } from './graphicsBarControl';

/**
 * The orders of the graphics bar, each with a toast: what happened and its undo, or why it did not
 * happen. They never reject. What is on air is known only from Rust, never from here.
 */
const UNDO_MS = 9000;
/** Until then the next check has put it on air, if the engine answers. */
const COMES_MS = 30_000;

/** One message about a graphic at a time: the next one takes its place, and its undo goes too. */
export const sayAboutGraphic = (message: string, tone: ToastTone, options: Omit<ToastOptions, 'subject'> = {}) =>
  showToast(message, tone, { ...options, subject: 'graphic', focusAfter: focusGraphicsButton });

const failed = (message: string, error: unknown, hint?: string) => {
  sayAboutGraphic(message, 'error', { detail: rawErrorText(error), hint });
};

/** An undo that would touch what somebody else put there since then does nothing. */
const undo = (run: () => Promise<boolean>) => async () => {
  try {
    if (!(await run())) sayAboutGraphic(t('air.undoFailed'), 'info', { detail: t('air.undoTooLate') });
  } catch (error) {
    failed(t('air.undoFailed'), error);
  }
};

/** Of two that were up in the same place, only the one taken last can come back. */
const lastOfEachPlace = (graphics: AirGraphic[]) =>
  graphics.filter((graphic) => !graphics.some((other) => isSamePlace(other.layer, graphic.layer) && other.since > graphic.since));

/** What did not come down. Its reason is in the log. */
const saysStillUp = (stillUp: TakenGraphic['stillUp'], nameOf: (graphic: AirGraphic) => string) => {
  if (!stillUp) return '';
  return stillUp.graphic ? t('air.stillUp', { name: nameOf(stillUp.graphic) }) : t('air.stillUpUnknown');
};

const bringBack = async (graphics: AirGraphic[]) => {
  for (const { id, version } of graphics) {
    const { graphic, stillUp } = await takeGraphic(id, version);
    if (!stillUp) continue;
    const others = stillUp.graphic ? [graphic, stillUp.graphic] : [graphic];
    sayAboutGraphic(t('air.taken', { name: nameOnScreen(graphic, others) }), 'warning', {
      detail: saysStillUp(stillUp, (up) => nameOnScreen(up, others)),
      hint: [graphic.name, saysStillUp(stillUp, (up) => up.name)].join('\n'),
    });
  }
};

const undoTake = (graphic: AirGraphic, replaced: AirGraphic[]) =>
  undo(async () => {
    const now = (await graphicsOnAir()).filter((up) => isSamePlace(up.layer, graphic.layer));
    const isStillUp = now.some((up) => up.id === graphic.id && up.version === graphic.version && up.since === graphic.since);
    if (!isStillUp || now.some((up) => up.since > graphic.since)) return false;
    if (replaced.length) await bringBack(lastOfEachPlace(replaced));
    else await lowerGraphic(graphic.layer);
    return true;
  });

const undoLower = (lowered: AirGraphic[]) =>
  undo(async () => {
    const now = await graphicsOnAir();
    const wanted = lastOfEachPlace(lowered);
    const free = wanted.filter((graphic) => !now.some((up) => isSamePlace(up.layer, graphic.layer)));
    await bringBack(free);
    return free.length === wanted.length;
  });

type Named = Pick<AirGraphic, 'id' | 'name'>;

/** `onAir` is what the operator sees on air, to tell apart names that begin the same. */
export async function takeToAir(id: string, version: number, name: string, onAir: Named[]): Promise<void> {
  try {
    const { graphic, replaced, stillUp } = await takeGraphic(id, version);
    const others = [graphic, ...replaced, ...onAir, ...(stillUp?.graphic ? [stillUp.graphic] : [])];
    const names = replaced.map((one) => nameOnScreen(one, others)).join(', ');
    const stuck = saysStillUp(stillUp, (up) => nameOnScreen(up, others));
    sayAboutGraphic(t('air.taken', { name: nameOnScreen(graphic, others) }), stillUp ? 'warning' : 'success', {
      // Two lines: with a warning, what it replaced is only in the hint.
      detail: stuck || (names && t('air.replaced', { name: names })) || undefined,
      hint: [
        t('air.taken', { name: graphic.name }),
        ...replaced.map((one) => t('air.replaced', { name: one.name })),
        saysStillUp(stillUp, (up) => up.name),
      ].filter(Boolean).join('\n'),
      timeoutMs: UNDO_MS,
      // Only this one puts something on air again.
      action: { label: t('common.undo'), run: undoTake(graphic, replaced), pointerOnly: replaced.length > 0 },
    });
  } catch (error) {
    const shown = nameOnScreen({ id, name }, onAir);
    const layer = comesOnLayer(error);
    if (layer === null) {
      failed(t('air.notTaken', { name: shown }), error, name);
      return;
    }
    sayAboutGraphic(t('air.notYet', { name: shown }), 'warning', {
      detail: t('air.notYetDetail'),
      hint: [name, rawErrorText(error)].join('\n'),
      timeoutMs: COMES_MS,
      action: { label: t('air.notYetCancel'), run: () => void cancelTake(layer, shown, name) },
    });
  }
}

async function cancelTake(layer: GraphicLayer, shown: string, name: string): Promise<void> {
  try {
    await lowerGraphic(layer);
    sayAboutGraphic(t('air.lowered', { name: shown }), 'info', { detail: t('air.loweredDetail'), hint: name });
  } catch (error) {
    failed(t('air.notLowered', { name: shown }), error, name);
  }
}

export async function lowerFromAir(graphic: AirGraphic, onAir: Named[]): Promise<void> {
  try {
    const lowered = await lowerGraphic(graphic.layer);
    if (!lowered) return;
    sayAboutGraphic(t('air.lowered', { name: nameOnScreen(lowered, onAir) }), 'info', {
      detail: t('air.loweredDetail'),
      hint: lowered.name,
      timeoutMs: UNDO_MS,
      action: { label: t('common.undo'), run: undoLower([lowered]), pointerOnly: true },
    });
  } catch (error) {
    failed(t('air.notLowered', { name: nameOnScreen(graphic, onAir) }), error, graphic.name);
  }
}

export async function lowerAllFromAir(): Promise<void> {
  try {
    const lowered = await lowerAllGraphics();
    if (!lowered.length) {
      sayAboutGraphic(t('air.nothingUp'), 'info');
      return;
    }
    sayAboutGraphic(t('air.allLowered'), 'info', {
      detail: tn('air.allLoweredDetail', lowered.length),
      timeoutMs: UNDO_MS,
      action: { label: t('common.undo'), run: undoLower(lowered), pointerOnly: true },
    });
  } catch (error) {
    failed(t('air.notAllLowered'), error);
  }
}

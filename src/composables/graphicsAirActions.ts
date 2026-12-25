import { graphicsOnAir, lowerAllGraphics, lowerGraphic, takeGraphic } from '../services/graphicsAir';
import { isSamePlace, nameOnScreen, type AirGraphic } from '../lib/graphicsAir';
import { rawErrorText } from '../lib/describeError';
import { showToast, type ToastOptions, type ToastTone } from '../lib/toasts';
import { t, tn } from '../i18n';

/**
 * The orders of the graphics bar, each with a toast: what happened and its undo, or why it did not
 * happen. They never reject. What is on air is known only from Rust, never from here.
 */
const UNDO_MS = 9000;

/** One message about a graphic at a time: the next one takes its place, and its undo goes too. */
export const sayAboutGraphic = (message: string, tone: ToastTone, options: Omit<ToastOptions, 'subject'> = {}) =>
  showToast(message, tone, { ...options, subject: 'graphic' });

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

const bringBack = async (graphics: AirGraphic[]) => {
  for (const { id, version } of graphics) {
    const { graphic, warning } = await takeGraphic(id, version);
    if (warning) sayAboutGraphic(t('air.taken', { name: nameOnScreen(graphic, []) }), 'warning', { detail: warning, hint: graphic.name });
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
    const { graphic, replaced, warning } = await takeGraphic(id, version);
    const others = [graphic, ...replaced, ...onAir];
    const names = replaced.map((one) => nameOnScreen(one, others)).join(', ');
    const lines = [names && t('air.replaced', { name: names }), warning].filter(Boolean);
    sayAboutGraphic(t('air.taken', { name: nameOnScreen(graphic, others) }), warning ? 'warning' : 'success', {
      detail: lines.join(' ') || undefined,
      hint: [t('air.taken', { name: graphic.name }), ...replaced.map((one) => t('air.replaced', { name: one.name }))].join('\n'),
      timeoutMs: UNDO_MS,
      // Only this one puts something on air again.
      action: { label: t('common.undo'), run: undoTake(graphic, replaced), pointerOnly: replaced.length > 0 },
    });
  } catch (error) {
    failed(t('air.notTaken', { name: nameOnScreen({ id, name }, onAir) }), error, name);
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

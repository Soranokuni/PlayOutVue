import { cancelGraphic, graphicsOnAir, lowerAllGraphics, lowerGraphic, takeGraphic, waitingGraphic, type TakenGraphic } from '../services/graphicsAir';
import { isSamePlace, nameOnScreen, type AirGraphic } from '../lib/graphicsAir';
import { rawErrorText } from '../lib/describeError';
import { dismissToast, showToast, type ToastOptions, type ToastTone } from '../lib/toasts';
import { t, tn } from '../i18n';
import { focusGraphicsButton } from './graphicsBarControl';

/**
 * The orders of the graphics bar, each with a toast: what happened and its undo, or why it did not
 * happen. They never reject. What is on air is known only from Rust, never from here.
 */
const UNDO_MS = 9000;
type Named = Pick<AirGraphic, 'id' | 'name'>;
/** By then the next check has put it on air, if the engine answers. */
const WAITS_MS = 45_000;

/** One message about a graphic at a time: the next one takes its place, and its undo goes too. */
export const sayAboutGraphic = (message: string, tone: ToastTone, options: Omit<ToastOptions, 'subject'> = {}) =>
  showToast(message, tone, { ...options, subject: 'graphic', focusAfter: focusGraphicsButton });

const failed = (message: string, error: unknown, hint?: string) => {
  sayAboutGraphic(message, 'error', { detail: rawErrorText(error), hint });
};

/** A take that failed. What still comes by itself has its own message, until it is on air or its place changes. */
const notTaken = (message: string, error: unknown, shownNames: Named[], asked?: Pick<AirGraphic, 'id' | 'version' | 'name'>) => {
  const waiting = waitingGraphic(error);
  if (!waiting || waiting.id !== asked?.id || waiting.version !== asked.version) failed(message, error, asked?.name);
  if (!waiting) return;
  const name = nameOnScreen(waiting, shownNames);
  const toast = showToast(t('air.notYet', { name }), 'warning', {
    subject: 'graphic that waits',
    detail: [rawErrorText(error), t('air.notYetDetail')].filter(Boolean).join(' '),
    hint: waiting.name,
    timeoutMs: WAITS_MS,
    action: { label: t('air.notYetCancel'), run: () => void cancelWaiting(waiting, name) },
  });
  waits = { toast, graphic: waiting };
};
let waits: { toast: number; graphic: AirGraphic } | null = null;

const forgetWaiting = (isOver: (waiting: AirGraphic) => boolean) => {
  if (!waits || !isOver(waits.graphic)) return;
  dismissToast(waits.toast);
  waits = null;
};

/** With every list of what is on air: it came, or another one took its place. */
export const waitingCame = (onAir: AirGraphic[]) =>
  forgetWaiting((waiting) => onAir.some((up) => isSamePlace(up.layer, waiting.layer) && up.since >= waiting.since));

async function cancelWaiting(waiting: AirGraphic, name: string): Promise<void> {
  try {
    if (await cancelGraphic(waiting)) sayAboutGraphic(t('air.lowered', { name }), 'info', { detail: t('air.loweredDetail'), hint: waiting.name });
    else sayAboutGraphic(t('air.notLowered', { name }), 'info', { detail: t('air.undoTooLate') });
  } catch (error) {
    failed(t('air.notLowered', { name }), error, waiting.name);
  }
}

/** An undo that would touch what somebody else put there since then does nothing. */
const undo = (run: () => Promise<boolean>) => async () => {
  try {
    if (!(await run())) sayAboutGraphic(t('air.undoFailed'), 'info', { detail: t('air.undoTooLate') });
  } catch (error) {
    notTaken(t('air.undoFailed'), error, []);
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

/** `onAir` is what the operator sees on air, to tell apart names that begin the same. */
export async function takeToAir(id: string, version: number, name: string, onAir: Named[]): Promise<void> {
  try {
    sayTaken(await takeGraphic(id, version), onAir);
  } catch (error) {
    sayNotTaken({ id, version, name }, error, onAir);
  }
}

export const sayNotTaken = (asked: Pick<AirGraphic, 'id' | 'version' | 'name'>, error: unknown, onAir: Named[]) =>
  notTaken(t('air.notTaken', { name: nameOnScreen(asked, onAir) }), error, onAir, asked);

export function sayTaken({ graphic, replaced, stillUp }: TakenGraphic, onAir: Named[]): void {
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
}

export const sayLowered = (lowered: AirGraphic, onAir: Named[]) =>
  sayAboutGraphic(t('air.lowered', { name: nameOnScreen(lowered, onAir) }), 'info', {
    detail: t('air.loweredDetail'),
    hint: lowered.name,
    timeoutMs: UNDO_MS,
    action: { label: t('common.undo'), run: undoLower([lowered]), pointerOnly: true },
  });

export async function lowerFromAir(graphic: AirGraphic, onAir: Named[]): Promise<void> {
  try {
    const lowered = await lowerGraphic(graphic.layer);
    forgetWaiting((waiting) => isSamePlace(waiting.layer, graphic.layer));
    if (lowered) sayLowered(lowered, onAir);
  } catch (error) {
    failed(t('air.notLowered', { name: nameOnScreen(graphic, onAir) }), error, graphic.name);
  }
}

export async function lowerAllFromAir(): Promise<void> {
  try {
    const lowered = await lowerAllGraphics();
    forgetWaiting(() => true);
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

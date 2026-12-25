import { graphicsOnAir, lowerAllGraphics, lowerGraphic, takeGraphic } from '../services/graphicsAir';
import type { AirGraphic } from '../lib/graphicsAir';
import { rawErrorText } from '../lib/describeError';
import { showToast } from '../lib/toasts';
import { t, tn } from '../i18n';

/**
 * The orders of the graphics bar, each with a toast: what happened and its undo, or why it did not
 * happen. They never reject. What is on air is known only from Rust, never from here.
 */
const UNDO_MS = 9000;

const failed = (message: string, error: unknown) => {
  showToast(message, 'error', rawErrorText(error));
};

/** An undo that would touch what somebody else put there since then does nothing. */
const undo = (run: () => Promise<boolean>) => async () => {
  try {
    if (!(await run())) showToast(t('air.undoFailed'), 'info', t('air.undoTooLate'));
  } catch (error) {
    failed(t('air.undoFailed'), error);
  }
};

const undoTake = (graphic: AirGraphic, replaced: AirGraphic | null) =>
  undo(async () => {
    const now = (await graphicsOnAir()).find((up) => up.layer === graphic.layer);
    if (now?.id !== graphic.id || now.version !== graphic.version || now.since !== graphic.since) return false;
    if (replaced) await takeGraphic(replaced.id, replaced.version);
    else await lowerGraphic(graphic.layer);
    return true;
  });

const undoLower = (lowered: AirGraphic[]) =>
  undo(async () => {
    const taken = new Set((await graphicsOnAir()).map((up) => up.layer));
    const free = lowered.filter((graphic) => !taken.has(graphic.layer));
    for (const graphic of free) await takeGraphic(graphic.id, graphic.version);
    return free.length === lowered.length;
  });

export async function takeToAir(id: string, version: number, name: string): Promise<void> {
  try {
    const { graphic, replaced } = await takeGraphic(id, version);
    showToast(t('air.taken', { name: graphic.name }), 'success', {
      detail: replaced ? t('air.replaced', { name: replaced.name }) : undefined,
      timeoutMs: UNDO_MS,
      // Only this one puts something on air again.
      action: { label: t('common.undo'), run: undoTake(graphic, replaced), pointerOnly: replaced !== null },
    });
  } catch (error) {
    failed(t('air.notTaken', { name }), error);
  }
}

export async function lowerFromAir(graphic: AirGraphic): Promise<void> {
  try {
    const lowered = await lowerGraphic(graphic.layer);
    if (!lowered) return;
    showToast(t('air.lowered', { name: lowered.name }), 'info', {
      detail: t('air.loweredDetail'),
      timeoutMs: UNDO_MS,
      action: { label: t('common.undo'), run: undoLower([lowered]), pointerOnly: true },
    });
  } catch (error) {
    failed(t('air.notLowered', { name: graphic.name }), error);
  }
}

export async function lowerAllFromAir(): Promise<void> {
  try {
    const lowered = await lowerAllGraphics();
    if (!lowered.length) {
      showToast(t('air.nothingUp'), 'info');
      return;
    }
    showToast(t('air.allLowered'), 'info', {
      detail: tn('air.allLoweredDetail', lowered.length),
      timeoutMs: UNDO_MS,
      action: { label: t('common.undo'), run: undoLower(lowered), pointerOnly: true },
    });
  } catch (error) {
    failed(t('air.notAllLowered'), error);
  }
}

import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import type { AirGraphic, GraphicLayer } from '../lib/graphicsAir';

/**
 * Takes and lowers the graphics of the bar (src-tauri/src/graphics/air.rs). Orders run one after
 * the other. One that fails rejects with a text for the operator, and what was on air stays.
 */

export interface TakenGraphic {
  graphic: AirGraphic;
  /** What it took the place of, on its layer or on the other one of the same place; also an other version of itself. */
  replaced: AirGraphic[];
  /** It is on air, but this did not come down and may cover it. Without `graphic` nobody knows what it is. */
  stillUp: { layer: GraphicLayer; graphic: AirGraphic | null } | null;
}

/**
 * After a take that failed: the answer to the take of this one was lost, now or before, and the next check puts
 * it on air, unless it is cancelled.
 */
export const waitingGraphic = (error: unknown): AirGraphic | null =>
  (error as { waiting?: AirGraphic | null } | null)?.waiting ?? null;

/** Without a `version`, the current one. */
export const takeGraphic = (id: string, version: number | null = null, requestedBy = 'operator') =>
  invoke<TakenGraphic>('graphics_take', { id, version, requestedBy });

/** Returns what came down, if there was anything. */
export const lowerGraphic = (layer: GraphicLayer) => invoke<AirGraphic | null>('graphics_down', { layer });

/** Empties the place of a `waitingGraphic`. False when something else has its place by now. */
export const cancelGraphic = ({ id, since }: AirGraphic) => invoke<boolean>('graphics_cancel', { id, since });

/** The logo, the badge and the crawl stay. */
export const lowerAllGraphics = () => invoke<AirGraphic[]>('graphics_all_down');

export const graphicsOnAir = () => invoke<AirGraphic[]>('graphics_on_air');

/** The whole list, after every change. */
export const onGraphicsAir = (handler: (onAir: AirGraphic[]) => void): Promise<UnlistenFn> =>
  listen<AirGraphic[]>('graphics://air', (event) => handler(event.payload));

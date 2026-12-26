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

/** The answer to a take was lost, and the next check puts it on this layer. Lowering the layer cancels that. */
export const comesOnLayer = (error: unknown): GraphicLayer | null =>
  (error as { comesOn?: GraphicLayer | null } | null)?.comesOn ?? null;

/** Without a `version`, the current one. */
export const takeGraphic = (id: string, version: number | null = null, requestedBy = 'operator') =>
  invoke<TakenGraphic>('graphics_take', { id, version, requestedBy });

/** Returns what came down, if there was anything. */
export const lowerGraphic = (layer: GraphicLayer) => invoke<AirGraphic | null>('graphics_down', { layer });

/** The logo, the badge and the crawl stay. */
export const lowerAllGraphics = () => invoke<AirGraphic[]>('graphics_all_down');

export const graphicsOnAir = () => invoke<AirGraphic[]>('graphics_on_air');

/** The whole list, after every change. */
export const onGraphicsAir = (handler: (onAir: AirGraphic[]) => void): Promise<UnlistenFn> =>
  listen<AirGraphic[]>('graphics://air', (event) => handler(event.payload));

import { drawOverlay, readOverlay, type OverlayData } from '../../templates-src/overlay/looks.js';
import graphicLayers from './graphicLayers.json';

/** The graphics of the bar on air (src-tauri/src/graphics/air.rs): one on each of three layers. */
export type GraphicLayer = 36 | 37 | 38;

export interface AirGraphic {
  layer: GraphicLayer;
  id: string;
  version: number;
  kind: string;
  name: string;
  title: string;
  /** UTC, in milliseconds. */
  since: number;
  requestedBy: string;
}

/** `null` for what the bar does not take: the logo, the station ID, the crawl. */
export function graphicLayerOf(kind: string): GraphicLayer | null {
  return Object.hasOwn(graphicLayers, kind) ? (graphicLayers[kind as keyof typeof graphicLayers] as GraphicLayer) : null;
}

/** A title (36) and breaking news (37) cover the same part of the picture: a take on one lowers the other. */
export const isSamePlace = (a: GraphicLayer, b: GraphicLayer) => a === b || (a !== 38 && b !== 38);

type Named = Pick<AirGraphic, 'id' | 'name'>;
const shortName = (name: string) => name.split(' · ')[0]!.trim() || name;

/** What a name says before « · », or all of it when one of `others` would read the same. */
export function nameOnScreen(graphic: Named, others: readonly Named[]): string {
  const short = shortName(graphic.name);
  return others.some((other) => other.id !== graphic.id && shortName(other.name) === short) ? graphic.name : short;
}

const text = (value: unknown) => (typeof value === 'string' ? value : '');

/**
 * What `playout/overlay.html` would get for a graphic with this content. `look` is the look on
 * air (`cgAdvisoryConfig`): with it the graphic stands as far from the rating badge as on air.
 */
export function overlayPreview(
  kind: string,
  data: Record<string, unknown>,
  style: Record<string, unknown>,
  look: object = {},
): OverlayData {
  return { kind, title: text(data.title), subtitle: text(data.subtitle), color: text(style.color), version: 0, look: { ...look } };
}

/**
 * Draws it in `host` with the code of the page itself, at rest, in place of what is there. `host`
 * is a box of 1920x1080 in the document; make it small with a CSS transform. The texts are
 * measured, so wait for `document.fonts.ready` first. Returns whether there was something to draw.
 */
export function drawPreview(host: HTMLElement, preview: OverlayData): boolean {
  host.replaceChildren();
  const overlay = readOverlay(preview);
  if (overlay) drawOverlay(host, overlay);
  return overlay !== null;
}

/** Data of `playout/overlay.html`, as `CG ADD` and `CG UPDATE` carry them. */
export interface OverlayData {
  kind: string;
  title: string;
  subtitle: string;
  /** `#rrggbb`. Anything else is the colour of the look. */
  color: string;
  version: number;
  /** Where the look on air has the rating badge. Left out: where it usually is. */
  look?: Record<string, unknown>;
}
export interface Overlay {
  look: 'title' | 'band' | 'corner';
  title: string;
  subtitle: string;
  color: string;
}
/** `null` when there is nothing to show. */
export function readOverlay(data: unknown): Overlay | null;
/** Draws at the end of `host`, a box of 1920x1080 in the document. The font Inter has to be loaded. */
export function drawOverlay(host: HTMLElement, overlay: Overlay): HTMLElement;

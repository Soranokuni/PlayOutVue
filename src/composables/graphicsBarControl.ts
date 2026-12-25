import { useSettingsStore } from '../stores/settings';
import type { FavoriteNumber } from '../services/graphicsBank';
import { moveFocus } from '../lib/moveFocus';

/**
 * What the header button, the shortcuts and Settings need of the graphics bar without loading it.
 * The bar itself is `components/graphics/GraphicsBar.vue`, and exists only while it is open.
 */
export type GraphicsBarView = 'closed' | 'names' | 'pictures';

interface OpenBar {
  favorite(number: FavoriteNumber): void;
  /** Returns whether something was armed. */
  disarm(): boolean;
}

let bar: OpenBar | null = null;
/** Pressed while the bar was closed: it arms this one when it has opened. */
let wanted: FavoriteNumber | null = null;

export function setGraphicsBarView(view: GraphicsBarView): void {
  const settings = useSettingsStore();
  settings.graphicsBarView = view;
  if (view === 'closed') wanted = null;
  else settings.graphicsBarOpensWith = view;
}

export function toggleGraphicsBar(): void {
  const settings = useSettingsStore();
  setGraphicsBarView(settings.graphicsBarView === 'closed' ? settings.graphicsBarOpensWith : 'closed');
}

export function pressFavorite(number: FavoriteNumber): void {
  if (bar) return bar.favorite(number);
  wanted = number;
  const settings = useSettingsStore();
  if (settings.graphicsBarView === 'closed') setGraphicsBarView(settings.graphicsBarOpensWith);
}

/** The button that opens the bar takes the focus of what goes away. */
export const focusGraphicsButton = () => moveFocus(document.querySelector<HTMLElement>('.rw-graphics-toggle-btn'));

export const disarmGraphic = (): boolean => bar?.disarm() ?? false;

/** Called by the bar when it can answer. Returns the favourite that was pressed before that. */
export function attachGraphicsBar(open: OpenBar): FavoriteNumber | null {
  bar = open;
  const pressed = wanted;
  wanted = null;
  return pressed;
}

export function detachGraphicsBar(open: OpenBar): void {
  if (bar === open) bar = null;
}

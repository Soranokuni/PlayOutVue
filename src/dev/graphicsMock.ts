import { watch } from 'vue';
import { isCasparConnected, isCasparPlaying } from '../services/caspar';
import type { AirGraphic } from '../lib/graphicsAir';
import { graphicLayerOf, isSamePlace } from '../lib/graphicsAir';
import type { Graphic, GraphicContent, GraphicInput, GraphicKind, GraphicPatch } from '../services/graphicsBank';
import { useRundownStore, type ComplianceRating } from '../stores/rundown';

/**
 * A graphics bank and an engine in memory, to look at the graphics bar in a browser without Tauri.
 * Nothing imports this file, so no build has it. With `vite` running, in the console of the page:
 *
 *   const gfx = await import('/src/dev/graphicsMock.ts'); gfx.start();
 *
 * Then Ctrl+G. The rest of `gfx` makes the other states. A reload ends it.
 */
interface Row {
  kind: GraphicKind;
  name: string;
  folder: string;
  title: string;
  subtitle: string;
  color?: string;
}

const ROWS: Row[] = [
  { kind: 'overlay', name: 'Πρωινή παρέα · σήμα', folder: 'Εκπομπές', title: 'ΠΡΩΙΝΗ ΠΑΡΕΑ', subtitle: 'κάθε μέρα στις 10' },
  { kind: 'lower_third', name: 'Άννα Παραδείγματος · παρουσίαση', folder: 'Τίτλοι', title: 'Άννα Παραδείγματος', subtitle: 'Παρουσίαση' },
  { kind: 'next_up', name: 'Στη συνέχεια · Το παλιό καράβι', folder: 'Πρόγραμμα', title: 'Το παλιό καράβι', subtitle: 'Στη συνέχεια, 22:50' },
  { kind: 'breaking', name: 'Έκτακτη είδηση', folder: 'Ειδήσεις', title: 'Κλειστός ο ορεινός δρόμος λόγω χιονιού', subtitle: 'ΕΚΤΑΚΤΟ' },
  { kind: 'overlay', name: 'Μουσική βραδιά · σήμα', folder: 'Εκπομπές', title: 'ΜΟΥΣΙΚΗ ΒΡΑΔΙΑ', subtitle: 'από την πλατεία', color: '#92400e' },
  { kind: 'lower_third', name: 'Νίκος Δοκιμαστικός · μουσικός', folder: 'Τίτλοι', title: 'Νίκος Δοκιμαστικός', subtitle: 'Μουσικός' },
  { kind: 'lower_third', name: 'Ένα πολύ μεγάλο όνομα γραφικού για να φανεί πώς κόβεται στην κάρτα', folder: 'Τίτλοι', title: 'Ένας πολύ μεγάλος τίτλος που δεν χωράει ολόκληρος σε μία γραμμή της οθόνης', subtitle: 'Με δεύτερη γραμμή' },
  { kind: 'overlay', name: 'Καιρός · βουνό 2°', folder: 'Ειδήσεις', title: '2°  ΒΟΥΝΟ', subtitle: 'χιόνια στα ορεινά', color: '#1e3a8a' },
  { kind: 'next_up', name: 'Χρόνια πολλά', folder: '', title: 'Χρόνια πολλά', subtitle: 'Από όλους μας', color: '#14532d' },
];

let bank: GraphicContent[] = [];
let onAir: AirGraphic[] = [];
let ids = 0;
let isBankBroken = false;
let isEngineAway = false;
let nextFailure: unknown = '';
let isStuck = false;
let airDelay = 0;
let takeDelay = 0;
let isTooLate = false;
/** Every command that the page sent, for a look at what a click does. */
export const calls: string[] = [];

const add = (row: Row, favorite: Graphic['favorite'] = null): GraphicContent => {
  const graphic: GraphicContent = {
    id: `mock-${++ids}`,
    kind: row.kind,
    name: row.name,
    templateId: 'playout/overlay',
    folder: row.folder,
    tags: [],
    locked: false,
    currentVersion: 1,
    thumbAsset: null,
    createdBy: 'operator',
    createdAt: ids,
    updatedAt: ids,
    favorite,
    deletedAt: null,
    content: { version: 1, createdAt: ids, createdBy: 'operator', note: '' },
    data: { title: row.title, subtitle: row.subtitle },
    style: { color: row.color ?? '' },
  };
  bank.push(graphic);
  return graphic;
};

const listeners = new Map<number, { event: string; callback: number }>();
const callbacks = new Map<number, (message: unknown) => void>();
const emit = (event: string, payload: unknown) =>
  listeners.forEach((listener, id) => listener.event === event && callbacks.get(listener.callback)?.({ event, id, payload }));
const heard = () => emit('graphics://air', [...onAir]);

/** What Rust answers. An unknown command fails, as it does without this file. */
const commands: Record<string, (args: any) => unknown> = {
  'plugin:event|listen': ({ event, handler }) => {
    listeners.set(++ids, { event, callback: handler });
    return ids;
  },
  'plugin:event|unlisten': ({ eventId }) => void listeners.delete(eventId),
  bank_list: () => {
    if (isBankBroken) throw 'The graphics bank could not be opened: the file is read-only.';
    return bank.map((graphic) => ({ ...graphic }));
  },
  bank_get: ({ id }) => {
    const found = bank.find((graphic) => graphic.id === id);
    if (!found) throw 'There is no such graphic.';
    return { ...found };
  },
  bank_save: ({ graphic }: { graphic: GraphicInput }) => {
    const { title, subtitle } = graphic.data as Record<string, string>;
    const saved = add({ kind: graphic.kind, name: graphic.name, folder: graphic.folder ?? '', title: title ?? '', subtitle: subtitle ?? '', color: String(graphic.style.color ?? '') });
    emit('graphics://bank-changed', saved.id);
    return { ...saved };
  },
  bank_update_meta: ({ id, patch }: { id: string; patch: GraphicPatch }) => {
    bank = bank.map((graphic) =>
      graphic.id === id ? { ...graphic, ...patch } : patch.favorite && graphic.favorite === patch.favorite ? { ...graphic, favorite: null } : graphic,
    );
    emit('graphics://bank-changed', id);
    return bank.find((graphic) => graphic.id === id);
  },
  graphics_on_air: async () => {
    if (airDelay) await new Promise((resolve) => setTimeout(resolve, airDelay));
    return [...onAir];
  },
  graphics_take: async ({ id, version, requestedBy }) => {
    if (takeDelay) await new Promise((resolve) => setTimeout(resolve, takeDelay));
    order();
    const found = bank.find((graphic) => graphic.id === id);
    const layer = found && graphicLayerOf(found.kind);
    if (!layer) throw 'There is no such graphic.';
    const inPlace = onAir.filter((graphic) => isSamePlace(graphic.layer, layer));
    const beside = isStuck ? inPlace.find((graphic) => graphic.layer !== layer) : undefined;
    isStuck = false;
    const stillUp = beside ? { layer: beside.layer, graphic: beside } : null;
    const replaced = inPlace.filter((graphic) => graphic !== beside);
    const graphic: AirGraphic = {
      layer,
      id,
      version: version ?? found.currentVersion,
      kind: found.kind,
      name: found.name,
      title: String(found.data.title),
      since: Math.max(Date.now(), ...onAir.map((other) => other.since + 1)),
      requestedBy,
    };
    onAir = [...onAir.filter((other) => !replaced.includes(other)), graphic];
    heard();
    return { graphic, replaced, stillUp };
  },
  graphics_down: ({ layer }) => {
    order();
    const lowered = onAir.find((graphic) => graphic.layer === layer) ?? null;
    onAir = onAir.filter((graphic) => graphic !== lowered);
    heard();
    return lowered;
  },
  graphics_cancel: () => {
    order();
    return !isTooLate;
  },
  graphics_all_down: () => {
    order();
    const lowered = onAir;
    onAir = [];
    heard();
    return lowered;
  },
};

const order = () => {
  if (isEngineAway) throw 'CasparCG did not answer: not connected';
  if (!nextFailure) return;
  const why = nextFailure;
  nextFailure = '';
  throw why;
};

export function start() {
  bank = [];
  onAir = [];
  nextFailure = '';
  isStuck = false;
  airDelay = 0;
  takeDelay = 0;
  isTooLate = false;
  isBankBroken = false;
  ROWS.forEach((row, i) => add(row, i < 4 ? ((i + 1) as 1 | 2 | 3 | 4) : null));
  const page = window as any;
  page.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: (_event: string, id: number) => listeners.delete(id) };
  page.__TAURI_INTERNALS__ = {
    ...page.__TAURI_INTERNALS__,
    transformCallback: (callback: (message: unknown) => void) => {
      callbacks.set(++ids, callback);
      return ids;
    },
    unregisterCallback: (id: number) => callbacks.delete(id),
    invoke: async (command: string, args: unknown) => {
      calls.push(command);
      const answer = commands[command];
      if (!answer) throw `The mock does not have ${command}`;
      return answer(args);
    },
  };
  // The app tries to connect by itself, and fails.
  watch(isCasparConnected, () => (isCasparConnected.value = !isEngineAway), { immediate: true, flush: 'sync' });
  return 'Ctrl+G';
}

/** CasparCG goes away, or comes back. */
export function engine(isThere: boolean) {
  isEngineAway = !isThere;
  isCasparConnected.value = isThere;
}

/** The next take or down fails with this text. */
export function fail(why: unknown = 'CasparCG refused the graphic (code 500).') {
  nextFailure = why;
}

/** The next take is on air, but does not lower what is on the other layer of its place. */
export function stick() {
  isStuck = true;
}

/** The answer to what is on air comes this much later, as from a busy PC. */
export function delayAir(ms = 1500) {
  airDelay = ms;
}

/** The answer to a take comes this much later. */
export function delayTakes(ms = 1500) {
  takeDelay = ms;
}

/** Something else has the place of the graphic that waited. */
export function takePlaceOfWaiting() {
  isTooLate = true;
}

/** The bank cannot be read, or can again. */
export function bankReadable(isReadable: boolean) {
  isBankBroken = !isReadable;
  emit('graphics://bank-changed', null);
}

/** An empty bank, as on a new PC. */
export function empty() {
  bank = [];
  emit('graphics://bank-changed', null);
}

/** A row with this rating plays, for the chip of the badge. */
export function play(rating: ComplianceRating = '12') {
  type Draft = Parameters<typeof rundown.addItem>[0];
  const rundown = useRundownStore();
  rundown.addItem({ name: 'Δοκιμαστικό κλιπ', type: 'video', path: 'test/clip.mxf', duration: 600, complianceRating: rating } as Partial<Draft> as Draft);
  rundown.onAirPlaylistId = rundown.activePlaylistId;
  if (rundown.onAirPlaylist) rundown.onAirPlaylist.currentPlayingIndex = rundown.onAirPlaylist.items.length - 1;
  isCasparPlaying.value = true;
}

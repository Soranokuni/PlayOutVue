import { watch } from 'vue';
import { appProfile, saveAppProfile } from '../services/appProfile';
import { isCasparConnected, isCasparPlaying } from '../services/caspar';
import type { AirGraphic } from '../lib/graphicsAir';
import { graphicLayerOf, isSamePlace } from '../lib/graphicsAir';
import type { Graphic, GraphicContent, GraphicInput, GraphicKind, GraphicPatch, GraphicVersion } from '../services/graphicsBank';
import type { Brand, BrandData, BrandLogo } from '../services/brandKit';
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
let brand: Brand;
let brandHistory: { about: GraphicVersion; data: BrandData }[] = [];
let brandFailure = '';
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

/** Plain rectangles. They are not the logo of anybody. */
const SAMPLES = [
  { name: 'Δείγμα 1', color: '#b45309', width: 400, height: 100, background: 'light', medium: 'Οθόνη', note: '', minPx: 120 },
  { name: 'Δείγμα 2', color: '#a5b4fc', width: 120, height: 200, background: 'dark', medium: 'Κοινωνικά δίκτυα', note: 'Μόνο σε σκούρο φόντο', minPx: 0 },
  { name: 'Δείγμα 3 με ένα όνομα που δεν χωράει στην κάρτα', color: '#0f766e', width: 200, height: 200, background: 'any', medium: '', note: '', minPx: 48 },
] as const;
const sampleLogos = (): BrandLogo[] =>
  SAMPLES.map(({ name, width, height, background, medium, note, minPx }, i) => ({
    name, width, height, background, medium, note, minPx,
    sha256: String(i + 1).repeat(64),
    mime: 'image/svg+xml',
    hasAlpha: i > 0,
    source: `sample-${i + 1}.svg`,
    official: true,
    bytesPath: '',
  }));
const SAMPLE_DATA: BrandData = {
  colors: [{ name: 'Δείγμα χρώματος 1', value: '#b45309' }, { name: 'Δείγμα χρώματος 2', value: '#0f766e' }],
  fonts: [{ family: 'Inter', role: 'Τίτλοι' }, { family: 'Roboto Mono', role: 'Ώρα' }],
  positions: { action_pct: 3.5, title_pct: 5, ticker_pct: 12 },
};
const NO_DATA: BrandData = { colors: [], fonts: [], positions: { action_pct: 3.5, title_pct: 5 } };
const addBrandData = (data: BrandData, note = '') => {
  const about: GraphicVersion = { version: brand.version + 1, createdAt: Date.now(), createdBy: 'operator', note };
  brandHistory = [{ about, data: structuredClone(data) }, ...brandHistory];
  brand = { ...brand, version: about.version, data: structuredClone(data) };
};
const brandNow = () => {
  if (brandFailure) throw { code: brandFailure, detail: 'The English detail of the mock.' };
  return structuredClone(brand);
};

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
  bank_asset_data: ({ sha256 }) => {
    const sample = SAMPLES[Number(sha256[0]) - 1];
    if (!sample) throw { code: 'asset_unknown', detail: 'The picture is not in the graphics bank.' };
    const { color, width, height } = sample;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="100%" height="100%" fill="${color}"/></svg>`;
    return { mime: 'image/svg+xml', base64: btoa(svg) };
  },
  'plugin:dialog|open': () => 'E:/sample-kit',
  brand_get: brandNow,
  brand_versions: () => brandNow() && brandHistory.map(({ about }) => about),
  brand_set: ({ data }) => {
    brandNow();
    addBrandData(data);
    return brandNow();
  },
  brand_restore: ({ version }) => {
    brandNow();
    addBrandData(brandHistory.find(({ about }) => about.version === version)!.data, `Επαναφορά της έκδοσης ${version}`);
    return brandNow();
  },
  brand_logo_remove: ({ sha256 }) => {
    brandNow();
    brand.logos = brand.logos.filter((logo) => logo.sha256 !== sha256);
    return brandNow();
  },
  brand_import: () => {
    brandNow();
    brand.logos = sampleLogos();
    const imported = brand.logos.map((logo) => ({ ...logo, warnings: logo.hasAlpha ? [] : ['no_alpha'] }));
    return { brand: brandNow(), imported };
  },
  brand_export: () => brandNow().logos.length,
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

/** What a program asked for (services/mcpRequests.ts). */
let requests: any[] = [];
const cards = () => requests.map(({ ends, ...card }) => ({ ...card, leftMs: Math.max(0, ends - Date.now()) }));
const showCards = () => emit('mcp://requests', cards());
const finish = (id: string) => {
  const found = requests.find((one) => one.id === id);
  if (!found) throw 'It has ended.';
  requests = requests.filter((one) => one !== found);
  showCards();
  return found;
};
Object.assign(commands, {
  mcp_requests: cards,
  mcp_approve: async ({ id }: any) => {
    const { wish, subject } = finish(id);
    if (wish === 'take') return { taken: await commands.graphics_take!({ id: subject.id, version: subject.version, requestedBy: 'mcp' }), lowered: null };
    return { taken: null, lowered: commands.graphics_down!({ layer: graphicLayerOf(subject.kind) }) };
  },
  mcp_put_aside: ({ id, keep }: any) => { finish(id); return { isDeleted: !keep }; },
  mcp_bring_back: () => {
    propose();
    return true;
  },
  set_app_profile: ({ modules }: any) => ({ ...appProfile.value, modules: modules ?? appProfile.value.modules }),
});

/** A program asks for the graphic at this place of the bank. `gfx.mcpOn()` first. */
export function propose(at = 5, seconds = 120, wish: 'take' | 'down' = 'take', message = 'Ο τίτλος για τον καλεσμένο, όπως τον ζήτησες.', client = 'claude-ai') {
  const { currentVersion, ...graphic } = bank[at]!;
  const subject = { ...graphic, version: currentVersion, sha256: graphic.id, up: onAir.find((one) => one.id === graphic.id) ?? null };
  requests = [...requests, { id: `r-${++ids}`, client, message, wish, subject, state: 'waiting', ends: Date.now() + seconds * 1000 }];
  showCards();
}

/** As after the MCP module was turned on. */
export const mcpOn = () => saveAppProfile({ modules: { ...appProfile.value.modules, mcp: true } });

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
  requests = [];
  nextFailure = '';
  isStuck = false;
  airDelay = 0;
  takeDelay = 0;
  isTooLate = false;
  isBankBroken = false;
  brandFailure = '';
  brandHistory = [];
  brand = { version: 0, data: NO_DATA, logos: sampleLogos() };
  addBrandData(NO_DATA);
  addBrandData(SAMPLE_DATA, 'Εισαγωγή');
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

/** A Brand Kit with nothing in it. Open the Settings after it. */
export function brandEmpty() {
  brandHistory = [];
  brand = { version: 0, data: NO_DATA, logos: [] };
}

/** Every call of the Brand Kit is refused with this code, or none is. */
export function brandRefuses(code = 'bank_unavailable') {
  brandFailure = code;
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

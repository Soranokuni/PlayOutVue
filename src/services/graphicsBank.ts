import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';

/**
 * The graphics bank (src-tauri/src/graphics). Nothing on air depends on it: a call that fails
 * concerns only the screen that made it.
 */

export type GraphicKind =
  | 'logo'
  | 'station_id'
  | 'crawl'
  | 'lower_third'
  | 'next_up'
  | 'breaking'
  | 'countdown'
  | 'clock'
  | 'tag'
  | 'scene'
  | 'overlay';
export type GraphicAuthor = 'operator' | 'studio' | 'mcp' | 'ai';
export type FavoriteNumber = 1 | 2 | 3 | 4;
export type JsonObject = Record<string, unknown>;

export interface BankStatus {
  /** `newer`: written by a newer Aether and left alone. `unavailable`: tried again on the next call. */
  state: 'ok' | 'newer' | 'unavailable';
  error: string | null;
  folder: string;
  schemaVersion: number;
  graphics: number;
  /** Damaged databases that were moved aside. */
  brokenCopies: string[];
  /** Why the look on air is not the current one in the bank, if it is not. */
  lookError: string | null;
}

/** Times are UTC, in milliseconds. */
export interface Graphic {
  id: string;
  kind: GraphicKind;
  name: string;
  templateId: string;
  folder: string;
  tags: string[];
  locked: boolean;
  currentVersion: number;
  thumbAsset: string | null;
  createdBy: GraphicAuthor;
  createdAt: number;
  updatedAt: number;
  favorite: FavoriteNumber | null;
  deletedAt: number | null;
}

export interface GraphicVersion {
  version: number;
  createdAt: number;
  createdBy: GraphicAuthor;
  note: string;
}

export interface GraphicContent extends Graphic {
  /** The version that `data` and `style` belong to. */
  content: GraphicVersion;
  data: JsonObject;
  style: JsonObject;
}

export interface GraphicFilter {
  kind?: GraphicKind;
  folder?: string;
  /** Every word must be in the name, the folder or a tag. Case and accents do not matter. */
  query?: string;
  includeDeleted?: boolean;
}

export interface GraphicInput {
  /** Left out for a new graphic. */
  id?: string;
  kind: GraphicKind;
  name: string;
  folder?: string;
  tags?: string[];
  templateId: string;
  data: JsonObject;
  style: JsonObject;
  note?: string;
  /** Left out: the graphic keeps the one it has. */
  thumbAsset?: string;
}

export interface GraphicPatch {
  name?: string;
  folder?: string;
  tags?: string[];
  /** Taken from the graphic that had it. `null` removes it. */
  favorite?: FavoriteNumber | null;
  locked?: boolean;
}

export interface RestoredGraphic {
  /** With a `bankError`, as the bank had it before. */
  graphic: Graphic;
  /** Only for the look on air: restored, but it did not reach CasparCG. */
  deployError: string | null;
  /** Only for the look on air: restored, but the bank does not say so yet. Its next use puts that right. */
  bankError: string | null;
}

export interface OnAirLogEntry {
  at: number;
  graphicId: string;
  version: number | null;
  layer: number;
  action: string;
  requestedBy: string;
  approvedBy: string | null;
}

/** The graphic whose versions are the looks that CG Studio saved for air. */
export const LOOK_ON_AIR_ID = 'look-default';

export const bankStatus = () => invoke<BankStatus>('bank_status');

export const listGraphics = (filter: GraphicFilter = {}) => invoke<Graphic[]>('bank_list', { filter });

export const getGraphic = (id: string, version?: number) => invoke<GraphicContent>('bank_get', { id, version });

export const saveGraphic = (graphic: GraphicInput) => invoke<Graphic>('bank_save', { graphic });

export const graphicVersions = (id: string) => invoke<GraphicVersion[]>('bank_versions', { id });

/** For `LOOK_ON_AIR_ID` this changes what is on air, so ask first. */
export const restoreGraphic = (id: string, version: number) =>
  invoke<RestoredGraphic>('bank_restore', { id, version });

export const duplicateGraphic = (id: string) => invoke<Graphic>('bank_duplicate', { id });

export const updateGraphic = (id: string, patch: GraphicPatch) => invoke<Graphic>('bank_update_meta', { id, patch });

export const deleteGraphic = (id: string) => invoke<Graphic>('bank_delete', { id });

export const undeleteGraphic = (id: string) => invoke<Graphic>('bank_undelete', { id });

export const onAirLog = (limit = 100) => invoke<OnAirLogEntry[]>('bank_log', { limit });

/** `id` is null when any graphic may have changed. */
export const onBankChanged = (handler: (id: string | null) => void): Promise<UnlistenFn> =>
  listen<string | null>('graphics://bank-changed', (event) => handler(event.payload));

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

/** A picture of the bank, named by the sha256 of its bytes. */
export interface GraphicAsset {
  sha256: string;
  mime: 'image/png' | 'image/webp' | 'image/svg+xml';
  width: number;
  height: number;
  hasAlpha: boolean;
  /** The name of the file it came from. */
  source: string;
  official: boolean;
  bytesPath: string;
}

export interface ImportedAsset extends GraphicAsset {
  /**
   * `no_alpha`: no transparent pixel, so it shows as a full rectangle.
   * `no_view_box`: the page cannot scale this SVG, and shows the corner that fits.
   */
  warnings: Array<'no_alpha' | 'no_view_box'>;
}

export interface AssetData {
  mime: GraphicAsset['mime'];
  base64: string;
}

/** What the calls for pictures reject with. `detail` is English, for when a code has no translation. */
export interface AssetRefusal {
  code:
    | 'file_unreadable'
    | 'file_not_plain'
    | 'file_too_large'
    | 'type_unknown'
    | 'image_size'
    | 'image_broken'
    | 'image_animated'
    | 'svg_encoding'
    | 'svg_broken'
    | 'svg_root'
    | 'svg_doctype'
    | 'svg_instruction'
    | 'svg_too_complex'
    | 'svg_element'
    | 'svg_attribute'
    | 'svg_link'
    | 'svg_css'
    | 'svg_no_size'
    | 'asset_unknown'
    | 'bank_unavailable'
    | 'deploy_failed'
    | 'look_not_saved';
  detail: string;
}

/** Rust says it when the station logo was chosen, with a `StationLogo`. */
export const STATION_LOGO_EVENT = 'graphics://station-logo';

/** At most one is not empty. Both empty: the logo of the look. */
export interface StationLogo {
  customLogoSvgPath: string;
  customLogoImage: string;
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

/** Puts a PNG, WebP or SVG file into the bank. Nothing on air changes. */
export const importAsset = (path: string) => invoke<ImportedAsset>('bank_import_asset', { path });

/** The same for a file that was dropped on the window. */
export const importAssetBytes = (name: string, base64: string) =>
  invoke<ImportedAsset>('bank_import_asset_bytes', { name, base64 });

export const assetInfo = (sha256: string) => invoke<GraphicAsset | null>('bank_asset_info', { sha256 });

/** The bytes of a picture. For an `<img>` only: an SVG never goes into the page as markup. */
export const assetData = (sha256: string) => invoke<AssetData>('bank_asset_data', { sha256 });

/** Changes the station logo on air, so ask first. `null` brings back the logo of the look. */
export const setStationLogo = (sha256: string | null) => invoke<StationLogo>('graphics_set_logo', { sha256 });

/** `id` is null when any graphic may have changed. */
export const onBankChanged = (handler: (id: string | null) => void): Promise<UnlistenFn> =>
  listen<string | null>('graphics://bank-changed', (event) => handler(event.payload));

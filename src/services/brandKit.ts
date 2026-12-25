import { invoke } from '@tauri-apps/api/core';
import type { AssetRefusal, GraphicAsset, GraphicVersion, ImportedAsset } from './graphicsBank';

/**
 * The Brand Kit (src-tauri/src/graphics/brand.rs): the official logos of the station, its colours,
 * fonts and safe positions. Nothing on air reads it.
 */

export interface BrandColor {
  name: string;
  /** `#rrggbb` */
  value: string;
}

export interface BrandFont {
  family: 'Inter' | 'Montserrat' | 'Roboto' | 'Roboto Mono';
  role: string;
}

/** Distances from the edges of the picture, in percent of its side. */
export interface BrandPositions {
  /** 3.5 unless the station says otherwise, as in EBU R 95. */
  action_pct: number;
  /** 5 unless the station says otherwise. */
  title_pct: number;
  /** Others that the station uses. */
  [name: `${string}_pct`]: number;
}

export interface BrandData {
  colors: BrandColor[];
  fonts: BrandFont[];
  positions: BrandPositions;
}

/** Its picture never changes: `official` is always true. */
export interface BrandLogo extends GraphicAsset {
  name: string;
  /** Where it is used, in the words of the station. */
  medium: string;
  note: string;
  /** The background it is made for. */
  background: 'light' | 'dark' | 'any';
  /** It is not to be shown narrower than this. 0: nothing is said. */
  minPx: number;
}

export interface Brand {
  /** 0 until something was saved: `data` is then the default. */
  version: number;
  data: BrandData;
  logos: BrandLogo[];
}

export interface BrandImported {
  brand: Brand;
  /** The logos of this folder, with what an upload would warn about. */
  imported: ImportedAsset[];
}

/** What these calls reject with. `detail` is English, for when a code has no translation. */
export interface BrandRefusal {
  code:
    | AssetRefusal['code']
    | 'official_locked'
    | 'brand_data'
    | 'brand_version_unknown'
    | 'logo_unknown'
    | 'folder_unreadable'
    | 'folder_unwritable'
    | 'folder_timeout'
    | 'folder_not_ours'
    | 'kit_invalid'
    | 'kit_newer'
    | 'kit_name'
    | 'kit_empty'
    | 'kit_too_many'
    | 'kit_too_large';
  detail: string;
}

export const getBrand = () => invoke<Brand>('brand_get');

/** The whole data, as a new version. What is left out gets its default. */
export const setBrand = (data: Partial<BrandData>, note?: string) => invoke<Brand>('brand_set', { data, note });

export const brandVersions = () => invoke<GraphicVersion[]>('brand_versions');

/** Copies the data of an old version as a new one. The logos have no versions. */
export const restoreBrand = (version: number) => invoke<Brand>('brand_restore', { version });

/**
 * Takes a folder with `kit.json` and `logos/`, or with pictures only: all of it or nothing. Its
 * logos become official pictures for good.
 */
export const importBrand = (folder: string) => invoke<BrandImported>('brand_import', { folder });

/** Writes a folder that `importBrand` takes back. Resolves to the number of logos. */
export const exportBrand = (folder: string) => invoke<number>('brand_export', { folder });

/** The picture stays in the bank, and an import brings the logo back. */
export const removeBrandLogo = (sha256: string) => invoke<Brand>('brand_logo_remove', { sha256 });

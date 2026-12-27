import { t, type MessageKey } from '../i18n';
import type { BrandRefusal } from '../services/brandKit';
import { rawErrorText } from './describeError';

/** What an operator can do about it is the same for the codes that share a text. */
const TEXTS: Partial<Record<BrandRefusal['code'], MessageKey>> = {
  file_unreadable: 'refusal.fileUnreadable',
  file_not_plain: 'refusal.fileUnreadable',
  file_too_large: 'refusal.fileTooLarge',
  type_unknown: 'refusal.type',
  image_size: 'refusal.imageSize',
  image_broken: 'refusal.imageBroken',
  image_animated: 'refusal.imageAnimated',
  svg_encoding: 'refusal.svgBroken',
  svg_broken: 'refusal.svgBroken',
  svg_root: 'refusal.svgBroken',
  svg_doctype: 'refusal.svgForbidden',
  svg_instruction: 'refusal.svgForbidden',
  svg_element: 'refusal.svgForbidden',
  svg_attribute: 'refusal.svgForbidden',
  svg_link: 'refusal.svgForbidden',
  svg_css: 'refusal.svgForbidden',
  svg_too_complex: 'refusal.svgTooComplex',
  svg_no_size: 'refusal.svgNoSize',
  bank_unavailable: 'refusal.bank',
  brand_data: 'refusal.brandData',
  brand_version_unknown: 'refusal.versionUnknown',
  logo_unknown: 'refusal.logoUnknown',
  folder_unreadable: 'refusal.folderUnreadable',
  folder_unwritable: 'refusal.folderUnwritable',
  folder_timeout: 'refusal.folderTimeout',
  folder_not_ours: 'refusal.folderNotOurs',
  kit_invalid: 'refusal.kitInvalid',
  kit_newer: 'refusal.kitNewer',
  kit_name: 'refusal.kitName',
  kit_empty: 'refusal.kitEmpty',
  kit_too_many: 'refusal.kitTooMany',
  kit_too_large: 'refusal.kitTooLarge',
};

/** A refusal in the language of the app. `detail` is English: for a tooltip, never next to the text. */
export function refusalText(why: unknown): { text: string; detail: string } {
  const { code, detail } = (why ?? {}) as Partial<BrandRefusal>;
  const key = code && Object.hasOwn(TEXTS, code) ? TEXTS[code] : undefined;
  return { text: t(key ?? 'refusal.other'), detail: detail ?? rawErrorText(why) };
}

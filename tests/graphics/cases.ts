import { readFileSync } from 'node:fs'
import { buildAdvisoryCgData, NO_ADVISORY_SVGS } from '../../src/lib/advisoryPayload'
import { CONTENT_TYPE_IDS } from '../../src/lib/contentTypes'
import { buildGreekAdvisoryText, type ContentDescriptorId } from '../../src/lib/greekCompliance'

/**
 * Everything the rundown's right-click menu can put on one row: 11 rating
 * choices, 16 sets of warnings, ΤΠ on or off, and 11 tags. 3,872 rows.
 */
export interface Row {
  rating: string
  /** "Μόνο Σήμα": the badge without its explanation. */
  badgeOnly: boolean
  descriptors: ContentDescriptorId[]
  tp: boolean
  tag: string
}

export const RATINGS = ['k', '8', '12', '16', '18']
export const MODES = [
  ...RATINGS.map((rating) => ({ rating, badgeOnly: false })),
  ...RATINGS.map((rating) => ({ rating, badgeOnly: true })),
  { rating: 'none', badgeOnly: false },
]
export const DESCRIPTORS: ContentDescriptorId[] = ['violence', 'sex', 'substances', 'language']
export const DESCRIPTOR_SETS = Array.from({ length: 16 }, (_, bits) => DESCRIPTORS.filter((_d, i) => bits & (1 << i)))
export const TAGS = ['none', 'live', ...CONTENT_TYPE_IDS]

export const textKey = (row: Row) => `${row.rating}${row.badgeOnly ? ' badge only' : ''} [${row.descriptors.join(' ')}]`
export const tagKey = (row: Row) => `${row.tag}${row.tp ? ' +tp' : ''}`
export const rowName = (row: Row) => `${textKey(row)} ${tagKey(row)}`

export function allRows(): Row[] {
  const rows: Row[] = []
  for (const mode of MODES)
    for (const descriptors of DESCRIPTOR_SETS)
      for (const tp of [false, true]) for (const tag of TAGS) rows.push({ ...mode, descriptors, tp, tag })
  return rows
}

/** The row as the rundown stores it (RundownList.vue: ctxSetAgeRating, ctxToggleDescriptor, ctxSetContentType). */
export function rundownItem(row: Row): any {
  return {
    type: row.tag === 'live' ? 'live' : 'media',
    complianceRating: row.rating,
    complianceText: row.badgeOnly ? '__LOGO_ONLY__' : buildGreekAdvisoryText(row.descriptors),
    complianceDescriptors: row.descriptors,
    tp_flag: row.tp,
    content_type: row.tag === 'live' ? 'none' : row.tag,
  }
}

/** What PlayOut sends today, as JSON carries it. */
export function livePayload(row: Row, styling: any): any {
  return JSON.parse(JSON.stringify(buildAdvisoryCgData(rundownItem(row), { cgAdvisoryConfig: styling }, NO_ADVISORY_SVGS)))
}

// ---- What PlayOut sent on 24-12-2026, the day the look was approved ----

export interface Frozen {
  common: Record<string, unknown>
  text: Record<string, Record<string, unknown>>
  tag: Record<string, Record<string, unknown>>
  styling: Record<string, unknown>
  /** One hash over the font files. */
  fonts: string
}

export const TEXT_FIELDS = [
  'rating', 'rating_text', 'warning_text', 'text', 'custom_text', 'explanation', 'show_explanation', 'warnings',
]
export const TAG_FIELDS = ['tp', 'content_type', 'is_live', 'show_tag']

export const frozen: Frozen = JSON.parse(readFileSync(new URL('./reference/payloads.json', import.meta.url), 'utf8'))

export function frozenPayload(row: Row): any {
  const payload: any = { ...frozen.common, ...frozen.text[textKey(row)], ...frozen.tag[tagKey(row)], styling: frozen.styling }
  // A row with nothing to say sends no warnings either.
  if (row.rating === 'none' && !row.tp && row.tag === 'none') payload.warnings = []
  return payload
}

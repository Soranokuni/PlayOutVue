import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { layers } from './candidate.mjs'
import { allRows, frozen, frozenPayload, livePayload, rowName, type Row } from './cases'
import { change, openStage, pixelDifference, shoot, TEMPLATES } from './harness.mjs'
import { dataFaults, templateFaults } from './mutations.mjs'

/**
 * The graphics the owner approved on 24-12-2026, against the graphics PlayOut
 * would put on air now. Both are drawn by the same browser at the same moments
 * and must be the same, first line by line (what is painted, where, how), then
 * pixel by pixel. Run with `npx vitest run --config vitest.graphics.config.ts`.
 *
 * GRAPHICS_FULL=1 compares the pixels of every row; GRAPHICS_FRAMES=1 keeps
 * the frames of a few rows in tests/graphics/out.
 */
declare const load: any, compare: any, update: any, seek: any, stop: any, texts: any, standsStill: any

const FULL = !!process.env.GRAPHICS_FULL
const OUT = path.resolve(__dirname, 'out')
const PAGES = 4
const HOLD = 30 // both holds of the approved look, seconds

// The moments that matter, from the timeline of the approved look.
const EVERY_ROW = [0.12, 0.5, 1.1, 15, 31.1, 31.6, 45, 62, 63.5]
const EVERY_STEP = [
  0, 0.05, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.92, 1.05, 1.2, 1.5, 15, 30.88, 30.95, 31.1, 31.2, 31.32, 31.45,
  31.6, 31.75, 31.95, 32.1, 45, 61.75, 61.9, 62.05, 62.2, 62.35, 62.5, 62.7, 90, 3600,
]
const PIXELS = [0.2, 0.6, 5, 31.1, 31.5, 45, 62, 62.3, 90]

const live = JSON.parse(readFileSync(path.join(TEMPLATES, 'advisory_default_preset.json'), 'utf8'))
let styling: any
let stage: Awaited<ReturnType<typeof openStage>>

const reference = ['/reference/advisory.html?onair=1']
const candidate = (root = 'candidate') => layers.map((layer: any) => `/${root}/${layer.url}`)
const forLayers = (payload: any) => layers.map((layer: any) => layer.data(payload))
const job = (row: Row, fault = (p: any) => p) => ({
  name: rowName(row),
  reference: frozenPayload(row),
  candidate: forLayers(fault(livePayload(row, styling))),
})
const row = (rating: string, descriptors: string, more: Partial<Row> = {}): Row => ({
  rating,
  badgeOnly: false,
  descriptors: descriptors.split(' ').filter(Boolean) as Row['descriptors'],
  tp: false,
  tag: 'none',
  ...more,
})

async function open(page: any, root?: string) {
  await page.run((a: any, b: any) => Promise.all([load('reference', a), load('candidate', b)]).then(() => null), reference, candidate(root))
}

/** Shares the work among the pages. */
async function spread<T>(items: T[], work: (page: any, item: T) => Promise<void>) {
  const queue = [...items]
  await Promise.all(
    stage.pages.map(async (page) => {
      for (let item = queue.shift(); item !== undefined; item = queue.shift()) await work(page, item)
    }),
  )
}
const slices = <T>(list: T[], size: number) =>
  Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size))

async function compareAll(rows: Row[], times: number[]) {
  const found: any[] = []
  let samples = 0
  await spread(slices(rows, 88), async (page, part) => {
    if (found.length >= 5) return
    await open(page)
    const result = await page.run((jobs: any, at: any) => compare(jobs, at), part.map((r) => job(r)), times)
    samples += result.samples
    found.push(...result.found)
  })
  return { samples, found }
}

/**
 * Whether both sides give exactly the same picture. In the middle of a movement
 * the browser does not draw even one side the same twice (a few pixels, by a
 * few steps of 255), so a picture that differs is taken again, a few times.
 */
async function samePicture(page: any, whole = false) {
  const wants = new Set<string>()
  const gots = new Set<string>()
  let want = ''
  let got = ''
  for (let i = 0; i < 5; i++) {
    wants.add((want = await shoot(page, 'reference', whole)))
    gots.add((got = await shoot(page, 'candidate', whole)))
    if ([...gots].some((png) => wants.has(png))) return { same: true, want, got }
  }
  return { same: false, want, got }
}

/** Compares the picture itself. Returns the first moment that differs. */
async function comparePixels(page: any, r: Row, times: number[], { fault, whole }: { fault?: (p: any) => any; whole?: boolean } = {}) {
  const { reference: a, candidate: b } = job(r, fault)
  await page.run((x: any, y: any) => (update('reference', [x]), update('candidate', y), null), a, b)
  for (const t of times) {
    await page.run((at: number) => (seek('reference', at), seek('candidate', at), null), t)
    const { same, want, got } = await samePicture(page, whole)
    if (process.env.GRAPHICS_FRAMES) keep(`${rowName(r)} ${t}s`, got)
    if (same) continue
    const by = pixelDifference(want, got)
    if (!by.pixels) continue
    if (!fault) {
      keep(`${rowName(r)} ${t}s reference`, want)
      keep(`${rowName(r)} ${t}s candidate`, got)
    }
    return { row: rowName(r), t, ...by }
  }
  return null
}
function keep(name: string, png: string) {
  mkdirSync(OUT, { recursive: true })
  writeFileSync(path.join(OUT, `${name.replace(/[^\w.+ -]/g, '')}.png`), Buffer.from(png, 'base64'))
}

beforeAll(async () => {
  // The look, by the road it takes in the app: preset file -> settings -> payload.
  const { createPinia, setActivePinia } = await import('pinia')
  const { useSettingsStore } = await import('../../src/stores/settings')
  setActivePinia(createPinia())
  const settings = useSettingsStore()
  settings.updateCgAdvisoryFromDeployedPreset(live)
  styling = JSON.parse(JSON.stringify(settings.cgAdvisoryConfig))
  stage = await openStage(PAGES)
}, 60_000)
afterAll(() => stage?.close())

describe('advisory graphics against the approved look', () => {
  it('sends the approved look', () => {
    expect(styling).toEqual(frozen.styling)
  })

  it('paints every row of the menu the same, one after the other', async () => {
    const rows = allRows()
    const { samples, found } = await compareAll(rows, EVERY_ROW)
    expect(found).toEqual([])
    expect(samples).toBe(rows.length * EVERY_ROW.length)
  })

  it('moves the same at every step: text, warnings and ΤΠ, and every tag', async () => {
    const rows = allRows().filter((r) => r.tag === 'none' || (r.descriptors.join() === 'violence,language' && r.rating !== '8' && r.rating !== '12'))
    expect((await compareAll(rows, EVERY_STEP)).found).toEqual([])
  })

  it('keeps the order in which the warnings were clicked', async () => {
    const rows = allRows()
      .filter((r) => r.tag === 'none' && !r.tp && r.descriptors.length > 1 && r.rating === '16')
      .map((r) => ({ ...r, descriptors: [...r.descriptors].reverse() }))
    const jobs = rows.map((r) => ({
      name: rowName(r),
      reference: { ...frozenPayload({ ...r, descriptors: [...r.descriptors].reverse() }), warnings: r.descriptors },
      candidate: forLayers(livePayload(r, styling)),
    }))
    // The text of the warnings follows the clicks too; the template builds its own line from `warnings`.
    jobs.forEach((j) => (j.reference.warning_text = livePayload(rows[jobs.indexOf(j)]!, styling).warning_text))
    await open(stage.pages[0])
    const { found } = await stage.pages[0].run((a: any, b: any) => compare(a, b), jobs, EVERY_STEP)
    expect(found).toEqual([])
  })

  it('draws the same pixels', async () => {
    const all = allRows()
    const some = all.filter(
      (r) =>
        (r.tag === 'none' && !r.tp && [0, 1, 2, 4].includes(r.descriptors.length)) ||
        (r.rating === '16' && !r.badgeOnly && r.descriptors.join() === 'violence,sex') ||
        (r.rating === 'none' && r.descriptors.length === 0),
    )
    const found: any[] = []
    await spread(slices(FULL ? all : some, 12), async (page, part) => {
      if (found.length) return
      await open(page)
      for (const r of part) {
        const diff = await comparePixels(page, r, PIXELS)
        if (diff) found.push(diff)
      }
    })
    expect(found).toEqual([])
  })

  it('starts the same on a fresh layer, and leaves the same', async () => {
    const rows = [
      row('16', 'violence sex', { tp: true, tag: 'live' }),
      row('k', ''),
      row('18', 'language', { badgeOnly: true, tag: 'movie' }),
      row('none', '', { tag: 'news' }),
      row('none', ''),
    ]
    await spread(rows, async (page, r) => {
      await open(page)
      expect(await comparePixels(page, r, [0, 0.2, 0.6, 5], { whole: true })).toBeNull()
      await page.run(() => (stop('reference'), stop('candidate'), null))
      for (const t of [5.1, 5.25, 5.4, 6]) {
        await page.run((at: number) => (seek('reference', at), seek('candidate', at), null), t)
        expect((await samePicture(page, true)).same, `${rowName(r)} leaving, ${t} s`).toBe(true)
      }
    })
  })
})

describe('timing and content, without the reference', () => {
  const RATING = 'ΚΑΤΑΛΛΗΛΟ ΑΝΩ ΤΩΝ 16 ΕΤΩΝ'
  const WARNING = 'ΣΚΗΝΕΣ ΒΙΑΣ'
  const STEP = 0.02
  const near = (got: number, want: number) => expect(Math.abs(got - want), `${got} s, expected ${want} s`).toBeLessThanOrEqual(STEP + 1e-6)

  it.each([1, 7, 30, 60])('holds the explanation and the warning for %i s each', async (hold) => {
    const page = stage.pages[0]
    await open(page)
    const payload = livePayload(row('16', 'violence'), { ...styling, ratingHoldSec: hold, warningHoldSec: hold })
    const still = (text: string, mid: number, until: number) =>
      page.run((...a: [any, any, any, any, any, any]) => standsStill(...a), 'candidate', forLayers(payload), text, mid, until, STEP)

    const rating = await still(RATING, 0.9 + hold / 2, hold + 2)
    near(rating.from, 0.9)
    near(rating.to, 0.9 + hold)
    const warning = await still(WARNING, 1.78 + hold * 1.5, 2 * hold + 3)
    near(warning.from, 1.78 + hold)
    near(warning.to, 1.78 + 2 * hold)
  }, 60_000)

  it('gives a warning without an explanation its own time', async () => {
    const page = stage.pages[1]
    await open(page)
    const payload = livePayload(row('16', 'violence', { badgeOnly: true }), styling)
    const warning = await page.run(
      (...a: [any, any, any, any, any, any]) => standsStill(...a),
      'candidate', forLayers(payload), WARNING, 10, HOLD + 3, STEP,
    )
    near(warning.from, 1.28)
    near(warning.to, 1.28 + HOLD)
  })

  it('keeps the badge, ΤΠ and the tag for the whole programme', async () => {
    const page = stage.pages[2]
    await open(page)
    const at = async (r: Row, t: number): Promise<string[]> => {
      await page.run((p: any) => (update('candidate', p), null), forLayers(livePayload(r, styling)))
      await page.run((x: number) => (seek('candidate', x), null), t)
      return (await page.run(() => texts('candidate'))).map((entry: any) => entry.text)
    }
    // Seen first, so that "not there" below cannot pass on a text that never shows.
    expect(await at(row('16', 'violence'), 5)).toContain(RATING)
    expect(await at(row('16', 'violence'), 45)).toContain(WARNING)
    const hour = await at(row('16', 'violence', { tp: true, tag: 'live' }), 3600)
    expect(hour).toEqual(expect.arrayContaining(['16', 'LIVE']))
    expect(hour.some((text) => text === 'ΤΠ' || text === 'TP')).toBe(true)
    expect(hour).not.toContain(RATING)
    expect(hour).not.toContain(WARNING)
    expect(await at(row('16', '', { badgeOnly: true }), 5)).not.toContain(RATING)
    expect(await at(row('none', '', { tag: 'movie' }), 5)).toContain('MOVIE TIME')
    expect(await at(row('none', '', { tag: 'spot' }), 5)).not.toContain('SPOT')
  })
})

describe('a deliberate fault is noticed', () => {
  const rows = [
    row('16', 'violence sex', { tp: true, tag: 'live' }),
    row('18', 'language', { tag: 'movie' }),
    row('12', 'violence', { badgeOnly: true }),
    row('none', '', { tag: 'none' }),
  ]
  const source = readFileSync(path.join(TEMPLATES, 'advisory.html'), 'utf8')

  it('in the template', async () => {
    const missed: string[] = []
    await spread(templateFaults as [string, string, string][], async (page, [name, from, to]) => {
      const crlf = (text: string) => text.replace(/\n/g, '\r\n')
      expect(source.includes(crlf(from)), `"${name}" no longer finds its line in the template: update mutations.mjs`).toBe(true)
      const root = `fault-${templateFaults.findIndex((f: any) => f[0] === name)}`
      change(root, crlf(from), crlf(to))
      await open(page, root)
      const { found } = await page.run((a: any, b: any) => compare(a, b, 1), rows.map((r) => job(r)), EVERY_STEP)
      if (!found.length) missed.push(name)
    })
    expect(missed).toEqual([])
  })

  it('in the data', async () => {
    const missed: string[] = []
    await spread(dataFaults as [string, (p: any) => any][], async (page, [name, fault]) => {
      await open(page)
      const { found } = await page.run((a: any, b: any) => compare(a, b, 1), [job(rows[0]!, fault)], EVERY_STEP)
      if (!found.length) missed.push(name)
    })
    expect(missed).toEqual([])
  })

  it('in the pixels alone', async () => {
    // A line the painted list does not know about: only the picture shows it.
    change('fault-pixels', '</head>', '<style>#rating-badge-container{clip-path:inset(0 0 1px 0)}</style></head>')
    const page = stage.pages[0]
    await open(page, 'fault-pixels')
    expect(await comparePixels(page, rows[0]!, [5], { fault: (p) => p })).not.toBeNull()
  })
})

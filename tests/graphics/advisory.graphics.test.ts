import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { combined, layers } from './candidate.mjs'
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
 * the frames of a few rows in tests/graphics/out; GRAPHICS_COMBINED=1 tests
 * advisory.html alone, as it draws with a payload without `logo_layer`.
 */
declare const lines: any, load: any, compare: any, update: any, seek: any, stop: any, texts: any, standsStill: any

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
/** Where a row is cut: while it enters, holds, changes to the warning, holds again and leaves. */
const CUTS = [0.3, 1.3, 15, 31.05, 31.5, 45, 62.2]
const AFTER_CUT = [0, 0.1, 0.3, 0.6, 1.1, 5, 31.1, 31.6, 45, 62.2, 64]
const PIXELS = [0.2, 0.6, 5, 31.1, 31.5, 45, 62, 62.3, 90]

const live = JSON.parse(readFileSync(path.join(TEMPLATES, 'advisory_default_preset.json'), 'utf8'))
let styling: any
let stage: Awaited<ReturnType<typeof openStage>>

const reference = ['/reference/advisory.html?onair=1']
const candidate = (root = 'candidate') => layers.map((layer: any) => `/${root}/${layer.url}`)
const forLayers = (payload: any) => layers.map((layer: any) => layer.data(payload))
const job = (row: Row, fault = (p: any) => p, times?: number[]) => ({
  times,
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

const cutRows = [
  row('16', 'violence sex', { tp: true, tag: 'live' }),
  row('12', 'violence'),
  row('k', '', { tag: 'movie' }),
  row('18', 'language', { badgeOnly: true, tag: 'news' }),
  row('8', '', { badgeOnly: true }),
  row('none', ''),
]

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
async function comparePixels(page: any, r: Row, times: number[], { fault, whole, candidate: b = job(r, fault).candidate }: { fault?: (p: any) => any; whole?: boolean; candidate?: any[] } = {}) {
  const a = job(r).reference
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
  it('sends the approved look, and draws it with the approved fonts', () => {
    expect(styling).toEqual(frozen.styling)
    const folder = path.join(TEMPLATES, 'fonts')
    const hash = createHash('sha256')
    for (const name of readdirSync(folder).sort()) hash.update(name).update(readFileSync(path.join(folder, name)))
    expect(hash.digest('hex')).toBe(frozen.fonts)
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

  it('takes over the same from a row that is cut at any moment', async () => {
    // A tag that is leaving when the next row without one comes finishes leaving; in
    // the approved look it started to leave again. So a row without a tag that such
    // a row cuts begins here with no tag on screen (advisoryLayers.test.ts has the rest).
    const gone = (from: Row, to: Row) => (from.tag === 'none' && to.tag === 'none' ? [{ ...job(from, undefined, [1]), name: `${rowName(from)}, first` }] : [])
    const jobs = CUTS.flatMap((at) =>
      cutRows.flatMap((from) => cutRows.map((to) => [...gone(from, to), job(from, undefined, [at]), { ...job(to, undefined, AFTER_CUT), name: `${rowName(from)}, cut at ${at} s by ${rowName(to)}` }])))
    const found: any[] = []
    await spread(slices(jobs, 40), async (page, part) => {
      if (found.length >= 5) return
      await open(page)
      found.push(...(await page.run((a: any) => compare(a), part.flat())).found)
    })
    expect(found).toEqual([])
  })

  it('reads a stack of layers as one picture', async () => {
    // Today's template twice: one shows only the logo, the other only the badge and its texts.
    const only = (hidden: string) => ['</head>', `<style>#${hidden}{display:none!important}</style></head>`] as const
    change('only-logo', ...only('advisory-stage'))
    change('only-badge', ...only('station-logo-stage'))
    change('only-badge-moved', '</head>', '<style>#station-logo-stage{display:none!important}#advisory-stage{margin-right:1px}</style></head>')
    const page = stage.pages[0]
    const stack = async (roots: string[]) => {
      await page.run((a: any, b: any) => Promise.all([load('reference', a), load('candidate', b)]).then(() => null), reference,
        roots.map((root) => `/${root}/advisory.html?onair=1`))
      const jobs = cutRows.map((r) => ({ ...job(r), candidate: roots.map(() => livePayload(r, styling)) }))
      return (await page.run((a: any, b: any) => compare(a, b), jobs, EVERY_STEP)).found
    }
    expect(await stack(['only-logo', 'only-badge'])).toEqual([])
    expect(await stack(['only-badge', 'only-logo'])).toEqual([])
    expect((await stack(['only-logo', 'only-badge-moved'])).length).toBeGreaterThan(0)
    // Two logos on top of each other look almost right and are not.
    expect((await stack(['only-logo', 'only-logo', 'only-badge'])).length).toBeGreaterThan(0)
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
        (r.tp && r.tag === 'live' && r.descriptors.join() === 'violence') ||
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
      await page.run(() => (stop('reference'), stop('candidate', 'advisory.html'), null))
      for (const t of [5.1, 5.25, 5.4, 6]) {
        await page.run((at: number) => (seek('reference', at), seek('candidate', at), null), t)
        expect((await samePicture(page, true)).same, `${rowName(r)} leaving, ${t} s`).toBe(true)
      }
    })
  })
})

describe('advisory.html alone, for older payloads', () => {
  // Every rating, every tag, ΤΠ, and rows with nothing but the logo.
  const rows = [
    ...allRows().filter((r) => !r.tp && r.tag === 'none' && r.descriptors.length === 0),
    ...allRows().filter((r) => r.rating === '16' && !r.badgeOnly && r.descriptors.join() === 'violence,sex'),
  ]
  const only = (r: Row) => ({ ...job(r), candidate: combined.map((layer: any) => layer.data(livePayload(r, styling))) })
  const openAlone = (page: any) => page.run((a: any, b: any) => Promise.all([load('reference', a), load('candidate', b)]).then(() => null),
    reference, combined.map((layer: any) => `/candidate/${layer.url}`))

  it('paints the same at every step', async () => {
    expect(rows.length).toBeGreaterThan(30)
    await openAlone(stage.pages[0])
    expect((await stage.pages[0].run((a: any, b: any) => compare(a, b), rows.map(only), EVERY_STEP)).found).toEqual([])
  })

  it('draws the same pixels', async () => {
    const found: any[] = []
    await spread(slices(rows, 9), async (page, part) => {
      await openAlone(page)
      for (const r of part) {
        const diff = await comparePixels(page, r, [0.2, 0.6, 5, 31.5, 62], { candidate: only(r).candidate })
        if (diff) found.push(diff)
      }
    })
    expect(found).toEqual([])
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

  describe('a warning with an empty caption', () => {
    type Words = Record<string, string>
    const EMPTY = { violence: '', sex: '', drugs: '', language: '' }
    const words = (texts: Words) => ({ ...styling, descriptorTexts: { ...styling.descriptorTexts, ...texts } })
    const MOMENTS = [0.2, 1.1, 1.28, 5, 30, 31.1, 31.6, 45, 62, 62.7]
    /** What is painted over the life of a row, and the texts among it. */
    const life = async (page: any, r: Row, look: object, root?: string) => {
      await open(page, root)
      await page.run((p: any) => (update('candidate', p), null), forLayers(livePayload(r, look)))
      const at: { all: string[]; texts: string[]; icon: string[]; right: number }[] = []
      for (const t of MOMENTS) {
        const all: string[] = await page.run((x: number) => (seek('candidate', x), lines('candidate')), t)
        // The strokes of the icon, at their height. Without a text beside it the icon is next to the badge.
        const drawing = (line: string) => line.replace(/^(\w+) \S+ \S+ /, '$1 ').replace(/cut to [\d.]+,/, 'cut to ')
        at.push({ all, texts: all.filter((l) => l.startsWith('text ')).map((l) => l.split('"')[1]!), icon: all.filter((l) => /^(path|circle|line|rect|polygon|ellipse) /.test(l)).map(drawing).sort(), right: Math.round(Math.max(...all.map((l) => / cut to ([\d.]+),[\d.]+ ([\d.]+)x\S+ r50%/.exec(l)).filter(Boolean).map((m) => Number(m![1]) + Number(m![2])))) })
      }
      return at
    }
    const CAPTION = /ΠΕΡΙΕΧΕΙ|ΒΙΑΣ|ΣΕΞ|ΟΥΣΙΩΝ|ΦΡΑΣΕΟΛΟΓΙΑ/

    it.each([
      ['one, empty', 'violence', { violence: '' }],
      ['one, of spaces alone', 'violence', { violence: '   ' }],
      ['two, both empty', 'violence sex', EMPTY],
      ['all, all empty', 'violence sex drugs language', EMPTY],
    ] as [string, string, Words][])('%s: the icon alone, with the movement and the time of the text', async (_, descriptors, texts) => {
      for (const badgeOnly of [true, false]) {
        // Without a text there is no third line to make room for: the icon of two.
        const like = descriptors.split(' ').slice(0, 2).join(' ')
        const want = await life(stage.pages[0], row('16', like, { badgeOnly }), styling)
        const got = await life(stage.pages[0], row('16', descriptors, { badgeOnly }), words(texts))
        got.forEach((moment, i) => {
          expect(moment.icon, `${MOMENTS[i]} s`).toEqual(want[i]!.icon)
          expect(moment.texts, `${MOMENTS[i]} s`).toEqual(want[i]!.texts.filter((text) => !CAPTION.test(text)))
        })
        expect(want.some((moment) => moment.texts.some((text) => CAPTION.test(text)))).toBe(true)
        // As in the approved picture: its edge is where that of the text was, 1784 of 1920.
        const shown = got.filter((moment) => moment.icon.length && moment.right > 0).map((moment) => moment.right)
        expect(shown.length).toBeGreaterThan(0)
        shown.forEach((right) => expect(Math.abs(right - 1784)).toBeLessThanOrEqual(1))
      }
    })

    it('one empty among others: the icon of the group, and the text of the others', async () => {
      const page = stage.pages[1]
      const three = await life(page, row('16', 'violence sex language', { badgeOnly: true }), words({ sex: '' }))
      const two = await life(page, row('16', 'violence language', { badgeOnly: true }), styling)
      expect(three).toEqual(two)
      const [one, alone] = [
        await life(page, row('16', 'violence sex', { badgeOnly: true }), words({ sex: '' })),
        await life(page, row('16', 'violence', { badgeOnly: true }), styling),
      ]
      expect(one.map((m) => m.texts)).toEqual(alone.map((m) => m.texts))
      expect(one.map((m) => m.icon)).toEqual(two.map((m) => m.icon))
      expect(one.some((m, i) => m.icon.join() !== alone[i]!.icon.join())).toBe(true)
    })

    it.each([
      ['violence', { violence: '' }],
      ['violence', { violence: '   ' }],
      ['violence sex drugs language', EMPTY],
      ['violence sex language', { sex: '' }],
      ['violence sex language', {}],
    ] as [string, Words][])('on air with the page of the Studio, the same: %s, %o', async (descriptors, texts) => {
      const page = stage.pages[3]
      const r = row('16', descriptors, { tp: true, tag: 'movie' })
      const drawn = async (url: string) => {
        await page.run((x: any) => load('candidate', x).then(() => null), [`/candidate/${url}?onair=1`])
        await page.run((p: any) => (update('candidate', [p]), null), livePayload(r, words(texts)))
        return page.run((at: number[]) => at.map((t) => (seek('candidate', t), lines('candidate'))), MOMENTS)
      }
      const want = await drawn('advisory.html')
      expect(want.flat().some((line: string) => line.startsWith('path '))).toBe(true)
      expect(await drawn('advisory_studio.html')).toEqual(want)
    })

    it('in the Studio, a caption that is emptied leaves the icon, and comes back when it is written', async () => {
      const page = stage.pages[3]
      // Not a layer whose time the test moves: the Studio has a clock of its own.
      await page.run(() => new Promise((resolve) => {
        const studio = Object.assign(document.createElement('iframe'), { id: 'studio', src: '/candidate/advisory_studio.html?studio=1' })
        studio.onload = () => resolve(null)
        document.body.append(studio)
      }))
      const write = (text: string) =>
        page.run((value: string) => {
          const doc = document.querySelector<HTMLIFrameElement>('#studio')!.contentDocument!
          for (const field of doc.querySelectorAll<HTMLInputElement>('[id^="txt-warn-"]:not(#txt-warn-lead)')) {
            field.value = value
            field.dispatchEvent(new Event('input', { bubbles: true }))
          }
          return [...doc.querySelectorAll<HTMLElement>('[id^="slot-warning"]')].map((slot) => ({
            icon: !!slot.querySelector('.warning-icon-wrapper svg'),
            text: getComputedStyle(slot.querySelector('.warning-text-group')!).display !== 'none' && slot.querySelector<HTMLElement>('.warning-text-group')!.innerText.includes(value.trim() || '\0'),
          }))
        }, text)
      expect(await write('ΛΕΖΑΝΤΑ')).toEqual([{ icon: true, text: true }])
      expect(await write('')).toEqual([{ icon: true, text: false }])
      expect(await write('  ')).toEqual([{ icon: true, text: false }])
      expect(await write('ΛΕΖΑΝΤΑ')).toEqual([{ icon: true, text: true }])
      await page.run(() => (document.querySelector('#studio')!.remove(), null))
    })

    it('a preset that never had captions keeps those of the page', async () => {
      const { descriptorTexts, ...old } = styling
      expect(descriptorTexts).toBeTruthy()
      expect(await life(stage.pages[2], row('16', 'violence', { badgeOnly: true }), old)).toEqual(await life(stage.pages[2], row('16', 'violence', { badgeOnly: true }), styling))
    })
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

/**
 * Badge, explanation and warnings come from the row alone. What the Studio last
 * showed ("What is on air") and the fixed text of a preset change nothing on
 * air, whether they come with the row or are baked into the template, and in
 * whatever order the rows follow each other. An old preset has both: it wrote
 * "16" beside the badge of a 12, or showed no badge at all.
 */
describe('the settings of the Studio leave the badge alone', () => {
  const FIXED = 'ΚΑΤΑΛΛΗΛΟ ΑΝΩ ΤΩΝ 16 ΕΤΩΝ'
  const rows = [...['k', '8', '12', '16', '18'].map((r) => row(r, '')), row('12', 'violence sex'), row('12', '', { badgeOnly: true }), row('none', '')]
  const modes = ['combo', 'rating', 'logo']
  const looks = modes.flatMap((displayMode) => ['', FIXED].map((customText) => ({ displayMode, customText })))
  const called = (look: (typeof looks)[number]) => `"${look.displayMode}", ${look.customText ? 'fixed text "16"' : 'no fixed text'}`
  const jobFor = (r: Row, look: object) => ({ ...job(r), candidate: forLayers(livePayload(r, { ...styling, ...look })) })
  /** The template as a deploy leaves it: with that preset baked in, or with none. */
  const baked = (look?: (typeof looks)[number]) => {
    if (!look) return change('baked-nothing', 'let BAKED_DEFAULT_PRESET = ', 'let BAKED_DEFAULT_PRESET = null, NOT_BAKED = '), 'baked-nothing'
    const name = `baked-${looks.indexOf(look)}`
    change(name, '"displayMode":"combo"', `"displayMode":"${look.displayMode}"`, '"customText":""', `"customText":"${look.customText}"`)
    return name
  }

  it('finds the preset in the template', () => {
    const source = readFileSync(path.join(TEMPLATES, 'advisory.html'), 'utf8')
    for (const text of ['let BAKED_DEFAULT_PRESET = {', '"displayMode":"combo"', '"customText":""']) expect(source.split(text).length, text).toBe(2)
  })

  it.each([undefined, ...looks].map((look) => ({ name: look ? called(look) : 'nothing', look })))(
    'baked in $name, the first row after a CLEAR, with every look',
    async ({ look }) => {
      const root = baked(look)
      const wrong: string[] = []
      await spread(looks.flatMap((sent) => rows.map((r) => ({ sent, r }))), async (page, { sent, r }) => {
        await open(page, root)
        const { found } = await page.run((a: any, b: any) => compare(a, b, 1), [jobFor(r, sent)], EVERY_ROW)
        if (found.length) wrong.push(`${rowName(r)}, sent ${called(sent)}`)
      })
      expect(wrong).toEqual([])
    },
  )

  it.each([undefined, ...looks].map((look) => ({ name: look ? called(look) : 'nothing', look })))(
    'baked in $name, rows one after the other and every change of look between them',
    async ({ look }) => {
      const root = baked(look)
      const found: any[] = []
      await spread(looks, async (page, from) => {
        const jobs = looks.flatMap((to) => rows.flatMap((r, n) => [
          { ...jobFor(r, from), name: `${rowName(r)}, ${called(from)}` },
          { ...jobFor(rows[(n + 2) % rows.length]!, to), name: `${rowName(rows[(n + 2) % rows.length]!)}, ${called(to)} after ${called(from)}` },
        ]))
        await open(page, root)
        found.push(...(await page.run((a: any, b: any) => compare(a, b), jobs, EVERY_ROW)).found)
      })
      expect(found).toEqual([])
    },
  )

  it('writes the number of the row in a badge that the preset draws', async () => {
    const drawnFor = (rating: string) => '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 52 52">'
      + '<defs><mask id="badge-stencil-mask" maskUnits="userSpaceOnUse"><rect width="52" height="52" fill="#ffffff"/>'
      + `<text id="stencil-text" x="26" y="35" font-size="26" font-weight="800" text-anchor="middle" fill="#000000">${rating}</text></mask></defs>`
      + '<rect width="52" height="52" rx="12" fill="#e0e0e0" mask="url(#badge-stencil-mask)"/></svg>'
    const page = stage.pages[0]
    // The badge alone, so that the number is all that can differ.
    const picture = async (rating: string, drawn: string) => {
      await open(page)
      const { reference: a, candidate: b } = jobFor(row(rating, '', { badgeOnly: true }), { assets: { badgeSvg: drawnFor(drawn) } })
      await page.run((x: any, y: any) => (update('reference', [x]), update('candidate', y), seek('reference', 5), seek('candidate', 5), null), a, b)
      const png = await shoot(page, 'candidate')
      if (process.env.GRAPHICS_FRAMES) keep(`drawn badge ${drawn}, row ${rating}`, png)
      return png
    }
    const right = await picture('12', '12')
    // The same picture can differ by one step of 255 between two shots.
    expect(pixelDifference(right, await picture('12', '16')).most).toBeLessThanOrEqual(3)
    expect(pixelDifference(right, await picture('18', '16')).pixels).toBeGreaterThan(20)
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
    const cuts = [job(rows[0]!, undefined, [15]), job(rows[1]!, undefined, AFTER_CUT)]
    await spread(templateFaults as [string, ...string[]][], async (page, [name, ...pairs]) => {
      const crlf = pairs.map((text) => text.replace(/\n/g, '\r\n'))
      for (let i = 0; i < crlf.length; i += 2)
        expect(source.includes(crlf[i]!), `"${name}" no longer finds its line in the template: update mutations.mjs`).toBe(true)
      const root = `fault-${templateFaults.findIndex((f: any) => f[0] === name)}`
      change(root, ...crlf)
      await open(page, root)
      const { found } = await page.run((a: any, b: any) => compare(a, b, 1), [...rows.map((r) => job(r)), ...cuts], EVERY_STEP)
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

  it('in what is left to the wall clock', async () => {
    const page = stage.pages[0]
    const timer = '<script>setTimeout(function gsapLater() {}, 60000)</script></head>'
    change('fault-timer-at-load', '</head>', timer)
    await expect(open(page, 'fault-timer-at-load')).rejects.toThrow('setTimeout')
    change('fault-timer', 'window.play = function() {', 'window.play = function() {\r\n      setTimeout(function() {}, 60000);')
    await open(page, 'fault-timer')
    const send = page.run((p: any) => (update('candidate', p), null), forLayers(livePayload(rows[0]!, styling)))
    await expect(send).rejects.toThrow('setTimeout')
  })

  it('in the pixels alone', async () => {
    // A line the painted list does not know about: only the picture shows it.
    change('fault-pixels', '</head>', '<style>#rating-badge-container{clip-path:inset(0 0 1px 0)}</style></head>')
    const page = stage.pages[0]
    await open(page, 'fault-pixels')
    expect(await comparePixels(page, rows[0]!, [5], { fault: (p) => p })).not.toBeNull()
  })
})

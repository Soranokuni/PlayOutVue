import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { layers } from './candidate.mjs'
import { livePayload, type Row } from './cases'
import { change, openStage, paintedBox, paintedByBoth, pixelDifference, shoot, TEMPLATES } from './harness.mjs'

/**
 * The graphics of the bar (`playout/overlay.html`, layers 36 to 38), in the
 * browser that also draws the badge and the logo.
 *
 * OVERLAY_SAMPLES=<folder> writes a picture of each kind there.
 */
declare const load: any, update: any, stop: any, seek: any, sides: any

const PAGE = '/candidate/overlay.html'
/** One kind for each of the four looks. */
const KINDS = ['lower_third', 'next_up', 'breaking', 'overlay']
const LONG = 'Ανακοίνωση για την κυκλοφορία στον κεντρικό δρόμο και στις γύρω περιοχές ως το βράδυ της Κυριακής, με όλες τις παρακάμψεις και τα δρομολόγια'

let stage: Awaited<ReturnType<typeof openStage>>
let page: any
let styling: any
beforeAll(async () => {
  const { createPinia, setActivePinia } = await import('pinia')
  const { useSettingsStore } = await import('../../src/stores/settings')
  setActivePinia(createPinia())
  const settings = useSettingsStore()
  settings.updateCgAdvisoryFromDeployedPreset(JSON.parse(readFileSync(path.join(TEMPLATES, 'advisory_default_preset.json'), 'utf8')))
  styling = JSON.parse(JSON.stringify(settings.cgAdvisoryConfig))
  stage = await openStage(4)
  page = stage.pages[0]
}, 60_000)
afterAll(() => stage?.close())

const open = (on = page, url = PAGE) => on.run((u: string) => load('overlay', [u]).then(() => null), url)
beforeEach(() => open())

const data = (more: object = {}) => ({ kind: 'lower_third', title: 'Μαρία Παπαδάκη', subtitle: 'Παρουσίαση', color: '#702177', version: 1, ...more })
/** `CG ADD` the first time, `CG UPDATE` after that. */
const send = (more: object = {}, on = page) => on.run((d: any) => (update('overlay', [d]), null), data(more))
const at = (t: number, on = page) => on.run((x: number) => (seek('overlay', x), null), t)
const picture = (on = page) => shoot(on, 'overlay', true)
/** What is in the page: each graphic with its texts, and how the stage stands. */
const look = (): Promise<{ boxes: { texts: string[]; opacity: number }[]; opacity: number; x: number; y: number }> =>
  page.run(() => {
    const { win, doc } = sides.overlay.layers[0]
    const el = doc.getElementById('stage')
    const css = win.getComputedStyle(el)
    const moved = new win.DOMMatrix(css.transform === 'none' ? '' : css.transform)
    const leaves = (box: any) => [...box.querySelectorAll('*')].filter((n: any) => !n.children.length).map((n: any) => n.textContent)
    return {
      boxes: [...el.children].map((box: any) => ({ texts: leaves(box), opacity: Number(win.getComputedStyle(box).opacity) })),
      opacity: Number(css.opacity), x: moved.e, y: moved.f,
    }
  })
/** The lines of text: how large, and whether they end in "...". */
const lines = (): Promise<{ text: string; size: number; isCut: boolean; right: number }[]> =>
  page.run(() => {
    const { win, doc } = sides.overlay.layers[0]
    return [...doc.querySelectorAll('#stage *')].filter((el: any) => !el.children.length).map((el: any) => ({
      text: el.textContent, size: parseFloat(win.getComputedStyle(el).fontSize), isCut: el.scrollWidth > el.clientWidth,
      right: el.getBoundingClientRect().right,
    }))
  })

describe('without data that it can read', () => {
  it.each(['', '{', 'null', '[]', '{}', '"x"', '{"kind":"lower_third"}', '{"kind":"lower_third","title":"  "}', '{"kind":"logo","title":"x"}', '{"kind":"toString","title":"x"}', '{"title":"x"}', '{"kind":"breaking","title":{"a":1}}'])(
    'shows nothing at all: %s', async (bad) => {
      expect(paintedBox(await picture())).toBeNull()
      await page.run((text: string) => {
        const { win } = sides.overlay.layers[0]
        win.update(text)
        win.play()
        seek('overlay', 3)
        return null
      }, bad)
      expect((await look()).boxes).toEqual([])
      expect(paintedBox(await picture())).toBeNull()
    })

  it('shows nothing when it is only told to play or to stop', async () => {
    await page.run(() => (sides.overlay.layers[0].win.play(), stop('overlay'), seek('overlay', 3), null))
    expect(paintedBox(await picture())).toBeNull()
  })

  it('keeps what is on air when an update cannot be read', async () => {
    await send()
    await at(2)
    const before = await look()
    await page.run(() => (sides.overlay.layers[0].win.update('{"kind":'), seek('overlay', 4), null))
    expect(await look()).toEqual(before)
  })
})

describe('movement', () => {
  it.each(KINDS)('comes in once in 0.4 s and leaves in 0.4 s: %s', async (kind) => {
    await send({ kind })
    expect((await look()).opacity).toBe(0)
    await at(0.15)
    const early = await look()
    expect(early.opacity).toBeGreaterThan(0.1)
    expect(early.opacity).toBeLessThan(1)
    // The engine calls play() a moment after update(): nothing begins again.
    await page.run(() => (sides.overlay.layers[0].win.play(), seek('overlay', 0.15), null))
    expect(await look()).toEqual(early)
    await at(0.4)
    expect(await look()).toMatchObject({ opacity: 1, x: 0, y: 0 })

    await page.run(() => (stop('overlay'), seek('overlay', 0.6), null))
    const leaving = await look()
    expect(leaving.opacity).toBeLessThan(1)
    expect(leaving.opacity).toBeGreaterThan(0)
    await at(0.81)
    expect((await look()).boxes).toEqual([])
    expect(paintedBox(await picture())).toBeNull()
  })

  it('stays still for the same data, whatever their version', async () => {
    await send()
    await at(1)
    const before = await look()
    await send({ version: 2 })
    for (const t of [0, 0.1, 0.3]) {
      await at(t)
      expect(await look()).toEqual(before)
    }
  })

  it('puts a new text in the place of the old one, and the graphic does not come in again', async () => {
    await send()
    await at(1)
    await send({ title: 'Νίκος Ιωάννου', subtitle: '' })
    await at(0.1)
    const between = await look()
    expect(between).toMatchObject({ opacity: 1, x: 0, y: 0 })
    expect(between.boxes.map((box) => box.texts)).toEqual([['Μαρία Παπαδάκη', 'Παρουσίαση'], ['Νίκος Ιωάννου']])
    // The old one is whole until the new one covers it: the picture behind never shines through.
    expect(between.boxes[0]!.opacity).toBe(1)
    await at(0.5)
    expect((await look()).boxes).toEqual([{ texts: ['Νίκος Ιωάννου'], opacity: 1 }])
  })

  it('takes a new text while it comes in, and goes on coming in', async () => {
    await send()
    await at(0.2)
    const { opacity } = await look()
    await send({ title: 'Νίκος Ιωάννου' })
    expect((await look()).opacity).toBeCloseTo(opacity, 5)
    await at(0.2)
    expect((await look()).opacity).toBe(1)
    await at(1)
    expect((await look()).boxes).toHaveLength(1)
  })

  it('leaves from where it is when it is stopped on its way in, and comes back clean', async () => {
    await send()
    await at(0.1)
    const { opacity } = await look()
    await page.run(() => (stop('overlay'), seek('overlay', 0.1), null))
    expect((await look()).opacity).toBeCloseTo(opacity, 5)
    await send({ title: 'Νίκος Ιωάννου' })
    await at(1)
    expect(await look()).toMatchObject({ opacity: 1, boxes: [{ texts: ['Νίκος Ιωάννου', 'Παρουσίαση'], opacity: 1 }] })
  })

  it('waits for its font, and shows only the last of what came meanwhile', async () => {
    const seen = await page.run(async () => {
      const { win, doc } = sides.overlay.layers[0]
      let there = false
      let release = () => {}
      const font = new Promise<void>((resolve) => (release = () => { there = true; resolve() }))
      doc.fonts.check = () => there
      doc.fonts.load = () => font
      const send = (title: string) => win.update(JSON.stringify({ kind: 'lower_third', title }))
      const boxes = () => [...doc.getElementById('stage').children].map((el: any) => el.textContent)
      send('one')
      win.stop()
      const stopped = boxes()
      send('two')
      send('three')
      const waiting = boxes()
      release()
      await font
      await new Promise((resolve) => setTimeout(resolve, 0))
      return { stopped, waiting, shown: boxes() }
    })
    expect(seen).toEqual({ stopped: [], waiting: [], shown: ['three'] })
  })
})

describe('texts', () => {
  it('are texts, whatever is in them', async () => {
    const title = '<img src=x onerror="window.hit=1"> & "λόγια" \\ \'x\''
    await send({ title, subtitle: '<b>x</b>' })
    await at(1)
    expect((await lines()).map((line) => line.text)).toEqual([title, '<b>x</b>'])
    expect(await page.run(() => sides.overlay.layers[0].win.document.querySelector('#stage img, #stage b'))).toBeNull()
  })

  it.each(KINDS)('that are long get smaller down to a limit, then end in dots: %s', async (kind) => {
    const sizes: number[] = []
    for (const title of ['Νέα', LONG.slice(0, kind === 'overlay' ? 22 : 46), LONG]) {
      await open()
      await send({ kind, title, subtitle: 'ΤΩΡΑ' })
      const line = (await lines()).find((entry) => entry.text === title)!
      sizes.push(line.size)
      expect(line.isCut, title).toBe(title === LONG)
      expect(line.right).toBeLessThanOrEqual(1920 - 40)
    }
    expect(sizes[1]).toBeLessThan(sizes[0]!)
    expect(sizes[1]).toBeGreaterThan(sizes[2]!)
    expect(sizes[2]).toBeCloseTo(sizes[0]! * 0.6, 1)
  })

  it('has a colour of its own for each look, and takes no other text for a colour', async () => {
    const box = () => page.run(() => sides.overlay.layers[0].win.document.querySelector('#stage > div').style.background)
    const colours = new Set<string>()
    for (const kind of KINDS) {
      await open()
      await send({ kind, color: 'red;background:url(x)' })
      colours.add(await box())
    }
    expect(colours.size).toBe(4)
    expect([...colours].join()).not.toMatch(/url|red/)
    await open()
    await send({ color: '#0A0B0C' })
    expect(await box()).toContain('rgb(10, 11, 12)')
  })
})

/**
 * The badge with its texts and the logo with its tag, as the engine paints them with a look,
 * against every graphic of the bar with that look. Not one pixel may belong to both.
 */
describe('covers neither the badge nor the logo', () => {
  const row: Row = { rating: '18', badgeOnly: false, descriptors: ['violence', 'sex', 'substances', 'language'], tp: true, tag: 'telemarketing' }
  const large = {
    badgeSizePx: 100, explanationFontSizePx: 22, warningBodyFontSizePx: 20, warningLeadFontSizePx: 16, warningIconSizePx: 48, accentLineHeightPx: 6,
    logoSize: 180, topOffsetPx: 160, rightOffsetPx: 20, shadowBlurPx: 25,
  }
  const extremes = ['top-right', 'top-left', 'bottom-right', 'bottom-left'].flatMap((anchorPosition) => [
    { anchorPosition },
    { anchorPosition, ...large, textOffsetYPx: 30, logoLeftPx: 600, logoTopPx: 400 },
    { anchorPosition, ...large, topOffsetPx: 20, rightOffsetPx: 180, textOffsetYPx: -30, logoLeftPx: 10, logoTopPx: 10 },
  ])

  it('with every look that Aether brings, flipped too, and with every limit of the Studio', async () => {
    await page.run(() => load('look', ['/candidate/advisory.html?onair=1']).then(() => null))
    const brought: any[] = Object.values(await page.run(() => sides.look.layers[0].win.eval('MASTER_STANDARD_PRESETS')))
    expect(brought.length).toBeGreaterThan(0)
    const flipped = (preset: any) => ({ ...preset, orientation: 'flipped', anchorPosition: 'top-left', logoLeftPx: 600 })
    const looks = [...brought.flatMap((preset) => [preset, flipped(preset)]), ...extremes]
    const covered: string[] = []
    let shots = 0
    const queue = looks.map((more, i) => ({ more, i }))
    await Promise.all(stage.pages.map(async (on: any) => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        const own = { ...styling, ...next.more }
        await on.run((urls: string[]) => load('look', urls).then(() => null), layers.map((layer: any) => `/candidate/${layer.url}`))
        await on.run((d: any) => (update('look', d), null), layers.map((layer: any) => layer.data(livePayload(row, own))))
        const under: string[] = []
        // The explanation, then the warnings.
        for (const t of [5, own.ratingHoldSec + 15]) {
          await on.run((x: number) => (seek('look', x), null), t)
          under.push(await shoot(on, 'look', true))
          expect(paintedBox(under.at(-1)!)).not.toBeNull()
        }
        for (const kind of KINDS) {
          await open(on)
          await send({ kind, title: LONG, subtitle: LONG, look: own }, on)
          await at(2, on)
          const over = await picture(on)
          const [left, top, right, bottom] = paintedBox(over, 1920, 200)!
          expect(right - left).toBeGreaterThan(450)
          expect(top).toBeGreaterThan(0)
          // The crawl is the lowest 64 lines.
          expect(bottom, kind).toBeLessThanOrEqual(1080 - 64)
          for (const [i, picture] of under.entries()) {
            shots++
            const pixels = paintedByBoth(picture, over)
            if (pixels) covered.push(`${kind}, look ${next.i} ${JSON.stringify(next.more).slice(0, 160)}, ${i ? 'warnings' : 'explanation'}: ${pixels} pixels, ${paintedBox(picture)} under ${paintedBox(over)}`)
          }
        }
      }
    }))
    expect(covered).toEqual([])
    expect(shots).toBe(looks.length * 8)
  })

  it('finds a graphic that does cover the badge', async () => {
    change('overlay-high', 'Math.max(76, strips.top)', '40')
    await page.run((urls: string[]) => load('look', urls).then(() => null), layers.map((layer: any) => `/candidate/${layer.url}`))
    await page.run((d: any) => (update('look', d), seek('look', 5), null), layers.map((layer: any) => layer.data(livePayload(row, styling))))
    const badge = await shoot(page, 'look', true)
    await open(page, '/overlay-high/overlay.html')
    await send({ kind: 'overlay', title: LONG })
    await at(2)
    expect(paintedByBoth(badge, await picture())).toBeGreaterThan(100)
  })
})

it('draws each look the same twice, and differently from the others', async () => {
  const samples = new Map<string, string>()
  for (const [kind, title, subtitle] of [
    ['lower_third', 'Μαρία Παπαδάκη', 'Παρουσίαση'], ['next_up', 'Σκιές στο λιμάνι', 'Στη συνέχεια, 22:50'],
    ['breaking', 'Κλειστός ο δρόμος λόγω χιονιού', 'ΕΚΤΑΚΤΟ'], ['overlay', 'ΣΤΗΝ ΑΥΛΗ', 'με τη Μαρία'],
  ] as const) {
    const shots: string[] = []
    for (let i = 0; i < 2; i++) {
      await open()
      await send({ kind, title, subtitle, color: '' })
      await at(2)
      shots.push(await picture())
    }
    expect(pixelDifference(shots[0]!, shots[1]!).most).toBeLessThanOrEqual(3)
    for (const other of samples.values()) expect(pixelDifference(shots[0]!, other).pixels).toBeGreaterThan(1000)
    samples.set(kind, shots[0]!)
  }
  if (!process.env.OVERLAY_SAMPLES) return
  mkdirSync(process.env.OVERLAY_SAMPLES, { recursive: true })
  for (const [kind, png] of samples) writeFileSync(path.join(process.env.OVERLAY_SAMPLES, `${kind}.png`), Buffer.from(png, 'base64'))
})

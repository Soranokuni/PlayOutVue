import { readFileSync } from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest'
import { underLiveRule } from '../../src/lib/graphicsLayers'
import { layers } from './candidate.mjs'
import { livePayload, type Row } from './cases'
import { openStage, paintedBox, pixelDifference, shoot, TEMPLATES } from './harness.mjs'

/** The Live button leaves only the logo, and the logo does not move. */
declare const load: any, update: any, seek: any, sides: any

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
  stage = await openStage(1)
  page = stage.pages[0]
}, 60_000)
afterAll(() => stage?.close())
beforeEach(() =>
  page.run(
    (b: any) => Promise.all([load('reference', ['/reference/advisory.html?onair=1']), load('candidate', b)]).then(() => null),
    layers.map((layer: any) => `/candidate/${layer.url}`),
  ),
)

const row = (tag: string): Row => ({ rating: '16', badgeOnly: false, descriptors: ['violence'], tp: false, tag }) as Row
const send = (look: any, r: Row) => page.run((data: any) => (update('candidate', data), null), layers.map((layer: any) => layer.data(livePayload(r, look))))
const at = (t: number) => page.run((x: number) => (seek('candidate', x), null), t)
/** As `INVOKE` does, on each page. */
const invoke = (isSeen: boolean) => page.run((js: string) => { for (const { win } of sides.candidate.layers) win.eval(js); return null }, underLiveRule(isSeen))
const logoBox = (): Promise<number[]> =>
  page.run(() => {
    const { left, top, width, height } = sides.candidate.layers[0].win.document.getElementById('station-logo-container').getBoundingClientRect()
    return [left, top, width, height]
  })

const flipped = (look: any) => ({ ...look, orientation: 'flipped', anchorPosition: 'top-left', logoLeftPx: 600 })
const places = (look: any) => [look, flipped(look), { ...look, logoTopPx: 900 }]

it('only the logo stays, to the pixel, in every ready look and place, and all is back afterwards', async () => {
  const looks: Record<string, any> = await page.run(() => sides.candidate.layers.at(-1).win.eval('MASTER_STANDARD_PRESETS'))
  expect(Object.keys(looks).length).toBeGreaterThan(0)
  for (const [name, preset] of Object.entries(looks)) {
    for (const [n, look] of places({ ...styling, ...preset }).entries()) {
      const what = `${name} ${['left', 'flipped', 'low'][n]}`
      await send(look, row('movie'))
      await at(5)
      const picture = () => shoot(page, 'candidate', n === 2)
      const [before, box] = [await picture(), await logoBox()]
      await invoke(false)
      const under = await picture()
      expect(await logoBox(), what).toEqual(box)
      const [left, top, right, bottom] = paintedBox(under)!
      // Its shadow may go a little further than the box.
      const room = 60
      expect(left >= box[0]! - room && top >= box[1]! - room && right <= box[0]! + box[2]! + room && bottom <= box[1]! + box[3]! + room, `${what}: ${[left, top, right, bottom]} for ${box}`).toBe(true)
      expect(pixelDifference(before, under).pixels, what).toBeGreaterThan(500)
      await invoke(true)
      expect(pixelDifference(before, await picture()), what).toEqual({ pixels: 0, most: 0 })
    }
  }
}, 300_000)

it('the logo stays where it is while rows change under Live, also with the tag on its left', async () => {
  for (const look of [styling, flipped(styling)]) for (const first of ['movie', 'none']) {
    await send(look, row(first))
    await at(5)
    await invoke(false)
    const box = await logoBox()
    for (const tag of ['documentary', 'news', 'none', 'movie', 'news']) {
      await send(look, row(tag))
      await at(10)
      // Asked again, as after an answer that was lost.
      await invoke(false)
      expect(await logoBox(), `${first}, then ${tag}`).toEqual(box)
    }
    await invoke(true)
    const back = await logoBox()
    await send(look, row('news'))
    await at(10)
    expect(await logoBox(), 'its place on the way back').toEqual(back)
  }
}, 60_000)

it('a page without a show tag hides its badge all the same', async () => {
  await send(styling, row('movie'))
  await at(5)
  const isHidden = await page.run((js: string) => {
    const { win } = sides.candidate.layers.at(-1)
    const tag = win.document.getElementById('station-subtitle-tag')
    const [parent, next] = [tag.parentNode, tag.nextSibling]
    tag.remove()
    win.eval(js)
    const { opacity } = win.getComputedStyle(win.document.getElementById('advisory-stage'))
    parent.insertBefore(tag, next)
    return opacity === '0'
  }, underLiveRule(false))
  await invoke(true)
  expect(isHidden).toBe(true)
}, 60_000)

it('a row that comes under Live stays without its tag, and has it on the way back', async () => {
  await send(styling, row('movie'))
  await at(5)
  const box = await logoBox()
  await invoke(false)
  await send(styling, row('news'))
  await at(10)
  expect(await logoBox()).toEqual(box)
  expect(paintedBox(await shoot(page, 'candidate'))![2]).toBeLessThan(box[0]! + box[2]! + 60)
  await invoke(true)
  expect(paintedBox(await shoot(page, 'candidate'))![2]).toBeGreaterThan(1500)
}, 60_000)

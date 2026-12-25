import { createHash } from 'node:crypto'
import { deflateSync } from 'node:zlib'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { layers } from './candidate.mjs'
import { frozenPayload, livePayload, type Row } from './cases'
import { openStage, pictures, pixelDifference, shoot, TEMPLATES } from './harness.mjs'

/**
 * The station's own logo in place of the one the preset draws: an SVG in the
 * payload, or a picture next to the page. All of them are made up here.
 */
declare const load: any, update: any, seek: any, compare: any, sides: any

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
beforeEach(async () => {
  await page.run(
    (b: any) => Promise.all([load('reference', ['/reference/advisory.html?onair=1']), load('candidate', b)]).then(() => null),
    layers.map((layer: any) => `/candidate/${layer.url}`),
  )
  await page.run(() => {
    ;(window as any).warnings = []
    for (const { win } of sides.candidate.layers) win.console.warn = (text: string) => (window as any).warnings.push(text)
  })
})

const row = (more: Partial<Row> = {}): Row => ({ rating: '16', badgeOnly: false, descriptors: ['violence'], tp: false, tag: 'movie', ...more })
const forLayers = (more: object, r = row()) => layers.map((layer: any) => layer.data({ ...livePayload(r, styling), ...more }))
const send = (more: object, r = row()) => page.run((data: any) => (update('candidate', data), null), forLayers(more, r))
const at = (t: number) => page.run((x: number) => (seek('candidate', x), null), t)
/** What stands in the box of the logo and is not hidden. */
const logos = (): Promise<any[]> =>
  page.run(() => {
    const doc = sides.candidate.layers[0].win.document
    return [...doc.getElementById('station-logo-container').children]
      .filter((el: any) => sides.candidate.layers[0].win.getComputedStyle(el).display !== 'none')
      .map((el: any) => {
        const { left, top, width, height } = el.getBoundingClientRect()
        return { is: el.getAttribute('src') ?? el.id, box: [left, top, width, height] }
      })
  })
const warnings = (): Promise<string[]> => page.run(() => (window as any).warnings)
const settled = async (want: (seen: any[]) => boolean) => {
  for (let i = 0; i < 200; i++) {
    const seen = await logos()
    if (want(seen)) return seen
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(`The logo did not change: ${JSON.stringify(await logos())}, ${JSON.stringify(await warnings())}`)
}

/** A PNG of one colour, half of it transparent. */
function png(width: number, height: number, colour: number[]) {
  const table = Array.from({ length: 256 }, (_, n) => {
    for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1
    return n >>> 0
  })
  const chunk = (name: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(name, 'latin1'), data])
    let crc = 0xffffffff
    for (const byte of body) crc = table[(crc ^ byte) & 255]! ^ (crc >>> 8)
    const out = Buffer.alloc(body.length + 8)
    out.writeUInt32BE(data.length, 0)
    body.copy(out, 4)
    out.writeUInt32BE((crc ^ 0xffffffff) >>> 0, body.length + 4)
    return out
  }
  const head = Buffer.alloc(13)
  head.writeUInt32BE(width, 0)
  head.writeUInt32BE(height, 4)
  head.set([8, 6, 0, 0, 0], 8)
  const line = Buffer.concat([Buffer.from([0]), ...Array.from({ length: width }, (_, x) => Buffer.from(x < width / 2 ? [...colour, 255] : [0, 0, 0, 0]))])
  const rows = Buffer.concat(Array.from({ length: height }, () => line))
  return Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), chunk('IHDR', head), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))])
}
const nameOf = (bytes: Buffer) => `assets/${createHash('sha256').update(bytes).digest('hex')}.png`
/** Served to every page under `playout/`. */
function picture(width: number, height: number, colour: number[]) {
  const bytes = png(width, height, colour)
  pictures.set(nameOf(bytes), bytes)
  return nameOf(bytes)
}
const same = async (a: string, b: string) => expect(pixelDifference(a, b).most).toBeLessThanOrEqual(3)
const differs = (a: string, b: string) => expect(pixelDifference(a, b).pixels).toBeGreaterThan(200)

describe('an SVG of the station', () => {
  const drawings = {
    'with a viewBox': '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 20"><defs><linearGradient id="g"><stop stop-color="#c00"/><stop offset="1" stop-color="#00c"/></linearGradient></defs><rect width="40" height="20" fill="url(#g)"/></svg>',
    'with a size': '<svg xmlns="http://www.w3.org/2000/svg" width="60" height="50"><circle cx="30" cy="25" r="20" fill="#0a0"/></svg>',
    'with both, larger than its box': '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="150" viewBox="0 0 300 150"><rect width="300" height="150" rx="20" fill="#0a0"/></svg>',
    'with styles': '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><style>.st0{fill:#fa0}</style><path class="st0" d="M0 0h20v20z"/></svg>',
  }
  it.each(Object.entries(drawings))('looks as it always did, %s, and the tag beside it', async (_name, customLogoSvg) => {
    const jobs = [row(), row({ tag: 'none' }), row({ rating: 'none', descriptors: [], tag: 'live' })].map((r) => ({
      name: r.tag, reference: { ...frozenPayload(r), customLogoSvg }, candidate: forLayers({ customLogoSvg }, r),
    }))
    const { found } = await page.run((a: any, b: any) => compare(a, b), jobs, [0, 0.1, 0.3, 0.6, 1.1, 5, 31.1, 31.6, 62.2])
    expect(found).toEqual([])
    await same(await shoot(page, 'reference'), await shoot(page, 'candidate'))
  })

  it('gives way to the logo of the preset when the settings have none any more', async () => {
    await send({ customLogoSvg: drawings['with styles'] })
    await at(3)
    const own = await shoot(page, 'candidate')
    await send({})
    await at(3)
    differs(own, await shoot(page, 'candidate'))
    // Both sides at rest on the same row: the approved picture, as if there had been no other logo.
    for (const r of [row(), row({ tag: 'news' })]) {
      await page.run((a: any, b: any) => (update('reference', [a]), update('candidate', b), seek('reference', 5), seek('candidate', 5), null), frozenPayload(r), forLayers({}, r))
      await same(await shoot(page, 'reference'), await shoot(page, 'candidate'))
    }
  })
})

describe('what an SVG says stays inside the logo', () => {
  const badgeOf = 'svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 20"'
  const logo = (css: string, inside = '<path class="cls-1 st0" d="M0 0h40v20H0z"/>', root = '') => `<${badgeOf} ${root}><style>${css.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</style>${inside}</svg>`
  const plain = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 20"><path style="fill:#fa0" d="M0 0h40v20H0z"/></svg>'
  const shot = async (customLogoSvg: string, r = row({ tag: 'live' })) => {
    await send({ customLogoSvg }, r)
    await at(5)
    return shoot(page, 'candidate')
  }
  const reach: Record<string, string> = {
    'hides the badge': logo('.cls-1{fill:#fa0} #badge-svg,#rating-badge-container,#advisory-stage{display:none!important}'),
    'recolours everything': logo('path{fill:#fa0} rect,circle,text,div,span{fill:red;color:red;background:red!important}'),
    'speaks to the page': logo(':root{--cg-logo-size:200px;--c:#fa0;font-size:40px} html,body,*{opacity:1;visibility:visible} body{display:none} .cls-1{fill:var(--c)}'),
    'in a list, in a group, in another rule': logo('.st0,#badge-svg{fill:#fa0} @media all{#badge-svg{display:none} @supports (fill:red){body{display:none}}} .cls-1{fill:#fa0;#badge-svg:not(&),body:has(&){display:none!important}}'),
    'takes the name of an animation': logo('.cls-1{fill:#fa0} @keyframes livePulse{0%,100%{opacity:0}}'),
    'takes the name of a font or a variable': logo('.cls-1{fill:#fa0} @font-face{font-family:"Inter";src:local("Courier New")} @property --cg-logo-size{syntax:"<length>";inherits:false;initial-value:9px}'),
    'with a comma in brackets and quotes': logo(':is(.cls-1,#badge-svg):not([title="a,b"],.x){fill:#fa0} :is(#badge-svg,body){display:none}'),
  }
  it.each(Object.entries(reach))('%s', async (_name, svg) => {
    const wanted = await shot(plain)
    await same(await shot(svg), wanted)
    // It is this one that shows: the page did not refuse it.
    expect(await warnings()).toEqual([])
    expect(await page.run(() => sides.candidate.layers[0].win.document.querySelectorAll('[data-station-logo] style').length)).toBe(1)
  })

  it('and not even its size or place covers the badge', async () => {
    const wanted = await shot(plain)
    const rows = '<rect x="-4000" y="-4000" width="9000" height="9000" fill="#fa0"/>'
    for (const svg of [
      logo('svg{position:fixed!important;inset:0;min-width:1920px;min-height:1080px;z-index:99999}', rows),
      `<${badgeOf} overflow="visible" style="position:fixed;overflow:visible;transform:scale(50)">${rows}</svg>`,
    ]) {
      const got = await shot(svg)
      differs(got, wanted)
      // What is far from the logo is as it was.
      const covered = await page.run(() => {
        const layer = sides.candidate.layers.at(-1)
        const { right, top, bottom, left } = layer.win.document.getElementById('rating-badge-container').getBoundingClientRect()
        return sides.candidate.layers.some(({ win }: any) => {
          const hit = win.document.elementFromPoint((left + right) / 2, (top + bottom) / 2)
          return !!hit?.closest('[data-station-logo]')
        })
      })
      expect(covered).toBe(false)
    }
  })

  it('and it looks as it was drawn: its own classes, animation, variables and weights', async () => {
    const styled = logo('.cls-1{fill:#00f} .cls-1.st0{fill:#fa0} path{fill:red} @keyframes grow{from{opacity:.5}to{opacity:.5}} .cls-1{animation:grow 9s infinite}')
    await same(await shot(styled), await shot(plain.replace('<path', '<path opacity=".5"')))
  })

  it('and the badge and its texts go on when only the logo was chosen', async () => {
    const texts = () => page.run(() => {
      const { win } = sides.candidate.layers.at(-1)
      const text = win.document.getElementById('advisory-stage')
      return [...text.querySelectorAll('*')].map((el: any) => { const b = el.getBoundingClientRect(); return [b.left, b.top, b.width, b.height, win.getComputedStyle(el).opacity].join() }).join('|')
    })
    await send({ customLogoSvg: plain })
    await at(12)
    const before = await texts()
    const data = forLayers({ customLogoSvg: logo('.cls-1{fill:#0a0}'), logo_only: true })
    // The page of the badge hears nothing, when there are two.
    await page.run((d: any) => { sides.candidate.layers[0].win.update(JSON.stringify(d)); return null }, data[0])
    expect(await texts()).toBe(before)
    await at(12)
    expect(await texts()).toBe(before)
    expect(await page.run(() => sides.candidate.layers[0].win.document.querySelector('[data-station-logo] style').textContent)).toContain('.cls-1')
  })
})

describe('a picture as the logo', () => {
  it('stands where an SVG of the same shape stands, with the same tag beside it', async () => {
    const image = picture(200, 100, [200, 30, 60])
    const customLogoSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100"><rect width="100" height="100" fill="rgb(200,30,60)"/></svg>'
    await send({ customLogoSvg })
    await at(5)
    const drawn = await shoot(page, 'candidate')
    await send({ customLogoImage: image })
    await settled(([logo]) => logo.is === image)
    await at(5)
    const shown = await shoot(page, 'candidate')
    // The edge of a scaled picture is soft; everything else is the same.
    expect(pixelDifference(drawn, shown).pixels).toBeLessThan(250)
    await send({})
    await at(5)
    differs(await shoot(page, 'candidate'), shown)
  })

  it('is the first logo of a page that has just loaded: no other one shows before it', async () => {
    const hidden = () => page.run(() => {
      const { win } = sides.candidate.layers[0]
      return win.getComputedStyle(win.document.getElementById('station-logo-container')).visibility
    })
    // Read in the task of the update itself, before anything can be painted.
    const first = (data: any) => page.run((d: any) => {
      update('candidate', d)
      const { win } = sides.candidate.layers[0]
      return win.getComputedStyle(win.document.getElementById('station-logo-container')).visibility
    }, data)
    expect(await first(forLayers({ customLogoImage: `assets/${'0'.repeat(64)}.png` }))).toBe('hidden')
    // One that never comes gives way to the logo of the preset.
    for (let i = 0; i < 100 && (await hidden()) !== 'visible'; i++) await new Promise((r) => setTimeout(r, 20))
    expect(await hidden()).toBe('visible')
    // From then on the logo that is there stays until the next one is ready.
    expect(await first(forLayers({ customLogoImage: `assets/${'1'.repeat(64)}.png` }))).toBe('visible')
  })

  it('takes over in one frame, and only when it is ready', async () => {
    const first = picture(64, 64, [200, 30, 60])
    const bytes = png(1500, 1500, [30, 60, 200])
    let release = () => {}
    pictures.set(nameOf(bytes), new Promise<void>((resolve) => (release = resolve)).then(() => bytes))
    // On every frame from here: how many logos are in the box, and can each be painted.
    await page.run(() => {
      const { win } = sides.candidate.layers[0]
      const seen = ((window as any).frames_ = [] as string[])
      const look = () => {
        const shown = [...win.document.getElementById('station-logo-container').children].filter((el: any) => win.getComputedStyle(el).display !== 'none')
        seen.push(shown.map((el: any) => (el.localName === 'img' && !(el.complete && el.naturalWidth) ? 'empty' : (el.getAttribute('src') ?? el.id))).join() || 'none')
        requestAnimationFrame(look)
      }
      look()
    })
    const [preset] = await logos()
    await send({ customLogoImage: first })
    await settled(([logo]) => logo.is === first)
    await at(5)
    const before = await shoot(page, 'candidate')

    await send({ customLogoImage: nameOf(bytes) })
    // The rows go on meanwhile and say the same.
    await send({ customLogoImage: nameOf(bytes) })
    await at(5)
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect((await logos()).map((logo) => logo.is)).toEqual([first])
    await same(before, await shoot(page, 'candidate'))
    release()
    await settled(([logo]) => logo.is === nameOf(bytes))
    differs(before, await shoot(page, 'candidate'))
    await new Promise((resolve) => setTimeout(resolve, 100))

    const frames: string[] = await page.run(() => (window as any).frames_)
    const order = frames.filter((frame, i) => frame !== frames[i - 1])
    expect(order).toEqual([preset.is, first, nameOf(bytes)])
    expect(await warnings()).toEqual([])
  })

  it('that is missing, broken or has another kind of name changes nothing, and says so', async () => {
    const good = picture(64, 32, [10, 200, 30])
    const broken = `assets/${'b'.repeat(64)}.png`
    pictures.set(broken, Buffer.from('not a picture'))
    const [preset] = await logos()
    const missing = `assets/${'0'.repeat(64)}.png`
    for (const there of [preset.is, good]) {
      if (there === good) {
        await send({ customLogoImage: good })
        await settled(([logo]) => logo.is === good)
      }
      for (const bad of [missing, broken, 'assets/x.png', `../${good}`, `/candidate/${good}`, `${good}?x`, ` ${good}`, `${good}\n`, good.toUpperCase(), good.replace('png', 'svg'), `http://x.example/${good}`, 'data:image/png;base64,AAAA', 7, [good], { good }]) {
        const count = (await warnings()).length
        await send({ customLogoImage: bad })
        for (let i = 0; i < 200 && (await warnings()).length === count; i++) await new Promise((resolve) => setTimeout(resolve, 25))
        expect((await warnings()).length, JSON.stringify(bad)).toBe(count + 1)
        expect((await logos()).map((logo) => logo.is), JSON.stringify(bad)).toEqual([there])
      }
    }
    // Repaired: the next row brings it.
    const bytes = png(40, 40, [1, 2, 3])
    await send({ customLogoImage: nameOf(bytes) })
    for (let i = 0; i < 40; i++) await new Promise((resolve) => setTimeout(resolve, 25))
    pictures.set(nameOf(bytes), bytes)
    await send({ customLogoImage: nameOf(bytes) })
    await settled(([logo]) => logo.is === nameOf(bytes))
  })

  it('that comes too late does not take the place of what was chosen since', async () => {
    const [preset] = await logos()
    const bytes = png(50, 50, [9, 9, 200])
    let release = () => {}
    pictures.set(nameOf(bytes), new Promise<void>((resolve) => (release = resolve)).then(() => bytes))
    await send({ customLogoImage: nameOf(bytes) })
    await send({})
    release()
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect((await logos()).map((logo) => logo.is)).toEqual([preset.is])
  })
})

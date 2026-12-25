import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { openStage, pixelDifference, shoot } from './harness.mjs'

/**
 * The crawl moves by a Web Animation. Until 4.0 a script moved it in every frame, and that
 * file is the reference here: at any moment both must have the text in the same place.
 */
declare const load: any, update: any, seek: any, stop: any, sides: any

let stage: Awaited<ReturnType<typeof openStage>>
let page: any
beforeAll(async () => {
  stage = await openStage(1)
  page = stage.pages[0]
  // Runs in the page. `x` is where the text stands in its box, `lap` how far it goes before it starts over.
  await page.run(() => {
    const w = window as any
    w.part = (name: string, id: string) => sides[name].layers[0].doc.getElementById(id)
    w.xOf = (name: string) => new DOMMatrix(getComputedStyle(w.part(name, 'crawl-track')).transform).m41
    w.lap = () => w.part('candidate', 'crawl-track').scrollWidth / 3
    w.both = (run: (name: string) => void) => ['reference', 'candidate'].forEach(run)
    /** Seconds that the whole test has played, whatever was sent meanwhile. */
    w.pass = (seconds: number) => w.both((name: string) => seek(name, sides[name].now - sides[name].zero + seconds))
    /** Largest distance of the two over `seconds`, and how often the text started over. */
    w.follow = (seconds: number, step = 0.1) => {
      let [most, laps, before] = [0, 0, Infinity]
      for (let i = 0; i < Math.round(seconds / step); i++) {
        w.pass(step)
        const [old, now] = [w.xOf('reference'), w.xOf('candidate')]
        if (now > before) laps++
        before = now
        // On the very frame of the lap a rounding decides whether it is over: both places are the same one.
        const apart = Math.abs(old - now)
        most = Math.max(most, Math.min(old, now) < 0.02 - w.lap() ? Math.min(apart, Math.abs(apart - w.lap())) : apart)
      }
      return { most, laps }
    }
  })
}, 60_000)
afterAll(() => stage?.close())
beforeEach(() => page.run(() => Promise.all([load('reference', ['/reference/crawl.html']), load('candidate', ['/candidate/crawl.html'])]).then(() => null)))

const send = (data: object) => page.run((d: any) => (window as any).both((name: string) => update(name, [d])), data)
const pass = (seconds: number) => page.run((s: number) => (window as any).pass(s), seconds)
const follow = (seconds: number, step?: number): Promise<{ most: number; laps: number }> =>
  page.run((s: number, by?: number) => (window as any).follow(s, by ?? 0.1), seconds, step)
const places = (): Promise<number[]> => page.run(() => ['reference', 'candidate'].map((window as any).xOf))
const lap = (): Promise<number> => page.run(() => (window as any).lap())
const halt = () => page.run(() => (window as any).both((name: string) => stop(name)))
const play = () => page.run(() => (window as any).both((name: string) => { sides[name].layers[0].win.play(); seek(name, sides[name].now - sides[name].zero) }))
const together = async (seconds = 20) => expect((await follow(seconds)).most).toBeLessThan(0.5)
/** The slide in and out, the colours and the texts of the strip. */
const look = (name: string) => page.run((side: string) => {
  const { win, doc } = sides[side].layers[0]
  const css = (id: string) => win.getComputedStyle(doc.getElementById(id))
  const strip = css('crawl-wrapper')
  return [strip.opacity, strip.transform, strip.backgroundImage, strip.borderTopColor, css('crawl-badge').backgroundColor, doc.body.innerText]
}, name)
const sameLook = async () => expect(await look('candidate')).toEqual(await look('reference'))
const samePixels = async (most = 3, pixels = Infinity) => {
  const difference = pixelDifference(await shoot(page, 'reference', true), await shoot(page, 'candidate', true), 3)
  expect(difference.most, `${difference.pixels} pixels`).toBeLessThanOrEqual(most)
  expect(difference.pixels).toBeLessThanOrEqual(pixels)
}

const TEXTS = {
  short: 'Breaking news',
  long: 'The council meets on Monday at ten to decide on the new timetable of the ferries, and the roads to the harbour stay closed until the evening. '.repeat(2),
  Greek: 'Έκτακτο δελτίο: ισχυροί άνεμοι στο Αιγαίο, δεμένα τα πλοία στα λιμάνια ως αύριο το πρωί',
  'one character': 'Α',
}

describe('the text is where it always was', () => {
  const cases = Object.entries(TEXTS).flatMap(([name, text]) => [undefined, 60, 120, 300].map((speed) => ({ name, text, speed })))
  it.each(cases)('$name, speed $speed', async ({ text, speed }) => {
    await send(speed ? { text, speed } : { text })
    const wide = await lap()
    const { most, laps } = await follow((1920 + 3.2 * wide) / (speed ?? 120))
    expect(laps).toBeGreaterThanOrEqual(3)
    expect(most).toBeLessThan(0.5)
  })

  it('and looks the same, pixel for pixel', async () => {
    await send({ text: TEXTS.Greek })
    const wide = await lap()
    let at = 0
    // Sliding in, entering, in the middle, before and after a lap, much later.
    for (const t of [0.12, 3, 12.34, (1920 + wide) / 120 - 0.1, (1920 + wide) / 120 + 0.1, 60]) {
      t > at && (await pass(Math.round((t - at) * 50) / 50))
      at = t
      await sameLook()
      // The clock of the test holds the slide between two lines of pixels, and there Chrome shades
      // the edges of the strip in another way: a few lines of the picture, and no more.
      await (t < 0.4 ? samePixels(64, 4 * 1920) : samePixels())
    }
    await send({ text: TEXTS.Greek, badge: 'Έκτακτο', emergency: true })
    await pass(0.7)
    await sameLook()
    await samePixels()
  })

  it('without a script in each frame', async () => {
    await send({ text: TEXTS.short })
    await follow(40)
    expect(await page.run(() => ['reference', 'candidate'].map((name) => sides[name].layers[0].win.__frames.asked > 0))).toEqual([true, false])
  })
})

describe('CG UPDATE on air', () => {
  const running = () => page.run(() => {
    const now = (window as any).part('candidate', 'crawl-track').getAnimations()
    const same = now.length === (window as any).kept?.length && now.every((one: any, i: number) => one === (window as any).kept[i])
    ;(window as any).kept = now
    return same
  })

  it.each([[5, 'as it enters'], [40, 'after some laps']])('at %d s, %s: another text goes on from the same place', async (seconds) => {
    await send({ text: TEXTS.Greek })
    await pass(seconds)
    const [before] = await places()
    await send({ text: TEXTS.long })
    const [, after] = await places()
    expect(Math.abs(after! - before!)).toBeLessThan(0.02)
    await together()
  })

  it('a much shorter text than what has passed: it is on screen at once, and where it always came to be', async () => {
    await send({ text: TEXTS.long })
    await pass(35)
    expect((await places())[0]).toBeLessThan(-2000)
    await send({ text: TEXTS.short })
    const wide = await lap()
    const x = (await places())[1]!
    expect(x).toBeGreaterThanOrEqual(-wide)
    expect(x).toBeLessThanOrEqual(0)
    // The old page went back one lap in each frame.
    await pass(1)
    await together()
  })

  it('the same again, or another badge, or an emergency: the text does not notice', async () => {
    const text = TEXTS.Greek
    await send({ text })
    await pass(30)
    await running()
    const [, before] = await places()
    for (const data of [{ text }, { text }, { text, badge: 'NEWS' }, { text, emergency: true }, { text, badge: 'LIVE', emergency: false, speed: 120 }]) {
      await send(data)
      expect((await places())[1]).toBe(before)
      expect(await running()).toBe(true)
      await sameLook()
    }
    await together()
  })

  it('another speed: from the same place, at the new speed', async () => {
    await send({ text: TEXTS.Greek })
    await pass(3)
    await send({ text: TEXTS.Greek, speed: 300 })
    await together()
    await send({ text: TEXTS.Greek, speed: 60 })
    await together()
    await send({ text: TEXTS.Greek, speed: 0 })
    await together()
  })

  it('without a text it leaves, and the next text finds the crawl further on', async () => {
    await send({ text: TEXTS.Greek })
    await pass(25)
    await send({ text: '  ' })
    await pass(0.2)
    await sameLook()
    await pass(3)
    await sameLook()
    await send({ text: TEXTS.short })
    await together()
    await sameLook()
  })
})

describe('CG STOP', () => {
  it.each([['play()', play], ['an update', () => send({ text: TEXTS.Greek })]])('the text stops, the strip slides out; %s goes on from there', async (_name, again) => {
    await send({ text: TEXTS.Greek })
    await pass(33)
    const [, before] = await places()
    await halt()
    for (let i = 0; i < 5; i++) {
      await pass(0.1)
      await sameLook()
      expect(Math.abs((await places())[1]! - before!)).toBeLessThan(0.02)
    }
    await pass(10)
    expect(Math.abs((await places())[1]! - before!)).toBeLessThan(0.02)
    await again()
    await together()
    await sameLook()
  })
})

describe('what it is sent', () => {
  it('markup stays text', async () => {
    const text = '<img src=x onerror="window.hit=1"><b>&amp;</b>'
    await send({ text, badge: '<i>x</i>' })
    await pass(1)
    const seen = await page.run(() => {
      const track = (window as any).part('candidate', 'crawl-track')
      return [track.textContent, track.querySelectorAll(':not(.crawl-separator)').length, (window as any).part('candidate', 'crawl-badge').textContent, sides.candidate.layers[0].win.hit ?? null]
    })
    expect(seen).toEqual([[text, text, text].join(' ◆ '), 0, '<i>x</i>', null])
  })

  it.each([
    ['of 3.x', { text: TEXTS.Greek, active: true }],
    ['with everything of 4.0', { text: TEXTS.Greek, badge: 'Έκτακτο', speed: 90, emergency: true }],
  ])('the data %s look the same on the page of today and on that of 3.x', async (_name, data) => {
    await send(data)
    await together(50)
    await sameLook()
  })

  it('a font that comes late: as it was before, and measured again with the next command', async () => {
    const useFont = () => page.run(() => (window as any).both((name: string) => {
      const { doc } = sides[name].layers[0]
      doc.head.insertAdjacentHTML('beforeend', '<style>.crawl-track{font-family:Late,"Courier New",monospace}</style>')
    }))
    const fontArrives = () => page.run(() => Promise.all(['reference', 'candidate'].map(async (name) => {
      const { win, doc } = sides[name].layers[0]
      doc.fonts.add(await new win.FontFace('Late', 'url(/candidate/fonts/roboto-latin.woff2)').load())
    })).then(() => null))
    await useFont()
    await send({ text: TEXTS.long })
    const first = await lap()
    await pass(5)
    await fontArrives()
    const second = await lap()
    expect(first - second).toBeGreaterThan(100)
    // Neither page hears of the font: both still turn where the first font ended.
    const { most, laps } = await page.run((seconds: number, wide: number) => {
      ;(window as any).lap = () => wide
      return (window as any).follow(seconds)
    }, (1920 + 1.2 * first) / 120, first)
    expect(laps).toBe(1)
    expect(most).toBeLessThan(0.5)
    await page.run(() => { ;(window as any).lap = () => (window as any).part('candidate', 'crawl-track').scrollWidth / 3 })
    await play()
    await together((2.5 * second) / 120)
    await sameLook()
  })
})

// Here the clock is the browser's own, and the page starts its own animations.
it('goes on by itself: no jump where the entrance ends and the laps begin', async () => {
  const seen = await page.run(async () => {
    const frame = document.createElement('iframe')
    frame.src = '/live/crawl.html'
    frame.style.cssText = 'position:absolute;inset:0;width:1920px;height:1080px'
    document.body.append(frame)
    await new Promise((resolve) => (frame.onload = resolve))
    const win = frame.contentWindow as any
    const doc = frame.contentDocument!
    const track = doc.getElementById('crawl-track')!
    win.update(JSON.stringify({ text: 'Breaking news from the harbour', speed: 3000 }))
    win.play()
    const [wide, start] = [track.scrollWidth / 3, track.getAnimations()[0]!.startTime as number]
    let [most, samples] = [0, 0]
    const late = track.getAnimations().length
    await new Promise<void>((resolve) => {
      const look = () => {
        const now = doc.timeline.currentTime as number
        const gone = 1920 - (3000 * (now - start)) / 1000
        const x = new DOMMatrix(win.getComputedStyle(track).transform).m41
        const apart = Math.abs(x - (gone < -wide ? gone % wide : gone))
        if (now > start) most = Math.max(most, Math.min(apart, Math.abs(apart - wide)))
        samples++
        if (now - start < 2500) win.requestAnimationFrame(look)
        else resolve()
      }
      win.requestAnimationFrame(look)
    })
    // One animation, and none that waits for an entrance: the compositor draws that by itself.
    const left = track.getAnimations().map((one: Animation) => one.effect!.getTiming().delay)
    win.stop()
    const stopped = track.getAnimations().length
    frame.remove()
    return { most, samples, late, left, stopped }
  })
  expect(seen.samples).toBeGreaterThan(20)
  expect(seen.most).toBeLessThan(0.5)
  expect([seen.late, seen.left, seen.stopped]).toEqual([2, [0], 0])
}, 30_000)

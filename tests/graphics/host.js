// Runs in the test page. Shows a template (one or more stacked layers) at any
// moment of its life without waiting for it: GSAP's clock and the CSS
// animations are stopped and moved by hand.
const sides = {}

async function load(name, urls) {
  sides[name]?.box.remove()
  const box = document.createElement('div')
  box.className = 'side'
  document.body.append(box)
  const layers = await Promise.all(
    urls.map(async (url) => {
      const frame = document.createElement('iframe')
      frame.src = url
      const ready = new Promise((resolve) => (frame.onload = resolve))
      box.append(frame)
      await ready
      const win = frame.contentWindow
      const doc = frame.contentDocument
      await Promise.all([...doc.fonts].map((font) => font.load()))
      // A layer without GSAP is fine: CSS animations are moved too.
      const { gsap } = win
      gsap?.ticker.lagSmoothing(0)
      gsap?.ticker.remove(gsap.updateRoot)
      const layer = { win, doc, gsap, started: new WeakMap(), timers: win.__timers, added: false }
      return layer
    }),
  )
  const now = Math.ceil(Math.max(0, ...layers.map((l) => l.gsap?.globalTimeline.time() ?? 0))) + 1
  sides[name] = { box, layers, now, zero: now }
  move(sides[name], now)
}

function move(side, now) {
  side.now = now
  for (const { win, gsap, doc, started, timers } of side.layers) {
    const frames = win.__frames
    while (frames && frames.now + 20 <= Math.round(now * 1000)) {
      frames.now += 20
      const due = [...frames.waiting.values()]
      frames.waiting.clear()
      due.forEach((run) => run(frames.now))
    }
    if (timers.length) throw new Error(`The template used ${timers[0]}. Use GSAP or CSS, which this test can follow.`)
    if (gsap) {
      gsap.updateRoot(now + gsap.globalTimeline.startTime())
      if (Math.abs(gsap.globalTimeline.time() - now) > 1e-4) throw new Error('The template clock did not follow')
    }
    for (const animation of doc.getAnimations()) {
      if (!started.has(animation)) {
        animation.pause()
        started.set(animation, now)
      }
      animation.currentTime = (now - started.get(animation)) * 1000
    }
  }
}

/**
 * Sends the data as the engine does: CG ADD is update() and then play(), CG UPDATE
 * is update() alone. No data for a layer (null) means that it gets no command.
 * Time counts from here.
 */
function update(name, payloads) {
  const side = sides[name]
  side.layers.forEach((layer, i) => {
    if (payloads[i] === null) return
    layer.win.update(JSON.stringify(payloads[i]))
    if (!layer.added) layer.win.play()
    layer.added = true
  })
  side.zero = side.now
  move(side, side.now)
}

/** CG STOP, on the layers of one page or on all of them. */
const stop = (name, page = '') => sides[name].layers.filter((layer) => layer.win.location.pathname.endsWith(page)).forEach((layer) => layer.win.stop?.())
const seek = (name, t) => move(sides[name], sides[name].zero + t)

function show(name) {
  for (const [key, side] of Object.entries(sides)) side.box.style.visibility = key === name ? 'visible' : 'hidden'
}

const round = (n) => Math.round(n * 100) / 100
const place = (r) => `${round(r.left)},${round(r.top)} ${round(r.right - r.left)}x${round(r.bottom - r.top)}`
const plain = (css) => css.replace(/url\([^)]*\)/g, 'url()')
const CLEAR = 'rgba(0, 0, 0, 0)'
const DEFINITIONS = ['defs', 'title', 'desc', 'clipPath', 'mask', 'filter', 'linearGradient', 'radialGradient']

/** What a box that cuts its content leaves of `rect`, for the line of the thing it cuts. */
function cut(rect, clip, spreads) {
  // A shadow or a glow reaches outside the box of the thing itself.
  if (spreads) rect = { left: rect.left - 100, top: rect.top - 100, right: rect.right + 100, bottom: rect.bottom + 100 }
  const left = Math.max(rect.left, clip.left)
  const top = Math.max(rect.top, clip.top)
  const right = Math.min(rect.right, clip.right)
  const bottom = Math.min(rect.bottom, clip.bottom)
  if (right <= left || bottom <= top) return null
  if (left - rect.left < 0.01 && top - rect.top < 0.01 && rect.right - right < 0.01 && rect.bottom - bottom < 0.01) return ''
  return ` cut to ${place({ left, top, right, bottom })} r${clip.radius}`
}
function inside(outer, el, css) {
  const r = el.getBoundingClientRect()
  return {
    left: Math.max(outer.left, r.left), top: Math.max(outer.top, r.top),
    right: Math.min(outer.right, r.right), bottom: Math.min(outer.bottom, r.bottom),
    radius: css.borderRadius,
  }
}

/**
 * Everything the layers paint right now, one line for each thing, whatever the
 * markup around it. Boxes that paint nothing are left out; what they do to
 * their content (opacity, cutting, filters) is written on the content.
 */
function painted(side) {
  const lines = []
  for (const { win, doc } of side.layers) {
    const add = (rect, clip, text, spreads) => {
      const left = cut(rect, clip, spreads)
      if (left !== null) lines.push(text + left)
    }
    const visit = (el, alpha, clip, effects) => {
      const css = win.getComputedStyle(el)
      if (css.display === 'none') return
      alpha *= Number(css.opacity)
      if (alpha <= 0) return
      const a = `a${alpha.toFixed(3)}`
      for (const effect of [css.filter, css.maskImage]) if (effect && effect !== 'none') effects += ` ${plain(effect)}`
      if (css.mixBlendMode !== 'normal') effects += ` ${css.mixBlendMode}`
      const seen = css.visibility === 'visible'
      const svg = el instanceof win.SVGElement
      if (svg && DEFINITIONS.includes(el.tagName)) return
      const rect = el.getBoundingClientRect()
      if (seen && svg && el.tagName !== 'svg' && el.tagName !== 'g') {
        add(rect, clip,
          `${el.tagName} ${place(rect)} ${a} fill ${plain(css.fill)} ${css.fillOpacity} ` +
            `stroke ${plain(css.stroke)} ${css.strokeWidth}${effects} ${el.getAttribute('d') ?? el.textContent.trim()}`, effects)
      } else if (
        seen && !svg &&
        (css.backgroundColor !== CLEAR || css.backgroundImage !== 'none' || css.boxShadow !== 'none' ||
          css.backdropFilter !== 'none' || parseFloat(css.borderTopWidth) > 0)
      ) {
        add(rect, clip,
          `box ${place(rect)} ${a} ${css.backgroundColor} ${plain(css.backgroundImage)} r${css.borderRadius} ` +
            `b${css.borderTopWidth} ${css.borderTopColor} s${css.boxShadow} ${css.backdropFilter}${effects}`, effects || css.boxShadow !== 'none')
      }
      if (css.overflowX !== 'visible') clip = inside(clip, el, css)
      for (const node of el.childNodes) {
        if (node.nodeType === 1) visit(node, alpha, clip, effects)
        else if (seen && node.nodeType === 3 && node.data.trim() && !svg) {
          const range = doc.createRange()
          range.selectNodeContents(node)
          const r = range.getBoundingClientRect()
          add(r, clip,
            `text "${node.data.trim()}" ${place(r)} ${a} ${css.color} ${css.fontSize} ${css.fontWeight} ${css.letterSpacing} ` +
              `${css.fontFamily} ${css.textTransform} ${css.textShadow} ${css.webkitTextStroke}${effects}`, effects || css.textShadow !== 'none')
        }
      }
    }
    visit(doc.body, 1, { left: 0, top: 0, right: 1920, bottom: 1080, radius: '0px' }, '')
  }
  return lines
}

function difference(want, got, sort) {
  if (sort) [want, got] = [[...want].sort(), [...got].sort()]
  if (want.length === got.length && want.every((line, i) => line === got[i])) return null
  // Counted, not looked up: one line too many of a kind is a difference as well.
  const only = (a, b) => {
    const rest = [...b]
    return a.filter((line) => {
      const i = rest.indexOf(line)
      if (i >= 0) rest.splice(i, 1)
      return i < 0
    }).slice(0, 4)
  }
  const [reference, candidate] = [only(want, got), only(got, want)]
  return reference.length || candidate.length ? { reference, candidate } : { order: got.filter((line, i) => line !== want[i]).slice(0, 4) }
}

/**
 * Plays the jobs one after the other on both sides and reports where they part.
 * A job with `times` of its own ends at the last of them: the next one cuts it.
 */
function compare(jobs, times, most = 5) {
  const found = []
  let samples = 0
  const sort = sides.candidate.layers.length > 1
  for (const job of jobs) {
    update('reference', [job.reference])
    update('candidate', job.candidate)
    for (const t of job.times ?? times) {
      seek('reference', t)
      seek('candidate', t)
      samples++
      const diff = difference(painted(sides.reference), painted(sides.candidate), sort)
      if (diff) {
        found.push({ row: job.name, t, ...diff })
        break
      }
    }
    if (found.length >= most) break
  }
  return { samples, found }
}

/** The texts on screen, and where. `whole` is false while something is moving, fading or cut off by its box. */
function texts(name) {
  const out = []
  for (const { win, doc } of sides[name].layers) {
    const walker = doc.createTreeWalker(doc.body, 4)
    while (walker.nextNode()) {
      const node = walker.currentNode
      if (!node.data.trim() || !node.parentElement.checkVisibility({ visibilityProperty: true })) continue
      let alpha = 1
      const range = doc.createRange()
      range.selectNodeContents(node)
      const r = range.getBoundingClientRect()
      let inside = true
      for (let el = node.parentElement; el; el = el.parentElement) {
        const css = win.getComputedStyle(el)
        alpha *= Number(css.opacity)
        if (css.overflowX !== 'visible' && el !== doc.body && el !== doc.documentElement) {
          const box = el.getBoundingClientRect()
          if (r.left < box.left - 1 || r.right > box.right + 1 || r.top < box.top - 1 || r.bottom > box.bottom + 1) inside = false
        }
      }
      if (alpha > 0) out.push({ text: node.data.trim(), alpha, x: round(r.x), y: round(r.y), inside })
    }
  }
  return out
}

/** From when to when a text stands still and whole around the moment `mid`, on a grid of `step` seconds. */
function standsStill(name, payloads, text, mid, until, step) {
  const at = (t) => {
    seek(name, t)
    return texts(name).find((entry) => entry.text === text)
  }
  update(name, payloads)
  const steps = Math.round(until / step)
  const seen = []
  for (let i = 0; i <= steps; i++) seen.push(at(i * step))
  const rest = seen[Math.round(mid / step)]
  if (!rest) return null
  const same = (s) => s && s.inside && s.alpha > 0.9995 && Math.abs(s.y - rest.y) < 0.02 && Math.abs(s.x - rest.x) < 0.02
  let from = Math.round(mid / step)
  let to = from
  while (from > 0 && same(seen[from - 1])) from--
  while (to < steps && same(seen[to + 1])) to++
  return { from: from * step, to: to * step }
}

const lines = (name) => painted(sides[name])

Object.assign(window, { lines, load, move, update, stop, seek, show, compare, texts, standsStill })

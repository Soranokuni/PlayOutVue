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
      const { gsap } = win
      gsap.ticker.lagSmoothing(0)
      gsap.ticker.remove(gsap.updateRoot)
      return { win, doc, gsap, started: new WeakMap() }
    }),
  )
  const now = Math.ceil(Math.max(...layers.map((l) => l.gsap.globalTimeline.time()))) + 1
  sides[name] = { box, layers, now, zero: now }
  move(sides[name], now)
}

function move(side, now) {
  side.now = now
  for (const { gsap, doc, started } of side.layers) {
    gsap.updateRoot(now + gsap.globalTimeline.startTime())
    if (Math.abs(gsap.globalTimeline.time() - now) > 1e-4) throw new Error('The template clock did not follow')
    for (const animation of doc.getAnimations()) {
      if (!started.has(animation)) {
        animation.pause()
        started.set(animation, now)
      }
      animation.currentTime = (now - started.get(animation)) * 1000
    }
  }
}

/** Sends the data as CG ADD / CG UPDATE does. Time counts from here. */
function update(name, payloads) {
  const side = sides[name]
  side.layers.forEach((layer, i) => layer.win.update(JSON.stringify(payloads[i])))
  side.zero = side.now
  move(side, side.now)
}

const stop = (name) => sides[name].layers.forEach((layer) => layer.win.stop())
const seek = (name, t) => move(sides[name], sides[name].zero + t)

function show(name) {
  for (const [key, side] of Object.entries(sides)) side.box.style.visibility = key === name ? 'visible' : 'hidden'
}

const round = (n) => Math.round(n * 100) / 100
const place = (r) => `${round(r.x)},${round(r.y)} ${round(r.width)}x${round(r.height)}`
const plain = (css) => css.replace(/url\([^)]*\)/g, 'url()')
const CLEAR = 'rgba(0, 0, 0, 0)'

/** Everything the layers paint right now, one line for each thing, whatever the markup around it. */
function painted(side) {
  const lines = []
  for (const { win, doc } of side.layers) {
    const visit = (el, alpha) => {
      const css = win.getComputedStyle(el)
      if (css.display === 'none') return
      alpha *= Number(css.opacity)
      if (alpha <= 0) return
      const a = alpha.toFixed(3)
      const seen = css.visibility === 'visible'
      if (seen) {
        const svg = el instanceof win.SVGElement
        if (svg ? el.tagName !== 'svg' && el.tagName !== 'g' : false) {
          if (['defs', 'title', 'desc', 'clipPath', 'mask', 'filter', 'linearGradient', 'radialGradient'].includes(el.tagName)) return
          lines.push(
            `${el.tagName} ${place(el.getBoundingClientRect())} a${a} fill ${plain(css.fill)} ${css.fillOpacity} ` +
              `stroke ${plain(css.stroke)} ${css.strokeWidth} ${plain(css.filter)} ${el.getAttribute('d') ?? el.textContent.trim()}`,
          )
        } else if (
          css.backgroundColor !== CLEAR || css.backgroundImage !== 'none' || css.boxShadow !== 'none' ||
          css.filter !== 'none' || css.overflowX !== 'visible' || parseFloat(css.borderTopWidth) > 0
        ) {
          lines.push(
            `box ${place(el.getBoundingClientRect())} a${a} ${css.backgroundColor} ${plain(css.backgroundImage)} ` +
              `r${css.borderRadius} b${css.borderTopWidth} ${css.borderTopColor} s${css.boxShadow} ${plain(css.filter)} ${css.overflowX}`,
          )
        }
      }
      for (const node of el.childNodes) {
        if (node.nodeType === 1) visit(node, alpha)
        else if (seen && node.nodeType === 3 && node.data.trim() && !(el instanceof win.SVGElement)) {
          const range = doc.createRange()
          range.selectNodeContents(node)
          lines.push(
            `text "${node.data.trim()}" ${place(range.getBoundingClientRect())} a${a} ${css.color} ${css.fontSize} ` +
              `${css.fontWeight} ${css.letterSpacing} ${css.fontFamily} ${css.textTransform} ${css.textShadow}`,
          )
        }
      }
    }
    visit(doc.body, 1)
  }
  return side.layers.length > 1 ? lines.sort() : lines
}

function difference(want, got, sort) {
  if (sort) want = [...want].sort()
  if (want.length === got.length && want.every((line, i) => line === got[i])) return null
  const only = (a, b) => a.filter((line) => !b.includes(line)).slice(0, 4)
  return { reference: only(want, got), candidate: only(got, want) }
}

/** Plays each job on both sides and reports where they part. */
function compare(jobs, times, most = 5) {
  const found = []
  let samples = 0
  const sort = sides.candidate.layers.length > 1
  for (const job of jobs) {
    update('reference', [job.reference])
    update('candidate', job.candidate)
    for (const t of times) {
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

Object.assign(window, { load, update, stop, seek, show, compare, texts, standsStill })

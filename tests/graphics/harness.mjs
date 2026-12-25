// A small web server and a headless Chrome for the graphics tests. No packages.
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { inflateSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { Page, sleep, until } from '../../scripts/rig/lib.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
/** The approved look: the template as it was in this commit of main, 24 December 2026. */
const APPROVED = '5cc6d0f633ae3f8ab212e88098f61988057a237f'
/** What is tested. GRAPHICS_TEMPLATES points it at another folder, for example one on the station's engine. */
export const TEMPLATES = path.resolve(process.env.GRAPHICS_TEMPLATES ?? path.join(here, '../../public/templates/playout'))

const approved = new Map()
function readApproved(name) {
  if (!approved.has(name)) approved.set(name, execFileSync('git', ['show', `${APPROVED}:public/templates/playout/${name}`], { cwd: here, maxBuffer: 1e8 }))
  return approved.get(name)
}

/** Runs once, before all the files: two that fetch at the same time get in each other's way. */
export function setup() {
  try {
    execFileSync('git', ['cat-file', '-e', `${APPROVED}^{commit}`], { cwd: here, stdio: 'ignore' })
  } catch {
    // A shallow clone, as CI makes, does not have the commit yet.
    const shallow = execFileSync('git', ['rev-parse', '--is-shallow-repository'], { cwd: here, encoding: 'utf8' }).trim() === 'true'
    execFileSync('git', ['fetch', '--quiet', ...(shallow ? ['--depth=1'] : []), 'origin', APPROVED], { cwd: here })
  }
}

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.woff2': 'font/woff2', '.json': 'application/json' }
const HOST = `<!doctype html><meta charset="utf-8"><style>
html,body{margin:0;background:transparent;overflow:hidden}
.side,iframe{position:absolute;inset:0;width:1920px;height:1080px;border:0;background:transparent}
</style><body><script src="/host.js"></script>`

/** Changes the text of a served template; key = path in the URL, then what to replace with what, in turns. */
const changes = new Map()
export const change = (key, ...pairs) => changes.set(key, pairs)

/** Pictures next to a template: name -> bytes, or a promise of them for one that is slow. None is on the disk. */
export const pictures = new Map()

/** The tests move time by hand, so what a template leaves to the wall clock would go unseen. First in <head>. */
const WATCH = `<script>
window.__timers = []
for (const name of ['setTimeout', 'setInterval', 'requestAnimationFrame']) {
  const original = window[name].bind(window)
  window[name] = (...args) => {
    if (!/\\/gsap[^/]*\\.js[:?]/.test(new Error().stack.split('\\n')[2] ?? '')) window.__timers.push(name)
    return original(...args)
  }
}
</script>`

/**
 * The crawl of 3.x moved itself, frame by frame, by the clock of the page. Here both are
 * driven by hand (`move` in host.js), 50 frames a second. `/live/` leaves them alone.
 */
const FRAMES = `<script>
window.__timers = []
window.__frames = { now: 0, asked: 0, waiting: new Map() }
performance.now = () => __frames.now
window.requestAnimationFrame = (run) => (__frames.waiting.set(++__frames.asked, run), __frames.asked)
window.cancelAnimationFrame = (id) => __frames.waiting.delete(id)
window.Date = class extends Date { constructor() { super(2026, 0, 1, 12, 34) } }
</script>`

function answer(request, response) {
  const url = decodeURIComponent(new URL(request.url, 'http://x').pathname)
  const watch = !url.endsWith('/crawl.html') ? WATCH : url.startsWith('/live/') ? '' : FRAMES
  const send = (type, body) => {
    if (type === TYPES['.html'] && url !== '/host.html') body = String(body).replace(/<head[^>]*>/, (head) => head + watch)
    response.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' }).end(body)
  }
  if (url === '/host.html') return send(TYPES['.html'], HOST)
  if (url === '/host.js') return send(TYPES['.js'], readFileSync(path.join(here, 'host.js')))
  const [, root, ...rest] = url.split('/')
  const name = path.normalize(rest.join('/'))
  if (!rest.length || name.startsWith('..')) return response.writeHead(404).end()
  const type = TYPES[path.extname(name)] ?? 'application/octet-stream'
  if (root === 'reference') return send(type, readApproved(name.replaceAll('\\', '/')))
  if (pictures.has(name.replaceAll('\\', '/')))
    return void Promise.resolve(pictures.get(name.replaceAll('\\', '/'))).then((bytes) => send('image/png', bytes))
  const file = path.join(TEMPLATES, name)
  if (!existsSync(file)) return response.writeHead(404).end()
  if (!changes.has(root) || !file.endsWith('.html')) return send(type, readFileSync(file))
  const pairs = changes.get(root)
  let text = readFileSync(file, 'utf8')
  for (let i = 0; i < pairs.length; i += 2) text = text.replaceAll(pairs[i], pairs[i + 1])
  return send(type, text)
}

function findChrome() {
  const places = [
    process.env.CHROME_PATH,
    `${process.env.ProgramFiles}\\Google\\Chrome\\Application\\chrome.exe`,
    `${process.env['ProgramFiles(x86)']}\\Google\\Chrome\\Application\\chrome.exe`,
    `${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe`,
    `${process.env['ProgramFiles(x86)']}\\Microsoft\\Edge\\Application\\msedge.exe`,
  ]
  const found = places.find((place) => place && existsSync(place))
  if (!found) throw new Error('No Chrome found. Set CHROME_PATH.')
  return found
}

/** Opens `count` pages, each in its own process. */
export async function openStage(count) {
  const server = createServer(answer)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const web = server.address().port
  const profile = mkdtempSync(path.join(tmpdir(), 'aether-graphics-'))
  const chrome = spawn(
    findChrome(),
    [
      '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run',
      '--no-default-browser-check', '--disable-extensions', '--disable-gpu', '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows', '--disable-background-timer-throttling', '--disable-features=CalculateNativeWinOcclusion', '--hide-scrollbars',
      '--force-device-scale-factor=1', '--force-color-profile=srgb', '--disable-lcd-text',
      '--host-resolver-rules=MAP *.localhost 127.0.0.1', '--window-size=1920,1080', 'about:blank',
    ],
    { stdio: 'ignore' },
  )
  process.once('exit', () => chrome.kill())
  const portFile = path.join(profile, 'DevToolsActivePort')
  const port = await until('Chrome', 30, () => existsSync(portFile) && Number(readFileSync(portFile, 'utf8').split('\n')[0]))
  const first = await until('Chrome\'s first page', 20, () => Page.open(port))
  const pages = await Promise.all(
    Array.from({ length: count }, async (_, i) => {
      const url = `http://s${i}.localhost:${web}/host.html`
      // A window of its own: Chrome may stop drawing the tabs behind the front one.
      await first.send('Target.createTarget', { url, newWindow: true, width: 1920, height: 1080 })
      const page = await until('the test page', 20, () => Page.open(port, (t) => t.url === url))
      await page.send('Emulation.setDeviceMetricsOverride', { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false })
      await page.send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } })
      await until('the test script', 20, () => page.run(() => typeof load === 'function'))
      return page
    }),
  )
  return {
    pages,
    async close() {
      first.close()
      pages.forEach((page) => page.close())
      chrome.kill()
      server.closeAllConnections()
      server.close()
      for (let i = 0; i < 20; i++) {
        try {
          return rmSync(profile, { recursive: true, force: true })
        } catch {
          await sleep(250)
        }
      }
    },
  }
}

/** One side as a PNG: the top strip, where all of these graphics are, or the whole screen (much slower). */
export async function shoot(page, side, whole = false) {
  await page.run((name) => show(name), side)
  const clip = { x: 0, y: 0, width: 1920, height: whole ? 1080 : 240, scale: 1 }
  const take = () => page.send('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true, clip })
  // Now and then Chrome waits for a frame that nothing asks it to draw. Asking again brings it.
  let timer
  const again = new Promise((resolve, reject) => {
    timer = setTimeout(() => page.send('Page.bringToFront').then(take).then(resolve, reject), 2000)
  })
  try {
    return (await Promise.race([take(), again])).data
  } finally {
    clearTimeout(timer)
  }
}

/** The pixels of a PNG as Chrome writes a screenshot: 8 bits, RGB or RGBA, not interlaced. */
function pixelsOf(base64) {
  const png = Buffer.from(base64, 'base64')
  const [width, height, bits, colour, interlace] = [png.readUInt32BE(16), png.readUInt32BE(20), png[24], png[25], png[28]]
  const size = { 2: 3, 6: 4 }[colour]
  if (bits !== 8 || !size || interlace) throw new Error('Not a PNG this test can read')
  const parts = []
  for (let at = 8; at < png.length; at += png.readUInt32BE(at) + 12)
    if (png.toString('latin1', at + 4, at + 8) === 'IDAT') parts.push(png.subarray(at + 8, at + 8 + png.readUInt32BE(at)))
  const raw = inflateSync(Buffer.concat(parts))
  const row = width * size
  const out = Buffer.alloc(row * height)
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (row + 1)]
    for (let x = 0; x < row; x++) {
      const i = y * row + x
      const left = x >= size ? out[i - size] : 0
      const up = y ? out[i - row] : 0
      const corner = y && x >= size ? out[i - row - size] : 0
      const [a, b, c] = [Math.abs(up - corner), Math.abs(left - corner), Math.abs(left + up - 2 * corner)]
      const paeth = a <= b && a <= c ? left : b <= c ? up : corner
      out[i] = raw[y * (row + 1) + 1 + x] + [0, left, up, (left + up) >> 1, paeth][filter]
    }
  }
  return { out, size }
}

/** Largest difference of one colour value, and how many pixels differ by more than `slight`. */
export function pixelDifference(a, b, slight = 0) {
  const [x, y] = [pixelsOf(a), pixelsOf(b)]
  if (x.size !== y.size || x.out.length !== y.out.length) return { pixels: Infinity, most: 255 }
  let pixels = 0
  let most = 0
  for (let i = 0; i < x.out.length; i += x.size) {
    let d = 0
    for (let c = 0; c < x.size; c++) d = Math.max(d, Math.abs(x.out[i + c] - y.out[i + c]))
    if (d > slight) pixels++
    if (d > most) most = d
  }
  return { pixels, most }
}

/** How many pixels both pictures paint: an alpha of `least` of 255 or more counts. */
export function paintedByBoth(a, b, least = 8) {
  const [x, y] = [pixelsOf(a), pixelsOf(b)]
  if (x.size !== 4 || y.size !== 4 || x.out.length !== y.out.length) throw new Error('Pictures of two sizes, or without transparency')
  let pixels = 0
  for (let i = 3; i < x.out.length; i += 4) if (x.out[i] >= least && y.out[i] >= least) pixels++
  return pixels
}

/** The rows and columns a picture paints, as [left, top, right, bottom]. `null` for an empty one. */
export function paintedBox(png, width = 1920, least = 8) {
  const { out, size } = pixelsOf(png)
  if (size !== 4) throw new Error('A picture without transparency')
  let box = null
  for (let i = 3; i < out.length; i += 4) {
    if (out[i] < least) continue
    const [px, py] = [((i - 3) / 4) % width, Math.floor((i - 3) / 4 / width)]
    box = box ? [Math.min(box[0], px), box[1], Math.max(box[2], px + 1), py + 1] : [px, py, px + 1, py + 1]
  }
  return box
}

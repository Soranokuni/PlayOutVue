// The numbers version 4 is held to, on the rig: Take, graphics, 1,000 files, 300 rows.
// Start the rig with -NoCheck first. Usage: node bench.mjs <cdp port> <rig root> <transcoder url>
// CPU, memory and start-up time come from scripts/measure.ps1.
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Amcp, Page, sleep, until } from './lib.mjs'

const [cdpPort, root, transcoder] = process.argv.slice(2)
const out = join(root, 'out')
mkdirSync(out, { recursive: true })
const stats = (list) => {
  const s = [...list].sort((a, b) => a - b)
  const at = (q) => Math.round(s[Math.min(s.length - 1, Math.floor(q * s.length))])
  return { n: s.length, min: at(0), median: at(0.5), max: at(1) }
}
const result = { takenAt: new Date().toISOString() }
const say = (name, value) => {
  result[name] = value
  console.log(name, JSON.stringify(value))
}

const engine = await Amcp.open()
const page = await until('the Aether window', 60, () => Page.open(cdpPort, (t) => t.url.includes('tauri.localhost')))
await until('Aether to start', 30, () => page.run(() => !!document.querySelector('#app')?.__vue_app__))
await page.run(() => {
  const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia
  window.__rig = (id) => pinia._s.get(id)
  // The longest time the window did not draw, while `work` runs and for a second after.
  window.__gap = async (work) => {
    let worst = 0
    let last = performance.now()
    let on = true
    const beat = (now) => {
      worst = Math.max(worst, now - last)
      last = now
      if (on) requestAnimationFrame(beat)
    }
    requestAnimationFrame(beat)
    const begin = performance.now()
    await work()
    const took = performance.now() - begin
    await new Promise((r) => setTimeout(r, 1000))
    on = false
    return { ms: Math.round(took), longest_freeze_ms: Math.round(worst) }
  }
})

const last = async () => (await engine.json('EVENTS 1-10 0')).last
async function onAirAfter(since, id) {
  return until(`row ${id} on air`, 20, async () =>
    (await engine.json(`EVENTS 1-10 ${since}`)).events.find((e) => e.kind === 'onair' && String(e.tag).startsWith(id)), 40)
}

// ---- A library of 1,000 files: the real clips under other names, behind a server of our own.
const real = await (await fetch(`${transcoder}/api/v2/assets`)).json()
const ready = real.filter((a) => a.status === 'ready')
const many = Array.from({ length: 1000 }, (_, i) => ({
  ...ready[i % ready.length],
  uuid: randomUUID(),
  playoutvue_id: randomUUID(),
  display_name: `Δοκιμή ${String(i + 1).padStart(4, '0')}`,
  virtual_folder: `/Φάκελος ${1 + (i % 20)}`,
}))
const server = createServer((request, response) => {
  const url = new URL(request.url, 'http://x')
  const json = (body, headers = {}) => response.writeHead(200, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body))
  if (url.pathname.endsWith('/assets')) {
    const offset = Number(url.searchParams.get('offset') ?? 0)
    const limit = Number(url.searchParams.get('limit') ?? 1000)
    return json(many.slice(offset, offset + limit), { 'x-total-count': many.length })
  }
  const one = many.find((asset) => url.pathname.endsWith(`/assets/${asset.uuid}`))
  if (one) return json(one)
  if (url.pathname.endsWith('/health')) return json({ status: 'ok' })
  if (url.pathname.endsWith('/folder-colors')) return json({})
  return response.writeHead(404).end('[]')
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))

try {
  await until('the library', 60, () => page.run(() => window.__rig('mediaLibrary').assets.some((a) => a.status === 'ready')))
  await page.run((url) => { window.__rig('settings').ingestorApiBaseUrl = url }, `http://127.0.0.1:${server.address().port}`)
  await sleep(1500)
  const refresh = () => page.run(() => window.__gap(async () => {
    const button = document.querySelector('[aria-label="Refresh from Ingestor"]')
    button.click()
    await new Promise((r) => setTimeout(r, 50))
    while (button.disabled || window.__rig('mediaLibrary').assets.length < 1000) await new Promise((r) => requestAnimationFrame(r))
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
  }))
  await until('the refresh button', 20, () => page.run(() => !document.querySelector('[aria-label="Refresh from Ingestor"]').disabled))
  say('library_1000_first', await refresh())
  await sleep(1500)
  say('library_1000_again', await refresh())
  say('library_1000_search', await page.run(() => window.__gap(async () => {
    const box = document.querySelector('input[placeholder*="Search assets"]')
    for (const text of ['Δ', 'Δοκ', 'Δοκιμή 09', '']) {
      box.value = text
      box.dispatchEvent(new Event('input', { bubbles: true }))
      await new Promise((r) => setTimeout(r, 250))
    }
  })))

  // ---- 300 rows
  say('rundown_300_add', await page.run(() => window.__gap(async () => {
    const rows = [...document.querySelectorAll('[data-asset-id]')]
    for (let i = 0; i < 300; i++) {
      rows[i % rows.length].dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
      if (i % 20 === 19) await new Promise((r) => requestAnimationFrame(r))
    }
    while (window.__rig('rundown').activeItems.length < 300) await new Promise((r) => requestAnimationFrame(r))
  })))
  const rows = await page.run(() => {
    const rundown = window.__rig('rundown')
    const ids = rundown.activeItems.map((i) => i.id)
    ids.forEach((id, n) => rundown.updateItem(id, { complianceRating: ['k', '8', '12', '16', '18'][n % 5], complianceDescriptors: n % 2 ? ['violence'] : [] }))
    return ids
  })
  say('rows', rows.length)
  say('rundown_300_scroll', await page.run((ids) => window.__gap(async () => {
    for (let n = 0; n < 60; n++) {
      document.querySelector(`[data-item-id="${ids[n * 5]}"]`)?.scrollIntoView({ block: 'center' })
      await new Promise((r) => requestAnimationFrame(r))
    }
  }), rows))
  const heap = async () => {
    await page.send('HeapProfiler.collectGarbage')
    return Math.round((await page.run(() => performance.memory.usedJSHeapSize)) / 1e6)
  }
  say('js_heap_mb', await heap())

  // ---- Take: from the click in the window to the moment the engine says it is on air.
  await until('PLAY', 30, () => page.run(() => { const b = document.querySelector('button.btn-play'); return b && !b.disabled }))
  const takes = []
  for (let n = 0; n < 11; n++) {
    const id = rows[n]
    await page.run((x) => document.querySelector(`[data-item-id="${x}"]`).scrollIntoView({ block: 'center' }), id)
    await sleep(300)
    const since = await last()
    const clicked = await page.run((x) => {
      const now = Date.now()
      document.querySelector(`[data-item-id="${x}"] .row-btn-play`).click()
      return now
    }, id)
    takes.push((await onAirAfter(since, id)).time - clicked)
    await sleep(1800)
  }
  say('take_first_ms', Math.round(takes[0]))
  say('take_click_to_air_ms', stats(takes.slice(1)))
  await page.run(() => document.querySelector('button.btn-stop').click())
  await sleep(1500)

  // ---- CG ADD to the badge on screen. A white square is put up in the same breath as the
  // command, both are recorded, and the frames between them are counted.
  const styling = JSON.parse(readFileSync(join(root, 'engine/template/playout/advisory_default_preset.json'), 'utf8'))
  const data = (rating) => JSON.stringify(JSON.stringify({
    rating, custom_text: `ΚΑΤΑΛΛΗΛΟ ΑΝΩ ΤΩΝ ${rating}`, warnings: ['violence'], show_explanation: true, show_station_logo: true,
    hold_time: 30, warning_hold_time: 30, show_tag: 'none', styling,
  }))
  async function wait(prepare, command) {
    await engine.send('CLEAR 1-40')
    await prepare()
    await sleep(1000)
    const file = join(root, 'out', 'bench-cg.mov').replaceAll('\\', '/')
    rmSync(file, { force: true })
    await engine.send(`ADD 1-700 FILE "${file}" -codec:v libx264 -preset:v ultrafast -crf:v 16 -codec:a pcm_s16le`)
    await sleep(700)
    await engine.send('MIXER 1-40 FILL 0.95 0.02 0.03 0.03')
    const mark = engine.send('PLAY 1-40 #FFFFFFFF')
    await engine.send(command)
    await mark
    await sleep(2000)
    await engine.send('REMOVE 1-700')
    await sleep(700)
    // Average brightness of a small area, frame by frame.
    const area = (crop) => [...execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', `crop=${crop},format=gray,scale=1:1:flags=area`, '-f', 'rawvideo', '-'])]
    const starts = (values) => values.findIndex((v) => Math.abs(v - values[0]) > 8)
    const square = starts(area('40:20:1834:26'))
    const badge = starts(area('54:54:1806:60'))
    if (square < 0 || badge < 0) throw new Error(`the ${square < 0 ? 'square' : 'badge'} was not found in the recording`)
    return (badge - square) * 40
  }
  const add = `CG 1-32 ADD 1 "playout/advisory" 1 ${data('16')}`
  const fresh = []
  const change = []
  for (let n = 0; n < 5; n++) {
    fresh.push(await wait(() => engine.send('CLEAR 1-32'), add))
    change.push(await wait(async () => {
      await engine.send('CLEAR 1-32')
      await engine.send(add)
      await sleep(2500)
    }, `CG 1-32 UPDATE 1 ${data('18')}`))
  }
  // One frame is 40 ms: that is how fine these two are.
  say('cg_add_to_visible_ms', stats(fresh))
  say('cg_update_to_visible_ms', stats(change))
  await engine.send('CLEAR 1-40')
  await engine.send('CLEAR 1-32')
} finally {
  server.close()
  writeFileSync(join(out, 'bench.json'), JSON.stringify(result, null, 2))
  page.close()
  engine.close()
}

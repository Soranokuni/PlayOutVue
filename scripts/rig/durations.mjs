// Does every clip hold exactly the frames its trim says, and does the window agree?
// Whole clips, trimmed clips and sub-clips, put in the rundown with a double click and with a real
// drag. The engine's own events are the judge; the window is read while the rundown plays.
// Started by rig.ps1 -Durations. Usage: node durations.mjs <cdp port> <transcoder url> <video mode> <output folder> <clip,clip,...>
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Amcp, Page, sleep, until } from './lib.mjs'

const [cdpPort, api, videoMode, outFolder, clipList] = process.argv.slice(2)
const clips = clipList.split(',')
mkdirSync(outFolder, { recursive: true })

// Channel frames per second. The engine counts an interlaced channel in frames, not fields.
const [, scan, rate] = /(\d+)$/.test(videoMode) ? videoMode.match(/([ip])(\d+)$/i) : []
const channelFps = { 2398: 24000 / 1001, 2997: 30000 / 1001, 5994: 60000 / 1001 }[rate] ?? Number(rate) / 100
const fps = scan.toLowerCase() === 'i' ? channelFps / 2 : channelFps

// In at 2 s, out at 7 s of 10. An out point read from the end of the file has happened before, so
// the out points here are chosen to be wrong when it does.
const TRIM = [2000, 7000]
const SUB = [1000, 4000]

const result = { startedAt: new Date().toISOString(), videoMode, checks: [], rows: [] }
/**
 * `known` names a fault that is already written down: it is shown, and does not fail the run, as
 * long as it is that very fault (`same`). Anything else that is wrong there still fails.
 * When it comes right the run says so, and the mark has to go.
 */
function check(name, ok, detail = '', known = '', same = false) {
  const status = ok ? (known ? 'mended' : 'ok') : known && same ? 'known' : 'FAIL'
  result.checks.push({ name, status, detail, known: known || undefined })
  const text = { mended: `mended, remove the mark "${known}"`, known: `KNOWN, ${known}` }[status]
  console.log(`${status === 'FAIL' ? 'FAIL ' : status === 'ok' ? 'ok   ' : '~    '} ${name}${detail ? `: ${detail}` : ''}${text ? `  (${text})` : ''}`)
}

const clock = (ms) => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`
const seconds = (text) => text.replace('-', '').split(':').map(Number).reduce((sum, n) => sum * 60 + n, 0)

const http = async (path, method = 'GET', body) => {
  const response = await fetch(`${api}${path}`, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) })
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`)
  return response.json()
}

const engine = await until('the engine', 30, () => Amcp.open())
// This build holds a clip started with PLAY one or two frames longer. Newer ones do not: there it is a fault.
const latePlay = (await engine.send('VERSION')).body.includes('6dee72e0')
const page = await until('the Aether window', 60, () => Page.open(cdpPort, (t) => t.url.includes('tauri.localhost')))
await until('Aether to start', 30, () => page.run(() => !!document.querySelector('#app')?.__vue_app__))
await page.run(() => {
  const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia
  window.__rig = (id) => pinia._s.get(id)
})

/** The real gesture: press on the library row, move over the rundown, let go at its end. */
async function drag(uuid) {
  const [from, to] = await page.run((id) => {
    const middle = (el) => { const r = el.getBoundingClientRect(); return { x: r.left + Math.min(r.width / 2, 120), y: r.top + r.height / 2 } }
    const row = document.querySelector(`[data-asset-id="${id}"]`)
    row.scrollIntoView({ block: 'center' })
    const list = document.querySelector('.rw-list')
    list.scrollTop = list.scrollHeight
    const last = list.querySelector('.rundown-end-drop-zone') ?? [...list.querySelectorAll('.rw-row')].at(-1)
    const end = middle(last)
    const box = list.getBoundingClientRect()
    return [middle(row), { x: end.x, y: Math.min(end.y, box.bottom - 4) }]
  }, uuid)
  const mouse = (type, point, buttons) => page.send('Input.dispatchMouseEvent', { type, ...point, button: type === 'mouseMoved' && !buttons ? 'none' : 'left', buttons, clickCount: 1 })
  await mouse('mouseMoved', from, 0)
  await mouse('mousePressed', from, 1)
  for (let i = 1; i <= 8; i++) {
    await mouse('mouseMoved', { x: from.x + ((to.x - from.x) * i) / 8, y: from.y + ((to.y - from.y) * i) / 8 }, 1)
    await sleep(30)
  }
  await sleep(150)
  await mouse('mouseReleased', to, 0)
}
const doubleClick = (uuid) => page.run((id) => document.querySelector(`[data-asset-id="${id}"]`)
  .dispatchEvent(new MouseEvent('dblclick', { bubbles: true })), uuid)

const rowsNow = () => page.run(() => window.__rig('rundown').activeItems.map((i) => {
  const row = document.querySelector(`[data-item-id="${i.id}"]`)
  return {
    id: i.id, uuid: i.uuid ?? i.playoutvueId, in: i.trim_in_ms ?? i.inPoint, out: i.trim_out_ms ?? i.outPoint, file: i.duration_ms,
    trim: row?.querySelector('.rw-inout')?.textContent.trim(), total: row?.querySelector('.rw-dur-value')?.textContent.trim(),
    warning: row?.querySelector('.rw-preflight-badge')?.title,
  }
}))

try {
  // ---- The clips: one left whole, one trimmed, and a sub-clip of the whole one.
  const all = await http('/api/v2/assets')
  const find = (name) => all.find((a) => a.display_name === name || a.display_name.startsWith(`${name}.`))
  const plan = []
  for (const clip of clips) {
    const whole = find(`${clip}-whole`)
    const cut = find(`${clip}-trim`)
    if (whole?.status !== 'ready' || cut?.status !== 'ready') throw new Error(`${clip} is not ready in the transcoder: ${whole?.status}, ${cut?.status}`)
    await http(`/api/assets/${cut.uuid}/trim`, 'PUT', { trim_in_ms: TRIM[0], trim_out_ms: TRIM[1] })
    const sub = find(`${clip}-sub`) ?? await http(`/api/assets/${whole.uuid}/subclip`, 'POST', { display_name: `${clip}-sub`, trim_in_ms: SUB[0], trim_out_ms: SUB[1] })
    const exact = Number.isInteger((whole.fps_num ?? 25) / (whole.fps_den ?? 1) / 25)
    const about = `${Math.round((100 * (whole.fps_num ?? 25)) / (whole.fps_den ?? 1)) / 100} fps in the library`
    console.log(`      ${clip}: ${about}, ${whole.duration_ms} ms`)
    plan.push(
      { name: `${clip}, whole`, uuid: whole.uuid, in: 0, out: whole.duration_ms, file: whole.duration_ms, exact },
      { name: `${clip}, trimmed`, uuid: cut.uuid, in: TRIM[0], out: TRIM[1], file: cut.duration_ms, exact },
      { name: `${clip}, sub-clip`, uuid: sub.uuid, in: SUB[0], out: SUB[1], file: whole.duration_ms, exact },
    )
  }
  const refresh = async () => {
    await until('the refresh button', 30, () => page.run(() => !document.querySelector('[aria-label="Refresh from Ingestor"]').disabled))
    await page.run(() => document.querySelector('[aria-label="Refresh from Ingestor"]').click())
    await sleep(300)
    await until('the library to be read', 30, () => page.run(() => !document.querySelector('[aria-label="Refresh from Ingestor"]').disabled))
  }
  await refresh()
  await until('the trims to reach the library', 30, () => page.run((want) => {
    const assets = window.__rig('mediaLibrary').assets
    return want.every((w) => assets.some((a) => a.uuid === w.uuid && (a.trim_in_ms || 0) === w.in && (!a.trim_out_ms || a.trim_out_ms === w.out)) && document.querySelector(`[data-asset-id="${w.uuid}"]`))
  }, plan))

  // ---- Into the rundown, both ways. Each row is read the moment it lands.
  // Dragged rows go first, so that they are on air and in the engine's queue before the library is read again.
  const rows = []
  await page.run(() => { window.__assets = window.__rig('mediaLibrary').assets; return null })
  // One more at the end, so that the last clip that counts also ends in a cut and not in a stop.
  const tail = { ...plan[0], name: `${plan[0].name}, tail` }
  for (const way of ['drag', 'double click', 'tail']) {
    for (const item of way === 'tail' ? [tail] : plan) {
      const count = (await rowsNow()).length
      if (way === 'drag') await drag(item.uuid)
      else await doubleClick(item.uuid)
      const now = await until(`${item.name} in the rundown by ${way}`, 5, async () => {
        const list = await rowsNow()
        return list.length === count + 1 ? list : null
      }, 50)
      const before = new Set(rows.map((r) => r.id))
      const landed = now.findIndex((r) => !before.has(r.id))
      if (landed !== now.length - 1) throw new Error(`${item.name} landed at row ${landed + 1} of ${now.length}, not at the end`)
      const row = { ...item, ...{ id: now[landed].id }, way }
      const got = now[landed]
      check(`${way}, ${item.name}: enters with the right trim`, got.in === item.in && got.out === item.out, `${got.in}-${got.out} ms, right is ${item.in}-${item.out}`)
      rows.push(row)
    }
  }

  const landed = await rowsNow()
  rows.forEach((row, n) => {
    const label = `row ${n + 1}, ${row.name} (${row.way})`
    const got = landed[n]
    const whole = row.in === 0
    const want = whole ? 'FULL' : `${clock(row.in)}→${clock(row.out)}`
    check(`${label}: TRIM column`, got.trim === want, `"${got.trim}", right is "${want}"`)
    check(`${label}: length in the row`, seconds(got.total) === Math.floor((row.out - row.in) / 1000), `${got.total}, right is ${(row.out - row.in) / 1000} s`)
  })
  const sum = rows.reduce((ms, r) => ms + r.out - r.in, 0)
  const total = await page.run(() => document.querySelector('.pl-total').textContent.trim())
  const shown = [...total.matchAll(/(\d+)([hms])/g)].reduce((s, [, n, unit]) => s + n * { h: 3600, m: 60, s: 1 }[unit], 0)
  check('total of the rundown', Math.abs(shown - sum / 1000) < 1.01, `${total}, right is ${sum / 1000} s`)

  // ---- On air, start to end, with nobody touching it.
  // PLAY starts at the selected row, and that is the last one that went in.
  await page.run((id) => document.querySelector(`.rw-row[data-item-id="${id}"]`).click(), rows[0].id)
  await until('PLAY to be enabled', 60, () => page.run(() => { const b = document.querySelector('button.btn-play'); return !!b && !b.disabled }))
  await page.run(() => {
    window.__samples = []
    window.__sampler = setInterval(() => {
      const row = document.querySelector('.rw-row.playing')
      const [elapsed, whole] = (row?.querySelector('.rw-dur-sub')?.textContent ?? '').split(' / ')
      window.__samples.push({ at: Date.now(), id: row?.dataset.itemId, counter: document.querySelector('.timecode')?.textContent.trim(), elapsed, whole, countdown: row?.querySelector('.rw-countdown')?.textContent.trim() })
    }, 100)
  })
  let seen = (await engine.json('EVENTS 1-10 0')).last
  const events = []
  const warnings = new Map()
  await page.run(() => document.querySelector('button.btn-play').click())
  const rowOf = (tag) => rows.findIndex((r) => String(tag).split(':')[0] === r.id)
  await until('the first row on air', 10, async () => {
    const more = (await engine.json(`EVENTS 1-10 ${seen}`)).events
    if (more.length) seen = more.at(-1).seq
    events.push(...more)
    return events.some((e) => e.kind === 'onair' && rowOf(e.tag) === 0)
  }, 50)
  // The library is read every 30 s too: then the rows above were already put right, and this run says less.
  console.log(`      the library was ${await page.run(() => window.__assets === window.__rig('mediaLibrary').assets) ? 'not read' : 'READ'} between the first row and PLAY`)

  // ---- And they stay right when the library is read again, with the list on air.
  await refresh()
  const settled = await rowsNow()
  rows.forEach((row, n) => check(`row ${n + 1}, ${row.name} (${row.way}): trim after the library is read`,
    settled[n].in === row.in && settled[n].out === row.out, `${settled[n].in}-${settled[n].out} ms`))
  await until('the rundown to end', sum / 1000 + 45, async () => {
    const more = (await engine.json(`EVENTS 1-10 ${seen}`)).events
    if (more.length) seen = more.at(-1).seq
    events.push(...more)
    for (const row of await rowsNow()) if (row.warning) warnings.set(row.id, row.warning)
    return events.some((e) => e.kind === 'onair' && rowOf(e.tag) === rows.length - 1)
  }, 1000)
  const samples = await page.run(() => (clearInterval(window.__sampler), window.__samples))
  result.events = events
  result.samples = samples

  const starts = events.filter((e) => e.kind === 'onair' && rowOf(e.tag) >= 0)
  check('every row went on air once, in order', starts.length === rows.length && starts.every((e, n) => rowOf(e.tag) === n), starts.map((e) => rowOf(e.tag) + 1).join(' '))
  const bad = events.filter((e) => ['stalled', 'actionfailed'].includes(e.kind) || /fallback/.test(String(e.tag)))
  check('no stall and no filler', !bad.length, bad.map((e) => `${e.kind} ${e.tag}`).join(', '))

  // Every clip here is good and plays, so any "will fail" on a row is a false alarm.
  const warned = (sub) => rows.filter((r) => r.name.endsWith('sub-clip') === sub && warnings.has(r.id)).map((r) => `${r.name}: ${warnings.get(r.id)}`)
  check('no "will fail" on whole and trimmed clips', !warned(false).length, warned(false)[0])
  check('no "will fail" on sub-clips', !warned(true).length, warned(true).length ? `${warned(true).length} rows, first ${warned(true)[0]}` : '')

  rows.slice(0, -1).forEach((row, n) => {
    const label = `row ${n + 1}, ${row.name} (${row.way})`
    const start = starts.find((e) => rowOf(e.tag) === n)
    const end = starts.find((e) => rowOf(e.tag) === n + 1)
    if (!start || !end) return check(`${label}: frames on air`, false, 'not seen on air')
    const frames = end.frame - start.frame
    const want = ((row.out - row.in) * fps) / 1000
    // When the length falls between two frames, one frame either way is the best there is.
    // Only the first row starts with PLAY, and only extra frames are known. A missing one always fails.
    const extra = frames - want
    check(`${label}: frames on air`, Math.abs(extra) <= (row.exact && Number.isInteger(want) ? 0.001 : 1), `${frames}, right is ${Math.round(want * 100) / 100}`,
      latePlay && n === 0 && extra > 0 ? 'the engine of 6dee72e0 holds a clip started with PLAY longer; mended in newer ones' : '', extra > 0 && extra <= 2)
    result.rows.push({ ...row, frames, want })

    // Half a second is left out at each cut, where the window is allowed to catch up.
    const own = samples.filter((s) => s.at > start.time + 500 && s.at < end.time - 500)
    const length = (row.out - row.in) / 1000
    const wrong = own.filter((s) => {
      if (s.id !== row.id || !s.countdown || !s.elapsed) return true
      const played = (s.at - start.time) / 1000
      const [elapsed, counter, left, whole] = [s.elapsed, s.counter.split(/[:;.]/).slice(0, 3).join(':'), s.countdown, s.whole].map(seconds)
      // Said as what is right, so that a text that is no number is wrong.
      return !(Math.abs(elapsed - played) <= 1.3 && Math.abs(counter - elapsed) <= 1 && Math.abs(left + elapsed - length) <= 1.01 && Math.abs(whole - length) <= 1)
    })
    check(`${label}: counter, countdown and length in the window`, own.length > 5 && !wrong.length, wrong.length ? `${wrong.length} of ${own.length} readings, first ${JSON.stringify(wrong[0])}` : `${own.length} readings`)
  })

  // Frames against the wall clock: a frame the channel lost would show as time without a frame.
  if (starts.length > 1) {
    const [a, b] = [starts[0], starts.at(-1)]
    const missing = ((b.time - a.time) * fps) / 1000 - (b.frame - a.frame)
    check('no frame lost by the channel', Math.abs(missing) < 3, `${b.frame - a.frame} frames in ${((b.time - a.time) / 1000).toFixed(2)} s, difference ${missing.toFixed(1)}`)
  }
} catch (error) {
  check('run', false, error.message)
} finally {
  await page.run(() => { clearInterval(window.__sampler); document.querySelector('button.btn-stop')?.click() }).catch(() => {})
  const count = (status) => result.checks.filter((c) => c.status === status).length
  result.ok = !count('FAIL')
  writeFileSync(join(outFolder, 'durations.json'), JSON.stringify(result, null, 2))
  console.log(`${count('ok')} ok, ${count('known')} known, ${count('mended')} mended, ${count('FAIL')} failed`)
  page.close()
  engine.close()
}
console.log(result.ok ? 'RIG OK' : 'RIG FAILED')
process.exit(result.ok ? 0 : 1)

// Plays a short rundown through the real Aether window and saves what the engine shows.
// Started by rig.ps1. Usage: node smoke.mjs <cdp port> <engine media folder> <output folder> <Aether pid>
import { execFileSync } from 'node:child_process'
import { mkdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Amcp, Page, sleep, until } from './lib.mjs'

const [cdpPort, mediaFolder, outFolder, aetherPid] = process.argv.slice(2)
mkdirSync(outFolder, { recursive: true })
const result = { startedAt: new Date().toISOString(), checks: [], frames: [] }
const check = (name, ok, detail = '') => {
  result.checks.push({ name, ok: Boolean(ok), detail })
  console.log(`${ok ? 'ok   ' : 'FAIL '} ${name}${detail ? `: ${detail}` : ''}`)
}

const engine = await until('the engine', 30, () => Amcp.open())
const page = await until('the Aether window', 60, () => Page.open(cdpPort, (t) => t.url.includes('tauri.localhost')))
await until('Aether to start', 30, () => page.run(() => !!document.querySelector('#app')?.__vue_app__))
await page.run(() => {
  const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia
  window.__rig = (id) => pinia._s.get(id)
})
const events = async (since = 0) => (await engine.json(`EVENTS 1-10 ${since}`)).events
const onAir = async () => (await engine.json('QUEUE 1-10 INFO')).foreground?.tag ?? null

/** The composed picture of channel 1, as it leaves the engine. */
async function grab(name) {
  const temp = `rig_${name}`
  const file = join(mediaFolder, `${temp}.png`)
  await engine.send(`ADD 1 IMAGE "${temp}"`)
  let size = -1
  await until(`frame ${name}`, 10, () => {
    const now = statSync(file).size
    const done = now > 0 && now === size
    size = now
    return done
  })
  const kept = join(outFolder, `${name}.png`)
  renameSync(file, kept)
  // Average brightness: a black or empty picture must not pass for a frame.
  const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', kept, '-vf', 'scale=1:1,format=gray', '-f', 'rawvideo', '-'])
  result.frames.push({ name, luma: raw[0] })
  return raw[0]
}

try {
  const assets = await until('two ready clips in the library', 120, () =>
    page.run(() => {
      const ready = window.__rig('mediaLibrary').assets.filter((a) => a.status === 'ready' && a.display_name.startsWith('rig-clip-'))
      return ready.length >= 2 ? ready.map((a) => ({ uuid: a.uuid, name: a.display_name })) : null
    }))
  check('library lists the clips from the transcoder', true, `${assets.length}`)

  // Rows go in the way an operator adds them: a double click in the library.
  await until('library rows on screen', 20, () => page.run((uuid) => !!document.querySelector(`[data-asset-id="${uuid}"]`), assets[0].uuid))
  for (const asset of assets.slice(0, 3)) {
    await page.run((uuid) => document.querySelector(`[data-asset-id="${uuid}"]`)
      .dispatchEvent(new MouseEvent('dblclick', { bubbles: true })), asset.uuid)
  }
  const rows = await until('rows in the rundown', 10, () => page.run((n) => {
    const items = window.__rig('rundown').activeItems
    return items.length >= n ? items.map((i) => i.id) : null
  }, Math.min(3, assets.length)))
  await page.run((ids) => {
    const rundown = window.__rig('rundown')
    rundown.updateItem(ids[0], { complianceRating: '16', complianceDescriptors: ['violence'] })
    rundown.updateItem(ids[1], { complianceRating: 'k', complianceDescriptors: [] })
  }, rows)

  const play = 'button.btn-play'
  await until('PLAY to be enabled', 60, () => page.run((s) => {
    const button = document.querySelector(s)
    return !!button && !button.disabled
  }, play))
  const before = (await engine.json('EVENTS 1-10 0')).last
  const clicked = Date.now()
  await page.run((s) => document.querySelector(s).click(), play)
  const first = await until('the first clip on air', 20, async () =>
    (await events(before)).find((e) => e.kind === 'onair' && String(e.tag).startsWith(rows[0])), 50)
  check('PLAY puts the first row on air', true, `${first.time - clicked} ms from the click`)
  result.playMs = first.time - clicked

  await sleep(3000)
  check('picture with rating badge and explanation', (await grab('1-badge-and-explanation')) > 8)
  const queued = (await engine.json('QUEUE 1-10 INFO')).waiting.map((w) => w.tag)
  check('the next row waits in the engine', queued.some((t) => String(t).startsWith(rows[1])), queued.join(', '))

  await page.run((id) => document.querySelector(`[data-item-id="${id}"] .row-btn-play`).click(), rows[1])
  await until('the second row on air', 20, async () => String(await onAir()).startsWith(rows[1]), 50)
  check('a take from the row changes the clip', true)
  await sleep(3000)
  check('picture of the second row', (await grab('2-second-row')) > 8)

  await page.run(() => document.querySelector('button.btn-stop').click())
  await sleep(2000)
  const after = await onAir()
  check('STOP takes the rows off air', !rows.some((id) => String(after).startsWith(id)), String(after))
  await grab('3-after-stop')

  // Parts that nobody opened cost nothing: the only port is the one the window plays previews from.
  const ports = execFileSync('powershell', ['-NoProfile', '-Command',
    `(Get-NetTCPConnection -State Listen -OwningProcess ${Number(aetherPid)} -ErrorAction SilentlyContinue).LocalPort`])
    .toString().split(/\s+/).filter(Boolean).map(Number)
  check('Aether opens no port for a part that is not in use', ports.length === 1 && ![6258, 6259].includes(ports[0]), ports.join(', '))
} catch (error) {
  check('run', false, error.message)
} finally {
  result.ok = result.checks.every((c) => c.ok)
  writeFileSync(join(outFolder, 'result.json'), JSON.stringify(result, null, 2))
  page.close()
  engine.close()
}
console.log(result.ok ? 'RIG OK' : 'RIG FAILED')
process.exit(result.ok ? 0 : 1)

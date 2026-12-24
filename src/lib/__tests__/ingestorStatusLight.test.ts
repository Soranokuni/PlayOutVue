import { readFileSync } from 'node:fs'
import { createPinia, setActivePinia } from 'pinia'
import { createSSRApp } from 'vue'
import { renderToString } from 'vue/server-renderer'
import { expect, it } from 'vitest'
import IngestorStatusLight from '@/components/IngestorStatusLight.vue'
import { useIngestorStatusStore } from '@/stores/ingestorStatus'

async function light(online: boolean, rejected: boolean, version: string | null) {
  const pinia = createPinia()
  setActivePinia(pinia)
  const status = useIngestorStatusStore()
  status.setOnline(online, 1)
  status.setAuthRejected(rejected)
  status.setTranscoderVersion(version)
  const html = await renderToString(createSSRApp(IngestorStatusLight).use(pinia))
  const span = /<span class="([^"]*)"/.exec(html)![1]!
  return span.split(' ').filter((name) => name !== 'status-dot').join(' ')
}

it('says online, rejected or offline whatever the version is', async () => {
  expect(await light(true, false, null)).toBe('online')
  expect(await light(true, false, '1.0.0')).toBe('online other-version')
  expect(await light(true, true, '1.0.0')).toBe('auth-rejected')
  expect(await light(false, false, '1.0.0')).toBe('offline')
})

it('marks another version on the ring, never on the dot', () => {
  const source = readFileSync(new URL('../../components/IngestorStatusLight.vue', import.meta.url), 'utf8')
  expect(source).toContain('.status-dot.other-version::after {')
  expect(source).not.toContain('.status-dot.other-version {')
})

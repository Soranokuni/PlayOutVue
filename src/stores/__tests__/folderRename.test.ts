import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const invoke = vi.hoisted(() => vi.fn(async (_cmd: string, _args?: any): Promise<unknown> => null))
const message = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock('@tauri-apps/api/core', () => ({ invoke }))
vi.mock('@tauri-apps/plugin-dialog', () => ({ ask: vi.fn(), message, open: vi.fn(), save: vi.fn() }))

import { clearToasts, toasts } from '../../lib/toasts'
import { useMediaLibraryStore } from '../mediaLibrary'

const uuid = (n: number) => `${n}1111111-1111-4111-8111-111111111111`
const asset = (n: number, virtual_folder: string) => ({
  uuid: uuid(n), current_path: `D:/media/${n}.mp4`, display_name: String(n), virtual_folder, duration_ms: 10_000, status: 'ready',
}) as any
const served = [asset(1, '/News'), asset(2, '/News/Sport'), asset(3, '/Newsroom')]
const folders = () => useMediaLibraryStore().assets.map((a) => a.virtual_folder)

describe('renaming a folder of the library', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    invoke.mockReset()
    invoke.mockResolvedValue(null)
    message.mockClear()
    clearToasts()
    useMediaLibraryStore().setAssets(served)
  })

  it('tells the transcoder, for the folder and what is under it', async () => {
    await useMediaLibraryStore().renameTransientFolder('/News', 'Bulletin')
    const sent = invoke.mock.calls.filter(([cmd]) => cmd === 'move_ingestor_asset').map(([, args]) => [args.uuid, args.virtual_folder])
    expect(sent).toEqual([[uuid(1), '/Bulletin'], [uuid(2), '/Bulletin/Sport']])
    expect(folders()).toEqual(['/Bulletin', '/Bulletin/Sport', '/Newsroom'])
  })

  it('keeps the new name when a read that started earlier arrives', async () => {
    await useMediaLibraryStore().renameTransientFolder('/News', 'Bulletin')
    useMediaLibraryStore().setAssets(served)
    expect(folders()).toEqual(['/Bulletin', '/Bulletin/Sport', '/Newsroom'])
  })

  it('refuses a name that another folder has', async () => {
    await useMediaLibraryStore().renameTransientFolder('/News', 'Newsroom')
    expect(message).toHaveBeenCalled()
    expect(folders()).toEqual(['/News', '/News/Sport', '/Newsroom'])
  })

  it('takes the colours along for everybody', async () => {
    useMediaLibraryStore().folderColors = { '/News': 'red', '/News/Sport': 'blue', '/Newsroom': 'green' }
    await useMediaLibraryStore().renameTransientFolder('/News', 'Bulletin')
    expect(useMediaLibraryStore().folderColors).toEqual({ '/Bulletin': 'red', '/Bulletin/Sport': 'blue', '/Newsroom': 'green' })
    const sent = invoke.mock.calls.filter(([cmd]) => cmd === 'set_ingestor_folder_color').map(([, args]) => [args.virtualFolder, args.color])
    expect(sent).toEqual([['/Bulletin', 'red'], ['/Bulletin/Sport', 'blue']])
  })

  it('shows the folder of the transcoder again when it refused the new one', async () => {
    invoke.mockRejectedValue(new Error('error sending request for url'))
    await useMediaLibraryStore().renameTransientFolder('/News', 'Bulletin')
    useMediaLibraryStore().setAssets(served)
    expect(folders()).toEqual(['/News', '/News/Sport', '/Newsroom'])
  })

  it('says so when the transcoder refuses', async () => {
    invoke.mockRejectedValue(new Error('error sending request for url'))
    await useMediaLibraryStore().renameTransientFolder('/News', 'Bulletin')
    expect(toasts.value).toHaveLength(1)
    expect(toasts.value[0]).toMatchObject({ tone: 'error', message: expect.stringContaining('2 of 2') })
  })
})

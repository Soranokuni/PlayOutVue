// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';

const dialog = vi.hoisted(() => ({
  ask: vi.fn(async (_text: string, _options?: unknown) => true), message: vi.fn(), open: vi.fn(), save: vi.fn()
}));
vi.mock('@tauri-apps/plugin-dialog', () => dialog);
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null) }));

const playing = await vi.hoisted(async () => (await import('vue')).ref(false));
vi.mock('../../services/playout', async (original) => ({
  ...(await original<typeof import('../../services/playout')>()), isPlayoutPlaying: playing
}));

import MediaLibrary from '../MediaLibrary.vue';
import RundownList from '../RundownList.vue';
import { usePlaylistFile } from '../../composables/usePlaylistFile';
import { clearToasts, toasts } from '../../lib/toasts';
import { useMediaLibraryStore } from '../../stores/mediaLibrary';
import { useRundownStore } from '../../stores/rundown';

/** The lock promises that nothing edits the list by accident. Three ways did. */
const clip = { filename: 'a', type: 'video', path: 'D:/media/a.mp4', duration: 10 } as never;
const libraryStubs = { ContextMenu: true, FolderPickerModal: true, TrimPanel: true, RecycleBinModal: true };
const listStubs = { ContextMenu: true, LiveEntryDialog: true, TrimPanel: true, RundownRow: true };

describe('the rundown lock', () => {
  let store: ReturnType<typeof useRundownStore>;

  beforeEach(() => {
    setActivePinia(createPinia());
    document.body.innerHTML = '';
    clearToasts();
    dialog.ask.mockClear();
    store = useRundownStore();
    store.addItem(clip);
  });
  afterEach(() => { playing.value = false; });

  it('holds against a double click in the library, and says so', async () => {
    useMediaLibraryStore().setAssets([{
      uuid: '11111111-1111-4111-8111-111111111111', current_path: 'D:/media/b.mp4', display_name: 'b',
      virtual_folder: '/', duration_ms: 10_000, trim_in_ms: 0, trim_out_ms: 10_000, rating: '', tp: 'None', status: 'ready'
    }]);
    const wrapper = mount(MediaLibrary, { global: { stubs: libraryStubs } });
    await flushPromises();
    const row = wrapper.get('[data-asset-id]');

    store.isRundownLocked = true;
    await row.trigger('dblclick');
    expect(store.activeItems).toHaveLength(1);
    expect(toasts.value.at(-1)?.message).toContain('locked');

    store.isRundownLocked = false;
    await row.trigger('dblclick');
    expect(store.activeItems).toHaveLength(2);
    wrapper.unmount();
  });

  it('holds against Clear all, also when it is set while the question is open', async () => {
    const { clearRundown } = usePlaylistFile();
    store.isRundownLocked = true;
    await clearRundown();
    expect(dialog.ask).not.toHaveBeenCalled();
    expect(store.activeItems).toHaveLength(1);

    store.isRundownLocked = false;
    dialog.ask.mockImplementationOnce(async () => { store.isRundownLocked = true; return true; });
    await clearRundown();
    expect(store.activeItems).toHaveLength(1);

    store.isRundownLocked = false;
    await clearRundown();
    expect(store.activeItems).toHaveLength(0);
  });

  it('holds against Delete playlist and closing an empty tab', async () => {
    store.createPlaylist('Second');
    const wrapper = mount(RundownList, { global: { stubs: listStubs } });
    store.isRundownLocked = true;
    await flushPromises();
    expect(wrapper.get('[data-testid="rundown-delete-playlist"]').attributes('disabled')).toBeDefined();
    await wrapper.get('.playlist-tab-close').trigger('click');
    expect(store.playlists).toHaveLength(2);

    store.isRundownLocked = false;
    await flushPromises();
    expect(wrapper.get('[data-testid="rundown-delete-playlist"]').attributes('disabled')).toBeUndefined();
    await wrapper.get('.playlist-tab-close').trigger('click');
    expect(store.playlists).toHaveLength(1);
    wrapper.unmount();
  });

  it('says that the list is on air before it clears it', async () => {
    store.setPlaylistOnAir(store.activePlaylistId, 0);
    playing.value = true;
    dialog.ask.mockResolvedValueOnce(false);
    await usePlaylistFile().clearRundown();
    expect(dialog.ask.mock.calls[0]![0]).toContain('ON AIR');
    expect(store.activeItems).toHaveLength(1);
  });
});

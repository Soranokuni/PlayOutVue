// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';

const invoke = vi.hoisted(() => vi.fn(async (_cmd: string, _args?: unknown): Promise<unknown> => null));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ ask: vi.fn(), message: vi.fn(), open: vi.fn(), save: vi.fn() }));

import MediaInspector from '../MediaInspector.vue';
import { clearToasts, toasts } from '../../lib/toasts';
import { useMediaLibraryStore } from '../../stores/mediaLibrary';

/** What the operator changes has to reach the transcoder, or say that it did not. */
const uuid = '11111111-1111-4111-8111-111111111111';
const asset = {
  uuid, current_path: 'D:/media/a.mp4', display_name: 'a', virtual_folder: '/', duration_ms: 10_000,
  trim_in_ms: 0, trim_out_ms: 10_000, rating: '', tp: 'None', status: 'ready'
};
const refuse = (cmd: string) => invoke.mockImplementation(async (name) => {
  if (name === cmd) throw new Error('error sending request for url');
  return null;
});

describe('changes that go to the transcoder', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    invoke.mockReset();
    invoke.mockResolvedValue(null);
    clearToasts();
    useMediaLibraryStore().setAssets([asset]);
  });

  it('sends a change of content type on its own', async () => {
    await useMediaLibraryStore().updateAssetMetadata(uuid, { content_type: 'movie' });
    const sent = invoke.mock.calls.filter(([cmd]) => cmd === 'update_ingestor_rating');
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent[0]![1])).toContain('NONE|NONE|MOVIE');
  });

  it('says so when the library change is refused', async () => {
    refuse('update_ingestor_rating');
    await useMediaLibraryStore().updateAssetMetadata(uuid, { complianceRating: '12' });
    expect(toasts.value.at(-1)).toMatchObject({ tone: 'error' });
  });

  it('says so when the inspector cannot push a trim', async () => {
    const wrapper = mount(MediaInspector, {
      props: { isOpen: true, targetItem: { ...asset, id: uuid } },
      global: { stubs: { ComplianceModule: true, teleport: true } }
    });
    await flushPromises();
    refuse('update_ingestor_trim');
    const push = wrapper.findAll('button').find((b) => b.text().includes('Push trim points'));
    expect(push).toBeDefined();
    await push!.trigger('click');
    await flushPromises();
    expect(toasts.value.at(-1)).toMatchObject({ tone: 'error' });
    wrapper.unmount();
  });
});

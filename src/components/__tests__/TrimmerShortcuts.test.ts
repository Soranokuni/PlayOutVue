// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';

const invoke = vi.hoisted(() => vi.fn(async (cmd: string, _args?: unknown): Promise<unknown> =>
  cmd === 'get_media_url' ? 'http://127.0.0.1:1/a.mp4' : cmd === 'verify_paths_exist' ? { 'D:/media/a.mp4': true } : null));
vi.mock('@tauri-apps/api/core', () => ({ invoke, convertFileSrc: (p: string) => p }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ ask: vi.fn(), message: vi.fn(), open: vi.fn(), save: vi.fn() }));

import TrimPanel from '../TrimPanel.vue';
import {
  activeTrimmerContext, classifyActiveScope, resetShortcutsMountedStateForTesting, useOperatorShortcuts
} from '../../composables/useOperatorShortcuts';
import { useRundownStore } from '../../stores/rundown';

/**
 * The registry had nine trimmer commands and nothing ever told it that a trim
 * panel was open, so none of them could run. With focus on the panel's own
 * frame the keys even reached the rundown behind it.
 */
const uuid = '11111111-1111-4111-8111-111111111111';
const libraryItem = {
  id: uuid, uuid, path: 'D:/media/a.mp4', filename: 'a', type: 'video',
  duration: 5, duration_ms: 10_000, inPoint: 2_000, outPoint: 7_000
};

let wrapper: VueWrapper;
let keys: ReturnType<typeof useOperatorShortcuts>;

const press = async (key: string, extra: KeyboardEventInit = {}) => {
  const target = document.activeElement ?? document.body;
  target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...extra }));
  await flushPromises();
};

describe('trimmer shortcuts', () => {
  beforeEach(async () => {
    setActivePinia(createPinia());
    invoke.mockClear();
    resetShortcutsMountedStateForTesting();
    keys = useOperatorShortcuts();
    keys.mountShortcuts();
    wrapper = mount(TrimPanel, {
      attachTo: document.body,
      props: { isOpen: true, libraryItem },
      global: { stubs: { TrimWaveform: true } }
    });
    await flushPromises();
  });

  afterEach(() => {
    wrapper.unmount();
    keys.unmountShortcuts();
    document.body.innerHTML = '';
  });

  it('owns the keys while it is open, wherever focus is', async () => {
    const store = useRundownStore();
    store.addItem({ name: 'behind', type: 'video', path: 'D:/media/b.mp4', duration: 10 } as never);
    store.selectItem(store.activeItems[0]!.id);

    expect(document.activeElement).toBe(wrapper.element);
    expect(classifyActiveScope()).toBe('trimmer');
    await press('Delete');
    expect(store.activeItems).toHaveLength(1);

    (document.activeElement as HTMLElement).blur();
    expect(classifyActiveScope()).toBe('trimmer');
    await press('Delete');
    expect(store.activeItems).toHaveLength(1);
  });

  it('clears IN and OUT with Shift+I and Shift+O', async () => {
    expect(activeTrimmerContext.value).toMatchObject({ inMs: 2_000, outMs: 7_000, isDirty: false });
    await press('I', { shiftKey: true });
    expect(activeTrimmerContext.value).toMatchObject({ inMs: 0, outMs: 7_000, isDirty: true });
    await press('O', { shiftKey: true });
    expect(activeTrimmerContext.value).toMatchObject({ inMs: 0, outMs: 10_000 });
  });

  it('saves with Ctrl+Enter, once there is something to save', async () => {
    const saves = () => invoke.mock.calls.filter(([cmd]) => cmd === 'update_ingestor_trim');
    await press('Enter', { ctrlKey: true });
    expect(saves()).toHaveLength(0);

    await press('I', { shiftKey: true });
    await press('Enter', { ctrlKey: true });
    expect(saves()).toHaveLength(1);
    expect(saves()[0]![1]).toMatchObject({ uuid, trim_in_ms: 0, trim_out_ms: 7_000 });
  });

  it('acts once on a key that both the registry and the panel know', async () => {
    const before = activeTrimmerContext.value!.playheadMs;
    await press('.');
    expect(activeTrimmerContext.value!.playheadMs - before).toBe(40);
  });

  it('closes on Escape and gives the keys back', async () => {
    await press('Escape');
    expect(wrapper.emitted('close')).toHaveLength(1);
    await wrapper.setProps({ isOpen: false });
    expect(activeTrimmerContext.value).toBeNull();
    expect(classifyActiveScope()).toBe('rundown');
  });

  it('closes on Escape also when nothing in it has focus', async () => {
    (document.activeElement as HTMLElement | null)?.blur();
    expect(document.activeElement).toBe(document.body);
    await press('Escape');
    expect(wrapper.emitted('close')).toHaveLength(1);
  });
});

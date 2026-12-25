// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import RundownList from '../../RundownList.vue';
import { useSettingsStore } from '../../../stores/settings';

const chunk = vi.hoisted(() => ({ requests: 0 }));
vi.mock('../GraphicsBar.vue', () => {
  chunk.requests += 1;
  return { __esModule: true, default: { name: 'GraphicsBar', render: () => null } };
});
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn().mockResolvedValue(null) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn().mockResolvedValue(() => {}) }));

const stubs = { ContextMenu: true, LiveEntryDialog: true, RundownRow: true };

describe('the graphics bar, closed', () => {
  beforeEach(() => {
    localStorage.clear();
    setActivePinia(createPinia());
  });
  afterEach(() => vi.clearAllMocks());

  it('is how it starts, and then nothing of it is loaded, read or heard', async () => {
    const wrapper = mount(RundownList, { global: { stubs } });
    await flushPromises();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(useSettingsStore().graphicsBarView).toBe('closed');
    expect(chunk.requests).toBe(0);
    const asked = [...vi.mocked(invoke).mock.calls, ...vi.mocked(listen).mock.calls].map(([name]) => name);
    expect(asked.filter((name) => /^(bank_|graphics)/.test(name))).toEqual([]);

    // The button beside Ticker is what loads it, and what takes it away.
    const button = wrapper.get('.rw-graphics-toggle-btn');
    expect(wrapper.find('.rw-ticker-toggle-btn + .rw-graphics-toggle-btn').exists()).toBe(true);
    expect(button.text()).toBe('Γραφικά');
    await button.trigger('click');
    await vi.waitFor(() => expect(chunk.requests).toBe(1));
    await flushPromises();
    expect(wrapper.findComponent({ name: 'GraphicsBar' }).exists()).toBe(true);
    expect(useSettingsStore().graphicsBarView).toBe('pictures');
    await button.trigger('click');
    expect(wrapper.findComponent({ name: 'GraphicsBar' }).exists()).toBe(false);
    wrapper.unmount();
  });
});

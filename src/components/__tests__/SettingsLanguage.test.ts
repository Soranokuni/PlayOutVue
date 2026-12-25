// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import { invoke } from '@tauri-apps/api/core';
import SettingsModal from '../SettingsModal.vue';
import { useSettingsStore } from '../../stores/settings';

vi.mock('@tauri-apps/plugin-dialog', () => ({ ask: vi.fn(), message: vi.fn(), open: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn().mockResolvedValue(() => {}) }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn().mockResolvedValue(null) }));

const button = (text: string) => [...document.body.querySelectorAll('button')].find((b) => b.textContent?.trim() === text)!;

describe('Settings, Appearance: language and graphics bar', () => {
  beforeEach(() => setActivePinia(createPinia()));

  it('change at once, without Save and without a word to the engine, and Cancel leaves them', async () => {
    const settings = useSettingsStore();
    const wrapper = mount(SettingsModal, { props: { isOpen: true }, attachTo: document.body });
    await flushPromises();
    vi.mocked(invoke).mockClear();

    button('English').click();
    await flushPromises();
    expect(settings.locale).toBe('en');
    expect(document.body.textContent).toContain('On-air graphics stay the same.');
    button('Names').click();
    await flushPromises();
    expect([settings.graphicsBarView, settings.graphicsBarOpensWith]).toEqual(['names', 'names']);
    expect(invoke).not.toHaveBeenCalled();
    // Nothing is waiting for Save.
    expect(button('Save').disabled).toBe(true);

    button('Cancel').click();
    await flushPromises();
    expect([settings.locale, settings.graphicsBarView]).toEqual(['en', 'names']);
    wrapper.unmount();
  });
});
